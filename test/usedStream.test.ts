// A stream has nothing left once it is read, which must not empty the file.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

import { Memory } from "../src/index.ts";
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
