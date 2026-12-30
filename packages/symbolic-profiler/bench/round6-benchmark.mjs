/**
 * Round 6 Benchmark: Package-Scale Slices, Selective Workspace Instrumentation,
 * Multi-Path Profile Composition, & Auto-Detected Async Client Proxies.
 *
 * 1. Benchmarks selective workspace-only instrumentation (`instrumentWorkspace: true`)
 *    vs full-bundle instrumentation across 3 real multi-file package slices.
 * 2. Benchmarks package-scale slices (`@kinloom/core` `emitCanonicalYaml`, `buildExcerpt`,
 *    and `@kinloom/server` zero-hint `prefetchEntitiesByKey`).
 * 3. Validates `profileMultiPath` composed `.cpuprofile` accuracy against real
 *    mixed-traffic V8 ground-truth runs (70% fast + 30% slow, and 60/30/10 3-path mix).
 */
import {
  bundleSlice,
  captureRealV8Profile,
  extractProfileHotspots,
  instrumentSource,
  loadUninstrumentedModule,
  profileMultiPath,
  profileTarget,
  validateCpuProfile,
} from "../src/index.mjs";

function extractUsedWorkspaceFiles(metafile) {
  const outKey = Object.keys(metafile?.outputs ?? {})[0];
  if (!outKey) return null;
  const outInputs = metafile.outputs[outKey]?.inputs ?? {};
  const used = new Set();
  for (const [f, info] of Object.entries(outInputs)) {
    const norm = f.replaceAll("\\", "/");
    if (info?.bytesInOutput > 0 && !/(?:^|\/)node_modules(?:\/|$)/.test(norm)) {
      used.add(norm);
    }
  }
  return used;
}

async function benchSelectiveInstrumentation() {
  const targets = [
    {
      name: "@kinloom/server payloadPolicy.ts (prefetchEntitiesByKey)",
      entryFile:
        "/home/tiberriver256/repos/kinloom/packages/server/src/services/wikiWrite/payloadPolicy.ts",
      exportName: "prefetchEntitiesByKey",
    },
    {
      name: "@kinloom/core compileArchive.ts (compileArchive)",
      entryFile: "/home/tiberriver256/repos/kinloom/packages/core/src/compileArchive.ts",
      exportName: "compileArchive",
    },
    {
      name: "@kinloom/core yamlCodec.ts (emitCanonicalYaml)",
      entryFile: "/home/tiberriver256/repos/kinloom/packages/core/src/yamlCodec.ts",
      exportName: "emitCanonicalYaml",
    },
  ];

  const rows = [];
  for (const t of targets) {
    const rawB = await bundleSlice({
      entryFile: t.entryFile,
      exportName: t.exportName,
      instrumentWorkspace: false,
    });
    const allowlist = extractUsedWorkspaceFiles(rawB.metafile);

    const tFull0 = performance.now();
    instrumentSource(rawB.bundledCode, "full-bundle.cjs");
    const fullInstMs = performance.now() - tFull0;

    const tSel0 = performance.now();
    const selB = await bundleSlice({
      entryFile: t.entryFile,
      exportName: t.exportName,
      instrumentWorkspace: true,
      instrumentAllowlist: allowlist,
    });
    const selBundleMs = performance.now() - tSel0;
    const selInstOnlyMs = selB.instrumented.instrumentationMs;

    rows.push({
      slice: t.name,
      modules: rawB.moduleCount,
      bundledLoc: rawB.bundledLoc,
      wsInstrumented: selB.instrumented.instrumentedFileCount,
      nmSkipped: selB.instrumented.skippedNodeModulesCount,
      fullInstMs: +fullInstMs.toFixed(1),
      selInstMs: +selInstOnlyMs.toFixed(1),
      selTotalMs: +selBundleMs.toFixed(1),
      instSpeedup: `${(fullInstMs / Math.max(1, selInstOnlyMs)).toFixed(2)}x`,
      e2eSpeedup: `${(fullInstMs / Math.max(1, selBundleMs)).toFixed(2)}x`,
    });
  }

  console.log("\n=== 1. Selective Workspace-Only Instrumentation Speedup ===\n");
  console.table(rows);
  return rows;
}

