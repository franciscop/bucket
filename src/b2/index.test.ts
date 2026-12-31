// This test only covers the things specific for this bucket;
// any shared API test is under test/index.test.ts at the root

import Backblaze from "./index.ts";
import {
  makeResponse,
  mockFetch,
  type FetchHandler,
} from "../../test/helpers.ts";

// All tests use mocked fetch, no real credentials needed.
// B2 logs in on the first use of a bucket; withAuthMock() answers that request.

const login = (allowed: Record<string, unknown>) => ({
  accountId: "test-account",
  authorizationToken: "test-auth-token",
  apiInfo: {
    storageApi: {
      apiUrl: "https://api.backblazeb2.com",
      downloadUrl: "https://f001.backblazeb2.com",
      allowed: { namePrefix: null, ...allowed },
    },
  },
});

const AUTH_RESPONSE = login({
  capabilities: ["listFiles", "readFiles", "writeFiles"],
  buckets: [{ id: "test-bucket-id", name: "test-bucket" }],
});

const SEVERAL_AUTH = login({
  capabilities: ["listFiles"],
  buckets: [
    { id: "photos-id", name: "photos" },
    { id: "backups-id", name: "backups" },
  ],
});

// Master keys, and any with access to the whole account, have no buckets here;
// the bucket then has to be looked up by name.
const UNRESTRICTED_AUTH = login({
  capabilities: ["listBuckets", "listFiles", "readFiles", "writeFiles"],
  buckets: null,
});

const CREDS = { id: "test-id", secret: "test-key" };

// Answer auth with the given response; everything else is up to the handler.
function withAuth(auth: unknown, handler?: FetchHandler): void {
  mockFetch((url, init) => {
    if ((url as string).includes("b2_authorize_account"))
      return Promise.resolve(makeResponse(JSON.stringify(auth)));
    return handler
      ? handler(url as string, init)
      : Promise.resolve(makeResponse("{}"));
  });
}

// Wrap a fetch handler so B2's auth request is always answered correctly.
function withAuthMock(
  handler: FetchHandler = () => Promise.resolve(makeResponse(null)),
): FetchHandler {
  return (url, init) => {
    if ((url as string).includes("b2_authorize_account")) {
      return Promise.resolve(makeResponse(JSON.stringify(AUTH_RESPONSE)));
    }
    return handler(url as string, init);
  };
}

// Create a bucket with mocked auth, await init, then hand control to caller.
async function makeBucket(
  handler?: FetchHandler,
): Promise<ReturnType<typeof Backblaze>> {
  mockFetch(withAuthMock(handler));
  const bucket = Backblaze("test-bucket", {
    id: "test-id",
    secret: "test-key",
  });
  await bucket.info(); // waits for initPromise to settle
  return bucket;
}

const B2_LIST_RESPONSE = {
  files: [
    {
      fileName: "hello.txt",
      fileId: "id-hello",
      contentType: "text/plain",
      contentLength: 5,
      uploadTimestamp: 1704067200000,
    },
    {
      fileName: "data/world.json",
      fileId: "id-world",
      contentType: "application/json",
      contentLength: 25,
      uploadTimestamp: 1704153600000,
    },
  ],
  nextFileName: null,
};

