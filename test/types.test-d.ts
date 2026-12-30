// Type-level regression tests. Nothing here runs; it exists so `tsc` fails if
// the public `Bucket`/`BucketFile` contract drifts from what the providers
// actually accept. Every method that does I/O takes a signal, and it has to be
// reachable through the declared interface, not just the concrete class.
import { Azure, B2, FS, GCS, Memory, R2, S3 } from "../src/index.ts";
import type {
  Bucket,
  BucketFile,
  B2Bucket,
  AzureConfig,
  B2Config,
  BucketError,
  FailedFile,
  FSConfig,
  GCSConfig,
  MemoryConfig,
  R2Config,
  S3Config,
  FSBucket,
  S3Bucket,
} from "../src/index.ts";

const bucket: Bucket = Memory();
const file: BucketFile = bucket.file("a.txt");
const signal = new AbortController().signal;

// ── Readers ─────────────────────────────────────────────────────────────────
void file.info({ signal });
void file.exists({ signal });
void file.text({ signal });
void file.json({ signal });
void file.arrayBuffer({ signal });
void file.blob({ signal });
void file.bytes({ signal });

// ── Streams: synchronous, so the signal is given up front ───────────────────
void file.stream({ signal });
void file.nodeReadable({ signal });
void file.writable({ signal });
void file.nodeWritable({ signal });

// ── Mutators ────────────────────────────────────────────────────────────────
void file.write("x", { signal });
void file.write(new Uint8Array(1));
void file.write(new ArrayBuffer(1));
void file.write(new DataView(new ArrayBuffer(1)));
void file.write(new Response("x"));
void file.copyTo("b.txt", { signal });
void file.moveTo("c.txt", { signal });
void file.copyTo("b.txt", { cache: "1h", metadata: {} });
void file.moveTo("c.txt", { type: "png", disposition: "inline" });
// @ts-expect-error It only changes the name
void file.rename("d.txt", { cache: "1h" });
void file.rename("d.txt", { signal });
void file.remove({ signal });
void file.unlink({ signal });

// ── Bucket ──────────────────────────────────────────────────────────────────
void bucket.info({ signal });
void bucket.list(/./, { signal });
void bucket.scan(/./, { signal });
void bucket.count(/./, { signal });
void bucket.remove(/./, { signal });
void bucket.create("x", { signal });

// Objects and arrays, also the ones with an interface.
interface User {
  name: string;
}
declare const user: User;
void file.write(user);
void file.write([user, user]);
void file.write(["a", "b"] as const);
void bucket.create({ name: "Alice" });
// @ts-expect-error It needs an await
void file.write(Promise.resolve(user));
// @ts-expect-error Not an object
void file.write(5);

// Every reader and stream is callable with no arguments at all.
void file.text();
void file.stream();
void file.nodeReadable();
void bucket.list();

// ── Internals ───────────────────────────────────────────────────────────────
// @ts-expect-error The folder prefix is not public
void Memory().PREFIX;

// ── Providers ───────────────────────────────────────────────────────────────
// Never called, since some of these need credentials.
export async function providers() {
  const s3: S3Bucket = S3("b");
  const b2: B2Bucket = B2("b");
  const fs: FSBucket = FS(".");
  const any: Bucket[] = [s3, R2("b"), GCS("b"), Azure("b"), b2, fs, Memory()];
  const names: ("S3" | "FS")[] = [s3.type, fs.type];

  const opts = { expires: "1h" };
  const always: string = await s3.file("a").signedUrl(opts);
  const never: null = await b2.folder("a").file("a").uploadUrl(opts);
  const kept: string = await (await s3.create("x")).slice(0, 1).signedUrl(opts);
  const [listed] = await b2.list();
  // @ts-expect-error GCS has no key to sign with under the metadata server
  const maybe: string = await GCS("b").file("a").signedUrl(opts);
  // @ts-expect-error Only the files have one
  void fs.folder("a").path;
  // @ts-expect-error The internals are not public
  void s3.ctx;
  return [any, names, always, never, kept, listed.path, maybe];
}

// Changing them would point the handle to another file.
// @ts-expect-error read-only
file.path = "b.txt";
// @ts-expect-error read-only
file.name = "b.txt";

// The bytes fit wherever the web takes a body.
new Response(await S3("b").file("a.bin").bytes());
new Blob([await S3("b").file("a.bin").bytes()]);

// The Node streams are the real ones, not only their shared interface.
S3("b").file("a.bin").nodeReadable().destroy();
S3("b").file("a.bin").nodeWritable().destroy();

// The chunks have a type, and so does what goes in.
const chunk = await file.stream().getReader().read();
if (chunk.value) new Blob([chunk.value.subarray(1)]);
void file.writable().getWriter().write("x");
void file.writable().getWriter().write(new Uint8Array(1));
// @ts-expect-error Not a chunk
void file.writable().getWriter().write(1);

// A copy, a move or a rename in the same bucket can still be signed.
export async function destinations() {
  const from = S3("b").file("a");
  const signed: string[] = await Promise.all([
    (await from.copyTo("b")).signedUrl(),
    (await from.moveTo("b")).signedUrl(),
    (await from.rename("b")).signedUrl(),
  ]);
  const never: null = await (await from.copyTo(B2("b").file("a"))).uploadUrl();
  return [signed, never];
}

export type Configs = [
  AzureConfig,
  B2Config,
  FSConfig,
  GCSConfig,
  MemoryConfig,
  R2Config,
  S3Config,
];
export const failures = (err: BucketError): FailedFile[] | undefined =>
  err.failed;
