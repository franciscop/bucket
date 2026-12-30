import {
  abortable,
  checkOptions,
  throwIfAborted,
  type ReadOptions,
} from "../lib/abort.ts";
import { Http, isTransient, readJson, retry } from "../lib/http.ts";
import signS3 from "../s3/sign.ts";
import deleteObjects, { MAX_DELETE } from "../s3/deleteObjects.ts";
import type { FailedFile } from "../lib/BucketError.ts";
import {
  assertName,
  assertOptions,
  publicOrigin,
  resolveKeys,
} from "../lib/config.ts";
import { BaseBucket } from "../lib/BaseBucket.ts";
import type { B2Bucket, BucketInfo } from "../lib/types.ts";
import { B2Session } from "./session.ts";
import { B2File, type B2Context } from "./File.ts";
import { env } from "../lib/env.ts";

export interface B2Config {
  id?: string;
  secret?: string;
  /** Public origin the bucket is served from, e.g. a CDN in front of B2 (falls
   * back to `B2_PUBLIC_URL`). Used by `file.publicUrl()`. */
  publicUrl?: string;
}

function b2Context(
  session: B2Session,
  publicUrl: string,
  keys: { id: string; secret: string },
): B2Context {
  return {
    provider: "B2",
    prefix: "",
    publicUrl,
    session,
    http: new Http({
      provider: "B2",
      authorize: async (req) => ({
        ...req,
        headers: { Authorization: (await session.get()).token, ...req.headers },
      }),
      // A 401 on a 24h-old token just means it expired. Upload URLs carry a
      // separate token and are sent with `auth: false`, so they never land here.
      refresh: (req) => session.refresh(req.headers.Authorization),
    }),
    s3: new Http({
      provider: "B2",
      authorize: (req) => {
        // https://s3.<region>.backblazeb2.com
        const region = new URL(req.url).hostname.split(".")[1];
        return signS3(req, { id: keys.id, secret: keys.secret, region });
      },
    }),
  };
}

class BackblazeInstance extends BaseBucket<B2Context, B2File> {
  readonly type = "B2";

  protected make(key: string): B2File {
    return new B2File(key, this.ctx);
  }

  async info(opts?: ReadOptions): Promise<BucketInfo> {
    checkOptions(opts);
    const auth = await abortable(this.ctx.session.get(), opts?.signal);
    return {
      type: this.type,
      name: auth.bucketName,
      url: `${auth.base}file/${auth.bucketName}`,
    };
  }

  protected async page(prefix: string, cursor?: string, opts?: ReadOptions) {
    const auth = await abortable(this.ctx.session.get(), opts?.signal);
    let url =
      auth.apiBase +
      // The most it allows. It is billed by the files returned, not by this.
      "b2_list_file_names?maxFileCount=10000&bucketId=" +
      encodeURIComponent(auth.bucketId);
    if (prefix) url += "&prefix=" + encodeURIComponent(prefix);
    if (cursor) url += "&startFileName=" + encodeURIComponent(cursor);
    const res = await this.ctx.http.get(url, {
      signal: opts?.signal,
      what: "list",
    });
    const data = await readJson<{
      files: { fileName: string }[];
      nextFileName?: string;
    }>(res, this.ctx.provider, "list");
    return { keys: data.files.map((f) => f.fileName), next: data.nextFileName };
  }

  // Only the S3-compatible API deletes in batches. It also hides the files, but
  // it refuses master keys, so whatever it leaves is hidden one by one.
  protected async _removeAll(files: B2File[], opts?: ReadOptions) {
    const { provider, s3: http, session } = this.ctx;
    const { s3Url: url } = await abortable(session.get(), opts?.signal);
    const signal = opts?.signal;
    const failed: FailedFile[] = [];
    let batches = url !== "";
    for (let i = 0; i < files.length; i += MAX_DELETE) {
      let left = files.slice(i, i + MAX_DELETE);
      if (batches)
        try {
          const options = { provider, http, url, signal };
          const missed = await retry(() => deleteObjects(left, options), {
            signal,
          });
          left = missed.map(({ file }) => file as B2File);
        } catch (err) {
          throwIfAborted(signal);
          // Refused, so the next batches would be too.
          batches = isTransient(err);
        }
      failed.push(...(await super._removeAll(left, opts)));
    }
    return failed;
  }
}

/**
 * Create a Backblaze B2 bucket handle.
 *
 * @param name - Bucket name (falls back to `B2_BUCKET` env var)
 * @param opts.id - Application Key ID (falls back to `B2_APPLICATION_KEY_ID`)
 * @param opts.secret - Application Key (falls back to `B2_APPLICATION_KEY`)
 * @param opts.publicUrl - Public origin for `file.publicUrl()` (falls back to `B2_PUBLIC_URL`)
 *
 * `id` and `secret` come both from the options or both from the environment.
 *
 * @example
 * const bucket = Backblaze("my-bucket", { id: "keyId", secret: "appKey" });
 * await bucket.file("hello.txt").write("hello");
 */
export default function Backblaze(
  name: string = env.B2_BUCKET || "",
  config: B2Config = {},
): B2Bucket {
  assertOptions("B2", config, ["id", "secret", "publicUrl"]);
  const { id, secret, publicUrl = env.B2_PUBLIC_URL || "" } = config;
  // A key restricted to one bucket already knows its name.
  if (name !== "") assertName("B2 bucket name", name);
  const keys = resolveKeys(
    "B2",
    { id, secret },
    { id: "B2_APPLICATION_KEY_ID", secret: "B2_APPLICATION_KEY" },
  );
  const session = new B2Session(keys.id, keys.secret, name);
  const ctx = b2Context(session, publicOrigin("B2 publicUrl", publicUrl), keys);
  return new BackblazeInstance(ctx);
}
