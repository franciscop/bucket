import type BucketError from "../lib/BucketError.ts";
import { sha1hex } from "../lib/webcrypto.ts";
import { encodeKey, publicUrlFrom } from "../lib/urls.ts";
import { assertWeek } from "../lib/sigv4.ts";
import {
  changesInfo,
  infoFromHeaders,
  keepInfo,
  metaHeaders,
} from "../lib/meta.ts";
import { abortable, type ReadOptions } from "../lib/abort.ts";
import {
  cleanupSignal,
  isTransient,
  readJson,
  retry,
  type Http,
  type SendOptions,
} from "../lib/http.ts";
import { rangeHeaders } from "../lib/range.ts";
import { BaseFile } from "../lib/BaseFile.ts";
import type { FileContext } from "../lib/context.ts";
import { PART_SIZE, type ChunkedUpload } from "../lib/chunkedWritable.ts";
import type { FileInfo, WriteOptions } from "../lib/types.ts";
import type { B2Auth, B2Session, B2UploadAuth } from "./session.ts";

export interface B2Context extends FileContext {
  session: B2Session;
  http: Http;
  /** Signs for the S3-compatible API, with the same keys. */
  s3: Http;
}

// B2 sends this on every private file that has no Cache-Control of its own.
const NO_CACHE = "max-age=0, no-cache, no-store";

/** B2 takes up to 5 GB, but only answers at the end, which can be longer than
 * the 5 minutes that fetch() waits. */
const MAX_COPY = 1e9;

const decode = (value: string): string => {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    return value;
  }
};

