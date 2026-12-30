import inspector from "node:inspector";
import { fitPowerLaw } from "./scaling.mjs";

const IGNORED_HEAP_FRAMES = new Set([
  "(root)",
  "(program)",
  "(idle)",
  "(garbage collector)",
]);

function isInternalHeapFrame(callFrame) {
  if (!callFrame) return true;
  const name = callFrame.functionName || "(anonymous)";
  if (IGNORED_HEAP_FRAMES.has(name)) return true;
  if (name === "captureV8HeapProfile" || name === "captureSingleHeapRun") return true;
  const url = callFrame.url || "";
  if (
    url.startsWith("node:inspector") ||
    url.startsWith("node:internal/") ||
    url.endsWith("/heap-and-ic-profiler.mjs") ||
    url.endsWith("\\heap-and-ic-profiler.mjs")
  ) {
    return true;
  }
  return false;
}

/**
 * Extract per-function allocated bytes from a V8 `HeapProfiler.SamplingHeapProfile`.
 * Walks `profile.head` summing `selfSize` per call frame; if `selfSize` is absent
 * or zero across the tree, falls back to aggregating `profile.samples` by `nodeId`.
 */
export function extractHeapProfileHotspots(profile, { includeInternals = false } = {}) {
  const nodesById = new Map();
  const statsByFn = new Map();
  let totalAllocatedBytes = 0;

  function indexNodes(node) {
    if (!node) return;
    if (node.id !== undefined) nodesById.set(node.id, node);
    if (Array.isArray(node.children)) {
      for (const child of node.children) indexNodes(child);
    }
  }
  indexNodes(profile?.head);

  function addAllocation(callFrame, bytes) {
    if (!bytes || bytes <= 0) return;
    if (!includeInternals && isInternalHeapFrame(callFrame)) return;
    const fn = callFrame?.functionName || "(anonymous)";
    const url = callFrame?.url || "";
    const lineNumber = Number.isInteger(callFrame?.lineNumber) ? callFrame.lineNumber : -1;
    const location = url && lineNumber >= 0 ? `${url}:${lineNumber + 1}` : url || null;

    const prev = statsByFn.get(fn) ?? {
      fn,
      bytes: 0,
      samples: 0,
      location: null,
      bestLocBytes: -1,
    };
    prev.bytes += bytes;
    prev.samples += 1;
    if (location && bytes >= prev.bestLocBytes) {
      prev.location = location;
      prev.bestLocBytes = bytes;
    }
    statsByFn.set(fn, prev);
    totalAllocatedBytes += bytes;
  }

  let sawTreeSelfSize = false;
  function walkSelfSize(node) {
    if (!node) return;
    if (typeof node.selfSize === "number" && node.selfSize > 0) {
      sawTreeSelfSize = true;
      addAllocation(node.callFrame, node.selfSize);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) walkSelfSize(child);
    }
  }
  walkSelfSize(profile?.head);

  // Fallback: if selfSize wasn't populated on tree nodes, aggregate from profile.samples
  if (!sawTreeSelfSize && Array.isArray(profile?.samples)) {
    for (const sample of profile.samples) {
      const node = nodesById.get(sample.nodeId);
      if (node) addAllocation(node.callFrame, sample.size);
    }
  }

  const hotspots = [...statsByFn.values()]
    .map((entry) => ({
      fn: entry.fn,
      bytes: entry.bytes,
      samples: entry.samples,
      pct:
        totalAllocatedBytes > 0
          ? +((entry.bytes / totalAllocatedBytes) * 100).toFixed(1)
          : 0,
      ...(entry.location ? { location: entry.location } : {}),
    }))
    .sort((a, b) => b.bytes - a.bytes);

  return { hotspots, totalAllocatedBytes };
}

/**
 * Compute allocation scaling exponent `allocAlpha` from `(n, bytes)` pairs and
 * project heap pressure & GC risk at `largeN`.
 */
