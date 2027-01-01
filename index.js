// src/lib/BucketError.ts
var CODE_BY_STATUS = {
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT"
};
var BucketError = class extends Error {
  provider;
  status;
  code;
  constructor(message, options) {
    super(
      message,
      options.cause === void 0 ? void 0 : { cause: options.cause }
    );
    this.name = "BucketError";
    this.provider = options.provider;
    this.status = options.status;
    this.code = options.code ?? (options.status === void 0 ? "UNKNOWN" : CODE_BY_STATUS[options.status] ?? "UNKNOWN");
    for (const key of ["deleted", "failed"])
      if (options[key])
        Object.defineProperty(this, key, {
          value: options[key],
          enumerable: false
        });
  }
};

// src/lib/env.ts
var runtime = globalThis;
var isWorkers = () => globalThis.navigator?.userAgent === "Cloudflare-Workers";
var env = runtime.Netlify?.env.toObject() ?? globalThis.process?.env ?? {};

// src/lib/config.ts
var invalidConfig = (message) => {
  throw new BucketError(message, { code: "INVALID_CONFIG" });
};
function assertOptions(owner, options, known, code = "INVALID_CONFIG") {
  const names = `"${known.join('", "')}"`;
  if (Object.prototype.toString.call(options) !== "[object Object]")
    throw new BucketError(
      `${owner} takes an object of options, with any of ${names}`,
      { code }
    );
  for (const [key, value] of Object.entries(options))
    if (value !== void 0 && !known.includes(key))
      throw new BucketError(
        `${owner} does not have the option "${key}", only ${names}`,
        { code }
      );
  const { signal } = options;
  if (signal != null && typeof signal.aborted !== "boolean")
    throw new BucketError(
      'The option "signal" must be an AbortSignal, like controller.signal',
      { code }
    );
}
var address = (url) => {
  const { host, pathname } = new URL(url);
  return host + pathname.replace(/\/+$/, "");
};
var assertName = (what, value, hint = "") => {
  if (typeof value !== "string" || !value)
    invalidConfig(`${what} is missing${hint && `: ${hint}`}`);
  if (/[\s/\\?#]/.test(value))
    invalidConfig(`${what} "${value}" cannot have spaces, slashes, "?" or "#"`);
};
var origin = (what, url = "") => {
  if (!url) return "";
  if (!/^https?:\/\/[^\s?#]+$/.test(url) || !URL.canParse(url))
    invalidConfig(
      `${what} must be a full URL like "https://example.com", without "?" or "#"`
    );
  return url.replace(/\/+$/, "");
};
var publicOrigin = (what, url = "") => /^\/[^\s?#]*$/.test(url) ? url.replace(/\/+$/, "") || "/" : origin(what, url);
var resolveKeys = (name, own, vars, optional = false) => {
  const fromEnv = {
    id: env[vars.id],
    secret: env[vars.secret],
    sessionToken: vars.sessionToken && env[vars.sessionToken]
  };
  const names = `${vars.id} and ${vars.secret}`;
  const passed = [own.id, own.secret, own.sessionToken].some(
    (key) => key !== void 0
  );
  const { id = "", secret = "", sessionToken } = passed ? own : fromEnv;
  if (passed && !(id && secret))
    invalidConfig(
      `${name} needs both "id" and "secret" when passing any of its keys. Pass none of them to read ${names} from the environment.`
    );
  if (!passed && !!id !== !!secret)
    invalidConfig(
      `${name} needs both ${names} in the environment, and only one is set`
    );
  if (!id && !optional)
    invalidConfig(
      `${name} needs an "id" and "secret" as options, or ${names} in the environment`
    );
  for (const [key, value] of Object.entries({ id, secret, sessionToken }))
    if (value && !/^[\x21-\x7e]+$/.test(value))
      invalidConfig(`${name} "${key}" has spaces or invalid characters`);
  return { id, secret, sessionToken };
};

// src/lib/abort.ts
function abortError(signal) {
  const reason = signal?.reason;
  const err = new BucketError(reason?.message || "The operation was aborted", {
    code: "ABORTED",
    cause: reason
  });
  err.name = reason?.name || "AbortError";
  return err;
}
function assertReadOptions(opts) {
  if (opts != null)
    assertOptions("This method", opts, ["signal"], "INVALID_OPTIONS");
}
function checkOptions(opts) {
  assertReadOptions(opts);
  throwIfAborted(opts?.signal);
}
function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}
function rethrow(err, signal) {
  if (signal?.aborted) throw abortError(signal);
  const name = err?.name;
  if (name === "AbortError" || name === "TimeoutError")
    throw abortError({ reason: err });
  throw err;
}
async function withAbort(signal, fn) {
  throwIfAborted(signal);
  try {
    return await fn();
  } catch (err) {
    rethrow(err, signal);
  }
}
function abortable(work, signal) {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort2 = () => reject(abortError(signal));
    if (signal.aborted) abort2();
    signal.addEventListener("abort", abort2, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort2));
  });
}

// src/lib/bytes.ts
var encoder = new TextEncoder();
var toBytes = (data) => typeof data === "string" ? encoder.encode(data) : data;
function asBytes(data) {
  if (typeof data === "string" || data instanceof Uint8Array)
    return toBytes(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}
function chunkBytes(chunk) {
  const data = asBytes(chunk);
  if (data) return data;
  throw new BucketError("A stream to write can only contain bytes or strings", {
    code: "INVALID_CONTENT"
  });
}
var ChunkEncoder = class {
  #half = "";
  encode(chunk) {
    if (typeof chunk !== "string") {
      const data = chunkBytes(chunk);
      return this.#half ? concat([this.end(), data]) : data;
    }
    const text = this.#half + chunk;
    const cut = /[\ud800-\udbff]$/.test(text) ? text.length - 1 : text.length;
    this.#half = text.slice(cut);
    return toBytes(text.slice(0, cut));
  }
  /** What was still waiting. */
  end() {
    const half = this.#half;
    this.#half = "";
    return toBytes(half);
  }
};
function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let offset2 = 0;
  for (const c of chunks) {
    out.set(c, offset2);
    offset2 += c.byteLength;
  }
  return out;
}

// src/lib/guardedWritable.ts
function guardedWritable(sink, signal) {
  const encoder2 = new ChunkEncoder();
  let busy = false;
  let discarding;
  let onAbort = () => {
  };
  const unlisten = () => signal?.removeEventListener("abort", onAbort);
  const discard2 = () => {
    unlisten();
    return discarding ??= sink.discard();
  };
  const guard = async (work) => {
    busy = true;
    try {
      throwIfAborted(signal);
      await work();
    } catch (err) {
      await discard2();
      throw err;
    } finally {
      busy = false;
    }
  };
  return new WritableStream({
    start(controller) {
      onAbort = async () => {
        if (busy) return;
        await discard2();
        controller.error(abortError(signal));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      return guard(async () => {
        await sink.start?.();
        throwIfAborted(signal);
      });
    },
    write: (chunk) => guard(async () => {
      await sink.write(encoder2.encode(chunk));
      throwIfAborted(signal);
    }),
    close: () => guard(async () => {
      const rest = encoder2.end();
      if (rest.length) await sink.write(rest);
      await sink.close();
    }).then(unlisten),
    abort: discard2
  });
}

// src/lib/chunkedWritable.ts
var PART_SIZE = 8 * 1024 * 1024;
var MAX_BLOCK = 64 * 1024;
var Chunker = class {
  #put;
  #chunks;
  #pending = [];
  /** The last one pending, which is a view of its `#used` bytes. */
  #block = new Uint8Array(0);
  #used = 0;
  #size = 0;
  #session = null;
  #opened = false;
  #parts = [];
  #n = 0;
  #partSize = null;
  constructor({ put, chunks = null }) {
    this.#put = put;
    this.#chunks = chunks;
  }
  async #resolvePartSize() {
    if (this.#partSize === null) {
      const size = this.#chunks?.partSize ?? Infinity;
      this.#partSize = typeof size === "function" ? await size() : size;
    }
    return this.#partSize;
  }
  /** Empties what is pending, copying it only when it has to be joined. */
  #take() {
    const chunks = this.#pending;
    this.#pending = [];
    this.#size = 0;
    this.#block = new Uint8Array(0);
    this.#used = 0;
    return chunks.length === 1 ? chunks[0] : concat(chunks);
  }
  /** Copies a chunk, since the caller can reuse its buffer after a write.
   * Into shared blocks, or millions of tiny chunks would use gigabytes. */
  #keep(chunk) {
    for (let from = 0; from < chunk.length; ) {
      if (this.#used === this.#block.length) {
        const size = Math.min(MAX_BLOCK, this.#size);
        this.#block = new Uint8Array(Math.max(chunk.length - from, size));
        this.#used = 0;
        this.#pending.push(this.#block);
      }
      const piece = chunk.subarray(
        from,
        from + this.#block.length - this.#used
      );
      this.#block.set(piece, this.#used);
      this.#used += piece.length;
      this.#size += piece.length;
      from += piece.length;
      this.#pending[this.#pending.length - 1] = this.#block.subarray(
        0,
        this.#used
      );
    }
  }
  async write(chunk) {
    const partSize = await this.#resolvePartSize();
    if (this.#size + chunk.length <= partSize) return this.#keep(chunk);
    const upload = this.#chunks;
    this.#pending.push(chunk);
    try {
      if (!this.#opened) {
        this.#session = await upload.start();
        this.#opened = true;
      }
      const all = this.#take();
      let sent = 0;
      for (; all.length - sent > partSize; sent += partSize) {
        const data = all.subarray(sent, sent + partSize);
        this.#parts.push(
          await upload.part(this.#session, ++this.#n, data, false)
        );
      }
      this.#keep(all.subarray(sent));
    } catch (err) {
      await this.#cleanup();
      throw err;
    }
  }
  async close() {
    const data = this.#take();
    if (!this.#opened) return this.#put(data);
    const upload = this.#chunks;
    try {
      this.#parts.push(
        await upload.part(this.#session, ++this.#n, data, true)
      );
      await upload.finish?.(this.#session, this.#parts);
    } catch (err) {
      await this.#cleanup();
      throw err;
    }
  }
  async abort() {
    this.#take();
    await this.#cleanup();
  }
  async #cleanup() {
    if (!this.#opened) return;
    this.#opened = false;
    const session = this.#session;
    this.#session = null;
    try {
      await this.#chunks.abort?.(session);
    } catch {
    }
  }
};
function chunkedWritable(uploader, signal) {
  const chunker = new Chunker(uploader);
  return guardedWritable(
    {
      write: (chunk) => chunker.write(chunk),
      close: () => chunker.close(),
      discard: () => chunker.abort()
    },
    signal
  );
}
async function writeChunked(uploader, data) {
  if (!uploader.chunks) return uploader.put(data);
  const chunker = new Chunker(uploader);
  await chunker.write(data);
  await chunker.close();
}

// src/lib/node.ts
var load = (name) => globalThis.process?.getBuiltinModule?.(name) ?? null;
var stream = load("node:stream");
var fs = load("node:fs");
var path = load("node:path");
var fsp = fs?.promises;

// src/lib/content.ts
var invalid = (message, cause) => {
  throw new BucketError(message, { code: "INVALID_CONTENT", cause });
};
var isFile = (content) => typeof content?.info === "function" && typeof content.stream === "function";
function isJson(content) {
  if (Array.isArray(content)) return true;
  if (typeof content !== "object" || !content || isFile(content)) return false;
  if (isWebStream(content) || isNodeReadable(content)) return false;
  const proto = Object.getPrototypeOf(content);
  return !proto || !Object.getPrototypeOf(proto);
}
function fromJson(content) {
  for (const value of Object.values(content)) {
    if (value instanceof Blob || typeof value === "object" && asBytes(value))
      invalid("JSON cannot have binary data. Write each file on its own");
    if (typeof value?.then === "function")
      invalid("JSON cannot have a promise, which needs an await first");
  }
  let text;
  try {
    text = JSON.stringify(content);
  } catch (err) {
    invalid(`Could not write it as JSON: ${err.message}`, err);
  }
  return toBytes(text ?? invalid("Could not write it as JSON"));
}
var isWebStream = (content) => typeof content?.pipeTo === "function";
var isNodeReadable = (content) => {
  const { pipe, [Symbol.asyncIterator]: iterate } = Object(content);
  return typeof pipe === "function" && typeof iterate === "function";
};
var isUsed = (content) => {
  const { _readableState: state } = content;
  return content.readableEnded || content.destroyed || !!state?.endEmitted;
};
function fromNode(content) {
  if (isUsed(content))
    invalid(
      "The stream to write was already read or destroyed",
      content.errored ?? void 0
    );
  const { PassThrough, Readable, pipeline } = stream;
  const source = new PassThrough({ objectMode: true, highWaterMark: 1 });
  pipeline(content, source, () => {
  });
  return Readable.toWeb(source);
}
function discard(content) {
  const body = content instanceof Response ? content.body : content;
  if (isWebStream(body)) body.cancel().catch(() => {
  });
  else if (isNodeReadable(body) && !body.method)
    body.destroy?.();
}
async function toBody(content) {
  const bytes = asBytes(content);
  if (bytes) return bytes;
  if (content instanceof Blob)
    return content.size <= PART_SIZE ? new Uint8Array(await content.arrayBuffer()) : content.stream();
  if (content instanceof Response) {
    if (content.status >= 400)
      invalid(`The Response to write failed with a ${content.status}`);
    if (content.bodyUsed || content.body?.locked)
      invalid("The Response to write was already read");
    return content.body ?? new Uint8Array(0);
  }
  if (isFile(content)) return content.stream();
  if (isWebStream(content)) {
    if (content.locked) invalid("The stream to write is already being read");
    return content;
  }
  if (stream && isNodeReadable(content)) return fromNode(content);
  return invalid(
    "write() needs a string, object, array, Buffer, ArrayBuffer, Blob, Response, stream, or a file from any bucket"
  );
}

// src/lib/context.ts
var hide = (target, key, value) => {
  Object.defineProperty(target, key, { value, writable: true });
};

// src/lib/filter.ts
var invalid2 = (got, method) => {
  const describe = got === void 0 ? "no filter" : got === null ? "null" : typeof got === "string" ? `the string ${JSON.stringify(got)}` : `a ${typeof got}`;
  const byName2 = "a RegExp like /\\.tmp$/ to match by name";
  const hint = got && typeof got === "object" ? "The filter goes first, and the options second." : method !== "delete" ? `Use .folder(path) to scope it, or ${byName2}.` : typeof got === "string" && /^[^*]*[^*/]$/.test(got) ? `To delete one file, use .file(${JSON.stringify(got)}).delete()` : `Use ${byName2}, .folder(path) to scope it, or .delete(/./) to empty it.`;
  throw new BucketError(
    `${method}() ${method === "delete" ? "needs" : "takes"} a RegExp filter, got ${describe}. ${hint}`,
    { code: "INVALID_FILTER" }
  );
};
function assertFilter(filter, method) {
  if (filter === void 0 || filter instanceof RegExp) return;
  invalid2(filter, method);
}
function requireFilter(filter) {
  if (filter instanceof RegExp) return;
  invalid2(filter, "delete");
}

// src/lib/mimes.ts
var mimes = {
  aac: "audio/aac",
  abw: "application/x-abiword",
  arc: "application/x-freearc",
  avif: "image/avif",
  avi: "video/x-msvideo",
  azw: "application/vnd.amazon.ebook",
  bin: "application/octet-stream",
  bmp: "image/bmp",
  bz: "application/x-bzip",
  bz2: "application/x-bzip2",
  cda: "application/x-cdf",
  csh: "application/x-csh",
  css: "text/css",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  eot: "application/vnd.ms-fontobject",
  epub: "application/epub+zip",
  gz: "application/gzip",
  heic: "image/heic",
  gif: "image/gif",
  htm: "text/html",
  html: "text/html",
  ico: "image/vnd.microsoft.icon",
  ics: "text/calendar",
  jar: "application/java-archive",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  js: "text/javascript",
  json: "application/json",
  jsonld: "application/ld+json",
  md: "text/markdown",
  mid: "audio/midi",
  midi: "audio/midi",
  mjs: "text/javascript",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  mpeg: "video/mpeg",
  mpkg: "application/vnd.apple.installer+xml",
  odp: "application/vnd.oasis.opendocument.presentation",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odt: "application/vnd.oasis.opendocument.text",
  oga: "audio/ogg",
  ogv: "video/ogg",
  ogx: "application/ogg",
  opus: "audio/opus",
  otf: "font/otf",
  png: "image/png",
  pdf: "application/pdf",
  php: "application/x-httpd-php",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  rar: "application/vnd.rar",
  rtf: "application/rtf",
  sh: "application/x-sh",
  svg: "image/svg+xml",
  tar: "application/x-tar",
  text: "text/plain",
  tif: "image/tiff",
  tiff: "image/tiff",
  ts: "video/mp2t",
  ttf: "font/ttf",
  txt: "text/plain",
  vsd: "application/vnd.visio",
  wav: "audio/wav",
  weba: "audio/webm",
  webm: "video/webm",
  webp: "image/webp",
  woff: "font/woff",
  woff2: "font/woff2",
  xhtml: "application/xhtml+xml",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xml: "application/xml",
  xul: "application/vnd.mozilla.xul+xml",
  zip: "application/zip",
  "3gp": "video/3gpp",
  "3g2": "video/3gpp2",
  "7z": "application/x-7z-compressed",
  aiff: "audio/aiff",
  apk: "application/vnd.android.package-archive",
  cjs: "text/javascript",
  dmg: "application/x-apple-diskimage",
  dng: "image/x-adobe-dng",
  eml: "message/rfc822",
  exe: "application/vnd.microsoft.portable-executable",
  flac: "audio/flac",
  flv: "video/x-flv",
  geojson: "application/geo+json",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  gpx: "application/gpx+xml",
  heif: "image/heif",
  jfif: "image/jpeg",
  jsonl: "application/jsonl",
  jxl: "image/jxl",
  kml: "application/vnd.google-earth.kml+xml",
  log: "text/plain",
  m3u8: "application/vnd.apple.mpegurl",
  m4a: "audio/mp4",
  m4v: "video/x-m4v",
  map: "application/json",
  mkv: "video/x-matroska",
  mobi: "application/x-mobipocket-ebook",
  mov: "video/quicktime",
  mpd: "application/dash+xml",
  msi: "application/x-msi",
  ndjson: "application/x-ndjson",
  numbers: "application/vnd.apple.numbers",
  obj: "model/obj",
  ogg: "audio/ogg",
  pages: "application/vnd.apple.pages",
  parquet: "application/vnd.apache.parquet",
  psd: "image/vnd.adobe.photoshop",
  sql: "application/sql",
  sqlite: "application/vnd.sqlite3",
  srt: "application/x-subrip",
  stl: "model/stl",
  tgz: "application/gzip",
  toml: "application/toml",
  tsv: "text/tab-separated-values",
  usdz: "model/vnd.usdz+zip",
  vcf: "text/vcard",
  vtt: "text/vtt",
  wasm: "application/wasm",
  webmanifest: "application/manifest+json",
  wma: "audio/x-ms-wma",
  wmv: "video/x-ms-wmv",
  xz: "application/x-xz",
  yaml: "application/yaml",
  yml: "application/yaml",
  zst: "application/zstd"
};
var mimes_default = mimes;

// src/lib/contentType.ts
var lookup = (map, key) => Object.hasOwn(map, key) ? map[key] : void 0;
function getContentType(path2) {
  const dot = path2.lastIndexOf(".");
  return dot < 0 ? void 0 : lookup(mimes_default, path2.slice(dot + 1).toLowerCase());
}
var isExtension = (type) => /^\.?[a-zA-Z0-9]+$/.test(type);
var bare = (type) => type.trim().replace(/^\./, "").toLowerCase();
function toMime(type) {
  const value = type.trim();
  if (!value) return void 0;
  return isExtension(value) ? lookup(mimes_default, bare(value)) : value;
}
function assertType(type) {
  if (!type?.trim() || type.includes("/") || lookup(mimes_default, bare(type))) return;
  throw new BucketError(
    `Unknown type ${JSON.stringify(type)}. Use a known extension like "png", a full type like "image/png", or add yours to \`mimes\``,
    { code: "INVALID_OPTIONS" }
  );
}
var PREFERRED = {
  "text/html": "html",
  "image/jpeg": "jpg",
  "text/javascript": "js",
  "audio/midi": "mid",
  "text/plain": "txt",
  "image/tiff": "tiff",
  // Other names that browsers and systems use for the ones in the list.
  "application/javascript": "js",
  "application/x-gzip": "gz",
  "application/x-rar-compressed": "rar",
  "application/x-zip-compressed": "zip",
  "audio/mp3": "mp3",
  "audio/x-aiff": "aiff",
  "audio/x-flac": "flac",
  "audio/x-m4a": "m4a",
  "audio/x-wav": "wav",
  "image/jpg": "jpg",
  "image/x-icon": "ico",
  "text/xml": "xml",
  "video/matroska": "mkv"
};
var extensions = null;
function getExtension(type) {
  const value = type.trim();
  if (!value) return "";
  if (isExtension(value)) return "." + bare(value);
  if (!extensions) {
    extensions = { ...PREFERRED };
    for (const [ext2, mime] of Object.entries(mimes_default)) extensions[mime] ??= ext2;
  }
  const ext = extensions[value.split(";")[0].trim().toLowerCase()];
  return ext ? "." + ext : "";
}
function resolveContentType(path2, content, options) {
  return (options?.type ? toMime(options.type) : void 0) ?? getContentType(path2) ?? (content instanceof Blob && content.type ? content.type : void 0) ?? (content instanceof Response ? content.headers.get("content-type") ?? void 0 : void 0);
}

// src/lib/nanoid.ts
var ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
function nanoid(size = 21) {
  let id = "";
  while (id.length < size) {
    for (const byte of crypto.getRandomValues(new Uint8Array(size))) {
      if (byte < 248 && id.length < size) id += ALPHABET[byte % 62];
    }
  }
  return id;
}
function randomName(content, options) {
  if (options?.type?.trim()) return nanoid() + getExtension(options.type);
  if (isJson(content)) return nanoid() + ".json";
  const named = content;
  const source = typeof named?.name === "string" ? named.name : "";
  const dot = source.lastIndexOf(".");
  const ext = dot > 0 ? source.slice(dot) : "";
  return nanoid() + (/^\.[a-zA-Z0-9]{1,12}$/.test(ext) ? ext : "");
}

// src/lib/parse.ts
var times = /^(-?(?:\d+\.?\d*|\d*\.?\d+)(?:e[-+]?\d+)?)\s*([\p{L}]*)$/iu;
var units = /* @__PURE__ */ Object.create(null);
units.millisecond = units.msec = units.ms = 1e-3;
units.second = units.sec = units.s = units[""] = 1;
units.minute = units.min = units.m = units.s * 60;
units.hour = units.hr = units.h = units.m * 60;
units.day = units.d = units.h * 24;
units.week = units.wk = units.w = units.d * 7;
units.year = units.yr = units.y = units.d * 365.25;
units.month = units.b = units.y / 12;
function parse(str) {
  if (str === null || str === void 0) return null;
  if (typeof str === "number") return str;
  if (typeof str !== "string") {
    throw new Error(`Not a string: ${str} (${typeof str})`);
  }
  const cleaned = str.trim().toLowerCase().replace(/[,_]/g, "");
  const [, value, unit] = times.exec(cleaned) || [];
  if (value === void 0 || unit === void 0) return null;
  const seconds = units[unit] ?? units[unit.replace(/s$/, "")];
  if (seconds === void 0) return null;
  return Math.round(seconds * parseFloat(value) * 1e3) / 1e3;
}

// src/lib/meta.ts
var invalidCache = (cache) => {
  throw new BucketError(
    `Invalid cache: ${JSON.stringify(cache)}. Use seconds, a duration like "1h", or a header like "private, max-age=60"`,
    { code: "INVALID_OPTIONS" }
  );
};
function cacheHeader(cache) {
  if (cache == null) return void 0;
  const isText = typeof cache === "string";
  const seconds = isText || typeof cache === "number" ? parse(cache) : NaN;
  if (isText && seconds === null) return cache;
  if (seconds !== null && seconds >= 0 && seconds < Infinity)
    return `max-age=${Math.round(seconds)}`;
  return invalidCache(cache);
}
var DIRECTIVE = /^[a-z][\w-]*(=("[^"]*"|[^\s,;"]+))?$/i;
function assertWriteOptions(options, owner = "write()") {
  assertOptions(
    owner,
    options,
    ["type", "cache", "disposition", "metadata", "signal"],
    "INVALID_OPTIONS"
  );
  for (const key of ["type", "disposition"])
    if (options[key] != null && typeof options[key] !== "string")
      throw new BucketError(
        `The option "${key}" must be a string, got ${typeof options[key]}`,
        { code: "INVALID_OPTIONS" }
      );
  const header = cacheHeader(options.cache);
  const words = header?.match(/([^,"]|"[^"]*"?)+/g) ?? [];
  if (!words.every((word) => DIRECTIVE.test(word.trim())))
    invalidCache(options.cache);
  assertType(options.type);
}
var changesInfo = (options) => [options.type, options.cache, options.disposition, options.metadata].some(
  (value) => value != null
);
var keepInfo = (options, info) => ({
  ...options,
  type: options.type ?? info.type ?? void 0,
  cache: options.cache ?? info.cache,
  disposition: options.disposition ?? info.disposition,
  metadata: options.metadata ?? info.metadata
});
function writeMeta(path2, options = {}, content) {
  for (const [key, value] of Object.entries(options.metadata ?? {}))
    if (typeof value !== "string")
      throw new BucketError(
        `The metadata ${JSON.stringify(key)} must be a string, got ${value === null ? "null" : typeof value}`,
        { code: "INVALID_OPTIONS" }
      );
  return {
    type: resolveContentType(path2, content, options) ?? null,
    cache: cacheHeader(options.cache),
    disposition: options.disposition,
    metadata: Object.fromEntries(
      Object.entries(options.metadata ?? {}).map(([k, v]) => [
        k.toLowerCase(),
        v
      ])
    )
  };
}
var HEADER_SAFE = /^[\x20-\x7e]*$/;
var HEADER_NAME = /^[\w!#$%&'*+.^`|~-]+$/;
function assertHeaderSafe(field, value, provider) {
  if (HEADER_SAFE.test(value)) return;
  throw new BucketError(
    `${provider} sends ${field} as an HTTP header, which must be printable ASCII; got ${JSON.stringify(value)}. Encode it first, e.g. with encodeURIComponent().`,
    { code: "INVALID_OPTIONS" }
  );
}
function metaHeaders(meta, names) {
  const { provider } = names;
  if (meta.type) assertHeaderSafe("type", meta.type, provider);
  if (meta.cache) assertHeaderSafe("cache", meta.cache, provider);
  if (meta.disposition)
    assertHeaderSafe("disposition", meta.disposition, provider);
  for (const [k, v] of Object.entries(meta.metadata)) {
    if (!HEADER_NAME.test(k))
      throw new BucketError(
        `${provider} sends each metadata key as an HTTP header name, which cannot be empty or have spaces, accents or most symbols; got ${JSON.stringify(k)}`,
        { code: "INVALID_OPTIONS" }
      );
    assertHeaderSafe(`metadata ${JSON.stringify(k)}`, v, provider);
  }
  const out = {};
  if (names.type && meta.type) out[names.type] = meta.type;
  if (names.cache && meta.cache) out[names.cache] = meta.cache;
  if (names.disposition && meta.disposition)
    out[names.disposition] = meta.disposition;
  if (names.metaPrefix !== void 0)
    for (const [k, v] of Object.entries(meta.metadata))
      out[names.metaPrefix + k] = v;
  return out;
}
function metaExtras(cache, disposition) {
  return {
    ...cache ? { cache } : {},
    ...disposition ? { disposition } : {}
  };
}
function infoFromHeaders(headers, metaPrefix, version) {
  const metadata = {};
  for (const [key, value] of headers)
    if (key.startsWith(metaPrefix))
      metadata[key.slice(metaPrefix.length)] = value;
  return {
    size: parseInt(headers.get("content-length") ?? "0", 10),
    type: headers.get("content-type"),
    modified: new Date(headers.get("last-modified") ?? Date.now()),
    version: headers.get(version),
    metadata,
    ...metaExtras(
      headers.get("cache-control"),
      headers.get("content-disposition")
    )
  };
}

// src/lib/pool.ts
async function pool(items, size, fn) {
  const queue = items.values();
  const work = async () => {
    for (const item of queue) await fn(item);
  };
  const workers = Math.min(items.length, size);
  await Promise.all(Array.from({ length: workers }, work));
}

// src/lib/prefix.ts
var invalid3 = (path2, reason = "") => {
  throw new BucketError(`Invalid path: "${path2}"${reason && `, ${reason}`}`, {
    code: "INVALID_PATH"
  });
};
var endsInFolder = (path2) => /(^|\/)\.{0,2}$/.test(path2);
var resolvePath = (base, path2) => {
  if (typeof path2 !== "string" || path2.includes("\\")) invalid3(path2);
  const out = !path2.startsWith("/") && base ? base.split("/") : [];
  for (const segment of path2.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!out.length)
        throw new BucketError(`Path escapes the bucket: "${path2}"`, {
          code: "INVALID_PATH"
        });
      out.pop();
    } else out.push(segment);
  }
  return out.join("/");
};
var fileKey = (prefix, name) => {
  const key = resolvePath(prefix, name);
  if (endsInFolder(name)) invalid3(name, "it ends in a folder, not in a file");
  if (!key || prefix && !key.startsWith(prefix + "/")) invalid3(name);
  return key;
};
var folderKey = (prefix, path2) => {
  if (path2 === "") invalid3(path2, 'use folder(".") for this same folder');
  return resolvePath(prefix, path2);
};
var destKey = (prefix, dest, name) => {
  if (endsInFolder(dest) && !dest.endsWith("/")) invalid3(dest);
  const key = resolvePath(prefix, dest.endsWith("/") ? dest + name : dest);
  if (!key) invalid3(dest);
  return key;
};
function scope(prefix, filter) {
  const dir = prefix ? prefix + "/" : "";
  return {
    query: dir,
    test: (key) => {
      if (!key.startsWith(dir)) return false;
      if (key.endsWith("/")) return false;
      if (!filter) return true;
      filter.lastIndex = 0;
      return filter.test(key.slice(dir.length));
    }
  };
}

// src/lib/BaseBucket.ts
var MAX_DELETES = 50;
var BaseBucket = class {
  constructor(ctx) {
    hide(this, "ctx", ctx);
  }
  // ── Derived ───────────────────────────────────────────────────────────────
  file(name) {
    if (typeof name !== "string" || !name)
      throw new BucketError("file() needs a name", { code: "INVALID_PATH" });
    return this.make(fileKey(this.ctx.prefix, name));
  }
  folder(path2) {
    const Self = this.constructor;
    return new Self({ ...this.ctx, prefix: folderKey(this.ctx.prefix, path2) });
  }
  /** Deletes the listed files, returning the ones that could not be.
   * Overridden where the provider has a batch delete. */
  async _deleteAll(files, opts) {
    const failed = [];
    await pool(files, MAX_DELETES, async (file) => {
      try {
        await file.delete(opts);
      } catch (err) {
        throwIfAborted(opts?.signal);
        failed.push({ file, error: this.failure(err) });
      }
    });
    return failed;
  }
  failure(err) {
    if (err instanceof BucketError) return err;
    const message = err instanceof Error ? err.message : String(err);
    return new BucketError(message, {
      provider: this.ctx.provider,
      cause: err
    });
  }
  async *pages(filter, opts) {
    const { query, test } = scope(this.ctx.prefix, filter);
    let cursor;
    do {
      throwIfAborted(opts?.signal);
      const { keys, next } = await this.page(query, cursor, opts);
      throwIfAborted(opts?.signal);
      yield keys.filter(test).map((key) => this.make(key));
      cursor = next;
    } while (cursor);
  }
  scan(filter, opts) {
    assertFilter(filter, "scan");
    checkOptions(opts);
    return this.iterate(filter, opts);
  }
  async *iterate(filter, opts) {
    for await (const page of this.pages(filter, opts)) {
      for (const file of page) {
        throwIfAborted(opts?.signal);
        yield file;
      }
    }
  }
  async list(filter, opts) {
    assertFilter(filter, "list");
    checkOptions(opts);
    const files = [];
    for await (const page of this.pages(filter, opts))
      for (const file of page) files.push(file);
    return files;
  }
  async count(filter, opts) {
    assertFilter(filter, "count");
    checkOptions(opts);
    let total = 0;
    for await (const page of this.pages(filter, opts)) total += page.length;
    return total;
  }
  async delete(filter, opts) {
    requireFilter(filter);
    checkOptions(opts);
    const files = await this.list(filter, opts);
    if (!files.length) return [];
    const errors = /* @__PURE__ */ new Map();
    for (const { file, error } of await this._deleteAll(files, opts))
      errors.set(file, error);
    if (!errors.size) return files;
    const failed = files.filter((file) => errors.has(file)).map((file) => ({ file, error: errors.get(file) }));
    const names = failed.slice(0, 5).map(({ file, error }) => {
      const reason = error.code === "UNKNOWN" ? error.message : error.code;
      return `${file.path} (${reason})`;
    }).join(", ");
    const more = failed.length > 5 ? ` and ${failed.length - 5} more` : "";
    const [{ error: first }] = failed;
    throw new BucketError(
      `${this.ctx.provider} could not delete ${failed.length} of ${files.length} files: ${names}${more}`,
      {
        provider: this.ctx.provider,
        code: first.code,
        status: first.status,
        cause: first,
        deleted: files.filter((file) => !errors.has(file)),
        failed
      }
    );
  }
  async create(content, options = {}) {
    let file;
    try {
      throwIfAborted(options?.signal);
      assertWriteOptions(options, "create()");
      file = this.file(randomName(content, options));
    } catch (err) {
      discard(content);
      throw err;
    }
    return file.write(content, options);
  }
  async *[Symbol.asyncIterator]() {
    yield* this.scan();
  }
};

// src/fs/osPathGuard.ts
function assertNotOsPath(root, path2) {
  if (typeof path2 !== "string") return;
  if (path2 !== root && !path2.startsWith(root + "/")) return;
  const rest = path2.slice(root.length).replace(/^\/+/, "");
  throw new BucketError(
    `"${path2}" looks like an OS path; paths are relative to the bucket ("${root}")` + (rest ? `. Did you mean "${rest}"?` : ""),
    { code: "INVALID_PATH" }
  );
}

// src/lib/promiseToReadable.ts
function promiseToReadable(work, fail = (err) => {
  throw err;
}, signal) {
  const canceller = new AbortController();
  let reader;
  let opened = false;
  return new ReadableStream(
    {
      async pull(controller) {
        throwIfAborted(signal);
        reader ??= work(canceller.signal).then((body2) => body2.getReader());
        const body = await reader;
        opened = true;
        const { done, value } = await body.read().catch(fail);
        if (done) controller.close();
        else controller.enqueue(value);
      },
      async cancel(reason) {
        if (!opened) canceller.abort();
        await reader?.then((body) => body.cancel(reason)).catch(() => {
        });
      }
    },
    // The default of 1 pulls on creation, before anyone reads.
    { highWaterMark: 0 }
  );
}

// src/lib/range.ts
var offset = (n) => n === -Infinity ? 0 : Math.trunc(n) || 0;
function composeRange(base, start2, end) {
  const from = offset(start2);
  const to = end === void 0 || end === Infinity ? void 0 : offset(end);
  if (base?.cuts || from < 0 || (to ?? 0) < 0)
    return {
      ...base ?? { start: 0 },
      cuts: [...base?.cuts ?? [], [from, to]]
    };
  const baseStart = base?.start ?? 0;
  const s = baseStart + from;
  let e = base?.end;
  if (to !== void 0) e = Math.min(baseStart + to, e ?? Infinity);
  if (s === Infinity || e !== void 0 && e < s) e = s;
  return e === void 0 ? { start: s } : { start: s, end: e };
}
function atSize(range, size) {
  let start2 = 0;
  let end = size;
  for (const [from, to] of [
    [range.start, range.end],
    ...range.cuts ?? []
  ]) {
    const at = (n) => n < 0 ? Math.max(start2, end + n) : Math.min(end, start2 + n);
    const next = at(from);
    end = Math.max(next, at(to ?? Infinity));
    start2 = next;
  }
  return { start: start2, end };
}
function isEmptyRange(range) {
  return range.end !== void 0 && range.end <= range.start;
}
var isTail = ({ start: start2, end, cuts }) => start2 === 0 && end === void 0 && cuts?.length === 1 && cuts[0][0] < 0 && cuts[0][1] === void 0;
function rangeHeaders(range, name = "Range") {
  if (!range) return {};
  if (range.cuts) return { [name]: `bytes=${range.cuts[0][0]}` };
  const last = range.end === void 0 ? "" : range.end - 1;
  return { [name]: `bytes=${range.start}-${last}` };
}
function rangeSize(range, total) {
  if (!range) return total;
  const { start: start2, end } = atSize(range, total);
  return end - start2;
}
function clip(body, { start: start2, end = Infinity }, fail) {
  const reader = body.getReader();
  let at = 0;
  return new ReadableStream({
    async pull(controller) {
      while (at < end) {
        const { done, value } = await reader.read().catch(fail);
        if (done) break;
        const piece = value.subarray(Math.max(start2 - at, 0), end - at);
        at += value.length;
        if (!piece.length) continue;
        controller.enqueue(piece);
        if (at < end) return;
      }
      controller.close();
      await reader.cancel();
    },
    cancel: (reason) => reader.cancel(reason)
  });
}

// src/lib/expires.ts
var expiresIn = (opts = {}) => {
  const isOptions = typeof opts === "object" && opts !== null;
  if (!isOptions || Object.keys(opts).some((key) => key !== "expires"))
    throw new BucketError(
      `Expected options like { expires: "15min" }, got ${JSON.stringify(opts)}`,
      { code: "INVALID_OPTIONS" }
    );
  const { expires = 3600 } = opts;
  const isValid = typeof expires === "number" || typeof expires === "string";
  const seconds = isValid ? parse(expires) : null;
  if (seconds !== null && seconds > 0 && seconds < Infinity)
    return Math.ceil(seconds);
  const got = typeof expires === "string" ? `"${expires}"` : expires;
  throw new BucketError(`Invalid expires: ${got}`, {
    code: "INVALID_OPTIONS"
  });
};

// src/lib/xml.ts
var ESCAPES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;"
};
var ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'"
};
var escapeXml = (text) => text.replace(/[&<>"']/g, (c) => ESCAPES[c]);
function extractTags(xmlStr, tag) {
  const results = [];
  const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "g");
  let match;
  while ((match = regex.exec(xmlStr)) !== null) results.push(match[1]);
  return results;
}
function getTag(xmlStr, tag) {
  return extractTags(xmlStr, tag)[0] ?? "";
}
var unescapeXml = (text) => text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (all, entity) => {
  if (entity[0] === "#") {
    const code = entity[1] === "x" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return String.fromCodePoint(code);
  }
  return ENTITIES[entity] ?? all;
});