describe("B2 token refresh", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // B2 tokens last 24h, so a long-lived bucket has to survive one expiring.
  // Issues tok-1, tok-2, ...; expire(token) makes B2 reject that one from then
  // on, exactly as it does once the 24h window closes.
  function mockExpiry() {
    const counts = { auths: 0, lookups: 0 };
    const dead = new Set<string>();
    mockFetch((url, init) => {
      const u = url as string;
      if (u.includes("b2_authorize_account")) {
        counts.auths++;
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              ...UNRESTRICTED_AUTH,
              authorizationToken: "tok-" + counts.auths,
            }),
          ),
        );
      }
      if (u.includes("b2_list_buckets")) {
        counts.lookups++;
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              buckets: [
                { bucketId: "test-bucket-id", bucketName: "test-bucket" },
              ],
            }),
          ),
        );
      }
      const token = new Headers(init?.headers).get("authorization") ?? "";
      if (dead.has(token)) {
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              status: 401,
              code: "expired_auth_token",
              message: "expired",
            }),
            401,
            { "content-type": "application/json" },
          ),
        );
      }
      return Promise.resolve(
        makeResponse(JSON.stringify({ files: [], nextFileName: null })),
      );
    });
    return { counts, expire: (token: string) => dead.add(token) };
  }

  it("does not re-authorize when the caller aborted", async () => {
    // An abort rejects rather than returning 401, so the retry must not fire:
    // re-authorizing for a request nobody is waiting for is a wasted trip.
    const m = mockExpiry();
    const bucket = Backblaze("test-bucket", CREDS);
    await bucket.list();
    expect(m.counts.auths).toBe(1);

    const controller = new AbortController();
    controller.abort();
    let code: string | undefined;
    let name: string | undefined;
    try {
      await bucket.list(undefined, { signal: controller.signal });
    } catch (err) {
      code = (err as { code?: string }).code;
      name = (err as Error).name;
    }
    expect(code).toBe("ABORTED");
    expect(name).toBe("AbortError");
    expect(m.counts.auths).toBe(1); // no refresh triggered by the abort
  });

  it("re-authorizes and retries, so the caller sees no error", async () => {
    const m = mockExpiry();
    const bucket = Backblaze("test-bucket", CREDS);
    await bucket.list();
    expect(m.counts.auths).toBe(1);

    m.expire("tok-1");
    await bucket.list(); // 401 -> re-authorize -> retry, transparently
    expect(m.counts.auths).toBe(2);
    // The bucket id is already known, so the refresh skips the name lookup
    expect(m.counts.lookups).toBe(1);
  });

  it("re-authorizes once for concurrent expired requests", async () => {
    const m = mockExpiry();
    const bucket = Backblaze("test-bucket", CREDS);
    await bucket.list();
    m.expire("tok-1");
    await Promise.all([
      bucket.list(),
      bucket.list(),
      bucket.list(),
      bucket.list(),
    ]);
    expect(m.counts.auths).toBe(2); // one initial, one shared refresh
  });

  it("shares the refresh between a bucket and its folders", async () => {
    const m = mockExpiry();
    const bucket = Backblaze("test-bucket", CREDS);
    const folder = bucket.folder("photos"); // cloned before any refresh
    await bucket.list();

    m.expire("tok-1");
    await folder.list(); // the folder refreshes
    expect(m.counts.auths).toBe(2);

    await bucket.list(); // and the root is already on the new token
    expect(m.counts.auths).toBe(2);
  });

  it("does not re-authorize for a key without the permission", async () => {
    let auths = 0;
    mockFetch(async (url) => {
      if (!url.includes("b2_authorize_account"))
        return makeResponse('{"code":"unauthorized","message":"no"}', 401);
      auths++;
      return makeResponse(JSON.stringify(AUTH_RESPONSE));
    });
    const file = Backblaze("test-bucket", CREDS).file("x.txt");
    for (const run of [() => file.write("hi"), () => file.text()])
      await expect(run()).rejects.toMatchObject({
        code: "FORBIDDEN",
        status: 401,
      });
    expect(auths).toBe(1);
  });

  it("does not re-authorize when the caller brought its own token", async () => {
    // B2 upload URLs carry a separate token, which re-authorizing the account
    // would not renew, so a 401 there must surface instead of retrying.
    let auths = 0;
    mockFetch((url, init) => {
      if ((url as string).includes("b2_authorize_account")) {
        auths++;
        return Promise.resolve(makeResponse(JSON.stringify(AUTH_RESPONSE)));
      }
      if ((url as string).includes("b2_get_upload_url"))
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              uploadUrl: "https://upload.example/x",
              authorizationToken: "upload-token",
            }),
          ),
        );
      if (new Headers(init?.headers).get("authorization") === "upload-token") {
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              status: 401,
              code: "expired_auth_token",
              message: "x",
            }),
            401,
            { "content-type": "application/json" },
          ),
        );
      }
      return Promise.resolve(makeResponse("{}"));
    });
    const bucket = Backblaze("test-bucket", CREDS);
    await expect(bucket.file("x.txt").write("hi")).rejects.toThrow(/401/);
    expect(auths).toBe(1);
  });
});

