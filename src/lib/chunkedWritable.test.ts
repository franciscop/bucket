// The chunked-upload core used by every remote provider's write path. It
// accumulates up to one part size and only opens a multipart session when the
// body outgrows it, so small uploads stay a single request. Tested against a
// mock target; the provider-specific requests are covered by the emulators.

import chunkedWritable, {
  writeChunked,
  type ChunkedUpload,
} from "./chunkedWritable.ts";

const PART = 100;

function makeTarget(partSize: number | (() => Promise<number>) = PART) {
  const events: string[] = [];
  const buffers: Uint8Array[] = [];
  let single: Uint8Array | null = null;
  let inFlight = 0;
  let maxInFlight = 0;
  let failPart: number | null = null;
  let failFinish = false;
  let partSizeCalls = 0;

  const resolvedPartSize =
    typeof partSize === "function"
      ? async () => {
          partSizeCalls++;
          return partSize();
        }
      : partSize;

  const chunks: ChunkedUpload<string, string> = {
    partSize: resolvedPartSize,
    async start() {
      events.push("start");
      return "CTX";
    },
    async part(ctx, n, data, isLast) {
      if (ctx !== "CTX") throw new Error("wrong ctx");
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      if (n === failPart) throw new Error("part failed");
      buffers.push(data);
      events.push(`part:${n}:${data.length}${isLast ? ":last" : ""}`);
      return `etag-${n}`;
    },
    async finish(_ctx, parts) {
      if (failFinish) throw new Error("finish failed");
      events.push(`finish:${parts.join(",")}`);
    },
    async abort() {
      events.push("abort");
    },
  };
  const put = async (data: Uint8Array) => {
    single = data;
    events.push(`single:${data.length}`);
  };

  return {
    target: { put, chunks },
    events,
    buffers,
    getSingle: () => single,
    maxInFlight: () => maxInFlight,
    setFailPart: (n: number) => (failPart = n),
    setFailFinish: () => (failFinish = true),
    getPartSizeCalls: () => partSizeCalls,
  };
}

// A recognizable byte pattern so reassembly can be verified byte-for-byte
const pattern = (size: number, seed = 0): Uint8Array => {
  const data = new Uint8Array(size);
  for (let i = 0; i < size; i++) data[i] = (seed + i) % 256;
  return data;
};

async function pump(
  w: WritableStream<Uint8Array>,
  chunks: Uint8Array[],
): Promise<void> {
  const writer = w.getWriter();
  for (const chunk of chunks) await writer.write(chunk);
  await writer.close();
}

describe("chunkedWritable: single-shot path", () => {
  it("stays single below the part size and never starts a session", async () => {
    const t = makeTarget();
    await pump(chunkedWritable(t.target), [pattern(30), pattern(20, 30)]);
    expect(t.events).toEqual(["single:50"]);
    expect(Buffer.compare(t.getSingle()!, Buffer.from(pattern(50)))).toBe(0);
  });

  it("a body of exactly one part stays single", async () => {
    const t = makeTarget();
    await pump(chunkedWritable(t.target), [pattern(PART)]);
    expect(t.events).toEqual([`single:${PART}`]);
  });

  it("an empty body is a single empty upload", async () => {
    const t = makeTarget();
    await pump(chunkedWritable(t.target), []);
    expect(t.events).toEqual(["single:0"]);
  });
});

describe("chunkedWritable: without chunks", () => {
  it("puts a body of any size at once", async () => {
    const { target, events } = makeTarget();
    await pump(chunkedWritable({ put: target.put }), [
      pattern(150),
      pattern(90),
    ]);
    await writeChunked({ put: target.put }, pattern(500));
    expect(events).toEqual(["single:240", "single:500"]);
  });

  it("needs neither a finish nor an abort", async () => {
    const { target, events } = makeTarget();
    const { partSize, start, part } = target.chunks;
    const bare = { put: target.put, chunks: { partSize, start, part } };
    await writeChunked(bare, pattern(150));
    const writer = chunkedWritable(bare).getWriter();
    await writer.write(pattern(150));
    await writer.abort();
    const sent = ["start", "part:1:100"];
    expect(events).toEqual([...sent, "part:2:50:last", ...sent]);
  });
});

