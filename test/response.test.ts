import { Memory } from "../src/index.ts";

const png = () =>
  new Response(new Uint8Array([1, 2]), {
    headers: { "content-type": "image/png" },
  });

describe("the type of a Response that is written", () => {
  const typeOf = async (path: string, type?: string) => {
    const file = await Memory().file(path).write(png(), { type });
    return (await file.info())?.type;
  };

  it("is used when the path has no known extension", async () => {
    expect(await typeOf("photo")).toBe("image/png");
  });

  it("gives way to the extension and to an explicit type", async () => {
    expect(await typeOf("photo.jpg")).toBe("image/jpeg");
    expect(await typeOf("photo", "image/gif")).toBe("image/gif");
  });
});
