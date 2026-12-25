import { inspect } from "node:util";

import { Azure, B2, FS, GCS, Memory, R2, S3 } from "../src/index.ts";

const SECRET = "bXktc2VjcmV0";
const keys = { id: "x", secret: SECRET };
const buckets = {
  FS: FS("./test/scratch"),
  Memory: Memory(),
  S3: S3("b", { ...keys, sessionToken: SECRET }),
  R2: R2("b", { ...keys, account: "a", url: "" }),
  GCS: GCS("b", { anonymous: true }),
  Azure: Azure("c", { account: "a", key: SECRET, url: "" }),
  B2: B2("b", keys),
};

describe("credentials stay out of JSON and logs", () => {
  for (const [name, bucket] of Object.entries(buckets))
    it(name, () => {
      const file = bucket.folder("a").file("b.txt");
      expect(JSON.parse(JSON.stringify([file, file.slice(1)]))).toEqual([
        { name: "b.txt", path: "a/b.txt" },
        { name: "b.txt", path: "a/b.txt" },
      ]);
      expect(JSON.parse(JSON.stringify(bucket))).toEqual({ type: bucket.type });
      for (const value of [file, bucket, { nested: [file] }])
        expect(inspect(value, { depth: 20 })).not.toContain(SECRET);
    });
});
