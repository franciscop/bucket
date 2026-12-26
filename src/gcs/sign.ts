import {
  sha256hex,
  importRsaPkcs8,
  rsaSha256,
  toHex,
} from "../lib/webcrypto.ts";
import { encodeKey } from "../lib/urls.ts";
import { basicDate, canonicalRequest } from "../lib/sigv4.ts";
import type { GCSAuth } from "./auth.ts";

export interface PresignGCSOptions {
  /** API origin, e.g. `https://storage.googleapis.com` or an emulator. */
  url: string;
  bucket: string;
  /** Object key. */
  path: string;
  auth: GCSAuth;
  method: "GET" | "PUT";
  /** Seconds until the URL expires. */
  expires: number;
}

// GCS V4 presigned URL
export async function presignGCS({
  url,
  bucket,
  path: key,
  auth,
  method,
  expires,
}: PresignGCSOptions): Promise<string> {
  const timestamp = basicDate();
  const scope = `${timestamp.slice(0, 8)}/auto/storage/goog4_request`;
  const host = new URL(url).host;
  const path = `/${bucket}/${encodeKey(key)}`;

  const params = new URLSearchParams({
    "X-Goog-Algorithm": "GOOG4-RSA-SHA256",
    "X-Goog-Credential": `${auth.clientEmail}/${scope}`,
    "X-Goog-Date": timestamp,
    "X-Goog-Expires": String(expires),
    "X-Goog-SignedHeaders": "host",
  });
  params.sort();

  const canonical = canonicalRequest(
    method,
    path,
    params.toString(),
    { host },
    "UNSIGNED-PAYLOAD",
  );
  const stringToSign = [
    "GOOG4-RSA-SHA256",
    timestamp,
    scope,
    await sha256hex(canonical),
  ].join("\n");

  const signer = await importRsaPkcs8(auth.privateKey);
  const signature = toHex(await rsaSha256(signer, stringToSign));

  params.set("X-Goog-Signature", signature);
  return `${url.replace(/\/+$/, "")}${path}?${params}`;
}