describe("B2 bucket resolution at auth", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("looks the bucket up by name when the key is not bucket-restricted", async () => {
    let listUrl = "";
    let filesUrl = "";
    let listAuth = "";
    withAuth(UNRESTRICTED_AUTH, (url, init) => {
      if ((url as string).includes("b2_list_buckets")) {
        listUrl = url as string;
        listAuth = new Headers(init?.headers).get("authorization") ?? "";
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              buckets: [
                { bucketId: "other-id", bucketName: "another-bucket" },
                { bucketId: "resolved-id", bucketName: "test-bucket" },
              ],
            }),
          ),
        );
      }
      filesUrl = url as string;
      return Promise.resolve(makeResponse(JSON.stringify({ files: [] })));
    });

    const bucket = Backblaze("test-bucket", CREDS);
    const info = await bucket.info();
    await bucket.list();
    expect(filesUrl).toContain("bucketId=resolved-id");
    expect(info.name).toBe("test-bucket");
    expect(listUrl).toContain("accountId=test-account");
    expect(listUrl).toContain("bucketName=test-bucket");
    expect(listAuth).toBe("test-auth-token");
  });

  it("explains that listBuckets is needed when the key lacks it", async () => {
    withAuth(login({ capabilities: ["listFiles"], buckets: null }));
    const bucket = Backblaze("test-bucket", CREDS);
    await expect(bucket.info()).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringMatching(/listBuckets/),
    });
  });

  it("asks for a bucket name when the key does not imply one", async () => {
    withAuth(UNRESTRICTED_AUTH);
    const bucket = Backblaze("", CREDS);
    await expect(bucket.info()).rejects.toMatchObject({
      code: "INVALID_CONFIG",
      message: expect.stringMatching(/needs a bucket name/),
    });
  });

  it("says so when the bucket does not exist", async () => {
    withAuth(UNRESTRICTED_AUTH, (url) => {
      if ((url as string).includes("b2_list_buckets"))
        return Promise.resolve(makeResponse(JSON.stringify({ buckets: [] })));
      return Promise.resolve(makeResponse("{}"));
    });
    const bucket = Backblaze("missing-bucket", CREDS);
    await expect(bucket.info()).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: expect.stringMatching(/"missing-bucket" does not exist/),
    });
  });

  it("refuses a name the restricted key cannot access", async () => {
    // Silently using the key's own bucket would send writes and reads to
    // different buckets, so this must fail loudly instead.
    withAuth(AUTH_RESPONSE);
    const bucket = Backblaze("some-other-bucket", CREDS);
    await expect(bucket.info()).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringMatching(/restricted to the bucket "test-bucket"/),
    });
  });

  it("finds the bucket of a key for several", async () => {
    const urls: string[] = [];
    withAuth(SEVERAL_AUTH, (url) => {
      urls.push(url);
      return Promise.resolve(makeResponse(JSON.stringify({ files: [] })));
    });
    const bucket = Backblaze("backups", CREDS);
    expect((await bucket.info()).name).toBe("backups");
    await bucket.list();
    // Without a request to look it up, which may need more permissions.
    expect(urls.length).toBe(1);
    expect(urls[0]).toContain("/b2api/v4/b2_list_file_names");
    expect(urls[0]).toContain("bucketId=backups-id");
  });

  it("names the buckets of a key for several when it is not one", async () => {
    withAuth(SEVERAL_AUTH);
    await expect(Backblaze("other", CREDS).info()).rejects.toThrow(
      'B2 key is restricted to the buckets "photos", "backups", so it cannot be used for "other"',
    );
    await expect(Backblaze("", CREDS).info()).rejects.toThrow(
      'needs a bucket name, since this key works for several: "photos", "backups"',
    );
  });

  it("keeps the bucket of a key for several after the token expires", async () => {
    const ids: (string | null)[] = [];
    withAuth(SEVERAL_AUTH, (url) => {
      ids.push(new URL(url).searchParams.get("bucketId"));
      return Promise.resolve(
        ids.length === 1
          ? makeResponse("{}", 401)
          : makeResponse(JSON.stringify({ files: [] })),
      );
    });
    await Backblaze("backups", CREDS).list();
    expect(ids).toEqual(["backups-id", "backups-id"]);
  });

  it("adopts the restricted key's bucket name when none is given", async () => {
    withAuth(AUTH_RESPONSE);
    const bucket = Backblaze("", CREDS);
    const info = await bucket.info();
    expect(info.name).toBe("test-bucket");
    expect(await bucket.file("a.txt").publicUrl()).toBe(
      "https://f001.backblazeb2.com/file/test-bucket/a.txt",
    );
  });

  it("sends nothing until the bucket is used", () => {
    let calls = 0;
    mockFetch(() => {
      calls++;
      return Promise.resolve(makeResponse("{}"));
    });
    Backblaze("test-bucket", CREDS);
    expect(calls).toBe(0);
  });

  it("logs in once for concurrent first uses", async () => {
    let auths = 0;
    mockFetch(() => {
      auths++;
      return Promise.resolve(makeResponse(JSON.stringify(AUTH_RESPONSE)));
    });
    const bucket = Backblaze("test-bucket", CREDS);
    await Promise.all([bucket.info(), bucket.folder("a").info()]);
    expect(auths).toBe(1);
  });

  it("logs in again after a network failure", async () => {
    mockFetch(() => Promise.reject(new TypeError("fetch failed")));
    const bucket = Backblaze("test-bucket", CREDS);
    await expect(bucket.info()).rejects.toThrow("fetch failed");
    withAuth(AUTH_RESPONSE);
    expect((await bucket.info()).name).toBe("test-bucket");
  });

  it("logs in again after a server error", async () => {
    mockFetch(() => Promise.resolve(makeResponse("busy", 503)));
    const bucket = Backblaze("test-bucket", CREDS);
    await expect(bucket.info()).rejects.toThrow(/B2 authorize error: 503/);
    withAuth(AUTH_RESPONSE);
    expect((await bucket.info()).name).toBe("test-bucket");
  });

  it("logs in again on the next call after a rejection", async () => {
    let auths = 0;
    mockFetch(() => {
      auths++;
      return Promise.resolve(makeResponse("nope", 401));
    });
    const bucket = Backblaze("test-bucket", CREDS);
    const denied = () =>
      expect(bucket.info()).rejects.toThrow(/B2 authorize error: 401/);
    await Promise.all([denied(), denied()]);
    expect(auths).toBe(1);
    withAuth(AUTH_RESPONSE);
    expect((await bucket.folder("a").info()).name).toBe("test-bucket");
  });

  it("logs in again on the next call after a refresh is rejected", async () => {
    let auths = 0;
    mockFetch((url) => {
      if (!(url as string).includes("b2_authorize_account"))
        return Promise.resolve(makeResponse("expired", 401));
      auths++;
      return Promise.resolve(
        auths === 1
          ? makeResponse(JSON.stringify(AUTH_RESPONSE))
          : makeResponse("nope", 401),
      );
    });
    const bucket = Backblaze("test-bucket", CREDS);
    await expect(bucket.list()).rejects.toThrow(/401/);
    expect(auths).toBe(2);
    await expect(bucket.list()).rejects.toThrow(/401/);
    expect(auths).toBe(3);
  });

  it("surfaces a failed authorization instead of a later confusing error", async () => {
    mockFetch(() => Promise.resolve(makeResponse("nope", 401)));
    const bucket = Backblaze("test-bucket", CREDS);
    await expect(bucket.info()).rejects.toThrow(/B2 authorize error: 401/);
  });
});

