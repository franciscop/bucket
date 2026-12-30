import {
  assertName,
  assertOptions,
  invalidConfig,
  origin,
  publicOrigin,
  resolveKeys,
} from "../lib/config.ts";
import { S3LikeBucket, s3Context } from "../s3/Bucket.ts";
import type { R2Bucket } from "../lib/types.ts";
import type { S3LikeConfig } from "../s3/File.ts";
import { env } from "../lib/env.ts";

export interface R2Config {
  id?: string;
  secret?: string;
  region?: string;
  sessionToken?: string;
  /** Cloudflare account id, which the endpoint is derived from (falls back
   * to `R2_ACCOUNT_ID`). This is the normal way to configure R2. */
  account?: string;
  /** Endpoint *without* the bucket, for custom endpoints and emulators (falls
   * back to `R2_URL`). The bucket name is appended as a path segment.
   * Derived from `account` when unset. */
  url?: string;
  /** Public base for `file.publicUrl()`: the bucket's `r2.dev` or custom
   * domain, e.g. `https://cdn.example.com` (falls back to `R2_PUBLIC_URL`).
   * Without it `publicUrl()` returns null, since R2's storage endpoint is
   * never publicly readable. */
  publicUrl?: string;
}

const endpointFor = (account: string) =>
  `https://${account}.r2.cloudflarestorage.com`;

/**
 * Create a Cloudflare R2 bucket handle.
 *
 * @param name - Bucket name (falls back to `R2_BUCKET` env var)
 * @param config.id - Access Key ID (falls back to `R2_ACCESS_KEY_ID`)
 * @param config.secret - Secret Access Key (falls back to `R2_SECRET_ACCESS_KEY`)
 * @param config.sessionToken - Session token for temporary credentials (falls back to `R2_SESSION_TOKEN`)
 * @param config.region - Region, default `"auto"` (falls back to `R2_REGION`)
 * @param config.account - Cloudflare account id the endpoint is derived from (falls back to `R2_ACCOUNT_ID`)
 * @param config.url - Endpoint without the bucket, for custom endpoints (falls back to `R2_URL`)
 * @param config.publicUrl - Public origin for `file.publicUrl()` (falls back to `R2_PUBLIC_URL`)
 *
 * `id`, `secret` and `sessionToken` come all from the config or all from the
 * environment.
 *
 * @example
 * const bucket = CloudflareR2("my-bucket", {
 *   id: "keyId",
 *   secret: "secretKey",
 *   account: "abc123",
 * });
 * await bucket.file("hello.txt").write("hello");
 */
export default function CloudflareR2(
  name: string = env.R2_BUCKET || "",
  config: R2Config = {},
): R2Bucket {
  assertOptions("R2", config, [
    "id",
    "secret",
    "sessionToken",
    "region",
    "account",
    "url",
    "publicUrl",
  ]);
  const {
    id,
    secret,
    sessionToken,
    region = env.R2_REGION || "auto",
    account = env.R2_ACCOUNT_ID || "",
    url = env.R2_URL || "",
    publicUrl = env.R2_PUBLIC_URL || "",
  } = config;
  assertName("R2 bucket name", name, "pass it first or set R2_BUCKET");
  assertName("R2 region", region);
  if (account) assertName("R2 account", account);
  const custom = origin("R2 url", url);
  // A jurisdiction goes in the middle, like "<account>.eu.r2...".
  const agrees =
    custom.startsWith(`https://${account}.`) &&
    custom.endsWith(".r2.cloudflarestorage.com");
  if (account && custom && !agrees)
    invalidConfig(
      `R2 account "${account}" implies the endpoint ${endpointFor(account)}, ` +
        `which does not match url "${custom}". Pass one or the other.`,
    );
  if (!account && !custom)
    invalidConfig(
      "R2 needs an account id (or R2_ACCOUNT_ID) to build its endpoint, " +
        "or a url for a custom endpoint.",
    );
  const keys = resolveKeys(
    "R2",
    { id, secret, sessionToken },
    {
      id: "R2_ACCESS_KEY_ID",
      secret: "R2_SECRET_ACCESS_KEY",
      sessionToken: "R2_SESSION_TOKEN",
    },
  );
  const resolved: S3LikeConfig = {
    type: "R2",
    name,
    region,
    endpoint: custom || endpointFor(account),
    publicUrl: publicOrigin("R2 publicUrl", publicUrl),
    auth: { ...keys, region },
    canonicalPublic: false,
  };
  const ctx = s3Context(resolved);
  return new S3LikeBucket<"R2">(ctx);
}
