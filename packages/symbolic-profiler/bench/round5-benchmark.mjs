/**
 * Round 5 Benchmark: Async, Promise, & Symbolic I/O Boundary Profiling
 *
 * Benchmarks 5 async targets (2 controlled serial-vs-parallel workloads + 3 real
 * 200+ module Kinloom server async services bundled via esbuild) and validates
 * predicted combined CPU + I/O wall-time & wallAlpha against real setTimeout-
 * simulated RTT ground-truth executions.
 */
import {
  bundleSlice,
  createIoBoundary,
  loadUninstrumentedModule,
  makeMultiArg,
  profileTarget,
  validateCpuProfile,
} from "../src/index.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function measureRealWallAlpha(fnAtN, nSmall, nLarge) {
  // Warmup once
  await fnAtN(nSmall);
  const t1 = performance.now();
  await fnAtN(nSmall);
  const msSmall = performance.now() - t1;

  const t2 = performance.now();
  await fnAtN(nLarge);
  const msLarge = performance.now() - t2;

  const alpha =
    Math.log(Math.max(0.01, msLarge) / Math.max(0.01, msSmall)) / Math.log(nLarge / nSmall);
  return {
    msSmall: +msSmall.toFixed(2),
    msLarge: +msLarge.toFixed(2),
    alpha: +alpha.toFixed(3),
  };
}

const WATERFALL_SRC = `
  export async function fetchSerial(ids: string[]) {
    const out = [];
    for (const id of ids) {
      const res = await fetch("https://api.internal/item/" + id);
      const data = await res.json();
      out.push(data.id ?? id);
    }
    return out;
  }

  export async function fetchParallel(ids: string[]) {
    return await Promise.all(
      ids.map(async (id) => {
        const res = await fetch("https://api.internal/item/" + id);
        const data = await res.json();
        return data.id ?? id;
      }),
    );
  }
`;