describe("B2 bucket.info()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns correct bucket info", async () => {
    const bucket = await makeBucket();
    const info = await bucket.info();
    expect(info.name).toBe("test-bucket");
    expect(info.type).toBe("B2");
    expect(info.url).toBe("https://f001.backblazeb2.com/file/test-bucket");
  });
});

describe("B2 bucket.list()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns files from B2 list API", async () => {
    const bucket = await makeBucket((url) => {
      if ((url as string).includes("b2_list_file_names"))
        return Promise.resolve(makeResponse(JSON.stringify(B2_LIST_RESPONSE)));
      return Promise.resolve(makeResponse(null));
    });
    const files = await bucket.list();
    expect(files.length).toBe(2);
  });

  it("returns correct file names and paths", async () => {
    const bucket = await makeBucket((url) => {
      if ((url as string).includes("b2_list_file_names"))
        return Promise.resolve(makeResponse(JSON.stringify(B2_LIST_RESPONSE)));
      return Promise.resolve(makeResponse(null));
    });
    const files = await bucket.list();
    expect(files[0].name).toBe("hello.txt");
    expect(files[0].path).toBe("hello.txt");
    expect(files[1].name).toBe("world.json");
    expect(files[1].path).toBe("data/world.json");
  });

  it("returns plain file handles (name and path only)", async () => {
    const bucket = await makeBucket((url) => {
      if ((url as string).includes("b2_list_file_names"))
        return Promise.resolve(makeResponse(JSON.stringify(B2_LIST_RESPONSE)));
      return Promise.resolve(makeResponse(null));
    });
    const files = await bucket.list();
    expect(files[0].name).toBe("hello.txt");
    expect(files[0].path).toBe("hello.txt");
  });

  it("handles empty bucket", async () => {
    const bucket = await makeBucket((url) => {
      if ((url as string).includes("b2_list_file_names"))
        return Promise.resolve(
          makeResponse(JSON.stringify({ files: [], nextFileName: null })),
        );
      return Promise.resolve(makeResponse(null));
    });
    const files = await bucket.list();
    expect(files).toEqual([]);
  });

  it("follows pagination via nextFileName", async () => {
    let listCalls = 0;
    const bucket = await makeBucket((url) => {
      if ((url as string).includes("b2_list_file_names")) {
        listCalls++;
        const page =
          listCalls === 1
            ? {
                files: [
                  {
                    fileName: "a.txt",
                    fileId: "id-a",
                    contentType: "text/plain",
                    contentLength: 1,
                    uploadTimestamp: 0,
                  },
                ],
                nextFileName: "b.txt",
              }
            : {
                files: [
                  {
                    fileName: "b.txt",
                    fileId: "id-b",
                    contentType: "text/plain",
                    contentLength: 1,
                    uploadTimestamp: 0,
                  },
                ],
                nextFileName: null,
              };
        return Promise.resolve(makeResponse(JSON.stringify(page)));
      }
      return Promise.resolve(makeResponse(null));
    });
    const files = await bucket.list();
    expect(files.length).toBe(2);
    expect(files.map((f) => f.name)).toEqual(["a.txt", "b.txt"]);
    expect(listCalls).toBe(2);
  });

  it("filters by folder prefix", async () => {
    const bucket = await makeBucket((url) => {
      if ((url as string).includes("b2_list_file_names"))
        return Promise.resolve(makeResponse(JSON.stringify(B2_LIST_RESPONSE)));
      return Promise.resolve(makeResponse(null));
    });
    const requests: string[] = [];
    globalThis.fetch = withAuthMock((url) => {
      requests.push(url as string);
      if ((url as string).includes("b2_list_file_names"))
        return Promise.resolve(makeResponse(JSON.stringify(B2_LIST_RESPONSE)));
      return Promise.resolve(makeResponse(null));
    }) as typeof fetch;
    await bucket.folder("data").list();
    const listReq = requests.find((u) => u.includes("b2_list_file_names"));
    expect(listReq).toContain("prefix=data%2F");
  });
});

