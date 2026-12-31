function safeErrorMessage(err) {
  try {
    const msg = err?.message;
    if (msg != null) return String(msg);
  } catch {
    // Custom Error subclasses can define a lazy `get message()` getter that throws.
  }
  try {
    return String(err);
  } catch {
    return "Unknown error";
  }
}

/**
 * Fit a power-law scaling model T(N) = c * N^alpha from measured (n, val) pairs
 * using ordinary least squares in log-log space.
 */
export function fitPowerLaw(points) {
  const valid = points.filter((p) => p.n > 0 && p.val > 0);
  if (valid.length < 2) {
    return { alpha: 0, c: valid[0]?.val ?? 0, r2: 0 };
  }
  const xs = valid.map((p) => Math.log(p.n));
  const ys = valid.map((p) => Math.log(p.val));
  const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
  const meanY = ys.reduce((a, b) => a + b, 0) / ys.length;

  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - meanX) * (ys[i] - meanY);
    den += (xs[i] - meanX) ** 2;
  }
  const alpha = den > 0 ? num / den : 0;
  const intercept = meanY - alpha * meanX;
  const c = Math.exp(intercept);

  let ssTot = 0;
  let ssRes = 0;
  for (let i = 0; i < xs.length; i++) {
    const pred = intercept + alpha * xs[i];
    ssTot += (ys[i] - meanY) ** 2;
    ssRes += (ys[i] - pred) ** 2;
  }
  const r2 = ssTot > 1e-12 ? Math.max(0, 1 - ssRes / ssTot) : 1;

  return {
    alpha: +alpha.toFixed(3),
    c,
    r2: +r2.toFixed(4),
  };
}

function snapshotScalingStep(inst, n, symPoints, perFnUnits, perFnCalls, ioPoints) {
  let totalUnits = 0;
  for (const [fn, units] of inst.trace.fnSelfUnits.entries()) {
    totalUnits += units;
    if (!perFnUnits.has(fn)) perFnUnits.set(fn, []);
    perFnUnits.get(fn).push({ n, val: units });
  }
  for (const [fn, calls] of inst.trace.fnCalls.entries()) {
    if (!perFnCalls.has(fn)) perFnCalls.set(fn, []);
    perFnCalls.get(fn).push({ n, val: calls });
  }

  symPoints.push({ n, val: Math.max(1, totalUnits) });

  const ioStats = inst.ioBoundary?.getStats?.() ?? null;
  ioPoints.push({
    n,
    totalIoOps: inst.trace.totalIoOps ?? ioStats?.totalIoOps ?? 0,
    serialAwaitDepth: inst.trace.maxSerialDepth ?? 0,
    parallelBatches: inst.trace.parallelBatches ?? 0,
    totalAwaits: inst.trace.totalAwaits ?? 0,
    ioWallMs: inst.trace.maxClockMs ?? ioStats?.totalLatencyMs ?? 0,
    byKind: ioStats?.byKind ?? {
      fetch: { count: 0, totalLatencyMs: 0 },
      fs: { count: 0, totalLatencyMs: 0 },
      db: { count: 0, totalLatencyMs: 0 },
    },
  });
}

function finalizeScaling(
  symPoints,
  perFnUnits,
  perFnCalls,
  ioPoints,
  lastFnSelfUnits,
  fallbackToBatch = false,
  hitLoopLimit = false,
  lastSafeN = null,
) {
  const globalFit = fitPowerLaw(symPoints);
  const fnAlphas = new Map();

  for (const [fn, unitsByN] of perFnUnits.entries()) {
    const unitFit = fitPowerLaw(unitsByN);
    const callsByN = perFnCalls.get(fn) ?? [];
    const callFit = fitPowerLaw(callsByN);
    const maxUnits = Math.max(...unitsByN.map((p) => p.val));
    const maxCalls = callsByN.length > 0 ? Math.max(...callsByN.map((p) => p.val)) : 0;
    // Constant AST units with 1 call => wrapper around native builtins / callbacks
    const isOpaqueWrapper = unitFit.alpha <= 0.05 && callFit.alpha <= 0.05 && maxCalls <= 1;

    fnAlphas.set(fn, {
      alpha: unitFit.alpha,
      callAlpha: callFit.alpha,
      c: unitFit.c,
      r2: unitFit.r2,
      maxUnits,
      maxCalls,
      isOpaqueWrapper,
      unitsByN,
      callsByN,
    });
  }

  return {
    globalAlpha: globalFit.alpha,
    globalFit,
    symPoints,
    ioPoints,
    fnAlphas,
    lastFnSelfUnits,
    fallbackToBatch,
    hitLoopLimit,
    lastSafeN,
  };
}