async function benchPackageScaleSlices() {
  const rows = [];

  // A. @kinloom/core yamlCodec.ts — emitCanonicalYaml (pulls in js-yaml + workspace helpers)
  {
    const file = "/home/tiberriver256/repos/kinloom/packages/core/src/yamlCodec.ts";
    const t0 = performance.now();
    const res = await profileTarget({
      file,
      exportName: "emitCanonicalYaml",
      initialInput: { id: "p_0", name: "Ada Lovelace", tags: ["a", "b"] },
      scaleSymbolicInput: (_t, n) => ({
        id: "archive",
        records: Array.from({ length: n }, (_, i) => ({
          id: `p_${i}`,
          name: `Person ${i}`,
          year: 1800 + i,
          notes: `Biography entry ${i}`,
        })),
      }),
      smallNs: [32, 64, 128],
      largeN: 256,
      maxSteps: 10,
      calibrationDurationMs: 60,
    });
    const elapsedMs = performance.now() - t0;

    rows.push({
      slice: "@kinloom/core emitCanonicalYaml",
      modules: res.bundle.moduleCount,
      wsInst: res.bundle.instrumentedFileCount ?? 1,
      nmSkip: res.bundle.skippedNodeModulesCount ?? 0,
      autoProxy: res.synthesis.asyncClientParams?.length ?? 0,
      globalAlpha: res.scaling.globalAlpha,
      predMs: res.projection.predictedLargeMs,
      topHotspot: res.projection.hotspots[0]?.fn ?? "-",
      totalMs: +elapsedMs.toFixed(0),
      validCpu: validateCpuProfile(res.cpuProfile).valid,
    });
  }

  // B. @kinloom/core domain/archiveSearch.ts — buildExcerpt (zero-hint!)
  {
    const file = "/home/tiberriver256/repos/kinloom/packages/core/src/domain/archiveSearch.ts";
    const t0 = performance.now();
    const res = await profileTarget({
      file,
      exportName: "buildExcerpt",
      smallNs: [32, 64, 128],
      largeN: 512,
      maxSteps: 12,
      calibrationDurationMs: 50,
    });
    const elapsedMs = performance.now() - t0;

    rows.push({
      slice: "@kinloom/core buildExcerpt (zero-hint)",
      modules: res.bundle.moduleCount,
      wsInst: res.bundle.instrumentedFileCount ?? 1,
      nmSkip: res.bundle.skippedNodeModulesCount ?? 0,
      autoProxy: res.synthesis.asyncClientParams?.length ?? 0,
      globalAlpha: res.scaling.globalAlpha,
      predMs: res.projection.predictedLargeMs,
      topHotspot: res.projection.hotspots[0]?.fn ?? "-",
      totalMs: +elapsedMs.toFixed(0),
      validCpu: validateCpuProfile(res.cpuProfile).valid,
    });
  }

  // C. @kinloom/server payloadPolicy.ts — prefetchEntitiesByKey (239 modules, ZERO-HINT async client proxy!)
  {
    const file =
      "/home/tiberriver256/repos/kinloom/packages/server/src/services/wikiWrite/payloadPolicy.ts";
    const t0 = performance.now();
    const res = await profileTarget({
      file,
      exportName: "prefetchEntitiesByKey",
      ioBoundary: { defaultDbMs: 5 },
      smallNs: [8, 16, 32],
      largeN: 64,
      maxSteps: 8,
      calibrationDurationMs: 50,
    });
    const elapsedMs = performance.now() - t0;

    rows.push({
      slice: "@kinloom/server prefetchEntitiesByKey (zero-hint proxy)",
      modules: res.bundle.moduleCount,
      wsInst: res.bundle.instrumentedFileCount ?? 1,
      nmSkip: res.bundle.skippedNodeModulesCount ?? 0,
      autoProxy: res.synthesis.asyncClientParams?.length ?? 0,
      globalAlpha: res.scaling.globalAlpha,
      predMs: res.projection.predictedTotalWallMs,
      topHotspot: res.projection.hotspots[0]?.fn ?? "-",
      totalMs: +elapsedMs.toFixed(0),
      validCpu: validateCpuProfile(res.cpuProfile).valid,
    });
  }

  console.log("\n=== 2. Package-Scale Slices & Zero-Hint Async Client Auto-Binding ===\n");
  console.table(rows);
  return rows;
}

