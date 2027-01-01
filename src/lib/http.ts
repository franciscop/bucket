// The single path every provider request takes: authorize, send, retry, and
// turn a bad status into a BucketError. Each provider supplies only its own
// `authorize` (SigV4, Azure SharedKey, a bearer token, a B2 session), so the
// abort handling, the retry policy and the error shape are written once.
import BucketError, { type BucketErrorCode } from "./BucketError.ts";
import { getTag, unescapeXml } from "./xml.ts";
import { abortable, throwIfAborted } from "./abort.ts";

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
  /** Return a refused response as it is, to read its code. The temporary
   * failures still throw. */
  raw?: boolean;
  /** false sends the request as given: no authorizer and no 401 refresh, for
   * a request that carries its own credential (a B2 upload URL). */
  auth?: boolean;
  /** The most times to send it, 3 by default. Set it to 1 inside of a retry(),
   * or they multiply. */
  tries?: number;
  /** Whether it can be sent again after a failure that may have worked, which
   * is true for all but POST. Otherwise, only when the server was busy. */
  repeatable?: boolean;
}

// Transient by nature: the same request a moment later may well succeed.
// A 408 is a request that arrived too slowly, and a 429 or a 5xx is the server
// asking to be left alone briefly.
const RETRIABLE = new Set([408, 429, 500, 502, 503, 504]);
// The server did not process these, so even a POST can be sent again.
const BUSY = new Set([429, 503]);
// Only replayable methods. Bodies here are always strings or bytes (a
// chunked upload sends one Uint8Array per part), so re-sending is always safe.
const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE"]);

/** The errors of S3 for a request that arrived too slowly, which are a 400. */
const stalled = new WeakSet<BucketError>();

/** Whether the same request may work a moment later. */
export const isTransient = (err: unknown): boolean =>
  err instanceof BucketError &&
  (err.code === "NETWORK" ||
    RETRIABLE.has(err.status ?? 0) ||
    stalled.has(err));

const MAX_WAIT = 10_000;

/** The ms that a server asks to wait, in its seconds or its date. */
function askedWait(res: Response): number {
  const after = res.headers.get("retry-after") ?? "";
  const ms = /^\d+$/.test(after)
    ? Number(after) * 1000
    : Date.parse(after) - Date.now();
  return Math.min(Math.max(ms || 0, 0), MAX_WAIT);
}

/** What each of these errors asked to wait. */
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

/** Runs `fn` until it works, up to `tries` times, while `when` accepts its
 * error. The requests in Http use it by themselves. Use it for work that needs
 * more than one request, or whose response has to be read to see a failure. */
export async function retry<T>(
  fn: () => Promise<T>,
  {
    tries = 5,
    signal,
    when = isTransient,
  }: {
    tries?: number;
    signal?: AbortSignal;
    when?: (err: unknown) => boolean;
  } = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let asked: number | undefined;
    try {
      return await fn();
    } catch (err) {
      if (attempt >= tries || !when(err)) throw err;
      asked = askedWaits.get(err as BucketError);
    }
    await backoff(attempt, signal, asked);
    throwIfAborted(signal);
  }
}

/** The signal for discarding a failed upload. It cannot be the one of the user,
 * which may have fired, but whoever aborts is waiting for this too. */
export const cleanupSignal = () => AbortSignal.timeout(10_000);

/** Azure also answers 404 and 410 while it updates its service. */
const isTemporary = (provider: string, status: number) =>
  RETRIABLE.has(status) ||
  (provider === "Azure" && (status === 404 || status === 410));

/** In ms. */
const MAX_LOGIN = 30_000;

/** Fails if a login takes too long. Every call shares it, so one that never
 * ends would block them all. */
