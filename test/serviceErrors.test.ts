// Answers that need more than their status to be understood.
import { Azure, B2, BucketError, GCS, S3 } from "../src/index.ts";
import {
  b2Login,
  caught,
  makeResponse,
  mockFetch,
  restoreFetch,
  skipWaits,
} from "./helpers.ts";

skipWaits();

const s3 = () => S3("b", { id: "x", secret: "y" });
const error = (code: string) =>
  makeResponse(`<Error><Code>${code}</Code></Error>`, 400);

describe("the errors of a service", () => {
  restoreFetch();

  it("sends again only the part of an S3 upload that stalled", async () => {
    const sent: string[] = [];
    mockFetch(async (url, init) => {
      const n = new URL(url).searchParams.get("partNumber");
      sent.push(`${init?.method} ${n ?? ""}`.trim());
      if (n === "2" && sent.filter((one) => one === "PUT 2").length === 1)
        return error("RequestTimeout");
      return makeResponse(
        "<CompleteMultipartUploadResult><UploadId>u</UploadId><ETag>e</ETag></CompleteMultipartUploadResult>",
        200,
        { etag: "e" },
      );
    });
    await s3()
      .file("a")
      .write(new Uint8Array(20 << 20));
    expect(sent.filter((one) => one === "PUT 2").length).toBe(2);
    expect(sent.filter((one) => one === "PUT 1").length).toBe(1);
    expect(sent).not.toContain("DELETE");
  });

  it("does not send again any other 400", async () => {
    let calls = 0;
    mockFetch(async () => (calls++, error("InvalidRequest")));
    const err = await caught(() => s3().file("a").write("hi"));
    expect(err).toMatchObject({ code: "UNKNOWN", status: 400 });
    expect(calls).toBe(1);
  });

  it("is UNAUTHORIZED when the temporary keys of S3 expired", async () => {
    mockFetch(async () => error("ExpiredToken"));
    const err = await caught(() => s3().file("a").text());
    expect(err).toMatchObject({ code: "UNAUTHORIZED", status: 400 });
  });

  it("explains a web page instead of an answer", async () => {
    const sent: string[] = [];
    mockFetch(async (url, init) => {
      if (url.includes("b2_authorize_account")) return Response.json(b2Login());
      sent.push(init?.method ?? "GET");
      return makeResponse("<!doctype html><p>Welcome</p>");
    });
    for (const [name, bucket] of Object.entries({
      S3: s3(),
      GCS: GCS("b", { anonymous: true }),
      Azure: Azure("c", { account: "a", key: "eA==", url: "" }),
      B2: B2("b", { id: "x", secret: "y" }),
    }))
      for (const run of [() => bucket.list(), () => bucket.delete(/./)]) {
        const err = await caught(run);
        expect(err).toBeInstanceOf(BucketError);
        expect(err.message).toContain(`the answer is not from ${name}`);
      }
    // Or the move would delete the only copy.
    sent.length = 0;
    const err = await caught(() => s3().file("a").moveTo("b"));
    expect(err.message).toContain("the answer is not from S3");
    expect(sent).toEqual(["PUT"]);
  });

  it("explains a web page instead of any answer of Backblaze", async () => {
    const large = new Uint8Array(20 << 20);
    const uploadUrl = "https://up.example.com/x";
    const answers: Record<string, unknown> = {
      b2_authorize_account: b2Login(),
      b2_get_upload_url: { uploadUrl, authorizationToken: "t" },
      b2_get_upload_part_url: { uploadUrl, authorizationToken: "t" },
      b2_start_large_file: { fileId: "f" },
      "up.example.com": {},
    };
    const file = () => B2("b", { id: "x", secret: "y" }).file("a");
    for (const [page, run] of [
      ["b2_authorize_account", () => file().text()],
      ["b2_get_upload_url", () => file().write("x")],
      ["up.example.com", () => file().write("x")],
      ["b2_start_large_file", () => file().write(large)],
      ["b2_finish_large_file", () => file().write(large)],
      ["b2_copy_file", () => file().copyTo("c")],
      ["b2_get_download_authorization", () => file().signedUrl()],
    ] as const) {
      mockFetch(async (url) => {
        const name = Object.keys(answers).find((one) => url.includes(one));
        if (name && name !== page) return Response.json(answers[name]);
        return makeResponse("<!doctype html>", 200, { "x-bz-file-id": "f" });
      });
      const err = await caught(run);
      expect(err).toBeInstanceOf(BucketError);
      expect(err.message).toContain("the answer is not from B2");
      expect(err.message).not.toContain('"url"');
    }
  });

  it("does not list the folders of Azure as files", async () => {
    const entry = (name: string, type: string) =>
      `<Blob><Name>${name}</Name><Properties><ResourceType>${type}</ResourceType></Properties></Blob>`;
    const deleted: string[] = [];
    mockFetch(async (url, init) => {
      if (init?.method === "DELETE") deleted.push(new URL(url).pathname);
      return makeResponse(
        `<EnumerationResults>${entry("photos", "directory")}${entry("photos/a.jpg", "file")}</EnumerationResults>`,
      );
    });
    const bucket = Azure("c", { account: "a", key: "eA==", url: "" });
    expect((await bucket.list()).map((f) => f.path)).toEqual(["photos/a.jpg"]);
    expect(await bucket.count()).toBe(1);
    await bucket.delete(/./);
    expect(deleted).toEqual(["/c/photos/a.jpg"]);
  });

  it("copies on Backblaze after a moment of failures", async () => {
    let copies = 0;
    mockFetch(async (url) => {
      if (url.includes("b2_authorize_account")) return Response.json(b2Login());
      if (url.includes("b2_copy_file") && copies++ === 0)
        return makeResponse("", 500);
      return makeResponse("{}", 200, {
        "content-length": "2",
        "x-bz-file-id": "f",
      });
    });
    await B2("b", { id: "x", secret: "y" }).file("a").copyTo("c");
    expect(copies).toBe(2);
  });
});
