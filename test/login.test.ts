// A login is shared, and can take long, so an abort only stops waiting for it.
import { Azure, B2, GCS, S3 } from "../src/index.ts";
import { caught, mockFetch, restoreFetch } from "./helpers.ts";

const AWS = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];
const saved = AWS.map((key) => [key, process.env[key]] as const);
beforeAll(() => AWS.forEach((key) => delete process.env[key]));
afterAll(() => {
  for (const [key, value] of saved)
    if (value !== undefined) process.env[key] = value;
});

const buckets = {
  S3: () => S3("b"),
  GCS: () => GCS("b"),
  Azure: () => Azure("c", { account: "a" }),
  B2: () => B2("b", { id: "x", secret: "y" }),
};

describe("aborting while it logs in", () => {
  restoreFetch();

  for (const [name, make] of Object.entries(buckets))
    it(`rejects at once on ${name}`, async () => {
      mockFetch(() => new Promise(() => {}));
      const bucket = make();
      const signal = AbortSignal.timeout(20);
      const started = Date.now();
      const errors = await Promise.all([
        caught(() => bucket.file("a.txt").text({ signal })),
        caught(() => bucket.file("a.txt").info({ signal })),
        caught(() => bucket.file("a.txt").write("x", { signal })),
        caught(() => bucket.file("a.txt").remove({ signal })),
        caught(() => bucket.list(undefined, { signal })),
      ]);
      expect(errors.map((err) => err?.code)).toEqual(
        Array.from({ length: 5 }, () => "ABORTED"),
      );
      expect(Date.now() - started).toBeLessThan(1000);
    });

  it("keeps the login for the others", async () => {
    let logins = 0;
    mockFetch(async (url) => {
      if (!url.includes("oauth2/token")) return new Response("hello");
      logins++;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return Response.json({
        access_token: "t",
        expires_on: String(Date.now() / 1000 + 3600),
      });
    });
    const file = buckets.Azure().file("a.txt");
    const [aborted, text] = await Promise.all([
      caught(() => file.text({ signal: AbortSignal.timeout(5) })),
      file.text(),
    ]);
    expect(aborted?.code).toBe("ABORTED");
    expect(text).toBe("hello");
    expect(logins).toBe(1);
  });
});

describe("a login that never answers", () => {
  restoreFetch();
  const { setTimeout: wait } = globalThis;
  afterEach(() => {
    globalThis.setTimeout = wait;
  });

  for (const [name, make] of Object.entries(buckets))
    it(`fails on ${name}, and the next call logs in again`, async () => {
      globalThis.setTimeout = ((fn: () => void, ms: number) =>
        wait(fn, ms === 30_000 ? 20 : ms)) as typeof setTimeout;
      let logins = 0;
      mockFetch(() => {
        logins++;
        return new Promise(() => {});
      });
      const file = make().file("a.txt");
      const errors = await Promise.all([
        caught(() => file.text()),
        caught(() => file.info()),
      ]);
      for (const err of errors)
        expect(err).toMatchObject({ code: "NETWORK", provider: name });
      expect(logins).toBe(1);
      await caught(() => file.text());
      expect(logins).toBe(2);
    });
});

describe("Azure Managed Identity", () => {
  restoreFetch();
  const KEYS = ["IDENTITY_ENDPOINT", "IDENTITY_HEADER", "AZURE_CLIENT_ID"];
  const before = KEYS.map((key) => [key, process.env[key]] as const);
  beforeEach(() => KEYS.forEach((key) => delete process.env[key]));
  afterEach(() => {
    for (const [key, value] of before)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });

  const login = async () => {
    const logins: { url: string; headers: Headers }[] = [];
    let used: string | null = null;
    mockFetch(async (url, init) => {
      const headers = new Headers(init?.headers);
      if (url.includes("resource=")) {
        logins.push({ url, headers });
        const expires_on = String(Math.floor(Date.now() / 1000) + 3600);
        return Response.json({ access_token: "secret", expires_on });
      }
      used = headers.get("authorization");
      return new Response("hello");
    });
    const file = buckets.Azure().file("a.txt");
    await file.text();
    await file.text();
    expect(used!).toBe("Bearer secret");
    expect(logins).toHaveLength(1);
    return logins[0];
  };

  it("asks the machine's address", async () => {
    const { url, headers } = await login();
    expect(url).toStartWith("http://169.254.169.254/metadata/identity/");
    expect(headers.get("metadata")).toBe("true");
  });

  it("asks the service of App Service and Container Apps", async () => {
    process.env.IDENTITY_ENDPOINT = "http://localhost:4141/msi/token";
    process.env.IDENTITY_HEADER = "guid";
    const { url, headers } = await login();
    expect(url).toBe(
      "http://localhost:4141/msi/token?api-version=2019-08-01&resource=https://storage.azure.com/",
    );
    expect(headers.get("x-identity-header")).toBe("guid");
  });

  it("asks for the identity in AZURE_CLIENT_ID, on both", async () => {
    process.env.AZURE_CLIENT_ID = "my-id";
    expect((await login()).url).toEndWith("&client_id=my-id");
    process.env.IDENTITY_ENDPOINT = "http://localhost:4141/msi/token";
    process.env.IDENTITY_HEADER = "guid";
    expect((await login()).url).toEndWith("&client_id=my-id");
  });
});

