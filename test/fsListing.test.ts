import fsp from "node:fs/promises";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FS, Memory } from "../src/index.ts";
import { codeOf } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "bucket-listing-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("listing FS", () => {
  const readdir = fsp.readdir;
  afterEach(() => {
    fsp.readdir = readdir;
  });

  const failing = (folder: string, code: string) => {
    fsp.readdir = ((...args: Parameters<typeof readdir>) =>
      String(args[0]).includes(folder)
        ? Promise.reject(Object.assign(new Error("failed"), { code }))
        : readdir(...args)) as typeof readdir;
  };

  it("skips a subfolder that is deleted meanwhile", async () => {
    const bucket = FS(join(root, "deleted"));
    for (const name of ["a.txt", "gone/b.txt", "kept/deep/c.txt"])
      await bucket.file(name).write("x");
    for (const code of ["ENOENT", "ENOTDIR"]) {
      failing("gone", code);
      const paths = (await bucket.list()).map((file) => file.path);
      expect(paths).toEqual(["a.txt", "kept/deep/c.txt"]);
    }
  });

  it("fails for a subfolder that it cannot read", async () => {
    const bucket = FS(join(root, "locked"));
    await bucket.file("secret/a.txt").write("x");
    failing("secret", "EACCES");
    expect(await codeOf(() => bucket.list())).toBe("FORBIDDEN");
  });

  // Creating symlinks on Windows needs elevated permissions.
  it.skipIf(process.platform === "win32")(
    "never enters linked folders, nor deletes what they have",
    async () => {
      const outside = FS(join(root, "outside"));
      await outside.file("keep.txt").write("x");
      const bucket = FS(join(root, "linked"));
      await bucket.file("a.txt").write("x");
      symlinkSync(join(root, "outside"), join(root, "linked", "link"));
      symlinkSync(join(root, "linked"), join(root, "linked", "loop"));
      const removed = await bucket.remove(/./);
      expect(removed.map((file) => file.path)).toEqual(["a.txt"]);
      expect(await outside.count()).toBe(1);
    },
  );

  it("still lists nothing for a folder that is missing, or a file", async () => {
    await FS(root).file("a.txt").write("x");
    expect(await FS(join(root, "missing")).list()).toEqual([]);
    expect(await FS(root).folder("a.txt").list()).toEqual([]);
  });
});

it("lists FS and Memory in the order of the cloud providers", async () => {
  // As R2 returned them. The disk may not tell "b.txt" from "B.txt".
  const names = ["10.txt", "9.txt", "B.txt", "a-1.txt", "a.txt", "a1.txt", "c"];
  for (const bucket of [FS(root).folder("order"), Memory()]) {
    for (const name of [...names].reverse()) await bucket.file(name).write("x");
    expect((await bucket.list()).map((file) => file.name)).toEqual(names);
  }
});
