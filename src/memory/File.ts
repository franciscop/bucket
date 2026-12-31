import BucketError from "../lib/BucketError.ts";
import { throwIfAborted } from "../lib/abort.ts";
import { BaseFile } from "../lib/BaseFile.ts";
import { keepInfo } from "../lib/meta.ts";
import type { FileContext } from "../lib/context.ts";
import type { FileInfo, WriteOptions } from "../lib/types.ts";

/** What the Map holds: the bytes plus everything write() was told about them. */
export interface MemoryEntry {
  data: Uint8Array;
  type: string | null;
  modified: Date;
  cache?: string;
  disposition?: string;
  metadata: Record<string, string>;
}

export interface MemoryContext extends FileContext {
  /** The one Map behind the bucket, shared with every folder of it. */
  files: Map<string, MemoryEntry>;
  name: string;
}

export class MemoryFile extends BaseFile<MemoryContext, null> {
  #entry(): MemoryEntry {
    const entry = this.ctx.files.get(this.path);
    if (!entry) {
      throw new BucketError(`Memory file not found: ${this.path}`, {
        provider: this.provider,
        code: "NOT_FOUND",
      });
    }
    return entry;
  }

  // Wraps the bytes (the slice, when one is set) as a Response so the shared
  // readers work unchanged, carrying the stored content type.
  protected async fetch(): Promise<Response> {
    const entry = this.#entry();
    const data = this.range
      ? entry.data.subarray(this.range.start, this.range.end)
      : entry.data;
    return new Response(data as Uint8Array<ArrayBuffer>, {
      status: this.range ? 206 : 200,
      headers: entry.type ? { "content-type": entry.type } : {},
    });
  }

  protected async stat(): Promise<FileInfo | null> {
    const entry = this.ctx.files.get(this.path);
    if (!entry) return null;
    return {
      size: entry.data.length,
      type: entry.type,
      modified: new Date(entry.modified),
      // Nothing is versioned here, so a deleted file is gone.
      version: null,
      metadata: { ...entry.metadata },
      ...(entry.cache ? { cache: entry.cache } : {}),
      ...(entry.disposition ? { disposition: entry.disposition } : {}),
    };
  }

  // The single place an entry is created, so every write path records the
  // same metadata: nothing a caller passes is dropped.
  protected async _put(data: Uint8Array, options: WriteOptions): Promise<void> {
    throwIfAborted(options.signal);
    this.ctx.files.set(this.path, {
      // A copy, since the caller can change its buffer later.
      data: new Uint8Array(data),
      modified: new Date(),
      ...this.meta(options),
    });
  }

  protected async _copy(key: string, opts: WriteOptions): Promise<void> {
    const entry = this.#entry();
    const info = (await this.stat())!;
    const meta = this.at(key).meta(keepInfo(opts, info));
    // A copy of the bytes, not a shared reference: writing to one file must
    // never mutate the other.
    this.ctx.files.set(key, {
      ...meta,
      // An unknown one stays unknown, whatever the new name is.
      type: opts.type == null ? entry.type : meta.type,
      data: Uint8Array.from(entry.data),
      modified: new Date(),
    });
  }

  protected same(other: this): boolean {
    return this.path === other.path && this.ctx.files === other.ctx.files;
  }

  protected async _delete(): Promise<void> {
    this.ctx.files.delete(this.path);
  }

  // Nothing to sign: there is no endpoint behind an in-memory bucket.
  protected async sign() {
    return null;
  }
}