describe("a login that is refused", () => {
  restoreFetch();

  it("gives the reason of the service", async () => {
    mockFetch(async () =>
      Response.json(
        { error: "invalid_request", error_description: "Identity not found" },
        { status: 400 },
      ),
    );
    for (const make of [buckets.GCS, buckets.Azure]) {
      const err = await caught(() => make().file("a.txt").text());
      expect(err.code).toBe("UNAUTHORIZED");
      expect(err.message).toEndWith(
        ": 400 (invalid_request, Identity not found)",
      );
    }
  });

  it("works without a reason, and with one that is not JSON", async () => {
    for (const body of ["", "<html>", "null", '{"error":{"a":1}}']) {
      mockFetch(async () => new Response(body, { status: 403 }));
      const err = await caught(() => buckets.Azure().file("a.txt").text());
      expect(err.code).toBe("UNAUTHORIZED");
      expect(err.message).toEndWith(": 403");
    }
  });

  it("is a BucketError when something else answers", async () => {
    for (const make of [buckets.Azure, buckets.GCS])
      for (const body of ["<html>secret</html>", "{}", "null"]) {
        mockFetch(async () => new Response(body));
        const err = await caught(() => make().file("a").write("x"));
        expect(err).toMatchObject({
          name: "BucketError",
          code: "UNAUTHORIZED",
        });
        expect(err.message).not.toContain("secret");
      }
  });

  it("is not UNAUTHORIZED while Azure updates its service", async () => {
    for (const status of [404, 410]) {
      mockFetch(async () => new Response("", { status }));
      const err = await caught(() => buckets.Azure().file("a.txt").text());
      expect(err).toMatchObject({ code: "UNKNOWN", status });
    }
    mockFetch(async () => new Response("", { status: 404 }));
    const err = await caught(() => buckets.GCS().file("a.txt").text());
    expect(err).toMatchObject({ code: "UNAUTHORIZED", status: 404 });
  });

  it("gives the reason of Backblaze", async () => {
    mockFetch(async () =>
      Response.json({ code: "bad_key", message: "No key" }, { status: 401 }),
    );
    const err = await caught(() => buckets.B2().file("a.txt").text());
    expect(err.message).toBe("B2 authorize error: 401: bad_key, No key");
  });

  it("names the credentials when there is nothing to log in with", async () => {
    mockFetch(() => Promise.reject(new TypeError("fetch failed")));
    for (const [make, option] of [
      [buckets.GCS, "clientEmail"],
      [buckets.Azure, "AZURE_KEY"],
    ] as const) {
      const err = await caught(() => make().file("a.txt").text());
      expect(err.code).toBe("NETWORK");
      expect(err.message).toContain(option);
      expect(err.cause.message).toContain("fetch failed");
    }
  });
});

describe("listing a folder with a space on Azure", () => {
  restoreFetch();

  it("sends it as %20, and a real + apart", async () => {
    const urls: string[] = [];
    mockFetch(async (url) => {
      urls.push(url);
      return new Response("<EnumerationResults/>");
    });
    const bucket = Azure("c", { account: "a", key: "eA==" });
    await bucket.folder("my photos/a+b").list();
    expect(urls[0]).toEndWith("prefix=my%20photos%2Fa%2Bb%2F");
  });
});

describe("the token of an Azure identity", () => {
  restoreFetch();

  it("is replaced a minute before it expires", async () => {
    for (const [seconds, logins] of [
      [50, 2],
      [90, 1],
    ]) {
      let asked = 0;
      mockFetch(async (url) => {
        if (!url.includes("/identity/"))
          return new Response("<EnumerationResults/>");
        asked++;
        const expires_on = String(Date.now() / 1000 + seconds);
        return Response.json({ access_token: "token", expires_on });
      });
      const bucket = Azure("c", { account: "a" });
      await bucket.list();
      await bucket.list();
      expect(asked).toBe(logins);
    }
  });
});
