// This test only covers the things specific for this bucket;
// any shared API test is under test/index.test.ts at the root

import S3 from "./index.ts";
import BucketError from "../lib/BucketError.ts";
import {
  caught,
  makeResponse,
  mockFetch,
  skipWaits,
} from "../../test/helpers.ts";

skipWaits();

// All tests use mocked fetch, no real credentials needed.

const TEST_BUCKET = "test-bucket";
const TEST_CONFIG = {
  id: "test-id",
  secret: "test-secret",
  region: "us-east-1",
};

const S3_LIST_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <Name>test-bucket</Name>
  <Prefix></Prefix>
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>hello.txt</Key>
    <ETag>"abc123def456"</ETag>
    <Size>5</Size>
    <LastModified>2024-01-01T00:00:00.000Z</LastModified>
    <StorageClass>STANDARD</StorageClass>
  </Contents>
  <Contents>
    <Key>data/world.json</Key>
    <ETag>"def456abc123"</ETag>
    <Size>25</Size>
    <LastModified>2024-01-02T00:00:00.000Z</LastModified>
    <StorageClass>STANDARD</StorageClass>
  </Contents>
</ListBucketResult>`;

describe("S3 bucket info", () => {
  it("returns correct bucket info", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const info = await bucket.info();
    expect(info.name).toBe(TEST_BUCKET);
    expect(info.type).toBe("S3");
    expect(info.url).toBeDefined();
  });

  it("uses the correct default endpoint format", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const info = await bucket.info();
    expect(info.url).toBe(`https://${TEST_BUCKET}.s3.us-east-1.amazonaws.com`);
  });

  it("appends the bucket to a custom endpoint", async () => {
    const bucket = S3(TEST_BUCKET, {
      ...TEST_CONFIG,
      url: "https://custom.endpoint.com",
    });
    const info = await bucket.info();
    expect(info.url).toBe("https://custom.endpoint.com/test-bucket");
  });
});

describe("S3 endpoint config", () => {
  it("uses the virtual-hosted AWS endpoint with no url", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const info = await bucket.info();
    expect(info.url).toBe("https://test-bucket.s3.us-east-1.amazonaws.com");
  });

  it("goes path-style with an explicit endpoint", async () => {
    const bucket = S3(TEST_BUCKET, {
      ...TEST_CONFIG,
      url: "http://127.0.0.1:9000",
    });
    const info = await bucket.info();
    expect(info.url).toBe("http://127.0.0.1:9000/test-bucket");
  });

  it("normalizes a trailing slash on the endpoint", async () => {
    const bucket = S3(TEST_BUCKET, {
      ...TEST_CONFIG,
      url: "http://127.0.0.1:9000/",
    });
    const info = await bucket.info();
    expect(info.url).toBe("http://127.0.0.1:9000/test-bucket");
  });

  it("throws at construction without a bucket name", () => {
    let code: string | undefined;
    try {
      S3("", TEST_CONFIG);
    } catch (err) {
      code = (err as { code?: string }).code;
    }
    expect(code).toBe("INVALID_CONFIG");
  });
});

describe("S3 list()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("parses S3 XML list response correctly", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(S3_LIST_XML)));
    const files = await bucket.list();
    expect(files.length).toBe(2);
  });

  it("returns correct file names and paths", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(S3_LIST_XML)));
    const files = await bucket.list();
    expect(files[0].name).toBe("hello.txt");
    expect(files[0].path).toBe("hello.txt");
    expect(files[1].name).toBe("world.json");
    expect(files[1].path).toBe("data/world.json");
  });

  it("handles empty bucket", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const emptyXml = `<?xml version="1.0"?>
<ListBucketResult><Name>test</Name><IsTruncated>false</IsTruncated></ListBucketResult>`;
    mockFetch(() => Promise.resolve(makeResponse(emptyXml)));
    const files = await bucket.list();
    expect(files).toEqual([]);
  });

  it("throws on non-OK response", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse("AccessDenied", 403)));
    await expect(bucket.list()).rejects.toThrow("S3 list error: 403");
  });

  it("follows pagination across multiple pages", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const page1 = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>token-page-2</NextContinuationToken>
  <Contents><Key>file-a.txt</Key></Contents>
  <Contents><Key>file-b.txt</Key></Contents>
</ListBucketResult>`;
    const page2 = `<?xml version="1.0" encoding="UTF-8"?>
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

describe("S3 file().info()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns exists: true for an existing file", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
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
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(null, 404)));

    const info = await bucket.file("nonexistent.txt").info();
    expect(info).toBeNull();
  });
});

describe("S3 file().exists()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns true for an existing file", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    mockFetch(() =>
      Promise.resolve(
        makeResponse(null, 200, {
          "content-type": "text/plain",
          "content-length": "5",
          "last-modified": "Mon, 01 Jan 2024 00:00:00 GMT",
        }),
      ),
    );
    expect(await bucket.file("hello.txt").exists()).toBe(true);
  });

  it("returns false for a non-existing file", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(null, 404)));
    expect(await bucket.file("nonexistent.txt").exists()).toBe(false);
  });
});

