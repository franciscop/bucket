import BucketError from "../lib/BucketError.ts";
import { encodeKey } from "../lib/urls.ts";
import { hmacSha256, base64ToBytes, toBase64 } from "../lib/webcrypto.ts";

export interface AzureAuth {
  account: string;
  key: string; // base64-encoded account key
}

const plainDate = (): string => new Date().toUTCString();

/** Azure sorts in English, and by default it is in the computer's language. */
const byName = ([a]: [string, string], [b]: [string, string]): number =>
  a.toLowerCase().localeCompare(b.toLowerCase(), "en");

function canonicalHeaders(headers: Record<string, string>): string {
  return Object.entries(headers)
    .filter(([k]) => k.toLowerCase().startsWith("x-ms-"))
    .sort(byName)
    .map(([k, v]) => `${k.toLowerCase()}:${v.trim()}`)
    .join("\n");
}

// `path` is the URL's own path. Emulators and path-style endpoints keep the
// account in it, so there it is repeated.
function canonicalResource(
  account: string,
  path: string,
  params: Record<string, string> = {},
): string {
  const base = `/${account}${path.startsWith("/") ? path : "/" + path}`;
  const sorted = Object.entries(params)
    .sort(byName)
    .map(([k, v]) => `\n${k}:${v}`)
    .join("");
  return base + sorted;
}

/** Signs the headers. All of them have to be in, also `x-ms-version`. */
export async function signAzure(
  method: string,
  path: string,
  headers: Record<string, string>,
  auth: AzureAuth,
  params: Record<string, string> = {},
): Promise<Record<string, string>> {
  const date = plainDate();
  const allHeaders: Record<string, string> = {
    ...headers,
    "x-ms-date": date,
  };

  const contentLength = allHeaders["Content-Length"] ?? "";
  const contentType = allHeaders["Content-Type"] ?? "";

  const stringToSign = [
    method.toUpperCase(),
    "", // Content-Encoding
    "", // Content-Language
    contentLength === "0" ? "" : contentLength,
    "", // Content-MD5
    contentType,
    "", // Date (use x-ms-date instead)
    "", // If-Modified-Since
    "", // If-Match
    "", // If-None-Match
    "", // If-Unmodified-Since
    "", // Range
    canonicalHeaders(allHeaders),
    canonicalResource(auth.account, path, params),
  ].join("\n");

  const signature = toBase64(
    await hmacSha256(base64ToBytes(auth.key), stringToSign),
  );

  return {
    ...allHeaders,
    Authorization: `SharedKey ${auth.account}:${signature}`,
  };
}

export interface PresignAzureOptions {
  /** Blob host including any account path, e.g. an Azurite endpoint. */
  url: string;
  account: string;
  container: string;
  /** Blob name. */
  path: string;
  /** Base64-encoded account key. */
  key: string;
  permission: "r" | "w";
  /** Seconds until the URL expires. */
  expires: number;
}

export async function presignAzure({
  url,
  account,
  container,
  path,
  key,
  permission,
  expires,
}: PresignAzureOptions): Promise<string> {
  // The signed text has one field per line, so the name could forge the others
  // and make the URL work for another file.
  if (/[\r\n]/.test(path))
    throw new BucketError(
      `Azure cannot sign a URL for a name with line breaks: ${JSON.stringify(path)}`,
      { provider: "Azure", code: "INVALID_PATH" },
    );
  const expiry = new Date(Date.now() + expires * 1000);
  const end = expiry.toISOString().replace(/\.\d+Z$/, "Z");

  // The resource names the blob unencoded; only the returned URL is encoded.
  const canonicalizedResource = `/blob/${account}/${container}/${path}`;
  // An http endpoint (Azurite) cannot serve an https-only SAS.
  const protocol = url.startsWith("https:") ? "https" : "https,http";

  const stringToSign = [
    permission,
    "", // no start, or a clock ahead of Azure's makes a URL not valid yet
    end,
    canonicalizedResource,
    "", // identifier
    "", // ip
    protocol,
    "2020-10-02",
    "b", // signedResource: blob
    "", // snapshot (no encryption scope line before version 2020-12-06)
    "", // rscc
    "", // rscd
    "", // rsce
    "", // rscl
    "", // rsct
  ].join("\n");

  const signature = toBase64(
    await hmacSha256(base64ToBytes(key), stringToSign),
  );

  const params = new URLSearchParams({
    sv: "2020-10-02",
    se: end,
    sr: "b",
    sp: permission,
    spr: protocol,
    sig: signature,
  });

  return `${url.replace(/\/+$/, "")}/${container}/${encodeKey(path)}?${params}`;
}
