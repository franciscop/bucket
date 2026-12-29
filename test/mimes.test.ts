import { Memory, mimes } from "../src/index.ts";

describe("mimes", () => {
  afterEach(() => delete mimes.usdz);

  it("has the type of each extension", () => {
    expect(mimes.png).toBe("image/png");
    expect(mimes.xyz).toBeUndefined();
  });

  it("can be extended, for every bucket", async () => {
    const file = Memory().file("chair.usdz");
    expect((await (await file.write("x")).info())!.type).toBeNull();
    mimes.usdz = "model/vnd.usdz+zip";
    expect((await (await file.write("x")).info())!.type).toBe(mimes.usdz);
  });
});
