import { fitPowerLaw } from "./scaling.mjs";

export const SYMBOLIC_DETECTOR_RULES = [
  "symbolic-monotonic-heap-retention",
  "symbolic-unamortized-repeat-cost",
  "symbolic-allocation-amplification",
  "symbolic-output-disproportionate-work",
  "symbolic-event-loop-blocking",
  "symbolic-duplicate-io",
  "symbolic-slow-path-cliff",
  "symbolic-v8-deopt-ic-thrash",
  "symbolic-subscriber-fanout",
  "symbolic-post-abort-work",
];

/**
 * Fast, bounded byte-size estimator for JS values (strings, buffers, arrays, plain objects).
 * Avoids JSON.stringify crashes on cycles/BigInt/functions.
 */
export function measureValueBytes(value, maxNodes = 4096) {
  let bytes = 0;
  let visited = 0;
  const seen = new Set();

  function walk(v) {
    if (visited >= maxNodes || v == null) return;
    visited++;
    const t = typeof v;
    if (t === "string") {
      bytes += v.length * 2;
      return;
    }
    if (t === "number" || t === "boolean") {
      bytes += 8;
      return;
    }
    if (t === "bigint") {
      bytes += 16;
      return;
    }
    if (t !== "object") return;
    if (seen.has(v)) return;
    seen.add(v);

    if (ArrayBuffer.isView(v)) {
      bytes += v.byteLength;
      return;
    }
    if (v instanceof ArrayBuffer) {
      bytes += v.byteLength;
      return;
    }
    if (Array.isArray(v)) {
      bytes += 32 + v.length * 8;
      const limit = Math.min(v.length, 512);
      for (let i = 0; i < limit; i++) walk(v[i]);
      if (v.length > limit && limit > 0) {
        bytes += Math.round((bytes / limit) * (v.length - limit));
      }
      return;
    }
    if (v instanceof Map) {
      bytes += 48 + v.size * 24;
      let i = 0;
      for (const [k, val] of v.entries()) {
        if (++i > 256) break;
        walk(k);
        walk(val);
      }
      return;
    }
    if (v instanceof Set) {
      bytes += 48 + v.size * 16;
      let i = 0;
      for (const val of v.values()) {
        if (++i > 256) break;
        walk(val);
      }
      return;
    }
    const keys = Object.keys(v);
    bytes += 32 + keys.length * 16;
    const limit = Math.min(keys.length, 256);
    for (let i = 0; i < limit; i++) {
      const k = keys[i];
      bytes += k.length * 2;
      walk(v[k]);
    }
  }

  walk(value);
  return bytes;
}

/**
 * Produce a shallowly cloned input with a unique suffix stamped onto string keys/values
 * so unbounded caches keyed on input strings actually grow across repeated calls.
 */
export function stampUniqueInput(input, salt) {
  const tag = `__sym_${salt}`;
  if (typeof input === "string") return `${input}_${tag}`;
  if (typeof input === "number") return input + salt;
  if (Array.isArray(input)) {
    return input.map((item, idx) => (idx === 0 ? stampUniqueInput(item, salt) : item));
  }
  if (input && typeof input === "object") {
    const out = { ...input };
    let stamped = false;
    for (const k of Object.keys(out)) {
      if (typeof out[k] === "string") {
        out[k] = `${out[k]}_${tag}`;
        stamped = true;
        break;
      }
      if (typeof out[k] === "number" && Number.isFinite(out[k])) {
        out[k] = out[k] + salt;
        stamped = true;
        break;
      }
    }
    if (!stamped) {
      for (const k of Object.keys(out)) {
        if (out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
          out[k] = stampUniqueInput(out[k], salt);
          break;
        }
      }
    }
    return out;
  }
  return input;
}

async function callMaybeAsync(fn, input, invoke) {
  const ret = invoke ? invoke(fn, input) : fn(input);
  if (ret && typeof ret.then === "function") return await ret;
  return ret;
}

function maybeForceGc() {
  if (typeof globalThis.gc === "function") {
    globalThis.gc();
    globalThis.gc();
    return true;
  }
  return false;
}

/**
 * Detector 1: Monotonic Heap / Retained-Memory Growth Across Repeated Unique Calls.
 * Calls `fn(uniqueInput_k)` across scaling checkpoints K and fits retained heap growth.
 */