describe("S3 file().text()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("throws on non-OK response", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse("Not Found", 404)));
    await expect(bucket.file("missing.txt").text()).rejects.toThrow(
      "S3 GET error: 404",
    );
  });
});

describe("S3 file().write()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends a PUT request with string content", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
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
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(null, 403)));
    await expect(bucket.file("hello.txt").write("data")).rejects.toThrow(
      "S3 PUT error: 403",
    );
  });
});

describe("S3 file().delete()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends a DELETE request", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    let capturedMethod: string | undefined;

    mockFetch((_, init) => {
      capturedMethod = init?.method;
      return Promise.resolve(makeResponse(null, 204));
    });

    await bucket.file("hello.txt").delete();
    expect(capturedMethod).toBe("DELETE");
  });

  it("accepts 204 No Content as success", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(null, 204)));
    const deleted = await bucket.file("hello.txt").delete();
    expect(deleted.path).toBe("hello.txt");
  });

  it("throws on error responses", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    mockFetch(() => Promise.resolve(makeResponse(null, 403)));
    await expect(bucket.file("hello.txt").delete()).rejects.toThrow(
      "S3 DELETE error: 403",
    );
  });
});

describe("S3 bucket.delete()", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends a POST DeleteObjects request", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const requests: { url: string; method: string }[] = [];

    mockFetch((url, init) => {
      requests.push({ url, method: init?.method ?? "" });
      if ((init?.method ?? "").toUpperCase() === "GET") {
        return Promise.resolve(makeResponse(S3_LIST_XML));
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
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);

    mockFetch((_, init) => {
      if ((init?.method ?? "").toUpperCase() !== "POST") {
        return Promise.resolve(makeResponse(S3_LIST_XML));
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
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const emptyXml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>`;
    mockFetch(() => Promise.resolve(makeResponse(emptyXml)));

    const deleted = await bucket.delete(/\.nonexistent$/);
    expect(deleted).toEqual([]);
  });

  it("batches deletions across paginated list", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const page1 = `<?xml version="1.0"?>
<ListBucketResult>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok</NextContinuationToken>
  <Contents><Key>a.txt</Key></Contents>
</ListBucketResult>`;
    const page2 = `<?xml version="1.0"?>
<ListBucketResult>
  <IsTruncated>false</IsTruncated>
  <Contents><Key>b.txt</Key></Contents>
</ListBucketResult>`;

    let listCalls = 0;
    mockFetch((_url, init) => {
      if ((init?.method ?? "GET").toUpperCase() !== "POST") {
        return Promise.resolve(makeResponse(++listCalls === 1 ? page1 : page2));
      }
      const deletedXml = `<DeleteResult><Deleted><Key>a.txt</Key></Deleted><Deleted><Key>b.txt</Key></Deleted></DeleteResult>`;
      return Promise.resolve(makeResponse(deletedXml));
    });

    const deleted = await bucket.delete(/./);
    expect(deleted.length).toBe(2);
  });
});

describe("S3 file() pipe operations", () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("can pipe a web stream to a writable and send PUT", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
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

describe("S3 file().copyTo()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends a PUT with x-amz-copy-source header", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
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

describe("S3 file().moveTo()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("copies then deletes the original", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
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

  it("keeps the original when the copy fails inside a 200", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const methods: string[] = [];
    mockFetch((_, init) => {
      methods.push(init?.method ?? "GET");
      return Promise.resolve(
        makeResponse(
          "<Error><Code>InternalError</Code><Message>Try again</Message></Error>",
        ),
      );
    });
    const err = await caught(() => bucket.file("src.txt").moveTo("dst.txt"));
    expect(err).toBeInstanceOf(BucketError);
    expect(err.provider).toBe("S3");
    expect(err.message).toBe("S3 COPY error: Try again");
    expect(methods).toEqual(["PUT", "PUT", "PUT"]);
  });
});

describe("S3 file().rename()", () => {
  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("renames within the same directory", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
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
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    await expect(
      bucket.file("dir/old.txt").rename("sub/new.txt"),
    ).rejects.toThrow("rename() cannot change directory");
  });
});

describe("S3 file().publicUrl()", () => {
  it("returns the correct S3 URL", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const url = await bucket.file("path/to/file.txt").publicUrl();
    expect(url).toContain(TEST_BUCKET);
    expect(url).toContain("path/to/file.txt");
  });
});

describe("S3 file().signedUrl()", () => {
  it("returns a presigned GET URL", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const url = await bucket.file("file.txt").signedUrl({ expires: 3600 });
    expect(url).toContain("X-Amz-Signature");
    expect(url).toContain("X-Amz-Expires=3600");
  });

  it("accepts string duration", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const url = await bucket.file("file.txt").signedUrl({ expires: "30min" });
    expect(url).toContain("X-Amz-Expires=1800");
  });
});

describe("S3 file().uploadUrl()", () => {
  it("returns a presigned PUT URL", async () => {
    const bucket = S3(TEST_BUCKET, TEST_CONFIG);
    const url = await bucket.file("file.txt").uploadUrl({ expires: 3600 });
    expect(url).toContain("X-Amz-Signature");
    expect(url).toContain("X-Amz-Expires=3600");
  });
});
