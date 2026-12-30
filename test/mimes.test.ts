import { Memory, mimes } from "../src/index.ts";

describe("mimes", () => {
  afterEach(() => delete mimes.dwg);

  it("has the type of each extension", () => {
    expect(mimes.png).toBe("image/png");
    expect(mimes.xyz).toBeUndefined();
  });

  it("can be extended, for every bucket", async () => {
    const file = Memory().file("house.dwg");
    expect((await (await file.write("x")).info())!.type).toBeNull();
    mimes.dwg = "image/vnd.dwg";
    expect((await (await file.write("x")).info())!.type).toBe(mimes.dwg);
  });
});
