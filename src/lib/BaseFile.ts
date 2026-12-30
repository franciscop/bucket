// The half of a provider that is a file: it is defined by its primitives (fetch
// a range, describe itself, put a body, delete, sign a URL, and a better way to
// chunk or copy if it has one), and the public API is derived from those here,
// once, so the seven providers agree by construction rather than by copy.
import type { Readable, Writable } from "node:stream";
import {
  assertReadOptions,
  checkOptions,
  throwIfAborted,
  withAbort,
  type ReadOptions,
} from "./abort.ts";
import BucketError from "./BucketError.ts";
import chunkedWritable, {
  writeChunked,
  type ChunkedUpload,
  type Uploader,
} from "./chunkedWritable.ts";
import { discard, fromJson, isFile, isJson, toBody } from "./content.ts";
import { hide, type FileContext } from "./context.ts";
import { expiresIn } from "./expires.ts";
import { checkStatus, connectionError } from "./http.ts";
import {
  assertWriteOptions,
  changesInfo,
  keepInfo,
  writeMeta,
  type WriteMeta,
} from "./meta.ts";
import { stream } from "./node.ts";
import { destKey } from "./prefix.ts";
import promiseToReadable from "./promiseToReadable.ts";
import {
  atSize,
  clip,
  composeRange,
  isEmptyRange,
  isTail,
  rangeSize,
  type ByteRange,
} from "./range.ts";
import type {
  BucketFile,
  Destination,
  FileInfo,
  UrlOptions,
  WriteContent,
  WriteOptions,
} from "./types.ts";
import { publicUrlFrom } from "./urls.ts";

/** What the services store for a file without a type. */
const UNKNOWN_TYPE = /^(application|binary)\/octet-stream$/i;

/** `Read` and `Write` are what signing a URL for each resolves to. */
export abstract class BaseFile<
  Ctx extends FileContext = FileContext,
  Read extends string | null = string | null,
  Write extends string | null = Read,
