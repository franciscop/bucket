// Shared test utilities. The provider suites all mock `fetch` the same way and
// all want to assert on `err.code`; keeping one copy means they stay consistent
// about restoring the global afterwards.
import { afterEach, beforeEach } from "bun:test";

export type FetchHandler = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

/** Replaces global fetch for one test. Pair with `restoreFetch()`. */
export function mockFetch(handler: FetchHandler): void {
  globalThis.fetch = handler as unknown as typeof fetch;
}

/** Saves and restores global fetch around every test in the current suite. */
export function restoreFetch(): void {
  let original: typeof fetch;
  beforeEach(() => {
    original = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = original;
  });
}

/** Skips the waits between retries in the current suite, for the tests that do
 * not check how long they are. */
export function skipWaits(): void {
  const { setTimeout } = globalThis;
  beforeEach(() => {
    // Not the short ones of the tests, nor the limit of a login.
    globalThis.setTimeout = ((fn: () => void, ms = 0) =>
      setTimeout(
        fn,
        ms < 100 || ms === 30_000 ? ms : 0,
      )) as typeof globalThis.setTimeout;
  });
  afterEach(() => {
    globalThis.setTimeout = setTimeout;
  });
}

export function makeResponse(
  body: string | null,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, { status, headers });
}

/** What Backblaze answers to the login of a key for the bucket "b". */
export const b2Login = (storage: Record<string, unknown> = {}) => ({
  accountId: "a",
  authorizationToken: "t",
  apiInfo: {
    storageApi: {
      apiUrl: "https://api.example",
      downloadUrl: "https://dl.example",
      allowed: { buckets: [{ id: "id", name: "b" }] },
      ...storage,
    },
  },
});

/** The `code` of the BucketError `fn` threw, or undefined if it resolved. */
export async function codeOf(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return undefined;
}

/** The error `fn` threw, or null if it resolved. */
export async function caught(fn: () => unknown): Promise<any> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  return null;
}

/** Chunks with random bytes and sizes, like the ones of a network. */
export const randomChunks = (max: number, count: number) =>
  Array.from({ length: count }, () =>
    crypto.getRandomValues(new Uint8Array(1 + Math.floor(Math.random() * max))),
  );

export const chunkStream = (chunks: Uint8Array[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
