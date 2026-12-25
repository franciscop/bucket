// The metadata server hands out cached tokens, which can be about to expire.
import GCS from "../src/gcs/index.ts";

const KEYS = [
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GCS_CLIENT_EMAIL",
  "GCS_PRIVATE_KEY",
];
const { fetch } = globalThis;
const { now } = Date;
const saved = KEYS.map((key) => [key, process.env[key]] as const);

beforeEach(() => KEYS.forEach((key) => delete process.env[key]));
afterEach(() => {
  globalThis.fetch = fetch;
  Date.now = now;
  for (const [key, value] of saved)
    if (value !== undefined) process.env[key] = value;
});

describe("GCS metadata server tokens", () => {
  it("replaces a token before it expires, and reuses it until then", async () => {
    let time = now();
    Date.now = () => time;
    let logins = 0;
    const used: (string | null)[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("metadata.google.internal"))
        return Response.json({
          access_token: `token${++logins}`,
          expires_in: 300,
        });
      used.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ name: "a.txt", size: "1", updated: "2026-01-01" });
    }) as typeof globalThis.fetch;

    const file = GCS("b", { url: "https://storage.googleapis.com" }).file(
      "a.txt",
    );
    for (const seconds of [0, 200, 60]) {
      time += seconds * 1000;
      await file.info();
    }
    expect(used).toEqual(["Bearer token1", "Bearer token1", "Bearer token2"]);
  });
});
