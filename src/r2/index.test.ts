// This test only covers the things specific for this bucket;
// any shared API test is under test/index.test.ts at the root

import CloudflareR2 from "./index.ts";
import { makeResponse, mockFetch } from "../../test/helpers.ts";

// All tests use mocked fetch, no real credentials needed.

const TEST_ACCOUNT = "test-account";
const TEST_URL = "https://test-account.r2.cloudflarestorage.com";
const TEST_NAME = "test-bucket";
const TEST_CONFIG = {
  id: "test-id",
  secret: "test-secret",
  region: "auto",
  url: TEST_URL,
};

const R2_LIST_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <Name>test-bucket</Name>
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>hello.txt</Key>
    <Size>5</Size>
    <LastModified>2024-01-01T00:00:00.000Z</LastModified>
  </Contents>
  <Contents>
    <Key>data/world.json</Key>
    <Size>25</Size>
    <LastModified>2024-01-02T00:00:00.000Z</LastModified>
  </Contents>
</ListBucketResult>`;

describe("R2 bucket.info()", () => {
  it("returns correct bucket info", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    const info = await bucket.info();
    expect(info.name).toBe("test-bucket");
    expect(info.type).toBe("R2");
    expect(info.url).toBe(`${TEST_URL}/${TEST_NAME}`);
  });
});

describe("R2 endpoint config", () => {
  // Explicit empty strings: these assert the config logic, not whatever
  // R2_ACCOUNT_ID / R2_URL happen to be in the ambient environment.
  const creds = {
    id: "test-id",
    secret: "test-secret",
    region: "auto",
    account: "",
    url: "",
  };

  it("derives the endpoint from the account id", async () => {
    const bucket = CloudflareR2(TEST_NAME, { ...creds, account: TEST_ACCOUNT });
    const info = await bucket.info();
    expect(info.url).toBe(`${TEST_URL}/${TEST_NAME}`);
  });

  it("appends the bucket to an explicit endpoint", async () => {
    const bucket = CloudflareR2(TEST_NAME, {
      ...creds,
      url: "http://127.0.0.1:9000",
    });
    const info = await bucket.info();
    expect(info.url).toBe("http://127.0.0.1:9000/test-bucket");
  });

  it("accepts an account and a url that agree", () => {
    const bucket = CloudflareR2(TEST_NAME, {
      ...creds,
      account: TEST_ACCOUNT,
      url: TEST_URL,
    });
    expect(bucket.type).toBe("R2");
  });

  it("accepts an account with the url of its jurisdiction", async () => {
    const url = `https://${TEST_ACCOUNT}.eu.r2.cloudflarestorage.com`;
    const bucket = CloudflareR2(TEST_NAME, {
      ...creds,
      account: TEST_ACCOUNT,
      url,
    });
    expect((await bucket.info()).url).toBe(`${url}/${TEST_NAME}`);
  });

  it("throws when the account and the url disagree", () => {
    let code: string | undefined;
    try {
      CloudflareR2(TEST_NAME, {
        ...creds,
        account: TEST_ACCOUNT,
        url: "https://other.r2.cloudflarestorage.com",
      });
    } catch (err) {
      code = (err as { code?: string }).code;
    }
    expect(code).toBe("INVALID_CONFIG");
  });

  it("throws at construction when neither is given", () => {
    let code: string | undefined;
    try {
      CloudflareR2(TEST_NAME, creds);
    } catch (err) {
      code = (err as { code?: string }).code;
    }
    expect(code).toBe("INVALID_CONFIG");
  });

  it("throws at construction without a bucket name", () => {
    let code: string | undefined;
    try {
      CloudflareR2("", { ...creds, account: TEST_ACCOUNT });
    } catch (err) {
      code = (err as { code?: string }).code;
    }
    expect(code).toBe("INVALID_CONFIG");
  });
});