export async function limitLogin<T>(
  provider: string,
  work: Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    const fail = () =>
      reject(
        new BucketError(`${provider} login error: no answer in 30 seconds`, {
          provider,
          code: "NETWORK",
        }),
      );
    timer = setTimeout(fail, MAX_LOGIN);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** The error of a login that did not work, which is only UNAUTHORIZED when it
 * would not work a moment later either. */
export const loginError = (provider: string, message: string, status: number) =>
  new BucketError(message, {
    provider,
    status,
    code: isTemporary(provider, status) ? "UNKNOWN" : "UNAUTHORIZED",
  });

/** The same for a login with OAuth, whose answer says what is wrong. */
export async function oauthError(
  provider: string,
  message: string,
  res: Response,
): Promise<BucketError> {
  const data = await res.json().catch(() => null);
  const { error, error_description: details } = Object(data);
  const reason = [error, details]
    .filter((text) => text && typeof text === "string")
    .join(", ");
  const end = reason && ` (${reason.slice(0, 500)})`;
  return loginError(provider, `${message}: ${res.status}${end}`, res.status);
}

/** The answer of a login with OAuth. Something in between can answer a page
 * instead, and the parser's error would quote it. */
export async function readToken<T extends { access_token: string }>(
  provider: string,
  res: Response,
): Promise<T> {
  const data = await res.json().catch((err) => {
    if (err instanceof BucketError) throw err;
    return null;
  });
  if (!data?.access_token)
    throw new BucketError(`${provider} got a login without a token`, {
      provider,
      code: "UNAUTHORIZED",
    });
  return data;
}

/** The error for a 200 that something else answered, like a web page. */
export const strangeAnswer = (provider: string, what: string) => {
  // Backblaze has no "url" option.
  const hint =
    provider === "B2"
      ? "Check whether a proxy or firewall answers instead"
      : 'Check that the "url" option is the address of its API';
  return new BucketError(
    `${provider} ${what} error: the answer is not from ${provider}. ${hint}`,
    { provider },
  );
};

/** The JSON of an answer, whose parser's error would not say what is wrong. */
export const readJson = <T>(
  res: Response,
  provider: string,
  what: string,
): Promise<T> =>
  res.json().catch((err) => {
    if (err instanceof BucketError) throw err;
    throw strangeAnswer(provider, what);
  });

/** Rethrows a failed connection as ABORTED or NETWORK. Without an abort, a
 * TimeoutError is the runtime's own limit. */
export function connectionError(
  err: unknown,
  provider: string,
  what: string,
  signal?: AbortSignal,
): never {
  if (err instanceof BucketError) throw err;
  throwIfAborted(signal);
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

/** The region that S3 names when a bucket was asked for in another one. */
function otherRegion(res: Response): string {
  const region = res.headers.get("x-amz-bucket-region");
  if (!region || res.status !== 301) return "";
  return `: the bucket is in "${region}", set the "region" option or AWS_REGION`;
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
export async function reasonOf(res: Response): Promise<string> {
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

/** Whether a 401 is for a key without the permission, as Backblaze answers. A new
 * login would not help. */
async function isDenied(res: Response): Promise<boolean> {
  const body = await res
    .clone()
    .text()
    .catch(() => "");
  return parseJson(body)?.code === "unauthorized";
}

/** Throws unless the response is 2xx or in `ok`. */
export async function checkStatus(
  res: Response,
  provider: string,
  what: string,
  ok: number[] = [],
  path?: string,
  code?: BucketErrorCode,
): Promise<Response> {
  if (res.ok || ok.includes(res.status)) return res;
  const file = path ? ` for "${path}"` : "";
  const reason = otherRegion(res) || redirection(res) || (await reasonOf(res));
  // S3 answers a 400 for temporary keys that expired.
  if (/^: ExpiredToken\b/.test(reason)) code = "UNAUTHORIZED";
  const error = new BucketError(
    `${provider} ${what} error: ${res.status}${file}${reason}`,
    { provider, status: res.status, code },
  );
  askedWaits.set(error, askedWait(res));
  if (/^: RequestTimeout\b/.test(reason)) stalled.add(error);
  throw error;
}

export interface HttpOptions {
  /** Label used in error messages and `BucketError.provider`. */
  provider: string;
  authorize: Authorizer;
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
    const { provider, authorize, refresh } = this.#opts;
    const { what = method, signal, auth = true, tries = 3 } = options;
    const verb = method.toUpperCase();
    const { repeatable = IDEMPOTENT.has(verb) } = options;
    let refreshed = false;

    // A failed login is not retried here, since each one has its own rules.
    let loginError: unknown;
    const login = <T>(work: () => Promise<T>): Promise<T> =>
      abortable(work(), signal).catch((err) => {
        loginError = err;
        throw err;
      });

    const attempt = async (): Promise<Response> => {
      const plain: HttpRequest = {
        method: verb,
        url,
        headers: { ...options.headers },
        body: options.body,
      };
      // On every attempt: a signature carries a timestamp, and a token may have
      // been refreshed since the last one.
      const req = auth ? await login(async () => authorize(plain)) : plain;
      // Cloudflare leaves the size out of a response that it compresses, and a
      // slice of one is not readable. Added after signing, since proxies can
      // change this header.
      const { Range, "x-ms-range": range = Range } = plain.headers;
      const headers =
        verb === "HEAD" || range
          ? { ...req.headers, "Accept-Encoding": "identity" }
          : req.headers;
      const res = await request(provider, what, req.url, {
        method: req.method,
        headers,
        body: req.body as BodyInit | undefined,
        signal,
      });
      let code: BucketErrorCode | undefined;
      if (res.status === 401 && refresh && auth) {
        // Also when a new login did not help, since a HEAD has no reason.
        if (refreshed || (await isDenied(res))) code = "FORBIDDEN";
        else {
          refreshed = true;
          await login(() => refresh(req));
          return attempt();
        }
      }
      if (options.raw && !code && !RETRIABLE.has(res.status)) return res;
      return checkStatus(res, provider, what, options.ok, this.#path, code);
    };

    const when = (err: unknown) => {
      if (err === loginError) return false;
      if (repeatable) return isTransient(err);
      return err instanceof BucketError && BUSY.has(err.status ?? 0);
    };
    return retry(attempt, { tries, signal, when });
  }
}
