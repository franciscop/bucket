import {
  getAccessToken,
  getMetadataToken,
  loadAuth,
  type GCSAuth,
} from "./auth.ts";
import { checkOptions, type ReadOptions } from "../lib/abort.ts";
import { Http, readJson } from "../lib/http.ts";
import { batchDelete } from "../lib/batchDelete.ts";
import {
  assertOptions,
  assertName,
  origin,
  publicOrigin,
} from "../lib/config.ts";
import { TokenCache } from "../lib/TokenCache.ts";
import { BaseBucket } from "../lib/BaseBucket.ts";
import type { BucketInfo, GCSBucket } from "../lib/types.ts";
import { GCSFile, makeUrl, type GCSContext } from "./File.ts";
import { env } from "../lib/env.ts";

export interface GCSConfig {
  /** Service account email, the `client_email` in its JSON file (falls back to
   * `GCS_CLIENT_EMAIL`) */
  clientEmail?: string;
  /** Service account key, the `private_key` in its JSON file (falls back to
   * `GCS_PRIVATE_KEY`) */
  privateKey?: string;
  /** Override the API host (falls back to `GCS_URL`). Use for the
   * fake-gcs-server emulator, e.g. `http://localhost:4443`. */
  url?: string;
  /** Skip authentication entirely, required by emulators that don't verify
   * tokens (falls back to `GCS_ANONYMOUS=true`). */
  anonymous?: boolean;
  /** Public origin the bucket is served from, e.g. a CDN domain (falls back
   * to `GCS_PUBLIC_URL`). Used by `file.publicUrl()`. */
  publicUrl?: string;
}

/** The options and env, resolved into one place. */
interface GCSResolved {
  bucket: string;
  url: string;
  anonymous: boolean;
  publicUrl: string;
}

function resolveConfig(bucket: string, config: GCSConfig): GCSResolved {
  assertOptions("GCS", config, [
    "clientEmail",
    "privateKey",
    "url",
    "anonymous",
    "publicUrl",
  ]);
  assertName("GCS bucket name", bucket, "pass it first or set GCS_BUCKET");
  return {
    bucket,
    url: origin(
      "GCS url",
      config.url || env.GCS_URL || "https://storage.googleapis.com",
    ),
    anonymous: config.anonymous ?? env.GCS_ANONYMOUS === "true",
    publicUrl: publicOrigin(
      "GCS publicUrl",
      config.publicUrl ?? env.GCS_PUBLIC_URL,
    ),
  };
}

function gcsContext(config: GCSResolved, own: Partial<GCSAuth>): GCSContext {
  let auth: GCSAuth | null = null;
  try {
    auth = loadAuth(own);
  } catch (err) {
    // An emulator only uses them to sign URLs, so the ones around may be wrong.
    const passed =
      own.clientEmail !== undefined || own.privateKey !== undefined;
    if (!config.anonymous || passed) throw err;
  }
  const token = new TokenCache("GCS", () =>
    auth ? getAccessToken(auth) : getMetadataToken(),
  );
  return {
    provider: "GCS",
    prefix: "",
    publicUrl: config.publicUrl,
    bucket: config.bucket,
    auth,
    url: config.url,
    http: new Http({
      provider: "GCS",
      authorize: async (req) => {
        // Emulators take unauthenticated requests; a resumable session URI
        // is itself the credential either way.
        if (config.anonymous) return req;
        return {
          ...req,
          headers: {
            Authorization: `Bearer ${await token.get()}`,
            ...req.headers,
          },
        };
      },
    }),
  };
}

class GCSInstance extends BaseBucket<GCSContext, GCSFile> {
  readonly type = "GCS";

  protected make(key: string): GCSFile {
    return new GCSFile(key, this.ctx);
  }

  async info(opts?: ReadOptions): Promise<BucketInfo> {
    checkOptions(opts);
    const { bucket, url } = this.ctx;
    return {
      type: this.type,
      name: bucket,
      url: `${url}/${bucket}`,
    };
  }

  protected async page(prefix: string, cursor?: string, opts?: ReadOptions) {
    const params = new URLSearchParams({
      maxResults: "1000",
      fields: "items/name,nextPageToken",
    });
    if (prefix) params.set("prefix", prefix);
    if (cursor) params.set("pageToken", cursor);
    const res = await this.ctx.http.get(
      `${this.ctx.url}/storage/v1/b/${this.ctx.bucket}/o?${params}`,
      { signal: opts?.signal, what: "list" },
    );
    const data = await readJson<{
      items?: { name: string }[];
      nextPageToken?: string;
    }>(res, this.ctx.provider, "list");
    return {
      keys: (data.items ?? []).map((item) => item.name),
      next: data.nextPageToken,
    };
  }

  protected async _deleteAll(files: GCSFile[], opts?: ReadOptions) {
    const { http, url } = this.ctx;
    const left = await batchDelete(files, {
      http,
      url: `${url}/batch/storage/v1`,
      max: 100,
      // They take the authorization of the batch.
      part: (file) => ({
        method: "DELETE",
        url: makeUrl(this.ctx, file.path),
        headers: {},
      }),
      signal: opts?.signal,
    });
    // Also the ones that failed for a moment, since these are retried.
    return super._deleteAll(left, opts);
  }
}

/**
 * Create a Google Cloud Storage bucket handle.
 *
 * Credentials are resolved in this order:
 * 1. `config.clientEmail` + `config.privateKey`
 * 2. `GOOGLE_APPLICATION_CREDENTIALS` env var → reads the JSON file it points to
 * 3. `GCS_CLIENT_EMAIL` + `GCS_PRIVATE_KEY` env vars
 * 4. GCP metadata server (Cloud Run, GKE, Compute Engine)
 *
 * @param bucket - Bucket name (falls back to `GCS_BUCKET` env var)
 * @param config.clientEmail - Service account email (falls back to `GCS_CLIENT_EMAIL`)
 * @param config.privateKey - Service account key (falls back to `GCS_PRIVATE_KEY`)
 * @param config.url - Override the API host (falls back to `GCS_URL`)
 * @param config.anonymous - Skip authentication, for emulators (falls back to `GCS_ANONYMOUS`)
 * @param config.publicUrl - Public origin for `file.publicUrl()` (falls back to `GCS_PUBLIC_URL`)
 *
 * @example
 * const bucket = GCS("my-bucket");
 * await bucket.file("hello.txt").write("hello");
 */
export default function GCS(
  bucket: string = env.GCS_BUCKET || "",
  config: GCSConfig = {},
): GCSBucket {
  const resolved = resolveConfig(bucket, config);
  const ctx = gcsContext(resolved, config);
  return new GCSInstance(ctx);
}
