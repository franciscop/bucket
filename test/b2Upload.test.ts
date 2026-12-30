// B2 answers 503 on an upload to ask for another upload URL, as a normal part
// of how it works.
import { B2 } from "../src/index.ts";
import {
  b2Login,
  caught,
  makeResponse,
  mockFetch,
  restoreFetch,
  skipWaits,
} from "./helpers.ts";

skipWaits();

const json = (data: unknown) => makeResponse(JSON.stringify(data));

/** Answers each upload with `answer(n)`, or with success when it is null. */
function mockUploads(answer: (n: number) => Response | Error | null) {
  const urls: string[] = [];
  const calls: string[] = [];
  let issued = 0;
  mockFetch(async (url) => {
    if (url.includes("b2_authorize_account")) return json(b2Login());
    if (/b2_get_upload_(part_)?url/.test(url))
      return json({
        uploadUrl: `https://up.example/${++issued}`,
        authorizationToken: "u",
      });
    if (url.startsWith("https://up.example")) {
      urls.push(url);
      const n = urls.length;
      // So that the ones at once overlap.
      await new Promise((done) => setTimeout(done, 20));
      const result = answer(n);
      if (result instanceof Error) throw result;
      return result ?? json({ fileId: "f" });
    }
    calls.push(url.match(/b2_\w+/)![0]);
    return json({ fileId: "f" });
  });
  return { urls, calls };
}

const file = () => B2("b", { id: "x", secret: "y" }).file("a.txt");
const large = () => new Uint8Array(9 << 20);

describe("B2 upload retries", () => {
  restoreFetch();

  for (const [reason, failure] of [
    ["a 503", () => makeResponse("", 503)],
    ["a 408", () => makeResponse("", 408)],
    ["a 429", () => makeResponse("", 429)],
    ["a lost connection", () => new TypeError("fetch failed")],
  ] as const)
    it(`asks for another URL after ${reason}`, async () => {
      const { urls } = mockUploads((n) => (n === 1 ? failure() : null));
      await file().write("hello");
      expect(urls).toEqual(["https://up.example/1", "https://up.example/2"]);
    });

  it("sends only the failed part of a large file again", async () => {
    const { urls, calls } = mockUploads((n) =>
      n === 1 ? makeResponse("", 503) : null,
    );
    await file().write(large());
    expect(urls.length).toBe(3); // two parts, one of them twice
    expect(calls).toEqual(["b2_start_large_file", "b2_finish_large_file"]);
  });

  it("gives up after 5 attempts, cancelling a large file", async () => {
    const { urls, calls } = mockUploads(() => makeResponse("", 503));
    expect((await caught(() => file().write(large())))?.status).toBe(503);
    expect(urls.length).toBe(5);
    expect(calls).toEqual(["b2_start_large_file", "b2_cancel_large_file"]);
  }, 15000);

  it("cancels a large file when aborted while waiting for data", async () => {
    const { calls } = mockUploads(() => null);
    const controller = new AbortController();
    const { signal } = controller;
    const writer = file().writable({ signal }).getWriter();
    await writer.write(large());
    controller.abort();
    expect((await caught(() => writer.closed))?.code).toBe("ABORTED");
    expect(calls).toEqual(["b2_start_large_file", "b2_cancel_large_file"]);
  });

  it("does not repeat an upload that B2 refused", async () => {
    for (const status of [400, 401, 403]) {
      const { urls } = mockUploads(() => makeResponse("", status));
      expect((await caught(() => file().write("x")))?.status).toBe(status);
      expect(urls.length).toBe(1);
    }
  });

  it("stops when aborted between attempts", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const { urls } = mockUploads(() => {
      controller.abort();
      return makeResponse("", 503);
    });
    const err = await caught(() => file().write("x", { signal }));
    expect(err?.code).toBe("ABORTED");
    expect(urls.length).toBe(1);
  });
});

describe("B2 upload URLs", () => {
  restoreFetch();
  const numbers = (urls: string[]) => urls.map((url) => url.split("/").pop());

  it("are used again, also by the folders and the parts of a file", async () => {
    const { urls } = mockUploads(() => null);
    const bucket = B2("b", { id: "x", secret: "y" });
    await bucket.file("a.txt").write("x");
    await bucket.folder("f").create("x");
    await bucket.file("large").write(large());
    expect(numbers(urls)).toEqual(["1", "1", "2", "2"]);
  });

  it("are not shared by two uploads at once", async () => {
    const { urls } = mockUploads(() => null);
    const bucket = B2("b", { id: "x", secret: "y" });
    const write = () => bucket.file("a.txt").write("x");
    await Promise.all([write(), write()]);
    expect(numbers(urls).sort()).toEqual(["1", "2"]);
    await Promise.all([write(), write()]);
    expect(numbers(urls).sort()).toEqual(["1", "1", "2", "2"]);
  });

  it("are all replaced once an old one is refused", async () => {
    const { urls } = mockUploads((n) =>
      n === 9 ? makeResponse("", 401) : null,
    );
    const bucket = B2("b", { id: "x", secret: "y" });
    const write = () => bucket.file("a.txt").write("x");
    await Promise.all(Array.from({ length: 8 }, write));
    await write();
    await write();
    expect(numbers(urls).slice(9)).toEqual(["9", "9"]);
  });
});

describe("B2 copies", () => {
  restoreFetch();

  const serve = (size: number, copy = () => json({})) => {
    const bodies: unknown[] = [];
    const others: string[] = [];
    mockFetch(async (url, init) => {
      if (url.includes("b2_authorize_account")) return json(b2Login());
      if (url.includes("b2_copy_file")) {
        bodies.push(JSON.parse(String(init!.body)));
        return copy();
      }
      if (init?.method === "HEAD")
        return makeResponse(null, 200, {
          "content-length": String(size),
          "x-bz-file-id": "4_z",
        });
      others.push(url);
      return url.includes("b2_get_upload_url")
        ? json({ uploadUrl: "https://up.example", authorizationToken: "u" })
        : json({});
    });
    return { bodies, others };
  };

  it("are made by B2, keeping everything", async () => {
    const { bodies, others } = serve(5);
    expect((await file().copyTo("b.txt")).path).toBe("b.txt");
    expect(bodies).toEqual([
      { sourceFileId: "4_z", fileName: "b.txt", metadataDirective: "COPY" },
    ]);
    expect(others).toEqual([]);
  });

  it("go through here over 1 GB", async () => {
    const { bodies, others } = serve(1e9 + 1);
    await file().copyTo("b.txt");
    expect(bodies).toEqual([]);
    expect(others.length).toBe(3); // download, upload URL and upload
  });

  it("keep the source when a move fails", async () => {
    const { others } = serve(5, () => makeResponse("{}", 403));
    const err = await caught(() => file().moveTo("b.txt"));
    expect(err?.code).toBe("FORBIDDEN");
    expect(others).toEqual([]);
  });
});
