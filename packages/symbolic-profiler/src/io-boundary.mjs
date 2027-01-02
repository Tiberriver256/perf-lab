import fs from "node:fs";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import {
  BlockList as RealBlockList,
  isIP as realIsIP,
  isIPv4 as realIsIPv4,
  isIPv6 as realIsIPv6,
} from "node:net";

let cachedNodeSqlite = undefined;
function getRealNodeSqlite() {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    const req = createRequire(import.meta.url);
    cachedNodeSqlite = req("node:sqlite");
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}
import { fitPowerLaw } from "./scaling.mjs";

export const IO_PROMISE_META = Symbol.for("@perf-lab/symbolic-profiler/io-promise-meta");

const DEFAULT_CONFIG = {
  defaultRttMs: 15,
  defaultDiskMs: 2,
  defaultDbMs: 5,
};

function makeEmptyByKind() {
  return {
    fetch: { count: 0, totalLatencyMs: 0 },
    fs: { count: 0, totalLatencyMs: 0 },
    db: { count: 0, totalLatencyMs: 0 },
  };
}

/**
 * Create a lightweight Headers-compatible object for synthetic fetch responses.
 */
function makeSyntheticHeaders(init = {}) {
  const map = new Map();
  map.set("content-type", "application/json");
  for (const [k, v] of Object.entries(init)) {
    map.set(k.toLowerCase(), String(v));
  }
  return {
    get(name) {
      return map.get(String(name).toLowerCase()) ?? null;
    },
    has(name) {
      return map.has(String(name).toLowerCase());
    },
    set(name, value) {
      map.set(String(name).toLowerCase(), String(value));
    },
    forEach(cb) {
      for (const [k, v] of map.entries()) cb(v, k, this);
    },
    entries() {
      return map.entries();
    },
    keys() {
      return map.keys();
    },
    values() {
      return map.values();
    },
    [Symbol.iterator]() {
      return map.entries();
    },
  };
}

/**
 * Create a deterministic synthetic Response object for symbolic fetch().
 */
function makeSyntheticResponse(url, payload, options = {}) {
  const status = options.status ?? 200;
  const statusText = options.statusText ?? (status >= 200 && status < 300 ? "OK" : "Error");
  const ok = status >= 200 && status < 300;
  const headers = makeSyntheticHeaders(options.headers);
  const textBody =
    typeof payload === "string"
      ? payload
      : payload instanceof Uint8Array
        ? new TextDecoder().decode(payload)
        : JSON.stringify(payload ?? { ok: true, url: String(url) });
  const jsonPayload =
    typeof payload === "string"
      ? (() => {
          try {
            return JSON.parse(payload);
          } catch {
            return { ok, text: payload, url: String(url) };
          }
        })()
      : (payload ?? { ok: true, url: String(url) });
  const rawBytes = payload instanceof Uint8Array ? payload : new TextEncoder().encode(textBody);

  const response = {
    ok,
    status,
    statusText,
    url: String(url),
    redirected: false,
    type: "basic",
    bodyUsed: false,
    headers,
    async json() {
      response.bodyUsed = true;
      return structuredClone(jsonPayload);
    },
    async text() {
      response.bodyUsed = true;
      return textBody;
    },
    async arrayBuffer() {
      response.bodyUsed = true;
      return rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength);
    },
    async bytes() {
      response.bodyUsed = true;
      return new Uint8Array(rawBytes);
    },
    clone() {
      return makeSyntheticResponse(url, payload, options);
    },
    body: {
      locked: false,
      async cancel() {
        return undefined;
      },
      getReader() {
        let done = false;
        return {
          async read() {
            if (done) return { done: true, value: undefined };
            done = true;
            return { done: false, value: new Uint8Array(rawBytes) };
          },
          async cancel() {
            done = true;
          },
          releaseLock() {},
        };
      },
    },
  };
  return response;
}

/**
 * Create a deterministic synthetic fs.Stats-like object.
 */
function makeSyntheticStat(entry = {}) {
  const isDir = Boolean(entry.isDirectory);
  const size = typeof entry.size === "number" ? entry.size : isDir ? 4096 : 1024;
  const mtimeMs = entry.mtimeMs ?? 1700000000000;
  return {
    size,
    uid: entry.uid ?? (typeof process.getuid === "function" ? process.getuid() : 1000),
    gid: entry.gid ?? (typeof process.getgid === "function" ? process.getgid() : 1000),
    mtimeMs,
    atimeMs: mtimeMs,
    ctimeMs: mtimeMs,
    birthtimeMs: mtimeMs,
    mtime: new Date(mtimeMs),
    atime: new Date(mtimeMs),
    ctime: new Date(mtimeMs),
    birthtime: new Date(mtimeMs),
    mode: isDir ? 0o40700 : 0o100600,
    isFile: () => !isDir,
    isDirectory: () => isDir,
    isSymbolicLink: () => Boolean(entry.isSymbolicLink),
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  };
}

/**
 * Heuristic check for whether a source file uses async/await or common I/O APIs.
 */
