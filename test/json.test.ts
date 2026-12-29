import { Memory } from "../src/index.ts";

describe("JSON writes", () => {
  it("uses application/json unless the extension or type says otherwise", async () => {
    const bucket = Memory();
    const data = Object.assign(Object.create(null), { a: 1 });
    const file = await bucket.file("data").write(data);
    expect(await file.text()).toBe('{"a":1}');
    expect((await file.info())!.type).toBe("application/json");

    const text = await bucket.file("data.txt").write([]);
    expect((await text.info())!.type).toBe("text/plain");
    await text.write([], { type: "application/ld+json" });
    expect((await text.info())!.type).toBe("application/ld+json");
    expect(await text.text()).toBe("[]");
  });

  it("takes the generated extension from an explicit type first", async () => {
    const file = await Memory().create([1], { type: "txt" });
    expect(file.name).toEndWith(".txt");
    expect(await file.json()).toEqual([1]);
  });

  it("distinguishes data with an info method from a file to copy", async () => {
    const bucket = Memory();
    const data = await bucket.create({ name: "Alice", info: () => "user" });
    expect(await data.json()).toEqual({ name: "Alice" });

    const file = await bucket.file("source.txt").write("copy me");
    const copy = await bucket.create({
      name: file.name,
      info: () => file.info(),
      stream: () => file.stream(),
    });
    expect(copy.name).toEndWith(".txt");
    expect(await copy.text()).toBe("copy me");
  });

  it("keeps the original file when serialization fails", async () => {
    const file = await Memory().file("data.json").write("before");
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const data of [cycle, { n: 1n }, { toJSON: () => undefined }])
      await expect(file.write(data)).rejects.toMatchObject({
        code: "INVALID_CONTENT",
      });
    expect(await file.text()).toBe("before");
  });
});
