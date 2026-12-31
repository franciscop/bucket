// Mistakes that TypeScript catches, but that JavaScript only sees at runtime.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { B2, FileSystem, Memory, R2, S3 } from "../src/index.ts";
import { caught, codeOf } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "bucket-arguments-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

for (const [name, bucket] of Object.entries({
  Memory: Memory(),
  FS: FileSystem(root),
}) as [string, any][])
  describe(`wrong arguments on ${name}`, () => {
    it("refuses names that are not text", async () => {
      const file = await bucket.file("a.txt").write("x");
      for (const bad of [undefined, null, 5, {}])
        for (const run of [
          () => bucket.file(bad),
          () => bucket.folder(bad),
          () => file.rename(bad),
          () => file.copyTo(bad),
          () => file.moveTo(bad),
        ])
          expect(await codeOf(run)).toBe("INVALID_PATH");
      for (const bad of [bucket, bucket.folder("docs")])
        for (const run of [() => file.copyTo(bad), () => file.moveTo(bad)])
          expect(await codeOf(run)).toBe("INVALID_PATH");
      expect(await file.text()).toBe("x");
    });

    it("refuses the options that a method does not have", async () => {
      const file = await bucket.file("options/a.txt").write("x");
      const { signal } = new AbortController();
      const methods: Record<string, (opts: any) => unknown> = {
        "bucket.info": (opts) => bucket.info(opts),
        list: (opts) => bucket.list(/^none/, opts),
        count: (opts) => bucket.count(/^none/, opts),
        scan: (opts) => bucket.scan(/^none/, opts),
        "bucket.delete": (opts) => bucket.delete(/^none/, opts),
        info: (opts) => file.info(opts),
        exists: (opts) => file.exists(opts),
        text: (opts) => file.text(opts),
        json: (opts) => bucket.file("options/a.json").json(opts),
        arrayBuffer: (opts) => file.arrayBuffer(opts),
        blob: (opts) => file.blob(opts),
        bytes: (opts) => file.bytes(opts),
        stream: (opts) => file.stream(opts),
        nodeReadable: (opts) => file.nodeReadable(opts),
        rename: (opts) => bucket.file("c.txt").rename("d.txt", opts),
        delete: (opts) => bucket.file("d.txt").delete(opts),
      };
      await bucket.file("options/a.json").write({ a: 1 });
      for (const [method, run] of Object.entries(methods)) {
        // The signal needs its { signal }.
        for (const bad of [
          { cache: "1h" },
          { signal, limit: 1 },
          { signal: new AbortController() },
          signal,
          "x",
        ])
          expect([method, await codeOf(() => run(bad))]).toEqual([
            method,
            "INVALID_OPTIONS",
          ]);
        for (const good of [undefined, {}, { signal }, { cache: undefined }]) {
          // The rename takes it away.
          await bucket.file("c.txt").write("x");
          await run(good);
        }
      }
      expect(await file.text()).toBe("x");
      for (const method of ["signedUrl", "uploadUrl"])
        for (const bad of [{ expires: 60, type: "a/b" }, { signal }, "15min"])
          expect(await codeOf(() => file[method](bad))).toBe("INVALID_OPTIONS");
      const other = Memory().file("b.txt");
      const writes: Record<string, (opts: any) => unknown> = {
        write: (opts) => file.write("y", opts),
        writable: (opts) => file.writable(opts),
        nodeWritable: (opts) => file.nodeWritable(opts),
        copyTo: (opts) => file.copyTo("options/b.txt", opts),
        "copyTo another bucket": (opts) => file.copyTo(other, opts),
        "copyTo of a slice": (opts) => file.slice(0, 1).copyTo("c.txt", opts),
        moveTo: (opts) => file.moveTo("c.txt", opts),
      };
      for (const [method, run] of Object.entries(writes))
        for (const bad of [
          { cacheControl: "1h" },
          { cache: "1 huor" },
          { signal: new AbortController() },
          signal,
          "x",
        ])
          expect([method, await codeOf(() => run(bad))]).toEqual([
            method,
            "INVALID_OPTIONS",
          ]);
      expect(await file.text()).toBe("x");
    });

    it("explains the most common mistakes", async () => {
      const file = await bucket.file("mistakes.txt").write("x");
      const mistakes: Record<string, [() => unknown, string]> = {
        "an empty folder": [() => bucket.folder(""), "INVALID_PATH"],
        "a missing await": [
          () => file.write({ text: file.text() }),
          "INVALID_CONTENT",
        ],
        "a missing await in a list": [
          () => file.write([file.text()]),
          "INVALID_CONTENT",
        ],
        "a bucket as the content": [
          () => file.write(bucket),
          "INVALID_CONTENT",
        ],
        "a wrong type": [
          () => bucket.create("x", { type: 5 }),
          "INVALID_OPTIONS",
        ],
        "a date as expires": [
          () => file.signedUrl({ expires: new Date() }),
          "INVALID_OPTIONS",
        ],
      };
      for (const [name, [run, code]] of Object.entries(mistakes))
        expect([name, await codeOf(run)]).toEqual([name, code]);
      expect(() => bucket.folder("")).toThrow('folder(".")');
      expect(await file.text()).toBe("x");
      const files = await bucket.folder("docs").folder(".").list();
      expect(files).toEqual([]);
    });

    it("explains how to delete one file, or many", async () => {
      const file = await bucket.file("kept.txt").write("x");
      const message = async (filter: unknown) => {
        const err = await caught(() => bucket.delete(filter));
        expect(err.code).toBe("INVALID_FILTER");
        return err.message;
      };
      expect(await message("kept.txt")).toBe(
        'delete() needs a RegExp filter, got the string "kept.txt". To delete one file, use .file("kept.txt").delete()',
      );
      for (const filter of ["*.txt", "docs/", "", undefined])
        expect(await message(filter)).toContain("Use a RegExp like");
      expect(await file.exists()).toBe(true);
    });

    it("explains the filter of each method", async () => {
      for (const method of ["list", "count", "scan"]) {
        const err = await caught(() => bucket[method]("*.txt"));
        expect(err.code).toBe("INVALID_FILTER");
        expect(err.message).toStartWith(`${method}() takes a RegExp filter`);
        expect(err.message).not.toContain("delete");
      }
      for (const method of ["list", "delete"]) {
        const { signal } = new AbortController();
        const err = await caught(() => bucket[method]({ signal }));
        expect(err.message).toContain("The filter goes first");
      }
    });
  });

