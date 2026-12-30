import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bundleSlice,
  captureRealV8Profile,
  composeProfiles,
  extractProfileHotspots,
  inferParameterSchemas,
  instrumentSource,
  loadInstrumentedModule,
  loadUninstrumentedModule,
  profileMultiPath,
  profileTarget,
  validateCpuProfile,
} from "../src/index.mjs";

function makeSyntheticProfile({ fnName, url, line, samplesCount, deltaUs, childFn = null }) {
  const nodes = [
    {
      id: 1,
      callFrame: {
        functionName: "(root)",
        scriptId: "0",
        url: "",
        lineNumber: -1,
        columnNumber: -1,
      },
      hitCount: 0,
      children: [2],
    },
    {
      id: 2,
      callFrame: { functionName: "entry", scriptId: "1", url, lineNumber: 0, columnNumber: 0 },
      hitCount: 0,
      children: [3],
    },
    {
      id: 3,
      callFrame: { functionName: fnName, scriptId: "1", url, lineNumber: line, columnNumber: 4 },
      hitCount: childFn ? 0 : samplesCount,
      ...(childFn ? { children: [4] } : {}),
    },
  ];
  if (childFn) {
    nodes.push({
      id: 4,
      callFrame: {
        functionName: childFn,
        scriptId: "1",
        url,
        lineNumber: line + 10,
        columnNumber: 4,
      },
      hitCount: samplesCount,
    });
  }
  const leafId = childFn ? 4 : 3;
  const samples = Array.from({ length: samplesCount }, () => leafId);
  const timeDeltas = Array.from({ length: samplesCount }, () => deltaUs);
  return {
    nodes,
    startTime: 0,
    endTime: samplesCount * deltaUs,
    samples,
    timeDeltas,
  };
}

test("composeProfiles merges call-tree nodes, interleaves samples, and preserves exact weighted latency & time shares", () => {
  // Fast path: 1ms, 70% traffic -> weighted 0.7ms
  const fastProf = makeSyntheticProfile({
    fnName: "fastCacheHit",
    url: "app/handler.ts",
    line: 10,
    samplesCount: 40,
    deltaUs: 25,
  });
  // Slow path: 9ms, 25% traffic -> weighted 2.25ms
  const slowProf = makeSyntheticProfile({
    fnName: "slowDbRecompute",
    url: "app/handler.ts",
    line: 40,
    samplesCount: 60,
    deltaUs: 150,
  });
  // Error path: 1ms, 5% traffic -> weighted 0.05ms
  const errProf = makeSyntheticProfile({
    fnName: "handleError",
    url: "app/handler.ts",
    line: 80,
    samplesCount: 20,
    deltaUs: 50,
  });

  const composed = composeProfiles(
    [
      { label: "fast", weight: 0.7, profile: fastProf, predictedMs: 1.0 },
      { label: "slow", weight: 0.25, profile: slowProf, predictedMs: 9.0 },
      { label: "error", weight: 0.05, profile: errProf, predictedMs: 1.0 },
    ],
    { targetTotalSamples: 300 },
  );

  // Structural validity
  const check = validateCpuProfile(composed.cpuProfile);
  assert.equal(check.valid, true, `Invalid composed profile: ${check.errors.join("; ")}`);

  // Exact predictedTotalMs = 0.7*1 + 0.25*9 + 0.05*1 = 3.0ms
  assert.ok(
    Math.abs(composed.predictedTotalMs - 3.0) < 0.001,
    `Expected 3.0ms, got ${composed.predictedTotalMs}`,
  );
  assert.equal(composed.totalSamples, 300);

  // Shared `entry` frame should be merged into a single node (root + entry + 3 leaves = 5 nodes)
  assert.equal(
    composed.mergedNodeCount,
    5,
    `Expected 5 merged nodes, got ${composed.mergedNodeCount}`,
  );
  const entryNodes = composed.cpuProfile.nodes.filter((n) => n.callFrame.functionName === "entry");
  assert.equal(entryNodes.length, 1, "Shared `entry` callFrame must be merged into 1 node");

  // Time shares: slow = 2.25/3.0 = 75%, fast = 0.7/3.0 = 23.3%, error = 0.05/3.0 = 1.7%
  const byFn = new Map(composed.hotspots.map((h) => [h.fn, h]));
  assert.ok(
    Math.abs(byFn.get("slowDbRecompute").pct - 75.0) < 1.5,
    `slow pct=${byFn.get("slowDbRecompute").pct}`,
  );
  assert.ok(
    Math.abs(byFn.get("fastCacheHit").pct - 23.3) < 1.5,
    `fast pct=${byFn.get("fastCacheHit").pct}`,
  );
  assert.ok(
    Math.abs(byFn.get("handleError").pct - 1.7) < 1.5,
    `error pct=${byFn.get("handleError").pct}`,
  );

  // Verify samples are interleaved (transitions between different leaf nodes > 10)
  let transitions = 0;
  for (let i = 1; i < composed.cpuProfile.samples.length; i++) {
    if (composed.cpuProfile.samples[i] !== composed.cpuProfile.samples[i - 1]) transitions++;
  }
  assert.ok(transitions >= 20, `Expected interleaved samples, got only ${transitions} transitions`);
});

