// What write() accepts, turned into bytes or into a web stream.
import type { Readable } from "node:stream";
import { asBytes, toBytes } from "./bytes.ts";
import BucketError from "./BucketError.ts";
import { PART_SIZE } from "./chunkedWritable.ts";
import { stream } from "./node.ts";
import type { BucketFile, WriteContent } from "./types.ts";

const invalid = (message: string, cause?: unknown): never => {
  throw new BucketError(message, { code: "INVALID_CONTENT", cause });
};

/** Whether it is a file, from this library or anything with its methods. */
export const isFile = (content: unknown): content is BucketFile =>
  typeof (content as BucketFile)?.info === "function" &&
  typeof (content as BucketFile).stream === "function";

/** Whether it is written as JSON: a list or an object without a class, also
 * from another realm, like the ones that some test runners create. */
export function isJson(content: unknown): boolean {
  if (Array.isArray(content)) return true;
  if (typeof content !== "object" || !content || isFile(content)) return false;
  if (isWebStream(content) || isNodeReadable(content)) return false;
  const proto = Object.getPrototypeOf(content);
  return !proto || !Object.getPrototypeOf(proto);
}

export function fromJson(content: unknown): Uint8Array {
  // Most likely a mistake, like the whole `req.file` instead of its `buffer`.
  // Only the first level, since going through all of it is slow.
  for (const value of Object.values(content as object)) {
    if (value instanceof Blob || (typeof value === "object" && asBytes(value)))
      invalid("JSON cannot have binary data. Write each file on its own");
    if (typeof value?.then === "function")
      invalid("JSON cannot have a promise, which needs an await first");
  }
  let text: string | undefined;
  try {
    text = JSON.stringify(content);
  } catch (err) {
    invalid(`Could not write it as JSON: ${(err as Error).message}`, err);
  }
  // From an object with its own toJSON().
  return toBytes(text ?? invalid("Could not write it as JSON"));
}

const isWebStream = (content: unknown): content is ReadableStream =>
  typeof (content as ReadableStream)?.pipeTo === "function";

/** A Node stream, also from the `readable-stream` package that many libraries
 * use, which has its own classes. */
const isNodeReadable = (content: unknown): content is Readable => {
  const { pipe, [Symbol.asyncIterator]: iterate } = Object(content);
  return typeof pipe === "function" && typeof iterate === "function";
};

const isUsed = (content: Readable): boolean => {
  // Older versions of the package only have it here.
  const { _readableState: state } = content as {
    _readableState?: { endEmitted?: boolean };
  };
  return content.readableEnded || content.destroyed || !!state?.endEmitted;
};

function fromNode(content: Readable): ReadableStream {
  if (isUsed(content))
    invalid(
      "The stream to write was already read or destroyed",
      content.errored ?? undefined,
    );
  const { PassThrough, Readable, pipeline } = stream!;
  // Not directly: toWeb() crashes with text that has to wait, can wait forever
  // for a Duplex, and takes a cut stream of another library for a complete one.
  // It counts pieces, which can be large, so it only holds one of them.
  const source = new PassThrough({ objectMode: true, highWaterMark: 1 });
  pipeline(content, source, () => {});
  return Readable.toWeb(source) as unknown as ReadableStream;
}

/** Closes a stream that nobody will read, since it can hold a file or a
 * connection open. */
export function discard(content: unknown): void {
  const body = content instanceof Response ? content.body : content;
  // It rejects when something else is reading it.
  if (isWebStream(body)) body.cancel().catch(() => {});
  // Not the request of a server, or its client would never get an answer.
  else if (isNodeReadable(body) && !(body as { method?: string }).method)
    body.destroy?.();
}

/** The content as bytes or a stream. It refuses the ones that were already read,
 * since they would be stored as an empty file. */
export async function toBody(
  content: WriteContent,
): Promise<Uint8Array | ReadableStream> {
  const bytes = asBytes(content);
  if (bytes) return bytes;
  if (content instanceof Blob)
    // The size of an S3File of Bun is NaN, so it is streamed.
    return content.size <= PART_SIZE
      ? new Uint8Array(await content.arrayBuffer())
      : content.stream();
  if (content instanceof Response) {
    // An error page is never the file that was asked for.
    if (content.status >= 400)
      invalid(`The Response to write failed with a ${content.status}`);
    if (content.bodyUsed || content.body?.locked)
      invalid("The Response to write was already read");
    return content.body ?? new Uint8Array(0);
  }
  if (isFile(content)) return content.stream();
  if (isWebStream(content)) {
    if (content.locked) invalid("The stream to write is already being read");
    return content;
  }
  if (stream && isNodeReadable(content)) return fromNode(content);
  return invalid(
    "write() needs a string, object, array, Buffer, ArrayBuffer, Blob, Response, stream, or a file from any bucket",
  );
}
