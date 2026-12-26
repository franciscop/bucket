import type { Readable } from "node:stream";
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
import guardedWritable from "../lib/guardedWritable.ts";
import promiseToReadable from "../lib/promiseToReadable.ts";
import { atSize, isEmptyRange } from "../lib/range.ts";
import { BaseFile, type FileContext } from "../lib/base.ts";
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
    provider: "FS",
    code: MISPLACED.includes(code) ? misplaced : (CODES[code] ?? "UNKNOWN"),
    cause: err,
  });
}

const writeError = (err: unknown): never => fsError(err, true);

/** Files being written, which listings skip. */
export const TMP_FILE = /^\.bucket-[0-9A-Za-z]{21}\.tmp$/;

export interface FSContext extends FileContext {
  root: string;
}

export class FSFile extends BaseFile<FSContext, null> {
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
      status: this.range ? 206 : 200,
      headers: type ? { "content-type": type } : {},
    });
  }

  async #assertFile(cause?: unknown): Promise<void> {
    const stat = await node.fsp.stat(this.#abs).catch(() => null);
    if (stat?.isDirectory()) this.#isFolder(cause);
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
    const fh = await node.fsp.open(this.#abs).catch(fsError);
    try {
      const stat = await fh.stat();
      // Clamping to a folder's size can leave nothing to read, so no EISDIR
      if (stat.isDirectory()) this.#isFolder();
      const { start, end } = atSize(this.range, stat.size);
      const buf = Buffer.alloc(end - start);
      if (end > start) await fh.read(buf, 0, end - start, start);
      return buf;
    } catch (err) {
      return fsError(err);
    } finally {
      await fh.close();
    }
  }

  protected async stat(): Promise<FileInfo | null> {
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
      size: stat.size,
      type: getContentType(this.path) ?? null,
      modified: new Date(stat.mtime),
      version: null,
      metadata: {},
    };
  }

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

  /** The permissions of the file that a write replaces, for the new one. */
  async #mode(): Promise<number | undefined> {
    const stat = await node.fsp.stat(this.#abs).catch(() => null);
    return stat?.isFile() ? stat.mode & 0o777 : undefined;
  }

  // The filesystem has no metadata store, so every write option but the
  // bytes is dropped. Renamed into place, so a failed write keeps the old file.
  protected async put(data: Uint8Array, options: WriteOptions): Promise<void> {
    const tmp = this.#tmp();
    try {
      await this.#mkdir();
      const mode = await this.#mode();
      await node.fsp.writeFile(tmp, data, {
        signal: options.signal,
        mode: mode ?? 0o666,
      });
      // The process can restrict the mode of a new file.
      if (mode !== undefined) await node.fsp.chmod(tmp, mode);
      await this.#replaceWith(tmp);
    } catch (err) {
      await node.fsp.unlink(tmp).catch(() => {});
      return writeError(err);
    }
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
        await this.#assertFile(err);
        return fsError(err);
      });
      const mode = await dst.#mode();
      if (mode !== undefined) await node.fsp.chmod(tmp, mode);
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
    // A rename would take the folder with everything in it.
    await this.#assertFile();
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
    try {
      await node.fsp.unlink(this.#abs);
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      // A folder is not a file, so there is nothing to delete.
      const stat = await node.fsp.lstat(this.#abs).catch(() => null);
      if (!stat?.isDirectory()) fsError(err);
    }
  }

  protected async sign() {
    return null;
  }

  // Streams straight from disk instead of buffering the whole file.
  stream(opts?: ReadOptions): ReadableStream {
    return promiseToReadable(
      async () =>
        node.stream!.Readable.toWeb(
          this.nodeReadable(opts),
        ) as unknown as ReadableStream,
    );
  }

  nodeReadable(opts?: ReadOptions): Readable {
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
    const { range } = await this.fromStart();
    if (range && isEmptyRange(range)) return;
    const { start = 0, end } = range ?? {};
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
    let mode: number | undefined;
    const commit = async () => {
      if (mode !== undefined) await node.fsp.chmod(tmpPath, mode);
      await this.#replaceWith(tmpPath);
    };
    const tmpPath = this.#tmp();
    let writer: import("node:fs").WriteStream | null = null;
    let failed: Error | null = null;

    return guardedWritable(
      {
        start: async () => {
          await this.#mkdir();
          mode = await this.#mode();
          const stream = node.fs.createWriteStream(tmpPath, {
            mode: mode ?? 0o666,
          });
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
        write: async (chunk) => {
          if (failed) writeError(failed);
          // A copy, since the caller can reuse its buffer once this resolves.
          const data = new Uint8Array(chunkBytes(chunk));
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
          if (failed) writeError(failed);
        },
        close: async () => {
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
            writeError(failed ?? err);
          }
        },
        discard: async () => {
          writer?.destroy();
          await node.fsp.unlink(tmpPath).catch(() => {});
        },
      },
      options?.signal,
    );
  }
}
