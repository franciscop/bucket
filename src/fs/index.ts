import BucketError from "../lib/BucketError.ts";
import { throwIfAborted, type ReadOptions } from "../lib/abort.ts";
import { invalidConfig, publicOrigin } from "../lib/config.ts";
import { BaseBucket } from "../lib/BaseBucket.ts";
import type { BucketInfo, FSBucket } from "../lib/types.ts";
import assertNotOsPath from "./osPathGuard.ts";
import * as node from "../lib/node.ts";
import { FSFile, fsError, TMP_FILE, type FSContext } from "./File.ts";
import { env } from "../lib/env.ts";

export interface FSConfig {
  /** Public origin the directory is served from, e.g. a static mount like
   * `http://localhost:3000/static` (falls back to `FS_PUBLIC_URL`). Used by
   * `file.publicUrl()`, which returns null without it. */
  publicUrl?: string;
}

/** Containers can run as a user that has only a number, without a name. */
function userName(): string {
  try {
    return node.os.userInfo().username;
  } catch {
    return String(process.getuid?.() ?? "");
  }
}

class FileSystemBucket extends BaseBucket<FSContext, FSFile> {
  readonly type = "FS";

  // OS directory of the current scope (the root plus the folder prefix).
  get path(): string {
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
      id: userName(),
    };
  }

  // Null when the folder does not exist, or is a file.
  async #entries(attempt = 1): Promise<import("node:fs").Dirent[] | null> {
    try {
      return await node.fsp.readdir(this.path, {
        recursive: true,
        withFileTypes: true,
      });
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code !== "ENOENT" && code !== "ENOTDIR") return fsError(err);
      const stat = await node.fsp.stat(this.path).catch(() => null);
      if (!stat?.isDirectory()) return null;
      // Node also fails when a subfolder is deleted while it reads.
      if (attempt >= 5) return fsError(err);
      return this.#entries(attempt + 1);
    }
  }

  // The filesystem has no pagination: readdir returns everything at once.
  protected async page(prefix: string) {
    const raw = await this.#entries();
    if (!raw) return { keys: [] };
    const keys = raw
      .filter((d) => d.isFile() && !TMP_FILE.test(d.name))
      .map((d) => {
        const dir =
          (d as unknown as { parentPath?: string }).parentPath ??
          (d as unknown as { path: string }).path;
        const rel = node.path.relative(this.path, node.path.join(dir, d.name));
        return prefix + rel.split(node.path.sep).join("/");
      });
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
  if (!node.fs || !node.path || !node.os)
    throw new BucketError(
      "FileSystem needs Node.js 20.16 or later, Bun or Deno",
      { code: "INVALID_CONFIG" },
    );
  if (typeof path !== "string" || !path)
    invalidConfig('FileSystem needs a folder, like "./uploads" or "."');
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
