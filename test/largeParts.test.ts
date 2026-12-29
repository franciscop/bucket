// The parts of a large upload, put together as each service would do it.
import { Azure, R2, S3 } from "../src/index.ts";
import {
  chunkStream,
  makeResponse,
  mockFetch,
  randomChunks,
  restoreFetch,
} from "./helpers.ts";

const keys = { id: "x", secret: "y", url: "https://s3.example" };
const buckets = {
  S3: () => S3("b", keys),
  R2: () => R2("b", keys),
  Azure: () => Azure("c", { account: "a", key: "eA==", url: "" }),
};

/** Keeps the parts by their id, and joins the ones that the last request
 * lists, in the order of the service. */
function serve() {
  const parts = new Map<string, Uint8Array>();
  const out = { parts, stored: null as Uint8Array | null };
  mockFetch(async (url, init) => {
    const query = new URL(url).searchParams;
    const read = async () =>
      new Uint8Array(await new Response(init?.body).arrayBuffer());
    if (query.has("uploads"))
      return makeResponse("<R><UploadId>u</UploadId></R>");
    const id = query.get("partNumber") ?? query.get("blockid");
    if (id) {
      parts.set(id, await read());
      return makeResponse("", 200, { etag: `"tag-${id}"` });
    }
    const xml = new TextDecoder().decode(await read());
    const blocks = [...xml.matchAll(/<Latest>(.*?)<\/Latest>/g)];
    const numbers = [
      ...xml.matchAll(
        /<PartNumber>(\d+)<\/PartNumber><ETag>&quot;tag-(\d+)&quot;/g,
      ),
    ];
    // S3 needs each number with its own tag, in ascending order.
    numbers.forEach(([, n, tag], i) => {
      expect(tag).toBe(n);
      expect(n).toBe(String(i + 1));
    });
    const ids = [...blocks, ...numbers].map((m) => m[1]);
    out.stored = Buffer.concat(ids.map((n) => parts.get(n)!));
    return makeResponse("<R/>", 201);
  });
  return out;
}

for (const [name, make] of Object.entries(buckets))
  describe(`the parts of a large upload to ${name}`, () => {
    restoreFetch();

    it("make the same file", async () => {
      const server = serve();
      const chunks = randomChunks(65_536, 700);
      const file = make().file("a.bin");
      await file.write(chunkStream(chunks));
      expect(server.parts.size).toBeGreaterThan(1);
      expect(Buffer.concat(chunks).equals(server.stored!)).toBe(true);
    });
  });

describe("the blocks of a very large upload to Azure", () => {
  restoreFetch();

  it("all have a different id", async () => {
    const ids = new Set<string>();
    let sent = 0;
    mockFetch(async (url) => {
      const id = new URL(url).searchParams.get("blockid");
      if (id && ++sent) ids.add(id);
      return makeResponse("", 201);
    });
    const chunk = new Uint8Array(8 * 1024 * 1024);
    const writer = buckets.Azure().file("a.bin").writable().getWriter();
    for (let i = 0; i < 260; i++) await writer.write(chunk);
    await writer.close();
    expect(sent).toBeGreaterThan(256);
    expect(ids.size).toBe(sent);
  });
});
