// Credentials from the machine the code runs on: EKS, ECS, Lambda or EC2.
import BucketError from "../lib/BucketError.ts";
import { env } from "../lib/env.ts";
import { invalidConfig } from "../lib/config.ts";
import { checkStatus, isTransient, request, retry } from "../lib/http.ts";
import { fs } from "../lib/node.ts";
import type { S3Auth } from "../lib/types.ts";
import { getTag, unescapeXml } from "../lib/xml.ts";

interface InstanceCredResponse {
  AccessKeyId: string;
  SecretAccessKey: string;
  Token: string;
  Expiration: string;
}

/** A token in a file, read every time since Kubernetes replaces it. */
function readToken(name: string, path: string): string {
  if (!fs) return invalidConfig(`${name} needs Node's fs module to read it`);
  let token = "";
  try {
    token = fs.readFileSync(path, "utf-8").trim();
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    invalidConfig(`${name} could not be read from "${path}": ${code}`);
  }
  return token || invalidConfig(`${name} is an empty file: "${path}"`);
}

/** Exchanges the token that EKS gives to a pod for the keys of its role. */
async function assumeRole(role: string, path: string, region: string) {
  const token = readToken("AWS_WEB_IDENTITY_TOKEN_FILE", path);
  // Where the code runs, which can be another region than the bucket's.
  const near = env.AWS_REGION || region;
  const host = `sts.${near}.amazonaws.com${near.startsWith("cn-") ? ".cn" : ""}`;
  const body = new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity",
    Version: "2011-06-15",
    RoleArn: role,
    RoleSessionName: env.AWS_ROLE_SESSION_NAME || `bucket-${Date.now()}`,
    WebIdentityToken: token,
  });
  const xml = await retry(async () => {
    const init = { method: "POST", body };
    const res = await request("S3", "role", `https://${host}/`, init);
    return (await checkStatus(res, "S3", "role")).text();
  }).catch((err) => {
    if (isTransient(err)) throw err;
    const { message, status } = err as BucketError;
    throw new BucketError(message, {
      provider: "S3",
      status,
      code: "UNAUTHORIZED",
      cause: err,
    });
  });
  const get = (tag: string) => unescapeXml(getTag(xml, tag));
  const id = get("AccessKeyId");
  const secret = get("SecretAccessKey");
  if (!id || !secret)
    throw new BucketError("S3 got invalid role credentials", {
      provider: "S3",
      code: "UNAUTHORIZED",
    });
  const expiry = new Date(get("Expiration")).getTime();
  return { id, secret, sessionToken: get("SessionToken"), region, expiry };
}

export async function fetchInstanceCredentials(region: string) {
  const { AWS_ROLE_ARN: arn, AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile } = env;
  if (arn && tokenFile) return assumeRole(arn, tokenFile, region);

  const toCache = (
    data: InstanceCredResponse,
  ): S3Auth & { expiry: number } => ({
    id: data.AccessKeyId,
    secret: data.SecretAccessKey,
    sessionToken: data.Token,
    region,
    expiry: new Date(data.Expiration).getTime(),
  });
  const json = async (res: Response, what: string) => {
    if (!res.ok)
      throw new BucketError(`S3 could not fetch ${what} credentials`, {
        provider: "S3",
        status: res.status,
        code: "UNAUTHORIZED",
      });
    const data = await res.json().catch((err) => {
      // Not the parser's error, which can quote the secret.
      if (err instanceof BucketError) throw err;
      return null;
    });
    if (!data?.AccessKeyId || !data.SecretAccessKey)
      throw new BucketError(`S3 got invalid ${what} credentials`, {
        provider: "S3",
        code: "UNAUTHORIZED",
      });
    return toCache(data as InstanceCredResponse);
  };

  const get = (url: string, init?: RequestInit) =>
    request("S3", "credentials", url, init);

  // Lambda / ECS / EKS Pod Identity: full URI (newer format)
  const fullUri = env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  if (fullUri) {
    const name = "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE";
    const path = env[name];
    const token = path
      ? readToken(name, path)
      : env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
    const headers: Record<string, string> = token
      ? { Authorization: token }
      : {};
    return json(await get(fullUri, { headers }), "container");
  }
  // Lambda / ECS: relative URI (older format)
  const relUri = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  if (relUri)
    return json(await get(`http://169.254.170.2${relUri}`), "container");

  // EC2: IMDSv2, get a session token first, then role creds
  const imds = "http://169.254.169.254/latest";
  let headers: Record<string, string> = {};
  try {
    const r = await get(`${imds}/api/token`, {
      method: "PUT",
      headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" },
    });
    if (r.ok) headers = { "X-aws-ec2-metadata-token": await r.text() };
  } catch {}
  const roleRes = await get(`${imds}/meta-data/iam/security-credentials/`, {
    headers,
  }).catch((err) => {
    throw new BucketError(
      'S3 needs an "id" and "secret" as options, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in the environment, or a role when it runs on AWS',
      { provider: "S3", code: err.code, cause: err },
    );
  });
  if (!roleRes.ok)
    throw new BucketError(
      "No IAM role found. Is this an EC2 instance with an instance profile?",
      { provider: "S3", status: roleRes.status, code: "UNAUTHORIZED" },
    );
  const role = (await roleRes.text()).trim().split("\n")[0];
  return json(
    await get(`${imds}/meta-data/iam/security-credentials/${role}`, {
      headers,
    }),
    "EC2 instance",
  );
}
