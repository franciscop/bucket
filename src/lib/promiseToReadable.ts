// A stream over a body that `work` opens on the first read. It pulls one chunk
// per consumer read, so a slow reader never makes it buffer the body. `fail`
// translates an error found while reading.
export default function promiseToReadable(
  work: () => Promise<ReadableStream>,
  fail = (err: unknown): never => {
    throw err;
  },
): ReadableStream {
  let reader: Promise<ReadableStreamDefaultReader> | undefined;
  return new ReadableStream(
    {
      async pull(controller) {
        reader ??= work().then((body) => body.getReader());
        const body = await reader;
        const { done, value } = await body.read().catch(fail);
        if (done) controller.close();
        else controller.enqueue(value);
      },
      async cancel(reason) {
        await (await reader)?.cancel(reason);
      },
    },
    // The default of 1 pulls on creation, before anyone reads.
    { highWaterMark: 0 },
  );
}
