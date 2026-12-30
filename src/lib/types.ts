import type { Readable, Writable } from "node:stream";
import type { ReadOptions } from "./abort.ts";
export type { ReadOptions } from "./abort.ts";

/** Metadata returned by `file.info()`; `info()` resolves to `null` when the
 * file does not exist, so every field here is always real. */
export interface FileInfo {
  /** File size in bytes (respects `.slice()` ranges) */
  size: number;
  /** MIME type, or null if unknown, also for `application/octet-stream` */
  type: string | null;
  /** When the file content was last written */
  modified: Date;
  /** Provider version identifier: the fileId on B2, `generation` on GCS,
   * `VersionId` on S3/Azure when versioning is enabled; null otherwise */
  version: string | null;
  /** Custom metadata (lowercase keys); empty when none or unsupported */
  metadata: Record<string, string>;
  /** The `Cache-Control` header of the file, like `"max-age=3600"`, if any */
  cache?: string;
  /** Content-Disposition the file was written with, when the provider
   * reports it */
  disposition?: string;
}

/** Metadata returned by `bucket.info()`. Every provider returns the same shape. */
export interface BucketInfo {
  /** Provider type, e.g. "S3", "R2", "GCS", "Azure", "B2", "FS", "Memory" */
  type: string;
  /** Bucket or container name (the name of the root folder for the filesystem) */
  name: string;
  /** Base URL of the bucket (the root folder path for the filesystem) */
  url: string;
}

/** What `file.write()` stores as JSON. It cannot be checked in more detail, or
 * your own interfaces would not fit. */
export interface JsonObject {
  [key: string]: any;
  /** Not a promise, which needs an `await` first. */
  then?: never;
}

/** Accepted input types for `file.write()` */
export type WriteContent =
  | string
  | JsonObject
  | readonly unknown[]
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | Response
  | BucketFile
  | ReadableStream
  | NodeJS.ReadableStream;

/** Options for `file.write()`, `file.writable()`, `file.nodeWritable()`,
 * `file.copyTo()` and `file.moveTo()` */
export interface WriteOptions extends ReadOptions {
  /** MIME type (`"image/png"`) or extension (`"png"`, `".png"`),
   * auto-detected from the file extension if omitted */
  type?: string;
  /** How long browsers and CDNs can keep a copy, in seconds or as a duration
   * like `"1h"`, or a whole `Cache-Control` header like `"private, max-age=60"` */
  cache?: number | string;
  /** Content-Disposition header value, e.g. `"attachment; filename=file.txt"` */
  disposition?: string;
  /** Custom metadata key-value pairs */
  metadata?: Record<string, string>;
}

/** Options for `file.signedUrl()` and `file.uploadUrl()` */
export interface UrlOptions {
  /** How long the URL lasts, in seconds or as a duration like `"15min"`.
   * One hour by default. */
  expires?: number | string;
}

/** What a copy or a move resolves to: the file that it was given, or one like
 * `Own` for a path. */
export type Destination<To, Own> = To extends string ? Own : To;

/** A handle to a single file within a bucket. `Read` and `Write` are what the
 * signed URLs resolve to, for the providers that always or never have one. */
export interface BucketFile<
  Read extends string | null = string | null,
  Write extends string | null = string | null,
