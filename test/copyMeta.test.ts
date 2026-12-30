// A copy keeps the type, cache headers and metadata wherever it goes, whether
// the provider copies it or the bytes are streamed across.
import { B2, FS, Memory, S3 } from "../src/index.ts";
import {
  b2Login,
  caught,
  makeResponse,
  mockFetch,
  restoreFetch,
} from "./helpers.ts";

const keys = { id: "x", secret: "y" };
const meta = {
  type: "text/markdown",
  cacheControl: "max-age=60",
  disposition: "attachment",
  metadata: { author: "ana" },
};
const source = () => Memory().file("a.txt").write("hello", meta);

describe("copies into another bucket", () => {
  for (const method of ["copyTo", "moveTo"] as const)
    it(`${method}() keeps everything`, async () => {
      const copy = await (await source())[method](Memory().file("b.html"));
      expect(await copy.info()).toMatchObject(meta);
      expect(await copy.text()).toBe("hello");
    });

  it("write() keeps everything", async () => {
    const copy = await Memory()
      .file("b.html")
      .write(await source());
    expect(await copy.info()).toMatchObject(meta);
  });

  it("write() replaces only the options passed", async () => {
    for (const options of [
      { type: "application/json" },
      { cacheControl: "no-store" },
      { disposition: "inline" },
      { metadata: { editor: "bob" } },
    ]) {
      const copy = Memory().file("b.html");
      await copy.write(await source(), options);
      const { type, cacheControl, disposition, metadata } =
        (await copy.info())!;
      expect({ type, cacheControl, disposition, metadata }).toEqual({
        ...meta,
        ...options,
      } as typeof meta);
    }
  });

  it("keeps everything on a slice, to a file or a path", async () => {
    const slice = (await source()).slice(0, 2);
    for (const dest of ["b.txt", Memory().file("b.txt")]) {
      const copy = await slice.copyTo(dest);
      expect(await copy.info()).toMatchObject({ ...meta, size: 2 });
    }
  });

  it("does not turn an unknown type into the one of the name", async () => {
    const type = "application/octet-stream";
    const page = await Memory().file("a.html").write("<b>", { type });
    const copy = await page.copyTo(Memory().file("b.html"));
    expect((await copy.info())!.type).toBeNull();
    expect((await copy.blob()).type).toBe(type);
  });

  it("is still NOT_FOUND without a source, writing nothing", async () => {
    const dest = Memory().file("b.txt");
    const err = await caught(() => Memory().file("no.txt").copyTo(dest));
    expect(err?.code).toBe("NOT_FOUND");
    expect(await dest.exists()).toBe(false);
  });

  it("takes the type from the new name when copying from disk", async () => {
    const file = await FS("./test/scratch/copy-meta").file("a.txt").write("x");
    const copy = await file.copyTo(Memory().file("b.html"));
    expect((await copy.info())?.type).toBe("text/html");
    await file.remove();
  });
});

describe("remote copies", () => {
  restoreFetch();

  it("sends the metadata of an S3 file to another bucket", async () => {
    let sent = new Headers();
    mockFetch(async (_, init) => {
      if (init?.method === "PUT") sent = new Headers(init.headers);
      return makeResponse(init?.method === "GET" ? "hello" : "", 200, {
        "content-type": meta.type,
        "cache-control": meta.cacheControl,
        "content-disposition": meta.disposition,
        "x-amz-meta-author": "ana",
      });
    });
    await S3("a", keys).file("a.txt").copyTo(S3("b", keys).file("b.html"));
    expect(sent.get("content-type")).toBe(meta.type);
    expect(sent.get("cache-control")).toBe(meta.cacheControl);
    expect(sent.get("content-disposition")).toBe(meta.disposition);
    expect(sent.get("x-amz-meta-author")).toBe("ana");
  });

  it("asks nothing extra of S3 when copying to disk", async () => {
    const methods: (string | undefined)[] = [];
    mockFetch(async (_, init) => {
      methods.push(init?.method);
      return makeResponse("hello");
    });
    const file = FS("./test/scratch/copy-meta").file("b.txt");
    await S3("a", keys).file("a.txt").copyTo(file);
    expect(methods).toEqual(["GET"]);
    await file.remove();
  });

  it("keeps everything on a B2 copy and rename", async () => {
    let sent = new Headers();
    const json = (data: unknown) => makeResponse(JSON.stringify(data));
    mockFetch(async (url, init) => {
      if (url.includes("b2_authorize_account")) return json(b2Login());
      if (url.includes("b2_get_upload_url"))
        return json({
          uploadUrl: "https://up.example",
          authorizationToken: "u",
        });
      if (url.startsWith("https://up.example")) {
        sent = new Headers(init?.headers);
        return json({});
      }
      return makeResponse("hello", 200, {
        "content-type": meta.type,
        "cache-control": "public, max-age=60",
        "content-disposition": 'attachment; filename="a b.txt"',
        "x-bz-info-author": "ana+100%25",
      });
    });
    const file = B2("b", keys).file("a.txt");
    for (const run of [
      () => file.copyTo("b.html"),
      () => file.rename("c.html"),
    ]) {
      sent = new Headers();
      await run();
      expect(sent.get("content-type")).toBe(meta.type);
      // B2 refuses an upload whose values are not percent-encoded.
      expect(sent.get("x-bz-info-b2-cache-control")).toBe(
        "public%2C%20max-age%3D60",
      );
      expect(sent.get("x-bz-info-b2-content-disposition")).toBe(
        "attachment%3B%20filename%3D%22a%20b.txt%22",
      );
      expect(sent.get("x-bz-info-author")).toBe("ana%20100%25");
    }
  });
});
