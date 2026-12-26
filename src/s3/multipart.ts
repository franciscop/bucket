// S3-protocol multipart upload (AWS S3 and Cloudflare R2 share it):
// CreateMultipartUpload → UploadPart × n → CompleteMultipartUpload, with
// AbortMultipartUpload on any failure so no billed orphan parts remain.

import BucketError from "../lib/BucketError.ts";
import { escapeXml, extractTags, getTag } from "../lib/xml.ts";
import { PART_SIZE, type ChunkedTarget } from "../lib/chunkedWritable.ts";
import { retry, type Http } from "../lib/http.ts";

export interface S3MultipartOptions {
  provider: string;
  /** The object's URL; each multipart call adds its own query to it. */
  url: string;
  http: Http;
  /** Content headers (type, cache-control, disposition, x-amz-meta-*) set
   * on the create call; S3 applies them to the assembled object. */
  headers: Record<string, string>;
  single: (data: Uint8Array) => Promise<void>;
  /** Cancels the upload. Never passed to abort(), which has to clean up
   * precisely because the signal already fired. */
  signal?: AbortSignal;
}

function request(
  o: S3MultipartOptions,
  method: string,
  query: Record<string, string>,
  body?: Uint8Array | string,
  headers: Record<string, string> = {},
): Promise<Response> {
  const url = new URL(o.url);
  for (const [key, value] of Object.entries(query))
    url.searchParams.set(key, value);
  return o.http.send(method, url.toString(), {
    body,
    headers,
    signal: o.signal,
    what: "multipart",
  });
}

/** The ones that S3 can send after answering 200, which may work later. */
const TEMPORARY: Record<string, number> = {
  InternalError: 500,
  ServiceUnavailable: 503,
  SlowDown: 503,
};

/** S3 can answer 200 with an <Error> body, so only the body tells. */
export function assertDone(xml: string, provider: string, what: string): void {
  if (!extractTags(xml, "Error").length) return;
  const code = getTag(xml, "Code");
  throw new BucketError(
    `${provider} ${what} error: ${getTag(xml, "Message") || code}`,
    { provider, status: TEMPORARY[code] },
  );
}

export default function multipartS3(
  o: S3MultipartOptions,
): ChunkedTarget<string, string> {
  let size = 0;
  /** Whether the file is there, with the size of this upload. */
  const isStored = async () => {
    const res = await o.http.head(o.url, { signal: o.signal });
    return Number(res.headers.get("content-length")) === size;
  };

  return {
    partSize: PART_SIZE,
    single: o.single,

    async start() {
      const res = await request(
        o,
        "POST",
        { uploads: "" },
        undefined,
        o.headers,
      );
      const uploadId = getTag(await res.text(), "UploadId");
      if (!uploadId)
        throw new BucketError(`${o.provider} multipart start: no UploadId`, {
          provider: o.provider,
        });
      return uploadId;
    },

    async part(uploadId, n, data) {
      const res = await request(
        o,
        "PUT",
        { partNumber: String(n), uploadId },
        data,
      );
      const etag = res.headers.get("etag") ?? "";
      await res.text();
      size += data.length;
      return etag;
    },

    async finish(uploadId, etags) {
      const body =
        "<CompleteMultipartUpload>" +
        etags
          .map(
            (etag, i) =>
              `<Part><PartNumber>${i + 1}</PartNumber><ETag>${escapeXml(etag)}</ETag></Part>`,
          )
          .join("") +
        "</CompleteMultipartUpload>";
      let retrying = false;
      await retry(async () => {
        try {
          const res = await request(o, "POST", { uploadId }, body);
          assertDone(await res.text(), o.provider, "multipart complete");
        } catch (err) {
          // The first try did finish it, and only its answer was lost.
          const gone = err instanceof BucketError && err.status === 404;
          if (retrying && gone && (await isStored().catch(() => false))) return;
          retrying = true;
          throw err;
        }
      }, o.signal);
    },

    async abort(uploadId) {
      // No signal: this is the cleanup for an already-aborted upload, so it
      // has to run or the parts stay open and billed.
      await request({ ...o, signal: undefined }, "DELETE", { uploadId });
    },
  };
}