describe("B2 file().info()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns exists: true from a HEAD on the file", async () => {
    const bucket = await makeBucket((url, init) => {
      if ((url as string).includes("/file/") && init?.method === "HEAD")
        return Promise.resolve(
          makeResponse(null, 200, {
            "content-length": "5",
            "content-type": "text/plain",
            "x-bz-upload-timestamp": "1700000000000",
            "x-bz-file-id": "id123",
          }),
        );
      return Promise.resolve(makeResponse(null));
    });
    const info = await bucket.file("hello.txt").info();
    expect(info).not.toBeNull();
    expect(info!.type).toBe("text/plain");
    expect(info!.size).toBe(5);
    expect(info!.version).toBe("id123");
  });

  // B2 has no emulator, so the round-trip the shared suite checks on the other
  // providers is asserted here against the headers B2 actually returns.
  it("reports cache and disposition, and keeps them out of metadata", async () => {
    const bucket = await makeBucket((url, init) => {
      if ((url as string).includes("/file/") && init?.method === "HEAD")
        return Promise.resolve(
          makeResponse(null, 200, {
            "content-length": "5",
            "content-type": "text/plain",
            "cache-control": "max-age=60",
            "content-disposition": "inline",
            "x-bz-info-owner": "ana+b%2Bc+100%25",
          }),
        );
      return Promise.resolve(makeResponse(null));
    });
    const info = await bucket.file("hello.txt").info();
    expect(info!.cache).toBe("max-age=60");
    expect(info!.disposition).toBe("inline");
    expect(info!.metadata).toEqual({ owner: "ana b+c 100%" });
  });

  it("does not report the Cache-Control that B2 adds by itself", async () => {
    const bucket = await makeBucket(() =>
      Promise.resolve(
        makeResponse(null, 200, {
          "cache-control": "max-age=0, no-cache, no-store",
        }),
      ),
    );
    const info = await bucket.file("hello.txt").info();
    expect(info).not.toHaveProperty("cache");
  });

  it("returns null when the HEAD 404s", async () => {
    const bucket = await makeBucket((url, init) => {
      if ((url as string).includes("/file/") && init?.method === "HEAD")
        return Promise.resolve(makeResponse(null, 404));
      return Promise.resolve(makeResponse(null));
    });
    expect(await bucket.file("nonexistent.txt").info()).toBeNull();
  });
});

describe("B2 file().exists()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns true when the HEAD succeeds", async () => {
    const bucket = await makeBucket((url, init) => {
      if ((url as string).includes("/file/") && init?.method === "HEAD")
        return Promise.resolve(makeResponse("hi", 200));
      return Promise.resolve(makeResponse(null));
    });
    expect(await bucket.file("hello.txt").exists()).toBe(true);
  });

  it("returns false when the HEAD 404s", async () => {
    const bucket = await makeBucket((url, init) => {
      if ((url as string).includes("/file/") && init?.method === "HEAD")
        return Promise.resolve(makeResponse(null, 404));
      return Promise.resolve(makeResponse(null));
    });
    expect(await bucket.file("missing.txt").exists()).toBe(false);
  });
});

describe("B2 large-file (chunked) upload", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // Just over one 8 MiB part, so the chunker escalates into two parts
  const SIZE = 8 * 1024 * 1024 + 100;

  it("runs start → parts (with SHA1s) → finish", async () => {
    const calls: string[] = [];
    const partNumbers: string[] = [];
    let startBody: Record<string, unknown> | null = null;
    let finishBody: {
      fileId: string;
      partSha1Array: string[];
    } | null = null;

    const bucket = await makeBucket((url, init) => {
      const u = url as string;
      if (u.includes("b2_start_large_file")) {
        calls.push("start");
        startBody = JSON.parse(init?.body as string);
        return Promise.resolve(
          makeResponse(JSON.stringify({ fileId: "large-1" })),
        );
      }
      if (u.includes("b2_get_upload_part_url")) {
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              uploadUrl: "https://part.example/upload",
              authorizationToken: "part-token",
            }),
          ),
        );
      }
      if (u === "https://part.example/upload") {
        calls.push("part");
        const headers = Object.fromEntries(
          new Headers(init?.headers).entries(),
        );
        partNumbers.push(headers["x-bz-part-number"]);
        expect(headers["x-bz-content-sha1"]).toMatch(/^[0-9a-f]{40}$/);
        return Promise.resolve(makeResponse("{}"));
      }
      if (u.includes("b2_finish_large_file")) {
        calls.push("finish");
        finishBody = JSON.parse(init?.body as string);
        return Promise.resolve(makeResponse("{}"));
      }
      return Promise.resolve(makeResponse("{}"));
    });

    await bucket
      .file("big.bin")
      .write(Buffer.alloc(SIZE), { metadata: { check: "chunked" } });

    expect(calls).toEqual(["start", "part", "part", "finish"]);
    expect(partNumbers).toEqual(["1", "2"]);
    expect(startBody!.fileName).toBe("big.bin");
    expect((startBody!.fileInfo as Record<string, string>).check).toBe(
      "chunked",
    );
    expect(finishBody!.fileId).toBe("large-1");
    expect(finishBody!.partSha1Array).toHaveLength(2);
    expect(finishBody!.partSha1Array[0]).toMatch(/^[0-9a-f]{40}$/);
  });

  it("cancels the large file when a part fails", async () => {
    const calls: string[] = [];
    let cancelBody: { fileId: string } | null = null;
    let parts = 0;

    const bucket = await makeBucket((url, init) => {
      const u = url as string;
      if (u.includes("b2_start_large_file")) {
        calls.push("start");
        return Promise.resolve(
          makeResponse(JSON.stringify({ fileId: "large-2" })),
        );
      }
      if (u.includes("b2_get_upload_part_url")) {
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              uploadUrl: "https://part.example/upload",
              authorizationToken: "part-token",
            }),
          ),
        );
      }
      if (u === "https://part.example/upload") {
        parts++;
        if (parts === 2)
          return Promise.resolve(makeResponse("part failed", 400));
        return Promise.resolve(makeResponse("{}"));
      }
      if (u.includes("b2_cancel_large_file")) {
        calls.push("cancel");
        cancelBody = JSON.parse(init?.body as string);
        return Promise.resolve(makeResponse("{}"));
      }
      if (u.includes("b2_finish_large_file")) {
        calls.push("finish");
        return Promise.resolve(makeResponse("{}"));
      }
      return Promise.resolve(makeResponse("{}"));
    });

    let threw = false;
    try {
      await bucket.file("big.bin").write(Buffer.alloc(SIZE));
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(calls).toEqual(["start", "cancel"]); // no finish
    expect(cancelBody!.fileId).toBe("large-2");
  });
});

