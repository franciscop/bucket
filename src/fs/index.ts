import BucketError from "../lib/BucketError.ts";
import { throwIfAborted, type ReadOptions } from "../lib/abort.ts";
import { assertOptions, invalidConfig, publicOrigin } from "../lib/config.ts";
import { BaseBucket } from "../lib/BaseBucket.ts";
import type { BucketInfo, FSBucket } from "../lib/types.ts";
import assertNotOsPath from "./osPathGuard.ts";
import * as node from "../lib/node.ts";
import { FSFile, fsError, TMP_FILE, type FSContext } from "./File.ts";
import { env } from "../lib/env.ts";
import { pool } from "../lib/pool.ts";

export interface FSConfig {
  /** Public origin the directory is served from, e.g. a static mount like
   * `http://localhost:3000/static` (falls back to `FS_PUBLIC_URL`). Used by
   * `file.publicUrl()`, which returns null without it. */
  publicUrl?: string;
}

class FileSystemBucket extends BaseBucket<FSContext, FSFile> {
  readonly type = "FS";

  // The folder on the disk, including the path of any folder().
  get #dir(): string {
    return node.path.join(this.ctx.root, this.ctx.prefix);
  }

  protected make(key: string): FSFile {
    return new FSFile(key, this.ctx);
  }

  file(name: string): FSFile {
    assertNotOsPath(this.ctx.root, name);
    return super.file(name);
  }

  folder(path: string): this {
    assertNotOsPath(this.ctx.root, path);
    return super.folder(path);
  }

  async info(opts?: ReadOptions): Promise<BucketInfo> {
    throwIfAborted(opts?.signal);
    const { root } = this.ctx;
    return {
      type: this.type,
      name: node.path.basename(root) || root,
      url: root,
    };
  }

  /** What a folder has, or nothing when it does not exist or is a file. Another
   * program can delete it while we list. */
  async #entries(dir: string): Promise<import("node:fs").Dirent[]> {
    try {
      const path = node.path.join(this.#dir, dir);
      return await node.fsp.readdir(path, { withFileTypes: true });
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      return code === "ENOENT" || code === "ENOTDIR" ? [] : fsError(err);
    }
  }

  // Folder by folder, since the recursive readdir() of Bun enters linked folders
  // and the one of Node fails when a subfolder is deleted meanwhile.
  protected async page(prefix: string) {
    const keys: string[] = [];
    let dirs = [""];
    while (dirs.length) {
      const next: string[] = [];
      await pool(dirs, 32, async (dir) => {
        for (const entry of await this.#entries(dir)) {
          const path = dir + entry.name;
          if (entry.isDirectory()) next.push(path + "/");
          else if (entry.isFile() && !TMP_FILE.test(entry.name))
            keys.push(prefix + path);
        }
      });
      dirs = next;
    }
    return { keys: keys.sort() };
  }
}

/**
 * Create a local filesystem bucket handle.
 *
 * All paths are relative to `path`, exactly like the remote providers: a
 * leading "/" means the bucket root (never the filesystem root), and nothing
 * ever resolves outside `path`; escapes throw a BucketError with code
 * "INVALID_PATH". `file.path` is the path within the bucket; the OS location
 * is `join(path, file.path)`. Nested directories are created automatically
 * on write.
 *
 * @param path - Root directory for all file operations
 * @param config.publicUrl - Public origin for `file.publicUrl()` (falls back to `FS_PUBLIC_URL`)
 *
 * @example
 * const bucket = FileSystem("./uploads");
 * await bucket.file("hello.txt").write("hello");
 */
export default function FileSystem(
  path: string,
  config: FSConfig = {},
): FSBucket {
  if (!node.fs || !node.path)
    throw new BucketError(
      "FileSystem needs Node.js 20.16 or later, Bun or Deno",
      { code: "INVALID_CONFIG" },
    );
  if (typeof path !== "string" || !path)
    invalidConfig('FileSystem needs a folder, like "./uploads" or "."');
  assertOptions("FileSystem", config, ["publicUrl"]);
  const ctx: FSContext = {
    provider: "FS",
    prefix: "",
    publicUrl: publicOrigin(
      "FileSystem publicUrl",
      config.publicUrl ?? env.FS_PUBLIC_URL,
    ),
    root: node.path.resolve(path),
  };
  return new FileSystemBucket(ctx);
}