async function benchMultiPathComposition() {
  const MIXED_ENDPOINT_SRC = `
    function fastCacheHit(items: string[]): number {
      return items.length > 0 ? items[0].length : 0;
    }

    function mediumLinearScan(items: string[]): number {
      let acc = 0;
      for (let i = 0; i < items.length; i++) {
        acc += items[i].charCodeAt(0) + items[i].length;
      }
      return acc;
    }

    function slowPairwiseDiff(items: string[]): number {
      let pairs = 0;
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          if (items[i].charCodeAt(0) === items[j].charCodeAt(0)) {
            pairs++;
          }
        }
      }
      return pairs;
    }

    export function handleMixedEndpoint(req: { tier: string; items: string[] }): number {
      if (req.tier === "reconcile") {
        return slowPairwiseDiff(req.items);
      }
      if (req.tier === "scan") {
        return mediumLinearScan(req.items);
      }
      return fastCacheHit(req.items);
    }
  `;

  const largeN = 400;
  const gtMod = loadUninstrumentedModule(MIXED_ENDPOINT_SRC, "mixed-endpoint.ts");
  const items = Array.from({ length: largeN }, (_, i) => `k_${(i * 17) % 23}_${i}`);

  const configs = [
    {
      name: "70% fast + 30% slow (2-path)",
      pathWeights: { fast: 0.7, worst: 0.3 },
      buildBatch: () => [
        ...Array.from({ length: 7 }, () => ({ tier: "cache", items })),
        ...Array.from({ length: 3 }, () => ({ tier: "reconcile", items })),
      ],
    },
    {
      name: "60% fast + 30% typical + 10% worst (3-path)",
      pathWeights: { fast: 0.6, typical: 0.3, worst: 0.1 },
      buildBatch: () => [
        ...Array.from({ length: 6 }, () => ({ tier: "cache", items })),
        ...Array.from({ length: 3 }, () => ({ tier: "scan", items })),
        ...Array.from({ length: 1 }, () => ({ tier: "reconcile", items })),
      ],
    },
  ];

  const rows = [];
  for (const cfg of configs) {
    const res = await profileMultiPath({
      sourceText: MIXED_ENDPOINT_SRC,
      filename: "mixed-endpoint.ts",
      exportName: "handleMixedEndpoint",
      initialInput: { tier: "cache", items: ["a", "b", "c", "d"] },
      scaleSymbolicInput: (tmpl, n) => ({
        tier: tmpl.tier,
        items: Array.from({ length: n }, (_, i) => `k_${(i * 17) % 23}_${i}`),
      }),
      smallNs: [32, 64, 128],
      largeN,
      pathWeights: cfg.pathWeights,
      maxSteps: 16,
      calibrationDurationMs: 60,
      targetTotalSamples: 500,
    });

    const batch = cfg.buildBatch();
    const gt = await captureRealV8Profile(
      () => {
        let acc = 0;
        for (const req of batch) acc += gtMod.handleMixedEndpoint(req);
        return acc;
      },
      { minDurationMs: 140, samplingIntervalUs: 50 },
    );
    const gtPerReqMs = +(gt.perCallMs / batch.length).toFixed(4);
    const gtHotspots = extractProfileHotspots(gt.profile).hotspots;

    const predTop = res.hotspots[0] ?? { fn: "-", pct: 0 };
    const gtTop = gtHotspots[0] ?? { fn: "-", pct: 0 };
    const relErrPct = +(
      (Math.abs(res.predictedTotalMs - gtPerReqMs) / Math.max(0.0001, gtPerReqMs)) *
      100
    ).toFixed(1);

    rows.push({
      workload: cfg.name,
      paths: res.paths.length,
      predMs: res.predictedTotalMs,
      gtMs: gtPerReqMs,
      relErrPct: `${relErrPct}%`,
      predTopFn: `${predTop.fn} (${predTop.pct}%)`,
      gtTopFn: `${gtTop.fn} (${gtTop.pct}%)`,
      topMatch: predTop.fn === gtTop.fn,
      validCpu: validateCpuProfile(res.cpuProfile).valid,
    });
  }

  console.log(
    "\n=== 3. Multi-Path Composed .cpuprofile vs Real Mixed-Traffic V8 Ground Truth ===\n",
  );
  console.table(rows);
  return rows;
}

await benchSelectiveInstrumentation();
await benchPackageScaleSlices();
await benchMultiPathComposition();
