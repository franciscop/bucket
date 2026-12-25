// Byte helpers over plain Uint8Array, so the library runs without Node's Buffer.
import BucketError from "./BucketError.ts";

const encoder = new TextEncoder();

/** A string as UTF-8 bytes; bytes pass through unchanged. */
export const toBytes = (data: string | Uint8Array): Uint8Array =>
  typeof data === "string" ? encoder.encode(data) : data;

/** Text or any binary type as bytes, or null for everything else. */
export function asBytes(data: unknown): Uint8Array | null {
  if (typeof data === "string" || data instanceof Uint8Array)
    return toBytes(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/** `asBytes()` for a piece of a stream, which has to be bytes or text. */
export function chunkBytes(chunk: unknown): Uint8Array {
  const data = asBytes(chunk);
  if (data) return data;
  throw new BucketError("A stream to write can only contain bytes or strings", {
    code: "INVALID_CONTENT",
  });
}

/** One Uint8Array holding every chunk in order. */
export function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
