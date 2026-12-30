// The one path every provider request takes, so the retry policy and the
// error shape are asserted here rather than seven times.
import BucketError from "./BucketError.ts";
import { Http, checkStatus } from "./http.ts";
import { makeResponse, mockFetch, restoreFetch } from "../../test/helpers.ts";

const http = () =>
  new Http({
    provider: "TEST",
    authorize: (req) => ({
      ...req,
      headers: { ...req.headers, Authorization: "signed" },
    }),
  });

const codeOf = async (fn: () => unknown) => {
  try {
    await fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return undefined;
};

describe("Http.send", () => {
  restoreFetch();

  it("authorizes every request", async () => {
    let seen: Record<string, string> = {};
    mockFetch((_url, init) => {
      seen = init?.headers as Record<string, string>;
      return Promise.resolve(makeResponse("ok"));
    });
    await http().send("GET", "https://example.com/a");
    expect(seen.Authorization).toBe("signed");
  });

  it("turns a bad status into a BucketError with the provider and status", async () => {
    mockFetch(() => Promise.resolve(makeResponse("nope", 403)));
    let err: any;
    try {
      await http().send("GET", "https://example.com/a", { what: "GET" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BucketError);
    expect(err.status).toBe(403);
    expect(err.provider).toBe("TEST");
    expect(err.code).toBe("FORBIDDEN");
    expect(err.message).toContain("TEST GET error: 403");
  });

  it("accepts the statuses a caller allows", async () => {
    mockFetch(() => Promise.resolve(makeResponse(null, 404)));
    const res = await http().send("DELETE", "https://example.com/a", {
      ok: [404],
    });
    expect(res.status).toBe(404);
  });

  it("returns a refused response when raw is set", async () => {
    mockFetch(() => Promise.resolve(makeResponse("boom", 400)));
    const url = "https://example.com/a";
    const res = await http().send("GET", url, { raw: true });
    expect(res.status).toBe(400);
    mockFetch(() => Promise.resolve(makeResponse("busy", 503)));
    const send = () => http().send("GET", url, { raw: true, tries: 1 });
    expect(await codeOf(send)).toBe("UNKNOWN");
  });
});

describe("Http retries", () => {
  restoreFetch();

  for (const status of [408, 503])
    it(`retries a ${status} and succeeds`, async () => {
      let calls = 0;
      mockFetch(() => {
        calls++;
        return Promise.resolve(
          calls < 3 ? makeResponse("busy", status) : makeResponse("ok"),
        );
      });
      const res = await http().send("GET", "https://example.com/a");
      expect(await res.text()).toBe("ok");
      expect(calls).toBe(3);
    });

  it("gives up after the configured attempts, surfacing the last status", async () => {
    let calls = 0;
    mockFetch(() => {
      calls++;
      return Promise.resolve(makeResponse("busy", 503));
    });
    expect(
      await codeOf(() =>
        http().send("POST", "https://example.com/a", { tries: 2 }),
      ),
    ).toBe("UNKNOWN");
    expect(calls).toBe(2);
  });

  it("retries only the statuses that it was told", async () => {
    let calls = 0;
    const answers = [429, 503, 500, 200];
    mockFetch(async () => makeResponse("x", answers[calls++]));
    const options = { tries: 5, retryOn: [429, 503] };
    const send = () => http().send("POST", "https://example.com/a", options);
    expect(await codeOf(send)).toBe("UNKNOWN");
    expect(calls).toBe(3);
  });

  it("does not retry a login that fails, even for a moment", async () => {
    let logins = 0;
    let calls = 0;
    mockFetch(async () => makeResponse("", calls++ ? 200 : 401));
    const fail = async (): Promise<never> => {
      logins++;
      throw new BucketError("busy", { status: 503 });
    };
    const url = "https://example.com/a";
    const failing = new Http({ provider: "TEST", authorize: fail });
    expect(await codeOf(() => failing.get(url))).toBe("UNKNOWN");
    expect([logins, calls]).toEqual([1, 0]);
    const expired = new Http({
      provider: "TEST",
      authorize: (req) => req,
      refresh: fail,
    });
    expect(await codeOf(() => expired.get(url))).toBe("UNKNOWN");
    expect([logins, calls]).toEqual([2, 1]);
  });

  it("refreshes the login once, without spending a try", async () => {
    let calls = 0;
    let refreshes = 0;
    mockFetch(async () => makeResponse("", calls++ ? 200 : 401));
    const expired = new Http({
      provider: "TEST",
      authorize: (req) => req,
      refresh: async () => void refreshes++,
    });
    await expired.post("https://example.com/a");
    expect([calls, refreshes]).toEqual([2, 1]);
    mockFetch(async () => makeResponse("", (calls++, 401)));
    calls = 0;
    const send = () => expired.post("https://example.com/a");
    // The new login worked, so what is missing is the permission.
    expect(await codeOf(send)).toBe("FORBIDDEN");
    expect(calls).toBe(2);
  });

  it("retries a network failure", async () => {
    let calls = 0;
    mockFetch(() => {
      calls++;
      if (calls === 1) return Promise.reject(new TypeError("network down"));
      return Promise.resolve(makeResponse("ok"));
    });
    const res = await http().send("GET", "https://example.com/a");
    expect(await res.text()).toBe("ok");
    expect(calls).toBe(2);
  });

  it("does not retry a 4xx, which will fail again the same way", async () => {
    let calls = 0;
    mockFetch(() => {
      calls++;
      return Promise.resolve(makeResponse("nope", 403));
    });
    await codeOf(() => http().send("GET", "https://example.com/a"));
    expect(calls).toBe(1);
  });

  it("does not retry a POST, which may not be replayable", async () => {
    let calls = 0;
    mockFetch(() => {
      calls++;
      return Promise.resolve(makeResponse("busy", 503));
    });
    await codeOf(() => http().send("POST", "https://example.com/a"));
    expect(calls).toBe(1);
  });

  it("never retries an abort, however transient it looks", async () => {
    let calls = 0;
    mockFetch(() => {
      calls++;
      return Promise.resolve(makeResponse("busy", 503));
    });
    expect(
      await codeOf(() =>
        http().send("GET", "https://example.com/a", {
          signal: AbortSignal.abort(),
        }),
      ),
    ).toBe("ABORTED");
    expect(calls).toBe(0);
  });
});

describe("checkStatus", () => {
  it("passes 2xx and the allowed statuses through", async () => {
    const ok = makeResponse("a", 204);
    expect(await checkStatus(ok, "TEST", "GET")).toBe(ok);
    const gone = makeResponse(null, 404);
    expect(await checkStatus(gone, "TEST", "DELETE", [404])).toBe(gone);
  });

  it("maps the status onto a code", async () => {
    for (const [status, code] of [
      [404, "NOT_FOUND"],
      [401, "UNAUTHORIZED"],
      [403, "FORBIDDEN"],
      [409, "CONFLICT"],
    ] as const) {
      try {
        await checkStatus(makeResponse(null, status), "TEST", "GET");
        throw new Error("should have thrown");
      } catch (err) {
        expect(`${status}: ${(err as BucketError).code}`).toBe(
          `${status}: ${code}`,
        );
      }
    }
  });
});
