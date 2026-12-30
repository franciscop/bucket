// S3 refuses to copy over 5 GB at once, so those are copied in parts.
import { R2, S3 } from "../src/index.ts";
import { caught, makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

const GB = 1024 ** 3;
const keys = { id: "x", secret: "y", url: "https://s3.example" };
const error = (code: string, status = 200) =>
  makeResponse(`<Error><Code>${code}</Code></Error>`, status);

for (const [name, make] of Object.entries({ S3, R2 }))
  describe(`${name} copies over 5 GB`, () => {
    restoreFetch();

    const serve = ({
      size = 5.5 * GB,
      status = 400,
      etag = (): string => "one",
      part = (_n: number): Response | null => null,
    } = {}) => {
      const sent: string[] = [];
      const ranges: string[] = [];
      const requests: { finish?: string; start?: Headers } = {};
      mockFetch(async (url, init) => {
        const query = new URL(url).searchParams;
        const headers = new Headers(init?.headers);
        const n = Number(query.get("partNumber"));
        const step = query.has("uploads")
          ? "start"
          : n
            ? "part"
            : query.has("uploadId") && init?.method === "POST"
              ? "finish"
              : query.has("uploadId")
                ? "abort"
                : init!.method!;
        sent.push(step);
        if (step === "PUT") return error("InvalidRequest", status);
        if (step === "HEAD")
          return makeResponse(null, 200, {
            "content-length": String(size),
            "content-type": "video/mp4",
            "content-encoding": "br",
            "cache-control": "no-store",
            "x-amz-meta-color": "red",
            "x-amz-request-id": "abc",
            etag: etag(),
          });
        if (step === "start") {
          requests.start = headers;
          return makeResponse("<R><UploadId>u</UploadId></R>");
        }
        if (step === "part") {
          expect(headers.get("x-amz-copy-source")).toBe("/b/a%20b.mp4");
          const failed = part(n);
          if (failed) return failed;
          ranges[n - 1] = headers.get("x-amz-copy-source-range")!;
          return makeResponse(`<R><ETag>&quot;e${n}&quot;</ETag></R>`);
        }
        if (step === "finish")
          requests.finish = await new Response(init!.body).text();
        return makeResponse(step === "finish" ? "<R/>" : null);
      });
      const count = (step: string) => sent.filter((s) => s === step).length;
      return { sent, ranges, requests, count };
    };
    const file = () => make("b", keys).file("a b.mp4");

    it("changes only the options passed", async () => {
      const { requests } = serve();
      await file().copyTo("copy.mp4", { cache: "1h" });
      expect(Object.fromEntries(requests.start!)).toMatchObject({
        "content-type": "video/mp4",
        "content-encoding": "br",
        "cache-control": "max-age=3600",
        "x-amz-meta-color": "red",
      });
    });

    it("copies every byte once, with the metadata", async () => {
      const { ranges, requests, count } = serve();
      await file().copyTo("copy.mp4");
      let next = 0;
      for (const range of ranges) {
        const [from, to] = range.replace("bytes=", "").split("-").map(Number);
        expect(from).toBe(next);
        next = to + 1;
      }
      expect(next).toBe(5.5 * GB);
      expect(ranges.length).toBe(6);
      const { start, finish } = requests;
      expect(start!.get("content-type")).toBe("video/mp4");
      expect(start!.get("content-encoding")).toBe("br");
      expect(start!.get("cache-control")).toBe("no-store");
      expect(start!.get("x-amz-meta-color")).toBe("red");
      expect(start!.has("x-amz-request-id")).toBe(false);
      const order = [...finish!.matchAll(/<PartNumber>(\d)/g)].map((m) => m[1]);
      expect(order.join("")).toBe("123456");
      expect(finish).toContain("<ETag>&quot;e1&quot;</ETag>");
      expect(count("abort")).toBe(0);
    });

    it("never needs over 10,000 parts", async () => {
      const { ranges } = serve({ size: 20_000 * GB });
      await file().copyTo("copy.mp4");
      expect(ranges.length).toBe(10_000);
    });

    it("tries again a part that fails for a moment", async () => {
      let tries = 0;
      const { count } = serve({
        part: (n) => (n === 2 && !tries++ ? error("InternalError") : null),
      });
      await file().copyTo("copy.mp4");
      expect(count("part")).toBe(7);
      expect(count("finish")).toBe(1);
    });

    it("sends a part up to 5 times", async () => {
      const { setTimeout } = globalThis;
      globalThis.setTimeout = ((fn: () => void) =>
        setTimeout(fn, 0)) as typeof globalThis.setTimeout;
      try {
        const { count } = serve({
          size: 5.5 * GB,
          part: (n) => (n === 2 ? error("SlowDown", 503) : null),
        });
        const err = await caught(() => file().copyTo("copy.mp4"));
        expect(err.status).toBe(503);
        expect(count("part") - 5).toBe(5);
      } finally {
        globalThis.setTimeout = setTimeout;
      }
    });

    it("cleans up and keeps the source when a part fails", async () => {
      const { sent, count } = serve({
        part: (n) => (n === 2 ? error("AccessDenied", 403) : null),
      });
      const err = await caught(() => file().moveTo("copy.mp4"));
      expect(err.code).toBe("FORBIDDEN");
      expect(sent.at(-1)).toBe("abort");
      expect(count("finish")).toBe(0);
      expect(count("DELETE")).toBe(0);
    });

    it("does not mix two versions of the file", async () => {
      let n = 0;
      const { sent, count } = serve({ etag: () => `v${n++}` });
      const err = await caught(() => file().copyTo("copy.mp4"));
      expect(err.code).toBe("CONFLICT");
      expect(count("finish")).toBe(0);
      expect(sent.at(-1)).toBe("abort");
    });

    it("keeps the error of a small file", async () => {
      const { sent } = serve({ size: 10 });
      const err = await caught(() => file().copyTo("copy.mp4"));
      expect(err.status).toBe(400);
      expect(err.message).toContain("InvalidRequest");
      expect(sent).toEqual(["PUT", "HEAD"]);
    });

    it("does not look at the size for other errors", async () => {
      const { sent } = serve({ status: 403 });
      const err = await caught(() => file().copyTo("copy.mp4"));
      expect(err.code).toBe("FORBIDDEN");
      expect(sent).toEqual(["PUT"]);
    });

    it("cleans up when it is aborted", async () => {
      const controller = new AbortController();
      const { sent } = serve({
        part: (n) => {
          if (n === 2) controller.abort();
          return null;
        },
      });
      const { signal } = controller;
      const err = await caught(() => file().copyTo("copy.mp4", { signal }));
      expect(err.code).toBe("ABORTED");
      expect(sent.at(-1)).toBe("abort");
      expect(sent).not.toContain("finish");
    });
  });