// src/lib/http.ts
var RETRIABLE = /* @__PURE__ */ new Set([408, 429, 500, 502, 503, 504]);
var BUSY = /* @__PURE__ */ new Set([429, 503]);
var IDEMPOTENT = /* @__PURE__ */ new Set(["GET", "HEAD", "PUT", "DELETE"]);
var stalled = /* @__PURE__ */ new WeakSet();
var isTransient = (err) => err instanceof BucketError && (err.code === "NETWORK" || RETRIABLE.has(err.status ?? 0) || stalled.has(err));
var MAX_WAIT = 1e4;
function askedWait(res) {
  const after = res.headers.get("retry-after") ?? "";
  const ms = /^\d+$/.test(after) ? Number(after) * 1e3 : Date.parse(after) - Date.now();
  return Math.min(Math.max(ms || 0, 0), MAX_WAIT);
}
var askedWaits = /* @__PURE__ */ new WeakMap();
var backoff = (attempt, signal, asked = 0) => new Promise((resolve) => {
  const done = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", done);
    resolve();
  };
  const ms = asked + 2 ** attempt * 100 * (0.5 + Math.random());
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", done);
  if (signal?.aborted) done();
});
async function retry(fn, {
  tries = 5,
  signal,
  when = isTransient
} = {}) {
  for (let attempt = 1; ; attempt++) {
    let asked;
    try {
      return await fn();
    } catch (err) {
      if (attempt >= tries || !when(err)) throw err;
      asked = askedWaits.get(err);
    }
    await backoff(attempt, signal, asked);
    throwIfAborted(signal);
  }
}
var cleanupSignal = () => AbortSignal.timeout(1e4);
var isTemporary = (provider, status) => RETRIABLE.has(status) || provider === "Azure" && (status === 404 || status === 410);
var MAX_LOGIN = 3e4;
async function limitLogin(provider, work) {
  let timer;
  const limit = new Promise((_, reject) => {
    const fail = () => reject(
      new BucketError(`${provider} login error: no answer in 30 seconds`, {
        provider,
        code: "NETWORK"
      })
    );
    timer = setTimeout(fail, MAX_LOGIN);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
var loginError = (provider, message, status) => new BucketError(message, {
  provider,
  status,
  code: isTemporary(provider, status) ? "UNKNOWN" : "UNAUTHORIZED"
});
async function oauthError(provider, message, res) {
  const data = await res.json().catch(() => null);
  const { error, error_description: details } = Object(data);
  const reason = [error, details].filter((text) => text && typeof text === "string").join(", ");
  const end = reason && ` (${reason.slice(0, 500)})`;
  return loginError(provider, `${message}: ${res.status}${end}`, res.status);
}
async function readToken(provider, res) {
  const data = await res.json().catch((err) => {
    if (err instanceof BucketError) throw err;
    return null;
  });
  if (!data?.access_token)
    throw new BucketError(`${provider} got a login without a token`, {
      provider,
      code: "UNAUTHORIZED"
    });
  return data;
}
var strangeAnswer = (provider, what) => {
  const hint = provider === "B2" ? "Check whether a proxy or firewall answers instead" : 'Check that the "url" option is the address of its API';
  return new BucketError(
    `${provider} ${what} error: the answer is not from ${provider}. ${hint}`,
    { provider }
  );
};
var readJson = (res, provider, what) => res.json().catch((err) => {
  if (err instanceof BucketError) throw err;
  throw strangeAnswer(provider, what);
});
function connectionError(err, provider, what, signal) {
  if (err instanceof BucketError) throw err;
  throwIfAborted(signal);
  const reason = err instanceof Error ? err.message : String(err);
  throw new BucketError(`${provider} ${what} error: ${reason}`, {
    provider,
    code: "NETWORK",
    cause: err
  });
}
async function request(provider, what, url, init = {}) {
  const signal = init.signal ?? void 0;
  const fail = (err) => connectionError(err, provider, what, signal);
  throwIfAborted(signal);
  const res = await fetch(url, { redirect: "manual", ...init }).catch(fail);
  for (const method of ["text", "json", "arrayBuffer", "blob"]) {
    const read = res[method].bind(res);
    Object.defineProperty(res, method, {
      value: () => read().catch((err) => {
        if (err instanceof SyntaxError) throw err;
        return fail(err);
      })
    });
  }
  return res;
}
function otherRegion(res) {
  const region = res.headers.get("x-amz-bucket-region");
  if (!region || res.status !== 301) return "";
  return `: the bucket is in "${region}", set the "region" option or AWS_REGION`;
}
function redirection(res) {
  const location = res.headers.get("location");
  if (!location || res.status < 300 || res.status > 399) return "";
  const { origin: origin2, pathname } = new URL(location, res.url || "http://unknown");
  return `, a redirect to ${origin2}${pathname}. Redirects are not followed, so change the "url" option to match`;
}
var parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
async function reasonOf(res) {
  const body = await res.text().catch((err) => {
    if (err instanceof BucketError && err.code === "ABORTED") throw err;
    return "";
  });
  const json = parseJson(body);
  const { code, message } = json ? {
    code: json.error?.errors?.[0]?.reason ?? json.code,
    message: json.error?.message ?? json.message
  } : {
    // A HEAD has no body, and only Azure repeats the code in a header.
    code: getTag(body, "Code") || res.headers.get("x-ms-error-code"),
    message: unescapeXml(getTag(body, "Message"))
  };
  const text = String(message || "").split("\n")[0];
  const reason = [code, text].filter(Boolean).join(", ");
  return reason && `: ${reason}`;
}
async function isDenied(res) {
  const body = await res.clone().text().catch(() => "");
  return parseJson(body)?.code === "unauthorized";
}
async function checkStatus(res, provider, what, ok = [], path2, code) {
  if (res.ok || ok.includes(res.status)) return res;
  const file = path2 ? ` for "${path2}"` : "";
  const reason = otherRegion(res) || redirection(res) || await reasonOf(res);
  if (/^: ExpiredToken\b/.test(reason)) code = "UNAUTHORIZED";
  const error = new BucketError(
    `${provider} ${what} error: ${res.status}${file}${reason}`,
    { provider, status: res.status, code }
  );
  askedWaits.set(error, askedWait(res));
  if (/^: RequestTimeout\b/.test(reason)) stalled.add(error);
  throw error;
}
var Http = class _Http {
  #opts;
  #path;
  constructor(opts, path2) {
    this.#opts = opts;
    this.#path = path2;
  }
  /** The same one, with the file that its errors name. */
  for(path2) {
    return new _Http(this.#opts, path2);
  }
  get(url, options) {
    return this.send("GET", url, options);
  }
  head(url, options) {
    return this.send("HEAD", url, options);
  }
  put(url, options) {
    return this.send("PUT", url, options);
  }
  post(url, options) {
    return this.send("POST", url, options);
  }
  delete(url, options) {
    return this.send("DELETE", url, options);
  }
  /** Sends one authorized request, retrying transient failures. The verb
   * methods above are the usual entry; this is for a method held in a variable. */
  async send(method, url, options = {}) {
    const { provider, authorize: authorize2, refresh } = this.#opts;
    const { what = method, signal, auth = true, tries = 3 } = options;
    const verb = method.toUpperCase();
    const { repeatable = IDEMPOTENT.has(verb) } = options;
    let refreshed = false;
    let loginError2;
    const login2 = (work) => abortable(work(), signal).catch((err) => {
      loginError2 = err;
      throw err;
    });
    const attempt = async () => {
      const plain = {
        method: verb,
        url,
        headers: { ...options.headers },
        body: options.body
      };
      const req = auth ? await login2(async () => authorize2(plain)) : plain;
      const { Range, "x-ms-range": range = Range } = plain.headers;
      const headers = verb === "HEAD" || range ? { ...req.headers, "Accept-Encoding": "identity" } : req.headers;
      const res = await request(provider, what, req.url, {
        method: req.method,
        headers,
        body: req.body,
        signal
      });
      let code;
      if (res.status === 401 && refresh && auth) {
        if (refreshed || await isDenied(res)) code = "FORBIDDEN";
        else {
          refreshed = true;
          await login2(() => refresh(req));
          return attempt();
        }
      }
      if (options.raw && !code && !RETRIABLE.has(res.status)) return res;
      return checkStatus(res, provider, what, options.ok, this.#path, code);
    };
    const when = (err) => {
      if (err === loginError2) return false;
      if (repeatable) return isTransient(err);
      return err instanceof BucketError && BUSY.has(err.status ?? 0);
    };
    return retry(attempt, { tries, signal, when });
  }
};

// src/lib/urls.ts
var rfc3986 = (s) => encodeURIComponent(s).replace(
  /[!'()*]/g,
  (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
);
function segments(key) {
  const parts = key.split("/");
  if (parts.includes(".") || parts.includes(".."))
    throw new BucketError(
      `"${key}" cannot be in a URL, which would apply its "." or ".."`,
      { code: "INVALID_PATH" }
    );
  return parts;
}
var encodeKey = (key) => segments(key).map(rfc3986).join("/");
function encodeSegment(key) {
  if (!key.includes("/")) segments(key);
  return encodeURIComponent(key);
}
function encodePublicPath(path2) {
  return segments(path2).map(encodeURIComponent).join("/");
}
function publicUrlFrom(base, path2) {
  return `${base.replace(/\/+$/, "")}/${encodePublicPath(path2)}`;
}

// src/lib/BaseFile.ts
var UNKNOWN_TYPE = /^(application|binary)\/octet-stream$/i;
var BaseFile = class _BaseFile {
  name;
  path;
  constructor(path2, ctx) {
    this.path = path2;
    this.name = this.path.split("/").pop() || this.path;
    hide(this, "ctx", ctx);
    hide(this, "range", null);
  }
  // ── What a provider can improve ─────────────────────────────────────────
  /** How it uploads a large file in parts, or null to always use _put(). */
  chunks(_options) {
    return null;
  }
  /** Copies this file to an already-resolved key in the same bucket, keeping
   * what the options do not change. */
  async _copy(key, opts) {
    await this.at(key).write(this, opts);
  }
  /** Moves this file onto another one of the same provider in a single step,
   * or returns false to copy it and then delete it. It can be the same file. */
  async _move(_dest) {
    return false;
  }
  /** The key for a path given to copyTo() or moveTo(). */
  destination(dest) {
    return destKey(this.ctx.prefix, dest, this.name);
  }
  /** The provider's own public address, or null when it has none. */
  async canonicalUrl() {
    return null;
  }
  // ── Derived ───────────────────────────────────────────────────────────────
  get provider() {
    return this.ctx.provider;
  }
  /** A fresh handle for another key in the same bucket scope. */
  at(path2) {
    const Self = this.constructor;
    return new Self(path2, this.ctx);
  }
  /** Whether it stores a type, cache headers and metadata with each file. */
  get storesMeta() {
    return true;
  }
  /** Whether it can read the last bytes of a file without knowing its size. */
  get readsTail() {
    return false;
  }
  /** Throws a BucketError unless the response is ok or in `also`. */
  check(res, what, ...also) {
    return checkStatus(res, this.provider, what, also, this.path);
  }
  /** The write options, resolved into the shape every provider maps from. */
  meta(options, content) {
    return writeMeta(this.path, options, content);
  }
  slice(start2, end) {
    const f = this.at(this.path);
    f.range = composeRange(this.range, start2, end);
    return f;
  }
  /** A slice can only be read: anything else would reach its whole file. */
  assertWhole(method) {
    if (this.range)
      throw new BucketError(`${method}() needs a whole file, not a slice`, {
        code: "INVALID_CONTENT"
      });
  }
  /** This file, with a slice that counts from the end now from the start. */
  async fromStart(opts) {
    if (!this.range?.cuts) return this;
    const info = await this.stat(opts);
    const file = this.at(this.path);
    if (info) file.range = atSize(this.range, info.size);
    return file;
  }
  /** The slices of a compressed file are of its compressed bytes, which fetch()
   * would fail to decompress, or turn into other content. */
  async #assertPlain(res) {
    const encoding = res.headers.get("content-encoding") ?? res.headers.get("x-goog-stored-content-encoding") ?? "";
    if (!/\b(gzip|deflate|br|zstd)\b/i.test(encoding)) return;
    await res.body?.cancel().catch(() => {
    });
    throw new BucketError(
      `Cannot read a slice of "${this.path}", since it is stored with "Content-Encoding: ${encoding}". Read the whole file instead`,
      { provider: this.provider, code: "INVALID_CONTENT" }
    );
  }
  async get(opts) {
    checkOptions(opts);
    if (this.range?.cuts && !(this.readsTail && isTail(this.range)))
      return (await this.fromStart(opts)).get(opts);
    if (this.range && isEmptyRange(this.range))
      return new Response(new Uint8Array(0));
    try {
      const res = await this.fetch(opts);
      if (this.range) await this.#assertPlain(res);
      if (!this.range || res.status === 206) return res;
      if (this.range.cuts) {
        await res.body?.cancel();
        return (await this.fromStart(opts)).get(opts);
      }
      const fail = (err) => connectionError(err, this.provider, "GET", opts?.signal);
      const type = res.headers.get("content-type");
      return new Response(res.body && clip(res.body, this.range, fail), {
        headers: type ? { "content-type": type } : {}
      });
    } catch (err) {
      if (this.range && err instanceof BucketError && err.status === 416)
        return new Response(new Uint8Array(0));
      throw err;
    }
  }
  async info(opts) {
    checkOptions(opts);
    const info = await this.stat(opts);
    throwIfAborted(opts?.signal);
    if (!info) return null;
    const type = info.type && !UNKNOWN_TYPE.test(info.type) ? info.type : null;
    return { ...info, type, size: rangeSize(this.range, info.size) };
  }
  async exists(opts) {
    return await this.info(opts) !== null;
  }
  async text(opts) {
    return (await this.get(opts)).text();
  }
  async json(opts) {
    return JSON.parse(await this.text(opts));
  }
  async arrayBuffer(opts) {
    return (await this.get(opts)).arrayBuffer();
  }
  async blob(opts) {
    return (await this.get(opts)).blob();
  }
  async bytes(opts) {
    return new Uint8Array(await this.arrayBuffer(opts));
  }
  async write(content, options = {}) {
    let body;
    await withAbort(options?.signal, async () => {
      this.assertWhole("write");
      assertWriteOptions(options);
      const data = isJson(content) ? fromJson(content) : content;
      const kept = await this.inherit(content, options);
      body = await toBody(data);
      if (body instanceof Uint8Array)
        await writeChunked(this.#uploader(kept), body);
      else await body.pipeTo(this.sink(kept), { signal: options.signal });
    }).catch((err) => {
      discard(isFile(content) ? body : content);
      throw err;
    });
    return this;
  }
  #uploader(options) {
    return {
      put: (data) => this._put(data, options),
      chunks: this.chunks(options)
    };
  }
  /** The options, with what the content says of itself where they say nothing. */
  async inherit(file, options) {
    if (file instanceof Blob || file instanceof Response)
      return { ...options, type: this.meta(options, file).type ?? void 0 };
    if (isJson(file))
      return {
        ...options,
        type: this.meta(options).type ?? "application/json"
      };
    if (!isFile(file)) return options;
    if (!this.storesMeta) return options;
    if (file instanceof _BaseFile && !file.storesMeta) return options;
    const opts = { signal: options.signal };
    const info = await (file instanceof _BaseFile ? file.stat(opts) : file.info(opts));
    return info ? keepInfo(options, info) : options;
  }
  /** Whether a server-side copy can write `dest`: another file of the same
   * bucket() call, through any folder, so with the same credentials. */
  #reaches(dest) {
    if (!(dest instanceof _BaseFile) || dest.range) return false;
    const [own, other] = [this.ctx, dest.ctx];
    return this.path !== dest.path && this.constructor === dest.constructor && Object.keys(own).every((k) => k === "prefix" || own[k] === other[k]);
  }
  async copyTo(dest, opts = {}) {
    assertWriteOptions(opts, "copyTo()");
    throwIfAborted(opts.signal);
    if (typeof dest !== "string") {
      if (typeof dest?.write !== "function")
        throw new BucketError(
          'The destination must be a path, like "folder/", or a file',
          { code: "INVALID_PATH" }
        );
      if (this.range || !this.#reaches(dest)) return dest.write(this, opts);
      await this._copy(dest.path, opts);
      return dest;
    }
    const key = this.destination(dest);
    if (this.range) return this.at(key).write(this, opts);
    await this._copy(key, opts);
    return this.at(key);
  }
  async delete(opts) {
    this.assertWhole("delete");
    checkOptions(opts);
    await this._delete(opts);
    return this;
  }
  async moveTo(dest, opts = {}) {
    this.assertWhole("moveTo");
    if (dest instanceof _BaseFile) dest.assertWhole("moveTo");
    assertWriteOptions(opts, "moveTo()");
    throwIfAborted(opts.signal);
    if (typeof dest === "string") dest = this.at(this.destination(dest));
    if (dest instanceof _BaseFile && dest.constructor === this.constructor) {
      if (await this._move(dest)) return dest;
      if (await this.same(dest)) {
        if (!changesInfo(opts)) return dest;
        throw new BucketError(
          "moveTo() cannot change the options of a file that stays in place, use file.write(file, options) instead",
          { code: "INVALID_OPTIONS" }
        );
      }
    }
    const moved = await this.copyTo(dest, opts);
    await this.delete({ signal: opts.signal });
    return moved;
  }
  async rename(name, opts) {
    this.assertWhole("rename");
    checkOptions(opts);
    if (typeof name !== "string" || ["", ".", ".."].includes(name) || name.includes("\\"))
      throw new BucketError(`rename() needs a file name, got "${name}"`, {
        code: "INVALID_PATH"
      });
    if (name.includes("/"))
      throw new BucketError(
        "rename() cannot change directory, use moveTo() instead",
        { code: "INVALID_PATH" }
      );
    const folder = this.path.slice(0, -this.name.length);
    return this.moveTo(this.at(folder + name), opts);
  }
  stream(opts) {
    assertReadOptions(opts);
    const signal = opts?.signal;
    return promiseToReadable(
      async (cancelled) => {
        const any = signal ? AbortSignal.any([signal, cancelled]) : cancelled;
        return (await this.get({ ...opts, signal: any })).body;
      },
      (err) => connectionError(err, this.provider, "GET", signal),
      signal
    );
  }
  // The node* methods are the one place a missing Node runtime is an error.
  #node() {
    if (!stream)
      throw new BucketError("Node streams are not available in this runtime", {
        code: "INVALID_CONTENT"
      });
    return stream;
  }
  nodeReadable(opts) {
    return this.#node().Readable.fromWeb(
      this.stream(
        opts
      )
    );
  }
  writable(options = {}) {
    this.assertWhole("writable");
    assertWriteOptions(options);
    return this.sink(options);
  }
  /** Like writable(), but the type can also come from a file or a Response,
   * where it is not checked. */
  sink(options) {
    return chunkedWritable(this.#uploader(options), options.signal);
  }
  nodeWritable(options = {}) {
    const { Writable } = this.#node();
    assertWriteOptions(options);
    const { signal } = options;
    const canceller = new AbortController();
    const cancel = () => canceller.abort(signal?.reason);
    if (signal?.aborted) cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    const { signal: own } = canceller;
    const writer = this.writable({ ...options, signal: own }).getWriter();
    const writable = new Writable({
      // Node would corrupt an emoji that is split between two strings.
      decodeStrings: false,
      write: (chunk, encoding, done) => {
        const text = typeof chunk === "string" && !/^utf-?8$/i.test(encoding);
        const data = text ? Buffer.from(chunk, encoding) : chunk;
        void writer.write(data).then(() => done(), done);
      },
      final: (done) => void writer.close().then(() => done(), done),
      destroy: (err, done) => {
        signal?.removeEventListener("abort", cancel);
        if (writable.writableFinished) return done(err);
        canceller.abort();
        const settled = () => done(err);
        void writer.abort(err).then(settled, settled);
      }
    });
    writer.closed.catch((err) => writable.destroy(err));
    return writable;
  }
  async signedUrl(opts) {
    this.assertWhole("signedUrl");
    return this.sign("GET", expiresIn(opts));
  }
  async uploadUrl(opts) {
    this.assertWhole("uploadUrl");
    return this.sign("PUT", expiresIn(opts));
  }
  async publicUrl() {
    this.assertWhole("publicUrl");
    return this.ctx.publicUrl ? publicUrlFrom(this.ctx.publicUrl, this.path) : this.canonicalUrl();
  }
};

// src/fs/File.ts
var CODES = {
  ENOENT: "NOT_FOUND",
  EACCES: "FORBIDDEN",
  EPERM: "FORBIDDEN"
};
var MISPLACED = ["EISDIR", "ENOTDIR", "EEXIST", "ENOTEMPTY"];
function fsError(err, writing = false) {
  if (err instanceof BucketError) throw err;
  const code = err.code ?? "";
  const misplaced = writing ? "CONFLICT" : "NOT_FOUND";
  throw new BucketError(err.message, {
    provider: "FS",
    code: MISPLACED.includes(code) ? misplaced : CODES[code] ?? "UNKNOWN",
    cause: err
  });
}
var writeError = (err) => fsError(err, true);
var TMP_FILE = /^\.bucket-[0-9A-Za-z]{21}\.tmp$/;
var MAX_READ = 2 ** 30;
var FSFile = class extends BaseFile {
  get storesMeta() {
    return false;
  }
  // The OS location is private; derive it externally with join(root, file.path).
  get #abs() {
    return path.join(this.ctx.root, this.path);
  }
  // Next to the file, since a rename is only atomic within one disk.
  #tmp() {
    return path.join(
      path.dirname(this.#abs),
      `.bucket-${nanoid()}.tmp`
    );
  }
  // Wraps the bytes as a Response so the shared readers work unchanged; the
  // content type comes from the extension, as there is no metadata store.
  async fetch(opts) {
    const type = getContentType(this.path);
    const data = await this.#read(opts?.signal);
    return new Response(data, {
      status: this.range ? 206 : 200,
      headers: type ? { "content-type": type } : {}
    });
  }
  async #assertFile(cause) {
    const stat = await fsp.stat(this.#abs).catch(() => null);
    if (stat?.isDirectory()) this.#isFolder(cause);
  }
  #isFolder(cause) {
    throw new BucketError(`${this.path} is a folder, not a file`, {
      provider: this.provider,
      code: "NOT_FOUND",
      cause
    });
  }
  async #read(signal) {
    if (!this.range)
      return withAbort(
        signal,
        () => fsp.readFile(this.#abs, { signal })
      ).catch(fsError);
    const fh = await fsp.open(this.#abs).catch(fsError);
    try {
      const stat = await fh.stat();
      if (stat.isDirectory()) this.#isFolder();
      const { start: start2, end } = atSize(this.range, stat.size);
      const buf = Buffer.alloc(end - start2);
      let at = 0;
      while (at < buf.length) {
        const length = Math.min(buf.length - at, MAX_READ);
        const { bytesRead } = await fh.read(buf, at, length, start2 + at);
        if (!bytesRead) break;
        at += bytesRead;
      }
      return buf.subarray(0, at);
    } catch (err) {
      return fsError(err);
    } finally {
      await fh.close();
    }
  }
  async stat() {
    let stat;
    try {
      stat = await fsp.stat(this.#abs);
    } catch (err) {
      const { code } = err;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      return fsError(err);
    }
    if (!stat.isFile()) return null;
    return {
      size: stat.size,
      type: getContentType(this.path) ?? null,
      modified: new Date(stat.mtime),
      version: null,
      metadata: {}
    };
  }
  async #mkdir() {
    const dir = path.dirname(this.#abs);
    await fsp.mkdir(dir, { recursive: true }).catch(writeError);
  }
  // Renames a file into this one. A folder in its place has a different error
  // on each system, and Windows reports it as missing permissions.
  async #replaceWith(from) {
    try {
      await fsp.rename(from, this.#abs);
    } catch (err) {
      const { code, message } = err;
      if (code === "ENOENT" || code === "EXDEV") throw err;
      const stat = await fsp.stat(this.#abs).catch(() => null);
      if (!stat?.isDirectory()) throw err;
      throw new BucketError(message, {
        provider: this.provider,
        code: "CONFLICT",
        cause: err
      });
    }
  }
  /** The permissions of a file, if there is one. */
  async #mode(path2) {
    const stat = await fsp.stat(path2).catch(() => null);
    return stat?.isFile() ? stat.mode & 511 : void 0;
  }
  /** A temporary file for the new content of this one. */
  async #draft() {
    const path2 = this.#tmp();
    await this.#mkdir();
    const mode = await this.#mode(this.#abs);
    return {
      path: path2,
      mode: mode ?? 438,
      commit: async () => {
        if (mode !== void 0 && mode !== await this.#mode(path2))
          await fsp.chmod(path2, mode);
        await this.#replaceWith(path2);
      },
      discard: () => fsp.unlink(path2).catch(() => {
      })
    };
  }
  /** Replaces this file with what `fill` writes in the path that it gets. */
  async #replace(fill, signal) {
    const draft = await this.#draft();
    try {
      await fill(draft.path, draft.mode);
      throwIfAborted(signal);
      await draft.commit();
    } catch (err) {
      await draft.discard();
      return writeError(err);
    }
  }
  // The filesystem has no metadata store, so only the bytes are kept.
  async _put(data, options) {
    this.meta(options);
    const { signal } = options;
    return this.#replace(
      (path2, mode) => fsp.writeFile(path2, data, { signal, mode }),
      signal
    );
  }
  _copy(key, opts) {
    return this.at(key).#replace(
      (path2) => fsp.copyFile(this.#abs, path2).catch(async (err) => {
        await this.#assertFile(err);
        return fsError(err);
      }),
      opts.signal
    );
  }
  destination(dest) {
    assertNotOsPath(this.ctx.root, dest);
    return super.destination(dest);
  }
  same(other) {
    return this.#abs === other.#abs;
  }
  // Atomic, and it keeps the file when both paths lead to it (letter case, a
  // symlinked folder).
  async _move(dest) {
    await this.#assertFile();
    await dest.#mkdir();
    try {
      await dest.#replaceWith(this.#abs);
      return true;
    } catch (err) {
      if (err.code === "EXDEV") return false;
      return writeError(err);
    }
  }
  async _delete() {
    try {
      await fsp.unlink(this.#abs);
    } catch (err) {
      const { code } = err;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      const stat = await fsp.lstat(this.#abs).catch(() => null);
      if (!stat?.isDirectory()) fsError(err);
    }
  }
  async sign() {
    return null;
  }
  // Streams straight from disk instead of buffering the whole file.
  stream(opts) {
    assertReadOptions(opts);
    return promiseToReadable(
      async () => stream.Readable.toWeb(
        this.nodeReadable(opts)
      )
    );
  }
  nodeReadable(opts) {
    assertReadOptions(opts);
    const readable = stream.Readable.from(this.#chunks(), {
      objectMode: false
    });
    const signal = opts?.signal;
    const abort2 = () => readable.destroy(abortError(signal));
    if (signal?.aborted) abort2();
    signal?.addEventListener("abort", abort2, { once: true });
    readable.once("close", () => signal?.removeEventListener("abort", abort2));
    return readable;
  }
  async *#chunks() {
    const { range } = await this.fromStart();
    if (range && isEmptyRange(range)) return;
    const { start: start2 = 0, end } = range ?? {};
    const source = fs.createReadStream(this.#abs, {
      start: start2,
      ...end !== void 0 ? { end: end - 1 } : {}
    });
    try {
      for await (const chunk of source) yield chunk;
    } catch (err) {
      if (source.errored === err) fsError(err);
      throw err;
    }
  }
  sink(options) {
    this.meta(options ?? {});
    let draft;
    let writer = null;
    let failed = null;
    return guardedWritable(
      {
        start: async () => {
          draft = await this.#draft();
          const { path: path2, mode } = draft;
          const stream2 = fs.createWriteStream(path2, { mode });
          await new Promise((resolve, reject) => {
            stream2.once("open", () => {
              stream2.off("error", reject);
              resolve();
            });
            stream2.once("error", reject);
          }).catch(writeError);
          stream2.on("error", (err) => failed ??= err);
          writer = stream2;
        },
        write: async (chunk) => {
          if (failed) writeError(failed);
          const data = new Uint8Array(chunk);
          if (!writer.write(data) && !writer.destroyed) {
            await new Promise((resolve) => {
              const done = () => {
                writer.off("drain", done).off("close", done);
                resolve();
              };
              writer.once("drain", done).once("close", done);
            });
          }
          if (failed) writeError(failed);
        },
        close: async () => {
          try {
            if (failed) throw failed;
            await new Promise((resolve) => {
              writer.once("close", resolve).end();
            });
            if (failed) throw failed;
            throwIfAborted(options?.signal);
            await draft.commit();
          } catch (err) {
            writeError(failed ?? err);
          }
        },
        discard: async () => {
          writer?.destroy();
          await draft?.discard();
        }
      },
      options?.signal
    );
  }
};

