# Bugs

Delete each one when it is fixed or dropped. "Not reproduced" means that it comes from reading the code or the provider's docs.

## Other bugs

### 18. On `FS`, an empty folder blocks a file with its name

After writing and removing `d/x`, writing `d` throws `CONFLICT`. A failed copy to `p/q` also leaves an empty `p`.

**Proposal:** replace the folder when it has no files, and check the source before creating folders.

## Small ones

None of these was reproduced again after the review that found it.

### Providers

- **24. Azure Data Lake:** folders are listed as files.
- **28. S3 Object Lock:** buckets with a default retention may refuse our writes, which have no checksum.
- **29. B2 keys for several buckets:** they need a newer version of the API.
- **32. Retries:** we do not wait for as long as `Retry-After` says.
- **34. Azure signatures:** they depend on the language of the computer, and may fail with repeated spaces in the metadata.

### Behaviour

- **39. Moving a missing file onto itself:** only `FS` throws.
- **42. Names with `//`:** `rename()` on `a//b.txt` moves it to `a/`.
- **43. Text streams:** an emoji split between two chunks is corrupted.
- **44. `FS` slices:** they are filled with zeros if the file shrinks during the read.
- **46. Unknown sizes:** a file without a `Content-Length` is reported as empty.
- **47. Broken S3 lists:** a page marked as incomplete but without a next page counts as the end.
- **48. Control characters in names:** a batch removal on S3 could remove another file.

### Errors

- **52. Impossible names:** half an emoji, a null character or a very long name give raw or vague errors.

### Types and docs

- **56. Types:** they need `@types/node` unless `skipLibCheck` is on.

## After 1.0

- **Batch deletes on Azure and Google Cloud:** we send one request per file, up to 50 at once.
- **Write plain objects and arrays as JSON:** they throw `INVALID_CONTENT`.
- **S3 copies over 5 GB:** they need a copy in parts.
- **AWS roles for Kubernetes (EKS):** we ignore `AWS_ROLE_ARN` with `AWS_WEB_IDENTITY_TOKEN_FILE`, and `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` (Pod Identity), and use the role of the server instead.
