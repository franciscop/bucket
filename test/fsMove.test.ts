// A move on the filesystem renames the file, except when it is to another disk.
import {
  existsSync,
  mkdtempSync,
  promises,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FS } from "../src/index.ts";
import { caught } from "./helpers.ts";

describe("a move to another disk", () => {
  const root = mkdtempSync(join(tmpdir(), "bucket-move-"));
  const { rename, copyFile } = promises;
  const [one, two] = [FS(join(root, "one")), FS(join(root, "two"))];
  const source = join(root, "one", "a.txt");

  beforeEach(async () => {
    await one.file("a.txt").write("new");
    await two.file("b.txt").write("old");
    // Only the temporary files can be renamed, as they are next to the file.
    promises.rename = async (from, to) => {
      if (String(from).endsWith(".tmp")) return rename(from, to);
      throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    };
  });
  afterEach(() => {
    Object.assign(promises, { rename, copyFile });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("copies the file and then removes it", async () => {
    await one.file("a.txt").moveTo(two.file("b.txt"));
    expect(await two.file("b.txt").text()).toBe("new");
    expect(existsSync(source)).toBe(false);

    await one.file("a.txt").write("again");
    const moved = await one.file("a.txt").moveTo("c/d.txt");
    expect(moved.path).toBe("c/d.txt");
    expect(await moved.text()).toBe("again");
    expect(existsSync(source)).toBe(false);
  });

  it("keeps both files when the copy fails", async () => {
    promises.copyFile = async () => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    };
    const err = await caught(() => one.file("a.txt").moveTo("e.txt"));
    expect(err.message).toContain("disk full");
    expect(await one.file("a.txt").text()).toBe("new");
    expect(await one.file("e.txt").exists()).toBe(false);
    expect(readdirSync(join(root, "one")).join()).not.toContain(".tmp");
  });

  it("does nothing when it is already aborted", async () => {
    promises.rename = rename;
    const signal = AbortSignal.abort();
    for (const dest of ["f.txt", two.file("b.txt")]) {
      const err = await caught(() =>
        one.file("a.txt").moveTo(dest, { signal }),
      );
      expect(err.code).toBe("ABORTED");
    }
    expect(await one.file("a.txt").text()).toBe("new");
    expect(await two.file("b.txt").text()).toBe("old");
  });
});

describe("rename()", () => {
  // Windows has no paths that start with "/".
  it.skipIf(process.platform === "win32")(
    "works in a folder with the same path as the bucket",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "bucket-move-"));
      const bucket = FS(root);
      const folder = bucket.folder(root.slice(1));
      const file = await folder.file("a.txt").write("a");
      const renamed = await file.rename("b.txt");
      expect(renamed.path).toBe(`${root.slice(1)}/b.txt`);
      expect(await renamed.text()).toBe("a");
      expect(await file.exists()).toBe(false);
      rmSync(root, { recursive: true, force: true });
    },
  );

  it("refuses a name with a backslash", async () => {
    const root = mkdtempSync(join(tmpdir(), "bucket-move-"));
    const file = await FS(root).file("dir/a.txt").write("a");
    const err = await caught(() => file.rename("..\\b.txt"));
    expect(err.code).toBe("INVALID_PATH");
    expect(await file.text()).toBe("a");
    rmSync(root, { recursive: true, force: true });
  });
});

describe("a move onto itself", () => {
  it("keeps the file, and fails when there is none", async () => {
    const root = mkdtempSync(join(tmpdir(), "bucket-move-"));
    const bucket = FS(root);
    const file = await bucket.file("dir/a.txt").write("a");
    await file.moveTo("/dir/a.txt");
    await file.moveTo(bucket.file("dir/a.txt"));
    expect(await file.text()).toBe("a");
    for (const path of ["none.txt", "dir"])
      for (const dest of [path, bucket.file(path)]) {
        const err = await caught(() => bucket.file(path).moveTo(dest));
        expect(err.code).toBe("NOT_FOUND");
      }
    rmSync(root, { recursive: true, force: true });
  });
});