export function detectAsyncOrIoSource(sourceText) {
  if (typeof sourceText !== "string") return false;
  return /\b(?:async\s+function|async\s*\(|async\s+[A-Za-z_$][\w$]*\s*=>|\bawait\b|Promise\.all|fetch\s*\(|node:fs|fs\/promises|DbConnection|DbQueryConnection|Drizzle|BetterSQLite)\b|\.(?:select|insert|update|delete|transaction)\s*\(/.test(
    sourceText,
  );
}

/**
 * Create a deterministic, zero-network, zero-disk symbolic I/O boundary.
 *
 * Tracks every `fetch`, `fs` / `fs/promises`, and DB/D1/R2/RPC Proxy call with
 * configurable simulated latencies (`defaultRttMs`, `defaultDiskMs`, `defaultDbMs`)
 * and integrates with `__SYM__`'s logical critical-path clock to distinguish
 * O(N) serial await waterfalls from O(1) concurrent `Promise.all` batches.
 */
export function createIoBoundary(options = {}) {
  const config = {
    defaultRttMs: options.defaultRttMs ?? DEFAULT_CONFIG.defaultRttMs,
    defaultDiskMs: options.defaultDiskMs ?? DEFAULT_CONFIG.defaultDiskMs,
    defaultDbMs: options.defaultDbMs ?? DEFAULT_CONFIG.defaultDbMs,
  };
  const fetchHandler = options.fetchHandler ?? null;
  const fsFixtures = options.fsFixtures ?? null;
  const dbFixtures = options.dbFixtures ?? null;

  let nextOpId = 1;
  let ops = [];
  let byKind = makeEmptyByKind();
  let clockBridge = options.clockBridge ?? null;
  const abortControllers = new Set();

  function trackAbortController(ac) {
    if (ac && typeof ac.abort === "function") {
      abortControllers.add(ac);
    }
    return ac;
  }

  function abortAll() {
    for (const ac of abortControllers) {
      try {
        if (!ac.signal?.aborted) ac.abort();
      } catch {
        // Ignore listener errors during teardown.
      }
    }
    abortControllers.clear();
  }

  function reset() {
    abortAll();
    nextOpId = 1;
    ops = [];
    byKind = makeEmptyByKind();
  }

  function attachClockBridge(bridge) {
    clockBridge = bridge;
  }

  function recordOp(kind, op, target, latencyMs) {
    // Enforce circuit breaker only during instrumented symbolic execution (where reset() runs per invocation),
    // never during uninstrumented multi-iteration V8 calibration loops.
    if (clockBridge && ops.length >= 2500) {
      throw new Error("SYM_LOOP_LIMIT: exceeded 2500 symbolic I/O operations");
    }
    const id = nextOpId++;
    const current = clockBridge?.getCurrentClock?.() ?? { clockMs: 0, serialDepth: 0 };
    const startMs = current.clockMs;
    const finishMs = startMs + latencyMs;
    const serialDepth = current.serialDepth + 1;
    const entry = {
      id,
      kind,
      op,
      target: String(target ?? ""),
      latencyMs,
      startMs,
      finishMs,
      serialDepth,
    };
    ops.push(entry);
    if (!byKind[kind]) {
      byKind[kind] = { count: 0, totalLatencyMs: 0 };
    }
    byKind[kind].count += 1;
    byKind[kind].totalLatencyMs += latencyMs;
    clockBridge?.onIoOp?.(entry);
    return entry;
  }

  function makeTrackedIoPromise(entry, valueOrFn) {
    const p = Promise.resolve().then(() =>
      typeof valueOrFn === "function" ? valueOrFn() : valueOrFn,
    );
    const meta = {
      clockMs: entry.finishMs,
      serialDepth: entry.serialDepth,
      hasIo: true,
      opId: entry.id,
      kind: entry.kind,
      latencyMs: entry.latencyMs,
    };
    p[IO_PROMISE_META] = meta;
    clockBridge?.tagPromise?.(p, meta);
    return p;
  }

  // -------------------------------------------------------------------------
  // 1. Symbolic fetch()
  // -------------------------------------------------------------------------
  function symbolicFetch(input, init = {}) {
    const url =
      typeof input === "string"
        ? input
        : input && typeof input === "object" && "url" in input
          ? String(input.url)
          : String(input);
    const method = (init?.method ?? "GET").toUpperCase();

    let latencyMs = config.defaultRttMs;
    let payload = { ok: true, id: `res_${nextOpId}`, url, method, items: [] };
    let respOpts = { status: 200 };

    if (fetchHandler) {
      const custom = fetchHandler(url, init);
      if (custom && typeof custom === "object") {
        if (typeof custom.rttMs === "number") latencyMs = custom.rttMs;
        if ("body" in custom) payload = custom.body;
        if (typeof custom.status === "number") respOpts.status = custom.status;
        if (custom.headers) respOpts.headers = custom.headers;
      }
    }

    const entry = recordOp("fetch", `fetch:${method}`, url, latencyMs);
    return makeTrackedIoPromise(entry, () => makeSyntheticResponse(url, payload, respOpts));
  }

  // -------------------------------------------------------------------------
  // 2. Symbolic fs / node:fs / node:fs/promises
  // -------------------------------------------------------------------------
  function lookupFsFixture(filePath) {
    if (!fsFixtures) return undefined;
    const key = String(filePath);
    if (typeof fsFixtures === "function") return fsFixtures(key);
    if (fsFixtures instanceof Map) return fsFixtures.get(key);
    if (Object.prototype.hasOwnProperty.call(fsFixtures, key)) return fsFixtures[key];
    return undefined;
  }

  function defaultReadFileContent(filePath, enc) {
    const fixture = lookupFsFixture(filePath);
    if (fixture !== undefined) {
      if (typeof fixture === "string") {
        return enc ? fixture : Buffer.from(fixture, "utf8");
      }
      if (Buffer.isBuffer(fixture) || fixture instanceof Uint8Array) {
        return enc
          ? Buffer.from(fixture).toString(typeof enc === "string" ? enc : "utf8")
          : Buffer.from(fixture);
      }
      if (fixture && typeof fixture === "object" && "content" in fixture) {
        const c = String(fixture.content);
        return enc ? c : Buffer.from(c, "utf8");
      }
    }
    const pathStr = String(filePath);
    const str = /(?:^|[\\/])package\.json$/.test(pathStr)
      ? '{"name":"synthetic-pkg","version":"1.0.0"}'
      : pathStr.endsWith(".json")
        ? "{}"
        : `synthetic:${filePath}`;
    return enc ? str : Buffer.from(str, "utf8");
  }

  function defaultReaddirContent(dirPath, opts) {
    const fixture = lookupFsFixture(dirPath);
    const names = Array.isArray(fixture)
      ? fixture
      : fixture && typeof fixture === "object" && Array.isArray(fixture.entries)
        ? fixture.entries
        : ["entry_0.txt", "entry_1.txt"];
    if (opts && typeof opts === "object" && opts.withFileTypes) {
      return names.map((item) => {
        const name = typeof item === "string" ? item : item.name;
        const isDir = typeof item === "object" ? Boolean(item.isDirectory) : false;
        return {
          name,
          isFile: () => !isDir,
          isDirectory: () => isDir,
          isSymbolicLink: () => false,
        };
      });
    }
    return names.map((item) => (typeof item === "string" ? item : item.name));
  }

  const fsPromises = {
    readFile(filePath, opts) {
      const enc = typeof opts === "string" ? opts : opts?.encoding;
      const entry = recordOp("fs", "fs.readFile", filePath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, () => defaultReadFileContent(filePath, enc));
    },
    stat(filePath) {
      const fixture = lookupFsFixture(filePath);
      const entry = recordOp("fs", "fs.stat", filePath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, () =>
        makeSyntheticStat(fixture && typeof fixture === "object" ? fixture : {}),
      );
    },
    lstat(filePath) {
      const fixture = lookupFsFixture(filePath);
      const entry = recordOp("fs", "fs.lstat", filePath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, () =>
        makeSyntheticStat(fixture && typeof fixture === "object" ? fixture : {}),
      );
    },
    readdir(dirPath, opts) {
      const entry = recordOp("fs", "fs.readdir", dirPath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, () => defaultReaddirContent(dirPath, opts));
    },
    access(filePath) {
      const entry = recordOp("fs", "fs.access", filePath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, undefined);
    },
    realpath(filePath) {
      const entry = recordOp("fs", "fs.realpath", filePath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, String(filePath));
    },
    readlink(filePath) {
      const entry = recordOp("fs", "fs.readlink", filePath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, String(filePath));
    },
    utimes(filePath) {
      const entry = recordOp("fs", "fs.utimes", filePath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, undefined);
    },
    writeFile(filePath) {
      const entry = recordOp("fs", "fs.writeFile", filePath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, undefined);
    },
    mkdir(dirPath) {
      const entry = recordOp("fs", "fs.mkdir", dirPath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, undefined);
    },
    rm(targetPath) {
      const entry = recordOp("fs", "fs.rm", targetPath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, undefined);
    },
    mkdtemp(prefix) {
      const entry = recordOp("fs", "fs.mkdtemp", prefix, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, `${String(prefix ?? "/tmp/sym-")}000000`);
    },
    unlink(targetPath) {
      const entry = recordOp("fs", "fs.unlink", targetPath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, undefined);
    },
    rename(oldPath) {
      const entry = recordOp("fs", "fs.rename", oldPath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, undefined);
    },
    copyFile(src) {
      const entry = recordOp("fs", "fs.copyFile", src, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, undefined);
    },
    chmod(filePath) {
      const entry = recordOp("fs", "fs.chmod", filePath, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, undefined);
    },
    cp(src) {
      const entry = recordOp("fs", "fs.cp", src, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, undefined);
    },
    open(filePath) {
      const entry = recordOp("fs", "fs.open", filePath, config.defaultDiskMs);
      const handle = {
        // Never return fd 3: in forked profile-worker processes, fd 3 is Node's IPC channel!
        fd: 999,
        read: async (buf, offset = 0, length = 0) => ({
          bytesRead: Math.min(length, 64),
          buffer: buf,
        }),
        write: async (buf) => ({
          bytesWritten: typeof buf === "string" ? buf.length : (buf?.byteLength ?? 0),
          buffer: buf,
        }),
        readFile: async (opts) =>
          defaultReadFileContent(filePath, typeof opts === "string" ? opts : opts?.encoding),
        writeFile: async () => undefined,
        stat: async () => makeSyntheticStat({}),
        sync: async () => undefined,
        close: async () => undefined,
      };
      return makeTrackedIoPromise(entry, handle);
    },
    symlink(target, linkPath) {
      const entry = recordOp("fs", "fs.symlink", linkPath ?? target, config.defaultDiskMs);
      return makeTrackedIoPromise(entry, undefined);
    },
  };

  function invokeFsCallback(args, fn) {
    const cb = typeof args[args.length - 1] === "function" ? args[args.length - 1] : null;
    try {
      const val = fn();
      if (cb) queueMicrotask(() => cb(null, val));
    } catch (err) {
      if (cb) queueMicrotask(() => cb(err));
    }
  }

  const fsSync = {
    promises: fsPromises,
    constants: fs.constants,
    readFileSync(filePath, opts) {
      const enc = typeof opts === "string" ? opts : opts?.encoding;
      recordOp("fs", "fs.readFileSync", filePath, config.defaultDiskMs);
      return defaultReadFileContent(filePath, enc);
    },
    readFile(filePath, optsOrCb, maybeCb) {
      const opts = typeof optsOrCb === "function" ? undefined : optsOrCb;
      const enc = typeof opts === "string" ? opts : opts?.encoding;
      invokeFsCallback([optsOrCb, maybeCb], () => {
        recordOp("fs", "fs.readFile", filePath, config.defaultDiskMs);
        return defaultReadFileContent(filePath, enc);
      });
    },
    statSync(filePath) {
      const fixture = lookupFsFixture(filePath);
      recordOp("fs", "fs.statSync", filePath, config.defaultDiskMs);
      return makeSyntheticStat(fixture && typeof fixture === "object" ? fixture : {});
    },
    stat(filePath, ...rest) {
      invokeFsCallback(rest, () => {
        const fixture = lookupFsFixture(filePath);
        recordOp("fs", "fs.stat", filePath, config.defaultDiskMs);
        return makeSyntheticStat(fixture && typeof fixture === "object" ? fixture : {});
      });
    },
    lstatSync(filePath) {
      const fixture = lookupFsFixture(filePath);
      recordOp("fs", "fs.lstatSync", filePath, config.defaultDiskMs);
      return makeSyntheticStat(fixture && typeof fixture === "object" ? fixture : {});
    },
    lstat(filePath, ...rest) {
      invokeFsCallback(rest, () => {
        const fixture = lookupFsFixture(filePath);
        recordOp("fs", "fs.lstat", filePath, config.defaultDiskMs);
        return makeSyntheticStat(fixture && typeof fixture === "object" ? fixture : {});
      });
    },
    readdirSync(dirPath, opts) {
      recordOp("fs", "fs.readdirSync", dirPath, config.defaultDiskMs);
      return defaultReaddirContent(dirPath, opts);
    },
    readdir(dirPath, optsOrCb, maybeCb) {
      const opts = typeof optsOrCb === "function" ? undefined : optsOrCb;
      invokeFsCallback([optsOrCb, maybeCb], () => {
        recordOp("fs", "fs.readdir", dirPath, config.defaultDiskMs);
        return defaultReaddirContent(dirPath, opts);
      });
    },
    existsSync(filePath) {
      recordOp("fs", "fs.existsSync", filePath, config.defaultDiskMs);
      const fixture = lookupFsFixture(filePath);
      if (fixture !== undefined) return Boolean(fixture);
      if (/(?:^|[\\/])[^\\/]+\.config\.[cm]?[jt]s$/.test(String(filePath))) {
        return false;
      }
      return true;
    },
    accessSync(filePath) {
      recordOp("fs", "fs.accessSync", filePath, config.defaultDiskMs);
    },
    access(filePath, ...rest) {
      invokeFsCallback(rest, () => {
        recordOp("fs", "fs.access", filePath, config.defaultDiskMs);
        return undefined;
      });
    },
    realpathSync(filePath) {
      recordOp("fs", "fs.realpathSync", filePath, config.defaultDiskMs);
      return String(filePath);
    },
    readlinkSync(filePath) {
      recordOp("fs", "fs.readlinkSync", filePath, config.defaultDiskMs);
      return String(filePath);
    },
    readlink(filePath, ...rest) {
      const cb = typeof rest[rest.length - 1] === "function" ? rest[rest.length - 1] : null;
      recordOp("fs", "fs.readlink", filePath, config.defaultDiskMs);
      if (cb) queueMicrotask(() => cb(null, String(filePath)));
    },
    realpath(filePath, ...rest) {
      invokeFsCallback(rest, () => {
        recordOp("fs", "fs.realpath", filePath, config.defaultDiskMs);
        return String(filePath);
      });
    },
    mkdtempSync(prefix) {
      recordOp("fs", "fs.mkdtempSync", prefix, config.defaultDiskMs);
      return `${String(prefix ?? "/tmp/sym-")}000000`;
    },
    mkdtemp(prefix, ...rest) {
      invokeFsCallback(rest, () => {
        recordOp("fs", "fs.mkdtemp", prefix, config.defaultDiskMs);
        return `${String(prefix ?? "/tmp/sym-")}000000`;
      });
    },
    mkdirSync(dirPath) {
      recordOp("fs", "fs.mkdirSync", dirPath, config.defaultDiskMs);
      return undefined;
    },
    mkdir(dirPath, ...rest) {
      invokeFsCallback(rest, () => {
        recordOp("fs", "fs.mkdir", dirPath, config.defaultDiskMs);
        return undefined;
      });
    },
    writeFileSync(filePath) {
      recordOp("fs", "fs.writeFileSync", filePath, config.defaultDiskMs);
    },
    openSync(filePath) {
      recordOp("fs", "fs.openSync", filePath, config.defaultDiskMs);
      return 3;
    },
    closeSync() {
      return undefined;
    },
    readSync(_fd, buffer, offset = 0, length = 0) {
      recordOp("fs", "fs.readSync", "fd", config.defaultDiskMs);
      if (buffer && typeof buffer.fill === "function" && length > 0) {
        const n = Math.min(length, 64);
        buffer.fill(0x20, offset, offset + n);
        return n;
      }
      return 0;
    },
    writeSync(_fd, buffer) {
      recordOp("fs", "fs.writeSync", "fd", config.defaultDiskMs);
      return typeof buffer === "string" ? buffer.length : (buffer?.byteLength ?? 0);
    },
    fstatSync() {
      recordOp("fs", "fs.fstatSync", "fd", config.defaultDiskMs);
      return makeSyntheticStat({});
    },
    cpSync(src) {
      recordOp("fs", "fs.cpSync", src, config.defaultDiskMs);
    },
    symlinkSync(target, linkPath) {
      recordOp("fs", "fs.symlinkSync", linkPath ?? target, config.defaultDiskMs);
    },
    chmodSync() {},
    fchmodSync() {},
    chownSync() {},
    fchownSync() {},
    fsyncSync() {},
    fdatasyncSync() {},
    truncateSync() {},
    ftruncateSync() {},
    utimesSync() {},
    watch() {
      return {
        close() {},
        ref() {
          return this;
        },
        unref() {
          return this;
        },
        on() {
          return this;
        },
        once() {
          return this;
        },
        off() {
          return this;
        },
        async *[Symbol.asyncIterator]() {},
      };
    },
    createReadStream(filePath) {
      recordOp("fs", "fs.createReadStream", filePath, config.defaultDiskMs);
      const content = defaultReadFileContent(filePath, "utf8");
      return {
        on(ev, fn) {
          if (ev === "data") queueMicrotask(() => fn(content));
          if (ev === "end" || ev === "close") queueMicrotask(() => fn());
          return this;
        },
        once(ev, fn) {
          return this.on(ev, fn);
        },
        off() {
          return this;
        },
        destroy() {
          return this;
        },
        close() {},
        pipe(dest) {
          return dest;
        },
        async *[Symbol.asyncIterator]() {
          yield content;
        },
      };
    },
    createWriteStream(filePath) {
      recordOp("fs", "fs.createWriteStream", filePath, config.defaultDiskMs);
      const listeners = new Map();
      return {
        write(_chunk, _enc, cb) {
          if (typeof _enc === "function") queueMicrotask(() => _enc(null));
          else if (typeof cb === "function") queueMicrotask(() => cb(null));
          return true;
        },
        end(cb) {
          if (typeof cb === "function") queueMicrotask(() => cb());
          for (const fn of listeners.get("finish") ?? []) queueMicrotask(() => fn());
          for (const fn of listeners.get("close") ?? []) queueMicrotask(() => fn());
          return this;
        },
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
          return this;
        },
        once(ev, fn) {
          return this.on(ev, fn);
        },
        off() {
          return this;
        },
        destroy() {
          return this;
        },
        close(cb) {
          if (typeof cb === "function") queueMicrotask(() => cb());
        },
      };
    },
    writeFile(filePath, ...rest) {
      invokeFsCallback(rest, () => {
        recordOp("fs", "fs.writeFile", filePath, config.defaultDiskMs);
        return undefined;
      });
    },
    rmSync(targetPath) {
      recordOp("fs", "fs.rmSync", targetPath, config.defaultDiskMs);
    },
    rm(targetPath, ...rest) {
      invokeFsCallback(rest, () => {
        recordOp("fs", "fs.rm", targetPath, config.defaultDiskMs);
        return undefined;
      });
    },
    unlinkSync(filePath) {
      recordOp("fs", "fs.unlinkSync", filePath, config.defaultDiskMs);
    },
    unlink(filePath, ...rest) {
      invokeFsCallback(rest, () => {
        recordOp("fs", "fs.unlink", filePath, config.defaultDiskMs);
        return undefined;
      });
    },
    renameSync(oldPath) {
      recordOp("fs", "fs.renameSync", oldPath, config.defaultDiskMs);
    },
    rename(oldPath, ...rest) {
      invokeFsCallback(rest, () => {
        recordOp("fs", "fs.rename", oldPath, config.defaultDiskMs);
        return undefined;
      });
    },
    copyFileSync(src) {
      recordOp("fs", "fs.copyFileSync", src, config.defaultDiskMs);
    },
    copyFile(src, ...rest) {
      invokeFsCallback(rest, () => {
        recordOp("fs", "fs.copyFile", src, config.defaultDiskMs);
        return undefined;
      });
    },
  };

  // -------------------------------------------------------------------------
  // 3. Generic Async DB / D1 / R2 / SQLite / RPC Proxy Client Stub
  // -------------------------------------------------------------------------
  function synthesizeDbResult(clientName, method, args) {
    if (typeof dbFixtures === "function") {
      const custom = dbFixtures(clientName, method, args);
      if (custom !== undefined) return custom;
    } else if (dbFixtures && typeof dbFixtures === "object") {
      const key = `${clientName}.${method}`;
      if (key in dbFixtures) {
        const val = dbFixtures[key];
        return typeof val === "function" ? val(...args) : val;
      }
      if (method in dbFixtures) {
        const val = dbFixtures[method];
        return typeof val === "function" ? val(...args) : val;
      }
    }

    const m = String(method);
    if (m === "all") {
      return {
        results: [{ id: "row_0", value: "synthetic" }],
        success: true,
        meta: { duration: 1 },
      };
    }
    if (m === "first") {
      return { id: "row_0", value: "synthetic" };
    }
    if (m === "run") {
      return { success: true, meta: { changes: 1, duration: 1 } };
    }
    if (m === "raw") {
      return [["row_0", "synthetic"]];
    }
    if (m === "batch") {
      const stmts = Array.isArray(args[0]) ? args[0] : [];
      return stmts.map(() => ({ results: [{ id: "row_0" }], success: true }));
    }
    if (m === "query" || m === "execute") {
      return { rows: [{ id: "row_0", value: "synthetic" }], rowCount: 1 };
    }
    if (m === "list") {
      return { objects: [{ key: "obj_0", size: 128 }], truncated: false };
    }
    if (m === "head") {
      return { key: String(args[0] ?? "obj_0"), size: 128, httpEtag: '"sym-etag"' };
    }
    if (m === "get") {
      const key = String(args[0] ?? "obj_0");
      const bytes = new TextEncoder().encode(`{"key":"${key}"}`);
      return {
        key,
        size: bytes.byteLength,
        httpEtag: '"sym-etag"',
        httpMetadata: { contentType: "application/json" },
        async text() {
          return `{"key":"${key}"}`;
        },
        async json() {
          return { key };
        },
        async arrayBuffer() {
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
        body: {
          async cancel() {
            return undefined;
          },
        },
      };
    }
    if (m === "put" || m === "delete" || m === "del" || m === "remove") {
      return { ok: true, key: String(args[0] ?? "obj_0") };
    }
    return { ok: true, id: String(args[0] ?? "row_0") };
  }

  function createStatementProxy(clientName, sql, boundArgs = [], latencyOverride = null) {
    return new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === Symbol.toPrimitive) {
            return (hint) => (hint === "number" ? 0 : "");
          }
          if (prop === Symbol.iterator) {
            return function* () {
              yield makeSyntheticRow(0);
              yield makeSyntheticRow(1);
            };
          }
          if (prop === Symbol.asyncIterator) {
            return async function* () {
              yield makeSyntheticRow(0);
              yield makeSyntheticRow(1);
            };
          }
          if (prop === "then" || prop === Symbol.toStringTag || typeof prop === "symbol") {
            return undefined;
          }
          const method = String(prop);
          if (method === "toString") return () => "";
          if (method === "valueOf") return () => 0;
          if (method === "bind") {
            return (...moreArgs) =>
              createStatementProxy(clientName, sql, [...boundArgs, ...moreArgs], latencyOverride);
          }
          return (...args) => {
            const lat = latencyOverride ?? config.defaultDbMs;
            const entry = recordOp("db", `${clientName}.${method}`, sql || method, lat);
            return makeTrackedIoPromise(entry, () =>
              synthesizeDbResult(clientName, method, args.length > 0 ? args : boundArgs),
            );
          };
        },
      },
    );
  }

  const SUB_CLIENT_METHOD_RE =
    /(?:Api|API|Client|Service|Session|Connection|Pool|Store|Repo|Repository|Bucket|Table|Collection|Channel|Manager|Namespace|Endpoint)$/;
  const COLLECTION_METHOD_RE =
    /^(?:list|search|findMany|findAll|scan|rows|entries|values|iterate|stream|getAll|fetchAll|queryAll)|^(?:get|fetch|query|find|load|read|select)[A-Z][A-Za-z0-9]*s$/;
  const SINGLE_READ_METHOD_RE = /^(?:get|fetch|query|find|load|read|describe|lookup|resolve)/i;
  const EXACT_DB_METHODS = new Set([
    "all",
    "first",
    "run",
    "raw",
    "batch",
    "query",
    "execute",
    "list",
    "head",
    "get",
    "put",
    "delete",
    "del",
    "remove",
  ]);

  function synthesizeRecursiveSdkResult(clientName, method, args, proxyOpts, depth) {
    if (typeof dbFixtures === "function") {
      const custom = dbFixtures(clientName, method, args);
      if (custom !== undefined) return custom;
    } else if (dbFixtures && typeof dbFixtures === "object") {
      const key = `${clientName}.${method}`;
      if (key in dbFixtures) {
        const val = dbFixtures[key];
        return typeof val === "function" ? val(...args) : val;
      }
      if (method in dbFixtures) {
        const val = dbFixtures[method];
        return typeof val === "function" ? val(...args) : val;
      }
    }

    const m = String(method);
    if (EXACT_DB_METHODS.has(m)) {
      return synthesizeDbResult(clientName, m, args);
    }
    const maxDepth = proxyOpts.maxDepth ?? 4;
    if (SUB_CLIENT_METHOD_RE.test(m) && depth < maxDepth) {
      return createClientProxy(`${clientName}.${m}`, {
        ...proxyOpts,
        recursive: true,
        _depth: depth + 1,
      });
    }
    if (COLLECTION_METHOD_RE.test(m)) {
      return [
        { id: 1, key: "item_1", name: "item_1", value: "sym_1" },
        { id: 2, key: "item_2", name: "item_2", value: "sym_2" },
      ];
    }
    if (SINGLE_READ_METHOD_RE.test(m)) {
      return {
        ok: true,
        id: 1,
        key: "item_1",
        name: "item_1",
        value: "sym_1",
        items: [{ id: 1, key: "item_1", name: "item_1", value: "sym_1" }],
        body: {
          locked: false,
          async cancel() {
            return undefined;
          },
          getReader() {
            let done = false;
            return {
              async read() {
                if (done) return { done: true, value: undefined };
                done = true;
                return { done: false, value: new Uint8Array(0) };
              },
              async cancel() {
                done = true;
              },
              releaseLock() {},
            };
          },
        },
      };
    }
    return synthesizeDbResult(clientName, m, args);
  }

  function createClientProxy(clientName = "db", proxyOpts = {}) {
    const latencyOverride = proxyOpts.latencyMs ?? null;
    const overrides = proxyOpts.methods ?? {};
    const syncOverrides = proxyOpts.syncMethods ?? {};
    const disabledMethods = new Set(proxyOpts.disabledMethods ?? []);
    const recursive = Boolean(proxyOpts.recursive);
    const depth = proxyOpts._depth ?? 0;
    const maxDepth = proxyOpts.maxDepth ?? 4;
    let syncIterCalls = 0;
    let syncIterLastTs = 0;
    const subClientCache = new Map();
    const chainedSubClientCache = new Map();

    const listeners = new Map();
    const emit = (event, ...args) => {
      const list = listeners.get(event);
      if (!list) return false;
      for (const entry of Array.from(list)) {
        if (entry.once) list.delete(entry);
        entry.fn(...args);
      }
      return true;
    };

    const proxy = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === Symbol.toPrimitive) {
            return (hint) => (hint === "number" ? 0 : "");
          }
          if (prop === "on" || prop === "addListener") {
            return (event, fn) => {
              if (!listeners.has(event)) listeners.set(event, new Set());
              listeners.get(event).add({ fn, once: false });
              return proxy;
            };
          }
          if (prop === "once") {
            return (event, fn) => {
              if (!listeners.has(event)) listeners.set(event, new Set());
              listeners.get(event).add({ fn, once: true });
              return proxy;
            };
          }
          if (prop === "off" || prop === "removeListener") {
            return (event, fn) => {
              const list = listeners.get(event);
              if (list) {
                for (const entry of list) {
                  if (entry.fn === fn) list.delete(entry);
                }
              }
              return proxy;
            };
          }
          if (prop === "emit") {
            return emit;
          }
          if (prop === "listen") {
            return (...args) => {
              const cb = typeof args[args.length - 1] === "function" ? args[args.length - 1] : null;
              queueMicrotask(() => {
                emit("listening");
                if (cb) cb();
              });
              return proxy;
            };
          }
          if (prop === Symbol.iterator) {
            return function* () {
              yield makeSyntheticRow(0);
              yield makeSyntheticRow(1);
            };
          }
          if (prop === Symbol.asyncIterator) {
            return async function* () {
              yield makeSyntheticRow(0);
              yield makeSyntheticRow(1);
            };
          }
          if (prop === "then" || prop === Symbol.toStringTag || typeof prop === "symbol") {
            return undefined;
          }
          const method = String(prop);
          if (method === "toString") return () => "";
          if (method === "valueOf") return () => 0;
          if (disabledMethods.has(method)) {
            return undefined;
          }
          if (method === "prepare") {
            return (sql = "") => createStatementProxy(clientName, String(sql), [], latencyOverride);
          }
          if (Object.prototype.hasOwnProperty.call(syncOverrides, method)) {
            const handler = syncOverrides[method];
            return typeof handler === "function" ? (...args) => handler(...args) : handler;
          }
          if (Object.prototype.hasOwnProperty.call(overrides, method)) {
            const handler = overrides[method];
            if (typeof handler !== "function") return handler;
            return (...args) => {
              const lat = latencyOverride ?? config.defaultDbMs;
              const entry = recordOp("db", `${clientName}.${method}`, args[0] ?? method, lat);
              return makeTrackedIoPromise(entry, () => handler(...args));
            };
          }
          if (
            method === "parent" ||
            method === "parentNode" ||
            method === "parentElement" ||
            method === "offsetParent" ||
            method === "nextSibling" ||
            method === "previousSibling" ||
            method === "cause"
          ) {
            return undefined;
          }
          if (recursive && /(?:Url|URL|Href|Uri|URI|Endpoint)$/.test(method)) {
            return "https://example.com/sym-org";
          }
          const cachedSub = subClientCache.get(method);
          if (cachedSub) return cachedSub;
          const invokeMethod = (...args) => {
            const lat = latencyOverride ?? config.defaultDbMs;
            const entry = recordOp("db", `${clientName}.${method}`, args[0] ?? method, lat);
            const promise = makeTrackedIoPromise(entry, () =>
              recursive
                ? synthesizeRecursiveSdkResult(clientName, method, args, proxyOpts, depth)
                : synthesizeDbResult(clientName, method, args),
            );
            // Support `await client.rows(...)`, `for await (const row of client.rows(...))`,
            // `for (const row of client.rows(...))`, and synchronous sub-chaining (`client.index("k").get(x).values()`).
            promise[Symbol.asyncIterator] = async function* () {
              const resolved = await promise;
              if (Array.isArray(resolved)) {
                for (const item of resolved) yield item;
              } else if (resolved && typeof resolved[Symbol.asyncIterator] === "function") {
                for await (const item of resolved) yield item;
              } else if (resolved && typeof resolved[Symbol.iterator] === "function") {
                for (const item of resolved) yield item;
              } else if (resolved && Array.isArray(resolved.rows)) {
                for (const item of resolved.rows) yield item;
              } else if (resolved && Array.isArray(resolved.items)) {
                for (const item of resolved.items) yield item;
              }
            };
            promise[Symbol.iterator] = function* () {
              const now = Date.now();
              if (now - syncIterLastTs > 2) syncIterCalls = 0;
              syncIterLastTs = now;
              if (++syncIterCalls > 12) return;
              if (
                COLLECTION_METHOD_RE.test(method) ||
                method === "values" ||
                method === "keys" ||
                method === "entries"
              ) {
                yield makeSyntheticRow(0);
                yield makeSyntheticRow(1);
              }
            };
            if (!recursive || depth >= maxDepth) {
              return promise;
            }
            return new Proxy(promise, {
              get(target, prop) {
                if (prop === "then" || prop === "catch" || prop === "finally") {
                  return target[prop].bind(target);
                }
                if (prop === Symbol.asyncIterator || prop === Symbol.iterator) {
                  return target[prop];
                }
                if (prop === Symbol.toPrimitive) {
                  return (hint) => (hint === "number" ? 0 : "");
                }
                if (prop === Symbol.toStringTag || typeof prop === "symbol") {
                  return Reflect.get(target, prop);
                }
                if (prop in target) {
                  const val = Reflect.get(target, prop);
                  return typeof val === "function" ? val.bind(target) : val;
                }
                let chainedSubClient = chainedSubClientCache.get(method);
                if (!chainedSubClient) {
                  chainedSubClient = createClientProxy(`${clientName}.${method}()`, {
                    ...proxyOpts,
                    recursive: true,
                    _depth: depth + 1,
                  });
                  chainedSubClientCache.set(method, chainedSubClient);
                }
                return chainedSubClient[prop];
              },
            });
          };
          if (!recursive || depth >= maxDepth) {
            subClientCache.set(method, invokeMethod);
            return invokeMethod;
          }
          // Support namespace-chained SDKs such as `octokit.rest.issues.list(...)` and `prisma.user.findMany(...)`.
          // Cache per method name so repeated sync property reads (e.g. `Set.add(store.get(id).parentId)`)
          // yield a stable identity instead of minting unbounded distinct proxies in a loop.
          const subClient = createClientProxy(`${clientName}.${method}`, {
            ...proxyOpts,
            recursive: true,
            _depth: depth + 1,
          });
          const callableSub = new Proxy(invokeMethod, {
            get(fnTarget, subProp) {
              if (subProp === Symbol.toPrimitive) {
                return (hint) => (hint === "number" ? 0 : "");
              }
              if (subProp === "toString") return () => "";
              if (subProp === "valueOf") return () => 0;
              if (
                subProp === "then" ||
                typeof subProp === "symbol" ||
                subProp in Function.prototype ||
                subProp === "length" ||
                subProp === "name"
              ) {
                return Reflect.get(fnTarget, subProp);
              }
              return subClient[subProp];
            },
          });
          subClientCache.set(method, callableSub);
          return callableSub;
        },
      },
    );
    return proxy;
  }

  const FLUENT_CHAIN_METHODS = new Set([
    "select",
    "selectDistinct",
    "from",
    "where",
    "innerJoin",
    "leftJoin",
    "rightJoin",
    "fullJoin",
    "crossJoin",
    "orderBy",
    "groupBy",
    "having",
    "limit",
    "offset",
    "insert",
    "values",
    "update",
    "set",
    "delete",
    "returning",
    "onConflictDoNothing",
    "onConflictDoUpdate",
    "prepare",
    "bind",
    "as",
    "with",
    "$with",
    "query",
    "for",
  ]);

  function makeSyntheticRow(index = 0) {
    const id = `row_${index}`;
    return {
      id,
      key: id,
      name: id,
      title: id,
      value: "synthetic",
      status: "active",
      count: 1,
      changes: 1,
      seq: index + 1,
      createdAt: 1700000000000 + index * 1000,
      updatedAt: 1700000000000 + index * 1000,
    };
  }

  function createFluentDbProxy(clientName = "db", proxyOpts = {}) {
    const latencyOverride = proxyOpts.latencyMs ?? null;
    let lastOp = "query";
    let cursorStepCount = 0;
    const fallbackProxyCache = new Map();

    const fluentProxy = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === Symbol.toPrimitive) {
            return (hint) => (hint === "number" ? 0 : "row_0");
          }
          if (prop === Symbol.asyncIterator) {
            return async function* () {
              const lat = latencyOverride ?? config.defaultDbMs;
              recordOp("db", `${clientName}.${lastOp}`, lastOp, lat);
              yield makeSyntheticRow(0);
              yield makeSyntheticRow(1);
            };
          }
          if (prop === Symbol.iterator) {
            return function* () {
              yield makeSyntheticRow(0);
              yield makeSyntheticRow(1);
            };
          }
          if (prop === "then" || prop === Symbol.toStringTag || typeof prop === "symbol") {
            return undefined;
          }
          const method = String(prop);
          if (method === "toString") return () => "row_0";
          if (method === "valueOf") return () => 0;
          if (
            method === "parent" ||
            method === "parentNode" ||
            method === "parentElement" ||
            method === "offsetParent" ||
            method === "nextSibling" ||
            method === "previousSibling" ||
            method === "cause"
          ) {
            return undefined;
          }
          if (method === "$client") {
            return fluentProxy;
          }
          if (method === "step" || method === "hasNext" || method === "moveNext") {
            return () => {
              cursorStepCount += 1;
              return cursorStepCount <= 2;
            };
          }
          if (method === "getAsObject") {
            return () => makeSyntheticRow(Math.max(0, cursorStepCount - 1));
          }
          if (method === "prepare" || method === "bind" || method === "reset") {
            return () => {
              lastOp = method;
              cursorStepCount = 0;
              return fluentProxy;
            };
          }
          if (method === "free" || method === "close") {
            return () => {
              cursorStepCount = 0;
              return undefined;
            };
          }
          if (method === "transaction") {
            return (cb) => {
              const lat = latencyOverride ?? config.defaultDbMs;
              recordOp("db", `${clientName}.transaction`, lastOp, lat);
              return typeof cb === "function" ? cb(fluentProxy) : undefined;
            };
          }
          if (method === "all") {
            return () => {
              const lat = latencyOverride ?? config.defaultDbMs;
              recordOp("db", `${clientName}.all`, lastOp, lat);
              return [makeSyntheticRow(0), makeSyntheticRow(1)];
            };
          }
          if (method === "get" || method === "first") {
            return () => {
              const lat = latencyOverride ?? config.defaultDbMs;
              recordOp("db", `${clientName}.${method}`, lastOp, lat);
              return makeSyntheticRow(0);
            };
          }
          if (method === "run" || method === "exec") {
            return () => {
              const lat = latencyOverride ?? config.defaultDbMs;
              recordOp("db", `${clientName}.${method}`, lastOp, lat);
              return { changes: 1, lastInsertRowid: 1 };
            };
          }
          if (method === "execute") {
            return () => {
              const lat = latencyOverride ?? config.defaultDbMs;
              recordOp("db", `${clientName}.execute`, lastOp, lat);
              return [makeSyntheticRow(0)];
            };
          }
          if (method === "raw") {
            return () => {
              const lat = latencyOverride ?? config.defaultDbMs;
              recordOp("db", `${clientName}.raw`, lastOp, lat);
              return [["row_0", "synthetic"]];
            };
          }
          if (method === "pragma") {
            return () => {
              const lat = latencyOverride ?? config.defaultDbMs;
              recordOp("db", `${clientName}.pragma`, lastOp, lat);
              return [];
            };
          }
          const cachedFallback = fallbackProxyCache.get(method);
          if (cachedFallback) return cachedFallback;
          const fallbackFn = (..._args) => {
            lastOp = method;
            return fluentProxy;
          };
          const fallbackProxy = new Proxy(fallbackFn, {
            get(fnTarget, subProp) {
              if (
                subProp === "then" ||
                typeof subProp === "symbol" ||
                subProp in Function.prototype ||
                subProp === "length" ||
                subProp === "name"
              ) {
                return Reflect.get(fnTarget, subProp);
              }
              return fluentProxy[subProp];
            },
          });
          fallbackProxyCache.set(method, fallbackProxy);
          return fallbackProxy;
        },
      },
    );

    return fluentProxy;
  }

  function getStats() {
    let totalLatencyMs = 0;
    for (const k of Object.keys(byKind)) {
      totalLatencyMs += byKind[k].totalLatencyMs;
    }
    return {
      totalIoOps: ops.length,
      totalLatencyMs: +totalLatencyMs.toFixed(4),
      byKind: structuredClone(byKind),
      ops: ops.slice(),
    };
  }

  function makeMockChildProcess(cmd) {
    const listeners = new Map();
    const makeStream = () => ({
      on(ev, fn) {
        if (ev === "end" || ev === "close") queueMicrotask(() => fn());
        return this;
      },
      once(ev, fn) {
        if (ev === "end" || ev === "close") queueMicrotask(() => fn());
        return this;
      },
      off() {
        return this;
      },
      setEncoding() {
        return this;
      },
      pipe(dest) {
        return dest;
      },
    });
    const child = {
      pid: 99999,
      killed: false,
      exitCode: 0,
      stdin: { write: () => true, end: () => {}, on: () => {} },
      stdout: makeStream(),
      stderr: makeStream(),
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
        if (ev === "close" || ev === "exit") queueMicrotask(() => fn(0, null));
        return child;
      },
      once(ev, fn) {
        return child.on(ev, fn);
      },
      off() {
        return child;
      },
      kill() {
        child.killed = true;
        return true;
      },
      unref() {
        return child;
      },
      ref() {
        return child;
      },
    };
    recordOp("subprocess", "child_process.spawn", String(cmd ?? ""), config.defaultDiskMs);
    return child;
  }

  const childProcessMock = {
    spawn(cmd) {
      return makeMockChildProcess(cmd);
    },
    fork(modulePath) {
      return makeMockChildProcess(modulePath);
    },
    spawnSync(cmd) {
      recordOp("subprocess", "child_process.spawnSync", String(cmd ?? ""), config.defaultDiskMs);
      return {
        pid: 99999,
        output: [null, Buffer.alloc(0), Buffer.alloc(0)],
        stdout: "",
        stderr: "",
        status: 0,
        signal: null,
        error: undefined,
      };
    },
    execSync(cmd) {
      recordOp("subprocess", "child_process.execSync", String(cmd ?? ""), config.defaultDiskMs);
      return Buffer.alloc(0);
    },
    execFileSync(file) {
      recordOp(
        "subprocess",
        "child_process.execFileSync",
        String(file ?? ""),
        config.defaultDiskMs,
      );
      return "";
    },
    exec(cmd, ...rest) {
      const cb = typeof rest[rest.length - 1] === "function" ? rest[rest.length - 1] : null;
      const child = makeMockChildProcess(cmd);
      if (cb) queueMicrotask(() => cb(null, "", ""));
      return child;
    },
    execFile(file, ...rest) {
      const cb = typeof rest[rest.length - 1] === "function" ? rest[rest.length - 1] : null;
      const child = makeMockChildProcess(file);
      if (cb) queueMicrotask(() => cb(null, "", ""));
      return child;
    },
  };

  const noopTestFn = Object.assign(() => Promise.resolve(), {
    skip: () => Promise.resolve(),
    todo: () => Promise.resolve(),
    only: () => Promise.resolve(),
  });
  const nodeTestMock = {
    default: noopTestFn,
    test: noopTestFn,
    it: noopTestFn,
    describe: noopTestFn,
    suite: noopTestFn,
    before: () => {},
    after: () => {},
    beforeEach: () => {},
    afterEach: () => {},
    getTestContext: () => undefined,
    mock: {
      fn: (impl = () => undefined) => impl,
      method: () => ({ mock: { restore() {} } }),
      timers: { enable() {}, reset() {}, tick() {} },
      reset() {},
      restoreAll() {},
    },
  };

  const realSqlite = getRealNodeSqlite();
  const nodeSqliteMock = realSqlite
    ? {
        ...realSqlite,
        DatabaseSync: class SymbolicDatabaseSync extends realSqlite.DatabaseSync {
          constructor(location, options) {
            try {
              super(location, options);
            } catch {
              const fallbackOpts =
                options && typeof options === "object" ? { ...options, readOnly: false } : options;
              super(":memory:", fallbackOpts);
            }
          }
        },
      }
    : null;

  class SymbolicNetSocket extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.connecting = false;
      this.remoteAddress = "127.0.0.1";
      this.remotePort = 80;
    }
    connect(_port, _host, cb) {
      const callback = typeof _host === "function" ? _host : cb;
      queueMicrotask(() => {
        this.emit("connect");
        if (typeof callback === "function") callback();
      });
      return this;
    }
    write(_data, _enc, cb) {
      const callback = typeof _enc === "function" ? _enc : cb;
      if (typeof callback === "function") queueMicrotask(callback);
      return true;
    }
    end(_data, _enc, cb) {
      const callback = typeof _enc === "function" ? _enc : cb;
      queueMicrotask(() => {
        this.emit("end");
        this.emit("close", false);
        if (typeof callback === "function") callback();
      });
      return this;
    }
    destroy() {
      this.destroyed = true;
      return this;
    }
    setTimeout() {
      return this;
    }
    setNoDelay() {
      return this;
    }
    setKeepAlive() {
      return this;
    }
    unref() {
      return this;
    }
    ref() {
      return this;
    }
  }

  const netMock = {
    BlockList: RealBlockList,
    isIP: realIsIP,
    isIPv4: realIsIPv4,
    isIPv6: realIsIPv6,
    Socket: SymbolicNetSocket,
    connect(...args) {
      return new SymbolicNetSocket().connect(...args);
    },
    createConnection(...args) {
      return new SymbolicNetSocket().connect(...args);
    },
    createServer() {
      const server = new EventEmitter();
      let boundPort = 3000;
      server.listening = false;
      server.listen = (...args) => {
        const portArg = typeof args[0] === "number" ? args[0] : args[0]?.port;
        if (typeof portArg === "number" && portArg > 0) boundPort = portArg;
        const cb = typeof args[args.length - 1] === "function" ? args[args.length - 1] : null;
        server.listening = true;
        queueMicrotask(() => {
          server.emit("listening");
          if (cb) cb();
        });
        return server;
      };
      server.address = () => ({ port: boundPort, address: "127.0.0.1", family: "IPv4" });
      server.close = (cb) => {
        server.listening = false;
        queueMicrotask(() => {
          server.emit("close");
          if (typeof cb === "function") cb();
        });
        return server;
      };
      server.unref = () => server;
      server.ref = () => server;
      return server;
    },
  };

  class SymbolicHttpAgent {
    constructor(options = {}) {
      this.options = options;
      this.keepAlive = Boolean(options?.keepAlive);
      this.maxSockets = options?.maxSockets ?? Infinity;
      this.sockets = {};
      this.freeSockets = {};
      this.requests = {};
    }
    destroy() {}
    getName() {
      return "localhost:80:";
    }
  }

  const httpMock = {
    Agent: SymbolicHttpAgent,
    globalAgent: new SymbolicHttpAgent(),
    createServer: netMock.createServer,
    Server: class SymbolicHttpServer {
      constructor() {
        return netMock.createServer();
      }
    },
    request(_url, _opts, cb) {
      const callback = typeof _opts === "function" ? _opts : cb;
      const req = {
        on() {
          return req;
        },
        once() {
          return req;
        },
        write() {},
        end() {
          if (typeof callback === "function") {
            queueMicrotask(() =>
              callback({
                statusCode: 200,
                headers: {},
                on(ev, fn) {
                  if (ev === "end") queueMicrotask(fn);
                  return this;
                },
                resume() {},
              }),
            );
          }
        },
        destroy() {},
      };
      return req;
    },
    get(url, opts, cb) {
      const req = httpMock.request(url, opts, cb);
      req.end();
      return req;
    },
    STATUS_CODES: { 200: "OK", 404: "Not Found", 500: "Internal Server Error" },
    METHODS: ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"],
  };

  const mocks = {
    "node:fs/promises": fsPromises,
    "fs/promises": fsPromises,
    "node:fs": fsSync,
    fs: fsSync,
    "node:net": netMock,
    net: netMock,
    "node:http": httpMock,
    http: httpMock,
    "node:https": httpMock,
    https: httpMock,
    "node:child_process": childProcessMock,
    child_process: childProcessMock,
    "node:test": nodeTestMock,
    ...(nodeSqliteMock ? { "node:sqlite": nodeSqliteMock } : {}),
  };

  return {
    config,
    fetch: symbolicFetch,
    fsPromises,
    fs: fsSync,
    createClientProxy,
    createFluentDbProxy,
    mocks,
    globals: { fetch: symbolicFetch },
    attachClockBridge,
    trackAbortController,
    abortAll,
    reset,
    getStats,
  };
}

