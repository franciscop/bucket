// S3-protocol multipart upload (AWS S3 and Cloudflare R2 share it):
// CreateMultipartUpload → UploadPart × n → CompleteMultipartUpload, with
// AbortMultipartUpload on any failure so no billed orphan parts remain.

import BucketError from "../lib/BucketError.ts";
import { sha256base64 } from "../lib/webcrypto.ts";
import { escapeXml, extractTags, getTag, unescapeXml } from "../lib/xml.ts";
import { pool } from "../lib/pool.ts";
import { PART_SIZE, type ChunkedTarget } from "../lib/chunkedWritable.ts";
import { retry, type Http } from "../lib/http.ts";

export interface S3UploadOptions {
  provider: string;
  /** The object's URL; each multipart call adds its own query to it. */
  url: string;
  http: Http;
  /** Content headers (type, cache-control, disposition, x-amz-meta-*) set
   * on the create call; S3 applies them to the assembled object. */
  headers: Record<string, string>;
  /** Sends the checksum of each part too. */
  checksums?: boolean;
  /** Cancels the upload. Never passed to abort(), which has to clean up
   * precisely because the signal already fired. */
  signal?: AbortSignal;
}

export interface S3MultipartOptions extends S3UploadOptions {
  single: (data: Uint8Array) => Promise<void>;
}

/** The header that Amazon needs for the uploads to a bucket with Object Lock. */
export const checksum = async (data: Uint8Array) => ({
  "x-amz-checksum-sha256": await sha256base64(data),
});

function request(
  o: S3UploadOptions,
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

async function start(o: S3UploadOptions): Promise<string> {
  const res = await request(o, "POST", { uploads: "" }, undefined, {
    ...o.headers,
    ...(o.checksums && { "x-amz-checksum-algorithm": "SHA256" }),
  });
  const uploadId = getTag(await res.text(), "UploadId");
  if (!uploadId)
    throw new BucketError(`${o.provider} multipart start: no UploadId`, {
      provider: o.provider,
    });
  return uploadId;
}

/** Joins the parts into the file, which has `size` bytes. */
async function finish(
  o: S3UploadOptions,
  uploadId: string,
  parts: string[],
  size: number,
): Promise<void> {
  const body = `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`;
  /** Whether the file is there, with the size of this upload. */
  const isStored = async () => {
    const res = await o.http.head(o.url, { signal: o.signal });
    return Number(res.headers.get("content-length")) === size;
  };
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
}

async function abort(o: S3UploadOptions, uploadId: string): Promise<void> {
  // No signal: this is the cleanup for an already-aborted upload, so it
  // has to run or the parts stay open and billed.
  await request({ ...o, signal: undefined }, "DELETE", { uploadId });
}

const partXml = (n: number, etag: string, sum?: string): string =>
  `<Part><PartNumber>${n}</PartNumber><ETag>${escapeXml(etag)}</ETag>` +
  `${sum ? `<ChecksumSHA256>${sum}</ChecksumSHA256>` : ""}</Part>`;

export default function multipartS3(
  o: S3MultipartOptions,
): ChunkedTarget<string, string> {
  let size = 0;
  return {
    partSize: PART_SIZE,
    single: o.single,
    start: () => start(o),

    async part(uploadId, n, data) {
      const headers = o.checksums ? await checksum(data) : undefined;
      const query = { partNumber: String(n), uploadId };
      const res = await request(o, "PUT", query, data, headers);
      const etag = res.headers.get("etag") ?? "";
      await res.text();
      size += data.length;
      return partXml(n, etag, headers?.["x-amz-checksum-sha256"]);
    },

    finish: (uploadId, parts) => finish(o, uploadId, parts, size),
    abort: (uploadId) => abort(o, uploadId),
  };
}

const COPY_SIZE = 1024 ** 3;
const MAX_PARTS = 10_000;
const MAX_COPIES = 5;

/** Copies a file of `size` bytes in parts, all of it within the service.
 * `check` runs before joining them, and can still throw to stop it. */
export async function copyInParts(
  o: S3UploadOptions,
  source: string,
  size: number,
  check: () => Promise<void>,
): Promise<void> {
  const partSize = Math.max(COPY_SIZE, Math.ceil(size / MAX_PARTS));
  const count = Math.ceil(size / partSize);
  const parts: string[] = [];
  const uploadId = await start(o);
  const copyPart = async (n: number) => {
    const from = (n - 1) * partSize;
    const to = Math.min(from + partSize, size) - 1;
    const query = { partNumber: String(n), uploadId };
    const res = await request(o, "PUT", query, undefined, {
      "x-amz-copy-source": source,
      "x-amz-copy-source-range": `bytes=${from}-${to}`,
    });
    const xml = await res.text();
    assertDone(xml, o.provider, "COPY");
    const etag = unescapeXml(getTag(xml, "ETag"));
    parts[n - 1] = partXml(n, etag);
  };
  try {
    const errors: unknown[] = [];
    const numbers = Array.from({ length: count }, (_, i) => i + 1);
    // Waits for the ones already sent, since any that arrives after the abort
    // stays there and is billed.
    await pool(numbers, MAX_COPIES, async (n) => {
      if (errors.length) return;
      await retry(() => copyPart(n), o.signal).catch((e) => errors.push(e));
    });
    if (errors.length) throw errors[0];
    await check();
    await finish(o, uploadId, parts, size);
  } catch (err) {
    await abort(o, uploadId).catch(() => {});
    throw err;
  }
}
