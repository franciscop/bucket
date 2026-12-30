// Runs the published bundle on Node, since every other test runs on Bun.
// CI only, see .github/workflows.
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { after, describe, it } from "node:test";

import { Azure, FS, Memory, S3 } from "../index.js";

const dir = await mkdtemp(join(tmpdir(), "bucket-node-"));
after(() => rm(dir, { recursive: true, force: true }));

for (const [name, bucket] of Object.entries({
  FS: FS(dir),
  Memory: Memory(),
})) {
  describe(name, () => {
    it("writes, reads, lists and removes", async () => {
      const file = await bucket.file("basic/a.json").write('{"a":1}');
      assert.equal(await file.text(), '{"a":1}');
      assert.deepEqual(await file.json(), { a: 1 });
      assert.equal((await file.info()).size, 7);
      assert.equal(await file.slice(1, 4).text(), '"a"');

      const folder = bucket.folder("basic");
      assert.deepEqual(
        (await folder.list()).map((f) => f.path),
        ["basic/a.json"],
      );
      await folder.remove(/./);
      assert.equal(await file.exists(), false);
      await assert.rejects(file.text(), { code: "NOT_FOUND" });
    });

    it("writes every kind of content", async () => {
      const bytes = new TextEncoder().encode("hello");
      for (const content of [
        "hello",
        bytes,
        Buffer.from("hello"),
        bytes.buffer,
        new Blob(["hello"]),
        new Response("hello"),
        new Blob(["hello"]).stream(),
        Readable.from([Buffer.from("hel"), Buffer.from("lo")]),
        Readable.from(["hel", "lo"]),
      ]) {
        const file = await bucket.file("content.txt").write(content);
        assert.equal(await file.text(), "hello");
      }
    });

    it("streams a file larger than one chunk", async () => {
      const data = Buffer.alloc(20 * 1024 * 1024, "0123456789");
      const source = await bucket.file("large.bin").write(data);
      const web = bucket.file("web.bin");
      await source.stream().pipeTo(web.writable());
      const node = bucket.file("node.bin");
      await pipeline(source.nodeReadable(), node.nodeWritable());
      assert.ok(data.equals(await web.bytes()));
      assert.ok(data.equals(await node.bytes()));
    });

    it("copies and moves", async () => {
      const file = await bucket.file("from.txt").write("hello");
      const copy = await file.copyTo("copy.txt");
      const moved = await file.moveTo("moved.txt");
      assert.equal(await copy.text(), "hello");
      assert.equal(await moved.text(), "hello");
      assert.equal(await file.exists(), false);
    });
  });
}

it("lists more files than a function can take as arguments", async () => {
  const bucket = Memory();
  const count = 200_000;
  const source = await bucket.file("0").write("");
  for (let i = 1; i < count; i++) await source.copyTo(String(i));
  assert.equal(await bucket.count(), count);
  assert.equal((await bucket.list()).length, count);
});

it("sends a large Azure upload without headers that it did not sign", async () => {
  const types = [];
  const server = createServer((req, res) => {
    types.push(req.headers["content-type"]);
    req.resume().on("end", () => res.writeHead(201).end());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/account`;
  const bucket = Azure("c", { account: "account", key: "a2V5", url });
  await bucket.file("large.bin").write(new Uint8Array(9 * 1024 * 1024));
  // Two parts, and the list that joins them.
  assert.deepEqual(types, [undefined, undefined, undefined]);
});

it("waits for a slow upload of a text stream", async () => {
  const sizes = [];
  const server = createServer(async (req, res) => {
    let size = 0;
    for await (const chunk of req) size += chunk.length;
    sizes.push(size);
    setTimeout(() => res.writeHead(201).end(), 30);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/account`;
  const bucket = Azure("c", { account: "account", key: "a2V5", url });
  const path = join(dir, "large.csv");
  await writeFile(path, "a,b,c\n".repeat(3_000_000));
  await bucket.file("large.csv").write(createReadStream(path, "utf8"));
  // The last one is the list that joins the parts.
  const sent = sizes.slice(0, -1).reduce((sum, size) => sum + size, 0);
  assert.equal(sent, 18_000_000);
});

it("writes a two-way stream whose other way stays open", async () => {
  for (const closes of [false, true]) {
    const stream = new Duplex({
      read() {},
      write: (_chunk, _encoding, done) => done(),
      autoDestroy: false,
    });
    stream.push("hello");
    stream.push(null);
    if (closes) setTimeout(() => stream.destroy(), 50);
    const file = await Memory().file("a.txt").write(stream);
    assert.equal(await file.text(), "hello");
  }
});

it("signs URLs", async () => {
  const bucket = S3("b", { id: "id", secret: "secret" });
  const url = new URL(
    await bucket.file("a.txt").signedUrl({ expires: "5min" }),
  );
  assert.equal(url.searchParams.get("X-Amz-Expires"), "300");
  assert.match(url.searchParams.get("X-Amz-Signature"), /^[0-9a-f]{64}$/);
});
