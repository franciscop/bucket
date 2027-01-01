// fetch() follows a redirected POST with an empty GET, so a write would look
// fine and store nothing. It runs against real servers, since fetch() does it.
import http from "node:http";
import type { AddressInfo } from "node:net";

import { Azure, GCS, Memory, S3 } from "../src/index.ts";
import { caught } from "./helpers.ts";

const servers: http.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
});

async function serve(reply: (res: http.ServerResponse, url: string) => void) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    req.resume().on("end", () => {
      seen.push(req.method!);
      reply(res, req.url!);
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen };
}

/** A server that redirects everything to another one, which accepts it. */
async function redirecting(status: number) {
  const target = await serve((res) => res.end("{}"));
  const source = await serve((res, url) =>
    res.writeHead(status, { location: `${target.url}${url}` }).end(),
  );
  return { url: source.url, sent: source.seen, target };
}

const buckets = {
  GCS: (url: string) => GCS("b", { url, anonymous: true }),
  S3: (url: string) =>
    S3("b", { url, id: "x", secret: "y", sessionToken: "SECRET" }),
  Azure: (url: string) =>
    Azure("b", { url: `${url}/a`, account: "a", key: "eA==" }),
};

for (const [name, make] of Object.entries(buckets))
  describe(`redirects on ${name}`, () => {
    for (const status of [301, 302, 307, 308])
      it(`fails on a ${status}, without sending anything there`, async () => {
        const { url, target } = await redirecting(status);
        const file = make(url).file("a.txt");
        for (const run of [
          () => file.write("private"),
          () => file.text(),
          () => file.copyTo("b.txt"),
          () => file.delete(),
          () => make(url).list(),
        ]) {
          const err = await caught(run);
          expect(err).toMatchObject({ provider: name, status });
          expect(err.message).toContain(`redirect to ${target.url}/`);
          expect(err.message).not.toContain("?");
        }
        expect(target.seen).toEqual([]);
      });

    it("keeps the source of a move", async () => {
      const { url, sent } = await redirecting(301);
      const file = make(url).file("a.txt");
      expect((await caught(() => file.moveTo("b.txt"))).status).toBe(301);
      expect(sent).not.toContain("DELETE");

      const source = await Memory().file("a.txt").write("x");
      expect((await caught(() => source.moveTo(file))).status).toBe(301);
      expect(await source.exists()).toBe(true);
    });
  });

describe("a bucket of S3 in another region", () => {
  it("names the region to set", async () => {
    const { url } = await serve((res) =>
      res.writeHead(301, { "x-amz-bucket-region": "eu-west-1" }).end(),
    );
    const bucket = buckets.S3(url);
    for (const run of [
      () => bucket.file("a.txt").exists(),
      () => bucket.list(),
    ])
      expect((await caught(run)).message).toContain(
        'the bucket is in "eu-west-1", set the "region" option or AWS_REGION',
      );
  });
});
