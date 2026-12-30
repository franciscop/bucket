// Plain objects and arrays are written as JSON, and nothing else is.
import vm from "node:vm";

import { Memory, S3 } from "../src/index.ts";
import { caught, makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

const type = async (file: {
  info(): Promise<{ type: string | null } | null>;
}) => (await file.info())!.type;

describe("writing JSON", () => {
  it("uses its type unless the name or the option has another", async () => {
    const bucket = Memory();
    const file = await bucket.file("data").write({ a: 1 });
    expect(await file.text()).toBe('{"a":1}');
    expect(await type(file)).toBe("application/json");
    expect(await type(await bucket.file("a.txt").write([]))).toBe("text/plain");
    const ld = "application/ld+json";
    expect(await type(await file.write([], { type: ld }))).toBe(ld);
  });

  it("ends in .json in create(), whatever the data says", async () => {
    const bucket = Memory();
    const file = await bucket.create({ name: "page.html", info: "x" });
    expect(file.name).toMatch(/^[A-Za-z0-9]{21}\.json$/);
    expect(await type(file)).toBe("application/json");
    expect((await bucket.create([1], { type: "txt" })).name).toEndWith(".txt");
  });

  it("accepts objects without a prototype and from another realm", async () => {
    const file = Memory().file("a.json");
    const bare = Object.assign(Object.create(null), { a: 1 });
    for (const data of [bare, vm.runInNewContext("({ a: 1 })")]) {
      await file.write(data);
      expect(await file.text()).toBe('{"a":1}');
    }
  });

  it("refuses what is not data, keeping the file", async () => {
    const file = await Memory().file("a.json").write("old");
    class User {}
    const circle: unknown[] = [];
    circle.push(circle);
    for (const data of [
      new User(),
      new Map(),
      new Set(),
      new FormData(),
      new URL("https://a.example"),
      new Error("x"),
      Promise.resolve({}),
      () => {},
      circle,
      { n: 1n },
      { toJSON: () => undefined },
    ]) {
      const err = await caught(() => file.write(data as never));
      expect(err?.code).toBe("INVALID_CONTENT");
    }
    expect(await file.text()).toBe("old");
  });

  it("refuses files inside of it", async () => {
    const file = await Memory().file("a.json").write("old");
    for (const data of [
      { originalname: "a.png", buffer: Buffer.from("x") },
      [new Uint8Array(1), new Uint8Array(1)],
      [new Blob(["x"])],
      { data: new ArrayBuffer(1) },
    ]) {
      const err = await caught(() => file.write(data));
      expect(err?.code).toBe("INVALID_CONTENT");
      expect(err.message).toContain("binary");
    }
    expect(await file.text()).toBe("old");
  });

  it("keeps the data as it was when calling write() or create()", async () => {
    const bucket = Memory();
    const log = [{ a: 1 }];
    const writes = [bucket.file("a.json").write(log), bucket.create(log)];
    log[0].a = 2;
    log.length = 0;
    for (const file of await Promise.all(writes))
      expect(await file.text()).toBe('[{"a":1}]');
  });

  it("still refuses objects in a stream", async () => {
    const writer = Memory().file("a.json").writable().getWriter();
    writer.closed.catch(() => {});
    const err = await caught(() => writer.write({ a: 1 } as never));
    expect(err.code).toBe("INVALID_CONTENT");
  });
});

describe("writing JSON on S3", () => {
  restoreFetch();

  it("sends its type", async () => {
    const sent: (string | null)[] = [];
    mockFetch(async (_, init) => {
      sent.push(new Headers(init?.headers).get("content-type"));
      return makeResponse(null);
    });
    const bucket = S3("b", { id: "x", secret: "y", url: "https://s3.example" });
    await bucket.file("data").write({ a: 1 });
    expect(sent).toEqual(["application/json"]);
  });
});
