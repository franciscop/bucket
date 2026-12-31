import { isWorkers } from "./env.ts";
import { limitLogin } from "./http.ts";

// Resolves a credential once and holds it until it expires. Lives in the
// provider context, so every folder shares one instead of re-resolving.
export class TokenCache<T> {
  #provider: string;
  #resolve: () => Promise<[T, number]>;
  #value: T | null = null;
  #expiry = 0;
  #pending: Promise<T> | null = null;

  /** `resolve` returns the credential and the epoch millis it expires at. */
  constructor(provider: string, resolve: () => Promise<[T, number]>) {
    this.#provider = provider;
    this.#resolve = resolve;
  }

  async get(): Promise<T> {
    if (this.#value !== null && Date.now() < this.#expiry) return this.#value;
    // There, a login whose request ends would never finish for the others.
    if (isWorkers()) return this.#refresh();
    // Concurrent callers share one request; a failed one is not kept.
    this.#pending ??= this.#refresh().finally(() => {
      this.#pending = null;
    });
    return this.#pending;
  }

  /** Forgets the credential, returning it. */
  clear(): T | null {
    const value = this.#value;
    this.#value = null;
    return value;
  }

  async #refresh(): Promise<T> {
    const [value, expiry] = await limitLogin(this.#provider, this.#resolve());
    this.#value = value;
    this.#expiry = expiry;
    return value;
  }
}
