import { createRequire } from "node:module";

const localRequire = createRequire(import.meta.url);
const MAX_CASCADE_RENDERS = 8;

/**
 * Returns true if `exportName` follows the React Hook naming convention (`useXxx`).
 */
export function isReactHookName(exportName) {
  return typeof exportName === "string" && /^use[A-Z]/.test(exportName);
}

function depsEqual(prevDeps, nextDeps) {
  if (!Array.isArray(prevDeps) || !Array.isArray(nextDeps)) return false;
  if (prevDeps.length !== nextDeps.length) return false;
  for (let i = 0; i < prevDeps.length; i++) {
    if (!Object.is(prevDeps[i], nextDeps[i])) return false;
  }
  return true;
}

function makeFallbackContextProxy(name = "Context") {
  const fn = () => undefined;
  return new Proxy(fn, {
    get(_target, prop) {
      if (prop === Symbol.toPrimitive) return (hint) => (hint === "number" ? 0 : "");
      if (prop === "toString") return () => "";
      if (prop === "valueOf") return () => 0;
      if (prop === "then" || typeof prop === "symbol") return undefined;
      return makeFallbackContextProxy(`${name}.${String(prop)}`);
    },
    apply() {
      return undefined;
    },
  });
}

/**
 * High-fidelity React Hook runtime dispatcher supporting full multi-render lifecycles:
 * - Mount render -> layout & passive effect commit -> synchronous setState cascade detection
 * - Subsequent re-renders with real `Object.is` dependency tracking for `useMemo`, `useCallback`,
 *   `useEffect`, and `useLayoutEffect`
 * - `useSyncExternalStore` snapshot stability tracking
 * - Unmount cleanup flush
 */