> {
  /** Filename only (no directory) */
  readonly name: string;
  /** Full path within the bucket */
  readonly path: string;

  /** Returns the file's metadata (size, type, modified, version, custom
   * metadata), or `null` when the file does not exist */
  info(opts?: ReadOptions): Promise<FileInfo | null>;
  /** Returns `true` if the file exists */
  exists(opts?: ReadOptions): Promise<boolean>;

  /** Downloads and returns the file content as a string */
  text(opts?: ReadOptions): Promise<string>;
  /** Downloads and parses the file content as JSON */
  json(opts?: ReadOptions): Promise<unknown>;
  /** Downloads and returns the file content as an `ArrayBuffer` */
  arrayBuffer(opts?: ReadOptions): Promise<ArrayBuffer>;
  /** Downloads and returns the file content as a `Blob` */
  blob(opts?: ReadOptions): Promise<Blob>;
  /** Downloads and returns the file content as a `Uint8Array` */
  bytes(opts?: ReadOptions): Promise<Uint8Array<ArrayBuffer>>;

  /** Writes content to the file, replacing any existing content. Another file
   * also brings its type, cache headers and metadata, unless `options` sets them.
   * Resolves to this same file. */
  write(content: WriteContent, options?: WriteOptions): Promise<this>;

  /** Copies this file, or only the slice, to a path (same bucket) or a file in any bucket.
   * The copy keeps the type, cache headers and metadata, unless `opts` sets them.
   * Resolves to the destination file. */
  copyTo<To extends string | BucketFile>(
    dest: To,
    opts?: WriteOptions,
  ): Promise<Destination<To, BucketFile<Read, Write>>>;
  /** Moves this file (copy + delete) to a path or a file in any bucket. Throws on a slice.
   * It keeps the type, cache headers and metadata, unless `opts` sets them.
   * Resolves to the destination file. */
  moveTo<To extends string | BucketFile>(
    dest: To,
    opts?: WriteOptions,
  ): Promise<Destination<To, BucketFile<Read, Write>>>;
  /**
   * Renames the file within its current directory, resolving to the renamed
   * file. Throws if `name` contains a `/`, use `moveTo()` to change directories,
   * and on a slice.
   */
  rename(name: string, opts?: ReadOptions): Promise<BucketFile<Read, Write>>;
  /** Deletes the file, resolving to it. Alias: `unlink()` */
  remove(opts?: ReadOptions): Promise<this>;
  /** Alias of `remove()` (Bun `S3File.unlink()`) */
  unlink(opts?: ReadOptions): Promise<this>;

  /**
   * A read-only view of a byte range of this file, like `Blob.slice()`:
   * `end` is exclusive and defaults to the end of the file, and negative numbers
   * count from the end. Every read method
   * (`text`, `bytes`, `arrayBuffer`, `blob`, `stream`, ...) honours the range,
   * and `info().size` reports the clamped slice length. Ranges compose.
   * Methods that change the file or give a URL to it throw on a slice.
   */
  slice(start: number, end?: number): this;

  /** Returns a web `ReadableStream` of the file content. Both readers are
   * synchronous and fetch lazily, so a signal has to be given up front here
   * rather than awaited on. */
  stream(opts?: ReadOptions): ReadableStream<Uint8Array<ArrayBuffer>>;
  /** Returns a Node.js `Readable` of the file content */
  nodeReadable(opts?: ReadOptions): Readable;
  /** Returns a web `WritableStream` that writes to this file */
  writable(options?: WriteOptions): WritableStream<Uint8Array | string>;
  /** Returns a Node.js `Writable` that writes to this file */
  nodeWritable(options?: WriteOptions): Writable;

  /** Returns the permanent public URL, or `null` when the provider has no
   * public URL for this file. The URL only answers if the bucket or object
   * is configured publicly readable. */
  publicUrl(): Promise<string | null>;
  /** Returns a time-limited signed URL for downloading the file */
  signedUrl(opts?: UrlOptions): Promise<Read>;
  /** Returns a time-limited signed URL for uploading to this file path */
  uploadUrl(opts?: UrlOptions): Promise<Write>;
}

/** A bucket (or container) that holds files */
export interface Bucket<F extends BucketFile = BucketFile> {
  /** Provider type: "S3", "R2", "GCS", "Azure", "B2", "FS"
   * or "Memory". Always set, and always equal to `info().type`
   * and to the name that the library exports the provider with. */
  readonly type: string;

  /** Returns metadata about the bucket */
  info(opts?: ReadOptions): Promise<BucketInfo>;
  /** Lists all files in the bucket, optionally filtered by a `RegExp`. */
  list(filter?: RegExp, opts?: ReadOptions): Promise<F[]>;
  /**
   * Lazily iterates files, streaming provider pages as they arrive (bounded
   * memory, supports early `break`). Optionally filtered by a `RegExp`.
   */
  scan(filter?: RegExp, opts?: ReadOptions): AsyncGenerator<F>;
  /**
   * Deletes every file matching the filter, returning the deleted files.
   * The filter is required and must be a `RegExp`: use `.remove(/./)` to empty
   * the bucket, or `.folder(path)` to scope it first. Anything else throws a
   * `BucketError` with code `"INVALID_FILTER"`.
   *
   * Files already gone count as removed. If any other cannot be removed, it
   * still tries the rest and then throws, with `err.removed` and `err.failed`.
   */
  remove(filter: RegExp, opts?: ReadOptions): Promise<F[]>;
  /** Returns the number of files matching the optional filter */
  count(filter?: RegExp, opts?: ReadOptions): Promise<number>;
  /** Returns a file handle for the given path (does not check existence) */
  file(name: string): F;
  /**
   * Writes the content under a random file name, resolving to the new file.
   * The extension comes from `options.type`, or from a name the content
   * carries of its own (a `File`, or a file from any bucket), or it is
   * `.json` for objects and arrays.
   */
  create(content: WriteContent, options?: WriteOptions): Promise<F>;
  /** Returns a folder: a copy of this bucket scoped to the given path prefix */
  folder(path: string): this;
  /** Iterates over all files in the bucket */
  [Symbol.asyncIterator](): AsyncIterator<F>;
}

/** What `S3()` returns. */
export interface S3Bucket extends Bucket<BucketFile<string, string>> {
  readonly type: "S3";
}
/** What `R2()` returns. */
export interface R2Bucket extends Bucket<BucketFile<string, string>> {
  readonly type: "R2";
}
/** What `GCS()` returns. */
export interface GCSBucket extends Bucket {
  readonly type: "GCS";
}
/** What `Azure()` returns. */
export interface AzureBucket extends Bucket {
  readonly type: "Azure";
}
/** What `B2()` returns. */
export interface B2Bucket extends Bucket<BucketFile<string, null>> {
  readonly type: "B2";
}
/** What `FS()` returns. */
export interface FSBucket extends Bucket<BucketFile<null, null>> {
  readonly type: "FS";
}
/** What `Memory()` returns. */
export interface MemoryBucket extends Bucket<BucketFile<null, null>> {
  readonly type: "Memory";
}

export interface S3Auth {
  id: string;
  secret: string;
  region: string;
  sessionToken?: string;
}
