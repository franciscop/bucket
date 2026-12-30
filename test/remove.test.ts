// What a bulk remove() does when some of the files cannot be removed.
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Azure, B2, BucketError, FS, GCS, R2, S3 } from "../src/index.ts";
import {
  b2Login,
  caught,
  makeResponse,
  mockFetch,
  restoreFetch,
  skipWaits,
} from "./helpers.ts";

skipWaits();

const keys = { id: "x", secret: "my-secret" };
const perFile = {
  GCS: () => GCS("b", { anonymous: true }),
  Azure: () => Azure("c", { account: "a", key: "eA==", url: "" }),
  B2: () => B2("b", keys),
};
const batched = {
  S3: () => S3("b", keys),
  R2: () => R2("b", { ...keys, account: "a", url: "" }),
};

const json = (data: unknown, status = 200) =>
  makeResponse(JSON.stringify(data), status);
const paths = (files: { path: string }[]) => files.map((f) => f.path);
const named = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.txt`);
const failedPaths = (err: BucketError) => paths(err.failed!.map((f) => f.file));

const listing = (names: string[]) =>
  "<ListBucketResult><EnumerationResults>" +
  names
    .map(
      (n) =>
        `<Contents><Key>${n}</Key></Contents><Blob><Name>${n}</Name></Blob>`,
    )
    .join("") +
  "</EnumerationResults></ListBucketResult>";

/** Lists `names`, and answers each single-file delete with `remove(name)`. */
function mockPerFile(
  names: string[],
  remove: (name: string) => Response | Promise<Response>,
) {
  mockFetch(async (url, init) => {
    if (url.includes("b2_authorize_account")) return json(b2Login());
    if (url.includes("b2_list_file_names"))
      return json({ files: names.map((fileName) => ({ fileName })) });
    if (url.includes("b2_hide_file"))
      return remove(JSON.parse(String(init?.body)).fileName);
    if (init?.method === "DELETE")
      return remove(new URL(url).pathname.split("/").pop()!);
    if (url.includes("googleapis"))
      return json({ items: names.map((name) => ({ name })) });
    return makeResponse(listing(names));
  });
}

/** Lists `names`, and answers each batch delete with `remove(batch)`. */
function mockBatched(names: string[], remove: (batch: string[]) => Response) {
  mockFetch(async (_url, init) => {
    if (init?.method !== "POST") return makeResponse(listing(names));
    const body = String(init?.body);
    return remove([...body.matchAll(/<Key>(.*?)<\/Key>/g)].map((m) => m[1]));
  });
}

const result = (deleted: string[], errors: [string, string][] = []) =>
  makeResponse(
    "<DeleteResult>" +
      deleted.map((k) => `<Deleted><Key>${k}</Key></Deleted>`).join("") +
      errors
        .map(([k, c]) => `<Error><Key>${k}</Key><Code>${c}</Code></Error>`)
        .join("") +
      "</DeleteResult>",
  );

for (const [name, make] of Object.entries(perFile)) {
  describe(`${name} bucket.remove() with failures`, () => {
    restoreFetch();

    it("tries every file, then throws with both lists", async () => {
      const tried: string[] = [];
      mockPerFile(named(4), (file) => {
        tried.push(file);
        return file === "f1.txt" ? json({}, 403) : json({});
      });
      const err = await caught(() => make().remove(/./));
      expect(err).toBeInstanceOf(BucketError);
      expect(err.code).toBe("FORBIDDEN");
      expect(err.message).toContain(
        "could not remove 1 of 4 files: f1.txt (FORBIDDEN)",
      );
      expect(tried.sort()).toEqual(named(4));
      expect(paths(err.removed)).toEqual(["f0.txt", "f2.txt", "f3.txt"]);
      expect(failedPaths(err)).toEqual(["f1.txt"]);
      expect(err.failed[0].error.code).toBe("FORBIDDEN");
    });

    it("counts a file already gone as removed", async () => {
      mockPerFile(named(2), () => json({ code: "no_such_file" }, 404));
      expect(paths(await make().remove(/./))).toEqual(named(2));
    });

    it("throws ABORTED when aborted", async () => {
      const controller = new AbortController();
      mockPerFile(named(4), async () => {
        controller.abort();
        return json({});
      });
      const err = await caught(() =>
        make().remove(/./, { signal: controller.signal }),
      );
      expect(err.code).toBe("ABORTED");
    });
  });
}

for (const [name, make] of Object.entries(batched)) {
  describe(`${name} bucket.remove() with failures`, () => {
    restoreFetch();

    it("tries every batch, then throws with both lists", async () => {
      const sizes: number[] = [];
      mockBatched(named(2500), (batch) => {
        sizes.push(batch.length);
        const [first, ...rest] = batch;
        return first === "f0.txt"
          ? result(rest, [[first, "AccessDenied"]])
          : result(batch);
      });
      const err = await caught(() => make().remove(/./));
      expect(sizes).toEqual([1000, 1000, 500]);
      expect(err.code).toBe("FORBIDDEN");
      expect(err.message).toBe(
        `${name} could not remove 1 of 2500 files: f0.txt (FORBIDDEN)`,
      );
      expect(err.removed.length).toBe(2499);
      expect(failedPaths(err)).toEqual(["f0.txt"]);
    });

    it("counts a file already gone as removed", async () => {
      mockBatched(named(2), () =>
        result(["f0.txt"], [["f1.txt", "NoSuchKey"]]),
      );
      expect(paths(await make().remove(/./))).toEqual(named(2));
    });

    it("does not count a file missing from the answer as removed", async () => {
      mockBatched(named(2), () => result(["f0.txt"]));
      const err = await caught(() => make().remove(/./));
      expect(paths(err.removed)).toEqual(["f0.txt"]);
      expect(failedPaths(err)).toEqual(["f1.txt"]);
    });

    it("tries again only the files that failed for a moment", async () => {
      const sent: string[][] = [];
      mockBatched(named(3), (batch) => {
        sent.push(batch);
        if (sent.length > 1) return result(batch);
        return result(
          ["f0.txt"],
          [
            ["f1.txt", "SlowDown"],
            ["f2.txt", "AccessDenied"],
          ],
        );
      });
      const err = await caught(() => make().remove(/./));
      expect(sent).toEqual([named(3), ["f1.txt"]]);
      expect(paths(err.removed)).toEqual(["f0.txt", "f1.txt"]);
      expect(failedPaths(err)).toEqual(["f2.txt"]);
    });

    it("goes on with the next batch when one file keeps failing", async () => {
      mockBatched(named(1001), (batch) =>
        batch[0] === "f0.txt"
          ? result(batch.slice(1), [["f0.txt", "InternalError"]])
          : result(batch),
      );
      const err = await caught(() => make().remove(/./));
      expect(failedPaths(err)).toEqual(["f0.txt"]);
      expect(err.removed.length).toBe(1000);
    }, 15_000);

    it("stops when a whole request keeps failing", async () => {
      let requests = 0;
      mockBatched(named(2500), (batch) =>
        ++requests === 1 ? result(batch) : makeResponse("", 503),
      );
      const err = await caught(() => make().remove(/./));
      expect(requests).toBe(1 + 5);
      expect(err.status).toBe(503);
      expect(err.removed.length).toBe(1000);
      expect(err.failed.length).toBe(1500);
      expect(err.message).toContain("and 1495 more");
    });

    it("adds the files refused before a request that fails", async () => {
      let requests = 0;
      mockBatched(named(1500), (batch) =>
        ++requests === 1
          ? result(batch.slice(1), [["f0.txt", "AccessDenied"]])
          : makeResponse("", 403),
      );
      const err = await caught(() => make().remove(/./));
      expect(requests).toBe(2);
      expect(failedPaths(err)).toEqual(["f0.txt", ...named(1500).slice(1000)]);
      expect(err.removed.length).toBe(999);
    });

    it("wraps a lost connection", async () => {
      mockBatched(named(2), () => {
        throw new TypeError("fetch failed");
      });
      const err = await caught(() => make().remove(/./));
      expect(err).toBeInstanceOf(BucketError);
      expect(err.code).toBe("NETWORK");
      expect(err.cause.message).toContain("fetch failed");
      expect(err.failed[0].error).toBeInstanceOf(BucketError);
      expect(err.failed.length).toBe(2);
    });

    it("keeps the credentials out of a serialized error", async () => {
      mockBatched(named(2), () => result(["f0.txt"]));
      const err = await caught(() => make().remove(/./));
      expect(JSON.stringify(err)).not.toContain("my-secret");
    });
  });
}

// Windows has no such permissions, and root ignores them.
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "FS bucket.remove() throws with both lists",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bucket-remove-"));
    try {
      const bucket = FS(root);
      await bucket.file("a.txt").write("a");
      await bucket.file("locked/b.txt").write("b");
      chmodSync(join(root, "locked"), 0o555);
      const err = await caught(() => bucket.remove(/./));
      expect(paths(err.removed)).toEqual(["a.txt"]);
      expect(failedPaths(err)).toEqual(["locked/b.txt"]);
      expect(await bucket.file("locked/b.txt").exists()).toBe(true);
    } finally {
      chmodSync(join(root, "locked"), 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  },
);
