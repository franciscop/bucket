import BucketError from "../lib/BucketError.ts";
import { env } from "../lib/env.ts";
import { oauthError, readToken, request } from "../lib/http.ts";

const RESOURCE = "resource=https://storage.azure.com/";

/** Where to ask for a token. App Service, Functions and Container Apps have
 * their own service for it, and virtual machines and AKS a fixed address. */
function tokenRequest(
  clientId: string,
): [url: string, headers: Record<string, string>] {
  const query =
    RESOURCE + (clientId && `&client_id=${encodeURIComponent(clientId)}`);
  const { IDENTITY_ENDPOINT: endpoint, IDENTITY_HEADER: secret } = env;
  if (endpoint && secret)
    return [
      `${endpoint}?api-version=2019-08-01&${query}`,
      { "X-IDENTITY-HEADER": secret },
    ];
  return [
    `http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&${query}`,
    { Metadata: "true" },
  ];
}

/** A Managed Identity token, and when to replace it. */
export async function fetchIdentityToken(
  clientId: string,
): Promise<[string, number]> {
  const [url, headers] = tokenRequest(clientId);
  const res = await request("Azure", "identity token", url, { headers }).catch(
    (err) => {
      throw new BucketError(
        'Azure needs a "key" as an option, AZURE_KEY or AZURE_CONNECTION_STRING in the environment, or a Managed Identity when it runs on Azure',
        { provider: "Azure", code: "NETWORK", cause: err },
      );
    },
  );
  if (!res.ok)
    throw await oauthError(
      "Azure",
      "Azure Managed Identity token fetch failed",
      res,
    );
  const data = await readToken<{
    access_token: string;
    /** In seconds since 1970. */
    expires_on: string;
  }>("Azure", res);
  return [data.access_token, (Number(data.expires_on) - 60) * 1000];
}