// src/fs/index.ts
var FileSystemBucket = class extends BaseBucket {
  type = "FS";
  // The folder on the disk, including the path of any folder().
  get #dir() {
    return path.join(this.ctx.root, this.ctx.prefix);
  }
  make(key) {
    return new FSFile(key, this.ctx);
  }
  file(name) {
    assertNotOsPath(this.ctx.root, name);
    return super.file(name);
  }
  folder(path2) {
    assertNotOsPath(this.ctx.root, path2);
    return super.folder(path2);
  }
  async info(opts) {
    checkOptions(opts);
    const { root } = this.ctx;
    return {
      type: this.type,
      name: path.basename(root) || root,
      url: root
    };
  }
  /** What a folder has, or nothing when it does not exist or is a file. Another
   * program can delete it while we list. */
  async #entries(dir) {
    try {
      const path2 = path.join(this.#dir, dir);
      return await fsp.readdir(path2, { withFileTypes: true });
    } catch (err) {
      const { code } = err;
      return code === "ENOENT" || code === "ENOTDIR" ? [] : fsError(err);
    }
  }
  // Folder by folder, since the recursive readdir() of Bun enters linked folders
  // and the one of Node fails when a subfolder is deleted meanwhile.
  async page(prefix) {
    const keys = [];
    let dirs = [""];
    while (dirs.length) {
      const next = [];
      await pool(dirs, 32, async (dir) => {
        for (const entry of await this.#entries(dir)) {
          const path2 = dir + entry.name;
          if (entry.isDirectory()) next.push(path2 + "/");
          else if (entry.isFile() && !TMP_FILE.test(entry.name))
            keys.push(prefix + path2);
        }
      });
      dirs = next;
    }
    return { keys: keys.sort() };
  }
};
function FileSystem(path2, config = {}) {
  if (!fs || !path)
    throw new BucketError("FS needs Node.js 20.16 or later, Bun or Deno", {
      code: "INVALID_CONFIG"
    });
  if (typeof path2 !== "string" || !path2)
    invalidConfig('FS needs a folder, like "./uploads" or "."');
  assertOptions("FS", config, ["publicUrl"]);
  const ctx = {
    provider: "FS",
    prefix: "",
    publicUrl: publicOrigin(
      "FS publicUrl",
      config.publicUrl ?? env.FS_PUBLIC_URL
    ),
    root: path.resolve(path2)
  };
  return new FileSystemBucket(ctx);
}

