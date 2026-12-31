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

    // B2 has to log in first, and all of them share the same default.
    it.skipIf(name === "B2")("lasts one hour by default", async () => {
      const file = bucket.file("a.txt");
      for (const method of ["signedUrl", "uploadUrl"] as const)
        for (const args of [[], [{}], [{ expires: undefined }]]) {
          const url = await file[method](...args);
          const query = url && new URL(url).searchParams;
          const seconds =
            query &&
            (query.get("X-Amz-Expires") ?? query.get("X-Goog-Expires"));
          if (seconds) expect(seconds).toBe("3600");
        }
    });

    it("refuses options without the expires that was meant", async () => {
      const file = bucket.file("a.txt");
      for (const opts of [{ expiresIn: 60 }, 60, "15min", null])
        for (const method of ["signedUrl", "uploadUrl"] as const) {
          const err = await caught(() => file[method](opts as never));
          expect(err?.code).toBe("INVALID_OPTIONS");
          expect(err.message).toContain(`got ${JSON.stringify(opts)}`);
        }
      const err = await caught(() =>
        file.signedUrl({ expires: null as never }),
      );
      expect(err?.code).toBe("INVALID_OPTIONS");
    });

    it("refuses an invalid expires, even when it cannot sign", async () => {
      const file = bucket.file("a.txt");
      for (const expires of ["5 minuts", "", 0, -5, NaN, Infinity])
        for (const method of ["signedUrl", "uploadUrl"] as const) {
          const err = await caught(() => file[method]({ expires }));
          expect(err?.code).toBe("INVALID_OPTIONS");
          expect(err.message).toContain(String(expires));
        }
    });

    if (name === "Azure")
      it("has no start time, which a fast clock would put in the future", async () => {
        const url = await bucket.file("a.txt").signedUrl({ expires: "1h" });
        expect(new URL(url!).searchParams.has("st")).toBe(false);
      });

    if (["S3", "R2", "GCS", "B2"].includes(name))
      it("refuses to last more than 7 days", async () => {
        const file = bucket.file("a.txt");
        for (const method of ["signedUrl", "uploadUrl"] as const) {
          const err = await caught(() => file[method]({ expires: "8d" }));
          expect(err?.code).toBe("INVALID_OPTIONS");
          expect(err.message).toContain("7 days");
          // B2 would have to log in first.
          if (name !== "B2") await file[method]({ expires: "7d" });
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
