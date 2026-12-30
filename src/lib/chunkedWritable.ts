// The chunked-upload state machine shared by every remote provider. It
// accumulates incoming bytes up to one part size; if the body ends first, it
// is sent as a single request (small files never open a session). Only
// when the body outgrows one part does it start the provider's chunked
// mechanism (multipart / large file / blocks / resumable session) and flush
// full parts as they fill, so memory stays bounded at roughly one part and
// backpressure propagates to the source.
//
// Failure rule: any error after a session is open must abort it, or S3-style
// providers keep (and bill) the orphaned parts forever. The streams spec does
// NOT call the sink's abort() when the sink's own write() rejects, so the
// machine cleans up inline on part/finish failure; the sink abort() covers
// the other direction (an erroring source or an explicit writer.abort()).

import { concat } from "./bytes.ts";
import guardedWritable from "./guardedWritable.ts";

/** How a provider takes a body that is larger than one part. */
export interface ChunkedUpload<Session, Part> {
  /** Bytes to accumulate before escalating to a chunked upload. A function
   * for providers that only learn it at runtime (B2's auth response). */
  partSize: number | (() => Promise<number>);
  /** Open a chunked-upload session. Only called once a second part exists. */
  start(): Promise<Session>;
  /** Upload one part. `n` is 1-indexed; `isLast` marks the final part. */
  part(
    session: Session,
    n: number,
    data: Uint8Array,
    isLast: boolean,
  ): Promise<Part>;
  /** Assemble the uploaded parts into the final object, unless the last part
   * already does. */
  finish?(session: Session, parts: Part[]): Promise<void>;
  /** Discard the session and any uploaded parts, unless they expire alone. */
  abort?(session: Session): Promise<void>;
}

/** The two ways that a provider takes a body. */
export interface Uploader<Session, Part> {
  /** Uploads a whole body in one request. */
  put(data: Uint8Array): Promise<void>;
  /** For the large ones. Without it, put() takes any size. */
  chunks?: ChunkedUpload<Session, Part> | null;
}

/** What the providers use, since they need at least 5 MB per part (S3) or a
 * multiple of 256 KB (GCS). */
export const PART_SIZE = 8 * 1024 * 1024;

const MAX_BLOCK = 64 * 1024;

class Chunker<Session, Part> {
  #put: Uploader<Session, Part>["put"];
  #chunks: ChunkedUpload<Session, Part> | null;
  #pending: Uint8Array[] = [];
  /** The last one pending, which is a view of its `#used` bytes. */
  #block = new Uint8Array(0);
  #used = 0;
  #size = 0;
  #session: Session | null = null;
  #opened = false;
  #parts: Part[] = [];
  #n = 0;
  #partSize: number | null = null;

  constructor({ put, chunks = null }: Uploader<Session, Part>) {
    this.#put = put;
    this.#chunks = chunks;
  }

  async #resolvePartSize(): Promise<number> {
    if (this.#partSize === null) {
      const size = this.#chunks?.partSize ?? Infinity;
      this.#partSize = typeof size === "function" ? await size() : size;
    }
    return this.#partSize;
  }

  /** Empties what is pending, copying it only when it has to be joined. */
  #take(): Uint8Array {
    const chunks = this.#pending;
    this.#pending = [];
    this.#size = 0;
    this.#block = new Uint8Array(0);
    this.#used = 0;
    return chunks.length === 1 ? chunks[0] : concat(chunks);
  }

  /** Copies a chunk, since the caller can reuse its buffer after a write.
   * Into shared blocks, or millions of tiny chunks would use gigabytes. */
  #keep(chunk: Uint8Array): void {
    for (let from = 0; from < chunk.length;) {
      if (this.#used === this.#block.length) {
        // They grow with what is pending, so a small file has a small one.
        const size = Math.min(MAX_BLOCK, this.#size);
        this.#block = new Uint8Array(Math.max(chunk.length - from, size));
        this.#used = 0;
        this.#pending.push(this.#block);
      }
      const piece = chunk.subarray(
        from,
        from + this.#block.length - this.#used,
      );
      this.#block.set(piece, this.#used);
      this.#used += piece.length;
      this.#size += piece.length;
      from += piece.length;
      // Each time, since a chunk can end in another block.
      this.#pending[this.#pending.length - 1] = this.#block.subarray(
        0,
        this.#used,
      );
    }
  }

  async write(chunk: Uint8Array): Promise<void> {
    const partSize = await this.#resolvePartSize();
    if (this.#size + chunk.length <= partSize) return this.#keep(chunk);
    const upload = this.#chunks!;
    this.#pending.push(chunk);
    try {
      if (!this.#opened) {
        this.#session = await upload.start();
        this.#opened = true;
      }
      const all = this.#take();
      let sent = 0;
      for (; all.length - sent > partSize; sent += partSize) {
        const data = all.subarray(sent, sent + partSize);
        this.#parts.push(
          await upload.part(this.#session!, ++this.#n, data, false),
        );
      }
      this.#keep(all.subarray(sent));
    } catch (err) {
      await this.#cleanup();
      throw err;
    }
  }

  async close(): Promise<void> {
    const data = this.#take();
    if (!this.#opened) return this.#put(data);
    const upload = this.#chunks!;
    try {
      this.#parts.push(
        await upload.part(this.#session!, ++this.#n, data, true),
      );
      await upload.finish?.(this.#session!, this.#parts);
    } catch (err) {
      await this.#cleanup();
      throw err;
    }
  }

  async abort(): Promise<void> {
    // An aborted body uploads nothing: no put(), and any open session is
    // cancelled so no partial object (or billed orphaned parts) remains.
    this.#take();
    await this.#cleanup();
  }

  async #cleanup(): Promise<void> {
    if (!this.#opened) return;
    this.#opened = false;
    const session = this.#session!;
    this.#session = null;
    try {
      await this.#chunks!.abort?.(session);
    } catch {
      // Best-effort: surface the original failure, not the cleanup's.
    }
  }
}

export default function chunkedWritable<Session, Part>(
  uploader: Uploader<Session, Part>,
  signal?: AbortSignal,
): WritableStream {
  const chunker = new Chunker(uploader);
  return guardedWritable(
    {
      write: (chunk) => chunker.write(chunk),
      close: () => chunker.close(),
      discard: () => chunker.abort(),
    },
    signal,
  );
}

/** Run the same machine over an in-memory body of known size. */
export async function writeChunked<Session, Part>(
  uploader: Uploader<Session, Part>,
  data: Uint8Array,
): Promise<void> {
  if (!uploader.chunks) return uploader.put(data);
  const chunker = new Chunker(uploader);
  await chunker.write(data);
  await chunker.close();
}
