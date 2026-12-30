// Google can keep only the start of a chunk, and says how much in each reply.
import { GCS, Memory } from "../src/index.ts";
import { caught, mockFetch, restoreFetch, skipWaits } from "./helpers.ts";

skipWaits();

const MB = 1 << 20;
const file = () => GCS("b", { anonymous: true }).file("big.bin");
const content = (size: number) =>
  new Uint8Array(size).map((_, i) => (i >> 16) + i);

/** An upload session that keeps `keep(n, sent)` bytes of the nth request. */
function serve(keep: (n: number, sent: number) => number) {
  const session = { ranges: [] as string[], stored: 0, done: false };
  const bytes = new Uint8Array(32 * MB);
  let cancelled = false;
  mockFetch(async (url, init) => {
    if (url.includes("uploadType=resumable"))
      return new Response("", { headers: { location: "https://up.example" } });
    if (init?.method === "DELETE") {
      cancelled = true;
      return new Response(null, { status: 499 });
    }
    const range = new Headers(init!.headers).get("content-range")!;
    session.ranges.push(range);
    const [, from, total] = /^bytes (\d+|\*)(?:-\d+)?\/(\d+|\*)$/.exec(range)!;
    const body = init!.body as unknown as Uint8Array;
    const kept = keep(session.ranges.length, body.length);
    if (from !== "*") {
      expect(Number(from)).toBe(session.stored);
      bytes.set(body.subarray(0, kept), session.stored);
      session.stored += kept;
    }
    if (session.stored === Number(total)) {
      session.done = true;
      return Response.json({});
    }
    const headers: Record<string, string> = session.stored
      ? { range: `bytes=0-${session.stored - 1}` }
      : {};
    return new Response(null, { status: 308, headers });
  });
  return { session, bytes, isCancelled: () => cancelled };
}

describe("large uploads to GCS", () => {
  restoreFetch();

  it("sends each byte once when everything is kept", async () => {
    const { session } = serve((_, sent) => sent);
    await file().write(content(20 * MB));
    expect(session.done).toBe(true);
    expect(session.ranges).toEqual([
      `bytes 0-${8 * MB - 1}/*`,
      `bytes ${8 * MB}-${16 * MB - 1}/*`,
      `bytes ${16 * MB}-${20 * MB - 1}/${20 * MB}`,
    ]);
  });

  it("sends again what was not kept, in any chunk", async () => {
    const data = content(20 * MB);
    const { session, bytes } = serve((n, sent) =>
      n % 2 ? Math.min(sent, 3 * MB) : sent,
    );
    await file().write(data);
    expect(session.done).toBe(true);
    expect(session.stored).toBe(data.length);
    expect(Buffer.compare(bytes.subarray(0, data.length), data)).toBe(0);
  });

  it("tries again when nothing was kept", async () => {
    const { session } = serve((n, sent) => (n === 1 ? 0 : sent));
    await file().write(content(9 * MB));
    expect(session.done).toBe(true);
    expect(session.ranges[1]).toBe(session.ranges[0]);
  });

  it("asks again when all was kept but it is not done", async () => {
    let last = "";
    let asked = 0;
    mockFetch(async (url, init) => {
      if (url.includes("uploadType=resumable"))
        return new Response("", {
          headers: { location: "https://up.example" },
        });
      last = new Headers(init!.headers).get("content-range")!;
      if (last.startsWith("bytes */")) return Response.json({});
      const end = /-(\d+)/.exec(last)![1];
      asked++;
      return new Response(null, {
        status: 308,
        headers: { range: `bytes=0-${end}` },
      });
    });
    await file().write(content(9 * MB));
    expect(asked).toBe(2);
    expect(last).toBe(`bytes */${9 * MB}`);
  });

  it("fails and cancels when it never finishes, so a move keeps the source", async () => {
    const { session, isCancelled } = serve((n, sent) => (n === 1 ? sent : 0));
    const source = await Memory()
      .file("big.bin")
      .write(content(9 * MB));
    const err = await caught(() => source.moveTo(file()));
    expect(err).toMatchObject({ provider: "GCS", code: "UNKNOWN" });
    expect(err.message).toContain("stopped at");
    expect(session.done).toBe(false);
    expect(isCancelled()).toBe(true);
    expect(await source.exists()).toBe(true);
  }, 15000);

  it("fails when it lost bytes that it had confirmed", async () => {
    let n = 0;
    mockFetch(async (url) =>
      url.includes("uploadType=resumable")
        ? new Response("", { headers: { location: "https://up.example" } })
        : new Response(null, {
            status: 308,
            headers: n++ ? {} : { range: `bytes=0-${8 * MB - 1}` },
          }),
    );
    const err = await caught(() => file().write(content(17 * MB)));
    expect(err.message).toContain("after confirming");
  });
});

describe("small uploads to GCS with metadata", () => {
  restoreFetch();
  const options = { metadata: { name: "ñ" } };

  it("separates the parts with something that nobody can guess", async () => {
    const boundaries = new Set<string>();
    mockFetch(async (_, init) => {
      const type = new Headers(init!.headers).get("content-type")!;
      const boundary = type.split("boundary=")[1];
      const body = new TextDecoder().decode(
        init!.body as Uint8Array<ArrayBuffer>,
      );
      expect(body.split(`--${boundary}`)).toHaveLength(4);
      expect(body).toContain('"ñ"');
      boundaries.add(boundary);
      return Response.json({});
    });
    await file().write("a", options);
    await file().write("a", options);
    expect(boundaries.size).toBe(2);
    for (const boundary of boundaries)
      expect(boundary).toMatch(/^upload_[0-9a-f-]{36}$/);
  });

  it("refuses a type with line breaks, of any size", async () => {
    let sent = 0;
    mockFetch(async () => (sent++, Response.json({})));
    const type = "image/png\r\nX-Other: 1";
    for (const body of ["a", new Uint8Array(9 * MB)])
      for (const more of [{}, options]) {
        const err = await caught(() => file().write(body, { type, ...more }));
        expect(err.code).toBe("INVALID_CONTENT");
      }
    expect(sent).toBe(0);
  });
});
