// A copy keeps the type, cache headers and metadata wherever it goes, whether
// the provider copies it or the bytes are streamed across.
import { Azure, B2, FS, GCS, Memory, S3 } from "../src/index.ts";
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
  cache: "max-age=60",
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

  it("keeps an unusual cache header, but does not take one", async () => {
    const cache = "max-age: 60";
    const original = globalThis.fetch;
    mockFetch(async (_, init) => {
      const body = init?.method === "HEAD" ? null : "x";
      return makeResponse(body, 200, { "cache-control": cache });
    });
    try {
      const source = S3("b", { id: "x", secret: "y" }).file("a.txt");
      const copy = await Memory().file("b.txt").write(source);
      expect((await copy.info())!.cache).toBe(cache);
      const err = await caught(() => copy.write("x", { cache }));
      expect(err.message).toContain("Invalid cache");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("write() replaces only the options passed", async () => {
    for (const options of [
      { type: "application/json" },
      { cache: "no-store" },
      { disposition: "inline" },
      { metadata: { editor: "bob" } },
    ]) {
      const copy = Memory().file("b.html");
      await copy.write(await source(), options);
      const { type, cache, disposition, metadata } = (await copy.info())!;
      expect({ type, cache, disposition, metadata }).toEqual({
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

describe("copies with other options", () => {
  it("change only those, within a bucket or into another", async () => {
    for (const [options, expected] of [
      [{ type: "json" }, { type: "application/json" }],
      [{ cache: "1h" }, { cache: "max-age=3600" }],
      [{ disposition: "inline" }, { disposition: "inline" }],
      [{ metadata: { Editor: "bob" } }, { metadata: { editor: "bob" } }],
      [{ metadata: {} }, { metadata: {} }],
      [{ cache: undefined }, {}],
    ] as const)
      for (const method of ["copyTo", "moveTo"] as const)
        for (const dest of ["b.html", Memory().file("b.html")]) {
          const copy = await (await source())[method](dest, options);
          const { type, cache, disposition, metadata } = (await copy.info())!;
          expect({ type, cache, disposition, metadata }).toEqual({
            ...meta,
            ...expected,
          } as typeof meta);
          expect(await copy.text()).toBe("hello");
        }
  });

  it("keep a type that is unknown", async () => {
    const file = await Memory().file("a").write("x");
    const copy = await file.copyTo("b.html", { cache: 60 });
    expect((await copy.info())!.type).toBeNull();
  });

  it("are refused for a move that stays in place", async () => {
    const file = await source();
    const err = await caught(() => file.moveTo("a.txt", { cache: 60 }));
    expect(err.code).toBe("INVALID_CONTENT");
    expect(await file.moveTo("a.txt")).toEqual(file);
    expect(await file.text()).toBe("hello");
  });

  it("are NOT_FOUND without a source", async () => {
    const file = Memory().file("no.txt");
    const err = await caught(() => file.copyTo("b.txt", { cache: 60 }));
    expect(err.code).toBe("NOT_FOUND");
  });

  describe("on the services", () => {
    restoreFetch();
    const stored = {
      "content-type": meta.type,
      "cache-control": "no-store",
      "content-disposition": meta.disposition,
      "content-encoding": "gzip",
      "content-md5": "abc=",
    };
    type Sent = { step: string; headers: Headers; body: any };
    const serve = (headers: Record<string, string>, json: object = {}) => {
      const sent: Sent[] = [];
      mockFetch(async (url, init) => {
        const { pathname, searchParams } = new URL(url);
        const step = searchParams.get("comp") ?? init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (pathname.includes("b2_authorize")) return Response.json(b2Login());
        sent.push({ step, headers: new Headers(init?.headers), body });
        return init?.method === "HEAD"
          ? makeResponse(null, 200, { ...stored, ...headers })
          : Response.json({ done: true, xml: "<CopyObjectResult/>", ...json });
      });
      return sent;
    };
    const steps = (sent: Sent[]) => sent.map(({ step }) => step);

    it("sends all of them to S3 at once", async () => {
      const sent = serve({ "x-amz-meta-author": "ana" });
      await S3("a", keys).file("a.txt").copyTo("b.html", { cache: "1h" });
      expect(steps(sent)).toEqual(["HEAD", "PUT"]);
      expect(Object.fromEntries(sent[1].headers)).toMatchObject({
        "x-amz-metadata-directive": "REPLACE",
        "content-type": meta.type,
        "cache-control": "max-age=3600",
        "content-disposition": meta.disposition,
        "content-encoding": "gzip",
        "x-amz-meta-author": "ana",
      });
    });

    it("sends all of them to GCS at once", async () => {
      const sent = serve(
        {},
        {
          size: "5",
          contentType: meta.type,
          contentEncoding: "gzip",
          customTime: "2026-01-01T00:00:00Z",
          metadata: { firebaseTokens: "ana" },
        },
      );
      const file = GCS("b", { anonymous: true }).file("a.txt");
      await file.copyTo("b.html", { cache: "1h" });
      expect(steps(sent)).toEqual(["GET", "POST"]);
      expect(sent[1].body).toEqual({
        name: "b.html",
        contentType: meta.type,
        contentEncoding: "gzip",
        customTime: "2026-01-01T00:00:00Z",
        cacheControl: "max-age=3600",
        metadata: { firebaseTokens: "ana" },
      });
      await file.copyTo("b.html", { metadata: {} });
      expect(sent[3].body.metadata).toEqual({});
    });

    it("sends all of them to B2 at once", async () => {
      const sent = serve({
        "x-bz-file-id": "id1",
        "x-bz-info-author": "ana%20b",
        "x-bz-info-b2-content-encoding": "gzip",
      });
      const file = B2("b", keys).file("a.txt");
      await file.copyTo("b.html", { cache: "1h" });
      expect(steps(sent)).toEqual(["HEAD", "POST"]);
      expect(sent[1].body).toEqual({
        sourceFileId: "id1",
        fileName: "b.html",
        metadataDirective: "REPLACE",
        contentType: meta.type,
        fileInfo: {
          author: "ana b",
          "b2-cache-control": "max-age=3600",
          "b2-content-disposition": meta.disposition,
          "b2-content-encoding": "gzip",
        },
      });
    });

    it("changes on Azure after the copy what it cannot take", async () => {
      const file = Azure("c", { account: "a", key: "eA==", url: "" }).file("a");
      let sent = serve({});
      await file.copyTo("b.html", { metadata: { editor: "bob" } });
      expect(steps(sent)).toEqual(["PUT"]);
      expect(sent[0].headers.get("x-ms-meta-editor")).toBe("bob");

      sent = serve({});
      await file.copyTo("b.html", { metadata: {} });
      expect(steps(sent)).toEqual(["PUT", "metadata"]);

      sent = serve({});
      await file.moveTo("b.html", { cache: "1h" });
      expect(steps(sent)).toEqual(["PUT", "HEAD", "properties", "DELETE"]);
      expect(Object.fromEntries(sent[2].headers)).toMatchObject({
        "x-ms-blob-content-type": meta.type,
        "x-ms-blob-cache-control": "max-age=3600",
        "x-ms-blob-content-disposition": meta.disposition,
        "x-ms-blob-content-encoding": "gzip",
        "x-ms-blob-content-md5": "abc=",
      });

      sent = serve({});
      const err = await caught(() => file.copyTo("b", { disposition: "ñ" }));
      expect(err.code).toBe("INVALID_CONTENT");
      expect(sent).toEqual([]);
    });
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
        "cache-control": meta.cache,
        "content-disposition": meta.disposition,
        "x-amz-meta-author": "ana",
      });
    });
    await S3("a", keys).file("a.txt").copyTo(S3("b", keys).file("b.html"));
    expect(sent.get("content-type")).toBe(meta.type);
    expect(sent.get("cache-control")).toBe(meta.cache);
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
