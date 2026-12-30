// Lines that nothing else would notice missing, each protecting some data.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FS, Memory, S3 } from "../src/index.ts";
import { codeOf, makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "bucket-details-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const s3 = () => S3("b", { id: "x", secret: "y" });

describe("reading slices", () => {
  restoreFetch();

  it("stops before the end when both sides count from it", async () => {
    mockFetch(async (_, init) => {
      const data = "0123456789";
      const headers = new Headers(init?.headers);
      const [, from, to] =
        /^bytes=(-?\d+)-?(\d*)$/.exec(headers.get("range") ?? "") ?? [];
      const body = data.slice(
        Number(from ?? 0),
        to ? Number(to) + 1 : undefined,
      );
      return makeResponse(
        init?.method === "HEAD" ? null : body,
        from ? 206 : 200,
        {
          "content-length": String(body.length),
        },
      );
    });
    expect(await s3().file("a").slice(-5, -2).text()).toBe("567");
    expect(await s3().file("a").slice(-5).text()).toBe("56789");
  });

  it("streams nothing from an empty one on FS", async () => {
    const file = await FS(root).file("empty.txt").write("hello");
    expect(await new Response(file.slice(0, 0).stream()).text()).toBe("");
  });
});

describe("writing streams on FS", () => {
  it.if(existsSync("/dev/fd"))("closes the files that failed", async () => {
    const open = () => readdirSync("/dev/fd").length;
    const before = open();
    for (let i = 0; i < 20; i++) {
      const body = new ReadableStream({
        pull(controller) {
          if (i % 2) controller.enqueue(new Uint8Array(10));
          controller.error(new Error("cut"));
        },
      });
      expect(await codeOf(() => FS(root).file("cut").write(body))).not.toBe("");
      const writer = FS(root).file("cut").writable().getWriter();
      await writer.write("some");
      await writer.abort();
    }
    expect(open() - before).toBeLessThan(5);
  });

  it("saves nothing when it is aborted while it closes", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const file = FS(root).file("aborted.txt");
    const writer = file.writable({ signal }).getWriter();
    await writer.write("some");
    const closed = codeOf(() => writer.close());
    controller.abort();
    expect(await closed).toBe("ABORTED");
    expect(await file.exists()).toBe(false);
  });
});

describe("keeping a copy", () => {
  restoreFetch();

  it("of what is left of a chunk that was written", async () => {
    const parts: Uint8Array[] = [];
    mockFetch(async (url, init) => {
      if (url.includes("partNumber"))
        parts.push(Uint8Array.from(init!.body as unknown as Uint8Array));
      return makeResponse(
        "<CompleteMultipartUploadResult><UploadId>u</UploadId><ETag>e</ETag></CompleteMultipartUploadResult>",
        200,
        { etag: "e" },
      );
    });
    const writer = s3().file("a").writable().getWriter();
    const chunk = new Uint8Array(9 << 20).fill(1);
    await writer.write(chunk);
    chunk.fill(2);
    await writer.close();
    expect(parts.map((part) => part.length >> 20)).toEqual([8, 1]);
    expect(parts[1].every((byte) => byte === 1)).toBe(true);
  });

  it("of the metadata on Memory", async () => {
    const file = await Memory()
      .file("a")
      .write("x", { metadata: { owner: "ana" } });
    (await file.info())!.metadata.owner = "bob";
    expect((await file.info())!.metadata).toEqual({ owner: "ana" });
  });
});
