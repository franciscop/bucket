# Bugs before 1.0

"From reading" means found in the code but not reproduced.

## Postponed

### 7. Unlimited parallel deletes

`bucket.remove()` on GCS, Azure and B2 starts one request per file, all at once.

**To decide:** the right approach depends on each provider: its rate limits, whether it has a batch delete, and whether its deletes are retried.

## No signature changes, but more work

### 10. Raw errors instead of `BucketError` (`FS` fixed)

Connection failures throw `TypeError`, and aborts while reading a body throw `DOMException`.

**Fix:** wrap them all, keeping the original in `cause`. Streams need care, since they fail after the call returns.

### 11. B2 uploads are never retried

Uploads are POSTs, which are not retried, but B2 expects clients to handle a `503` by requesting a new upload URL (from reading).

**Fix:** retry both requests together, for single uploads and large-file parts.

### 12. CI never runs on Node (added, not run yet)

Every test runs on Bun, so a Node-only break in the bundle goes unnoticed.

**Fix:** a small script that imports `index.js` in Node and exercises Memory, `FS` and streams.

## Needs a decision

### 16. Copies can drop metadata

A string destination keeps the type, cache headers and metadata, but a `BucketFile` destination drops them. B2 drops them either way (from reading).

**Proposal:** always preserve them, at the cost of an extra `info()` request per streamed copy.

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