describe("B2 file().write()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("requests upload URL then POSTs the file", async () => {
    const requests: { url: string; method: string }[] = [];
    const bucket = await makeBucket((url, init) => {
      requests.push({ url: url as string, method: init?.method ?? "GET" });
      if ((url as string).includes("b2_get_upload_url")) {
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              uploadUrl: "https://upload.backblazeb2.com/upload",
              authorizationToken: "upload-token",
            }),
          ),
        );
      }
      if ((url as string).includes("/upload")) {
        return Promise.resolve(
          makeResponse(JSON.stringify({ fileId: "new-file-id" })),
        );
      }
      return Promise.resolve(makeResponse(null));
    });

    await bucket.file("hello.txt").write("hello world");
    expect(requests.some((r) => r.url.includes("b2_get_upload_url"))).toBe(
      true,
    );
    const uploadReq = requests.find((r) => r.url.includes("/upload"));
    expect(uploadReq?.method).toBe("POST");
  });

  it("sends the correct B2 upload headers", async () => {
    let uploadHeaders: Record<string, string> = {};
    const bucket = await makeBucket((url, init) => {
      if ((url as string).includes("b2_get_upload_url")) {
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              uploadUrl: "https://upload.backblazeb2.com/upload",
              authorizationToken: "upload-token",
            }),
          ),
        );
      }
      if ((url as string).includes("/upload")) {
        uploadHeaders = Object.fromEntries(
          new Headers(init?.headers).entries(),
        );
        return Promise.resolve(
          makeResponse(JSON.stringify({ fileId: "new-id" })),
        );
      }
      return Promise.resolve(makeResponse(null));
    });

    await bucket.file("hello.txt").write("hello");
    expect(uploadHeaders["x-bz-file-name"]).toBe("hello.txt");
    expect(uploadHeaders["content-type"]).toBe("text/plain");
    expect(uploadHeaders["x-bz-content-sha1"]).toBeDefined();
  });

  it("detects content-type from the extension, like the other providers", async () => {
    let uploadHeaders: Record<string, string> = {};
    const bucket = await makeBucket((url, init) => {
      if ((url as string).includes("b2_get_upload_url")) {
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              uploadUrl: "https://upload.backblazeb2.com/upload",
              authorizationToken: "upload-token",
            }),
          ),
        );
      }
      if ((url as string).includes("/upload")) {
        uploadHeaders = Object.fromEntries(
          new Headers(init?.headers).entries(),
        );
        return Promise.resolve(
          makeResponse(JSON.stringify({ fileId: "new-id" })),
        );
      }
      return Promise.resolve(makeResponse(null));
    });

    await bucket.file("archive.gz").write("data");
    expect(uploadHeaders["content-type"]).toBe("application/gzip");
  });

  it("falls back to b2/x-auto for unknown extensions", async () => {
    let uploadHeaders: Record<string, string> = {};
    const bucket = await makeBucket((url, init) => {
      if ((url as string).includes("b2_get_upload_url")) {
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              uploadUrl: "https://upload.backblazeb2.com/upload",
              authorizationToken: "upload-token",
            }),
          ),
        );
      }
      if ((url as string).includes("/upload")) {
        uploadHeaders = Object.fromEntries(
          new Headers(init?.headers).entries(),
        );
        return Promise.resolve(
          makeResponse(JSON.stringify({ fileId: "new-id" })),
        );
      }
      return Promise.resolve(makeResponse(null));
    });

    await bucket.file("mystery-file-no-ext").write("data");
    expect(uploadHeaders["content-type"]).toBe("b2/x-auto");
  });
});

