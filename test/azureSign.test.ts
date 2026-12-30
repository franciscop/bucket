// The text that Azure signs has a field per line, and the name goes in it as it is.
import { Azure } from "../src/index.ts";
import { codeOf } from "./helpers.ts";

it("does not sign a name that could forge the URL of another file", async () => {
  const bucket = Azure("c", { account: "a", key: "eA==", url: "" });
  const forged = "victim.jpg\n\n\nhttps\n2020-10-02\nb\n\n\n\n\n\n.png";
  for (const name of [forged, "a\rb"]) {
    const file = bucket.file(name);
    expect(await codeOf(() => file.uploadUrl())).toBe("INVALID_PATH");
    expect(await codeOf(() => file.signedUrl())).toBe("INVALID_PATH");
  }
  expect(await bucket.file("a b.png").uploadUrl()).toContain("/a%20b.png?");
});
