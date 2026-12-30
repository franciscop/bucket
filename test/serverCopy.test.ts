// Copies within a bucket() call never download the file, however they are asked.
import { Azure, GCS, S3 } from "../src/index.ts";
import { caught, mockFetch, restoreFetch } from "./helpers.ts";

const s3 = (name = "b") => S3(name, { id: "x", secret: "y" });
const buckets = {
  S3: s3,
  GCS: () => GCS("b", { anonymous: true }),
  Azure: () => Azure("c", { account: "a", key: "eA==", url: "" }),
};

describe("copyTo() a file", () => {
  restoreFetch();

  const requests = () => {
    const sent: string[] = [];
    mockFetch(async (_, init) => {
      sent.push(init?.method ?? "GET");
      const body = `{"done":true,"xml":"<CopyObjectResult/>"}`;
      return new Response(init?.method === "HEAD" ? null : body);
    });
    return sent;
  };

  for (const [name, make] of Object.entries(buckets))
    it(`takes one request within the same bucket on ${name}`, async () => {
      const bucket = make();
      const sent = requests();
      const dest = bucket.folder("other").file("b.txt");
      expect(await bucket.file("a.txt").copyTo(dest)).toBe(dest);
      expect(sent).toEqual([name === "GCS" ? "POST" : "PUT"]);
    });

  it("refuses a slice as the destination", async () => {
    const bucket = s3();
    const sent = requests();
    const dest = bucket.file("b.txt").slice(0, 3);
    const err = await caught(() => bucket.file("a.txt").copyTo(dest));
    expect(err.code).toBe("INVALID_CONTENT");
    expect(sent).toEqual([]);
  });

  it("keeps the source of a move aborted after the copy", async () => {
    const controller = new AbortController();
    const sent: string[] = [];
    mockFetch(async (_, init) => {
      sent.push(init!.method!);
      const res = new Response("<CopyObjectResult/>");
      const text = res.text.bind(res);
      res.text = () => text().finally(() => controller.abort());
      return res;
    });
    const { signal } = controller;
    const file = s3().file("a.txt");
    const err = await caught(() => file.moveTo("b.txt", { signal }));
    expect(err.code).toBe("ABORTED");
    expect(sent).toEqual(["PUT"]);
  });

  it("continues a large one on GCS until it is done", async () => {
    const tokens: (string | null)[] = [];
    mockFetch(async (url) => {
      tokens.push(new URL(url).searchParams.get("rewriteToken"));
      return tokens.length < 3
        ? Response.json({ done: false, rewriteToken: `t+${tokens.length}` })
        : Response.json({ done: true });
    });
    await buckets.GCS().file("a.txt").copyTo("b.txt");
    expect(tokens).toEqual([null, "t+1", "t+2"]);
  });

  it("keeps the source on GCS when a move is not completed", async () => {
    const sent = requests();
    mockFetch(async (_, init) => {
      sent.push(init!.method!);
      return Response.json({ done: false });
    });
    const file = buckets.GCS().file("a.txt");
    const err = await caught(() => file.moveTo("b.txt"));
    expect(err.message).toContain("not completed");
    expect(sent).not.toContain("DELETE");
  });

  it("goes through the library for a slice or another bucket", async () => {
    const bucket = s3();
    for (const [source, dest] of [
      [bucket.file("a.txt").slice(0, 2), bucket.file("b.txt")],
      [bucket.file("a.txt"), s3("other").file("b.txt")],
      // The other one may have different credentials.
      [bucket.file("a.txt"), s3().file("b.txt")],
    ]) {
      const sent = requests();
      await source.copyTo(dest);
      expect(sent).toEqual(["HEAD", "GET", "PUT"]);
    }
  });
});

describe("two large Azure uploads at once", () => {
  restoreFetch();

  it("never share a block id", async () => {
    const ids: string[] = [];
    mockFetch(async (url) => {
      const id = new URL(url).searchParams.get("blockid");
      if (id) ids.push(id);
      return new Response("", { status: 201 });
    });
    const file = buckets.Azure().file("a.bin");
    const data = new Uint8Array(17 * 1024 * 1024);
    await Promise.all([file.write(data), file.write(data)]);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    for (const id of ids) expect(atob(id)).toHaveLength(6);
  });

  it("fail with CONFLICT when the other one finishes first", async () => {
    mockFetch(async (url) =>
      url.includes("comp=blocklist")
        ? new Response("", {
            status: 400,
            headers: { "x-ms-error-code": "InvalidBlockList" },
          })
        : new Response("", { status: 201 }),
    );
    const err = await caught(() =>
      buckets
        .Azure()
        .file("a.bin")
        .write(new Uint8Array(9 << 20)),
    );
    expect(err).toMatchObject({ code: "CONFLICT", status: 400 });
  });

  it("fail as usual for any other reason", async () => {
    mockFetch(async (url) =>
      url.includes("comp=blocklist")
        ? new Response("", { status: 403 })
        : new Response("", { status: 201 }),
    );
    const err = await caught(() =>
      buckets
        .Azure()
        .file("a.bin")
        .write(new Uint8Array(9 << 20)),
    );
    expect(err).toMatchObject({ code: "FORBIDDEN", status: 403 });
  });
});