export async function detectMonotonicHeapRetention({
  fn,
  invoke,
  baseInput,
  checkpoints = [16, 48, 128],
  minBytesPerCall = 512,
  minNetBytes = 32 * 1024,
  minR2 = 0.85,
  inspectRetainedCount = null,
}) {
  const points = [];
  const countPoints = [];
  let salt = 1;

  // Warmup once to avoid counting module/JIT init as leak
  try {
    await callMaybeAsync(fn, stampUniqueInput(baseInput, 0), invoke);
  } catch {
    return { detected: false, rule: "symbolic-monotonic-heap-retention" };
  }

  const hasGc = maybeForceGc();
  const baseHeap = process.memoryUsage().heapUsed;
  const baseCount = typeof inspectRetainedCount === "function" ? inspectRetainedCount() : null;

  let totalCalls = 0;
  for (const targetK of checkpoints) {
    while (totalCalls < targetK) {
      try {
        await callMaybeAsync(fn, stampUniqueInput(baseInput, salt++), invoke);
      } catch {
        return { detected: false, rule: "symbolic-monotonic-heap-retention" };
      }
      totalCalls++;
    }
    maybeForceGc();
    const deltaBytes = Math.max(0, process.memoryUsage().heapUsed - baseHeap);
    points.push({ k: totalCalls, bytes: deltaBytes });
    if (baseCount !== null) {
      countPoints.push({ k: totalCalls, count: Math.max(0, inspectRetainedCount() - baseCount) });
    }
  }

  // Linear regression on (k, bytes)
  const fit = linearSlope(points.map((p) => ({ x: p.k, y: p.bytes })));
  const lastDelta = points[points.length - 1]?.bytes ?? 0;
  const monotonicBytes = points.every((p, i) => i === 0 || p.bytes >= points[i - 1].bytes * 0.9);

  // If caller provided an exact retained-entry inspector (e.g. Map.size), check it too
  let countFit = null;
  let countLeak = false;
  if (countPoints.length >= 2) {
    countFit = linearSlope(countPoints.map((p) => ({ x: p.k, y: p.count })));
    countLeak = countFit.slope >= 0.8 && countFit.r2 >= 0.95;
  }

  const heapLeak =
    monotonicBytes && fit.slope >= minBytesPerCall && lastDelta >= minNetBytes && fit.r2 >= minR2;

  const detected = countLeak || (hasGc && heapLeak);
  if (!detected) {
    return {
      detected: false,
      rule: "symbolic-monotonic-heap-retention",
      metrics: {
        bytesPerCall: +fit.slope.toFixed(1),
        r2: fit.r2,
        lastDeltaBytes: lastDelta,
        hasGc,
      },
    };
  }

  const severity = fit.slope >= 4096 || countLeak ? "critical" : "high";
  return {
    detected: true,
    rule: "symbolic-monotonic-heap-retention",
    severity,
    score: severity === "critical" ? 95 : 85,
    metrics: {
      bytesPerCall: +fit.slope.toFixed(1),
      r2: fit.r2,
      lastDeltaBytes: lastDelta,
      totalCalls,
      hasGc,
      ...(countFit ? { retainedEntriesPerCall: +countFit.slope.toFixed(2) } : {}),
    },
    message: countLeak
      ? `Unbounded state retention: +${countFit.slope.toFixed(2)} retained entries/call (R²=${countFit.r2.toFixed(2)}, +${Math.round(fit.slope)} B/call across ${totalCalls} unique calls)`
      : `Monotonic heap retention: +${Math.round(fit.slope)} B/call (R²=${fit.r2.toFixed(2)}, +${(lastDelta / 1024).toFixed(1)} KB across ${totalCalls} unique calls)`,
  };
}

function linearSlope(pts) {
  if (pts.length < 2) return { slope: 0, intercept: 0, r2: 0 };
  const n = pts.length;
  let sx = 0;
  let sy = 0;
  for (const p of pts) {
    sx += p.x;
    sy += p.y;
  }
  const mx = sx / n;
  const my = sy / n;
  let num = 0;
  let den = 0;
  for (const p of pts) {
    num += (p.x - mx) * (p.y - my);
    den += (p.x - mx) ** 2;
  }
  const slope = den > 0 ? num / den : 0;
  const intercept = my - slope * mx;
  let ssTot = 0;
  let ssRes = 0;
  for (const p of pts) {
    ssTot += (p.y - my) ** 2;
    ssRes += (p.y - (intercept + slope * p.x)) ** 2;
  }
  const r2 = ssTot > 1e-12 ? Math.max(0, 1 - ssRes / ssTot) : 1;
  return { slope, intercept, r2: +r2.toFixed(4) };
}