/**
 * Run parametric scaling on the instrumented module across `smallNs`
 * to compute:
 *   - global symbolic scaling exponent (globalAlpha)
 *   - per-function symbolic scaling exponents (fnAlphas)
 *   - per-N I/O & await-depth metrics (ioPoints)
 *
 * Returns synchronously when `invoke(instFn, scaled)` is synchronous,
 * and returns a Promise when `invoke(instFn, scaled)` is async.
 */
function isUnboundedExecutionError(msg) {
  return (
    msg.includes("SYM_LOOP_LIMIT") ||
    msg.includes("SYM_UNSETTLED_PROMISE") ||
    msg.includes("Maximum call stack size exceeded")
  );
}

function safeIsThenable(val) {
  if (val == null || (typeof val !== "object" && typeof val !== "function")) return false;
  try {
    return typeof val.then === "function";
  } catch {
    return false;
  }
}

function awaitWithSettleCap(promise, capMs = 1500) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("SYM_UNSETTLED_PROMISE: target awaits external event")),
      capMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function measureParametricScaling({
  inst,
  instFn,
  invoke,
  templateInput,
  scaleSymbolicInput,
  smallNs = [16, 32, 64],
  allowThrow = false,
}) {
  const symPoints = [];
  const ioPoints = [];
  const perFnUnits = new Map();
  const perFnCalls = new Map();
  let lastFnSelfUnits = new Map();

  let fallbackToBatch = false;
  let hitLoopLimit = false;
  let lastSafeN = null;

  async function invokeBatched(n) {
    const reps = Math.min(n, 64);
    for (let r = 0; r < reps; r++) {
      try {
        const res = invoke(instFn, templateInput);
        if (safeIsThenable(res)) await awaitWithSettleCap(res);
      } catch (err) {
        const msg = safeErrorMessage(err);
        if (isUnboundedExecutionError(msg)) {
          hitLoopLimit = true;
          return;
        }
        continue;
      }
    }
  }

  for (let i = 0; i < smallNs.length; i++) {
    const n = smallNs[i];
    const scaled = fallbackToBatch ? null : scaleSymbolicInput(templateInput, n);
    inst.resetTrace();
    let ret;
    try {
      if (fallbackToBatch) {
        return (async () => {
          await invokeBatched(n);
          snapshotScalingStep(inst, n, symPoints, perFnUnits, perFnCalls, ioPoints);
          if (hitLoopLimit) {
            lastFnSelfUnits = new Map(inst.trace.fnSelfUnits);
            return finalizeScaling(
              symPoints,
              perFnUnits,
              perFnCalls,
              ioPoints,
              lastFnSelfUnits,
              fallbackToBatch,
              hitLoopLimit,
              lastSafeN,
            );
          }
          lastSafeN = n;
          for (let j = i + 1; j < smallNs.length; j++) {
            const nj = smallNs[j];
            inst.resetTrace();
            await invokeBatched(nj);
            snapshotScalingStep(inst, nj, symPoints, perFnUnits, perFnCalls, ioPoints);
            if (hitLoopLimit) {
              lastFnSelfUnits = new Map(inst.trace.fnSelfUnits);
              break;
            }
            lastSafeN = nj;
            if (j === smallNs.length - 1) lastFnSelfUnits = new Map(inst.trace.fnSelfUnits);
          }
          return finalizeScaling(
            symPoints,
            perFnUnits,
            perFnCalls,
            ioPoints,
            lastFnSelfUnits,
            fallbackToBatch,
            hitLoopLimit,
            lastSafeN,
          );
        })();
      }
      ret = invoke(instFn, scaled);
    } catch (err) {
      if (isUnboundedExecutionError(safeErrorMessage(err))) {
        hitLoopLimit = true;
        snapshotScalingStep(inst, n, symPoints, perFnUnits, perFnCalls, ioPoints);
        lastFnSelfUnits = new Map(inst.trace.fnSelfUnits);
        break;
      }
      // If scaling corrupted a complex/tuple input even though templateInput works, fall back to batched execution.
      fallbackToBatch = true;
      return (async () => {
        inst.resetTrace();
        await invokeBatched(n);
        snapshotScalingStep(inst, n, symPoints, perFnUnits, perFnCalls, ioPoints);
        if (hitLoopLimit) {
          lastFnSelfUnits = new Map(inst.trace.fnSelfUnits);
          return finalizeScaling(
            symPoints,
            perFnUnits,
            perFnCalls,
            ioPoints,
            lastFnSelfUnits,
            fallbackToBatch,
            hitLoopLimit,
            lastSafeN,
          );
        }
        lastSafeN = n;
        for (let j = i + 1; j < smallNs.length; j++) {
          const nj = smallNs[j];
          inst.resetTrace();
          await invokeBatched(nj);
          snapshotScalingStep(inst, nj, symPoints, perFnUnits, perFnCalls, ioPoints);
          if (hitLoopLimit) {
            lastFnSelfUnits = new Map(inst.trace.fnSelfUnits);
            break;
          }
          lastSafeN = nj;
          if (j === smallNs.length - 1) lastFnSelfUnits = new Map(inst.trace.fnSelfUnits);
        }
        return finalizeScaling(
          symPoints,
          perFnUnits,
          perFnCalls,
          ioPoints,
          lastFnSelfUnits,
          fallbackToBatch,
          hitLoopLimit,
          lastSafeN,
        );
      })();
    }

    if (safeIsThenable(ret)) {
      return (async () => {
        try {
          await awaitWithSettleCap(ret);
        } catch (err) {
          const errMsg = safeErrorMessage(err);
          if (isUnboundedExecutionError(errMsg)) {
            hitLoopLimit = true;
            snapshotScalingStep(inst, n, symPoints, perFnUnits, perFnCalls, ioPoints);
            lastFnSelfUnits = new Map(inst.trace.fnSelfUnits);
            return finalizeScaling(
              symPoints,
              perFnUnits,
              perFnCalls,
              ioPoints,
              lastFnSelfUnits,
              fallbackToBatch,
              hitLoopLimit,
              lastSafeN,
            );
          }
          fallbackToBatch = true;
          inst.resetTrace();
          await awaitWithSettleCap(invokeBatched(n));
        }
        snapshotScalingStep(inst, n, symPoints, perFnUnits, perFnCalls, ioPoints);
        lastSafeN = n;
        if (i === smallNs.length - 1) {
          lastFnSelfUnits = new Map(inst.trace.fnSelfUnits);
        }
        for (let j = i + 1; j < smallNs.length; j++) {
          const nj = smallNs[j];
          inst.resetTrace();
          try {
            if (fallbackToBatch) {
              await awaitWithSettleCap(invokeBatched(nj));
            } else {
              const scaledJ = scaleSymbolicInput(templateInput, nj);
              await awaitWithSettleCap(Promise.resolve(invoke(instFn, scaledJ)));
            }
          } catch (err) {
            const errMsg = safeErrorMessage(err);
            if (isUnboundedExecutionError(errMsg)) {
              hitLoopLimit = true;
              snapshotScalingStep(inst, nj, symPoints, perFnUnits, perFnCalls, ioPoints);
              lastFnSelfUnits = new Map(inst.trace.fnSelfUnits);
              break;
            }
            fallbackToBatch = true;
            inst.resetTrace();
            await awaitWithSettleCap(invokeBatched(nj));
          }
          snapshotScalingStep(inst, nj, symPoints, perFnUnits, perFnCalls, ioPoints);
          lastSafeN = nj;
          if (j === smallNs.length - 1) {
            lastFnSelfUnits = new Map(inst.trace.fnSelfUnits);
          }
        }
        return finalizeScaling(
          symPoints,
          perFnUnits,
          perFnCalls,
          ioPoints,
          lastFnSelfUnits,
          fallbackToBatch,
          hitLoopLimit,
          lastSafeN,
        );
      })();
    }

    snapshotScalingStep(inst, n, symPoints, perFnUnits, perFnCalls, ioPoints);
    lastSafeN = n;
    if (i === smallNs.length - 1) {
      lastFnSelfUnits = new Map(inst.trace.fnSelfUnits);
    }
  }

  return finalizeScaling(
    symPoints,
    perFnUnits,
    perFnCalls,
    ioPoints,
    lastFnSelfUnits,
    fallbackToBatch,
    hitLoopLimit,
    lastSafeN,
  );
}

