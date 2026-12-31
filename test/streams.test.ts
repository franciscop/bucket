import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FileSystem, Memory, S3 } from "../src/index.ts";
import {
  caught,
  codeOf,
  makeResponse,
  mockFetch,
  restoreFetch,
} from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "bucket-streams-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const s3 = () => S3("b", { id: "x", secret: "y", url: "https://s3.example" });

for (const [name, bucket] of Object.entries({
  Memory: Memory(),
  FS: FileSystem(root),
}))
  describe(`streams on ${name}`, () => {
    it("fail when aborted midway", async () => {
      const file = await bucket
        .file("big.bin")
        .write(new Uint8Array(1_000_000));
      const canceller = new AbortController();
      const reader = file.stream({ signal: canceller.signal }).getReader();
      await reader.read();
      canceller.abort();
      expect(await codeOf(() => reader.read())).toBe("ABORTED");
    });

    it("refuse one that something else is reading", async () => {
      const file = await bucket.file("a.txt").write("old");
      const stream = new Blob(["new"]).stream();
      stream.getReader();
      const err = await caught(() => file.write(stream));
      expect(err.code).toBe("INVALID_CONTENT");
      expect(await file.text()).toBe("old");
      if (name === "FS")
        expect(readdirSync(root).filter((n) => n.startsWith("."))).toEqual([]);
    });
  });

describe("FS files", () => {
  it("are only opened when the stream is read", async () => {
    const file = await FileSystem(root).file("late.txt").write("old");
    const stream = file.stream();
    await new Promise((done) => setTimeout(done, 50));
    await file.write("new");
    expect(await new Response(stream).text()).toBe("new");
  });

  it("leave a folder alone when deleting its path", async () => {
    const bucket = FileSystem(root);
    await bucket.file("folder/a.txt").write("x");
    await bucket.file("folder").delete();
    await bucket.file("folder/a.txt/b.txt").delete();
    expect(existsSync(join(root, "folder/a.txt"))).toBe(true);
  });
});

describe("remote files", () => {
  restoreFetch();

  it("abort the request of a stream cancelled before its answer", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    mockFetch(
      (_, init) =>
        new Promise((_, reject) => {
          const signal = init!.signal!;
          started.resolve(signal);
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const reader = s3().file("a.txt").stream().getReader();
    const read = reader.read();
    const signal = await started.promise;
    await reader.cancel();
    expect(signal.aborted).toBe(true);
    expect((await read).done).toBe(true);
  });

  it("throw when reading an empty one as JSON", async () => {
    mockFetch(async () => new Response(""));
    const err = await caught(() => s3().file("a.json").json());
    expect(err).toBeInstanceOf(SyntaxError);
  });

  it("copy onto themselves by writing the content again", async () => {
    const sent: string[] = [];
    mockFetch(async (_, init) => {
      const headers = new Headers(init?.headers);
      sent.push(init?.method ?? "GET");
      expect(headers.has("x-amz-copy-source")).toBe(false);
      if (init?.method !== "PUT")
        return new Response("hi", { headers: { "content-type": "text/csv" } });
      expect(headers.get("content-type")).toBe("text/csv");
      expect(String(new TextDecoder().decode(init.body as Uint8Array))).toBe(
        "hi",
      );
      return new Response("");
    });
    const file = await s3().file("a.txt").copyTo("a.txt");
    expect(file.path).toBe("a.txt");
    expect(sent.sort()).toEqual(["GET", "HEAD", "PUT"]);
  });

  it("give a new date each time on Memory", async () => {
    const file = await Memory().file("a.txt").write("x");
    const { modified } = (await file.info())!;
    const time = modified.getTime();
    modified.setFullYear(1999);
    expect((await file.info())!.modified.getTime()).toBe(time);
  });
});

describe("writing a large Blob", () => {
  restoreFetch();

  it("reads it in pieces, keeping its type", async () => {
    const blob = new Blob([new Uint8Array(20 << 20)], { type: "image/png" });
    blob.arrayBuffer = () => Promise.reject(new Error("read whole"));
    const sent: string[] = [];
    mockFetch(async (url, init) => {
      const { searchParams } = new URL(url);
      const type = new Headers(init?.headers).get("content-type");
      if (searchParams.has("uploads")) sent.push(`start ${type}`);
      if (searchParams.has("partNumber"))
        sent.push(`${(init!.body as unknown as Uint8Array).length >> 20} MB`);
      return makeResponse("<R><UploadId>u</UploadId><ETag>e</ETag></R>", 200, {
        etag: "e",
      });
    });
    await S3("b", { id: "x", secret: "y" }).file("a").write(blob);
    expect(sent).toEqual(["start image/png", "8 MB", "8 MB", "4 MB"]);
  });
});

it("keeps what was written when the buffer changes later", async () => {
  for (const bucket of [Memory(), FileSystem(join(root, "buffers"))]) {
    const data = Buffer.from("hello");
    const file = await bucket.file("a.txt").write(data);
    data.fill(65);
    expect(await file.text()).toBe("hello");
    (await file.bytes()).fill(65);
    expect(await file.text()).toBe("hello");
    const copy = await file.copyTo("b.txt");
    (await copy.bytes()).fill(65);
    expect(await copy.text()).toBe("hello");
    await bucket.delete(/./);
  }
});

describe("a file of Bun's own S3 client", () => {
  restoreFetch();

  it("is streamed, in one upload if small", async () => {
    const MB = 1 << 20;
    let size = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response(new Uint8Array(size)),
    });
    const client = new Bun.S3Client({
      accessKeyId: "x",
      secretAccessKey: "y",
      bucket: "b",
      endpoint: `http://localhost:${server.port}`,
    });
    for (const [length, parts] of [
      [5, 0],
      [20 * MB, 3],
    ]) {
      size = length;
      const sent: string[] = [];
      mockFetch(async (url, init) => {
        sent.push(
          `${init?.method}${url.includes("partNumber") ? " part" : ""}`,
        );
        return makeResponse(
          "<CompleteMultipartUploadResult><UploadId>u</UploadId><ETag>e</ETag></CompleteMultipartUploadResult>",
          200,
          { etag: "e" },
        );
      });
      const source = client.file("a");
      source.arrayBuffer = () => Promise.reject(new Error("read at once"));
      await s3().file("a").write(source);
      expect(sent.filter((one) => one === "PUT part").length).toBe(parts);
      if (!parts) expect(sent).toEqual(["PUT"]);
    }
    server.stop(true);
  });
});