/**
 * Detector 2: Unamortized Per-Call Setup / Missing Memoization.
 * Calls `fn(sameInput)` repeatedly; flags high per-call CPU on identical inputs with no amortization.
 */
export async function detectUnamortizedRepeatCost({
  fn,
  invoke,
  input,
  repeatCount = 10,
  minMedianMs = 1.5,
  minWarmToColdRatio = 0.65,
}) {
  // Run 1 untimed warmup? No: if the function IS memoized, the very first call populates the cache!
  // Instead, compare warm median against the 2nd call vs 1st call:
  // - Memoized fn: call 0 populates cache (~3-45ms), calls 1..K hit cache (<0.2ms) -> medianWarmMs < minMedianMs.
  // - Unmemoized fn: call 0 includes JIT (~45ms), calls 1..K STILL take ~9ms -> medianWarmMs >= minMedianMs AND repeatCalls are flat (lastHalf / firstHalf >= 0.65)!
  const times = [];
  for (let i = 0; i < repeatCount + 1; i++) {
    const t0 = performance.now();
    try {
      await callMaybeAsync(fn, input, invoke);
    } catch {
      return { detected: false, rule: "symbolic-unamortized-repeat-cost" };
    }
    times.push(performance.now() - t0);
  }
  const coldMs = times[0];
  const warmSamples = times.slice(1);
  const warmSorted = warmSamples.toSorted((a, b) => a - b);
  const medianWarmMs = warmSorted[Math.floor(warmSorted.length / 2)] ?? 0;
  const firstWarmMs = warmSamples[0] ?? 0;
  const warmStabilityRatio = firstWarmMs > 0 ? medianWarmMs / firstWarmMs : 0;

  const detected = medianWarmMs >= minMedianMs && warmStabilityRatio >= minWarmToColdRatio;
  if (!detected) {
    return {
      detected: false,
      rule: "symbolic-unamortized-repeat-cost",
      metrics: {
        coldMs: +coldMs.toFixed(2),
        medianWarmMs: +medianWarmMs.toFixed(2),
        warmStabilityRatio: +warmStabilityRatio.toFixed(2),
      },
    };
  }

  const severity = medianWarmMs >= 5 ? "critical" : "high";
  return {
    detected: true,
    rule: "symbolic-unamortized-repeat-cost",
    severity,
    score: severity === "critical" ? 94 : 84,
    metrics: {
      coldMs: +coldMs.toFixed(2),
      medianWarmMs: +medianWarmMs.toFixed(2),
      warmStabilityRatio: +warmStabilityRatio.toFixed(2),
      repeatCount,
    },
    message: `Unamortized per-call setup: ${medianWarmMs.toFixed(2)}ms median across ${repeatCount} identical-input calls (stability=${warmStabilityRatio.toFixed(2)}) — missing caching/reuse`,
  };
}

/**
 * Detector 3: Allocation Amplification & GC Churn.
 * Measures heap allocation growth across N1 < N2 and allocation-to-input byte ratio.
 */
export async function detectAllocationAmplification({
  fn,
  invoke,
  scaleInput,
  baseInput,
  smallN = 32,
  largeN = 128,
  minAllocAlpha = 1.45,
  minAllocRatio = 25,
  minBytesPerCall = 64 * 1024,
}) {
  async function measureAllocAt(n) {
    const inp = scaleInput ? scaleInput(baseInput, n) : baseInput;
    const inputBytes = measureValueBytes(inp);
    // Warmup 1 call
    await callMaybeAsync(fn, inp, invoke);
    maybeForceGc();
    const before = process.memoryUsage().heapUsed;
    const iters = 8;
    for (let i = 0; i < iters; i++) {
      await callMaybeAsync(fn, inp, invoke);
    }
    const after = process.memoryUsage().heapUsed;
    const bytesPerCall = Math.max(0, (after - before) / iters);
    return { n, inputBytes, bytesPerCall };
  }

  let m1;
  let m2;
  try {
    m1 = await measureAllocAt(smallN);
    m2 = await measureAllocAt(largeN);
  } catch {
    return { detected: false, rule: "symbolic-allocation-amplification" };
  }

  const fit = fitPowerLaw([
    { n: m1.n, val: Math.max(1, m1.bytesPerCall) },
    { n: m2.n, val: Math.max(1, m2.bytesPerCall) },
  ]);
  const allocRatio = m2.bytesPerCall / Math.max(64, m2.inputBytes);
  const detected =
    m2.inputBytes >= 256 &&
    m2.bytesPerCall >= minBytesPerCall &&
    (fit.alpha >= minAllocAlpha || allocRatio >= minAllocRatio);

  if (!detected) {
    return {
      detected: false,
      rule: "symbolic-allocation-amplification",
      metrics: {
        allocAlpha: fit.alpha,
        allocRatio: +allocRatio.toFixed(1),
        bytesPerCall: Math.round(m2.bytesPerCall),
        inputBytes: m2.inputBytes,
      },
    };
  }

  const severity = fit.alpha >= 1.8 || allocRatio >= 100 ? "critical" : "high";
  return {
    detected: true,
    rule: "symbolic-allocation-amplification",
    severity,
    score: severity === "critical" ? 92 : 82,
    metrics: {
      allocAlpha: fit.alpha,
      allocRatio: +allocRatio.toFixed(1),
      bytesPerCall: Math.round(m2.bytesPerCall),
      inputBytes: m2.inputBytes,
      smallN,
      largeN,
    },
    message: `Allocation amplification: ${(m2.bytesPerCall / 1024).toFixed(1)} KB/call (${allocRatio.toFixed(1)}× input size, α_alloc=${fit.alpha.toFixed(2)}) at N=${largeN}`,
  };
}

