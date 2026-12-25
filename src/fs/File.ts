import { getContentType } from "../lib/contentType.ts";
import BucketError, { type BucketErrorCode } from "../lib/BucketError.ts";
import nanoid from "../lib/nanoid.ts";
import { destKey } from "../lib/prefix.ts";
import {
  abortError,
  throwIfAborted,
  withAbort,
  type ReadOptions,
} from "../lib/abort.ts";
import { chunkBytes } from "../lib/bytes.ts";
import { isEmptyRange, rangeSize } from "../lib/range.ts";
import { BaseFile, wholeBody, type FileContext } from "../lib/base.ts";
import assertNotOsPath from "./osPathGuard.ts";
import * as node from "../lib/node.ts";
import type { BucketFile, FileInfo, WriteOptions } from "../lib/types.ts";

// Map a Node filesystem error to a BucketError so `.code` is uniform with the
// remote providers (ENOENT → NOT_FOUND, permission → FORBIDDEN). A folder is
// not a file, nor has a file others under it, so reading either is NOT_FOUND
// and writing over either is a CONFLICT.
const CODES: Record<string, BucketErrorCode> = {
  ENOENT: "NOT_FOUND",
  EACCES: "FORBIDDEN",
  EPERM: "FORBIDDEN",
};
const MISPLACED = ["EISDIR", "ENOTDIR", "EEXIST", "ENOTEMPTY"];

export function fsError(err: unknown, writing = false): never {
  if (err instanceof BucketError) throw err;
  const code = (err as NodeJS.ErrnoException).code ?? "";
  const misplaced = writing ? "CONFLICT" : "NOT_FOUND";
  throw new BucketError((err as Error).message, {
    provider: "FILESYSTEM",
    code: MISPLACED.includes(code) ? misplaced : (CODES[code] ?? "UNKNOWN"),
    cause: err,
  });
}

const writeError = (err: unknown): never => fsError(err, true);

/** Files being written, which listings skip. */
export const TMP_FILE = /(^|\/)\.bucket-[0-9A-Za-z]{21}\.tmp$/;

export interface FSContext extends FileContext {
  root: string;
}

export class FSFile extends BaseFile<FSContext> {
  protected get storesMeta(): boolean {
    return false;
  }