describe("chunkedWritable: escalation", () => {
  it("escalates past one part and reassembles byte-for-byte", async () => {
    const t = makeTarget();
    const input = pattern(250);
    await pump(chunkedWritable(t.target), [
      input.slice(0, 40),
      input.slice(40, 80),
      input.slice(80, 160),
      input.slice(160),
    ]);
    expect(t.events).toEqual([
      "start",
      "part:1:100",
      "part:2:100",
      "part:3:50:last",
      "finish:etag-1,etag-2,etag-3",
    ]);
    const merged = Buffer.concat(t.buffers);
    expect(Buffer.compare(merged, Buffer.from(input))).toBe(0);
  });

  it("slices a single oversized chunk into exact parts", async () => {
    const t = makeTarget();
    await pump(chunkedWritable(t.target), [pattern(350)]);
    expect(t.events).toEqual([
      "start",
      "part:1:100",
      "part:2:100",
      "part:3:100",
      "part:4:50:last",
      "finish:etag-1,etag-2,etag-3,etag-4",
    ]);
  });

  it("an exact multiple of the part size flags the last full part", async () => {
    const t = makeTarget();
    await pump(chunkedWritable(t.target), [pattern(200)]);
    expect(t.events).toEqual([
      "start",
      "part:1:100",
      "part:2:100:last",
      "finish:etag-1,etag-2",
    ]);
  });

  it("uploads parts sequentially (constant memory, backpressure)", async () => {
    const t = makeTarget();
    await pump(chunkedWritable(t.target), [pattern(550)]);
    expect(t.maxInFlight()).toBe(1);
  });

  it("resolves an async partSize exactly once", async () => {
    const t = makeTarget(async () => PART);
    await pump(chunkedWritable(t.target), [pattern(250)]);
    expect(t.getPartSizeCalls()).toBe(1);
    expect(t.events[0]).toBe("start");
  });
});

describe("chunkedWritable: failure handling", () => {
  it("a failing part aborts the session and never finishes", async () => {
    const t = makeTarget();
    t.setFailPart(2);
    const writer = chunkedWritable(t.target).getWriter();
    let threw = false;
    try {
      await writer.write(pattern(150));
      await writer.write(pattern(150));
      await writer.close();
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(t.events).toEqual(["start", "part:1:100", "abort"]);
  });

  it("a failing finish aborts the session", async () => {
    const t = makeTarget();
    t.setFailFinish();
    const writer = chunkedWritable(t.target).getWriter();
    let threw = false;
    try {
      await writer.write(pattern(250));
      await writer.close();
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(t.events).toContain("abort");
    expect(t.events.filter((e) => e.startsWith("finish"))).toEqual([]);
  });

  it("aborting before escalation uploads nothing at all", async () => {
    const t = makeTarget();
    const writer = chunkedWritable(t.target).getWriter();
    await writer.write(pattern(50));
    await writer.abort(new Error("stop"));
    expect(t.events).toEqual([]); // no put(), no start(), no abort()
  });

  it("aborting after escalation cancels the session", async () => {
    const t = makeTarget();
    const writer = chunkedWritable(t.target).getWriter();
    await writer.write(pattern(150));
    await writer.abort(new Error("stop"));
    expect(t.events).toEqual(["start", "part:1:100", "abort"]);
  });

  it("an erroring source piped in cleans up and rejects", async () => {
    const t = makeTarget();
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(pattern(150));
      },
      pull(c) {
        c.error(new Error("boom"));
      },
    });
    let threw = false;
    try {
      await source.pipeTo(chunkedWritable(t.target));
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(t.events).toEqual(["start", "part:1:100", "abort"]);
  });
});