describe("metadata that is not text", () => {
  it("is refused by its key", async () => {
    const file = Memory().file("a.txt");
    for (const value of [5, null, undefined, {}]) {
      const metadata = { width: value } as never;
      const err = await caught(() => file.write("x", { metadata }));
      expect(err.code).toBe("INVALID_OPTIONS");
      expect(err.message).toContain('"width"');
    }
    expect(await file.exists()).toBe(false);
  });
});

describe("the environment", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env))
      if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  it("is read when the bucket is created", async () => {
    process.env.AWS_BUCKET = "from-env";
    process.env.AWS_ACCESS_KEY_ID = "env-id";
    process.env.AWS_SECRET_ACCESS_KEY = "env-secret";
    expect((await S3().info()).name).toBe("from-env");
    expect(await S3().file("a.txt").signedUrl()).toContain("=env-id%2F");
    process.env.MEMORY_PUBLIC_URL = "https://cdn.example";
    expect(await Memory().file("a.txt").publicUrl()).toBe(
      "https://cdn.example/a.txt",
    );
  });

  it("names the variables that are missing", async () => {
    for (const [make, prefix, id, secret] of [
      [() => B2("b"), "B2_", "B2_APPLICATION_KEY_ID", "B2_APPLICATION_KEY"],
      [
        () => R2("b", { account: "a", url: "" }),
        "R2_",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
      ],
    ] as const) {
      for (const key of Object.keys(process.env))
        if (key.startsWith(prefix)) delete process.env[key];
      expect((await caught(make)).message).toContain(`${id} and ${secret}`);
      process.env[id] = "x";
      expect((await caught(make)).message).toContain("only one is set");
    }
  });
});
