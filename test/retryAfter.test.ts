// A service that is overloaded can say when to try again.
import { B2, S3 } from "../src/index.ts";
import {
  b2Login,
  caught,
  makeResponse,
  mockFetch,
  restoreFetch,
} from "./helpers.ts";

const s3 = () => S3("b", { id: "x", secret: "y", url: "https://s3.example" });
const busy = (after?: string) =>
  makeResponse("", 503, after === undefined ? {} : { "retry-after": after });

describe("Retry-After", () => {
  restoreFetch();
  const { setTimeout } = globalThis;
  let waits: number[] = [];
  beforeEach(() => {
    waits = [];
    // Notes each wait without waiting.
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      // The limit of a login, which is not a wait.
      if (ms === 30_000) return setTimeout(fn, ms);
      waits.push(ms);
      return setTimeout(fn, 0);
    }) as typeof globalThis.setTimeout;
  });
  afterEach(() => {
    globalThis.setTimeout = setTimeout;
  });

  /** The first wait after a 503 that asks for `after`. */
  const waitFor = async (after?: string) => {
    waits = [];
    let calls = 0;
    mockFetch(async () => (calls++ ? makeResponse("ok") : busy(after)));
    expect(await s3().file("a.txt").text()).toBe("ok");
    expect(waits).toHaveLength(1);
    return waits[0];
  };
  const between = (ms: number, min: number, max: number) => {
    expect(ms).toBeGreaterThanOrEqual(min);
    expect(ms).toBeLessThanOrEqual(max);
  };

  it("is waited for, in seconds or as a date", async () => {
    between(await waitFor("3"), 3000, 3400);
    const date = new Date(Date.now() + 5000).toUTCString();
    between(await waitFor(date), 3000, 5400);
  });

  it("is limited to 10 seconds", async () => {
    between(await waitFor("3600"), 10_000, 10_400);
  });

  it("keeps the short wait without a valid one", async () => {
    const past = new Date(Date.now() - 5000).toUTCString();
    for (const after of [undefined, "0", "", "soon", "-5", past])
      between(await waitFor(after), 0, 400);
  });

  it("adds to a wait that doubles each time", async () => {
    mockFetch(async () => busy());
    await caught(() => s3().file("a.txt").delete());
    expect(waits).toHaveLength(2);
    for (const [i, wait] of waits.entries())
      between(wait, 100 * 2 ** i, 300 * 2 ** i + 1);
  });

  it("only counts for the answer that had it", async () => {
    let calls = 0;
    mockFetch(async () => {
      if (++calls === 1) return busy("5");
      if (calls === 2) throw new TypeError("fetch failed");
      return makeResponse("ok");
    });
    await s3().file("a.txt").text();
    between(waits[0], 5000, 5400);
    between(waits[1], 0, 700);
  });

  it("is waited for at the end of a large S3 upload", async () => {
    let calls = 0;
    mockFetch(async (url, init) => {
      if (url.includes("uploads"))
        return makeResponse("<R><UploadId>u</UploadId></R>");
      if (init?.method === "POST" && !calls++) return busy("4");
      return makeResponse("<R/>");
    });
    await s3()
      .file("a.bin")
      .write(new Uint8Array(9 << 20));
    between(waits[0], 4000, 4400);
  });

  it("is waited for when uploading to Backblaze", async () => {
    let calls = 0;
    mockFetch(async (url) => {
      if (url.includes("b2_authorize_account")) return Response.json(b2Login());
      if (url.includes("b2_get_upload_url"))
        return Response.json({
          uploadUrl: "https://up.example",
          authorizationToken: "u",
        });
      return calls++ ? Response.json({}) : busy("2");
    });
    await B2("b", { id: "x", secret: "y" }).file("a.txt").write("x");
    between(waits[0], 2000, 2400);
  });

  it("can be aborted while it waits", async () => {
    globalThis.setTimeout = setTimeout;
    mockFetch(async () => busy("9"));
    const started = Date.now();
    const signal = AbortSignal.timeout(50);
    const err = await caught(() => s3().file("a.txt").text({ signal }));
    expect(err.code).toBe("ABORTED");
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