/**
 * Detector 4: Output-Disproportionate Work (Pre-Truncation / Pre-Pagination Over-Work).
 * Flags functions whose output stays O(1) while CPU/work scales >= 3x as input grows 4x.
 */
export async function detectOutputDisproportionateWork({
  fn,
  invoke,
  scaleInput,
  baseInput,
  smallN = 32,
  largeN = 128,
  minWorkGrowth = 2.8,
  minLargeMs = 0.4,
}) {
  async function sampleAt(n) {
    const inp = scaleInput ? scaleInput(baseInput, n) : baseInput;
    // Warmup (3 calls to settle V8 Ignition -> Maglev/TurboFan)
    let out;
    for (let w = 0; w < 3; w++) out = await callMaybeAsync(fn, inp, invoke);
    // Opaque host objects (Response, Request, ReadableStream, class instances with 0 enumerable keys)
    // cannot be reliably byte-sized without consuming their body stream.
    const isOpaqueHostOutput =
      out != null &&
      typeof out === "object" &&
      !Array.isArray(out) &&
      !ArrayBuffer.isView(out) &&
      !(out instanceof Map) &&
      !(out instanceof Set) &&
      Object.keys(out).length === 0;
    const outBytes = isOpaqueHostOutput ? -1 : measureValueBytes(out);
    const inpBytes = measureValueBytes(inp);
    const iters = 5;
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) {
      await callMaybeAsync(fn, inp, invoke);
    }
    const ms = (performance.now() - t0) / iters;
    return { n, inpBytes, outBytes, ms };
  }

  let s1;
  let s2;
  try {
    s1 = await sampleAt(smallN);
    s2 = await sampleAt(largeN);
  } catch {
    return { detected: false, rule: "symbolic-output-disproportionate-work" };
  }

  if (s1.outBytes <= 0 || s2.outBytes <= 0) {
    return { detected: false, rule: "symbolic-output-disproportionate-work" };
  }

  const inputGrew = s2.inpBytes >= Math.max(s1.inpBytes * 2.5, 1024);
  const outputBounded = s2.outBytes <= Math.max(512, s1.outBytes * 1.25);
  const workGrowth = s1.ms > 0.005 ? s2.ms / s1.ms : 0;
  const detected = inputGrew && outputBounded && workGrowth >= minWorkGrowth && s2.ms >= minLargeMs;

  if (!detected) {
    return {
      detected: false,
      rule: "symbolic-output-disproportionate-work",
      metrics: {
        smallMs: +s1.ms.toFixed(3),
        largeMs: +s2.ms.toFixed(3),
        workGrowth: +workGrowth.toFixed(2),
        smallOutBytes: s1.outBytes,
        largeOutBytes: s2.outBytes,
      },
    };
  }

  const severity = s2.ms >= 5 ? "critical" : "high";
  return {
    detected: true,
    rule: "symbolic-output-disproportionate-work",
    severity,
    score: severity === "critical" ? 93 : 83,
    metrics: {
      smallN,
      largeN,
      smallMs: +s1.ms.toFixed(3),
      largeMs: +s2.ms.toFixed(3),
      workGrowth: +workGrowth.toFixed(2),
      smallOutBytes: s1.outBytes,
      largeOutBytes: s2.outBytes,
      largeInpBytes: s2.inpBytes,
    },
    message: `Output-disproportionate work: output stayed bounded (${s2.outBytes} B) while CPU grew ${workGrowth.toFixed(1)}× (${s1.ms.toFixed(2)}ms → ${s2.ms.toFixed(2)}ms) from N=${smallN} to N=${largeN}`,
  };
}