describe("writeChunked (buffered bodies)", () => {
  it("small buffers go through put()", async () => {
    const t = makeTarget();
    await writeChunked(t.target, Buffer.from(pattern(80)));
    expect(t.events).toEqual(["single:80"]);
  });

  it("large buffers chunk and reassemble byte-for-byte", async () => {
    const t = makeTarget();
    const input = Buffer.from(pattern(250));
    await writeChunked(t.target, input);
    expect(t.events).toEqual([
      "start",
      "part:1:100",
      "part:2:100",
      "part:3:50:last",
      "finish:etag-1,etag-2,etag-3",
    ]);
    expect(Buffer.compare(Buffer.concat(t.buffers), input)).toBe(0);
  });

  it("sends the parts of a large buffer without copying them", async () => {
    const t = makeTarget();
    const input = pattern(250);
    await writeChunked(t.target, input);
    expect(t.buffers[0].buffer).toBe(input.buffer);
    expect(t.buffers[1].buffer).toBe(input.buffer);
  });

  it("a failing part aborts and propagates", async () => {
    const t = makeTarget();
    t.setFailPart(1);
    let threw = false;
    try {
      await writeChunked(t.target, Buffer.from(pattern(250)));
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(t.events).toEqual(["start", "abort"]);
  });
});

describe("chunkedWritable chunk types", () => {
  it("counts the bytes of a string, not its characters", async () => {
    const t = makeTarget();
    const writer = chunkedWritable(t.target).getWriter();
    await writer.write("€".repeat(40)); // 120 bytes, over one part
    await writer.close();
    expect(t.events).toEqual([
      "start",
      "part:1:100",
      "part:2:20:last",
      "finish:etag-1,etag-2",
    ]);
  });

  it("aborts an open session on a chunk that is not bytes", async () => {
    const t = makeTarget();
    const writer = chunkedWritable(t.target).getWriter();
    await writer.write(pattern(150));
    await expect(writer.write({ a: 1 } as never)).rejects.toMatchObject({
      code: "INVALID_CONTENT",
    });
    expect(t.events).toEqual(["start", "part:1:100", "abort"]);
  });
});

describe("chunkedWritable: reused buffers", () => {
  it("keeps the bytes of each write when the caller refills its buffer", async () => {
    for (const size of [90, 250]) {
      const t = makeTarget();
      const writer = chunkedWritable(t.target).getWriter();
      const input = pattern(size);
      // A Buffer, since its slice() does not copy.
      const buf = Buffer.alloc(30);
      for (let i = 0; i < size; i += 30) {
        const n = Math.min(30, size - i);
        buf.set(input.subarray(i, i + n));
        await writer.write(buf.subarray(0, n));
        buf.fill(255);
      }
      await writer.close();
      const sent = t.getSingle() ?? Buffer.concat(t.buffers);
      expect(Buffer.compare(sent, input)).toBe(0);
    }
  });
});

describe("chunkedWritable: chunks of any size", () => {
  it("sends the same bytes however they were split", async () => {
    const input = pattern(300_001).map((byte, i) => byte ^ (i >> 8));
    const sizes = [1, 2, 7, 0, 100, 3000, 65_535, 65_536, 65_537, 90_000];
    for (const part of [100_000, 1_000_000])
      for (const split of [() => 1, (i: number) => sizes[i % sizes.length]]) {
        const t = makeTarget(part);
        const writer = chunkedWritable(t.target).getWriter();
        for (let i = 0, at = 0; at < input.length; i++) {
          const chunk = input.slice(at, at + split(i));
          await writer.write(chunk);
          at += chunk.length;
          chunk.fill(0);
        }
        await writer.close();
        const sent = t.getSingle() ?? Buffer.concat(t.buffers);
        expect(Buffer.compare(sent, input)).toBe(0);
        expect(t.buffers.slice(0, -1).every((b) => b.length === part)).toBe(
          true,
        );
      }
  });

  it("sends the same bytes with random sizes", async () => {
    for (let run = 0; run < 200; run++) {
      const max = [3, 10, 1000, 70_000][run % 4];
      const chunks = Array.from({ length: 30 }, (_, i) =>
        pattern(Math.floor(Math.random() * max), i * 7),
      );
      const t = makeTarget(run % 3 ? max * 5 : 10_000_000);
      await pump(chunkedWritable(t.target), chunks);
      const sent = t.getSingle() ?? Buffer.concat(t.buffers);
      const sizes = chunks.map((chunk) => chunk.length).join();
      expect(Buffer.compare(sent, Buffer.concat(chunks)), sizes).toBe(0);
    }
  });

  it("does not hold more memory than a small file needs", async () => {
    const t = makeTarget();
    await pump(chunkedWritable(t.target), [pattern(10)]);
    expect(t.getSingle()!.buffer.byteLength).toBe(10);
  });
});

describe("chunkedWritable: aborting through the signal", () => {
  it("cancels the session while nothing is being written", async () => {
    const t = makeTarget();
    const controller = new AbortController();
    const writer = chunkedWritable(t.target, controller.signal).getWriter();
    await writer.write(pattern(150));
    controller.abort();
    await expect(writer.closed).rejects.toMatchObject({ code: "ABORTED" });
    expect(t.events).toEqual(["start", "part:1:100", "abort"]);
    await expect(writer.write(pattern(1))).rejects.toMatchObject({
      code: "ABORTED",
    });
    expect(t.events.length).toBe(3);
  });

  it("cancels the session when a part completes despite the abort", async () => {
    const t = makeTarget();
    const controller = new AbortController();
    const writer = chunkedWritable(t.target, controller.signal).getWriter();
    writer.closed.catch(() => {});
    const writing = writer.write(pattern(150));
    await new Promise((r) => setTimeout(r));
    controller.abort();
    await expect(writing).rejects.toMatchObject({ code: "ABORTED" });
    expect(t.events).toEqual(["start", "part:1:100", "abort"]);
  });

  it("waits for the cancel before a write after the abort rejects", async () => {
    const t = makeTarget();
    let cancelled = false;
    t.target.chunks.abort = async () => {
      await new Promise((r) => setTimeout(r, 20));
      cancelled = true;
    };
    const controller = new AbortController();
    const writer = chunkedWritable(t.target, controller.signal).getWriter();
    writer.closed.catch(() => {});
    await writer.write(pattern(150));
    controller.abort();
    await expect(writer.close()).rejects.toMatchObject({ code: "ABORTED" });
    expect(cancelled).toBe(true);
  });

  it("leaves a finished upload alone", async () => {
    const t = makeTarget();
    const controller = new AbortController();
    const writer = chunkedWritable(t.target, controller.signal).getWriter();
    await writer.write(pattern(150));
    await writer.close();
    controller.abort();
    await new Promise((r) => setTimeout(r, 5));
    await writer.closed;
    expect(t.events).not.toContain("abort");
  });
});
