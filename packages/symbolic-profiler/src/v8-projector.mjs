import inspector from "node:inspector";

const IGNORED_V8_FRAMES = new Set(["(idle)", "(root)", "(program)", "(garbage collector)"]);

function isNonTargetFrame(node) {
  if (!node?.callFrame) return true;
  const name = node.callFrame.functionName || "(anonymous)";
  if (IGNORED_V8_FRAMES.has(name)) return true;
  if (name === "captureRealV8Profile" || name.startsWith("captureRealV8Profile.")) return true;
  const url = node.callFrame.url || "";
  if (
    url.startsWith("node:inspector") ||
    url.startsWith("node:internal/perf/") ||
    url.startsWith("node:internal/process/task_queues") ||
    url.startsWith("node:internal/validators") ||
    url.startsWith("node:internal/errors") ||
    url.endsWith("/symbolic-profiler/src/index.mjs") ||
    url.endsWith("\\symbolic-profiler\\src\\index.mjs") ||
    url.endsWith("/v8-projector.mjs") ||
    url.endsWith("\\v8-projector.mjs") ||
    url.endsWith("/shape-synthesizer.mjs") ||
    url.endsWith("\\shape-synthesizer.mjs") ||
    url.endsWith("/io-boundary.mjs") ||
    url.endsWith("\\io-boundary.mjs") ||
    /(?:^|[/\\])node_modules[/\\]react-dom[/\\]/.test(url)
  ) {
    return true;
  }
  return false;
}

/**
 * Extract sorted self-time / hit-count hotspots from any V8 `.cpuprofile` object.
 * Uses `timeDeltas` (microseconds) when available, falling back to hit counts.
 */
export function extractProfileHotspots(profile, { includeInternals = false } = {}) {
  const nodesById = new Map((profile.nodes ?? []).map((n) => [n.id, n]));
  const samples = profile.samples ?? [];
  const timeDeltas = profile.timeDeltas ?? [];
  const useTime = timeDeltas.length === samples.length && timeDeltas.length > 0;

  const statsByFn = new Map();
  let totalTimeUs = 0;
  let totalHits = 0;

  for (let i = 0; i < samples.length; i++) {
    const node = nodesById.get(samples[i]);
    if (!node) continue;
    const name = node.callFrame?.functionName || "(anonymous)";
    if (!includeInternals && isNonTargetFrame(node)) continue;
    const rawDt = timeDeltas[i] ?? 0;
    const dt = useTime ? (rawDt > 0 && rawDt <= 10_000_000 ? rawDt : 0) : 1;
    const url = node.callFrame?.url || "";
    const lineNumber = Number.isInteger(node.callFrame?.lineNumber)
      ? node.callFrame.lineNumber
      : -1;
    const location = url && lineNumber >= 0 ? `${url}:${lineNumber + 1}` : url || null;
    const prev = statsByFn.get(name) ?? {
      fn: name,
      hits: 0,
      timeUs: 0,
      location: null,
      bestLocTimeUs: -1,
    };
    prev.hits += 1;
    prev.timeUs += dt;
    if (location && dt >= prev.bestLocTimeUs) {
      prev.location = location;
      prev.bestLocTimeUs = dt;
    }
    statsByFn.set(name, prev);
    totalTimeUs += dt;
    totalHits += 1;
  }

  const denom = useTime ? totalTimeUs : totalHits;
  const hotspots = [...statsByFn.values()]
    .map((entry) => ({
      fn: entry.fn,
      hits: entry.hits,
      timeUs: entry.timeUs,
      pct: denom > 0 ? +(((useTime ? entry.timeUs : entry.hits) / denom) * 100).toFixed(1) : 0,
      ...(entry.location ? { location: entry.location } : {}),
    }))
    .toSorted((a, b) => (useTime ? b.timeUs - a.timeUs : b.hits - a.hits));

  return { hotspots, totalHits, totalTimeUs };
}

/**
 * Capture a real V8 CPU profile via `node:inspector` for a synchronous workload.
 * Returns both the raw V8 `.cpuprofile` object and summary timing/hotspot metrics.
 */
