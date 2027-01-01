import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

const ENV = {
  AWS_ACCESS_KEY_ID: "env-id",
  AWS_SECRET_ACCESS_KEY: "env-secret",
  AWS_SESSION_TOKEN: "env-token",
  AWS_REGION: "env-region",
  AWS_ENDPOINT_URL: "https://env.example",
  R2_ACCESS_KEY_ID: "env-id",
  R2_SECRET_ACCESS_KEY: "env-secret",
  R2_SESSION_TOKEN: "env-token",
  R2_REGION: "env-region",
  R2_URL: "https://env.example",
  B2_APPLICATION_KEY_ID: "env-id",
  B2_APPLICATION_KEY: "env-secret",
  AZURE_ACCOUNT: "envaccount",
  AZURE_KEY: "ZW52",
};

// Each case runs in its own process, with only its own environment. It
// prints the first request that the bucket sends, or the code it throws.
function request(bucket: string, env: Record<string, string> = ENV) {
  const code = `
    import { S3, R2, B2, Azure } from "./src/index.ts";
    globalThis.fetch = async (url, init) => {
      const auth = Object.fromEntries(new Headers(init?.headers));
      console.log(JSON.stringify({
        url: String(url),
        auth: auth.authorization ?? "",
        token: auth["x-amz-security-token"] ?? null,
      }));
      process.exit(0);
    };
    try {
      await ${bucket}.list();
    } catch (error) {
      console.log(JSON.stringify({ code: error.code ?? String(error) }));
    }
  `;
  const { stdout, stderr } = spawnSync(
    process.execPath,
    ["--env-file=/dev/null", "-e", code],
    { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, ...env } },
  );
  if (!stdout) throw new Error(stderr);
  return JSON.parse(stdout);
}

for (const name of ["S3", "R2"]) {
  describe(`${name} keys and the environment`, () => {
    it("reads all of them when none are passed", () => {
      const sent = request(`${name}("b")`);
      expect(sent.auth).toContain("Credential=env-id/");
      expect(sent.token).toBe("env-token");
    });

    it("still reads them when only other options are passed", () => {
      const sent = request(`${name}("b", { region: "my-region" })`);
      expect(sent.auth).toContain("Credential=env-id/");
      expect(sent.auth).toContain("/my-region/");
      expect(sent.token).toBe("env-token");
    });

    it("does not add the token to the keys passed", () => {
      const sent = request(`${name}("b", { id: "my-id", secret: "s" })`);
      expect(sent.auth).toContain("Credential=my-id/");
      expect(sent.token).toBe(null);
    });

    it("does not add the token even if the id is the same", () => {
      const sent = request(`${name}("b", { id: "env-id", secret: "s" })`);
      expect(sent.token).toBe(null);
    });

    it("sends the token passed", () => {
      const sent = request(
        `${name}("b", { id: "my-id", secret: "s", sessionToken: "mine" })`,
      );
      expect(sent.token).toBe("mine");
    });

    it("still reads the region and url when keys are passed", () => {
      const sent = request(`${name}("b", { id: "my-id", secret: "s" })`);
      expect(sent.auth).toContain("/env-region/");
      expect(sent.url).toStartWith("https://env.example/b");
    });
  });
}

describe("incomplete keys", () => {
  for (const bucket of [
    `S3("b", { id: "my-id" })`,
    `S3("b", { secret: "s" })`,
    `S3("b", { sessionToken: "mine" })`,
    `S3("b", { id: "my-id", secret: "" })`,
    `R2("b", { id: "my-id" })`,
    `B2("b", { id: "my-id" })`,
    `B2("b", { secret: "s" })`,
    `Azure("c", { key: "bWluZQ==" })`,
  ])
    it(`throws for ${bucket}`, () => {
      expect(request(bucket)).toEqual({ code: "INVALID_CONFIG" });
    });
});

describe("B2 keys and the environment", () => {
  const basic = (keys: string) => "Basic " + btoa(keys);

  it("reads both when none are passed", () => {
    expect(request(`B2("b")`).auth).toBe(basic("env-id:env-secret"));
  });

  it("uses the ones passed", () => {
    const sent = request(`B2("b", { id: "my-id", secret: "s" })`);
    expect(sent.auth).toBe(basic("my-id:s"));
  });
});

describe("Azure keys and the environment", () => {
  const CS = {
    AZURE_CONNECTION_STRING:
      "AccountName=envaccount;AccountKey=ZW52;BlobEndpoint=https://env.example/envaccount",
  };

  it("reads the account and key when none are passed", () => {
    expect(request(`Azure("c")`).auth).toStartWith("SharedKey envaccount:");
  });

  it("uses Managed Identity for an account without a key", () => {
    const sent = request(`Azure("c", { account: "envaccount" })`);
    expect(sent.url).toStartWith("http://169.254.169.254/metadata/identity");
  });

  it("reads the connection string when none are passed", () => {
    const sent = request(`Azure("c")`, CS);
    expect(sent.url).toStartWith("https://env.example/envaccount/c");
  });

  it("ignores the connection string when an account is passed", () => {
    const sent = request(
      `Azure("c", { account: "mine", key: "bWluZQ==" })`,
      CS,
    );
    expect(sent.url).toStartWith("https://mine.blob.core.windows.net/c");
    expect(sent.auth).toStartWith("SharedKey mine:");
  });

  it("ignores the account and key when a connection string is passed", () => {
    const sent = request(
      `Azure("c", { connectionString: "AccountName=mine;AccountKey=bWluZQ==" })`,
    );
    expect(sent.auth).toStartWith("SharedKey mine:");
  });
});

describe("the names that the tools of each provider use", () => {
  const KEYS = { AWS_ACCESS_KEY_ID: "env-id", AWS_SECRET_ACCESS_KEY: "s" };

  it("reads the region of the AWS CLI", () => {
    const sent = request(`S3("b")`, {
      ...KEYS,
      AWS_DEFAULT_REGION: "eu-west-1",
    });
    expect(sent.auth).toContain("/eu-west-1/");
  });

  it("prefers AWS_REGION", () => {
    const sent = request(`S3("b")`, {
      ...KEYS,
      AWS_REGION: "eu-west-2",
      AWS_DEFAULT_REGION: "eu-west-1",
    });
    expect(sent.auth).toContain("/eu-west-2/");
  });

  it("reads the account and key of the Azure CLI", () => {
    const sent = request(`Azure("c")`, {
      AZURE_STORAGE_ACCOUNT: "cliaccount",
      AZURE_STORAGE_KEY: "ZW52",
    });
    expect(sent.auth).toStartWith("SharedKey cliaccount:");
  });

  it("reads the connection string of the Azure CLI", () => {
    const sent = request(`Azure("c")`, {
      AZURE_STORAGE_CONNECTION_STRING:
        "AccountName=cliaccount;AccountKey=ZW52;BlobEndpoint=https://env.example/cliaccount",
    });
    expect(sent.url).toStartWith("https://env.example/cliaccount/c");
  });

  it("prefers the shorter Azure names", () => {
    const sent = request(`Azure("c")`, {
      AZURE_ACCOUNT: "envaccount",
      AZURE_KEY: "ZW52",
      AZURE_STORAGE_ACCOUNT: "cliaccount",
      AZURE_STORAGE_KEY: "ZW52",
    });
    expect(sent.auth).toStartWith("SharedKey envaccount:");
  });
});
