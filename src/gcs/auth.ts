import BucketError from "../lib/BucketError.ts";
import { invalidConfig } from "../lib/config.ts";
import { env } from "../lib/env.ts";
import { oauthError, readToken, request } from "../lib/http.ts";
import { fs } from "../lib/node.ts";
import { importRsaPkcs8, rsaSha256, toBase64Url } from "../lib/webcrypto.ts";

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

/** The private key, ready to sign with. */
export const importKey = (auth: GCSAuth): Promise<CryptoKey> =>
  importRsaPkcs8(auth.privateKey).catch(() =>
    invalidConfig(
      'The GCS private key is not valid. It has to be the whole "private_key" of the JSON file, without the quotes around it',
    ),
  );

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

  const key = await importKey(auth);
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
  if (!res.ok) throw await oauthError("GCS", "GCS token exchange failed", res);
  return withExpiry(await readToken<TokenResponse>("GCS", res));
}

// Get an access token from the GCP metadata server (Cloud Run, GKE, etc.). It
// hands out cached tokens, so one can have only a few minutes left.
export async function getMetadataToken(): Promise<[string, number]> {
  const res = await request(
    "GCS",
    "metadata token",
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { headers: { "Metadata-Flavor": "Google" } },
  ).catch((err) => {
    throw new BucketError(
      'GCS needs a "clientEmail" and "privateKey" as options, GOOGLE_APPLICATION_CREDENTIALS in the environment, or a service account when it runs on Google Cloud',
      { provider: "GCS", code: "NETWORK", cause: err },
    );
  });
  if (!res.ok) throw await oauthError("GCS", "GCS metadata server error", res);
  return withExpiry(await readToken<TokenResponse>("GCS", res));
}

function readServiceAccount(path: string): GCSAuth {
  if (!fs)
    return invalidConfig(
      "GOOGLE_APPLICATION_CREDENTIALS needs Node's fs module to read the file",
    );
  let json: { client_email?: string; private_key?: string } | null = null;
  try {
    json = JSON.parse(fs.readFileSync(path, "utf-8"));
  } catch (err) {
    // Not the parser's message, which can quote the key.
    const code = (err as NodeJS.ErrnoException).code ?? "it is not valid JSON";
    invalidConfig(
      `GOOGLE_APPLICATION_CREDENTIALS could not be read from "${path}": ${code}`,
    );
  }
  if (!json?.client_email || !json.private_key)
    return invalidConfig(
      `GOOGLE_APPLICATION_CREDENTIALS must be a service account file, with a "client_email" and "private_key"; "${path}" is not`,
    );
  return {
    clientEmail: json.client_email,
    privateKey: lineBreaks(json.private_key),
  };
}

const lineBreaks = (key: string) => key.replace(/\\n/g, "\n");

/** The service account to sign with, or null to use the metadata server. */
export function loadAuth(own: Partial<GCSAuth>): GCSAuth | null {
  if (own.clientEmail !== undefined || own.privateKey !== undefined) {
    if (!own.clientEmail || !own.privateKey)
      return invalidConfig(
        'GCS needs both "clientEmail" and "privateKey" when passing any of them. ' +
          "Pass neither to read them from the environment.",
      );
    return {
      clientEmail: own.clientEmail,
      privateKey: lineBreaks(own.privateKey),
    };
  }
  const credPath = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (credPath) return readServiceAccount(credPath);
  // Individual environment variables, for some platforms (Vercel, Railway, etc.)
  const { GCS_CLIENT_EMAIL: clientEmail, GCS_PRIVATE_KEY: privateKey } = env;
  if (clientEmail && privateKey)
    return { clientEmail, privateKey: lineBreaks(privateKey) };
  if (clientEmail || privateKey)
    invalidConfig("GCS needs both GCS_CLIENT_EMAIL and GCS_PRIVATE_KEY");
  // GCP metadata server: Cloud Run, GKE, Compute Engine, etc.
  return null;
}
