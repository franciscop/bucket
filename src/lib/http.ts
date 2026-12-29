// The single path every provider request takes: authorize, send, retry, and
// turn a bad status into a BucketError. Each provider supplies only its own
// `authorize` (SigV4, Azure SharedKey, a bearer token, a B2 session), so the
// abort handling, the retry policy and the error shape are written once.
import BucketError from "./BucketError.ts";
import { getTag, unescapeXml } from "./xml.ts";
import { abortable, rethrow, throwIfAborted } from "./abort.ts";

export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
}

/** Fills in a request's auth. May rewrite headers or the url (query signing). */
export type Authorizer = (
  req: HttpRequest,
) => Promise<HttpRequest> | HttpRequest;

export interface SendOptions {
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  /** Statuses to accept besides 2xx, e.g. 404 on a delete. */
  ok?: number[];
  /** Label for the error message, e.g. "GET" or "list". */
  what?: string;
  /** Return the response whatever the status, leaving the check to the caller. */
  raw?: boolean;
  /** false sends the request as given: no authorizer and no 401 refresh, for
   * a request that carries its own credential (a B2 upload URL). */
  auth?: boolean;
}

// Transient by nature: the same request a moment later may well succeed.
// A 408 is a request that arrived too slowly, and a 429 or a 5xx is the server
// asking to be left alone briefly.
const RETRIABLE = new Set([408, 429, 500, 502, 503, 504]);
// Only replayable methods. Bodies here are always strings or bytes (a
// chunked upload sends one Uint8Array per part), so re-sending is always safe.
const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE"]);

/** Whether the same request may work a moment later. */
export const isTransient = (err: unknown): boolean =>
  err instanceof BucketError &&
  (err.code === "NETWORK" || RETRIABLE.has(err.status ?? 0));

const MAX_WAIT = 10_000;

/** The ms that a server asks to wait, in its seconds or its date. */
function askedWait(res: Response): number {
  const after = res.headers.get("retry-after") ?? "";
  const ms = /^\d+$/.test(after)
    ? Number(after) * 1000
    : Date.parse(after) - Date.now();
  return Math.min(Math.max(ms || 0, 0), MAX_WAIT);
}

/** The same for the errors, for whoever retries after catching one. */
const askedWaits = new WeakMap<BucketError, number>();

/** Waits before another attempt, or until aborted. Exponential with jitter, so
 * clients throttled together do not all come back at once. It is on top of the
 * `asked` ms. */
export const backoff = (attempt: number, signal?: AbortSignal, asked = 0) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const ms = asked + 2 ** attempt * 100 * (0.5 + Math.random());
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
    if (signal?.aborted) done();
  });

/** Runs `fn` up to 5 times while it fails for a temporary reason. It is for a
 * POST that is safe to repeat, since Http sends those only once. */
export async function retry<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let asked: number | undefined;
    try {
      return await fn();
    } catch (err) {
      if (attempt >= 5 || !isTransient(err)) throw err;
      asked = askedWaits.get(err as BucketError);
    }
    await backoff(attempt, signal, asked);
    throwIfAborted(signal);
  }
}

/** Rethrows a failed connection as ABORTED or NETWORK. */
export function connectionError(
  err: unknown,
  provider: string,
  what: string,
  signal?: AbortSignal,
): never {
  if (err instanceof BucketError) throw err;
  try {
    rethrow(err, signal);
  } catch (error) {
    if (error instanceof BucketError) throw error;
  }
  const reason = err instanceof Error ? err.message : String(err);
  throw new BucketError(`${provider} ${what} error: ${reason}`, {
    provider,
    code: "NETWORK",
    cause: err,
  });
}

/** A fetch() that fails with a BucketError, also while its body is read. */
export async function request(
  provider: string,
  what: string,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const signal = init.signal ?? undefined;
  const fail = (err: unknown) => connectionError(err, provider, what, signal);
  throwIfAborted(signal);
  // Following one can turn a write into a GET with no body, which succeeds, and
  // takes the content and the session token to another host.
  const res = await fetch(url, { redirect: "manual", ...init }).catch(fail);
  for (const method of ["text", "json", "arrayBuffer", "blob"] as const) {
    const read = res[method].bind(res) as () => Promise<unknown>;
    Object.defineProperty(res, method, {
      value: () =>
        read().catch((err) => {
          // The body arrived whole, but it is not JSON.
          if (err instanceof SyntaxError) throw err;
          return fail(err);
        }),
    });
  }
  return res;
}

/** Where a response redirects to, without the query since it can be signed. */
function redirection(res: Response): string {
  const location = res.headers.get("location");
  if (!location || res.status < 300 || res.status > 399) return "";
  const { origin, pathname } = new URL(location, res.url || "http://unknown");
  return `, a redirect to ${origin}${pathname}. Redirects are not followed, so change the "url" option to match`;
}

