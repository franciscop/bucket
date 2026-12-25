// Resolves a credential once and holds it until it expires. Lives in the
// provider context, so every folder shares one instead of re-resolving.
export class TokenCache<T> {
  #resolve: () => Promise<[T, number]>;
  #value: T | null = null;
  #expiry = 0;
  #pending: Promise<T> | null = null;

  /** `resolve` returns the credential and the epoch millis it expires at. */
  constructor(resolve: () => Promise<[T, number]>) {
    this.#resolve = resolve;
  }

  async get(): Promise<T> {
    if (this.#value !== null && Date.now() < this.#expiry) return this.#value;
    // Concurrent callers share one request; a failed one is not kept.
    this.#pending ??= this.#refresh().finally(() => {
      this.#pending = null;
    });
    return this.#pending;
  }

  async #refresh(): Promise<T> {
    const [value, expiry] = await this.#resolve();
    this.#value = value;
    this.#expiry = expiry;
    return value;
  }
}
