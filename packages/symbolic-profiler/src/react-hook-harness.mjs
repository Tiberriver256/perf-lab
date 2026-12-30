import { createRequire } from "node:module";

const localRequire = createRequire(import.meta.url);
const MAX_CASCADE_RENDERS = 8;

/**
 * Returns true if `exportName` follows the React Hook naming convention (`useXxx`).
 */
function basenameWithoutExt(filename) {
  if (typeof filename !== "string" || !filename) return "";
  const base = filename.split(/[\\/]/).pop() ?? "";
  return base.replace(/\.[^.]+$/, "");
}

export function isReactHookName(exportName, filename = null, sourceText = null) {
  if (typeof exportName !== "string") return false;
  if (/^use[A-Z]/.test(exportName)) return true;
  if (exportName === "default") {
    if (/^use[A-Z]/.test(basenameWithoutExt(filename))) return true;
    if (
      typeof sourceText === "string" &&
      /\bexport\s+default\s+(?:async\s+)?function\s+use[A-Z]/.test(sourceText)
    ) {
      return true;
    }
  }
  return false;
}

const REACT_HOOK_CALL_RE =
  /\buse(?:State|Effect|Memo|Callback|Ref|Context|Reducer|SyncExternalStore|LayoutEffect|Id|Transition|DeferredValue)\s*\(/;

/**
 * Returns true if `exportName` is a PascalCase React component exported from a `.tsx`/`.jsx` file,
 * or a PascalCase export in a `.ts`/`.js` file whose source invokes React hooks.
 */
export function isReactComponentExport(exportName, filename, sourceText = null) {
  if (typeof exportName !== "string") return false;
  const effectiveName = exportName === "default" ? basenameWithoutExt(filename) : exportName;
  if (!/^[A-Z][A-Za-z0-9_$]*$/.test(effectiveName)) {
    return false;
  }
  if (typeof filename === "string" && /\.[jt]sx$/i.test(filename)) {
    return true;
  }
  if (typeof sourceText === "string" && REACT_HOOK_CALL_RE.test(sourceText)) {
    return true;
  }
  return false;
}

/**
 * Create a high-fidelity TanStack Query `QueryClient`-compatible mock object
 * supporting `getQueryCache`, `getMutationCache`, `getQueriesData`, `defaultQueryOptions`, etc.
 */
export function createQueryClientMock() {
  const dataStore = new Map();
  const queryCache = {
    findAll: () => [],
    getAll: () => [],
    find: () => undefined,
    get: () => undefined,
    subscribe: () => () => {},
    clear: () => dataStore.clear(),
  };
  const mutationCache = {
    findAll: () => [],
    getAll: () => [],
    find: () => undefined,
    subscribe: () => () => {},
    clear: () => {},
  };
  const keyStr = (k) => {
    try {
      return JSON.stringify(k);
    } catch {
      return String(k);
    }
  };
  return {
    getQueryCache: () => queryCache,
    getMutationCache: () => mutationCache,
    getQueriesData: () => [...dataStore.entries()].map(([k, v]) => [[k], v]),
    getQueryData: (key) => dataStore.get(keyStr(key)),
    getQueryState: () => undefined,
    setQueryData: (key, updater) => {
      const ks = keyStr(key);
      const prev = dataStore.get(ks);
      const next = typeof updater === "function" ? updater(prev) : updater;
      dataStore.set(ks, next);
      return next;
    },
    setQueriesData: () => [],
    invalidateQueries: () => Promise.resolve(),
    cancelQueries: () => Promise.resolve(),
    refetchQueries: () => Promise.resolve(),
    resetQueries: () => Promise.resolve(),
    removeQueries: () => undefined,
    fetchQuery: () => Promise.resolve({}),
    ensureQueryData: () => Promise.resolve({}),
    prefetchQuery: () => Promise.resolve(),
    defaultQueryOptions: (opts = {}) => ({ ...opts }),
    defaultMutationOptions: (opts = {}) => ({ ...opts }),
    getDefaultOptions: () => ({ queries: {}, mutations: {} }),
    setDefaultOptions: () => undefined,
    getQueryDefaults: () => ({}),
    setQueryDefaults: () => undefined,
    getMutationDefaults: () => ({}),
    setMutationDefaults: () => undefined,
    isFetching: () => 0,
    isMutating: () => 0,
    mount: () => undefined,
    unmount: () => undefined,
    clear: () => dataStore.clear(),
  };
}

function collectRealReactInstances(resolveFrom) {
  const instances = new Set();
  if (resolveFrom) {
    try {
      const targetReq = createRequire(resolveFrom);
      const r = targetReq("react");
      if (r && typeof r === "object") instances.add(r);
    } catch {
      // ignore
    }
  }
  try {
    const r = localRequire("react");
    if (r && typeof r === "object") instances.add(r);
  } catch {
    // ignore
  }
  return [...instances];
}

function installRealReactDispatchers(reactInstances, dispatcherHooks) {
  const restores = [];
  for (const r of reactInstances) {
    const r19 = r.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    if (r19 && typeof r19 === "object" && "H" in r19) {
      const prev = r19.H;
      r19.H = dispatcherHooks;
      restores.push(() => {
        r19.H = prev;
      });
      continue;
    }
    const r18 = r.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED?.ReactCurrentDispatcher;
    if (r18 && typeof r18 === "object" && "current" in r18) {
      const prev = r18.current;
      r18.current = dispatcherHooks;
      restores.push(() => {
        r18.current = prev;
      });
    }
  }
  return () => {
    for (let i = restores.length - 1; i >= 0; i--) {
      restores[i]();
    }
  };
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
export function createReactHookDispatcher({ resolveFrom = null } = {}) {
  const realReactInstances = collectRealReactInstances(resolveFrom);
  let sharedQueryClient = null;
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
        slots[idx] = {
          kind: "layoutEffect",
          deps: hasDeps ? deps.slice() : null,
          cleanup: undefined,
        };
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
        const ctxName = String(context.displayName ?? "");
        if (/QueryClient/i.test(ctxName)) {
          if (!sharedQueryClient) sharedQueryClient = createQueryClientMock();
          return sharedQueryClient;
        }
      }
      return makeFallbackContextProxy(context?.displayName ?? "Context");
    },

    // React 19 `use(Context | Promise)` support
    use(usable) {
      if (
        usable &&
        typeof usable === "object" &&
        ("_currentValue" in usable || "$$typeof" in usable)
      ) {
        return hooks.useContext(usable);
      }
      return usable;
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
        (action) =>
          setVal((cur) => (typeof reducer === "function" ? reducer(cur, action) : action)),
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
    const restoreRealReact = installRealReactDispatchers(realReactInstances, hooks);
    let result;
    try {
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
    } finally {
      restoreRealReact();
    }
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

  const createElement =
    typeof realReact.createElement === "function"
      ? realReact.createElement.bind(realReact)
      : (type, props, ...children) => {
          const nextProps = props ? { ...props } : {};
          if (children.length === 1) nextProps.children = children[0];
          else if (children.length > 1) nextProps.children = children;
          return {
            $$typeof: REACT_ELEMENT,
            type,
            key: props?.key ?? null,
            ref: props?.ref ?? null,
            props: nextProps,
          };
        };

  const cloneElement =
    typeof realReact.cloneElement === "function"
      ? realReact.cloneElement.bind(realReact)
      : (element, props, ...children) => {
          const baseProps = element?.props ? { ...element.props } : {};
          const mergedProps = props ? { ...baseProps, ...props } : baseProps;
          if (children.length === 1) mergedProps.children = children[0];
          else if (children.length > 1) mergedProps.children = children;
          return {
            ...element,
            key: props?.key ?? element?.key ?? null,
            ref: props?.ref ?? element?.ref ?? null,
            props: mergedProps,
          };
        };

  const isValidElement =
    typeof realReact.isValidElement === "function"
      ? realReact.isValidElement.bind(realReact)
      : (obj) => Boolean(obj && typeof obj === "object" && "$$typeof" in obj);

  const forwardRef =
    typeof realReact.forwardRef === "function"
      ? realReact.forwardRef.bind(realReact)
      : (render) => {
          const wrapped = (props, ref) =>
            typeof render === "function" ? render(props, ref) : null;
          wrapped.$$typeof = REACT_FORWARD_REF;
          wrapped.render = render;
          return wrapped;
        };

  const memo =
    typeof realReact.memo === "function"
      ? realReact.memo.bind(realReact)
      : (component, compare = null) => {
          if (typeof component === "function") {
            const wrapped = (...args) => component(...args);
            wrapped.$$typeof = REACT_MEMO;
            wrapped.type = component;
            wrapped.compare = compare;
            return wrapped;
          }
          return { $$typeof: REACT_MEMO, type: component, compare };
        };

  const createRef =
    typeof realReact.createRef === "function"
      ? realReact.createRef.bind(realReact)
      : () => ({ current: null });

  const toChildArray = (children) => {
    if (children == null || typeof children === "boolean") return [];
    const flat = [];
    const walk = (item) => {
      if (item == null || typeof item === "boolean") return;
      if (Array.isArray(item)) {
        for (const sub of item) walk(sub);
      } else {
        flat.push(item);
      }
    };
    walk(children);
    return flat;
  };

  const Children = realReact.Children ?? {
    map(children, fn, ctx) {
      if (children == null) return children;
      return toChildArray(children).map((c, i) => fn.call(ctx, c, i));
    },
    forEach(children, fn, ctx) {
      toChildArray(children).forEach((c, i) => fn.call(ctx, c, i));
    },
    count(children) {
      return toChildArray(children).length;
    },
    only(children) {
      const arr = toChildArray(children);
      if (arr.length !== 1) throw new Error("React.Children.only expected a single React element");
      return arr[0];
    },
    toArray: toChildArray,
  };

  class FallbackComponent {
    constructor(props, context) {
      this.props = props ?? {};
      this.context = context;
      this.state = null;
      this.refs = {};
    }
    setState(partial, cb) {
      const next = typeof partial === "function" ? partial(this.state, this.props) : partial;
      this.state = next && typeof next === "object" ? { ...this.state, ...next } : next;
      if (typeof cb === "function") cb();
    }
    forceUpdate(cb) {
      if (typeof cb === "function") cb();
    }
  }
  FallbackComponent.prototype.isReactComponent = {};

  const createContext =
    typeof realReact.createContext === "function"
      ? realReact.createContext.bind(realReact)
      : (defaultValue) => ({
          _currentValue: defaultValue,
          _defaultValue: defaultValue,
          Provider: ({ children }) => children ?? null,
          Consumer: ({ children }) =>
            typeof children === "function" ? children(defaultValue) : null,
        });

  const mock = {
    version: "19.0.0-sym",
    Fragment: REACT_FRAGMENT,
    StrictMode: REACT_FRAGMENT,
    Suspense: REACT_FRAGMENT,
    Profiler: REACT_FRAGMENT,
    Component: FallbackComponent,
    PureComponent: FallbackComponent,
    startTransition: (fn) => {
      if (typeof fn === "function") fn();
    },
    lazy: (factory) => ({ $$typeof: Symbol.for("react.lazy"), _init: factory }),
    cache: (fn) => fn,
    use: (val) =>
      val && typeof val === "object" && "_currentValue" in val ? val._currentValue : val,
    ...realReact,
    createElement,
    cloneElement,
    isValidElement,
    forwardRef,
    memo,
    createRef,
    Children,
    createContext,
    ...dispatcher.hooks,
  };
  mock.default = mock;
  return mock;
}

const REACT_FRAGMENT = Symbol.for("react.fragment");
const REACT_ELEMENT = Symbol.for("react.transitional.element");
const REACT_FORWARD_REF = Symbol.for("react.forward_ref");
const REACT_MEMO = Symbol.for("react.memo");

/**
 * Lightweight JSX runtime mock (`react/jsx-runtime` & `react/jsx-dev-runtime`) so `.tsx`/`.jsx`
 * components execute cleanly even when `react` is not installed in the target directory.
 */
export function createJsxRuntimeMock() {
  const jsx = (type, props, key) => ({
    $$typeof: REACT_ELEMENT,
    type,
    key: key ?? null,
    props: props ?? {},
  });
  return {
    Fragment: REACT_FRAGMENT,
    jsx,
    jsxs: jsx,
    jsxDEV: jsx,
  };
}