describe("R2 bucket.list()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("parses R2 XML list response correctly", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(R2_LIST_XML)));
    const files = await bucket.list();
    expect(files.length).toBe(2);
  });

  it("returns correct file names and paths", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(R2_LIST_XML)));
    const files = await bucket.list();
    expect(files[0].name).toBe("hello.txt");
    expect(files[0].path).toBe("hello.txt");
    expect(files[1].name).toBe("world.json");
    expect(files[1].path).toBe("data/world.json");
  });

  it("handles empty bucket", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    const emptyXml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>`;
    mockFetch(() => Promise.resolve(makeResponse(emptyXml)));
    const files = await bucket.list();
    expect(files).toEqual([]);
  });

  it("throws on non-OK response", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse("AccessDenied", 403)));
    await expect(bucket.list()).rejects.toThrow("R2 list error: 403");
  });

  it("follows pagination across multiple pages", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    const page1 = `<?xml version="1.0"?>
<ListBucketResult>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>token-page-2</NextContinuationToken>
  <Contents><Key>file-a.txt</Key></Contents>
  <Contents><Key>file-b.txt</Key></Contents>
</ListBucketResult>`;
    const page2 = `<?xml version="1.0"?>
<ListBucketResult>
  <IsTruncated>false</IsTruncated>
  <Contents><Key>file-c.txt</Key></Contents>
</ListBucketResult>`;

    const requests: string[] = [];
    mockFetch((url) => {
      requests.push(url);
      return Promise.resolve(
        makeResponse(requests.length === 1 ? page1 : page2),
      );
    });

    const files = await bucket.list();
    expect(files.length).toBe(3);
    expect(files.map((f) => f.name)).toEqual([
      "file-a.txt",
      "file-b.txt",
      "file-c.txt",
    ]);
    expect(requests.length).toBe(2);
    expect(requests[1]).toContain("continuation-token=token-page-2");
  });
});

describe("R2 file().info()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns exists: true for an existing file", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    mockFetch(() =>
      Promise.resolve(
        makeResponse(null, 200, {
          "content-type": "text/plain",
          "content-length": "5",
          "last-modified": "Mon, 01 Jan 2024 00:00:00 GMT",
        }),
      ),
    );
    const info = await bucket.file("hello.txt").info();
    expect(info).not.toBeNull();
    expect(info!.type).toBe("text/plain");
    expect(info!.size).toBe(5);
  });

  it("returns exists: false for a missing file (404)", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(null, 404)));
    const info = await bucket.file("nonexistent.txt").info();
    expect(info).toBeNull();
  });
});

describe("R2 file().exists()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns true for an existing file", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    mockFetch(() =>
      Promise.resolve(makeResponse(null, 200, { "content-length": "5" })),
    );
    expect(await bucket.file("hello.txt").exists()).toBe(true);
  });

  it("returns false for a non-existing file", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(null, 404)));
    expect(await bucket.file("nonexistent.txt").exists()).toBe(false);
  });
});

describe("R2 file().text()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("throws on non-OK response", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse("Not Found", 404)));
    await expect(bucket.file("missing.txt").text()).rejects.toThrow(
      "R2 GET error: 404",
    );
  });
});

describe("R2 file().write()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends a PUT request with string content", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    let capturedMethod: string | undefined;
    let capturedBody: BodyInit | null | undefined;

    mockFetch((_, init) => {
      capturedMethod = init?.method;
      capturedBody = init?.body;
      return Promise.resolve(makeResponse(null, 200));
    });

    await bucket.file("hello.txt").write("hello world");
    expect(capturedMethod).toBe("PUT");
    expect(new TextDecoder().decode(capturedBody as Uint8Array)).toBe(
      "hello world",
    );
  });

  it("throws on non-OK response", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(null, 403)));
    await expect(bucket.file("hello.txt").write("data")).rejects.toThrow(
      "R2 PUT error: 403",
    );
  });
});

describe("R2 file().delete()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends a DELETE request", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    let capturedMethod: string | undefined;
    mockFetch((_, init) => {
      capturedMethod = init?.method;
      return Promise.resolve(makeResponse(null, 204));
    });
    await bucket.file("hello.txt").delete();
    expect(capturedMethod).toBe("DELETE");
  });

  it("accepts 204 No Content as success", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(null, 204)));
    const deleted = await bucket.file("hello.txt").delete();
    expect(deleted.path).toBe("hello.txt");
  });

  it("throws on error responses", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(null, 403)));
    await expect(bucket.file("hello.txt").delete()).rejects.toThrow(
      "R2 DELETE error: 403",
    );
  });
});

describe("R2 file().publicUrl()", () => {
  it("returns null without a configured public domain", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    expect(await bucket.file("path/to/file.txt").publicUrl()).toBeNull();
  });

  it("uses the publicUrl config option (trailing slash normalized)", async () => {
    const bucket = CloudflareR2(TEST_NAME, {
      ...TEST_CONFIG,
      publicUrl: "https://cdn.example.com/",
    });
    expect(await bucket.file("path/to/file.txt").publicUrl()).toBe(
      "https://cdn.example.com/path/to/file.txt",
    );
  });

  it("is inherited by folders and list-style handles", async () => {
    const bucket = CloudflareR2(TEST_NAME, {
      ...TEST_CONFIG,
      publicUrl: "https://cdn.example.com",
    });
    expect(await bucket.folder("img").file("a.png").publicUrl()).toBe(
      "https://cdn.example.com/img/a.png",
    );
  });
});

describe("R2 file().signedUrl()", () => {
  it("returns a presigned GET URL", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    const url = await bucket.file("file.txt").signedUrl({ expires: 3600 });
    expect(url).toContain("X-Amz-Signature");
    expect(url).toContain("X-Amz-Expires=3600");
  });

  it("accepts string duration", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    const url = await bucket.file("file.txt").signedUrl({ expires: "30min" });
    expect(url).toContain("X-Amz-Expires=1800");
  });
});

describe("R2 file().uploadUrl()", () => {
  it("returns a presigned PUT URL", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    const url = await bucket.file("file.txt").uploadUrl({ expires: 3600 });
    expect(url).toContain("X-Amz-Signature");
    expect(url).toContain("X-Amz-Expires=3600");
  });
});

describe("R2 bucket.delete()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends a POST DeleteObjects request", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    const requests: { url: string; method: string }[] = [];

    mockFetch((url, init) => {
      requests.push({ url, method: init?.method ?? "" });
      if ((init?.method ?? "").toUpperCase() !== "POST") {
        return Promise.resolve(makeResponse(R2_LIST_XML));
      }
      const deleted = `<DeleteResult><Deleted><Key>hello.txt</Key></Deleted><Deleted><Key>data/world.json</Key></Deleted></DeleteResult>`;
      return Promise.resolve(makeResponse(deleted));
    });

    const deleted = await bucket.delete(/./);
    const deleteReq = requests.find((r) => r.url.includes("delete="));
    expect(deleteReq).toBeDefined();
    expect(deleted.length).toBe(2);
  });

  it("returns the deleted file objects", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    mockFetch((_, init) => {
      if ((init?.method ?? "").toUpperCase() !== "POST") {
        return Promise.resolve(makeResponse(R2_LIST_XML));
      }
      const deleted = `<DeleteResult><Deleted><Key>hello.txt</Key></Deleted><Deleted><Key>data/world.json</Key></Deleted></DeleteResult>`;
      return Promise.resolve(makeResponse(deleted));
    });

    const deleted = await bucket.delete(/./);
    expect(deleted.map((f) => f.path)).toEqual([
      "hello.txt",
      "data/world.json",
    ]);
  });

  it("returns empty array when no files match filter", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    const emptyXml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>`;
    mockFetch(() => Promise.resolve(makeResponse(emptyXml)));
    const deleted = await bucket.delete(/\.nonexistent$/);
    expect(deleted).toEqual([]);
  });
});

