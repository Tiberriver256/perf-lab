import test from "node:test";
import assert from "node:assert/strict";
import {
  createElement,
  createHookRuntime,
  estimateRetainedSize,
  profileReactInteractions,
  profileStatefulSequence,
  synthesizeStoreState,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "../src/interaction-driver.mjs";

// ---------------------------------------------------------------------------
// 1. profileStatefulSequence tests (Blind Spot #1: stateful multi-call bugs)
// ---------------------------------------------------------------------------

test("profileStatefulSequence: O(1) bounded LRU-like cache has linear alpha_seq (~1.0) and no leak findings", async () => {
  const MAX_SIZE = 24;
  const stepFn = (state, step) => {
    if (state.cache.size >= MAX_SIZE) {
      const oldest = state.cache.keys().next().value;
      state.cache.delete(oldest);
    }
    state.cache.set(step.key, step.val);
    // Do fixed O(1) CPU work so timings are well above timer resolution
    let acc = 0;
    for (let i = 0; i < 8000; i++) acc += (i ^ step.val) & 7;
    state.hits += acc & 1;
  };
  const warmState = { cache: new Map(), hits: 0 };
  for (let w = 0; w < 100; w++) {
    stepFn(warmState, { key: `w-${w}`, val: w * 2 });
  }
  const res = await profileStatefulSequence({
    createState: () => ({ cache: new Map(), hits: 0 }),
    steps: (k) => ({ key: `k-${k}`, val: k * 2 }),
    largeK: 160,
    fn: stepFn,
  });

  assert.equal(res.completedSteps, 160);
  assert.equal(res.stepTimingsMs.length, 160);
  assert.ok(
    res.alpha_seq >= 0.4 && res.alpha_seq <= 1.35,
    `expected ~linear (non-superlinear) alpha_seq for O(1)/step, got ${res.alpha_seq}`,
  );
  assert.equal(res.isSuperlinear, false);
  assert.equal(res.retainedState.tracked, true);
  assert.equal(res.retainedState.isUnboundedGrowth, false);
  assert.equal(res.retainedState.hasListenerLeak, false);
  assert.equal(res.retainedState.secondHalfDelta, 0);
  assert.equal(res.findings.length, 0, `unexpected findings: ${JSON.stringify(res.findings)}`);
});

test("profileStatefulSequence: detects O(K^2) CPU growth and unbounded array retention", async () => {
  const stepFn = (state, step) => {
    // Unbounded push + O(k) scan on every step => O(K^2) total CPU
    state.history.push({ id: step.id, value: step.value });
    let sum = 0;
    for (let i = 0; i < state.history.length; i++) {
      for (let j = 0; j < 2500; j++) {
        sum += (state.history[i].value + j) & 15;
      }
    }
    state.checksum = sum;
  };
  // Warm up V8 JIT so early steps do not pay unoptimized interpreter overhead
  const warmState = { history: [], checksum: 0 };
  for (let w = 0; w < 40; w++) {
    stepFn(warmState, { id: w, value: w * 3 });
  }

  const res = await profileStatefulSequence({
    createState: () => ({ history: [], checksum: 0 }),
    steps: [{ payload: "evt" }],
    scaleStep: (base, k) => ({ ...base, id: k, value: k * 3 }),
    largeK: 140,
    fn: stepFn,
  });

  assert.equal(res.completedSteps, 140);
  assert.ok(
    res.alpha_seq >= 1.4,
    `expected superlinear alpha_seq >= 1.4 for O(K^2) sequence, got ${res.alpha_seq}`,
  );
  assert.equal(res.isSuperlinear, true);
  assert.ok(
    res.earlyVsLateRatio >= 1.4,
    `expected late/early >= 1.4x, got ${res.earlyVsLateRatio}`,
  );
  assert.equal(res.retainedState.isUnboundedGrowth, true);
  assert.ok(res.retainedState.collectionBreakdown.arrays >= 140);

  const kinds = res.findings.map((f) => f.kind);
  assert.ok(kinds.includes("superlinear-sequence-cpu"), `missing CPU finding in ${kinds}`);
  assert.ok(kinds.includes("unbounded-state-growth"), `missing state growth finding in ${kinds}`);
});

test("profileStatefulSequence: detects unbounded Map growth even with O(1) per-step CPU", async () => {
  const res = await profileStatefulSequence({
    createState: () => ({ byId: new Map() }),
    largeK: 120,
    fn: (state, step, k) => {
      state.byId.set(`entry-${k}`, { k, label: step.id });
    },
  });

  assert.equal(res.retainedState.isUnboundedGrowth, true);
  assert.equal(res.retainedState.collectionBreakdown.maps, 120);
  assert.ok(res.retainedState.secondHalfDelta > 0);
  assert.ok(res.findings.some((f) => f.kind === "unbounded-state-growth"));
});

test("profileStatefulSequence: detects listener leak in stateful emitter", async () => {
  const res = await profileStatefulSequence({
    createState: () => ({ listeners: new Set(), count: 0 }),
    largeK: 100,
    fn: (state, step) => {
      // Bug: registers a new listener every step without ever removing it
      const handler = () => {
        state.count += 1;
      };
      state.listeners.add(handler);
      for (const fn of state.listeners) fn(step);
    },
  });

  assert.equal(res.retainedState.hasListenerLeak, true);
  assert.equal(res.retainedState.finalListeners, 100);
  assert.equal(res.retainedState.deltaListeners, 100);
  assert.ok(res.findings.some((f) => f.kind === "listener-leak"));
});

test("profileStatefulSequence: supports immutable reducer mode, async fn, and closure-only fn", async () => {
  // Immutable reducer
  const immRes = await profileStatefulSequence({
    createState: () => ({ items: [] }),
    immutable: true,
    largeK: 60,
    fn: async (state, step) => ({
      items: [...state.items, step.id],
    }),
  });
  assert.equal(immRes.completedSteps, 60);
  assert.equal(immRes.state.items.length, 60);
  assert.equal(immRes.retainedState.isUnboundedGrowth, true);

  // Closure-only (no createState)
  let calls = 0;
  const closureRes = await profileStatefulSequence({
    largeK: 30,
    steps: ["a", "b"],
    fn: (step, idx) => {
      calls += 1;
      assert.equal(step, idx % 2 === 0 ? "a" : "b");
    },
  });
  assert.equal(calls, 30);
  assert.equal(closureRes.retainedState.tracked, false);
});

test("profileStatefulSequence: validates required fn", async () => {
  await assert.rejects(() => profileStatefulSequence({ fn: null }), TypeError);
});

test("estimateRetainedSize handles circular references safely", () => {
  const a = { name: "root", list: [1, 2, 3], map: new Map([["k", () => {}]]) };
  a.self = a;
  const est = estimateRetainedSize(a);
  assert.ok(est.totalEntries >= 5);
  assert.equal(est.listeners, 1);
  assert.equal(est.truncated, false);
});

// ---------------------------------------------------------------------------
// 2. profileReactInteractions tests (Blind Spot #1: UI interactions & cascades)
// ---------------------------------------------------------------------------

test("profileReactInteractions: clean component with onChange, onClick, onScroll has 1x amplification and no cascades", async () => {
  function SearchList({ items }) {
    const [query, setQuery] = useState("");
    const [selectedCount, setSelectedCount] = useState(0);
    const [scrollTop, setScrollTop] = useState(0);

    const filtered = useMemo(
      () => items.filter((it) => it.title.toLowerCase().includes(query.toLowerCase())),
      [items, query],
    );

    const handleScroll = useCallback((e) => {
      setScrollTop(e.target.scrollTop);
    }, []);

    return createElement(
      "div",
      { id: "container", onScroll: handleScroll },
      createElement("input", {
        id: "search-input",
        value: query,
        onChange: (e) => setQuery(e.target.value),
      }),
      createElement("button", {
        id: "select-btn",
        onClick: () => setSelectedCount((c) => c + 1),
      }),
      createElement(
        "ul",
        { "data-scroll": scrollTop, "data-selected": selectedCount },
        filtered.map((it) => createElement("li", { key: it.id }, it.title)),
      ),
    );
  }

  const actions = [
    { type: "onChange", target: "search-input", value: "Item 1" },
    { type: "onClick", target: "select-btn" },
    { type: "onScroll", target: "container", scrollTop: 120 },
    { type: "onChange", target: "search-input", value: "Item 2" },
    { type: "onClick", target: "select-btn" },
    { type: "onScroll", target: "container", scrollTop: 240 },
  ];

  const report = await profileReactInteractions({
    renderComponent: SearchList,
    actions,
    largeN: 80,
  });

  assert.equal(report.largeN, 80);
  assert.equal(report.mount.renderCount, 1);
  assert.ok(report.mount.durationMs >= 0);
  assert.equal(report.update.stepCount, 6);
  assert.equal(report.update.unhandledActions, 0);
  assert.equal(report.update.totalRenders, 6);
  assert.equal(report.rerenderAmplification, 1);
  assert.equal(report.effectCascades.detected, false);
  assert.equal(report.effectCascades.totalCascades, 0);
  assert.equal(report.findings.length, 0);
});

test("profileReactInteractions: flags useEffect -> setState cascades and re-render amplification", async () => {
  function CascadingFilter({ items }) {
    const [query, setQuery] = useState("");
    const [filtered, setFiltered] = useState(items);
    const [summary, setSummary] = useState("");

    // Anti-pattern #1: mirroring derived state in useEffect -> triggers extra render
    useEffect(() => {
      setFiltered(items.filter((it) => it.title.includes(query)));
    }, [items, query]);

    // Anti-pattern #2: chained useEffect -> triggers a second cascade hop
    useEffect(() => {
      setSummary(`Matched ${filtered.length}`);
    }, [filtered]);

    return createElement(
      "div",
      { "data-summary": summary },
      createElement("input", {
        id: "q",
        value: query,
        onChange: (e) => setQuery(e.target.value),
      }),
    );
  }

  const report = await profileReactInteractions({
    renderComponent: CascadingFilter,
    largeN: 50,
    actions: [
      { type: "onChange", target: "q", value: "Item 1" },
      { type: "onChange", target: "q", value: "Item 10" },
      { type: "onChange", target: "q", value: "Item 2" },
      { type: "onChange", target: "q", value: "Item 99" },
    ],
  });

  assert.equal(report.effectCascades.detected, true);
  assert.ok(
    report.effectCascades.updateCascades >= 4,
    `expected >= 4 update cascades, got ${report.effectCascades.updateCascades}`,
  );
  assert.ok(
    report.effectCascades.maxCascadeDepth >= 2,
    `expected cascade depth >= 2, got ${report.effectCascades.maxCascadeDepth}`,
  );
  assert.equal(report.effectCascades.infiniteLoopDetected, false);
  assert.ok(
    report.rerenderAmplification >= 2.5,
    `expected amplification >= 2.5x, got ${report.rerenderAmplification}`,
  );

  const kinds = new Set(report.findings.map((f) => f.kind));
  assert.ok(kinds.has("effect-setState-cascade"));
  assert.ok(kinds.has("rerender-amplification"));
});

test("profileReactInteractions: catches infinite useEffect -> setState loop safely", async () => {
  function InfiniteLoopComponent() {
    const [tick, setTick] = useState(0);
    useEffect(() => {
      // Missing deps array + unconditional setState => infinite render loop!
      setTick((t) => t + 1);
    });
    return createElement("div", null, String(tick));
  }

  const report = await profileReactInteractions({
    renderComponent: InfiniteLoopComponent,
    actions: [],
    maxCascadeDepth: 10,
  });

  assert.equal(report.effectCascades.detected, true);
  assert.equal(report.effectCascades.infiniteLoopDetected, true);
  assert.equal(report.effectCascades.maxCascadeDepth, 10);
  assert.ok(
    report.findings.some((f) => f.kind === "effect-setState-cascade" && f.infiniteLoopDetected),
  );
});

test("profileReactInteractions: supports nested child components, useReducer, useRef, prop updates, and browser globals", async () => {
  function ChildBadge({ count }) {
    const renders = useRef(0);
    renders.current += 1;
    return createElement("span", { id: "badge", "data-renders": renders.current }, String(count));
  }

  function ParentApp({ multiplier }, hooks) {
    const [count, dispatch] = useReducer((s, a) => (a.type === "inc" ? s + 1 : s), 0);
    // Verify browser globals are wired
    hooks.globals.localStorage.setItem("lastCount", String(count));
    return createElement(
      "div",
      null,
      createElement("button", { id: "inc", onClick: () => dispatch({ type: "inc" }) }),
      createElement(ChildBadge, { count: count * multiplier }),
    );
  }

  const report = await profileReactInteractions({
    renderComponent: ParentApp,
    initialProps: { multiplier: 2 },
    actions: [
      { type: "onClick", target: "inc" },
      { type: "props", props: { multiplier: 3 } },
      { type: "onClick", target: "inc" },
    ],
  });

  assert.equal(report.mount.renderCount, 1);
  assert.equal(report.update.stepCount, 3);
  assert.equal(report.update.totalRenders, 3);
  assert.equal(report.update.unhandledActions, 0);
  assert.equal(report.effectCascades.detected, false);
});

test("profileReactInteractions: detects superlinear update cost across interactions", async () => {
  function AccumulatingLog() {
    const [entries, setEntries] = useState([]);
    // Real-world React interaction bug: unbounded list where every click re-renders
    // and scans all accumulated entries for matching prefixes inside .map() (O(K^2) per click).
    const decorated = entries.map((label) => {
      let matches = 0;
      for (let i = 0; i < entries.length; i++) {
        if (entries[i].slice(0, 6) === label.slice(0, 6)) matches += 1;
      }
      return `${label} (${matches})`;
    });
    return createElement(
      "div",
      null,
      createElement("button", {
        id: "add",
        onClick: () =>
          setEntries((prev) => [...prev, `entry-${String(prev.length).padStart(4, "0")}`]),
      }),
      createElement(
        "ul",
        null,
        decorated.map((label) => createElement("li", { key: label }, label)),
      ),
    );
  }

  const report = await profileReactInteractions({
    renderComponent: AccumulatingLog,
    actions: [{ type: "onClick", target: "add" }],
    steps: 160,
  });

  assert.equal(report.update.stepCount, 160);
  assert.ok(
    report.update.alpha_seq >= 1.4,
    `expected superlinear update alpha_seq >= 1.4, got ${report.update.alpha_seq}`,
  );
  assert.ok(report.findings.some((f) => f.kind === "superlinear-update-cost"));
});

test("createHookRuntime runs effect cleanups on re-run and unmount", () => {
  let cleanups = 0;
  function Comp({ id }) {
    useEffect(() => {
      return () => {
        cleanups += 1;
      };
    }, [id]);
    return createElement("div", null, id);
  }
  const rt = createHookRuntime();
  rt.renderAndFlush(Comp, { id: "a" }, { phase: "mount" });
  assert.equal(cleanups, 0);
  rt.renderAndFlush(Comp, { id: "b" }, { phase: "update" });
  assert.equal(cleanups, 1);
  rt.unmount();
  assert.equal(cleanups, 2);
});

// ---------------------------------------------------------------------------
// 3. synthesizeStoreState tests (Blind Spot #19: hydrated store/query cache)
// ---------------------------------------------------------------------------

test("synthesizeStoreState('tanstack-query') supports empty, loading, and hydrated modes + QueryClient API", async () => {
  const emptyQc = synthesizeStoreState("tanstack-query", { itemCount: 32, mode: "empty" });
  assert.equal(emptyQc.framework, "tanstack-query");
  assert.equal(emptyQc.mode, "empty");
  assert.equal(emptyQc.getQueryData(["items"]), undefined);
  assert.equal(emptyQc.getQueryCache().getAll().length, 0);

  const loadingQc = synthesizeStoreState("react-query", { itemCount: 32, mode: "loading" });
  assert.equal(loadingQc.mode, "loading");
  assert.equal(loadingQc.getQueryData(["items"]), undefined);
  assert.equal(loadingQc.getQueryState(["items"]).status, "pending");
  assert.equal(loadingQc.getQueryState(["items"]).fetchStatus, "fetching");

  const hydratedQc = synthesizeStoreState("tanstack-query", { itemCount: 25, mode: "hydrated" });
  assert.equal(hydratedQc.mode, "hydrated");
  assert.equal(hydratedQc.itemCount, 25);
  const items = hydratedQc.getQueryData(["items"]);
  assert.equal(items.length, 25);
  assert.equal(hydratedQc.getQueryData(["item", "item-0"]).id, "item-0");
  assert.equal(hydratedQc.getQueryCache().getAll().length, 26); // ["items"] + 25 per-item queries
  assert.equal(hydratedQc.getQueryState(["items"]).status, "success");

  let events = 0;
  const unsub = hydratedQc.subscribe(() => {
    events += 1;
  });
  hydratedQc.setQueryData(["items"], (prev) => [...prev, { id: "item-25", title: "Item 25" }]);
  assert.equal(hydratedQc.getQueryData(["items"]).length, 26);
  assert.equal(events, 1);

  await hydratedQc.invalidateQueries({ queryKey: ["items"] });
  assert.equal(hydratedQc.getQueryState(["items"]).isInvalidated, true);
  assert.equal(events, 2);

  const dehydrated = hydratedQc.dehydrate();
  assert.equal(dehydrated.queries.length, 26);

  const ensured = await hydratedQc.ensureQueryData({
    queryKey: ["extra"],
    queryFn: async () => [1, 2, 3],
  });
  assert.deepEqual(ensured, [1, 2, 3]);
  unsub();
});

test("synthesizeStoreState('zustand') supports empty, loading, and hydrated modes + subscribe/getState/setState", () => {
  const emptyStore = synthesizeStoreState("zustand", { itemCount: 16, mode: "empty" });
  assert.equal(emptyStore.getState().items.length, 0);
  assert.equal(emptyStore.getState().isLoading, false);
  assert.equal(emptyStore.getState().hydrated, false);

  const loadingStore = synthesizeStoreState("zustand", { itemCount: 16, mode: "loading" });
  assert.equal(loadingStore.getState().items.length, 0);
  assert.equal(loadingStore.getState().isLoading, true);
  assert.equal(loadingStore.getState().status, "loading");

  const hydratedStore = synthesizeStoreState("zustand", { itemCount: 40, mode: "hydrated" });
  assert.equal(hydratedStore.getState().items.length, 40);
  assert.equal(hydratedStore.getState().hydrated, true);
  assert.equal(
    hydratedStore((s) => s.items.length),
    40,
  );

  let notified = 0;
  const unsub = hydratedStore.subscribe((next, prev) => {
    notified += 1;
    assert.equal(prev.filter, "");
    assert.equal(next.filter, "active");
  });
  hydratedStore.setState({ filter: "active" });
  assert.equal(notified, 1);
  assert.equal(hydratedStore.getState().filter, "active");
  unsub();

  hydratedStore.setState((s) => ({ filter: `${s.filter}!` }));
  assert.equal(notified, 1); // unsubscribed
  assert.equal(hydratedStore.getState().filter, "active!");
});

test("synthesizeStoreState('redux') supports empty, loading, and hydrated modes + dispatch/getState/subscribe", () => {
  const emptyStore = synthesizeStoreState("redux", { itemCount: 10, mode: "empty" });
  assert.equal(emptyStore.getState().items.length, 0);
  assert.equal(emptyStore.getState().loading, false);

  const loadingStore = synthesizeStoreState("rtk", { itemCount: 10, mode: "loading" });
  assert.equal(loadingStore.getState().items.length, 0);
  assert.equal(loadingStore.getState().loading, true);

  const store = synthesizeStoreState("redux", { itemCount: 12, mode: "hydrated" });
  assert.equal(store.getState().items.length, 12);
  assert.equal(store.getState().ids.length, 12);
  assert.equal(store.getState().entities["item-0"].id, "item-0");

  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });

  store.dispatch({ type: "items/add", payload: { id: "item-99", title: "New" } });
  assert.equal(store.getState().items.length, 13);
  assert.equal(notifications, 1);

  store.dispatch({ type: "items/update", payload: { id: "item-99", title: "Updated" } });
  assert.equal(store.getState().entities["item-99"].title, "Updated");

  store.dispatch({ type: "items/remove", payload: "item-99" });
  assert.equal(store.getState().items.length, 12);

  store.dispatch({ type: "items/setFilter", payload: "urgent" });
  assert.equal(store.getState().filter, "urgent");

  unsub();
  store.dispatch({ type: "items/reset" });
  assert.equal(store.getState().items.length, 0);
  assert.equal(notifications, 4);
});

