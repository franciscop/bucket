import type { ReadOptions } from "../lib/abort.ts";
import { BaseFile } from "../lib/BaseFile.ts";
import type { FileContext } from "../lib/context.ts";
import { address } from "../lib/config.ts";
import { retry, strangeAnswer, type Http } from "../lib/http.ts";
import {
  changesInfo,
  infoFromHeaders,
  keepInfo,
  metaHeaders,
} from "../lib/meta.ts";
import { rangeHeaders } from "../lib/range.ts";
import type { TokenCache } from "../lib/TokenCache.ts";
import type { FileInfo, S3Auth, WriteOptions } from "../lib/types.ts";
import { assertWeek } from "../lib/sigv4.ts";
import { encodeKey, publicUrlFrom } from "../lib/urls.ts";
import BucketError from "../lib/BucketError.ts";
import multipartS3, { assertDone, checksum, copyInParts } from "./multipart.ts";
import { presignS3 } from "./presign.ts";

export interface S3LikeConfig {
  /** "S3" or "R2": the `type` of the bucket and the label in errors. */
  type: string;
  name: string;
  region: string;
  /** Endpoint without the bucket; "" means AWS's virtual-hosted default. */
  endpoint: string;
  publicUrl: string;
  /** Static credentials, or null to resolve them lazily (instance metadata). */
  auth: S3Auth | null;
  /** Credentials resolver used when `auth` is null. */
  resolveAuth?: (region: string) => Promise<S3Auth & { expiry: number }>;
  /** Whether the storage endpoint is publicly readable (S3 yes, R2 never). */
  canonicalPublic: boolean;
}

export interface S3Context extends FileContext {
  config: S3LikeConfig;
  /** Endpoint with the bucket appended: the base every request is built on. */
  url: string;
  auth: TokenCache<S3Auth>;
  http: Http;
}

/** The most that a single copy accepts, 5 GB. */
const MAX_COPY = 5e9;

/** The headers of a file that a copy keeps. */
const KEPT =
  /^(content-(type|encoding|language|disposition)|cache-control|expires|x-amz-meta-.+)$/;

const pick = (headers: Headers, names: RegExp): Record<string, string> =>
  Object.fromEntries([...headers].filter(([name]) => names.test(name)));

/** Other services may refuse the checksums that Amazon can require. */
const isAmazon = (url: string): boolean =>
  /\.amazonaws\.(com(\.cn)?|eu)$/.test(new URL(url).hostname);

// AWS bucket names are unique across its regions and endpoints, except that
// GovCloud, China and the European Sovereign Cloud have their own. Anywhere else the endpoint is part of it.
const bucketId = ({ url, config }: S3Context): string => {
  const { host } = new URL(url);
  if (host.endsWith(".amazonaws.com.cn")) return `aws-cn/${config.name}`;
  if (host.endsWith(".amazonaws.eu")) return `aws-eusc/${config.name}`;
  if (!host.endsWith(".amazonaws.com")) return address(url);
  return `${config.region.startsWith("us-gov-") ? "aws-gov" : "aws"}/${config.name}`;
};

export const makeUrl = (ctx: S3Context, path = ""): string =>
  path ? `${ctx.url}/${encodeKey(path)}` : ctx.url;