/**
 * Detector 5: Event-Loop Blocking / Long Synchronous Slice.
 * Measures uninterrupted synchronous execution time (even inside async functions!).
 */
export async function detectEventLoopBlocking({
  fn,
  invoke,
  input,
  warnSliceMs = 16,
  criticalSliceMs = 50,
}) {
  let maxSyncSliceMs = 0;
  let lastTick = performance.now();
  let done = false;

  const probe = () => {
    const now = performance.now();
    const gap = now - lastTick;
    if (gap > maxSyncSliceMs) maxSyncSliceMs = gap;
    lastTick = now;
    if (!done) setImmediate(probe);
  };
  setImmediate(probe);

  const syncStart = performance.now();
  try {
    const ret = invoke ? invoke(fn, input) : fn(input);
    const initialSyncMs = performance.now() - syncStart;
    if (initialSyncMs > maxSyncSliceMs) maxSyncSliceMs = initialSyncMs;
    if (ret && typeof ret.then === "function") {
      await ret;
    }
  } catch {
    done = true;
    return { detected: false, rule: "symbolic-event-loop-blocking" };
  }
  const endGap = performance.now() - lastTick;
  if (endGap > maxSyncSliceMs) maxSyncSliceMs = endGap;
  done = true;

  const detected = maxSyncSliceMs >= warnSliceMs;
  if (!detected) {
    return {
      detected: false,
      rule: "symbolic-event-loop-blocking",
      metrics: { maxSyncSliceMs: +maxSyncSliceMs.toFixed(2) },
    };
  }

  const severity = maxSyncSliceMs >= criticalSliceMs ? "critical" : "high";
  return {
    detected: true,
    rule: "symbolic-event-loop-blocking",
    severity,
    score: severity === "critical" ? 95 : 85,
    metrics: { maxSyncSliceMs: +maxSyncSliceMs.toFixed(2), warnSliceMs, criticalSliceMs },
    message: `Event-loop blocking: ${maxSyncSliceMs.toFixed(1)}ms uninterrupted synchronous slice (exceeds ${warnSliceMs}ms frame budget)`,
  };
}

/**
 * Detector 6: Duplicate / Redundant I/O Targeting the Same Resource.
 * Inspects symbolic `ioBoundary.getStats().ops` for repeated `(kind, op, target)` hits.
 */
export function detectDuplicateIo({ ops = [], minSameTargetCount = 3, minDuplicateOps = 3 }) {
  if (!Array.isArray(ops) || ops.length < minSameTargetCount) {
    return { detected: false, rule: "symbolic-duplicate-io" };
  }

  const counts = new Map();
  let duplicateOps = 0;
  for (const entry of ops) {
    const target = String(entry?.target ?? "").trim();
    // Skip symbolic stub placeholders and unserialized objects that collapse distinct targets
    if (
      !target ||
      target === "prepare" ||
      target === "[object Object]" ||
      target.startsWith("sample/") ||
      target.includes("example.com/item/")
    ) {
      continue;
    }
    const key = `${entry.kind ?? "io"}:${entry.op ?? "op"}:${target}`;
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    if (next > 1) duplicateOps++;
  }

  let worstKey = null;
  let worstCount = 0;
  for (const [k, c] of counts.entries()) {
    if (c > worstCount) {
      worstCount = c;
      worstKey = k;
    }
  }

  const detected = worstCount >= minSameTargetCount && duplicateOps >= minDuplicateOps;
  if (!detected) {
    return {
      detected: false,
      rule: "symbolic-duplicate-io",
      metrics: { totalOps: ops.length, duplicateOps, worstCount },
    };
  }

  const duplicatePct = +((duplicateOps / ops.length) * 100).toFixed(1);
  const severity = worstCount >= 10 || duplicateOps >= 15 ? "critical" : "high";
  return {
    detected: true,
    rule: "symbolic-duplicate-io",
    severity,
    score: severity === "critical" ? 92 : 82,
    metrics: {
      totalOps: ops.length,
      duplicateOps,
      duplicatePct,
      worstKey,
      worstCount,
    },
    message: `Duplicate I/O: ${duplicateOps}/${ops.length} (${duplicatePct}%) redundant ops — "${worstKey}" invoked ${worstCount}× in one call`,
  };
}

