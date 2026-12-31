import BucketError from "./BucketError.ts";
import parse from "./parse.ts";
import type { UrlOptions } from "./types.ts";

/** Seconds from an `expires` option, defaulting to an hour. */
export const expiresIn = (opts: UrlOptions = {}): number => {
  // Not the default for a misspelled option, which would last too long.
  const isOptions = typeof opts === "object" && opts !== null;
  if (!isOptions || Object.keys(opts).some((key) => key !== "expires"))
    throw new BucketError(
      `Expected options like { expires: "15min" }, got ${JSON.stringify(opts)}`,
      { code: "INVALID_OPTIONS" },
    );
  const { expires = 3600 } = opts;
  const isValid = typeof expires === "number" || typeof expires === "string";
  const seconds = isValid ? parse(expires) : null;
  // The providers only take whole seconds.
  if (seconds !== null && seconds > 0 && seconds < Infinity)
    return Math.ceil(seconds);
  const got = typeof expires === "string" ? `"${expires}"` : expires;
  throw new BucketError(`Invalid expires: ${got}`, {
    code: "INVALID_OPTIONS",
  });
};