describe("B2 file().publicUrl()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("builds the URL from the bucket base once authenticated", async () => {
    const bucket = await makeBucket();
    expect(await bucket.file("hello.txt").publicUrl()).toBe(
      "https://f001.backblazeb2.com/file/test-bucket/hello.txt",
    );
  });

  it("uses a configured publicUrl instead of the download base", async () => {
    mockFetch(withAuthMock());
    const bucket = Backblaze("test-bucket", {
      id: "test-id",
      secret: "test-key",
      publicUrl: "https://cdn.example.com/",
    });
    await bucket.info();
    expect(await bucket.file("a b&c.txt").publicUrl()).toBe(
      "https://cdn.example.com/a%20b%26c.txt",
    );
  });

  it("encodes the path in the download base too", async () => {
    const bucket = await makeBucket();
    expect(await bucket.file("a b&c.txt").publicUrl()).toBe(
      "https://f001.backblazeb2.com/file/test-bucket/a%20b%26c.txt",
    );
  });

  it("returns a URL for files returned from list()", async () => {
    const bucket = await makeBucket((url) => {
      if ((url as string).includes("b2_list_file_names"))
        return Promise.resolve(makeResponse(JSON.stringify(B2_LIST_RESPONSE)));
      return Promise.resolve(makeResponse(null));
    });
    const files = await bucket.list();
    expect(await files[0].publicUrl()).toBe(
      "https://f001.backblazeb2.com/file/test-bucket/hello.txt",
    );
  });
});

describe("B2 file().signedUrl()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns a URL with authorization token", async () => {
    const bucket = await makeBucket((url) => {
      if ((url as string).includes("b2_get_download_authorization")) {
        return Promise.resolve(
          makeResponse(
            JSON.stringify({ authorizationToken: "signed-token-abc" }),
          ),
        );
      }
      return Promise.resolve(makeResponse(null));
    });
    const url = await bucket.file("hello.txt").signedUrl({ expires: 3600 });
    expect(url).toContain("Authorization=signed-token-abc");
    expect(url).toContain("/file/test-bucket/hello.txt");
  });

  it("accepts string duration", async () => {
    let capturedBody: Record<string, unknown> = {};
    const bucket = await makeBucket((url, init) => {
      if ((url as string).includes("b2_get_download_authorization")) {
        capturedBody = JSON.parse((init?.body as string) ?? "{}") as Record<
          string,
          unknown
        >;
        return Promise.resolve(
          makeResponse(JSON.stringify({ authorizationToken: "tok" })),
        );
      }
      return Promise.resolve(makeResponse(null));
    });
    await bucket.file("hello.txt").signedUrl({ expires: "30min" });
    expect(capturedBody["validDurationInSeconds"]).toBe(1800);
    // Without it, the URL would open any file of the bucket.
    expect(capturedBody["fileNamePrefix"]).toBe("hello.txt");
  });
});

describe("B2 file().uploadUrl()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns null (B2 does not support presigned uploads)", async () => {
    const bucket = await makeBucket();
    expect(
      await bucket.file("hello.txt").uploadUrl({ expires: 3600 }),
    ).toBeNull();
  });
});

describe("B2 file().copyTo()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("downloads source and uploads to destination", async () => {
    const requests: string[] = [];
    const bucket = await makeBucket((url) => {
      requests.push(url as string);
      if ((url as string).includes("/file/"))
        return Promise.resolve(makeResponse("content"));
      if ((url as string).includes("b2_get_upload_url"))
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              uploadUrl: "https://upload.backblazeb2.com/upload",
              authorizationToken: "upload-token",
            }),
          ),
        );
      if ((url as string).includes("/upload"))
        return Promise.resolve(
          makeResponse(JSON.stringify({ fileId: "new-id" })),
        );
      return Promise.resolve(makeResponse(null));
    });
    await bucket.file("src.txt").copyTo("dst.txt");
    expect(requests.some((u) => u.includes("/file/"))).toBe(true);
    expect(requests.some((u) => u.includes("b2_get_upload_url"))).toBe(true);
    expect(requests.some((u) => u.includes("/upload"))).toBe(true);
  });
});

describe("B2 file().rename()", () => {
  it("throws when given a name with a slash", async () => {
    const originalFetch = globalThis.fetch;
    mockFetch(withAuthMock());
    const bucket = Backblaze("test-bucket", {
      id: "test-id",
      secret: "test-key",
    });
    await expect(
      bucket.file("dir/old.txt").rename("sub/new.txt"),
    ).rejects.toThrow("rename() cannot change directory");
    globalThis.fetch = originalFetch;
  });
});

