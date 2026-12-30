import { throwIfAborted } from "./abort.ts";

// A stream over a body that `work` opens on the first read. It pulls one chunk
// per consumer read, so a slow reader never makes it buffer the body. Its signal
// aborts when cancelled before it opens. `fail` translates a reading error.
export default function promiseToReadable(
  work: (signal: AbortSignal) => Promise<ReadableStream>,
  fail = (err: unknown): never => {
    throw err;
  },
  signal?: AbortSignal,
): ReadableStream {
  const canceller = new AbortController();
  let reader: Promise<ReadableStreamDefaultReader> | undefined;
  let opened = false;
  return new ReadableStream(
    {
      async pull(controller) {
        // A body that is already in memory does not know of the signal.
        throwIfAborted(signal);
        reader ??= work(canceller.signal).then((body) => body.getReader());
        const body = await reader;
        opened = true;
        const { done, value } = await body.read().catch(fail);
        if (done) controller.close();
        else controller.enqueue(value);
      },
      async cancel(reason) {
        if (!opened) canceller.abort();
        // One that already failed would replace the error of whoever cancels.
        await reader?.then((body) => body.cancel(reason)).catch(() => {});
      },
    },
    // The default of 1 pulls on creation, before anyone reads.
    { highWaterMark: 0 },
  );
}
