// A failed request has to say which file it was about, and why.
import { Azure, B2, GCS, S3 } from "../src/index.ts";
import { caught, mockFetch, restoreFetch } from "./helpers.ts";

const keys = { id: "x", secret: "TOPSECRET" };
const buckets = {
  S3: () => S3("b", { ...keys, url: "https://s3.example" }),
  GCS: () => GCS("b", { anonymous: true }),
  Azure: () => Azure("c", { account: "a", key: "eA==", url: "" }),
  B2: () => B2("b", keys),
};
const bodies = {
  S3: `<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Not &amp; allowed</Message><StringToSign>PRIVATE</StringToSign></Error>`,
  GCS: `{"error":{"code":403,"message":"Not & allowed","errors":[{"reason":"AccessDenied"}]}}`,
  Azure: `\ufeff<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Not &amp; allowed\nRequestId:PRIVATE</Message><AuthenticationErrorDetail>PRIVATE</AuthenticationErrorDetail></Error>`,
  B2: `{"code":"AccessDenied","message":"Not & allowed","status":403}`,
};

function reply(body: string | null, status = 403) {
  mockFetch(async (url) => {
    if (url.includes("b2_authorize_account"))
      return Response.json({
        authorizationToken: "t",
        apiUrl: "https://api.example",
        downloadUrl: "https://dl.example",
        allowed: { bucketId: "id", bucketName: "b" },
      });
    return new Response(body, { status });
  });
}

for (const name of Object.keys(buckets) as (keyof typeof buckets)[])
  describe(`the reason of an error on ${name}`, () => {
    restoreFetch();

    it("has the file, and the code and message of the provider", async () => {
      reply(bodies[name]);
      const file = buckets[name]().folder("docs").file("a b.txt");
      for (const run of [
        () => file.text(),
        () => file.write("x"),
        () => file.remove(),
        () => file.write(new Uint8Array(9 * 1024 * 1024)),
      ]) {
        const err = await caught(run);
        expect(err).toMatchObject({ code: "FORBIDDEN", status: 403 });
        expect(err.message).toMatch(
          /error: 403 for "docs\/a b.txt": AccessDenied, Not & allowed$/,
        );
      }
      const err = await caught(() => buckets[name]().list());
      expect(err.message).toBe(
        `${name} list error: 403: AccessDenied, Not & allowed`,
      );
    });

    it("works with an empty answer, or one from a proxy", async () => {
      for (const body of [null, "", "<html>Forbidden</html>", "null", "[]"]) {
        reply(body);
        const err = await caught(() => buckets[name]().file("a.txt").text());
        expect(err.message).toBe(`${name} GET error: 403 for "a.txt"`);
      }
    });
  });

describe("credentials from an AWS role", () => {
  restoreFetch();
  const uri = "AWS_CONTAINER_CREDENTIALS_FULL_URI";
  const { env } = process;
  const saved = { ...env };
  beforeEach(() => {
    for (const key of Object.keys(env))
      if (key.startsWith("AWS_")) delete env[key];
  });
  afterEach(() => {
    delete env[uri];
    Object.assign(env, saved);
  });

  it("does not leak a malformed answer", async () => {
    env[uri] = "http://localhost/creds";
    for (const body of ["SECRET-KEY", `{"SecretAccessKey":"SECRET-KEY"}`]) {
      mockFetch(async () => new Response(body));
      const err = await caught(() => S3("b").list());
      expect(err).toMatchObject({ provider: "S3", code: "UNAUTHORIZED" });
      expect(err.cause).toBeUndefined();
      expect(err.message).not.toContain("SECRET-KEY");
    }
  });

  it("names the variables when there are none", async () => {
    mockFetch(async () => {
      throw new TypeError("fetch failed");
    });
    const err = await caught(() => S3("b").list());
    expect(err).toMatchObject({ provider: "S3", code: "NETWORK" });
    expect(err.message).toContain("AWS_ACCESS_KEY_ID");
  });
});
