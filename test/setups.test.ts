// Mistakes and unusual systems that need a clear answer.
import { GCS } from "../src/index.ts";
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