// src/lib/TokenCache.ts
var TokenCache = class {
  #provider;
  #resolve;
  #value = null;
  #expiry = 0;
  #pending = null;
  /** `resolve` returns the credential and the epoch millis it expires at. */
  constructor(provider, resolve) {
    this.#provider = provider;
    this.#resolve = resolve;
  }
  async get() {
    if (this.#value !== null && Date.now() < this.#expiry) return this.#value;
    if (isWorkers()) return this.#refresh();
    this.#pending ??= this.#refresh().finally(() => {
      this.#pending = null;
    });
    return this.#pending;
  }
  /** Forgets the credential, returning it. */
  clear() {
    const value = this.#value;
    this.#value = null;
    return value;
  }
  async #refresh() {
    const [value, expiry] = await limitLogin(this.#provider, this.#resolve());
    this.#value = value;
    this.#expiry = expiry;
    return value;
  }
};

// src/lib/webcrypto.ts
var enc = new TextEncoder();
var src = (data) => typeof data === "string" ? enc.encode(data) : data;
function toHex(bytes) {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}
function toBase64(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
var toBase64Url = (bytes) => toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
var base64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
async function sha256hex(data) {
  const buf = await crypto.subtle.digest("SHA-256", src(data));
  return toHex(new Uint8Array(buf));
}
async function sha1hex(data) {
  const buf = await crypto.subtle.digest("SHA-1", src(data));
  return toHex(new Uint8Array(buf));
}
async function hmacSha256(key, data) {
  const k = await crypto.subtle.importKey(
    "raw",
    src(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, src(data)));
}
async function importRsaPkcs8(pem) {
  const der = base64ToBytes(
    pem.replace(/-----BEGIN [^-]+-----/, "").replace(/-----END [^-]+-----/, "").replace(/\s+/g, "")
  );
  return crypto.subtle.importKey(
    "pkcs8",
    src(der),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
}
async function rsaSha256(key, data) {
  return new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, src(data))
  );
}
async function sha256base64(data) {
  const buf = await crypto.subtle.digest("SHA-256", src(data));
  return toBase64(new Uint8Array(buf));
}

// src/s3/multipart.ts
var checksum = async (data) => ({
  "x-amz-checksum-sha256": await sha256base64(data)
});
function request2(o, method, query, options = {}) {
  const url = new URL(o.url);
  for (const [key, value] of Object.entries(query))
    url.searchParams.set(key, value);
  return o.http.send(method, url.toString(), {
    signal: o.signal,
    what: "multipart",
    ...options
  });
}
var TEMPORARY = {
  InternalError: 500,
  ServiceUnavailable: 503,
  SlowDown: 503
};
function assertDone(xml, provider, what) {
  if (!extractTags(xml, "Error").length) return;
  const code = getTag(xml, "Code");
  throw new BucketError(
    `${provider} ${what} error: ${getTag(xml, "Message") || code}`,
    { provider, status: TEMPORARY[code] }
  );
}
async function start(o) {
  const headers = {
    ...o.headers,
    ...o.checksums && { "x-amz-checksum-algorithm": "SHA256" }
  };
  const res = await request2(o, "POST", { uploads: "" }, { headers });
  const uploadId = unescapeXml(getTag(await res.text(), "UploadId"));
  if (!uploadId)
    throw new BucketError(`${o.provider} multipart start: no UploadId`, {
      provider: o.provider
    });
  return uploadId;
}
async function finish(o, uploadId, parts, size) {
  const body = `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`;
  const isStored = async () => {
    const res = await o.http.head(o.url, { signal: o.signal });
    return Number(res.headers.get("content-length")) === size;
  };
  let retrying = false;
  await retry(
    async () => {
      try {
        const res = await request2(o, "POST", { uploadId }, { body, tries: 1 });
        assertDone(await res.text(), o.provider, "multipart complete");
      } catch (err) {
        const gone = err instanceof BucketError && err.status === 404;
        if (retrying && gone && await isStored().catch(() => false)) return;
        retrying = true;
        throw err;
      }
    },
    { signal: o.signal }
  );
}
async function abort(o, uploadId) {
  await request2(o, "DELETE", { uploadId }, { signal: cleanupSignal() });
}
var partXml = (n, etag, sum) => `<Part><PartNumber>${n}</PartNumber><ETag>${escapeXml(etag)}</ETag>${sum ? `<ChecksumSHA256>${sum}</ChecksumSHA256>` : ""}</Part>`;
function multipartS3(o) {
  let size = 0;
  return {
    partSize: PART_SIZE,
    start: () => start(o),
    async part(uploadId, n, data) {
      const headers = o.checksums ? await checksum(data) : void 0;
      const query = { partNumber: String(n), uploadId };
      const res = await request2(o, "PUT", query, { body: data, headers });
      const etag = res.headers.get("etag") ?? "";
      await res.text();
      size += data.length;
      return partXml(n, etag, headers?.["x-amz-checksum-sha256"]);
    },
    finish: (uploadId, parts) => finish(o, uploadId, parts, size),
    abort: (uploadId) => abort(o, uploadId)
  };
}
var COPY_SIZE = 1024 ** 3;
var MAX_PARTS = 1e4;
var MAX_COPIES = 5;
async function copyInParts(o, source, size, check) {
  const partSize = Math.max(COPY_SIZE, Math.ceil(size / MAX_PARTS));
  const count = Math.ceil(size / partSize);
  const parts = [];
  const uploadId = await start(o);
  const copyPart = async (n) => {
    const from = (n - 1) * partSize;
    const to = Math.min(from + partSize, size) - 1;
    const query = { partNumber: String(n), uploadId };
    const headers = {
      "x-amz-copy-source": source,
      "x-amz-copy-source-range": `bytes=${from}-${to}`
    };
    const res = await request2(o, "PUT", query, { headers, tries: 1 });
    const xml = await res.text();
    assertDone(xml, o.provider, "COPY");
    const etag = unescapeXml(getTag(xml, "ETag"));
    parts[n - 1] = partXml(n, etag);
  };
  try {
    const errors = [];
    const numbers = Array.from({ length: count }, (_, i) => i + 1);
    await pool(numbers, MAX_COPIES, async (n) => {
      if (errors.length) return;
      await retry(() => copyPart(n), { signal: o.signal }).catch(
        (e) => errors.push(e)
      );
    });
    if (errors.length) throw errors[0];
    await check();
    await finish(o, uploadId, parts, size);
  } catch (err) {
    await abort(o, uploadId).catch(() => {
    });
    throw err;
  }
}

