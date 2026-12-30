# Feature requests

## Support Azure Data Lake

List only files in the storage accounts with a hierarchical namespace, where folders are listed as if they were files:

```js
await bucket.file("photos/a.jpg").write(data);
await bucket.list(); // only photos/a.jpg, without photos
```

`.scan()`, `.count()` and `.remove()` should skip the folders as well.
