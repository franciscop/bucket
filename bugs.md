# Bugs before 1.0

"From reading" means found in the code but not reproduced.

## Postponed

### 7. Unlimited parallel deletes

`bucket.remove()` on GCS, Azure and B2 starts one request per file, all at once.

**To decide:** the right approach depends on each provider: its rate limits, whether it has a batch delete, and whether its deletes are retried.

## After 1.0

### 20. Write plain objects and arrays as JSON

`write({ name: "Ana" })` throws `INVALID_CONTENT`.

**Proposal:** `JSON.stringify()` plain objects and arrays passed directly to `write()`, but not class instances or objects inside a stream.
