// Everything a provider does NOT have to write. A file is defined by its
// primitives (fetch a range, describe itself, put a body, delete, sign a URL,
// and a better way to chunk or copy if it has one); a bucket by two (list a
// page, describe itself). The public API is derived from those here, once, so the
// seven providers agree by construction rather than by copy.
//
// Both halves share one context object, which carries what every provider has
// (its label, the folder prefix, the public origin) plus whatever that
// provider needs. folder() copies the context with a new prefix, so anything
// held by reference in there, notably an auth or token cache, is shared with
// every folder rather than re-resolved or hand-copied.
import type { Readable, Writable } from "node:stream";
import { isFileBody, isJsonBody, isWebStream, jsonBytes } from "./body.ts";
import { asBytes } from "./bytes.ts";
import BucketError, { type FailedFile } from "./BucketError.ts";
import { stream } from "./node.ts";
import chunkedWritable, {
  writeChunked,
  type ChunkedTarget,
} from "./chunkedWritable.ts";
import { checkStatus, connectionError } from "./http.ts";
import parse from "./parse.ts";
import promiseToReadable from "./promiseToReadable.ts";
import { publicUrlFrom } from "./urls.ts";
import { throwIfAborted, withAbort, type ReadOptions } from "./abort.ts";
import { assertFilter, requireFilter } from "./filter.ts";
import { randomName } from "./nanoid.ts";
import { destKey, fileKey, folderKey, scope } from "./prefix.ts";
import { pool } from "./pool.ts";
import {
  atSize,
  clip,
  composeRange,
  isEmptyRange,
  isTail,
  rangeSize,
  type ByteRange,
} from "./range.ts";
import { writeMeta, type WriteMeta } from "./meta.ts";
import type {
  Bucket,
  BucketFile,
  BucketInfo,
  FileInfo,
  UrlOptions,
  WriteContent,
  WriteOptions,
} from "./types.ts";

/** Files that a bulk remove() deletes at once, without a batch delete. */
const MAX_REMOVES = 50;

/** What the services store for a file without a type. */
const UNKNOWN_TYPE = /^(application|binary)\/octet-stream$/i;

/** What every provider's context carries, whatever else it adds. */
export interface FileContext {
  /** Label for error messages and `BucketError.provider`. */
  provider: string;
  /** Folder prefix of the bucket this handle came from. */
  prefix: string;
  /** Configured public origin; "" when unset. */
  publicUrl: string;
}

/** Sets a property that JSON and loggers skip: the context has credentials. */
const hide = (target: object, key: string, value: unknown): void => {
  Object.defineProperty(target, key, { value, writable: true });
};

/** Seconds from an `expires` option, defaulting to an hour. */
export const expiresIn = (opts: UrlOptions = {}): number => {
  // Not the default for a misspelled option, which would last too long.
  const isOptions = typeof opts === "object" && opts !== null;
  if (!isOptions || (!("expires" in opts) && Object.keys(opts).length))
    throw new BucketError(
      `Expected options like { expires: "15min" }, got ${JSON.stringify(opts)}`,
      { code: "INVALID_CONFIG" },
    );
  const { expires = 3600 } = opts;
  const seconds = parse(expires);
  // The providers only take whole seconds.
  if (seconds !== null && seconds > 0 && seconds < Infinity)
    return Math.ceil(seconds);
  const got = typeof expires === "string" ? `"${expires}"` : expires;
  throw new BucketError(`Invalid expires: ${got}`, {
    code: "INVALID_CONFIG",
  });
};