describe("R2 file().copyTo()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends a PUT with x-amz-copy-source header", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    let capturedMethod: string | undefined;
    let capturedCopySource: string | undefined;
    mockFetch((_, init) => {
      capturedMethod = init?.method;
      capturedCopySource =
        new Headers(init?.headers).get("x-amz-copy-source") ?? undefined;
      return Promise.resolve(makeResponse("<CopyObjectResult/>"));
    });
    await bucket.file("src.txt").copyTo("dst.txt");
    expect(capturedMethod).toBe("PUT");
    expect(capturedCopySource).toContain("src.txt");
  });
});

describe("R2 file().moveTo()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("copies then deletes the original", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    const methods: string[] = [];
    mockFetch((_, init) => {
      methods.push(init?.method ?? "GET");
      return Promise.resolve(
        init?.method === "DELETE"
          ? makeResponse(null, 204)
          : makeResponse("<CopyObjectResult/>"),
      );
    });
    await bucket.file("src.txt").moveTo("dst.txt");
    expect(methods).toContain("PUT");
    expect(methods).toContain("DELETE");
  });
});

describe("R2 file().rename()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("renames within the same directory", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    const capturedUrls: string[] = [];
    mockFetch((url, init) => {
      capturedUrls.push(url as string);
      return Promise.resolve(
        init?.method === "DELETE"
          ? makeResponse(null, 204)
          : makeResponse("<CopyObjectResult/>"),
      );
    });
    await bucket.file("dir/old.txt").rename("new.txt");
    expect(capturedUrls.some((u) => u.includes("dir/new.txt"))).toBe(true);
  });

  it("throws when given a name with a slash", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    await expect(
      bucket.file("dir/old.txt").rename("sub/new.txt"),
    ).rejects.toThrow("rename() cannot change directory");
  });
});

describe("R2 file() pipe operations", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("can pipe a web stream to writable and send PUT", async () => {
    const bucket = CloudflareR2(TEST_NAME, TEST_CONFIG);
    let capturedMethod: string | undefined;
    let capturedBody: Uint8Array | undefined;

    mockFetch((_, init) => {
      capturedMethod = init?.method;
      capturedBody = init?.body as Uint8Array;
      return Promise.resolve(makeResponse(null, 200));
    });

    const text = "streamed content";
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });

    await readable.pipeTo(bucket.file("out.txt").writable() as WritableStream);
    expect(capturedMethod).toBe("PUT");
    expect(Buffer.from(capturedBody!).toString("utf-8")).toBe(text);
  });
});