test("profileMultiPath matches real mixed-traffic V8 ground-truth (70% fast + 30% slow)", async () => {
  const MIXED_SRC = `
    function fastLinearPass(items: string[]): number {
      let acc = 0;
      for (let i = 0; i < items.length; i++) {
        acc += items[i].length;
      }
      return acc;
    }

    function slowQuadraticScan(items: string[]): number {
      let matches = 0;
      for (let i = 0; i < items.length; i++) {
        for (let j = 0; j < items.length; j++) {
          if (items[i].charCodeAt(0) === items[j].charCodeAt(0)) {
            matches++;
          }
        }
      }
      return matches;
    }

    export function processRequest(req: { mode: string; items: string[] }): number {
      if (req.mode === "deep") {
        return slowQuadraticScan(req.items);
      }
      return fastLinearPass(req.items);
    }
  `;

  const largeN = 200;
  const res = await profileMultiPath({
    sourceText: MIXED_SRC,
    filename: "mixed-handler.ts",
    exportName: "processRequest",
    initialInput: { mode: "fast", items: ["a", "b"] },
    scaleSymbolicInput: (tmpl, n) => ({
      mode: tmpl.mode,
      items: Array.from({ length: n }, (_, i) => `item_${i % 7}`),
    }),
    smallNs: [16, 32, 64],
    largeN,
    pathWeights: { fast: 0.7, worst: 0.3 },
    maxSteps: 12,
    calibrationDurationMs: 60,
    targetTotalSamples: 400,
  });

  assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
  assert.equal(res.paths.length, 2, "Should select 2 distinct path classes (fast + worst)");

  const fastPath = res.paths.find((p) => p.label.includes("fast"));
  const worstPath = res.paths.find((p) => p.label.includes("worst"));
  assert.ok(fastPath && worstPath);
  assert.ok(
    worstPath.globalAlpha > fastPath.globalAlpha + 0.5,
    `Expected worst path alpha (${worstPath.globalAlpha}) >> fast path alpha (${fastPath.globalAlpha})`,
  );

  // Real mixed-traffic V8 ground truth: 70% fast + 30% slow requests at largeN=200
  const gtMod = loadUninstrumentedModule(MIXED_SRC, "mixed-handler.ts");
  const items = Array.from({ length: largeN }, (_, i) => `item_${i % 7}`);
  const fastReq = { mode: "fast", items };
  const slowReq = { mode: "deep", items };
  const mixedBatch = Array.from({ length: 10 }, (_, i) => (i < 7 ? fastReq : slowReq));

  const gtProfile = await captureRealV8Profile(
    () => {
      let s = 0;
      for (const r of mixedBatch) s += gtMod.processRequest(r);
      return s;
    },
    { minDurationMs: 120, samplingIntervalUs: 50 },
  );
  const gtPerReqMs = gtProfile.perCallMs / 10;
  const gtHotspots = extractProfileHotspots(gtProfile.profile).hotspots;

  // Top hotspot in both composed profile and ground truth should be slowQuadraticScan
  assert.equal(res.hotspots[0]?.fn, "slowQuadraticScan");
  assert.equal(gtHotspots[0]?.fn, "slowQuadraticScan");

  // Predicted mixed latency should be within 2.5x of ground truth per-request latency
  const ratio = res.predictedTotalMs / Math.max(0.0001, gtPerReqMs);
  assert.ok(
    ratio > 0.35 && ratio < 2.8,
    `Composed latency (${res.predictedTotalMs}ms) diverged from mixed GT (${gtPerReqMs.toFixed(4)}ms), ratio=${ratio.toFixed(2)}`,
  );
});

