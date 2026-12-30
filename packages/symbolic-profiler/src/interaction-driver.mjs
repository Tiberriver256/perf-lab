import { fitPowerLaw } from "./scaling.mjs";
import { createBrowserGlobals } from "./react-harness.mjs";

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function hrNowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function round(n, digits = 4) {
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function mean(values) {
  if (!values || values.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i];
  return sum / values.length;
}

function median(values) {
  if (!values || values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Cycle-safe structural size estimator for retained state tracking.
 * Counts entries across Arrays, Maps, Sets, plain objects, and function references
 * (listeners / subscribers) without mutating the inspected state.
 */
export function estimateRetainedSize(root, { maxVisited = 25000 } = {}) {
  if (root === null || root === undefined || typeof root !== "object") {
    return {
      totalEntries: 0,
      estimatedBytes: typeof root === "string" ? root.length * 2 : 8,
      listeners: typeof root === "function" ? 1 : 0,
      collectionBreakdown: { arrays: 0, maps: 0, sets: 0, objects: 0, listeners: 0 },
      truncated: false,
    };
  }

  const visited = new Set();
  const stack = [root];
  let totalEntries = 0;
  let estimatedBytes = 0;
  let arrays = 0;
  let maps = 0;
  let sets = 0;
  let objects = 0;
  let listeners = 0;
  let truncated = false;

  while (stack.length > 0) {
    if (visited.size >= maxVisited) {
      truncated = true;
      break;
    }
    const cur = stack.pop();
    if (cur === null || cur === undefined) continue;
    const t = typeof cur;
    if (t === "function") {
      listeners += 1;
      estimatedBytes += 64;
      continue;
    }
    if (t !== "object") {
      estimatedBytes += t === "string" ? 16 + cur.length * 2 : 8;
      continue;
    }
    if (visited.has(cur)) continue;
    visited.add(cur);

    if (Array.isArray(cur)) {
      arrays += cur.length;
      totalEntries += cur.length;
      estimatedBytes += 32 + cur.length * 8;
      for (let i = 0; i < cur.length; i++) {
        const v = cur[i];
        if (v !== null && (typeof v === "object" || typeof v === "function")) {
          stack.push(v);
        } else if (typeof v === "string") {
          estimatedBytes += v.length * 2;
        }
      }
      continue;
    }

    if (cur instanceof Map) {
      maps += cur.size;
      totalEntries += cur.size;
      estimatedBytes += 64 + cur.size * 32;
      for (const [k, v] of cur.entries()) {
        if (k !== null && (typeof k === "object" || typeof k === "function")) stack.push(k);
        else if (typeof k === "string") estimatedBytes += k.length * 2;
        if (v !== null && (typeof v === "object" || typeof v === "function")) stack.push(v);
        else if (typeof v === "string") estimatedBytes += v.length * 2;
      }
      continue;
    }

    if (cur instanceof Set) {
      sets += cur.size;
      totalEntries += cur.size;
      estimatedBytes += 64 + cur.size * 16;
      for (const v of cur.values()) {
        if (v !== null && (typeof v === "object" || typeof v === "function")) stack.push(v);
        else if (typeof v === "string") estimatedBytes += v.length * 2;
      }
      continue;
    }

    if (ArrayBuffer.isView(cur)) {
      totalEntries += cur.byteLength;
      estimatedBytes += 32 + cur.byteLength;
      continue;
    }

    if (cur instanceof Date || cur instanceof RegExp) {
      estimatedBytes += 48;
      continue;
    }

    const keys = Object.keys(cur);
    objects += keys.length;
    totalEntries += keys.length;
    estimatedBytes += 48 + keys.length * 16;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      let v;
      try {
        v = cur[k];
      } catch {
        continue;
      }
      if (v !== null && (typeof v === "object" || typeof v === "function")) {
        stack.push(v);
      } else if (typeof v === "string") {
        estimatedBytes += v.length * 2;
      }
    }
  }

  return {
    totalEntries,
    estimatedBytes,
    listeners,
    collectionBreakdown: { arrays, maps, sets, objects, listeners },
    truncated,
  };
}

/**
 * Compute sequence scaling metrics from per-step durations.
 * - `alpha_seq`: power-law exponent of cumulative time T(k) ~ c * k^alpha_seq
 *     - O(1) per step => T(k) ~ k^1 => alpha_seq ~ 1.0
 *     - O(k) per step => T(k) ~ k^2 => alpha_seq ~ 2.0
 * - `perStepAlpha`: power-law exponent of windowed per-step mean time t(k) ~ c * k^perStepAlpha
 *     - O(1) per step => perStepAlpha ~ 0.0
 *     - O(k) per step => perStepAlpha ~ 1.0
 */
function analyzeSequenceTimings(stepTimingsMs, windowCount = 8) {
  const K = stepTimingsMs.length;
  if (K === 0) {
    return {
      alpha_seq: 0,
      perStepAlpha: 0,
      r2: 0,
      earlyVsLateRatio: 1,
      checkpoints: [],
    };
  }

  const numWindows = Math.max(2, Math.min(windowCount, Math.floor(K / 2) || 1));
  const windowSize = Math.max(1, Math.floor(K / numWindows));
  const windows = [];
  const checkpoints = [];

  let rawCum = 0;
  for (let w = 0; w < numWindows; w++) {
    const start = w * windowSize;
    const end = w === numWindows - 1 ? K : Math.min(K, (w + 1) * windowSize);
    if (start >= end) continue;
    const slice = stepTimingsMs.slice(start, end);
    const wMedian = Math.max(1e-6, median(slice));
    const wMean = mean(slice);
    const len = end - start;
    rawCum += wMean * len;

    const kEnd = end;
    const kMid = (start + 1 + end) / 2;
    windows.push({ start, end, len, kEnd, kMid, wMedian, wMean });
    checkpoints.push({
      k: kEnd,
      cumulativeMs: round(rawCum, 4),
      windowMeanMs: round(wMean, 5),
      windowMedianMs: round(wMedian, 5),
    });
  }

  // Detect cold-start / V8 JIT tier-up cliffs in the first half of the sequence
  // and fit the steady-state post-cliff regime when at least 3 windows remain.
  // Window 0 has disproportionate leverage in log-log space and is most affected
  // by Ignition -> Maglev -> TurboFan tier-up, so trim any early drop.
  let fitStartIdx = 0;
  let peakBefore = windows[0]?.wMedian ?? 0;
  const maxCliffSearch = Math.max(1, Math.floor(windows.length / 2));
  for (let w = 1; w <= maxCliffSearch && windows.length - w >= 3; w++) {
    if (windows[w].wMedian < peakBefore * 0.75) {
      fitStartIdx = w;
      peakBefore = windows[w].wMedian;
    } else if (windows[w].wMedian > peakBefore) {
      peakBefore = windows[w].wMedian;
    }
  }

  const activeWindows = windows.slice(fitStartIdx);
  const stepPoints = activeWindows.map((w) => ({ n: w.kMid, val: w.wMedian }));
  const stepFit = fitPowerLaw(stepPoints);

  // Per-step time t(k) ~ c * k^perStepAlpha implies cumulative sequence cost
  // T(K) = sum_{k=1..K} t(k) ~ K^(1 + perStepAlpha). Using per-window medians
  // avoids window-0 warmup/GC bias leaking into all subsequent cumulative points.
  const alpha_seq = round(Math.max(0, 1 + stepFit.alpha), 3);
  const r2 = stepFit.r2;

  const earlyMed =
    activeWindows[0]?.wMedian ?? median(stepTimingsMs.slice(0, Math.max(1, Math.floor(K * 0.25))));
  const lateMed =
    activeWindows[activeWindows.length - 1]?.wMedian ??
    median(stepTimingsMs.slice(K - Math.max(1, Math.floor(K * 0.25))));
  const earlyVsLateRatio = earlyMed > 1e-9 ? lateMed / earlyMed : lateMed > 0 ? Infinity : 1;

  return {
    alpha_seq,
    perStepAlpha: stepFit.alpha,
    r2,
    earlyVsLateRatio: Number.isFinite(earlyVsLateRatio) ? round(earlyVsLateRatio, 3) : 999,
    checkpoints,
  };
}

// ---------------------------------------------------------------------------
// 1. Stateful Sequence Profiler (Blind Spot #1: multi-call stateful growth)
// ---------------------------------------------------------------------------

/**
 * Execute a stateful function/component across `largeK` sequential transitions,
 * tracking per-step CPU growth (via power-law `alpha_seq`) and retained-state
 * growth (unbounded Maps, arrays, objects, or leaked listeners).
 *
 * @param {object} options
 * @param {Function} options.fn - `(state, stepInput, stepIndex) => any` when `createState` is provided,
 *   or `(stepInput, stepIndex) => any` when `createState` is omitted.
 * @param {Function} [options.createState] - Factory returning fresh state for the sequence.
 * @param {Array|Function} [options.steps] - Sequence of step inputs or `(k) => stepInput`.
 * @param {Function} [options.scaleStep] - Optional `(stepInput, k) => scaledStepInput`.
 * @param {number} [options.largeK=200] - Number of sequential transitions to execute.
 * @param {boolean} [options.immutable=false] - If true and `createState` is provided, replaces `state` with `fn`'s return value.
 * @param {boolean} [options.warmup=true] - Warm up JIT on a disposable state instance (only when `createState` is provided).
 * @param {number} [options.warmupSteps=8] - Number of warmup steps on disposable state.
 * @param {Function} [options.measureState] - Optional custom `(state) => number` entry counter.
 * @param {number} [options.sampleEvery] - Interval for retained-state snapshots (defaults to ~10 samples across K).
 * @param {number} [options.superlinearThreshold=1.4] - `alpha_seq` threshold for flagging O(K^2) / superlinear sequence CPU.
 */
export async function profileStatefulSequence({
  fn,
  createState,
  steps,
  scaleStep,
  largeK = 200,
  immutable = false,
  warmup = true,
  warmupSteps = 32,
  measureState,
  sampleEvery,
  superlinearThreshold = 1.4,
} = {}) {
  if (typeof fn !== "function") {
    throw new TypeError("profileStatefulSequence requires `fn` to be a function");
  }
  const K = Math.max(1, Math.floor(Number(largeK) || 200));
  const hasStateFactory = typeof createState === "function";

  function resolveStepInput(k) {
    let base;
    if (typeof steps === "function") {
      base = steps(k);
    } else if (Array.isArray(steps) && steps.length > 0) {
      base = steps[k % steps.length];
    } else {
      base = { step: k, id: `item-${k}`, value: k };
    }
    return typeof scaleStep === "function" ? scaleStep(base, k) : base;
  }

  // Warm up V8 JIT on a separate disposable state instance so cold compilation
  // does not distort early step timings.
  if (warmup && hasStateFactory && warmupSteps > 0) {
    let warmState = createState();
    const wCount = Math.min(warmupSteps, Math.max(2, Math.floor(K / 4)));
    for (let i = 0; i < wCount; i++) {
      const inp = resolveStepInput(i);
      const ret = fn(warmState, inp, i);
      const resolved = ret && typeof ret.then === "function" ? await ret : ret;
      if (immutable && resolved !== undefined) warmState = resolved;
    }
  }

  let state = hasStateFactory ? createState() : undefined;
  const stride = Math.max(1, Number(sampleEvery) || Math.max(1, Math.floor(K / 10)));

  function snapshotState(k) {
    if (!hasStateFactory && state === undefined) {
      return null;
    }
    if (typeof measureState === "function") {
      const customEntries = Number(measureState(state)) || 0;
      return {
        k,
        totalEntries: customEntries,
        listeners: 0,
        estimatedBytes: customEntries * 16,
        collectionBreakdown: { arrays: 0, maps: 0, sets: 0, objects: customEntries, listeners: 0 },
      };
    }
    const est = estimateRetainedSize(state);
    return {
      k,
      totalEntries: est.totalEntries,
      listeners: est.listeners,
      estimatedBytes: est.estimatedBytes,
      collectionBreakdown: est.collectionBreakdown,
    };
  }

  const stateSamples = [];
  const initialSnap = snapshotState(0);
  if (initialSnap) stateSamples.push(initialSnap);

  const heapBefore = process.memoryUsage().heapUsed;
  const stepTimingsMs = new Array(K);
  let maxStepMs = 0;
  const totalStart = hrNowMs();

  for (let k = 0; k < K; k++) {
    const stepInput = resolveStepInput(k);
    const t0 = hrNowMs();
    const ret = hasStateFactory ? fn(state, stepInput, k) : fn(stepInput, k);
    const resolved = ret && typeof ret.then === "function" ? await ret : ret;
    const elapsed = hrNowMs() - t0;

    if (hasStateFactory && immutable && resolved !== undefined) {
      state = resolved;
    }

    stepTimingsMs[k] = elapsed;
    if (elapsed > maxStepMs) maxStepMs = elapsed;

    const stepNum = k + 1;
    if (stepNum % stride === 0 || stepNum === K) {
      const snap = snapshotState(stepNum);
      if (snap) stateSamples.push(snap);
    }
  }

  const totalDurationMs = hrNowMs() - totalStart;
  const heapAfter = process.memoryUsage().heapUsed;
  const heapDeltaBytes = heapAfter - heapBefore;

  const timingAnalysis = analyzeSequenceTimings(stepTimingsMs);
  const { alpha_seq, perStepAlpha, r2, earlyVsLateRatio, checkpoints } = timingAnalysis;

  // Analyze retained-state growth across samples
  const tracked = stateSamples.length >= 2;
  const firstSnap = stateSamples[0] ?? {
    totalEntries: 0,
    listeners: 0,
    collectionBreakdown: { arrays: 0, maps: 0, sets: 0, objects: 0, listeners: 0 },
  };
  const midSnap = stateSamples[Math.floor(stateSamples.length / 2)] ?? firstSnap;
  const lastSnap = stateSamples[stateSamples.length - 1] ?? firstSnap;

  const deltaEntries = lastSnap.totalEntries - firstSnap.totalEntries;
  const growthRatePerStep = deltaEntries / K;
  const secondHalfSteps = Math.max(1, (lastSnap.k ?? K) - (midSnap.k ?? Math.floor(K / 2)));
  const secondHalfDelta = lastSnap.totalEntries - midSnap.totalEntries;
  const secondHalfGrowthRate = secondHalfDelta / secondHalfSteps;

  const deltaListeners = lastSnap.listeners - firstSnap.listeners;
  const secondHalfListenerDelta = lastSnap.listeners - midSnap.listeners;

  // Unbounded growth: entries keep growing significantly in the second half of the sequence
  // (distinguishing bounded caches/buffers that plateau from unbounded leaks).
  const isUnboundedGrowth =
    tracked &&
    K >= 8 &&
    deltaEntries >= Math.max(8, K * 0.25) &&
    secondHalfDelta > 0 &&
    secondHalfGrowthRate >= 0.2;

  const hasListenerLeak =
    tracked &&
    K >= 8 &&
    deltaListeners >= Math.max(4, Math.floor(K * 0.2)) &&
    secondHalfListenerDelta > 0;

  const isSuperlinear =
    K >= 8 && alpha_seq >= superlinearThreshold && (earlyVsLateRatio >= 1.4 || perStepAlpha >= 0.5);

  const findings = [];
  if (isSuperlinear) {
    findings.push({
      kind: "superlinear-sequence-cpu",
      severity: "high",
      alpha_seq,
      perStepAlpha,
      earlyVsLateRatio,
      message: `Sequential transitions exhibit superlinear CPU growth (alpha_seq=${alpha_seq}, perStepAlpha=${perStepAlpha}, late/early=${earlyVsLateRatio}x across K=${K} steps).`,
    });
  }
  if (isUnboundedGrowth) {
    findings.push({
      kind: "unbounded-state-growth",
      severity: "high",
      deltaEntries,
      growthRatePerStep: round(growthRatePerStep, 3),
      secondHalfGrowthRate: round(secondHalfGrowthRate, 3),
      collectionBreakdown: lastSnap.collectionBreakdown,
      message: `Retained state grew unboundedly by +${deltaEntries} entries (${round(growthRatePerStep, 2)}/step, second-half ${round(secondHalfGrowthRate, 2)}/step).`,
    });
  }
  if (hasListenerLeak) {
    findings.push({
      kind: "listener-leak",
      severity: "high",
      initialListeners: firstSnap.listeners,
      finalListeners: lastSnap.listeners,
      deltaListeners,
      message: `Retained listener/callback count grew from ${firstSnap.listeners} to ${lastSnap.listeners} (+${deltaListeners} across K=${K} steps).`,
    });
  }

  return {
    largeK: K,
    completedSteps: K,
    totalDurationMs: round(totalDurationMs, 4),
    meanStepMs: round(totalDurationMs / K, 5),
    maxStepMs: round(maxStepMs, 5),
    alpha_seq,
    alphaSeq: alpha_seq,
    perStepAlpha,
    r2,
    earlyVsLateRatio,
    isSuperlinear,
    stepTimingsMs,
    checkpoints,
    retainedState: {
      tracked,
      initialEntries: firstSnap.totalEntries,
      finalEntries: lastSnap.totalEntries,
      deltaEntries,
      growthRatePerStep: round(growthRatePerStep, 4),
      secondHalfDelta,
      secondHalfGrowthRate: round(secondHalfGrowthRate, 4),
      isUnboundedGrowth,
      initialListeners: firstSnap.listeners,
      finalListeners: lastSnap.listeners,
      deltaListeners,
      hasListenerLeak,
      collectionBreakdown: lastSnap.collectionBreakdown,
      samples: stateSamples.map((s) => ({
        k: s.k,
        totalEntries: s.totalEntries,
        listeners: s.listeners,
        estimatedBytes: s.estimatedBytes,
      })),
    },
    heapDeltaBytes,
    findings,
    ...(hasStateFactory ? { state } : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. Lightweight React Hook & Interaction Runner (Blind Spot #1: UI updates)
// ---------------------------------------------------------------------------

const REACT_ELEMENT_TYPE = Symbol.for("react.element");

let activeHookRuntime = null;

function requireHookRuntime(hookName) {
  if (!activeHookRuntime) {
    throw new Error(
      `${hookName} must be called inside a component rendered by profileReactInteractions / createHookRuntime`,
    );
  }
  return activeHookRuntime;
}

function depsChanged(prevDeps, nextDeps) {
  if (!prevDeps || !nextDeps) return true;
  if (prevDeps.length !== nextDeps.length) return true;
  for (let i = 0; i < prevDeps.length; i++) {
    if (!Object.is(prevDeps[i], nextDeps[i])) return true;
  }
  return false;
}

export function createElement(type, props, ...children) {
  const normalizedProps = props ? { ...props } : {};
  if (children.length === 1) {
    normalizedProps.children = children[0];
  } else if (children.length > 1) {
    normalizedProps.children = children;
  }
  return {
    $$typeof: REACT_ELEMENT_TYPE,
    type,
    key: props?.key ?? null,
    props: normalizedProps,
  };
}

export function useState(initialState) {
  return requireHookRuntime("useState").useState(initialState);
}

export function useReducer(reducer, initialArg, init) {
  return requireHookRuntime("useReducer").useReducer(reducer, initialArg, init);
}

export function useEffect(effect, deps) {
  return requireHookRuntime("useEffect").useEffect(effect, deps);
}

export function useLayoutEffect(effect, deps) {
  return requireHookRuntime("useLayoutEffect").useLayoutEffect(effect, deps);
}

export function useMemo(factory, deps) {
  return requireHookRuntime("useMemo").useMemo(factory, deps);
}

export function useCallback(fn, deps) {
  return requireHookRuntime("useCallback").useCallback(fn, deps);
}

export function useRef(initialValue) {
  return requireHookRuntime("useRef").useRef(initialValue);
}

export function useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot) {
  return requireHookRuntime("useSyncExternalStore").useSyncExternalStore(
    subscribe,
    getSnapshot,
    getServerSnapshot,
  );
}

/**
 * Create a lightweight React-compatible hook runtime supporting stateful
 * renders, nested function components, effects + cleanups, `useSyncExternalStore`,
 * and cascade detection (`useEffect -> setState`).
 */
export function createHookRuntime({ browserGlobals = null } = {}) {
  const globals = browserGlobals ?? createBrowserGlobals();
  const instances = new Map(); // pathKey -> { hooks: [], cleanups: Map }
  let currentInstance = null;
  let hookCursor = 0;

  let pendingEffects = [];
  let pendingLayoutEffects = [];
  let needsRerender = false;
  let isFlushingEffects = false;
  let currentEffectMeta = null;

  const stats = {
    totalRenders: 0,
    totalEffectRuns: 0,
    totalStateUpdates: 0,
    effectTriggeredUpdates: 0,
    cascadeEvents: [],
  };

  let currentPhase = "mount";
  let currentStep = -1;
  let currentCascadeDepth = 0;

  function getInstance(pathKey) {
    let inst = instances.get(pathKey);
    if (!inst) {
      inst = {
        pathKey,
        hooks: [],
        cleanups: new Map(),
        storeUnsubs: new Map(),
      };
      instances.set(pathKey, inst);
    }
    return inst;
  }

  function scheduleUpdate(source = "setState") {
    stats.totalStateUpdates += 1;
    needsRerender = true;
    if (isFlushingEffects) {
      stats.effectTriggeredUpdates += 1;
      stats.cascadeEvents.push({
        phase: currentPhase,
        step: currentStep,
        depth: currentCascadeDepth + 1,
        effectHookIndex: currentEffectMeta?.hookIndex ?? -1,
        source,
      });
    }
  }

  function nextHookSlot() {
    const idx = hookCursor++;
    return { idx, inst: currentInstance };
  }

  const hooksApi = {
    globals,
    createElement,

    useState(initialState) {
      const { idx, inst } = nextHookSlot();
      if (inst.hooks.length <= idx) {
        const val = typeof initialState === "function" ? initialState() : initialState;
        const slot = { kind: "state", value: val };
        slot.setter = (action) => {
          const next = typeof action === "function" ? action(slot.value) : action;
          if (!Object.is(slot.value, next)) {
            slot.value = next;
            scheduleUpdate("useState");
          }
        };
        inst.hooks.push(slot);
      }
      const slot = inst.hooks[idx];
      return [slot.value, slot.setter];
    },

    useReducer(reducer, initialArg, init) {
      const { idx, inst } = nextHookSlot();
      if (inst.hooks.length <= idx) {
        const val = typeof init === "function" ? init(initialArg) : initialArg;
        const slot = { kind: "reducer", value: val, reducer };
        slot.dispatch = (action) => {
          const next = slot.reducer(slot.value, action);
          if (!Object.is(slot.value, next)) {
            slot.value = next;
            scheduleUpdate("useReducer");
          }
        };
        inst.hooks.push(slot);
      } else {
        inst.hooks[idx].reducer = reducer;
      }
      const slot = inst.hooks[idx];
      return [slot.value, slot.dispatch];
    },

    useEffect(effect, deps) {
      const { idx, inst } = nextHookSlot();
      const prev = inst.hooks[idx];
      const shouldRun = !prev || deps === undefined || depsChanged(prev.deps, deps);
      inst.hooks[idx] = { kind: "effect", deps };
      if (shouldRun) {
        pendingEffects.push({ inst, hookIndex: idx, effect });
      }
    },

    useLayoutEffect(effect, deps) {
      const { idx, inst } = nextHookSlot();
      const prev = inst.hooks[idx];
      const shouldRun = !prev || deps === undefined || depsChanged(prev.deps, deps);
      inst.hooks[idx] = { kind: "layoutEffect", deps };
      if (shouldRun) {
        pendingLayoutEffects.push({ inst, hookIndex: idx, effect });
      }
    },

    useMemo(factory, deps) {
      const { idx, inst } = nextHookSlot();
      const prev = inst.hooks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        const value = factory();
        inst.hooks[idx] = { kind: "memo", deps, value };
        return value;
      }
      return prev.value;
    },

    useCallback(fn, deps) {
      return hooksApi.useMemo(() => fn, deps);
    },

    useRef(initialValue) {
      const { idx, inst } = nextHookSlot();
      if (inst.hooks.length <= idx) {
        inst.hooks.push({ kind: "ref", ref: { current: initialValue } });
      }
      return inst.hooks[idx].ref;
    },

    useSyncExternalStore(subscribe, getSnapshot) {
      const { idx, inst } = nextHookSlot();
      const snapshot = getSnapshot();
      if (inst.hooks.length <= idx) {
        const slot = { kind: "externalStore", value: snapshot, subscribe, getSnapshot };
        const onStoreChange = () => {
          const next = slot.getSnapshot();
          if (!Object.is(slot.value, next)) {
            slot.value = next;
            scheduleUpdate("useSyncExternalStore");
          }
        };
        const subResult = subscribe(onStoreChange);
        const unsub =
          typeof subResult === "function"
            ? subResult
            : subResult && typeof subResult.unsubscribe === "function"
              ? () => subResult.unsubscribe()
              : () => {};
        inst.storeUnsubs.set(idx, unsub);
        inst.hooks.push(slot);
      } else {
        const slot = inst.hooks[idx];
        slot.getSnapshot = getSnapshot;
        slot.value = snapshot;
      }
      return inst.hooks[idx].value;
    },
  };

  function renderNode(node, pathKey) {
    if (node === null || node === undefined || typeof node !== "object") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((child, i) => renderNode(child, `${pathKey}[${i}]`));
    }
    if (typeof node.type === "function") {
      const childPath = `${pathKey}/${node.type.name || "Anon"}${node.key != null ? `:${node.key}` : ""}`;
      const rendered = invokeComponent(node.type, node.props ?? {}, childPath);
      return renderNode(rendered, childPath);
    }
    if (node.props && "children" in node.props) {
      const renderedChildren = renderNode(node.props.children, `${pathKey}.c`);
      return {
        ...node,
        props: {
          ...node.props,
          children: renderedChildren,
        },
      };
    }
    return node;
  }

  function invokeComponent(comp, props, pathKey) {
    const prevInst = currentInstance;
    const prevCursor = hookCursor;
    const prevRuntime = activeHookRuntime;

    currentInstance = getInstance(pathKey);
    hookCursor = 0;
    activeHookRuntime = hooksApi;

    try {
      return comp(props, hooksApi);
    } finally {
      currentInstance = prevInst;
      hookCursor = prevCursor;
      activeHookRuntime = prevRuntime;
    }
  }

  function flushEffectQueue(queue) {
    const batch = queue.splice(0, queue.length);
    if (batch.length === 0) return;
    isFlushingEffects = true;
    try {
      for (const item of batch) {
        const prevCleanup = item.inst.cleanups.get(item.hookIndex);
        if (typeof prevCleanup === "function") {
          try {
            prevCleanup();
          } catch {
            // ignore cleanup error during profiling
          }
          item.inst.cleanups.delete(item.hookIndex);
        }
        currentEffectMeta = item;
        stats.totalEffectRuns += 1;
        const cleanup = item.effect();
        if (typeof cleanup === "function") {
          item.inst.cleanups.set(item.hookIndex, cleanup);
        }
      }
    } finally {
      currentEffectMeta = null;
      isFlushingEffects = false;
    }
  }

  function renderAndFlush(
    rootComp,
    props,
    { phase = "update", step = -1, maxCascadeDepth = 25 } = {},
  ) {
    currentPhase = phase;
    currentStep = step;
    currentCascadeDepth = 0;

    let tree = null;
    let rendersInFlush = 0;
    let cascadeDepth = 0;
    let infiniteLoopDetected = false;

    needsRerender = true;
    while (needsRerender) {
      needsRerender = false;
      stats.totalRenders += 1;
      rendersInFlush += 1;

      const rawTree = invokeComponent(rootComp, props, "root");
      tree = renderNode(rawTree, "root");

      flushEffectQueue(pendingLayoutEffects);
      flushEffectQueue(pendingEffects);

      if (needsRerender) {
        cascadeDepth += 1;
        currentCascadeDepth = cascadeDepth;
        if (cascadeDepth >= maxCascadeDepth) {
          infiniteLoopDetected = true;
          needsRerender = false;
          break;
        }
      }
    }

    return { tree, rendersInFlush, cascadeDepth, infiniteLoopDetected };
  }

  function unmount() {
    for (const inst of instances.values()) {
      for (const cleanup of inst.cleanups.values()) {
        if (typeof cleanup === "function") {
          try {
            cleanup();
          } catch {
            // ignore
          }
        }
      }
      inst.cleanups.clear();
      for (const unsub of inst.storeUnsubs.values()) {
        if (typeof unsub === "function") {
          try {
            unsub();
          } catch {
            // ignore
          }
        }
      }
      inst.storeUnsubs.clear();
    }
    instances.clear();
  }

  return {
    hooks: hooksApi,
    globals,
    stats,
    renderAndFlush,
    hasPendingUpdate: () => needsRerender,
    markDirty: () => {
      needsRerender = true;
    },
    unmount,
  };
}

function countTreeNodes(node) {
  if (node === null || node === undefined || typeof node !== "object") return 0;
  if (Array.isArray(node)) {
    let sum = 0;
    for (let i = 0; i < node.length; i++) sum += countTreeNodes(node[i]);
    return sum;
  }
  let count = 1;
  if (node.props && "children" in node.props) {
    count += countTreeNodes(node.props.children);
  }
  return count;
}

function normalizeEventHandlerName(actionType) {
  const map = {
    change: "onChange",
    onchange: "onChange",
    click: "onClick",
    onclick: "onClick",
    scroll: "onScroll",
    onscroll: "onScroll",
    input: "onInput",
    oninput: "onInput",
    submit: "onSubmit",
    onsubmit: "onSubmit",
    keydown: "onKeyDown",
    onkeydown: "onKeyDown",
    keyup: "onKeyUp",
    onkeyup: "onKeyUp",
    focus: "onFocus",
    onfocus: "onFocus",
    blur: "onBlur",
    onblur: "onBlur",
  };
  const lower = String(actionType ?? "").toLowerCase();
  if (map[lower]) return map[lower];
  if (typeof actionType === "string" && actionType.startsWith("on")) return actionType;
  return null;
}

function findHandlerTarget(node, handlerName, targetSelector) {
  if (node === null || node === undefined || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const found = findHandlerTarget(node[i], handlerName, targetSelector);
      if (found) return found;
    }
    return null;
  }
  const props = node.props ?? {};
  const hasHandler = typeof props[handlerName] === "function";
  if (hasHandler) {
    if (!targetSelector) return node;
    const matchesTarget =
      props.id === targetSelector ||
      props["data-testid"] === targetSelector ||
      props.testId === targetSelector ||
      props.name === targetSelector ||
      props.role === targetSelector ||
      node.type === targetSelector;
    if (matchesTarget) return node;
  }
  if ("children" in props) {
    return findHandlerTarget(props.children, handlerName, targetSelector);
  }
  return null;
}

function buildSyntheticEvent(handlerName, action, node) {
  const baseTarget = {
    value: action.value ?? node?.props?.value ?? "",
    checked: action.checked ?? node?.props?.checked ?? false,
    scrollTop: action.scrollTop ?? 0,
    scrollLeft: action.scrollLeft ?? 0,
    id: node?.props?.id ?? "",
    name: node?.props?.name ?? "",
  };
  return {
    type: handlerName.replace(/^on/, "").toLowerCase(),
    target: baseTarget,
    currentTarget: baseTarget,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
    persist() {},
    ...action.event,
  };
}

/**
 * Mount a React component (using the lightweight hook runtime + browser globals),
 * fire simulated user/state interactions (`onChange`, `onClick`, `onScroll`, prop
 * updates, store updates, or custom callbacks) across K steps, and measure:
 *  - mount-phase cost vs update-phase cost
 *  - re-render amplification (renders per interaction)
 *  - `useEffect -> setState` cascades (including infinite cascade protection)
 *  - sequential update scaling (`alpha_seq`)
 *
 * @param {object} options
 * @param {Function} options.renderComponent - Function component `(props, hooks) => elementTree`.
 * @param {Array|Function} [options.actions=[]] - Sequence of interactions or `(step, ctx) => action`.
 * @param {number} [options.largeN=100] - Default item count for synthesized initial props.
 * @param {object|Function} [options.initialProps] - Initial props object or `(largeN) => props`.
 * @param {object} [options.store] - Optional store (e.g. from `synthesizeStoreState`) passed in props/context.
 * @param {number} [options.steps] - Number of interaction steps (defaults to `actions.length` or 20).
 * @param {number} [options.maxCascadeDepth=25] - Guard against infinite `useEffect -> setState` loops.
 * @param {object} [options.browserGlobals] - Optional browser globals overrides.
 */
export async function profileReactInteractions({
  renderComponent,
  actions = [],
  largeN = 100,
  initialProps,
  store = null,
  steps,
  maxCascadeDepth = 25,
  browserGlobals = null,
} = {}) {
  if (typeof renderComponent !== "function") {
    throw new TypeError("profileReactInteractions requires `renderComponent` to be a function");
  }

  const N = Math.max(1, Math.floor(Number(largeN) || 100));
  const runtime = createHookRuntime({
    browserGlobals: browserGlobals ?? createBrowserGlobals(),
  });

  let currentProps =
    typeof initialProps === "function"
      ? initialProps(N)
      : initialProps && typeof initialProps === "object"
        ? { ...initialProps }
        : {
            items: createSyntheticItems(N),
            count: N,
            ...(store ? { store } : {}),
          };

  if (store && !("store" in currentProps)) {
    currentProps = { ...currentProps, store };
  }

  // --- Mount phase ---
  const mountStart = hrNowMs();
  const mountResult = runtime.renderAndFlush(renderComponent, currentProps, {
    phase: "mount",
    step: -1,
    maxCascadeDepth,
  });
  const mountDurationMs = hrNowMs() - mountStart;
  let currentTree = mountResult.tree;
  const mountEffectRuns = runtime.stats.totalEffectRuns;
  const mountCascades = runtime.stats.cascadeEvents.length;

  // --- Update / Interaction phase ---
  const stepCount =
    typeof steps === "number" && steps >= 0
      ? Math.floor(steps)
      : Array.isArray(actions)
        ? actions.length
        : typeof actions === "function"
          ? 20
          : 0;

  const stepTimingsMs = [];
  const stepRenders = [];
  const stepCascades = [];
  let totalUpdateRenders = 0;
  let maxObservedCascadeDepth = mountResult.cascadeDepth;
  let infiniteLoopDetected = mountResult.infiniteLoopDetected;
  let unhandledActions = 0;

  function fireEvent(handlerName, { target, value, scrollTop, scrollLeft, event } = {}) {
    const norm = normalizeEventHandlerName(handlerName) ?? handlerName;
    const node = findHandlerTarget(currentTree, norm, target);
    if (!node) return false;
    const synthetic = buildSyntheticEvent(norm, { value, scrollTop, scrollLeft, event }, node);
    node.props[norm](synthetic);
    return true;
  }

  const updateStart = hrNowMs();
  for (let i = 0; i < stepCount; i++) {
    const rawAction =
      typeof actions === "function"
        ? actions(i, {
            tree: currentTree,
            props: currentProps,
            store,
            globals: runtime.globals,
            step: i,
          })
        : Array.isArray(actions) && actions.length > 0
          ? actions[i % actions.length]
          : null;

    const rendersBefore = runtime.stats.totalRenders;
    const stepT0 = hrNowMs();
    let propsChanged = false;

    if (typeof rawAction === "function") {
      const ctx = {
        tree: currentTree,
        props: currentProps,
        setProps(next) {
          currentProps =
            typeof next === "function" ? next(currentProps) : { ...currentProps, ...next };
          propsChanged = true;
        },
        fireEvent,
        store,
        globals: runtime.globals,
        step: i,
      };
      const ret = rawAction(ctx, i);
      if (ret && typeof ret.then === "function") await ret;
    } else if (rawAction && typeof rawAction === "object") {
      const actionType = rawAction.type;
      const handlerName =
        actionType === "event"
          ? (normalizeEventHandlerName(rawAction.handler) ?? rawAction.handler)
          : normalizeEventHandlerName(actionType);

      if (handlerName) {
        const fired = fireEvent(handlerName, rawAction);
        if (!fired) unhandledActions += 1;
      } else if (actionType === "props" || actionType === "updateProps") {
        const next =
          typeof rawAction.props === "function"
            ? rawAction.props(currentProps, i)
            : { ...currentProps, ...rawAction.props };
        currentProps = next;
        propsChanged = true;
      } else if (actionType === "store" || actionType === "dispatch") {
        const targetStore = rawAction.store ?? store;
        if (typeof rawAction.update === "function") {
          const ret = rawAction.update(targetStore, i);
          if (ret && typeof ret.then === "function") await ret;
        } else if (targetStore && typeof targetStore.dispatch === "function" && rawAction.action) {
          targetStore.dispatch(rawAction.action);
        } else if (targetStore && typeof targetStore.setState === "function" && rawAction.partial) {
          targetStore.setState(rawAction.partial);
        } else if (targetStore && typeof targetStore.send === "function" && rawAction.event) {
          targetStore.send(rawAction.event);
        } else {
          unhandledActions += 1;
        }
      } else {
        unhandledActions += 1;
      }
    }

    let stepCascadeDepth = 0;
    if (propsChanged || runtime.hasPendingUpdate()) {
      const flushRes = runtime.renderAndFlush(renderComponent, currentProps, {
        phase: "update",
        step: i,
        maxCascadeDepth,
      });
      currentTree = flushRes.tree;
      stepCascadeDepth = flushRes.cascadeDepth;
      if (stepCascadeDepth > maxObservedCascadeDepth) {
        maxObservedCascadeDepth = stepCascadeDepth;
      }
      if (flushRes.infiniteLoopDetected) {
        infiniteLoopDetected = true;
      }
    }

    const elapsed = hrNowMs() - stepT0;
    const rendersThisStep = runtime.stats.totalRenders - rendersBefore;
    totalUpdateRenders += rendersThisStep;
    stepTimingsMs.push(elapsed);
    stepRenders.push(rendersThisStep);
    stepCascades.push(stepCascadeDepth);
  }
  const totalUpdateMs = hrNowMs() - updateStart;

  const timingAnalysis = analyzeSequenceTimings(stepTimingsMs);
  const meanUpdateMs = stepCount > 0 ? totalUpdateMs / stepCount : 0;
  const maxStepMs = stepTimingsMs.length > 0 ? Math.max(...stepTimingsMs) : 0;
  const rerenderAmplification = stepCount > 0 ? totalUpdateRenders / stepCount : 0;
  const totalCascades = runtime.stats.cascadeEvents.length;
  const updateCascades = totalCascades - mountCascades;
  const updateToMountRatio = mountDurationMs > 1e-6 ? meanUpdateMs / mountDurationMs : 0;

  const findings = [];
  if (totalCascades > 0 || infiniteLoopDetected) {
    findings.push({
      kind: "effect-setState-cascade",
      severity: "high",
      totalCascades,
      mountCascades,
      updateCascades,
      maxCascadeDepth: maxObservedCascadeDepth,
      infiniteLoopDetected,
      message: infiniteLoopDetected
        ? `Infinite useEffect -> setState cascade detected (hit cap of ${maxCascadeDepth} re-renders).`
        : `Detected ${totalCascades} useEffect -> setState cascade(s) (max depth=${maxObservedCascadeDepth}).`,
    });
  }
  if (stepCount > 0 && rerenderAmplification > 1.5) {
    findings.push({
      kind: "rerender-amplification",
      severity: rerenderAmplification >= 3 ? "high" : "medium",
      rerenderAmplification: round(rerenderAmplification, 3),
      totalUpdateRenders,
      stepCount,
      message: `Re-render amplification of ${round(rerenderAmplification, 2)}x (${totalUpdateRenders} renders across ${stepCount} interactions).`,
    });
  }
  if (stepCount >= 8 && timingAnalysis.alpha_seq >= 1.4 && timingAnalysis.earlyVsLateRatio >= 1.4) {
    findings.push({
      kind: "superlinear-update-cost",
      severity: "high",
      alpha_seq: timingAnalysis.alpha_seq,
      perStepAlpha: timingAnalysis.perStepAlpha,
      earlyVsLateRatio: timingAnalysis.earlyVsLateRatio,
      message: `Update cost scales superlinearly across interactions (alpha_seq=${timingAnalysis.alpha_seq}, late/early=${timingAnalysis.earlyVsLateRatio}x).`,
    });
  }

  const finalTreeNodeCount = countTreeNodes(currentTree);
  runtime.unmount();

  return {
    largeN: N,
    mount: {
      durationMs: round(mountDurationMs, 4),
      renderCount: mountResult.rendersInFlush,
      effectRuns: mountEffectRuns,
      cascadeCount: mountCascades,
      treeNodeCount: finalTreeNodeCount,
    },
    update: {
      stepCount,
      totalDurationMs: round(totalUpdateMs, 4),
      meanStepMs: round(meanUpdateMs, 5),
      maxStepMs: round(maxStepMs, 5),
      totalRenders: totalUpdateRenders,
      unhandledActions,
      alpha_seq: timingAnalysis.alpha_seq,
      alphaSeq: timingAnalysis.alpha_seq,
      perStepAlpha: timingAnalysis.perStepAlpha,
      r2: timingAnalysis.r2,
      earlyVsLateRatio: timingAnalysis.earlyVsLateRatio,
      stepTimingsMs,
      stepRenders,
      stepCascades,
      checkpoints: timingAnalysis.checkpoints,
    },
    mountVsUpdate: {
      mountDurationMs: round(mountDurationMs, 4),
      meanUpdateMs: round(meanUpdateMs, 5),
      totalUpdateMs: round(totalUpdateMs, 4),
      updateToMountRatio: round(updateToMountRatio, 3),
    },
    rerenderAmplification: round(rerenderAmplification, 3),
    effectCascades: {
      detected: totalCascades > 0 || infiniteLoopDetected,
      totalCascades,
      mountCascades,
      updateCascades,
      maxCascadeDepth: maxObservedCascadeDepth,
      infiniteLoopDetected,
      events: runtime.stats.cascadeEvents,
    },
    findings,
  };
}

// ---------------------------------------------------------------------------
// 3. Hydrated Store & Query-Cache State Synthesizer (Blind Spot #19)
// ---------------------------------------------------------------------------

const VALID_MODES = new Set(["empty", "loading", "hydrated"]);

export function createSyntheticItems(itemCount = 64) {
  const n = Math.max(0, Math.floor(Number(itemCount) || 0));
  const items = new Array(n);
  const statuses = ["active", "pending", "completed"];
  for (let i = 0; i < n; i++) {
    items[i] = {
      id: `item-${i}`,
      index: i,
      title: `Item ${i}`,
      name: `Item ${i}`,
      status: statuses[i % statuses.length],
      priority: (i % 5) + 1,
      score: (i * 17) % 100,
      tags: [`tag-${i % 4}`, `group-${i % 8}`],
      createdAt: 1700000000000 + i * 60000,
      updatedAt: 1700000000000 + i * 60000 + 5000,
    };
  }
  return items;
}

function normalizeFrameworkName(framework) {
  const raw = String(framework ?? "")
    .trim()
    .toLowerCase();
  if (
    raw === "tanstack-query" ||
    raw === "tanstack" ||
    raw === "react-query" ||
    raw === "query" ||
    raw === "@tanstack/react-query"
  ) {
    return "tanstack-query";
  }
  if (raw === "zustand") return "zustand";
  if (raw === "redux" || raw === "redux-toolkit" || raw === "rtk") return "redux";
  if (raw === "xstate" || raw === "xstate-v5" || raw === "actor") return "xstate";
  throw new Error(
    `Unsupported store framework "${framework}". Expected one of: tanstack-query, zustand, redux, xstate.`,
  );
}

function hashQueryKey(queryKey) {
  return JSON.stringify(Array.isArray(queryKey) ? queryKey : [queryKey]);
}

function queryKeyStartsWith(fullKey, prefixKey) {
  if (!Array.isArray(prefixKey) || prefixKey.length === 0) return true;
  if (!Array.isArray(fullKey) || fullKey.length < prefixKey.length) return false;
  for (let i = 0; i < prefixKey.length; i++) {
    if (!Object.is(fullKey[i], prefixKey[i])) return false;
  }
  return true;
}

function buildTanStackQueryClient({ itemCount, mode, queryKey = ["items"] }) {
  const queries = new Map(); // queryHash -> queryEntry
  const subscribers = new Set();
  const now = Date.now();
  let version = 0;

  function notify(event) {
    version += 1;
    for (const listener of Array.from(subscribers)) {
      listener(event);
    }
  }

  function upsertQuery(key, statePatch) {
    const arrKey = Array.isArray(key) ? key : [key];
    const queryHash = hashQueryKey(arrKey);
    const existing = queries.get(queryHash);
    const entry = {
      queryKey: arrKey,
      queryHash,
      state: {
        data: undefined,
        dataUpdateCount: 0,
        dataUpdatedAt: 0,
        error: null,
        errorUpdateCount: 0,
        errorUpdatedAt: 0,
        fetchFailureCount: 0,
        fetchStatus: "idle",
        isInvalidated: false,
        status: "pending",
        ...existing?.state,
        ...statePatch,
      },
    };
    queries.set(queryHash, entry);
    return entry;
  }

  if (mode === "loading") {
    upsertQuery(queryKey, {
      data: undefined,
      status: "pending",
      fetchStatus: "fetching",
      dataUpdatedAt: 0,
      isInvalidated: false,
    });
  } else if (mode === "hydrated") {
    const items = createSyntheticItems(itemCount);
    upsertQuery(queryKey, {
      data: items,
      status: "success",
      fetchStatus: "idle",
      dataUpdateCount: 1,
      dataUpdatedAt: now,
      isInvalidated: false,
    });
    for (let i = 0; i < items.length; i++) {
      upsertQuery(["item", items[i].id], {
        data: items[i],
        status: "success",
        fetchStatus: "idle",
        dataUpdateCount: 1,
        dataUpdatedAt: now,
        isInvalidated: false,
      });
    }
  }

  const queryCache = {
    getAll() {
      return [...queries.values()];
    },
    find(filters = {}) {
      const targetKey = filters.queryKey;
      if (!targetKey) return queries.values().next().value;
      return queries.get(hashQueryKey(targetKey));
    },
    findAll(filters = {}) {
      const all = [...queries.values()];
      if (!filters || !filters.queryKey) return all;
      const exact = Boolean(filters.exact);
      return all.filter((q) =>
        exact
          ? q.queryHash === hashQueryKey(filters.queryKey)
          : queryKeyStartsWith(q.queryKey, filters.queryKey),
      );
    },
    subscribe(listener) {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    clear() {
      queries.clear();
      notify({ type: "cleared" });
    },
  };

  return {
    framework: "tanstack-query",
    mode,
    itemCount: mode === "hydrated" ? itemCount : 0,
    getQueryCache() {
      return queryCache;
    },
    getQueryData(key) {
      const entry = queries.get(hashQueryKey(key));
      return entry?.state.data;
    },
    getQueryState(key) {
      const entry = queries.get(hashQueryKey(key));
      return entry?.state;
    },
    getQueriesData(filters = {}) {
      return queryCache.findAll(filters).map((q) => [q.queryKey, q.state.data]);
    },
    setQueryData(key, updater) {
      const existing = queries.get(hashQueryKey(key));
      const prevData = existing?.state.data;
      const nextData = typeof updater === "function" ? updater(prevData) : updater;
      const entry = upsertQuery(key, {
        data: nextData,
        status: "success",
        fetchStatus: "idle",
        dataUpdateCount: (existing?.state.dataUpdateCount ?? 0) + 1,
        dataUpdatedAt: Date.now(),
        isInvalidated: false,
      });
      notify({ type: "updated", query: entry });
      return nextData;
    },
    invalidateQueries(filters = {}) {
      const matches = queryCache.findAll(filters);
      for (const q of matches) {
        q.state = { ...q.state, isInvalidated: true };
      }
      notify({ type: "invalidated", count: matches.length });
      return Promise.resolve();
    },
    removeQueries(filters = {}) {
      const matches = queryCache.findAll(filters);
      for (const q of matches) {
        queries.delete(q.queryHash);
      }
      notify({ type: "removed", count: matches.length });
    },
    async prefetchQuery({ queryKey: key, queryFn }) {
      if (typeof queryFn === "function") {
        const data = await queryFn({ queryKey: key });
        this.setQueryData(key, data);
      }
    },
    async ensureQueryData({ queryKey: key, queryFn }) {
      const existing = this.getQueryData(key);
      if (existing !== undefined) return existing;
      if (typeof queryFn === "function") {
        const data = await queryFn({ queryKey: key });
        return this.setQueryData(key, data);
      }
      return undefined;
    },
    clear() {
      queryCache.clear();
    },
    dehydrate() {
      return {
        mutations: [],
        queries: [...queries.values()].map((q) => ({
          queryKey: q.queryKey,
          queryHash: q.queryHash,
          state: { ...q.state },
        })),
      };
    },
    subscribe(listener) {
      return queryCache.subscribe(listener);
    },
    getSnapshot() {
      return version;
    },
  };
}

function buildZustandStore({ itemCount, mode }) {
  const items = mode === "hydrated" ? createSyntheticItems(itemCount) : [];
  const initialState = {
    items,
    selectedId: items[0]?.id ?? null,
    filter: "",
    status: mode === "loading" ? "loading" : mode === "hydrated" ? "ready" : "idle",
    isLoading: mode === "loading",
    hydrated: mode === "hydrated",
    error: null,
  };

  let state = { ...initialState };
  const listeners = new Set();

  function getState() {
    return state;
  }

  function getInitialState() {
    return initialState;
  }

  function setState(partial, replace = false) {
    const nextState = typeof partial === "function" ? partial(state) : partial;
    if (!Object.is(nextState, state)) {
      const prevState = state;
      state =
        replace || typeof nextState !== "object" || nextState === null
          ? nextState
          : { ...state, ...nextState };
      for (const listener of Array.from(listeners)) {
        listener(state, prevState);
      }
    }
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function destroy() {
    listeners.clear();
  }

  // Callable store function (mirrors Zustand's `useStore(selector)` + vanilla methods)
  const store = function useSynthesizedZustandStore(selector) {
    return typeof selector === "function" ? selector(state) : state;
  };
  store.framework = "zustand";
  store.mode = mode;
  store.itemCount = items.length;
  store.getState = getState;
  store.getInitialState = getInitialState;
  store.setState = setState;
  store.subscribe = subscribe;
  store.destroy = destroy;

  return store;
}

function defaultReduxReducer(state, action) {
  if (!action || typeof action.type !== "string") return state;
  switch (action.type) {
    case "items/add":
    case "ADD_ITEM": {
      const item = action.payload;
      if (!item) return state;
      const items = [...state.items, item];
      const entities = { ...state.entities, [item.id]: item };
      const ids = [...state.ids, item.id];
      return { ...state, items, entities, ids, status: "succeeded", loading: false };
    }
    case "items/remove":
    case "REMOVE_ITEM": {
      const id = action.payload;
      const items = state.items.filter((it) => it.id !== id);
      const entities = { ...state.entities };
      delete entities[id];
      const ids = state.ids.filter((x) => x !== id);
      return { ...state, items, entities, ids };
    }
    case "items/update":
    case "UPDATE_ITEM": {
      const patch = action.payload;
      if (!patch || !patch.id) return state;
      const prev = state.entities[patch.id];
      if (!prev) return state;
      const nextItem = { ...prev, ...patch };
      const items = state.items.map((it) => (it.id === patch.id ? nextItem : it));
      const entities = { ...state.entities, [patch.id]: nextItem };
      return { ...state, items, entities };
    }
    case "items/setAll":
    case "SET_ITEMS": {
      const items = Array.isArray(action.payload) ? [...action.payload] : [];
      const entities = {};
      const ids = [];
      for (const it of items) {
        entities[it.id] = it;
        ids.push(it.id);
      }
      return { ...state, items, entities, ids, status: "succeeded", loading: false };
    }
    case "items/setFilter":
    case "SET_FILTER":
      return { ...state, filter: String(action.payload ?? "") };
    case "items/select":
    case "SELECT_ITEM":
      return { ...state, selectedId: action.payload ?? null };
    case "items/setLoading":
    case "SET_LOADING": {
      const loading = Boolean(action.payload);
      return { ...state, loading, status: loading ? "loading" : state.status };
    }
    case "items/reset":
    case "RESET":
      return {
        ...state,
        items: [],
        entities: {},
        ids: [],
        selectedId: null,
        filter: "",
        status: "idle",
        loading: false,
        error: null,
      };
    default:
      return state;
  }
}

function buildReduxStore({ itemCount, mode, reducer = defaultReduxReducer }) {
  const items = mode === "hydrated" ? createSyntheticItems(itemCount) : [];
  const entities = {};
  const ids = [];
  for (const it of items) {
    entities[it.id] = it;
    ids.push(it.id);
  }

  let currentReducer = reducer;
  let currentState = {
    items,
    entities,
    ids,
    selectedId: items[0]?.id ?? null,
    filter: "",
    status: mode === "loading" ? "loading" : mode === "hydrated" ? "succeeded" : "idle",
    loading: mode === "loading",
    error: null,
  };
  const listeners = new Set();

  return {
    framework: "redux",
    mode,
    itemCount: items.length,
    getState() {
      return currentState;
    },
    dispatch(action) {
      if (!action || typeof action !== "object" || typeof action.type !== "string") {
        throw new TypeError("Redux dispatch requires an action object with a string `type`");
      }
      const nextState = currentReducer(currentState, action);
      currentState = nextState;
      for (const listener of Array.from(listeners)) {
        listener();
      }
      return action;
    },
    subscribe(listener) {
      if (typeof listener !== "function") {
        throw new TypeError("Redux subscribe requires a listener function");
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    replaceReducer(nextReducer) {
      if (typeof nextReducer !== "function") {
        throw new TypeError("replaceReducer requires a function");
      }
      currentReducer = nextReducer;
    },
  };
}

function buildXStateActorSnapshot({ itemCount, mode }) {
  const items = mode === "hydrated" ? createSyntheticItems(itemCount) : [];
  let currentValue = mode; // "empty" | "loading" | "hydrated"
  let currentContext = {
    items,
    selectedId: items[0]?.id ?? null,
    filter: "",
    error: null,
  };
  const subscribers = new Set();

  function makeImmutableSnapshot() {
    const val = currentValue;
    const ctx = currentContext;
    return {
      value: val,
      status: "active",
      context: ctx,
      matches(stateValue) {
        return val === stateValue;
      },
      can(event) {
        const type = typeof event === "string" ? event : event?.type;
        return [
          "LOAD",
          "RESOLVE",
          "FAIL",
          "ADD_ITEM",
          "REMOVE_ITEM",
          "SET_FILTER",
          "SELECT_ITEM",
          "RESET",
        ].includes(type);
      },
    };
  }

  let latestSnapshot = makeImmutableSnapshot();

  function notify() {
    latestSnapshot = makeImmutableSnapshot();
    for (const sub of Array.from(subscribers)) {
      if (typeof sub === "function") sub(latestSnapshot);
      else if (sub && typeof sub.next === "function") sub.next(latestSnapshot);
    }
  }

  const actorSnapshot = {
    framework: "xstate",
    mode,
    itemCount: items.length,
    status: "active",
    get value() {
      return currentValue;
    },
    get context() {
      return currentContext;
    },
    matches(stateValue) {
      return currentValue === stateValue;
    },
    can(event) {
      return latestSnapshot.can(event);
    },
    getSnapshot() {
      return latestSnapshot;
    },
    send(event) {
      const ev = typeof event === "string" ? { type: event } : event;
      if (!ev || typeof ev.type !== "string") return;
      switch (ev.type) {
        case "LOAD":
          currentValue = "loading";
          currentContext = { ...currentContext, error: null };
          notify();
          break;
        case "RESOLVE": {
          const nextItems = Array.isArray(ev.items) ? ev.items : createSyntheticItems(itemCount);
          currentValue = "hydrated";
          currentContext = {
            ...currentContext,
            items: nextItems,
            selectedId: nextItems[0]?.id ?? null,
            error: null,
          };
          notify();
          break;
        }
        case "ADD_ITEM":
          if (ev.item) {
            currentValue = "hydrated";
            currentContext = {
              ...currentContext,
              items: [...currentContext.items, ev.item],
            };
            notify();
          }
          break;
        case "REMOVE_ITEM":
          currentContext = {
            ...currentContext,
            items: currentContext.items.filter((it) => it.id !== ev.id),
          };
          if (currentContext.items.length === 0) currentValue = "empty";
          notify();
          break;
        case "SET_FILTER":
          currentContext = { ...currentContext, filter: String(ev.filter ?? "") };
          notify();
          break;
        case "SELECT_ITEM":
          currentContext = { ...currentContext, selectedId: ev.id ?? null };
          notify();
          break;
        case "RESET":
          currentValue = "empty";
          currentContext = { items: [], selectedId: null, filter: "", error: null };
          notify();
          break;
        default:
          break;
      }
    },
    subscribe(observerOrFn) {
      subscribers.add(observerOrFn);
      return {
        unsubscribe() {
          subscribers.delete(observerOrFn);
        },
      };
    },
  };

  return actorSnapshot;
}

/**
 * Synthesize hydrated, loading, or empty store/cache state for common frontend
 * state management frameworks so components execute realistic data-rich paths
 * instead of empty/loading early returns.
 *
 * @param {"tanstack-query"|"zustand"|"redux"|"xstate"} framework
 * @param {object} [options]
 * @param {number} [options.itemCount=64]
 * @param {"empty"|"loading"|"hydrated"} [options.mode="hydrated"]
 * @param {Array} [options.queryKey] - TanStack Query primary list query key (default `["items"]`).
 * @param {Function} [options.reducer] - Optional custom Redux reducer.
 */
export function synthesizeStoreState(
  framework,
  { itemCount = 64, mode = "hydrated", queryKey = ["items"], reducer } = {},
) {
  const normalizedFramework = normalizeFrameworkName(framework);
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Unsupported store mode "${mode}". Expected one of: empty, loading, hydrated.`);
  }
  const safeCount = Math.max(0, Math.floor(Number(itemCount) || 0));

  switch (normalizedFramework) {
    case "tanstack-query":
      return buildTanStackQueryClient({ itemCount: safeCount, mode, queryKey });
    case "zustand":
      return buildZustandStore({ itemCount: safeCount, mode });
    case "redux":
      return buildReduxStore({ itemCount: safeCount, mode, reducer });
    case "xstate":
      return buildXStateActorSnapshot({ itemCount: safeCount, mode });
    default:
      throw new Error(`Unsupported store framework "${framework}"`);
  }
}
