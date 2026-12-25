// Cloudflare compresses text on the fly, and then leaves out its size.
import { Azure, B2, R2, S3 } from "../src/index.ts";
import { makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

const keys = { id: "x", secret: "y" };
const files = {
  S3: () => S3("b", keys).file("a.json"),
  R2: () => R2("b", { ...keys, account: "a", url: "" }).file("a.json"),
  Azure: () =>
    Azure("c", { account: "a", key: "eA==", url: "" }).file("a.json"),
  B2: () => B2("b", keys).file("a.json"),
};

describe("info().size", () => {
  restoreFetch();

  for (const [name, file] of Object.entries(files))
    it(`asks ${name} for the uncompressed size`, async () => {
      mockFetch(async (url, init) => {
        if (url.includes("b2_authorize_account"))
          return makeResponse(
            JSON.stringify({
              accountId: "a",
              authorizationToken: "t",
              apiUrl: "https://api.example",
              downloadUrl: "https://dl.example",
              allowed: { bucketId: "id", bucketName: "b" },
            }),
          );
        const encoding = new Headers(init?.headers).get("accept-encoding");
        return encoding === "identity"
          ? makeResponse(null, 200, { "content-length": "5000" })
          : makeResponse(null, 200, { "content-encoding": "gzip" });
      });
      expect((await file().info())?.size).toBe(5000);
    });
});
