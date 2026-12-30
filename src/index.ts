// Bucket: unified API for file storage services.
// One entry point: every provider is a named export, under its service name.
import FS from "./fs/index.ts";
import S3 from "./s3/index.ts";
import R2 from "./r2/index.ts";
import GCS from "./gcs/index.ts";
import Azure from "./azure/index.ts";
import B2 from "./b2/index.ts";
import Memory from "./memory/index.ts";

export { FS, S3, R2, GCS, Azure, B2, Memory };

// Spelled-out aliases for the three whose short name is an abbreviation. The
// docs use the short names throughout; these exist so the full name works if
// you prefer reading it.
export { FS as FileSystem, R2 as CloudflareR2, B2 as Backblaze };

export { default as BucketError } from "./lib/BucketError.ts";

/** The MIME type of each extension, like `mimes.png`. `write()` uses it to
 * detect the type of a file, including the ones that you add. */
export { default as mimes } from "./lib/mimes.ts";

// The same providers as one object, for code that picks a backend at runtime.
export default { FS, S3, R2, GCS, Azure, B2, Memory };

export type {
  BucketErrorCode,
  BucketErrorOptions,
  FailedFile,
} from "./lib/BucketError.ts";
export type { S3Config } from "./s3/index.ts";
export type { R2Config } from "./r2/index.ts";
export type { GCSConfig } from "./gcs/index.ts";
export type { AzureConfig } from "./azure/config.ts";
export type { B2Config } from "./b2/index.ts";
export type { FSConfig } from "./fs/index.ts";
export type { MemoryConfig } from "./memory/index.ts";
export type {
  Bucket,
  S3Bucket,
  R2Bucket,
  GCSBucket,
  AzureBucket,
  B2Bucket,
  FSBucket,
  MemoryBucket,
  BucketFile,
  FileInfo,
  BucketInfo,
  ReadOptions,
  JsonObject,
  WriteContent,
  WriteOptions,
  UrlOptions,
} from "./lib/types.ts";