/**
 * Detector 7: Input-Sensitivity / Hidden Slow-Path Cliffs (Same N, Divergent Paths).
 * Compares fast vs. slow inputs at the EXACT same size N (including ASCII vs. 1-Unicode-char cliff!).
 */
export async function detectSlowPathCliff({
  fn,
  invoke,
  fastInput,
  slowInput = null,
  minCliffRatio = 8,
  minSlowMs = 0.5,
}) {
  // If no explicit slowInput provided, synthesize a 1-Unicode-char perturbation of identical length
  const perturbed = slowInput ?? injectSingleUnicodeChar(fastInput);
  if (perturbed === null || perturbed === fastInput) {
    return { detected: false, rule: "symbolic-slow-path-cliff" };
  }

  async function timeOne(inp) {
    await callMaybeAsync(fn, inp, invoke); // warmup
    const iters = 5;
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) {
      await callMaybeAsync(fn, inp, invoke);
    }
    return (performance.now() - t0) / iters;
  }

  let fastMs;
  let slowMs;
  try {
    fastMs = await timeOne(fastInput);
    slowMs = await timeOne(perturbed);
  } catch {
    return { detected: false, rule: "symbolic-slow-path-cliff" };
  }

  const ratio = fastMs > 0.005 ? slowMs / fastMs : 0;
  const detected = ratio >= minCliffRatio && slowMs >= minSlowMs;
  if (!detected) {
    return {
      detected: false,
      rule: "symbolic-slow-path-cliff",
      metrics: {
        fastMs: +fastMs.toFixed(3),
        slowMs: +slowMs.toFixed(3),
        cliffRatio: +ratio.toFixed(2),
      },
    };
  }

  const severity = ratio >= 20 || slowMs >= 10 ? "critical" : "high";
  return {
    detected: true,
    rule: "symbolic-slow-path-cliff",
    severity,
    score: severity === "critical" ? 93 : 83,
    metrics: {
      fastMs: +fastMs.toFixed(3),
      slowMs: +slowMs.toFixed(3),
      cliffRatio: +ratio.toFixed(2),
    },
    message: `Hidden slow-path cliff at fixed size: ${fastMs.toFixed(2)}ms → ${slowMs.toFixed(2)}ms (${ratio.toFixed(1)}× slowdown on perturbed input)`,
  };
}

function injectSingleUnicodeChar(value) {
  if (typeof value === "string" && value.length >= 2) {
    return (
      value.slice(0, Math.floor(value.length / 2)) +
      "—" +
      value.slice(Math.floor(value.length / 2) + 1)
    );
  }
  if (Array.isArray(value) && value.length > 0) {
    const next = injectSingleUnicodeChar(value[0]);
    if (next === null) return null;
    const copy = value.slice();
    copy[0] = next;
    return copy;
  }
  if (value && typeof value === "object") {
    for (const k of Object.keys(value)) {
      if (typeof value[k] === "string" && value[k].length >= 2) {
        return { ...value, [k]: injectSingleUnicodeChar(value[k]) };
      }
    }
  }
  return null;
}

/**
 * Detector 8: V8 Deoptimization & Megamorphic IC Thrashing.
 * Warms on 1 monomorphic object shape, then runs 6 distinct hidden-class shapes and measures IC slowdown.
 */
export async function detectV8DeoptIcThrash({
  fn,
  invoke,
  baseInput,
  minSlowdown = 2.5,
  minPolyMs = 0.2,
}) {
  const polyInputs = buildPolymorphicShapes(baseInput);
  if (!polyInputs || polyInputs.length < 4) {
    return { detected: false, rule: "symbolic-v8-deopt-ic-thrash" };
  }

  // Warmup monomorphically so TurboFan/IC specializes on shape 0
  try {
    for (let i = 0; i < 60; i++) await callMaybeAsync(fn, polyInputs[0], invoke);
  } catch {
    return { detected: false, rule: "symbolic-v8-deopt-ic-thrash" };
  }

  const iters = 30;
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) await callMaybeAsync(fn, polyInputs[0], invoke);
  const monoMs = (performance.now() - t0) / iters;

  // Now feed 6 distinct hidden-class shapes (triggers megamorphic IC / deopt on hot property access)
  try {
    for (let i = 0; i < 24; i++)
      await callMaybeAsync(fn, polyInputs[i % polyInputs.length], invoke);
  } catch {
    return { detected: false, rule: "symbolic-v8-deopt-ic-thrash" };
  }

  const t1 = performance.now();
  for (let i = 0; i < iters; i++)
    await callMaybeAsync(fn, polyInputs[i % polyInputs.length], invoke);
  const polyMs = (performance.now() - t1) / iters;

  const slowdown = monoMs > 0.005 ? polyMs / monoMs : 0;
  const detected = slowdown >= minSlowdown && polyMs >= minPolyMs;
  if (!detected) {
    return {
      detected: false,
      rule: "symbolic-v8-deopt-ic-thrash",
      metrics: {
        monoMs: +monoMs.toFixed(3),
        polyMs: +polyMs.toFixed(3),
        slowdown: +slowdown.toFixed(2),
      },
    };
  }

  const severity = slowdown >= 5 ? "critical" : "high";
  return {
    detected: true,
    rule: "symbolic-v8-deopt-ic-thrash",
    severity,
    score: severity === "critical" ? 90 : 80,
    metrics: {
      monoMs: +monoMs.toFixed(3),
      polyMs: +polyMs.toFixed(3),
      slowdown: +slowdown.toFixed(2),
      shapesTested: polyInputs.length,
    },
    message: `V8 polymorphic/megamorphic IC thrash: ${monoMs.toFixed(3)}ms (1 shape) → ${polyMs.toFixed(3)}ms (${polyInputs.length} shapes, ${slowdown.toFixed(1)}× slower)`,
  };
}

