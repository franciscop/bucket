// The half of a provider that is a bucket: it lists a page, describes itself and
// makes a file, and the rest of the public API is derived from those here.
//
// It shares one context object with its files, with what every provider has and
// whatever that provider needs. folder() copies the context with a new prefix, so
// anything held by reference in there, notably an auth or token cache, is shared
// with every folder rather than resolved again.
import { checkOptions, throwIfAborted, type ReadOptions } from "./abort.ts";
import type { BaseFile } from "./BaseFile.ts";
import BucketError, { type FailedFile } from "./BucketError.ts";
import { discard } from "./content.ts";
import { hide, type FileContext } from "./context.ts";
import { assertFilter, requireFilter } from "./filter.ts";
import { randomName } from "./nanoid.ts";
import { assertWriteOptions } from "./meta.ts";
import { pool } from "./pool.ts";
import { fileKey, folderKey, scope } from "./prefix.ts";
import type {
  Bucket,
  BucketFile,
  BucketInfo,
  WriteContent,
  WriteOptions,
} from "./types.ts";

/** Files that a bulk remove() deletes at once, without a batch delete. */
const MAX_REMOVES = 50;

/** Some of a bucket's keys, and the cursor to ask for more. */
export interface Page {
  keys: string[];
  next?: string;
}

export abstract class BaseBucket<
  Ctx extends FileContext,
  F extends BaseFile<Ctx>,
> implements Bucket {
  abstract readonly type: string;
  declare protected readonly ctx: Ctx;

  constructor(ctx: Ctx) {
    hide(this, "ctx", ctx);
  }

  // ── What a provider implements ──────────────────────────────────────────

  /** Lists a page of the keys that start with `prefix`. The first page has no
   * `cursor`, and the last one returns no `next`. */
  protected abstract page(
    prefix: string,
    cursor?: string,
    opts?: ReadOptions,
  ): Promise<Page>;
  /** A handle for an already-resolved key. */
  protected abstract make(key: string): F;
  abstract info(opts?: ReadOptions): Promise<BucketInfo>;

  // ── Derived ───────────────────────────────────────────────────────────────

  file(name: string): F {
    if (typeof name !== "string" || !name)
      throw new BucketError("file() needs a name", { code: "INVALID_PATH" });
    return this.make(fileKey(this.ctx.prefix, name));
  }

  folder(path: string): this {
    const Self = this.constructor as new (ctx: Ctx) => this;
    // Same context, new prefix: an auth or token cache inside it is shared
    // with the folder rather than resolved again.
    return new Self({ ...this.ctx, prefix: folderKey(this.ctx.prefix, path) });
  }

  /** Deletes the listed files, returning the ones that could not be.
   * Overridden where the provider has a batch delete. */
  protected async _removeAll(
    files: F[],
    opts?: ReadOptions,
  ): Promise<FailedFile[]> {
    const failed: FailedFile[] = [];
    await pool(files, MAX_REMOVES, async (file) => {
      try {
        await file.remove(opts);
      } catch (err) {
        throwIfAborted(opts?.signal);
        failed.push({ file, error: this.failure(err) });
      }
    });
    return failed;
  }

  protected failure(err: unknown): BucketError {
    if (err instanceof BucketError) return err;
    const message = err instanceof Error ? err.message : String(err);
    return new BucketError(message, {
      provider: this.ctx.provider,
      cause: err,
    });
  }

  private async *pages(
    filter?: RegExp,
    opts?: ReadOptions,
  ): AsyncGenerator<F[]> {
    const { query, test } = scope(this.ctx.prefix, filter);
    let cursor: string | undefined;
    do {
      throwIfAborted(opts?.signal);
      const { keys, next } = await this.page(query, cursor, opts);
      throwIfAborted(opts?.signal);
      yield keys.filter(test).map((key) => this.make(key));
      cursor = next;
    } while (cursor);
  }

  scan(filter?: RegExp, opts?: ReadOptions): AsyncGenerator<F> {
    assertFilter(filter, "scan");
    // Eager, like the filter check: an aborted scan must not wait for the
    // first iteration to reject.
    checkOptions(opts);
    return this.iterate(filter, opts);
  }

  private async *iterate(filter?: RegExp, opts?: ReadOptions) {
    for await (const page of this.pages(filter, opts)) {
      for (const file of page) {
        throwIfAborted(opts?.signal);
        yield file;
      }
    }
  }

  async list(filter?: RegExp, opts?: ReadOptions): Promise<F[]> {
    assertFilter(filter, "list");
    checkOptions(opts);
    const files: F[] = [];
    // Not push(...page): that many arguments can overflow the stack.
    for await (const page of this.pages(filter, opts))
      for (const file of page) files.push(file);
    return files;
  }

  async count(filter?: RegExp, opts?: ReadOptions): Promise<number> {
    assertFilter(filter, "count");
    checkOptions(opts);
    let total = 0;
    for await (const page of this.pages(filter, opts)) total += page.length;
    return total;
  }

  async remove(filter: RegExp, opts?: ReadOptions): Promise<F[]> {
    requireFilter(filter);
    checkOptions(opts);
    const files = await this.list(filter, opts);
    if (!files.length) return [];
    const errors = new Map<BucketFile, BucketError>();
    for (const { file, error } of await this._removeAll(files, opts))
      errors.set(file, error);
    if (!errors.size) return files;

    // Rebuilt from the listing, since the deletes finish in any order.
    const failed = files
      .filter((file) => errors.has(file))
      .map((file) => ({ file, error: errors.get(file)! }));
    const names = failed
      .slice(0, 5)
      .map(({ file, error }) => {
        const reason = error.code === "UNKNOWN" ? error.message : error.code;
        return `${file.path} (${reason})`;
      })
      .join(", ");
    const more = failed.length > 5 ? ` and ${failed.length - 5} more` : "";
    const [{ error: first }] = failed;
    throw new BucketError(
      `${this.ctx.provider} could not remove ${failed.length} of ${files.length} files: ${names}${more}`,
      {
        provider: this.ctx.provider,
        code: first.code,
        status: first.status,
        cause: first,
        removed: files.filter((file) => !errors.has(file)),
        failed,
      },
    );
  }

  async create(content: WriteContent, options: WriteOptions = {}): Promise<F> {
    let file: F;
    try {
      throwIfAborted(options?.signal);
      assertWriteOptions(options, "create()");
      file = this.file(randomName(content, options));
    } catch (err) {
      discard(content);
      throw err;
    }
    return file.write(content, options);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<F> {
    yield* this.scan();
  }
}
