// A bulk delete() on B2 uses its S3-compatible API, which deletes in batches,
// and its own API for whatever the batches could not delete.
import { B2, GCS } from "../src/index.ts";
import {
  b2Login,
  caught,
  makeResponse,
  mockFetch,
  restoreFetch,
  skipWaits,
} from "./helpers.ts";

skipWaits();

const json = (data: unknown, status = 200) =>
  makeResponse(JSON.stringify(data), status);
const named = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.txt`);
const confirm = (keys: string[]) =>
  makeResponse(
    `<DeleteResult>${keys.map((k) => `<Deleted><Key>${k}</Key></Deleted>`).join("")}</DeleteResult>`,
  );

interface Answers {
  s3ApiUrl?: string;
  batch?: (keys: string[], n: number) => Response;
  hide?: (name: string, n: number) => Response | Promise<Response>;
}

/** Lists `names`, recording the batches and the files hidden one by one. */
function mockB2(names: string[], answers: Answers = {}) {
  const {
    s3ApiUrl = "https://s3.eu-central-003.backblazeb2.com",
    batch = confirm,
    hide = () => json({}),
  } = answers;
  const batches: string[][] = [];
  const hidden: string[] = [];
  const requests: { url: string; headers: Headers }[] = [];
  mockFetch(async (url, init) => {
    if (url.includes("b2_authorize_account"))
      return json(b2Login({ s3ApiUrl: s3ApiUrl || undefined }));
    if (url.includes("b2_list_file_names"))
      return json({ files: names.map((fileName) => ({ fileName })) });
    if (url.includes("b2_hide_file")) {
      const { fileName } = JSON.parse(String(init?.body));
      hidden.push(fileName);
      return hide(fileName, hidden.length);
    }
    requests.push({ url, headers: new Headers(init?.headers) });
    const keys = [...String(init?.body).matchAll(/<Key>(.*?)<\/Key>/g)];
    batches.push(keys.map((m) => m[1]));
    return batch(batches.at(-1)!, batches.length);
  });
  return { batches, hidden, requests };
}

const make = () => B2("b", { id: "my-id", secret: "my-secret" });

describe("B2 bucket.delete() in batches", () => {
  restoreFetch();

  it("sends up to 1000 files per request, with the same keys", async () => {
    const { batches, hidden, requests } = mockB2(named(2500));
    expect((await make().delete(/./)).length).toBe(2500);
    expect(batches.map((b) => b.length)).toEqual([1000, 1000, 500]);
    expect(hidden).toEqual([]);
    const { url, headers } = requests[0];
    expect(url).toBe("https://s3.eu-central-003.backblazeb2.com/b?delete=");
    const auth = headers.get("authorization")!;
    expect(auth).toContain("Credential=my-id/");
    expect(auth).toContain("/eu-central-003/s3/aws4_request");
  });

  it("goes one by one when the key is refused, asking once", async () => {
    const { batches, hidden } = mockB2(named(1500), {
      batch: () => makeResponse("", 403),
    });
    expect((await make().delete(/./)).length).toBe(1500);
    expect(batches.length).toBe(1);
    expect(hidden.length).toBe(1500);
  });

  it("goes one by one for only the batch that failed", async () => {
    const { batches, hidden } = mockB2(named(2500), {
      batch: (keys) =>
        keys[0] === "f0.txt" ? makeResponse("", 503) : confirm(keys),
    });
    await make().delete(/./);
    expect(batches.length).toBe(5 + 2);
    expect(hidden.length).toBe(1000);
  });

  it("tries a batch again before going one by one", async () => {
    const { batches, hidden } = mockB2(named(1000), {
      batch: (keys, n) => (n === 1 ? makeResponse("", 503) : confirm(keys)),
    });
    expect((await make().delete(/./)).length).toBe(1000);
    expect(batches.length).toBe(2);
    expect(hidden).toEqual([]);
  });

  it("goes one by one for the files a batch did not delete", async () => {
    const { hidden } = mockB2(named(4), {
      batch: () => confirm(["f0.txt", "f3.txt"]),
      hide: (name) => json({}, name === "f1.txt" ? 403 : 200),
    });
    const err = await caught(() => make().delete(/./));
    expect(hidden).toEqual(["f1.txt", "f2.txt"]);
    expect(err.failed.map((f: any) => f.file.path)).toEqual(["f1.txt"]);
    expect(err.failed[0].error.code).toBe("FORBIDDEN");
  });

  it("goes one by one without an S3 address", async () => {
    const { batches, hidden } = mockB2(named(3), { s3ApiUrl: "" });
    await make().delete(/./);
    expect(batches).toEqual([]);
    expect(hidden.length).toBe(3);
  });

  it("does not go one by one after an abort", async () => {
    const controller = new AbortController();
    const { hidden } = mockB2(named(3), {
      batch: () => {
        controller.abort();
        return makeResponse("", 503);
      },
    });
    const { signal } = controller;
    const err = await caught(() => make().delete(/./, { signal }));
    expect(err?.code).toBe("ABORTED");
    expect(hidden).toEqual([]);
  });
});

describe("B2 file.delete()", () => {
  restoreFetch();

  it("is FORBIDDEN for a key without the permission", async () => {
    mockB2([], { hide: () => json({ code: "unauthorized" }, 401) });
    const err = await caught(() => make().file("a.txt").delete());
    expect(err).toMatchObject({ code: "FORBIDDEN", status: 401 });
  });

  for (const code of ["already_hidden", "no_such_file", "not_found"])
    it(`counts ${code} as deleted`, async () => {
      const { hidden } = mockB2([], { hide: () => json({ code }, 400) });
      await make().file("a.txt").delete();
      expect(hidden.length).toBe(1);
    });

  it("retries while B2 is busy or the connection drops", async () => {
    const { hidden } = mockB2([], {
      hide: (_, n) => {
        if (n === 1) return json({ code: "service_unavailable" }, 503);
        if (n === 2) throw new TypeError("fetch failed");
        return json({ code: "already_hidden" }, 400);
      },
    });
    await make().file("a.txt").delete();
    expect(hidden.length).toBe(3);
  });

  it("does not retry a refusal", async () => {
    const { hidden } = mockB2([], { hide: () => json({}, 403) });
    const err = await caught(() => make().file("a.txt").delete());
    expect(err?.status).toBe(403);
    expect(hidden.length).toBe(1);
  });
});

describe("deleting one by one", () => {
  restoreFetch();

  it("runs at most 50 requests at once", async () => {
    let active = 0;
    let most = 0;
    let deleted = 0;
    mockFetch(async (_, init) => {
      if (init?.method !== "DELETE")
        return json({ items: named(180).map((name) => ({ name })) });
      most = Math.max(most, ++active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      deleted++;
      return json({});
    });
    await GCS("b", { anonymous: true }).delete(/./);
    expect(most).toBe(50);
    expect(deleted).toBe(180);
  });
});
