import { atSize, composeRange, type ByteRange } from "./range.ts";

describe("slices of slices", () => {
  it("match Blob.slice() for every combination", () => {
    const text = "0123456";
    const cuts = [undefined, -9, -7, -3, -1, 0, 1, 4, 7, 9, NaN, -0.5, 1.7];
    const slices = cuts.flatMap((start) =>
      cuts.map((end) => [start ?? 0, end] as const),
    );
    const wrong: unknown[] = [];
    for (const a of slices)
      for (const b of slices) {
        let range: ByteRange | null = null;
        for (const [start, end] of [a, b])
          range = composeRange(range, start, end);
        const { start, end } = atSize(range!, text.length);
        // Text slices take their numbers the same way.
        const expected = text.slice(...a).slice(...b);
        if (text.slice(start, end) !== expected) wrong.push([a, b]);
      }
    expect(wrong).toEqual([]);
  });

  it("take Infinity on either side", () => {
    const at = (start: number, end?: number) =>
      atSize(composeRange(null, start, end), 5);
    expect(at(-Infinity)).toEqual({ start: 0, end: 5 });
    expect(at(-2, Infinity)).toEqual({ start: 3, end: 5 });
    expect(at(0, -Infinity)).toEqual({ start: 0, end: 0 });
  });
});
