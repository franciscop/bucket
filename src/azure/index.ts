import { signAzure } from "./sign.ts";
import { toBytes } from "../lib/bytes.ts";
import { unescapeXml, extractTags, getTag } from "../lib/xml.ts";
import { checkOptions, type ReadOptions } from "../lib/abort.ts";
import { Http, strangeAnswer, type Authorizer } from "../lib/http.ts";
import { batchDelete } from "../lib/batchDelete.ts";
import { TokenCache } from "../lib/TokenCache.ts";
import { BaseBucket } from "../lib/BaseBucket.ts";
import type { AzureBucket, BucketInfo } from "../lib/types.ts";
import {
  AzureFile,
  DELETE_HEADERS,
  makeUrl,
  type AzureContext,
} from "./File.ts";
import { env } from "../lib/env.ts";
import { fetchIdentityToken } from "./auth.ts";
import {
  resolveConfig,
  type AzureConfig,
  type AzureResolved,
} from "./config.ts";

function azureContext(config: AzureResolved): AzureContext {
  const { account, container, key, clientId, publicUrl } = config;
  const token = new TokenCache("Azure", () => fetchIdentityToken(clientId));
  // Default to the public cloud host; an explicit url (emulator, custom
  // or sovereign cloud) overrides it and already includes the account path.
  const host = config.url || `https://${account}.blob.core.windows.net`;
  const authorize: Authorizer = async (req) => {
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
        Authorization: `Bearer ${await token.get()}`,
      },
    };
  };
  return {
    provider: "Azure",
    prefix: "",
    publicUrl,
    account,
    container,
    url: host,
    key,
    authorize,
    http: new Http({
      provider: "Azure",
      // Not in the ones of a batch, which take the version of the batch.
      authorize: (req) =>
        authorize({
          ...req,
          headers: { ...req.headers, "x-ms-version": "2020-10-02" },
        }),
    }),
  };
}

class AzureInstance extends BaseBucket<AzureContext, AzureFile> {
  readonly type = "Azure";

  protected make(key: string): AzureFile {
    return new AzureFile(key, this.ctx);
  }

  async info(opts?: ReadOptions): Promise<BucketInfo> {
    checkOptions(opts);
    const { container, url } = this.ctx;
    return {
      type: this.type,
      name: container,
      url: `${url}/${container}`,
    };
  }

  protected async page(prefix: string, cursor?: string, opts?: ReadOptions) {
    const { container, url } = this.ctx;
    const params = new URLSearchParams({ restype: "container", comp: "list" });
    if (prefix) params.set("prefix", prefix);
    if (cursor) params.set("marker", cursor);
    // Like Microsoft's libraries: a "+" may not be read as a space here.
    const query = String(params).replaceAll("+", "%20");
    const res = await this.ctx.http.get(`${url}/${container}?${query}`, {
      signal: opts?.signal,
      what: "list",
    });
    const xml = await res.text();
    if (!/<EnumerationResults\b/.test(xml))
      throw strangeAnswer(this.ctx.provider, "list");
    return {
      // An account with a hierarchical namespace lists its folders too.
      keys: extractTags(xml, "Blob")
        .filter((item) => getTag(item, "ResourceType") !== "directory")
        .map((item) => unescapeXml(getTag(item, "Name"))),
      next: unescapeXml(getTag(xml, "NextMarker")),
    };
  }

  // A batch also needs permission to write, so whatever it leaves is deleted
  // one by one.
  protected async _deleteAll(files: AzureFile[], opts?: ReadOptions) {
    const { http, authorize, url, container } = this.ctx;
    const left = await batchDelete(files, {
      http,
      url: `${url}/${container}?restype=container&comp=batch`,
      max: 256,
      part: (file) =>
        authorize({
          method: "DELETE",
          url: makeUrl(this.ctx, file.path),
          headers: { ...DELETE_HEADERS, "Content-Length": "0" },
        }),
      signal: opts?.signal,
    });
    return super._deleteAll(left, opts);
  }
}

/**
 * Create an Azure Blob Storage container handle.
 *
 * @param container - Container name (falls back to `AZURE_CONTAINER` env var)
 * @param config.account - Storage account name (falls back to `AZURE_ACCOUNT` or `AZURE_STORAGE_ACCOUNT`)
 * @param config.key - Base64-encoded storage account key (falls back to `AZURE_KEY` or `AZURE_STORAGE_KEY`).
 *   Omit to use Managed Identity (Azure VMs, App Service, Container Apps, etc.)
 * @param config.clientId - Client id of a user-assigned Managed Identity (falls
 *   back to `AZURE_CLIENT_ID`)
 * @param config.url - Override the blob host (falls back to `AZURE_URL`). Use for
 *   the Azurite emulator or sovereign clouds, e.g.
 *   `http://127.0.0.1:10000/devstoreaccount1`.
 * @param config.connectionString - Full Azure connection string (falls back to
 *   `AZURE_CONNECTION_STRING` or `AZURE_STORAGE_CONNECTION_STRING`). Its account, key, and BlobEndpoint or EndpointSuffix are used.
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
