// Turning paths and `type` options into MIME types, and back.
import BucketError from "./BucketError.ts";
import mimes from "./mimes.ts";

// Own keys only: a plain lookup of "constructor" finds the one of every object.
const lookup = (map: Record<string, string>, key: string) =>
  Object.hasOwn(map, key) ? map[key] : undefined;

export function getContentType(path: string): string | undefined {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? undefined : lookup(mimes, path.slice(dot + 1).toLowerCase());
}

// A `type` option is an extension when it is plain alphanumeric ("png",
// ".png"); anything else is taken as a mime type ("image/png").
const isExtension = (type: string): boolean => /^\.?[a-zA-Z0-9]+$/.test(type);

const bare = (type: string): string =>
  type.trim().replace(/^\./, "").toLowerCase();

/** Mime type for a `type` option given as a mime type or an extension. */
export function toMime(type: string): string | undefined {
  const value = type.trim();
  if (!value) return undefined;
  return isExtension(value) ? lookup(mimes, bare(value)) : value;
}

/** Refuses a `type` option that is neither a full type nor a known extension. */
export function assertType(type?: string): void {
  if (!type?.trim() || type.includes("/") || lookup(mimes, bare(type))) return;
  throw new BucketError(
    `Unknown type ${JSON.stringify(type)}. Use a known extension like "png", a full type like "image/png", or add yours to \`mimes\``,
    { code: "INVALID_OPTIONS" },
  );
}

// Several extensions share a mime type; these are the ones worth generating.
const PREFERRED: Record<string, string> = {
  "text/html": "html",
  "image/jpeg": "jpg",
  "text/javascript": "js",
  "audio/midi": "mid",
  "text/plain": "txt",
  "image/tiff": "tiff",

  // Other names that browsers and systems use for the ones in the list.
  "application/javascript": "js",
  "application/x-gzip": "gz",
  "application/x-rar-compressed": "rar",
  "application/x-zip-compressed": "zip",
  "audio/mp3": "mp3",
  "audio/x-aiff": "aiff",
  "audio/x-flac": "flac",
  "audio/x-m4a": "m4a",
  "audio/x-wav": "wav",
  "image/jpg": "jpg",
  "image/x-icon": "ico",
  "text/xml": "xml",
  "video/matroska": "mkv",
};

let extensions: Record<string, string> | null = null;

/** Extension for a `type` option ("image/png", "png" and ".png" all give
 * ".png"), or "" when the mime type maps to no known extension. */
export function getExtension(type: string): string {
  const value = type.trim();
  if (!value) return "";
  if (isExtension(value)) return "." + bare(value);
  if (!extensions) {
    extensions = { ...PREFERRED };
    for (const [ext, mime] of Object.entries(mimes)) extensions[mime] ??= ext;
  }
  const ext = extensions[value.split(";")[0].trim().toLowerCase()];
  return ext ? "." + ext : "";
}

// Content-type for a write: explicit option first, then the destination path's
// extension, then the type a Blob, File or Response carries, if any.
export function resolveContentType(
  path: string,
  content: unknown,
  options?: { type?: string },
): string | undefined {
  return (
    (options?.type ? toMime(options.type) : undefined) ??
    getContentType(path) ??
    (content instanceof Blob && content.type ? content.type : undefined) ??
    (content instanceof Response
      ? (content.headers.get("content-type") ?? undefined)
      : undefined)
  );
}
