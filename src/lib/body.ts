import BucketError from "./BucketError.ts";
import { toBytes } from "./bytes.ts";
import type { BucketFile } from "./types.ts";

export function isFileBody(value: unknown): value is BucketFile {
  const file = value as BucketFile;
  return typeof file?.info === "function" && typeof file.stream === "function";
}

export function isWebStream(value: unknown): value is ReadableStream {
  return typeof (value as ReadableStream)?.pipeTo === "function";
}

/** Only whole bodies can be JSON, never individual stream chunks. */
export function isJsonBody(data: unknown): boolean {
  if (Array.isArray(data)) return true;
  if (data === null || typeof data !== "object") return false;
  const proto = Object.getPrototypeOf(data);
  if (proto !== Object.prototype && proto !== null) return false;
  // A file or stream can itself be a plain object. Name it as we write it.
  return !isFileBody(data) && !isWebStream(data);
}

export function jsonBytes(data: unknown): Uint8Array {
  try {
    const text = JSON.stringify(data);
    // A custom toJSON() can leave us with no JSON at all.
    if (text === undefined)
      throw new TypeError("JSON.stringify returned undefined");
    return toBytes(text);
  } catch (cause) {
    throw new BucketError("Cannot write this value as JSON", {
      code: "INVALID_CONTENT",
      cause,
    });
  }
}
