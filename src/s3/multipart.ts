// S3-protocol multipart upload (AWS S3 and Cloudflare R2 share it):
// CreateMultipartUpload → UploadPart × n → CompleteMultipartUpload, with
// AbortMultipartUpload on any failure so no billed orphan parts remain.

import BucketError from "../lib/BucketError.ts";
import { sha256base64 } from "../lib/webcrypto.ts";
import { escapeXml, extractTags, getTag, unescapeXml } from "../lib/xml.ts";
import { pool } from "../lib/pool.ts";
import { PART_SIZE, type ChunkedUpload } from "../lib/chunkedWritable.ts";
import {
  cleanupSignal,
  retry,
  type Http,
  type SendOptions,
} from "../lib/http.ts";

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
  /** Cancels the upload. Not used by abort(), which has to clean up
   * precisely because the signal already fired. */
  signal?: AbortSignal;
}

/** The header that Amazon needs for the uploads to a bucket with Object Lock. */
export const checksum = async (data: Uint8Array) => ({
  "x-amz-checksum-sha256": await sha256base64(data),
});

function request(
  o: S3UploadOptions,
  method: string,
  query: Record<string, string>,
  options: SendOptions = {},
): Promise<Response> {
  const url = new URL(o.url);
  for (const [key, value] of Object.entries(query))
    url.searchParams.set(key, value);
  return o.http.send(method, url.toString(), {
    signal: o.signal,
    what: "multipart",
    ...options,
  });
}

/** The ones that S3 can send after answering 200, which may work later. */
export const TEMPORARY: Record<string, number> = {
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
  const headers = {
    ...o.headers,
    ...(o.checksums && { "x-amz-checksum-algorithm": "SHA256" }),
  };
  const res = await request(o, "POST", { uploads: "" }, { headers });
  const uploadId = unescapeXml(getTag(await res.text(), "UploadId"));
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
  await retry(
    async () => {
      try {
        const res = await request(o, "POST", { uploadId }, { body, tries: 1 });
        assertDone(await res.text(), o.provider, "multipart complete");
      } catch (err) {
        // The first try did finish it, and only its answer was lost.
        const gone = err instanceof BucketError && err.status === 404;
        if (retrying && gone && (await isStored().catch(() => false))) return;
        retrying = true;
        throw err;
      }
    },
    { signal: o.signal },
  );
}

async function abort(o: S3UploadOptions, uploadId: string): Promise<void> {
  // It has to run after an abort too, or the parts stay open and billed.
  await request(o, "DELETE", { uploadId }, { signal: cleanupSignal() });
}

const partXml = (n: number, etag: string, sum?: string): string =>
  `<Part><PartNumber>${n}</PartNumber><ETag>${escapeXml(etag)}</ETag>` +
  `${sum ? `<ChecksumSHA256>${sum}</ChecksumSHA256>` : ""}</Part>`;

export default function multipartS3(
  o: S3UploadOptions,
): ChunkedUpload<string, string> {
  let size = 0;
  return {
    partSize: PART_SIZE,
    start: () => start(o),

    async part(uploadId, n, data) {
      const headers = o.checksums ? await checksum(data) : undefined;
      const query = { partNumber: String(n), uploadId };
      const res = await request(o, "PUT", query, { body: data, headers });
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
    const headers = {
      "x-amz-copy-source": source,
      "x-amz-copy-source-range": `bytes=${from}-${to}`,
    };
    const res = await request(o, "PUT", query, { headers, tries: 1 });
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
      await retry(() => copyPart(n), { signal: o.signal }).catch((e) =>
        errors.push(e),
      );
    });
    if (errors.length) throw errors[0];
    await check();
    await finish(o, uploadId, parts, size);
  } catch (err) {
    await abort(o, uploadId).catch(() => {});
    throw err;
  }
}
