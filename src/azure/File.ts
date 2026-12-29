import { presignAzure } from "./sign.ts";
import BucketError from "../lib/BucketError.ts";
import { address } from "../lib/config.ts";
import { encodeKey } from "../lib/urls.ts";
import { toBase64 } from "../lib/webcrypto.ts";
import { infoFromHeaders, metaHeaders } from "../lib/meta.ts";
import { throwIfAborted, type ReadOptions } from "../lib/abort.ts";
import type { Authorizer, Http } from "../lib/http.ts";
import { rangeHeaders } from "../lib/range.ts";
import { BaseFile, type FileContext } from "../lib/base.ts";
import { PART_SIZE, type ChunkedTarget } from "../lib/chunkedWritable.ts";
import type { FileInfo, WriteOptions } from "../lib/types.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface AzureContext extends FileContext {
  account: string;
  container: string;
  url: string;
  /** The account key; "" means Managed Identity, which cannot sign URLs. */
  key: string;
  http: Http;
  /** Authorizes a request that goes inside of a batch. */
  authorize: Authorizer;
}

// "include" deletes the blob together with its snapshots; without it a blob
// that has any snapshot refuses to delete at all (409). Versions are untouched
// either way: this deletes the blob, never a `versionid`.
export const DELETE_HEADERS = { "x-ms-delete-snapshots": "include" };

export class AzureFile extends BaseFile<AzureContext> {
  get #http(): Http {
    return this.ctx.http.for(this.path);
  }

  #blobUrl(path = this.path): string {
    return `${this.ctx.url}/${this.ctx.container}/${encodeKey(path)}`;
  }

  #url(path = this.path, params?: Record<string, string>): string {
    const base = this.#blobUrl(path);
    return params ? `${base}?${new URLSearchParams(params)}` : base;
  }

  protected async fetch(opts?: ReadOptions): Promise<Response> {
    // Azure's SharedKey StringToSign has no slot for a standard `Range`
    // header, but it does sign every `x-ms-*` header, so use `x-ms-range`.
    return this.#http.get(this.#url(), {
      headers: rangeHeaders(this.range, "x-ms-range"),
      signal: opts?.signal,
      what: "GET",
    });
  }

  protected async stat(opts?: ReadOptions): Promise<FileInfo | null> {
    const res = await this.#http.head(this.#url(), {
      signal: opts?.signal,
      ok: [404],
      what: "HEAD",
    });
    if (res.status === 404) return null;
    return infoFromHeaders(res.headers, "x-ms-meta-", "x-ms-version-id");
  }

  #blobHeaders(options: WriteOptions): Record<string, string> {
    return metaHeaders(this.meta(options), {
      provider: this.provider,
      type: "x-ms-blob-content-type",
      cacheControl: "x-ms-blob-cache-control",
      disposition: "x-ms-blob-content-disposition",
      metaPrefix: "x-ms-meta-",
    });
  }

  protected async put(data: Uint8Array, options: WriteOptions): Promise<void> {
    await this.#http.put(this.#url(), {
      headers: { "x-ms-blob-type": "BlockBlob", ...this.#blobHeaders(options) },
      body: data,
      signal: options.signal,
      what: "PUT",
    });
  }

  // Azure block upload: Put Block × n, then Put Block List to commit. There
  // is no server-side session to open or abort; uncommitted blocks are
  // garbage-collected by Azure after about a week.
  protected target(options: WriteOptions): ChunkedTarget<string[], string> {
    // Random, or two uploads at once would replace each other's blocks. Azure
    // needs all the ids for a file to have the same length, always 6 bytes here.
    const upload = crypto.getRandomValues(new Uint8Array(4));
    const blockId = (n: number) =>
      toBase64(new Uint8Array([...upload, n >> 8, n & 0xff]));
    // Built up front, so bad metadata fails before any block is sent.
    const headers = this.#blobHeaders(options);
    return {
      partSize: PART_SIZE,
      single: (data) => this.put(data, options),
      start: async () => [],
      part: async (ids, n, data) => {
        const id = blockId(n);
        const res = await this.#http.put(
          this.#url(this.path, { comp: "block", blockid: id }),
          { body: data, signal: options.signal, what: "block" },
        );
        await res.text();
        ids.push(id);
        return id;
      },
      finish: async (ids) => {
        const res = await this.#http.put(
          this.#url(this.path, { comp: "blocklist" }),
          {
            headers,
            body:
              `<?xml version="1.0" encoding="utf-8"?><BlockList>` +
              ids.map((id) => `<Latest>${id}</Latest>`).join("") +
              `</BlockList>`,
            signal: options.signal,
            raw: true,
            what: "block commit",
          },
        );
        // Another write of this file finished first, which drops our blocks.
        if (res.headers.get("x-ms-error-code") === "InvalidBlockList")
          throw new BucketError(
            `Another upload replaced ${this.path} during this one`,
            { provider: this.provider, status: res.status, code: "CONFLICT" },
          );
        await this.check(res, "block commit");
        await res.text();
      },
      abort: async () => {},
    };
  }

  protected async copy(key: string, opts?: ReadOptions): Promise<void> {
    const res = await this.#http.put(this.#url(key), {
      headers: { "x-ms-copy-source": this.#blobUrl() },
      signal: opts?.signal,
      what: "COPY",
    });
    // A large copy can finish after the response: wait, or a move would
    // delete the source mid-copy.
    let status = res.headers.get("x-ms-copy-status");
    for (
      let wait = 100;
      status === "pending";
      wait = Math.min(wait * 2, 2000)
    ) {
      await sleep(wait);
      throwIfAborted(opts?.signal);
      const head = await this.#http.head(this.#url(key), {
        signal: opts?.signal,
        what: "copy status",
      });
      status = head.headers.get("x-ms-copy-status");
    }
    if (status && status !== "success")
      throw new BucketError(`Azure copy failed: ${status}`, {
        provider: this.provider,
      });
  }

  protected same(other: this): boolean {
    return (
      this.path === other.path &&
      this.ctx.container === other.ctx.container &&
      address(this.ctx.url) === address(other.ctx.url)
    );
  }

  protected async delete(opts?: ReadOptions): Promise<void> {
    await this.#http.delete(this.#url(), {
      headers: DELETE_HEADERS,
      signal: opts?.signal,
      ok: [404, 202],
      what: "DELETE",
    });
  }

  protected async canonicalUrl() {
    return this.#blobUrl();
  }

  protected async sign(method: "GET" | "PUT", seconds: number) {
    const { url, account, container, key } = this.ctx;
    if (!key) return null;
    return presignAzure({
      url,
      account,
      container,
      path: this.path,
      key,
      permission: method === "GET" ? "r" : "w",
      expires: seconds,
    });
  }
}
