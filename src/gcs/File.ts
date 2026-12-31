import { presignGCS } from "./sign.ts";
import type { GCSAuth } from "./auth.ts";
import { concat, toBytes } from "../lib/bytes.ts";
import BucketError from "../lib/BucketError.ts";
import { address } from "../lib/config.ts";
import { encodeSegment, publicUrlFrom } from "../lib/urls.ts";
import type { ReadOptions } from "../lib/abort.ts";
import { backoff, cleanupSignal, readJson, type Http } from "../lib/http.ts";
import {
  assertHeaderSafe,
  changesInfo,
  keepInfo,
  metaExtras,
  type WriteMeta,
} from "../lib/meta.ts";
import { assertWeek } from "../lib/sigv4.ts";
import { rangeHeaders } from "../lib/range.ts";
import { BaseFile } from "../lib/BaseFile.ts";
import type { FileContext } from "../lib/context.ts";
import { PART_SIZE, type ChunkedUpload } from "../lib/chunkedWritable.ts";
import type { FileInfo, WriteOptions } from "../lib/types.ts";

export interface GCSObjectMeta {
  name: string;
  contentType: string;
  size: string;
  updated: string;
  generation?: string;
  cacheControl?: string;
  contentDisposition?: string;
  contentEncoding?: string;
  contentLanguage?: string;
  customTime?: string;
  metadata?: Record<string, string>;
}

export interface GCSContext extends FileContext {
  bucket: string;
  /** Null under the metadata server, which gives no key to sign with. */
  auth: GCSAuth | null;
  url: string;
  http: Http;
}

/** The address of a file in the JSON API. */
export const makeUrl = (ctx: GCSContext, path: string): string =>
  `${ctx.url}/storage/v1/b/${ctx.bucket}/o/${encodeSegment(path)}`;

const toInfo = (meta: GCSObjectMeta): FileInfo => ({
  size: parseInt(meta.size, 10),
  type: meta.contentType,
  modified: new Date(meta.updated),
  version: meta.generation ?? null,
  metadata: meta.metadata ?? {},
  ...metaExtras(meta.cacheControl, meta.contentDisposition),
});

