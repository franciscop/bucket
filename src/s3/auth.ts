// Credentials from the machine the code runs on: EKS, ECS, Lambda or EC2.
import BucketError from "../lib/BucketError.ts";
import { env } from "../lib/env.ts";
import { invalidConfig } from "../lib/config.ts";
import {
  checkStatus,
  isTransient,
  loginError,
  reasonOf,
  request,
  retry,
} from "../lib/http.ts";
import { fs } from "../lib/node.ts";
import { awsDomain } from "./domain.ts";
import type { S3Auth } from "../lib/types.ts";
import { getTag, unescapeXml } from "../lib/xml.ts";

interface InstanceCredResponse {
  Code?: string;
  AccessKeyId: string;
  SecretAccessKey: string;
  Token: string;
  Expiration: string;
}

type ExpiringKeys = S3Auth & { expiry: number };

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
  const near = env.AWS_REGION || env.AWS_DEFAULT_REGION || region;
  const host = `sts.${near}.${awsDomain(near)}`;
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

const get = (url: string, init?: RequestInit) =>
  request("S3", "credentials", url, init);

/** The keys in the JSON that containers and EC2 answer. */
async function readKeys(
  res: Response,
  what: string,
  region: string,
): Promise<ExpiringKeys> {
  if (!res.ok)
    throw loginError(
      "S3",
      `S3 could not fetch ${what} credentials: ${res.status}${await reasonOf(res)}`,
      res.status,
    );
  const data: InstanceCredResponse | null = await res.json().catch((err) => {
    // Not the parser's error, which can quote the secret.
    if (err instanceof BucketError) throw err;
    return null;
  });
  if (!data?.AccessKeyId || !data.SecretAccessKey) {
    // EC2 answers 200 with a code when it cannot use the role.
    const reason = data?.Code ? `: ${data.Code}` : "";
    throw new BucketError(`S3 got invalid ${what} credentials${reason}`, {
      provider: "S3",
      code: "UNAUTHORIZED",
    });
  }
  return {
    id: data.AccessKeyId,
    secret: data.SecretAccessKey,
    sessionToken: data.Token,
    region,
    expiry: new Date(data.Expiration).getTime(),
  };
}

/** Lambda, ECS and EKS Pod Identity, with the full address. */
async function podKeys(url: string, region: string) {
  const name = "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE";
  const path = env[name];
  const token = path
    ? readToken(name, path)
    : env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
  const headers: Record<string, string> = token ? { Authorization: token } : {};
  return readKeys(await get(url, { headers }), "container", region);
}

/** The machine answers at once, or never. In ms. */
const MAX_WAIT = 3000;

/** EC2, which needs a token of its own (IMDSv2) except on old setups. */
async function machineKeys(region: string) {
  const imds = "http://169.254.169.254/latest";
  const roles = `${imds}/meta-data/iam/security-credentials/`;
  let headers: Record<string, string> = {};
  let lost = false;
  try {
    const res = await get(`${imds}/api/token`, {
      signal: AbortSignal.timeout(MAX_WAIT),
      method: "PUT",
      headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" },
    });
    if (res.ok) headers = { "X-aws-ec2-metadata-token": await res.text() };
  } catch {
    lost = true;
  }
  const signal = AbortSignal.timeout(MAX_WAIT);
  const res = await get(roles, { headers, signal }).catch((err) => {
    throw new BucketError(
      'S3 needs an "id" and "secret" as options, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in the environment, or a role when it runs on AWS',
      { provider: "S3", code: "NETWORK", cause: err },
    );
  });
  if (!res.ok)
    throw loginError(
      "S3",
      lost && res.status === 401
        ? "S3 could not get the token of this EC2 instance. In a container, set the metadata response hop limit of the instance to 2"
        : "No IAM role found. Is this an EC2 instance with an instance profile?",
      res.status,
    );
  const role = (await res.text()).trim().split("\n")[0];
  return readKeys(await get(roles + role, { headers }), "EC2 instance", region);
}

export async function fetchInstanceCredentials(
  region: string,
): Promise<ExpiringKeys> {
  const {
    AWS_ROLE_ARN: role,
    AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile,
    AWS_CONTAINER_CREDENTIALS_FULL_URI: url,
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: path,
  } = env;
  if (role && tokenFile) return assumeRole(role, tokenFile, region);
  if (url) return podKeys(url, region);
  // Older Lambda and ECS
  if (path)
    return readKeys(
      await get(`http://169.254.170.2${path}`),
      "container",
      region,
    );
  return machineKeys(region);
}
