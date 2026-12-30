// Mistakes and unusual systems that need a clear answer.
import { Azure, B2, FS, GCS, Memory, R2, S3 } from "../src/index.ts";
import { caught } from "./helpers.ts";

describe("a GCS key that is not valid", () => {
  it("says so, without showing it", async () => {
    for (const secret of [
      "c2VjcmV0",
      "-----BEGIN PRIVATE KEY-----\n%%secret",
    ]) {
      const bucket = GCS("b", {
        clientEmail: "a@b.example",
        privateKey: secret,
        url: "https://gcs.example",
      });
      const err = await caught(() => bucket.file("a.txt").text());
      expect(err.code).toBe("INVALID_CONFIG");
      expect(err.message).toContain("private_key");
      expect(String(err.stack)).not.toContain(secret);
    }
  });
});

describe("a url that already has the bucket", () => {
  const keys = { id: "x", secret: "y" };
  const R2_HOST = "https://acc.r2.cloudflarestorage.com";

  it("throws, instead of adding it twice", () => {
    for (const make of [
      () => R2("media", { ...keys, account: "", url: `${R2_HOST}/media` }),
      () => S3("media", { ...keys, url: "http://localhost:9000/media/" }),
      () =>
        S3("media", {
          ...keys,
          url: "https://media.nyc3.digitaloceanspaces.com",
        }),
      () =>
        S3("media", {
          ...keys,
          url: "https://media.s3.eu-west-1.amazonaws.com",
        }),
      () => S3("media", { ...keys, url: "https://media.s3.amazonaws.com" }),
      () =>
        R2("media", {
          ...keys,
          account: "",
          url: `https://media.${"0a".repeat(16)}.r2.cloudflarestorage.com`,
        }),
    ])
      expect(make).toThrow('already has the bucket "media"');
  });

  it("accepts a host or a path that only looks like it", () => {
    for (const [name, url] of [
      ["media", "https://media.example.com"],
      ["media", "http://media:9000"],
      ["media", "http://localhost:9000/other-media"],
      ["nyc3", "https://nyc3.digitaloceanspaces.com"],
      ["s3", "https://s3.amazonaws.com"],
      ["0a", `https://${"0a".repeat(16)}.r2.cloudflarestorage.com`],
    ])
      expect(S3(name, { ...keys, url }).type).toBe("S3");
  });
});

describe("an option that does not exist", () => {
  const makers = { Azure, B2, FS, GCS, Memory, R2, S3 };
  for (const [name, make] of Object.entries(makers))
    it(`throws on ${name}, without its value`, async () => {
      const options = { endpoint: "http://user:pass@localhost" } as object;
      const err = await caught(() => make("b", options));
      expect(err.code).toBe("INVALID_CONFIG");
      expect(err.message).toContain('the option "endpoint", only "');
      expect(err.message).not.toContain("pass");
    });

  it("can be undefined", () => {
    expect(Memory("b", { endpoint: undefined } as object).type).toBe("Memory");
  });
});

describe("a write option that does not exist", () => {
  it("throws, and stores nothing", async () => {
    for (const bucket of [Memory(), FS("./test/scratch/wrong-options")]) {
      const file = bucket.file("a.txt");
      for (const wrong of [{ contentType: "image/png" }, "image/png", null]) {
        const options = wrong as object;
        for (const write of [
          () => file.write("x", options),
          () => bucket.create("x", options),
          () => file.writable(options),
        ])
          expect(await caught(write)).toMatchObject({
            code: "INVALID_CONTENT",
          });
      }
      const node = { highWaterMark: 1 } as object;
      expect(() => file.nodeWritable(node)).toThrow('"highWaterMark"');
      expect(await bucket.count()).toBe(0);
    }
  });

  it("closes the stream that it was given", async () => {
    let closed = false;
    const body = new ReadableStream({ cancel: () => void (closed = true) });
    const options = { contentType: "image/png" } as object;
    await caught(() => Memory().file("a").write(body, options));
    expect(closed).toBe(true);
  });
});

describe("a write of something that is not the file", () => {
  it("throws for a failed Response, keeping the old file", async () => {
    const file = await Memory().file("a.txt").write("old");
    for (const status of [400, 404, 500, 503]) {
      const res = new Response("Not found", { status });
      const err = await caught(() => file.write(res));
      expect(err).toMatchObject({ code: "INVALID_CONTENT" });
      expect(err.message).toContain(String(status));
      expect(await caught(() => Memory().create(res))).not.toBe(null);
    }
    expect(await file.text()).toBe("old");
    const { body } = new Response("Not found", { status: 404 });
    expect(await (await file.write(body!)).text()).toBe("Not found");
    const part = new Response("part", { status: 206 });
    expect(await (await file.write(part)).text()).toBe("part");
  });

  it("throws for an option that is not text", async () => {
    for (const key of ["type", "disposition"]) {
      const options = { [key]: 3600 } as object;
      const err = await caught(() => Memory().file("a").write("x", options));
      expect(err).toMatchObject({ code: "INVALID_CONTENT" });
      expect(err.message).toContain(`"${key}" must be a string, got number`);
    }
  });
});

describe("a file path that ends in a folder", () => {
  it("throws, instead of making a file with its name", async () => {
    for (const bucket of [Memory(), Memory().folder("a")])
      for (const path of ["uploads/", "uploads/.", "uploads/x/..", "/a/"]) {
        const err = await caught(() => bucket.file(path));
        expect(err).toMatchObject({ code: "INVALID_PATH" });
      }
    expect(Memory().file("uploads/..a").path).toBe("uploads/..a");
  });
});