function buildPolymorphicShapes(input) {
  if (Array.isArray(input) && input.length > 0 && input[0] && typeof input[0] === "object") {
    return Array.from({ length: 6 }, (_, s) =>
      input.map((el) => (el && typeof el === "object" ? { [`__shape_${s}`]: s, ...el } : el)),
    );
  }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return Array.from({ length: 6 }, (_, s) => ({ [`__shape_${s}`]: s, ...input }));
  }
  return null;
}

/**
 * Detector 9: Subscriber / Re-Render Fan-Out Amplification.
 * Subscribes N1 vs N2 listeners to a store/emitter and triggers 1 single-key mutation.
 */
export async function detectSubscriberFanout({
  createStore,
  triggerSingleMutation,
  smallSubs = 8,
  largeSubs = 32,
  minFanoutRatio = 3.0,
}) {
  if (typeof createStore !== "function" || typeof triggerSingleMutation !== "function") {
    return { detected: false, rule: "symbolic-subscriber-fanout" };
  }

  async function measureWakeups(subCount) {
    const store = await createStore();
    let wakeups = 0;
    const unsubs = [];
    for (let i = 0; i < subCount; i++) {
      const unsub = store.subscribe(() => {
        wakeups++;
      }, `key-${i}`);
      if (typeof unsub === "function") unsubs.push(unsub);
    }
    await triggerSingleMutation(store, "key-0");
    for (const u of unsubs) u();
    return wakeups;
  }

  let w1;
  let w2;
  try {
    w1 = await measureWakeups(smallSubs);
    w2 = await measureWakeups(largeSubs);
  } catch {
    return { detected: false, rule: "symbolic-subscriber-fanout" };
  }

  const ratio = w1 > 0 ? w2 / w1 : 0;
  const detected = w2 >= largeSubs && ratio >= minFanoutRatio;
  if (!detected) {
    return {
      detected: false,
      rule: "symbolic-subscriber-fanout",
      metrics: {
        smallSubs,
        largeSubs,
        smallWakeups: w1,
        largeWakeups: w2,
        fanoutRatio: +ratio.toFixed(2),
      },
    };
  }

  return {
    detected: true,
    rule: "symbolic-subscriber-fanout",
    severity: "high",
    score: 86,
    metrics: {
      smallSubs,
      largeSubs,
      smallWakeups: w1,
      largeWakeups: w2,
      fanoutRatio: +ratio.toFixed(2),
    },
    message: `O(N) subscriber fan-out: 1 single-key mutation woke ${w1} listeners at N=${smallSubs} and ${w2} listeners at N=${largeSubs} (${ratio.toFixed(1)}× scaling)`,
  };
}

/**
 * Detector 10: Post-Cancellation / Ignored AbortSignal Work.
 * Passes an already-aborted AbortSignal and measures how much work still executes vs normal run.
 */