export class B2File extends BaseFile<B2Context, string, null> {
  get #http(): Http {
    return this.ctx.http.for(this.path);
  }

  #auth(signal?: AbortSignal): Promise<B2Auth> {
    return abortable(this.ctx.session.get(), signal);
  }

  // The download-by-name URL, only known once the account has authorized.
  async #downloadUrl(signal?: AbortSignal): Promise<string> {
    const auth = await this.#auth(signal);
    return auth.base + "file/" + auth.bucketName + "/" + encodeKey(this.path);
  }

  // A JSON API call; `name` is the B2 operation, e.g. "b2_hide_file".
  async #api(name: string, body: unknown, options: SendOptions = {}) {
    const auth = await this.#auth(options.signal);
    return this.#http.post(auth.apiBase + name, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      what: name,
      ...options,
    });
  }

  // Asks for an upload URL, which comes with its own token.
  async #uploadAuth(
    query: string,
    signal?: AbortSignal,
  ): Promise<B2UploadAuth> {
    const auth = await this.#auth(signal);
    const res = await this.#http.get(auth.apiBase + query, {
      signal,
      tries: 1,
      what: "upload url",
    });
    return readJson<B2UploadAuth>(res, this.provider, "upload url");
  }

  // Uploads to an idle URL or the one that `query` asks for, returning the
  // SHA-1. The URL points to one server, which may be busy, so a failure needs
  // a new one.
  async #upload(
    query: string,
    idle: B2UploadAuth[],
    data: Uint8Array,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<string> {
    const sha1 = await sha1hex(data);
    let reused = false;
    await retry(
      async () => {
        const old = idle.pop();
        reused = !!old;
        const auth = old ?? (await this.#uploadAuth(query, signal));
        const res = await this.#http.post(auth.uploadUrl, {
          // The URL's own token replaces the account's.
          auth: false,
          body: data,
          headers: {
            Authorization: auth.authorizationToken,
            "X-Bz-Content-Sha1": sha1,
            "Content-Length": String(data.length),
            ...headers,
          },
          signal,
          what: "upload",
          tries: 1,
        });
        await readJson(res, this.provider, "upload");
        idle.push(auth);
      },
      {
        signal,
        when: (err) => {
          if (!reused) return isTransient(err);
          // The others are likely too old as well.
          idle.length = 0;
          return isTransient(err) || (err as BucketError).status === 401;
        },
      },
    );
    return sha1;
  }

  protected async fetch(opts?: ReadOptions): Promise<Response> {
    return this.#http.get(await this.#downloadUrl(opts?.signal), {
      headers: rangeHeaders(this.range),
      signal: opts?.signal,
      what: "GET",
    });
  }

  // B2 has no metadata-by-name endpoint, but a HEAD on the download-by-name
  // URL returns it in headers.
  async #head(opts?: ReadOptions): Promise<Headers | null> {
    const res = await this.#http.head(await this.#downloadUrl(opts?.signal), {
      signal: opts?.signal,
      ok: [404],
      what: "HEAD",
    });
    return res.status === 404 ? null : res.headers;
  }

  protected async stat(opts?: ReadOptions): Promise<FileInfo | null> {
    const headers = await this.#head(opts);
    return headers && this.#info(headers);
  }

  #info(headers: Headers): FileInfo {
    const info = infoFromHeaders(headers, "x-bz-info-", "x-bz-file-id");
    const time = headers.get("x-bz-upload-timestamp");
    if (time) info.modified = new Date(Number(time));
    if (info.cache === NO_CACHE) delete info.cache;
    for (const [key, value] of Object.entries(info.metadata))
      // B2's own entries, like the cache headers.
      if (key.startsWith("b2-")) delete info.metadata[key];
      else info.metadata[key] = decode(value);
    return info;
  }

  // Detect from the extension like every other provider; fall back to B2's
  // server-side auto-detection ("b2/x-auto") only for unknown extensions.
  #type(options: WriteOptions): string {
    return this.meta(options).type ?? "b2/x-auto";
  }

  #fileInfo(options: WriteOptions): Record<string, string> {
    return metaHeaders(this.meta(options), {
      provider: this.provider,
      cache: "b2-cache-control",
      disposition: "b2-content-disposition",
      metaPrefix: "",
    });
  }

  protected async _put(data: Uint8Array, options: WriteOptions): Promise<void> {
    const auth = await this.#auth(options.signal);
    const headers: Record<string, string> = {
      // B2 requires the name and the info percent-encoded.
      "X-Bz-File-Name": encodeKey(this.path),
      "Content-Type": this.#type(options),
    };
    for (const [k, v] of Object.entries(this.#fileInfo(options)))
      headers[`X-Bz-Info-${k}`] = encodeURIComponent(v);
    await this.#upload(
      "b2_get_upload_url?bucketId=" + auth.bucketId,
      this.ctx.session.idle,
      data,
      headers,
      options.signal,
    );
  }

  // B2 large-file upload: b2_start_large_file → b2_upload_part × n →
  // b2_finish_large_file, cancelling on failure so no orphan parts remain.
  protected chunks(
    options: WriteOptions,
  ): ChunkedUpload<{ fileId: string }, string> {
    // Built up front, so bad metadata fails before any request is sent.
    const fileInfo = this.#fileInfo(options);
    const idle: B2UploadAuth[] = [];
    return {
      // B2's recommendedPartSize is ~100 MB, far too much to buffer per part,
      // so use our own 8 MiB and only defer to B2 when its minimum is higher.
      partSize: async () => {
        const auth = await this.#auth(options.signal);
        return Math.max(auth.absoluteMinimumPartSize, PART_SIZE);
      },
      start: async () => {
        const auth = await this.#auth(options.signal);
        const res = await this.#api(
          "b2_start_large_file",
          {
            bucketId: auth.bucketId,
            fileName: this.path,
            contentType: this.#type(options),
            fileInfo,
          },
          { signal: options.signal },
        );
        return readJson<{ fileId: string }>(
          res,
          this.provider,
          "b2_start_large_file",
        );
      },
      part: ({ fileId }, n, data) =>
        this.#upload(
          "b2_get_upload_part_url?fileId=" + fileId,
          idle,
          data,
          { "X-Bz-Part-Number": String(n) },
          options.signal,
        ),
      finish: async ({ fileId }, parts) => {
        const res = await this.#api(
          "b2_finish_large_file",
          { fileId, partSha1Array: parts },
          // With any other failure it may be finished, and B2 would refuse it.
          { signal: options.signal, tries: 5 },
        );
        await readJson(res, this.provider, "b2_finish_large_file");
      },
      abort: async ({ fileId }) => {
        // It has to run after an abort too, or the parts stay open and billed.
        const res = await this.#api(
          "b2_cancel_large_file",
          { fileId },
          { signal: cleanupSignal(), repeatable: true },
        );
        await readJson(res, this.provider, "b2_cancel_large_file");
      },
    };
  }

  /** What a copy with other options sends. B2 replaces all or none, so it needs
   * the ones of the original. */
  #changed(headers: Headers, options: WriteOptions) {
    const fileInfo = this.#fileInfo(options);
    for (const name of ["content-encoding", "content-language", "expires"]) {
      const value = headers.get(name);
      if (value) fileInfo[`b2-${name}`] = value;
    }
    return {
      metadataDirective: "REPLACE",
      contentType: this.#type(options),
      fileInfo,
    };
  }

  protected async _copy(key: string, opts: WriteOptions): Promise<void> {
    const headers = await this.#head(opts);
    const info = headers && this.#info(headers);
    // A missing file fails when it is read.
    if (!info?.version || info.size > MAX_COPY) return super._copy(key, opts);
    const res = await this.#api(
      "b2_copy_file",
      {
        sourceFileId: info.version,
        fileName: key,
        ...(changesInfo(opts)
          ? this.at(key).#changed(headers!, keepInfo(opts, info))
          : { metadataDirective: "COPY" }),
      },
      { signal: opts.signal, tries: 5, repeatable: true },
    );
    await readJson(res, this.provider, "b2_copy_file");
  }

  // The name can be omitted, so compare the ids. The session is cached.
  protected async same(other: this): Promise<boolean> {
    if (this.path !== other.path) return false;
    const [a, b] = await Promise.all([
      this.ctx.session.get(),
      other.ctx.session.get(),
    ]);
    return a.bucketId === b.bucketId;
  }

  protected async _delete(opts?: ReadOptions): Promise<void> {
    const auth = await this.#auth(opts?.signal);
    // Hide, never delete: B2 is always versioned, and deleting the newest
    // version would both destroy it and uncover the one before it. Hiding
    // stops the path resolving and keeps the history for lifecycle rules.
    // A move relies on this too: it must never destroy history that deleting
    // the same file would have kept.
    const res = await this.#api(
      "b2_hide_file",
      { bucketId: auth.bucketId, fileName: this.path },
      { signal: opts?.signal, tries: 5, repeatable: true, raw: true },
    );
    if (res.ok) return;
    // Already hidden, or never there: a no-op, and no second hide marker
    const { code = "" } = (await res
      .clone()
      .json()
      .catch(() => ({}))) as { code?: string };
    if (!/already_hidden|file_not_present|no_such_file|not_found/.test(code))
      await this.check(res, "b2_hide_file");
  }

  protected async canonicalUrl() {
    const auth = await this.#auth();
    return publicUrlFrom(`${auth.base}file/${auth.bucketName}`, this.path);
  }

  protected async sign(method: "GET" | "PUT", seconds: number) {
    assertWeek(this.provider, seconds);
    // B2 uploads need auth headers, so a standalone upload URL cannot exist.
    if (method === "PUT") return null;
    const auth = await this.#auth();
    const res = await this.#api("b2_get_download_authorization", {
      bucketId: auth.bucketId,
      fileNamePrefix: this.path,
      validDurationInSeconds: seconds,
    });
    const { authorizationToken } = await readJson<{
      authorizationToken: string;
    }>(res, this.provider, "b2_get_download_authorization");
    return `${await this.#downloadUrl()}?Authorization=${encodeURIComponent(authorizationToken)}`;
  }
}
