import { Azure, B2, FS, GCS, Memory, R2, S3 } from "../src/index.ts";
import { caught, makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

const keys = { id: "x", secret: "y" };
const buckets = {
  FS: FS("./test/scratch/urls", { publicUrl: "https://cdn.example" }),
  Memory: Memory("urls", { publicUrl: "https://cdn.example" }),
  S3: S3("b", keys),
  R2: R2("b", {
    ...keys,
    account: "a",
    url: "",
    publicUrl: "https://cdn.example",
  }),
  GCS: GCS("b", { anonymous: true }),
  Azure: Azure("c", { account: "a", key: "eA==", url: "" }),
  "Azure without a key": Azure("c", { account: "a", url: "" }),
  B2: B2("b", keys),
};

for (const [name, bucket] of Object.entries(buckets)) {
  describe(`${name} URLs`, () => {
    restoreFetch();
    beforeEach(() => mockFetch(async () => makeResponse("", 401)));

    it("refuses an invalid expires, even when it cannot sign", async () => {
      const file = bucket.file("a.txt");
      for (const expires of ["5 minuts", "", 0, -5, NaN, Infinity])
        for (const method of ["signedUrl", "uploadUrl"] as const) {
          const err = await caught(() => file[method]({ expires }));
          expect(err?.code).toBe("INVALID_CONFIG");
          expect(err.message).toContain(String(expires));
        }
    });

    if (["S3", "R2", "GCS"].includes(name))
      it("refuses to last more than 7 days", async () => {
        const file = bucket.file("a.txt");
        for (const method of ["signedUrl", "uploadUrl"] as const) {
          const err = await caught(() => file[method]({ expires: "8d" }));
          expect(err?.code).toBe("INVALID_CONFIG");
          expect(err.message).toContain("7 days");
          await file[method]({ expires: "7d" });
        }
      });

    it("refuses a slice, since the URL would be for the whole file", async () => {
      const slice = bucket.file("a.txt").slice(0, 10);
      for (const [method, url] of [
        ["signedUrl", () => slice.signedUrl({ expires: 60 })],
        ["uploadUrl", () => slice.uploadUrl({ expires: 60 })],
        ["publicUrl", () => slice.publicUrl()],
      ] as const) {
        const err = await caught(url);
        expect(err?.code).toBe("INVALID_CONTENT");
        expect(err.message).toContain(method);
      }
    });
  });
}
