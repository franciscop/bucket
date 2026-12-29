// What write() accepts, turned into bytes or into a web stream.
import type { Readable } from "node:stream";
import { asBytes } from "./bytes.ts";
import BucketError from "./BucketError.ts";
import { stream } from "./node.ts";
import type { BucketFile, WriteContent } from "./types.ts";

const invalid = (message: string, cause?: unknown): never => {
  throw new BucketError(message, { code: "INVALID_CONTENT", cause });
};

/** Whether it is a file, from this library or anything with its methods. */
export const isFile = (content: unknown): content is BucketFile =>
  typeof (content as BucketFile)?.info === "function";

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
  if (content instanceof Readable)
    return Readable.toWeb(content) as unknown as ReadableStream;
  // Reading it directly would take one that was cut for a complete one.
  const source = new PassThrough({ objectMode: true });
  pipeline(content, source, () => {});
  return Readable.toWeb(source) as unknown as ReadableStream;
}

/** The content as bytes or a stream. It refuses the ones that were already read,
 * since they would be stored as an empty file. */
export async function toBody(
  content: WriteContent,
): Promise<Uint8Array | ReadableStream> {
  const bytes = asBytes(content);
  if (bytes) return bytes;
  if (content instanceof Blob)
    return new Uint8Array(await content.arrayBuffer());
  if (content instanceof Response) {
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
    "write() needs a string, Buffer, ArrayBuffer, Blob, Response, stream, or a file from any bucket",
  );
}
