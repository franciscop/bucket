// The four providers that map write options onto the wire all go through
// here, so the normalization is asserted once.
import { assertWriteOptions, writeMeta, metaHeaders } from "./meta.ts";

describe("writeMeta", () => {
  it("resolves the type from the extension", () => {
    expect(writeMeta("a.html", {}).type).toBe("text/html");
    expect(writeMeta("a.unknown-ext", {}).type).toBeNull();
  });

  it("prefers an explicit type over the extension", () => {
    expect(writeMeta("a.txt", { type: "text/csv" }).type).toBe("text/csv");
    // An extension or a bare name works too, not just a full mime type
    expect(writeMeta("a.txt", { type: "csv" }).type).toBe("text/csv");
    expect(writeMeta("a.txt", { type: ".csv" }).type).toBe("text/csv");
  });

  it("lowercases metadata keys, since they travel as headers", () => {
    expect(
      writeMeta("a.txt", { metadata: { Owner: "ana", X: "1" } }).metadata,
    ).toEqual({ owner: "ana", x: "1" });
  });

  it("carries cache and disposition through untouched", () => {
    const meta = writeMeta("a.txt", {
      cache: "max-age=60",
      disposition: 'attachment; filename="a.txt"',
    });
    expect(meta.cache).toBe("max-age=60");
    expect(meta.disposition).toBe('attachment; filename="a.txt"');
  });

  it("defaults to no metadata rather than undefined", () => {
    expect(writeMeta("a.txt", {}).metadata).toEqual({});
    expect(writeMeta("a.txt").metadata).toEqual({});
  });
});

describe("metaHeaders", () => {
  const meta = writeMeta("a.txt", {
    type: "text/csv",
    cache: "max-age=60",
    disposition: "inline",
    metadata: { Owner: "ana" },
  });

  it("renders S3's names", () => {
    expect(
      metaHeaders(meta, {
        provider: "TEST",
        type: "Content-Type",
        cache: "Cache-Control",
        disposition: "Content-Disposition",
        metaPrefix: "x-amz-meta-",
      }),
    ).toEqual({
      "Content-Type": "text/csv",
      "Cache-Control": "max-age=60",
      "Content-Disposition": "inline",
      "x-amz-meta-owner": "ana",
    });
  });

  it("renders Azure's names", () => {
    expect(
      metaHeaders(meta, {
        provider: "TEST",
        type: "x-ms-blob-content-type",
        cache: "x-ms-blob-cache-control",
        disposition: "x-ms-blob-content-disposition",
        metaPrefix: "x-ms-meta-",
      }),
    ).toEqual({
      "x-ms-blob-content-type": "text/csv",
      "x-ms-blob-cache-control": "max-age=60",
      "x-ms-blob-content-disposition": "inline",
      "x-ms-meta-owner": "ana",
    });
  });

  it("omits the fields a provider does not name", () => {
    // B2 carries the type in its own header, so the map leaves it out
    expect(
      metaHeaders(meta, {
        provider: "TEST",
        cache: "b2-cache-control",
        disposition: "b2-content-disposition",
        metaPrefix: "",
      }),
    ).toEqual({
      "b2-cache-control": "max-age=60",
      "b2-content-disposition": "inline",
      owner: "ana",
    });
  });

  it("emits nothing for options that were not set", () => {
    const bare = writeMeta("a.unknown-ext", {});
    expect(
      metaHeaders(bare, {
        provider: "TEST",
        type: "Content-Type",
        cache: "Cache-Control",
        metaPrefix: "x-amz-meta-",
      }),
    ).toEqual({});
  });
});

describe("metadata that cannot travel as a header", () => {
  const names = { provider: "TEST", type: "Content-Type", metaPrefix: "x-" };
  const render = (options: object) => () =>
    metaHeaders(writeMeta("a.txt", options), names);

  it("refuses the keys that are not header names", () => {
    for (const key of ["my key", "a:b", "a\nb", "ñ", ""])
      expect(render({ metadata: { [key]: "x" } })).toThrow("TEST");
    expect(render({ metadata: { "a-b_c.d": "x y" } })()).toMatchObject({
      "x-a-b_c.d": "x y",
    });
  });

  it("refuses a type that is not ASCII", () => {
    expect(render({ type: "text/plain; name=ñ" })).toThrow("type");
  });
});

describe("the cache option", () => {
  const cache = (value: unknown) =>
    writeMeta("a.txt", { cache: value } as object).cache;

  it("takes seconds, a duration or the whole header", () => {
    expect(cache(3600)).toBe("max-age=3600");
    expect(cache("1h")).toBe("max-age=3600");
    expect(cache("5 min")).toBe("max-age=300");
    expect(cache("60")).toBe("max-age=60");
    expect(cache(0)).toBe("max-age=0");
    expect(cache(1.4)).toBe("max-age=1");
    for (const header of ["no-store", "private, max-age=60", "max-age=60", ""])
      expect(cache(header)).toBe(header);
    expect(cache(undefined)).toBeUndefined();
  });

  it("throws for a text that cannot be a header", () => {
    const check = (value: string) => () => assertWriteOptions({ cache: value });
    for (const header of [
      "1h",
      "",
      "no-cache",
      "public,max-age=60",
      "private, max-age=60, stale-while-revalidate=30",
      'private="x-a, x-b", no-store',
      "Max-Age=60, immutable",
    ])
      expect(check(header)).not.toThrow();
    for (const wrong of [
      "1 huor",
      "max-age: 60",
      "max-age 60",
      "max-age = 60",
      "max-age=60; public",
      "3600, public",
      "1h, public",
      "no cache",
      "=60",
    ])
      expect(check(wrong)).toThrow("Invalid cache");
  });

  it("throws for anything else", () => {
    for (const value of [-1, "-1h", NaN, Infinity, true, {}, new Date()])
      expect(() => cache(value)).toThrow("Invalid cache");
  });
});
