// This test only covers the things specific for this bucket;
// any shared API test is under test/index.test.ts at the root

// FileSystem-specific: paths are bucket-relative like the remote providers.
// A leading "/" anchors at the bucket root (never the OS root), file.path is
// the path within the bucket, and nothing resolves outside the root folder.

import fs from "node:fs";
import { resolve, join } from "node:path";
import { describe, expect, it, spyOn } from "bun:test";

import FileSystem from "./index.ts";

const ROOT = resolve("./fs-tests");
const bucket = FileSystem("./fs-tests/");

const errorCode = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
};

describe("FileSystem bucket-relative paths", () => {
  it("file.path is the path within the bucket, not the OS path", () => {
    expect(bucket.file("a/b.txt").path).toBe("a/b.txt");
    expect(bucket.folder("a").file("b.txt").path).toBe("a/b.txt");
  });

  it("a leading / means the bucket root, not the filesystem root", () => {
    expect(bucket.file("/b.txt").path).toBe("b.txt");
    expect(bucket.folder("a").file("/a/b.txt").path).toBe("a/b.txt");
    expect(errorCode(() => bucket.folder("a").file("/b.txt"))).toBe(
      "INVALID_PATH",
    );
  });

  it("the OS location is join(root, file.path)", async () => {
    const file = bucket.file("a/os-check.txt");
    await file.write("here");
    const fs = await import("node:fs/promises");
    expect(await fs.readFile(join(ROOT, file.path), "utf-8")).toBe("here");
    await file.remove();
  });

  it("folder('../') climbs back within the root only", () => {
    expect(bucket.folder("a").folder("..").file("x.txt").path).toBe("x.txt");
    expect(errorCode(() => bucket.folder("a").folder("../.."))).toBe(
      "INVALID_PATH",
    );
    expect(errorCode(() => bucket.folder(".."))).toBe("INVALID_PATH");
  });

  it("confines file() to the folder it is called on", () => {
    expect(errorCode(() => bucket.folder("a").file("../b.txt"))).toBe(
      "INVALID_PATH",
    );
    expect(errorCode(() => bucket.file("../secret.txt"))).toBe("INVALID_PATH");
  });

  it("resolves .. segments that stay inside the scope", () => {
    expect(bucket.file("a/../b.txt").path).toBe("b.txt");
  });

  it("failed streaming writes are atomic: old content stays, no temp files", async () => {
    const file = bucket.file("atomic-check.txt");
    await file.write("original");
    const bad = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("partial data that must not land"));
      },
      pull(c) {
        c.error(new Error("boom"));
      },
    });
    let threw = false;
    try {
      await bad.pipeTo(file.writable());
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(await file.text()).toBe("original"); // untouched by the failed write
    const fs = await import("node:fs/promises");
    const leftovers = (await fs.readdir(ROOT)).filter((e) =>
      e.startsWith(".bucket-"),
    );
    expect(leftovers).toEqual([]);
    await file.remove();
  });

  it("failed whole-body writes are atomic too", async () => {
    const file = bucket.file("atomic-put.txt");
    await file.write("original");
    const spy = spyOn(fs.promises, "writeFile").mockImplementation((async (
      path: string,
    ) => {
      fs.writeFileSync(path, "part");
      throw new Error("disk full");
    }) as unknown as typeof fs.promises.writeFile);
    try {
      await expect(file.write("replacement")).rejects.toThrow("disk full");
    } finally {
      spy.mockRestore();
    }
    expect(await file.text()).toBe("original");
    const leftovers = fs
      .readdirSync(ROOT)
      .filter((e) => e.startsWith(".bucket-"));
    expect(leftovers).toEqual([]);
    await file.remove();
  });

  it("readers never observe a half-written file during a streaming write", async () => {
    const file = bucket.file("atomic-visible.txt");
    await file.write("before");
    // Stream that pauses mid-write so we can peek at the visible content
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const source = new ReadableStream<Uint8Array>({
      async start(c) {
        c.enqueue(new TextEncoder().encode("after-"));
        await gate;
        c.enqueue(new TextEncoder().encode("complete"));
        c.close();
      },
    });
    const done = source.pipeTo(file.writable());
    await new Promise((r) => setTimeout(r, 20));
    expect(await file.text()).toBe("before"); // old content still visible
    // The in-progress temp sibling is invisible to listings too
    const listed = (await bucket.list()).map((f) => f.path);
    expect(listed.some((p) => p.includes(".bucket-"))).toBe(false);
    release();
    await done;
    expect(await file.text()).toBe("after-complete");
    await file.remove();
  });

  // Windows ignores chmod on directories, so the lock cannot be set up there.
  it.skipIf(process.platform === "win32")(
    "rejects (not hangs) when the temp file cannot be opened",
    async () => {
      const fs = await import("node:fs/promises");
      const dir = join(ROOT, "locked");
      await fs.mkdir(dir, { recursive: true });
      await fs.chmod(dir, 0o555); // read-only: opening the temp sibling fails
      try {
        let threw = false;
        try {
          await new Blob(["x"])
            .stream()
            .pipeTo(bucket.file("locked/x.txt").writable());
        } catch {
          threw = true;
        }
        expect(threw).toBe(true);
      } finally {
        await fs.chmod(dir, 0o755);
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("rejects OS-style paths that start with the bucket's own root", async () => {
    expect(errorCode(() => bucket.file(ROOT + "/a/b.txt"))).toBe(
      "INVALID_PATH",
    );
    expect(errorCode(() => bucket.file(ROOT))).toBe("INVALID_PATH");
    expect(errorCode(() => bucket.folder(ROOT + "/a"))).toBe("INVALID_PATH");
    try {
      bucket.file(ROOT + "/a/b.txt");
    } catch (err) {
      expect((err as Error).message).toContain('Did you mean "a/b.txt"');
    }
    // The same guard covers copy/move destinations
    const src = bucket.file("guard-src.txt");
    await src.write("guarded");
    try {
      await src.copyTo(ROOT + "/guard-dst.txt");
      throw new Error("should have thrown");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("INVALID_PATH");
    }
    await src.remove();
  });
});

describe("FileSystem streaming writes", () => {
  // 256 chunks of 64 KiB, far past the write stream's 16 KiB buffer, so the
  // writer hits backpressure and waits on "drain" many times.
  const chunked = (count = 256, size = 64 * 1024) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < count; i++) c.enqueue(new Uint8Array(size).fill(i));
        c.close();
      },
    });

  it("does not add a listener per chunk", async () => {
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.name);
    process.on("warning", onWarning);
    try {
      const file = bucket.file("many-chunks.bin");
      await chunked().pipeTo(file.writable());
      expect((await file.info())!.size).toBe(256 * 64 * 1024);
      await new Promise((r) => setTimeout(r, 10)); // warnings are emitted async
      expect(warnings).not.toContain("MaxListenersExceededWarning");
      await file.remove();
    } finally {
      process.off("warning", onWarning);
    }
  });

  it("rejects when the disk fails mid-stream, leaving nothing behind", async () => {
    const original = fs.createWriteStream;
    const spy = spyOn(fs, "createWriteStream").mockImplementation(((
      ...args: Parameters<typeof original>
    ) => {
      const stream = original(...args);
      const write = stream._write.bind(stream);
      let n = 0;
      stream._write = (chunk, encoding, cb) =>
        ++n === 3 ? cb(new Error("disk full")) : write(chunk, encoding, cb);
      return stream;
    }) as typeof original);
    try {
      const file = bucket.file("disk-full.bin");
      const err = await chunked()
        .pipeTo(file.writable())
        .then(
          () => null,
          (e: Error) => e,
        );
      expect(err?.message).toBe("disk full");
      expect(await file.exists()).toBe(false);
      const leftovers = (await fs.promises.readdir(ROOT)).filter((e) =>
        e.startsWith(".bucket-"),
      );
      expect(leftovers).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("FileSystem folders are not files", () => {
  const dir = bucket.folder("not-a-file");

  it("info() and exists() report a folder as missing", async () => {
    const child = await dir.file("sub/a.txt").write("hi");
    expect(await dir.file("sub").info()).toBe(null);
    expect(await dir.file("sub").exists()).toBe(false);
    expect(await child.exists()).toBe(true);
    await child.remove();
  });

  it("reading a folder rejects with NOT_FOUND", async () => {
    const child = await dir.file("sub/b.txt").write("hi");
    const read = (file: { text(): Promise<string> }) =>
      file.text().catch((err) => err.code);
    expect(await read(dir.file("sub"))).toBe("NOT_FOUND");
    expect(await read(dir.file("sub").slice(0, 1))).toBe("NOT_FOUND");
    // Past the folder's own size, which is always the case on Windows (0)
    expect(await read(dir.file("sub").slice(1e6, 1e6 + 1))).toBe("NOT_FOUND");
    await child.remove();
  });
});

describe("FileSystem moving a folder", () => {
  it("rejects with NOT_FOUND and leaves it in place", async () => {
    const dir = bucket.folder("move-folder");
    const child = await dir.file("sub/a.txt").write("hi");
    const code = (move: Promise<unknown>) =>
      move.then(
        () => "moved",
        (err) => err.code,
      );
    expect(await code(dir.file("sub").moveTo("other"))).toBe("NOT_FOUND");
    expect(await code(dir.file("sub").rename("other"))).toBe("NOT_FOUND");
    expect(await code(dir.file("sub").moveTo(dir.file("other")))).toBe(
      "NOT_FOUND",
    );
    expect(await child.text()).toBe("hi");
    await child.remove();
  });
});

describe("FileSystem info() errors", () => {
  it("returns null when a parent in the path is a file", async () => {
    const parent = await bucket.file("info-parent.txt").write("hi");
    expect(await bucket.file("info-parent.txt/child").info()).toBe(null);
    await parent.remove();
  });

  it("throws anything other than a missing file", async () => {
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    const stat = spyOn(fs.promises, "stat").mockRejectedValue(denied);
    try {
      const file = bucket.file("private.txt");
      const code = (err: { code?: string }) => err.code;
      expect(await file.info().catch(code)).toBe("FORBIDDEN");
      expect(await file.exists().catch(code)).toBe("FORBIDDEN");
    } finally {
      stat.mockRestore();
    }
  });
});
