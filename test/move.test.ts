// A move is a copy plus a delete, so moving a file onto itself must never reach
// the delete, however the two handles were built. The opposite matters as much:
// a file that only looks the same has to be moved for real.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Azure, B2, FS, GCS, Memory, R2, S3 } from "../src/index.ts";
import type { BucketFile } from "../src/index.ts";
import { b2Login, makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

const keys = { id: "x", secret: "y" };
const s3 = (name = "b", url = "", region = "us-east-1") =>
  S3(name, { ...keys, url, region });
const r2 = (account = "acc") => R2("b", { ...keys, account, url: "" });
const gcs = (name = "b", url = "") => GCS(name, { anonymous: true, url });
const azure = (name = "c", account = "acc", url = "") =>
  Azure(name, { account, key: "eA==", url, connectionString: "" });
const b2 = (name = "b") => B2(name, keys);

// Answers whatever a move needs, recording the deletes (a hide on B2).
function mockRemote(): string[] {
  const deletes: string[] = [];
  mockFetch((url, init) => {
    if (init?.method === "DELETE" || url.includes("b2_hide_file"))
      deletes.push(url);
    if (url.includes("b2_authorize_account"))
      return Promise.resolve(
        makeResponse(JSON.stringify(b2Login({ allowed: { buckets: null } }))),
      );
    if (url.includes("b2_list_buckets")) {
      const name = new URL(url).searchParams.get("bucketName");
      return Promise.resolve(
        makeResponse(
          JSON.stringify({
            buckets: [{ bucketId: `id-${name}`, bucketName: name }],
          }),
        ),
      );
    }
    if (url.includes("b2_get_upload_url"))
      return Promise.resolve(
        makeResponse(
          JSON.stringify({
            uploadUrl: "https://up.example",
            authorizationToken: "u",
          }),
        ),
      );
    const body = init?.method === "PUT" ? "<CopyObjectResult/>" : "{}";
    return Promise.resolve(makeResponse(body));
  });
  return deletes;
}

describe("moving a remote file onto itself", () => {
  restoreFetch();

  const same: Record<string, () => [BucketFile, BucketFile]> = {
    "S3 separate instances": () => [s3().file("a/f"), s3().file("a/f")],
    "S3 through folders": () => [
      s3().folder("a/b").folder("../").file("f"),
      s3().file("a/f"),
    ],
    "S3 default and explicit AWS endpoints": () => [
      s3().file("f"),
      s3("b", "https://s3.us-east-1.amazonaws.com").file("f"),
    ],
    "S3 default and explicit endpoints in China": () => [
      s3("b", "", "cn-north-1").file("f"),
      s3("b", "https://s3.cn-north-1.amazonaws.com.cn", "cn-north-1").file("f"),
    ],
    "S3 default and explicit endpoints in the European Sovereign Cloud": () => [
      s3("b", "", "eusc-de-east-1").file("f"),
      s3("b", "https://s3.eusc-de-east-1.amazonaws.eu", "eusc-de-east-1").file(
        "f",
      ),
    ],
    "R2 separate instances": () => [r2().file("f"), r2().file("f")],
    "R2 through the S3 provider": () => [
      r2().file("f"),
      s3("b", "https://acc.r2.cloudflarestorage.com").file("f"),
    ],
    "GCS separate instances": () => [
      gcs().file("a/f"),
      gcs().folder("a").file("f"),
    ],
    "Azure with and without an explicit url": () => [
      azure().file("f"),
      azure("c", "acc", "https://acc.blob.core.windows.net/").file("f"),
    ],
    "B2 separate instances": () => [
      b2().file("a/f"),
      b2().folder("a").file("f"),
    ],
  };
  for (const [name, files] of Object.entries(same))
    it(`keeps the file: ${name}`, async () => {
      const deletes = mockRemote();
      const [src, dest] = files();
      expect((await src.moveTo(dest)).path).toBe(src.path);
      expect(deletes).toEqual([]);
    });

  const different: Record<string, () => [BucketFile, BucketFile]> = {
    "S3 another path": () => [s3().file("f"), s3().file("a/f")],
    "S3 another bucket": () => [s3().file("f"), s3("other").file("f")],
    "S3 to R2 with the same bucket name": () => [
      s3().file("f"),
      r2().file("f"),
    ],
    "S3 same bucket name on two endpoints": () => [
      s3("b", "http://127.0.0.1:9000").file("f"),
      s3("b", "http://127.0.0.1:9001").file("f"),
    ],
    "S3 same bucket name on AWS and GovCloud": () => [
      s3().file("f"),
      s3("b", "", "us-gov-west-1").file("f"),
    ],
    "R2 another account": () => [r2().file("f"), r2("acc2").file("f")],
    "GCS another bucket": () => [gcs().file("f"), gcs("other").file("f")],
    "Azure another account": () => [
      azure().file("f"),
      azure("c", "acc2").file("f"),
    ],
    "B2 another bucket": () => [b2().file("f"), b2("other").file("f")],
  };
  for (const [name, files] of Object.entries(different))
    it(`still moves: ${name}`, async () => {
      const deletes = mockRemote();
      const [src, dest] = files();
      await src.moveTo(dest);
      expect(deletes.length).toBe(1);
    });
});

describe("moving a Memory file onto a file", () => {
  it("keeps the file when it is the same one", async () => {
    const bucket = Memory();
    const file = await bucket.file("a/f").write("x");
    await file.moveTo(bucket.folder("a").file("f"));
    expect(await file.text()).toBe("x");
  });

  it("moves between two buckets with the same name", async () => {
    const [one, two] = [Memory("m"), Memory("m")];
    const file = await one.file("f").write("x");
    await file.moveTo(two.file("f"));
    expect(await file.exists()).toBe(false);
    expect(await two.file("f").text()).toBe("x");
  });
});

describe("moving a filesystem file onto a file", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "bucket-move-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("keeps the file across folders, instances and nested roots", async () => {
    const file = await FS(root).file("a/f.txt").write("x");
    for (const same of [
      FS(root).file("a/f.txt"),
      FS(root).folder("a/b").folder("../").file("f.txt"),
      FS(join(root, "a")).file("f.txt"),
      FS(join(root, "a", "..")).file("a/f.txt"),
    ]) {
      await file.moveTo(same);
      expect(await file.text()).toBe("x");
    }
  });

  it("changes only the case of a name", async () => {
    const bucket = FS(root);
    await bucket.file("f.txt").write("x");
    await bucket.file("f.txt").moveTo(bucket.file("F.txt"));
    expect((await bucket.list()).map((f) => f.path)).toEqual(["F.txt"]);
    expect(await bucket.file("F.txt").text()).toBe("x");
  });

  // Creating symlinks on Windows needs elevated permissions.
  it.skipIf(process.platform === "win32")(
    "keeps the file through a symlinked root",
    async () => {
      mkdirSync(join(root, "real"));
      symlinkSync(join(root, "real"), join(root, "alias"));
      const file = await FS(join(root, "real")).file("f.txt").write("x");
      await file.moveTo(FS(join(root, "alias")).file("f.txt"));
      expect(await file.text()).toBe("x");
    },
  );

  it("moves the same path to another root", async () => {
    const [one, two] = [FS(join(root, "one")), FS(join(root, "two"))];
    const file = await one.file("a/f.txt").write("x");
    await file.moveTo(two.file("a/f.txt"));
    expect(await file.exists()).toBe(false);
    expect(await two.file("a/f.txt").text()).toBe("x");
  });
});
