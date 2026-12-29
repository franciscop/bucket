// A B2 account session: the authorization token plus what the account told
// us about the bucket. Tokens expire after 24 hours, so a long-lived bucket
// has to re-authorize; the session lives in the context, which folder()
// copies by reference, so one refresh serves a bucket and every folder of it.
import { toBytes } from "../lib/bytes.ts";
import { toBase64 } from "../lib/webcrypto.ts";
import BucketError from "../lib/BucketError.ts";
import { request } from "../lib/http.ts";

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

const authError = (message: string, status?: number): never => {
  throw new BucketError(message, { provider: "B2", status });
};

// The credentials never change, so once B2 rejects them they stay rejected.
const isRejected = (e: unknown) => e instanceof BucketError && e.status === 401;

// These two calls produce the token that Http authorizes every other request
// with, so they cannot go through it themselves.
async function authorize(
  id: string,
  secret: string,
  name: string,
  knownBucketId = "",
): Promise<B2Auth> {
  const derived = toBase64(toBytes(id + ":" + secret));
  const res = await request(
    "B2",
    "authorize",
    `https://api.backblazeb2.com${API_VERSION_URL}b2_authorize_account`,
    { headers: { Authorization: "Basic " + derived } },
  );
  if (!res.ok) authError(`B2 authorize error: ${res.status}`, res.status);
  const data = (await res.json()) as B2AuthResponse;
  const api = data.apiInfo.storageApi;
  const apiBase = api.apiUrl + API_VERSION_URL;
  const auth = {
    token: data.authorizationToken,
    apiBase,
    base: api.downloadUrl.replace(/\/$/, "") + "/",
    absoluteMinimumPartSize: api.absoluteMinimumPartSize ?? 5 * 1024 * 1024,
  };

  const done = (bucketId: string, bucketName: string): B2Auth => ({
    ...auth,
    bucketId,
    bucketName,
    s3Url: api.s3ApiUrl ? `${api.s3ApiUrl}/${bucketName}` : "",
  });

  // A restricted key already tells us its buckets: use the one asked for, or
  // the only one, instead of silently working on another.
  const allowed = api.allowed?.buckets ?? [];
  if (allowed.length) {
    const [first] = allowed;
    const only = allowed.length === 1 && (!name || !first.name);
    const bucket = only ? first : allowed.find((b) => b.name === name);
    if (bucket) return done(bucket.id, bucket.name || name);
    const names = allowed.map((b) => `"${b.name ?? b.id}"`).join(", ");
    const those = allowed.length === 1 ? "bucket" : "buckets";
    authError(
      name
        ? `B2 key is restricted to the ${those} ${names}, so it cannot be used for "${name}"`
        : `B2 needs a bucket name, since this key works for several: ${names}. Pass one to Backblaze() or set B2_BUCKET`,
    );
  }

  // A re-authorization already knows the id, so skip the lookup below.
  if (knownBucketId) return done(knownBucketId, name);

  // Otherwise the id has to be looked up by name, which needs both a name and
  // the listBuckets capability.
  if (!name)
    authError(
      "B2 needs a bucket name: this key is not restricted to a single bucket, so pass one to Backblaze() or set B2_BUCKET",
    );
  if (api.allowed?.capabilities?.includes("listBuckets") === false)
    authError(
      `B2 cannot resolve the bucket "${name}": this key is not restricted to a bucket and lacks the "listBuckets" capability. Use a bucket-restricted key, or grant it listBuckets.`,
    );
  const url =
    apiBase +
    "b2_list_buckets?accountId=" +
    encodeURIComponent(data.accountId) +
    "&bucketName=" +
    encodeURIComponent(name);
  const listRes = await request("B2", "list buckets", url, {
    headers: { Authorization: auth.token },
  });
  if (!listRes.ok)
    authError(
      `B2 cannot resolve the bucket "${name}": list buckets failed with ${listRes.status}`,
      listRes.status,
    );
  const { buckets } = (await listRes.json()) as {
    buckets?: { bucketId: string; bucketName: string }[];
  };
  const found = buckets?.find((b) => b.bucketName === name);
  if (!found)
    authError(
      `B2 bucket "${name}" does not exist, or this key cannot access it`,
    );
  return done(found!.bucketId, name);
}

export class B2Session {
  #id: string;
  #secret: string;
  #name: string;
  // Null until first used, and again after a login that is worth retrying.
  #auth: Promise<B2Auth> | null = null;
  // The token currently in use; "" while a login is in flight.
  #token = "";

  constructor(id: string, secret: string, name: string) {
    this.#id = id;
    this.#secret = secret;
    this.#name = name;
  }

  #adopt(auth: Promise<B2Auth>): Promise<B2Auth> {
    this.#auth = auth;
    // The rejection resurfaces wherever the auth is awaited.
    auth.then(
      (a) => {
        this.#token = a.token;
      },
      (e) => {
        if (!isRejected(e)) this.#auth = null;
      },
    );
    return auth;
  }

  get(): Promise<B2Auth> {
    return (
      this.#auth ?? this.#adopt(authorize(this.#id, this.#secret, this.#name))
    );
  }

  /** Re-authorizes because `token` was rejected as expired. Only the first
   * caller with the current token re-authorizes; every other one, and any
   * later caller still holding an old token, awaits that same replacement. */
  async refresh(token: string): Promise<void> {
    if (token && token === this.#token) {
      this.#token = "";
      this.#adopt(
        this.get()
          .then((a) =>
            authorize(this.#id, this.#secret, a.bucketName, a.bucketId),
          )
          .catch((e) => {
            if (isRejected(e)) throw e;
            return authorize(this.#id, this.#secret, this.#name);
          }),
      );
    }
    await this.get();
  }
}
