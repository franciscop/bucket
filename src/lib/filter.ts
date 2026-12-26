import BucketError from "./BucketError.ts";

const invalid = (got: unknown, method: string): never => {
  const describe =
    got === undefined
      ? "no filter"
      : got === null
        ? "null"
        : typeof got === "string"
          ? `the string ${JSON.stringify(got)}`
          : `a ${typeof got}`;
  const byName = "a RegExp like /\\.tmp$/ to match by name";
  const hint =
    got && typeof got === "object"
      ? "The filter goes first, and the options second."
      : method === "remove"
        ? `Use .remove(/./) to empty it, .folder(path) to scope it, or ${byName}.`
        : `Use .folder(path) to scope it, or ${byName}.`;
  throw new BucketError(
    `${method}() ${method === "remove" ? "needs" : "takes"} a RegExp filter, got ${describe}. ${hint}`,
    { code: "INVALID_FILTER" },
  );
};

/** For list()/scan()/count(), where the filter is optional but still typed. */
export function assertFilter(
  filter: unknown,
  method: string,
): asserts filter is RegExp | undefined {
  if (filter === undefined || filter instanceof RegExp) return;
  invalid(filter, method);
}

/** For remove(), where a filter is mandatory: no argument would delete every
 * file, which is too easy to do by accident with an undefined variable. */
export function requireFilter(filter: unknown): asserts filter is RegExp {
  if (filter instanceof RegExp) return;
  invalid(filter, "remove");
}
