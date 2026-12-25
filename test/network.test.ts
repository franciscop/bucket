// A connection can fail before the answer or while reading it. Both have to come
// out as BucketError, from every provider and every way of reading.
import { Azure, B2, BucketError, FS, GCS, R2, S3 } from "../src/index.ts";
import { caught, makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

const keys = { id: "x", secret: "y" };
const make = {
  S3: () => S3("b", keys),
  R2: () => R2("b", { ...keys, account: "a", url: "" }),
  GCS: () => GCS("b", { anonymous: true }),
  Azure: () => Azure("c", { account: "a", key: "eA==", url: "" }),
  B2: () => B2("b", keys),
};
const LOGIN = JSON.stringify({
  accountId: "a",
  authorizationToken: "t",
  apiUrl: "https://api.example",
  downloadUrl: "https://dl.example",
  allowed: { bucketId: "id", bucketName: "b" },
});

const mockRequests = (answer: (init?: RequestInit) => Response) =>
  mockFetch(async (url, init) =>
    url.includes("b2_authorize_account") ? makeResponse(LOGIN) : answer(init),
  );

const drain = async (stream: AsyncIterable<unknown>) => {
  for await (const _ of stream);
};
const reads = {
  text: (f: any, o?: any) => f.text(o),
  json: (f: any, o?: any) => f.json(o),
  bytes: (f: any, o?: any) => f.bytes(o),
  blob: (f: any, o?: any) => f.blob(o),
  stream: (f: any, o?: any) => drain(f.stream(o)),
  nodeReadable: (f: any, o?: any) => drain(f.nodeReadable(o)),
};

for (const [name, bucket] of Object.entries(make)) {
  describe(`${name} connection failures`, () => {
    restoreFetch();

    it("are NETWORK when there is no answer", async () => {
      const lost = new TypeError("fetch failed");
      mockRequests(() => {
        throw lost;
      });
      const file = bucket().file("a.txt");
      for (const run of [
        () => file.text(),
        () => file.stream().getReader().read(),
        () => file.info(),
        () => bucket().list(),
      ]) {
        const err = await caught(run);
        expect(err).toBeInstanceOf(BucketError);
        expect(err.code).toBe("NETWORK");
        expect(err.message).toContain("fetch failed");
        expect(err.cause).toBe(lost);
      }
    }, 20000);

    it("are NETWORK when the answer is cut short", async () => {
      const cut = new TypeError("terminated");
      mockRequests(() => {
        let sent = false;
        const body = new ReadableStream({
          pull(controller) {
            if (sent) return controller.error(cut);
            sent = true;
            controller.enqueue(new Uint8Array(3));
          },
        });
        return new Response(body);
      });
      for (const [method, read] of Object.entries(reads)) {
        const err = await caught(() => read(bucket().file("a.txt")));
        expect(`${method}: ${err?.code}`).toBe(`${method}: NETWORK`);
        expect(err).toBeInstanceOf(BucketError);
      }
      expect((await caught(() => bucket().list()))?.code).toBe("NETWORK");
    });

    it("are ABORTED when aborted while reading", async () => {
      for (const [method, read] of Object.entries(reads)) {
        const controller = new AbortController();
        const { signal } = controller;
        mockRequests((init) => {
          const body = new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(3));
              init?.signal?.addEventListener("abort", () =>
                c.error(init.signal!.reason),
              );
            },
          });
          return new Response(body);
        });
        setTimeout(() => controller.abort(), 5);
        const err = await caught(() =>
          read(bucket().file("a.txt"), { signal }),
        );
        expect(`${method}: ${err?.code} ${err?.name}`).toBe(
          `${method}: ABORTED AbortError`,
        );
        expect(err).toBeInstanceOf(BucketError);
      }
    });

    it("leave invalid JSON as a SyntaxError", async () => {
      mockRequests(() => makeResponse("not json"));
      const err = await caught(() => bucket().file("a.json").json());
      expect(err).toBeInstanceOf(SyntaxError);
    });
  });
}

describe("credentials that cannot be fetched", () => {
  restoreFetch();

  it("are NETWORK errors too", async () => {
    mockFetch(async () => {
      throw new TypeError("fetch failed");
    });
    for (const bucket of [B2("b", keys), Azure("c", { account: "a", url: "" })])
      expect((await caught(() => bucket.list()))?.code).toBe("NETWORK");
  });
});

it("aborting a FS stream is ABORTED", async () => {
  const file = FS("./test/scratch/network").file("big.bin");
  await file.write(new Uint8Array(1 << 20));
  for (const method of ["stream", "nodeReadable"] as const) {
    const controller = new AbortController();
    const { signal } = controller;
    const err = await caught(async () => {
      for await (const _ of file[method]({ signal }) as any) controller.abort();
    });
    expect(`${err?.code} ${err?.name}`).toBe("ABORTED AbortError");
    expect(err).toBeInstanceOf(BucketError);
  }
  await file.remove();
});