export class GCSFile extends BaseFile<GCSContext> {
  get #http(): Http {
    return this.ctx.http.for(this.path);
  }

  get #url(): string {
    return makeUrl(this.ctx, this.path);
  }

  #uploadUrl(query: string): string {
    return `${this.ctx.url}/upload/storage/v1/b/${this.ctx.bucket}/o?${query}`;
  }

  protected get readsTail(): boolean {
    return true;
  }

  protected async fetch(opts?: ReadOptions): Promise<Response> {
    return this.#http.get(`${this.#url}?alt=media`, {
      headers: rangeHeaders(this.range),
      signal: opts?.signal,
      what: "GET",
    });
  }

  async #object(opts?: ReadOptions): Promise<GCSObjectMeta | null> {
    const res = await this.#http.get(this.#url, {
      signal: opts?.signal,
      ok: [404],
      what: "info",
    });
    if (res.status === 404) return null;
    return readJson<GCSObjectMeta>(res, this.provider, "info");
  }

  protected async stat(opts?: ReadOptions): Promise<FileInfo | null> {
    const meta = await this.#object(opts);
    return meta && toInfo(meta);
  }

  // The rest goes as JSON, which can have any text.
  protected meta(options: WriteOptions, content?: Blob | Response): WriteMeta {
    const meta = super.meta(options, content);
    if (meta.type) assertHeaderSafe("type", meta.type, this.provider);
    return meta;
  }

  // The JSON metadata GCS wants on a multipart or resumable upload.
  #meta(options: WriteOptions): Record<string, unknown> {
    const meta = this.meta(options);
    const out: Record<string, unknown> = { name: this.path };
    if (meta.type) out.contentType = meta.type;
    if (meta.cache) out.cacheControl = meta.cache;
    if (meta.disposition) out.contentDisposition = meta.disposition;
    if (Object.keys(meta.metadata).length) out.metadata = meta.metadata;
    return out;
  }

  protected async _put(data: Uint8Array, options: WriteOptions): Promise<void> {
    const { type, cache, disposition, metadata } = this.meta(options);
    const hasMeta = cache || disposition || Object.keys(metadata).length > 0;
    if (!hasMeta) {
      await this.#http.post(
        this.#uploadUrl(
          `uploadType=media&name=${encodeURIComponent(this.path)}`,
        ),
        {
          headers: type ? { "Content-Type": type } : {},
          body: data,
          signal: options.signal,
          what: "PUT",
        },
      );
      return;
    }
    // Metadata needs the multipart/related form: a JSON part, then the bytes.
    const boundary = `upload_${crypto.randomUUID()}`;
    const body = concat([
      toBytes(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(this.#meta(options))}\r\n--${boundary}\r\nContent-Type: ${type ?? "application/octet-stream"}\r\n\r\n`,
      ),
      data,
      toBytes(`\r\n--${boundary}--`),
    ]);
    await this.#http.post(this.#uploadUrl("uploadType=multipart"), {
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
      signal: options.signal,
      what: "PUT",
    });
  }

  // GCS resumable upload: open a session, then PUT sequential ranges. The final
  // one has the total size in Content-Range, which completes the file.
  protected chunks(
    options: WriteOptions,
  ): ChunkedUpload<{ uri: string; offset: number }, void> {
    return {
      partSize: PART_SIZE,
      start: async () => {
        const res = await this.#http.post(
          this.#uploadUrl(
            `uploadType=resumable&name=${encodeURIComponent(this.path)}`,
          ),
          {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(this.#meta(options)),
            signal: options.signal,
            what: "resumable start",
          },
        );
        await res.text();
        const uri = res.headers.get("location");
        if (!uri)
          throw new BucketError("GCS resumable start: no session URI", {
            provider: "GCS",
          });
        return { uri, offset: 0 };
      },
      part: async (session, _, data, isLast) => {
        const { signal } = options;
        const end = session.offset + data.length;
        const fail = (reason: string): never => {
          throw new BucketError(`GCS resumable part: ${reason}`, {
            provider: "GCS",
          });
        };
        let kept = session.offset;
        for (let stalled = 0; ;) {
          // Without bytes left, this only asks whether the upload is done.
          const range = kept < end ? `${kept}-${end - 1}` : "*";
          const res = await this.#http.put(session.uri, {
            headers: {
              "Content-Range": `bytes ${range}/${isLast ? end : "*"}`,
            },
            body: data.subarray(kept - session.offset),
            signal,
            ok: [308],
            what: "resumable part",
          });
          await res.text();
          // 308 is "incomplete". Its Range has what was kept so far, which can
          // be less than what was sent, and no Range means nothing at all.
          if (res.status !== 308) break;
          const last = /-(\d+)$/.exec(res.headers.get("range") ?? "");
          const now = last ? Number(last[1]) + 1 : 0;
          if (now === end && !isLast) break;
          if (now < session.offset || now > end)
            fail(`it has ${now} bytes, after confirming ${session.offset}`);
          if (now <= kept) {
            if (++stalled >= 5) fail(`it stopped at ${now} of ${end} bytes`);
            await backoff(stalled, signal);
          }
          kept = now;
        }
        session.offset = end;
      },
      abort: async (session) => {
        // It has to run after an abort too, or the session is left open.
        await fetch(session.uri, {
          method: "DELETE",
          redirect: "manual",
          signal: cleanupSignal(),
        }).catch(() => {});
      },
    };
  }

  protected async _copy(key: string, opts: WriteOptions): Promise<void> {
    // GCS replaces all or none, so it needs the ones of the original. A missing
    // file fails when it is copied.
    const old = changesInfo(opts) ? await this.#object(opts) : null;
    const changed = old && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contentEncoding: old.contentEncoding,
        contentLanguage: old.contentLanguage,
        customTime: old.customTime,
        // Sent even when it is empty, or it could keep the original one.
        metadata: {},
        ...this.at(key).#meta(keepInfo(opts, toInfo(old))),
        // As they are, since other tools can have capital letters in the keys.
        ...(opts.metadata == null && { metadata: old.metadata }),
      }),
    };
    const url = `${this.#url}/rewriteTo/b/${this.ctx.bucket}/o/${encodeSegment(key)}`;
    let token = "";
    // A large one can take several requests, each continuing the last one.
    do {
      const query = token && `?rewriteToken=${encodeURIComponent(token)}`;
      const res = await this.#http.post(url + query, {
        ...changed,
        signal: opts.signal,
        what: "COPY",
      });
      const data = await readJson<{ done?: boolean; rewriteToken?: string }>(
        res,
        this.provider,
        "COPY",
      );
      if (data.done) return;
      token = data.rewriteToken ?? "";
    } while (token);
    // A move deletes the source next, so the copy has to be there.
    throw new BucketError(`GCS COPY error: "${this.path}" was not completed`, {
      provider: this.provider,
    });
  }

  protected same(other: this): boolean {
    return (
      this.path === other.path &&
      this.ctx.bucket === other.ctx.bucket &&
      address(this.ctx.url) === address(other.ctx.url)
    );
  }

  protected async _delete(opts?: ReadOptions): Promise<void> {
    // No `generation` parameter: this deletes the path, not a specific
    // generation, so on a versioned bucket the prior ones are kept.
    await this.#http.delete(this.#url, {
      signal: opts?.signal,
      ok: [404, 204],
      what: "DELETE",
    });
  }

  protected async canonicalUrl() {
    return publicUrlFrom(`${this.ctx.url}/${this.ctx.bucket}`, this.path);
  }

  protected async sign(method: "GET" | "PUT", seconds: number) {
    assertWeek(this.provider, seconds);
    const { auth } = this.ctx;
    if (!auth) return null;
    return presignGCS({
      url: this.ctx.url,
      bucket: this.ctx.bucket,
      path: this.path,
      auth,
      method,
      expires: seconds,
    });
  }
}