// src/s3/deleteObjects.ts
var MAX_DELETE = 1e3;
async function deleteObjects(files, options) {
  const { provider, http, url, signal } = options;
  const keys = files.map(
    (f) => `<Object><Key>${escapeXml(f.path)}</Key></Object>`
  );
  const body = `<Delete>${keys.join("")}</Delete>`;
  const res = await http.post(`${url}?delete=`, {
    body,
    // Required body integrity header; S3/R2/MinIO 400 without it.
    headers: { "x-amz-checksum-sha256": await sha256base64(body) },
    signal,
    what: "delete",
    tries: 1
  });
  const xml = await res.text();
  const key = (tag) => unescapeXml(getTag(tag, "Key"));
  const deleted = new Set(extractTags(xml, "Deleted").map(key));
  const errors = new Map(
    extractTags(xml, "Error").map((tag) => [key(tag), getTag(tag, "Code")])
  );
  const failed = [];
  for (const file of files) {
    const code = errors.get(file.path);
    if (deleted.has(file.path) || code === "NoSuchKey") continue;
    const error = new BucketError(code || "not confirmed as deleted", {
      provider,
      status: TEMPORARY[code ?? ""],
      code: code === "AccessDenied" ? "FORBIDDEN" : "UNKNOWN"
    });
    failed.push({ file, error });
  }
  return failed;
}

// src/lib/sigv4.ts
var basicDate = () => (/* @__PURE__ */ new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
function assertWeek(provider, seconds) {
  if (seconds > 7 * 24 * 3600)
    throw new BucketError(
      `Invalid expires: ${provider} URLs can last up to 7 days, got ${seconds} seconds`,
      { code: "INVALID_OPTIONS" }
    );
}
var ordinal = (a, b) => a < b ? -1 : a > b ? 1 : 0;
var signedHeaders = (headers) => Object.keys(headers).map((k) => k.toLowerCase()).sort(ordinal).join(";");
var decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
var canonicalPath = (pathname) => pathname.split("/").map((s) => rfc3986(decode(s))).join("/");
var canonicalQuery = (params) => [...params].map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).sort(ordinal).join("&");
function canonicalRequest(method, path2, query, headers, payloadHash) {
  const sorted = Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim().replace(/ +/g, " ")]).sort(([a], [b]) => ordinal(a, b));
  return [
    method.toUpperCase(),
    path2,
    query,
    sorted.map(([k, v]) => `${k}:${v}`).join("\n") + "\n",
    sorted.map(([k]) => k).join(";"),
    payloadHash
  ].join("\n");
}
var scopeOf = (timestamp, region) => `${timestamp.slice(0, 8)}/${region}/s3/aws4_request`;
async function signature(secret, timestamp, region, canonical) {
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    timestamp,
    scopeOf(timestamp, region),
    await sha256hex(canonical)
  ].join("\n");
  let key = `AWS4${secret}`;
  for (const part of [timestamp.slice(0, 8), region, "s3", "aws4_request"])
    key = await hmacSha256(key, part);
  return toHex(await hmacSha256(key, stringToSign));
}

// src/s3/presign.ts
async function presignS3(url, method, auth, expiresSeconds) {
  const u = new URL(url);
  const timestamp = basicDate();
  u.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
  u.searchParams.set(
    "X-Amz-Credential",
    `${auth.id}/${scopeOf(timestamp, auth.region)}`
  );
  u.searchParams.set("X-Amz-Date", timestamp);
  u.searchParams.set("X-Amz-Expires", String(expiresSeconds));
  u.searchParams.set("X-Amz-SignedHeaders", "host");
  if (auth.sessionToken)
    u.searchParams.set("X-Amz-Security-Token", auth.sessionToken);
  u.searchParams.sort();
  u.pathname = canonicalPath(u.pathname);
  const canonical = canonicalRequest(
    method,
    u.pathname,
    u.searchParams.toString(),
    { host: u.host },
    "UNSIGNED-PAYLOAD"
  );
  u.searchParams.set(
    "X-Amz-Signature",
    await signature(auth.secret, timestamp, auth.region, canonical)
  );
  return u.toString();
}

// src/s3/File.ts
var MAX_COPY = 5e9;
var KEPT = /^(content-(type|encoding|language|disposition)|cache-control|expires|x-amz-meta-.+)$/;
var pick = (headers, names) => Object.fromEntries([...headers].filter(([name]) => names.test(name)));
var isAmazon = (url) => /\.amazonaws\.(com(\.cn)?|eu)$/.test(new URL(url).hostname);
var bucketId = ({ url, config }) => {
  const { host } = new URL(url);
  if (host.endsWith(".amazonaws.com.cn")) return `aws-cn/${config.name}`;
  if (host.endsWith(".amazonaws.eu")) return `aws-eusc/${config.name}`;
  if (!host.endsWith(".amazonaws.com")) return address(url);
  return `${config.region.startsWith("us-gov-") ? "aws-gov" : "aws"}/${config.name}`;
};
var makeUrl = (ctx, path2 = "") => path2 ? `${ctx.url}/${encodeKey(path2)}` : ctx.url;
var S3LikeFile = class extends BaseFile {
  get #http() {
    return this.ctx.http.for(this.path);
  }
  #url(path2) {
    return makeUrl(this.ctx, path2);
  }
  get readsTail() {
    return true;
  }
  async fetch(opts) {
    return this.#http.get(this.#url(this.path), {
      headers: rangeHeaders(this.range),
      signal: opts?.signal
    });
  }
  async stat(opts) {
    const res = await this.#http.head(this.#url(this.path), {
      signal: opts?.signal,
      ok: [404],
      what: "HEAD"
    });
    if (res.status === 404) return null;
    return infoFromHeaders(res.headers, "x-amz-meta-", "x-amz-version-id");
  }
  #putHeaders(options) {
    return metaHeaders(this.meta(options), {
      provider: this.provider,
      type: "Content-Type",
      cache: "Cache-Control",
      disposition: "Content-Disposition",
      metaPrefix: "x-amz-meta-"
    });
  }
  async _put(data, options) {
    const url = this.#url(this.path);
    await this.#http.put(url, {
      body: data,
      headers: {
        ...this.#putHeaders(options),
        ...isAmazon(url) && await checksum(data)
      },
      signal: options.signal,
      what: "PUT"
    });
  }
  chunks(options) {
    return multipartS3({
      provider: this.provider,
      url: makeUrl(this.ctx, this.path),
      http: this.#http,
      headers: this.#putHeaders(options),
      checksums: isAmazon(this.ctx.url),
      signal: options.signal
    });
  }
  /** The headers of a copy with other options. S3 replaces all or none, so it
   * needs the ones of the original. */
  async #newHeaders(key, opts) {
    const { headers } = await this.#head(opts);
    const info = infoFromHeaders(headers, "x-amz-meta-", "x-amz-version-id");
    return {
      ...pick(headers, /^(content-(encoding|language)|expires)$/),
      ...this.at(key).#putHeaders(keepInfo(opts, info))
    };
  }
  async _copy(key, opts) {
    if (key === this.path) return super._copy(key, opts);
    const source = `/${this.ctx.config.name}/${encodeKey(this.path)}`;
    const { signal } = opts;
    const changed = changesInfo(opts) && await this.#newHeaders(key, opts);
    const copy = async () => {
      const res = await this.#http.put(this.#url(key), {
        headers: {
          "x-amz-copy-source": source,
          ...changed && { "x-amz-metadata-directive": "REPLACE", ...changed }
        },
        signal,
        tries: 1,
        what: "COPY"
      });
      const xml = await res.text();
      assertDone(xml, this.provider, "COPY");
      if (!/<CopyObjectResult\b/.test(xml))
        throw strangeAnswer(this.provider, "COPY");
    };
    try {
      await retry(copy, { tries: 3, signal });
    } catch (err) {
      const { status = 0 } = err;
      if (![400, 413].includes(status)) throw err;
      const { headers } = await this.#head(opts);
      if (Number(headers.get("content-length")) <= MAX_COPY) throw err;
      const kept = changed || pick(headers, KEPT);
      await this.#copyLarge(key, source, headers, kept, signal);
    }
  }
  #head(opts) {
    const { signal } = opts ?? {};
    return this.#http.head(this.#url(this.path), { signal, what: "HEAD" });
  }
  async #copyLarge(key, source, original, headers, signal) {
    const options = {
      provider: this.provider,
      url: this.#url(key),
      http: this.#http,
      headers,
      signal
    };
    const size = Number(original.get("content-length"));
    await copyInParts(options, source, size, async () => {
      const now = await this.#head({ signal });
      if (now.headers.get("etag") !== original.get("etag"))
        throw new BucketError(`${this.path} changed while it was copied`, {
          provider: this.provider,
          code: "CONFLICT"
        });
    });
  }
  same(other) {
    return this.path === other.path && bucketId(this.ctx) === bucketId(other.ctx);
  }
  async _delete(opts) {
    await this.#http.delete(this.#url(this.path), {
      signal: opts?.signal,
      ok: [404, 204],
      what: "DELETE"
    });
  }
  async canonicalUrl() {
    return this.ctx.config.canonicalPublic ? publicUrlFrom(this.ctx.url, this.path) : null;
  }
  async sign(method, seconds) {
    assertWeek(this.provider, seconds);
    const auth = await this.ctx.auth.get();
    return presignS3(this.#url(this.path), method, auth, seconds);
  }
};

// src/s3/domain.ts
var awsDomain = (region) => {
  if (region.startsWith("cn-")) return "amazonaws.com.cn";
  return region.startsWith("eusc-") ? "amazonaws.eu" : "amazonaws.com";
};

// src/s3/sign.ts
async function signS3(req, auth) {
  if (!auth.id || !auth.secret)
    throw new BucketError("S3 signing needs an access key id and secret", {
      code: "INVALID_CONFIG"
    });
  const url = new URL(req.url);
  const method = req.method.toUpperCase();
  const body = method === "GET" || method === "HEAD" ? void 0 : req.body;
  const checksum2 = req.headers["x-amz-checksum-sha256"];
  const payload = checksum2 ? toHex(base64ToBytes(checksum2)) : await sha256hex(body ?? "");
  const headers = {
    ...req.headers,
    // .host (not .hostname) so a non-default port is signed, as MinIO and
    // other S3-compatible endpoints require.
    host: url.host,
    "x-amz-content-sha256": payload,
    "x-amz-date": req.headers["x-amz-date"] || basicDate(),
    ...auth.sessionToken ? { "x-amz-security-token": auth.sessionToken } : {}
  };
  const timestamp = headers["x-amz-date"];
  const path2 = canonicalPath(url.pathname);
  const query = canonicalQuery(url.searchParams);
  url.pathname = path2;
  url.search = query;
  const canonical = canonicalRequest(method, path2, query, headers, payload);
  const sig = await signature(auth.secret, timestamp, auth.region, canonical);
  const credential = `${auth.id}/${scopeOf(timestamp, auth.region)}`;
  return {
    ...req,
    url: url.toString(),
    method,
    body,
    headers: {
      ...headers,
      Authorization: `AWS4-HMAC-SHA256 Credential=${credential},SignedHeaders=${signedHeaders(headers)},Signature=${sig}`
    }
  };
}

// src/s3/Bucket.ts
function hasBucket(endpoint, name) {
  const { hostname, pathname } = new URL(endpoint);
  if (pathname.endsWith(`/${name}`)) return true;
  return hostname.startsWith(`${name}.`) && /^([\w-]+\.digitaloceanspaces\.com|s3[.-](.*\.)?amazonaws\..+|[\da-f]{32}\.(\w+\.)?r2\.cloudflarestorage\.com)$/.test(
    hostname.slice(name.length + 1)
  );
}
function s3Context(config) {
  const { name, region } = config;
  const aws = `s3.${region}.${awsDomain(region)}`;
  if (config.endpoint && hasBucket(config.endpoint, name))
    invalidConfig(
      `The ${config.type} url "${config.endpoint}" already has the bucket "${name}". Remove it from the url, since it is added to each request`
    );
  const host = config.endpoint || name.includes(".") && `https://${aws}`;
  const url = host ? `${host}/${name}` : `https://${name}.${aws}`;
  const auth = new TokenCache(config.type, async () => {
    if (config.auth) return [config.auth, Infinity];
    const resolved = await config.resolveAuth(config.region);
    return [resolved, resolved.expiry - 6e4];
  });
  return {
    provider: config.type,
    prefix: "",
    publicUrl: config.publicUrl,
    config,
    url,
    auth,
    http: new Http({
      provider: config.type,
      authorize: async (req) => signS3(req, await auth.get())
    })
  };
}
var S3LikeBucket = class extends BaseBucket {
  type;
  constructor(ctx) {
    super(ctx);
    this.type = ctx.provider;
  }
  make(key) {
    return new S3LikeFile(key, this.ctx);
  }
  async info(opts) {
    checkOptions(opts);
    return {
      type: this.type,
      name: this.ctx.config.name,
      url: this.ctx.url
    };
  }
  async page(prefix, cursor, opts) {
    const url = new URL(makeUrl(this.ctx));
    url.searchParams.set("list-type", "2");
    if (prefix) url.searchParams.set("prefix", prefix);
    if (cursor) url.searchParams.set("continuation-token", cursor);
    const res = await this.ctx.http.get(url.toString(), {
      signal: opts?.signal,
      what: "list"
    });
    const xml = await res.text();
    if (!/<ListBucketResult\b/.test(xml))
      throw strangeAnswer(this.ctx.provider, "list");
    return {
      keys: extractTags(xml, "Contents").map(
        (item) => unescapeXml(getTag(item, "Key"))
      ),
      next: getTag(xml, "IsTruncated") === "true" ? unescapeXml(getTag(xml, "NextContinuationToken")) : void 0
    };
  }
  async _deleteAll(files, opts) {
    const { provider, http } = this.ctx;
    const url = makeUrl(this.ctx);
    const signal = opts?.signal;
    const failed = [];
    const options = { provider, http, url, signal };
    for (let i = 0; i < files.length; i += MAX_DELETE) {
      let left = files.slice(i, i + MAX_DELETE);
      let busy = [];
      const deleteBatch = async () => {
        busy = [];
        const missed = await deleteObjects(left, options);
        busy = missed.filter(({ error }) => isTransient(error));
        failed.push(...missed.filter((one) => !busy.includes(one)));
        left = busy.map(({ file }) => file);
        if (busy.length) throw busy[0].error;
      };
      try {
        await retry(deleteBatch, { signal });
      } catch (err) {
        throwIfAborted(signal);
        failed.push(...busy);
        if (busy.length) continue;
        const error = this.failure(err);
        const rest = [...left, ...files.slice(i + MAX_DELETE)];
        return [...failed, ...rest.map((file) => ({ file, error }))];
      }
    }
    return failed;
  }
};

// src/s3/auth.ts
function readToken2(name, path2) {
  if (!fs) return invalidConfig(`${name} needs Node's fs module to read it`);
  let token = "";
  try {
    token = fs.readFileSync(path2, "utf-8").trim();
  } catch (err) {
    const { code } = err;
    invalidConfig(`${name} could not be read from "${path2}": ${code}`);
  }
  return token || invalidConfig(`${name} is an empty file: "${path2}"`);
}
async function assumeRole(role, path2, region) {
  const token = readToken2("AWS_WEB_IDENTITY_TOKEN_FILE", path2);
  const near = env.AWS_REGION || env.AWS_DEFAULT_REGION || region;
  const host = `sts.${near}.${awsDomain(near)}`;
  const body = new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity",
    Version: "2011-06-15",
    RoleArn: role,
    RoleSessionName: env.AWS_ROLE_SESSION_NAME || `bucket-${Date.now()}`,
    WebIdentityToken: token
  });
  const xml = await retry(async () => {
    const init = { method: "POST", body };
    const res = await request("S3", "role", `https://${host}/`, init);
    return (await checkStatus(res, "S3", "role")).text();
  }).catch((err) => {
    if (isTransient(err)) throw err;
    const { message, status } = err;
    throw new BucketError(message, {
      provider: "S3",
      status,
      code: "UNAUTHORIZED",
      cause: err
    });
  });
  const get2 = (tag) => unescapeXml(getTag(xml, tag));
  const id = get2("AccessKeyId");
  const secret = get2("SecretAccessKey");
  if (!id || !secret)
    throw new BucketError("S3 got invalid role credentials", {
      provider: "S3",
      code: "UNAUTHORIZED"
    });
  const expiry = new Date(get2("Expiration")).getTime();
  return { id, secret, sessionToken: get2("SessionToken"), region, expiry };
}
var get = (url, init) => request("S3", "credentials", url, init);
async function readKeys(res, what, region) {
  if (!res.ok)
    throw loginError(
      "S3",
      `S3 could not fetch ${what} credentials: ${res.status}${await reasonOf(res)}`,
      res.status
    );
  const data = await res.json().catch((err) => {
    if (err instanceof BucketError) throw err;
    return null;
  });
  if (!data?.AccessKeyId || !data.SecretAccessKey) {
    const reason = data?.Code ? `: ${data.Code}` : "";
    throw new BucketError(`S3 got invalid ${what} credentials${reason}`, {
      provider: "S3",
      code: "UNAUTHORIZED"
    });
  }
  return {
    id: data.AccessKeyId,
    secret: data.SecretAccessKey,
    sessionToken: data.Token,
    region,
    expiry: new Date(data.Expiration).getTime()
  };
}
async function podKeys(url, region) {
  const name = "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE";
  const path2 = env[name];
  const token = path2 ? readToken2(name, path2) : env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
  const headers = token ? { Authorization: token } : {};
  return readKeys(await get(url, { headers }), "container", region);
}
var MAX_WAIT2 = 3e3;
async function machineKeys(region) {
  const imds = "http://169.254.169.254/latest";
  const roles = `${imds}/meta-data/iam/security-credentials/`;
  let headers = {};
  let lost = false;
  try {
    const res2 = await get(`${imds}/api/token`, {
      signal: AbortSignal.timeout(MAX_WAIT2),
      method: "PUT",
      headers: { "X-aws-ec2-metadata-token-ttl-seconds": "21600" }
    });
    if (res2.ok) headers = { "X-aws-ec2-metadata-token": await res2.text() };
  } catch {
    lost = true;
  }
  const signal = AbortSignal.timeout(MAX_WAIT2);
  const res = await get(roles, { headers, signal }).catch((err) => {
    throw new BucketError(
      'S3 needs an "id" and "secret" as options, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in the environment, or a role when it runs on AWS',
      { provider: "S3", code: "NETWORK", cause: err }
    );
  });
  if (!res.ok)
    throw loginError(
      "S3",
      lost && res.status === 401 ? "S3 could not get the token of this EC2 instance. In a container, set the metadata response hop limit of the instance to 2" : "No IAM role found. Is this an EC2 instance with an instance profile?",
      res.status
    );
  const role = (await res.text()).trim().split("\n")[0];
  return readKeys(await get(roles + role, { headers }), "EC2 instance", region);
}
async function fetchInstanceCredentials(region) {
  const {
    AWS_ROLE_ARN: role,
    AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile,
    AWS_CONTAINER_CREDENTIALS_FULL_URI: url,
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: path2
  } = env;
  if (role && tokenFile) return assumeRole(role, tokenFile, region);
  if (url) return podKeys(url, region);
  if (path2)
    return readKeys(
      await get(`http://169.254.170.2${path2}`),
      "container",
      region
    );
  return machineKeys(region);
}