export function projectHeapPressure({
  allocPoints,
  largeN = 10000,
  nurseryBytes = 16 * 1024 * 1024,
} = {}) {
  const valid = (allocPoints ?? []).filter((p) => p.n > 0 && p.bytes > 0);
  if (valid.length === 0) {
    return {
      allocAlpha: 0,
      fit: { alpha: 0, c: 0, r2: 0 },
      largeN,
      projectedBytesAtLargeN: 0,
      projectedMBAtLargeN: 0,
      estimatedScavenges: 0,
      majorGcRisk: false,
      gcRisk: "low",
    };
  }

  const fit = fitPowerLaw(valid.map((p) => ({ n: p.n, val: p.bytes })));
  const cal = valid[valid.length - 1];
  const scaleFactor = largeN / cal.n;
  const projectedBytesAtLargeN =
    valid.length >= 2
      ? cal.bytes * Math.pow(Math.max(1, scaleFactor), Math.max(0, fit.alpha))
      : cal.bytes * Math.max(1, scaleFactor);
  const projectedMBAtLargeN = +(projectedBytesAtLargeN / (1024 * 1024)).toFixed(2);
  const estimatedScavenges = +(projectedBytesAtLargeN / Math.max(1, nurseryBytes)).toFixed(2);

  let gcRisk = "low";
  if (projectedMBAtLargeN >= 256 || (fit.alpha >= 1.8 && projectedMBAtLargeN >= 32)) {
    gcRisk = "critical";
  } else if (projectedMBAtLargeN >= 64 || (fit.alpha >= 1.4 && projectedMBAtLargeN >= 16)) {
    gcRisk = "high";
  } else if (projectedMBAtLargeN >= 16 || fit.alpha >= 1.2) {
    gcRisk = "moderate";
  }

  const majorGcRisk = projectedMBAtLargeN >= 64 || gcRisk === "critical" || gcRisk === "high";

  return {
    allocAlpha: fit.alpha,
    fit,
    calN: cal.n,
    calBytesPerIter: Math.round(cal.bytes),
    largeN,
    projectedBytesAtLargeN: Math.round(projectedBytesAtLargeN),
    projectedMBAtLargeN,
    estimatedScavenges,
    majorGcRisk,
    gcRisk,
  };
}

async function captureSingleHeapRun(
  workloadFn,
  { samplingInterval = 4096, minDurationMs = 80, minIters = 1, includeInternals = false } = {},
) {
  const session = new inspector.Session();
  session.connect();
  const post = (method, params = {}) =>
    new Promise((resolve, reject) =>
      session.post(method, params, (err, res) => (err ? reject(err) : resolve(res))),
    );

  try {
    await post("HeapProfiler.enable");
    await post("HeapProfiler.startSampling", {
      samplingInterval,
      includeObjectsCollectedByMajorGC: true,
      includeObjectsCollectedByMinorGC: true,
    });

    const t0 = performance.now();
    let iters = 0;
    while (performance.now() - t0 < minDurationMs || iters < minIters) {
      const ret = workloadFn();
      if (ret && typeof ret.then === "function") {
        await ret;
      }
      iters++;
    }
    const totalMs = performance.now() - t0;

    const { profile } = await post("HeapProfiler.stopSampling");
    await post("HeapProfiler.disable");

    const { hotspots, totalAllocatedBytes } = extractHeapProfileHotspots(profile, {
      includeInternals,
    });
    const bytesPerIter = iters > 0 ? totalAllocatedBytes / iters : totalAllocatedBytes;

    return {
      profile,
      iters,
      totalMs: +totalMs.toFixed(2),
      totalAllocatedBytes,
      bytesPerIter: Math.round(bytesPerIter),
      hotspots: hotspots.map((h) => ({
        ...h,
        bytesPerIter: Math.round(h.bytes / Math.max(1, iters)),
      })),
    };
  } finally {
    try {
      session.disconnect();
    } catch {
      // ignore disconnect errors
    }
  }
}

