// The two ways in which EKS gives a role to a pod.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { S3 } from "../src/index.ts";
import { caught, makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

describe("the role of an EKS pod", () => {
  restoreFetch();
  const { env } = process;
  const saved = { ...env };
  let dir = "";
  let token = "";
  beforeEach(() => {
    for (const key of Object.keys(env))
      if (key.startsWith("AWS_")) delete env[key];
    dir = mkdtempSync(join(tmpdir(), "bucket-eks-"));
    token = join(dir, "token");
    writeFileSync(token, "first+token\n");
  });
  afterEach(() => {
    for (const key of Object.keys(env))
      if (key.startsWith("AWS_")) delete env[key];
    Object.assign(env, saved);
    rmSync(dir, { recursive: true });
  });

  const role = (minutes = 60) =>
    `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials><SessionToken>pod-token</SessionToken><SecretAccessKey>pod-secret</SecretAccessKey><Expiration>${new Date(Date.now() + minutes * 60_000).toISOString()}</Expiration><AccessKeyId>POD-ID</AccessKeyId></Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`;

  const irsa = () => {
    env.AWS_ROLE_ARN = "arn:aws:iam::123456789012:role/pod";
    env.AWS_WEB_IDENTITY_TOKEN_FILE = token;
    // Set on the server too, and they lose against the role of the pod.
    env.AWS_CONTAINER_CREDENTIALS_FULL_URI = "http://localhost/other";
  };

  it("exchanges its token for the keys (IRSA)", async () => {
    irsa();
    env.AWS_REGION = "eu-west-1";
    const asked: [string, URLSearchParams][] = [];
    let sent = new Headers();
    mockFetch(async (url, init) => {
      if (url.includes("sts.")) {
        asked.push([url, new URLSearchParams(String(init?.body))]);
        return makeResponse(role());
      }
      sent = new Headers(init?.headers);
      return makeResponse("<ListBucketResult/>");
    });
    const bucket = S3("b", { region: "us-west-2" });
    await bucket.list();
    await bucket.list();
    expect(asked.length).toBe(1);
    const [url, form] = asked[0];
    expect(url).toBe("https://sts.eu-west-1.amazonaws.com/");
    expect(form.get("Action")).toBe("AssumeRoleWithWebIdentity");
    expect(form.get("RoleArn")).toBe(env.AWS_ROLE_ARN!);
    expect(form.get("WebIdentityToken")).toBe("first+token");
    expect(form.get("RoleSessionName")).toMatch(/^bucket-\d+$/);
    expect(sent.get("authorization")).toContain("Credential=POD-ID/");
    expect(sent.get("authorization")).toContain("/us-west-2/");
    expect(sent.get("x-amz-security-token")).toBe("pod-token");
  });

  it("reads the token again when the keys expire", async () => {
    irsa();
    const tokens: (string | null)[] = [];
    mockFetch(async (url, init) => {
      if (!url.includes("sts.")) return makeResponse("<ListBucketResult/>");
      tokens.push(
        new URLSearchParams(String(init?.body)).get("WebIdentityToken"),
      );
      return makeResponse(role(0));
    });
    const bucket = S3("b");
    await bucket.list();
    writeFileSync(token, "second");
    await bucket.list();
    expect(tokens).toEqual(["first+token", "second"]);
  });

  it("gets new keys a minute before the old ones expire", async () => {
    irsa();
    for (const [seconds, logins] of [
      [50, 2],
      [90, 1],
    ]) {
      let asked = 0;
      mockFetch(async (url) => {
        if (!url.includes("sts.")) return makeResponse("<ListBucketResult/>");
        asked++;
        return makeResponse(role(seconds / 60));
      });
      const bucket = S3("b");
      await bucket.list();
      await bucket.list();
      expect(asked).toBe(logins);
    }
  });

  it("tries again when the login is busy", async () => {
    irsa();
    let asked = 0;
    mockFetch(async (url) => {
      if (!url.includes("sts.")) return makeResponse("<ListBucketResult/>");
      return asked++ ? makeResponse(role()) : makeResponse("", 503);
    });
    expect(await S3("b").list()).toEqual([]);
    expect(asked).toBe(2);
  });

  it("explains why the role was refused, without the token", async () => {
    irsa();
    mockFetch(async () =>
      makeResponse(
        "<ErrorResponse><Error><Code>AccessDenied</Code><Message>Not authorized to perform sts:AssumeRoleWithWebIdentity</Message></Error></ErrorResponse>",
        403,
      ),
    );
    const err = await caught(() => S3("b").list());
    expect(err).toMatchObject({ code: "UNAUTHORIZED", status: 403 });
    expect(err.message).toContain("AccessDenied, Not authorized to perform");
    expect(err.message).not.toContain("first+token");
  });

  it("says when the token cannot be read", async () => {
    irsa();
    env.AWS_WEB_IDENTITY_TOKEN_FILE = join(dir, "none");
    const err = await caught(() => S3("b").list());
    expect(err.code).toBe("INVALID_CONFIG");
    expect(err.message).toContain("AWS_WEB_IDENTITY_TOKEN_FILE");
  });

  it("does not use it when there are keys", async () => {
    irsa();
    mockFetch(async (url) => {
      expect(url).not.toContain("sts.");
      return makeResponse("<ListBucketResult/>");
    });
    await S3("b", { id: "x", secret: "y" }).list();
  });

  it("sends the token in the file (Pod Identity)", async () => {
    env.AWS_CONTAINER_CREDENTIALS_FULL_URI =
      "http://169.254.170.23/v1/credentials";
    env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE = token;
    env.AWS_CONTAINER_AUTHORIZATION_TOKEN = "other";
    let auth: string | null = null;
    mockFetch(async (url, init) => {
      if (!url.includes("169.254.170.23"))
        return makeResponse("<ListBucketResult/>");
      auth = new Headers(init?.headers).get("authorization");
      return Response.json({
        AccessKeyId: "i",
        SecretAccessKey: "s",
        Token: "t",
        Expiration: new Date(Date.now() + 3600_000).toISOString(),
      });
    });
    await S3("b").list();
    expect(auth!).toBe("first+token");
  });
});
