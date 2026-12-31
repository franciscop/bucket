// A stream that is not read can hold a file or a connection open.
import { Readable } from "node:stream";
import http from "node:http";
import type { AddressInfo } from "node:net";

import { FS, Memory, S3 } from "../src/index.ts";
import { caught } from "./helpers.ts";

const signal = AbortSignal.abort();
const bucket = Memory();
const refused = {
  "an unknown type": (body: any) => bucket.file("a").write(body, { type: "?" }),
  "an unknown type in create()": (body: any) =>
    bucket.create(body, { type: "?" }),
  "an aborted write": (body: any) => bucket.file("a").write(body, { signal }),
  "an aborted create()": (body: any) => bucket.create(body, { signal }),
  "a slice": (body: any) => bucket.file("a").slice(1).write(body),
  "metadata that is not text": (body: any) =>
    FS("fs-tests")
      .file("a")
      .write(body, { metadata: { a: 1 as never } }),
  "metadata that cannot be sent": (body: any) =>
    S3("b", { id: "x", secret: "y" })
      .file("a")
      .write(body, { metadata: { a: "ñ" } }),
};

describe("closes the stream that it does not write", () => {
  for (const [name, write] of Object.entries(refused))
    it(`for ${name}`, async () => {
      const node = new Readable({ read() {} });
      const code = (await caught(() => write(node))).code;
      const expected = name.includes("aborted") ? "ABORTED" : "INVALID_OPTIONS";
      expect(code).toBe(name === "a slice" ? "INVALID_CONTENT" : expected);
      await new Promise((done) => setTimeout(done, 5));
      expect(node.destroyed).toBe(true);

      let cancelled = 0;
      const web = () => new ReadableStream({ cancel: () => void cancelled++ });
      await caught(() => write(web()));
      await caught(() => write(new Response(web())));
      await new Promise((done) => setTimeout(done, 5));
      expect(cancelled).toBe(2);
    });
});

it("can still answer the request that it refuses", async () => {
  const server = http.createServer(async (req, res) => {
    const err = await caught(() => refused["an unknown type"](req));
    res.writeHead(415).end(err.code);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  const res = await fetch(url, { method: "POST", body: "hello" });
  expect([res.status, await res.text()]).toEqual([415, "INVALID_OPTIONS"]);
  server.close();
});

it("says that the source timed out, and why", async () => {
  const reason = new DOMException("The source timed out", "TimeoutError");
  const source = new ReadableStream({ pull: (c) => c.error(reason) });
  const err = await caught(() => bucket.file("a").write(source));
  expect(err).toMatchObject({
    code: "ABORTED",
    name: "TimeoutError",
    message: "The source timed out",
    cause: reason,
  });
});

it("rejects an abort that comes while listing", async () => {
  for (const run of ["list", "count"] as const) {
    const controller = new AbortController();
    const files = Memory();
    await files.file("a").write("x");
    const work = files[run](undefined, { signal: controller.signal });
    controller.abort();
    expect((await caught(() => work))?.code).toBe("ABORTED");
  }
});
