// Other tools can store files with a Content-Encoding, which fetch() undoes.
import { gzipSync } from "node:zlib";

import { Azure, GCS, S3 } from "../src/index.ts";
import { caught, mockFetch, restoreFetch } from "./helpers.ts";

const buckets = {
  S3: S3("b", { id: "x", secret: "y" }),
  GCS: GCS("b", { anonymous: true }),
  Azure: Azure("c", { account: "a", key: "eA==", url: "" }),
};

describe("a slice of a compressed file", () => {
  restoreFetch();
  const answer = (headers: Record<string, string>, status = 206) =>
    mockFetch(
      async () =>
        new Response(gzipSync("hello").subarray(2), { headers, status }),
    );

  for (const [name, bucket] of Object.entries(buckets))
    it(`throws on ${name}`, async () => {
      for (const [headers, status] of [
        [{ "content-encoding": "gzip" }, 206],
        // Google decompresses it, ignoring the range.
        [{ "x-goog-stored-content-encoding": "gzip" }, 200],
      ] as const) {
        answer(headers, status);
        const slice = bucket.file("a.txt").slice(2, 8);
        for (const read of [
          () => slice.text(),
          () => new Response(slice.stream()).text(),
        ]) {
          const err = await caught(read);
          expect(err.code).toBe("INVALID_CONTENT");
          expect(err.message).toContain("Content-Encoding: gzip");
        }
      }
    });

  it("still reads the ones that are not compressed", async () => {
    for (const encoding of ["identity", "aws-chunked"]) {
      mockFetch(async (_, init) => {
        const sent = new Headers(init?.headers).get("accept-encoding");
        expect(sent).toBe("identity");
        const headers = { "content-encoding": encoding };
        return new Response("ell", { status: 206, headers });
      });
      const file = buckets.S3.file("a.txt");
      expect(await file.slice(1, 4).text()).toBe("ell");
    }
  });
});
