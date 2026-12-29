import BucketError from "./BucketError.ts";
import parse from "./parse.ts";
import type { UrlOptions } from "./types.ts";

/** Seconds from an `expires` option, defaulting to an hour. */
export const expiresIn = (opts: UrlOptions = {}): number => {
  // Not the default for a misspelled option, which would last too long.
  const isOptions = typeof opts === "object" && opts !== null;
  if (!isOptions || (!("expires" in opts) && Object.keys(opts).length))
    throw new BucketError(
      `Expected options like { expires: "15min" }, got ${JSON.stringify(opts)}`,
      { code: "INVALID_CONFIG" },
    );
  const { expires = 3600 } = opts;
  const seconds = parse(expires);
  // The providers only take whole seconds.
  if (seconds !== null && seconds > 0 && seconds < Infinity)
    return Math.ceil(seconds);
  const got = typeof expires === "string" ? `"${expires}"` : expires;
  throw new BucketError(`Invalid expires: ${got}`, {
    code: "INVALID_CONFIG",
  });
};