/** A chunked target for providers with nothing to chunk: one put() on close. */
function wholeBody(
  put: (data: Uint8Array) => Promise<void>,
): ChunkedTarget<unknown, unknown> {
  return {
    partSize: Infinity,
    single: put,
    start: async () => {},
    part: async () => {},
    finish: async () => {},
    abort: async () => {},
  };
}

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

  /** Range-aware, status-checked GET. The empty-range shortcut is handled
   * by the base, so `this.range` here is never empty. It only counts from the
   * end if `readsTail`. */
  protected abstract fetch(opts?: ReadOptions): Promise<Response>;
  /** One-request upload of a whole body. */
  protected abstract put(
    data: Uint8Array,
    options: WriteOptions,
  ): Promise<void>;
  /** Describes the whole file, ignoring any slice; null when it is missing. */
  protected abstract stat(opts?: ReadOptions): Promise<FileInfo | null>;
  /** Whether `other` is this same stored file, reached through any bucket or
   * folder. Compares config and paths only, never the stored files. */
  protected abstract same(other: this): boolean | Promise<boolean>;
  /** Deletes this file. Already gone is success, so removing twice is a no-op. */
  protected abstract delete(opts?: ReadOptions): Promise<void>;
  /** A URL to read or write this file for some seconds, or null when the
   * provider cannot sign one. */
  protected abstract sign(
    method: "GET" | "PUT",
    seconds: number,
  ): Promise<Read | Write>;

  // ── What a provider can improve ─────────────────────────────────────────

  /** The provider's chunked-upload mechanism; the base runs the machine. */
  protected target(options: WriteOptions): ChunkedTarget<unknown, unknown> {
    return wholeBody((data) => this.put(data, options));
  }
  /** Copies this file to an already-resolved key in the same bucket. */
  protected async copy(key: string, opts?: ReadOptions): Promise<void> {
    await this.at(key).write(this, opts);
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

  protected async get(opts?: ReadOptions): Promise<Response> {
    throwIfAborted(opts?.signal);
    if (this.range?.cuts && !(this.readsTail && isTail(this.range)))
      return (await this.fromStart(opts)).get(opts);
    if (this.range && isEmptyRange(this.range))
      return new Response(new Uint8Array(0));
    try {
      const res = await this.fetch(opts);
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
    throwIfAborted(opts?.signal);
    const info = await this.stat(opts);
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
    this.assertWhole("write");
    // One wrapper for every provider: whatever a put() rejects with mid-flight
    // after the signal fired comes out as our ABORTED error.
    await withAbort(options.signal, () => this.dispatch(content, options));
    return this;
  }

  /** The options to write a copy of `file`, which keeps what they leave out. */
  private async inherit(
    file: BucketFile,
    options: WriteOptions,
  ): Promise<WriteOptions> {
    if (!this.storesMeta) return options;
    if (file instanceof BaseFile && !file.storesMeta) return options;
    const opts = { signal: options.signal };
    // Its real type, or a page stored as unknown would become HTML again.
    const info = await (file instanceof BaseFile
      ? file.stat(opts)
      : file.info(opts));
    // A missing file fails when it is read.
    if (!info) return options;
    return {
      ...options,
      type: options.type ?? info.type ?? undefined,
      cacheControl: options.cacheControl ?? info.cacheControl,
      disposition: options.disposition ?? info.disposition,
      metadata: options.metadata ?? info.metadata,
    };
  }

  private async dispatch(
    content: WriteContent,
    options: WriteOptions,
  ): Promise<void> {
    const { signal } = options;
    const bytes = asBytes(content);
    if (bytes) await writeChunked(this.target(options), bytes);
    else if (content instanceof Blob)
      await writeChunked(
        this.target({
          ...options,
          type: this.meta(options, content).type ?? undefined,
        }),
        new Uint8Array(await content.arrayBuffer()),
      );
    else if (content instanceof Response) {
      // A body that was already read would be stored as an empty file.
      if (content.bodyUsed || content.body?.locked)
        throw new BucketError("The Response to write was already read", {
          code: "INVALID_CONTENT",
        });
      const type = this.meta(options, content).type ?? undefined;
      const body = content.body ?? new Blob([]).stream();
      await body.pipeTo(this.writable({ ...options, type }), { signal });
    }
    // A BucketFile from this or any other provider: stream it across
    else if (isFileBody(content)) {
      const writable = this.writable(await this.inherit(content, options));
      await content.stream().pipeTo(writable, { signal });
    } else if (isWebStream(content)) {
      if (content.locked)
        throw new BucketError("The stream to write is already being read", {
          code: "INVALID_CONTENT",
        });
      await content.pipeTo(this.writable(options), { signal });
    } else if (stream && content instanceof stream.Readable) {
      // It would be stored as an empty file too.
      if (content.readableEnded || content.destroyed)
        throw new BucketError(
          "The stream to write was already read or destroyed",
          { code: "INVALID_CONTENT", cause: content.errored ?? undefined },
        );
      await stream.Readable.toWeb(content).pipeTo(this.writable(options), {
        signal,
      });
    } else if (isJsonBody(content)) {
      const data = jsonBytes(content);
      const type = this.meta(options).type ?? "application/json";
      await writeChunked(this.target({ ...options, type }), data);
    } else
      throw new BucketError(
        "write() needs a string, plain object, array, Buffer, ArrayBuffer, Blob, Response, stream, or a file from any bucket",
        { code: "INVALID_CONTENT" },
      );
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

  async copyTo(
    dest: string | BucketFile,
    opts?: ReadOptions,
  ): Promise<BucketFile> {
    throwIfAborted(opts?.signal);
    if (typeof dest !== "string") {
      if (typeof dest?.write !== "function")
        throw new BucketError(
          'The destination must be a path, like "folder/", or a file',
          { code: "INVALID_PATH" },
        );
      if (this.range || !this.#reaches(dest)) return dest.write(this, opts);
      await this.copy(dest.path, opts);
      return dest;
    }
    const key = destKey(this.ctx.prefix, dest, this.name);
    // A server-side copy would take the whole file.
    if (this.range) return this.at(key).write(this, opts);
    await this.copy(key, opts);
    return this.at(key);
  }

  async remove(opts?: ReadOptions): Promise<this> {
    this.assertWhole("remove");
    throwIfAborted(opts?.signal);
    await this.delete(opts);
    return this;
  }

  async moveTo(
    dest: string | BucketFile,
    opts?: ReadOptions,
  ): Promise<BucketFile> {
    this.assertWhole("moveTo");
    if (dest instanceof BaseFile) dest.assertWhole("moveTo");
    // Onto itself: copy-then-remove would delete the only copy.
    if (
      typeof dest === "string" &&
      destKey(this.ctx.prefix, dest, this.name) === this.path
    ) {
      throwIfAborted(opts?.signal);
      return this;
    }
    if (
      dest instanceof BaseFile &&
      dest.constructor === this.constructor &&
      (await this.same(dest as this))
    ) {
      throwIfAborted(opts?.signal);
      return dest;
    }
    const moved = await this.copyTo(dest, opts);
    await this.remove(opts);
    return moved;
  }

  async rename(name: string, opts?: ReadOptions): Promise<BucketFile> {
    this.assertWhole("rename");
    if (typeof name !== "string" || ["", ".", ".."].includes(name))
      throw new BucketError(`rename() needs a file name, got "${name}"`, {
        code: "INVALID_PATH",
      });
    if (name.includes("/"))
      throw new BucketError(
        "rename() cannot change directory, use moveTo() instead",
        { code: "INVALID_PATH" },
      );
    // Anchored at the root: the file may no longer sit under ctx.prefix.
    const dir = this.path.split("/").slice(0, -1).join("/");
    return this.moveTo(dir ? `/${dir}/${name}` : `/${name}`, opts);
  }

  // Bun-style alias, so muscle memory from Bun's S3File carries over
  unlink(opts?: ReadOptions): Promise<this> {
    return this.remove(opts);
  }

  stream(opts?: ReadOptions): ReadableStream {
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

  writable(options: WriteOptions = {}): WritableStream {
    this.assertWhole("writable");
    return chunkedWritable(this.target(options), options.signal);
  }

  nodeWritable(options?: WriteOptions): Writable {
    const { Writable } = this.#node();
    const signal = options?.signal;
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

/** Some of a bucket's keys, and the cursor to ask for more. */
export interface Page {
  keys: string[];
  next?: string;
}

export abstract class BaseBucket<
  Ctx extends FileContext,
  F extends BaseFile<Ctx>,
> implements Bucket {
  abstract readonly type: string;
  declare protected readonly ctx: Ctx;

  constructor(ctx: Ctx) {
    hide(this, "ctx", ctx);
  }

  // ── What a provider implements ──────────────────────────────────────────

  /** Lists a page of the keys that start with `prefix`. The first page has no
   * `cursor`, and the last one returns no `next`. */
  protected abstract page(
    prefix: string,
    cursor?: string,
    opts?: ReadOptions,
  ): Promise<Page>;
  /** A handle for an already-resolved key. */
  protected abstract make(key: string): F;
  abstract info(opts?: ReadOptions): Promise<BucketInfo>;

  // ── Derived ───────────────────────────────────────────────────────────────

  file(name: string): F {
    if (typeof name !== "string" || !name)
      throw new BucketError("file() needs a name", { code: "INVALID_PATH" });
    return this.make(fileKey(this.ctx.prefix, name));
  }

  folder(path: string): this {
    const Self = this.constructor as new (ctx: Ctx) => this;
    // Same context, new prefix: an auth or token cache inside it is shared
    // with the folder rather than resolved again.
    return new Self({ ...this.ctx, prefix: folderKey(this.ctx.prefix, path) });
  }

  /** Deletes the listed files, returning the ones that could not be.
   * Overridden where the provider has a batch delete. */
  protected async removeAll(
    files: F[],
    opts?: ReadOptions,
  ): Promise<FailedFile[]> {
    const failed: FailedFile[] = [];
    await pool(files, MAX_REMOVES, async (file) => {
      try {
        await file.remove(opts);
      } catch (err) {
        throwIfAborted(opts?.signal);
        failed.push({ file, error: this.failure(err) });
      }
    });
    return failed;
  }

  protected failure(err: unknown): BucketError {
    if (err instanceof BucketError) return err;
    const message = err instanceof Error ? err.message : String(err);
    return new BucketError(message, {
      provider: this.ctx.provider,
      cause: err,
    });
  }

  private async *pages(
    filter?: RegExp,
    opts?: ReadOptions,
  ): AsyncGenerator<F[]> {
    const { query, test } = scope(this.ctx.prefix, filter);
    let cursor: string | undefined;
    do {
      throwIfAborted(opts?.signal);
      const { keys, next } = await this.page(query, cursor, opts);
      yield keys.filter(test).map((key) => this.make(key));
      cursor = next;
    } while (cursor);
  }

  scan(filter?: RegExp, opts?: ReadOptions): AsyncGenerator<F> {
    assertFilter(filter, "scan");
    // Eager, like the filter check: an aborted scan must not wait for the
    // first iteration to reject.
    throwIfAborted(opts?.signal);
    return this.iterate(filter, opts);
  }

  private async *iterate(filter?: RegExp, opts?: ReadOptions) {
    for await (const page of this.pages(filter, opts)) {
      for (const file of page) {
        throwIfAborted(opts?.signal);
        yield file;
      }
    }
  }

  async list(filter?: RegExp, opts?: ReadOptions): Promise<F[]> {
    assertFilter(filter, "list");
    throwIfAborted(opts?.signal);
    const files: F[] = [];
    // Not push(...page): that many arguments can overflow the stack.
    for await (const page of this.pages(filter, opts))
      for (const file of page) files.push(file);
    return files;
  }

  async count(filter?: RegExp, opts?: ReadOptions): Promise<number> {
    assertFilter(filter, "count");
    throwIfAborted(opts?.signal);
    let total = 0;
    for await (const page of this.pages(filter, opts)) total += page.length;
    return total;
  }

  async remove(filter: RegExp, opts?: ReadOptions): Promise<F[]> {
    requireFilter(filter);
    throwIfAborted(opts?.signal);
    const files = await this.list(filter, opts);
    if (!files.length) return [];
    const errors = new Map<BucketFile, BucketError>();
    for (const { file, error } of await this.removeAll(files, opts))
      errors.set(file, error);
    if (!errors.size) return files;

    // Rebuilt from the listing, since the deletes finish in any order.
    const failed = files
      .filter((file) => errors.has(file))
      .map((file) => ({ file, error: errors.get(file)! }));
    const names = failed
      .slice(0, 5)
      .map(({ file, error }) => {
        const reason = error.code === "UNKNOWN" ? error.message : error.code;
        return `${file.path} (${reason})`;
      })
      .join(", ");
    const more = failed.length > 5 ? ` and ${failed.length - 5} more` : "";
    const [{ error: first }] = failed;
    throw new BucketError(
      `${this.ctx.provider} could not remove ${failed.length} of ${files.length} files: ${names}${more}`,
      {
        provider: this.ctx.provider,
        code: first.code,
        status: first.status,
        cause: first,
        removed: files.filter((file) => !errors.has(file)),
        failed,
      },
    );
  }

  async create(content: WriteContent, options?: WriteOptions): Promise<F> {
    throwIfAborted(options?.signal);
    return this.file(randomName(content, options)).write(content, options);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<F> {
    yield* this.scan();
  }
}
