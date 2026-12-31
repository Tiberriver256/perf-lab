import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";

const hostRequire = createRequire(import.meta.url);

// ============================================================================
// Blind Spot #7: Generators & AsyncIterable / ReadableStream
// ============================================================================

/**
 * Create a symbolic sync or async stream (supporting AsyncIterable, Iterable,
 * and Web ReadableStream-like `getReader()` / `toReadableStream()`) while
 * tracking yielded/consumed counts for symbolic profiling.
 */
export function createSymbolicStream(items, { async = true } = {}) {
  const sourceItems =
    typeof items === "number"
      ? Array.from({ length: Math.max(0, items) }, (_, i) => i)
      : Array.from(items ?? []);

  const stats = {
    isAsync: Boolean(async),
    totalItems: sourceItems.length,
    yielded: 0,
    consumed: 0,
    canceled: false,
    closed: false,
    iterations: 0,
  };

  function reset() {
    stats.yielded = 0;
    stats.consumed = 0;
    stats.canceled = false;
    stats.closed = false;
    stats.iterations = 0;
  }

  function getStats() {
    return { ...stats };
  }

  if (!async) {
    return {
      isAsync: false,
      length: sourceItems.length,
      [Symbol.iterator]() {
        stats.iterations += 1;
        let idx = 0;
        return {
          next() {
            if (stats.canceled || idx >= sourceItems.length) {
              stats.closed = true;
              return { value: undefined, done: true };
            }
            const value = sourceItems[idx++];
            stats.yielded += 1;
            stats.consumed += 1;
            return { value, done: false };
          },
          return() {
            stats.canceled = true;
            stats.closed = true;
            return { value: undefined, done: true };
          },
          [Symbol.iterator]() {
            return this;
          },
        };
      },
      toArray() {
        return [...this];
      },
      getStats,
      reset,
    };
  }

  let locked = false;

  const stream = {
    isAsync: true,
    length: sourceItems.length,
    get locked() {
      return locked;
    },
    [Symbol.asyncIterator]() {
      stats.iterations += 1;
      let idx = 0;
      return {
        async next() {
          await Promise.resolve();
          if (stats.canceled || idx >= sourceItems.length) {
            stats.closed = true;
            return { value: undefined, done: true };
          }
          const value = sourceItems[idx++];
          stats.yielded += 1;
          stats.consumed += 1;
          return { value, done: false };
        },
        async return() {
          stats.canceled = true;
          stats.closed = true;
          return { value: undefined, done: true };
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    },
    values() {
      return this[Symbol.asyncIterator]();
    },
    getReader() {
      if (locked) {
        throw new TypeError("SymbolicStream is already locked to a reader");
      }
      locked = true;
      stats.iterations += 1;
      let idx = 0;
      let released = false;
      return {
        async read() {
          if (released) {
            throw new TypeError("Reader lock has been released");
          }
          await Promise.resolve();
          if (stats.canceled || idx >= sourceItems.length) {
            stats.closed = true;
            return { value: undefined, done: true };
          }
          const value = sourceItems[idx++];
          stats.yielded += 1;
          stats.consumed += 1;
          return { value, done: false };
        },
        async cancel() {
          stats.canceled = true;
          stats.closed = true;
          locked = false;
          released = true;
        },
        releaseLock() {
          locked = false;
          released = true;
        },
      };
    },
    async cancel() {
      stats.canceled = true;
      stats.closed = true;
      locked = false;
    },
    toReadableStream() {
      if (typeof globalThis.ReadableStream !== "function") {
        return this;
      }
      stats.iterations += 1;
      let idx = 0;
      return new globalThis.ReadableStream({
        pull(controller) {
          if (stats.canceled || idx >= sourceItems.length) {
            stats.closed = true;
            controller.close();
            return;
          }
          const value = sourceItems[idx++];
          stats.yielded += 1;
          stats.consumed += 1;
          controller.enqueue(value);
        },
        cancel() {
          stats.canceled = true;
          stats.closed = true;
        },
      });
    },
    getStats,
    reset,
  };

  return stream;
}

/**
 * Create a lightweight runtime collector for `instrumentGeneratorAware`.
 */
export function createGeneratorTraceCollector() {
  const trace = {
    totalYields: 0,
    totalDelegatedYields: 0,
    totalLoops: 0,
    forAwaitIterations: 0,
    genCalls: new Map(),
    yieldsByFn: new Map(),
    yieldsById: new Map(),
    loopsById: new Map(),
    fnSelfUnits: new Map(),
  };

  function incMap(map, key, delta = 1) {
    map.set(key, (map.get(key) ?? 0) + delta);
  }

  function wrapIterable(id, fnName, iterable) {
    if (iterable == null) return iterable;
    const asyncIterFn = iterable[Symbol.asyncIterator];
    if (typeof asyncIterFn === "function") {
      return {
        [Symbol.asyncIterator]() {
          const inner = asyncIterFn.call(iterable);
          return {
            async next(arg) {
              const res = await inner.next(arg);
              if (!res.done) {
                trace.totalYields += 1;
                trace.totalDelegatedYields += 1;
                incMap(trace.yieldsByFn, fnName);
                incMap(trace.yieldsById, id);
                incMap(trace.fnSelfUnits, fnName);
              }
              return res;
            },
            return: inner.return ? (v) => inner.return(v) : undefined,
            throw: inner.throw ? (e) => inner.throw(e) : undefined,
          };
        },
      };
    }
    const syncIterFn = iterable[Symbol.iterator];
    if (typeof syncIterFn === "function") {
      return {
        [Symbol.iterator]() {
          const inner = syncIterFn.call(iterable);
          return {
            next(arg) {
              const res = inner.next(arg);
              if (!res.done) {
                trace.totalYields += 1;
                trace.totalDelegatedYields += 1;
                incMap(trace.yieldsByFn, fnName);
                incMap(trace.yieldsById, id);
                incMap(trace.fnSelfUnits, fnName);
              }
              return res;
            },
            return: inner.return ? (v) => inner.return(v) : undefined,
            throw: inner.throw ? (e) => inner.throw(e) : undefined,
          };
        },
      };
    }
    return iterable;
  }

  const __SYM__ = {
    genEnter(fnName) {
      incMap(trace.genCalls, fnName);
      incMap(trace.fnSelfUnits, fnName);
    },
    genExit() {},
    yield(id, fnName, value) {
      trace.totalYields += 1;
      incMap(trace.yieldsByFn, fnName);
      incMap(trace.yieldsById, id);
      incMap(trace.fnSelfUnits, fnName);
      return value;
    },
    yieldDelegate(id, fnName, iterable) {
      return wrapIterable(id, fnName, iterable);
    },
    loop(id, isForAwait = false, fnName = "<top>") {
      trace.totalLoops += 1;
      if (isForAwait) trace.forAwaitIterations += 1;
      incMap(trace.loopsById, id);
      incMap(trace.fnSelfUnits, fnName);
    },
  };

  function reset() {
    trace.totalYields = 0;
    trace.totalDelegatedYields = 0;
    trace.totalLoops = 0;
    trace.forAwaitIterations = 0;
    trace.genCalls.clear();
    trace.yieldsByFn.clear();
    trace.yieldsById.clear();
    trace.loopsById.clear();
    trace.fnSelfUnits.clear();
  }

  return { __SYM__, trace, reset };
}

function normalizeTsFilename(filename) {
  if (typeof filename !== "string") return "target.ts";
  if (filename.endsWith(".mjs")) return `${filename.slice(0, -4)}.js`;
  if (filename.endsWith(".mts")) return `${filename.slice(0, -4)}.ts`;
  return filename;
}

/**
 * Generator- and `for await`-aware TypeScript AST instrumenter.
 * Instruments `function*`, `async function*`, generator methods/expressions,
 * `yield` / `yield*` expressions, and `for await` / `for..of` / `for` / `while` / `do` loops
 * without skipping `*` generator functions or altering generator semantics.
 */
export function instrumentGeneratorAware(sourceText, filename = "target.ts", options = {}) {
  const { transpile = true } = options;
  const sf = ts.createSourceFile(
    filename,
    sourceText,
    ts.ScriptTarget.ES2022,
    true,
    filename.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : filename.endsWith(".ts") || filename.endsWith(".mts")
        ? ts.ScriptKind.TS
        : filename.endsWith(".jsx")
          ? ts.ScriptKind.JSX
          : ts.ScriptKind.JS,
  );

  const f = ts.factory;
  let nextYieldId = 1;
  let nextLoopId = 1;

  const generators = [];
  const yieldMeta = new Map();
  const loopMeta = new Map();
  const forAwaitLoops = [];
  const fnStack = [];

  function hasAsyncModifier(node) {
    return Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
  }

  function makeLoopStmt(loopId, isForAwait, fnName) {
    return f.createExpressionStatement(
      f.createCallExpression(
        f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), "loop"),
        undefined,
        [
          f.createNumericLiteral(loopId),
          isForAwait ? f.createTrue() : f.createFalse(),
          f.createStringLiteral(fnName),
        ],
      ),
    );
  }

  function wrapGeneratorBody(fnName, body, isAsync) {
    const enterStmt = f.createExpressionStatement(
      f.createCallExpression(
        f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), "genEnter"),
        undefined,
        [f.createStringLiteral(fnName), isAsync ? f.createTrue() : f.createFalse()],
      ),
    );
    const exitStmt = f.createExpressionStatement(
      f.createCallExpression(
        f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), "genExit"),
        undefined,
        [f.createStringLiteral(fnName)],
      ),
    );
    const tryBlock = ts.isBlock(body) ? body : f.createBlock([f.createReturnStatement(body)], true);
    return f.createBlock(
      [enterStmt, f.createTryStatement(tryBlock, undefined, f.createBlock([exitStmt], true))],
      true,
    );
  }

  const transformer = (context) => {
    function visit(node) {
      if (ts.isYieldExpression(node)) {
        const id = nextYieldId++;
        const fnName = fnStack[fnStack.length - 1] ?? "<anon*>";
        const isDelegate = Boolean(node.asteriskToken);
        yieldMeta.set(id, { id, fnName, isDelegate });
        const visitedExpr = node.expression
          ? ts.visitNode(node.expression, visit)
          : f.createIdentifier("undefined");
        const helperName = isDelegate ? "yieldDelegate" : "yield";
        const wrappedExpr = f.createCallExpression(
          f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), helperName),
          undefined,
          [f.createNumericLiteral(id), f.createStringLiteral(fnName), visitedExpr],
        );
        return f.updateYieldExpression(node, node.asteriskToken, wrappedExpr);
      }

      if (ts.isForOfStatement(node)) {
        const id = nextLoopId++;
        const isForAwait = Boolean(node.awaitModifier);
        const fnName = fnStack[fnStack.length - 1] ?? "<top>";
        loopMeta.set(id, { id, kind: isForAwait ? "for-await-of" : "for-of", isForAwait, fnName });
        if (isForAwait) {
          forAwaitLoops.push({ id, fnName });
        }
        const expr = ts.visitNode(node.expression, visit);
        const body = ts.visitNode(node.statement, visit);
        const stmts = ts.isBlock(body)
          ? [makeLoopStmt(id, isForAwait, fnName), ...body.statements]
          : [makeLoopStmt(id, isForAwait, fnName), body];
        return f.updateForOfStatement(
          node,
          node.awaitModifier,
          node.initializer,
          expr,
          f.createBlock(stmts, true),
        );
      }

      if (ts.isForStatement(node)) {
        const id = nextLoopId++;
        const fnName = fnStack[fnStack.length - 1] ?? "<top>";
        loopMeta.set(id, { id, kind: "for", isForAwait: false, fnName });
        const init = node.initializer ? ts.visitNode(node.initializer, visit) : undefined;
        const cond = node.condition ? ts.visitNode(node.condition, visit) : undefined;
        const inc = node.incrementor ? ts.visitNode(node.incrementor, visit) : undefined;
        const body = ts.visitNode(node.statement, visit);
        const stmts = ts.isBlock(body)
          ? [makeLoopStmt(id, false, fnName), ...body.statements]
          : [makeLoopStmt(id, false, fnName), body];
        return f.updateForStatement(node, init, cond, inc, f.createBlock(stmts, true));
      }

      if (ts.isWhileStatement(node)) {
        const id = nextLoopId++;
        const fnName = fnStack[fnStack.length - 1] ?? "<top>";
        loopMeta.set(id, { id, kind: "while", isForAwait: false, fnName });
        const expr = ts.visitNode(node.expression, visit);
        const body = ts.visitNode(node.statement, visit);
        const stmts = ts.isBlock(body)
          ? [makeLoopStmt(id, false, fnName), ...body.statements]
          : [makeLoopStmt(id, false, fnName), body];
        return f.updateWhileStatement(node, expr, f.createBlock(stmts, true));
      }

      if (ts.isDoStatement(node)) {
        const id = nextLoopId++;
        const fnName = fnStack[fnStack.length - 1] ?? "<top>";
        loopMeta.set(id, { id, kind: "do-while", isForAwait: false, fnName });
        const expr = ts.visitNode(node.expression, visit);
        const body = ts.visitNode(node.statement, visit);
        const stmts = ts.isBlock(body)
          ? [makeLoopStmt(id, false, fnName), ...body.statements]
          : [makeLoopStmt(id, false, fnName), body];
        return f.updateDoStatement(node, f.createBlock(stmts, true), expr);
      }

      if (ts.isFunctionDeclaration(node) && node.body) {
        const fnName = node.name ? node.name.text : "<anon>";
        const isGenerator = Boolean(node.asteriskToken);
        const isAsync = hasAsyncModifier(node);
        fnStack.push(fnName);
        const visitedBody = ts.visitNode(node.body, visit);
        fnStack.pop();
        if (isGenerator) {
          generators.push({ name: fnName, isAsync, kind: "FunctionDeclaration" });
          return f.updateFunctionDeclaration(
            node,
            node.modifiers,
            node.asteriskToken,
            node.name,
            node.typeParameters,
            node.parameters,
            node.type,
            wrapGeneratorBody(fnName, visitedBody, isAsync),
          );
        }
        return f.updateFunctionDeclaration(
          node,
          node.modifiers,
          node.asteriskToken,
          node.name,
          node.typeParameters,
          node.parameters,
          node.type,
          visitedBody,
        );
      }

      if (ts.isMethodDeclaration(node) && node.body) {
        const fnName = ts.isIdentifier(node.name)
          ? node.name.text
          : ts.isStringLiteral(node.name)
            ? node.name.text
            : "<method>";
        const isGenerator = Boolean(node.asteriskToken);
        const isAsync = hasAsyncModifier(node);
        fnStack.push(fnName);
        const visitedBody = ts.visitNode(node.body, visit);
        fnStack.pop();
        if (isGenerator) {
          generators.push({ name: fnName, isAsync, kind: "MethodDeclaration" });
          return f.updateMethodDeclaration(
            node,
            node.modifiers,
            node.asteriskToken,
            node.name,
            node.questionToken,
            node.typeParameters,
            node.parameters,
            node.type,
            wrapGeneratorBody(fnName, visitedBody, isAsync),
          );
        }
        return f.updateMethodDeclaration(
          node,
          node.modifiers,
          node.asteriskToken,
          node.name,
          node.questionToken,
          node.typeParameters,
          node.parameters,
          node.type,
          visitedBody,
        );
      }

      if (ts.isFunctionExpression(node) && node.body) {
        let fnName = node.name ? node.name.text : "<anon>";
        if (
          fnName === "<anon>" &&
          ts.isVariableDeclaration(node.parent) &&
          ts.isIdentifier(node.parent.name)
        ) {
          fnName = node.parent.name.text;
        }
        const isGenerator = Boolean(node.asteriskToken);
        const isAsync = hasAsyncModifier(node);
        fnStack.push(fnName);
        const visitedBody = ts.visitNode(node.body, visit);
        fnStack.pop();
        if (isGenerator) {
          generators.push({ name: fnName, isAsync, kind: "FunctionExpression" });
          return f.updateFunctionExpression(
            node,
            node.modifiers,
            node.asteriskToken,
            node.name,
            node.typeParameters,
            node.parameters,
            node.type,
            wrapGeneratorBody(fnName, visitedBody, isAsync),
          );
        }
        return f.updateFunctionExpression(
          node,
          node.modifiers,
          node.asteriskToken,
          node.name,
          node.typeParameters,
          node.parameters,
          node.type,
          visitedBody,
        );
      }

      if (ts.isArrowFunction(node) && node.body) {
        let fnName = "<anon>";
        if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
          fnName = node.parent.name.text;
        }
        fnStack.push(fnName);
        const visitedBody = ts.visitNode(node.body, visit);
        fnStack.pop();
        return f.updateArrowFunction(
          node,
          node.modifiers,
          node.typeParameters,
          node.parameters,
          node.type,
          node.equalsGreaterThanToken,
          visitedBody,
        );
      }

      return ts.visitEachChild(node, visit, context);
    }
    return (root) => ts.visitNode(root, visit);
  };

  const transformed = ts.transform(sf, [transformer]);
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
  const printedTs = printer.printFile(transformed.transformed[0]);
  transformed.dispose();

  if (!transpile) {
    return { code: printedTs, printedTs, generators, yieldMeta, loopMeta, forAwaitLoops };
  }

  const transpiled = ts.transpileModule(printedTs, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
    fileName: normalizeTsFilename(filename),
  });

  return {
    code: transpiled.outputText,
    printedTs,
    generators,
    yieldMeta,
    loopMeta,
    forAwaitLoops,
  };
}