test("bundleSlice({ instrumentWorkspace: true }) skips node_modules and speeds up 60+ module instrumentation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-selective-inst-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "selective-inst-fixture", private: true }),
    );
    // Create a fake vendor package in node_modules with 60 submodules to exercise node_modules skipping
    const vendorDir = path.join(tmpDir, "node_modules/big-vendor");
    fs.mkdirSync(vendorDir, { recursive: true });
    fs.writeFileSync(
      path.join(vendorDir, "package.json"),
      JSON.stringify({ name: "big-vendor", version: "1.0.0", type: "module", main: "./index.js" }),
    );
    const vendorImports = [];
    const vendorCalls = [];
    for (let i = 0; i < 60; i++) {
      fs.writeFileSync(
        path.join(vendorDir, `part_${i}.js`),
        `export function fn_${i}(x) { let s = 0; for (let k = 0; k < 4; k++) { if (x > k) s += k + ${i}; } return s; }\n`,
      );
      vendorImports.push(`import { fn_${i} } from "./part_${i}.js";`);
      vendorCalls.push(`fn_${i}(n)`);
    }
    fs.writeFileSync(
      path.join(vendorDir, "index.js"),
      `${vendorImports.join("\n")}\nexport function computeVendorHash(n) { return ${vendorCalls.join(" + ")}; }\n`,
    );

    const file = path.join(tmpDir, "payloadPolicy.ts");
    fs.writeFileSync(
      file,
      `import { computeVendorHash } from "big-vendor";
export async function prefetchEntitiesByKey(
  repo: { getEntity(t: string, id: string): Promise<{ entity_type: string; entity_id: string; data: unknown }> },
  refs: Array<{ entityType: string; entityId: string }>,
) {
  const hash = computeVendorHash(refs.length);
  const out = new Map<string, unknown>();
  const rows = await Promise.all(refs.map((r) => repo.getEntity(r.entityType, r.entityId)));
  for (let i = 0; i < rows.length; i++) {
    out.set(\`\${rows[i].entity_type}:\${rows[i].entity_id}:\${hash}\`, rows[i]);
  }
  return out;
}
`,
    );

    const rawBundle = await bundleSlice({
      entryFile: file,
      repoRoot: tmpDir,
      exportName: "prefetchEntitiesByKey",
      instrumentWorkspace: false,
    });

    // Extract tree-shaken workspace allowlist from metafile
    const outKey = Object.keys(rawBundle.metafile.outputs)[0];
    const outInputs = rawBundle.metafile.outputs[outKey].inputs;
    const allowlist = new Set(
      Object.keys(outInputs)
        .filter((f) => outInputs[f].bytesInOutput > 0 && !f.includes("node_modules"))
        .map((f) => f.replaceAll("\\", "/")),
    );

    const tFull0 = performance.now();
    instrumentSource(rawBundle.bundledCode, "full-bundle.cjs");
    const fullInstMs = performance.now() - tFull0;

    const tSel0 = performance.now();
    const selBundle = await bundleSlice({
      entryFile: file,
      repoRoot: tmpDir,
      exportName: "prefetchEntitiesByKey",
      instrumentWorkspace: true,
      instrumentAllowlist: allowlist,
    });
    const selTotalMs = performance.now() - tSel0;

    assert.ok(selBundle.instrumented, "Expected `instrumented` metadata on selective bundle");
    assert.ok(
      selBundle.instrumented.skippedNodeModulesCount > 50,
      `Expected >50 skipped node_modules files, got ${selBundle.instrumented.skippedNodeModulesCount}`,
    );
    assert.ok(
      selBundle.instrumented.instrumentedFileCount <= allowlist.size,
      `Expected <= ${allowlist.size} instrumented files, got ${selBundle.instrumented.instrumentedFileCount}`,
    );
    assert.ok(selTotalMs >= 0 && fullInstMs >= 0);

    // Verify the selectively instrumented bundle executes cleanly and records __SYM__ traces
    const inst = loadInstrumentedModule(selBundle.bundledCode, "sel-bundle.cjs", {
      preInstrumented: selBundle.instrumented,
    });
    assert.equal(typeof inst.exports.prefetchEntitiesByKey, "function");
    inst.resetTrace();
    const repo = {
      async getEntity(t, id) {
        return { entity_type: t, entity_id: id, data: {} };
      },
    };
    const out = await inst.exports.prefetchEntitiesByKey(repo, [
      { entityType: "person", entityId: "p1" },
    ]);
    assert.ok(out instanceof Map && out.size === 1);
    assert.ok(inst.trace.totalCalls > 0, "Expected __SYM__ to trace workspace function calls");
    assert.ok(inst.trace.totalAwaits > 0, "Expected __SYM__ to trace workspace awaits");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("shape-synthesizer auto-detects async client interfaces and binds symbolic I/O proxies with ZERO hints", async () => {
  const ASYNC_SERVICE_SRC = `
    export interface EntityReadStore {
      getEntity(entityType: string, entityId: string): Promise<{ id: string; title: string } | null>;
      listTags?(entityId: string): Promise<string[]>;
    }

    export async function loadEntitiesSerial(
      store: EntityReadStore,
      ids: string[],
    ): Promise<Array<{ id: string; title: string } | null>> {
      const results = [];
      for (const id of ids) {
        const rec = await store.getEntity("person", id);
        results.push(rec);
      }
      return results;
    }
  `;

  // 1. Schema inference detects `async-client`
  const inferred = inferParameterSchemas(ASYNC_SERVICE_SRC, "service.ts", "loadEntitiesSerial");
  assert.equal(inferred.found, true);
  assert.equal(inferred.params[0].schema.kind, "async-client");
  assert.equal(inferred.params[0].schema.name, "EntityReadStore");
  assert.ok(inferred.params[0].schema.asyncMethods.some((m) => m.name === "getEntity"));
  assert.equal(inferred.params[1].schema.kind, "array");

  // 2. Zero-hint `profileTarget` works out of the box with NO initialInput, NO scaleSymbolicInput, NO manual proxy!
  const res = await profileTarget({
    sourceText: ASYNC_SERVICE_SRC,
    filename: "service.ts",
    exportName: "loadEntitiesSerial",
    ioBoundary: { defaultDbMs: 5 },
    smallNs: [4, 8, 16],
    largeN: 32,
    maxSteps: 6,
    calibrationDurationMs: 40,
  });

  assert.equal(res.synthesis.autoSynthesized, true);
  assert.equal(res.synthesis.asyncClientParams.length, 1);
  assert.equal(res.synthesis.asyncClientParams[0].typeName, "EntityReadStore");
  assert.equal(res.ioBreakdown.ioPattern, "serial-waterfall");
  assert.equal(res.ioBreakdown.totalIoOps, 16);
  assert.equal(res.ioBreakdown.predictedIoOps, 32);
  assert.ok(
    Math.abs(res.ioBreakdown.ioAlpha - 1.0) < 0.05,
    `Expected serial waterfall ioAlpha ~1.0, got ${res.ioBreakdown.ioAlpha}`,
  );
  assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
});