test("synthesizeStoreState('xstate') supports empty, loading, and hydrated actor snapshots + transitions", () => {
  const emptySnap = synthesizeStoreState("xstate", { itemCount: 10, mode: "empty" });
  assert.equal(emptySnap.value, "empty");
  assert.equal(emptySnap.matches("empty"), true);
  assert.equal(emptySnap.context.items.length, 0);

  const loadingSnap = synthesizeStoreState("xstate-v5", { itemCount: 10, mode: "loading" });
  assert.equal(loadingSnap.value, "loading");
  assert.equal(loadingSnap.context.items.length, 0);

  const hydratedSnap = synthesizeStoreState("xstate", { itemCount: 20, mode: "hydrated" });
  assert.equal(hydratedSnap.value, "hydrated");
  assert.equal(hydratedSnap.matches("hydrated"), true);
  assert.equal(hydratedSnap.context.items.length, 20);

  const seen = [];
  const sub = hydratedSnap.subscribe((snap) => seen.push(snap.value));
  hydratedSnap.send({ type: "ADD_ITEM", item: { id: "item-20", title: "Item 20" } });
  assert.equal(hydratedSnap.context.items.length, 21);
  hydratedSnap.send({ type: "RESET" });
  assert.equal(hydratedSnap.value, "empty");
  assert.equal(hydratedSnap.context.items.length, 0);
  assert.deepEqual(seen, ["hydrated", "empty"]);
  sub.unsubscribe();
});

