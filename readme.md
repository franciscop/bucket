# Bucket [![npm install bucket](https://img.shields.io/badge/npm%20install-bucket-blue.svg)](https://www.npmjs.com/package/bucket) [![tests](https://github.com/franciscop/bucket/workflows/tests/badge.svg)](https://github.com/franciscop/bucket/actions) [![deps](https://img.shields.io/badge/deps-0-limegreen.svg)](https://github.com/franciscop/bucket/blob/master/package.json)

A small library to talk to any of the popular file storage solutions with a unified API:

```js
import { S3 } from "bucket"; // or R2, GCS, Azure, B2, FS, Memory

const bucket = S3("bucket-name", { id, secret });

const file = bucket.file("demo.txt");
await file.write("hello world");
console.log(await file.text());
```

Every provider behaves the same, so the code above works unchanged against any of them, including a local folder (`FS`) and an in-memory bucket for tests. Files work with the platform's own types: a native `File`, a `fetch()` response, or a file in another bucket can be written directly, and reads come back as a `Blob` or a stream:

```js
import { FS, S3 } from "bucket";

const bucket = S3("bucket-name", { id, secret });
const local = FS("./public/");

// A native File, e.g. an upload from FormData
await bucket.file("avatar.png").write(avatar);

// A fetch() download, streamed without buffering
const res = await fetch("https://example.com/report.pdf");
await bucket.file("report.pdf").write(res);

// A file from another provider
await bucket.file("logo.png").write(local.file("logo.png"));

// And back out as a Response, e.g. to serve it
new Response(bucket.file("report.pdf").stream());
```