export function createReactHookDispatcher() {
  let slots = [];
  let cursor = 0;
  let isMount = true;
  let dirty = false;
  let pendingEffects = [];
  let pendingLayoutEffects = [];
  let idCounter = 0;

  const stats = {
    renders: 0,
    effectCascades: 0,
    memoHits: 0,
    memoMisses: 0,
    callbackHits: 0,
    callbackMisses: 0,
    effectsRun: 0,
    effectChurns: 0,
    cleanupsRun: 0,
    externalStoreSnapshots: 0,
    unstableSnapshots: 0,
    cascadeCapped: false,
  };

  function reset() {
    flushCleanups();
    slots = [];
    cursor = 0;
    isMount = true;
    dirty = false;
    pendingEffects = [];
    pendingLayoutEffects = [];
    idCounter = 0;
    stats.renders = 0;
    stats.effectCascades = 0;
    stats.memoHits = 0;
    stats.memoMisses = 0;
    stats.callbackHits = 0;
    stats.callbackMisses = 0;
    stats.effectsRun = 0;
    stats.effectChurns = 0;
    stats.cleanupsRun = 0;
    stats.externalStoreSnapshots = 0;
    stats.unstableSnapshots = 0;
    stats.cascadeCapped = false;
  }

  function beginRender() {
    cursor = 0;
    dirty = false;
    pendingEffects = [];
    pendingLayoutEffects = [];
    stats.renders++;
  }

  function finishRender() {
    isMount = false;
  }

  function flushEffectQueue(queue) {
    let triggeredCascade = false;
    for (const item of queue) {
      const slot = slots[item.slotIdx];
      if (!slot) continue;
      if (typeof slot.cleanup === "function") {
        try {
          slot.cleanup();
          stats.cleanupsRun++;
        } catch {
          // isolate cleanup errors
        }
        slot.cleanup = undefined;
      }
      stats.effectsRun++;
      if (!item.isFirstMount) {
        stats.effectChurns++;
      }
      dirty = false;
      try {
        const ret = item.create();
        if (typeof ret === "function") {
          slot.cleanup = ret;
        }
      } catch {
        // isolate effect errors during symbolic exploration
      }
      if (dirty) {
        triggeredCascade = true;
      }
    }
    return triggeredCascade;
  }

  function flushEffects() {
    const c1 = flushEffectQueue(pendingLayoutEffects);
    const c2 = flushEffectQueue(pendingEffects);
    pendingLayoutEffects = [];
    pendingEffects = [];
    return c1 || c2;
  }

  function flushCleanups() {
    for (const slot of slots) {
      if (slot && typeof slot.cleanup === "function") {
        try {
          slot.cleanup();
          stats.cleanupsRun++;
        } catch {
          // ignore
        }
        slot.cleanup = undefined;
      }
      if (slot && typeof slot.unsubscribe === "function") {
        try {
          slot.unsubscribe();
        } catch {
          // ignore
        }
        slot.unsubscribe = undefined;
      }
    }
  }

  const hooks = {
    useState(initialState) {
      const idx = cursor++;
      if (isMount || idx >= slots.length) {
        const value = typeof initialState === "function" ? initialState() : initialState;
        const setState = (action) => {
          const cur = slots[idx];
          if (!cur) return;
          const next = typeof action === "function" ? action(cur.value) : action;
          if (!Object.is(cur.value, next)) {
            cur.value = next;
            dirty = true;
          }
        };
        slots[idx] = { kind: "state", value, setState };
      }
      return [slots[idx].value, slots[idx].setState];
    },

    useReducer(reducer, initialArg, init) {
      const idx = cursor++;
      if (isMount || idx >= slots.length) {
        const value = typeof init === "function" ? init(initialArg) : initialArg;
        const dispatch = (action) => {
          const cur = slots[idx];
          if (!cur) return;
          const next = cur.reducer(cur.value, action);
          if (!Object.is(cur.value, next)) {
            cur.value = next;
            dirty = true;
          }
        };
        slots[idx] = { kind: "reducer", value, reducer, dispatch };
      } else {
        slots[idx].reducer = reducer;
      }
      return [slots[idx].value, slots[idx].dispatch];
    },

    useRef(initialValue) {
      const idx = cursor++;
      if (isMount || idx >= slots.length) {
        slots[idx] = { kind: "ref", ref: { current: initialValue } };
      }
      return slots[idx].ref;
    },

    useMemo(factory, deps) {
      const idx = cursor++;
      const hasDeps = Array.isArray(deps);
      if (isMount || idx >= slots.length) {
        const value = factory();
        slots[idx] = { kind: "memo", value, deps: hasDeps ? deps.slice() : null };
        return value;
      }
      const prev = slots[idx];
      if (hasDeps && depsEqual(prev.deps, deps)) {
        stats.memoHits++;
        return prev.value;
      }
      stats.memoMisses++;
      const value = factory();
      prev.value = value;
      prev.deps = hasDeps ? deps.slice() : null;
      return value;
    },

    useCallback(callback, deps) {
      const idx = cursor++;
      const hasDeps = Array.isArray(deps);
      if (isMount || idx >= slots.length) {
        slots[idx] = { kind: "callback", callback, deps: hasDeps ? deps.slice() : null };
        return callback;
      }
      const prev = slots[idx];
      if (hasDeps && depsEqual(prev.deps, deps)) {
        stats.callbackHits++;
        return prev.callback;
      }
      stats.callbackMisses++;
      prev.callback = callback;
      prev.deps = hasDeps ? deps.slice() : null;
      return callback;
    },

    useEffect(create, deps) {
      const idx = cursor++;
      const hasDeps = Array.isArray(deps);
      if (isMount || idx >= slots.length) {
        slots[idx] = { kind: "effect", deps: hasDeps ? deps.slice() : null, cleanup: undefined };
        pendingEffects.push({ slotIdx: idx, create, isFirstMount: true });
        return;
      }
      const prev = slots[idx];
      if (!hasDeps || !depsEqual(prev.deps, deps)) {
        prev.deps = hasDeps ? deps.slice() : null;
        pendingEffects.push({ slotIdx: idx, create, isFirstMount: false });
      }
    },

    useLayoutEffect(create, deps) {
      const idx = cursor++;
      const hasDeps = Array.isArray(deps);
      if (isMount || idx >= slots.length) {
        slots[idx] = { kind: "layoutEffect", deps: hasDeps ? deps.slice() : null, cleanup: undefined };
        pendingLayoutEffects.push({ slotIdx: idx, create, isFirstMount: true });
        return;
      }
      const prev = slots[idx];
      if (!hasDeps || !depsEqual(prev.deps, deps)) {
        prev.deps = hasDeps ? deps.slice() : null;
        pendingLayoutEffects.push({ slotIdx: idx, create, isFirstMount: false });
      }
    },

    useInsertionEffect(create, deps) {
      hooks.useLayoutEffect(create, deps);
    },

    useContext(context) {
      if (context && typeof context === "object") {
        if (context._currentValue !== undefined && context._currentValue !== null) {
          return context._currentValue;
        }
        if (context._defaultValue !== undefined && context._defaultValue !== null) {
          return context._defaultValue;
        }
      }
      return makeFallbackContextProxy(context?.displayName ?? "Context");
    },

    useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot) {
      const idx = cursor++;
      stats.externalStoreSnapshots++;
      const snap = typeof getSnapshot === "function" ? getSnapshot() : getServerSnapshot?.();
      if (isMount || idx >= slots.length) {
        let unsubscribe;
        if (typeof subscribe === "function") {
          try {
            unsubscribe = subscribe(() => {
              dirty = true;
            });
          } catch {
            // ignore subscribe errors
          }
        }
        slots[idx] = { kind: "syncExternalStore", snap, unsubscribe };
      } else {
        const prev = slots[idx];
        if (!Object.is(prev.snap, snap)) {
          stats.unstableSnapshots++;
          prev.snap = snap;
        }
      }
      return snap;
    },

    useTransition() {
      const [isPending, setPending] = hooks.useState(false);
      const startTransition = hooks.useCallback((fn) => {
        setPending(false);
        if (typeof fn === "function") fn();
      }, []);
      return [isPending, startTransition];
    },

    useDeferredValue(value) {
      return value;
    },

    useId() {
      const idx = cursor++;
      if (isMount || idx >= slots.length) {
        slots[idx] = { kind: "id", value: `:sym${++idCounter}:` };
      }
      return slots[idx].value;
    },

    useImperativeHandle(ref, createHandle, deps) {
      hooks.useLayoutEffect(() => {
        if (!ref) return;
        const val = createHandle();
        if (typeof ref === "function") ref(val);
        else if (typeof ref === "object") ref.current = val;
      }, deps);
    },

    useDebugValue() {},

    useOptimistic(passthrough, reducer) {
      const [val, setVal] = hooks.useState(passthrough);
      const addOptimistic = hooks.useCallback(
        (action) => setVal((cur) => (typeof reducer === "function" ? reducer(cur, action) : action)),
        [],
      );
      return [val, addOptimistic];
    },

    useActionState(action, initialState) {
      const [state, setState] = hooks.useState(initialState);
      const dispatch = hooks.useCallback(
        (payload) => {
          const next = typeof action === "function" ? action(state, payload) : state;
          setState(next);
        },
        [state],
      );
      return [state, dispatch, false];
    },
  };

  /**
   * Execute a full React hook lifecycle for `hookFn(...args)`:
   * 1. Mount render + effect flush + any synchronous setState cascade re-renders (up to 8)
   * 2. Re-render #2 with the same inputs (exposes useMemo misses & useEffect dep churn)
   * 3. Unmount cleanup flush
   */
  function runLifecycle(hookFn, args, { rerenders = 1 } = {}) {
    reset();
    let result;

    // 1. Mount render
    beginRender();
    result = hookFn(...args);
    finishRender();

    // Flush effects and follow any synchronous setState cascades
    let cascadeCount = 0;
    while (flushEffects()) {
      cascadeCount++;
      stats.effectCascades++;
      if (cascadeCount >= MAX_CASCADE_RENDERS) {
        stats.cascadeCapped = true;
        break;
      }
      beginRender();
      result = hookFn(...args);
      finishRender();
    }

    // 2. Re-render pass(es) to measure memo stability & effect churn
    for (let r = 0; r < rerenders; r++) {
      beginRender();
      result = hookFn(...args);
      finishRender();
      let reCascade = 0;
      while (flushEffects()) {
        reCascade++;
        stats.effectCascades++;
        if (reCascade >= MAX_CASCADE_RENDERS) {
          stats.cascadeCapped = true;
          break;
        }
        beginRender();
        result = hookFn(...args);
        finishRender();
      }
    }

    // 3. Unmount cleanup
    flushCleanups();
    return result;
  }

  return {
    hooks,
    runLifecycle,
    reset,
    getStats: () => ({ ...stats }),
  };
}

/**
 * Create a `react` module mock that preserves real React exports (`createElement`,
 * `createContext`, `Fragment`, `memo`, etc.) while binding all hook primitives to `dispatcher`.
 */
export function createReactHookMock(dispatcher, resolveFrom = null) {
  let realReact = {};
  const loaders = [];
  if (resolveFrom) {
    try {
      const targetReq = createRequire(resolveFrom);
      loaders.push(() => targetReq("react"));
    } catch {
      // ignore
    }
  }
  loaders.push(() => localRequire("react"));
  for (const load of loaders) {
    try {
      const loaded = load();
      if (loaded && typeof loaded === "object") {
        realReact = loaded;
        break;
      }
    } catch {
      // continue
    }
  }

  const createContext =
    typeof realReact.createContext === "function"
      ? realReact.createContext.bind(realReact)
      : (defaultValue) => ({
          _currentValue: defaultValue,
          _defaultValue: defaultValue,
          Provider: ({ children }) => children ?? null,
          Consumer: ({ children }) => (typeof children === "function" ? children(defaultValue) : null),
        });

  const mock = {
    ...realReact,
    createContext,
    ...dispatcher.hooks,
  };
  mock.default = mock;
  return mock;
}