  // The OS location is private; derive it externally with join(root, file.path).
  get #abs(): string {
    return node.path.join(this.ctx.root, this.path);
  }

  // Next to the file, since a rename is only atomic within one disk.
  #tmp(): string {
    return node.path.join(
      node.path.dirname(this.#abs),
      `.bucket-${nanoid()}.tmp`,
    );
  }

  // Wraps the bytes as a Response so the shared readers work unchanged; the
  // content type comes from the extension, as there is no metadata store.
  protected async fetch(opts?: ReadOptions): Promise<Response> {
    const type = getContentType(this.path);
    return new Response(new Uint8Array(await this.#read(opts?.signal)), {
      headers: type ? { "content-type": type } : {},
    });
  }

  #isFolder(cause?: unknown): never {
    throw new BucketError(`${this.path} is a folder, not a file`, {
      provider: this.provider,
      code: "NOT_FOUND",
      cause,
    });
  }

  async #read(signal?: AbortSignal): Promise<Buffer> {
    if (!this.range)
      return withAbort(signal, () =>
        node.fsp.readFile(this.#abs, { signal }),
      ).catch(fsError);
    const { start, end } = this.range;
    const fh = await node.fsp.open(this.#abs).catch(fsError);
    try {
      const stat = await fh.stat();
      // Clamping to a folder's size can leave nothing to read, so no EISDIR
      if (stat.isDirectory()) this.#isFolder();
      const size = stat.size;
      const from = Math.min(start, size);
      const to = end === undefined ? size : Math.min(end, size);
      const len = Math.max(0, to - from);
      const buf = Buffer.alloc(len);
      if (len > 0) await fh.read(buf, 0, len, from);
      return buf;
    } catch (err) {
      return fsError(err);
    } finally {
      await fh.close();
    }
  }

  async info(opts?: ReadOptions): Promise<FileInfo | null> {
    throwIfAborted(opts?.signal);
    let stat: import("node:fs").Stats;
    try {
      stat = await node.fsp.stat(this.#abs);
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      // ENOTDIR: a parent in the path is a file, so nothing can exist there
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      return fsError(err);
    }
    if (!stat.isFile()) return null;
    return {
      size: rangeSize(this.range, stat.size),
      type: getContentType(this.path) ?? null,
      modified: new Date(stat.mtime),
      version: null,
      metadata: {},
    };
  }

  // The filesystem has no metadata store, so every write option but the
  // bytes is dropped. Renamed into place, so a failed write keeps the old file.
  async #mkdir(): Promise<void> {
    const dir = node.path.dirname(this.#abs);
    await node.fsp.mkdir(dir, { recursive: true }).catch(writeError);
  }

  // Renames a file into this one. A folder in its place has a different error
  // on each system, and Windows reports it as missing permissions.
  async #replaceWith(from: string): Promise<void> {
    try {
      await node.fsp.rename(from, this.#abs);
    } catch (err) {
      const { code, message } = err as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "EXDEV") throw err;
      const stat = await node.fsp.stat(this.#abs).catch(() => null);
      if (!stat?.isDirectory()) throw err;
      throw new BucketError(message, {
        provider: this.provider,
        code: "CONFLICT",
        cause: err,
      });
    }
  }

  protected async put(data: Uint8Array, options: WriteOptions): Promise<void> {
    const tmp = this.#tmp();
    try {
      await this.#mkdir();
      await node.fsp.writeFile(tmp, data, { signal: options.signal });
      await this.#replaceWith(tmp);
    } catch (err) {
      await node.fsp.unlink(tmp).catch(() => {});
      return writeError(err);
    }
  }

  protected target(options: WriteOptions) {
    return wholeBody((data) => this.put(data, options));
  }

  // The OS-path guard runs on the raw destination, before the base resolves it.
  copyTo(dest: string | BucketFile, opts?: ReadOptions) {
    if (typeof dest === "string") assertNotOsPath(this.ctx.root, dest);
    return super.copyTo(dest, opts);
  }

  protected async copy(key: string): Promise<void> {
    const dst = this.at(key);
    const tmp = dst.#tmp();
    await dst.#mkdir();
    try {
      await node.fsp.copyFile(this.#abs, tmp).catch(async (err) => {
        // Each system has a different error for copying a folder.
        const stat = await node.fsp.stat(this.#abs).catch(() => null);
        if (stat?.isDirectory()) this.#isFolder(err);
        return fsError(err);
      });
      await dst.#replaceWith(tmp);
    } catch (err) {
      await node.fsp.unlink(tmp).catch(() => {});
      return writeError(err);
    }
  }

  protected same(other: this): boolean {
    return this.#abs === other.#abs;
  }

  // A single atomic rename rather than copy + unlink. It also keeps the file
  // when both paths lead to it (letter case, a symlinked folder).
  async moveTo(
    dest: string | BucketFile,
    opts?: ReadOptions,
  ): Promise<BucketFile> {
    this.assertWhole("moveTo");
    throwIfAborted(opts?.signal);
    if (typeof dest === "string") {
      assertNotOsPath(this.ctx.root, dest);
      dest = this.at(destKey(this.ctx.prefix, dest, this.name));
    } else if (!(dest instanceof FSFile)) return super.moveTo(dest, opts);
    const dst = dest as FSFile;
    dst.assertWhole("moveTo");
    await dst.#mkdir();
    try {
      await dst.#replaceWith(this.#abs);
    } catch (err) {
      // Another disk: nothing to rename, so copy and delete
      if ((err as NodeJS.ErrnoException).code === "EXDEV")
        return super.moveTo(dst, opts);
      return writeError(err);
    }
    return dst;
  }

  protected async delete(): Promise<void> {
    await node.fsp.unlink(this.#abs).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") fsError(err);
    });
  }

  // Nothing canonical: the library does not serve the files.
  protected async canonicalUrl() {
    return null;
  }

  async signedUrl(opts: { expires: number | string }): Promise<null> {
    this.expires("signedUrl", opts);
    return null;
  }

  async uploadUrl(opts: { expires: number | string }): Promise<null> {
    this.expires("uploadUrl", opts);
    return null;
  }

  // Streams straight from disk instead of buffering the whole file.
  stream(opts?: ReadOptions): ReadableStream {
    return node.stream!.Readable.toWeb(
      this.nodeReadable(opts) as import("node:stream").Readable,
    ) as unknown as ReadableStream;
  }

  nodeReadable(opts?: ReadOptions): NodeJS.ReadableStream {
    if (this.range && isEmptyRange(this.range))
      return node.stream!.Readable.from([]);
    const readable = node.stream!.Readable.from(this.#chunks(), {
      objectMode: false,
    });
    // Node's own `signal` option would fail with its raw AbortError.
    const signal = opts?.signal;
    const abort = () => readable.destroy(abortError(signal));
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort, { once: true });
    readable.once("close", () => signal?.removeEventListener("abort", abort));
    return readable;
  }

  async *#chunks(): AsyncGenerator<Buffer> {
    const { start = 0, end } = this.range ?? {};
    // Node's `end` is inclusive; our range end is exclusive.
    const source = node.fs.createReadStream(this.#abs, {
      start,
      ...(end !== undefined ? { end: end - 1 } : {}),
    });
    try {
      for await (const chunk of source) yield chunk;
    } catch (err) {
      // An abort also lands here, and has to come out as it is.
      if (source.errored === err) fsError(err);
      throw err;
    }
  }

  writable(options?: WriteOptions): WritableStream {
    this.assertWhole("writable");
    // Stream into a temp sibling and rename on close: readers never observe
    // a half-written file, and a failed or aborted write leaves the previous
    // content (or absence) untouched.
    const commit = () => this.#replaceWith(tmpPath);
    const tmpPath = this.#tmp();
    let writer: import("node:fs").WriteStream | null = null;
    let failed: Error | null = null;

    const discard = async () => {
      writer?.destroy();
      await node.fsp.unlink(tmpPath).catch(() => {});
    };
    // The spec never calls abort() when the sink itself fails, so clean up here.
    const rethrow = async (err: unknown): Promise<never> => {
      // Read first: discarding the writer can set `failed` too.
      const cause = failed ?? err;
      await discard();
      return writeError(cause);
    };

    return new WritableStream<Uint8Array>({
      start: async () => {
        await this.#mkdir();
        const stream = node.fs.createWriteStream(tmpPath);
        await new Promise<void>((resolve, reject) => {
          stream.once("open", () => {
            stream.off("error", reject);
            resolve();
          });
          stream.once("error", reject);
        }).catch(writeError);
        // One listener for the whole stream: a per-chunk one piles up.
        stream.on("error", (err) => (failed ??= err));
        writer = stream;
      },
      async write(chunk) {
        if (failed) return rethrow(failed);
        let data: Uint8Array;
        try {
          throwIfAborted(options?.signal);
          data = chunkBytes(chunk);
        } catch (err) {
          return rethrow(err);
        }
        if (!writer!.write(data) && !writer!.destroyed) {
          // "close" too: after an error, "drain" never comes.
          await new Promise<void>((resolve) => {
            const done = () => {
              writer!.off("drain", done).off("close", done);
              resolve();
            };
            writer!.once("drain", done).once("close", done);
          });
        }
        if (failed) return rethrow(failed);
      },
      async close() {
        try {
          await new Promise<void>((resolve, reject) => {
            writer!.end((err?: Error | null) =>
              err ? reject(err) : resolve(),
            );
          });
          if (failed) throw failed;
          throwIfAborted(options?.signal);
          await commit();
        } catch (err) {
          return rethrow(err);
        }
      },
      abort: discard,
    });
  }
}
