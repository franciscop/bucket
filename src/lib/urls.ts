import BucketError from "./BucketError.ts";

// How a bucket key goes into a URL, for every provider. Encoding it in full
// keeps "?", "#", "+" and "%" part of the key instead of the URL's syntax.

/** RFC 3986: like encodeURIComponent, but !'()* are encoded too. */
export const rfc3986 = (s: string): string =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );

/** Splits a key that goes in a URL. Every URL parser applies "." and "..", even
 * when encoded, so a key with them would lead to another file. */
function segments(key: string): string[] {
  const parts = key.split("/");
  if (parts.includes(".") || parts.includes(".."))
    throw new BucketError(
      `"${key}" cannot be in a URL, which would apply its "." or ".."`,
      { code: "INVALID_PATH" },
    );
  return parts;
}

/** A key as a URL path: every segment encoded, "/" kept. */
export const encodeKey = (key: string): string =>
  segments(key).map(rfc3986).join("/");

/** A key as one segment of a URL, "/" included. */
export function encodeSegment(key: string): string {
  if (!key.includes("/")) segments(key);
  return encodeURIComponent(key);
}

// Each segment in full, so "a#b.png" never turns into a fragment.
export function encodePublicPath(path: string): string {
  return segments(path).map(encodeURIComponent).join("/");
}

/** Joins a configured public origin with a bucket-relative path. */
export function publicUrlFrom(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${encodePublicPath(path)}`;
}
