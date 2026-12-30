// The last request of a large upload: failing there discards everything sent.
import { R2, S3 } from "../src/index.ts";
import {
  caught,
  makeResponse,
  mockFetch,
  restoreFetch,
  skipWaits,
} from "./helpers.ts";

skipWaits();

const keys = { id: "x", secret: "y", url: "https://s3.example" };
const SIZE = 9 * 1024 * 1024;
const gone = () =>
  makeResponse("<Error><Code>NoSuchUpload</Code></Error>", 404);

/** Answers an upload, with `finish` for each try of its last request. */
function serve(finish: (n: number) => Response, stored: number | null = null) {
  const sent = { finish: 0, head: 0, abort: 0 };
  mockFetch(async (url, init) => {
    const { searchParams: query } = new URL(url);
    if (query.has("uploads"))
      return makeResponse("<R><UploadId>u</UploadId></R>");
    if (init?.method === "PUT") return makeResponse("", 200, { etag: "e" });
    if (init?.method === "POST") return finish(++sent.finish);
    if (init?.method === "DELETE") sent.abort++;
    if (init?.method !== "HEAD") return makeResponse(null, 204);
    sent.head++;
    if (stored === null) return makeResponse(null, 404);
    return makeResponse(null, 200, { "content-length": String(stored) });
  });
  return sent;
}

for (const [name, make] of Object.entries({ S3, R2 }))
  describe(`finishing a large upload on ${name}`, () => {
    restoreFetch();
    const write = () =>
      make("b", keys).file("a.bin").write(new Uint8Array(SIZE));

    it("retries the temporary errors", async () => {
      for (const failure of [
        () => makeResponse("", 503),
        () => makeResponse("<Error><Code>InternalError</Code></Error>"),
        () => {
          throw new TypeError("fetch failed");
        },
      ]) {
        const sent = serve((n) => (n === 1 ? failure() : makeResponse("<R/>")));
        await write();
        expect(sent).toEqual({ finish: 2, head: 0, abort: 0 });
      }
    });

    it("succeeds if the first try did finish it", async () => {
      const sent = serve(
        (n) => (n === 1 ? makeResponse("", 500) : gone()),
        SIZE,
      );
      await write();
      expect(sent).toEqual({ finish: 2, head: 1, abort: 0 });
    });

    it("fails if the file is missing or is another one", async () => {
      for (const stored of [null, SIZE - 1]) {
        serve((n) => (n === 1 ? makeResponse("", 500) : gone()), stored);
        expect((await caught(write)).status).toBe(404);
      }
    });

    it("does not retry the other errors", async () => {
      for (const failure of [gone, () => makeResponse("", 403)]) {
        const sent = serve(failure, SIZE);
        expect(await caught(write)).not.toBeNull();
        expect(sent).toEqual({ finish: 1, head: 0, abort: 1 });
      }
    });
  });
