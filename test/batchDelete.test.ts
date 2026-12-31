// The bulk delete() of Azure and Google Cloud, which send a request for each
// file inside of a bigger one.
import { Azure, GCS } from "../src/index.ts";
import { caught, makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

const buckets = {
  Azure: {
    make: () => Azure("c", { account: "a", key: "eA==", url: "" }),
    max: 256,
    id: (n: string) => n,
    url: "https://a.blob.core.windows.net/c?restype=container&comp=batch",
    path: "/c/",
  },
  GCS: {
    make: () => GCS("b", { anonymous: true, url: "" }),
    max: 100,
    id: (n: string) => `<response-${n}>`,
    url: "https://storage.googleapis.com/batch/storage/v1",
    path: "/storage/v1/b/b/o/",
  },
};

const named = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.txt`);

for (const [name, { make, max, id, url: batchUrl, path }] of Object.entries(
  buckets,
)) {
  describe(`${name} batch deletes`, () => {
    restoreFetch();

    let sizes: number[] = [];
    let single: string[] = [];
    let bodies: string[] = [];
    beforeEach(() => {
      sizes = [];
      single = [];
      bodies = [];
    });

    /** Answers each file of a batch with `status`, or the batch with `whole`. */
    const mock = (
      names: string[],
      status: (file: string) => number,
      whole?: () => Response,
      one = () => makeResponse(null, 204),
    ) =>
      mockFetch(async (url, init) => {
        if (init?.method === "DELETE") {
          single.push(new URL(url).pathname.split("/").pop()!);
          return one();
        }
        if (init?.method !== "POST")
          return name === "GCS"
            ? makeResponse(
                JSON.stringify({ items: names.map((name) => ({ name })) }),
              )
            : makeResponse(
                `<EnumerationResults>${names.map((n) => `<Blob><Name>${n}</Name></Blob>`).join("")}</EnumerationResults>`,
              );
        expect(url).toBe(batchUrl);
        const body = await new Response(init.body).text();
        bodies.push(body);
        const type = new Headers(init.headers).get("content-type")!;
        expect(body).toEndWith(`--${type.split("boundary=")[1]}--\r\n`);
        // Each request is complete without the line break of the separator.
        expect(body.match(/\r\n\r\n(?=\r\n--)/g)?.length).toBe(
          body.match(/Content-ID/g)?.length,
        );
        const parts = [
          ...body.matchAll(/Content-ID: (\d+)\r\n\r\nDELETE (\S+) HTTP/g),
        ];
        sizes.push(parts.length);
        if (whole) return whole();
        // In another order, since Azure can finish them in any.
        const answers = parts.reverse().map(([, n, url]) => {
          expect(url).toStartWith(path);
          const code = status(url.slice(path.length));
          return `--xyz_=\r\nContent-Type: application/http\r\nContent-ID: ${id(n)}\r\n\r\nHTTP/1.1 ${code} Text\r\nx-other: a\r\n\r\nbody\r\n\r\nHTTP/1.1 204 No\r\n`;
        });
        return makeResponse(`${answers.join("")}--xyz_=--`, 200, {
          "content-type": "multipart/mixed; boundary=xyz_=",
        });
      });

    it("deletes many files with few requests", async () => {
      mock(named(600), () => 204);
      expect((await make().delete(/./)).length).toBe(600);
      expect(sizes.reduce((a, b) => a + b)).toBe(600);
      expect(sizes.length).toBe(Math.ceil(600 / max));
      expect(Math.max(...sizes)).toBe(max);
      expect(single).toEqual([]);
    });

    it("counts a file already gone as deleted", async () => {
      mock(named(3), () => 404);
      expect((await make().delete(/./)).length).toBe(3);
      expect(single).toEqual([]);
    });

    it("tries again only the files that failed", async () => {
      mock(named(5), (file) => (file === "f3.txt" ? 503 : 202));
      expect((await make().delete(/./)).length).toBe(5);
      expect(single).toEqual(["f3.txt"]);
    });

    it("throws with the files that still fail", async () => {
      mock(
        named(5),
        (file) => (file === "f3.txt" ? 403 : 202),
        undefined,
        () => makeResponse("", 403),
      );
      const err = await caught(() => make().delete(/./));
      expect(err.code).toBe("FORBIDDEN");
      expect(err.deleted.length).toBe(4);
      expect(err.failed[0].file.path).toBe("f3.txt");
    });

    it("deletes them one by one when batches are not allowed", async () => {
      const count = max * 8;
      mock(
        named(count),
        () => 204,
        () => makeResponse("", 403),
      );
      expect((await make().delete(/./)).length).toBe(count);
      expect(sizes.length).toBeLessThan(8);
      expect(single.length).toBe(count);
    });

    it("does not trust an answer without the files", async () => {
      mock(
        named(3),
        () => 204,
        () => makeResponse("ok"),
      );
      expect((await make().delete(/./)).length).toBe(3);
      expect(single.length).toBe(3);
    });

    it("sends no batch for a single file", async () => {
      mock(named(1), () => 204);
      await make().delete(/./);
      expect(sizes).toEqual([]);
      expect(single).toEqual(["f0.txt"]);
    });

    if (name === "Azure")
      it("signs each file, without a version", async () => {
        mock(named(2), () => 202);
        await make().delete(/./);
        const [body] = bodies;
        expect(body.match(/Authorization: SharedKey a:/g)?.length).toBe(2);
        expect(body.match(/x-ms-delete-snapshots: include/g)?.length).toBe(2);
        expect(body).not.toContain("x-ms-version");
      });
  });
}