describe("B2 bucket.delete()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("hides every listed file and returns them", async () => {
    const hidden: string[] = [];
    const bucket = await makeBucket((url, init) => {
      if ((url as string).includes("b2_list_file_names")) {
        return Promise.resolve(makeResponse(JSON.stringify(B2_LIST_RESPONSE)));
      }
      if ((url as string).includes("b2_hide_file")) {
        const { fileName } = JSON.parse((init?.body as string) ?? "{}") as {
          fileName: string;
        };
        hidden.push(fileName);
        return Promise.resolve(makeResponse(JSON.stringify({ fileName })));
      }
      return Promise.resolve(makeResponse(null));
    });

    const deleted = await bucket.delete(/./);
    expect(deleted.length).toBe(2);
    expect(hidden.sort()).toEqual(["data/world.json", "hello.txt"]);
  });

  it("never destroys a version", async () => {
    // b2_delete_file_version would both drop the newest version and uncover
    // the one before it, which is the opposite of deleting a path.
    const calls: string[] = [];
    const bucket = await makeBucket((url) => {
      const u = url as string;
      if (u.includes("b2_list_file_names"))
        return Promise.resolve(makeResponse(JSON.stringify(B2_LIST_RESPONSE)));
      if (u.includes("b2_")) calls.push(u.split("b2_").pop()!.split("?")[0]);
      return Promise.resolve(makeResponse("{}"));
    });
    await bucket.delete(/./);
    expect(calls).not.toContain("delete_file_version");
    expect(calls).not.toContain("list_file_versions");
  });

  it("hiding an already-hidden path is a no-op, not an error", async () => {
    let hides = 0;
    const bucket = await makeBucket((url) => {
      if ((url as string).includes("b2_hide_file")) {
        hides++;
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              status: 400,
              code: "file_not_present",
              message: "not present",
            }),
            400,
            { "content-type": "application/json" },
          ),
        );
      }
      return Promise.resolve(makeResponse("{}"));
    });
    const file = await bucket.file("gone.txt").delete();
    expect(file.path).toBe("gone.txt");
    expect(hides).toBe(1); // one attempt, no retry and no second marker
  });

  it("returns empty array when nothing to delete", async () => {
    const bucket = await makeBucket((url) => {
      if ((url as string).includes("b2_list_file_names"))
        return Promise.resolve(
          makeResponse(JSON.stringify({ files: [], nextFileName: null })),
        );
      return Promise.resolve(makeResponse(null));
    });
    const deleted = await bucket.delete(/./);
    expect(deleted).toEqual([]);
  });
});

describe("B2 file().moveTo()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("copies then deletes the original", async () => {
    const requests: string[] = [];
    const bucket = await makeBucket((url, init) => {
      requests.push(`${init?.method ?? "GET"} ${url}`);
      if ((url as string).includes("/file/"))
        return Promise.resolve(makeResponse("content"));
      if ((url as string).includes("b2_get_upload_url"))
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              uploadUrl: "https://upload.backblazeb2.com/upload",
              authorizationToken: "upload-token",
            }),
          ),
        );
      if ((url as string).includes("/upload"))
        return Promise.resolve(
          makeResponse(JSON.stringify({ fileId: "new-id" })),
        );
      if ((url as string).includes("b2_hide_file"))
        return Promise.resolve(
          makeResponse(JSON.stringify({ fileName: "src.txt" })),
        );
      return Promise.resolve(makeResponse(null));
    });
    await bucket.file("src.txt").moveTo("dst.txt");
    expect(requests.some((r) => r.includes("/upload"))).toBe(true);
    expect(requests.some((r) => r.includes("b2_hide_file"))).toBe(true);
    // The source is hidden, never deleted: a move keeps the history that
    // deleting the same file would have kept.
    expect(requests.some((r) => r.includes("b2_delete_file_version"))).toBe(
      false,
    );
  });
});

describe("B2 special-character keys and metadata", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const KEY = "dir/a?#+% b é.txt";
  const ENCODED = "dir/a%3F%23%2B%25%20b%20%C3%A9.txt";

  // Answers the upload flow and records every request.
  async function recording() {
    const seen: { url: string; headers: Headers }[] = [];
    const bucket = await makeBucket((url, init) => {
      seen.push({ url: url as string, headers: new Headers(init?.headers) });
      if ((url as string).includes("b2_get_upload_url"))
        return Promise.resolve(
          makeResponse(
            JSON.stringify({
              uploadUrl: "https://upload.example/upload",
              authorizationToken: "upload-token",
            }),
          ),
        );
      if ((url as string).includes("/file/"))
        return Promise.resolve(makeResponse("content"));
      return Promise.resolve(makeResponse("{}"));
    });
    return { bucket, seen };
  }

  it("percent-encodes the file name header on upload", async () => {
    const { bucket, seen } = await recording();
    await bucket.file(KEY).write("x");
    const upload = seen.find((r) => r.url === "https://upload.example/upload");
    expect(upload?.headers.get("x-bz-file-name")).toBe(ENCODED);
  });

  it("encodes the key in the download URL", async () => {
    const { bucket, seen } = await recording();
    expect(await bucket.file(KEY).text()).toBe("content");
    const download = seen.find((r) => r.url.includes("/file/"));
    expect(download?.url).toBe(
      `https://f001.backblazeb2.com/file/test-bucket/${ENCODED}`,
    );
  });

  it("rejects non-ASCII metadata before sending anything", async () => {
    const { bucket, seen } = await recording();
    const before = seen.length;
    const err = await bucket
      .file("a.txt")
      .write("x", { metadata: { note: "✓" } })
      .then(
        () => null,
        (e: { code?: string }) => e,
      );
    expect(err?.code).toBe("INVALID_OPTIONS");
    expect(seen.length).toBe(before);
  });
});