// ============================================================================
// Blind Spot #8: Worker Threads / child_process / Web Worker Boundary Stubs
// ============================================================================

/**
 * Estimate structured-clone serialized byte size of an arbitrary JS value,
 * excluding any ArrayBuffers listed in `transferList` (zero-copy transfer).
 */
export function estimateStructuredCloneBytes(value, transferList = []) {
  const transferred = new Set();
  if (Array.isArray(transferList)) {
    for (const item of transferList) {
      if (item && typeof item === "object") {
        transferred.add(item);
        if (ArrayBuffer.isView(item) && item.buffer) {
          transferred.add(item.buffer);
        }
      }
    }
  }

  const seen = new WeakSet();

  function measure(v) {
    if (v === null || v === undefined) return 1;
    const t = typeof v;
    if (t === "boolean") return 1;
    if (t === "number") return 8;
    if (t === "bigint") return 16;
    if (t === "string") return 4 + Buffer.byteLength(v, "utf8");
    if (t !== "object") return 0;

    if (transferred.has(v)) return 8; // Zero-copy transfer handle overhead only
    if (seen.has(v)) return 8;
    seen.add(v);

    if (
      v instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer)
    ) {
      return 8 + v.byteLength;
    }
    if (ArrayBuffer.isView(v)) {
      if (transferred.has(v.buffer)) return 8;
      return 12 + v.byteLength;
    }
    if (v instanceof Date) return 12;
    if (v instanceof RegExp) return 8 + Buffer.byteLength(v.source, "utf8") + v.flags.length;
    if (v instanceof Map) {
      let total = 8;
      for (const [k, val] of v.entries()) total += measure(k) + measure(val);
      return total;
    }
    if (v instanceof Set) {
      let total = 8;
      for (const item of v.values()) total += measure(item);
      return total;
    }
    if (Array.isArray(v)) {
      let total = 8;
      for (let i = 0; i < v.length; i++) total += measure(v[i]);
      return total;
    }

    let total = 8;
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      total += 4 + Buffer.byteLength(k, "utf8") + measure(v[k]);
    }
    return total;
  }

  return measure(value);
}

