// Shared by every provider factory while it resolves its options and env
// into a config.
import BucketError, { type BucketErrorCode } from "./BucketError.ts";
import { env } from "./env.ts";

export const invalidConfig = (message: string): never => {
  throw new BucketError(message, { code: "INVALID_CONFIG" });
};

/** Refuses the options that do not exist. Ignoring a wrong name, like "endpoint",
 * could reach the real bucket instead of a local one. */
export function assertOptions<T extends object>(
  owner: string,
  options: T,
  known: (keyof T & string)[],
  code: BucketErrorCode = "INVALID_CONFIG",
): void {
  const names = `"${known.join('", "')}"`;
  // Not typeof, since an AbortSignal without its { signal } would be ignored.
  if (Object.prototype.toString.call(options) !== "[object Object]")
    throw new BucketError(
      `${owner} takes an object of options, with any of ${names}`,
      { code },
    );
  for (const [key, value] of Object.entries(options))
    if (value !== undefined && !(known as string[]).includes(key))
      throw new BucketError(
        `${owner} does not have the option "${key}", only ${names}`,
        { code },
      );
  // Easy to mistake for its controller, which would never abort anything.
  const { signal } = options as { signal?: AbortSignal };
  if (signal != null && typeof signal.aborted !== "boolean")
    throw new BucketError(
      'The option "signal" must be an AbortSignal, like controller.signal',
      { code },
    );
}

/** A URL without its protocol, for telling whether two point to one place. */
export const address = (url: string): string => {
  const { host, pathname } = new URL(url);
  return host + pathname.replace(/\/+$/, "");
};

/** Checks a value that becomes part of a URL, like the name of a bucket. */
export const assertName = (what: string, value: string, hint = ""): void => {
  if (typeof value !== "string" || !value)
    invalidConfig(`${what} is missing${hint && `: ${hint}`}`);
  if (/[\s/\\?#]/.test(value))
    invalidConfig(`${what} "${value}" cannot have spaces, slashes, "?" or "#"`);
};

/** A URL as an origin to append paths to: no trailing slash, "" when unset. */
export const origin = (what: string, url: string = ""): string => {
  if (!url) return "";
  // Not in the message, since a query can hold a token.
  if (!/^https?:\/\/[^\s?#]+$/.test(url) || !URL.canParse(url))
    invalidConfig(
      `${what} must be a full URL like "https://example.com", without "?" or "#"`,
    );
  return url.replace(/\/+$/, "");
};

/** Like origin(), but it can also be a path within the current site, where "/"
 * is its root. */
export const publicOrigin = (what: string, url: string = ""): string =>
  /^\/[^\s?#]*$/.test(url) ? url.replace(/\/+$/, "") || "/" : origin(what, url);

export interface Keys {
  id?: string;
  secret?: string;
  sessionToken?: string;
}

/** Keys only work together, so they all come from the options or all from env,
 * where `vars` are their names. Without any it throws, unless `optional`. */
export const resolveKeys = (
  name: string,
  own: Keys,
  vars: Keys & { id: string; secret: string },
  optional = false,
) => {
  const fromEnv: Keys = {
    id: env[vars.id],
    secret: env[vars.secret],
    sessionToken: vars.sessionToken && env[vars.sessionToken],
  };
  const names = `${vars.id} and ${vars.secret}`;
  const passed = [own.id, own.secret, own.sessionToken].some(
    (key) => key !== undefined,
  );
  const { id = "", secret = "", sessionToken } = passed ? own : fromEnv;
  if (passed && !(id && secret))
    invalidConfig(
      `${name} needs both "id" and "secret" when passing any of its keys. ` +
        `Pass none of them to read ${names} from the environment.`,
    );
  if (!passed && !!id !== !!secret)
    invalidConfig(
      `${name} needs both ${names} in the environment, and only one is set`,
    );
  if (!id && !optional)
    invalidConfig(
      `${name} needs an "id" and "secret" as options, or ${names} in the environment`,
    );
  // They are sent as headers, and often read from files with a line break.
  for (const [key, value] of Object.entries({ id, secret, sessionToken }))
    if (value && !/^[\x21-\x7e]+$/.test(value))
      invalidConfig(`${name} "${key}" has spaces or invalid characters`);
  return { id, secret, sessionToken };
};
