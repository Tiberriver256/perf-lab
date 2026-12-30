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
      : payload ?? { ok: true, url: String(url) };
  const rawBytes =
    payload instanceof Uint8Array ? payload : new TextEncoder().encode(textBody);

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
    mtimeMs,
    atimeMs: mtimeMs,
    ctimeMs: mtimeMs,
    birthtimeMs: mtimeMs,
    mtime: new Date(mtimeMs),
    atime: new Date(mtimeMs),
    ctime: new Date(mtimeMs),
    birthtime: new Date(mtimeMs),
    mode: isDir ? 0o40755 : 0o100644,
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
  return /\b(?:async\s+function|async\s*\(|async\s+[A-Za-z_$][\w$]*\s*=>|\bawait\b|Promise\.all|fetch\s*\(|node:fs|fs\/promises)\b/.test(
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

  function reset() {
    nextOpId = 1;
    ops = [];
    byKind = makeEmptyByKind();
  }

  function attachClockBridge(bridge) {
    clockBridge = bridge;
  }

  function recordOp(kind, op, target, latencyMs) {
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
        return enc ? Buffer.from(fixture).toString(typeof enc === "string" ? enc : "utf8") : Buffer.from(fixture);
      }
      if (fixture && typeof fixture === "object" && "content" in fixture) {
        const c = String(fixture.content);
        return enc ? c : Buffer.from(c, "utf8");
      }
    }
    const str = String(filePath).endsWith(".json") ? "{}" : `synthetic:${filePath}`;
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
  };

  const fsSync = {
    promises: fsPromises,
    readFileSync(filePath, opts) {
      const enc = typeof opts === "string" ? opts : opts?.encoding;
      recordOp("fs", "fs.readFileSync", filePath, config.defaultDiskMs);
      return defaultReadFileContent(filePath, enc);
    },
    statSync(filePath) {
      const fixture = lookupFsFixture(filePath);
      recordOp("fs", "fs.statSync", filePath, config.defaultDiskMs);
      return makeSyntheticStat(fixture && typeof fixture === "object" ? fixture : {});
    },
    lstatSync(filePath) {
      const fixture = lookupFsFixture(filePath);
      recordOp("fs", "fs.lstatSync", filePath, config.defaultDiskMs);
      return makeSyntheticStat(fixture && typeof fixture === "object" ? fixture : {});
    },
    readdirSync(dirPath, opts) {
      recordOp("fs", "fs.readdirSync", dirPath, config.defaultDiskMs);
      return defaultReaddirContent(dirPath, opts);
    },
    existsSync(filePath) {
      recordOp("fs", "fs.existsSync", filePath, config.defaultDiskMs);
      return true;
    },
    accessSync(filePath) {
      recordOp("fs", "fs.accessSync", filePath, config.defaultDiskMs);
    },
    realpathSync(filePath) {
      recordOp("fs", "fs.realpathSync", filePath, config.defaultDiskMs);
      return String(filePath);
    },
    mkdtempSync(prefix) {
      recordOp("fs", "fs.mkdtempSync", prefix, config.defaultDiskMs);
      return `${String(prefix ?? "/tmp/sym-")}000000`;
    },
    mkdirSync(dirPath) {
      recordOp("fs", "fs.mkdirSync", dirPath, config.defaultDiskMs);
      return undefined;
    },
    writeFileSync(filePath) {
      recordOp("fs", "fs.writeFileSync", filePath, config.defaultDiskMs);
    },
    rmSync(targetPath) {
      recordOp("fs", "fs.rmSync", targetPath, config.defaultDiskMs);
    },
    unlinkSync(filePath) {
      recordOp("fs", "fs.unlinkSync", filePath, config.defaultDiskMs);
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
      return { results: [{ id: "row_0", value: "synthetic" }], success: true, meta: { duration: 1 } };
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
          if (prop === "then" || prop === Symbol.toStringTag || typeof prop === "symbol") {
            return undefined;
          }
          const method = String(prop);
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
    /^(?:list|search|findMany|findAll|scan|getAll|fetchAll|queryAll)|^(?:get|fetch|query|find|load|read|select)[A-Z][A-Za-z0-9]*s$/;
  const SINGLE_READ_METHOD_RE =
    /^(?:get|fetch|query|find|load|read|describe|lookup|resolve)/i;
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
      };
    }
    return synthesizeDbResult(clientName, m, args);
  }

  function createClientProxy(clientName = "db", proxyOpts = {}) {
    const latencyOverride = proxyOpts.latencyMs ?? null;
    const overrides = proxyOpts.methods ?? {};
    const disabledMethods = new Set(proxyOpts.disabledMethods ?? []);
    const recursive = Boolean(proxyOpts.recursive);
    const depth = proxyOpts._depth ?? 0;
    const maxDepth = proxyOpts.maxDepth ?? 4;

    return new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === "then" || prop === Symbol.toStringTag || typeof prop === "symbol") {
            return undefined;
          }
          const method = String(prop);
          if (disabledMethods.has(method)) {
            return undefined;
          }
          if (method === "prepare") {
            return (sql = "") => createStatementProxy(clientName, String(sql), [], latencyOverride);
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
          if (recursive && /(?:Url|URL|Href|Uri|URI|Endpoint)$/.test(method)) {
            return "https://example.com/sym-org";
          }
          const invokeMethod = (...args) => {
            const lat = latencyOverride ?? config.defaultDbMs;
            const entry = recordOp("db", `${clientName}.${method}`, args[0] ?? method, lat);
            return makeTrackedIoPromise(entry, () =>
              recursive
                ? synthesizeRecursiveSdkResult(clientName, method, args, proxyOpts, depth)
                : synthesizeDbResult(clientName, method, args),
            );
          };
          if (!recursive || depth >= maxDepth) {
            return invokeMethod;
          }
          // Support namespace-chained SDKs such as `octokit.rest.issues.list(...)` and `prisma.user.findMany(...)`.
          const subClient = createClientProxy(`${clientName}.${method}`, {
            ...proxyOpts,
            recursive: true,
            _depth: depth + 1,
          });
          return new Proxy(invokeMethod, {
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
              return subClient[subProp];
            },
          });
        },
      },
    );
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

  const mocks = {
    "node:fs/promises": fsPromises,
    "fs/promises": fsPromises,
    "node:fs": fsSync,
    fs: fsSync,
  };

  return {
    config,
    fetch: symbolicFetch,
    fsPromises,
    fs: fsSync,
    createClientProxy,
    mocks,
    globals: { fetch: symbolicFetch },
    attachClockBridge,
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
  const predictedIoWallMs = hasIo
    ? +(calIoWallMs * scaleRatio ** ioAlpha).toFixed(4)
    : 0;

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
