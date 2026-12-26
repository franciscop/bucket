import { S3, R2, GCS, Azure, B2 } from "../src/index.ts";
import { caught, makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

const keys = { id: "x", secret: "y" };
const files = {
  S3: () => S3("b", keys).file("a.txt"),
  R2: () => R2("b", { ...keys, account: "a", url: "" }).file("a.txt"),
  GCS: () => GCS("b", { anonymous: true }).file("a.txt"),
  Azure: () => Azure("c", { account: "a", key: "eA==", url: "" }).file("a.txt"),
  B2: () => B2("b", keys).file("a.txt"),
};

const B2_AUTH = {
  accountId: "a",
  authorizationToken: "t",
  apiUrl: "https://api.example",
  downloadUrl: "https://dl.example",
  allowed: { bucketId: "id", bucketName: "b" },
};

const answer = (status: number) =>
  mockFetch(async (url) =>
    url.includes("b2_authorize_account")
      ? makeResponse(JSON.stringify(B2_AUTH))
      : makeResponse("<Error><Code>Failed</Code></Error>", status),
  );

for (const [name, file] of Object.entries(files)) {
  describe(`${name} slice() with no bytes to read`, () => {
    restoreFetch();

    it("reads as empty", async () => {
      answer(416);
      const slice = file().slice(100, 110);
      expect(await slice.text()).toBe("");
      expect(await slice.bytes()).toEqual(new Uint8Array(0));
      expect(await new Response(slice.stream()).text()).toBe("");
    });

    it("still throws for other errors", async () => {
      answer(404);
      const missing = await caught(() => file().slice(0, 10).text());
      expect(missing?.code).toBe("NOT_FOUND");
      answer(403);
      const forbidden = await caught(() => file().slice(0, 10).text());
      expect(forbidden?.code).toBe("FORBIDDEN");
    });

    it("still throws a 416 for the whole file", async () => {
      answer(416);
      expect((await caught(() => file().text()))?.status).toBe(416);
    });
  });
}

describe("slice() from the end", () => {
  restoreFetch();

  const read = async (name: keyof typeof files, supported: boolean) => {
    const sent: string[] = [];
    mockFetch(async (url, init) => {
      if (url.includes("b2_authorize_account"))
        return makeResponse(JSON.stringify(B2_AUTH));
      if (init?.method === "HEAD") {
        sent.push("size");
        return new Response(null, { headers: { "content-length": "10" } });
      }
      if (name === "GCS" && !url.includes("alt=media")) {
        sent.push("size");
        return makeResponse('{"size":"10"}');
      }
      const headers = new Headers(init?.headers);
      const range = headers.get("range") ?? headers.get("x-ms-range") ?? "";
      sent.push(range);
      return range === "bytes=-3" && !supported
        ? makeResponse("0123456789")
        : makeResponse("789", 206);
    });
    expect(await files[name]().slice(-3).text()).toBe("789");
    return sent;
  };

  for (const name of ["S3", "R2", "GCS"] as const)
    it(`takes one request on ${name}`, async () => {
      expect(await read(name, true)).toEqual(["bytes=-3"]);
    });

  for (const name of ["Azure", "B2"] as const)
    it(`asks for the size first on ${name}`, async () => {
      expect(await read(name, false)).toEqual(["size", "bytes=7-9"]);
    });

  it("does not trust a service that ignores the range", async () => {
    expect(await read("S3", false)).toEqual(["bytes=-3", "size", "bytes=7-9"]);
  });
});

describe("copyTo() on a remote slice", () => {
  restoreFetch();

  for (const [name, file] of Object.entries(files)) {
    it(`reads and writes only the slice on ${name}`, async () => {
      const ranges: (string | null)[] = [];
      const bodies: string[] = [];
      mockFetch(async (url, init) => {
        if (url.includes("b2_authorize_account"))
          return makeResponse(JSON.stringify(B2_AUTH));
        if (url.includes("b2_get_upload_url"))
          return makeResponse(
            JSON.stringify({
              uploadUrl: "https://up.example",
              authorizationToken: "u",
            }),
          );
        const method = init?.method ?? "GET";
        // The metadata, which GCS has at its own URL.
        if (method === "HEAD") return makeResponse("");
        if (name === "GCS" && method === "GET" && !url.includes("alt=media"))
          return makeResponse("{}");
        if (method === "GET") {
          const headers = new Headers(init?.headers);
          ranges.push(headers.get("range") ?? headers.get("x-ms-range"));
          return makeResponse("234", 206);
        }
        bodies.push(await new Response(init?.body).text());
        return makeResponse("{}");
      });
      await file().slice(2, 5).copyTo("part.txt");
      expect(ranges).toEqual(["bytes=2-4"]);
      expect(bodies).toEqual(["234"]);
    });
  }
});

describe("slice() when the service ignores the range", () => {
  restoreFetch();

  const text = "abcdefghijklmnopqrstuvwxyz";
  /** Answers with the whole file, in pieces, counting the ones it sent. */
  const whole = (size: number, end?: Error) => {
    const sent = { pieces: 0, cancelled: false };
    mockFetch(async (url, init) => {
      if (url.includes("b2_authorize_account")) return Response.json(B2_AUTH);
      const headers = {
        "content-type": "text/plain",
        "content-length": String(text.length),
      };
      if (init?.method === "HEAD") return new Response(null, { headers });
      if (url.includes("/o/") && !url.includes("alt=media"))
        return Response.json({ size: String(text.length) });
      let at = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (at >= text.length && end) return controller.error(end);
          if (at >= text.length) return controller.close();
          sent.pieces++;
          const piece = text.slice(at, at + size);
          at += size;
          controller.enqueue(new TextEncoder().encode(piece));
        },
        cancel: () => void (sent.cancelled = true),
      });
      return new Response(body, { headers });
    });
    return sent;
  };

  for (const [name, file] of Object.entries(files))
    it(`still reads only the slice on ${name}`, async () => {
      for (const size of [1, 7, 26])
        for (const [start, end] of [
          [0, 4],
          [5, 9],
          [6, 7],
          [20],
          [20, 99],
          [30, 40],
          [0],
          [-4],
          [-6, -2],
        ] as [number, number?][]) {
          whole(size);
          const slice = file().slice(start, end);
          const expected = text.slice(start, end);
          expect(await slice.text()).toBe(expected);
          expect(await new Response(slice.stream()).text()).toBe(expected);
        }
    });

  it("keeps the type, and stops the download at the end of the slice", async () => {
    const sent = whole(1);
    const blob = await files.S3().slice(2, 5).blob();
    expect(await blob.text()).toBe("cde");
    expect(blob.type).toStartWith("text/plain");
    expect(sent.cancelled).toBe(true);
    expect(sent.pieces).toBeLessThan(10);
  });

  it("fails when the download does", async () => {
    whole(5, new TypeError("connection lost"));
    const err = await caught(() => files.S3().slice(3).text());
    expect(err).toMatchObject({ code: "NETWORK", provider: "S3" });
  });
});
