// Amazon's certificate only covers one name before ".s3", so a bucket with dots
// in its name has to go in the path.
import { S3 } from "../src/index.ts";
import { mockFetch, restoreFetch } from "./helpers.ts";

const make = (name: string) =>
  S3(name, { id: "x", secret: "y", region: "eu-west-1" });

describe("S3 bucket addresses", () => {
  restoreFetch();

  it("uses the ones of China and the European Sovereign Cloud", async () => {
    for (const [region, host] of [
      ["cn-north-1", "s3.cn-north-1.amazonaws.com.cn"],
      ["eusc-de-east-1", "s3.eusc-de-east-1.amazonaws.eu"],
    ]) {
      const keys = { id: "x", secret: "y", region };
      const { url } = await S3("media", keys).info();
      expect(url).toBe(`https://media.${host}`);
      expect((await S3("a.b", keys).info()).url).toBe(`https://${host}/a.b`);
    }
  });

  for (const [name, base] of [
    ["media", "https://media.s3.eu-west-1.amazonaws.com"],
    [
      "media.example.com",
      "https://s3.eu-west-1.amazonaws.com/media.example.com",
    ],
  ])
    it(`uses the same one everywhere for ${name}`, async () => {
      const sent: string[] = [];
      let source: string | null = null;
      mockFetch(async (url, init) => {
        sent.push(url.split("?")[0]);
        source ??= new Headers(init!.headers).get("x-amz-copy-source");
        return new Response("<ListBucketResult/><CopyObjectResult/>");
      });
      const bucket = make(name);
      const file = bucket.file("a.txt");
      await file.write("x");
      await file.copyTo("b.txt");
      await bucket.list();
      expect(sent.slice(0, 2)).toEqual([`${base}/a.txt`, `${base}/b.txt`]);
      expect(sent[2].replace(/\/$/, "")).toBe(base);
      expect(source!.replace(/^\//, "")).toBe(`${name}/a.txt`);
      expect(await file.publicUrl()).toBe(`${base}/a.txt`);
      expect(await file.signedUrl()).toStartWith(`${base}/a.txt?`);
      expect((await bucket.info()).url).toBe(base);
    });
});
