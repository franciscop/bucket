// Node's recursive readdir() fails if a subfolder is deleted while it reads.
import fsp from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FS, Memory } from "../src/index.ts";
import { codeOf } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "bucket-listing-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("listing FS while a subfolder is deleted", () => {
  const readdir = fsp.readdir;
  afterEach(() => {
    fsp.readdir = readdir;
  });

  const failing = (times: number, code = "ENOENT") => {
    let calls = 0;
    fsp.readdir = ((...args: Parameters<typeof readdir>) =>
      ++calls <= times
        ? Promise.reject(Object.assign(new Error("gone"), { code }))
        : readdir(...args)) as typeof readdir;
    return () => calls;
  };

  it("lists again", async () => {
    await FS(root).file("a.txt").write("x");
    for (const code of ["ENOENT", "ENOTDIR"]) {
      const calls = failing(2, code);
      expect(await FS(root).count()).toBe(1);
      expect(calls()).toBe(3);
    }
  });

  it("fails instead of listing nothing when it keeps happening", async () => {
    const calls = failing(Infinity);
    expect(await codeOf(() => FS(root).list())).toBe("NOT_FOUND");
    expect(calls()).toBe(5);
  });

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
