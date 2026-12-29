import { expiresIn } from "./expires.ts";

describe("expiresIn", () => {
  it("reads numbers and durations as seconds", () => {
    expect(expiresIn({ expires: 60 })).toBe(60);
    expect(expiresIn({ expires: "60" })).toBe(60);
    expect(expiresIn({ expires: "5min" })).toBe(300);
    expect(expiresIn({ expires: "1 hour" })).toBe(3600);
  });

  it("rounds up to whole seconds", () => {
    expect(expiresIn({ expires: 1.5 })).toBe(2);
    expect(expiresIn({ expires: "1ms" })).toBe(1);
    expect(expiresIn({ expires: "0.5min" })).toBe(30);
  });

  it("defaults to an hour", () => {
    expect(expiresIn()).toBe(3600);
    expect(expiresIn({})).toBe(3600);
  });

  it.each(["5 minuts", "1h30m", "", "0", "-1h", 0, -60, NaN])(
    "refuses %p",
    (expires) => {
      expect(() => expiresIn({ expires })).toThrow(/expires/);
    },
  );
});
