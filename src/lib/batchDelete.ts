// Many deletes in a single request, for Azure and Google Cloud. Each part of the
// body is the text of a request, and each part of the answer is a response.
import { throwIfAborted } from "./abort.ts";
import { isTransient, type Http, type HttpRequest } from "./http.ts";
import { pool } from "./pool.ts";
import type { BucketFile } from "./types.ts";

/** Requests at once, each one with many files. */
const MAX_BATCHES = 5;

export interface BatchOptions<F> {
  http: Http;
  /** Where to send the batches. */
  url: string;
  /** The most files that one request can delete. */
  max: number;
  /** The request that deletes a single file. */
  part: (file: F) => HttpRequest | Promise<HttpRequest>;
  signal?: AbortSignal;
}

/** The status for each Content-ID in the answer. */
function statuses(type: string, body: string): Map<number, number> {
  const found = new Map<number, number>();
  const boundary = /boundary="?([^";]+)/i.exec(type)?.[1].trim();
  if (!boundary) return found;
  for (const part of body.split(`--${boundary}`)) {
    const [head, response = ""] = part.trimStart().split(/\r?\n\r?\n/, 2);
    // Google answers response-1 to the id 1.
    const id = /^content-id:\s*<?(?:response-)?(\d+)>?\s*$/im.exec(head);
    const status = /^HTTP\/[\d.]+ (\d{3})/.exec(response.trimStart());
    if (id && status) found.set(Number(id[1]), Number(status[1]));
  }
  return found;
}

async function sendBatch<F>(files: F[], options: BatchOptions<F>) {
  const { http, url, part, signal } = options;
  const boundary = `batch_${crypto.randomUUID()}`;
  const parts = await Promise.all(
    files.map(async (file, id) => {
      const req = await part(file);
      const headers = Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`);
      return [
        `--${boundary}`,
        "Content-Type: application/http",
        "Content-Transfer-Encoding: binary",
        `Content-ID: ${id}`,
        "",
        `${req.method} ${new URL(req.url).pathname} HTTP/1.1`,
        ...headers,
        // An empty line ends the request, and the next one is the separator's.
        "",
        "",
        "",
      ].join("\r\n");
    }),
  );
  const res = await http.post(url, {
    headers: { "Content-Type": `multipart/mixed; boundary=${boundary}` },
    body: `${parts.join("")}--${boundary}--\r\n`,
    signal,
    what: "batch delete",
  });
  const type = res.headers.get("content-type") ?? "";
  const found = statuses(type, await res.text());
  return files.filter((_, id) => {
    const status = found.get(id) ?? 0;
    return status !== 404 && (status < 200 || status > 299);
  });
}

/** Deletes the files in batches, returning the ones that may still be there. */
export async function batchDelete<F extends BucketFile>(
  files: F[],
  options: BatchOptions<F>,
): Promise<F[]> {
  const { max, signal } = options;
  const batches: F[][] = [];
  for (let i = 0; i < files.length; i += max)
    batches.push(files.slice(i, i + max));
  const left: F[] = [];
  let refused = false;
  await pool(batches, MAX_BATCHES, async (batch) => {
    let missed = batch;
    // A single file has nothing to gain.
    if (!refused && batch.length > 1)
      try {
        missed = await sendBatch(batch, options);
      } catch (err) {
        throwIfAborted(signal);
        // Refused, so the next batches would be too.
        refused ||= !isTransient(err);
      }
    for (const file of missed) left.push(file);
  });
  return left;
}
