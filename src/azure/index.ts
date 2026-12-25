import { signAzure, accountPathPrefix } from "../lib/signAzure.ts";
import { toBytes } from "../lib/bytes.ts";
import { unescapeXml, extractTags, getTag } from "../lib/xml.ts";
import BucketError from "../lib/BucketError.ts";
import { scope } from "../lib/prefix.ts";
import { throwIfAborted, type ReadOptions } from "../lib/abort.ts";
import { Http, request } from "../lib/http.ts";
import {
  assertName,
  invalidConfig,
  origin,
  publicOrigin,
} from "../lib/config.ts";
import { TokenCache } from "../lib/TokenCache.ts";
import { BaseBucket } from "../lib/base.ts";
import type { BucketInfo } from "../lib/types.ts";
import { AzureFile, type AzureContext, type AzureFileAuth } from "./File.ts";
import { env } from "../lib/env.ts";

const {
  AZURE_ACCOUNT: ENV_ACCOUNT,
  AZURE_CONTAINER: ENV_CONTAINER,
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
interface AzureResolved {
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

function resolveConfig(container: string, config: AzureConfig): AzureResolved {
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

async function fetchIdentityToken(): Promise<[string, number]> {
  const res = await request(
    "AZURE",
    "identity token",
    "http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://storage.azure.com/",
    { headers: { Metadata: "true" } },
  );
  if (!res.ok)
    throw new BucketError("Azure Managed Identity token fetch failed", {
      provider: "AZURE",
      status: res.status,
      code: "UNAUTHORIZED",
    });
  const data = (await res.json()) as {
    access_token: string;
    expires_in: string;
  };
  const expiry = Date.now() + (parseInt(data.expires_in) - 60) * 1000;
  return [data.access_token, expiry];
}

function azureContext(config: AzureResolved): AzureContext {
  const { account, container, key, publicUrl } = config;
  const token = new TokenCache(fetchIdentityToken);
  const auth: AzureFileAuth = key
    ? { type: "shared-key", key }
    : { type: "managed-identity", getToken: () => token.get() };
  // Default to the public cloud host; an explicit url (emulator, custom
  // or sovereign cloud) overrides it and already includes the account path.
  const host = config.url || `https://${account}.blob.core.windows.net`;
  return {
    provider: "AZURE",
    prefix: "",
    publicUrl,
    account,
    container,
    url: host,
    auth,
    http: new Http({
      provider: "AZURE",
      authorize: async (req) => {
        const u = new URL(req.url);
        const params = Object.fromEntries(u.searchParams);
        const headers = {
          ...req.headers,
          ...(req.body !== undefined
            ? { "Content-Length": String(toBytes(req.body).byteLength) }
            : {}),
        };
        if (auth.type === "shared-key") {
          // SharedKey signs the canonical resource, which is the account path
          // plus the container and blob, and every query parameter.
          const path = u.pathname.replace(accountPathPrefix(host), "");
          return {
            ...req,
            headers: await signAzure(
              req.method,
              `${accountPathPrefix(host)}${path}`,
              headers,
              { account, key: auth.key },
              Object.keys(params).length ? params : undefined,
            ),
          };
        }
        return {
          ...req,
          headers: {
            ...headers,
            "x-ms-date": new Date().toUTCString(),
            "x-ms-version": "2020-10-02",
            Authorization: `Bearer ${await token.get()}`,
          },
        };
      },
    }),
  };
}

class AzureBucket extends BaseBucket<AzureContext, AzureFile> {
  readonly type = "AZURE";

  protected make(key: string): AzureFile {
    return new AzureFile(key, this.ctx);
  }

  async info(opts?: ReadOptions): Promise<BucketInfo> {
    throwIfAborted(opts?.signal);
    const { account, container, url } = this.ctx;
    return {
      type: this.type,
      name: container,
      url: `${url}/${container}`,
      id: account,
    };
  }

  protected async *pages(filter?: RegExp, opts?: ReadOptions) {
    let marker: string | undefined;
    const s = scope(this.ctx.prefix, filter);
    const { container, url } = this.ctx;
    do {
      const params: Record<string, string> = {
        restype: "container",
        comp: "list",
        ...(s.query ? { prefix: s.query } : {}),
        ...(marker ? { marker } : {}),
      };
      const res = await this.ctx.http.get(
        `${url}/${container}?${new URLSearchParams(params)}`,
        { signal: opts?.signal, what: "list" },
      );
      const xml = await res.text();
      yield extractTags(xml, "Blob")
        .map((item) => unescapeXml(getTag(item, "Name")))
        .filter((name) => s.test(name))
        .map((name) => this.make(name));
      marker = getTag(xml, "NextMarker") || undefined;
    } while (marker);
  }
}

/**
 * Create an Azure Blob Storage container handle.
 *
 * @param container - Container name (falls back to `AZURE_CONTAINER` env var)
 * @param config.account - Storage account name (falls back to `AZURE_ACCOUNT`)
 * @param config.key - Base64-encoded storage account key (falls back to `AZURE_KEY`).
 *   Omit to use Managed Identity (Azure VMs, App Service, Container Apps, etc.)
 * @param config.url - Override the blob host (falls back to `AZURE_URL`). Use for
 *   the Azurite emulator or sovereign clouds, e.g.
 *   `http://127.0.0.1:10000/devstoreaccount1`.
 * @param config.connectionString - Full Azure connection string (falls back to
 *   `AZURE_CONNECTION_STRING`). Its account, key, and BlobEndpoint are used.
 * @param config.publicUrl - Public origin for `file.publicUrl()` (falls back to `AZURE_PUBLIC_URL`)
 *
 * `account`, `key` and `connectionString` come all from the config or all from
 * the environment, so an `account` alone always means Managed Identity.
 *
 * @example
 * const bucket = Azure("mycontainer", { account: "myaccount", key: "base64key==" });
 */
export default function Azure(
  container: string = ENV_CONTAINER || "",
  config: AzureConfig = {},
): AzureBucket {
  const resolved = resolveConfig(container, config);
  const ctx = azureContext(resolved);
  return new AzureBucket(ctx);
}