/**
 * Always-async wrapper for `measureParametricScaling`.
 */
export async function measureParametricScalingAsync(opts) {
  return await measureParametricScaling(opts);
}

/**
 * Compute an adaptive target `largeN` when a workload has a superlinear scaling
 * exponent (`globalAlpha >= superlinearThreshold`, default 1.4) and linear/framework
 * overhead would otherwise mask the superlinear blowup at `defaultLargeN`.
 *
 * Uses the two-term crossover model:
 *   superlinearWork(N) = s_q * (N / calN)^alpha_q
 *   linearWork(N)      = s_l * (N / calN)^1.0
 *
 * Solves for N where `superlinearWork(N) >= dominanceRatio * linearWork(N)`.
 */
export function recommendLargeN({
  globalAlpha,
  calN = 64,
  defaultLargeN = 300,
  fnAlphas = null,
  calHotspots = null,
  frameScales = null,
  superlinearShare = null,
  superlinearThreshold = 1.4,
  dominanceRatio = 1.5,
  minLargeN = null,
  maxLargeN = 2000,
} = {}) {
  const safeCalN = Math.max(1, Number(calN) || 64);
  const safeDefault = Math.max(safeCalN, Number(defaultLargeN) || 300);
  const floorN = minLargeN != null ? Math.max(safeCalN, minLargeN) : safeDefault;
  const ceilN = Math.max(floorN, Number(maxLargeN) || 2000);

  // Determine effective superlinear exponent alphaQ from fnAlphas or globalAlpha
  let maxFnAlpha = 0;
  const alphaEntries =
    fnAlphas instanceof Map
      ? [...fnAlphas.entries()]
      : fnAlphas && typeof fnAlphas === "object"
        ? Object.entries(fnAlphas)
        : [];
  for (const [, info] of alphaEntries) {
    const a = typeof info === "number" ? info : info?.alpha;
    if (typeof a === "number" && Number.isFinite(a) && a > maxFnAlpha) {
      maxFnAlpha = a;
    }
  }
  const effectiveAlpha = Math.max(Number.isFinite(globalAlpha) ? globalAlpha : 0, maxFnAlpha);

  if (effectiveAlpha < superlinearThreshold) {
    return {
      recommendedLargeN: safeDefault,
      isSuperlinear: false,
      alphaQ: +effectiveAlpha.toFixed(3),
      superlinearShare: null,
      linearShare: null,
      crossoverN: null,
      dominanceN: null,
      reason: "linear-or-sublinear",
    };
  }

  // Estimate superlinear share at calN from calibration hotspots + frameScales (or fnAlphas)
  let resolvedShare =
    typeof superlinearShare === "number" && Number.isFinite(superlinearShare)
      ? superlinearShare
      : null;

  if (resolvedShare === null && Array.isArray(calHotspots) && calHotspots.length > 0) {
    let totalPct = 0;
    let superPct = 0;
    for (const h of calHotspots) {
      const pct = Number(h.pct) || 0;
      totalPct += pct;
      const fsInfo = frameScales?.[h.fn];
      const fnInfo =
        fnAlphas instanceof Map
          ? fnAlphas.get(h.fn)
          : fnAlphas && typeof fnAlphas === "object"
            ? fnAlphas[h.fn]
            : null;
      const frameAlpha =
        fsInfo?.alpha ?? (typeof fnInfo === "number" ? fnInfo : fnInfo?.alpha) ?? 1.0;
      if (frameAlpha >= superlinearThreshold) {
        superPct += pct;
      }
    }
    if (totalPct > 0) {
      resolvedShare = superPct / totalPct;
    }
  }

  // Fallback conservative share when calibration breakdown is unavailable
  const sQ = Math.min(0.99, Math.max(0.02, resolvedShare ?? 0.25));
  const sL = Math.max(0.01, 1 - sQ);
  const deltaAlpha = Math.max(0.15, effectiveAlpha - 1.0);

  const rawCrossoverN = safeCalN * (sL / sQ) ** (1 / deltaAlpha);
  const rawDominanceN = safeCalN * ((dominanceRatio * sL) / sQ) ** (1 / deltaAlpha);

  const crossoverN = Math.max(safeCalN, Math.ceil(rawCrossoverN));
  const dominanceN = Math.max(crossoverN, Math.ceil(rawDominanceN));

  // Round up to a clean step of 50, clamped to [floorN, ceilN]
  const rounded = Math.ceil(dominanceN / 50) * 50;
  const recommendedLargeN = Math.min(ceilN, Math.max(floorN, rounded));

  return {
    recommendedLargeN,
    isSuperlinear: true,
    alphaQ: +effectiveAlpha.toFixed(3),
    superlinearShare: +sQ.toFixed(4),
    linearShare: +sL.toFixed(4),
    crossoverN,
    dominanceN,
    reason:
      recommendedLargeN > safeDefault
        ? "raised-above-superlinear-crossover"
        : "default-already-above-crossover",
  };
}
