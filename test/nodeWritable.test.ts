// destroy() gives up on a Node stream, so it must never save the file.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";

import { FS, Memory, S3 } from "../src/index.ts";
import { caught, mockFetch, restoreFetch } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "bucket-node-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const write = (stream: NodeJS.WritableStream, data: string | Uint8Array) =>
  new Promise<void>((done) => stream.write(data, () => done()));
const closed = (stream: Writable) =>
  new Promise<void>((done) => stream.once("close", done));

for (const [name, bucket] of Object.entries({
  FS: FS(root),
  Memory: Memory(),
}))
  describe(`nodeWritable() on ${name}`, () => {
    const open = async () => {
      const file = await bucket.file("a.txt").write("old");
      return { file, stream: file.nodeWritable() as Writable };
    };
    afterEach(() => {
      const left = readdirSync(root).filter((f) => f.endsWith(".tmp"));
      expect(left).toEqual([]);
    });

    it("saves the file on end()", async () => {
      const { file, stream } = await open();
      await write(stream, "new ");
      stream.end("file");
      await finished(stream);
      expect(await file.text()).toBe("new file");
    });

    it("keeps the old file on destroy(), with or without an error", async () => {
      for (const error of [undefined, new Error("stop")]) {
        const { file, stream } = await open();
        const errors: Error[] = [];
        stream.on("error", (err) => errors.push(err));
        await write(stream, "half");
        stream.destroy(error);
        await closed(stream);
        expect(await file.text()).toBe("old");
        expect(errors).toEqual(error ? [error] : []);
      }
    });

    it("keeps the old file when destroyed before any write", async () => {
      const { file, stream } = await open();
      stream.destroy();
      await closed(stream);
      expect(await file.text()).toBe("old");
    });

    it("keeps the old file when the source of a pipe goes away", async () => {
      const { file, stream } = await open();
      const source = new Readable({ read() {} });
      source.push("half");
      source.on("close", () => stream.destroy());
      source.pipe(stream);
      await new Promise((r) => setTimeout(r, 20));
      source.destroy();
      await closed(stream);
      expect(await file.text()).toBe("old");
    });

    it("keeps the old file when a pipeline fails", async () => {
      const { file, stream } = await open();
      const source = async function* () {
        yield "half";
        throw new Error("source failed");
      };
      const done = closed(stream);
      const err = await caught(() => pipeline(source, stream));
      await done;
      expect(err.message).toBe("source failed");
      expect(await file.text()).toBe("old");
    });

    it("fails with the reason of an aborted signal", async () => {
      const file = await bucket.file("a.txt").write("old");
      for (const early of [true, false]) {
        const controller = new AbortController();
        if (early) controller.abort(new Error("too slow"));
        const { signal } = controller;
        const stream = file.nodeWritable({ signal }) as Writable;
        const failed = caught(() => finished(stream));
        if (!early) {
          await write(stream, "half");
          controller.abort(new Error("too slow"));
        }
        expect(await failed).toMatchObject({
          code: "ABORTED",
          message: "too slow",
        });
        expect(await file.text()).toBe("old");
      }
    });

    it("decodes strings in the encoding given", async () => {
      const { file, stream } = await open();
      stream.end("6869", "hex");
      await finished(stream);
      expect(await file.text()).toBe("hi");
    });
  });

describe("nodeWritable() on a remote bucket", () => {
  restoreFetch();

  const open = (respond: (method: string) => Promise<Response>) => {
    const sent: string[] = [];
    mockFetch((url, init) => {
      sent.push(`${init!.method}${new URL(url).search.slice(0, 4)}`);
      return new Promise((resolve, reject) => {
        init!.signal?.addEventListener("abort", () =>
          reject(init!.signal!.reason),
        );
        respond(init!.method!).then(resolve, reject);
      });
    });
    const file = S3("b", { id: "x", secret: "y" }).file("a.bin");
    return { sent, stream: file.nodeWritable() as Writable };
  };
  const xml = async () => new Response("<R><UploadId>id</UploadId></R>");

  it("sends nothing for a small file", async () => {
    const { sent, stream } = open(xml);
    await write(stream, "half");
    stream.destroy();
    await closed(stream);
    expect(sent).toEqual([]);
  });

  it("cancels a large upload, stopping the chunk being sent", async () => {
    const { sent, stream } = open((method) =>
      method === "PUT" ? new Promise(() => {}) : xml(),
    );
    stream.write(new Uint8Array(9 << 20));
    while (sent.length < 2) await new Promise((r) => setTimeout(r, 5));
    stream.destroy();
    await closed(stream);
    expect(sent).toEqual(["POST?upl", "PUT?par", "DELETE?upl"]);
  });

  it("gives the error of a failed upload", async () => {
    const { stream } = open(async () => new Response("", { status: 403 }));
    const failed = caught(() => finished(stream));
    stream.end("x");
    expect(await failed).toMatchObject({ code: "FORBIDDEN" });
  });
});