See [Guides](#guides) for uploads, serving over HTTP, and more.

## Getting Started

First install the library:

```sh
npm install bucket
```

It is an ES module, so load it with `import`. TypeScript has to be 5.7 or later.

Then decide which bucket you're going to use, and grab its credentials. Put them in a gitignored `.env`, let's say S3, so put these variables:

```sh
AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=
AWS_BUCKET=
# Optional
AWS_REGION=
AWS_SESSION_TOKEN=
AWS_ENDPOINT_URL=
AWS_PUBLIC_URL=
```

Bun loads that file by itself. On Node.js, start your app with `node --env-file=.env index.js`.

Finally, you can import and initialize the library:

```ts
import { S3 } from "bucket";

// Read the variables automatically
const bucket = S3("bucket-name");
```

Or pass them yourself:

```ts
const bucket = S3("bucket-name", {
  id: "...",
  secret: "...",
  region: "us-east-1",
});
```

To use it, see the next section [Bucket API](#bucket-api), but here's a quick example writing and reading a JSON file:

```js
await bucket.file("user.json").write({ name: "Alice" });
const user = await bucket.file("user.json").json();
console.log(user.name); // "Alice"
```

## Bucket API

Each service exports a factory that creates a bucket instance attached to a single bucket:

```js
S3("my-bucket-name", { id, secret, region });
S3(); // bucket name and credentials from env vars
```

The first argument is always the bucket name; the second is a config object with credentials. Every option falls back to an environment variable, so in most setups you can omit them entirely. See [Services](#services) for the env var names and options of each provider.

The keys are read as a group: pass them all, or pass none and they all come from the environment. The other options, like `region` or `url`, fall back one by one. The environment is read when you create the bucket, so load a `.env` file before that:

```js
S3("my-bucket"); // everything from the environment
S3("my-bucket", { region: "eu-west-1" }); // keys from the environment
S3("my-bucket", { id, secret }); // your keys, region from the environment
S3("my-bucket", { id }); // throws INVALID_CONFIG, the secret is missing
S3("my-bucket", { endpoint }); // throws INVALID_CONFIG, the option is "url"
```

Creating a bucket sends no requests, but it does check the options. A missing name, an option that does not exist, incomplete keys or a malformed URL throw a `BucketError` with code `"INVALID_CONFIG"` straight away. Keys that are well formed but wrong only fail on the first request.

```js
import { S3 } from "bucket";

const bucket = S3("my-bucket-name", {
  id: "access-key-id",
  secret: "secret-access-key",
  region: "us-east-1",
});
await bucket.file("hello.txt").write("hello world");
```

There is a single entry point, and every provider is a named export from it:

```js
import { S3, FS, Memory } from "bucket";

const aws = S3("my-bucket", { id, secret });
const local = FS("./uploads");
const fake = Memory(); // for tests
```

The three abbreviated names are also exported spelled out, if you prefer reading them: `FS` is `FileSystem`, `R2` is `CloudflareR2`, and `B2` is `Backblaze`. They are the same function, so pick whichever reads better.

The default export is the same set as one object, for code that picks a backend at runtime:

```ts
import bucket from "bucket";

const engine = (process.env.STORAGE ?? "FS") as keyof typeof bucket;
const files = bucket[engine]("my-bucket");
```

Every bucket instance has the same methods:

- [`.info()`](#info): display the information about the current bucket.
- [`.list(filter?)`](#list): return the list of all files in the bucket.
- [`.scan(filter?)`](#scan): async generator that lazily yields files (streams pages).
- [`.count(filter?)`](#count): return the Number of items in the bucket.
- [`.delete(filter)`](#delete): delete all files matching the filter, returning them.
- [`.folder(path)`](#folder): a Bucket scoped to a path prefix (see below).
- [`.file(path)`](#file): creates a BucketFile instance for the given path.
- [`.create(body, options?)`](#create): writes the body under a random file name.

### .info()

Retrieves basic information about the bucket:

```js
await bucket.info();
```

Every provider resolves to the same `BucketInfo` shape: the provider `type`, the bucket `name` and its base `url`. From a [folder](#folder) it still describes the whole bucket.

```js
const info = await bucket.info();
// {
//   name: "my-bucket-name",
//   type: "S3",
//   url: "https://my-bucket-name.s3.us-east-1.amazonaws.com"
// }
```

### .list()

Returns all the files in the bucket as an array of `BucketFile`:

```js
await bucket.list();
await bucket.list(/\.jpe?g$/);
```

Only files are listed, not folders. That includes the empty objects ending in `/` that some services and dashboards create for a folder, which `.scan()`, `.count()` and `.delete()` skip as well.

Accepts an optional `RegExp` to filter by pattern; to scope to a path prefix, use [`.folder()`](#folder), whose filters match below the folder. The `path` of each file always starts at the root of the bucket, so to find it again use `bucket.file(path)`, not the `.file()` of the folder.

```js
const logs = await bucket.folder("logs").list(/\.log$/);
console.log(logs.map((file) => file.path)); // ["logs/access.log", ...]
```

You can also iterate the bucket directly with `for await`, which streams pages lazily and stops fetching if you `break`:

```js
for await (const file of bucket) {
  if (file.name.endsWith(".txt")) {
    console.log(await file.text());
  }
}
```

#### Related methods

- [`.scan(filter?)`](#scan): stream the listing page by page instead of buffering it.
- [`.count(filter?)`](#count): just the number of matches.

### .scan()

Lazily yields the files in the bucket, fetching provider pages as they are consumed:

```js
for await (const file of bucket.scan()) {
  console.log(file.path);
}
```

Unlike the bare `for await (const f of bucket)` form it accepts an optional `RegExp` filter, so you can filter while streaming. That is ideal for very large buckets or when you may stop early; `list()` is simply `scan()` collected into an array, and the bare iteration delegates to it.

```js
for await (const file of bucket.scan(/\.log$/)) {
  if (await shouldStop(file)) break; // no further pages are fetched
}
```

#### Related methods

- [`.list(filter?)`](#list): the whole listing as an array.

### .count()

Counts the files in the bucket:

```js
await bucket.count();
await bucket.count(/\.jpe?g$/);
```

Accepts the same filter as `.list()`. The services cannot count files, so it has to list all of them, which takes many requests in a large bucket.

```js
const images = await bucket.count(/\.jpe?g$/);
console.log(`There are ${images} images`);
```

#### Related methods

- [`.list(filter?)`](#list): the matching files themselves.

### .delete()

Deletes every file matching the filter, returning the deleted files:

```js
await bucket.delete(/\.tmp$/);
await bucket.delete(/./); // empties the bucket
```

The filter is required and must be a `RegExp`. Anything else, including no
argument at all and a plain string, throws a `BucketError` with code
`"INVALID_FILTER"` before a single request is made. This is deliberate: an
`undefined` variable can never silently become "delete everything". For a single
file, use [`file.delete()`](#filedelete).

Scope it to a folder instead of writing the prefix into the pattern:

```js
const deleted = await bucket.folder("cache").delete(/./); // everything under cache/
console.log(`deleted ${deleted.length} files`);
```

When it resolves, every file it matched is gone, including any that someone else deleted in the meantime. If some cannot be deleted, for example because of their permissions, it still tries the rest and then throws a `BucketError` with both lists:

```js
try {
  await bucket.folder("cache").delete(/./);
} catch (err) {
  if (!(err instanceof BucketError)) throw err;
  err.message; // "S3 could not delete 2 of 40 files: cache/a.txt (FORBIDDEN), ..."
  err.deleted; // the files that are gone: BucketFile[]
  err.failed; // the ones that are not: { file, error }[]
}
```

Only errors from this step carry them. If listing the files fails, or you abort, neither is set. It is safe to call it again with the same filter, which finds only the files that are left.

It deletes up to 1000 files per request on S3, R2 and Backblaze, 256 on Azure and 100 on Google Cloud. On the other providers it deletes up to 50 files at the same time. If one of those requests keeps failing on S3 or R2, the next ones are not sent.

Some credentials cannot send these larger requests: the master key on Backblaze, and those without permission to write on Azure. With them it deletes each file in its own request, which is slower for a large folder.

Deleting is about the path, not the bytes. Afterwards the path stops resolving
everywhere: `.exists()` is `false`, reads throw `NOT_FOUND`, `.info()` is
`null`, and it is gone from `.list()`, `.scan()` and `.count()`. Deleting the
same path twice is a no-op, not an error.

On a versioned bucket the earlier versions are kept, so deleting is reversible
and keeps costing storage until a lifecycle rule expires them. Backblaze B2 is
always versioned: `.delete()` hides the file rather than deleting a version,
which stops the path resolving without uncovering the version before it.

#### Related methods

- [`file.delete()`](#filedelete): delete a single file.

### .folder()

Returns a `Bucket` scoped to a path prefix, synchronously and without any network requests:

```js
bucket.folder("public");
bucket.folder("public/css").folder("../"); // the parent folder, "public"
```

It behaves like any other bucket, but it only sees that folder: `.file()` resolves names inside it, and `.list()`, `.count()`, `.delete()`, and iteration only see files within it. Folders nest, and the prefix is normalized (`"./public/"` and `"public"` are equivalent). `folder(".")` is the same folder, `folder("../")` navigates to the parent folder and `folder("/")` returns to the bucket root; navigation is bounded by the bucket root, so a path that would climb above it throws a `BucketError` with code `"INVALID_PATH"`. So does an empty name, since an empty variable would otherwise open the parent folder.

```js
const assets = bucket.folder("public");
await assets.file("favicon.ico").write(icon); // stored at "public/favicon.ico"
const styles = await assets.folder("css").list(); // only files under "public/css/"
```

Since `folder()` can navigate anywhere in the bucket, check any name that comes from a user before passing it. Otherwise `"../admin"` opens another folder, and `"."` or `"/"` a parent one:

```js
if (!/^[\w-]+$/.test(username)) throw new Error("Invalid username");
const files = await bucket.folder("users").folder(username).list();
```

File paths are always the full path from the bucket root, on every provider including the filesystem, so `assets.file("favicon.ico").path` is `"public/favicon.ico"`. A `RegExp` passed to a folder's `.list()` is matched against the path below the folder, so `assets.list(/^favicon/)` matches `public/favicon.ico`.

#### Related methods

- [`.file(path)`](#file): a handle to a single file.
- [`.list(filter?)`](#list): list the folder's contents.

### .file()

Creates a [`BucketFile`](#file-api) handle for the given path, synchronously and without any network requests:

```js
bucket.file("hello.txt");
bucket.file("photos/avatar.jpg");
```

The handle mirrors the `Blob` read API (`.text()`, `.json()`, `.arrayBuffer()`, `.bytes()`, `.blob()`, `.stream()`), but it is a **lazy remote handle, not a `Blob` itself**, so to hand it to `FormData`, `Response`, or `fetch`, materialize it first with `await file.blob()` (buffered) or `file.stream()` (streaming). See [Guides](#guides). It does not check whether the file exists, and it has two properties set immediately:

- `name`: the filename without the directory, e.g. `"avatar.jpg"`
- `path`: the full path within the bucket, e.g. `"photos/avatar.jpg"`

```js
const file = bucket.file("photos/avatar.jpg");
console.log(file.name); // "avatar.jpg"
console.log(await file.text()); // or .json(), or .stream(), etc
```

Paths are resolved within the bucket: `.` and `..` segments are applied and a leading `/` means the bucket root. The resolved path must stay inside the bucket and name a file; anything else throws a `BucketError` with code `"INVALID_PATH"`:

```js
bucket.file("photos/../a.txt"); // same file as bucket.file("a.txt")
bucket.file("/a.txt"); // leading "/" means the bucket root
bucket.file("../outside.txt"); // throws BucketError INVALID_PATH
bucket.file("photos/"); // throws too, since it is a folder
```

#### Related methods

- [`.folder(path)`](#folder): scope a whole bucket to a prefix instead.
- [`.create(body, options?)`](#create): let the library pick the name.

### .create()

Writes the body under a random file name, resolving to the new file:

```js
await bucket.create(body);
await bucket.create(body, { type: "image/png" });
await bucket.create({ name: "Alice" }); // as JSON
```

The name is a 21-character alphanumeric id, unique enough that you never need to check for collisions. Everything else works like [`file.write()`](#filewritebody-options), including the options. Combine it with [`.folder()`](#folder) to choose where it goes:

```js
const file = await bucket.folder("avatars").create(photo, { type: "png" });
file.path; // "avatars/V1StGXR8Z5jdHi6BmyT2a.png"
await db.user.update({ avatar: file.path });
```

To store what others upload, always pass a `type` that you checked. Without it, the name of their file decides the extension and the type, which could be a web page. See [Accept an upload](#accept-an-upload).

The extension comes from `type` when you pass one, and there is none if the type is not [in the list](#file-types). Without a `type`, it comes from a name the body carries of its own, which means a `File` or a file from any bucket, and it is `.json` for objects and arrays. A body with neither (a string, a `Buffer`, a bare `Blob`, a stream) gets an id with no extension, since guessing one from the bytes would be wrong as often as right.

```js
await bucket.create(stream, { type: "image/png" }); // fO0k2lRz8qWpAx3cVbNmY.png
```

#### Related methods

- [`.file(path)`](#file): choose the name yourself.

## File API

The file handle, returned by [`bucket.file()`](#file) and as every item of [`list()`](#list) and [`scan()`](#scan). The type is named `BucketFile` to differentiate it from the browser's native `File` object. It has `name` and `path` set synchronously, and everything else is a method:

- **Info**
  - `.name`: the filename without the directory.
  - `.path`: the full path within the bucket.
  - `.info()`: returns the file's metadata (`size`, `type`, `modified`, `version`, `metadata`), or `null` if the file does not exist.
  - `.exists()`: checks whether a file exists, returning `true` if it does.

- **Read**
  - `.text()`: read the contents of the file as a string.
  - `.json()`: read the contents of the file as parsed JSON.
  - `.arrayBuffer()`: read the contents of the file as an `ArrayBuffer`.
  - `.blob()`: read the contents of the file as a `Blob`.
  - `.bytes()`: read the contents of the file as a `Uint8Array`.
  - `.slice(start, end?)`: a read-only view of a byte range.
  - `.stream()`: returns a web `ReadableStream`.
  - `.nodeReadable()`: returns a Node.js `Readable` stream.

- **Write** (each resolves to a file: the one written, copied, moved, renamed, or deleted)
  - `.write(body, options?)`: writes content to the file.
  - `.copyTo(path)`: creates a duplicate of the file with a different name.
  - `.moveTo(path)`: moves the file to a different location.
  - `.rename(name)`: renames the file within the same folder.
  - `.delete()`: deletes the file.
  - `.writable()`: returns a web `WritableStream`.
  - `.nodeWritable()`: returns a Node.js `Writable` stream.

- **URLs**
  - `.publicUrl()`: the permanent public URL of the file (or `null`).
  - `.signedUrl(opts?)`: a time-limited download URL.
  - `.uploadUrl(opts?)`: a time-limited upload URL.

URL availability per provider:

|            | `publicUrl()` | `signedUrl()` | `uploadUrl()` |
| ---------- | :-----------: | :-----------: | :-----------: |
| **S3**     |      ✅       |      ✅       |      ✅       |
| **GCS**    |      ✅       |      ✅       |      ✅       |
| **Azure**  |      ✅       |      ✅       |      ✅       |
| **B2**     |      ✅       |      ✅       |      ❌       |
| **R2**     |      ⚙️       |      ✅       |      ✅       |
| **FS**     |      ⚙️       |      ❌       |      ❌       |
| **Memory** |      ⚙️       |      ❌       |      ❌       |

- ✅: returns the provider's own URL. For `publicUrl()` that URL only answers if the bucket or object is publicly readable. Signing needs a key: GCS returns `null` without a [service-account private key](#google-cloud-storage), Azure without an account key (managed identity).
- ⚙️: returns a URL only when you set the [`publicUrl` config option](#filepublicurl), and `null` otherwise. These three have no address of their own: R2's storage endpoint rejects unsigned requests, and nothing serves a local directory or an in-memory Map. Setting `publicUrl` works on every provider, not just these.
- ❌: always returns `null`. B2 uploads require auth headers, so a standalone upload URL cannot exist (use `.write()`), and there is nothing to sign for a local directory or an in-memory Map.

### file.info()

Retrieves the file's metadata, or `null` when the file does not exist:

```js
await bucket.file("photo.jpg").info();
// null, or:
// {
//   size: 175888,        // bytes; respects .slice() ranges
//   type: "image/jpeg",  // MIME type, null when unknown
//   modified: Date,      // when the content was last written
//   version: "...",      // provider version id, or null (see below)
//   metadata: {},        // custom metadata, lowercase keys
//   cache: "max-age=3600", // only when the file was written with one
//   disposition: "..."   // only when the file was written with one
// }
```

Only a missing file resolves to `null`; other failures, like [permissions](#what-happens-when-a-file-doesnt-exist) or network errors, still throw. The `type` is `null` when it is unknown, which is also how `application/octet-stream` reads, since the services store it for the files without a type. The `version` field is the provider's version identifier: the fileId on Backblaze, `generation` on GCS, `VersionId` on S3 and Azure when the bucket has versioning enabled, and `null` otherwise (always `null` for the local filesystem). The `metadata` field holds the custom key-value metadata set with `write(..., { metadata })`; keys are always written in lowercase. On GCS, files written by other tools can have uppercase keys, which are read as they are. `cache` is the whole `Cache-Control` header. It and `disposition` are absent when the file was written without them.

Everything `write()` accepts round-trips through `info()` on every provider except the local filesystem, which has no metadata store and so reports `metadata: {}`, no `cache` and no `disposition` whatever you wrote.

```js
const info = await bucket.file("photo.jpg").info();
if (!info) throw new Error("photo.jpg is missing");
console.log(`${info.size} bytes of ${info.type}, written ${info.modified}`);
```

#### Related methods

- [`.exists()`](#fileexists): just the boolean.

### file.exists()

Checks whether the file exists:

```js
await bucket.file("photo.jpg").exists(); // true or false
```

Shorthand for `(await file.info()) !== null`.

```js
const photo = bucket.file("photo.jpg");
if (await photo.exists()) console.log("It is there");
```

#### Related methods

- [`.info()`](#fileinfo): the full metadata.

### file.text()

Reads the full contents of the file, decoded as UTF-8:

```js
await bucket.file("readme.txt").text();
```

Matches the `Blob`/`Response` API. Throws `NOT_FOUND` if the file does not exist.

### file.json()

Reads the file contents parsed as JSON:

```js
await bucket.file("config.json").json();
```

Matches the `Blob`/`Response` API. Throws `NOT_FOUND` if the file does not exist, and a `SyntaxError` if it is not valid JSON.

### file.arrayBuffer()

Reads the raw binary contents as an `ArrayBuffer`:

```js
await bucket.file("photo.jpg").arrayBuffer();
```

Works in any runtime (see [Which runtimes are supported?](#which-runtimes-are-supported)). Matches the `Blob`/`Response` API.

```js
const buf = await bucket.file("photo.jpg").arrayBuffer();
const data = new Uint8Array(buf); // or Buffer.from(buf) in Node.js
```

### file.blob()

Reads the file contents as a `Blob`:

```js
await bucket.file("photo.jpg").blob();
```

Useful for passing to `FormData`, `Response`, or browser APIs; the Blob carries the file's content-type.

```js
const blob = await bucket.file("photo.jpg").blob();
const formData = new FormData();
formData.append("photo", blob, "photo.jpg");
```

### file.bytes()

Reads the raw binary contents as a `Uint8Array`:

```js
await bucket.file("photo.jpg").bytes();
```

Works in any runtime. Matches the `Blob`/`Response` API.

### file.slice()

Returns a **read-only view of a byte range** of the file, synchronously:

```js
bucket.file("big.csv").slice(0, 1024); // first 1 KiB
bucket.file("big.csv").slice(1024); // from 1 KiB to EOF
bucket.file("big.csv").slice(-1024); // last 1 KiB
```

It works like [`Blob.slice()`](https://developer.mozilla.org/docs/Web/API/Blob/slice): `end` is exclusive and defaults to the end of the file, and negative numbers count from the end. It returns a `BucketFile`, so every read method (`.text()`, `.bytes()`, `.arrayBuffer()`, `.blob()`, `.stream()`, `.nodeReadable()`) reads only that range. Remote providers translate it to an HTTP `Range` request; the filesystem reads only those bytes. Ranges are clamped to the file size, so a slice that starts at or past the end reads as empty. They also compose (`file.slice(0, 100).slice(10, 20)`).

Counting from the end needs the size of the file, so reading those slices from a remote provider takes one extra request. The exception is a plain `.slice(-n)` on S3, R2 and GCS.

```js
const head = await bucket.file("big.csv").slice(0, 1024).bytes();
```

Methods that change the file (`.write()`, `.writable()`, `.nodeWritable()`, `.moveTo()`, `.rename()` and `.delete()`) throw a `BucketError` with code `"INVALID_CONTENT"` on a slice. So do `.signedUrl()`, `.uploadUrl()` and `.publicUrl()`, since a URL always gives access to the whole file. To save a slice as a new file, use `.copyTo()`:

```js
await bucket.file("big.csv").slice(0, 1024).copyTo("preview.csv");
```

Files stored with `Content-Encoding: gzip`, or another compression, have no readable slices, so reading one throws `"INVALID_CONTENT"`. This library never stores files that way, but other tools can.

`info().size` on a slice reports the **clamped slice length** (the bytes this view yields), while every other field (`type`, `modified`, `version`, `metadata`) still describes the underlying file:

```js
const info = await bucket.file("data.txt").slice(0, 4).info();
info?.size; // 4
```

Use it to answer HTTP `Range` requests, which browsers send to seek in a video or resume a download:

```js
export default {
  async fetch(req) {
    const file = bucket.file("video.mp4");
    const info = await file.info();
    if (!info) return new Response("Not found", { status: 404 });
    const headers = {
      "accept-ranges": "bytes",
      "content-type": info.type ?? "application/octet-stream",
    };

    // "bytes=0-1023", or "bytes=1024-" for the rest of the file
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
    if (!range) return new Response(file.stream(), { headers });

    const start = Number(range[1]);
    const end = Math.min(Number(range[2] || Infinity), info.size - 1); // inclusive
    if (start > end)
      return new Response(null, {
        status: 416,
        headers: { "content-range": `bytes */${info.size}` },
      });
    return new Response(file.slice(start, end + 1).stream(), {
      status: 206,
      headers: {
        ...headers,
        "content-range": `bytes ${start}-${end}/${info.size}`,
        "content-length": String(end - start + 1),
      },
    });
  },
};
```

### file.write(body, options?)

Writes content to the file, replacing anything already there:

```js
await file.write("hello world"); // string
await file.write({ name: "Alice" }); // object or array, as JSON
await file.write(new Uint8Array([1, 2, 3])); // Buffer, ArrayBuffer, any binary type
await file.write(blob); // Blob or File
await file.write(await fetch(url)); // the body of a Response, streamed
await file.write(stream); // web ReadableStream or Node.js Readable
await file.write(bucket.file("original.txt")); // another BucketFile (copies it)
```

Plain objects and arrays are written with `JSON.stringify()`, with the type `application/json` unless the file extension or the `type` option says otherwise. They cannot have files or other binary data in them. Read them back with [`.json()`](#filejson).

Streams can contain bytes or strings, which are stored as UTF-8. Anything else, like `null`, a number, a `Map` or an instance of your own class, throws a `BucketError` with code `"INVALID_CONTENT"`.

A `Response` with a 4xx or 5xx status also throws `"INVALID_CONTENT"`, instead of saving the error page as your file. To store it anyway, write its `body`.

A stream can only be read once. A `Response` or Node.js stream that was already read, for example by a body parser, also throws `"INVALID_CONTENT"`. This cannot be detected on a web stream, which would be stored as an empty file. If the write fails, the stream is closed, so you cannot use it again.

Intermediate directories are created automatically. **Content-type** is inferred from the file extension (e.g. `.jpg` → `image/jpeg`, `.json` → `application/json`). You can override it and set other metadata through the optional second argument, where `type` takes either a MIME type or an extension (`"image/png"`, `"png"` and `".png"` are equivalent). An extension that is not [in the list](#file-types), like a mistyped `"jpgg"`, throws a `BucketError` with code `"INVALID_OPTIONS"`. Full types are used as they are, and the name of the file can have any extension. An option that does not exist, like `contentType`, throws `"INVALID_OPTIONS"` as well:

| Option        | Type                     | Description                                                                |
| ------------- | ------------------------ | -------------------------------------------------------------------------- |
| `type`        | `string`                 | MIME type or extension (overrides auto-detection)                          |
| `cache`       | `number \| string`       | How long browsers can keep a copy: seconds, a duration or a header         |
| `disposition` | `string`                 | `Content-Disposition` header value, e.g. `"attachment; filename=file.pdf"` |
| `metadata`    | `Record<string, string>` | Your own keys and values, only as text                                     |
| `signal`      | `AbortSignal`            | [Cancels the write](#can-i-cancel-an-operation)                            |

```js
await bucket.file("image.jpg").write(data, {
  type: "image/jpeg",
  cache: "1h",
  disposition: "inline",
  metadata: { author: "alice" },
});
```

With `cache`, browsers and CDNs that open the [URL of the file](#filepublicurl) keep a copy for that long. If you replace the file, they can show the old one until then. A text that is not a duration is used as the whole `Cache-Control` header, and throws if it cannot be one, like `"1 huor"`:

```js
await file.write(data, { cache: 3600 }); // seconds
await file.write(data, { cache: "1h" }); // the same
await file.write(data, { cache: "private, max-age=3600" }); // only browsers
await file.write(data, { cache: "no-cache" }); // always check for changes
```

> **Note:** The filesystem has no metadata store, so it does not keep any of these options. Use the [Memory provider](#memory) when developing against metadata: it is the one provider that ignores nothing.

Anything past ~8 MiB is uploaded in chunks. For files that are too big for the memory, pass a stream. See [Large file uploads](#large-file-uploads).

It resolves to the file itself, so a write can be the start of a chain:

```js
const file = await bucket.file("notes.txt").write("hello");
console.log(await file.text()); // "hello"
```

#### Related methods

- [`bucket.create(body, options?)`](#create): write under a generated name.

### file.copyTo(path)

Creates a duplicate of the file at a new path, keeping the original, and resolves to the copy:

```js
await file.copyTo("backup/photo.jpg");
await file.copyTo("../published/"); // trailing "/" keeps the file name
await file.copyTo(otherBucket.file("photo.jpg")); // into another bucket
await file.copyTo("public/photo.jpg", { cache: "1y" }); // changing an option
```

The string destination resolves against the bucket or folder the file came from: `"../"` navigates toward the bucket root, a leading `/` means the bucket root, and a trailing `/` copies into that folder keeping the file name. Destinations outside the bucket throw a `BucketError` with code `"INVALID_PATH"`. A file that is already there is replaced.

A path can leave the folder on purpose, so if it comes from a user, pass a file of that folder instead, which cannot: `file.copyTo(folder.file(path))`. Pass a `BucketFile` instead of a string to copy into another bucket, even one from a different provider.

Within the same bucket, S3, R2, GCS, Azure and Backblaze copy the file on their side, without downloading it. Files over 5 GB on S3 and R2 are copied in parts, which does not keep their S3 tags, and files over 1 GB on Backblaze are downloaded and uploaded again. If one of these changes during the copy, it throws a `BucketError` with code `"CONFLICT"` and nothing is copied.

The copy keeps the `type`, `cache`, `disposition` and `metadata` of the original, except on the filesystem, which stores none of them. To change some of them, pass the same options as in [`.write()`](#filewritebody-options), also with a `signal` to cancel the copy. The ones that you do not pass are kept, and `metadata` replaces all the keys of the original:

```js
await file.copyTo("photo.jpg", { type: "image/jpeg", metadata: {} });
```

Changing them takes one more request on S3, R2 and GCS, to read those of the original. On Azure the `type`, `cache` and `disposition` change right after the copy, so if that fails it throws and the copy stays with the original ones.

Some providers are stricter than others about metadata: Azure does not allow dashes in its keys, and only GCS and Memory accept keys with spaces or text that is not ASCII. A copy that the destination cannot store throws instead of losing the metadata.

```js
const doc = bucket.folder("drafts").file("doc.md");
const copy = await doc.copyTo("copy.md"); // drafts/copy.md
const published = await doc.copyTo("../published/"); // published/doc.md
published.path; // "published/doc.md"
```

#### Related methods

- [`.moveTo(path)`](#filemovetopath): same, deleting the original.
- [`.rename(name)`](#filerenamename): change only the name.

### file.moveTo(path)

Moves the file to a new path, deleting the original, and resolves to the moved file:

```js
await file.moveTo("photos/avatar.jpg");
await file.moveTo(otherBucket.file("avatar.jpg")); // into another bucket
```

The destination follows the same rules as [`copyTo()`](#filecopytopath), takes the same options, and also replaces a file that is already there. The options cannot change for a file that stays in the same path, which throws `"INVALID_OPTIONS"`.

```js
const avatar = await bucket.file("tmp/upload.jpg").moveTo("photos/avatar.jpg");
avatar.path; // "photos/avatar.jpg"
```

A move is a copy followed by a [`delete()`](#filedelete) of the source, so on a versioned bucket it leaves the source path's history behind exactly as a plain delete would. The bytes live at the new path and the old path stops resolving, but its earlier versions stay until a lifecycle rule expires them. On the filesystem it is a single atomic rename instead, with nothing left behind.

#### Related methods

- [`.copyTo(path)`](#filecopytopath): same, keeping the original.

### file.rename(name)

Renames the file within the same directory, resolving to the renamed file:

```js
const renamed = await bucket.file("photos/old-name.jpg").rename("new-name.jpg");
renamed.path; // "photos/new-name.jpg"
```

Throws if `name` is empty, `"."`, `".."`, or contains a `/`; use `.moveTo()` to change directories. A file that already has that name is replaced.

#### Related methods

- [`.moveTo(path)`](#filemovetopath): move anywhere in the bucket.

### file.delete()

Deletes the file, resolving to it. Pass a [`{ signal }`](#can-i-cancel-an-operation) to cancel it:

```js
const gone = await bucket.file("temp.txt").delete();
gone.path; // "temp.txt", useful for logging what was deleted
```

Afterwards the path stops resolving: `.exists()` is
`false`, reads throw `NOT_FOUND`, and `.info()` is `null`. Deleting a file that
is already gone is a no-op, not an error.

On a versioned bucket the earlier versions are kept, so deleting is reversible
and keeps costing storage until a lifecycle rule expires them. Backblaze B2 is
always versioned: `.delete()` hides the file rather than deleting a version,
which stops the path resolving without uncovering the version before it.

#### Related methods

- [`bucket.delete(filter)`](#delete): delete many files at once.

### file.stream()

Returns a web `ReadableStream<Uint8Array>` of the file contents, synchronously:

```js
bucket.file("video.mp4").stream();
```

Works in any runtime and matches `Blob.stream()`, so it plugs straight into `Response`, `pipeTo()`, and other web APIs. Remote providers send the request on the first read, so a stream you never read downloads nothing.

```js
const stream = bucket.file("video.mp4").stream();
return new Response(stream); // stream it straight to an HTTP response
```

#### Related methods

- [`.nodeReadable()`](#filenodereadable): the Node.js flavor.

### file.nodeReadable()

Returns a Node.js `Readable` stream of the file contents:

```js
bucket.file("data.csv").nodeReadable();
```

Use it with Node.js `pipeline()` or any library that expects a Node stream.

```js
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

await pipeline(
  bucket.file("data.csv").nodeReadable(),
  createGzip(),
  bucket.file("data.csv.gz").nodeWritable(),
);
```

#### Related methods

- [`.stream()`](#filestream): the web flavor.

### file.writable()

Returns a web `WritableStream` that writes to the file, synchronously. It takes bytes and strings:

```js
bucket.file("output.txt").writable();
```

Use it as the target of `.pipeTo()` from any web `ReadableStream`. The stream uploads in ~8 MiB chunks with backpressure, so arbitrarily large files upload with constant memory.

```js
const stream = bucket.file("output.txt").writable();
await readableStream.pipeTo(stream);
```

#### Related methods

- [`.nodeWritable()`](#filenodewritable): the Node.js flavor.

### file.nodeWritable()

Returns a Node.js `Writable` stream that writes to the file:

```js
bucket.file("output.txt").nodeWritable();
```

Use it with Node.js `pipeline()` or any library that writes to a Node stream.

```js
import { pipeline } from "node:stream/promises";

await pipeline(
  bucket.file("input.txt").nodeReadable(),
  bucket.file("output.txt").nodeWritable(),
);
```

#### Related methods

- [`.writable()`](#filewritable): the web flavor.

### file.publicUrl()

Retrieves the file's permanent, unauthenticated URL, or `null`:

```js
await bucket.file("logo.png").publicUrl();
// "https://my-bucket.s3.us-east-1.amazonaws.com/logo.png" or null
```

Every provider takes a `publicUrl` config option: the origin the bucket is served from. Set it and `publicUrl()` returns `${publicUrl}/${file.path}`, which is how you put a CDN in front of a bucket (CloudFront over S3, Front Door over Azure, nginx over a local directory) and how dev and production return working URLs from the same code:

```js
const bucket = dev
  ? FS("./public", { publicUrl: "http://localhost:3000/static" })
  : S3("my-bucket", { publicUrl: "https://cdn.example.com" });

await bucket.file("logo.png").publicUrl();
// dev:  "http://localhost:3000/static/logo.png"
// prod: "https://cdn.example.com/logo.png"
```

It is a declaration of where the bucket is served, not a promise that the URL resolves: the library does not serve the files, and a CDN pointed at the wrong bucket produces a wrong URL just as a local directory nobody is serving does.

The [environment variable](#services) for it, like `AWS_PUBLIC_URL`, applies to every bucket of that provider. If you have several, pass each one its own `publicUrl`.

Without it you get the provider's canonical address, which only answers if the bucket or object is publicly readable, and `null` where there is no such address: the local filesystem, and R2 (whose storage endpoint rejects unsigned requests). See the availability table at the top of this chapter for a per-provider summary. It does not check whether the file is public, so for private files use [`signedUrl()`](#filesignedurlopts).

#### Related methods

- [`.signedUrl(opts?)`](#filesignedurlopts): a time-limited URL for private files.

### file.signedUrl(opts)

Creates a time-limited signed URL to download the file:

```js
await file.signedUrl(); // lasts 1 hour
await file.signedUrl({ expires: "15min" }); // a duration
await file.signedUrl({ expires: 900 }); // or seconds
```

An `expires` that is not a valid duration, or is not positive, and any other option throw a `BucketError` with code `"INVALID_OPTIONS"`, even where the result would be `null`. So does one longer than 7 days on S3, R2, GCS and Backblaze, which is the most they allow.

On S3, a URL signed with temporary credentials stops working when they expire, which can be well before `expires`. That is the case for the roles of Lambda, ECS, EKS and EC2, so use the keys of an IAM user for the URLs that have to last.

The URL is cryptographically signed with your credentials and grants anyone holding it read access until it expires, so a private object can be shared without opening the bucket. Returns `null` when the credentials cannot sign: on GCS without a [service-account private key](#google-cloud-storage), on Azure when authenticating with managed identity instead of an account key, and always on the filesystem and in-memory providers, which have nothing to sign for. On Backblaze the URL can also open [files with a longer version of the same name](#backblaze-b2).

```js
const url = await bucket.file("invoice.pdf").signedUrl({ expires: "15min" });
await sendEmail({ to: user.email, link: url });
```

#### Related methods

- [`.uploadUrl(opts?)`](#fileuploadurlopts): the same for uploads.
- [`.publicUrl()`](#filepublicurl): the permanent address of public files.

### file.uploadUrl(opts)

Creates a time-limited signed URL that accepts a `PUT` upload to this path:

```js
await file.uploadUrl(); // lasts 1 hour
await file.uploadUrl({ expires: "5min" }); // a duration
await file.uploadUrl({ expires: 300 }); // or seconds
```

It lets a browser upload directly to the bucket without ever seeing your credentials. Same `expires` and `null` rules as `signedUrl()`, plus `null` on Backblaze, whose API has no standalone upload URLs (use `.write()` instead).

```js
// Server: hand the browser an upload address, and remember its id
const id = crypto.randomUUID();
const upload = bucket.folder("uploads").file(`${id}.jpg`);
const url = await upload.uploadUrl({ expires: "5min" });

// Browser: upload straight to the bucket
await fetch(url, { method: "PUT", body: fileInput.files[0] });
```

The browser blocks this unless the bucket allows it. In the CORS settings of your provider, allow the `PUT` method and the `Content-Type` header from the origin of your site, like `https://example.com`. On Azure, allow the `x-ms-blob-type` header as well.

Until it expires, the URL can be used many times, to store any content of any size and type in that path. That includes replacing the file after you check it, so copy it to a path of your own first, and only check and use the copy. If the browser sends the `id` back, check that you gave it to that user. The folders also stop an `id` like `../invoices/1` from reaching your other files:

```js
const upload = bucket.folder("uploads").file(`${id}.jpg`);
const photo = await upload.copyTo(bucket.folder("photos").file(`${id}.jpg`));
const { size, type } = await photo.info();
if (type !== "image/jpeg" || size > 10 * 1024 * 1024) {
  await photo.delete();
  throw new Error("Not a valid photo");
}
```

The one in `uploads/` can be written again until the URL expires, so delete that folder later, for example with a lifecycle rule.

Azure also requires a header saying which kind of blob to create:

```js
await fetch(url, {
  method: "PUT",
  headers: { "x-ms-blob-type": "BlockBlob" },
  body: fileInput.files[0],
});
```

#### Related methods

- [`.signedUrl(opts?)`](#filesignedurlopts): the same for downloads.
- [`.write(body)`](#filewritebody-options): upload through your server instead.

## Services

All services share the same API. The only difference is how you initialize the bucket. The small differences are noted in each section, please familiarize yourself with the ones you use:

### Filesystem FS

Treats a local folder as a bucket. Useful for development, testing, or when you just want a consistent file API over local disk.

```js
import { FS } from "bucket"; // also exported as FileSystem

const bucket = FS("./my-folder");
```

The path is resolved relative to the current working directory. No credentials needed.

It takes one option, `publicUrl` (or `FS_PUBLIC_URL`): the origin whatever serves the directory is reachable at, so `file.publicUrl()` returns a working URL in development instead of `null`.

```js
FS("./public", { publicUrl: "http://localhost:3000/static" });
```

Paths are bucket-relative, exactly like the remote providers: a leading `/` means the bucket root (the folder above), never the filesystem root, and `file.path` is the path within the bucket. The real location on disk is `join(root, file.path)`. Nothing ever resolves outside the root folder; escapes throw a `BucketError` with code `"INVALID_PATH"`.

Symlinks inside the folder are followed when you read them by name, even to outside of it, so do not let users create them there. Writing to a linked file replaces the link, not the file it points to.

Upper and lower case follow the rules of the disk. On macOS and Windows `a.txt` and `A.txt` are usually the same file, while on Linux and on the remote providers they are two.

A name cannot be a file and a folder at the same time, as it can on the remote providers: with a file `users/1`, writing `users/1/avatar.png` throws a `BucketError` with code `"CONFLICT"`.

`list()` skips linked files and folders, so `bucket.delete()` never deletes what is inside of a linked folder. Opening that folder by its name does reach it: `bucket.folder("link").delete(/./)` deletes the files inside, even if they are outside of the bucket.

As a safety net, passing the bucket's own OS path back in throws instead of silently nesting: `FS("/data").file("/data/a.png")` is almost always a mistake for `file("a.png")`, so it throws `INVALID_PATH` with the suggested fix rather than creating `/data/data/a.png`.

Writes and copies go to a hidden `.bucket-<id>.tmp` file in the same folder, which is renamed into place on completion, so a file is never observable half-written. `list()` skips these files, which are only left behind if the process dies partway. Overwriting a file keeps its permissions.

### Memory

An in-memory bucket backed by a `Map`, for tests: fast, no disk, nothing to clean up, and isolated per instance.

```js
import { Memory } from "bucket";

const bucket = Memory();
await bucket.file("hello.txt").write("hello");
```

It is for tests only. It is not a cache, not a scratch bucket, and not for production: the data lives in one process's heap, dies with it, and is never shared. Two `Memory()` calls are two separate buckets, which is what lets tests run in parallel without colliding.

It keeps everything a write is given, exactly as the remote providers do: `type`, `metadata`, `cache` and `disposition` all round-trip through `info()`. The filesystem is the one provider that drops them, so develop against Memory rather than `FS` if you use metadata:

```js
const file = await bucket.file("report.txt").write("a,b", {
  type: "text/csv",
  metadata: { owner: "ana" },
});

const info = await file.info();
info?.type; // "text/csv", not "text/plain"
```

Everything else matches the remote providers exactly: folders and path resolution, the error codes, `AbortSignal` support, both stream flavours, and `publicUrl` (which returns `null` unless you set the option, since nothing serves these bytes). `signedUrl()` and `uploadUrl()` are always `null`: there is no endpoint to sign for. Nothing is versioned, so a deleted file is gone.

| Option      | Env var             |
| ----------- | ------------------- |
| `publicUrl` | `MEMORY_PUBLIC_URL` |

The options go after a name, which only shows in `bucket.info()`:

```js
const bucket = Memory("test", { publicUrl: "https://cdn.example.com" });
```

### Backblaze B2

```js
import { B2 } from "bucket"; // also exported as Backblaze

const bucket = B2("my-bucket-name", {
  id: "...", // Application Key ID
  secret: "...", // Application Key
});
```

Master keys and keys restricted to one or several buckets work. With a key for a single bucket you can leave out the name. A key that is not restricted needs the `listBuckets` capability, since the bucket is resolved by name when authenticating.

Environment variable fallbacks:

| Option      | Env var                 |
| ----------- | ----------------------- |
| bucket name | `B2_BUCKET`             |
| `id`        | `B2_APPLICATION_KEY_ID` |
| `secret`    | `B2_APPLICATION_KEY`    |
| `publicUrl` | `B2_PUBLIC_URL`         |

Backblaze signs access to the start of a name, not to one file. Whoever has a `signedUrl()` for `invoice-1` can change it to open `invoice-10.pdf`, though one for `invoice-1.pdf` does not. If your names can start like others, or you need `uploadUrl()`, use the S3-compatible API of Backblaze instead. It needs an application key that is not the master key:

```js
import { S3 } from "bucket";

const bucket = S3("my-bucket-name", {
  id: "...", // Application Key ID
  secret: "...", // Application Key
  region: "us-west-004", // from the bucket's endpoint
  url: "https://s3.us-west-004.backblazeb2.com",
});
```

### AWS S3

```js
import { S3 } from "bucket";

const bucket = S3("my-bucket-name", {
  id: "...", // Access Key ID
  secret: "...", // Secret Access Key
  region: "us-east-1", // defaults to us-east-1
  url: "...", // optional: endpoint, without the bucket
});
```

Environment variable fallbacks:

| Option         | Env var                              |
| -------------- | ------------------------------------ |
| bucket name    | `AWS_BUCKET`                         |
| `id`           | `AWS_ACCESS_KEY_ID`                  |
| `secret`       | `AWS_SECRET_ACCESS_KEY`              |
| `region`       | `AWS_REGION` or `AWS_DEFAULT_REGION` |
| `sessionToken` | `AWS_SESSION_TOKEN`                  |
| `url`          | `AWS_ENDPOINT_URL`                   |
| `publicUrl`    | `AWS_PUBLIC_URL`                     |

`sessionToken` is the third part of a temporary STS credential. If you pass temporary keys by hand, pass it with them, since `AWS_SESSION_TOKEN` is only read together with the other two variables. You rarely need to: leave all three unset and the credentials are resolved for you, from the environment variables on Lambda, from the role of the pod on EKS (IRSA or Pod Identity), from the container credentials endpoint on ECS, and from the instance metadata service (IMDSv2) on EC2.

The `url` option is the endpoint **without** the bucket, which lets you point at any S3-compatible service:

```js
S3("my-bucket", { url: "http://127.0.0.1:9000" });
// requests go to http://127.0.0.1:9000/my-bucket/<key>
```

With no `url`, requests use AWS's virtual-hosted endpoint, `https://my-bucket.s3.<region>.amazonaws.com`. With one, the bucket is appended as a path segment, which is what MinIO, DigitalOcean Spaces and Ceph expect. Leave it unset for real AWS: S3 has deprecated path-style addressing.

The user or role needs `s3:ListBucket` on the bucket (`arn:aws:s3:::my-bucket`), and `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and `s3:AbortMultipartUpload` on its files (`arn:aws:s3:::my-bucket/*`).

#### Bunny Storage

Create the storage zone with **S3 Compatibility** turned on, since it cannot be enabled later, and find the credentials in its **Access** tab:

```js
import { S3 } from "bucket";

const bucket = S3("my-zone", {
  id: "my-zone", // the zone name again
  secret: "...", // the zone password
  region: "de", // the zone's main region
  url: "https://de-s3.storage.bunnycdn.com", // starts with the same region
  publicUrl: "https://my-zone.b-cdn.net", // optional: its pull zone, for publicUrl()
});
```

Avoid `?`, `<`, `>` and `"` in file names. Bunny removes the last three and cuts the name at a `?`, without an error, so `a?1.txt` and `a?2.txt` overwrite each other. It also ignores metadata keys that have an underscore.

### Cloudflare R2

```js
import { R2 } from "bucket"; // also exported as CloudflareR2

const bucket = R2("my-bucket", {
  id: "...", // Access Key ID
  secret: "...", // Secret Access Key
  account: "...", // Cloudflare account id
});
```

Create the keys in the R2 page of the dashboard, under API Tokens, with the "Object Read & Write" permission.

The endpoint is derived from `account`: `https://<account>.r2.cloudflarestorage.com/my-bucket`. Pass `url` instead for a custom endpoint, without the bucket name, which gets appended. For a bucket with a jurisdiction the `url` is `https://<account>.eu.r2.cloudflarestorage.com`. Giving both is fine if they agree; if they disagree, or if neither is set, the constructor throws a `BucketError` with code `"INVALID_CONFIG"`.

R2's storage endpoint is never publicly readable, so `file.publicUrl()` returns `null` unless you set `publicUrl` to the bucket's public domain (the `r2.dev` subdomain or a custom domain configured in Cloudflare):

```js
const bucket = R2("my-bucket", { publicUrl: "https://cdn.example.com" });
await bucket.file("logo.png").publicUrl();
// "https://cdn.example.com/logo.png"
```

Environment variable fallbacks:

| Option         | Env var                |
| -------------- | ---------------------- |
| bucket name    | `R2_BUCKET`            |
| `account`      | `R2_ACCOUNT_ID`        |
| `id`           | `R2_ACCESS_KEY_ID`     |
| `secret`       | `R2_SECRET_ACCESS_KEY` |
| `region`       | `R2_REGION`            |
| `sessionToken` | `R2_SESSION_TOKEN`     |
| `url`          | `R2_URL`               |
| `publicUrl`    | `R2_PUBLIC_URL`        |

### Google Cloud Storage

```js
import { GCS } from "bucket";

const bucket = GCS("my-bucket", {
  clientEmail: "...", // "client_email" in the service account's JSON file
  privateKey: "...", // "private_key" in the same file
});
```

The credentials are the first of these that is available:

1. The `clientEmail` and `privateKey` options, which have to be passed together
2. `GOOGLE_APPLICATION_CREDENTIALS` (path to a service-account JSON file)
3. `GCS_CLIENT_EMAIL` + `GCS_PRIVATE_KEY`
4. The GCP metadata server (Cloud Run, GKE, Compute Engine)

| Option        | Env var                          |
| ------------- | -------------------------------- |
| bucket name   | `GCS_BUCKET`                     |
| `clientEmail` | `GCS_CLIENT_EMAIL`               |
| `privateKey`  | `GCS_PRIVATE_KEY`                |
| credentials   | `GOOGLE_APPLICATION_CREDENTIALS` |
| `publicUrl`   | `GCS_PUBLIC_URL`                 |

Give the service account the "Storage Object User" role on the bucket. With "Storage Object Creator" it can write new files, but not overwrite them. On Compute Engine, the virtual machine also needs the "Read Write" or the "Full" scope for Storage, since by default it can only read.

Signing uses the private key directly, so `signedUrl()` and `uploadUrl()` return `null` under the metadata server. The user credentials written by `gcloud auth application-default login` are not supported, since they have no private key: `GOOGLE_APPLICATION_CREDENTIALS` has to point to a service-account JSON file.

Pass `{ url, anonymous }` (or set `GCS_URL` / `GCS_ANONYMOUS`) to point at an emulator such as fake-gcs-server:

```js
const bucket = GCS("my-bucket", {
  url: "http://localhost:4443",
  anonymous: true,
});
```

### Azure Blob Storage

```js
import { Azure } from "bucket";

const bucket = Azure("my-container", {
  account: "my-account",
  key: "base64-account-key",
});
```

You can also pass a full connection string, or omit the key to use Managed Identity on Azure-hosted infrastructure (virtual machines, App Service, Functions and Container Apps). On Kubernetes (AKS) that is the identity of the node, since Workload Identity is not supported.

```js
// Connection string, including the ones for the China and US Government clouds
const bucket = Azure("my-container", {
  connectionString:
    "DefaultEndpointsProtocol=https;AccountName=...;AccountKey=...;",
});
```

```js
// Managed Identity, no key needed
const bucket = Azure("my-container", { account: "my-account" });
```

That is the system-assigned identity. For a user-assigned one, add its client id:

```js
const bucket = Azure("my-container", {
  account: "my-account",
  clientId: "00000000-0000-0000-0000-000000000000",
});
```

Give the identity the "Storage Blob Data Contributor" role on the container. Until then every request fails with `"FORBIDDEN"`, and a new role can take 10 minutes to work.

| Option             | Env var                                                        |
| ------------------ | -------------------------------------------------------------- |
| container name     | `AZURE_CONTAINER`                                              |
| `account`          | `AZURE_ACCOUNT` or `AZURE_STORAGE_ACCOUNT`                     |
| `key`              | `AZURE_KEY` or `AZURE_STORAGE_KEY`                             |
| `clientId`         | `AZURE_CLIENT_ID`                                              |
| `url`              | `AZURE_URL`                                                    |
| `connectionString` | `AZURE_CONNECTION_STRING` or `AZURE_STORAGE_CONNECTION_STRING` |
| `publicUrl`        | `AZURE_PUBLIC_URL`                                             |

`account`, `key` and `connectionString` are read as a group: if you pass any of them, none are read from the environment. An `account` alone therefore always means Managed Identity, even with `AZURE_KEY` set.

The `url` option points at the Azurite emulator or a custom/sovereign cloud, e.g. `http://127.0.0.1:10000/devstoreaccount1`.

### More?

Open an [issue or PR](https://github.com/franciscop/bucket) if you'd like to see another service supported.

## Guides

A `BucketFile` is a **lazy remote handle, not a `Blob`**. It exposes the same read methods as a `Blob`, but to hand it to a Web API materialize it first:

- **`file.stream()`**: a web `ReadableStream`, for streaming bodies (no buffering).
- **`await file.blob()`**: a real `Blob`, for APIs that need one (`FormData`).

> Passing the `BucketFile` object _itself_ to `new Response(file)` or `FormData.append(name, file)` will **not** work: it is not a `Blob`, and would send the text `[object Object]`. Always use `.stream()` or `.blob()`.

### Serve over HTTP

`file.stream()` is a web `ReadableStream`, which is exactly what `Response` accepts, so bytes reach the client without the server ever holding the file:

```js
// Bun.serve, Next.js, Hono, or any fetch handler
export default {
  fetch(req) {
    return new Response(bucket.file("video.mp4").stream(), {
      headers: { "content-type": "video/mp4" },
    });
  },
};
```

Hardcoding the type only works when you already know it. [`info()`](#fileinfo) returns the real one, and doubles as the existence check:

```js
export default {
  async fetch(req) {
    let file;
    try {
      const path = decodeURIComponent(new URL(req.url).pathname).slice(1);
      file = bucket.folder("public").file(path);
    } catch {
      return new Response("Not found", { status: 404 }); // Not a valid path
    }

    const info = await file.info();
    if (!info) return new Response("Not found", { status: 404 });

    return new Response(file.stream(), {
      headers: {
        "content-type": info.type ?? "application/octet-stream",
        "last-modified": info.modified.toUTCString(),
      },
    });
  },
};
```

Serve a folder like this one instead of the whole bucket, so that nobody can read your other files. A path that tries to leave it, with `..`, throws. Files are served with the type that they were stored with, so if users upload to this folder, [check the type](#accept-an-upload) when they do.

Asking for the info costs one extra round trip to the provider, so skip it when the type is known and a missing file can simply throw. To answer `Range` requests (video scrubbing, resumable downloads) see [`file.slice()`](#fileslice).

Proxying spends your server's bandwidth on every byte. When the client can talk to the provider directly, redirect to a [`signedUrl()`](#filesignedurlopts) and let it do the transfer:

```js
const url = await file.signedUrl({ expires: "15min" });
return Response.redirect(url, 302);
```

### Attach to `FormData`

`FormData` needs a real `Blob`, so materialize the file with `await file.blob()`. Pass `file.name` as the third argument: without it the part carries no usable filename (`blob` on Node, empty on Bun) and servers commonly reject it or store it under the wrong name.

```js
const form = new FormData();
const file = bucket.file("avatar.png");
form.append("avatar", await file.blob(), file.name);

await fetch("https://api.example.com/upload", { method: "POST", body: form });
```

The blob carries the file's content type, so the part arrives as `image/png` rather than as opaque bytes.

This holds the whole file in memory, which is inherent to `FormData`: it needs the total length before it can build the multipart body. For large files send the body as a stream instead, as below.

### Streaming with fetch()

Passing `file.stream()` as a request body hands a file to another service without buffering it anywhere in between, so size stops mattering:

```js
await fetch("https://api.example.com/ingest", {
  method: "PUT",
  body: bucket.file("big.csv").stream(),
  duplex: "half", // Node needs it when the body is a stream
});
```

Set `duplex: "half"` whenever the body is a stream: Node throws without it.

Since the length is not known up front the request is sent chunked, with no `Content-Length`. Most APIs accept that, but some require a length and will reject it; send `await file.blob()` in that case and accept the buffering. Streaming request bodies work on Node, Bun and Deno. In browsers they need a recent version, and Chrome also needs HTTP/2.

### Store fetch() file

```js
// Streamed, without holding it all in memory
const res = await fetch("https://example.com/image.png");
await bucket.file("image.png").write(res);
```

The body of a request in your server works the same way, since it is also a stream:

```js
export default {
  async fetch(req) {
    if (!req.body) return new Response("Empty", { status: 400 });
    await bucket.file("upload.bin").write(req.body);
    return new Response("ok");
  },
};
```

### Accept an upload

Whoever uploads a file chooses its name and its type, so trust neither. An HTML page called `x.html` can say that it is an `image/png`, and would run its scripts in your domain if you serve it as HTML.

Check the type against your own list and pass it to [`create()`](#create). It writes the file under a random name, with the extension and the type that you allowed, whatever the original name says. Frameworks built on web standards (Hono, Next.js, Elysia, Bun, Deno, SvelteKit) give you a `File` from `FormData`:

```js
const IMAGES = ["image/png", "image/jpeg", "image/webp"];

// Bun.serve, Hono, Next.js route handlers, Elysia, ...
export default {
  async fetch(req) {
    const form = await req.formData();
    const avatar = form.get("avatar");
    if (!(avatar instanceof File) || !IMAGES.includes(avatar.type))
      return new Response("Not an image", { status: 400 });

    const { type } = avatar;
    const file = await bucket.folder("avatars").create(avatar, { type });
    return Response.json({ path: file.path }); // "avatars/V1StGXR8Z5jdHi6BmyT2a.png"
  },
};
```

Leave SVG out of the list, since it can contain scripts too. The content can still be something else, but browsers will not run it as a page.

`req.formData()` keeps the whole request in memory, so limit its size in your server, like with `maxRequestBodySize` in Bun. For large files, use one of the streaming examples below.

### Fastify uploads

`@fastify/multipart` gives you each file as a Node stream in `part.file`, so it never has to fit in memory:

```js
import Fastify from "fastify";
import multipart from "@fastify/multipart";

const IMAGES = ["image/png", "image/jpeg", "image/webp"];
const uploads = bucket.folder("uploads");

const app = Fastify();
app.register(multipart, {
  limits: {
    files: 1,
    fileSize: 10 * 1024 * 1024,
    fields: 10, // The text fields stay in memory
    fieldSize: 10_000,
  },
});

app.post("/upload", async (req, reply) => {
  const part = await req.file();
  if (!IMAGES.includes(part?.mimetype)) {
    part?.file.resume(); // Or the next request of this client can hang
    return reply.code(415).send("Not an image");
  }

  // Stream the file into the uploads folder
  const file = await uploads.create(part.file, { type: part.mimetype });

  // The limit cuts larger files, so delete the incomplete image
  if (part.file.truncated) {
    await file.delete();
    return reply.code(413).send("The image is too large");
  }
  return { path: file.path };
});
```

The list of types is there for the reasons in [Accept an upload](#accept-an-upload).

### Express and Multer

Multer takes a storage engine, which is where the upload goes. This one streams to the bucket and puts the `BucketFile` on `req.file`, plus the `path` and `size` that Multer users expect:

```js
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import express from "express";
import multer from "multer";

const IMAGES = ["image/png", "image/jpeg", "image/webp"];

const app = express();

function bucketStorage(bucket) {
  return {
    _handleFile(req, file, callback) {
      let size = 0;
      const meter = new Transform({
        transform(chunk, encoding, done) {
          size += chunk.length;
          done(null, chunk);
        },
      });
      Promise.all([
        pipeline(file.stream, meter),
        bucket.create(meter, { type: file.mimetype }),
      ])
        .then(([, bucketFile]) => {
          callback(null, { bucketFile, path: bucketFile.path, size });
        })
        .catch((error) => {
          meter.destroy(error);
          callback(error);
        });
    },
    // Called when Multer rolls an upload back
    _removeFile(req, file, callback) {
      if (!file.bucketFile) return callback(null);
      file.bucketFile.delete().then(() => callback(null), callback);
    },
  };
}

const upload = multer({
  storage: bucketStorage(bucket.folder("uploads")),
  limits: {
    files: 1,
    fileSize: 10 * 1024 * 1024,
    fields: 10, // The text fields stay in memory
    fieldSize: 10_000,
  },
  fileFilter(req, file, callback) {
    callback(null, IMAGES.includes(file.mimetype));
  },
});

app.post("/upload", upload.single("profile"), (req, res) => {
  if (!req.file) return res.status(400).send("Not an image");
  res.json({ path: req.file.path }); // req.file.bucketFile is the BucketFile
});

app.use((error, req, res, next) => {
  if (!(error instanceof multer.MulterError)) return next(error);
  const status = error.code === "LIMIT_FILE_SIZE" ? 413 : 400;
  res.status(status).send(error.message);
});
```

The same engine works with NestJS, whose `FileInterceptor` takes a Multer `storage`.

### Formidable uploads

Formidable's `fileWriteStreamHandler` has to return a `Writable` synchronously, so bridge it with a `PassThrough` and keep the upload's promise on the file that Formidable hands you:

```js
import formidable, { multipart } from "formidable";
import { PassThrough } from "node:stream";

const IMAGES = ["image/png", "image/jpeg", "image/webp"];
const uploads = bucket.folder("uploads");

const form = formidable({
  enabledPlugins: [multipart], // The others skip the filter
  maxFiles: 1,
  maxFileSize: 10 * 1024 * 1024,
  filter: ({ name, mimetype }) =>
    name === "profile" && IMAGES.includes(mimetype),
  fileWriteStreamHandler(file) {
    const stream = new PassThrough();
    file.bucketFile = uploads.create(stream, { type: file.mimetype });
    file.bucketFile.catch((error) => {
      form.emit("error", error); // Or a refused upload never gets an answer
      form.resume(); // Or the next request of this client fails
    });
    return stream;
  },
});

const [fields, files] = await form.parse(req);
if (!files.profile) throw new Error("Not an image");
const profile = await files.profile[0].bucketFile;
console.log(profile.path); // "uploads/81K2ladhL1tVdNrDvhPLR.png"
```

Putting the promise on `file` rather than on a variable outside the handler keeps each upload tied to its own field, so for a form with several files you only have to raise `maxFiles` and accept their names in `filter`. Await every one of them, since that is where you see the ones that failed.

### Large file uploads

There is nothing to do. Large files are chunked internally using whatever mechanism each provider expects, and streamed straight to disk on the filesystem, so uploading a small file and a huge one is the same call:

```js
await bucket.file("notes.txt").write("hello"); // a few bytes
await bucket.file("backup.tar").write(stream); // tens of gigabytes
```

Under ~8 MiB the body goes out as a single request. Past that, the upload switches to the provider's own chunked protocol:

| Provider   | Used internally                                       |
| ---------- | ----------------------------------------------------- |
| S3, R2     | Multipart upload (`UploadPart`, `CompleteMultipart…`) |
| Backblaze  | Large files (`b2_start_large_file`, `b2_upload_part`) |
| Azure      | Blocks (`Put Block`, `Put Block List`)                |
| GCS        | Resumable upload session                              |
| Filesystem | Streamed to disk, nothing to chunk                    |
| Memory     | Held as one buffer, nothing to chunk                  |

A stream, a `Response`, a `Blob` or a file from a bucket only needs the memory for about one chunk, so this works with a file far larger than the machine's RAM:

```js
import { createReadStream } from "node:fs";

await bucket.file("backup.tar").write(createReadStream("./backup.tar"));
```

The same holds for [`writable()`](#filewritable) and [`nodeWritable()`](#filenodewritable), and for copying between providers, where the bytes are streamed rather than buffered:

```js
await r2.file("backup.tar").write(s3.file("backup.tar"));
```

A write that fails or is aborted partway cleans up the chunks it already uploaded, so a broken upload leaves nothing behind: no partial object, and no half-finished multipart session quietly accruing storage charges. The exception is Azure, which cannot cancel an upload: there is no partial file, but it keeps the chunks for a week before deleting them.

Cleaning up takes at most 10 seconds. If the service does not answer in that time, your process is killed, or you cancel just as the upload starts, the unfinished upload stays there, and S3, R2 and Backblaze bill its chunks. A lifecycle rule in the bucket that deletes incomplete uploads covers those cases.

When two large uploads write the same file at once on Azure, only the first to finish succeeds. The other throws a `BucketError` with code `"CONFLICT"`.

Providers cap how many chunks an upload may have, which sets the ceiling: 10,000 on S3, R2 and Backblaze puts it around 78 GB per file, and Azure's 50,000 blocks around 390 GB.

### Combine buckets

`write()` accepts a `BucketFile` from **any** provider, so moving data between services is one call:

```js
import { S3, FS } from "bucket";

const s3 = S3("my-bucket");
const disk = FS("./downloads");

await disk.file("report.pdf").write(s3.file("report.pdf")); // download S3 → disk
await s3.file("report.pdf").write(disk.file("report.pdf")); // upload disk → S3

// Or stream between them without buffering
await s3.file("a.bin").stream().pipeTo(disk.file("a.bin").writable());
```

**Direction:** `dst.write(src)` is a _pull_, so the file you call it on is the destination and it reads from the argument. `src.copyTo(dst)` and `src.moveTo(dst)` _push_ instead, and both accept either a path in the same bucket or a file from any other one.

### Bun's File

`Bun.file()` and `bucket.file()` are both lazy handles over the same `Blob` read API, one on disk and one in a bucket, so they compose in either direction:

```js
// Local file → bucket
await bucket.file("photo.jpg").write(Bun.file("./local/photo.jpg"));

// Bucket → local file
await Bun.write("./local/photo.jpg", await bucket.file("photo.jpg").blob());
```

Writing to the bucket works for files of any size, but `.blob()` holds the whole file in memory. For large ones, stream it to the disk instead:

```js
const sink = Bun.file("./video.mp4").writer();
for await (const chunk of bucket.file("video.mp4").stream()) sink.write(chunk);
await sink.end();
```

`Bun.file()` does not touch the disk until it is read, so passing one that does not exist fails at `write()` time, not before. Use `await Bun.file(path).exists()` first if the path is not yours.

### Resize with sharp

[sharp](https://sharp.pixelplumbing.com) is a Node transform stream, so it goes between the reader of one file and the writer of another. It keeps the whole image in memory while it works, so limit the size of the ones that you accept. `.rotate()` applies the orientation that phones store in their photos, which would be sideways without it:

```js
import { pipeline } from "node:stream/promises";
import sharp from "sharp";

await pipeline(
  bucket.file("original.jpg").nodeReadable(),
  sharp().rotate().resize(200, 200),
  bucket.file("thumbnail.jpg").nodeWritable(),
);
```

Changing format needs nothing extra: name the destination with the new extension and the stored content type follows from it.

```js
await pipeline(
  bucket.file("original.jpg").nodeReadable(),
  sharp().rotate().resize(400).webp(),
  bucket.file("thumbnail.webp").nodeWritable(), // stored as image/webp
);
```

Both ends are just files, so the source and the result can live in different providers:

```js
await pipeline(
  s3.file("uploads/a.jpg").nodeReadable(),
  sharp().rotate().resize(800),
  r2.file("thumbnails/a.jpg").nodeWritable(),
);
```

sharp runs anywhere Node does. On Bun, [`Bun.Image`](#resize-with-bunimage) does the same job with no dependency, working on bytes instead of streams.

### Resize with `Bun.Image`

Bun ships a native image processor, [`Bun.Image`](https://bun.com/docs/runtime/image), with no dependencies. It reads `Uint8Array` / `Buffer` / `ArrayBuffer` / `Blob` and outputs the same, so it plugs straight into a bucket file: read the bytes, transform, then write the result back.

```js
const src = bucket.file("photos/original.jpg");

// Read the file into Bun.Image
const img = new Bun.Image(await src.bytes());
const { width, height, format } = await img.metadata();

// Resize and re-encode, then hand the bytes back to the bucket
const thumb = await img.resize(200, 200).webp().toBuffer();
await bucket.file("photos/thumb.webp").write(thumb, { type: "image/webp" });
```

The transforms are chainable (`.resize()`, `.rotate()`, `.flip()`, `.flop()`, `.modulate()`), followed by a format (`.png()`, `.jpeg()` or `.webp()`) and an output (`.toBuffer()`, `.bytes()`, `.blob()`). `.avif()` and `.heic()` do not work on Linux. Because both sides speak bytes, this works across providers too. For example, resize an upload sitting on S3 and store the thumbnail on R2:

```js
const buf = await new Bun.Image(await s3.file("a.jpg").bytes())
  .resize(800)
  .jpeg()
  .toBuffer();
await r2.file("thumbnails/a.jpg").write(buf, { type: "image/jpeg" });
```

A few things to know:

- Read the dimensions from `await img.metadata()`. The sync `.width` / `.height` getters report `-1` until the image has been decoded.
- `Bun.Image` buffers the whole image, so read with `.bytes()`, not `.stream()`.
- It is Bun only. On Node or other runtimes use `sharp`, which connects to `.nodeReadable()` and `.nodeWritable()` directly (see [Resize with sharp](#resize-with-sharp) above).

### File types

`mimes` is the table of extensions and types that [`write()`](#filewritebody-options) uses. You can also use it in your own code:

```js
import { mimes } from "bucket";

mimes.png; // "image/png"
mimes.xyz; // undefined
```

The extensions are in lowercase and without the dot. If yours is missing, add it when your app starts, and every bucket will use it:

```js
mimes.dwg = "image/vnd.dwg";

await bucket.file("house.dwg").write(drawing); // stored as image/vnd.dwg
await bucket.create(drawing, { type: "dwg" }); // the same, as fO0k2lRz8qWpAx3cVbNmY.dwg
```

## FAQ

### Does this library ship TypeScript types?

Yes, for all methods. `Bucket` and `BucketFile` fit any provider, so use them for code that should work with all of them:

```ts
import { S3 } from "bucket";
import type { Bucket, FileInfo } from "bucket";

export const photos = S3("my-bucket");

async function describe(
  bucket: Bucket,
  path: string,
): Promise<FileInfo | null> {
  return bucket.file(path).info();
}

await describe(photos, "photo.jpg");
```

Each provider also has its own type: `S3Bucket`, `R2Bucket`, `GCSBucket`, `AzureBucket`, `B2Bucket`, `FSBucket` and `MemoryBucket`. They know which URLs can be `null`. For example, `signedUrl()` always gives a `string` in an `S3Bucket`.

### Which runtimes are supported?

Node.js 20.16 or later, Bun, and Deno, fully. On Node.js 22, it has to be 22.3 or later. Cloudflare Workers works with the remote providers. Enable its `nodejs_compat` flag to use `.nodeReadable()` and `.nodeWritable()`, or to read the credentials from the environment instead of passing them, which also needs a compatibility date of 2025-04-01 or later. `FS` is not supported on Workers: there is no persistent disk, and recent Workers runtimes expose an in-memory `node:fs`, so writes may appear to succeed and then vanish.

Everything else is Web standards: request signing uses **WebCrypto** (`crypto.subtle`), and reads/writes use the Web `fetch`, `Blob`, and Streams APIs, so there is no `node:crypto` dependency. Node's own modules are only needed by the FS provider and the Node streams. For browsers, don't use this library directly (it would expose your credentials); hand the browser [`signedUrl()`](#filesignedurlopts) / [`uploadUrl()`](#fileuploadurlopts) links instead.

### What happens when a file doesn't exist?

`.info()` and `.exists()` never throw for a missing file: they return `null` and `false` respectively. All other read methods (`.text()`, `.json()`, `.arrayBuffer()`, etc.) will throw if the file doesn't exist.

On S3, that needs the `s3:ListBucket` permission on the bucket. Without it, S3 answers `403` for a missing file, so all of them throw `FORBIDDEN`, including `.exists()`.

A bucket that does not exist can look the same as a missing file. To check your name and keys, for example when your server starts, start listing it, which throws if the bucket is not there. The filesystem is the exception, since a missing folder is the same as an empty one:

```js
for await (const file of bucket) break; // only asks for the first page
```

### What happens on a network or auth error?

Methods throw a `BucketError` (a subclass of `Error`). Its `message` has the file and the reason that the provider gave, like `S3 GET error: 403 for "data.txt": AccessDenied, Access Denied`. It also carries structured fields you can branch on:

- `code`: a normalized, uppercase string, one of `"NOT_FOUND" | "FORBIDDEN" | "UNAUTHORIZED" | "CONFLICT" | "INVALID_PATH" | "INVALID_FILTER" | "INVALID_CONFIG" | "INVALID_OPTIONS" | "INVALID_CONTENT" | "ABORTED" | "NETWORK" | "UNKNOWN"`. It means the same thing across every provider, including the filesystem. The exception is wrong keys, since S3 and Azure answer `"FORBIDDEN"` while Google Cloud and Backblaze answer `"UNAUTHORIZED"`, so check for both.
- `status`: the raw HTTP status, when the failure came from an HTTP response (absent for the filesystem).
- `provider`: which backend produced it, by the name you import it with (e.g. `"S3"` or `"B2"`). Absent for the `INVALID_*` codes, which are raised client-side before any provider is involved, and for `"ABORTED"`, which can happen at any point (including mid-request) and describes your own cancellation rather than anything a provider reported. `"INVALID_CONFIG"` is thrown by the constructor, so an unusable bucket fails where you build it. What can only be known by logging in fails on the first request, like a Backblaze key that needs a bucket name. `"INVALID_OPTIONS"` means that a method got an option that does not exist or is not valid. `"INVALID_CONTENT"` means the body passed to a write is not valid, or that you used a slice where a whole file is needed.
- `cause`: the original error, when there was one. For `"NETWORK"`, a connection that failed before the response or while reading it, this is what `fetch()` threw.
- `deleted` and `failed`: only when [`bucket.delete()`](#delete) could not delete every file. They are not enumerable, so logging or serializing the error does not include the files.

Failed connections, `408`, `429`, `500`, `502`, `503` and `504` responses, and the `RequestTimeout` of S3 are tried up to 3 times, with a short wait in between, before the method throws. If the service says how long to wait, with `Retry-After`, it waits that long, up to 10 seconds each time. Uploads and copies on GCS, and starting a large upload on S3, R2 and Backblaze, are only tried again after a `429` or a `503`, since after any other failure they may have worked.

These are tried up to 5 times:

- `bucket.delete()` on S3 and R2, for each group of up to 1000 files. Then it only repeats the ones that are left.
- Uploads, copies and deletions on Backblaze. In a large upload, only the part that failed is sent again.
- Finishing a large upload on S3, R2 and Backblaze, since failing there would discard everything already sent. On Backblaze, that is only after a `429` or a `503`.
- Each part of a [copy over 5 GB](#filecopytopath) on S3 and R2.
- Getting the keys of a role on AWS EKS.

Any other login, and a connection that fails while you are reading a file, are not retried. A login that takes more than 30 seconds fails with `"NETWORK"`, and the next call logs in again.

```js
import { BucketError } from "bucket";

try {
  const text = await bucket.file("data.txt").text();
} catch (err) {
  if (err instanceof BucketError && err.code === "NOT_FOUND") {
    // handle a missing file
  }
}
```

### What happens on a versioned bucket?

Deleting is about the path, never the history. After `.delete()` the path stops resolving (`.exists()` is `false`, reads throw `NOT_FOUND`, `.info()` is `null`, and it is absent from `.list()`, `.scan()` and `.count()`), but the versions written before it are kept:

| Service | Versioning    | What `.delete()` leaves behind               |
| ------- | ------------- | -------------------------------------------- |
| S3      | Optional      | A delete marker; earlier versions stay       |
| GCS     | Optional      | The generations become noncurrent            |
| Azure   | Optional      | The blob and its snapshots go, versions stay |
| B2      | Always on     | A hide marker; every version stays           |
| R2      | Not supported | Nothing, the object is gone                  |
| FS      | Not supported | Nothing, the file is deleted                 |
| Memory  | Not supported | Nothing, the entry is dropped                |

Where versioning is on, deleting is reversible through the provider's own console or API, and the retained versions keep costing storage until a lifecycle rule expires them. Bucket never deletes a version itself, so it will not destroy history that the provider is keeping for you.

Where it is off, and always on R2, the filesystem and the in-memory bucket, `.delete()` is permanent, and so is an overwriting `.write()`. Turn versioning on at the provider if you need an undo.

The same applies to [`.moveTo()`](#filemovetopath) and [`.rename()`](#filerenamename), which delete the source once the copy lands: a move within a versioned bucket duplicates the bytes rather than relocating them.

Backblaze B2 is always versioned, so it hides instead of deleting even when you never turned versioning on. Deleting its newest version would both destroy that version and uncover the one before it, resurrecting old content at a path you just deleted.

### Can I cancel an operation?

Yes. Every method that reads, writes or lists takes an `AbortSignal`, and an aborted operation rejects rather than resolving. The ones that create a URL, like `signedUrl()`, do not take it:

```js
const controller = new AbortController();
setTimeout(() => controller.abort(), 100);

const text = await bucket.file("big.csv").text({ signal: controller.signal });
```

Readers take it as `{ signal }`, writes through the existing options object (`write(content, { signal })`), and the bucket methods after the filter (`list(filter, { signal })`, `delete(/./, { signal })`). Any option that a method does not have throws `"INVALID_OPTIONS"`. `scan()` throws when you call it rather than on the first iteration, and stops a loop already running.

Aborting stops the client, not the server, so it is not a rollback. A single request may already have been committed by the provider even though your call rejects, and a multi-step call stops partway: `bucket.delete(/./, { signal })` leaves already-deleted files deleted, and `moveTo()` aborted between the copy and the delete leaves both copies in place. What is guaranteed is that no further request is made, and that an in-flight multipart upload is cancelled rather than left open and billed, except in the few cases in [Large file uploads](#large-file-uploads).

Treat an abort as "stop as soon as possible", and check the state afterwards if you need to know how far it got.

The error suits both idioms. It is a `BucketError` with `code: "ABORTED"`, and its `name` mirrors the signal's own reason, so a timeout stays distinguishable from a cancel:

```js
try {
  await bucket.file("big.csv").text({ signal: AbortSignal.timeout(5000) });
} catch (err) {
  if (!(err instanceof BucketError)) throw err;
  err.code; // "ABORTED", the same across every provider
  err.name; // "TimeoutError" here, "AbortError" for controller.abort()
  err.cause; // the signal's own reason
}
```

### What are "web streams" vs "node streams"?

When Node.js was created, there was no native streaming in JavaScript. So Node.js built its own streaming system, now known as "Node streams". A few years later, the JavaScript standards body created an official streaming API, first shipped in browsers alongside `fetch()`, now known as "web streams".

The two are not directly compatible. Which one you need depends on what you're connecting to:

- If you're piping to/from a web API (`fetch`, `Response`, `Request`): use web streams (`.stream()`, `.writable()`)
- If you're using a Node.js library like `sharp`, `zlib`, `csv-parse`: use Node streams (`.nodeReadable()`, `.nodeWritable()`)

```js
// Web streams: pipe directly into a fetch response body
const stream = bucket.file("video.mp4").stream();
return new Response(stream);
```

```js
// Node streams: pipe through sharp (which uses Node streams)
import { pipeline } from "node:stream/promises";
import sharp from "sharp";

await pipeline(
  bucket.file("photo.jpg").nodeReadable(),
  sharp().rotate().resize(300),
  bucket.file("thumb.jpg").nodeWritable(),
);
```

## Known bugs

You are unlikely to find any of these, since they need unusual file names, a faulty service or a missing package. If one does affect you, [open an issue](https://github.com/franciscop/bucket/issues).

### Unusual file names

- **`bucket.delete()` can delete the wrong file when a name has a carriage return (`\r`).** On S3, R2 and Backblaze, `"a\rb.txt"` is read as `"a\nb.txt"`, so if you also have a file with that second name, it is deleted instead. Delete files like these with `file.delete()`, which is not affected.
- **`bucket.file()` cannot open a name with two slashes together, or one at the start.** It reads `"a//b.txt"` as `"a/b.txt"`. Other tools can create names like these, and to open them you need the file that `bucket.list()` gives you.
- **Invalid names do not always throw a clear error.** With half an emoji, a null character or a name that is too long, you can get a `BucketError` with the code `"UNKNOWN"`, or an error that is not a `BucketError`. Check the names that come from your users, or let [`bucket.create()`](#create) choose them.

### Reading and listing

- **`file.info()` can say that the `size` is `0` when it is not.** It happens if an S3-compatible service does not send the `Content-Length` header. The content is still read in full.
- **`bucket.list()` can miss files without an error.** It happens if an S3-compatible service says that there are more files, but does not say how to ask for them. It also affects `.scan()`, `.count()` and `bucket.delete()`.
- **`file.moveTo()` its own path does not always notice that the file is missing.** The filesystem throws `"NOT_FOUND"`, while the other providers do nothing. No file is changed in either case.

### TypeScript

- **`Cannot find module 'node:stream'` or `Cannot find namespace 'NodeJS'`.** The types of `.nodeReadable()` and `.nodeWritable()` come from Node.js. Install them with `npm install -D @types/node`, or turn on `skipLibCheck`.
