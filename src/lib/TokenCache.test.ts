import { TokenCache } from "./TokenCache.ts";

describe("TokenCache", () => {
  it("shares one request between concurrent callers", async () => {
    let calls = 0;
    const cache = new TokenCache("TEST", async () => {
      await new Promise((r) => setTimeout(r, 1));
      return [`token-${++calls}`, Date.now() + 60_000];
    });
    const tokens = await Promise.all([cache.get(), cache.get(), cache.get()]);
    expect(tokens).toEqual(["token-1", "token-1", "token-1"]);
    expect(await cache.get()).toBe("token-1");
    expect(calls).toBe(1);
  });

  it("does not wait for the login of another request on Workers", async () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
    Object.defineProperty(globalThis, "navigator", {
      value: { userAgent: "Cloudflare-Workers" },
      configurable: true,
    });
    try {
      let calls = 0;
      const cache = new TokenCache("TEST", async () => {
        // The request that started it ended, so it never settles.
        if (++calls === 1) await new Promise(() => {});
        return [`token-${calls}`, Date.now() + 60_000];
      });
      void cache.get();
      expect(await cache.get()).toBe("token-2");
      expect(await cache.get()).toBe("token-2");
      expect(calls).toBe(2);
    } finally {
      Object.defineProperty(globalThis, "navigator", before);
    }
  });

  it("tries again after a failure and once expired", async () => {
    let calls = 0;
    const cache = new TokenCache("TEST", async () => {
      if (++calls === 1) throw new Error("offline");
      return [`token-${calls}`, Date.now() - 1];
    });
    const failed = await Promise.allSettled([cache.get(), cache.get()]);
    expect(failed.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(calls).toBe(1);
    expect(await cache.get()).toBe("token-2");
    expect(await cache.get()).toBe("token-3");
  });
});
