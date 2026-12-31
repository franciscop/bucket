// Folder support: a folder is a bucket scoped to a key prefix. `bucket.folder()`
// returns a copy of the bucket with its prefix set; these helpers resolve every
// user-supplied path against that prefix and validate it. Paths share one
// syntax on every provider, including the filesystem: "/" separates segments,
// "." and ".." are applied, and a leading "/" anchors at the bucket root.

import BucketError from "./BucketError.ts";

const invalid = (path: string, reason = ""): never => {
  throw new BucketError(`Invalid path: "${path}"${reason && `, ${reason}`}`, {
    code: "INVALID_PATH",
  });
};

/** Without this, "uploads/" plus an empty name would be the file "uploads". */
const endsInFolder = (path: string) => /(^|\/)\.{0,2}$/.test(path);

// Resolve a path expression against a folder prefix. Returns a bare key, where
// "" is the bucket root. Throws INVALID_PATH when ".." climbs above the bucket
// root, and on backslashes (URL parsers treat "\" as "/", so "..\" would be a
// hidden traversal on path-style endpoints).
export const resolvePath = (base: string, path: string): string => {
  if (typeof path !== "string" || path.includes("\\")) invalid(path);
  const out = !path.startsWith("/") && base ? base.split("/") : [];
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!out.length)
        throw new BucketError(`Path escapes the bucket: "${path}"`, {
          code: "INVALID_PATH",
        });
      out.pop();
    } else out.push(segment);
  }
  return out.join("/");
};

// Key for `bucket.file(name)`: any path syntax is allowed, but the resolved
// result must name a file inside the bucket/folder it is called on. file() is
// where untrusted strings arrive, so containment is checked on the result.
export const fileKey = (prefix: string, name: string): string => {
  const key = resolvePath(prefix, name);
  if (endsInFolder(name)) invalid(name, "it ends in a folder, not in a file");
  if (!key || (prefix && !key.startsWith(prefix + "/"))) invalid(name);
  return key;
};

// Prefix for `bucket.folder(path)`: pure navigation. "../" climbs to the
// parent folder, a leading "/" anchors at the bucket root, and only the bucket
// root itself is impassable. Returns "" for the bucket root.
export const folderKey = (prefix: string, path: string): string => {
  // An empty variable would then list, or delete, the parent folder.
  if (path === "") invalid(path, 'use folder(".") for this same folder');
  return resolvePath(prefix, path);
};

// Key for a copyTo()/moveTo() string destination: navigates like folder(),
// and a trailing "/" means "into that folder, keeping the file name".
export const destKey = (prefix: string, dest: string, name: string): string => {
  // Only a trailing "/" means to keep the name.
  if (endsInFolder(dest) && !dest.endsWith("/")) invalid(dest);
  const key = resolvePath(prefix, dest.endsWith("/") ? dest + name : dest);
  if (!key) invalid(dest);
  return key;
};

// Translate the current folder plus an optional RegExp into what a provider
// `list()` needs: `query` is the folder prefix to send to the provider, and
// `test(key)` re-checks each returned full key so results never leak outside the
// folder. The RegExp is matched folder-relative (against the path below the
// folder). `test` alone is sufficient, so Memory lists everything and relies on it.
export function scope(
  prefix: string,
  filter?: RegExp,
): { query: string; test: (key: string) => boolean } {
  const dir = prefix ? prefix + "/" : "";
  return {
    query: dir,
    test: (key) => {
      if (!key.startsWith(dir)) return false;
      // An empty object that some services and consoles create for a folder.
      if (key.endsWith("/")) return false;
      if (!filter) return true;
      // A /g or /y RegExp resumes from lastIndex, which skips every other key.
      filter.lastIndex = 0;
      return filter.test(key.slice(dir.length));
    },
  };
}
