// Which requests are tried again after a temporary failure, and how many times.
import { B2, S3 } from "../src/index.ts";
import {
  b2Login,
  caught,
  makeResponse,
  mockFetch,
  restoreFetch,
  skipWaits,
} from "./helpers.ts";

const s3 = () => S3("b", { id: "x", secret: "y", url: "https://s3.example" });
const b2 = () => B2("b", { id: "x", secret: "y" });
const large = new Uint8Array(9 * 1024 * 1024);

describe("trying again", () => {
  restoreFetch();
  skipWaits();

  it("deletes the files on S3 after a 503", async () => {
    let calls = 0;
    mockFetch(async (_, init) => {
      if (init?.method !== "POST")
        return makeResponse(
          "<ListBucketResult><Contents><Key>a</Key></Contents></ListBucketResult>",
        );
      return calls++
        ? makeResponse("<Deleted><Key>a</Key></Deleted>")
        : makeResponse("", 503);
    });
    expect(await s3().delete(/./)).toHaveLength(1);
    expect(calls).toBe(2);
  });

  for (const [name, busy] of Object.entries({
    "a 503": () => makeResponse("", 503),
    "a 200 with an error": () =>
      makeResponse("<Error><Code>SlowDown</Code></Error>"),
  })) {
    it(`copies on S3 after ${name}`, async () => {
      const sent: string[] = [];
      mockFetch(async (_, init) => {
        sent.push(init!.method!);
        return sent.length < 3 ? busy() : makeResponse("<CopyObjectResult/>");
      });
      await s3().file("a.txt").moveTo("b.txt");
      expect(sent).toEqual(["PUT", "PUT", "PUT", "DELETE"]);
    });

    it(`copies up to 3 times on S3 with ${name}`, async () => {
      const sent: string[] = [];
      mockFetch(async (_, init) => {
        sent.push(init!.method!);
        return busy();
      });
      const err = await caught(() => s3().file("a.txt").moveTo("b.txt"));
      expect(err.status).toBe(503);
      expect(sent).toEqual(["PUT", "PUT", "PUT"]);
    });
  }

  it("treats a timeout of the runtime as a failed connection", async () => {
    let calls = 0;
    mockFetch(async () => {
      calls++;
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    const err = await caught(() => s3().file("a.txt").text());
    expect(err.code).toBe("NETWORK");
    expect(calls).toBe(3);
  });

  it("still reports your own timeout as ABORTED", async () => {
    mockFetch(
      (_, init) =>
        new Promise((_resolve, reject) => {
          const { signal } = init!;
          signal!.addEventListener("abort", () => reject(signal!.reason));
        }),
    );
    const signal = AbortSignal.timeout(10);
    const err = await caught(() => s3().file("a.txt").text({ signal }));
    expect(err).toMatchObject({ code: "ABORTED", name: "TimeoutError" });
  });

  it("asks Backblaze for an upload URL up to 5 times", async () => {
    let calls = 0;
    mockFetch(async (url) => {
      if (url.includes("b2_authorize_account")) return Response.json(b2Login());
      calls++;
      return makeResponse("", 503);
    });
    const err = await caught(() => b2().file("a.txt").write("x"));
    expect(err.status).toBe(503);
    expect(calls).toBe(5);
  });

  /** Finishes a large upload, with `answer` for each try. */
  const finish = async (answer: (n: number) => Response, failures = 0) => {
    const count = { finish: 0, cancel: 0 };
    mockFetch(async (url) => {
      if (url.includes("b2_authorize_account")) return Response.json(b2Login());
      if (url.includes("b2_finish_large_file")) return answer(++count.finish);
      if (url.includes("b2_cancel_large_file") && ++count.cancel <= failures)
        return makeResponse("", 500);
      return Response.json({
        fileId: "f",
        uploadUrl: "https://up.example",
        authorizationToken: "u",
      });
    });
    const err = await caught(() => b2().file("a.bin").write(large));
    return { ...count, status: err?.status };
  };

  it("finishes a large Backblaze upload after a 503", async () => {
    const result = await finish((n) =>
      n < 3 ? makeResponse("", 503) : Response.json({}),
    );
    expect(result).toEqual({ finish: 3, cancel: 0, status: undefined });
  });

  it("does not repeat one that Backblaze may have finished", async () => {
    const result = await finish(() => makeResponse("", 500));
    expect(result).toEqual({ finish: 1, cancel: 1, status: 500 });
  });

  it("cancels it again if that fails, or its parts would be billed", async () => {
    const result = await finish(() => makeResponse("", 500), 1);
    expect(result).toEqual({ finish: 1, cancel: 2, status: 500 });
  });
});
