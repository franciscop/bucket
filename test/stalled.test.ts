// A service that stops answering, or that cannot log anyone in for a moment.
import { Azure, B2, GCS, Memory, S3 } from "../src/index.ts";
import {
  b2Login,
  caught,
  makeResponse,
  mockFetch,
  restoreFetch,
} from "./helpers.ts";

const keys = { id: "x", secret: "y" };
const url = "https://service.example";

describe("a service that stops answering during a large upload", () => {
  restoreFetch();
  const { timeout } = AbortSignal;
  afterEach(() => {
    AbortSignal.timeout = timeout;
  });

  const buckets = {
    S3: () => S3("b", { ...keys, url }),
    GCS: () => GCS("b", { anonymous: true, url }),
    B2: () => B2("b", keys),
  };
  for (const [name, make] of Object.entries(buckets))
    it(`does not hold an abort forever on ${name}`, async () => {
      const limits: number[] = [];
      AbortSignal.timeout = (ms) => {
        limits.push(ms);
        return timeout(20);
      };
      const sent: string[] = [];
      const controller = new AbortController();
      mockFetch(async (url, init) => {
        sent.push(`${init?.method} ${url}`);
        if (url.includes("b2_authorize")) return Response.json(b2Login());
        if (/start_large|uploads=|uploadType=/.test(url))
          return makeResponse(
            url.includes("b2") ? '{"fileId":"f"}' : "<UploadId>u</UploadId>",
            200,
            { location: "https://service.example/session" },
          );
        setTimeout(() => controller.abort(), 5);
        return new Promise((_, reject) => {
          const { signal } = init!;
          const fail = () => reject(signal!.reason);
          if (signal!.aborted) fail();
          signal!.addEventListener("abort", fail);
        });
      });
      const { signal } = controller;
      const body = new Uint8Array(9 * 1024 * 1024);
      const err = await caught(() =>
        make().file("a.bin").write(body, { signal }),
      );
      expect(err.code).toBe("ABORTED");
      expect(limits).toEqual([10_000]);
      expect(sent.at(-1)).toMatch(/^DELETE|b2_cancel_large_file/);
    });
});

describe("a login that fails", () => {
  restoreFetch();
  const vars = {
    AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1/keys",
    AWS_ACCESS_KEY_ID: undefined,
    AWS_SECRET_ACCESS_KEY: undefined,
    GCS_CLIENT_EMAIL: undefined,
    GCS_PRIVATE_KEY: undefined,
    GOOGLE_APPLICATION_CREDENTIALS: undefined,
  };
  const before = { ...process.env };
  const set = (values: Record<string, string | undefined>) => {
    for (const key of Object.keys(vars))
      if (values[key] === undefined) delete process.env[key];
      else process.env[key] = values[key];
  };
  beforeEach(() => set(vars));
  afterEach(() => set(before));

  it("is UNAUTHORIZED only when it is refused", async () => {
    for (const [status, code] of [
      [503, "UNKNOWN"],
      [429, "UNKNOWN"],
      [400, "UNAUTHORIZED"],
      [403, "UNAUTHORIZED"],
    ] as const) {
      mockFetch(async () => makeResponse("", status));
      for (const bucket of [
        S3("b"),
        GCS("b", { url }),
        Azure("c", { account: "a" }),
      ]) {
        const err = await caught(() => bucket.file("a.txt").text());
        expect(err).toMatchObject({ code, status });
      }
    }
  });
});

describe("the internal methods", () => {
  it("are not on a file or a bucket under a common name", () => {
    const bucket = Memory();
    for (const target of [bucket, bucket.file("a.txt")])
      for (const name of ["put", "copy", "move", "delete", "removeAll"])
        expect(name in target).toBe(false);
  });
});
