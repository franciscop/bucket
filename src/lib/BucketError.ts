// A structured error thrown by every backend. `code` is a normalized, uppercase
// identifier you can branch on the same way across providers (and the
// filesystem); `status` is the raw HTTP status when the failure came from an
// HTTP response. The message stays human-readable and provider-specific.
// The INVALID_* codes are raised client-side, before any provider is involved:
// a path that would escape its bucket, a filter that is not a RegExp, a bucket
// built with an unusable config, wrong options for a method, and content that
// write() cannot read.
// ABORTED comes from a caller-supplied AbortSignal; lib/abort.ts builds it and
// retags `name` with the signal's own reason, so the standard idiom works too.
// NETWORK is a connection that failed, before the response or while reading it.

import type { BucketFile } from "./types.ts";

export type BucketErrorCode =
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "UNAUTHORIZED"
  | "CONFLICT"
  | "INVALID_PATH"
  | "INVALID_FILTER"
  | "INVALID_CONFIG"
  | "INVALID_OPTIONS"
  | "INVALID_CONTENT"
  | "ABORTED"
  | "NETWORK"
  | "UNKNOWN";

/** A file that `bucket.delete()` could not delete, and why. */
export interface FailedFile {
  file: BucketFile;
  error: BucketError;
}

export interface BucketErrorOptions {
  /** Provider that produced the error, e.g. "S3", "GCS", "FS".
   * Absent for errors raised before reaching a provider (the INVALID_* codes
   * and ABORTED). */
  provider?: string;
  /** Raw HTTP status, when the error came from an HTTP response */
  status?: number;
  /** Normalized code; derived from `status` when omitted */
  code?: BucketErrorCode;
  /** The underlying error or response that caused this */
  cause?: unknown;
  /** Files that a failed `bucket.delete()` did delete */
  deleted?: BucketFile[];
  /** Files that a failed `bucket.delete()` could not delete */
  failed?: FailedFile[];
}

const CODE_BY_STATUS: Record<number, BucketErrorCode> = {
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
};

export default class BucketError extends Error {
  readonly provider?: string;
  readonly status?: number;
  readonly code: BucketErrorCode;
  /** Only on a failed `bucket.delete()`: the files that were deleted. */
  declare readonly deleted?: BucketFile[];
  /** Only on a failed `bucket.delete()`: the files that were not, and why. */
  declare readonly failed?: FailedFile[];

  constructor(message: string, options: BucketErrorOptions) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "BucketError";
    this.provider = options.provider;
    this.status = options.status;
    this.code =
      options.code ??
      (options.status === undefined
        ? "UNKNOWN"
        : (CODE_BY_STATUS[options.status] ?? "UNKNOWN"));
    // Hidden from loggers and JSON: a file holds its bucket's credentials.
    for (const key of ["deleted", "failed"] as const)
      if (options[key])
        Object.defineProperty(this, key, {
          value: options[key],
          enumerable: false,
        });
  }
}
