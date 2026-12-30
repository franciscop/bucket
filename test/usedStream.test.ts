// A stream has nothing left once it is read, which must not empty the file.
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { PassThrough, Readable, type Writable } from "node:stream";

import { Memory, S3 } from "../src/index.ts";
import { caught } from "./helpers.ts";

const drain = async (stream: Readable) => {
  for await (const _ of stream);
};

describe("writing a Node stream", () => {
  const old = () => Memory().file("a.txt").write("old");

  it("refuses one that was already read", async () => {
    const file = await old();
    const stream = Readable.from([Buffer.from("x")]);
    await drain(stream);
    const err = await caught(() => file.write(stream));
    expect(err.code).toBe("INVALID_CONTENT");
    expect(await file.text()).toBe("old");
  });

  it("refuses one that was destroyed, giving its error", async () => {
    const file = await old();
    const reason = new Error("client left");
    const stream = new Readable({ read() {} });
    stream.on("error", () => {}).destroy(reason);
    const err = await caught(() => file.write(stream));
    expect(err).toMatchObject({ code: "INVALID_CONTENT", cause: reason });
    expect(await file.text()).toBe("old");
  });

  it("does not read ahead more than a few pieces", async () => {
    let made = 0;
    const source = new Readable({
      highWaterMark: 1,
      read() {
        this.push(made++ < 50 ? Buffer.alloc(1000) : null);
      },
    });
    const writer = Memory().file("a.bin");
    let most = 0;
    let taken = 0;
    // A destination that is slower than the source.
    const slow = new WritableStream({
      async write() {
        await new Promise((done) => setTimeout(done, 1));
        most = Math.max(most, made - ++taken);
      },
    });
    Object.assign(writer, { sink: () => slow });
    await writer.write(source);
    expect(taken).toBe(50);
    expect(most).toBeLessThan(10);
  });

  it("refuses a request that something else read", async () => {
    const file = await old();
    const codes: unknown[] = [];
    const server = http.createServer(async (req, res) => {
      if (req.url === "/read") await drain(req);
      codes.push((await caught(() => file.write(req)))?.code);
      res.end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    const post = (path: string, body: string) =>
      fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body });
    await post("/read", "new");
    expect(await file.text()).toBe("old");
    await post("/", "new");
    expect(await file.text()).toBe("new");
    server.close();
    expect(codes).toEqual(["INVALID_CONTENT", undefined]);
  });

  it("accepts the classes of the readable-stream package", async () => {
    // Its streams are not instances of Node's own class.
    const foreign = (state: object) => ({
      pipe() {},
      async *[Symbol.asyncIterator]() {
        yield Buffer.from("ne");
        yield Buffer.from("w");
      },
      ...state,
    });
    const file = await old();
    for (const state of [
      { readableEnded: true },
      { destroyed: true },
      { _readableState: { endEmitted: true } },
    ]) {
      const err = await caught(() => file.write(foreign(state) as never));
      expect(err.code).toBe("INVALID_CONTENT");
    }
    expect(await file.text()).toBe("old");
    await file.write(foreign({}) as never);
    expect(await file.text()).toBe("new");
  });

  describe("from the readable-stream package", () => {
    // By its path, since runtimes can replace the package with their own.
    const { PassThrough } = createRequire(import.meta.url)(
      "../node_modules/readable-stream/readable.js",
    ) as typeof import("node:stream");
    const half = (end: (stream: Readable) => void) => {
      const stream = new PassThrough();
      stream.write("half");
      setTimeout(() => end(stream), 10);
      return stream;
    };

    it("is not one of Node's own", () => {
      expect(new PassThrough() instanceof Readable).toBe(false);
    });

    it("writes a whole one", async () => {
      const file = await old();
      await file.write(
        half((stream) => (stream as never as Writable).end("!")),
      );
      expect(await file.text()).toBe("half!");
    });

    it("keeps the file when it is cut", async () => {
      const file = await old();
      // tar-stream only emits the event.
      for (const cut of [
        (stream: Readable) => stream.destroy(),
        (stream: Readable) => stream.emit("close"),
      ]) {
        const err = await caught(() => file.write(half(cut)));
        expect(err.code).toBe("ABORTED");
        expect(await file.text()).toBe("old");
      }
    });

    it("keeps the file and the error when it fails", async () => {
      const file = await old();
      const reason = new Error("boom");
      const stream = half((stream) => stream.destroy(reason));
      expect(await caught(() => file.write(stream))).toBe(reason as never);
      expect(await file.text()).toBe("old");
    });
  });

  it("waits for a slow upload when it has an encoding", async () => {
    const { fetch } = globalThis;
    let size = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.body instanceof Uint8Array) size += init.body.length;
      await new Promise((done) => setTimeout(done, 20));
      return new Response("<R><UploadId>u</UploadId></R>");
    }) as typeof globalThis.fetch;
    try {
      const stream = new PassThrough().setEncoding("utf8");
      const writing = S3("b", {
        id: "x",
        secret: "y",
        url: "https://a.example",
      })
        .file("a.csv")
        .write(stream);
      const chunk = Buffer.alloc(64 * 1024, "a");
      for (let i = 0; i < 300; i++)
        if (!stream.write(chunk))
          await new Promise((done) => stream.once("drain", done));
      stream.end();
      await writing;
      expect(size).toBe(300 * chunk.length);
    } finally {
      globalThis.fetch = fetch;
    }
  });

  it("accepts an empty one, and one whose start was put back", async () => {
    const file = await old();
    await file.write(Readable.from([]));
    expect(await file.text()).toBe("");

    const stream = Readable.from([Buffer.from("head"), Buffer.from("tail")]);
    await new Promise((done) => stream.once("readable", done));
    stream.unshift(stream.read(4));
    await file.write(stream);
    expect(await file.text()).toBe("headtail");
  });
});