// src/s3/index.ts
function S3(bucket = env.AWS_BUCKET || "", config = {}) {
  assertOptions("S3", config, [
    "id",
    "secret",
    "sessionToken",
    "region",
    "url",
    "publicUrl"
  ]);
  const {
    id,
    secret,
    sessionToken,
    region = env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1",
    url,
    publicUrl = env.AWS_PUBLIC_URL || ""
  } = config;
  assertName("S3 bucket name", bucket, "pass it first or set AWS_BUCKET");
  assertName("S3 region", region);
  const keys = resolveKeys(
    "S3",
    { id, secret, sessionToken },
    {
      id: "AWS_ACCESS_KEY_ID",
      secret: "AWS_SECRET_ACCESS_KEY",
      sessionToken: "AWS_SESSION_TOKEN"
    },
    true
  );
  const resolved = {
    type: "S3",
    name: bucket,
    region,
    endpoint: origin("S3 url", url ?? env.AWS_ENDPOINT_URL),
    publicUrl: publicOrigin("S3 publicUrl", publicUrl),
    auth: keys.id && keys.secret ? { ...keys, region } : null,
    resolveAuth: fetchInstanceCredentials,
    canonicalPublic: true
  };
  const ctx = s3Context(resolved);
  return new S3LikeBucket(ctx);
}

// src/r2/index.ts
var endpointFor = (account) => `https://${account}.r2.cloudflarestorage.com`;
function CloudflareR2(name = env.R2_BUCKET || "", config = {}) {
  assertOptions("R2", config, [
    "id",
    "secret",
    "sessionToken",
    "region",
    "account",
    "url",
    "publicUrl"
  ]);
  const {
    id,
    secret,
    sessionToken,
    region = env.R2_REGION || "auto",
    account = env.R2_ACCOUNT_ID || "",
    url = env.R2_URL || "",
    publicUrl = env.R2_PUBLIC_URL || ""
  } = config;
  assertName("R2 bucket name", name, "pass it first or set R2_BUCKET");
  assertName("R2 region", region);
  if (account) assertName("R2 account", account);
  const custom = origin("R2 url", url);
  const agrees = custom.startsWith(`https://${account}.`) && custom.endsWith(".r2.cloudflarestorage.com");
  if (account && custom && !agrees)
    invalidConfig(
      `R2 account "${account}" implies the endpoint ${endpointFor(account)}, which does not match url "${custom}". Pass one or the other.`
    );
  if (!account && !custom)
    invalidConfig(
      "R2 needs an account id (or R2_ACCOUNT_ID) to build its endpoint, or a url for a custom endpoint."
    );
  const keys = resolveKeys(
    "R2",
    { id, secret, sessionToken },
    {
      id: "R2_ACCESS_KEY_ID",
      secret: "R2_SECRET_ACCESS_KEY",
      sessionToken: "R2_SESSION_TOKEN"
    }
  );
  const resolved = {
    type: "R2",
    name,
    region,
    endpoint: custom || endpointFor(account),
    publicUrl: publicOrigin("R2 publicUrl", publicUrl),
    auth: { ...keys, region },
    canonicalPublic: false
  };
  const ctx = s3Context(resolved);
  return new S3LikeBucket(ctx);
}

// src/gcs/auth.ts
var enc2 = new TextEncoder();
var b64urlJson = (o) => toBase64Url(enc2.encode(JSON.stringify(o)));
var withExpiry = (data) => [
  data.access_token,
  Date.now() + ((data.expires_in ?? 3600) - 60) * 1e3
];
var importKey = (auth) => importRsaPkcs8(auth.privateKey).catch(
  () => invalidConfig(
    'The GCS private key is not valid. It has to be the whole "private_key" of the JSON file, without the quotes around it'
  )
);
async function getAccessToken(auth) {
  const now = Math.floor(Date.now() / 1e3);
  const header = b64urlJson({ alg: "RS256", typ: "JWT" });
  const payload = b64urlJson({
    iss: auth.clientEmail,
    scope: "https://www.googleapis.com/auth/devstorage.read_write",
    aud: "https://oauth2.googleapis.com/token",
    exp: now + 3600,
    iat: now
  });
  const key = await importKey(auth);
  const signature2 = toBase64Url(await rsaSha256(key, `${header}.${payload}`));
  const jwt = `${header}.${payload}.${signature2}`;
  const res = await request(
    "GCS",
    "token",
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt
      })
    }
  );
  if (!res.ok) throw await oauthError("GCS", "GCS token exchange failed", res);
  return withExpiry(await readToken("GCS", res));
}
async function getMetadataToken() {
  const res = await request(
    "GCS",
    "metadata token",
    "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
    { headers: { "Metadata-Flavor": "Google" } }
  ).catch((err) => {
    throw new BucketError(
      'GCS needs a "clientEmail" and "privateKey" as options, GOOGLE_APPLICATION_CREDENTIALS in the environment, or a service account when it runs on Google Cloud',
      { provider: "GCS", code: "NETWORK", cause: err }
    );
  });
  if (!res.ok) throw await oauthError("GCS", "GCS metadata server error", res);
  return withExpiry(await readToken("GCS", res));
}
function readServiceAccount(path2) {
  if (!fs)
    return invalidConfig(
      "GOOGLE_APPLICATION_CREDENTIALS needs Node's fs module to read the file"
    );
  let json = null;
  try {
    json = JSON.parse(fs.readFileSync(path2, "utf-8"));
  } catch (err) {
    const code = err.code ?? "it is not valid JSON";
    invalidConfig(
      `GOOGLE_APPLICATION_CREDENTIALS could not be read from "${path2}": ${code}`
    );
  }
  if (!json?.client_email || !json.private_key)
    return invalidConfig(
      `GOOGLE_APPLICATION_CREDENTIALS must be a service account file, with a "client_email" and "private_key"; "${path2}" is not`
    );
  return {
    clientEmail: json.client_email,
    privateKey: lineBreaks(json.private_key)
  };
}
var lineBreaks = (key) => key.replace(/\\n/g, "\n");
function loadAuth(own) {
  if (own.clientEmail !== void 0 || own.privateKey !== void 0) {
    if (!own.clientEmail || !own.privateKey)
      return invalidConfig(
        'GCS needs both "clientEmail" and "privateKey" when passing any of them. Pass neither to read them from the environment.'
      );
    return {
      clientEmail: own.clientEmail,
      privateKey: lineBreaks(own.privateKey)
    };
  }
  const credPath = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (credPath) return readServiceAccount(credPath);
  const { GCS_CLIENT_EMAIL: clientEmail, GCS_PRIVATE_KEY: privateKey } = env;
  if (clientEmail && privateKey)
    return { clientEmail, privateKey: lineBreaks(privateKey) };
  if (clientEmail || privateKey)
    invalidConfig("GCS needs both GCS_CLIENT_EMAIL and GCS_PRIVATE_KEY");
  return null;
}

// src/lib/batchDelete.ts
var MAX_BATCHES = 5;
function statuses(type, body) {
  const found = /* @__PURE__ */ new Map();
  const boundary = /boundary="?([^";]+)/i.exec(type)?.[1].trim();
  if (!boundary) return found;
  for (const part of body.split(`--${boundary}`)) {
    const [head, response = ""] = part.trimStart().split(/\r?\n\r?\n/, 2);
    const id = /^content-id:\s*<?(?:response-)?(\d+)>?\s*$/im.exec(head);
    const status = /^HTTP\/[\d.]+ (\d{3})/.exec(response.trimStart());
    if (id && status) found.set(Number(id[1]), Number(status[1]));
  }
  return found;
}
async function sendBatch(files, options) {
  const { http, url, part, signal } = options;
  const boundary = `batch_${crypto.randomUUID()}`;
  const parts = await Promise.all(
    files.map(async (file, id) => {
      const req = await part(file);
      const headers = Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`);
      return [
        `--${boundary}`,
        "Content-Type: application/http",
        "Content-Transfer-Encoding: binary",
        `Content-ID: ${id}`,
        "",
        `${req.method} ${new URL(req.url).pathname} HTTP/1.1`,
        ...headers,
        // An empty line ends the request, and the next one is the separator's.
        "",
        "",
        ""
      ].join("\r\n");
    })
  );
  const res = await http.post(url, {
    headers: { "Content-Type": `multipart/mixed; boundary=${boundary}` },
    body: `${parts.join("")}--${boundary}--\r
`,
    signal,
    what: "batch delete"
  });
  const type = res.headers.get("content-type") ?? "";
  const found = statuses(type, await res.text());
  return files.filter((_, id) => {
    const status = found.get(id) ?? 0;
    return status !== 404 && (status < 200 || status > 299);
  });
}
async function batchDelete(files, options) {
  const { max, signal } = options;
  const batches = [];
  for (let i = 0; i < files.length; i += max)
    batches.push(files.slice(i, i + max));
  const left = [];
  let refused = false;
  await pool(batches, MAX_BATCHES, async (batch) => {
    let missed = batch;
    if (!refused && batch.length > 1)
      try {
        missed = await sendBatch(batch, options);
      } catch (err) {
        throwIfAborted(signal);
        refused ||= !isTransient(err);
      }
    for (const file of missed) left.push(file);
  });
  return left;
}

// src/gcs/sign.ts
async function presignGCS({
  url,
  bucket,
  path: key,
  auth,
  method,
  expires
}) {
  const timestamp = basicDate();
  const scope2 = `${timestamp.slice(0, 8)}/auto/storage/goog4_request`;
  const host = new URL(url).host;
  const path2 = `/${bucket}/${encodeKey(key)}`;
  const params = new URLSearchParams({
    "X-Goog-Algorithm": "GOOG4-RSA-SHA256",
    "X-Goog-Credential": `${auth.clientEmail}/${scope2}`,
    "X-Goog-Date": timestamp,
    "X-Goog-Expires": String(expires),
    "X-Goog-SignedHeaders": "host"
  });
  params.sort();
  const canonical = canonicalRequest(
    method,
    path2,
    params.toString(),
    { host },
    "UNSIGNED-PAYLOAD"
  );
  const stringToSign = [
    "GOOG4-RSA-SHA256",
    timestamp,
    scope2,
    await sha256hex(canonical)
  ].join("\n");
  const signer = await importKey(auth);
  const signature2 = toHex(await rsaSha256(signer, stringToSign));
  params.set("X-Goog-Signature", signature2);
  return `${url.replace(/\/+$/, "")}${path2}?${params}`;
}

// src/gcs/File.ts
var makeUrl2 = (ctx, path2) => `${ctx.url}/storage/v1/b/${ctx.bucket}/o/${encodeSegment(path2)}`;
var toInfo = (meta) => ({
  size: parseInt(meta.size, 10),
  type: meta.contentType,
  modified: new Date(meta.updated),
  version: meta.generation ?? null,
  metadata: meta.metadata ?? {},
  ...metaExtras(meta.cacheControl, meta.contentDisposition)
});
var GCSFile = class extends BaseFile {
  get #http() {
    return this.ctx.http.for(this.path);
  }
  get #url() {
    return makeUrl2(this.ctx, this.path);
  }
  #uploadUrl(query) {
    return `${this.ctx.url}/upload/storage/v1/b/${this.ctx.bucket}/o?${query}`;
  }
  get readsTail() {
    return true;
  }
  async fetch(opts) {
    return this.#http.get(`${this.#url}?alt=media`, {
      headers: rangeHeaders(this.range),
      signal: opts?.signal,
      what: "GET"
    });
  }
  async #object(opts) {
    const res = await this.#http.get(this.#url, {
      signal: opts?.signal,
      ok: [404],
      what: "info"
    });
    if (res.status === 404) return null;
    return readJson(res, this.provider, "info");
  }
  async stat(opts) {
    const meta = await this.#object(opts);
    return meta && toInfo(meta);
  }
  // The rest goes as JSON, which can have any text.
  meta(options, content) {
    const meta = super.meta(options, content);
    if (meta.type) assertHeaderSafe("type", meta.type, this.provider);
    return meta;
  }
  // The JSON metadata GCS wants on a multipart or resumable upload.
  #meta(options) {
    const meta = this.meta(options);
    const out = { name: this.path };
    if (meta.type) out.contentType = meta.type;
    if (meta.cache) out.cacheControl = meta.cache;
    if (meta.disposition) out.contentDisposition = meta.disposition;
    if (Object.keys(meta.metadata).length) out.metadata = meta.metadata;
    return out;
  }
  async _put(data, options) {
    const { type, cache, disposition, metadata } = this.meta(options);
    const hasMeta = cache || disposition || Object.keys(metadata).length > 0;
    if (!hasMeta) {
      await this.#http.post(
        this.#uploadUrl(
          `uploadType=media&name=${encodeURIComponent(this.path)}`
        ),
        {
          headers: type ? { "Content-Type": type } : {},
          body: data,
          signal: options.signal,
          what: "PUT"
        }
      );
      return;
    }
    const boundary = `upload_${crypto.randomUUID()}`;
    const body = concat([
      toBytes(
        `--${boundary}\r
Content-Type: application/json; charset=UTF-8\r
\r
${JSON.stringify(this.#meta(options))}\r
--${boundary}\r
Content-Type: ${type ?? "application/octet-stream"}\r
\r
`
      ),
      data,
      toBytes(`\r
--${boundary}--`)
    ]);
    await this.#http.post(this.#uploadUrl("uploadType=multipart"), {
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
      signal: options.signal,
      what: "PUT"
    });
  }
  // GCS resumable upload: open a session, then PUT sequential ranges. The final
  // one has the total size in Content-Range, which completes the file.
  chunks(options) {
    return {
      partSize: PART_SIZE,
      start: async () => {
        const res = await this.#http.post(
          this.#uploadUrl(
            `uploadType=resumable&name=${encodeURIComponent(this.path)}`
          ),
          {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(this.#meta(options)),
            signal: options.signal,
            what: "resumable start"
          }
        );
        await res.text();
        const uri = res.headers.get("location");
        if (!uri)
          throw new BucketError("GCS resumable start: no session URI", {
            provider: "GCS"
          });
        return { uri, offset: 0 };
      },
      part: async (session, _, data, isLast) => {
        const { signal } = options;
        const end = session.offset + data.length;
        const fail = (reason) => {
          throw new BucketError(`GCS resumable part: ${reason}`, {
            provider: "GCS"
          });
        };
        let kept = session.offset;
        for (let stalled2 = 0; ; ) {
          const range = kept < end ? `${kept}-${end - 1}` : "*";
          const res = await this.#http.put(session.uri, {
            headers: {
              "Content-Range": `bytes ${range}/${isLast ? end : "*"}`
            },
            body: data.subarray(kept - session.offset),
            signal,
            ok: [308],
            what: "resumable part"
          });
          await res.text();
          if (res.status !== 308) break;
          const last = /-(\d+)$/.exec(res.headers.get("range") ?? "");
          const now = last ? Number(last[1]) + 1 : 0;
          if (now === end && !isLast) break;
          if (now < session.offset || now > end)
            fail(`it has ${now} bytes, after confirming ${session.offset}`);
          if (now <= kept) {
            if (++stalled2 >= 5) fail(`it stopped at ${now} of ${end} bytes`);
            await backoff(stalled2, signal);
          }
          kept = now;
        }
        session.offset = end;
      },
      abort: async (session) => {
        await fetch(session.uri, {
          method: "DELETE",
          redirect: "manual",
          signal: cleanupSignal()
        }).catch(() => {
        });
      }
    };
  }
  async _copy(key, opts) {
    const old = changesInfo(opts) ? await this.#object(opts) : null;
    const changed = old && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contentEncoding: old.contentEncoding,
        contentLanguage: old.contentLanguage,
        customTime: old.customTime,
        // Sent even when it is empty, or it could keep the original one.
        metadata: {},
        ...this.at(key).#meta(keepInfo(opts, toInfo(old))),
        // As they are, since other tools can have capital letters in the keys.
        ...opts.metadata == null && { metadata: old.metadata }
      })
    };
    const url = `${this.#url}/rewriteTo/b/${this.ctx.bucket}/o/${encodeSegment(key)}`;
    let token = "";
    do {
      const query = token && `?rewriteToken=${encodeURIComponent(token)}`;
      const res = await this.#http.post(url + query, {
        ...changed,
        signal: opts.signal,
        what: "COPY"
      });
      const data = await readJson(
        res,
        this.provider,
        "COPY"
      );
      if (data.done) return;
      token = data.rewriteToken ?? "";
    } while (token);
    throw new BucketError(`GCS COPY error: "${this.path}" was not completed`, {
      provider: this.provider
    });
  }
  same(other) {
    return this.path === other.path && this.ctx.bucket === other.ctx.bucket && address(this.ctx.url) === address(other.ctx.url);
  }
  async _delete(opts) {
    await this.#http.delete(this.#url, {
      signal: opts?.signal,
      ok: [404, 204],
      what: "DELETE"
    });
  }
  async canonicalUrl() {
    return publicUrlFrom(`${this.ctx.url}/${this.ctx.bucket}`, this.path);
  }
  async sign(method, seconds) {
    assertWeek(this.provider, seconds);
    const { auth } = this.ctx;
    if (!auth) return null;
    return presignGCS({
      url: this.ctx.url,
      bucket: this.ctx.bucket,
      path: this.path,
      auth,
      method,
      expires: seconds
    });
  }
};

// src/gcs/index.ts
function resolveConfig(bucket, config) {
  assertOptions("GCS", config, [
    "clientEmail",
    "privateKey",
    "url",
    "anonymous",
    "publicUrl"
  ]);
  assertName("GCS bucket name", bucket, "pass it first or set GCS_BUCKET");
  return {
    bucket,
    url: origin(
      "GCS url",
      config.url || env.GCS_URL || "https://storage.googleapis.com"
    ),
    anonymous: config.anonymous ?? env.GCS_ANONYMOUS === "true",
    publicUrl: publicOrigin(
      "GCS publicUrl",
      config.publicUrl ?? env.GCS_PUBLIC_URL
    )
  };
}
function gcsContext(config, own) {
  let auth = null;
  try {
    auth = loadAuth(own);
  } catch (err) {
    const passed = own.clientEmail !== void 0 || own.privateKey !== void 0;
    if (!config.anonymous || passed) throw err;
  }
  const token = new TokenCache(
    "GCS",
    () => auth ? getAccessToken(auth) : getMetadataToken()
  );
  return {
    provider: "GCS",
    prefix: "",
    publicUrl: config.publicUrl,
    bucket: config.bucket,
    auth,
    url: config.url,
    http: new Http({
      provider: "GCS",
      authorize: async (req) => {
        if (config.anonymous) return req;
        return {
          ...req,
          headers: {
            Authorization: `Bearer ${await token.get()}`,
            ...req.headers
          }
        };
      }
    })
  };
}
var GCSInstance = class extends BaseBucket {
  type = "GCS";
  make(key) {
    return new GCSFile(key, this.ctx);
  }
  async info(opts) {
    checkOptions(opts);
    const { bucket, url } = this.ctx;
    return {
      type: this.type,
      name: bucket,
      url: `${url}/${bucket}`
    };
  }
  async page(prefix, cursor, opts) {
    const params = new URLSearchParams({
      maxResults: "1000",
      fields: "items/name,nextPageToken"
    });
    if (prefix) params.set("prefix", prefix);
    if (cursor) params.set("pageToken", cursor);
    const res = await this.ctx.http.get(
      `${this.ctx.url}/storage/v1/b/${this.ctx.bucket}/o?${params}`,
      { signal: opts?.signal, what: "list" }
    );
    const data = await readJson(res, this.ctx.provider, "list");
    return {
      keys: (data.items ?? []).map((item) => item.name),
      next: data.nextPageToken
    };
  }
  async _deleteAll(files, opts) {
    const { http, url } = this.ctx;
    const left = await batchDelete(files, {
      http,
      url: `${url}/batch/storage/v1`,
      max: 100,
      // They take the authorization of the batch.
      part: (file) => ({
        method: "DELETE",
        url: makeUrl2(this.ctx, file.path),
        headers: {}
      }),
      signal: opts?.signal
    });
    return super._deleteAll(left, opts);
  }
};
function GCS(bucket = env.GCS_BUCKET || "", config = {}) {
  const resolved = resolveConfig(bucket, config);
  const ctx = gcsContext(resolved, config);
  return new GCSInstance(ctx);
}

