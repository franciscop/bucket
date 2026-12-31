// One implementation of the S3 wire protocol, used by S3 and R2. The two
// differ only in how their config resolves (see s3/index.ts and r2/index.ts)
// and in whether the storage endpoint doubles as a public URL.
import {
  checkOptions,
  throwIfAborted,
  type ReadOptions,
} from "../lib/abort.ts";
import { BaseBucket } from "../lib/BaseBucket.ts";
import type { FailedFile } from "../lib/BucketError.ts";
import { invalidConfig } from "../lib/config.ts";
import { Http, isTransient, retry, strangeAnswer } from "../lib/http.ts";
import { TokenCache } from "../lib/TokenCache.ts";
import type { BucketInfo, S3Auth } from "../lib/types.ts";
import { extractTags, getTag, unescapeXml } from "../lib/xml.ts";
import deleteObjects, { MAX_DELETE } from "./deleteObjects.ts";
import {
  makeUrl,
  S3LikeFile,
  type S3Context,
  type S3LikeConfig,
} from "./File.ts";
import { awsDomain } from "./domain.ts";
import signS3 from "./sign.ts";

/** Whether an endpoint has the bucket, as some dashboards show it. Any other
 * host can start with the same name without being the bucket. */
function hasBucket(endpoint: string, name: string): boolean {
  const { hostname, pathname } = new URL(endpoint);
  if (pathname.endsWith(`/${name}`)) return true;
  return (
    hostname.startsWith(`${name}.`) &&
    /^([\w-]+\.digitaloceanspaces\.com|s3[.-](.*\.)?amazonaws\..+|[\da-f]{32}\.(\w+\.)?r2\.cloudflarestorage\.com)$/.test(
      hostname.slice(name.length + 1),
    )
  );
}

/** Builds the context a bucket and its files share. */
export function s3Context(config: S3LikeConfig): S3Context {
  // A custom endpoint (MinIO, Spaces, Ceph, R2) has the bucket in the path, and
  // AWS in the host, except that its certificate does not cover a name with dots.
  const { name, region } = config;
  const aws = `s3.${region}.${awsDomain(region)}`;
  if (config.endpoint && hasBucket(config.endpoint, name))
    invalidConfig(
      `The ${config.type} url "${config.endpoint}" already has the bucket "${name}". Remove it from the url, since it is added to each request`,
    );
  const host = config.endpoint || (name.includes(".") && `https://${aws}`);
  const url = host ? `${host}/${name}` : `https://${name}.${aws}`;
  // Static credentials never expire; resolved ones are refreshed a minute
  // before their expiry.
  const auth = new TokenCache<S3Auth>(config.type, async () => {
    if (config.auth) return [config.auth, Infinity];
    const resolved = await config.resolveAuth!(config.region);
    return [resolved, resolved.expiry - 60_000];
  });
  return {
    provider: config.type,
    prefix: "",
    publicUrl: config.publicUrl,
    config,
    url,
    auth,
    http: new Http({
      provider: config.type,
      authorize: async (req) => signS3(req, await auth.get()),
    }),
  };
}

export class S3LikeBucket<Type extends string> extends BaseBucket<
  S3Context,
  S3LikeFile
> {
  readonly type: Type;

  constructor(ctx: S3Context) {
    super(ctx);
    this.type = ctx.provider as Type;
  }

  protected make(key: string): S3LikeFile {
    return new S3LikeFile(key, this.ctx);
  }

  async info(opts?: ReadOptions): Promise<BucketInfo> {
    checkOptions(opts);
    return {
      type: this.type,
      name: this.ctx.config.name,
      url: this.ctx.url,
    };
  }

  protected async page(prefix: string, cursor?: string, opts?: ReadOptions) {
    const url = new URL(makeUrl(this.ctx));
    url.searchParams.set("list-type", "2");
    if (prefix) url.searchParams.set("prefix", prefix);
    if (cursor) url.searchParams.set("continuation-token", cursor);
    const res = await this.ctx.http.get(url.toString(), {
      signal: opts?.signal,
      what: "list",
    });
    const xml = await res.text();
    if (!/<ListBucketResult\b/.test(xml))
      throw strangeAnswer(this.ctx.provider, "list");
    return {
      keys: extractTags(xml, "Contents").map((item) =>
        unescapeXml(getTag(item, "Key")),
      ),
      next:
        getTag(xml, "IsTruncated") === "true"
          ? unescapeXml(getTag(xml, "NextContinuationToken"))
          : undefined,
    };
  }

  protected async _deleteAll(files: S3LikeFile[], opts?: ReadOptions) {
    const { provider, http } = this.ctx;
    const url = makeUrl(this.ctx);
    const signal = opts?.signal;
    const failed: FailedFile[] = [];
    const options = { provider, http, url, signal };
    for (let i = 0; i < files.length; i += MAX_DELETE) {
      let left = files.slice(i, i + MAX_DELETE);
      let busy: FailedFile[] = [];
      const deleteBatch = async () => {
        busy = [];
        const missed = await deleteObjects(left, options);
        busy = missed.filter(({ error }) => isTransient(error));
        failed.push(...missed.filter((one) => !busy.includes(one)));
        left = busy.map(({ file }) => file as S3LikeFile);
        if (busy.length) throw busy[0].error;
      };
      try {
        await retry(deleteBatch, { signal });
      } catch (err) {
        throwIfAborted(signal);
        failed.push(...busy);
        if (busy.length) continue;
        // The next batches would likely fail too, so none of them is tried.
        const error = this.failure(err);
        const rest = [...left, ...files.slice(i + MAX_DELETE)];
        return [...failed, ...rest.map((file) => ({ file, error }))];
      }
    }
    return failed;
  }
}
