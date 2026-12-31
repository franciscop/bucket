import BucketError from "./BucketError.ts";
import { assertOptions } from "./config.ts";

/** Options accepted by every method that performs I/O. */
export interface ReadOptions {
  /** Aborts the operation. Rejects with a `BucketError` of code `"ABORTED"`. */
  signal?: AbortSignal;
}

/**
 * The error every aborted operation rejects with. `code` is the stable axis to
 * branch on, while `name` mirrors the signal's own reason so the standard
 * idiom keeps working: a plain abort is an "AbortError", but
 * `AbortSignal.timeout()` is a "TimeoutError", which is how you tell a slow
 * server from a user who navigated away.
 */
export function abortError(signal?: { reason?: unknown }): BucketError {
  const reason = signal?.reason as
    { name?: string; message?: string } | undefined;
  const err = new BucketError(reason?.message || "The operation was aborted", {
    code: "ABORTED",
    cause: reason,
  });
  err.name = reason?.name || "AbortError";
  return err;
}

/** Refuses the options that a method without a body does not have. */
export function assertReadOptions(opts?: ReadOptions): void {
  if (opts != null)
    assertOptions("This method", opts, ["signal"], "INVALID_OPTIONS");
}

/** Throws before doing any work with a wrong option or an aborted signal. */
export function checkOptions(opts?: ReadOptions): void {
  assertReadOptions(opts);
  throwIfAborted(opts?.signal);
}

/** Throws before doing any work when the signal is already aborted. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

/**
 * Normalizes whatever a provider threw: an abort becomes our BucketError, and
 * anything else passes through untouched.
 */
export function rethrow(err: unknown, signal?: AbortSignal): never {
  if (signal?.aborted) throw abortError(signal);
  const name = (err as { name?: string })?.name;
  // From another signal, like the one of the stream to write.
  if (name === "AbortError" || name === "TimeoutError")
    throw abortError({ reason: err });
  throw err;
}

/** Runs `fn`, converting an abort into a `BucketError` with code `"ABORTED"`. */
export async function withAbort<T>(
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  throwIfAborted(signal);
  try {
    return await fn();
  } catch (err) {
    rethrow(err, signal);
  }
}

/** Stops waiting for `work` on an abort. The work itself goes on, for the ones
 * who share it, like a login. */
export function abortable<T>(
  work: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortError(signal));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
