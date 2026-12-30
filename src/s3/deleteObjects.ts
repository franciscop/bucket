// The S3 bulk delete, which S3, R2 and Backblaze all answer.
import BucketError, { type FailedFile } from "../lib/BucketError.ts";
import type { Http } from "../lib/http.ts";
import type { BucketFile } from "../lib/types.ts";
import { sha256base64 } from "../lib/webcrypto.ts";
import { TEMPORARY } from "./multipart.ts";
import { escapeXml, extractTags, getTag, unescapeXml } from "../lib/xml.ts";

/** The most files that one request can delete. */
export const MAX_DELETE = 1000;

/** Deletes up to MAX_DELETE files in one request, returning the ones that were
 * not removed. Rejects when the request itself fails. */
export default async function deleteObjects(
  files: BucketFile[],
  options: { provider: string; http: Http; url: string; signal?: AbortSignal },
): Promise<FailedFile[]> {
  const { provider, http, url, signal } = options;
  const keys = files.map(
    (f) => `<Object><Key>${escapeXml(f.path)}</Key></Object>`,
  );
  const body = `<Delete>${keys.join("")}</Delete>`;
  const res = await http.post(`${url}?delete=`, {
    body,
    // Required body integrity header; S3/R2/MinIO 400 without it.
    headers: { "x-amz-checksum-sha256": await sha256base64(body) },
    signal,
    what: "delete",
    tries: 1,
  });
  const xml = await res.text();
  const key = (tag: string) => unescapeXml(getTag(tag, "Key"));
  const deleted = new Set(extractTags(xml, "Deleted").map(key));
  const errors = new Map(
    extractTags(xml, "Error").map((tag) => [key(tag), getTag(tag, "Code")]),
  );
  const failed: FailedFile[] = [];
  for (const file of files) {
    const code = errors.get(file.path);
    if (deleted.has(file.path) || code === "NoSuchKey") continue;
    const error = new BucketError(code || "not confirmed as removed", {
      provider,
      status: TEMPORARY[code ?? ""],
      code: code === "AccessDenied" ? "FORBIDDEN" : "UNKNOWN",
    });
    failed.push({ file, error });
  }
  return failed;
}
