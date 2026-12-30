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
