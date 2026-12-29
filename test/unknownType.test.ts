// A mistyped `type` must not go unnoticed, but any file can be stored.
import { tmpdir } from "node:os";

import { FS, Memory, mimes } from "../src/index.ts";
import { caught } from "./helpers.ts";

describe("the type of a write", () => {
  afterEach(() => delete mimes.usdz);
  const store = async (type?: string, path = "a.bin") =>
    (await (await Memory().file(path).write("x", { type })).info())!.type;

  it("refuses an extension that it does not know", async () => {
    const bucket = Memory();
    const file = await bucket.file("a.jpg").write("old");
    for (const type of ["jpgg", ".jpgg", "tar.gzz", "constructor"])
      for (const write of [
        () => file.write("new", { type }),
        () => file.writable({ type }),
        () => file.nodeWritable({ type }),
        () => bucket.create("new", { type }),
        () => FS(tmpdir()).file("never.jpg").write("new", { type }),
        () => FS(tmpdir()).file("never.jpg").writable({ type }),
      ]) {
        const err = await caught(write);
        expect(err.code).toBe("INVALID_CONTENT");
        expect(err.message).toContain(JSON.stringify(type));
      }
    expect(await file.text()).toBe("old");
    expect(await bucket.count()).toBe(1);
  });

  it("accepts known extensions and any full type", async () => {
    expect(await store("jpg")).toBe("image/jpeg");
    expect(await store(".JPG")).toBe("image/jpeg");
    expect(await store("image/x-custom")).toBe("image/x-custom");
    expect(await store("", "a.txt")).toBe("text/plain");
    mimes.usdz = "model/vnd.usdz+zip";
    expect(await store("usdz")).toBe("model/vnd.usdz+zip");
  });

  it("accepts any extension in the name of the file", async () => {
    expect(await store(undefined, "a.jpgg")).toBeNull();
    const file = new File(["x"], "a.jpgg");
    expect((await Memory().create(file)).name).toEndWith(".jpgg");
  });

  it("accepts whatever type the content already had", async () => {
    const file = Memory().file("a");
    const headers = { "content-type": "jpgg" };
    await file.write(new Response("x", { headers }));
    await file.write(new Blob(["x"], { type: "jpgg" }));
    const other = Memory().file("b");
    other.info = async () => ({
      size: 1,
      type: "jpgg",
      modified: new Date(),
      version: null,
      metadata: {},
    });
    await other.write("copied");
    await file.write({
      info: other.info,
      stream: () => other.stream(),
    } as never);
    expect(await file.text()).toBe("copied");
  });
});
