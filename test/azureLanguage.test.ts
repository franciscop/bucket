// Azure sorts the headers in English to check the signature. In other languages
// the order can change, like in Czech, where "ch" goes after "h".
import { Azure } from "../src/index.ts";
import { makeResponse, mockFetch, restoreFetch } from "./helpers.ts";

describe("Azure signatures", () => {
  restoreFetch();
  const { localeCompare } = String.prototype;
  const { toUTCString } = Date.prototype;
  beforeEach(() => {
    Date.prototype.toUTCString = () => "Thu, 01 Jan 2026 00:00:00 GMT";
  });
  afterEach(() => {
    String.prototype.localeCompare = localeCompare;
    Date.prototype.toUTCString = toUTCString;
  });

  const sign = async () => {
    let auth: string | null = null;
    mockFetch(async (_, init) => {
      auth = new Headers(init?.headers).get("authorization");
      return makeResponse("");
    });
    await Azure("c", { account: "a", key: "eA==", url: "" })
      .file("a.txt")
      .write("x", { metadata: { chapter: "1", color: "red" } });
    return auth!;
  };

  it("are the same in any language", async () => {
    const english = await sign();
    // As in a computer that is in Czech.
    String.prototype.localeCompare = function (other: string, locale = "cs") {
      return localeCompare.call(this, other, locale as string);
    };
    expect("chapter".localeCompare("color")).toBe(1);
    expect(await sign()).toBe(english);
  });
});
