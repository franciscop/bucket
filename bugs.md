# Bugs before 1.0

"From reading" means found in the code but not reproduced.

## Straightforward, no signature changes

### 1. S3/R2 move deletes the source after a failed copy (fixed)

S3 can answer a copy with `200` and an `<Error>` body. `copy()` in `src/lib/s3like.ts` never reads the body, so `moveTo()` goes on to delete the source.

**Fix:** read the body and throw on `<Error>`, as multipart completion already does.

### 2. Moving a file onto itself deletes it (fixed)

`file.moveTo(bucket.file("same.txt"))` rewrites the file and then deletes it. The guard in `src/lib/base.ts` only covers string destinations.

**Fix:** compare the real location (provider, bucket and path), so folders and separate instances of the same bucket are caught too.

### 3. Aborted `FS` write leaves a truncated file (fixed)

`put()` in `src/fs/File.ts` writes straight over the target. Aborting a 400 MB overwrite on Node left about 50 MB in place of the old file.

**Fix:** write to a temp file and rename, as `writable()` does.

### 4. Slices of empty files, or past the end, throw (fixed)

`slice(0, 10)` on an empty file throws on S3 (`416`) but returns empty on Memory. The other remotes do not handle `416` either (from reading).

**Fix:** treat `416` on a ranged read as empty. Missing files still throw `NOT_FOUND`.

### 5. Environment keys mixed into explicit ones (fixed)

`S3("b", { id, secret })` still sent `AWS_SESSION_TOKEN`, which Lambda always sets, so AWS would reject the request. R2, B2 and Azure also filled missing keys from the environment, and `AZURE_CONNECTION_STRING` overrode an explicit `key`.

**Fix:** the keys come all from the options or all from the environment, and an incomplete set throws `INVALID_CONFIG`. Other options still fall back one by one. This is a breaking change.

### 6. B2 stays broken after one failed login (fixed)

The constructor logs in immediately and keeps the promise even when it fails, so one network failure breaks that instance permanently.

**Fix:** log in on first use. The next call retries after a temporary failure, but credentials rejected with a `401` are not sent again.

### 7. Unlimited parallel deletes (postponed)

`bucket.remove()` on GCS, Azure and B2 starts one request per file, all at once (from reading).

**To decide:** the right approach depends on each provider: its rate limits, whether it has a batch delete, and whether its deletes are retried.

### 8. Streams crash or store bad data (fixed)

A stream of strings works on `FS` but throws a `RangeError` everywhere else. Chunks of any other type, like an `ArrayBuffer` or a number, are stored as zeros or as an empty file with no error (Azure and B2 confirmed).

**Fix:** convert strings and binary types to bytes, and throw `INVALID_CONTENT` for anything else, on every provider. `write()` also accepts `ArrayBuffer`, the other binary types and `Response`.

### 9. Wrong docs (fixed)

- The readme says there is no automatic retry, but requests other than POST get up to 3 attempts.
- `INVALID_CONTENT` is missing from the readme's error codes.
- The JSDoc for `remove()` mentions a `delete()` alias that does not exist.
- The browser `uploadUrl()` example needs `x-ms-blob-type: BlockBlob` on Azure (from reading).

## No signature changes, but more work

### 10. Raw errors instead of `BucketError`

Connection failures throw `TypeError`, aborts while reading a body throw `DOMException`, and some `FS` failures throw `EEXIST` or `ENOENT` errors.

**Fix:** wrap them all, keeping the original in `cause`. Streams need care, since they fail after the call returns.

### 11. B2 uploads are never retried

Uploads are POSTs, which are not retried, but B2 expects clients to handle a `503` by requesting a new upload URL (from reading).

**Fix:** retry both requests together, for single uploads and large-file parts.

### 12. CI never runs on Node (added, not run yet)

Every test runs on Bun, so a Node-only break in the bundle goes unnoticed.

**Fix:** a small script that imports `index.js` in Node and exercises Memory, `FS` and streams.

## Needs a decision

### 13. Moving a slice loses data (fixed)

To another file, it writes only the slice and deletes the whole original. To a string path, it moves the entire file, and `copyTo()` copies the entire file. `write()` and `remove()` also change the entire file.

**Fix:** every method that changes the file throws on a slice, and `copyTo()` copies only the slice.

### 14. Invalid `expires` silently becomes 1 hour (fixed)

This affects `"300"` as well as typos like `"5 minuts"`.

**Proposal:** read `"300"` as seconds and throw on anything unparseable. The parser is shared with other projects, so it changes in all of them together.

### 15. S3 bulk remove hides failures (fixed)

Files S3 refuses to delete are just missing from the returned array. The other providers throw on the first failure, without saying which files are left.

**Fix:** on every provider, try all the files, then throw an error with `err.removed` and `err.failed`.

### 16. Copies can drop metadata

A string destination keeps the type, cache headers and metadata, but a `BucketFile` destination drops them. B2 drops them either way (from reading).

**Proposal:** always preserve them, at the cost of an extra `info()` request per streamed copy.

### 17. Azure has two labels

`bucket.type` is `"AZURE"` but `err.provider` is `"Azure"`.

**Proposal:** `"AZURE"` in both.

### 18. Constructors accept unusable config

`GCS("")`, `Azure("")` and `R2` without keys succeed, then fail on first use.

**Proposal:** throw `INVALID_CONFIG`, but still allow a missing Azure key (managed identity) and a missing B2 bucket name (restricted keys).

### 19. Public surface

`PREFIX` is visible in the types but undocumented. `FileSystem`, `CloudflareR2` and `BackBlaze` duplicate the short names.

**Proposal:** make `PREFIX` protected and keep the aliases.

## After 1.0

### 20. Write plain objects and arrays as JSON

`write({ name: "Ana" })` throws `INVALID_CONTENT`.

**Proposal:** `JSON.stringify()` plain objects and arrays passed directly to `write()`, but not class instances or objects inside a stream.