class MiniEmitter {
  constructor() {
    this._listeners = new Map();
  }
  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, []);
    this._listeners.get(event).push(fn);
    return this;
  }
  addListener(event, fn) {
    return this.on(event, fn);
  }
  addEventListener(event, fn) {
    return this.on(event, fn);
  }
  once(event, fn) {
    const wrapper = (...args) => {
      this.off(event, wrapper);
      fn(...args);
    };
    return this.on(event, wrapper);
  }
  off(event, fn) {
    const list = this._listeners.get(event);
    if (!list) return this;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
    return this;
  }
  removeListener(event, fn) {
    return this.off(event, fn);
  }
  removeEventListener(event, fn) {
    return this.off(event, fn);
  }
  emit(event, ...args) {
    const list = this._listeners.get(event);
    if (!list) return false;
    for (const fn of Array.from(list)) {
      fn(...args);
    }
    return list.length > 0;
  }
}

/**
 * Create boundary stubs intercepting Web/Node `Worker` (`worker_threads`) and
 * `child_process` (`spawn`, `execFile`, `fork`, `spawnSync`, `execFileSync`)
 * to record spawn counts, `postMessage` / IPC structured-clone bytes, and
 * modeled worker/process wall-time.
 */
export function createWorkerBoundaryStubs({
  spawnCostMs = 25,
  cloneNsPerByte = 1.5,
  defaultWorkerExecMs = 5,
  defaultExitCode = 0,
  handlers = {},
} = {}) {
  let nextThreadId = 1;
  let nextPid = 10000;

  const stats = {
    spawns: 0,
    workerSpawns: 0,
    childProcessSpawns: 0,
    totalMessages: 0,
    totalCloneBytes: 0,
    totalCloneCostMs: 0,
    totalSpawnCostMs: 0,
    totalWorkerExecMs: 0,
    totalWallTimeMs: 0,
    events: [],
  };

  function calcCloneMs(bytes) {
    return (bytes * cloneNsPerByte) / 1e6;
  }

  function recordEvent(ev) {
    stats.events.push(ev);
  }

  class SymbolicWorker extends MiniEmitter {
    constructor(scriptURL, options = {}) {
      super();
      this.scriptURL = String(scriptURL);
      this.options = options;
      this.threadId = nextThreadId++;
      this.terminated = false;
      this.onmessage = null;
      this.onerror = null;

      const workerDataBytes =
        options && options.workerData !== undefined
          ? estimateStructuredCloneBytes(options.workerData, options.transferList)
          : 0;
      const cloneMs = calcCloneMs(workerDataBytes);
      const wallMs = spawnCostMs + cloneMs;

      stats.spawns += 1;
      stats.workerSpawns += 1;
      stats.totalSpawnCostMs += spawnCostMs;
      stats.totalCloneBytes += workerDataBytes;
      stats.totalCloneCostMs += cloneMs;
      stats.totalWallTimeMs += wallMs;

      recordEvent({
        kind: "worker.spawn",
        threadId: this.threadId,
        script: this.scriptURL,
        spawnCostMs,
        cloneBytes: workerDataBytes,
        cloneCostMs: +cloneMs.toFixed(6),
        wallMs: +wallMs.toFixed(6),
      });
    }

    postMessage(message, transferList = []) {
      if (this.terminated) return;
      const bytes = estimateStructuredCloneBytes(message, transferList);
      const cloneMs = calcCloneMs(bytes);
      const execMs = defaultWorkerExecMs;
      const wallMs = cloneMs + execMs;

      stats.totalMessages += 1;
      stats.totalCloneBytes += bytes;
      stats.totalCloneCostMs += cloneMs;
      stats.totalWorkerExecMs += execMs;
      stats.totalWallTimeMs += wallMs;

      recordEvent({
        kind: "worker.postMessage",
        threadId: this.threadId,
        script: this.scriptURL,
        cloneBytes: bytes,
        cloneCostMs: +cloneMs.toFixed(6),
        execMs,
        wallMs: +wallMs.toFixed(6),
      });

      const handler = handlers[this.scriptURL] ?? handlers.defaultWorker ?? null;
      if (typeof handler === "function") {
        queueMicrotask(() => {
          if (this.terminated) return;
          const reply = handler(message, this);
          if (reply !== undefined) {
            const replyBytes = estimateStructuredCloneBytes(reply);
            const replyCloneMs = calcCloneMs(replyBytes);
            stats.totalCloneBytes += replyBytes;
            stats.totalCloneCostMs += replyCloneMs;
            stats.totalWallTimeMs += replyCloneMs;
            this.emit("message", { data: reply });
            if (typeof this.onmessage === "function") {
              this.onmessage({ data: reply });
            }
          }
        });
      }
    }

    terminate() {
      this.terminated = true;
      this.emit("exit", defaultExitCode);
      return Promise.resolve(defaultExitCode);
    }

    ref() {
      return this;
    }

    unref() {
      return this;
    }
  }

  class SymbolicChildProcess extends MiniEmitter {
    constructor(kind, command, args = []) {
      super();
      this.kind = kind;
      this.command = String(command);
      this.args = Array.isArray(args) ? [...args] : [];
      this.pid = nextPid++;
      this.killed = false;
      this.exitCode = null;
      this.stdout = new MiniEmitter();
      this.stderr = new MiniEmitter();
      this.stdin = {
        write: (chunk) => {
          const bytes = estimateStructuredCloneBytes(chunk);
          const cloneMs = calcCloneMs(bytes);
          stats.totalCloneBytes += bytes;
          stats.totalCloneCostMs += cloneMs;
          stats.totalWallTimeMs += cloneMs;
          return true;
        },
        end: () => {},
      };
    }

    send(message, cb) {
      const bytes = estimateStructuredCloneBytes(message);
      const cloneMs = calcCloneMs(bytes);
      stats.totalMessages += 1;
      stats.totalCloneBytes += bytes;
      stats.totalCloneCostMs += cloneMs;
      stats.totalWallTimeMs += cloneMs;
      recordEvent({
        kind: `${this.kind}.send`,
        pid: this.pid,
        command: this.command,
        cloneBytes: bytes,
        cloneCostMs: +cloneMs.toFixed(6),
      });
      if (typeof cb === "function") queueMicrotask(() => cb(null));
      return true;
    }

    kill(signal = "SIGTERM") {
      this.killed = true;
      this.exitCode = defaultExitCode;
      this.emit("exit", this.exitCode, signal);
      this.emit("close", this.exitCode, signal);
      return true;
    }

    ref() {
      return this;
    }

    unref() {
      return this;
    }
  }

  function recordChildSpawn(kind, command, args) {
    const wallMs = spawnCostMs + defaultWorkerExecMs;
    stats.spawns += 1;
    stats.childProcessSpawns += 1;
    stats.totalSpawnCostMs += spawnCostMs;
    stats.totalWorkerExecMs += defaultWorkerExecMs;
    stats.totalWallTimeMs += wallMs;
    const child = new SymbolicChildProcess(kind, command, args);
    recordEvent({
      kind,
      pid: child.pid,
      command: child.command,
      args: child.args,
      spawnCostMs,
      execMs: defaultWorkerExecMs,
      wallMs,
    });
    return child;
  }

  function spawn(command, args = [], _options = {}) {
    const actualArgs = Array.isArray(args) ? args : [];
    const child = recordChildSpawn("child_process.spawn", command, actualArgs);
    queueMicrotask(() => {
      if (child.killed) return;
      const out = handlers[command]?.(actualArgs) ?? "";
      if (out) child.stdout.emit("data", Buffer.from(String(out)));
      child.exitCode = defaultExitCode;
      child.emit("exit", defaultExitCode, null);
      child.emit("close", defaultExitCode, null);
    });
    return child;
  }

  function execFile(file, args, options, callback) {
    let actualArgs = [];
    let cb = callback;
    if (typeof args === "function") {
      cb = args;
    } else if (Array.isArray(args)) {
      actualArgs = args;
      if (typeof options === "function") cb = options;
    } else if (typeof options === "function") {
      cb = options;
    }
    const child = recordChildSpawn("child_process.execFile", file, actualArgs);
    queueMicrotask(() => {
      if (child.killed) return;
      const stdout = String(handlers[file]?.(actualArgs) ?? "");
      child.exitCode = defaultExitCode;
      if (typeof cb === "function") cb(null, stdout, "");
      child.emit("exit", defaultExitCode, null);
      child.emit("close", defaultExitCode, null);
    });
    return child;
  }

  function fork(modulePath, args = [], _options = {}) {
    const actualArgs = Array.isArray(args) ? args : [];
    const child = recordChildSpawn("child_process.fork", modulePath, actualArgs);
    return child;
  }

  function spawnSync(command, args = [], _options = {}) {
    const actualArgs = Array.isArray(args) ? args : [];
    const child = recordChildSpawn("child_process.spawnSync", command, actualArgs);
    const stdout = String(handlers[command]?.(actualArgs) ?? "");
    return {
      pid: child.pid,
      output: [null, stdout, ""],
      stdout,
      stderr: "",
      status: defaultExitCode,
      signal: null,
      error: undefined,
    };
  }

  function execFileSync(file, args = [], options = {}) {
    return spawnSync(file, args, options).stdout;
  }

  const worker_threads = {
    Worker: SymbolicWorker,
    isMainThread: true,
    parentPort: null,
    threadId: 0,
    workerData: null,
  };

  const child_process = {
    spawn,
    execFile,
    fork,
    spawnSync,
    execFileSync,
  };

  function getStats() {
    return {
      spawns: stats.spawns,
      workerSpawns: stats.workerSpawns,
      childProcessSpawns: stats.childProcessSpawns,
      totalMessages: stats.totalMessages,
      totalCloneBytes: stats.totalCloneBytes,
      totalCloneCostMs: +stats.totalCloneCostMs.toFixed(4),
      totalSpawnCostMs: +stats.totalSpawnCostMs.toFixed(4),
      totalWorkerExecMs: +stats.totalWorkerExecMs.toFixed(4),
      totalWallTimeMs: +stats.totalWallTimeMs.toFixed(4),
      events: stats.events.map((e) => ({ ...e })),
    };
  }

  function reset() {
    stats.spawns = 0;
    stats.workerSpawns = 0;
    stats.childProcessSpawns = 0;
    stats.totalMessages = 0;
    stats.totalCloneBytes = 0;
    stats.totalCloneCostMs = 0;
    stats.totalSpawnCostMs = 0;
    stats.totalWorkerExecMs = 0;
    stats.totalWallTimeMs = 0;
    stats.events.length = 0;
  }

  return {
    Worker: SymbolicWorker,
    worker_threads,
    child_process,
    estimateStructuredCloneBytes,
    getStats,
    reset,
  };
}

