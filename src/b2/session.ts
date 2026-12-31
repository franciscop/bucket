// A B2 account session: the authorization token plus what the account told
// us about the bucket. Tokens expire after 24 hours, so a long-lived bucket
// has to re-authorize; the session lives in the context, which folder()
// copies by reference, so one refresh serves a bucket and every folder of it.
import { toBytes } from "../lib/bytes.ts";
import { toBase64 } from "../lib/webcrypto.ts";
import BucketError, { type BucketErrorCode } from "../lib/BucketError.ts";
import { invalidConfig } from "../lib/config.ts";
import { readJson, reasonOf, request } from "../lib/http.ts";
import { TokenCache } from "../lib/TokenCache.ts";

const API_VERSION_URL = "/b2api/v4/";

export interface B2Auth {
  bucketId: string;
  bucketName: string;
  token: string;
  apiBase: string;
  /** Download origin, with a trailing slash. */
  base: string;
  absoluteMinimumPartSize: number;
  /** The bucket in the S3-compatible API; "" when the account has none. */
  s3Url: string;
}

// b2_authorize_account. `allowed` describes what the application key may do:
// a key restricted to some buckets lists them, while master keys (and any key
// with account-wide access) leave `buckets` null and need a lookup.
interface B2AuthResponse {
  accountId: string;
  authorizationToken: string;
  apiInfo: {
    storageApi: {
      apiUrl: string;
      downloadUrl: string;
      s3ApiUrl?: string;
      absoluteMinimumPartSize?: number;
      allowed: {
        capabilities?: string[];
        buckets?: { id: string; name: string | null }[] | null;
      };
    };
  };
}

const authError = (message: string, why: number | BucketErrorCode): never => {
  const reason = typeof why === "number" ? { status: why } : { code: why };
  throw new BucketError(message, { provider: "B2", ...reason });
};

type Bucket = { id: string; name: string };

const isRejected = (e: unknown) => e instanceof BucketError && e.status === 401;

// The requests here produce the token that Http authorizes every other one with,
// so they cannot go through it themselves.
async function login(id: string, secret: string): Promise<B2AuthResponse> {
  const derived = toBase64(toBytes(id + ":" + secret));
  const res = await request(
    "B2",
    "authorize",
    `https://api.backblazeb2.com${API_VERSION_URL}b2_authorize_account`,
    { headers: { Authorization: "Basic " + derived } },
  );
  if (!res.ok)
    authError(
      `B2 authorize error: ${res.status}${await reasonOf(res)}`,
      res.status,
    );
  return readJson<B2AuthResponse>(res, "B2", "authorize");
}

/** The bucket to use of the ones that a key is restricted to: the one asked for,
 * or the only one, instead of silently working on another. */
function pickBucket(
  allowed: { id: string; name: string | null }[],
  name: string,
): Bucket {
  const [first] = allowed;
  const only = allowed.length === 1 && (!name || !first.name);
  const bucket = only ? first : allowed.find((b) => b.name === name);
  if (bucket) return { id: bucket.id, name: bucket.name || name };
  const names = allowed.map((b) => `"${b.name ?? b.id}"`).join(", ");
  const those = allowed.length === 1 ? "bucket" : "buckets";
  if (!name)
    invalidConfig(
      `B2 needs a bucket name, since this key works for several: ${names}. Pass one to Backblaze() or set B2_BUCKET`,
    );
  return authError(
    `B2 key is restricted to the ${those} ${names}, so it cannot be used for "${name}"`,
    "FORBIDDEN",
  );
}

/** Looks a bucket up by name, for a key that works for the whole account. */
async function findBucket(data: B2AuthResponse, name: string): Promise<Bucket> {
  const { apiUrl, allowed } = data.apiInfo.storageApi;
  if (!name)
    invalidConfig(
      "B2 needs a bucket name: this key is not restricted to a single bucket, so pass one to Backblaze() or set B2_BUCKET",
    );
  if (allowed?.capabilities?.includes("listBuckets") === false)
    authError(
      `B2 cannot resolve the bucket "${name}": this key is not restricted to a bucket and lacks the "listBuckets" capability. Use a bucket-restricted key, or grant it listBuckets.`,
      "FORBIDDEN",
    );
  const account = encodeURIComponent(data.accountId);
  const query = `accountId=${account}&bucketName=${encodeURIComponent(name)}`;
  const res = await request(
    "B2",
    "list buckets",
    `${apiUrl}${API_VERSION_URL}b2_list_buckets?${query}`,
    { headers: { Authorization: data.authorizationToken } },
  );
  if (!res.ok)
    authError(
      `B2 cannot resolve the bucket "${name}": list buckets failed with ${res.status}${await reasonOf(res)}`,
      res.status,
    );
  const { buckets } = await readJson<{
    buckets?: { bucketId: string; bucketName: string }[];
  }>(res, "B2", "list buckets");
  const found = buckets?.find((b) => b.bucketName === name);
  if (!found)
    return authError(
      `B2 bucket "${name}" does not exist, or this key cannot access it`,
      "NOT_FOUND",
    );
  return { id: found.bucketId, name };
}

/** Logs in and finds the bucket, unless its id is already known. */
async function authorize(
  id: string,
  secret: string,
  name: string,
  knownId = "",
): Promise<B2Auth> {
  const data = await login(id, secret);
  const api = data.apiInfo.storageApi;
  const allowed = api.allowed?.buckets ?? [];
  let bucket: Bucket;
  if (allowed.length) bucket = pickBucket(allowed, name);
  else if (knownId) bucket = { id: knownId, name };
  else bucket = await findBucket(data, name);
  return {
    bucketId: bucket.id,
    bucketName: bucket.name,
    token: data.authorizationToken,
    apiBase: api.apiUrl + API_VERSION_URL,
    base: api.downloadUrl.replace(/\/$/, "") + "/",
    absoluteMinimumPartSize: api.absoluteMinimumPartSize ?? 5 * 1024 * 1024,
    s3Url: api.s3ApiUrl ? `${api.s3ApiUrl}/${bucket.name}` : "",
  };
}

/** Where to upload. It works for many files, but only one at a time. */
export interface B2UploadAuth {
  uploadUrl: string;
  authorizationToken: string;
}

export class B2Session {
  /** The ones that no upload is using. */
  readonly idle: B2UploadAuth[] = [];
  #id: string;
  #secret: string;
  #name: string;
  // The token currently in use; "" while it is replaced.
  #token = "";
  // The bucket of a token that expired, to not look for it again.
  #known: B2Auth | null = null;
  #logins = new TokenCache<B2Auth>("B2", async () => {
    const auth = await this.#login();
    this.#token = auth.token;
    return [auth, Infinity];
  });

  constructor(id: string, secret: string, name: string) {
    this.#id = id;
    this.#secret = secret;
    this.#name = name;
  }

  async #login(): Promise<B2Auth> {
    const known = this.#known;
    this.#known = null;
    if (known)
      try {
        const { bucketName, bucketId } = known;
        return await authorize(this.#id, this.#secret, bucketName, bucketId);
      } catch (err) {
        if (isRejected(err)) throw err;
      }
    return authorize(this.#id, this.#secret, this.#name);
  }

  get(): Promise<B2Auth> {
    return this.#logins.get();
  }

  /** Re-authorizes because `token` was rejected as expired. Only the first
   * caller with the current token re-authorizes; every other one, and any
   * later caller still holding an old token, gets that same replacement. */
  async refresh(token: string): Promise<void> {
    if (token && token === this.#token) {
      this.#token = "";
      this.#known = this.#logins.clear();
    }
    await this.get();
  }
}
