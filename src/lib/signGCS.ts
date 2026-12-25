import {
  sha256hex,
  importRsaPkcs8,
  rsaSha256,
  toHex,
  toBase64Url,
} from "./webcrypto.ts";
import BucketError from "./BucketError.ts";
import { encodeKey } from "./encodeKey.ts";
import { request } from "./http.ts";
import { basicDate, canonicalRequest } from "./sigv4.ts";

export interface GCSAuth {
  clientEmail: string;
  privateKey: string; // PEM
}

const enc = new TextEncoder();
const b64urlJson = (o: unknown): string =>
  toBase64Url(enc.encode(JSON.stringify(o)));

interface TokenResponse {
  access_token: string;
  expires_in?: number;
}

/** The token and when to replace it, a minute before it expires. */
const withExpiry = (data: TokenResponse): [string, number] => [
  data.access_token,
  Date.now() + ((data.expires_in ?? 3600) - 60) * 1000,
];

// Create a signed JWT and exchange it for an OAuth2 access token
export async function getAccessToken(auth: GCSAuth): Promise<[string, number]> {
  const now = Math.floor(Date.now() / 1000);
  const header = b64urlJson({ alg: "RS256", typ: "JWT" });
  const payload = b64urlJson({
    iss: auth.clientEmail,
    scope: "https://www.googleapis.com/auth/devstorage.read_write",
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now,
  });

  const key = await importRsaPkcs8(auth.privateKey);
  const signature = toBase64Url(await rsaSha256(key, `${header}.${payload}`));
  const jwt = `${header}.${payload}.${signature}`;

  const res = await request(
    "GCS",
    "token",
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }),
    },
  );
  if (!res.ok)
    throw new BucketError("GCS token exchange failed: " + res.status, {
      provider: "GCS",
      status: res.status,
      code: "UNAUTHORIZED",
    });
  return withExpiry((await res.json()) as TokenResponse);
}

// Get an access token from the GCP metadata server (Cloud Run, GKE, etc.). It
// hands out cached tokens, so one can have only a few minutes left.
export async function getMetadataToken(): Promise<[string, number]> {
  const res = await request(
    "GCS",
    "metadata token",
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { headers: { "Metadata-Flavor": "Google" } },
  );
  if (!res.ok)
    throw new BucketError("GCS metadata server error: " + res.status, {
      provider: "GCS",
      status: res.status,
      code: "UNAUTHORIZED",
    });
  return withExpiry((await res.json()) as TokenResponse);
}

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
  const path = `/${bucket}/${encodeKey(key.replace(/^\//, ""))}`;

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
