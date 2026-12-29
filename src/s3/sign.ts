import BucketError from "../lib/BucketError.ts";
import { base64ToBytes, sha256hex, toHex } from "../lib/webcrypto.ts";
import {
  basicDate,
  canonicalPath,
  canonicalQuery,
  canonicalRequest,
  scopeOf,
  signature,
  signedHeaders,
} from "../lib/sigv4.ts";
import type { HttpRequest } from "../lib/http.ts";
import type { S3Auth } from "../lib/types.ts";

/** Returns the request with the SigV4 `Authorization` and the headers it
 * covers (host, payload hash, date, session token) filled in. */
export default async function signS3(
  req: HttpRequest,
  auth: S3Auth,
): Promise<HttpRequest> {
  if (!auth.id || !auth.secret)
    throw new BucketError("S3 signing needs an access key id and secret", {
      code: "INVALID_CONFIG",
    });
  const url = new URL(req.url);
  const method = req.method.toUpperCase();
  const body = method === "GET" || method === "HEAD" ? undefined : req.body;
  // The same hash, so a large body is only read once.
  const checksum = req.headers["x-amz-checksum-sha256"];
  const payload = checksum
    ? toHex(base64ToBytes(checksum))
    : await sha256hex(body ?? "");
  const headers: Record<string, string> = {
    ...req.headers,
    // .host (not .hostname) so a non-default port is signed, as MinIO and
    // other S3-compatible endpoints require.
    host: url.host,
    "x-amz-content-sha256": payload,
    "x-amz-date": req.headers["x-amz-date"] || basicDate(),
    ...(auth.sessionToken ? { "x-amz-security-token": auth.sessionToken } : {}),
  };
  const timestamp = headers["x-amz-date"];
  const path = canonicalPath(url.pathname);
  const query = canonicalQuery(url.searchParams);
  // Send the path and query exactly as signed.
  url.pathname = path;
  url.search = query;
  const canonical = canonicalRequest(method, path, query, headers, payload);
  const sig = await signature(auth.secret, timestamp, auth.region, canonical);
  const credential = `${auth.id}/${scopeOf(timestamp, auth.region)}`;
  return {
    ...req,
    url: url.toString(),
    method,
    body,
    headers: {
      ...headers,
      Authorization: `AWS4-HMAC-SHA256 Credential=${credential},SignedHeaders=${signedHeaders(headers)},Signature=${sig}`,
    },
  };
}