// ============================================================================
// Blind Spot #10: Heterogeneous Union-Element Scaling (V8 Megamorphism)
// ============================================================================

const DEFAULT_MEGAMORPHIC_VARIANTS = [
  (i) => ({ kind: "text", id: i, text: `item_${i}`, length: 6 }),
  (i) => ({ kind: "number", id: i, value: i * 1.5, unit: "ms", precision: 2 }),
  (i) => ({ kind: "image", id: i, src: `/img/${i}.png`, width: 640, height: 480, alt: `img_${i}` }),
  (i) => ({ kind: "link", id: i, href: `https://example.com/${i}`, external: i % 2 === 0 }),
  (i) => ({
    kind: "badge",
    id: i,
    label: `tag_${i}`,
    severity: "info",
    dismissible: true,
    rank: i % 5,
  }),
  (i) => ({ kind: "metric", id: i, name: `m_${i}`, count: i, ratio: 0.5, tags: ["a", "b"] }),
];

function cloneTemplateWithDistinctValues(template, index) {
  if (template === null || typeof template !== "object") return template;
  if (Array.isArray(template)) {
    return template.map((el) => cloneTemplateWithDistinctValues(el, index));
  }
  const out = {};
  // Preserve exact own-property insertion order so each variant maintains its distinct V8 Map
  for (const key of Object.keys(template)) {
    const val = template[key];
    if (key === "id" && typeof val === "number") {
      out[key] = index;
    } else if (typeof val === "object" && val !== null) {
      out[key] = cloneTemplateWithDistinctValues(val, index);
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Create an array of length `n` cycling across distinct object shapes (e.g. 4–6
 * union variants) so V8 polymorphic/megamorphic Inline Caches (ICs) surface
 * instead of monomorphic synthetic-input bias.
 *
 * Each element of `variants` may be a factory `(index, variantIndex) => obj`
 * or a template object. Defaults to 6 distinct discriminated-union shapes.
 */
export function createHeterogeneousArray(variants, n, { pattern = "round-robin", seed = 42 } = {}) {
  const count = Math.max(0, Math.floor(Number(n) || 0));
  const specs =
    Array.isArray(variants) && variants.length > 0 ? variants : DEFAULT_MEGAMORPHIC_VARIANTS;
  const k = specs.length;

  let state = seed >>> 0 || 1;
  function nextRand() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  }

  const result = new Array(count);
  for (let i = 0; i < count; i++) {
    let variantIdx;
    if (pattern === "shuffled") {
      variantIdx = Math.floor(nextRand() * k);
    } else if (pattern === "clustered") {
      const clusterSize = Math.max(1, Math.ceil(count / k));
      variantIdx = Math.min(k - 1, Math.floor(i / clusterSize));
    } else {
      variantIdx = i % k;
    }
    const spec = specs[variantIdx];
    result[i] =
      typeof spec === "function" ? spec(i, variantIdx) : cloneTemplateWithDistinctValues(spec, i);
  }
  return result;
}

/**
 * Inspect an array of objects and classify its V8 hidden-class polymorphism:
 * - 1 unique shape: "monomorphic"
 * - 2–4 unique shapes: "polymorphic"
 * - >= 5 unique shapes: "megamorphic" (exceeds V8's 4-entry polymorphic IC limit)
 */
export function describeArrayPolymorphism(arr) {
  const shapes = new Set();
  if (Array.isArray(arr)) {
    for (const item of arr) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const sig = Object.keys(item)
          .map((k) => `${k}:${typeof item[k]}`)
          .join("|");
        shapes.add(sig);
      } else {
        shapes.add(Array.isArray(item) ? "array" : typeof item);
      }
    }
  }
  const uniqueShapes = shapes.size;
  const icState =
    uniqueShapes <= 1 ? "monomorphic" : uniqueShapes <= 4 ? "polymorphic" : "megamorphic";
  return { uniqueShapes, icState, shapes: [...shapes] };
}