export class S3LikeFile extends BaseFile<S3Context, string> {
  get #http(): Http {
    return this.ctx.http.for(this.path);
  }

  #url(path: string): string {
    return makeUrl(this.ctx, path);
  }

  protected get readsTail(): boolean {
    return true;
  }

  protected async fetch(opts?: ReadOptions): Promise<Response> {
    return this.#http.get(this.#url(this.path), {
      headers: rangeHeaders(this.range),
      signal: opts?.signal,
    });
  }

  protected async stat(opts?: ReadOptions): Promise<FileInfo | null> {
    const res = await this.#http.head(this.#url(this.path), {
      signal: opts?.signal,
      ok: [404],
      what: "HEAD",
    });
    if (res.status === 404) return null;
    return infoFromHeaders(res.headers, "x-amz-meta-", "x-amz-version-id");
  }

  #putHeaders(options: WriteOptions): Record<string, string> {
    return metaHeaders(this.meta(options), {
      provider: this.provider,
      type: "Content-Type",
      cache: "Cache-Control",
      disposition: "Content-Disposition",
      metaPrefix: "x-amz-meta-",
    });
  }

  protected async _put(data: Uint8Array, options: WriteOptions): Promise<void> {
    const url = this.#url(this.path);
    await this.#http.put(url, {
      body: data,
      headers: {
        ...this.#putHeaders(options),
        ...(isAmazon(url) && (await checksum(data))),
      },
      signal: options.signal,
      what: "PUT",
    });
  }

  protected chunks(options: WriteOptions) {
    return multipartS3({
      provider: this.provider,
      url: makeUrl(this.ctx, this.path),
      http: this.#http,
      headers: this.#putHeaders(options),
      checksums: isAmazon(this.ctx.url),
      signal: options.signal,
    });
  }

  /** The headers of a copy with other options. S3 replaces all or none, so it
   * needs the ones of the original. */
  async #newHeaders(
    key: string,
    opts: WriteOptions,
  ): Promise<Record<string, string>> {
    const { headers } = await this.#head(opts);
    const info = infoFromHeaders(headers, "x-amz-meta-", "x-amz-version-id");
    return {
      ...pick(headers, /^(content-(encoding|language)|expires)$/),
      ...this.at(key).#putHeaders(keepInfo(opts, info)),
    };
  }

  protected async _copy(key: string, opts: WriteOptions): Promise<void> {
    // S3 refuses a copy onto itself that changes nothing.
    if (key === this.path) return super._copy(key, opts);
    const source = `/${this.ctx.config.name}/${encodeKey(this.path)}`;
    const { signal } = opts;
    const changed = changesInfo(opts) && (await this.#newHeaders(key, opts));
    const copy = async () => {
      const res = await this.#http.put(this.#url(key), {
        headers: {
          "x-amz-copy-source": source,
          ...(changed && { "x-amz-metadata-directive": "REPLACE", ...changed }),
        },
        signal,
        tries: 1,
        what: "COPY",
      });
      // A move deletes the source next, so the copy has to be there.
      const xml = await res.text();
      assertDone(xml, this.provider, "COPY");
      if (!/<CopyObjectResult\b/.test(xml))
        throw strangeAnswer(this.provider, "COPY");
    };
    try {
      await retry(copy, { tries: 3, signal });
    } catch (err) {
      // Each service has its own error for a file that is too large.
      const { status = 0 } = err as BucketError;
      if (![400, 413].includes(status)) throw err;
      const { headers } = await this.#head(opts);
      if (Number(headers.get("content-length")) <= MAX_COPY) throw err;
      // A copy in parts does not keep them by itself.
      const kept = changed || pick(headers, KEPT);
      await this.#copyLarge(key, source, headers, kept, signal);
    }
  }

  #head(opts?: ReadOptions): Promise<Response> {
    const { signal } = opts ?? {};
    return this.#http.head(this.#url(this.path), { signal, what: "HEAD" });
  }

  async #copyLarge(
    key: string,
    source: string,
    original: Headers,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<void> {
    const options = {
      provider: this.provider,
      url: this.#url(key),
      http: this.#http,
      headers,
      signal,
    };
    const size = Number(original.get("content-length"));
    await copyInParts(options, source, size, async () => {
      const now = await this.#head({ signal });
      if (now.headers.get("etag") !== original.get("etag"))
        throw new BucketError(`${this.path} changed while it was copied`, {
          provider: this.provider,
          code: "CONFLICT",
        });
    });
  }

  protected same(other: this): boolean {
    return (
      this.path === other.path && bucketId(this.ctx) === bucketId(other.ctx)
    );
  }

  protected async _delete(opts?: ReadOptions): Promise<void> {
    // Already gone is success: deleting a path twice is a no-op
    await this.#http.delete(this.#url(this.path), {
      signal: opts?.signal,
      ok: [404, 204],
      what: "DELETE",
    });
  }

  protected async canonicalUrl() {
    return this.ctx.config.canonicalPublic
      ? publicUrlFrom(this.ctx.url, this.path)
      : null;
  }

  protected async sign(method: "GET" | "PUT", seconds: number) {
    assertWeek(this.provider, seconds);
    const auth = await this.ctx.auth.get();
    return presignS3(this.#url(this.path), method, auth, seconds);
  }
}
