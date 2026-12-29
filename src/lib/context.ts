/** What every provider's context carries, whatever else it adds. */
export interface FileContext {
  /** Label for error messages and `BucketError.provider`. */
  provider: string;
  /** Folder prefix of the bucket this handle came from. */
  prefix: string;
  /** Configured public origin; "" when unset. */
  publicUrl: string;
}

/** Sets a property that JSON and loggers skip: the context has credentials. */
export const hide = (target: object, key: string, value: unknown): void => {
  Object.defineProperty(target, key, { value, writable: true });
};