test("synthesizeStoreState throws on unknown framework or mode", () => {
  assert.throws(() => synthesizeStoreState("unknown-store"), /Unsupported store framework/);
  assert.throws(
    () => synthesizeStoreState("zustand", { mode: "broken" }),
    /Unsupported store mode/,
  );
});

// ---------------------------------------------------------------------------
// 4. Integration: profileReactInteractions + synthesizeStoreState
// ---------------------------------------------------------------------------

test("integration: React component driven by hydrated Zustand, Redux, and XState stores via useSyncExternalStore", async () => {
  // Zustand integration
  const zustandStore = synthesizeStoreState("zustand", { itemCount: 30, mode: "hydrated" });
  function ZustandList({ store }) {
    const state = useSyncExternalStore(store.subscribe, store.getState);
    const visible = state.items.filter((it) => it.title.includes(state.filter));
    return createElement("ul", { "data-count": visible.length });
  }
  const zReport = await profileReactInteractions({
    renderComponent: ZustandList,
    store: zustandStore,
    actions: [
      { type: "store", partial: { filter: "Item 1" } },
      { type: "store", partial: { filter: "Item 2" } },
      { type: "store", partial: { filter: "" } },
    ],
  });
  assert.equal(zReport.mount.renderCount, 1);
  assert.equal(zReport.update.totalRenders, 3);
  assert.equal(zReport.rerenderAmplification, 1);

  // Redux integration
  const reduxStore = synthesizeStoreState("redux", { itemCount: 20, mode: "hydrated" });
  function ReduxList({ store }) {
    const state = useSyncExternalStore(store.subscribe, store.getState);
    return createElement("ul", { "data-count": state.items.length });
  }
  const rReport = await profileReactInteractions({
    renderComponent: ReduxList,
    store: reduxStore,
    actions: [
      { type: "dispatch", action: { type: "items/add", payload: { id: "item-100", title: "A" } } },
      { type: "dispatch", action: { type: "items/add", payload: { id: "item-101", title: "B" } } },
    ],
  });
  assert.equal(rReport.update.totalRenders, 2);
  assert.equal(reduxStore.getState().items.length, 22);

  // XState integration
  const xstateActor = synthesizeStoreState("xstate", { itemCount: 15, mode: "hydrated" });
  function XStateList({ store }) {
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
    return createElement("div", { "data-state": snap.value, "data-n": snap.context.items.length });
  }
  const xReport = await profileReactInteractions({
    renderComponent: XStateList,
    store: xstateActor,
    actions: [
      { type: "store", event: { type: "ADD_ITEM", item: { id: "item-99", title: "X" } } },
      { type: "store", event: { type: "SET_FILTER", filter: "active" } },
    ],
  });
  assert.equal(xReport.update.totalRenders, 2);
  assert.equal(xstateActor.context.items.length, 16);
});
