import { abortError, throwIfAborted } from "./abort.ts";

export interface GuardedSink {
  start?(): Promise<void>;
  write(chunk: unknown): Promise<void>;
  close(): Promise<void>;
  /** Removes whatever was written so far. Runs at most once, never rejects. */
  discard(): Promise<void>;
}

/** A WritableStream that discards its work on any failure, and on an abort even
 * when nothing is being written. */
export default function guardedWritable(
  sink: GuardedSink,
  signal?: AbortSignal,
): WritableStream {
  let busy = false;
  let discarding: Promise<void> | undefined;
  let onAbort = () => {};

  const unlisten = () => signal?.removeEventListener("abort", onAbort);
  const discard = () => {
    unlisten();
    return (discarding ??= sink.discard());
  };
  // The spec never calls abort() when the sink itself fails, so clean up here.
  const guard = async (work: () => Promise<void>) => {
    busy = true;
    try {
      throwIfAborted(signal);
      await work();
    } catch (err) {
      await discard();
      throw err;
    } finally {
      busy = false;
    }
  };

  return new WritableStream({
    start(controller) {
      onAbort = async () => {
        // The work in progress fails by itself, and discards then.
        if (busy) return;
        await discard();
        controller.error(abortError(signal));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      return guard(async () => {
        await sink.start?.();
        throwIfAborted(signal);
      });
    },
    write: (chunk) =>
      guard(async () => {
        await sink.write(chunk);
        throwIfAborted(signal);
      }),
    close: () => guard(() => sink.close()).then(unlisten),
    abort: discard,
  });
}
