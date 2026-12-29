# Feature requests

## Write objects and arrays as JSON

Write data without calling `JSON.stringify()` first, to match reading it with `file.json()`:

```js
await bucket.file("user.json").write({ name: "Alice" });
await bucket.file("tags.json").write(["a", "b"]);
await bucket.create({ name: "Alice" }); // a random name ending in .json
```

- The type is `application/json`, unless the `type` option or the file extension sets another one.
- Only plain objects and arrays are accepted. Others like `null`, numbers, `Date`, `Map`, `FormData`, class instances and promises throw `INVALID_CONTENT`.

## Support Azure Data Lake

List only files in the storage accounts with a hierarchical namespace, where folders are listed as if they were files:

```js
await bucket.file("photos/a.jpg").write(data);
await bucket.list(); // only photos/a.jpg, without photos
```

`.scan()`, `.count()` and `.remove()` should skip the folders as well.
