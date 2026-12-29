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

    it("explains the filter of each method", async () => {
      for (const method of ["list", "count", "scan"]) {
        const err = await caught(() => bucket[method]("*.txt"));
        expect(err.code).toBe("INVALID_FILTER");
        expect(err.message).toStartWith(`${method}() takes a RegExp filter`);
        expect(err.message).not.toContain("remove");
      }
      for (const method of ["list", "remove"]) {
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
      expect(err.code).toBe("INVALID_CONTENT");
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
