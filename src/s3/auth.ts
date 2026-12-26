// Credentials from the machine the code runs on: EC2, ECS or Lambda.
import BucketError from "../lib/BucketError.ts";
import { env } from "../lib/env.ts";
import { request } from "../lib/http.ts";
import type { S3Auth } from "../lib/types.ts";

interface InstanceCredResponse {
  AccessKeyId: string;
  SecretAccessKey: string;
  Token: string;
  Expiration: string;
}

export async function fetchInstanceCredentials(region: string) {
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

  // Lambda / ECS: full URI (newer format)
  const fullUri = env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  if (fullUri) {
    const token = env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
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
