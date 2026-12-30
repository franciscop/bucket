// Amazon refuses an upload without a checksum in a bucket with Object Lock, and
// other services may refuse one that has it.
import { createHash } from "node:crypto";

import { S3 } from "../src/index.ts";
import { makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

const sha256 = (data: Uint8Array | string, as: "hex" | "base64") =>
  createHash("sha256").update(data).digest(as);

async function upload(url: string, data: Uint8Array, region = "us-east-1") {
  const sent: { query: string; headers: Headers; body: Uint8Array }[] = [];
  mockFetch(async (address, init) => {
    const query = new URL(address).search;
    const body = Buffer.from((init?.body ?? "") as Uint8Array);
    sent.push({ query, headers: new Headers(init?.headers), body });
    if (query.includes("uploads"))
      return makeResponse("<R><UploadId>u</UploadId></R>");
    return makeResponse("", 200, { etag: '"e"' });
  });
  const keys = { id: "x", secret: "y", url, region };
  await S3("b", keys).file("a.bin").write(data);
  return sent;
}

const small = new Uint8Array([1, 2, 3]);
const large = new Uint8Array(9 * 1024 * 1024).fill(7);

describe("upload checksums", () => {
  restoreFetch();

  for (const [name, url, region] of [
    ["Amazon", "", "us-east-1"],
    ["Amazon in China", "", "cn-north-1"],
    ["the European Sovereign Cloud", "", "eusc-de-east-1"],
    ["Amazon with its url", "https://s3.us-east-1.amazonaws.com", "us-east-1"],
  ])
    it(`are sent to ${name}, with every part`, async () => {
      const [put] = await upload(url, small, region);
      const sum = put.headers.get("x-amz-checksum-sha256");
      expect(sum).toBe(sha256(small, "base64"));
      expect(put.headers.get("x-amz-content-sha256")).toBe(
        sha256(small, "hex"),
      );
      expect(put.headers.get("authorization")).toContain(
        "x-amz-checksum-sha256",
      );

      const [start, one, two, finish] = await upload(url, large, region);
      expect(start.headers.get("x-amz-checksum-algorithm")).toBe("SHA256");
      for (const part of [one, two]) {
        const sum = sha256(part.body, "base64");
        expect(part.headers.get("x-amz-checksum-sha256")).toBe(sum);
        expect(String(finish.body)).toContain(
          `<ChecksumSHA256>${sum}</ChecksumSHA256>`,
        );
      }
    });

  it("are not sent to any other service", async () => {
    for (const url of ["https://s3.example", "https://amazonaws.com.example"])
      for (const data of [small, large])
        for (const { headers, body } of await upload(url, data)) {
          expect([...headers.keys()].join()).not.toContain("checksum");
          expect(body.subarray(0, 9999).toString()).not.toContain("Checksum");
        }
  });
});
