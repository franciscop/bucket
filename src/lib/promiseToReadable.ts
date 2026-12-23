// A stream over a body that `work` opens on the first read. It pulls one chunk
// per consumer read, so a slow reader never makes it buffer the body.
export default function promiseToReadable(
  work: () => Promise<ReadableStream>,
): ReadableStream {
  let reader: Promise<ReadableStreamDefaultReader> | undefined;
  return new ReadableStream(
    {
      async pull(controller) {
        reader ??= work().then((body) => body.getReader());
        const { done, value } = await (await reader).read();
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