> implements BucketFile {
  readonly name: string;
  readonly path: string;
  declare protected readonly ctx: Ctx;
  declare protected range: ByteRange | null;

  constructor(path: string, ctx: Ctx) {
    // As it is: a listed key can start with a "/", and is then another file.
    this.path = path;
    this.name = this.path.split("/").pop() || this.path;
    hide(this, "ctx", ctx);
    hide(this, "range", null);
  }

  // ── What a provider implements ──────────────────────────────────────────
  // The ones that change files start with "_": they skip the checks of the
  // public methods, and plain JavaScript can call them too.

  /** Range-aware, status-checked GET. The empty-range shortcut is handled
   * by the base, so `this.range` here is never empty. It only counts from the
   * end if `readsTail`. */
  protected abstract fetch(opts?: ReadOptions): Promise<Response>;
  /** One-request upload of a whole body. */
  protected abstract _put(
    data: Uint8Array,
    options: WriteOptions,
  ): Promise<void>;
  /** Describes the whole file, ignoring any slice; null when it is missing. */
  protected abstract stat(opts?: ReadOptions): Promise<FileInfo | null>;
  /** Whether `other` is this same stored file, reached through any bucket or
   * folder. Compares config and paths only, never the stored files. */
  protected abstract same(other: this): boolean | Promise<boolean>;
  /** Deletes this file. Already gone is success, so removing twice is a no-op. */
  protected abstract _delete(opts?: ReadOptions): Promise<void>;
  /** A URL to read or write this file for some seconds, or null when the
   * provider cannot sign one. */
  protected abstract sign(
    method: "GET" | "PUT",
    seconds: number,
  ): Promise<Read | Write>;

  // ── What a provider can improve ─────────────────────────────────────────

  /** How it uploads a large file in parts, or null to always use _put(). */
  protected chunks(
    _options: WriteOptions,
  ): ChunkedUpload<unknown, unknown> | null {
    return null;
  }
  /** Copies this file to an already-resolved key in the same bucket, keeping
   * what the options do not change. */
  protected async _copy(key: string, opts: WriteOptions): Promise<void> {
    await this.at(key).write(this, opts);
  }
  /** Moves this file onto another one of the same provider in a single step,
   * or returns false to copy it and then remove it. It can be the same file. */
  protected async _move(_dest: this): Promise<boolean> {
    return false;
  }
  /** The key for a path given to copyTo() or moveTo(). */
  protected destination(dest: string): string {
    return destKey(this.ctx.prefix, dest, this.name);
  }
  /** The provider's own public address, or null when it has none. */
  protected async canonicalUrl(): Promise<string | null> {
    return null;
  }

  // ── Derived ───────────────────────────────────────────────────────────────

  protected get provider(): string {
    return this.ctx.provider;
  }

  /** A fresh handle for another key in the same bucket scope. */
  protected at(path: string): this {
    const Self = this.constructor as new (path: string, ctx: Ctx) => this;
    return new Self(path, this.ctx);
  }

  /** Whether it stores a type, cache headers and metadata with each file. */
  protected get storesMeta(): boolean {
    return true;
  }

  /** Whether it can read the last bytes of a file without knowing its size. */
  protected get readsTail(): boolean {
    return false;
  }

  /** Throws a BucketError unless the response is ok or in `also`. */
  protected check(res: Response, what: string, ...also: number[]) {
    return checkStatus(res, this.provider, what, also, this.path);
  }

  /** The write options, resolved into the shape every provider maps from. */
  protected meta(options: WriteOptions, content?: Blob | Response): WriteMeta {
    return writeMeta(this.path, options, content);
  }

  slice(start: number, end?: number): this {
    const f = this.at(this.path);
    f.range = composeRange(this.range, start, end);
    return f;
  }

  /** A slice can only be read: anything else would reach its whole file. */
  protected assertWhole(method: string): void {
    if (this.range)
      throw new BucketError(`${method}() needs a whole file, not a slice`, {
        code: "INVALID_CONTENT",
      });
  }

  /** This file, with a slice that counts from the end now from the start. */
  protected async fromStart(opts?: ReadOptions): Promise<this> {
    if (!this.range?.cuts) return this;
    const info = await this.stat(opts);
    const file = this.at(this.path);
    // A missing file fails when it is read.
    if (info) file.range = atSize(this.range, info.size);
    return file;
  }

  /** The slices of a compressed file are of its compressed bytes, which fetch()
   * would fail to decompress, or turn into other content. */
  async #assertPlain(res: Response): Promise<void> {
    const encoding =
      res.headers.get("content-encoding") ??
      res.headers.get("x-goog-stored-content-encoding") ??
      "";
    if (!/\b(gzip|deflate|br|zstd)\b/i.test(encoding)) return;
    await res.body?.cancel().catch(() => {});
    throw new BucketError(
      `Cannot read a slice of "${this.path}", since it is stored with "Content-Encoding: ${encoding}". Read the whole file instead`,
      { provider: this.provider, code: "INVALID_CONTENT" },
    );
  }

  protected async get(opts?: ReadOptions): Promise<Response> {
    checkOptions(opts);
    if (this.range?.cuts && !(this.readsTail && isTail(this.range)))
      return (await this.fromStart(opts)).get(opts);
    if (this.range && isEmptyRange(this.range))
      return new Response(new Uint8Array(0));
    try {
      const res = await this.fetch(opts);
      if (this.range) await this.#assertPlain(res);
      if (!this.range || res.status === 206) return res;
      // The service ignored the range, and sent the whole file.
      if (this.range.cuts) {
        await res.body?.cancel();
        return (await this.fromStart(opts)).get(opts);
      }
      const fail = (err: unknown) =>
        connectionError(err, this.provider, "GET", opts?.signal);
      const type = res.headers.get("content-type");
      return new Response(res.body && clip(res.body, this.range, fail), {
        headers: type ? { "content-type": type } : {},
      });
    } catch (err) {
      // The file exists, but the slice starts at or past its end.
      if (this.range && err instanceof BucketError && err.status === 416)
        return new Response(new Uint8Array(0));
      throw err;
    }
  }

  async info(opts?: ReadOptions): Promise<FileInfo | null> {
    checkOptions(opts);
    const info = await this.stat(opts);
    throwIfAborted(opts?.signal);
    if (!info) return null;
    const type = info.type && !UNKNOWN_TYPE.test(info.type) ? info.type : null;
    return { ...info, type, size: rangeSize(this.range, info.size) };
  }

  async exists(opts?: ReadOptions): Promise<boolean> {
    return (await this.info(opts)) !== null;
  }

  async text(opts?: ReadOptions): Promise<string> {
    return (await this.get(opts)).text();
  }

  async json(opts?: ReadOptions): Promise<unknown> {
    // Not .json(), which returns null for an empty body on Bun.
    return JSON.parse(await this.text(opts));
  }

  async arrayBuffer(opts?: ReadOptions): Promise<ArrayBuffer> {
    return (await this.get(opts)).arrayBuffer();
  }

  async blob(opts?: ReadOptions): Promise<Blob> {
    return (await this.get(opts)).blob();
  }

  async bytes(opts?: ReadOptions): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(await this.arrayBuffer(opts));
  }

  async write(
    content: WriteContent,
    options: WriteOptions = {},
  ): Promise<this> {
    let body: Uint8Array | ReadableStream | undefined;
    // One wrapper for every provider: whatever a _put() rejects with mid-flight
    // after the signal fired comes out as our ABORTED error.
    await withAbort(options?.signal, async () => {
      this.assertWhole("write");
      assertWriteOptions(options);
      // Before any await, since the caller can change the data afterwards.
      const data = isJson(content) ? fromJson(content) : content;
      const kept = await this.inherit(content, options);
      body = await toBody(data);
      if (body instanceof Uint8Array)
        await writeChunked(this.#uploader(kept), body);
      else await body.pipeTo(this.sink(kept), { signal: options.signal });
    }).catch((err) => {
      discard(isFile(content) ? body : content);
      throw err;
    });
    return this;
  }

  #uploader(options: WriteOptions): Uploader<unknown, unknown> {
    return {
      put: (data) => this._put(data, options),
      chunks: this.chunks(options),
    };
  }

  /** The options, with what the content says of itself where they say nothing. */
  private async inherit(
    file: WriteContent,
    options: WriteOptions,
  ): Promise<WriteOptions> {
    if (file instanceof Blob || file instanceof Response)
      return { ...options, type: this.meta(options, file).type ?? undefined };
    if (isJson(file))
      return {
        ...options,
        type: this.meta(options).type ?? "application/json",
      };
    if (!isFile(file)) return options;
    if (!this.storesMeta) return options;
    if (file instanceof BaseFile && !file.storesMeta) return options;
    const opts = { signal: options.signal };
    // Its real type, or a page stored as unknown would become HTML again.
    const info = await (file instanceof BaseFile
      ? file.stat(opts)
      : file.info(opts));
    // A missing file fails when it is read.
    return info ? keepInfo(options, info) : options;
  }

  /** Whether a server-side copy can write `dest`: another file of the same
   * bucket() call, through any folder, so with the same credentials. */
  #reaches(dest: BucketFile): boolean {
    if (!(dest instanceof BaseFile) || dest.range) return false;
    const [own, other] = [this.ctx, dest.ctx] as Record<string, unknown>[];
    return (
      this.path !== dest.path &&
      this.constructor === dest.constructor &&
      Object.keys(own).every((k) => k === "prefix" || own[k] === other[k])
    );
  }

  copyTo<To extends string | BucketFile>(
    dest: To,
    opts?: WriteOptions,
  ): Promise<Destination<To, BucketFile<Read, Write>>>;
  async copyTo(
    dest: string | BucketFile,
    opts: WriteOptions = {},
  ): Promise<BucketFile> {
    assertWriteOptions(opts, "copyTo()");
    throwIfAborted(opts.signal);
    if (typeof dest !== "string") {
      if (typeof dest?.write !== "function")
        throw new BucketError(
          'The destination must be a path, like "folder/", or a file',
          { code: "INVALID_PATH" },
        );
      if (this.range || !this.#reaches(dest)) return dest.write(this, opts);
      await this._copy(dest.path, opts);
      return dest;
    }
    const key = this.destination(dest);
    // A server-side copy would take the whole file.
    if (this.range) return this.at(key).write(this, opts);
    await this._copy(key, opts);
    return this.at(key);
  }

  async remove(opts?: ReadOptions): Promise<this> {
    this.assertWhole("remove");
    checkOptions(opts);
    await this._delete(opts);
    return this;
  }

  moveTo<To extends string | BucketFile>(
    dest: To,
    opts?: WriteOptions,
  ): Promise<Destination<To, BucketFile<Read, Write>>>;
  async moveTo(
    dest: string | BucketFile,
    opts: WriteOptions = {},
  ): Promise<BucketFile> {
    this.assertWhole("moveTo");
    if (dest instanceof BaseFile) dest.assertWhole("moveTo");
    assertWriteOptions(opts, "moveTo()");
    throwIfAborted(opts.signal);
    if (typeof dest === "string") dest = this.at(this.destination(dest));
    if (dest instanceof BaseFile && dest.constructor === this.constructor) {
      if (await this._move(dest as this)) return dest;
      // Onto itself: copy-then-remove would delete the only copy.
      if (await this.same(dest as this)) {
        if (!changesInfo(opts)) return dest;
        throw new BucketError(
          "moveTo() cannot change the options of a file that stays in place, use file.write(file, options) instead",
          { code: "INVALID_CONTENT" },
        );
      }
    }
    const moved = await this.copyTo(dest, opts);
    await this.remove({ signal: opts.signal });
    return moved;
  }

  async rename(
    name: string,
    opts?: ReadOptions,
  ): Promise<BucketFile<Read, Write>> {
    this.assertWhole("rename");
    checkOptions(opts);
    // Some services read a "\" as a "/", so "..\" would leave the folder.
    if (
      typeof name !== "string" ||
      ["", ".", ".."].includes(name) ||
      name.includes("\\")
    )
      throw new BucketError(`rename() needs a file name, got "${name}"`, {
        code: "INVALID_PATH",
      });
    if (name.includes("/"))
      throw new BucketError(
        "rename() cannot change directory, use moveTo() instead",
        { code: "INVALID_PATH" },
      );
    const folder = this.path.slice(0, -this.name.length);
    return this.moveTo(this.at(folder + name), opts);
  }

  // Bun-style alias, so muscle memory from Bun's S3File carries over
  unlink(opts?: ReadOptions): Promise<this> {
    return this.remove(opts);
  }

  stream(opts?: ReadOptions): ReadableStream<Uint8Array<ArrayBuffer>> {
    assertReadOptions(opts);
    const signal = opts?.signal;
    return promiseToReadable(
      async (cancelled) => {
        const any = signal ? AbortSignal.any([signal, cancelled]) : cancelled;
        return (await this.get({ ...opts, signal: any })).body!;
      },
      (err) => connectionError(err, this.provider, "GET", signal),
      signal,
    );
  }

  // The node* methods are the one place a missing Node runtime is an error.
  #node(): NonNullable<typeof stream> {
    if (!stream)
      throw new BucketError("Node streams are not available in this runtime", {
        code: "INVALID_CONTENT",
      });
    return stream;
  }

  nodeReadable(opts?: ReadOptions): Readable {
    return this.#node().Readable.fromWeb(
      this.stream(
        opts,
      ) as unknown as import("node:stream/web").ReadableStream<Uint8Array>,
    );
  }

  writable(options: WriteOptions = {}): WritableStream<Uint8Array | string> {
    this.assertWhole("writable");
    assertWriteOptions(options);
    return this.sink(options);
  }

  /** Like writable(), but the type can also come from a file or a Response,
   * where it is not checked. */
  protected sink(options: WriteOptions): WritableStream<Uint8Array | string> {
    return chunkedWritable(this.#uploader(options), options.signal);
  }

  nodeWritable(options: WriteOptions = {}): Writable {
    const { Writable } = this.#node();
    // Here too, since writable() gets another signal.
    assertWriteOptions(options);
    const { signal } = options;
    const canceller = new AbortController();
    const cancel = () => canceller.abort(signal?.reason);
    if (signal?.aborted) cancel();
    signal?.addEventListener("abort", cancel, { once: true });

    const { signal: own } = canceller;
    const writer = this.writable({ ...options, signal: own }).getWriter();
    // Not Writable.fromWeb(): its destroy() without an error saves the file.
    const writable = new Writable({
      // Node would corrupt an emoji that is split between two strings.
      decodeStrings: false,
      write: (chunk, encoding, done) => {
        const text = typeof chunk === "string" && !/^utf-?8$/i.test(encoding);
        const data = text ? Buffer.from(chunk, encoding) : chunk;
        void writer.write(data).then(() => done(), done);
      },
      final: (done) => void writer.close().then(() => done(), done),
      destroy: (err, done) => {
        signal?.removeEventListener("abort", cancel);
        // Node also destroys the streams that finished.
        if (writable.writableFinished) return done(err);
        canceller.abort();
        const settled = () => done(err);
        void writer.abort(err).then(settled, settled);
      },
    });
    // It can also fail while nothing is being written, like on an abort.
    writer.closed.catch((err) => writable.destroy(err));
    return writable;
  }

  async signedUrl(opts?: UrlOptions): Promise<Read> {
    this.assertWhole("signedUrl");
    return this.sign("GET", expiresIn(opts)) as Promise<Read>;
  }

  async uploadUrl(opts?: UrlOptions): Promise<Write> {
    this.assertWhole("uploadUrl");
    return this.sign("PUT", expiresIn(opts)) as Promise<Write>;
  }

  async publicUrl(): Promise<string | null> {
    this.assertWhole("publicUrl");
    return this.ctx.publicUrl
      ? publicUrlFrom(this.ctx.publicUrl, this.path)
      : this.canonicalUrl();
  }
}
