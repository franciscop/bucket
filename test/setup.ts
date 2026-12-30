// Bun loads .env by itself, and the settings there, like a url, would change
// what the mocked tests expect. Only the tests with real services need them.
const OURS = /^(AWS|AZURE|B2|FS|GCS|GOOGLE_APPLICATION|IDENTITY|MEMORY|R2)_/;

if (process.env.EXPENSIVE !== "true")
  for (const key of Object.keys(process.env))
    if (OURS.test(key)) delete process.env[key];