export async function captureRealV8Profile(
  workloadFn,
  { minDurationMs = 120, minIters = 3, samplingIntervalUs = 50 } = {},
) {
  const session = new inspector.Session();
  session.connect();
  const post = (method, params = {}) =>
    new Promise((resolve, reject) =>
      session.post(method, params, (err, res) => (err ? reject(err) : resolve(res))),
    );

  await post("Profiler.enable");
  await post("Profiler.setSamplingInterval", { interval: samplingIntervalUs });
  await post("Profiler.start");

  const t0 = performance.now();
  let iters = 0;
  while (performance.now() - t0 < minDurationMs || iters < minIters) {
    const ret = workloadFn();
    let isThenable = false;
    if (ret != null && (typeof ret === "object" || typeof ret === "function")) {
      try {
        isThenable = typeof ret.then === "function";
      } catch {
        isThenable = false;
      }
    }
    if (isThenable) {
      let timer;
      const cap = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("SYM_UNSETTLED_PROMISE: calibration call awaited external event")),
          800,
        );
      });
      try {
        await Promise.race([ret, cap]);
      } finally {
        clearTimeout(timer);
      }
    }
    iters++;
  }
  const totalMs = performance.now() - t0;

  const { profile } = await post("Profiler.stop");
  await post("Profiler.disable");
  session.disconnect();

  const { hotspots, totalHits, totalTimeUs } = extractProfileHotspots(profile);

  return {
    profile,
    perCallMs: +(totalMs / iters).toFixed(4),
    totalMs: +totalMs.toFixed(2),
    iters,
    totalHits,
    totalTimeUs,
    hotspots,
  };
}

/**
 * Compute weighted average callback alpha from `cb:*` entries in `fnAlphas`.
 */
function computeCallbackAlpha(fnAlphas, fallbackAlpha) {
  let weightedSum = 0;
  let weightTotal = 0;
  for (const [name, info] of fnAlphas.entries()) {
    if (name.startsWith("cb:") || name === "<anon>") {
      const w = Math.max(1, info.maxUnits ?? 1);
      weightedSum += info.alpha * w;
      weightTotal += w;
    }
  }
  return weightTotal > 0 ? +(weightedSum / weightTotal).toFixed(3) : fallbackAlpha;
}

/**
 * Resolve the effective symbolic scaling exponent alpha for a V8 CPU profile node.
 * - Direct JS match in `fnAlphas`:
 *     - If non-opaque (has measured JS scaling), use `info.alpha`.
 *     - If opaque wrapper (0 internal loops, 1 call — wraps native builtins), use `min(globalAlpha, 1.0)` when `globalAlpha > 0.05` else `1.0`.
 * - Anonymous callback `(anonymous)`:
 *     - Match `cb:<parentFnName>` if present in `fnAlphas`, else weighted callback alpha, else enclosing JS ancestor's alpha.
 * - Native / V8 builtin frames (`URL.parse`, `update`, `JSON.stringify`, `RegExp`, etc.):
 *     - Walk up the V8 call tree to the nearest enclosing JS function in `fnAlphas` and inherit its effective alpha (falling back to `globalAlpha`).
 * - V8 internals (`(idle)`, `(root)`, `(program)`, `(garbage collector)`):
 *     - Keep unscaled (`alpha = 0`) so idle/VM overhead does not inflate projected latency.
 */
function resolveNodeAlpha(
  nodeId,
  nodesById,
  parentById,
  fnAlphas,
  globalAlpha,
  callbackAlpha,
  hasNonOpaqueFn = false,
) {
  const node = nodesById.get(nodeId);
  if (!node) return { alpha: globalAlpha, source: "global" };

  const fnName = node.callFrame?.functionName || "(anonymous)";
  if (isNonTargetFrame(node)) {
    return { alpha: 0, source: "v8-internal" };
  }

  function effectiveForMeasuredFn(name, info) {
    if (!info.isOpaqueWrapper) {
      return { alpha: info.alpha, source: `fn:${name}` };
    }
    const wrapperAlpha = globalAlpha > 0.05 ? Math.min(globalAlpha, 1.0) : 1.0;
    return { alpha: wrapperAlpha, source: `wrapper:${name}` };
  }

  // 1. Direct match in per-function symbolic alphas
  if (fnAlphas.has(fnName)) {
    return effectiveForMeasuredFn(fnName, fnAlphas.get(fnName));
  }

  // 2. Anonymous JS callback frame -> check `cb:<parentName>` or weighted callback alpha
  if (fnName === "(anonymous)") {
    const parentId = parentById.get(nodeId);
    const parentNode = parentId !== undefined ? nodesById.get(parentId) : null;
    const parentName = parentNode?.callFrame?.functionName;
    if (parentName && fnAlphas.has(`cb:${parentName}`)) {
      return { alpha: fnAlphas.get(`cb:${parentName}`).alpha, source: `cb:${parentName}` };
    }
    if (callbackAlpha !== null) {
      return { alpha: callbackAlpha, source: "cb:weighted" };
    }
  }

  // 3. Native / V8 builtin frame -> walk up to enclosing JS caller in `fnAlphas`
  let cursor = parentById.get(nodeId);
  let depth = 0;
  while (cursor !== undefined && depth < 64) {
    const anc = nodesById.get(cursor);
    if (!anc) break;
    const ancName = anc.callFrame?.functionName || "(anonymous)";
    if (fnAlphas.has(ancName)) {
      const resolved = effectiveForMeasuredFn(ancName, fnAlphas.get(ancName));
      return { alpha: resolved.alpha, source: `caller:${ancName}` };
    }
    cursor = parentById.get(cursor);
    depth++;
  }

  // 4. Uninstrumented frame outside any measured user call tree (e.g. React renderer /
  //    node_modules framework shell): do not inherit a superlinear leaf helper's globalAlpha.
  if (hasNonOpaqueFn && globalAlpha > 1.0) {
    return { alpha: 1.0, source: "framework-linear" };
  }

  return { alpha: globalAlpha, source: "global" };
}

