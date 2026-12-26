import { Memory, mimes } from "../src/index.ts";

describe("mimes", () => {
  afterEach(() => delete mimes.glb);

  it("has the type of each extension", () => {
    expect(mimes.png).toBe("image/png");
    expect(mimes.xyz).toBeUndefined();
  });

  it("can be extended, for every bucket", async () => {
    const file = Memory().file("chair.glb");
    expect((await (await file.write("x")).info())!.type).toBeNull();
    mimes.glb = "model/gltf-binary";
    expect((await (await file.write("x")).info())!.type).toBe(mimes.glb);
  });
});
