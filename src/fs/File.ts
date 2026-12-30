import type { Readable } from "node:stream";
import { getContentType } from "../lib/contentType.ts";
import BucketError, { type BucketErrorCode } from "../lib/BucketError.ts";
import nanoid from "../lib/nanoid.ts";
import {
  abortError,
  assertReadOptions,
  throwIfAborted,
  withAbort,
  type ReadOptions,
} from "../lib/abort.ts";
import guardedWritable from "../lib/guardedWritable.ts";
import promiseToReadable from "../lib/promiseToReadable.ts";
import { atSize, isEmptyRange } from "../lib/range.ts";
import { BaseFile } from "../lib/BaseFile.ts";
import type { FileContext } from "../lib/context.ts";
import assertNotOsPath from "./osPathGuard.ts";
import * as node from "../lib/node.ts";
import type { FileInfo, WriteOptions } from "../lib/types.ts";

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

/** One read of the disk cannot take 2 GB or more. */
const MAX_READ = 2 ** 30;

export interface FSContext extends FileContext {
  root: string;
}

/** A temporary file that takes the place of the real one on `commit`, so nobody
 * reads half of a file, and a failure keeps the old one. */
interface Draft {
  path: string;
  mode: number;
  commit(): Promise<void>;
  /** Never rejects. */
  discard(): Promise<void>;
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
    const data = (await this.#read(opts?.signal)) as Buffer<ArrayBuffer>;
    return new Response(data, {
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
      let at = 0;
      while (at < buf.length) {
        const length = Math.min(buf.length - at, MAX_READ);
        const { bytesRead } = await fh.read(buf, at, length, start + at);
        // Something else made the file shorter.
        if (!bytesRead) break;
        at += bytesRead;
      }
      return buf.subarray(0, at);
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

  /** The permissions of a file, if there is one. */
  async #mode(path: string): Promise<number | undefined> {
    const stat = await node.fsp.stat(path).catch(() => null);
    return stat?.isFile() ? stat.mode & 0o777 : undefined;
  }

  /** A temporary file for the new content of this one. */
  async #draft(): Promise<Draft> {
    const path = this.#tmp();
    await this.#mkdir();
    // The new file keeps the ones of the file that it replaces.
    const mode = await this.#mode(this.#abs);
    return {
      path,
      mode: mode ?? 0o666,
      commit: async () => {
        // The process can restrict the mode of a new file. Only when it did,
        // since some disks, like network ones, refuse any chmod().
        if (mode !== undefined && mode !== (await this.#mode(path)))
          await node.fsp.chmod(path, mode);
        await this.#replaceWith(path);
      },
      discard: () => node.fsp.unlink(path).catch(() => {}),
    };
  }

  /** Replaces this file with what `fill` writes in the path that it gets. */
  async #replace(
    fill: (path: string, mode: number) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void> {
    const draft = await this.#draft();
    try {
      await fill(draft.path, draft.mode);
      throwIfAborted(signal);
      await draft.commit();
    } catch (err) {
      await draft.discard();
      return writeError(err);
    }
  }

  // The filesystem has no metadata store, so only the bytes are kept.
  protected async _put(data: Uint8Array, options: WriteOptions) {
    this.meta(options); // Refuses what the other providers do
    const { signal } = options;
    return this.#replace(
      (path, mode) => node.fsp.writeFile(path, data, { signal, mode }),
      signal,
    );
  }

  protected _copy(key: string, opts: WriteOptions): Promise<void> {
    return this.at(key).#replace(
      (path) =>
        node.fsp.copyFile(this.#abs, path).catch(async (err) => {
          // Each system has a different error for copying a folder.
          await this.#assertFile(err);
          return fsError(err);
        }),
      opts.signal,
    );
  }

  protected destination(dest: string): string {
    assertNotOsPath(this.ctx.root, dest);
    return super.destination(dest);
  }

  protected same(other: this): boolean {
    return this.#abs === other.#abs;
  }

  // Atomic, and it keeps the file when both paths lead to it (letter case, a
  // symlinked folder).
  protected async _move(dest: this): Promise<boolean> {
    // A rename would take the folder with everything in it.
    await this.#assertFile();
    await dest.#mkdir();
    try {
      await dest.#replaceWith(this.#abs);
      return true;
    } catch (err) {
      // Another disk
      if ((err as NodeJS.ErrnoException).code === "EXDEV") return false;
      return writeError(err);
    }
  }

  protected async _delete(): Promise<void> {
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
  stream(opts?: ReadOptions): ReadableStream<Uint8Array<ArrayBuffer>> {
    assertReadOptions(opts);
    return promiseToReadable(
      async () =>
        node.stream!.Readable.toWeb(
          this.nodeReadable(opts),
        ) as unknown as ReadableStream,
    );
  }

  nodeReadable(opts?: ReadOptions): Readable {
    assertReadOptions(opts);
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

  protected sink(options?: WriteOptions): WritableStream<Uint8Array | string> {
    this.meta(options ?? {});
    let draft: Draft | undefined;
    let writer: import("node:fs").WriteStream | null = null;
    let failed: Error | null = null;

    return guardedWritable(
      {
        start: async () => {
          draft = await this.#draft();
          const { path, mode } = draft;
          const stream = node.fs.createWriteStream(path, { mode });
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
          const data = new Uint8Array(chunk);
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
            if (failed) throw failed;
            // Not the callback of end(), since closing the file can fail too.
            await new Promise((resolve) => {
              writer!.once("close", resolve).end();
            });
            if (failed) throw failed;
            throwIfAborted(options?.signal);
            await draft!.commit();
          } catch (err) {
            writeError(failed ?? err);
          }
        },
        discard: async () => {
          writer?.destroy();
          await draft?.discard();
        },
      },
      options?.signal,
    );
  }
}
