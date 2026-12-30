import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  createSymbolicStream,
  createGeneratorTraceCollector,
  instrumentGeneratorAware,
  estimateStructuredCloneBytes,
  createWorkerBoundaryStubs,
  createHeterogeneousArray,
  describeArrayPolymorphism,
  profileModuleColdStart,
  detectNativeAndWasmDeps,
  modelNativeScaling,
} from "../src/runtime-extensions.mjs";

import {
  captureV8HeapProfile,
  extractHeapProfileHotspots,
  projectHeapPressure,
} from "../src/heap-and-ic-profiler.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ============================================================================
// Blind Spot #7: Generators & AsyncIterable / ReadableStream
// ============================================================================

test("#7 createSymbolicStream supports sync Iterable, AsyncIterable, getReader, and ReadableStream", async () => {
  // Sync iterable
  const syncStream = createSymbolicStream(["a", "b", "c"], { async: false });
  assert.deepEqual([...syncStream], ["a", "b", "c"]);
  assert.equal(syncStream.getStats().yielded, 3);
  assert.equal(syncStream.getStats().closed, true);

  // AsyncIterable via for-await
  const asyncStream = createSymbolicStream([10, 20, 30, 40], { async: true });
  const collected = [];
  for await (const item of asyncStream) {
    collected.push(item);
  }
  assert.deepEqual(collected, [10, 20, 30, 40]);
  assert.equal(asyncStream.getStats().yielded, 4);
  assert.equal(asyncStream.getStats().consumed, 4);

  // Web ReadableStream-like getReader()
  asyncStream.reset();
  const reader = asyncStream.getReader();
  assert.equal(asyncStream.locked, true);
  const readItems = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    readItems.push(value);
  }
  reader.releaseLock();
  assert.equal(asyncStream.locked, false);
  assert.deepEqual(readItems, [10, 20, 30, 40]);
  assert.equal(asyncStream.getStats().yielded, 4);

  // Real Web ReadableStream via toReadableStream()
  asyncStream.reset();
  const webStream = asyncStream.toReadableStream();
  const webReader = webStream.getReader();
  const webItems = [];
  while (true) {
    const { done, value } = await webReader.read();
    if (done) break;
    webItems.push(value);
  }
  assert.deepEqual(webItems, [10, 20, 30, 40]);
  assert.equal(asyncStream.getStats().yielded, 4);
});

test("#7 instrumentGeneratorAware instruments function*, async function*, yield*, and for-await without skipping * functions", async () => {
  const source = `
    export function* rangeGen(n: number) {
      for (let i = 0; i < n; i++) {
        yield i * 2;
      }
    }

    export function* delegatedGen(n: number) {
      yield* rangeGen(n);
      yield 999;
    }

    export async function* asyncTransform(stream: AsyncIterable<number>) {
      for await (const item of stream) {
        yield item + 1;
      }
    }

    export async function consumeAll(stream: AsyncIterable<number>) {
      const out: number[] = [];
      for await (const val of asyncTransform(stream)) {
        out.push(val);
      }
      return out;
    }
  `;

  const inst = instrumentGeneratorAware(source, "gen-sample.ts");
  assert.equal(inst.generators.length, 3);
  assert.deepEqual(
    inst.generators.map((g) => ({ name: g.name, isAsync: g.isAsync })),
    [
      { name: "rangeGen", isAsync: false },
      { name: "delegatedGen", isAsync: false },
      { name: "asyncTransform", isAsync: true },
    ],
  );
  assert.equal(inst.forAwaitLoops.length, 2);

  // Execute instrumented code inside a VM sandbox
  const collector = createGeneratorTraceCollector();
  const mod = { exports: {} };
  const ctx = vm.createContext({
    __SYM__: collector.__SYM__,
    exports: mod.exports,
    module: mod,
  });
  vm.runInContext(inst.code, ctx);

  // 1. Sync generator + yield* delegation
  const delegatedValues = [...mod.exports.delegatedGen(4)];
  assert.deepEqual(delegatedValues, [0, 2, 4, 6, 999]);
  assert.equal(collector.trace.genCalls.get("delegatedGen"), 1);
  assert.equal(collector.trace.genCalls.get("rangeGen"), 1);
  assert.equal(collector.trace.yieldsByFn.get("rangeGen"), 4);
  assert.equal(collector.trace.yieldsByFn.get("delegatedGen"), 5); // 4 delegated + 1 direct

  // 2. Async generator + for-await over symbolic stream
  collector.reset();
  const stream = createSymbolicStream([5, 10, 15], { async: true });
  const result = await mod.exports.consumeAll(stream);
  assert.deepEqual(Array.from(result), [6, 11, 16]);
  assert.equal(collector.trace.genCalls.get("asyncTransform"), 1);
  assert.equal(collector.trace.yieldsByFn.get("asyncTransform"), 3);
  assert.equal(collector.trace.forAwaitIterations, 6); // 3 in asyncTransform + 3 in consumeAll
  assert.equal(stream.getStats().yielded, 3);
});