/**
 * Standalone helper for creating a symbolic DB/D1/R2/RPC client proxy.
 */
export function createSymbolicClientProxy(name = "db", options = {}) {
  const boundary = options.boundary ?? createIoBoundary(options);
  return boundary.createClientProxy(name, options);
}

/**
 * Standalone helper for creating a synchronous fluent ORM/DB proxy (Drizzle, better-sqlite3).
 */
export function createFluentDbProxy(name = "db", options = {}) {
  const boundary = options.boundary ?? createIoBoundary(options);
  return boundary.createFluentDbProxy(name, options);
}

/**
 * Silent no-op Logger proxy (`info`, `warn`, `error`, `debug`, `trace`, `child`).
 */
export function createLoggerProxy() {
  const noop = () => undefined;
  const logger = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then" || prop === Symbol.toStringTag || typeof prop === "symbol") {
          return undefined;
        }
        const name = String(prop);
        if (
          name === "child" ||
          name === "withPrefix" ||
          name === "scope" ||
          name === "getSubLogger" ||
          name === "subLogger"
        ) {
          return () => logger;
        }
        if (name === "level") return "silent";
        if (name === "isLevelEnabled") return () => false;
        return noop;
      },
    },
  );
  return logger;
}

/**
 * Synchronous read-only Config proxy (`has`, `keys`, `getOptional*`, `getString`, `getNumber`,
 * `getBoolean`, `getConfig`, `getConfigArray`, `get`, `subscribe`).
 * Returns false/undefined/empty defaults so default code paths execute cleanly without
 * receiving Promises from async client proxies.
 */
