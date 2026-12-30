// Ceph makes the token of the next page with the last name of this one.
import { S3 } from "../src/index.ts";
import { makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

describe("escaped answers of S3-compatible services", () => {
  restoreFetch();
  const bucket = S3("b", { id: "x", secret: "y", url: "https://s3.example" });

  it("asks for the next page with the token as it was", async () => {
    const tokens: (string | null)[] = [];
    mockFetch(async (url) => {
      const token = new URL(url).searchParams.get("continuation-token");
      tokens.push(token);
      return makeResponse(
        token
          ? "<ListBucketResult><Contents><Key>z</Key></Contents></ListBucketResult>"
          : "<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>a&amp;b</Key></Contents><NextContinuationToken>a&amp;b</NextContinuationToken></ListBucketResult>",
      );
    });
    const names = (await bucket.list()).map((file) => file.name);
    expect(names).toEqual(["a&b", "z"]);
    expect(tokens).toEqual([null, "a&b"]);
  });

  it("uploads with the id as it was", async () => {
    const ids = new Set<string | null>();
    mockFetch(async (url) => {
      const { searchParams } = new URL(url);
      if (searchParams.has("uploads"))
        return makeResponse("<R><UploadId>a&amp;b</UploadId></R>");
      ids.add(searchParams.get("uploadId"));
      return makeResponse("<R><ETag>e</ETag></R>", 200, { etag: "e" });
    });
    await bucket.file("a.bin").write(new Uint8Array(20 << 20));
    expect([...ids]).toEqual(["a&b"]);
  });
});
