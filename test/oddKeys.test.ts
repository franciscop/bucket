// Other tools can store keys that bucket.file() never makes. A listed one must
// lead to that file, or to an error, but never to another file.
import * as lib from "../src/index.ts";
import { b2Login, caught, mockFetch, restoreFetch } from "./helpers.ts";

const { Azure, B2, GCS, S3 } = lib;
const keys = { id: "x", secret: "y" };
const buckets = {
  S3: () => S3("b", { ...keys, url: "https://s3.example" }),
  GCS: () => GCS("b", { anonymous: true }),
  Azure: () => Azure("c", { account: "a", key: "eA==", url: "" }),
  B2: () => B2("b", keys),
};

/** A bucket with one file, which answers everything and notes the requests. */
function serve(key: string) {
  const sent: { method: string; path: string; body: string }[] = [];
  mockFetch(async (url, init) => {
    const { pathname } = new URL(url);
    const body = String(init?.body ?? "");
    if (url.includes("b2_authorize_account")) return Response.json(b2Login());
    if (url.includes("b2_list_file_names"))
      return Response.json({ files: [{ fileName: key }], nextFileName: null });
    if (url.includes("list-type="))
      return new Response(
        `<ListBucketResult><Contents><Key>${key}</Key></Contents></ListBucketResult>`,
      );
    if (url.includes("comp=list"))
      return new Response(
        `<EnumerationResults><Blob><Name>${key}</Name></Blob></EnumerationResults>`,
      );
    if (url.includes("maxResults="))
      return Response.json({ items: [{ name: key }] });
    sent.push({ method: init?.method ?? "GET", path: pathname, body });
    if (url.includes("delete="))
      return new Response(`<Deleted><Key>${key}</Key></Deleted>`);
    return Response.json({ xml: "<CopyObjectResult/>" });
  });
  return sent;
}

const read = {
  S3: "/b//a.txt",
  GCS: "/storage/v1/b/b/o/%2Fa.txt",
  Azure: "/c//a.txt",
  B2: "/file/b//a.txt",
};

for (const [name, make] of Object.entries(buckets)) {
  describe(`odd keys on ${name}`, () => {
    restoreFetch();

    it("keeps a leading slash", async () => {
      const sent = serve("/a.txt");
      const [file] = await make().list();
      expect(file.path).toBe("/a.txt");
      expect(file.name).toBe("a.txt");
      await file.text();
      expect(sent[0].path).toBe(read[name as keyof typeof read]);
    });

    it("deletes the listed file and no other", async () => {
      const sent = serve("/a.txt");
      await make().delete(/./);
      expect(sent).toHaveLength(1);
      if (name === "S3") expect(sent[0].body).toContain("<Key>/a.txt</Key>");
      else if (name === "B2")
        expect(JSON.parse(sent[0].body).fileName).toBe("/a.txt");
      else expect(sent[0].path).toBe(read[name as keyof typeof read]);
    });

    for (const key of ["tmp/../keep.txt", "x/../../other/a.txt", ".."])
      it(`never sends ${key} as another path`, async () => {
        const sent = serve(key);
        const [file] = await make().list();
        expect(file.path).toBe(key);
        const errors = [
          await caught(() => file.text()),
          await caught(() => file.info()),
          await caught(() => file.publicUrl()),
        ];
        await caught(() => file.delete());
        await caught(() => make().delete(/./));
        // GCS takes the whole key as one segment, so only a bare ".." fails.
        const works = name === "GCS" && key !== "..";
        expect(errors.map((err) => err?.code)).toEqual(
          works
            ? [undefined, undefined, "INVALID_PATH"]
            : ["INVALID_PATH", "INVALID_PATH", "INVALID_PATH"],
        );
        for (const { path, body } of sent)
          if (works) expect(path).toContain(encodeURIComponent(key));
          else expect(body).toContain(key);
      });
  });
}

describe("provider names", () => {
  it("are the ones that the library exports", () => {
    const made: lib.Bucket[] = [
      ...Object.values(buckets).map((make) => make()),
      lib.R2("b", { ...keys, account: "a", url: "" }),
      lib.FS("./test/scratch/names"),
      lib.Memory(),
    ];
    expect(made.map((bucket) => bucket.type).sort()).toEqual(
      Object.keys(lib.default).sort(),
    );
  });
});

describe("listing in pages", () => {
  restoreFetch();

  it("sends Azure's marker back as it was before the XML", async () => {
    const markers: (string | null)[] = [];
    mockFetch(async (url) => {
      const marker = new URL(url).searchParams.get("marker");
      markers.push(marker);
      return new Response(
        marker
          ? "<EnumerationResults><Blob><Name>b</Name></Blob><NextMarker/></EnumerationResults>"
          : "<EnumerationResults><Blob><Name>a</Name></Blob><NextMarker>a&amp;b</NextMarker></EnumerationResults>",
      );
    });
    expect(await buckets.Azure().count()).toBe(2);
    expect(markers).toEqual([null, "a&b"]);
  });

  it("asks Backblaze for the largest page", async () => {
    let url = "";
    mockFetch(async (u) => {
      if (u.includes("b2_authorize_account")) return Response.json(b2Login());
      url = u;
      return Response.json({ files: [], nextFileName: null });
    });
    await buckets.B2().list();
    expect(new URL(url).searchParams.get("maxFileCount")).toBe("10000");
  });
});

describe("renaming a file with a double slash", () => {
  restoreFetch();

  for (const [name, make] of Object.entries({
    S3: buckets.S3,
    GCS: buckets.GCS,
    Azure: buckets.Azure,
  })) {
    it(`keeps the folder on ${name}`, async () => {
      for (const [key, renamed] of [
        ["a//b.txt", "a//c.txt"],
        ["/b.txt", "/c.txt"],
      ]) {
        const sent = serve(key);
        const answer = globalThis.fetch;
        mockFetch(async (url, init) =>
          url.includes("rewriteTo")
            ? (await answer(url, init), Response.json({ done: true }))
            : answer(url, init),
        );
        const [file] = await make().list();
        expect((await file.rename("c.txt")).path).toBe(renamed);
        expect(decodeURIComponent(sent[0].path)).toEndWith(`/${renamed}`);
        expect(sent.at(-1)!.method).toBe("DELETE");
        expect(decodeURIComponent(sent.at(-1)!.path)).toEndWith(`/${key}`);
      }
    });
  }
});
