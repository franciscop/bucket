import promiseToReadable from "./promiseToReadable.ts";

// A source that counts how many chunks have been pulled from it.
function counted(total = 100) {
  const state = { pulled: 0, cancelled: false };
  const source = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        if (state.pulled++ < total) c.enqueue(new Uint8Array(1024));
        else c.close();
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 1 },
  );
  return { source, state };
}

const tick = () => new Promise((r) => setTimeout(r, 50));

describe("promiseToReadable", () => {
  it("reads ahead only as far as the consumer asks", async () => {
    const { source, state } = counted();
    await promiseToReadable(async () => source)
      .getReader()
      .read();
    await tick();
    expect(state.pulled).toBeLessThan(5);
  });

  it("passes every chunk through in order", async () => {
    const { source } = counted(10);
    let bytes = 0;
    for await (const chunk of promiseToReadable(async () => source))
      bytes += chunk.byteLength;
    expect(bytes).toBe(10 * 1024);
  });

  it("cancels the source when the consumer cancels", async () => {
    const { source, state } = counted();
    const reader = promiseToReadable(async () => source).getReader();
    await reader.read();
    await reader.cancel();
    expect(state.cancelled).toBe(true);
  });

  it("never opens the source when nothing reads it", async () => {
    let opened = 0;
    const open = () =>
      promiseToReadable(async () => {
        opened++;
        return counted().source;
      });
    open();
    await open().cancel();
    await tick();
    expect(opened).toBe(0);
  });

  it("cancels a source that was still opening", async () => {
    const { source, state } = counted();
    const opening = Promise.withResolvers<void>();
    const reader = promiseToReadable(async () => {
      opening.resolve();
      await tick();
      return source;
    }).getReader();
    const read = reader.read();
    await opening.promise;
    await reader.cancel();
    expect((await read).done).toBe(true);
    expect(state.cancelled).toBe(true);
  });

  it("keeps the error of the destination when both sides fail", async () => {
    let source!: ReadableStreamDefaultController;
    const body = new ReadableStream({ start: (c) => void (source = c) });
    source.enqueue("a");
    const dest = new WritableStream({
      write() {
        source.error(new TypeError("terminated"));
        throw new Error("upload failed");
      },
    });
    const copy = promiseToReadable(async () => body).pipeTo(dest);
    expect(await copy.catch((err) => err.message)).toBe("upload failed");
  });

  it("surfaces a failure to open the source as a read error", async () => {
    const stream = promiseToReadable(async () => {
      throw new Error("not found");
    });
    await expect(stream.getReader().read()).rejects.toThrow("not found");
  });
});
