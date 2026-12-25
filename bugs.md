# After 1.0

There are no known bugs left before 1.0.

## Batch deletes on Azure and GCS

`bucket.remove()` on Azure and GCS sends one request per file, up to 50 at once.

**Proposal:** use their batch requests, of up to 256 files on Azure and 100 on GCS. Both limits still need checking in their docs.

## Write plain objects and arrays as JSON

`write({ name: "Ana" })` throws `INVALID_CONTENT`.

**Proposal:** `JSON.stringify()` plain objects and arrays passed directly to `write()`, but not class instances or objects inside a stream.
