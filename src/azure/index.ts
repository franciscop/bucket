import { signAzure } from "./sign.ts";
import { toBytes } from "../lib/bytes.ts";
import { unescapeXml, extractTags, getTag } from "../lib/xml.ts";
import { throwIfAborted, type ReadOptions } from "../lib/abort.ts";
import { Http } from "../lib/http.ts";
import { TokenCache } from "../lib/TokenCache.ts";
import { BaseBucket } from "../lib/base.ts";
import type { AzureBucket, BucketInfo } from "../lib/types.ts";
import { AzureFile, type AzureContext } from "./File.ts";
import { env } from "../lib/env.ts";
import { fetchIdentityToken } from "./auth.ts";
import {
  resolveConfig,
  type AzureConfig,
  type AzureResolved,
} from "./config.ts";

function azureContext(config: AzureResolved): AzureContext {
  const { account, container, key, clientId, publicUrl } = config;
  const token = new TokenCache(() => fetchIdentityToken(clientId));
  // Default to the public cloud host; an explicit url (emulator, custom
  // or sovereign cloud) overrides it and already includes the account path.
  const host = config.url || `https://${account}.blob.core.windows.net`;
  return {
    provider: "Azure",
    prefix: "",
    publicUrl,
    account,
    container,
    url: host,
    key,
    http: new Http({
      provider: "Azure",
      authorize: async (req) => {
        const u = new URL(req.url);
        const params = Object.fromEntries(u.searchParams);
        // As bytes, since Node adds a Content-Type to text, which is not signed.
        const body = req.body === undefined ? undefined : toBytes(req.body);
        const headers = {
          ...req.headers,
          ...(body ? { "Content-Length": String(body.byteLength) } : {}),
        };
        if (key) {
          return {
            ...req,
            body,
            headers: await signAzure(
              req.method,
              u.pathname,
              headers,
              { account, key },
              Object.keys(params).length ? params : undefined,
            ),
          };
        }
        return {
          ...req,
          body,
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

class AzureInstance extends BaseBucket<AzureContext, AzureFile> {
  readonly type = "Azure";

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

  protected async page(prefix: string, cursor?: string, opts?: ReadOptions) {
    const { container, url } = this.ctx;
    const params = new URLSearchParams({ restype: "container", comp: "list" });
    if (prefix) params.set("prefix", prefix);
    if (cursor) params.set("marker", cursor);
    const res = await this.ctx.http.get(`${url}/${container}?${params}`, {
      signal: opts?.signal,
      what: "list",
    });
    const xml = await res.text();
    return {
      keys: extractTags(xml, "Blob").map((item) =>
        unescapeXml(getTag(item, "Name")),
      ),
      next: unescapeXml(getTag(xml, "NextMarker")),
    };
  }
}

/**
 * Create an Azure Blob Storage container handle.
 *
 * @param container - Container name (falls back to `AZURE_CONTAINER` env var)
 * @param config.account - Storage account name (falls back to `AZURE_ACCOUNT`)
 * @param config.key - Base64-encoded storage account key (falls back to `AZURE_KEY`).
 *   Omit to use Managed Identity (Azure VMs, App Service, Container Apps, etc.)
 * @param config.clientId - Client id of a user-assigned Managed Identity (falls
 *   back to `AZURE_CLIENT_ID`)
 * @param config.url - Override the blob host (falls back to `AZURE_URL`). Use for
 *   the Azurite emulator or sovereign clouds, e.g.
 *   `http://127.0.0.1:10000/devstoreaccount1`.
 * @param config.connectionString - Full Azure connection string (falls back to
 *   `AZURE_CONNECTION_STRING`). Its account, key, and BlobEndpoint or EndpointSuffix are used.
 * @param config.publicUrl - Public origin for `file.publicUrl()` (falls back to `AZURE_PUBLIC_URL`)
 *
 * `account`, `key` and `connectionString` come all from the config or all from
 * the environment, so an `account` alone always means Managed Identity.
 *
 * @example
 * const bucket = Azure("mycontainer", { account: "myaccount", key: "base64key==" });
 */
export default function Azure(
  container: string = env.AZURE_CONTAINER || "",
  config: AzureConfig = {},
): AzureBucket {
  const resolved = resolveConfig(container, config);
  const ctx = azureContext(resolved);
  return new AzureInstance(ctx);
}