const parseJson = (text: string) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** The code and message that the provider gave for an error. Only those, since
 * the rest of a signature error has what was signed. */
async function reasonOf(res: Response): Promise<string> {
  const body = await res.text().catch((err) => {
    if (err instanceof BucketError && err.code === "ABORTED") throw err;
    return "";
  });
  const json = parseJson(body);
  const { code, message } = json
    ? {
        code: json.error?.errors?.[0]?.reason ?? json.code,
        message: json.error?.message ?? json.message,
      }
    : {
        // A HEAD has no body, and only Azure repeats the code in a header.
        code: getTag(body, "Code") || res.headers.get("x-ms-error-code"),
        message: unescapeXml(getTag(body, "Message")),
      };
  // Azure adds more lines, with the id and time of the request.
  const text = String(message || "").split("\n")[0];
  const reason = [code, text].filter(Boolean).join(", ");
  return reason && `: ${reason}`;
}

/** Throws unless the response is 2xx or in `ok`. */
export async function checkStatus(
  res: Response,
  provider: string,
  what: string,
  ok: number[] = [],
  path?: string,
): Promise<Response> {
  if (res.ok || ok.includes(res.status)) return res;
  const file = path ? ` for "${path}"` : "";
  const reason = redirection(res) || (await reasonOf(res));
  const error = new BucketError(
    `${provider} ${what} error: ${res.status}${file}${reason}`,
    { provider, status: res.status },
  );
  askedWaits.set(error, askedWait(res));
  throw error;
}

export interface HttpOptions {
  /** Label used in error messages and `BucketError.provider`. */
  provider: string;
  authorize: Authorizer;
  /** Extra attempts after a retriable failure. 0 disables retrying. */
  retries?: number;
  /** Called once when an authorized request comes back 401, before it is
   * authorized again and retried. For credentials that expire (a B2 session). */
  refresh?: (req: HttpRequest) => Promise<void>;
}

export class Http {
  #opts: HttpOptions;
  #path?: string;

  constructor(opts: HttpOptions, path?: string) {
    this.#opts = opts;
    this.#path = path;
  }

  /** The same one, with the file that its errors name. */
  for(path: string): Http {
    return new Http(this.#opts, path);
  }

  get(url: string, options?: SendOptions): Promise<Response> {
    return this.send("GET", url, options);
  }

  head(url: string, options?: SendOptions): Promise<Response> {
    return this.send("HEAD", url, options);
  }

  put(url: string, options?: SendOptions): Promise<Response> {
    return this.send("PUT", url, options);
  }

  post(url: string, options?: SendOptions): Promise<Response> {
    return this.send("POST", url, options);
  }

  delete(url: string, options?: SendOptions): Promise<Response> {
    return this.send("DELETE", url, options);
  }

  /** Sends one authorized request, retrying transient failures. The verb
   * methods above are the usual entry; this is for a method held in a variable. */
  async send(
    method: string,
    url: string,
    options: SendOptions = {},
  ): Promise<Response> {
    const { provider, retries = 2, authorize, refresh } = this.#opts;
    const attempts = IDEMPOTENT.has(method.toUpperCase()) ? retries + 1 : 1;
    let attempt = 0;
    let asked = 0;
    let refreshed = false;

    for (;;) {
      if (attempt) await backoff(attempt, options.signal, asked);
      asked = 0;
      // Re-authorize on every attempt: a signature carries a timestamp, and a
      // token may have been refreshed since the last try.
      const plain: HttpRequest = {
        method: method.toUpperCase(),
        url,
        headers: { ...options.headers },
        body: options.body,
      };
      const req =
        options.auth === false
          ? plain
          : await abortable(Promise.resolve(authorize(plain)), options.signal);
      // Cloudflare leaves the size out of a response that it compresses. Added
      // after signing, since proxies can change this header.
      const headers =
        req.method === "HEAD"
          ? { ...req.headers, "Accept-Encoding": "identity" }
          : req.headers;
      // Only the transport goes in the try: a bad status is decided below, so
      // that throwing on a 403 can never look like a network failure to retry.
      let res: Response;
      try {
        res = await request(provider, options.what ?? method, req.url, {
          method: req.method,
          headers,
          body: req.body as BodyInit | undefined,
          signal: options.signal,
        });
      } catch (err) {
        // An abort is the caller's decision, never something to retry.
        if (err instanceof BucketError && err.code === "ABORTED") throw err;
        if (++attempt >= attempts) throw err;
        continue;
      }
      if (
        res.status === 401 &&
        refresh &&
        options.auth !== false &&
        !refreshed
      ) {
        refreshed = true;
        await abortable(refresh(req), options.signal);
        continue;
      }
      if (RETRIABLE.has(res.status) && ++attempt < attempts) {
        asked = askedWait(res);
        continue;
      }
      return options.raw
        ? res
        : checkStatus(
            res,
            provider,
            options.what ?? method,
            options.ok,
            this.#path,
          );
    }
  }
}