/**
 * Capture a real V8 sampling heap profile via `node:inspector`
 * (`HeapProfiler.startSampling` / `HeapProfiler.stopSampling`).
 *
 * - Single-run mode (default): profiles `workloadFn()` for at least `minDurationMs`,
 *   returning real per-function allocated bytes (`hotspots`, `totalAllocatedBytes`,
 *   `bytesPerIter`) and single-run `gcRisk`.
 * - Multi-N scaling mode (when `smallNs` is provided, e.g. `[64, 128, 256]`):
 *   invokes `workloadFn(buildInput ? buildInput(n) : n)` across each `n` in `smallNs`,
 *   computes allocation scaling exponent `allocAlpha`, per-function `fnAllocAlphas`,
 *   and projects large-N heap pressure & GC risk (`projectedMBAtLargeN`, `gcRisk`).
 */
export async function captureV8HeapProfile(
  workloadFn,
  {
    samplingInterval = 4096,
    minDurationMs = 80,
    minIters = 1,
    smallNs = null,
    largeN = 10000,
    buildInput = null,
    includeInternals = false,
  } = {},
) {
  if (!Array.isArray(smallNs) || smallNs.length === 0) {
    const run = await captureSingleHeapRun(workloadFn, {
      samplingInterval,
      minDurationMs,
      minIters,
      includeInternals,
    });
    const mbPerIter = +(run.bytesPerIter / (1024 * 1024)).toFixed(3);
    const gcRisk =
      mbPerIter >= 64 ? "critical" : mbPerIter >= 16 ? "high" : mbPerIter >= 4 ? "moderate" : "low";
    return {
      ...run,
      allocAlpha: null,
      gcRisk,
      mbPerIter,
    };
  }

  const perRunMinMs = Math.max(20, Math.round(minDurationMs / smallNs.length));
  const runs = [];
  const allocPoints = [];
  const perFnPoints = new Map();

  for (const n of smallNs) {
    const input = typeof buildInput === "function" ? buildInput(n) : n;
    const run = await captureSingleHeapRun(() => workloadFn(input), {
      samplingInterval,
      minDurationMs: perRunMinMs,
      minIters,
      includeInternals,
    });
    runs.push({ n, ...run });
    allocPoints.push({ n, bytes: run.bytesPerIter });
    for (const h of run.hotspots) {
      if (!perFnPoints.has(h.fn)) perFnPoints.set(h.fn, []);
      perFnPoints.get(h.fn).push({ n, val: h.bytesPerIter });
    }
  }

  const projection = projectHeapPressure({ allocPoints, largeN });
  const fnAllocAlphas = {};
  for (const [fn, pts] of perFnPoints.entries()) {
    if (pts.length >= 2) {
      const f = fitPowerLaw(pts);
      fnAllocAlphas[fn] = { alpha: f.alpha, r2: f.r2, maxBytesPerIter: Math.max(...pts.map((p) => p.val)) };
    }
  }

  const lastRun = runs[runs.length - 1];
  return {
    profile: lastRun.profile,
    hotspots: lastRun.hotspots,
    totalAllocatedBytes: lastRun.totalAllocatedBytes,
    bytesPerIter: lastRun.bytesPerIter,
    iters: lastRun.iters,
    totalMs: +runs.reduce((sum, r) => sum + r.totalMs, 0).toFixed(2),
    allocPoints,
    allocAlpha: projection.allocAlpha,
    fit: projection.fit,
    fnAllocAlphas,
    largeN: projection.largeN,
    projectedBytesAtLargeN: projection.projectedBytesAtLargeN,
    projectedMBAtLargeN: projection.projectedMBAtLargeN,
    estimatedScavenges: projection.estimatedScavenges,
    majorGcRisk: projection.majorGcRisk,
    gcRisk: projection.gcRisk,
    runs,
  };
}
