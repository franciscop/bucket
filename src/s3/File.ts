import type { ReadOptions } from "../lib/abort.ts";
import { BaseFile, type FileContext } from "../lib/base.ts";
import { address } from "../lib/config.ts";
import type { Http } from "../lib/http.ts";
import { infoFromHeaders, metaHeaders } from "../lib/meta.ts";
import { rangeHeaders } from "../lib/range.ts";
import type { TokenCache } from "../lib/TokenCache.ts";
import type { FileInfo, S3Auth, WriteOptions } from "../lib/types.ts";
import { assertWeek } from "../lib/sigv4.ts";
import { encodeKey, publicUrlFrom } from "../lib/urls.ts";
import multipartS3, { assertDone } from "./multipart.ts";
import { presignS3 } from "./presign.ts";

export interface S3LikeConfig {
  /** "S3" or "R2": the `type` of the bucket and the label in errors. */
  type: string;
  name: string;
  region: string;
  /** Endpoint without the bucket; "" means AWS's virtual-hosted default. */
  endpoint: string;
  publicUrl: string;
  /** Static credentials, or null to resolve them lazily (instance metadata). */
  auth: S3Auth | null;
  /** Credentials resolver used when `auth` is null. */
  resolveAuth?: (region: string) => Promise<S3Auth & { expiry: number }>;
  /** Whether the storage endpoint is publicly readable (S3 yes, R2 never). */
  canonicalPublic: boolean;
}

export interface S3Context extends FileContext {
  config: S3LikeConfig;
  /** Endpoint with the bucket appended: the base every request is built on. */
  url: string;
  auth: TokenCache<S3Auth>;
  http: Http;
}

// AWS bucket names are unique across its regions and endpoints, except that
// GovCloud and China have their own. Anywhere else the endpoint is part of it.
const bucketId = ({ url, config }: S3Context): string => {
  const { host } = new URL(url);
  if (host.endsWith(".amazonaws.com.cn")) return `aws-cn/${config.name}`;
  if (!host.endsWith(".amazonaws.com")) return address(url);
  return `${config.region.startsWith("us-gov-") ? "aws-gov" : "aws"}/${config.name}`;
};

export const makeUrl = (ctx: S3Context, path = ""): string =>
  path ? `${ctx.url}/${encodeKey(path)}` : ctx.url;

export class S3LikeFile extends BaseFile<S3Context, string> {
  get #http(): Http {
    return this.ctx.http.for(this.path);
  }

  #url(path: string): string {
    return makeUrl(this.ctx, path);
  }

  protected get readsTail(): boolean {
    return true;
  }

  protected async fetch(opts?: ReadOptions): Promise<Response> {
    return this.#http.get(this.#url(this.path), {
      headers: rangeHeaders(this.range),
      signal: opts?.signal,
    });
  }

  protected async stat(opts?: ReadOptions): Promise<FileInfo | null> {
    const res = await this.#http.head(this.#url(this.path), {
      signal: opts?.signal,
      ok: [404],
      what: "HEAD",
    });
    if (res.status === 404) return null;
    return infoFromHeaders(res.headers, "x-amz-meta-", "x-amz-version-id");
  }

  #putHeaders(options: WriteOptions): Record<string, string> {
    return metaHeaders(this.meta(options), {
      provider: this.provider,
      type: "Content-Type",
      cacheControl: "Cache-Control",
      disposition: "Content-Disposition",
      metaPrefix: "x-amz-meta-",
    });
  }

  protected async put(data: Uint8Array, options: WriteOptions): Promise<void> {
    await this.#http.put(this.#url(this.path), {
      body: data,
      headers: this.#putHeaders(options),
      signal: options.signal,
      what: "PUT",
    });
  }

  protected target(options: WriteOptions) {
    return multipartS3({
      provider: this.provider,
      url: makeUrl(this.ctx, this.path),
      http: this.#http,
      headers: this.#putHeaders(options),
      single: (data) => this.put(data, options),
      signal: options.signal,
    });
  }

  protected async copy(key: string, opts?: ReadOptions): Promise<void> {
    // S3 refuses a copy onto itself that changes nothing.
    if (key === this.path) return super.copy(key, opts);
    const res = await this.#http.put(this.#url(key), {
      headers: {
        "x-amz-copy-source": `/${this.ctx.config.name}/${encodeKey(this.path)}`,
      },
      signal: opts?.signal,
      what: "COPY",
    });
    // A move deletes the source next, so the copy has to be there.
    assertDone(await res.text(), this.provider, "COPY");
  }

  protected same(other: this): boolean {
    return (
      this.path === other.path && bucketId(this.ctx) === bucketId(other.ctx)
    );
  }

  protected async delete(opts?: ReadOptions): Promise<void> {
    // Already gone is success: removing a path twice is a no-op
    await this.#http.delete(this.#url(this.path), {
      signal: opts?.signal,
      ok: [404, 204],
      what: "DELETE",
    });
  }

  protected async canonicalUrl() {
    return this.ctx.config.canonicalPublic
      ? publicUrlFrom(this.ctx.url, this.path)
      : null;
  }

  protected async sign(method: "GET" | "PUT", seconds: number) {
    assertWeek(this.provider, seconds);
    const auth = await this.ctx.auth.get();
    return presignS3(this.#url(this.path), method, auth, seconds);
  }
}
