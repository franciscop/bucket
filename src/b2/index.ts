import { scope } from "../lib/prefix.ts";
import { throwIfAborted, type ReadOptions } from "../lib/abort.ts";
import { Http, isTransient } from "../lib/http.ts";
import signS3 from "../lib/signS3.ts";
import deleteObjects, { MAX_DELETE } from "../lib/deleteObjects.ts";
import type { FailedFile } from "../lib/BucketError.ts";
import { assertName, publicOrigin, resolveKeys } from "../lib/config.ts";
import { BaseBucket } from "../lib/base.ts";
import type { BucketInfo } from "../lib/types.ts";
import { B2Session } from "./session.ts";
import { B2File, type B2Context } from "./File.ts";
import { env } from "../lib/env.ts";

const {
  B2_BUCKET: ENV_NAME,
  B2_APPLICATION_KEY_ID: ENV_ID,
  B2_APPLICATION_KEY: ENV_KEY,
  B2_PUBLIC_URL: ENV_PUBLIC_URL,
} = env;

interface B2Config {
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
    provider: "BACKBLAZE",
    prefix: "",
    publicUrl,
    session,
    http: new Http({
      provider: "BACKBLAZE",
      authorize: async (req) => ({
        ...req,
        headers: { Authorization: (await session.get()).token, ...req.headers },
      }),
      // A 401 on a 24h-old token just means it expired. Upload URLs carry a
      // separate token and are sent with `auth: false`, so they never land here.
      refresh: (req) => session.refresh(req.headers.Authorization),
    }),
    s3: new Http({
      provider: "BACKBLAZE",
      authorize: (req) => {
        // https://s3.<region>.backblazeb2.com
        const region = new URL(req.url).hostname.split(".")[1];
        return signS3(req, { id: keys.id, secret: keys.secret, region });
      },
    }),
  };
}

class BackBlazeInstance extends BaseBucket<B2Context, B2File> {
  readonly type = "BACKBLAZE";

  protected make(key: string): B2File {
    return new B2File(key, this.ctx);
  }

  async info(opts?: ReadOptions): Promise<BucketInfo> {
    throwIfAborted(opts?.signal);
    const auth = await this.ctx.session.get();
    return {
      type: this.type,
      name: auth.bucketName,
      url: auth.base,
      id: auth.bucketId,
    };
  }

  protected async *pages(filter?: RegExp, opts?: ReadOptions) {
    const auth = await this.ctx.session.get();
    let nextFileName: string | undefined;
    const s = scope(this.ctx.prefix, filter);
    do {
      let url =
        auth.apiBase +
        "b2_list_file_names?bucketId=" +
        encodeURIComponent(auth.bucketId);
      if (s.query) url += "&prefix=" + encodeURIComponent(s.query);
      if (nextFileName)
        url += "&startFileName=" + encodeURIComponent(nextFileName);
      const res = await this.ctx.http.get(url, {
        signal: opts?.signal,
        what: "list",
      });
      const data = (await res.json()) as {
        files: { fileName: string }[];
        nextFileName?: string;
      };
      yield data.files
        .filter((f) => s.test(f.fileName))
        .map((f) => this.make(f.fileName));
      nextFileName = data.nextFileName;
    } while (nextFileName);
  }

  // Only the S3-compatible API deletes in batches. It also hides the files, but
  // it refuses master keys, so whatever it leaves is hidden one by one.
  protected async removeAll(files: B2File[], opts?: ReadOptions) {
    const { provider, s3: http, session } = this.ctx;
    const { s3Url: url } = await session.get();
    const signal = opts?.signal;
    const failed: FailedFile[] = [];
    let batches = url !== "";
    for (let i = 0; i < files.length; i += MAX_DELETE) {
      let left = files.slice(i, i + MAX_DELETE);
      if (batches)
        try {
          const options = { provider, http, url, signal };
          const missed = await deleteObjects(left, options);
          left = missed.map(({ file }) => file as B2File);
        } catch (err) {
          throwIfAborted(signal);
          // Refused, so the next batches would be too.
          batches = isTransient(err);
        }
      failed.push(...(await super.removeAll(left, opts)));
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
 * const bucket = BackBlaze("my-bucket", { id: "keyId", secret: "appKey" });
 * await bucket.file("hello.txt").write("hello");
 */
export default function BackBlaze(
  name: string = ENV_NAME || "",
  { id, secret, publicUrl = ENV_PUBLIC_URL || "" }: B2Config = {},
): BackBlazeInstance {
  // A key restricted to one bucket already knows its name.
  if (name !== "") assertName("B2 bucket name", name);
  const keys = resolveKeys(
    "B2",
    { id, secret },
    { id: ENV_ID, secret: ENV_KEY },
  );
  const session = new B2Session(keys.id, keys.secret, name);
  const ctx = b2Context(session, publicOrigin("B2 publicUrl", publicUrl), keys);
  return new BackBlazeInstance(ctx);
}