// ============================================================================
// Blind Spot #11: Cold-Start Module Evaluation Profiling
// ============================================================================

function resolveLocalImport(specifier, fromFile, repoRoot) {
  if (!specifier.startsWith(".") && !specifier.startsWith("/")) return null;
  const baseDir = fromFile ? path.dirname(fromFile) : repoRoot || process.cwd();
  const base = path.resolve(baseDir, specifier);
  const candidates = [
    base,
    `${base}.mjs`,
    `${base}.js`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.cjs`,
    path.join(base, "index.mjs"),
    path.join(base, "index.js"),
    path.join(base, "index.ts"),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

function analyzeColdStartAst(sourceText, filename) {
  const sf = ts.createSourceFile(
    filename,
    sourceText,
    ts.ScriptTarget.ES2022,
    true,
    filename.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : filename.endsWith(".ts") || filename.endsWith(".mts")
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS,
  );

  const imports = [];
  const eagerIntlInits = [];
  const eagerRegExpInits = [];
  const eagerTopLevelOps = [];

  function isFunctionLike(node) {
    return (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node)
    );
  }

  function scanTopLevel(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push(node.moduleSpecifier.text);
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require" &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      imports.push(node.arguments[0].text);
    }

    // Do not descend into function/method/arrow bodies (lazy, not cold-start eager)
    if (isFunctionLike(node)) return;

    if (ts.isNewExpression(node)) {
      const exprText = node.expression.getText(sf);
      if (exprText.startsWith("Intl.")) {
        eagerIntlInits.push({
          ctor: exprText,
          text: node.getText(sf).slice(0, 120),
          line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        });
      } else if (exprText === "RegExp") {
        eagerRegExpInits.push({
          kind: "new RegExp",
          text: node.getText(sf).slice(0, 120),
          line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        });
      }
    } else if (ts.isRegularExpressionLiteral(node)) {
      eagerRegExpInits.push({
        kind: "literal",
        text: node.getText(sf).slice(0, 120),
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      });
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const full = node.expression.getText(sf);
      if (
        full.endsWith(".readFileSync") ||
        full === "JSON.parse" ||
        full === "Buffer.from" ||
        full.endsWith(".compile") ||
        full.endsWith(".instantiateSync")
      ) {
        eagerTopLevelOps.push({
          op: full,
          line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        });
      }
    }

    ts.forEachChild(node, scanTopLevel);
  }

  for (const stmt of sf.statements) {
    scanTopLevel(stmt);
  }

  return { imports, eagerIntlInits, eagerRegExpInits, eagerTopLevelOps };
}

function makeStubModuleProxy() {
  const fn = function () {
    return makeStubModuleProxy();
  };
  return new Proxy(fn, {
    get(_target, prop) {
      if (prop === "__esModule") return true;
      if (prop === Symbol.toPrimitive) return () => "";
      if (prop === "then") return undefined;
      return makeStubModuleProxy();
    },
    construct(target, _args, newTarget) {
      if (
        newTarget &&
        newTarget !== target &&
        newTarget.prototype &&
        typeof newTarget.prototype === "object"
      ) {
        const instance = Object.create(newTarget.prototype);
        return new Proxy(instance, {
          get(t, prop, receiver) {
            if (prop in t) return Reflect.get(t, prop, receiver);
            if (prop === "then" || typeof prop === "symbol") return undefined;
            return makeStubModuleProxy();
          },
          set(t, prop, value) {
            t[prop] = value;
            return true;
          },
        });
      }
      return makeStubModuleProxy();
    },
  });
}

/**
 * Profile cold-start module evaluation cost:
 * - V8 parse + bytecode compile time (`parseCompileMs`) via fresh `vm.Script`
 * - Top-level module evaluation CPU time (`evalCpuMs`) in an isolated `vm.Context`
 * - Eager top-level `new Intl.*` and `RegExp` initializations
 * - Static/transitive module count (`moduleCount`)
 */
export function profileModuleColdStart({
  file = "module.mjs",
  sourceText = null,
  repoRoot = null,
} = {}) {
  const resolvedFile = file && fs.existsSync(file) ? path.resolve(file) : file || "module.mjs";
  const text =
    typeof sourceText === "string"
      ? sourceText
      : file && fs.existsSync(file)
        ? fs.readFileSync(file, "utf8")
        : "";

  const ast = analyzeColdStartAst(text, resolvedFile);

  // Count modules (entry + direct external imports + transitive local imports up to depth 5)
  const visitedModules = new Set([resolvedFile]);
  const externalImports = new Set();
  const queue = [{ filePath: resolvedFile, imports: ast.imports, depth: 0 }];

  while (queue.length > 0 && visitedModules.size < 200) {
    const { filePath, imports, depth } = queue.shift();
    for (const spec of imports) {
      if (spec.startsWith(".") || spec.startsWith("/")) {
        const local = resolveLocalImport(spec, filePath, repoRoot);
        if (local && !visitedModules.has(local)) {
          visitedModules.add(local);
          if (depth < 5) {
            try {
              const subText = fs.readFileSync(local, "utf8");
              const subAst = analyzeColdStartAst(subText, local);
              queue.push({ filePath: local, imports: subAst.imports, depth: depth + 1 });
            } catch {
              // ignore unreadable local file
            }
          }
        } else if (!local) {
          externalImports.add(spec);
        }
      } else {
        externalImports.add(spec);
      }
    }
  }

  const moduleCount = visitedModules.size + externalImports.size;
  const sourceBytes = Buffer.byteLength(text, "utf8");
  const estimatedV8ParseMs = +(sourceBytes / 15360).toFixed(3);

  const transpiled = ts.transpileModule(text, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
    fileName: normalizeTsFilename(resolvedFile),
  });

  const wrappedCode = `(function(exports, require, module, __filename, __dirname) {\n${transpiled.outputText}\n})`;

  const tParse0 = performance.now();
  const script = new vm.Script(wrappedCode, {
    filename: resolvedFile,
    ...(vm.constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER
      ? { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }
      : {}),
  });
  const parseCompileMs = performance.now() - tParse0;

  const exportsObj = {};
  const moduleObj = { exports: exportsObj };
  const sandboxRequire = (spec) => {
    if (spec.startsWith("node:")) {
      try {
        return hostRequire(spec);
      } catch {
        return makeStubModuleProxy();
      }
    }
    return makeStubModuleProxy();
  };

  const ctx = vm.createContext({
    console,
    process,
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Intl,
    RegExp,
    Math,
    Date,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    Uint8Array,
    Int32Array,
    Float64Array,
    ArrayBuffer,
    DataView,
    performance,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    globalThis: undefined,
  });
  ctx.globalThis = ctx;

  let evalCpuMs = 0;
  let evalError = null;
  const tEval0 = performance.now();
  try {
    const fn = script.runInContext(ctx);
    fn(exportsObj, sandboxRequire, moduleObj, resolvedFile, path.dirname(resolvedFile));
    evalCpuMs = performance.now() - tEval0;
  } catch (err) {
    evalCpuMs = performance.now() - tEval0;
    evalError = err?.message ?? String(err);
  }

  const totalColdStartMs = parseCompileMs + evalCpuMs;
  const coldStartRisk =
    totalColdStartMs >= 50 || ast.eagerIntlInits.length >= 4 || moduleCount >= 50
      ? "high"
      : totalColdStartMs >= 10 ||
          ast.eagerIntlInits.length >= 1 ||
          ast.eagerRegExpInits.length >= 5 ||
          moduleCount >= 15
        ? "moderate"
        : "low";

  return {
    file: resolvedFile,
    sourceBytes,
    parseCompileMs: +parseCompileMs.toFixed(4),
    evalCpuMs: +evalCpuMs.toFixed(4),
    totalColdStartMs: +totalColdStartMs.toFixed(4),
    estimatedV8ParseMs,
    moduleCount,
    localModulesVisited: visitedModules.size,
    externalImports: [...externalImports],
    eagerIntlInits: ast.eagerIntlInits,
    eagerRegExpInits: ast.eagerRegExpInits,
    eagerTopLevelOps: ast.eagerTopLevelOps,
    coldStartRisk,
    ...(evalError ? { evalError } : {}),
  };
}

// ============================================================================
// Blind Spot #12: Native N-API / WASM Scaling Model
// ============================================================================

const NATIVE_WASM_CATALOG = {
  sharp: {
    kind: "napi",
    defaultDimension: "megapixels",
    defaultUnit: "megapixels",
    complexity: "O(W * H)",
    patterns: [/\bfrom\s+["']sharp["']/, /\brequire\(\s*["']sharp["']\s*\)/, /"sharp"\s*:/],
  },
  resvg: {
    kind: "napi",
    defaultDimension: "nodes",
    defaultUnit: "nodes",
    complexity: "O(nodes + W * H)",
    patterns: [
      /\bfrom\s+["'](?:@resvg\/resvg-js|resvg)["']/,
      /\brequire\(\s*["'](?:@resvg\/resvg-js|resvg)["']\s*\)/,
      /"@resvg\/resvg-js"\s*:/,
      /"resvg"\s*:/,
    ],
  },
  "better-sqlite3": {
    kind: "napi",
    defaultDimension: "rows",
    defaultUnit: "rows",
    complexity: "O(log N) indexed / O(N) scan",
    patterns: [
      /\bfrom\s+["']better-sqlite3["']/,
      /\brequire\(\s*["']better-sqlite3["']\s*\)/,
      /"better-sqlite3"\s*:/,
    ],
  },
  "node-pty": {
    kind: "napi",
    defaultDimension: "bytes",
    defaultUnit: "bytes",
    complexity: "O(sessions) fork + O(bytes) stream",
    patterns: [
      /\bfrom\s+["']node-pty["']/,
      /\brequire\(\s*["']node-pty["']\s*\)/,
      /"node-pty"\s*:/,
    ],
  },
  "tree-sitter": {
    kind: "napi",
    defaultDimension: "bytes",
    defaultUnit: "bytes",
    complexity: "O(N) full parse / O(log N) incremental",
    patterns: [
      /\bfrom\s+["'](?:web-)?tree-sitter(?:-[a-z0-9-]+)?["']/,
      /\brequire\(\s*["'](?:web-)?tree-sitter(?:-[a-z0-9-]+)?["']\s*\)/,
      /"(?:web-)?tree-sitter"\s*:/,
    ],
  },
  ".wasm": {
    kind: "wasm",
    defaultDimension: "bytes",
    defaultUnit: "bytes",
    complexity: "O(bytes) boundary copy + O(N^alpha) compute",
    patterns: [
      /\.wasm\b/,
      /\bWebAssembly\.(?:instantiate|instantiateStreaming|compile|compileStreaming|Module|Instance)\b/,
    ],
  },
};

function normalizeDepName(depName) {
  const lower = String(depName || "")
    .toLowerCase()
    .trim();
  if (lower === "sharp") return "sharp";
  if (lower === "resvg" || lower.includes("resvg")) return "resvg";
  if (lower === "better-sqlite3" || lower.includes("sqlite")) return "better-sqlite3";
  if (lower === "node-pty" || lower === "pty") return "node-pty";
  if (lower === "tree-sitter" || lower.includes("tree-sitter")) return "tree-sitter";
  if (lower === ".wasm" || lower === "wasm" || lower.endsWith(".wasm")) return ".wasm";
  return lower || "unknown";
}

/**
 * Detect native N-API addons (`sharp`, `resvg`, `better-sqlite3`, `node-pty`,
 * `tree-sitter`) and WebAssembly (`.wasm` / `WebAssembly.*`) dependencies
 * from source text, file paths, or an array of `{ path?, source? }` entries.
 */
export function detectNativeAndWasmDeps(inputFilesOrSource) {
  const entries = [];

  if (typeof inputFilesOrSource === "string") {
    if (fs.existsSync(inputFilesOrSource) && fs.statSync(inputFilesOrSource).isFile()) {
      entries.push({
        path: inputFilesOrSource,
        source: fs.readFileSync(inputFilesOrSource, "utf8"),
      });
    } else {
      entries.push({ path: "<inline>", source: inputFilesOrSource });
    }
  } else if (Array.isArray(inputFilesOrSource)) {
    for (const item of inputFilesOrSource) {
      if (typeof item === "string") {
        if (fs.existsSync(item) && fs.statSync(item).isFile()) {
          entries.push({ path: item, source: fs.readFileSync(item, "utf8") });
        } else {
          entries.push({ path: "<inline>", source: item });
        }
      } else if (item && typeof item === "object") {
        const src =
          typeof item.source === "string"
            ? item.source
            : item.path && fs.existsSync(item.path)
              ? fs.readFileSync(item.path, "utf8")
              : "";
        entries.push({ path: item.path ?? "<inline>", source: src });
      }
    }
  } else if (inputFilesOrSource && typeof inputFilesOrSource === "object") {
    entries.push({ path: "package.json", source: JSON.stringify(inputFilesOrSource) });
  }

  const found = new Map();

  for (const entry of entries) {
    const src = entry.source || "";
    for (const [name, spec] of Object.entries(NATIVE_WASM_CATALOG)) {
      const matchedPatterns = [];
      for (const re of spec.patterns) {
        if (re.test(src) || (name === ".wasm" && entry.path.endsWith(".wasm"))) {
          matchedPatterns.push(re.source);
        }
      }
      if (matchedPatterns.length > 0) {
        const existing = found.get(name) ?? {
          name,
          kind: spec.kind,
          files: [],
          defaultDimension: spec.defaultDimension,
          defaultUnit: spec.defaultUnit,
          complexity: spec.complexity,
        };
        if (!existing.files.includes(entry.path)) existing.files.push(entry.path);
        found.set(name, existing);
      }
    }
  }

  const detected = [...found.values()];
  return {
    detected,
    hasNativeOrWasm: detected.length > 0,
    names: detected.map((d) => d.name),
  };
}

/**
 * Model native N-API / WASM scaling latency, memory footprint, and 1x/10x/100x
 * projections for `sharp`, `resvg`, `better-sqlite3`, `node-pty`, `tree-sitter`,
 * and `.wasm` workloads.
 */
export function modelNativeScaling(
  depName,
  { dimension = 1000, unit, indexed = true, incremental = false, alpha: customAlpha } = {},
) {
  const canonical = normalizeDepName(depName);
  const dim = Math.max(1, Number(dimension) || 1);

  let kind = canonical === ".wasm" ? "wasm" : "napi";
  let resolvedUnit = unit;
  let alpha = 1.0;
  let fixedOverheadMs = 1.0;
  let boundaryCrossingMs = 0.01;
  let variableCostMs = 0;
  let estimatedMemoryBytes = 0;
  let complexity = "O(N)";
  let notes = "";

  if (canonical === "sharp") {
    resolvedUnit = unit || "megapixels";
    fixedOverheadMs = 2.5;
    boundaryCrossingMs = 0.05;
    if (resolvedUnit === "width" || resolvedUnit === "px-edge") {
      alpha = 2.0;
      const mp = (dim * dim) / 1e6;
      variableCostMs = mp * 4.5;
      estimatedMemoryBytes = Math.round(dim * dim * 4 * 3);
      complexity = "O(W^2)";
    } else if (resolvedUnit === "pixels") {
      alpha = 1.0;
      const mp = dim / 1e6;
      variableCostMs = mp * 4.5;
      estimatedMemoryBytes = Math.round(dim * 4 * 3);
      complexity = "O(pixels)";
    } else {
      // megapixels
      alpha = 1.0;
      variableCostMs = dim * 4.5;
      estimatedMemoryBytes = Math.round(dim * 1e6 * 4 * 3);
      complexity = "O(megapixels)";
    }
    notes = "libvips native pipeline: scales with pixel area (W*H) plus 3x RGBA scratch buffers";
  } else if (canonical === "resvg") {
    resolvedUnit = unit || "nodes";
    fixedOverheadMs = 1.8;
    boundaryCrossingMs = 0.04;
    alpha = 1.0;
    if (resolvedUnit === "megapixels") {
      variableCostMs = dim * 6.0;
      estimatedMemoryBytes = Math.round(dim * 1e6 * 4 * 2);
      complexity = "O(megapixels)";
    } else {
      variableCostMs = dim * 0.015;
      estimatedMemoryBytes = Math.round(dim * 512 + 4 * 1024 * 1024);
      complexity = "O(nodes)";
    }
    notes = "Rust SVG rasterizer: scales linearly with SVG DOM nodes and target pixel area";
  } else if (canonical === "better-sqlite3") {
    resolvedUnit = unit || "rows";
    fixedOverheadMs = 0.05;
    boundaryCrossingMs = 0.008;
    if (indexed) {
      alpha = 0.15;
      variableCostMs = Math.log2(dim + 1) * 0.012;
      estimatedMemoryBytes = Math.round(Math.log2(dim + 1) * 4096);
      complexity = "O(log N)";
      notes = "Synchronous N-API B-tree index lookup; beware N+1 sync crossings on main thread";
    } else {
      alpha = 1.0;
      variableCostMs = dim * 0.002;
      estimatedMemoryBytes = Math.round(dim * 128);
      complexity = "O(N)";
      notes = "Full table scan across synchronous N-API SQLite binding; blocks event loop";
    }
  } else if (canonical === "node-pty") {
    resolvedUnit = unit || "bytes";
    fixedOverheadMs = 18.0; // forkpty + shell exec overhead
    boundaryCrossingMs = 0.02;
    alpha = 1.0;
    if (resolvedUnit === "sessions") {
      variableCostMs = dim * 18.0;
      fixedOverheadMs = 0;
      estimatedMemoryBytes = Math.round(dim * 2 * 1024 * 1024);
      complexity = "O(sessions)";
    } else {
      variableCostMs = (dim / 1024) * 0.0004;
      estimatedMemoryBytes = Math.round(dim * 2 + 65536);
      complexity = "O(bytes)";
    }
    notes = "Native forkpty spawn (~18ms) plus linear ANSI/IPC byte streaming overhead";
  } else if (canonical === "tree-sitter") {
    resolvedUnit = unit || "bytes";
    fixedOverheadMs = 0.4;
    boundaryCrossingMs = 0.02;
    if (incremental) {
      alpha = 0.2;
      variableCostMs = Math.log2(dim + 1) * 0.05;
      estimatedMemoryBytes = Math.round(dim * 8);
      complexity = "O(log N)";
      notes = "Incremental GLR re-parse reuses unchanged syntax subtrees";
    } else {
      alpha = 1.0;
      variableCostMs =
        resolvedUnit === "lines" || resolvedUnit === "loc" ? dim * 0.03 : dim * 0.0008;
      estimatedMemoryBytes = Math.round(
        (resolvedUnit === "lines" || resolvedUnit === "loc" ? dim * 40 : dim) * 12,
      );
      complexity = "O(N)";
      notes = "Full native C/WASM GLR parse scales linearly with source byte length";
    }
  } else if (canonical === ".wasm") {
    kind = "wasm";
    resolvedUnit = unit || "bytes";
    fixedOverheadMs = 4.0; // module compile/instantiate baseline
    alpha = typeof customAlpha === "number" ? customAlpha : 1.0;
    boundaryCrossingMs = (dim / 1024) * 0.0005 + 0.01;
    variableCostMs = Math.pow(dim / 1000, alpha) * 0.25;
    estimatedMemoryBytes = Math.max(65536, Math.round(dim * 2));
    complexity = alpha === 1 ? "O(N)" : `O(N^${alpha})`;
    notes = "WASM linear-memory copy across JS<->WASM boundary plus compute scaling";
  } else {
    resolvedUnit = unit || "items";
    alpha = typeof customAlpha === "number" ? customAlpha : 1.0;
    fixedOverheadMs = 0.5;
    boundaryCrossingMs = 0.01;
    variableCostMs = Math.pow(dim / 1000, alpha) * 0.5;
    estimatedMemoryBytes = Math.round(dim * 64);
    complexity = `O(N^${alpha})`;
    notes = "Generic native N-API scaling model";
  }

  const estimatedMs = fixedOverheadMs + boundaryCrossingMs + variableCostMs;
  const project = (mult) =>
    +(
      fixedOverheadMs +
      boundaryCrossingMs * Math.pow(mult, Math.min(1, alpha)) +
      variableCostMs * Math.pow(mult, alpha)
    ).toFixed(4);

  return {
    depName,
    canonicalName: canonical,
    kind,
    dimension: dim,
    unit: resolvedUnit,
    alpha,
    complexity,
    fixedOverheadMs: +fixedOverheadMs.toFixed(4),
    boundaryCrossingMs: +boundaryCrossingMs.toFixed(4),
    variableCostMs: +variableCostMs.toFixed(4),
    estimatedMs: +estimatedMs.toFixed(4),
    estimatedMemoryBytes,
    notes,
    projections: {
      "1x": project(1),
      "10x": project(10),
      "100x": project(100),
    },
  };
}