// src/azure/sign.ts
var plainDate = () => (/* @__PURE__ */ new Date()).toUTCString();
var byName = ([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase(), "en");
function canonicalHeaders(headers) {
  return Object.entries(headers).filter(([k]) => k.toLowerCase().startsWith("x-ms-")).sort(byName).map(([k, v]) => `${k.toLowerCase()}:${v.trim()}`).join("\n");
}
function canonicalResource(account, path2, params = {}) {
  const base = `/${account}${path2.startsWith("/") ? path2 : "/" + path2}`;
  const sorted = Object.entries(params).sort(byName).map(([k, v]) => `
${k}:${v}`).join("");
  return base + sorted;
}
async function signAzure(method, path2, headers, auth, params = {}) {
  const date = plainDate();
  const allHeaders = {
    ...headers,
    "x-ms-date": date
  };
  const contentLength = allHeaders["Content-Length"] ?? "";
  const contentType = allHeaders["Content-Type"] ?? "";
  const stringToSign = [
    method.toUpperCase(),
    "",
    // Content-Encoding
    "",
    // Content-Language
    contentLength === "0" ? "" : contentLength,
    "",
    // Content-MD5
    contentType,
    "",
    // Date (use x-ms-date instead)
    "",
    // If-Modified-Since
    "",
    // If-Match
    "",
    // If-None-Match
    "",
    // If-Unmodified-Since
    "",
    // Range
    canonicalHeaders(allHeaders),
    canonicalResource(auth.account, path2, params)
  ].join("\n");
  const signature2 = toBase64(
    await hmacSha256(base64ToBytes(auth.key), stringToSign)
  );
  return {
    ...allHeaders,
    Authorization: `SharedKey ${auth.account}:${signature2}`
  };
}
async function presignAzure({
  url,
  account,
  container,
  path: path2,
  key,
  permission,
  expires
}) {
  if (/[\r\n]/.test(path2))
    throw new BucketError(
      `Azure cannot sign a URL for a name with line breaks: ${JSON.stringify(path2)}`,
      { provider: "Azure", code: "INVALID_PATH" }
    );
  const expiry = new Date(Date.now() + expires * 1e3);
  const end = expiry.toISOString().replace(/\.\d+Z$/, "Z");
  const canonicalizedResource = `/blob/${account}/${container}/${path2}`;
  const protocol = url.startsWith("https:") ? "https" : "https,http";
  const stringToSign = [
    permission,
    "",
    // no start, or a clock ahead of Azure's makes a URL not valid yet
    end,
    canonicalizedResource,
    "",
    // identifier
    "",
    // ip
    protocol,
    "2020-10-02",
    "b",
    // signedResource: blob
    "",
    // snapshot (no encryption scope line before version 2020-12-06)
    "",
    // rscc
    "",
    // rscd
    "",
    // rsce
    "",
    // rscl
    ""
    // rsct
  ].join("\n");
  const signature2 = toBase64(
    await hmacSha256(base64ToBytes(key), stringToSign)
  );
  const params = new URLSearchParams({
    sv: "2020-10-02",
    se: end,
    sr: "b",
    sp: permission,
    spr: protocol,
    sig: signature2
  });
  return `${url.replace(/\/+$/, "")}/${container}/${encodeKey(path2)}?${params}`;
}

// src/azure/File.ts
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
var DELETE_HEADERS = { "x-ms-delete-snapshots": "include" };
var makeUrl3 = (ctx, path2) => `${ctx.url}/${ctx.container}/${encodeKey(path2)}`;
var AzureFile = class extends BaseFile {
  get #http() {
    return this.ctx.http.for(this.path);
  }
  #url(path2 = this.path, params) {
    const base = makeUrl3(this.ctx, path2);
    return params ? `${base}?${new URLSearchParams(params)}` : base;
  }
  async fetch(opts) {
    return this.#http.get(this.#url(), {
      headers: rangeHeaders(this.range, "x-ms-range"),
      signal: opts?.signal,
      what: "GET"
    });
  }
  async stat(opts) {
    const res = await this.#http.head(this.#url(), {
      signal: opts?.signal,
      ok: [404],
      what: "HEAD"
    });
    if (res.status === 404) return null;
    return infoFromHeaders(res.headers, "x-ms-meta-", "x-ms-version-id");
  }
  #blobHeaders(options) {
    return metaHeaders(this.meta(options), {
      provider: this.provider,
      type: "x-ms-blob-content-type",
      cache: "x-ms-blob-cache-control",
      disposition: "x-ms-blob-content-disposition",
      metaPrefix: "x-ms-meta-"
    });
  }
  async _put(data, options) {
    await this.#http.put(this.#url(), {
      headers: { "x-ms-blob-type": "BlockBlob", ...this.#blobHeaders(options) },
      body: data,
      signal: options.signal,
      what: "PUT"
    });
  }
  // Azure block upload: Put Block × n, then Put Block List to commit. There
  // is no server-side session to open or abort; uncommitted blocks are
  // garbage-collected by Azure after about a week.
  chunks(options) {
    const upload = crypto.getRandomValues(new Uint8Array(4));
    const blockId = (n) => toBase64(new Uint8Array([...upload, n >> 8, n & 255]));
    const headers = this.#blobHeaders(options);
    return {
      partSize: PART_SIZE,
      start: async () => null,
      part: async (_, n, data) => {
        const id = blockId(n);
        const res = await this.#http.put(
          this.#url(this.path, { comp: "block", blockid: id }),
          { body: data, signal: options.signal, what: "block" }
        );
        await res.text();
        return id;
      },
      finish: async (_, ids) => {
        const res = await this.#http.put(
          this.#url(this.path, { comp: "blocklist" }),
          {
            headers,
            body: `<?xml version="1.0" encoding="utf-8"?><BlockList>` + ids.map((id) => `<Latest>${id}</Latest>`).join("") + `</BlockList>`,
            signal: options.signal,
            raw: true,
            what: "block commit"
          }
        );
        if (res.headers.get("x-ms-error-code") === "InvalidBlockList")
          throw new BucketError(
            `Another upload replaced ${this.path} during this one`,
            { provider: this.provider, status: res.status, code: "CONFLICT" }
          );
        await this.check(res, "block commit");
        await res.text();
      }
    };
  }
  async _copy(key, opts) {
    const { type, cache, disposition, metadata, signal } = opts;
    const copy = this.at(key);
    const changed = Object.entries(copy.#blobHeaders(opts));
    const newMetadata = changed.filter(([k]) => k.startsWith("x-ms-meta-"));
    const res = await this.#http.put(this.#url(key), {
      headers: {
        "x-ms-copy-source": this.#url(),
        ...Object.fromEntries(newMetadata)
      },
      signal,
      what: "COPY"
    });
    let status = res.headers.get("x-ms-copy-status");
    for (let wait = 100; status === "pending"; wait = Math.min(wait * 2, 2e3)) {
      await abortable(sleep(wait), signal);
      const head = await this.#http.head(this.#url(key), {
        signal,
        what: "copy status"
      });
      status = head.headers.get("x-ms-copy-status");
    }
    if (status && status !== "success")
      throw new BucketError(`Azure copy failed: ${status}`, {
        provider: this.provider
      });
    if (metadata && !newMetadata.length)
      await this.#http.put(this.#url(key, { comp: "metadata" }), {
        signal,
        what: "metadata"
      });
    if ([type, cache, disposition].some((value) => value != null))
      await copy.#setProperties(opts);
  }
  /** Changes the ones that a copy cannot. Azure clears those that are missing. */
  async #setProperties(options) {
    const { signal } = options;
    const { headers } = await this.#http.head(this.#url(), {
      signal,
      what: "HEAD"
    });
    const info = infoFromHeaders(headers, "x-ms-meta-", "x-ms-version-id");
    const kept = {};
    for (const name of ["encoding", "language", "md5"]) {
      const value = headers.get(`content-${name}`);
      if (value) kept[`x-ms-blob-content-${name}`] = value;
    }
    const { metadata: _, ...properties } = keepInfo(options, info);
    await this.#http.put(this.#url(this.path, { comp: "properties" }), {
      headers: { ...kept, ...this.#blobHeaders(properties) },
      signal,
      what: "properties"
    });
  }
  same(other) {
    return this.path === other.path && this.ctx.container === other.ctx.container && address(this.ctx.url) === address(other.ctx.url);
  }
  async _delete(opts) {
    await this.#http.delete(this.#url(), {
      headers: DELETE_HEADERS,
      signal: opts?.signal,
      ok: [404, 202],
      what: "DELETE"
    });
  }
  async canonicalUrl() {
    return this.#url();
  }
  async sign(method, seconds) {
    const { url, account, container, key } = this.ctx;
    if (!key) return null;
    return presignAzure({
      url,
      account,
      container,
      path: this.path,
      key,
      permission: method === "GET" ? "r" : "w",
      expires: seconds
    });
  }
};

// src/azure/auth.ts
var RESOURCE = "resource=https://storage.azure.com/";
function tokenRequest(clientId) {
  const query = RESOURCE + (clientId && `&client_id=${encodeURIComponent(clientId)}`);
  const { IDENTITY_ENDPOINT: endpoint, IDENTITY_HEADER: secret } = env;
  if (endpoint && secret)
    return [
      `${endpoint}?api-version=2019-08-01&${query}`,
      { "X-IDENTITY-HEADER": secret }
    ];
  return [
    `http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&${query}`,
    { Metadata: "true" }
  ];
}
async function fetchIdentityToken(clientId) {
  const [url, headers] = tokenRequest(clientId);
  const res = await request("Azure", "identity token", url, { headers }).catch(
    (err) => {
      throw new BucketError(
        'Azure needs a "key" as an option, AZURE_KEY or AZURE_CONNECTION_STRING in the environment, or a Managed Identity when it runs on Azure',
        { provider: "Azure", code: "NETWORK", cause: err }
      );
    }
  );
  if (!res.ok)
    throw await oauthError(
      "Azure",
      "Azure Managed Identity token fetch failed",
      res
    );
  const data = await readToken("Azure", res);
  return [data.access_token, (Number(data.expires_on) - 60) * 1e3];
}

// src/azure/config.ts
function accountFromUrl(url) {
  const { hostname, pathname } = new URL(url);
  const [name, service] = hostname.split(".");
  const own = hostname.includes(".blob.") || !service || /^[\d.]+$/.test(hostname);
  const account = pathname.split("/")[1] || (own ? name : "");
  return account.replace(/-secondary$/, "");
}
function parseConnectionString(cs) {
  const map = {};
  for (const part of cs.split(";")) {
    const idx = part.indexOf("=");
    if (idx !== -1) map[part.slice(0, idx)] = part.slice(idx + 1);
  }
  const account = map["AccountName"] ?? "";
  const suffix = map["EndpointSuffix"];
  return {
    account,
    key: map["AccountKey"] ?? "",
    // Honoured by emulators (Azurite) and custom/sovereign clouds. When present
    // it already includes the account path, e.g. http://127.0.0.1:10000/devstoreaccount1
    url: map["BlobEndpoint"] || (suffix ? `https://${account}.blob.${suffix}` : void 0)
  };
}
var isBase64 = (text) => /^[A-Za-z0-9+/]+={0,2}$/.test(text) && text.replace(/=+$/, "").length % 4 !== 1;
function resolveConfig2(container, config) {
  assertOptions("Azure", config, [
    "account",
    "key",
    "clientId",
    "url",
    "connectionString",
    "publicUrl"
  ]);
  assertName(
    "Azure container name",
    container,
    "pass it first or set AZURE_CONTAINER"
  );
  const passed = [config.account, config.key, config.connectionString].some(
    (value) => value !== void 0
  );
  const cs = passed ? config.connectionString : env.AZURE_CONNECTION_STRING || env.AZURE_STORAGE_CONNECTION_STRING;
  const parsed = cs ? parseConnectionString(cs) : null;
  if (parsed && !(parsed.account && parsed.key))
    invalidConfig(
      "Azure connection string needs an AccountName and an AccountKey"
    );
  if (parsed && config.account && config.account !== parsed.account)
    invalidConfig(
      `Azure account "${config.account}" does not match the AccountName "${parsed.account}" in the connection string`
    );
  const account = parsed ? parsed.account : (passed ? config.account : env.AZURE_ACCOUNT || env.AZURE_STORAGE_ACCOUNT) ?? "";
  const key = parsed ? parsed.key : (passed ? config.key : env.AZURE_KEY || env.AZURE_STORAGE_KEY) ?? "";
  if (passed && !parsed && !account)
    invalidConfig(
      'Azure needs an "account" when passing a "key". Pass neither to read both from the environment.'
    );
  if (config.key === "")
    invalidConfig(
      'Azure "key" is empty. Leave it out to use Managed Identity.'
    );
  const url = origin(
    "Azure url",
    parsed ? config.url || parsed.url : config.url ?? env.AZURE_URL
  );
  if (account) assertName("Azure account", account);
  else if (key || !url)
    invalidConfig('Azure needs an "account", as an option or in AZURE_ACCOUNT');
  if (key && !isBase64(key))
    invalidConfig("Azure key must be the base64 text that Azure gives you");
  if (key && config.clientId)
    invalidConfig(
      'Azure "clientId" is for Managed Identity, so it cannot be used with a key'
    );
  if (url && account) {
    const derived = accountFromUrl(url);
    if (derived && derived !== account)
      invalidConfig(
        `Azure account "${account}" does not match the account in url "${url}"`
      );
  }
  return {
    account,
    container,
    key,
    clientId: config.clientId ?? env.AZURE_CLIENT_ID ?? "",
    url,
    publicUrl: publicOrigin(
      "Azure publicUrl",
      config.publicUrl ?? env.AZURE_PUBLIC_URL
    )
  };
}

// src/azure/index.ts
function azureContext(config) {
  const { account, container, key, clientId, publicUrl } = config;
  const token = new TokenCache("Azure", () => fetchIdentityToken(clientId));
  const host = config.url || `https://${account}.blob.core.windows.net`;
  const authorize2 = async (req) => {
    const u = new URL(req.url);
    const params = Object.fromEntries(u.searchParams);
    const body = req.body === void 0 ? void 0 : toBytes(req.body);
    const headers = {
      ...req.headers,
      ...body ? { "Content-Length": String(body.byteLength) } : {}
    };
    if (key) {
      return {
        ...req,
        body,
        headers: await signAzure(
          req.method,
          u.pathname,
          headers,
          { account, key },
          Object.keys(params).length ? params : void 0
        )
      };
    }
    return {
      ...req,
      body,
      headers: {
        ...headers,
        "x-ms-date": (/* @__PURE__ */ new Date()).toUTCString(),
        Authorization: `Bearer ${await token.get()}`
      }
    };
  };
  return {
    provider: "Azure",
    prefix: "",
    publicUrl,
    account,
    container,
    url: host,
    key,
    authorize: authorize2,
    http: new Http({
      provider: "Azure",
      // Not in the ones of a batch, which take the version of the batch.
      authorize: (req) => authorize2({
        ...req,
        headers: { ...req.headers, "x-ms-version": "2020-10-02" }
      })
    })
  };
}
var AzureInstance = class extends BaseBucket {
  type = "Azure";
  make(key) {
    return new AzureFile(key, this.ctx);
  }
  async info(opts) {
    checkOptions(opts);
    const { container, url } = this.ctx;
    return {
      type: this.type,
      name: container,
      url: `${url}/${container}`
    };
  }
  async page(prefix, cursor, opts) {
    const { container, url } = this.ctx;
    const params = new URLSearchParams({ restype: "container", comp: "list" });
    if (prefix) params.set("prefix", prefix);
    if (cursor) params.set("marker", cursor);
    const query = String(params).replaceAll("+", "%20");
    const res = await this.ctx.http.get(`${url}/${container}?${query}`, {
      signal: opts?.signal,
      what: "list"
    });
    const xml = await res.text();
    if (!/<EnumerationResults\b/.test(xml))
      throw strangeAnswer(this.ctx.provider, "list");
    return {
      // An account with a hierarchical namespace lists its folders too.
      keys: extractTags(xml, "Blob").filter((item) => getTag(item, "ResourceType") !== "directory").map((item) => unescapeXml(getTag(item, "Name"))),
      next: unescapeXml(getTag(xml, "NextMarker"))
    };
  }
  // A batch also needs permission to write, so whatever it leaves is deleted
  // one by one.
  async _deleteAll(files, opts) {
    const { http, authorize: authorize2, url, container } = this.ctx;
    const left = await batchDelete(files, {
      http,
      url: `${url}/${container}?restype=container&comp=batch`,
      max: 256,
      part: (file) => authorize2({
        method: "DELETE",
        url: makeUrl3(this.ctx, file.path),
        headers: { ...DELETE_HEADERS, "Content-Length": "0" }
      }),
      signal: opts?.signal
    });
    return super._deleteAll(left, opts);
  }
};
function Azure(container = env.AZURE_CONTAINER || "", config = {}) {
  const resolved = resolveConfig2(container, config);
  const ctx = azureContext(resolved);
  return new AzureInstance(ctx);
}

