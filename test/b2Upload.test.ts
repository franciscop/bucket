// B2 answers 503 on an upload to ask for another upload URL, as a normal part
// of how it works.
import { B2 } from "../src/index.ts";
import { caught, makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

const json = (data: unknown) => makeResponse(JSON.stringify(data));

/** Answers each upload with `answer(n)`, or with success when it is null. */
function mockUploads(answer: (n: number) => Response | Error | null) {
  const urls: string[] = [];
  const calls: string[] = [];
  let issued = 0;
  mockFetch(async (url) => {
    if (url.includes("b2_authorize_account"))
      return json({
        accountId: "a",
        authorizationToken: "t",
        apiUrl: "https://api.example",
        downloadUrl: "https://dl.example",
        allowed: { bucketId: "id", bucketName: "b" },
      });
    if (/b2_get_upload_(part_)?url/.test(url))
      return json({
        uploadUrl: `https://up.example/${++issued}`,
        authorizationToken: "u",
      });
    if (url.startsWith("https://up.example")) {
      urls.push(url);
      const result = answer(urls.length);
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
