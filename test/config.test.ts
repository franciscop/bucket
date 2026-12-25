// A bucket that could never work has to fail where it is created.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

// The environment is read on import, so each one runs in its own process. It
// returns the code and message each bucket throws, or "OK".
function create(buckets: string[], env: Record<string, string> = {}) {
  const code = `
    import { S3, R2, GCS, B2, Azure, FS, Memory } from "./src/index.ts";
    globalThis.fetch = () => { throw new Error("No requests expected"); };
    const attempt = (fn) => {
      try { fn(); return "OK"; }
      catch (error) { return (error.code ?? error.name) + ": " + error.message; }
    };
    console.log(JSON.stringify([${buckets.map((b) => `attempt(() => ${b})`)}]));
  `;
  const { stdout, stderr } = spawnSync(
    process.execPath,
    ["--env-file=/dev/null", "-e", code],
    { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, ...env } },
  );
  if (!stdout) throw new Error(stderr);
  const results: string[] = JSON.parse(stdout);
  return buckets.map((bucket, i) => ({ bucket, result: results[i] }));
}

const rejects = (buckets: string[], env?: Record<string, string>) => {
  for (const { bucket, result } of create(buckets, env))
    expect(`${bucket} ${result}`).toStartWith(`${bucket} INVALID_CONFIG: `);
};
const accepts = (buckets: string[], env?: Record<string, string>) => {
  for (const { bucket, result } of create(buckets, env))
    expect(`${bucket} ${result}`).toBe(`${bucket} OK`);
};

const K = `id: "x", secret: "y"`;
const AZ = `account: "a", key: "eA=="`;

describe("creating a bucket", () => {
  it("needs a name", () =>
    rejects([
      `S3("", { ${K} })`,
      `S3({ ${K} })`,
      `S3(null, { ${K} })`,
      `R2("", { ${K}, account: "a" })`,
      `GCS("")`,
      `GCS()`,
      `Azure("", { ${AZ} })`,
      `Azure(undefined, { ${AZ} })`,
      `FS("")`,
      `FS()`,
      `Memory("")`,
      `Memory(null)`,
    ]));

  it("needs a name that is not a path", () =>
    rejects([
      `S3("b/folder", { ${K} })`,
      `S3("my bucket", { ${K} })`,
      `R2("b/folder", { ${K}, account: "a" })`,
      `GCS("gs://b")`,
      `Azure("c?x", { ${AZ} })`,
      `B2("b/folder", { ${K} })`,
    ]));

  it("needs keys on R2 and B2", () =>
    rejects([`R2("b", { account: "a" })`, `B2("b")`, `B2()`]));

  it("needs keys without spaces or line breaks", () => {
    const secret = `secret: "hidden\\n"`;
    const buckets = [
      `S3("b", { id: "x", ${secret} })`,
      `S3("b", { id: " x", secret: "y" })`,
      `S3("b", { ${K}, sessionToken: "a b" })`,
      `R2("b", { id: "x", ${secret}, account: "a" })`,
      `B2("b", { id: "x", ${secret} })`,
    ];
    rejects(buckets);
    for (const { result } of create(buckets))
      expect(result).not.toContain("hidden");
  });

  it("needs an account and a valid key on Azure", () =>
    rejects([
      `Azure("c")`,
      `Azure("c", { account: "a", key: "" })`,
      `Azure("c", { account: "a", key: "not base64" })`,
      `Azure("c", { account: "a.b/c", key: "eA==" })`,
      `Azure("c", { connectionString: "nonsense" })`,
      `Azure("c", { connectionString: "AccountName=a" })`,
      `Azure("c", { connectionString: "BlobEndpoint=https://a.example;SharedAccessSignature=x" })`,
    ]));

  it("needs a valid region and account", () =>
    rejects([
      `S3("b", { ${K}, region: "" })`,
      `S3("b", { ${K}, region: "us east" })`,
      `R2("b", { ${K}, account: "https://a.r2.cloudflarestorage.com" })`,
    ]));

  it("needs full URLs", () => {
    for (const url of ["example.com", "ftp://a.b", "https://", "https://a.b?x"])
      rejects([
        `S3("b", { ${K}, url: "${url}" })`,
        `R2("b", { ${K}, url: "${url}" })`,
        `GCS("b", { url: "${url}" })`,
        `Azure("c", { ${AZ}, url: "${url}" })`,
        ...[
          `S3("b", { ${K}, `,
          `R2("b", { ${K}, account: "a", `,
          `GCS("b", { `,
          `Azure("c", { ${AZ}, `,
          `B2("b", { ${K}, `,
          `FS(".", { `,
          `Memory("m", { `,
        ].map((start) => `${start}publicUrl: "${url}" })`),
      ]);
  });

  it("accepts everything that can work", () =>
    accepts([
      `S3("b")`, // the instance's own credentials
      `S3("My_old.bucket", { ${K} })`,
      `S3("b", { ${K}, url: "http://127.0.0.1:9000/", publicUrl: "" })`,
      `R2("b", { ${K}, account: "a" })`,
      `R2("b", { ${K}, account: "a.eu" })`,
      `R2("b", { ${K}, url: "http://localhost:9000" })`,
      `GCS("b")`, // the metadata server
      `GCS("b", { url: "http://localhost:4443", anonymous: true })`,
      `Azure("$root", { ${AZ} })`,
      `Azure("c", { account: "a" })`, // Managed Identity
      `Azure("c", { ${AZ}, url: "http://127.0.0.1:10000/a" })`,
      `B2("", { ${K} })`, // a key restricted to one bucket
      `FS(".")`,
      `FS("./uploads", { publicUrl: "/uploads" })`,
      `Memory()`,
    ]));
});

describe("creating a bucket from the environment", () => {
  it("needs both keys or none", () => {
    rejects([`S3("b")`], { AWS_ACCESS_KEY_ID: "x" });
    rejects([`S3("b")`], { AWS_SECRET_ACCESS_KEY: "y" });
    rejects([`GCS("b")`], { GCS_CLIENT_EMAIL: "x" });
    rejects([`GCS("b")`], { GCS_PRIVATE_KEY: "y" });
    rejects([`Azure("c")`], { AZURE_KEY: "eA==" });
  });

  it("needs a readable service account file on GCS", () => {
    const dir = mkdtempSync(join(tmpdir(), "bucket-config-"));
    const file = (name: string, text: string) => {
      writeFileSync(join(dir, name), text);
      return { GOOGLE_APPLICATION_CREDENTIALS: join(dir, name) };
    };
    const missing = {
      GOOGLE_APPLICATION_CREDENTIALS: join(dir, "missing.json"),
    };
    try {
      rejects([`GCS("b")`], missing);
      rejects([`GCS("b")`], file("text.json", "nope"));
      rejects([`GCS("b")`], file("null.json", "null"));
      rejects([`GCS("b")`], file("user.json", `{ "refresh_token": "x" }`));
      accepts(
        [`GCS("b")`],
        file("ok.json", `{ "client_email": "x", "private_key": "y" }`),
      );
      accepts([`GCS("b", { anonymous: true })`], missing);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
