import {
  assertName,
  invalidConfig,
  origin,
  publicOrigin,
} from "../lib/config.ts";
import { env } from "../lib/env.ts";

const {
  AZURE_ACCOUNT: ENV_ACCOUNT,
  AZURE_KEY: ENV_KEY,
  AZURE_URL: ENV_URL,
  AZURE_PUBLIC_URL: ENV_PUBLIC_URL,
  AZURE_CONNECTION_STRING: ENV_CONNECTION_STRING,
} = env;

export interface AzureConfig {
  /** Storage account name (falls back to `AZURE_ACCOUNT`) */
  account?: string;
  /** Base64-encoded storage account key (falls back to `AZURE_KEY`).
   * Omit to use Managed Identity (Azure VMs, App Service, Container Apps, etc.) */
  key?: string;
  /** Override the blob host (falls back to `AZURE_URL`). Use for the Azurite
   * emulator or sovereign clouds, e.g. `http://127.0.0.1:10000/devstoreaccount1`. */
  url?: string;
  /** Full Azure connection string (falls back to `AZURE_CONNECTION_STRING`).
   * When present, its account, key, and BlobEndpoint are used. */
  connectionString?: string;
  /** Public origin the container is served from, e.g. a Front Door domain
   * (falls back to `AZURE_PUBLIC_URL`). Used by `file.publicUrl()`. */
  publicUrl?: string;
}

/** The options, env and connection string, resolved into one place. */
export interface AzureResolved {
  account: string;
  container: string;
  /** "" means Managed Identity. */
  key: string;
  /** Blob host including the account path; "" means the public cloud. */
  url: string;
  publicUrl: string;
}

// The account in a blob URL is the subdomain (`<account>.blob.core.windows.net`)
// or, for path-style emulators, the first path segment
// (`http://127.0.0.1:10000/devstoreaccount1`). Account names are dot-free, so
// both are unambiguous.
function accountFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const seg = u.pathname.replace(/^\/+|\/+$/g, "").split("/")[0];
    return seg || u.hostname.split(".")[0] || "";
  } catch {
    return "";
  }
}

function parseConnectionString(cs: string) {
  const map: Record<string, string> = {};
  for (const part of cs.split(";")) {
    const idx = part.indexOf("=");
    if (idx !== -1) map[part.slice(0, idx)] = part.slice(idx + 1);
  }
  return {
    account: map["AccountName"] ?? "",
    key: map["AccountKey"] ?? "",
    // Honoured by emulators (Azurite) and custom/sovereign clouds. When present
    // it already includes the account path, e.g. http://127.0.0.1:10000/devstoreaccount1
    url: map["BlobEndpoint"],
  };
}

const isBase64 = (text: string): boolean =>
  /^[A-Za-z0-9+/]+={0,2}$/.test(text) &&
  text.replace(/=+$/, "").length % 4 !== 1;

export function resolveConfig(
  container: string,
  config: AzureConfig,
): AzureResolved {
  assertName(
    "Azure container name",
    container,
    "pass it first or set AZURE_CONTAINER",
  );
  // These only work together: all from the config, or all from the environment.
  const passed = [config.account, config.key, config.connectionString].some(
    (value) => value !== undefined,
  );
  const cs = passed ? config.connectionString : ENV_CONNECTION_STRING;
  const parsed = cs ? parseConnectionString(cs) : null;
  if (parsed && !(parsed.account && parsed.key))
    invalidConfig(
      "Azure connection string needs an AccountName and an AccountKey",
    );
  // A connection string carries its own account; an explicit one must match.
  if (parsed && config.account && config.account !== parsed.account)
    invalidConfig(
      `Azure account "${config.account}" does not match the AccountName "${parsed.account}" in the connection string`,
    );
  const account = parsed
    ? parsed.account
    : ((passed ? config.account : ENV_ACCOUNT) ?? "");
  const key = parsed ? parsed.key : ((passed ? config.key : ENV_KEY) ?? "");
  if (passed && !parsed && !account)
    invalidConfig(
      'Azure needs an "account" when passing a "key". ' +
        "Pass neither to read both from the environment.",
    );
  if (config.key === "")
    invalidConfig(
      'Azure "key" is empty. Leave it out to use Managed Identity.',
    );
  const url = origin(
    "Azure url",
    parsed ? config.url || parsed.url : (config.url ?? ENV_URL),
  );
  if (account) assertName("Azure account", account);
  else if (key || !url)
    invalidConfig('Azure needs an "account", as an option or in AZURE_ACCOUNT');
  if (key && !isBase64(key))
    invalidConfig("Azure key must be the base64 text that Azure gives you");
  // A custom url embeds the account, so make sure it agrees with the account.
  if (url && account) {
    const derived = accountFromUrl(url);
    if (derived && derived !== account)
      invalidConfig(
        `Azure account "${account}" does not match the account in url "${url}"`,
      );
  }
  return {
    account,
    container,
    key,
    url,
    publicUrl: publicOrigin(
      "Azure publicUrl",
      config.publicUrl ?? ENV_PUBLIC_URL,
    ),
  };
}