/**
 * Project a small-N real V8 `.cpuprofile` to a target `largeN` using per-function
 * symbolic scaling exponents (`fnAlphas`) + `globalAlpha` fallback.
 *
 * Emits a valid Chrome DevTools / V8 `.cpuprofile` JSON object:
 *   `{ nodes, startTime, endTime, samples, timeDeltas }`
 */
export function projectV8Profile({
  rawProfile,
  calN,
  largeN,
  calPerCallMs,
  fnAlphas,
  globalAlpha,
  sourceMapMapper = null,
  bundleUrl = null,
}) {
  const nodes = rawProfile.nodes ?? [];
  const samples = rawProfile.samples ?? [];
  const timeDeltas = rawProfile.timeDeltas ?? [];
  const scaleRatio = calN > 0 ? largeN / calN : 1;

  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const parentById = new Map();
  for (const node of nodes) {
    if (Array.isArray(node.children)) {
      for (const childId of node.children) {
        parentById.set(childId, node.id);
      }
    }
  }

  const hasCallbacks = [...fnAlphas.keys()].some((k) => k.startsWith("cb:") || k === "<anon>");
  const callbackAlpha = hasCallbacks ? computeCallbackAlpha(fnAlphas, globalAlpha) : null;
  const hasNonOpaqueFn = [...fnAlphas.values()].some((info) => !info.isOpaqueWrapper);

  const nodeAlphaMap = new Map();
  const frameScales = {};

  for (const node of nodes) {
    const resolved = resolveNodeAlpha(
      node.id,
      nodesById,
      parentById,
      fnAlphas,
      globalAlpha,
      callbackAlpha,
      hasNonOpaqueFn,
    );
    nodeAlphaMap.set(node.id, resolved);
    const fnName = node.callFrame?.functionName || "(anonymous)";
    if (!isNonTargetFrame(node) && !(fnName in frameScales)) {
      frameScales[fnName] = {
        alpha: resolved.alpha,
        factor: +(scaleRatio ** resolved.alpha).toFixed(3),
        source: resolved.source,
      };
    }
  }

  // Winsorize extreme OS-preemption spikes on active JS frames (e.g. a 20ms scheduling stall
  // recorded on a single 50us sampling tick under CPU contention) so one preempted sample
  // cannot hijack the projected hotspot ranking.
  const activeDeltas = [];
  for (let i = 0; i < samples.length; i++) {
    const node = nodesById.get(samples[i]);
    if (!isNonTargetFrame(node)) {
      const rawD = timeDeltas[i] ?? 50;
      const d = rawD > 0 && rawD <= 10_000_000 ? rawD : 50;
      if (d > 0) activeDeltas.push(d);
    }
  }
  let activeDeltaCap = Infinity;
  if (activeDeltas.length >= 16) {
    activeDeltas.sort((a, b) => a - b);
    const medianActiveDelta = activeDeltas[Math.floor(activeDeltas.length / 2)];
    activeDeltaCap = Math.max(2000, medianActiveDelta * 20);
  }

  const projectedTimeDeltas = new Array(samples.length);
  let rawActiveTimeUs = 0;
  let projActiveTimeUs = 0;
  let totalProjectedTimeUs = 0;

  for (let i = 0; i < samples.length; i++) {
    const nodeId = samples[i];
    const node = nodesById.get(nodeId);
    const isTarget = !isNonTargetFrame(node);
    const rawOrig = timeDeltas[i] ?? 50;
    const origDelta = rawOrig > 0 && rawOrig <= 10_000_000 ? rawOrig : 50;
    const rawDelta = isTarget && origDelta > activeDeltaCap ? activeDeltaCap : origDelta;
    const { alpha } = nodeAlphaMap.get(nodeId) ?? { alpha: globalAlpha };
    const factor = scaleRatio ** alpha;
    const projDelta = rawDelta > 0 ? Math.max(1, Math.round(rawDelta * factor)) : 0;

    projectedTimeDeltas[i] = projDelta;
    totalProjectedTimeUs += projDelta;

    if (isTarget) {
      rawActiveTimeUs += rawDelta;
      projActiveTimeUs += projDelta;
    }
  }

  const effectiveScale =
    rawActiveTimeUs > 0 ? projActiveTimeUs / rawActiveTimeUs : scaleRatio ** globalAlpha;
  const predictedLargeMs = +(calPerCallMs * effectiveScale).toFixed(4);

  const startTime = Number.isFinite(rawProfile.startTime) ? Math.round(rawProfile.startTime) : 0;
  const endTime = startTime + totalProjectedTimeUs;

  // Emit clean, Chrome DevTools-compatible `.cpuprofile` object
  const projectedNodes = nodes.map((n) => {
    const out = {
      id: n.id,
      callFrame: {
        functionName: n.callFrame?.functionName ?? "",
        scriptId: String(n.callFrame?.scriptId ?? "0"),
        url: n.callFrame?.url ?? "",
        lineNumber: Number.isInteger(n.callFrame?.lineNumber) ? n.callFrame.lineNumber : -1,
        columnNumber: Number.isInteger(n.callFrame?.columnNumber) ? n.callFrame.columnNumber : -1,
      },
      hitCount: n.hitCount ?? 0,
    };
    if (Array.isArray(n.children)) out.children = [...n.children];
    if (Array.isArray(n.positionTicks)) {
      out.positionTicks = n.positionTicks.map((t) => ({ ...t }));
    }
    return out;
  });

  let cpuProfile = {
    nodes: projectedNodes,
    startTime,
    endTime,
    samples: [...samples],
    timeDeltas: projectedTimeDeltas,
  };

  if (sourceMapMapper && bundleUrl) {
    cpuProfile = sourceMapMapper.mapCpuProfile(cpuProfile, bundleUrl);
  }

  const { hotspots, totalHits, totalTimeUs } = extractProfileHotspots(cpuProfile);

  return {
    cpuProfile,
    predictedLargeMs,
    effectiveScale: +effectiveScale.toFixed(3),
    hotspots,
    totalHits,
    totalTimeUs,
    frameScales,
  };
}

