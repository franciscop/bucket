// Shared by every provider factory while it resolves its options and env
// into a config.
import BucketError from "./BucketError.ts";

export const invalidConfig = (message: string): never => {
  throw new BucketError(message, { code: "INVALID_CONFIG" });
};

/** A URL without its protocol, for telling whether two point to one place. */
export const address = (url: string): string => {
  const { host, pathname } = new URL(url);
  return host + pathname.replace(/\/+$/, "");
};

/** A URL as an origin to append paths to: no trailing slash, "" when unset. */
export const origin = (url?: string): string => (url ?? "").replace(/\/+$/, "");

export interface Keys {
  id?: string;
  secret?: string;
  sessionToken?: string;
}

/** Keys only work together, so they all come from the options or all from env. */
export const resolveKeys = (name: string, own: Keys, fromEnv: Keys) => {
  const passed = [own.id, own.secret, own.sessionToken].some(
    (key) => key !== undefined,
  );
  const { id = "", secret = "", sessionToken } = passed ? own : fromEnv;
  if (passed && !(id && secret))
    invalidConfig(
      `${name} needs both "id" and "secret" when passing any of its keys. ` +
        "Pass none of them to read them all from the environment.",
    );
  return { id, secret, sessionToken };
};