// ============================================================================
// Blind Spot #8: Worker Threads / child_process / Web Worker Boundary
// ============================================================================

test("#8 createWorkerBoundaryStubs records spawns, structured-clone bytes, transferList zero-copy, and child_process IPC", async () => {
  const stubs = createWorkerBoundaryStubs({
    spawnCostMs: 25,
    cloneNsPerByte: 1.5,
    defaultWorkerExecMs: 4,
    handlers: {
      "worker.js": (msg) => ({ echo: msg.id }),
      "/usr/bin/tool": (args) => `ok:${args.join(",")}`,
    },
  });

  // 1. Worker spawn with workerData + postMessage (cloned buffer vs transferred buffer)
  const buf1 = new Uint8Array(4096);
  const worker = new stubs.Worker("worker.js", { workerData: { init: "hello" } });
  const received = [];
  worker.addEventListener("message", (ev) => received.push(ev.data));

  worker.postMessage({ id: 1, payload: buf1 }, worker.location.origin);
  const statsAfterClone = stubs.getStats();
  assert.equal(statsAfterClone.workerSpawns, 1);
  assert.equal(statsAfterClone.totalMessages, 1);
  assert.ok(
    statsAfterClone.totalCloneBytes >= 4096,
    "Cloned Uint8Array should count >= 4096 bytes",
  );

  // Transferred buffer should have near-zero clone bytes (handle overhead only)
  const buf2 = new Uint8Array(8192);
  const bytesTransferred = estimateStructuredCloneBytes({ payload: buf2 }, [buf2.buffer]);
  const bytesCloned = estimateStructuredCloneBytes({ payload: buf2 }, []);
  assert.ok(
    bytesTransferred < 100,
    `Expected transferred clone bytes < 100, got ${bytesTransferred}`,
  );
  assert.ok(
    bytesCloned >= 8192,
    `Expected non-transferred clone bytes >= 8192, got ${bytesCloned}`,
  );

  await Promise.resolve();
  assert.deepEqual(received, [{ echo: 1 }]);
  await worker.terminate();

  // 2. child_process.spawn, execFile, fork + IPC send
  const child = stubs.child_process.spawn("/usr/bin/tool", ["--fast"]);
  const spawnClosed = new Promise((resolve) => child.on("close", (code) => resolve(code)));
  assert.equal(await spawnClosed, 0);

  const execOut = await new Promise((resolve, reject) => {
    stubs.child_process.execFile("/usr/bin/tool", ["a", "b"], (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
  });
  assert.equal(execOut, "ok:a,b");

  const forked = stubs.child_process.fork("./sub.mjs");
  forked.send({ task: "compress", data: "x".repeat(500) });

  const finalStats = stubs.getStats();
  assert.equal(finalStats.spawns, 4); // 1 worker + 3 child_process
  assert.equal(finalStats.workerSpawns, 1);
  assert.equal(finalStats.childProcessSpawns, 3);
  assert.equal(finalStats.totalSpawnCostMs, 100); // 4 * 25ms
  assert.ok(finalStats.totalCloneBytes >= 4500);
  assert.ok(finalStats.totalWallTimeMs > 100);

  stubs.reset();
  assert.equal(stubs.getStats().spawns, 0);
});

// ============================================================================
// Blind Spot #9: V8 HeapProfiler Allocation Profiling
// ============================================================================

test("#9 captureV8HeapProfile captures live V8 per-function allocations and computes allocAlpha + GC risk", async () => {
  // Dedicated named allocators so V8 HeapProfiler attributes samples cleanly
  function linearAllocator(n) {
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = { idx: i, text: `payload_${i}_${"a".repeat(64)}` };
    }
    return out.length;
  }

  function quadraticAllocator(n) {
    const rows = [];
    for (let i = 0; i < n; i++) {
      const row = new Array(n);
      for (let j = 0; j < n; j++) {
        row[j] = { i, j, tag: "x" };
      }
      rows.push(row);
    }
    return rows.length;
  }

  // 1. Single-run live HeapProfiler capture
  const single = await captureV8HeapProfile(() => linearAllocator(2000), {
    samplingInterval: 4096,
    minDurationMs: 60,
  });
  assert.ok(single.iters >= 1);
  assert.ok(single.totalAllocatedBytes > 0, "Expected non-zero V8 allocated bytes");
  assert.ok(single.bytesPerIter > 0);
  assert.ok(single.hotspots.length > 0, "Expected non-empty heap hotspots");
  assert.ok(
    single.hotspots.some((h) => h.fn === "linearAllocator"),
    `Expected linearAllocator in hotspots, got: ${single.hotspots.map((h) => h.fn).join(", ")}`,
  );

  // 2. Multi-N live HeapProfiler scaling: linear vs quadratic
  const linearScaling = await captureV8HeapProfile(linearAllocator, {
    smallNs: [400, 800, 1600],
    largeN: 50000,
    samplingInterval: 4096,
    minDurationMs: 90,
  });
  assert.ok(
    linearScaling.allocAlpha >= 0.6 && linearScaling.allocAlpha <= 1.45,
    `Expected linear allocAlpha ~1.0, got ${linearScaling.allocAlpha}`,
  );
  assert.ok(linearScaling.projectedBytesAtLargeN > 0);
  assert.ok(["low", "moderate", "high", "critical"].includes(linearScaling.gcRisk));

  const quadScaling = await captureV8HeapProfile(quadraticAllocator, {
    smallNs: [40, 80, 160],
    largeN: 2000,
    samplingInterval: 4096,
    minDurationMs: 90,
  });
  assert.ok(
    quadScaling.allocAlpha >= 1.5 && quadScaling.allocAlpha <= 2.5,
    `Expected quadratic allocAlpha ~2.0, got ${quadScaling.allocAlpha}`,
  );
  assert.ok(
    quadScaling.gcRisk === "high" || quadScaling.gcRisk === "critical",
    `Expected high/critical GC risk for quadratic allocator at N=2000, got ${quadScaling.gcRisk} (${quadScaling.projectedMBAtLargeN} MB)`,
  );
});

test("#9 extractHeapProfileHotspots & projectHeapPressure unit tests", () => {
  // Synthetic profile using samples fallback (selfSize = 0)
  const syntheticProfile = {
    head: {
      id: 1,
      selfSize: 0,
      callFrame: { functionName: "(root)", url: "", lineNumber: -1 },
      children: [
        {
          id: 2,
          selfSize: 0,
          callFrame: { functionName: "buildAst", url: "file:///parser.mjs", lineNumber: 41 },
          children: [],
        },
        {
          id: 3,
          selfSize: 0,
          callFrame: { functionName: "cloneNode", url: "file:///parser.mjs", lineNumber: 88 },
          children: [],
        },
      ],
    },
    samples: [
      { nodeId: 2, size: 65536 },
      { nodeId: 2, size: 32768 },
      { nodeId: 3, size: 16384 },
    ],
  };

  const { hotspots, totalAllocatedBytes } = extractHeapProfileHotspots(syntheticProfile);
  assert.equal(totalAllocatedBytes, 65536 + 32768 + 16384);
  assert.equal(hotspots[0].fn, "buildAst");
  assert.equal(hotspots[0].bytes, 98304);
  assert.equal(hotspots[0].location, "file:///parser.mjs:42");

  const proj = projectHeapPressure({
    allocPoints: [
      { n: 100, bytes: 100_000 },
      { n: 200, bytes: 400_000 },
      { n: 400, bytes: 1_600_000 },
    ],
    largeN: 4000,
  });
  assert.ok(Math.abs(proj.allocAlpha - 2.0) < 0.01);
  assert.equal(proj.gcRisk, "critical");
  assert.equal(proj.majorGcRisk, true);
  assert.ok(proj.projectedMBAtLargeN > 140);
});

// ============================================================================
// Blind Spot #10: Heterogeneous Union-Element Scaling (V8 Megamorphism)
// ============================================================================

test("#10 createHeterogeneousArray cycles across distinct object shapes to surface V8 megamorphism", () => {
  // Default 6 union variants -> megamorphic (>= 5 shapes)
  const mega = createHeterogeneousArray(null, 60);
  assert.equal(mega.length, 60);
  const megaInfo = describeArrayPolymorphism(mega);
  assert.equal(megaInfo.uniqueShapes, 6);
  assert.equal(megaInfo.icState, "megamorphic");

  // Custom 5 template variants
  const variants = [
    { kind: "a", id: 0, alpha: 1 },
    { kind: "b", id: 0, beta: "str", flag: true },
    { kind: "c", id: 0, gamma: [1, 2], extra: 3 },
    { kind: "d", id: 0, delta: 9.5, nested: { x: 1 } },
    { kind: "e", id: 0, epsilon: false, count: 7, label: "e" },
  ];
  const roundRobin = createHeterogeneousArray(variants, 25, { pattern: "round-robin" });
  assert.equal(roundRobin.length, 25);
  assert.equal(roundRobin[0].kind, "a");
  assert.equal(roundRobin[1].kind, "b");
  assert.equal(roundRobin[5].kind, "a");
  assert.equal(roundRobin[5].id, 5);
  assert.equal(describeArrayPolymorphism(roundRobin).icState, "megamorphic");

  // Shuffled is deterministic for a given seed
  const s1 = createHeterogeneousArray(variants, 20, { pattern: "shuffled", seed: 123 });
  const s2 = createHeterogeneousArray(variants, 20, { pattern: "shuffled", seed: 123 });
  assert.deepEqual(s1, s2);

  // Monomorphic vs polymorphic classification
  const mono = createHeterogeneousArray([{ kind: "only", id: 0 }], 10);
  assert.equal(describeArrayPolymorphism(mono).icState, "monomorphic");

  const poly = createHeterogeneousArray(variants.slice(0, 3), 12);
  assert.equal(describeArrayPolymorphism(poly).icState, "polymorphic");
});

// ============================================================================
// Blind Spot #11: Cold-Start Module Evaluation Profiling
// ============================================================================

test("#11 profileModuleColdStart measures parse/compile time, eval CPU, eager Intl/RegExp inits, and module count", () => {
  const heavyColdStartSource = `
    import path from "node:path";
    import { something } from "external-pkg-a";
    import { other } from "external-pkg-b";

    const fmtDate = new Intl.DateTimeFormat("en-US", { dateStyle: "full" });
    const fmtNum = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
    const reEmail = new RegExp("^[^@]+@[^@]+\\\\.[^@]+$");
    const reSlug = /^[a-z0-9-]+$/;

    // Eager top-level CPU loop
    let sum = 0;
    for (let i = 0; i < 50000; i++) {
      sum += (i * 3) % 7;
    }

    // Lazy function-scoped Intl/RegExp should NOT be counted as eager top-level init
    export function lazyHelper() {
      const lazyIntl = new Intl.Collator("en");
      const lazyRe = /foo/;
      return { lazyIntl, lazyRe, sum, fmtDate, fmtNum, reEmail, reSlug };
    }
  `;

  const report = profileModuleColdStart({
    file: "heavy-cold-start.ts",
    sourceText: heavyColdStartSource,
  });

  assert.ok(report.sourceBytes > 0);
  assert.ok(report.parseCompileMs >= 0);
  assert.ok(report.evalCpuMs >= 0);
  assert.ok(report.totalColdStartMs >= report.parseCompileMs);
  assert.equal(report.eagerIntlInits.length, 2);
  assert.equal(report.eagerRegExpInits.length, 2);
  assert.equal(report.moduleCount, 4); // entry + node:path + external-pkg-a + external-pkg-b
  assert.ok(["moderate", "high"].includes(report.coldStartRisk));
  assert.equal(report.evalError, undefined);

  // Also test profiling a real file on disk
  const realFile = path.resolve(__dirname, "../src/scaling.mjs");
  const diskReport = profileModuleColdStart({ file: realFile });
  assert.ok(diskReport.sourceBytes > 1000);
  assert.ok(diskReport.parseCompileMs >= 0);
  assert.ok(diskReport.moduleCount >= 1);
  assert.equal(diskReport.evalError, undefined);
});

// ============================================================================
// Blind Spot #12: Native N-API / WASM Scaling Model
// ============================================================================

test("#12 detectNativeAndWasmDeps & modelNativeScaling cover sharp, resvg, better-sqlite3, node-pty, tree-sitter, .wasm", () => {
  const sampleSources = [
    {
      path: "image.ts",
      source: `import sharp from "sharp"; import { Resvg } from "@resvg/resvg-js";`,
    },
    {
      path: "db-and-pty.ts",
      source: `const Database = require("better-sqlite3"); import pty from "node-pty";`,
    },
    {
      path: "parse-wasm.ts",
      source: `import Parser from "tree-sitter"; const mod = await WebAssembly.instantiate(bytes); const url = "./kernel.wasm";`,
    },
  ];

  const detection = detectNativeAndWasmDeps(sampleSources);
  assert.equal(detection.hasNativeOrWasm, true);
  for (const expected of ["sharp", "resvg", "better-sqlite3", "node-pty", "tree-sitter", ".wasm"]) {
    assert.ok(detection.names.includes(expected), `Expected ${expected} to be detected`);
  }

  // sharp: width scales quadratically (O(W^2)), megapixels scales linearly
  const sharpWidth = modelNativeScaling("sharp", { dimension: 2000, unit: "width" });
  assert.equal(sharpWidth.alpha, 2.0);
  assert.ok(sharpWidth.projections["10x"] > sharpWidth.projections["1x"] * 50);

  const sharpMp = modelNativeScaling("sharp", { dimension: 12, unit: "megapixels" });
  assert.equal(sharpMp.alpha, 1.0);
  assert.ok(sharpMp.estimatedMemoryBytes > 100_000_000);

  // resvg
  const resvgModel = modelNativeScaling("@resvg/resvg-js", { dimension: 5000, unit: "nodes" });
  assert.equal(resvgModel.canonicalName, "resvg");
  assert.equal(resvgModel.alpha, 1.0);
  assert.ok(resvgModel.estimatedMs > 50);

  // better-sqlite3: indexed O(log N) vs unindexed scan O(N)
  const sqliteIndexed = modelNativeScaling("better-sqlite3", {
    dimension: 100000,
    unit: "rows",
    indexed: true,
  });
  const sqliteScan = modelNativeScaling("better-sqlite3", {
    dimension: 100000,
    unit: "rows",
    indexed: false,
  });
  assert.ok(sqliteIndexed.alpha < 0.5);
  assert.equal(sqliteScan.alpha, 1.0);
  assert.ok(sqliteScan.estimatedMs > sqliteIndexed.estimatedMs * 10);

  // node-pty
  const ptyModel = modelNativeScaling("node-pty", { dimension: 65536, unit: "bytes" });
  assert.ok(ptyModel.fixedOverheadMs >= 15);

  // tree-sitter: full vs incremental
  const tsFull = modelNativeScaling("tree-sitter", {
    dimension: 50000,
    unit: "bytes",
    incremental: false,
  });
  const tsInc = modelNativeScaling("tree-sitter", {
    dimension: 50000,
    unit: "bytes",
    incremental: true,
  });
  assert.equal(tsFull.alpha, 1.0);
  assert.ok(tsInc.alpha < 0.5);
  assert.ok(tsFull.estimatedMs > tsInc.estimatedMs);

  // .wasm
  const wasmModel = modelNativeScaling("kernel.wasm", { dimension: 1048576, unit: "bytes" });
  assert.equal(wasmModel.canonicalName, ".wasm");
  assert.equal(wasmModel.kind, "wasm");
  assert.ok(wasmModel.boundaryCrossingMs > 0);
  assert.ok(wasmModel.projections["100x"] > wasmModel.projections["10x"]);
});