/**
 * Validate structural conformance to the V8 / Chrome DevTools `.cpuprofile` format.
 */
export function validateCpuProfile(profile) {
  const errors = [];
  if (!profile || typeof profile !== "object") {
    return { valid: false, errors: ["Profile must be an object"] };
  }
  if (!Array.isArray(profile.nodes) || profile.nodes.length === 0) {
    errors.push("nodes must be a non-empty array");
  }
  if (typeof profile.startTime !== "number" || !Number.isFinite(profile.startTime)) {
    errors.push("startTime must be a finite number");
  }
  if (typeof profile.endTime !== "number" || !Number.isFinite(profile.endTime)) {
    errors.push("endTime must be a finite number");
  } else if (typeof profile.startTime === "number" && profile.endTime < profile.startTime) {
    errors.push("endTime must be >= startTime");
  }
  if (!Array.isArray(profile.samples)) {
    errors.push("samples must be an array");
  }
  if (!Array.isArray(profile.timeDeltas)) {
    errors.push("timeDeltas must be an array");
  }
  if (
    Array.isArray(profile.samples) &&
    Array.isArray(profile.timeDeltas) &&
    profile.samples.length !== profile.timeDeltas.length
  ) {
    errors.push("samples and timeDeltas must have identical lengths");
  }

  if (Array.isArray(profile.nodes)) {
    const ids = new Set();
    for (const node of profile.nodes) {
      if (typeof node.id !== "number") errors.push(`node missing numeric id`);
      ids.add(node.id);
      if (!node.callFrame || typeof node.callFrame !== "object") {
        errors.push(`node ${node.id} missing callFrame`);
      }
    }
    if (Array.isArray(profile.samples)) {
      for (const s of profile.samples) {
        if (!ids.has(s)) {
          errors.push(`sample references unknown node id ${s}`);
          break;
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}
