// Node's own errors must come out as BucketError, like on every provider.
import fs, { mkdtempSync, promises, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import FileSystem from "../src/fs/index.ts";
import { caught, codeOf } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "bucket-errors-"));
const bucket = FileSystem(root);
beforeAll(async () => {
  await bucket.file("a.txt").write("hello");
  await bucket.file("folder/b.txt").write("hello");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const drain = async (stream: NodeJS.ReadableStream) => {
  for await (const _ of stream);
};

describe("FileSystem errors", () => {
  for (const path of ["missing.txt", "folder", "a.txt/x"])
    it(`reading ${path} is NOT_FOUND, buffered or streamed`, async () => {
      const file = bucket.file(path);
      for (const read of [
        () => file.text(),
        () => file.slice(0, 2).text(),
        () => new Response(file.stream()).text(),
        () => new Response(file.slice(0, 2).stream()).text(),
        () => drain(file.nodeReadable()),
      ])
        expect(await codeOf(read)).toBe("NOT_FOUND");
    });

  for (const path of ["folder", "a.txt/x", "a.txt/x/y"])
    it(`writing ${path} is a CONFLICT, leaving nothing behind`, async () => {
      const file = bucket.file(path);
      for (const write of [
        () => file.write("x"),
        () => file.write(new Blob(["x"]).stream()),
        () => bucket.file("a.txt").moveTo(file),
      ])
        expect(await codeOf(write)).toBe("CONFLICT");
      expect(await bucket.file("a.txt").text()).toBe("hello");
      expect(readdirSync(root).sort()).toEqual(["a.txt", "folder"]);
    });

  for (const [path, code] of [
    ["folder", "CONFLICT"],
    ["a.txt", "FORBIDDEN"],
  ])
    it(`writing ${path} is ${code} when Windows answers EPERM`, async () => {
      const source = await bucket.file("source.txt").write("x");
      const { rename } = promises;
      promises.rename = async () => {
        throw Object.assign(new Error("EPERM: rename"), { code: "EPERM" });
      };
      try {
        const file = bucket.file(path);
        for (const write of [
          () => file.write("x"),
          () => file.write(new Blob(["x"]).stream()),
          () => source.moveTo(file),
        ])
          expect(await codeOf(write)).toBe(code);
      } finally {
        promises.rename = rename;
        await source.remove();
      }
      expect(readdirSync(root).sort()).toEqual(["a.txt", "folder"]);
    });

  it("is ABORTED when a stream is aborted midway", async () => {
    const file = await bucket.file("big.bin").write(new Uint8Array(1 << 20));
    const controller = new AbortController();
    const stream = file.nodeReadable({ signal: controller.signal });
    const err = await caught(async () => {
      for await (const _ of stream) controller.abort();
    });
    await file.remove();
    expect(err.code).toBe("ABORTED");
    expect(err.name).toBe("AbortError");
  });

  it("treats a file as a folder with nothing in it", async () => {
    expect(await bucket.folder("a.txt").list()).toEqual([]);
    await bucket.file("a.txt/x").remove();
  });
});

describe("FileSystem copies", () => {
  it("copying over a folder is a CONFLICT, leaving nothing behind", async () => {
    const before = readdirSync(root, { recursive: true }).sort();
    const copy = () => bucket.file("a.txt").copyTo("folder");
    expect(await codeOf(copy)).toBe("CONFLICT");
    expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);
  });

  it("copying a missing file or a folder is NOT_FOUND", async () => {
    await bucket.file("kept.txt").write("old");
    for (const path of ["missing.txt", "folder"]) {
      const copy = () => bucket.file(path).copyTo("kept.txt");
      expect(await codeOf(copy)).toBe("NOT_FOUND");
    }
    expect(await bucket.file("kept.txt").text()).toBe("old");
    expect(readdirSync(root).filter((name) => /\.tmp$/.test(name))).toEqual([]);
    await bucket.file("kept.txt").remove();
  });

  it("copies over a file, also onto itself", async () => {
    await bucket.file("old.txt").write("a longer old text");
    await bucket.file("a.txt").copyTo("old.txt");
    await bucket.file("old.txt").copyTo("old.txt");
    expect(await bucket.file("old.txt").text()).toBe("hello");
    await bucket.file("old.txt").remove();
  });

  it("never shows a half copied file", async () => {
    await bucket.file("big.txt").write("x".repeat(1000));
    await bucket.file("dest.txt").write("old");
    const { rename } = promises;
    let during = "";
    promises.rename = async (...args) => {
      during = await bucket.file("dest.txt").text();
      return rename(...args);
    };
    try {
      await bucket.file("big.txt").copyTo("dest.txt");
    } finally {
      promises.rename = rename;
    }
    expect(during).toBe("old");
    expect((await bucket.file("dest.txt").info())?.size).toBe(1000);
    await bucket.file("big.txt").remove();
    await bucket.file("dest.txt").remove();
  });
});

// Windows only has a read-only flag.
describe.skipIf(process.platform === "win32")("FileSystem permissions", () => {
  it("keeps the ones of the file that it replaces", async () => {
    const file = bucket.file("private.txt");
    const path = join(root, "private.txt");
    for (const mode of [0o600, 0o666])
      for (const write of [
        () => file.write("new"),
        () => file.write(new Blob(["new"]).stream()),
        () => bucket.file("a.txt").copyTo("private.txt"),
      ]) {
        await file.write("old");
        await promises.chmod(path, mode);
        await write();
        expect((await promises.stat(path)).mode & 0o777).toBe(mode);
      }
    await file.remove();
  });
});

describe("FileSystem temporary files", () => {
  it("lists files that only look temporary", async () => {
    const names = ["x.tmp-1a", ".bucket-mine.tmp", "y.tmp"];
    for (const name of names) await bucket.file(`t/${name}`).write("x");
    const listed = (await bucket.folder("t").list()).map((f) => f.name);
    expect(listed.sort()).toEqual([...names].sort());
  });

  it("writes to a hidden file, that is not listed", async () => {
    const folder = bucket.folder("w");
    const writer = folder.file("big.txt").writable().getWriter();
    await writer.write("x");
    expect(readdirSync(join(root, "w"))).toEqual([
      expect.stringMatching(/^\.bucket-\w{21}\.tmp$/),
    ]);
    expect(await folder.list()).toEqual([]);
    await writer.close();
    expect(readdirSync(join(root, "w"))).toEqual(["big.txt"]);
  });

  it("writes names as long as the disk allows", async () => {
    const file = bucket.file("n".repeat(255));
    await file.write("x");
    await file.write(new Blob(["y"]).stream());
    expect(await file.text()).toBe("y");
  });
});

it("refuses metadata that is not text, like the other providers", async () => {
  const file = await bucket.file("meta.txt").write("old");
  const options = { metadata: { id: 5 as never } };
  for (const write of [
    () => file.write("new", options),
    () => file.write(new Blob(["new"]).stream(), options),
    () => file.writable(options),
  ])
    expect(await codeOf(write)).toBe("INVALID_CONTENT");
  expect(await file.text()).toBe("old");
  await file.remove();
});

it("fails when the disk does so while closing the file", async () => {
  const file = await bucket.file("close.txt").write("old");
  const { close } = fs;
  const failing = (fd: number, done: (err: Error) => void) =>
    close(fd, () => done(Object.assign(new Error("EIO"), { code: "EIO" })));
  fs.close = failing as typeof close;
  try {
    const write = file.write(new Blob(["new"]).stream());
    expect(await codeOf(() => write)).toBe("UNKNOWN");
  } finally {
    fs.close = close;
  }
  expect(await file.text()).toBe("old");
  await file.remove();
});

describe("FileSystem slices", () => {
  const { open } = promises;
  afterEach(() => {
    promises.open = open;
  });

  // The disk gives up to 2 bytes each time, and none after `size`.
  const slowDisk = (size = Infinity) => {
    promises.open = (async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      const read = handle.read.bind(handle) as Function;
      const some = (buf: Buffer, at: number, length: number, from: number) =>
        read(buf, at, Math.max(Math.min(length, 2, size - from), 0), from);
      return Object.assign(handle, { read: some });
    }) as typeof open;
  };

  it("are read whole when the disk gives them in parts", async () => {
    slowDisk();
    expect(await bucket.file("a.txt").slice(0, 5).text()).toBe("hello");
    expect(await bucket.file("a.txt").slice(1, 4).text()).toBe("ell");
  });

  it("end where the file does when it gets shorter meanwhile", async () => {
    slowDisk(3);
    expect(await bucket.file("a.txt").slice(1).text()).toBe("el");
  });
});

// Creating files with these permissions does not work on Windows.
it.skipIf(process.platform === "win32")(
  "overwrites on a disk that refuses chmod(), if the permissions are the same",
  async () => {
    const { chmod } = promises;
    promises.chmod = async () => {
      throw Object.assign(new Error("EPERM: chmod"), { code: "EPERM" });
    };
    try {
      const file = await bucket.file("same.txt").write("old");
      await file.write("new");
      expect(await file.text()).toBe("new");
      await file.remove();
    } finally {
      promises.chmod = chmod;
    }
  },
);
