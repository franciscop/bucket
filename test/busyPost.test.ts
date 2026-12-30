// A busy service, for the operations that start with a POST.
import { B2, GCS, R2, S3 } from "../src/index.ts";
import {
  b2Login,
  codeOf,
  makeResponse,
  mockFetch,
  restoreFetch,
  skipWaits,
} from "./helpers.ts";

skipWaits();

const json = (data: unknown, headers = {}) =>
  makeResponse(JSON.stringify(data), 200, headers);
const keys = { id: "x", secret: "y" };
const big = new Uint8Array(9 << 20);

/** Counts the requests that match, refusing the first `times` of them. */
function busy(match: RegExp, times: number, status = 503) {
  const seen = { calls: 0 };
  mockFetch(async (url, init) => {
    if (match.test(url) && init?.method === "POST" && seen.calls++ < times)
      return makeResponse("", status);
    if (url.includes("b2_authorize_account")) return json(b2Login());
    if (/b2_get_upload/.test(url))
      return json({ uploadUrl: "https://up.example", authorizationToken: "t" });
    if (url.includes("b2api")) return json({ fileId: "f" });
    if (/uploads=|partNumber|uploadId/.test(url))
      return makeResponse(
        "<CompleteMultipartUploadResult><UploadId>u</UploadId><ETag>e</ETag></CompleteMultipartUploadResult>",
        200,
        { etag: "e" },
      );
    return json({ done: true }, { location: "https://session.example" });
  });
  return seen;
}

const gcs = () => GCS("b", { anonymous: true, url: "https://gcs.example" });

describe("a service that is busy for a moment", () => {
  restoreFetch();

  const cases: [string, RegExp, () => Promise<unknown>][] = [
    ["S3 large upload", /uploads=/, () => S3("b", keys).file("a").write(big)],
    [
      "R2 large upload",
      /uploads=/,
      () =>
        R2("b", { ...keys, account: "a" })
          .file("a")
          .write(big),
    ],
    [
      "B2 large upload",
      /b2_start_large_file/,
      () => B2("b", keys).file("a").write(big),
    ],
    ["GCS write", /uploadType=media/, () => gcs().file("a").write("hi")],
    [
      "GCS write with metadata",
      /uploadType=multipart/,
      () =>
        gcs()
          .file("a")
          .write("hi", { metadata: { a: "b" } }),
    ],
    [
      "GCS large upload",
      /uploadType=resumable/,
      () => gcs().file("a").write(big),
    ],
    ["GCS copy", /rewriteTo/, () => gcs().file("a").copyTo("b")],
  ];
  for (const [name, match, run] of cases) {
    it(`does not fail: ${name}`, async () => {
      const seen = busy(match, 1);
      expect(await codeOf(run)).toBeUndefined();
      expect(seen.calls).toBe(2);
    });
    it(`is not repeated when it may have worked: ${name}`, async () => {
      const seen = busy(match, 9, 500);
      expect(await codeOf(run)).toBe("UNKNOWN");
      expect(seen.calls).toBe(1);
    });
  }

  it("does not fail when signing a Backblaze link", async () => {
    const seen = busy(/b2_get_download_authorization/, 1, 429);
    await B2("b", keys).file("a").signedUrl();
    expect(seen.calls).toBe(2);
  });

  it("does not multiply the tries of finishing an upload", async () => {
    const seen = busy(/uploadId=/, 99);
    await codeOf(() => S3("b", keys).file("a").write(big));
    expect(seen.calls).toBe(5);
  });
});