async function runBenchmarks() {
  const results = [];

  // -------------------------------------------------------------------------
  // 1. Serial Await Waterfall (O(N) wall-time)
  // -------------------------------------------------------------------------
  {
    const rttMs = 6;
    const smallNs = [4, 8, 16];
    const largeN = 32;
    const res = await profileTarget({
      sourceText: WATERFALL_SRC,
      filename: "waterfall.ts",
      exportName: "fetchSerial",
      ioBoundary: { defaultRttMs: rttMs },
      initialInput: ["id_0", "id_1"],
      scaleSymbolicInput: (_t, n) => Array.from({ length: n }, (_, i) => `id_${i}`),
      smallNs,
      largeN,
      maxSteps: 6,
      calibrationDurationMs: 40,
    });

    const gtMod = loadUninstrumentedModule(WATERFALL_SRC, "waterfall.ts", {
      extraGlobals: {
        fetch: async (url) => {
          await sleep(rttMs);
          return {
            ok: true,
            status: 200,
            async json() {
              return { id: url };
            },
          };
        },
      },
    });
    const gt = await measureRealWallAlpha(
      (n) => gtMod.fetchSerial(Array.from({ length: n }, (_, i) => `id_${i}`)),
      16,
      largeN,
    );

    results.push({
      name: "fetchSerial (O(N) waterfall)",
      modules: res.bundle.moduleCount,
      pattern: res.ioBreakdown.ioPattern,
      ioOps: `${res.ioBreakdown.totalIoOps}->${res.ioBreakdown.predictedIoOps}`,
      serialDepth: res.ioBreakdown.serialAwaitDepth,
      parBatches: res.ioBreakdown.parallelBatches,
      predWallMs: res.ioBreakdown.predictedTotalWallMs,
      gtWallMs: gt.msLarge,
      predAlpha: res.ioBreakdown.wallAlpha,
      gtAlpha: gt.alpha,
      alphaErr: +Math.abs(res.ioBreakdown.wallAlpha - gt.alpha).toFixed(3),
      validCpu: validateCpuProfile(res.cpuProfile).valid,
    });
  }

  // -------------------------------------------------------------------------
  // 2. Concurrent Promise.all (O(1) wall-time)
  // -------------------------------------------------------------------------
  {
    const rttMs = 6;
    const smallNs = [4, 8, 16];
    const largeN = 32;
    const res = await profileTarget({
      sourceText: WATERFALL_SRC,
      filename: "parallel.ts",
      exportName: "fetchParallel",
      ioBoundary: { defaultRttMs: rttMs },
      initialInput: ["id_0", "id_1"],
      scaleSymbolicInput: (_t, n) => Array.from({ length: n }, (_, i) => `id_${i}`),
      smallNs,
      largeN,
      maxSteps: 6,
      calibrationDurationMs: 40,
    });

    const gtMod = loadUninstrumentedModule(WATERFALL_SRC, "parallel.ts", {
      extraGlobals: {
        fetch: async (url) => {
          await sleep(rttMs);
          return {
            ok: true,
            status: 200,
            async json() {
              return { id: url };
            },
          };
        },
      },
    });
    const gt = await measureRealWallAlpha(
      (n) => gtMod.fetchParallel(Array.from({ length: n }, (_, i) => `id_${i}`)),
      16,
      largeN,
    );

    results.push({
      name: "fetchParallel (O(1) Promise.all)",
      modules: res.bundle.moduleCount,
      pattern: res.ioBreakdown.ioPattern,
      ioOps: `${res.ioBreakdown.totalIoOps}->${res.ioBreakdown.predictedIoOps}`,
      serialDepth: res.ioBreakdown.serialAwaitDepth,
      parBatches: res.ioBreakdown.parallelBatches,
      predWallMs: res.ioBreakdown.predictedTotalWallMs,
      gtWallMs: gt.msLarge,
      predAlpha: res.ioBreakdown.wallAlpha,
      gtAlpha: gt.alpha,
      alphaErr: +Math.abs(res.ioBreakdown.wallAlpha - gt.alpha).toFixed(3),
      validCpu: validateCpuProfile(res.cpuProfile).valid,
    });
  }

  // -------------------------------------------------------------------------
  // 3. Real Kinloom Service: prefetchEntitiesByKey (Promise.all DB prefetch)
  // -------------------------------------------------------------------------
  {
    const file =
      "/home/tiberriver256/repos/kinloom/packages/server/src/services/wikiWrite/payloadPolicy.ts";
    const dbMs = 5;
    const smallNs = [8, 16, 32];
    const largeN = 64;
    const io = createIoBoundary({ defaultDbMs: dbMs });
    const repo = io.createClientProxy("repository", {
      disabledMethods: ["getEntitiesBatch"],
      methods: {
        getEntity: (entityType, entityId) => ({
          entity_type: entityType,
          entity_id: entityId,
          data: {},
        }),
      },
    });

    const res = await profileTarget({
      file,
      exportName: "prefetchEntitiesByKey",
      ioBoundary: io,
      initialInput: makeMultiArg([repo, [{ entityType: "person", entityId: "p_0" }]]),
      scaleSymbolicInput: (_t, n) =>
        makeMultiArg([
          repo,
          Array.from({ length: n }, (_, i) => ({ entityType: "person", entityId: `p_${i}` })),
        ]),
      smallNs,
      largeN,
      maxSteps: 6,
      calibrationDurationMs: 50,
    });

    const bundled = await bundleSlice({ entryFile: file, exportName: "prefetchEntitiesByKey" });
    const gtMod = loadUninstrumentedModule(bundled.bundledCode, "gt-prefetch.cjs", {
      precompiled: true,
    });
    const gtRepo = {
      async getEntity(entityType, entityId) {
        await sleep(dbMs);
        return { entity_type: entityType, entity_id: entityId, data: {} };
      },
    };
    const gt = await measureRealWallAlpha(
      (n) =>
        gtMod.prefetchEntitiesByKey(
          gtRepo,
          Array.from({ length: n }, (_, i) => ({ entityType: "person", entityId: `p_${i}` })),
        ),
      32,
      largeN,
    );

    results.push({
      name: "Kinloom prefetchEntitiesByKey",
      modules: res.bundle.moduleCount,
      pattern: res.ioBreakdown.ioPattern,
      ioOps: `${res.ioBreakdown.totalIoOps}->${res.ioBreakdown.predictedIoOps}`,
      serialDepth: res.ioBreakdown.serialAwaitDepth,
      parBatches: res.ioBreakdown.parallelBatches,
      predWallMs: res.ioBreakdown.predictedTotalWallMs,
      gtWallMs: gt.msLarge,
      predAlpha: res.ioBreakdown.wallAlpha,
      gtAlpha: gt.alpha,
      alphaErr: +Math.abs(res.ioBreakdown.wallAlpha - gt.alpha).toFixed(3),
      validCpu: validateCpuProfile(res.cpuProfile).valid,
    });
  }

  // -------------------------------------------------------------------------
  // 4. Real Kinloom Service: findMediaBlobsLinkedToLiving (bounded worker pool)
  // -------------------------------------------------------------------------
  {
    const file = "/home/tiberriver256/repos/kinloom/packages/server/src/services/mediaService.ts";
    const dbMs = 5;
    const smallNs = [8, 16, 32];
    const largeN = 64;
    const io = createIoBoundary({ defaultDbMs: dbMs });
    const repo = io.createClientProxy("repository", {
      disabledMethods: ["findMediaUrlsLinkedToLiving", "isMediaUrlLinkedToLivingPerson"],
      methods: {
        isMediaUrlLinkedToLiving: () => true,
      },
    });

    const res = await profileTarget({
      file,
      exportName: "findMediaBlobsLinkedToLiving",
      ioBoundary: io,
      initialInput: makeMultiArg([repo, ["/media/a.jpg", "/media/b.jpg"]]),
      scaleSymbolicInput: (_t, n) =>
        makeMultiArg([repo, Array.from({ length: n }, (_, i) => `/media/p_${i}.jpg`)]),
      smallNs,
      largeN,
      maxSteps: 6,
      calibrationDurationMs: 50,
    });

    const bundled = await bundleSlice({
      entryFile: file,
      exportName: "findMediaBlobsLinkedToLiving",
    });
    const gtMod = loadUninstrumentedModule(bundled.bundledCode, "gt-media.cjs", {
      precompiled: true,
    });
    const gtRepo = {
      async isMediaUrlLinkedToLiving() {
        await sleep(dbMs);
        return true;
      },
    };
    const gt = await measureRealWallAlpha(
      (n) =>
        gtMod.findMediaBlobsLinkedToLiving(
          gtRepo,
          Array.from({ length: n }, (_, i) => `/media/p_${i}.jpg`),
        ),
      32,
      largeN,
    );

    results.push({
      name: "Kinloom findMediaBlobsLinkedToLiving",
      modules: res.bundle.moduleCount,
      pattern: res.ioBreakdown.ioPattern,
      ioOps: `${res.ioBreakdown.totalIoOps}->${res.ioBreakdown.predictedIoOps}`,
      serialDepth: res.ioBreakdown.serialAwaitDepth,
      parBatches: res.ioBreakdown.parallelBatches,
      predWallMs: res.ioBreakdown.predictedTotalWallMs,
      gtWallMs: gt.msLarge,
      predAlpha: res.ioBreakdown.wallAlpha,
      gtAlpha: gt.alpha,
      alphaErr: +Math.abs(res.ioBreakdown.wallAlpha - gt.alpha).toFixed(3),
      validCpu: validateCpuProfile(res.cpuProfile).valid,
    });
  }

  // -------------------------------------------------------------------------
  // 5. Real Kinloom Service: resolveFirstValidVignetteFromCandidates (nested Promise.all)
  // -------------------------------------------------------------------------
  {
    const file = "/home/tiberriver256/repos/kinloom/packages/server/src/services/ogImageHelpers.ts";
    const dbMs = 5;
    const smallNs = [4, 8, 16];
    const largeN = 32;
    const io = createIoBoundary({ defaultDbMs: dbMs });
    const mediaStore = io.createClientProxy("mediaStore", {
      methods: {
        // Return null so all candidate batches are probed (worst-case scan)
        get: () => null,
      },
    });

    const res = await profileTarget({
      file,
      exportName: "resolveFirstValidVignetteFromCandidates",
      ioBoundary: io,
      initialInput: makeMultiArg([[["img/0.jpg"]], mediaStore, 2 * 1024 * 1024]),
      scaleSymbolicInput: (_t, n) =>
        makeMultiArg([
          Array.from({ length: n }, (_, i) => [`img/${i}.jpg`]),
          mediaStore,
          2 * 1024 * 1024,
        ]),
      smallNs,
      largeN,
      maxSteps: 6,
      calibrationDurationMs: 50,
    });

    const bundled = await bundleSlice({
      entryFile: file,
      exportName: "resolveFirstValidVignetteFromCandidates",
    });
    const gtMod = loadUninstrumentedModule(bundled.bundledCode, "gt-og.cjs", { precompiled: true });
    const gtStore = {
      async get() {
        await sleep(dbMs);
        return null;
      },
    };
    const gt = await measureRealWallAlpha(
      (n) =>
        gtMod.resolveFirstValidVignetteFromCandidates(
          Array.from({ length: n }, (_, i) => [`img/${i}.jpg`]),
          gtStore,
          2 * 1024 * 1024,
        ),
      16,
      largeN,
    );

    results.push({
      name: "Kinloom resolveFirstValidVignette",
      modules: res.bundle.moduleCount,
      pattern: res.ioBreakdown.ioPattern,
      ioOps: `${res.ioBreakdown.totalIoOps}->${res.ioBreakdown.predictedIoOps}`,
      serialDepth: res.ioBreakdown.serialAwaitDepth,
      parBatches: res.ioBreakdown.parallelBatches,
      predWallMs: res.ioBreakdown.predictedTotalWallMs,
      gtWallMs: gt.msLarge,
      predAlpha: res.ioBreakdown.wallAlpha,
      gtAlpha: gt.alpha,
      alphaErr: +Math.abs(res.ioBreakdown.wallAlpha - gt.alpha).toFixed(3),
      validCpu: validateCpuProfile(res.cpuProfile).valid,
    });
  }

  console.log("\n=== Round 5 Benchmark: Async, Promise & Symbolic I/O Boundary Profiling ===\n");
  console.table(results);

  const meanAlphaErr =
    results.reduce((acc, r) => acc + r.alphaErr, 0) / Math.max(1, results.length);
  console.log(`Mean |predWallAlpha - gtWallAlpha|: ${meanAlphaErr.toFixed(3)}`);
}

await runBenchmarks();