export function createConfigProxy() {
  const configProxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then" || prop === Symbol.toStringTag || typeof prop === "symbol") {
          return undefined;
        }
        const name = String(prop);
        if (name === "has") return () => false;
        if (name === "keys") return () => [];
        if (name.startsWith("getOptional")) return () => undefined;
        if (name === "getString") return () => "";
        if (name === "getNumber") return () => 0;
        if (name === "getBoolean") return () => false;
        if (name === "getStringArray" || name === "getConfigArray") return () => [];
        if (name === "getConfig") return () => configProxy;
        if (name === "get") return () => ({});
        if (name === "subscribe") return () => ({ unsubscribe() {} });
        return () => undefined;
      },
    },
  );
  return configProxy;
}

/**
 * Compute the combined Symbolic Wall-Time Model (CPU + I/O) from parametric
 * small-N I/O measurements and projected CPU latency.
 *
 * - Serial await waterfalls: `ioWallMs` grows with `N` (`ioAlpha ≈ 1.0`).
 * - Concurrent `Promise.all` batches: `ioWallMs` stays flat (`ioAlpha ≈ 0.0`)
 *   even while `totalIoOps` grows linearly (`ioOpsAlpha ≈ 1.0`).
 */
export function computeIoWallTimeModel({
  ioPoints = [],
  calN,
  largeN,
  calCpuMs = 0,
  predictedCpuMs = 0,
}) {
  const last = ioPoints[ioPoints.length - 1] ?? {
    n: calN,
    totalIoOps: 0,
    serialAwaitDepth: 0,
    parallelBatches: 0,
    totalAwaits: 0,
    ioWallMs: 0,
    byKind: makeEmptyByKind(),
  };

  const scaleRatio = calN > 0 ? largeN / calN : 1;
  const ioWallFit = fitPowerLaw(ioPoints.map((p) => ({ n: p.n, val: p.ioWallMs })));
  const ioOpsFit = fitPowerLaw(ioPoints.map((p) => ({ n: p.n, val: p.totalIoOps })));

  const hasIo = last.totalIoOps > 0 || last.ioWallMs > 0;
  const ioAlpha = hasIo ? ioWallFit.alpha : 0;
  const ioOpsAlpha = last.totalIoOps > 0 ? ioOpsFit.alpha : 0;

  const calIoWallMs = +(last.ioWallMs ?? 0).toFixed(4);
  const predictedIoOps = hasIo
    ? Math.max(0, Math.round(last.totalIoOps * scaleRatio ** ioOpsAlpha))
    : 0;
  const predictedIoWallMs = hasIo ? +(calIoWallMs * scaleRatio ** ioAlpha).toFixed(4) : 0;

  const predictedTotalWallMs = +(predictedCpuMs + predictedIoWallMs).toFixed(4);
  const calTotalWallMs = +(calCpuMs + calIoWallMs).toFixed(4);

  let wallAlpha = 0;
  if (calTotalWallMs > 0 && predictedTotalWallMs > 0 && scaleRatio > 1) {
    wallAlpha = +(Math.log(predictedTotalWallMs / calTotalWallMs) / Math.log(scaleRatio)).toFixed(
      3,
    );
  }

  let ioPattern = "none";
  if (hasIo) {
    if (last.parallelBatches > 0 && ioAlpha <= 0.25) {
      ioPattern = "parallel-batched";
    } else if (last.parallelBatches > 0 && ioAlpha > 0.25) {
      ioPattern = "chunked-parallel";
    } else if (last.serialAwaitDepth > 1 || ioAlpha >= 0.75) {
      ioPattern = "serial-waterfall";
    } else {
      ioPattern = "single-io";
    }
  }

  return {
    totalIoOps: last.totalIoOps,
    predictedIoOps,
    serialAwaitDepth: last.serialAwaitDepth,
    parallelBatches: last.parallelBatches,
    totalAwaits: last.totalAwaits,
    ioAlpha,
    ioR2: hasIo ? ioWallFit.r2 : 0,
    ioOpsAlpha,
    calIoWallMs,
    predictedIoWallMs,
    predictedCpuMs: +predictedCpuMs.toFixed(4),
    predictedTotalWallMs,
    calTotalWallMs,
    wallAlpha,
    ioPattern,
    byKind: last.byKind ?? makeEmptyByKind(),
    ioPoints: ioPoints.map((p) => ({
      n: p.n,
      totalIoOps: p.totalIoOps,
      serialAwaitDepth: p.serialAwaitDepth,
      parallelBatches: p.parallelBatches,
      ioWallMs: +p.ioWallMs.toFixed(4),
    })),
  };
}