export async function detectPostAbortWork({
  fn,
  invokeWithSignal,
  input,
  getWorkCount,
  minPostAbortRatio = 0.5,
  minPostAbortWork = 5,
}) {
  if (typeof invokeWithSignal !== "function" || typeof getWorkCount !== "function") {
    return { detected: false, rule: "symbolic-post-abort-work" };
  }

  const normalAc = new AbortController();
  let normalWork = 0;
  try {
    const before = getWorkCount();
    await invokeWithSignal(fn, input, normalAc.signal);
    normalWork = Math.max(0, getWorkCount() - before);
  } catch {
    return { detected: false, rule: "symbolic-post-abort-work" };
  }

  if (normalWork < minPostAbortWork) {
    return { detected: false, rule: "symbolic-post-abort-work", metrics: { normalWork } };
  }

  const abortedAc = new AbortController();
  abortedAc.abort(new Error("symbolic-abort-probe"));
  let postAbortWork = 0;
  let threwAbort = false;
  try {
    const before = getWorkCount();
    await invokeWithSignal(fn, input, abortedAc.signal);
    postAbortWork = Math.max(0, getWorkCount() - before);
  } catch (err) {
    threwAbort = true;
    postAbortWork = Math.max(0, getWorkCount());
    if (err?.name === "AbortError" || err?.message === "symbolic-abort-probe") {
      return {
        detected: false,
        rule: "symbolic-post-abort-work",
        metrics: { normalWork, postAbortWork: 0, respectedAbort: true },
      };
    }
  }

  const ratio = normalWork > 0 ? postAbortWork / normalWork : 0;
  const detected = !threwAbort && postAbortWork >= minPostAbortWork && ratio >= minPostAbortRatio;
  if (!detected) {
    return {
      detected: false,
      rule: "symbolic-post-abort-work",
      metrics: { normalWork, postAbortWork, postAbortRatio: +ratio.toFixed(2) },
    };
  }

  return {
    detected: true,
    rule: "symbolic-post-abort-work",
    severity: "high",
    score: 84,
    metrics: { normalWork, postAbortWork, postAbortRatio: +ratio.toFixed(2) },
    message: `Ignored AbortSignal: executed ${postAbortWork}/${normalWork} work units (${(ratio * 100).toFixed(0)}%) after signal was already aborted`,
  };
}

/**
 * Unified orchestrator wired into `profileTarget` / `profile-worker`.
 * Runs applicable lightweight detectors using already-synthesized inputs & ioBoundary ops.
 */
export async function runSymbolicDetectors({
  rawFn,
  invoke,
  scaleInput,
  bestInput,
  ioOps = [],
  enableAll = true,
}) {
  if (!enableAll || typeof rawFn !== "function") return [];
  const findings = [];

  // 6. Duplicate I/O (zero extra execution — pure inspection of recorded symbolic ops)
  const dupIo = detectDuplicateIo({ ops: ioOps });
  if (dupIo.detected) findings.push(dupIo);

  // 5. Event-loop blocking on bestInput (single call)
  const blocking = await detectEventLoopBlocking({ fn: rawFn, invoke, input: bestInput });
  if (blocking.detected) findings.push(blocking);

  // 2. Unamortized repeat cost (only if single call wasn't already huge)
  if ((blocking.metrics?.maxSyncSliceMs ?? 0) < 25) {
    const repeat = await detectUnamortizedRepeatCost({
      fn: rawFn,
      invoke,
      input: bestInput,
      repeatCount: 6,
    });
    if (repeat.detected) findings.push(repeat);
  }

  // 4. Output-disproportionate work (only when scalable)
  if (typeof scaleInput === "function") {
    const outDisp = await detectOutputDisproportionateWork({
      fn: rawFn,
      invoke,
      scaleInput,
      baseInput: bestInput,
      smallN: 16,
      largeN: 64,
    });
    if (outDisp.detected) findings.push(outDisp);

    // 3. Allocation amplification
    const allocAmp = await detectAllocationAmplification({
      fn: rawFn,
      invoke,
      scaleInput,
      baseInput: bestInput,
      smallN: 16,
      largeN: 64,
    });
    if (allocAmp.detected) findings.push(allocAmp);
  }

  // 7. Hidden slow-path cliff (ASCII vs 1-Unicode-char perturbation)
  const cliff = await detectSlowPathCliff({ fn: rawFn, invoke, fastInput: bestInput });
  if (cliff.detected) findings.push(cliff);

  // 8. V8 polymorphic/megamorphic IC thrash
  const icThrash = await detectV8DeoptIcThrash({ fn: rawFn, invoke, baseInput: bestInput });
  if (icThrash.detected) findings.push(icThrash);

  // 1. Monotonic heap retention (cheap 16/32/64 probe)
  const heapLeak = await detectMonotonicHeapRetention({
    fn: rawFn,
    invoke,
    baseInput: bestInput,
    checkpoints: [12, 28, 60],
  });
  if (heapLeak.detected) findings.push(heapLeak);

  return findings;
}
