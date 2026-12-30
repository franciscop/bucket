// The keys of an EC2 machine, whose token may never arrive in a container.
import { S3 } from "../src/index.ts";
import { caught, mockFetch, restoreFetch } from "./helpers.ts";

const saved = { ...process.env };
beforeAll(() => {
  for (const key of Object.keys(process.env))
    if (key.startsWith("AWS_")) delete process.env[key];
});
afterAll(() => Object.assign(process.env, saved));

const ROLES = "/latest/meta-data/iam/security-credentials/";
const keys = {
  AccessKeyId: "id",
  SecretAccessKey: "secret",
  Token: "session",
  Expiration: "2999-01-01T00:00:00Z",
};

/** Never answers, until it is aborted. */
const lost = (init?: RequestInit) =>
  new Promise<Response>((_, reject) =>
    init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
  );

describe("an EC2 machine that does not answer", () => {
  restoreFetch();
  // The limit of each request, without waiting for all of it.
  const { timeout } = AbortSignal;
  let limits: number[] = [];
  beforeEach(() => {
    limits = [];
    AbortSignal.timeout = (ms) => {
      limits.push(ms);
      return timeout.call(AbortSignal, ms / 100);
    };
  });
  afterEach(() => {
    AbortSignal.timeout = timeout;
  });

  it("gets the keys without the token", async () => {
    const paths: string[] = [];
    mockFetch(async (url, init) => {
      const { host, pathname } = new URL(url);
      if (host !== "169.254.169.254") return new Response("hello");
      paths.push(pathname);
      if (pathname === "/latest/api/token") return lost(init);
      return pathname === ROLES ? new Response("app") : Response.json(keys);
    });
    expect(await S3("b").file("a.txt").text()).toBe("hello");
    expect(paths).toEqual(["/latest/api/token", ROLES, ROLES + "app"]);
  });

  it("says what to change when the token is required", async () => {
    mockFetch(async (url, init) =>
      url.endsWith("/api/token")
        ? lost(init)
        : new Response("", { status: 401 }),
    );
    const err = await caught(() => S3("b").file("a.txt").text());
    expect(err).toMatchObject({ code: "UNAUTHORIZED", status: 401 });
    expect(err.message).toContain("hop limit");
  });

  it("stops waiting when it is not an EC2 machine", async () => {
    mockFetch(async (_, init) => lost(init));
    const err = await caught(() => S3("b").file("a.txt").text());
    expect(err.code).toBe("NETWORK");
    expect(err.message).toContain("AWS_ACCESS_KEY_ID");
    expect(limits).toEqual([3000, 3000]);
  });
});
