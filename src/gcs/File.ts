import { presignGCS } from "./sign.ts";
import type { GCSAuth } from "./auth.ts";
import { concat, toBytes } from "../lib/bytes.ts";
import BucketError from "../lib/BucketError.ts";
import { address } from "../lib/config.ts";
import { encodeSegment, publicUrlFrom } from "../lib/urls.ts";
import type { ReadOptions } from "../lib/abort.ts";
import { backoff, type Http } from "../lib/http.ts";
import { metaExtras } from "../lib/meta.ts";
import { assertWeek } from "../lib/sigv4.ts";
import { rangeHeaders } from "../lib/range.ts";
import { BaseFile, type FileContext } from "../lib/base.ts";
import { PART_SIZE, type ChunkedTarget } from "../lib/chunkedWritable.ts";
import type { FileInfo, WriteOptions } from "../lib/types.ts";

export interface GCSObjectMeta {
  name: string;
  contentType: string;
  size: string;
  updated: string;
  generation?: string;
  cacheControl?: string;
  contentDisposition?: string;
  mediaLink: string;
  metadata?: Record<string, string>;
}

export interface GCSContext extends FileContext {
  bucket: string;
  /** Null under the metadata server, which gives no key to sign with. */
  auth: GCSAuth | null;
  url: string;
  http: Http;
}

export class GCSFile extends BaseFile<GCSContext> {
  get #http(): Http {
    return this.ctx.http.for(this.path);
  }

  #apiUrl(path = this.path): string {
    return `${this.ctx.url}/storage/v1/b/${this.ctx.bucket}/o/${encodeSegment(path)}`;
  }

  #uploadUrl(query: string): string {
    return `${this.ctx.url}/upload/storage/v1/b/${this.ctx.bucket}/o?${query}`;
  }

  protected get readsTail(): boolean {
    return true;
  }

  protected async fetch(opts?: ReadOptions): Promise<Response> {
    return this.#http.get(`${this.#apiUrl()}?alt=media`, {
      headers: rangeHeaders(this.range),
      signal: opts?.signal,
      what: "GET",
    });
  }

  protected async stat(opts?: ReadOptions): Promise<FileInfo | null> {
    const res = await this.#http.get(this.#apiUrl(), {
      signal: opts?.signal,
      ok: [404],
      what: "info",
    });
    if (res.status === 404) return null;
    const meta = (await res.json()) as GCSObjectMeta;
    return {
      size: parseInt(meta.size, 10),
      type: meta.contentType,
      modified: new Date(meta.updated),
      version: meta.generation ?? null,
      metadata: meta.metadata ?? {},
      ...metaExtras(meta.cacheControl, meta.contentDisposition),
    };
  }

  // The JSON metadata GCS wants on a multipart or resumable upload.
  #meta(options: WriteOptions): Record<string, unknown> {
    const meta = this.meta(options);
    const out: Record<string, unknown> = { name: this.path };
    if (meta.type) out.contentType = meta.type;
    if (meta.cacheControl) out.cacheControl = meta.cacheControl;
    if (meta.disposition) out.contentDisposition = meta.disposition;
    if (Object.keys(meta.metadata).length) out.metadata = meta.metadata;
    return out;
  }

  protected async put(data: Uint8Array, options: WriteOptions): Promise<void> {
    const { type, cacheControl, disposition, metadata } = this.meta(options);
    const hasMeta =
      cacheControl || disposition || Object.keys(metadata).length > 0;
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
    const boundary = `_b_${Date.now()}`;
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
  // one has the total size in Content-Range, which completes the file, so
  // finish() is a no-op.
  protected target(
    options: WriteOptions,
  ): ChunkedTarget<{ uri: string; offset: number }, number> {
    return {
      partSize: PART_SIZE,
      single: (data) => this.put(data, options),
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
      part: async (ctx, n, data, isLast) => {
        const { signal } = options;
        const end = ctx.offset + data.length;
        const fail = (reason: string): never => {
          throw new BucketError(`GCS resumable part: ${reason}`, {
            provider: "GCS",
          });
        };
        let kept = ctx.offset;
        for (let stalled = 0; ;) {
          // Without bytes left, this only asks whether the upload is done.
          const range = kept < end ? `${kept}-${end - 1}` : "*";
          const res = await this.#http.put(ctx.uri, {
            headers: {
              "Content-Range": `bytes ${range}/${isLast ? end : "*"}`,
            },
            body: data.subarray(kept - ctx.offset),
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
          if (now < ctx.offset || now > end)
            fail(`it has ${now} bytes, after confirming ${ctx.offset}`);
          if (now <= kept) {
            if (++stalled >= 5) fail(`it stopped at ${now} of ${end} bytes`);
            await backoff(stalled, signal);
          }
          kept = now;
        }
        ctx.offset = end;
        return n;
      },
      finish: async () => {},
      abort: async (ctx) => {
        // No signal: this cleans up an already-aborted upload, so it has to
        // run or the session is left open.
        await fetch(ctx.uri, { method: "DELETE", redirect: "manual" }).catch(
          () => {},
        );
      },
    };
  }

  protected async copy(key: string, opts?: ReadOptions): Promise<void> {
    const url = `${this.#apiUrl()}/rewriteTo/b/${this.ctx.bucket}/o/${encodeSegment(key)}`;
    let token = "";
    // A large one can take several requests, each continuing the last one.
    do {
      const query = token && `?rewriteToken=${encodeURIComponent(token)}`;
      const res = await this.#http.post(url + query, {
        signal: opts?.signal,
        what: "COPY",
      });
      const data = (await res.json()) as {
        done?: boolean;
        rewriteToken?: string;
      };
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

  protected async delete(opts?: ReadOptions): Promise<void> {
    // No `generation` parameter: this removes the path, not a specific
    // generation, so on a versioned bucket the prior ones are kept.
    await this.#http.delete(this.#apiUrl(), {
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
