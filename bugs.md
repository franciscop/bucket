# Bugs

Delete each one when it is fixed or dropped. "Not reproduced" means that it comes from reading the code or the provider's docs.

## Small ones

None of these was reproduced again after the review that found it.

### Providers

- **29. B2 keys for several buckets:** they need a newer version of the API.

## After 1.0

- **Write plain objects and arrays as JSON:** they throw `INVALID_CONTENT`.
- **Azure Data Lake:** its folders are listed as files. `showonly=files` skips them, but we need a real account to know how to detect it and what a normal one does with it.
