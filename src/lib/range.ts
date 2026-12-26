// Byte-range support for file.slice(). `end` is exclusive (like Blob.slice);
// undefined means "to EOF". Ranges compose: slicing a slice offsets into the
// parent. Reads translate a range to an HTTP `Range` header (remote backends)
// or to positional reads (filesystem); info() reports the clamped slice length.

export interface ByteRange {
  start: number;
  end?: number; // exclusive; undefined = to end of file
  /** Slices to take from there once the size is known, as they, or one before
   * them, count from the end. */
  cuts?: [start: number, end?: number][];
}

// Like Blob.slice(): NaN is 0 and fractions are dropped.
const offset = (n: number): number =>
  n === -Infinity ? 0 : Math.trunc(n) || 0;

// Combine a parent range with a child slice(start, end?).
export function composeRange(
  base: ByteRange | null,
  start: number,
  end?: number,
): ByteRange {
  const from = offset(start);
  const to = end === undefined || end === Infinity ? undefined : offset(end);
  if (base?.cuts || from < 0 || (to ?? 0) < 0)
    return {
      ...(base ?? { start: 0 }),
      cuts: [...(base?.cuts ?? []), [from, to]],
    };
  const baseStart = base?.start ?? 0;
  const s = baseStart + from;
  let e = base?.end;
  if (to !== undefined) e = Math.min(baseStart + to, e ?? Infinity);
  // Never a negative length, and nothing to read from Infinity
  if (s === Infinity || (e !== undefined && e < s)) e = s;
  return e === undefined ? { start: s } : { start: s, end: e };
}

/** The bytes that a range covers in a file of this size. */
export function atSize(
  range: ByteRange,
  size: number,
): { start: number; end: number } {
  let start = 0;
  let end = size;
  for (const [from, to] of [
    [range.start, range.end] as const,
    ...(range.cuts ?? []),
  ]) {
    const at = (n: number) =>
      n < 0 ? Math.max(start, end + n) : Math.min(end, start + n);
    const next = at(from);
    end = Math.max(next, at(to ?? Infinity));
    start = next;
  }
  return { start, end };
}

// A range that resolves to zero bytes (nothing to read).
export function isEmptyRange(range: ByteRange): boolean {
  return range.end !== undefined && range.end <= range.start;
}

/** Whether it is only the last bytes of a file, which HTTP can ask for. */
export const isTail = ({ start, end, cuts }: ByteRange): boolean =>
  start === 0 &&
  end === undefined &&
  cuts?.length === 1 &&
  cuts[0][0] < 0 &&
  cuts[0][1] === undefined;

/** The header that asks for a range, which must not be empty, and can only
 * count from the end when it is a tail. */
export function rangeHeaders(
  range: ByteRange | null,
  name = "Range",
): Record<string, string> {
  if (!range) return {};
  if (range.cuts) return { [name]: `bytes=${range.cuts[0][0]}` };
  const last = range.end === undefined ? "" : range.end - 1;
  return { [name]: `bytes=${range.start}-${last}` };
}

// The clamped byte length of a range given the object's full size.
export function rangeSize(range: ByteRange | null, total: number): number {
  if (!range) return total;
  const { start, end } = atSize(range, total);
  return end - start;
}

/** The bytes of a range out of a stream with the whole file. It stops reading
 * at its end. */
export function clip(
  body: ReadableStream<Uint8Array>,
  { start, end = Infinity }: ByteRange,
  fail: (err: unknown) => never,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let at = 0;
  return new ReadableStream({
    async pull(controller) {
      while (at < end) {
        const { done, value } = await reader.read().catch(fail);
        if (done) break;
        const piece = value.subarray(Math.max(start - at, 0), end - at);
        at += value.length;
        if (!piece.length) continue;
        controller.enqueue(piece);
        if (at < end) return;
      }
      controller.close();
      await reader.cancel();
    },
    cancel: (reason) => reader.cancel(reason),
  });
}