// src/b2/session.ts
var API_VERSION_URL = "/b2api/v4/";
var authError = (message, why) => {
  const reason = typeof why === "number" ? { status: why } : { code: why };
  throw new BucketError(message, { provider: "B2", ...reason });
};
var isRejected = (e) => e instanceof BucketError && e.status === 401;
async function login(id, secret) {
  const derived = toBase64(toBytes(id + ":" + secret));
  const res = await request(
    "B2",
    "authorize",
    `https://api.backblazeb2.com${API_VERSION_URL}b2_authorize_account`,
    { headers: { Authorization: "Basic " + derived } }
  );
  if (!res.ok)
    authError(
      `B2 authorize error: ${res.status}${await reasonOf(res)}`,
      res.status
    );
  return readJson(res, "B2", "authorize");
}
function pickBucket(allowed, name) {
  const [first] = allowed;
  const only = allowed.length === 1 && (!name || !first.name);
  const bucket = only ? first : allowed.find((b) => b.name === name);
  if (bucket) return { id: bucket.id, name: bucket.name || name };
  const names = allowed.map((b) => `"${b.name ?? b.id}"`).join(", ");
  const those = allowed.length === 1 ? "bucket" : "buckets";
  if (!name)
    invalidConfig(
      `B2 needs a bucket name, since this key works for several: ${names}. Pass one to Backblaze() or set B2_BUCKET`
    );
  return authError(
    `B2 key is restricted to the ${those} ${names}, so it cannot be used for "${name}"`,
    "FORBIDDEN"
  );
}
async function findBucket(data, name) {
  const { apiUrl, allowed } = data.apiInfo.storageApi;
  if (!name)
    invalidConfig(
      "B2 needs a bucket name: this key is not restricted to a single bucket, so pass one to Backblaze() or set B2_BUCKET"
    );
  if (allowed?.capabilities?.includes("listBuckets") === false)
    authError(
      `B2 cannot resolve the bucket "${name}": this key is not restricted to a bucket and lacks the "listBuckets" capability. Use a bucket-restricted key, or grant it listBuckets.`,
      "FORBIDDEN"
    );
  const account = encodeURIComponent(data.accountId);
  const query = `accountId=${account}&bucketName=${encodeURIComponent(name)}`;
  const res = await request(
    "B2",
    "list buckets",
    `${apiUrl}${API_VERSION_URL}b2_list_buckets?${query}`,
    { headers: { Authorization: data.authorizationToken } }
  );
  if (!res.ok)
    authError(
      `B2 cannot resolve the bucket "${name}": list buckets failed with ${res.status}${await reasonOf(res)}`,
      res.status
    );
  const { buckets } = await readJson(res, "B2", "list buckets");
  const found = buckets?.find((b) => b.bucketName === name);
  if (!found)
    return authError(
      `B2 bucket "${name}" does not exist, or this key cannot access it`,
      "NOT_FOUND"
    );
  return { id: found.bucketId, name };
}
async function authorize(id, secret, name, knownId = "") {
  const data = await login(id, secret);
  const api = data.apiInfo.storageApi;
  const allowed = api.allowed?.buckets ?? [];
  let bucket;
  if (allowed.length) bucket = pickBucket(allowed, name);
  else if (knownId) bucket = { id: knownId, name };
  else bucket = await findBucket(data, name);
  return {
    bucketId: bucket.id,
    bucketName: bucket.name,
    token: data.authorizationToken,
    apiBase: api.apiUrl + API_VERSION_URL,
    base: api.downloadUrl.replace(/\/$/, "") + "/",
    absoluteMinimumPartSize: api.absoluteMinimumPartSize ?? 5 * 1024 * 1024,
    s3Url: api.s3ApiUrl ? `${api.s3ApiUrl}/${bucket.name}` : ""
  };
}
var B2Session = class {
  /** The ones that no upload is using. */
  idle = [];
  #id;
  #secret;
  #name;
  // The token currently in use; "" while it is replaced.
  #token = "";
  // The bucket of a token that expired, to not look for it again.
  #known = null;
  #logins = new TokenCache("B2", async () => {
    const auth = await this.#login();
    this.#token = auth.token;
    return [auth, Infinity];
  });
  constructor(id, secret, name) {
    this.#id = id;
    this.#secret = secret;
    this.#name = name;
  }
  async #login() {
    const known = this.#known;
    this.#known = null;
    if (known)
      try {
        const { bucketName, bucketId: bucketId2 } = known;
        return await authorize(this.#id, this.#secret, bucketName, bucketId2);
      } catch (err) {
        if (isRejected(err)) throw err;
      }
    return authorize(this.#id, this.#secret, this.#name);
  }
  get() {
    return this.#logins.get();
  }
  /** Re-authorizes because `token` was rejected as expired. Only the first
   * caller with the current token re-authorizes; every other one, and any
   * later caller still holding an old token, gets that same replacement. */
  async refresh(token) {
    if (token && token === this.#token) {
      this.#token = "";
      this.#known = this.#logins.clear();
    }
    await this.get();
  }
};

// src/b2/File.ts
var NO_CACHE = "max-age=0, no-cache, no-store";
var MAX_COPY2 = 1e9;
var decode2 = (value) => {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    return value;
  }
};
var B2File = class extends BaseFile {
  get #http() {
    return this.ctx.http.for(this.path);
  }
  #auth(signal) {
    return abortable(this.ctx.session.get(), signal);
  }
  // The download-by-name URL, only known once the account has authorized.
  async #downloadUrl(signal) {
    const auth = await this.#auth(signal);
    return auth.base + "file/" + auth.bucketName + "/" + encodeKey(this.path);
  }
  // A JSON API call; `name` is the B2 operation, e.g. "b2_hide_file".
  async #api(name, body, options = {}) {
    const auth = await this.#auth(options.signal);
    return this.#http.post(auth.apiBase + name, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      what: name,
      ...options
    });
  }
  // Asks for an upload URL, which comes with its own token.
  async #uploadAuth(query, signal) {
    const auth = await this.#auth(signal);
    const res = await this.#http.get(auth.apiBase + query, {
      signal,
      tries: 1,
      what: "upload url"
    });
    return readJson(res, this.provider, "upload url");
  }
  // Uploads to an idle URL or the one that `query` asks for, returning the
  // SHA-1. The URL points to one server, which may be busy, so a failure needs
  // a new one.
  async #upload(query, idle, data, headers, signal) {
    const sha1 = await sha1hex(data);
    let reused = false;
    await retry(
      async () => {
        const old = idle.pop();
        reused = !!old;
        const auth = old ?? await this.#uploadAuth(query, signal);
        const res = await this.#http.post(auth.uploadUrl, {
          // The URL's own token replaces the account's.
          auth: false,
          body: data,
          headers: {
            Authorization: auth.authorizationToken,
            "X-Bz-Content-Sha1": sha1,
            "Content-Length": String(data.length),
            ...headers
          },
          signal,
          what: "upload",
          tries: 1
        });
        await readJson(res, this.provider, "upload");
        idle.push(auth);
      },
      {
        signal,
        when: (err) => {
          if (!reused) return isTransient(err);
          idle.length = 0;
          return isTransient(err) || err.status === 401;
        }
      }
    );
    return sha1;
  }
  async fetch(opts) {
    return this.#http.get(await this.#downloadUrl(opts?.signal), {
      headers: rangeHeaders(this.range),
      signal: opts?.signal,
      what: "GET"
    });
  }
  // B2 has no metadata-by-name endpoint, but a HEAD on the download-by-name
  // URL returns it in headers.
  async #head(opts) {
    const res = await this.#http.head(await this.#downloadUrl(opts?.signal), {
      signal: opts?.signal,
      ok: [404],
      what: "HEAD"
    });
    return res.status === 404 ? null : res.headers;
  }
  async stat(opts) {
    const headers = await this.#head(opts);
    return headers && this.#info(headers);
  }
  #info(headers) {
    const info = infoFromHeaders(headers, "x-bz-info-", "x-bz-file-id");
    const time = headers.get("x-bz-upload-timestamp");
    if (time) info.modified = new Date(Number(time));
    if (info.cache === NO_CACHE) delete info.cache;
    for (const [key, value] of Object.entries(info.metadata))
      if (key.startsWith("b2-")) delete info.metadata[key];
      else info.metadata[key] = decode2(value);
    return info;
  }
  // Detect from the extension like every other provider; fall back to B2's
  // server-side auto-detection ("b2/x-auto") only for unknown extensions.
  #type(options) {
    return this.meta(options).type ?? "b2/x-auto";
  }
  #fileInfo(options) {
    return metaHeaders(this.meta(options), {
      provider: this.provider,
      cache: "b2-cache-control",
      disposition: "b2-content-disposition",
      metaPrefix: ""
    });
  }
  async _put(data, options) {
    const auth = await this.#auth(options.signal);
    const headers = {
      // B2 requires the name and the info percent-encoded.
      "X-Bz-File-Name": encodeKey(this.path),
      "Content-Type": this.#type(options)
    };
    for (const [k, v] of Object.entries(this.#fileInfo(options)))
      headers[`X-Bz-Info-${k}`] = encodeURIComponent(v);
    await this.#upload(
      "b2_get_upload_url?bucketId=" + auth.bucketId,
      this.ctx.session.idle,
      data,
      headers,
      options.signal
    );
  }
  // B2 large-file upload: b2_start_large_file → b2_upload_part × n →
  // b2_finish_large_file, cancelling on failure so no orphan parts remain.
  chunks(options) {
    const fileInfo = this.#fileInfo(options);
    const idle = [];
    return {
      // B2's recommendedPartSize is ~100 MB, far too much to buffer per part,
      // so use our own 8 MiB and only defer to B2 when its minimum is higher.
      partSize: async () => {
        const auth = await this.#auth(options.signal);
        return Math.max(auth.absoluteMinimumPartSize, PART_SIZE);
      },
      start: async () => {
        const auth = await this.#auth(options.signal);
        const res = await this.#api(
          "b2_start_large_file",
          {
            bucketId: auth.bucketId,
            fileName: this.path,
            contentType: this.#type(options),
            fileInfo
          },
          { signal: options.signal }
        );
        return readJson(
          res,
          this.provider,
          "b2_start_large_file"
        );
      },
      part: ({ fileId }, n, data) => this.#upload(
        "b2_get_upload_part_url?fileId=" + fileId,
        idle,
        data,
        { "X-Bz-Part-Number": String(n) },
        options.signal
      ),
      finish: async ({ fileId }, parts) => {
        const res = await this.#api(
          "b2_finish_large_file",
          { fileId, partSha1Array: parts },
          // With any other failure it may be finished, and B2 would refuse it.
          { signal: options.signal, tries: 5 }
        );
        await readJson(res, this.provider, "b2_finish_large_file");
      },
      abort: async ({ fileId }) => {
        const res = await this.#api(
          "b2_cancel_large_file",
          { fileId },
          { signal: cleanupSignal(), repeatable: true }
        );
        await readJson(res, this.provider, "b2_cancel_large_file");
      }
    };
  }
  /** What a copy with other options sends. B2 replaces all or none, so it needs
   * the ones of the original. */
  #changed(headers, options) {
    const fileInfo = this.#fileInfo(options);
    for (const name of ["content-encoding", "content-language", "expires"]) {
      const value = headers.get(name);
      if (value) fileInfo[`b2-${name}`] = value;
    }
    return {
      metadataDirective: "REPLACE",
      contentType: this.#type(options),
      fileInfo
    };
  }
  async _copy(key, opts) {
    const headers = await this.#head(opts);
    const info = headers && this.#info(headers);
    if (!info?.version || info.size > MAX_COPY2) return super._copy(key, opts);
    const res = await this.#api(
      "b2_copy_file",
      {
        sourceFileId: info.version,
        fileName: key,
        ...changesInfo(opts) ? this.at(key).#changed(headers, keepInfo(opts, info)) : { metadataDirective: "COPY" }
      },
      { signal: opts.signal, tries: 5, repeatable: true }
    );
    await readJson(res, this.provider, "b2_copy_file");
  }
  // The name can be omitted, so compare the ids. The session is cached.
  async same(other) {
    if (this.path !== other.path) return false;
    const [a, b] = await Promise.all([
      this.ctx.session.get(),
      other.ctx.session.get()
    ]);
    return a.bucketId === b.bucketId;
  }
  async _delete(opts) {
    const auth = await this.#auth(opts?.signal);
    const res = await this.#api(
      "b2_hide_file",
      { bucketId: auth.bucketId, fileName: this.path },
      { signal: opts?.signal, tries: 5, repeatable: true, raw: true }
    );
    if (res.ok) return;
    const { code = "" } = await res.clone().json().catch(() => ({}));
    if (!/already_hidden|file_not_present|no_such_file|not_found/.test(code))
      await this.check(res, "b2_hide_file");
  }
  async canonicalUrl() {
    const auth = await this.#auth();
    return publicUrlFrom(`${auth.base}file/${auth.bucketName}`, this.path);
  }
  async sign(method, seconds) {
    assertWeek(this.provider, seconds);
    if (method === "PUT") return null;
    const auth = await this.#auth();
    const res = await this.#api("b2_get_download_authorization", {
      bucketId: auth.bucketId,
      fileNamePrefix: this.path,
      validDurationInSeconds: seconds
    });
    const { authorizationToken } = await readJson(res, this.provider, "b2_get_download_authorization");
    return `${await this.#downloadUrl()}?Authorization=${encodeURIComponent(authorizationToken)}`;
  }
};

// src/b2/index.ts
function b2Context(session, publicUrl, keys) {
  return {
    provider: "B2",
    prefix: "",
    publicUrl,
    session,
    http: new Http({
      provider: "B2",
      authorize: async (req) => ({
        ...req,
        headers: { Authorization: (await session.get()).token, ...req.headers }
      }),
      // A 401 on a 24h-old token just means it expired. Upload URLs carry a
      // separate token and are sent with `auth: false`, so they never land here.
      refresh: (req) => session.refresh(req.headers.Authorization)
    }),
    s3: new Http({
      provider: "B2",
      authorize: (req) => {
        const region = new URL(req.url).hostname.split(".")[1];
        return signS3(req, { id: keys.id, secret: keys.secret, region });
      }
    })
  };
}
var BackblazeInstance = class extends BaseBucket {
  type = "B2";
  make(key) {
    return new B2File(key, this.ctx);
  }
  async info(opts) {
    checkOptions(opts);
    const auth = await abortable(this.ctx.session.get(), opts?.signal);
    return {
      type: this.type,
      name: auth.bucketName,
      url: `${auth.base}file/${auth.bucketName}`
    };
  }
  async page(prefix, cursor, opts) {
    const auth = await abortable(this.ctx.session.get(), opts?.signal);
    let url = auth.apiBase + // The most it allows. It is billed by the files returned, not by this.
    "b2_list_file_names?maxFileCount=10000&bucketId=" + encodeURIComponent(auth.bucketId);
    if (prefix) url += "&prefix=" + encodeURIComponent(prefix);
    if (cursor) url += "&startFileName=" + encodeURIComponent(cursor);
    const res = await this.ctx.http.get(url, {
      signal: opts?.signal,
      what: "list"
    });
    const data = await readJson(res, this.ctx.provider, "list");
    return { keys: data.files.map((f) => f.fileName), next: data.nextFileName };
  }
  // Only the S3-compatible API deletes in batches. It also hides the files, but
  // it refuses master keys, so whatever it leaves is hidden one by one.
  async _deleteAll(files, opts) {
    const { provider, s3: http, session } = this.ctx;
    const { s3Url: url } = await abortable(session.get(), opts?.signal);
    const signal = opts?.signal;
    const failed = [];
    let batches = url !== "";
    for (let i = 0; i < files.length; i += MAX_DELETE) {
      let left = files.slice(i, i + MAX_DELETE);
      if (batches)
        try {
          const options = { provider, http, url, signal };
          const missed = await retry(() => deleteObjects(left, options), {
            signal
          });
          left = missed.map(({ file }) => file);
        } catch (err) {
          throwIfAborted(signal);
          batches = isTransient(err);
        }
      failed.push(...await super._deleteAll(left, opts));
    }
    return failed;
  }
};
function Backblaze(name = env.B2_BUCKET || "", config = {}) {
  assertOptions("B2", config, ["id", "secret", "publicUrl"]);
  const { id, secret, publicUrl = env.B2_PUBLIC_URL || "" } = config;
  if (name !== "") assertName("B2 bucket name", name);
  const keys = resolveKeys(
    "B2",
    { id, secret },
    { id: "B2_APPLICATION_KEY_ID", secret: "B2_APPLICATION_KEY" }
  );
  const session = new B2Session(keys.id, keys.secret, name);
  const ctx = b2Context(session, publicOrigin("B2 publicUrl", publicUrl), keys);
  return new BackblazeInstance(ctx);
}

// src/memory/File.ts
var MemoryFile = class extends BaseFile {
  #entry() {
    const entry = this.ctx.files.get(this.path);
    if (!entry) {
      throw new BucketError(`Memory file not found: ${this.path}`, {
        provider: this.provider,
        code: "NOT_FOUND"
      });
    }
    return entry;
  }
  // Wraps the bytes (the slice, when one is set) as a Response so the shared
  // readers work unchanged, carrying the stored content type.
  async fetch() {
    const entry = this.#entry();
    const data = this.range ? entry.data.subarray(this.range.start, this.range.end) : entry.data;
    return new Response(data, {
      status: this.range ? 206 : 200,
      headers: entry.type ? { "content-type": entry.type } : {}
    });
  }
  async stat() {
    const entry = this.ctx.files.get(this.path);
    if (!entry) return null;
    return {
      size: entry.data.length,
      type: entry.type,
      modified: new Date(entry.modified),
      // Nothing is versioned here, so a deleted file is gone.
      version: null,
      metadata: { ...entry.metadata },
      ...entry.cache ? { cache: entry.cache } : {},
      ...entry.disposition ? { disposition: entry.disposition } : {}
    };
  }
  // The single place an entry is created, so every write path records the
  // same metadata: nothing a caller passes is dropped.
  async _put(data, options) {
    throwIfAborted(options.signal);
    this.ctx.files.set(this.path, {
      // A copy, since the caller can change its buffer later.
      data: new Uint8Array(data),
      modified: /* @__PURE__ */ new Date(),
      ...this.meta(options)
    });
  }
  async _copy(key, opts) {
    const entry = this.#entry();
    const info = await this.stat();
    const meta = this.at(key).meta(keepInfo(opts, info));
    this.ctx.files.set(key, {
      ...meta,
      // An unknown one stays unknown, whatever the new name is.
      type: opts.type == null ? entry.type : meta.type,
      data: Uint8Array.from(entry.data),
      modified: /* @__PURE__ */ new Date()
    });
  }
  same(other) {
    return this.path === other.path && this.ctx.files === other.ctx.files;
  }
  async _delete() {
    this.ctx.files.delete(this.path);
  }
  // Nothing to sign: there is no endpoint behind an in-memory bucket.
  async sign() {
    return null;
  }
};

// src/memory/index.ts
var MemoryInstance = class extends BaseBucket {
  type = "Memory";
  make(key) {
    return new MemoryFile(key, this.ctx);
  }
  async info(opts) {
    checkOptions(opts);
    const { name } = this.ctx;
    return { type: this.type, name, url: `memory://${name}` };
  }
  async page() {
    const keys = [...this.ctx.files.keys()];
    return { keys: keys.sort() };
  }
};
function Memory(name = "memory", config = {}) {
  if (typeof name !== "string" || !name)
    invalidConfig("Memory needs a bucket name.");
  assertOptions("Memory", config, ["publicUrl"]);
  const ctx = {
    provider: "Memory",
    prefix: "",
    publicUrl: publicOrigin(
      "Memory publicUrl",
      config.publicUrl ?? env.MEMORY_PUBLIC_URL
    ),
    // A folder shares this Map; a second Memory() call gets its own, which is
    // what makes instances isolated.
    files: /* @__PURE__ */ new Map(),
    name
  };
  return new MemoryInstance(ctx);
}

// src/index.ts
var index_default = { FS: FileSystem, S3, R2: CloudflareR2, GCS, Azure, B2: Backblaze, Memory };
export {
  Azure,
  Backblaze as B2,
  Backblaze,
  BucketError,
  CloudflareR2,
  FileSystem as FS,
  FileSystem,
  GCS,
  Memory,
  CloudflareR2 as R2,
  S3,
  index_default as default,
  mimes_default as mimes
};
