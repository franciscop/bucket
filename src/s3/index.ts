import {
  assertName,
  assertOptions,
  origin,
  publicOrigin,
  resolveKeys,
} from "../lib/config.ts";
import { S3LikeBucket, s3Context } from "./Bucket.ts";
import type { S3Bucket } from "../lib/types.ts";
import type { S3LikeConfig } from "./File.ts";
import { fetchInstanceCredentials } from "./auth.ts";
import { env } from "../lib/env.ts";

export interface S3Config {
  id?: string;
  secret?: string;
  region?: string;
  sessionToken?: string;
  /** Endpoint *without* the bucket, e.g. `http://127.0.0.1:9000` for MinIO
   * (falls back to `AWS_ENDPOINT_URL`). The bucket name is appended as a path
   * segment. Unset, the virtual-hosted AWS endpoint is used instead. */
  url?: string;
  /** Public origin the bucket is served from, e.g. a CloudFront domain (falls
   * back to `AWS_PUBLIC_URL`). Used by `file.publicUrl()`. */
  publicUrl?: string;
}

/**
 * Create an AWS S3 bucket handle.
 *
 * @param bucket - Bucket name (falls back to `AWS_BUCKET` env var)
 * @param config.id - Access Key ID (falls back to `AWS_ACCESS_KEY_ID`)
 * @param config.secret - Secret Access Key (falls back to `AWS_SECRET_ACCESS_KEY`)
 * @param config.sessionToken - Session token for temporary credentials (falls back to `AWS_SESSION_TOKEN`)
 * @param config.region - AWS region, default `"us-east-1"` (falls back to `AWS_REGION`, then `AWS_DEFAULT_REGION`)
 * @param config.url - Endpoint without the bucket, which gets appended (falls back to `AWS_ENDPOINT_URL`)
 * @param config.publicUrl - Public origin for `file.publicUrl()` (falls back to `AWS_PUBLIC_URL`)
 *
 * `id`, `secret` and `sessionToken` come all from the config or all from the
 * environment. With neither, they are resolved from the role of the EKS pod, the
 * ECS/Lambda container credentials or the EC2 instance metadata.
 *
 * @example
 * const bucket = S3("my-bucket", { id: "keyId", secret: "secretKey", region: "us-west-2" });
 * await bucket.file("hello.txt").write("hello");
 */
export default function S3(
  bucket: string = env.AWS_BUCKET || "",
  config: S3Config = {},
): S3Bucket {
  assertOptions("S3", config, [
    "id",
    "secret",
    "sessionToken",
    "region",
    "url",
    "publicUrl",
  ]);
  const {
    id,
    secret,
    sessionToken,
    region = env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1",
    url,
    publicUrl = env.AWS_PUBLIC_URL || "",
  } = config;
  assertName("S3 bucket name", bucket, "pass it first or set AWS_BUCKET");
  assertName("S3 region", region);
  const keys = resolveKeys(
    "S3",
    { id, secret, sessionToken },
    {
      id: "AWS_ACCESS_KEY_ID",
      secret: "AWS_SECRET_ACCESS_KEY",
      sessionToken: "AWS_SESSION_TOKEN",
    },
    true,
  );
  const resolved: S3LikeConfig = {
    type: "S3",
    name: bucket,
    region,
    endpoint: origin("S3 url", url ?? env.AWS_ENDPOINT_URL),
    publicUrl: publicOrigin("S3 publicUrl", publicUrl),
    auth: keys.id && keys.secret ? { ...keys, region } : null,
    resolveAuth: fetchInstanceCredentials,
    canonicalPublic: true,
  };
  const ctx = s3Context(resolved);
  return new S3LikeBucket<"S3">(ctx);
}
