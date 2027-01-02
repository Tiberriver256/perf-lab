import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeAbortDrops } from "../../abort-drop-graph/src/index.mjs";
import { analyzeRepo } from "../../ast-path-profiler/src/index.mjs";
import { analyzeAsyncWaterfalls } from "../../async-waterfall-dag/src/index.mjs";
import { analyzeBoundaryClones } from "../../boundary-clone-sizer/src/index.mjs";
import { analyzeCommitMinedPatterns } from "../../commit-mined-auditor/src/index.mjs";
import { analyzeStarvationSpans } from "../../event-loop-starvation/src/index.mjs";
import { analyzeIoSizing } from "../../io-sizing-analyzer/src/index.mjs";
import { analyzeLockScopes } from "../../lock-scope-analyzer/src/index.mjs";
import { analyzeLoopHoist } from "../../loop-hoist-analyzer/src/index.mjs";
import { analyzeLoopbackDetours } from "../../loopback-detour-detector/src/index.mjs";
import { analyzeOverMaterialization } from "../../over-materialization/src/index.mjs";
import { scanRegexRedos } from "../../perffuzz/src/index.mjs";
import { analyzePollingStorms } from "../../polling-storm-graph/src/index.mjs";
import { analyzeQuadraticScans } from "../../quadratic-scan-detector/src/index.mjs";
import { analyzeReactBlastRadius } from "../../react-blast-radius/src/index.mjs";
import { analyzeBundleLeaks } from "../../react-bundle-leaks/src/index.mjs";
import { analyzeEffectCascades } from "../../react-effect-cascades/src/index.mjs";
import { analyzeReactReflows } from "../../react-reflow-analyzer/src/index.mjs";
import { analyzeRenderAmplifiers } from "../../react-render-amplifier/src/index.mjs";
import { analyzeRedundantClones } from "../../redundant-clone/src/index.mjs";
import { analyzeSqlSchema } from "../../sql-schema-auditor/src/index.mjs";
import { analyzeStreamLifecycle } from "../../stream-lifecycle/src/index.mjs";
import { analyzeSubprocessRedundancy } from "../../subprocess-redundancy/src/index.mjs";
import { detectRepoRoot, scanDirectory } from "../../symbolic-profiler/src/index.mjs";
import { analyzeTanstackQueries } from "../../tanstack-query-auditor/src/index.mjs";
import { analyzeUiMountAndMotion } from "../../ui-mount-and-motion/src/index.mjs";
import { analyzeV8Bytecode, analyzeV8BytecodeAsync } from "../../v8-bytecode-scanner/src/index.mjs";
import { runCargoSidecarScan } from "./cargo-bridge.mjs";
import { detectLanguageEcosystems, runDotnetSidecarScan } from "./dotnet-bridge.mjs";
import { runPythonSidecarScan } from "./python-bridge.mjs";
import { runRustSidecarScan } from "./rust-bridge.mjs";
import { ANALYZER_REGISTRY } from "./registry.mjs";
import { withTypeContext } from "../../ast-primitives/src/index.mjs";
import { withSourceFileCache } from "./source-cache.mjs";

export { ANALYZER_REGISTRY };

const SEVERITY_RANK = { critical: 3, high: 2, medium: 1, low: 0 };

const RULE_FIX_HINTS = {
  "catastrophic-backtracking":
    "Rewrite overlapping quantifiers/alternations into linear character classes or atomic/non-overlapping groups.",
  "sequential-await-waterfall": "Run independent awaits concurrently via `Promise.all(...)`.",
  "serial-await-loop":
    "Replace sequential `for ... of { await ... }` with `Promise.all` or bounded concurrency (e.g. pool of 4–8).",
  "network-rpc":
    "Perform remote network/RPC calls outside the lock and re-acquire only for the final atomic state commit.",
  subprocess:
    "Move subprocess spawns (`git`, `npm`, etc.) outside the mutex or narrow the lock key to the minimal resource.",
  "sync-fs-in-sqlite-tx":
    "Move synchronous filesystem syscalls outside the SQLite `BEGIN IMMEDIATE` transaction.",
  "sync-fs-in-lock":
    "Use async `fs/promises` outside the lock or hold the lock only around the atomic rename/commit.",
  "nested-lock": "Flatten or order lock acquisition to avoid convoying and deadlock risk.",
  "double-json-roundtrip":
    "Avoid `JSON.parse(JSON.stringify(...))` before IPC/serialization; validate or clone structurally once.",
  "base64-over-boundary":
    "Send binary frames (`Uint8Array`/`Buffer`) or stream chunks instead of base64-in-JSON (saves ~33% bloat + CPU).",
  "hot-structured-clone":
    "Use copy-on-write or shallow copies of mutated fields instead of deep-cloning full snapshots/ASTs on every call.",
  "postMessage-without-transfer":
    "Pass `[buffer.buffer]` in the `postMessage(msg, transferList)` second argument for zero-copy transfer.",
  "ipc-send-sync": "Replace blocking `ipcRenderer.sendSync()` with async `ipcRenderer.invoke()`.",
  "abort-drop-subprocess":
    "Forward `{ signal }` into `spawn`/`execFile`/`runGit` so cancelled requests kill orphaned child processes.",
  "abort-drop-network":
    "Forward `{ signal }` into `fetch(..., { signal })` so disconnected callers abort in-flight HTTP requests.",
  "abort-drop-rpc":
    "Forward `signal` into the downstream RPC call so cancellation propagates end-to-end.",
  "abort-drop-disk":
    "Forward `{ signal }` into `fs/promises` reads/writes or check `signal.aborted` inside the loop.",
  "n-plus-1-loopback-rpc":
    "Replace per-item loopback RPCs with a single batched `list({ ids })` call or bounded concurrency.",
  "duplicate-same-block-rpc":
    "Reuse the already-fetched response instead of issuing the same RPC twice in one block.",
  "unbounded-setInterval":
    "Add `document.visibilityState` / idle pause, overlap guard, and exponential backoff on failures.",
  "static-refetchInterval":
    "Gate `refetchInterval` on active/running state (return `false` when idle or completed).",
  "undebounced-fs-watch":
    "Debounce `fs.watch` callbacks (e.g. 100–250ms) to coalesce bursty writes.",
  "event-loop-starvation":
    "Offload sync I/O/subprocess calls to async APIs, hoist `JSON.stringify` out of loops, or batch DOM reads before writes.",
  "quadratic-buffer-concat":
    "Accumulate chunks in an array (`chunks.push(chunk)`) with a max byte cap and `Buffer.concat` once when complete.",
  "unbounded-read-then-slice":
    "Pre-check `stat().size` / `Content-Length` or stream-read only the needed prefix bytes before closing/cancelling.",
  "unbatched-sqlite-write-loop":
    "Wrap loop writes in a single `db.transaction(...)` / `db.batch(...)` and reuse one prepared statement.",
  "mixed-high-freq-and-actions-context":
    "Split high-frequency state (scroll/hover/cursor) into its own Context separate from stable action callbacks.",
  "unmemoized-provider-value":
    "Memoize the provider value with `useMemo` and avoid capturing volatile `props.*` objects inside closures.",
  "unstable-sync-external-store-subscribe":
    "Wrap `subscribe` in `useCallback` or hoist to module scope so `useSyncExternalStore` doesn't churn subscriptions.",
  "whole-state-selector":
    "Select only the specific fields needed (with shallow equality) instead of subscribing to the entire store/actor snapshot.",
  "allocating-store-selector":
    "Return primitive/stable references or pass a shallow-equality comparator to `useSelector`.",
  "broken-lazy-boundary":
    "Remove the eager static import so the dynamic `import()` code-split boundary stays intact.",
  "heavy-eager-package":
    "Lazy-load this package behind `React.lazy()` / dynamic `import()` or add `sideEffects: false` to enable tree-shaking.",
  "overlapping-libraries":
    "Consolidate onto a single library to eliminate duplicate bundle weight.",
  "unstable-effect-dep":
    "Wrap the render-body array/object/callback in `useMemo`/`useCallback` (or compute inside the effect) so it doesn't re-run every render.",
  "effect-cascade":
    "Derive state directly during render (e.g. from props/URL params) instead of syncing via `useEffect` into a second effect.",
  "sync-set-state-in-effect":
    "Compute derived state during render or initialize in `useState(() => ...)` to avoid a guaranteed double-render.",
  "forced-sync-reflow":
    "Batch all DOM geometry reads (`getBoundingClientRect`/`scrollWidth`) before mutating styles/attributes.",
  "global-non-passive-listener":
    "Scope the listener to the target element or use `{ passive: true }` so compositor scrolling isn't blocked.",
  "css-layout-transition":
    "Animate compositor-only `transform` / `opacity` instead of layout-triggering `width`/`height`/`top`/`left`.",
  "map-sync-storage":
    "Read `sessionStorage`/`localStorage` once in `useMemo` (or a `Map`) outside JSX `.map()`.",
  "map-json-serde":
    "Memoize formatted/serialized values per item instead of running `JSON.stringify`/`JSON.parse` inside JSX `.map()`.",
  "map-n2-scan":
    "Build a `Map`/`Set` once in `useMemo` for O(1) lookups instead of `.find()`/`.indexOf()` inside JSX `.map()`.",
  "map-heavy-helper":
    "Hoist or memoize the heavy helper computation outside the JSX `.map()` render loop.",
  "map-new-regexp":
    "Compile `new RegExp(...)` once outside the loop (or in `useMemo`) and reset `.lastIndex = 0`.",
  "render-new-regexp":
    "Hoist `new RegExp(...)` to module scope or `useMemo` so it isn't recompiled on every render.",
  "memo-defeat-unstable-prop":
    "Memoize callback/object props with `useCallback`/`useMemo` so `React.memo` isn't defeated on every parent render.",
  "memo-defeat-uncompiled-helper":
    "Convert the lowercase helper to a PascalCase component (or memoize its props) so React Compiler can optimize it.",
  "refetch-on-mount-always":
    'Use a bounded `staleTime` with default `refetchOnMount: true` instead of `"always"` (which ignores `staleTime`).',
  "refetch-on-window-focus-override":
    "Remove `refetchOnWindowFocus: true` so the QueryClient's guarded/WS-aware default applies.",
  "explicit-zero-stale-time":
    "Remove `staleTime: 0` so the shared policy or QueryClient `staleTime` prevents redundant refetches.",
  "usequeries-inline-combine":
    "Wrap `combine` in `useCallback` or hoist to module scope so `QueriesObserver` doesn't recompute on every render.",
  "map-before-filter":
    "Filter before mapping (`.filter(pred).map(fn)`) so discarded items never pay the transform cost.",
  "map-before-slice":
    "Slice before mapping (`.slice(0, k).map(fn)`) or find first before transforming.",
  "work-before-dedup":
    "Check the cache/dedup guard before running expensive encoding, hashing, or transformation work.",
  "clone-of-fresh-parse":
    "Remove the redundant `structuredClone` — freshly parsed/created objects already have exclusive ownership.",
  "clone-without-mutation":
    "Pass or read the original object directly instead of deep-cloning data that is never mutated.",
  "conditional-mutation-clone":
    "Clone lazily inside the mutation branch (copy-on-write) instead of unconditionally on the read-only fast path.",
  "r2-get-for-metadata":
    "Use `.head(key)` instead of `.get(key)` when only existence or metadata is needed.",
  "uncancelled-fetch-body":
    "Call `await res.body?.cancel()` on early-return/error paths so sockets and Worker streams aren't leaked.",
  "unbounded-error-body-read":
    "Read only a bounded error snippet (e.g. first 4 KiB via `getReader()`) and cancel the rest of the stream.",
  "full-read-for-header":
    "Open a file descriptor (`fs.open`) and read only the header bytes instead of loading the entire file.",
  "loop-invariant-call":
    "Hoist this loop-invariant call outside the loop so it executes once instead of per iteration.",
  "loop-builtin-alloc":
    "Hoist `new TextEncoder()` / `new Intl.*Format()` / `new RegExp()` to module scope or outside the loop.",
  "eager-cold-intl-format":
    "Lazy-initialize cold-path `Intl.*Format` instances on first use to save startup CPU.",
  "nested-linear-scan":
    "Build a `Set` or `Map` once outside the loop for O(1) lookups instead of O(N²) `.includes`/`.indexOf`/`.find`.",
  "sort-comparator-linear-scan":
    "Precompute an index `Map` before `.sort()` so the comparator runs in O(1) instead of O(N).",
  "loop-storage-parse":
    "Read and parse `localStorage`/`sessionStorage` once outside the loop instead of per item.",
  "unindexed-json-each":
    "Add a normalized projection table with a covering index instead of scanning `json_each(...)` per row.",
  "unindexed-where-column":
    "Add a `CREATE INDEX` on the filtered column (or leading composite index) to avoid full-table scans.",
  "leading-wildcard-like":
    "Avoid leading-wildcard `LIKE '%...'` (breaks B-tree indexes); use FTS5 or a prefix/token index.",
  "unbatched-sql-sequence":
    "Batch consecutive writes/DDL statements in a single `db.batch([...])` or transaction to collapse RTTs.",
  "repeated-same-table-select":
    "Combine repeated `SELECT` queries against the same table into a single grouped/conditional-aggregate query.",
  "eager-closed-details":
    "Gate the `.map()` list behind controlled `open` state so closed `<details>` don't mount hidden DOM subtrees.",
  "static-import-gated-modal":
    "Lazy-load gated modals/drawers/lightboxes with `React.lazy(() => import(...))` to trim initial JS.",
  "scroll-bound-history-write":
    "Debounce or throttle `history.replaceState` / `setSearchParams` instead of calling it on every scroll frame.",
  "layout-thrashing-transition":
    "Animate compositor-only `transform` / `opacity` instead of layout-triggering `width`/`height`/`top`/`left`.",
  "metadata-subprocess-spawn":
    "Replace subprocess spawns (`git`, `wc`, `stat`) on hot paths with native `fs` reads or cached metadata.",
  "duplicate-path-decode-or-stat":
    "Reuse the decoded handle / `sharp(p).clone()` / single `fs.stat` result instead of re-opening the same path.",
  "bytecode-loop-regexp-alloc":
    "Hoist the RegExp outside the V8 loop so Ignition doesn't allocate/compile a RegExp on every iteration.",
  "bytecode-loop-closure-alloc":
    "Avoid allocating closures capturing per-iteration `let` block contexts inside tight loops.",
  "bytecode-loop-runtime-call":
    "Eliminate slow V8 `CallRuntime` transitions (e.g. `delete`, spread, `eval`) inside hot loops.",
  "bytecode-loop-eval-or-with":
    "Remove `eval`/`with` — V8's Ignition emits dynamic scope lookups that block TurboFan optimization.",
  "bytecode-loop-heavy-alloc":
    "Reduce per-iteration object/array/closure allocations inside tight loops or reuse pre-allocated buffers.",
  "symbolic-superlinear-cpu":
    "Replace O(N^2) nested scans, repeated sorts, or quadratic string/array rebuilds with indexed Map/Set lookups or single-pass algorithms.",
  "symbolic-serial-waterfall":
    "Batch independent awaited I/O calls with `Promise.all` or bounded concurrency instead of serializing them one by one.",
  "symbolic-high-latency":
    "Profile the dominant frame and hoist allocations, memoize repeated work, or reduce per-item work on this hot path.",
  "symbolic-monotonic-heap-retention":
    "Bound module/instance Maps and Sets with an LRU capacity cap and prune expired entries or detach listeners on teardown.",
  "symbolic-unamortized-repeat-cost":
    "Reuse expensive instances (Ajv, Intl.DateTimeFormat, RegExp, compiled schemas) at module scope or memoize by canonical input key.",
  "symbolic-allocation-amplification":
    "Avoid O(N^2) intermediate buffer/array copies (`Buffer.concat`, `.slice()` in loops) — accumulate chunks and merge once.",
  "symbolic-output-disproportionate-work":
    "Slice, paginate, or locate the earliest match anchor before normalizing, sorting, or transforming the full input.",
  "symbolic-event-loop-blocking":
    "Break up long synchronous CPU/SQLite/FS work (>16ms) with async I/O, chunked yielding, or indexed queries.",
  "symbolic-duplicate-io":
    "Hoist or deduplicate repeated identical I/O operations (`fs`, SQLite, `git`, `fetch`) within a single call or request.",
  "symbolic-slow-path-cliff":
    "Audit fallback branches (Unicode NFD, regex backtracking, unindexed scans) so edge-case inputs stay O(N).",
  "symbolic-v8-deopt-ic-thrash":
    "Keep hot-loop object shapes monomorphic (initialize optional fields to `null`/`undefined` in consistent order; avoid `delete`).",
  "symbolic-subscriber-fanout":
    "Key store/context subscriptions by item ID (or use React 19 conditional `use()`) so O(1) mutations wake O(1) listeners.",
  "symbolic-post-abort-work":
    "Check `signal?.aborted` at loop boundaries and forward `signal` to child I/O calls so cancelled work stops immediately.",
};

function getFixHint(tool, rule) {
  if (RULE_FIX_HINTS[rule]) return RULE_FIX_HINTS[rule];
  const lr = rule.toLowerCase();
  if (tool === "ast-paths") {
    if (lr.startsWith("sqlite-"))
      return "Batch SQLite queries outside the loop (single `WHERE id IN (...)` or `db.batch(...)`).";
    if (lr.startsWith("io_subprocess-"))
      return "Avoid spawning subprocesses inside loops; batch arguments or use bounded concurrency.";
    if (lr.startsWith("io_fs-"))
      return "Use async `fs/promises` with bounded concurrency and memoize invariant parent-dir stats.";
    if (lr.startsWith("cpu-new regexp"))
      return "Hoist `new RegExp(...)` outside the loop or reset `.lastIndex = 0` on a shared regex.";
    if (lr.startsWith("cpu-"))
      return "Hoist/memoize repeated CPU work (`JSON.stringify`, hashing) outside nested loops.";
  }
  return "Review and hoist or batch this boundary crossing off the hot path.";
}

const fileLinesCache = new Map();
function readSourceLine(rootDir, relFile, lineNum) {
  if (!relFile || !lineNum || lineNum < 1) return null;
  const abs = path.resolve(rootDir, relFile);
  if (!fileLinesCache.has(abs)) {
    try {
      fileLinesCache.set(abs, fs.readFileSync(abs, "utf8").split("\n"));
    } catch {
      fileLinesCache.set(abs, null);
    }
  }
  const lines = fileLinesCache.get(abs);
  if (!lines || lineNum > lines.length) return null;
  return lines[lineNum - 1].trim().slice(0, 120);
}

const NON_SOURCE_TOP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  "vendor",
  "third_party",
  "compiled",
  "generated",
  "docs",
  "doc",
  "test",
  "tests",
  "__tests__",
  "__mocks__",
  "fixtures",
  "__fixtures__",
  "e2e",
  "bench",
  "benchmarks",
  "evals",
  "examples",
  "demo",
  "public",
  "static",
  "assets",
  "skills",
]);

function dirContainsSourceFiles(dir, maxDepth = 3) {
  if (maxDepth < 0) return false;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const ent of entries) {
    if (ent.name.startsWith(".")) continue;
    if (ent.isFile()) {
      if (
        /\.(?:[cm]?[jt]sx?|css|py|cs)$/.test(ent.name) &&
        !ent.name.endsWith(".d.ts") &&
        !/\.(?:test|spec|e2e)\./.test(ent.name)
      ) {
        return true;
      }
    } else if (ent.isDirectory() && maxDepth > 0 && !NON_SOURCE_TOP_DIRS.has(ent.name)) {
      if (dirContainsSourceFiles(path.join(dir, ent.name), maxDepth - 1)) return true;
    }
  }
  return false;
}

export function detectRepoProfile(rootDir) {
  const absRoot = path.resolve(rootDir);
  const candidateDirs = ["apps", "packages", "plugins", "src", "lib", "server", "client", "web"];
  const hasPackageJson = fs.existsSync(path.join(absRoot, "package.json"));
  let hasDirectSourceFiles = false;
  if (!hasPackageJson) {
    try {
      hasDirectSourceFiles = fs
        .readdirSync(absRoot)
        .some((name) => /\.(?:[cm]?[jt]sx?)$/.test(name));
    } catch {
      // ignore
    }
  }
  const include = hasDirectSourceFiles
    ? ["."]
    : candidateDirs.filter((d) => fs.existsSync(path.join(absRoot, d)));
  if (include.length === 0) include.push(".");

  const skippedSourceDirs = [];
  if (!(include.length === 1 && include[0] === ".")) {
    const includedSet = new Set(include);
    try {
      for (const ent of fs.readdirSync(absRoot, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith(".")) continue;
        if (includedSet.has(ent.name)) continue;
        if (NON_SOURCE_TOP_DIRS.has(ent.name)) continue;
        if (dirContainsSourceFiles(path.join(absRoot, ent.name))) {
          skippedSourceDirs.push(ent.name);
        }
      }
    } catch {
      // ignore
    }
    skippedSourceDirs.sort();
  }

  let hasReact = false;
  let hasTanstackQuery = false;
  const checkPkg = (pkgPath) => {
    if (!fs.existsSync(pkgPath)) return;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
      if (deps.react || deps["react-dom"]) hasReact = true;
      if (deps["@tanstack/react-query"] || deps["@tanstack/query-core"]) hasTanstackQuery = true;
    } catch {
      // ignore
    }
  };
  checkPkg(path.join(absRoot, "package.json"));
  checkPkg(path.join(absRoot, "code", "package.json"));
  for (const parent of ["apps", "packages", "libs", "code"]) {
    const pDir = path.join(absRoot, parent);
    if (!fs.existsSync(pDir)) continue;
    for (const entry of fs.readdirSync(pDir, { withFileTypes: true })) {
      if (entry.isDirectory()) checkPkg(path.join(pDir, entry.name, "package.json"));
    }
  }

  const entryCandidates = [
    "src/main.tsx",
    "src/index.tsx",
    "apps/app/src/main.tsx",
    "apps/web/src/main.tsx",
    "packages/ui/src/KinloomApp.tsx",
    "packages/ui/src/index.ts",
  ];
  const detectedEntry =
    entryCandidates.find((rel) => fs.existsSync(path.join(absRoot, rel))) ?? null;

  const { hasDotnet, hasPython, hasCargo, hasJsTs } = detectLanguageEcosystems(absRoot);

  return {
    include,
    skippedSourceDirs,
    hasReact,
    hasTanstackQuery,
    hasDotnet,
    hasPython,
    hasCargo,
    hasJsTs,
    detectedEntry,
  };
}

function normalizeSeverity(sev, score) {
  if (sev === "critical" || sev === "high" || sev === "medium" || sev === "low") return sev;
  if (score >= 95) return "critical";
  if (score >= 82) return "high";
  if (score >= 65) return "medium";
  return "low";
}

function sanitizeLine(line) {
  return typeof line === "number" && Number.isInteger(line) && line > 0 ? line : null;
}

function normalizePyFn(fn) {
  return String(fn || "<module>").replace(/^<module>\./, "");
}

function pythonOverlapBucket(rule) {
  if (rule === "py-string-concat-in-loop" || rule === "pybc-string-concat-in-loop")
    return "py-string-concat-in-loop";
  if (
    rule === "py-regex-compile-in-loop" ||
    rule === "py-regex-compile-dynamic-in-loop" ||
    rule === "py-re-call-in-comprehension" ||
    rule === "py-re-fstring-in-loop" ||
    rule === "pybc-regex-compile-in-loop"
  )
    return "py-regex-in-loop";
  if (rule === "py-eval-in-loop" || rule === "pybc-eval-or-exec-in-loop") return "py-eval-in-loop";
  if (rule === "py-nested-def-in-loop" || rule === "pybc-closure-or-func-alloc-in-loop")
    return "py-closure-in-loop";
  if (rule === "py-global-import-in-loop" || rule === "pybc-import-in-loop")
    return "py-import-in-loop";
  if (rule === "py-deepcopy-in-loop" || rule === "pybc-deepcopy-in-loop")
    return "py-deepcopy-in-loop";
  if (
    rule === "py-list-insert-zero-in-loop" ||
    rule === "py-list-pop-zero-in-loop" ||
    rule === "pybc-list-insert-zero-in-loop"
  )
    return "py-list-head-shift-in-loop";
  if (rule === "py-pandas-iterrows-in-code" || rule === "pybc-pandas-iterrows-in-code")
    return "py-pandas-iterrows";
  if (
    rule === "py-sync-sleep-in-async" ||
    rule === "py-blocking-http-in-async" ||
    rule === "py-blocking-subprocess-in-async" ||
    rule === "pybc-blocking-call-in-coroutine"
  )
    return "py-blocking-in-async";
  if (
    rule === "py-list-remove-in-loop" ||
    rule === "py-list-index-in-loop" ||
    rule === "pybc-list-remove-or-index-in-loop"
  )
    return "py-list-remove-index-in-loop";
  if (rule === "py-dict-setdefault-alloc-in-loop" || rule === "pybc-dict-setdefault-alloc-in-loop")
    return "py-dict-setdefault-alloc-in-loop";
  if (rule === "py-datetime-strptime-in-loop" || rule === "pybc-strptime-in-loop")
    return "py-strptime-in-loop";
  if (rule === "py-numpy-append-or-concat-in-loop" || rule === "pybc-numpy-append-in-loop")
    return "py-numpy-append-in-loop";
  if (rule === "py-torch-cuda-sync-in-loop" || rule === "pybc-torch-cuda-sync-in-loop")
    return "py-torch-cuda-sync-in-loop";
  if (rule === "py-struct-pack-unpack-in-loop" || rule === "pybc-struct-pack-unpack-in-loop")
    return "py-struct-in-loop";
  if (rule === "py-list-sort-in-loop" || rule === "pybc-list-sort-in-loop")
    return "py-list-sort-in-loop";
  if (
    rule === "py-set-union-in-loop" ||
    rule === "py-dict-merge-copy-in-loop" ||
    rule === "pybc-set-or-dict-copy-in-loop"
  )
    return "py-set-dict-copy-in-loop";
  if (rule === "py-bytes-concat-in-loop" || rule === "pybc-bytes-concat-in-loop")
    return "py-bytes-concat-in-loop";
  if (rule === "py-star-unpack-concat-in-loop" || rule === "pybc-star-unpack-in-loop")
    return "py-star-unpack-in-loop";
  return null;
}

function fingerprint(f) {
  const loc = f.line != null ? f.line : f.fn || "unmapped";
  return `${f.tool}:${f.rule}:${f.file}:${loc}`;
}

// ANALYZER_REGISTRY is defined in ./registry.mjs (re-exported above) so cli.mjs can
// serve --help and --list in <50ms without eagerly loading analyzer dependencies.

/**
 * Run all selected perf-lab static analyzers against a repository and return a unified,
 * deduplicated, severity-ranked report enriched with source snippets, fix hints, and hotspot rankings.
 */
export function runPerfLabScan(options) {
  return withSourceFileCache(() => withTypeContext(() => runPerfLabScanImpl(options)));
}

function runPerfLabScanImpl(options) {
  fileLinesCache.clear();
  const rootDir = path.resolve(options.rootDir);
  const profile = detectRepoProfile(rootDir);
  const include = options.include && options.include.length > 0 ? options.include : profile.include;
  const entry = options.entry ?? profile.detectedEntry;
  const only = options.only && options.only.length > 0 ? new Set(options.only) : null;
  const skip = new Set(options.skip ?? []);
  const groupFilter = options.group ?? null;
  const lang = options.lang ?? "auto";
  const minSeverity = options.minSeverity ?? "low";
  const minSevRank = SEVERITY_RANK[minSeverity] ?? 0;

  const enableJsTs =
    lang === "ts" ||
    lang === "all" ||
    (lang === "auto" &&
      (profile.hasJsTs || (!profile.hasDotnet && !profile.hasPython && !profile.hasCargo)));
  const enableDotnet =
    lang === "dotnet" ||
    lang === "all" ||
    groupFilter === "dotnet" ||
    Boolean(only && [...only].some((id) => id.startsWith("dotnet-"))) ||
    (lang === "auto" && profile.hasDotnet);
  const enablePython =
    lang === "python" ||
    lang === "all" ||
    groupFilter === "python" ||
    Boolean(only && [...only].some((id) => id.startsWith("python-"))) ||
    (lang === "auto" && profile.hasPython);
  const enableCargo =
    lang === "cargo" ||
    lang === "rust" ||
    lang === "all" ||
    groupFilter === "cargo" ||
    Boolean(only && [...only].some((id) => id.startsWith("cargo-"))) ||
    (lang === "auto" && profile.hasCargo);
  const enableRust =
    lang === "rust" ||
    lang === "cargo" ||
    lang === "all" ||
    groupFilter === "rust" ||
    Boolean(only && [...only].some((id) => id.startsWith("rust-"))) ||
    (lang === "auto" && profile.hasCargo);

  const shouldRun = (id, group) => {
    if (only && !only.has(id)) return false;
    if (skip.has(id)) return false;
    if (groupFilter && group !== groupFilter) return false;
    if (group === "dotnet") {
      if (!enableDotnet) return false;
      if (id === "dotnet-symbolic" && !options.dotnetSymbolic && !only?.has("dotnet-symbolic")) {
        return false;
      }
      if (id === "dotnet-il" && options.dotnetIl === false) return false;
      return true;
    }
    if (group === "python") {
      if (!enablePython) return false;
      if (id === "python-symbolic" && !options.pythonSymbolic && !only?.has("python-symbolic")) {
        return false;
      }
      if (id === "python-bytecode" && options.pythonBytecode === false) return false;
      return true;
    }
    if (group === "cargo") {
      return enableCargo;
    }
    if (group === "rust") {
      if (!enableRust) return false;
      if (id === "rust-symbolic" && options.rustSymbolic === false && !only?.has("rust-symbolic")) {
        return false;
      }
      return true;
    }
    if (!enableJsTs && !only) return false;
    if (group === "react" && !only && !profile.hasReact && groupFilter !== "react") return false;
    if (id === "react-bundle-leaks" && !entry) return false;
    return true;
  };

  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
  const staticRegistry = ANALYZER_REGISTRY.filter((t) => t.group !== "symbolic");
  const plannedCount = staticRegistry.filter((t) => shouldRun(t.id, t.group)).length;
  let completedCount = 0;
  onProgress?.({ phase: "start", total: plannedCount });

  const runs = [];
  const rawFindings = [];

  const execTool = (id, group, fn) => {
    if (!shouldRun(id, group)) {
      runs.push({ id, group, status: "skipped", ms: 0, count: 0 });
      return;
    }
    onProgress?.({
      phase: "tool:start",
      id,
      group,
      completed: completedCount,
      total: plannedCount,
    });
    const t0 = performance.now();
    try {
      const items = fn();
      const ms = +(performance.now() - t0).toFixed(0);
      completedCount++;
      runs.push({ id, group, status: "ok", ms, count: items.length });
      rawFindings.push(...items);
      onProgress?.({
        phase: "tool:done",
        id,
        group,
        completed: completedCount,
        total: plannedCount,
        count: items.length,
        ms,
      });
    } catch (err) {
      const ms = +(performance.now() - t0).toFixed(0);
      completedCount++;
      const errMsg = String(err?.message ?? err);
      runs.push({ id, group, status: "error", ms, count: 0, error: errMsg });
      if (!options.quiet) {
        process.stderr.write(`  ! [${id}] analyzer error: ${errMsg}\n`);
      }
      onProgress?.({
        phase: "tool:done",
        id,
        group,
        completed: completedCount,
        total: plannedCount,
        count: 0,
        ms,
        error: String(err?.message ?? err),
      });
    }
  };

  execTool("ast-paths", "context", () => {
    const res = analyzeRepo({ rootDir, include });
    // Collapse multiple sinks in the same (rootFile, rootFn, category) so one CLI loop doesn't flood Top 20
    const seenFnCat = new Set();
    const out = [];
    for (const p of res.paths) {
      if (p.score < 95 || p.confidence !== "exact") continue;
      if (p.category === "IO_FS" && /(^|\/)(cli|scripts)\//i.test(p.rootFile)) continue;
      if (p.category === "CPU" && /(^|\/)(cli|scripts)\//i.test(p.rootFile)) continue;
      const key = `${p.rootFile}:${p.rootFn}:${p.category}`;
      if (seenFnCat.has(key)) continue;
      seenFnCat.add(key);
      const normScore = Math.min(95, Math.round(p.score * 0.78));
      out.push({
        tool: "ast-paths",
        rule: `${p.category.toLowerCase()}-${p.sinkName}`,
        severity: normalizeSeverity(null, normScore),
        score: normScore,
        file: p.rootFile,
        line: p.rootLine,
        fn: p.rootFn,
        message: `${p.hopCount}-hop loop (depth ${p.totalLoopDepth}) reaches ${p.category}:${p.sinkName}`,
      });
      if (out.length >= 25) break;
    }
    return out;
  });

  execTool("regex-redos", "context", () => {
    const res = scanRegexRedos(rootDir, { include, thresholdMs: 5 });
    return res.findings.map((f) => ({
      tool: "regex-redos",
      rule: "catastrophic-backtracking",
      severity: f.ms >= 50 ? "critical" : "high",
      score: Math.min(100, 90 + Math.round(f.ms / 25)),
      file: f.file,
      line: f.line,
      fn: "<regex>",
      message: `Regex ${f.pattern} took ${f.ms}ms on n=${f.n} (${f.probe})`,
    }));
  });

  execTool("waterfalls", "context", () => {
    const res = analyzeAsyncWaterfalls({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "waterfalls",
      rule: f.kind,
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `${f.kind} (${f.independentCount} independent awaits)`,
    }));
  });

  execTool("lock-scope", "context", () => {
    const res = analyzeLockScopes({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "lock-scope",
      rule: f.crossings[0]?.kind ?? "lock-scope-inflation",
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `Lock \`${f.lockName}\` held across ${f.crossings
        .map((c) => c.kind)
        .slice(0, 3)
        .join(", ")}`,
    }));
  });

  execTool("boundary-clones", "context", () => {
    const res = analyzeBoundaryClones({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "boundary-clones",
      rule: f.kind,
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `${f.kind}: ${f.snippet}`,
    }));
  });

  execTool("abort-drops", "context", () => {
    const res = analyzeAbortDrops({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "abort-drops",
      rule: `abort-drop-${f.category}`,
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `Drops [${f.availableCarriers.join(",")}] before ${f.sink}`,
    }));
  });

  execTool("loopback-detours", "context", () => {
    const res = analyzeLoopbackDetours({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "loopback-detours",
      rule: f.kind,
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `${f.kind}: ${f.rpc}`,
    }));
  });

  execTool("polling-storms", "context", () => {
    const res = analyzePollingStorms({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "polling-storms",
      rule: f.kind,
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `${f.kind}: ${f.snippet}`,
    }));
  });

  execTool("starvation", "context", () => {
    const res = analyzeStarvationSpans({ rootDir, include });
    return res.findings.map((f) => {
      // Static sync-call spans are unmeasured heuristics; cap at high (90) rather than critical (95+)
      const normScore = Math.min(90, Math.round(60 + Math.min(30, f.score / 8)));
      return {
        tool: "starvation",
        rule: "event-loop-starvation",
        severity: normalizeSeverity(null, normScore),
        score: normScore,
        file: f.file,
        line: f.line,
        fn: f.fn,
        message: `Sync starvation span (raw=${f.score}): ${f.sinks
          .map((s) => s.sink)
          .slice(0, 4)
          .join(", ")}`,
      };
    });
  });

  execTool("io-sizing", "context", () => {
    const res = analyzeIoSizing({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "io-sizing",
      rule: f.kind,
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `${f.kind}: ${f.snippet}`,
    }));
  });

  execTool("react-blast-radius", "react", () => {
    const res = analyzeReactBlastRadius({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "react-blast-radius",
      rule: f.kind,
      severity: normalizeSeverity(f.severity, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `${f.detail} (fanout=${f.fanout})`,
    }));
  });

  execTool("react-bundle-leaks", "react", () => {
    const res = analyzeBundleLeaks({ rootDir, entry });
    return res.findings.map((f) => ({
      tool: "react-bundle-leaks",
      rule: f.kind,
      severity: normalizeSeverity(f.severity, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: "<module>",
      message: f.detail,
    }));
  });

  execTool("react-effects", "react", () => {
    const res = analyzeEffectCascades({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "react-effects",
      rule: f.kind,
      severity: normalizeSeverity(f.severity, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: f.detail,
    }));
  });

  execTool("react-reflow", "react", () => {
    const res = analyzeReactReflows({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "react-reflow",
      rule: f.kind,
      severity: normalizeSeverity(f.severity, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: f.detail,
    }));
  });

  execTool("react-render", "react", () => {
    const res = analyzeRenderAmplifiers({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "react-render",
      rule: f.kind,
      severity: normalizeSeverity(f.severity, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: f.detail,
    }));
  });

  execTool("tanstack-query", "react", () => {
    const res = analyzeTanstackQueries({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "tanstack-query",
      rule: f.kind,
      severity: normalizeSeverity(f.severity, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: f.detail,
    }));
  });

  const mapStandard = (toolId, res) =>
    res.findings.map((f) => ({
      tool: toolId,
      rule: f.rule,
      severity: normalizeSeverity(f.severity, f.score),
      score: Math.min(
        95,
        f.score ?? (f.severity === "high" ? 85 : f.severity === "medium" ? 70 : 50),
      ),
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: f.message ?? f.detail ?? f.rule,
      ...(f.fix ? { fix: f.fix } : {}),
    }));

  execTool("over-materialization", "context", () =>
    mapStandard("over-materialization", analyzeOverMaterialization({ rootDir, include })),
  );
  execTool("redundant-clone", "context", () =>
    mapStandard("redundant-clone", analyzeRedundantClones({ rootDir, include })),
  );
  execTool("stream-lifecycle", "context", () =>
    mapStandard("stream-lifecycle", analyzeStreamLifecycle({ rootDir, include })),
  );
  execTool("loop-hoist", "context", () =>
    mapStandard("loop-hoist", analyzeLoopHoist({ rootDir, include })),
  );
  execTool("quadratic-scans", "context", () =>
    mapStandard("quadratic-scans", analyzeQuadraticScans({ rootDir, include })),
  );
  execTool("sql-schema", "context", () =>
    mapStandard("sql-schema", analyzeSqlSchema({ rootDir, include })),
  );
  execTool("subprocess-redundancy", "context", () =>
    mapStandard("subprocess-redundancy", analyzeSubprocessRedundancy({ rootDir, include })),
  );
  execTool("ui-mount-motion", "react", () =>
    mapStandard("ui-mount-motion", analyzeUiMountAndMotion({ rootDir, include })),
  );
  execTool("v8-bytecode", "v8", () =>
    mapStandard("v8-bytecode", analyzeV8Bytecode({ rootDir, include })),
  );
  execTool("commit-mined", "core", () =>
    mapStandard("commit-mined", analyzeCommitMinedPatterns({ rootDir, include })),
  );

  const wantDotnetRoslyn = shouldRun("dotnet-roslyn", "dotnet");
  const wantDotnetIl = shouldRun("dotnet-il", "dotnet");
  const wantDotnetSymbolic = shouldRun("dotnet-symbolic", "dotnet");
  let dotnetMeta = null;

  if (wantDotnetRoslyn || wantDotnetIl || wantDotnetSymbolic) {
    const requestedDotnetIds = [
      ...(wantDotnetRoslyn ? ["dotnet-roslyn"] : []),
      ...(wantDotnetIl ? ["dotnet-il"] : []),
      ...(wantDotnetSymbolic ? ["dotnet-symbolic"] : []),
    ];
    onProgress?.({
      phase: "tool:start",
      id: requestedDotnetIds[0],
      group: "dotnet",
      completed: completedCount,
      total: plannedCount,
    });
    const t0 = performance.now();
    try {
      const dotnetOnly = requestedDotnetIds;
      const sidecar = runDotnetSidecarScan({
        rootDir,
        include,
        only: dotnetOnly,
        skip: options.skip ?? [],
        dotnetBin: options.dotnetBin ?? null,
        dotnetIl: wantDotnetIl,
        dotnetAssemblies: options.dotnetAssemblies ?? [],
        dotnetSymbolic: wantDotnetSymbolic,
        includeTests: Boolean(options.includeTests),
        testsOnly: Boolean(options.testsOnly),
        allowDownload: options.allowDownload !== false,
      });
      dotnetMeta = {
        available: sidecar.available,
        source: sidecar.source ?? null,
        dotnetVersion: sidecar.dotnetVersion ?? null,
        filesScanned: sidecar.filesScanned,
        assembliesScanned: sidecar.assembliesScanned,
        reason: sidecar.reason ?? null,
      };
      for (const r of sidecar.runs) {
        runs.push(r);
        if (requestedDotnetIds.includes(r.id)) {
          completedCount++;
          onProgress?.({
            phase: "tool:done",
            id: r.id,
            group: "dotnet",
            completed: completedCount,
            total: plannedCount,
            count: r.count ?? 0,
            ms: r.ms ?? 0,
            error: r.error,
          });
        }
      }
      for (const f of sidecar.findings) {
        rawFindings.push({
          tool: f.tool,
          rule: f.rule,
          severity: normalizeSeverity(f.severity, f.score),
          score: Math.min(98, f.score ?? 75),
          file: f.file,
          line: f.line ?? 1,
          fn: f.fn ?? "<module>",
          message: f.message,
          fix: f.fix,
        });
      }
    } catch (err) {
      const ms = +(performance.now() - t0).toFixed(0);
      const errMsg = String(err?.message ?? err);
      for (const id of requestedDotnetIds) {
        completedCount++;
        runs.push({ id, group: "dotnet", status: "error", ms, count: 0, error: errMsg });
        onProgress?.({
          phase: "tool:done",
          id,
          group: "dotnet",
          completed: completedCount,
          total: plannedCount,
          count: 0,
          ms,
          error: errMsg,
        });
      }
    }
  } else {
    for (const id of ["dotnet-roslyn", "dotnet-il", "dotnet-symbolic"]) {
      runs.push({ id, group: "dotnet", status: "skipped", ms: 0, count: 0 });
    }
  }

  const wantPythonAst = shouldRun("python-ast", "python");
  const wantPythonBytecode = shouldRun("python-bytecode", "python");
  const wantPythonSymbolic = shouldRun("python-symbolic", "python");
  let pythonMeta = null;

  if (wantPythonAst || wantPythonBytecode || wantPythonSymbolic) {
    const requestedPythonIds = [
      ...(wantPythonAst ? ["python-ast"] : []),
      ...(wantPythonBytecode ? ["python-bytecode"] : []),
      ...(wantPythonSymbolic ? ["python-symbolic"] : []),
    ];
    onProgress?.({
      phase: "tool:start",
      id: requestedPythonIds[0],
      group: "python",
      completed: completedCount,
      total: plannedCount,
    });
    const t0 = performance.now();
    try {
      const sidecar = runPythonSidecarScan({
        rootDir,
        include,
        only: requestedPythonIds,
        skip: options.skip ?? [],
        pythonBin: options.pythonBin ?? null,
        pythonBytecode: wantPythonBytecode,
        pythonSymbolic: wantPythonSymbolic,
        includeTests: Boolean(options.includeTests),
        testsOnly: Boolean(options.testsOnly),
        allowDownload: options.allowDownload !== false,
      });
      pythonMeta = {
        available: sidecar.available,
        source: sidecar.source ?? null,
        pythonVersion: sidecar.pythonVersion ?? null,
        filesScanned: sidecar.filesScanned,
        reason: sidecar.reason ?? null,
      };
      for (const r of sidecar.runs) {
        runs.push(r);
        if (requestedPythonIds.includes(r.id)) {
          completedCount++;
          onProgress?.({
            phase: "tool:done",
            id: r.id,
            group: "python",
            completed: completedCount,
            total: plannedCount,
            count: r.count ?? 0,
            ms: r.ms ?? 0,
            error: r.error,
          });
        }
      }
      for (const f of sidecar.findings) {
        rawFindings.push({
          tool: f.tool,
          rule: f.rule,
          severity: normalizeSeverity(f.severity, f.score),
          score: Math.min(98, f.score ?? 75),
          file: f.file,
          line: sanitizeLine(f.line),
          fn: f.fn ?? "<module>",
          message: f.message,
          fix: f.fix,
        });
      }
    } catch (err) {
      const ms = +(performance.now() - t0).toFixed(0);
      const errMsg = String(err?.message ?? err);
      for (const id of requestedPythonIds) {
        completedCount++;
        runs.push({ id, group: "python", status: "error", ms, count: 0, error: errMsg });
        onProgress?.({
          phase: "tool:done",
          id,
          group: "python",
          completed: completedCount,
          total: plannedCount,
          count: 0,
          ms,
          error: errMsg,
        });
      }
    }
  } else {
    for (const id of ["python-ast", "python-bytecode", "python-symbolic"]) {
      runs.push({ id, group: "python", status: "skipped", ms: 0, count: 0 });
    }
  }

  const wantCargoBuild = shouldRun("cargo-build", "cargo");
  const wantCargoDeps = shouldRun("cargo-deps", "cargo");
  const wantCargoCiCache = shouldRun("cargo-ci-cache", "cargo");
  let cargoMeta = null;

  if (wantCargoBuild || wantCargoDeps || wantCargoCiCache) {
    const requestedCargoIds = [
      ...(wantCargoBuild ? ["cargo-build"] : []),
      ...(wantCargoDeps ? ["cargo-deps"] : []),
      ...(wantCargoCiCache ? ["cargo-ci-cache"] : []),
    ];
    onProgress?.({
      phase: "tool:start",
      id: requestedCargoIds[0],
      group: "cargo",
      completed: completedCount,
      total: plannedCount,
    });
    const t0 = performance.now();
    try {
      const sidecar = runCargoSidecarScan({
        rootDir,
        only: requestedCargoIds,
        cargoBin: options.cargoBin ?? null,
        allowDownload: options.allowDownload !== false,
      });
      cargoMeta = {
        available: sidecar.available,
        source: sidecar.source ?? null,
        healthScore: sidecar.healthScore ?? null,
        reason: sidecar.reason ?? null,
      };
      for (const r of sidecar.runs) {
        runs.push(r);
        if (requestedCargoIds.includes(r.id)) {
          completedCount++;
          onProgress?.({
            phase: "tool:done",
            id: r.id,
            group: "cargo",
            completed: completedCount,
            total: plannedCount,
            count: r.count ?? 0,
            ms: r.ms ?? 0,
            error: r.error,
          });
        }
      }
      for (const f of sidecar.findings) {
        rawFindings.push({
          tool: f.tool,
          rule: f.rule,
          severity: normalizeSeverity(f.severity, f.score),
          score: Math.min(98, f.score ?? 75),
          file: f.file,
          line: f.line ?? 1,
          fn: f.fn ?? "cargo",
          message: f.message,
          fix: f.fix,
        });
      }
    } catch (err) {
      const ms = +(performance.now() - t0).toFixed(0);
      const errMsg = String(err?.message ?? err);
      for (const id of requestedCargoIds) {
        completedCount++;
        runs.push({ id, group: "cargo", status: "error", ms, count: 0, error: errMsg });
        onProgress?.({
          phase: "tool:done",
          id,
          group: "cargo",
          completed: completedCount,
          total: plannedCount,
          count: 0,
          ms,
          error: errMsg,
        });
      }
    }
  } else {
    for (const id of ["cargo-build", "cargo-deps", "cargo-ci-cache"]) {
      runs.push({ id, group: "cargo", status: "skipped", ms: 0, count: 0 });
    }
  }

  let rustMeta = null;
  const requestedRustIds = ["rust-ast", "rust-symbolic"].filter((id) => shouldRun(id, "rust"));
  if (requestedRustIds.length > 0) {
    for (const id of requestedRustIds) {
      onProgress?.({
        phase: "tool:start",
        id,
        group: "rust",
        completed: completedCount,
        total: plannedCount,
      });
    }
    const t0 = performance.now();
    try {
      const sidecar = runRustSidecarScan({
        rootDir,
        include,
        only: requestedRustIds,
        skip: [...skip],
        rustBin: options.rustBin ?? null,
        rustSymbolic: requestedRustIds.includes("rust-symbolic"),
        includeTests: Boolean(options.includeTests),
        testsOnly: Boolean(options.testsOnly),
        allowDownload: options.allowDownload !== false,
      });
      rustMeta = {
        available: sidecar.available,
        source: sidecar.source ?? null,
        filesScanned: sidecar.filesScanned ?? 0,
        reason: sidecar.reason ?? null,
      };
      for (const r of sidecar.runs) {
        runs.push(r);
        if (requestedRustIds.includes(r.id)) {
          completedCount++;
          onProgress?.({
            phase: "tool:done",
            id: r.id,
            group: "rust",
            completed: completedCount,
            total: plannedCount,
            count: r.count ?? 0,
            ms: r.ms ?? 0,
            error: r.error,
          });
        }
      }
      for (const f of sidecar.findings) {
        rawFindings.push({
          tool: f.tool,
          rule: f.rule,
          severity: normalizeSeverity(f.severity, f.score),
          score: Math.min(98, f.score ?? 85),
          file: f.file,
          line: f.line ?? 1,
          fn: f.fn ?? "rust",
          message: f.message,
          fix: f.fix,
        });
      }
    } catch (err) {
      const ms = +(performance.now() - t0).toFixed(0);
      const errMsg = String(err?.message ?? err);
      for (const id of requestedRustIds) {
        completedCount++;
        runs.push({ id, group: "rust", status: "error", ms, count: 0, error: errMsg });
        onProgress?.({
          phase: "tool:done",
          id,
          group: "rust",
          completed: completedCount,
          total: plannedCount,
          count: 0,
          ms,
          error: errMsg,
        });
      }
    }
  } else {
    for (const id of ["rust-ast", "rust-symbolic"]) {
      runs.push({ id, group: "rust", status: "skipped", ms: 0, count: 0 });
    }
  }

  const isTestFile = (relFile) =>
    /(?:[._-](?:test|tests|test-d|spec|specs|spec-d|tst|e2e|e2e-spec|e2e-test|bench|story|stories)(?:\.[^./]+)*\.[cm]?[jt]sx?$|(?:TestHelpers|-harness)\.[cm]?[jt]sx?$|(?:^|\/)(?:test-setup|bench-[^/]+)\.[cm]?[jt]sx?$|(?:Tests?|Benchmarks?)\.cs$|(?:^|\/)test_[^/]+\.py$|_tests?\.py$|(?:^|\/)karma[^/]*\.conf\.[cm]?[jt]s$|(?:^|\/)[^/]+\.(?:test|spec)\/|(?:^|\/)(?:__tests__|__mocks__|__fixtures__|__e2e__|__benchmarks__|tests?|integration[_-]tests|type-tests|typetest|typeperf|runtimeperf|testassets|test-fixtures|[^/]*test-utils|e2e|fixtures|jest\/mocks|vitest|stories|example|examples|graveyard|bench|benchmarks?|microbenchmarks|\.yarn\/releases)\/)/i.test(
      String(relFile ?? "").replaceAll("\\", "/"),
    );
  const includeTests = Boolean(options.includeTests);
  const testsOnly = Boolean(options.testsOnly);

  const baselineSet = new Set(options.baselineFingerprints ?? []);
  const seen = new Set();
  const seenOverlap = new Set();
  const byFileLine = new Map(); // `${file}:${line}` -> primary finding entry
  const findings = [];
  let baselinedCount = 0;

  // Pre-index python-ast findings so overlapping python-bytecode findings (including unmapped
  // line === null findings in the same function) always yield to the AST finding and its location.
  const pyAstByLineBucket = new Set();
  const pyAstByFnBucket = new Set();
  for (const f of rawFindings) {
    if (f.tool !== "python-ast") continue;
    const bucket = pythonOverlapBucket(f.rule);
    if (!bucket) continue;
    if (f.line != null) pyAstByLineBucket.add(`${f.file}:${f.line}:${bucket}`);
    if (f.fn) pyAstByFnBucket.add(`${f.file}:${normalizePyFn(f.fn)}:${bucket}`);
  }

  // Sort rawFindings descending by severity/score (preferring specific AST rules over bytecode on ties)
  const sortedRaw = rawFindings.toSorted(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      b.score - a.score ||
      (a.tool === "v8-bytecode" || a.tool === "python-bytecode" ? 1 : 0) -
        (b.tool === "v8-bytecode" || b.tool === "python-bytecode" ? 1 : 0),
  );

  // Map overlapping cross-tool rules on the exact same file:line to one canonical bucket
  const canonicalOverlapKey = (f) => {
    if (f.tool === "python-ast" || f.tool === "python-bytecode") {
      const pyBucket = pythonOverlapBucket(f.rule);
      if (pyBucket) {
        return f.line != null
          ? `${f.file}:${f.line}:${pyBucket}`
          : `${f.file}:fn:${f.fn || "<module>"}:${pyBucket}`;
      }
    }
    if (f.tool === "dotnet-il" || f.tool === "dotnet-roslyn") {
      if (f.rule === "il-linq-in-loop" || /^cs-linq-.*-in-loop$/.test(f.rule)) {
        return `${f.file}:${f.line}:dotnet-linq-in-loop`;
      }
      if (f.rule === "il-string-concat-in-loop" || f.rule === "cs-string-concat-in-loop") {
        return `${f.file}:${f.line}:dotnet-string-concat-in-loop`;
      }
    }
    if (
      f.rule === "bytecode-loop-regexp-alloc" ||
      f.rule === "regexp-compile-replace-in-loop" ||
      f.rule === "map-new-regexp" ||
      f.rule === "render-new-regexp" ||
      (f.rule === "loop-builtin-alloc" && /RegExp/.test(f.message ?? ""))
    ) {
      return `${f.file}:${f.line}:loop-regexp-alloc`;
    }
    if (
      f.rule === "intl-hot-alloc" ||
      (f.rule === "loop-builtin-alloc" && /Intl\./.test(f.message ?? ""))
    ) {
      return `${f.file}:${f.line}:loop-intl-alloc`;
    }
    if (f.rule === "sequential-await-waterfall" || f.rule === "serial-independent-awaits") {
      return `${f.file}:${f.line}:sequential-awaits`;
    }
    if (
      f.rule === "serial-await-loop" ||
      f.rule === "serial-fs-loop" ||
      f.rule === "unbatched-db-read-in-loop"
    ) {
      return `${f.file}:${f.line}:serial-async-loop`;
    }
    if (
      f.rule === "double-json-roundtrip" ||
      f.rule === "hot-structured-clone" ||
      f.rule === "clone-of-fresh-parse" ||
      f.rule === "clone-without-mutation" ||
      f.rule === "conditional-mutation-clone"
    ) {
      return `${f.file}:${f.line}:redundant-clone`;
    }
    if (f.rule === "loop-storage-parse" || f.rule === "map-sync-storage") {
      return `${f.file}:${f.line}:loop-storage-read`;
    }
    if (
      f.rule === "nested-linear-scan" ||
      f.rule === "map-n2-scan" ||
      f.rule === "array-includes-dedup-push-in-loop" ||
      f.rule === "nested-string-includes-over-collection"
    ) {
      return `${f.file}:${f.line}:nested-linear-scan`;
    }
    if (f.rule === "css-layout-transition" || f.rule === "layout-thrashing-transition") {
      return `${f.file}:${f.line}:css-layout-transition`;
    }
    if (f.rule === "forced-sync-reflow" || f.rule === "dom-read-write-in-loop") {
      return `${f.file}:${f.line}:dom-reflow`;
    }
    return null;
  };

  for (const f of sortedRaw) {
    const fileIsTest = isTestFile(f.file);
    if (testsOnly && !fileIsTest) continue;
    if (!includeTests && !testsOnly && fileIsTest) continue;
    if (SEVERITY_RANK[f.severity] < minSevRank) continue;
    if (f.tool === "python-bytecode") {
      const pyBucket = pythonOverlapBucket(f.rule);
      if (
        pyBucket &&
        ((f.line != null && pyAstByLineBucket.has(`${f.file}:${f.line}:${pyBucket}`)) ||
          (f.line == null &&
            f.fn &&
            pyAstByFnBucket.has(`${f.file}:${normalizePyFn(f.fn)}:${pyBucket}`)))
      ) {
        continue;
      }
    }
    const fp = fingerprint(f);
    const dedupKey = `${f.file}:${f.line ?? (f.fn || "unmapped")}:${f.rule}`;
    const overlapKey = canonicalOverlapKey(f);
    const lineKey = `${f.file}:${f.line}`;

    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const isLineSpecific = typeof f.line === "number" && f.line > 0 && !f.tool.startsWith("cargo-");
    const existingOnLine = isLineSpecific ? byFileLine.get(lineKey) : undefined;
    if (overlapKey && seenOverlap.has(overlapKey)) {
      if (existingOnLine) {
        const tag = `${f.tool}/${f.rule}`;
        if (!existingOnLine.relatedRules) existingOnLine.relatedRules = [];
        if (!existingOnLine.relatedRules.includes(tag)) existingOnLine.relatedRules.push(tag);
      }
      continue;
    }
    if (overlapKey) seenOverlap.add(overlapKey);

    if (existingOnLine) {
      // Join multiple findings targeting the exact same file:line onto the primary finding
      const tag = `${f.tool}/${f.rule}`;
      if (!existingOnLine.relatedRules) existingOnLine.relatedRules = [];
      if (!existingOnLine.relatedRules.includes(tag)) existingOnLine.relatedRules.push(tag);
      if (f.tool !== "v8-bytecode" && f.tool !== "python-bytecode") {
        if (!existingOnLine.relatedFindings) existingOnLine.relatedFindings = [];
        existingOnLine.relatedFindings.push({
          tool: f.tool,
          rule: f.rule,
          severity: f.severity,
          score: f.score,
          message: f.message,
          fix: f.fix || getFixHint(f.tool, f.rule),
        });
      }
      continue;
    }

    if (baselineSet.has(fp)) {
      baselinedCount++;
      continue;
    }

    const entryObj = {
      ...f,
      fingerprint: fp,
      codeLine: readSourceLine(rootDir, f.file, f.line),
      fix: f.fix || getFixHint(f.tool, f.rule),
    };
    if (isLineSpecific) byFileLine.set(lineKey, entryObj);
    findings.push(entryObj);
  }

  findings.sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.score - a.score,
  );

  // Compute hotspot files (files with highest combined severity weight)
  const fileScores = new Map();
  for (const f of findings) {
    const cur = fileScores.get(f.file) ?? {
      file: f.file,
      count: 0,
      maxSeverity: "low",
      weight: 0,
      tools: new Set(),
    };
    cur.count++;
    const sevWeight =
      f.severity === "critical" ? 60 : f.severity === "high" ? 25 : f.severity === "medium" ? 8 : 2;
    cur.weight += sevWeight;
    if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[cur.maxSeverity]) cur.maxSeverity = f.severity;
    cur.tools.add(f.tool);
    fileScores.set(f.file, cur);
  }
  const hotspots = [...fileScores.values()]
    .map((h) => Object.assign(h, { weight: h.weight + (h.tools.size - 1) * 30 }))
    .toSorted((a, b) => b.weight - a.weight)
    .slice(0, 10)
    .map((h) => ({
      file: h.file,
      count: h.count,
      maxSeverity: h.maxSeverity,
      tools: [...h.tools],
    }));

  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  const postFilterByTool = new Map();
  for (const f of findings) {
    bySeverity[f.severity]++;
    postFilterByTool.set(f.tool, (postFilterByTool.get(f.tool) ?? 0) + 1);
  }
  for (const r of runs) {
    if (r.status === "ok") {
      r.count = postFilterByTool.get(r.id) ?? 0;
    }
  }

  const skippedSourceDirs =
    options.include && options.include.length > 0 ? [] : (profile.skippedSourceDirs ?? []);

  return {
    rootDir,
    profile: { ...profile, include, entry, skippedSourceDirs },
    ...(dotnetMeta ? { dotnet: dotnetMeta } : {}),
    ...(pythonMeta ? { python: pythonMeta } : {}),
    ...(cargoMeta ? { cargo: cargoMeta } : {}),
    ...(rustMeta ? { rust: rustMeta } : {}),
    runs,
    hotspots,
    summary: {
      totalFindings: findings.length,
      baselinedCount,
      bySeverity,
      totalMs: runs.reduce((s, r) => s + r.ms, 0),
    },
    findings,
  };
}

function symbolicEntryToFinding(rootDir, entry) {
  let rule = "symbolic-high-latency";
  let severity = entry.riskTier === "critical" ? "critical" : "high";
  let score = Math.min(99, Math.max(70, Math.round(entry.riskScore)));
  const hotspotNote = entry.topHotspot?.functionName
    ? ` (top frame: ${entry.topHotspot.functionName} ${entry.topHotspot.selfPct ?? ""}%)`
    : "";
  let message;

  if (entry.isSuperlinear) {
    rule = "symbolic-superlinear-cpu";
    severity = "critical";
    score = Math.min(100, Math.max(95, Math.round(entry.riskScore)));
    message = `Superlinear CPU scaling α=${entry.globalAlpha.toFixed(2)} (R²=${entry.globalR2.toFixed(2)}) — projected ${entry.predictedCpuMs.toFixed(2)}ms CPU at N=${entry.largeN}${hotspotNote}`;
  } else if (entry.isSerialWaterfall) {
    rule = "symbolic-serial-waterfall";
    severity = entry.predictedTotalWallMs >= 100 ? "critical" : "high";
    message = `Serial I/O waterfall (ioAlpha=${entry.ioAlpha.toFixed(2)}, depth=${entry.serialAwaitDepth}, ops=${entry.totalIoOps}) — projected ${entry.predictedTotalWallMs.toFixed(2)}ms wall at N=${entry.largeN}`;
  } else {
    message = `High projected latency ${entry.predictedTotalWallMs.toFixed(2)}ms at N=${entry.largeN} (α=${entry.globalAlpha.toFixed(2)})${hotspotNote}`;
  }

  const finding = {
    tool: "symbolic-profiler",
    rule,
    severity,
    score,
    file: entry.relPath,
    line: entry.line,
    fn: entry.exportName,
    message,
  };
  return {
    ...finding,
    fingerprint: fingerprint(finding),
    codeLine: readSourceLine(rootDir, entry.relPath, entry.line),
    fix: getFixHint("symbolic-profiler", rule),
  };
}

/**
 * Run both static + V8 bytecode analyzers AND (by default) the hotspot-prioritized
 * symbolic profiler in one unified async scan, with live progress and AbortSignal support.
 */
export async function runFullPerfLabScan(options) {
  const fullScanStartMs = performance.now();
  const rootDir = path.resolve(options.rootDir);
  const profile = detectRepoProfile(rootDir);
  const include = options.include && options.include.length > 0 ? options.include : profile.include;
  const skippedSourceDirs =
    options.include && options.include.length > 0 ? [] : (profile.skippedSourceDirs ?? []);
  const entry = options.entry ?? profile.detectedEntry;
  const only = options.only && options.only.length > 0 ? new Set(options.only) : null;
  const skip = new Set(options.skip ?? []);
  const groupFilter = options.group ?? null;
  const lang = options.lang ?? "auto";

  const enableJsTs =
    lang === "ts" ||
    lang === "all" ||
    (lang === "auto" &&
      (profile.hasJsTs || (!profile.hasDotnet && !profile.hasPython && !profile.hasCargo)));

  const symbolicOnly = Boolean(options.symbolicOnly);
  const runStatic = !symbolicOnly && !(only && only.size === 1 && only.has("symbolic-profiler"));
  const runSymbolic =
    enableJsTs &&
    options.symbolic !== false &&
    !skip.has("symbolic-profiler") &&
    (!groupFilter || groupFilter === "symbolic") &&
    (!only || only.has("symbolic-profiler"));

  const shouldRunParallelV8 =
    runStatic &&
    enableJsTs &&
    !skip.has("v8-bytecode") &&
    (!groupFilter || groupFilter === "v8") &&
    (!only || only.has("v8-bytecode"));

  let report;
  if (runStatic) {
    // Run parallel sharded V8 bytecode compilation concurrently with AST static analyzers
    const v8StartMs = performance.now();
    const v8Promise = shouldRunParallelV8
      ? analyzeV8BytecodeAsync({ rootDir, include }).then((res) => ({
          res,
          ms: +(performance.now() - v8StartMs).toFixed(0),
        }))
      : null;

    report = runPerfLabScan({
      ...options,
      skip: shouldRunParallelV8 ? [...skip, "v8-bytecode"] : [...skip],
      onProgress: options.onStaticProgress,
    });

    if (v8Promise) {
      const { res: v8Res, ms: v8Ms } = await v8Promise;
      const minSevRank = SEVERITY_RANK[options.minSeverity ?? "low"] ?? 0;
      const baselineSet = new Set(options.baselineFingerprints ?? []);
      const seenFp = new Set(report.findings.map((f) => f.fingerprint));
      let v8Added = 0;
      let v8Baselined = 0;
      for (const f of v8Res.findings) {
        if (
          !options.includeTests &&
          !options.testsOnly &&
          /(?:\.(?:test|spec|tst|e2e|e2e-spec|e2e-test|story|stories)(?:\.[^./]+)*\.[cm]?[jt]sx?$|(?:^|\/)(?:test-setup|bench-[^/]+)\.[cm]?[jt]sx?$|(?:^|\/)[^/]+\.(?:test|spec)\/|(?:^|\/)(?:__tests__|__mocks__|tests?|type-tests|typetest|typeperf|runtimeperf|testassets|test-fixtures|e2e|fixtures|jest\/mocks|vitest|stories|graveyard|bench|benchmarks?|microbenchmarks|\.yarn\/releases)\/)/i.test(
            String(f.file ?? "").replaceAll("\\", "/"),
          )
        ) {
          continue;
        }
        const severity = normalizeSeverity(f.severity, f.score);
        if (SEVERITY_RANK[severity] < minSevRank) continue;
        const finding = {
          tool: "v8-bytecode",
          rule: f.rule,
          severity,
          score: Math.min(95, f.score ?? 80),
          file: f.file,
          line: f.line,
          fn: f.fn,
          message: f.message ?? f.detail ?? f.rule,
        };
        const fp = fingerprint(finding);
        if (seenFp.has(fp)) continue;
        if (baselineSet.has(fp)) {
          v8Baselined++;
          continue;
        }
        seenFp.add(fp);
        report.findings.push({
          ...finding,
          fingerprint: fp,
          codeLine: readSourceLine(rootDir, f.file, f.line),
          fix: f.fix ?? getFixHint("v8-bytecode", f.rule),
        });
        v8Added++;
      }
      const v8RunEntry = { id: "v8-bytecode", group: "v8", status: "ok", ms: v8Ms, count: v8Added };
      const existingV8Idx = report.runs.findIndex((r) => r.id === "v8-bytecode");
      if (existingV8Idx >= 0) {
        report.runs[existingV8Idx] = v8RunEntry;
      } else {
        report.runs.push(v8RunEntry);
      }
      report.findings.sort(
        (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.score - a.score,
      );
      const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
      for (const f of report.findings) bySeverity[f.severity]++;
      report.summary = {
        totalFindings: report.findings.length,
        baselinedCount: report.summary.baselinedCount + v8Baselined,
        bySeverity,
        totalMs: Math.round(performance.now() - fullScanStartMs),
      };
    }
    options.onStaticDone?.(report);
  } else {
    report = {
      rootDir,
      profile: { ...profile, include, entry, skippedSourceDirs },
      runs: [],
      hotspots: [],
      summary: {
        totalFindings: 0,
        baselinedCount: 0,
        bySeverity: { critical: 0, high: 0, medium: 0, low: 0 },
        totalMs: 0,
      },
      findings: [],
    };
  }

  if (!runSymbolic) {
    return report;
  }

  // Convert top-level include dirs (e.g. ["apps", "packages"]) into path-prefix matchers for scanDirectory.
  const symInclude =
    include.length > 0 && !(include.length === 1 && include[0] === ".")
      ? include.map((d) => `${d.replace(/\/+$/, "")}/`)
      : undefined;
  const priorityFiles = report.hotspots.map((h) => h.file);

  const defaultConcurrency = Math.max(1, Math.min(4, os.cpus()?.length || 2));
  const t0 = performance.now();
  const symResult = await scanDirectory({
    dir: rootDir,
    repoRoot: detectRepoRoot(rootDir),
    include: symInclude,
    includeTests: Boolean(options.includeTests),
    testsOnly: Boolean(options.testsOnly),
    skipTrivial: options.skipTrivial !== false,
    skipScripts: options.skipScripts !== false,
    riskFunnel: Boolean(options.riskFunnel),
    minRiskTier: options.minRiskTier ?? "medium",
    useTypeChecker: Boolean(options.useTypeChecker),
    seedFromTests: Boolean(options.seedFromTests),
    concurrency: options.symbolicConcurrency ?? defaultConcurrency,
    maxTargets: options.symbolicMaxTargets ?? 0,
    perTargetTimeoutMs: options.symbolicTimeoutMs ?? 5000,
    largeN: options.symbolicLargeN ?? 200,
    detectors: Boolean(options.symbolicDetectors),
    priorityFiles,
    onProgress: options.onSymbolicProgress,
    signal: options.signal,
  });
  const symMs = +(performance.now() - t0).toFixed(0);

  const minSevRank = SEVERITY_RANK[options.minSeverity ?? "low"] ?? 0;
  const baselineSet = new Set(options.baselineFingerprints ?? []);
  const isProxyOverheadDominated = (r) => {
    const hotspots = Array.isArray(r.hotspots) ? r.hotspots : r.topHotspot ? [r.topHotspot] : [];
    const internalPct = hotspots
      .filter((h) =>
        /symbolic-profiler\/src\/(?:slice-bundler|react-hook-harness)/i.test(
          String(h?.location ?? h?.url ?? ""),
        ),
      )
      .reduce((sum, h) => sum + Number(h?.pct ?? h?.selfPct ?? 0), 0);
    if (internalPct >= 30) return true;
    const nodeRuntimePct = hotspots
      .filter((h) =>
        /node:internal\/(?:deps\/undici|webidl)/i.test(String(h?.location ?? h?.url ?? "")),
      )
      .reduce((sum, h) => sum + Number(h?.pct ?? h?.selfPct ?? 0), 0);
    return nodeRuntimePct >= 50;
  };
  const isBoundedCurveMath = (r) =>
    /\b(?:decasteljau|bezier|splitCurve)/i.test(String(r.exportName ?? "")) &&
    (r.globalAlpha ?? 0) < 2.2;
  const isExplicitlySequential = (r) => {
    if (
      /^(?:synchronously|create\w*Router$)/i.test(String(r.exportName ?? "")) ||
      /(?:middleware|guard|interceptor|lifecycle|chain|activity|pipeline|codemod|migrations?|transforms?|tracing|tracer|observability|telemetry)/i.test(
        `${r.exportName ?? ""} ${r.relPath ?? ""}`,
      )
    ) {
      return true;
    }
    try {
      const fullPath = path.join(rootDir, r.relPath);
      const fileText = fs.readFileSync(fullPath, "utf8");
      const lines = fileText.split("\n");
      const start = Math.max(0, (r.line ?? 1) - 1);
      const fnSnippet = lines.slice(start, Math.min(lines.length, start + 120)).join("\n");
      // 1. Zero-loop function already running fixed parallel requests via Promise.all
      if (
        /\bPromise\.all(?:Settled)?\s*\(/.test(fnSnippet) &&
        !/\b(?:for|while)\s*\(/.test(fnSnippet)
      ) {
        return true;
      }
      // 2. Ordered AsyncIterable / cursor-pagination `for await` stream consumption
      if (
        /\bfor\s+await\s*\(/.test(fnSnippet) ||
        (/\bfor\s+await\s*\(/.test(fileText) &&
          /\b(?:AsyncIterable|pagesAfterId|readSegment)\b/.test(fileText))
      ) {
        return true;
      }
      // 3. Explicit caller-configurable concurrency parameter (`concurrency: number = 1`)
      if (/\bconcurrency\s*(?::\s*number)?\s*=/.test(fnSnippet)) {
        return true;
      }
      // 4. Parent-first topological entity creation (`parentFolderId` / `parentId`)
      if (/\b(?:parentFolderId|targetParentFolderId|parentId)\b/.test(fnSnippet)) {
        return true;
      }
      // 5. Shared DB transaction OperationContext (`OperationContext` / `context.ctx` / `checkNameTaken`),
      //    cooperative in-process event-loop yielder (`yieldToEventLoop` / `createEventLoopYielder`),
      //    or ordered fail-fast SQL statement runner (`driver.query(...)` with `break` on error)
      if (
        /\bOperationContext\b/.test(fnSnippet) ||
        /\bcontext\.ctx\b/.test(fnSnippet) ||
        /\bcheckNameTaken\b/.test(fnSnippet) ||
        /\byieldToEventLoop\b|\bcreateEventLoopYielder\b/.test(fnSnippet) ||
        (/\bdriver\.query\s*\(/.test(fnSnippet) && /\bbreak\b/.test(fnSnippet))
      ) {
        return true;
      }
      // 6. Ordered UI / keyboard input typing (`for (const char of text) { await this._press(...); }`, `Keyboard.type` / `Keyboard.apiType`)
      if (
        /\bKeyboard\.(?:api)?(?:type|press|insertText|down|up)\b/i.test(
          String(r.exportName ?? ""),
        ) ||
        /\bfor\s*\(\s*const\s+char\s+of\b/.test(fnSnippet) ||
        (/\b(?:this\._?press|this\.insertText|this\.type)\s*\(/.test(fnSnippet) &&
          /\bdelay\b/.test(fnSnippet))
      ) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };
  const isStubbedDependencyNoise = (r) => {
    if (!r.isSuperlinear || r.isAsync !== false || (r.totalIoOps ?? 0) === 0) return false;
    try {
      const fullPath = path.join(rootDir, r.relPath);
      const fileText = fs.readFileSync(fullPath, "utf8");
      return !/(?:from|require\s*\()\s*["'](?:node:)?(?:fs|child_process|http|https|net|dgram|dns|tls|sqlite|better-sqlite3|pg|mysql|ioredis|redis)/i.test(
        fileText,
      );
    } catch {
      return false;
    }
  };
  const isMultiDimOutputBound = (r) => {
    if ((r.globalAlpha ?? 0) >= 2.35) return false;
    try {
      const fullPath = path.join(rootDir, r.relPath);
      const fileText = fs.readFileSync(fullPath, "utf8");
      const lines = fileText.split("\n");
      const start = Math.max(0, (r.line ?? 1) - 1);
      const fnSnippet = lines.slice(start, Math.min(lines.length, start + 120)).join("\n");
      // 1. 2D HTML table rendering (`<tr>` + `<td>`) has inherent O(rows * cols) output lower bound
      if (/\.[jt]sx$/i.test(r.relPath) && /<tr\b/.test(fnSnippet) && /<td\b/.test(fnSnippet)) {
        return true;
      }
      // 2. Recursive predicate-retry helper (`isNameTaken = (...) => ...`) where proxy truthiness drives synthetic recursion
      if (
        /\b(?:is\w+|check\w+|has\w+|exists\w*)\s*=\s*\([^)]*\)\s*=>/.test(fnSnippet) &&
        r.exportName &&
        new RegExp(
          `\\breturn\\s+${String(r.exportName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\(`,
        ).test(fnSnippet)
      ) {
        return true;
      }
      // 3. Multi-key comparator `.sort((a, b) => { for (... of orderBy/keys) { ... } })` (O(M log M * K), not quadratic)
      if (
        /\.sort\s*\(\s*\([^)]*\)\s*=>\s*\{[\s\S]{0,400}\bfor\s*\(\s*const\b[\s\S]{0,120}\bof\s+(?:orderBy|sortBy|keys|fields|comparators)\b/.test(
          fnSnippet,
        ) &&
        !/\.(?:find|findIndex|includes|indexOf|some)\s*\(/.test(fnSnippet)
      ) {
        return true;
      }
      // 4. O(1) Map-indexed 2D grid builder (`new Map` + nested `for` building `Record` fields with no inner linear scan)
      if ((r.globalAlpha ?? 0) < 1.85 && /\bnew\s+Map\b/.test(fileText)) {
        const gridMatch = fileText.match(
          /for\s*\([^)]+\)\s*\{[\s\S]{0,300}for\s*\([^)]+\)\s*\{[\s\S]{0,200}\[[^\]]+\]\s*=[\s\S]{0,120}\}/,
        );
        if (
          gridMatch &&
          !/\.(?:find|findIndex|includes|indexOf|some|filter|splice|shift|unshift)\s*\(/.test(
            gridMatch[0],
          )
        ) {
          return true;
        }
      }
      // 5. Linear evaluation/report `.map()` over nested arrays with no inner linear search (co-scaling outer & inner arrays)
      const evalSnippet = lines.slice(start, Math.min(lines.length, start + 35)).join("\n");
      if (
        (r.globalAlpha ?? 0) < 2.25 &&
        /\/evaluations?\//i.test(r.relPath) &&
        !/\.(?:find|findIndex|includes|indexOf|some|splice|shift|unshift)\s*\(/.test(evalSnippet)
      ) {
        return true;
      }
      // 6. Single linear `.map(helper)` with no loops or inner linear scans (co-scaling array length and element byte length)
      if (
        (r.globalAlpha ?? 0) < 2.15 &&
        !/\b(?:for|while)\s*\(/.test(fnSnippet) &&
        /\.map\s*\(\s*[A-Za-z_$][\w$]*\s*\)/.test(fnSnippet) &&
        !/\.(?:find|findIndex|includes|indexOf|some|splice|shift|unshift)\s*\(/.test(fnSnippet)
      ) {
        return true;
      }
      // 7. Linear pass with small provider-options key loop (`for (const name of providerOptionsNames)`)
      if (
        (r.globalAlpha ?? 0) < 2.15 &&
        /\bfor\s*\(\s*const\s+\w+\s+of\s+\w*OptionsNames\b/.test(fnSnippet) &&
        !/\.(?:find|findIndex|includes|indexOf|some|splice|shift|unshift)\s*\(/.test(fnSnippet)
      ) {
        return true;
      }
      // 8. Hybrid O(N log N) / O(N log^2 N) sort with fixed small-block insertionSort base case (`BLOCK_SIZE = 20` + `symMerge`)
      if (
        /\bBLOCK_SIZE\b/.test(fileText) &&
        /\binsertionSort\b/.test(fileText) &&
        /\b(?:symMerge|mergeSort|timSort|pdqSort)\b/i.test(fileText)
      ) {
        return true;
      }
      if ((r.globalAlpha ?? 0) >= 2.1 || (r.predictedCpuMs ?? 0) >= 25) return false;
      const headSnippet = lines.slice(start, Math.min(lines.length, start + 35)).join("\n");
      const arrayParamCount = (
        headSnippet.match(/:\s*(?:readonly\s+)?[A-Za-z_$][\w$.<>]*\[\]/g) ?? []
      ).length;
      if (arrayParamCount < 2) return false;
      return !/\.(?:find|findIndex|includes|indexOf|some|filter|splice|shift|unshift)\s*\(|\bwhile\s*\(/.test(
        headSnippet,
      );
    } catch {
      return false;
    }
  };
  const actionableSymbolic = symResult.ranked.filter(
    (r) =>
      (r.isSuperlinear &&
        (r.globalR2 ?? 0) >= 0.94 &&
        (r.predictedCpuMs ?? 0) >= 1 &&
        (r.predictedCpuMs ?? 0) < 1e9 &&
        (r.globalAlpha ?? 0) >= 1.65 &&
        (r.globalAlpha ?? 0) <= 6 &&
        !(
          (r.calN ?? 0) <= 6 &&
          !r.topHotspot &&
          (!Array.isArray(r.hotspots) || r.hotspots.length === 0)
        ) &&
        !isProxyOverheadDominated(r) &&
        !isStubbedDependencyNoise(r) &&
        !isBoundedCurveMath(r) &&
        !isMultiDimOutputBound(r)) ||
      (r.isSerialWaterfall && r.isAsync !== false && !isExplicitlySequential(r)),
  );

  let symAdded = 0;
  let symBaselined = 0;
  for (const r of actionableSymbolic) {
    const f = symbolicEntryToFinding(rootDir, r);
    if (SEVERITY_RANK[f.severity] < minSevRank) continue;
    if (baselineSet.has(f.fingerprint)) {
      symBaselined++;
      continue;
    }
    report.findings.push(f);
    symAdded++;
  }

  for (const r of symResult.ranked) {
    const dets = Array.isArray(r.detectorFindings) ? r.detectorFindings : [];
    for (const det of dets) {
      if (!det?.detected) continue;
      const severity = det.severity ?? "high";
      if (SEVERITY_RANK[severity] < minSevRank) continue;
      const rawFinding = {
        tool: "symbolic-profiler",
        rule: det.rule,
        severity,
        score: det.score ?? 85,
        file: r.relPath,
        line: r.line,
        fn: r.exportName,
        message: det.message,
      };
      const fp = fingerprint(rawFinding);
      if (baselineSet.has(fp)) {
        symBaselined++;
        continue;
      }
      report.findings.push({
        ...rawFinding,
        fingerprint: fp,
        codeLine: readSourceLine(rootDir, r.relPath, r.line),
        fix: getFixHint("symbolic-profiler", det.rule),
      });
      symAdded++;
    }
  }

  report.runs.push({
    id: "symbolic-profiler",
    group: "symbolic",
    status: "ok",
    ms: symMs,
    count: symAdded,
  });

  report.findings.sort(
    (a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.score - a.score,
  );

  // Recompute hotspots + summary with symbolic findings merged in.
  const fileScores = new Map();
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of report.findings) {
    bySeverity[f.severity]++;
    const cur = fileScores.get(f.file) ?? {
      file: f.file,
      count: 0,
      maxSeverity: "low",
      weight: 0,
      tools: new Set(),
    };
    cur.count++;
    const sevWeight =
      f.severity === "critical" ? 60 : f.severity === "high" ? 25 : f.severity === "medium" ? 8 : 2;
    cur.weight += sevWeight;
    if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[cur.maxSeverity]) cur.maxSeverity = f.severity;
    cur.tools.add(f.tool);
    fileScores.set(f.file, cur);
  }
  report.hotspots = [...fileScores.values()]
    .map((h) => Object.assign(h, { weight: h.weight + (h.tools.size - 1) * 30 }))
    .toSorted((a, b) => b.weight - a.weight)
    .slice(0, 10)
    .map((h) => ({
      file: h.file,
      count: h.count,
      maxSeverity: h.maxSeverity,
      tools: [...h.tools],
    }));

  report.summary = {
    totalFindings: report.findings.length,
    baselinedCount: report.summary.baselinedCount + symBaselined,
    bySeverity,
    totalMs: Math.round(performance.now() - fullScanStartMs),
  };

  const actionableSet = new Set(actionableSymbolic);
  const filteredTopRanked = symResult.ranked
    .filter(
      (r) =>
        !isProxyOverheadDominated(r) &&
        !isStubbedDependencyNoise(r) &&
        !(r.isSuperlinear && !actionableSet.has(r)) &&
        !(r.isSerialWaterfall && !actionableSet.has(r)) &&
        !((r.serialAwaitDepth ?? 0) >= 2000 && (r.globalAlpha ?? 0) === 0) &&
        !(
          !r.isSuperlinear &&
          !r.isSerialWaterfall &&
          Array.isArray(r.reasons) &&
          r.reasons.some((rs) => /unstable-external-store-snapshot/i.test(String(rs)))
        ),
    )
    .slice(0, 10)
    .map((r, idx) => ({ ...r, rank: idx + 1 }));

  const filteredSuperlinearCount = actionableSymbolic.filter((r) => r.isSuperlinear).length;
  const filteredSerialWaterfallCount = actionableSymbolic.filter((r) => r.isSerialWaterfall).length;

  report.symbolic = {
    filesScanned: symResult.filesScanned,
    targetsDiscovered: symResult.targetsDiscovered,
    targetsCandidates: symResult.targetsCandidates,
    targetsFilteredTrivial: symResult.targetsFilteredTrivial,
    targetsProfiled: symResult.targetsProfiled,
    targetsFailed: symResult.targetsFailed,
    concurrency: symResult.concurrency,
    aborted: symResult.aborted,
    largeN: symResult.summary.largeN,
    maxTargets: symResult.summary.maxTargets,
    superlinearCount: filteredSuperlinearCount,
    serialWaterfallCount: filteredSerialWaterfallCount,
    highRiskCount: symResult.summary.highRiskCount,
    maxGlobalAlpha: symResult.summary.maxGlobalAlpha,
    maxPredictedWallMs: symResult.summary.maxPredictedWallMs,
    totalDurationMs: symResult.summary.totalDurationMs,
    topRanked: filteredTopRanked,
  };

  options.onSymbolicDone?.({
    ...symResult,
    summary: {
      ...symResult.summary,
      superlinearCount: filteredSuperlinearCount,
      serialWaterfallCount: filteredSerialWaterfallCount,
    },
  });

  return report;
}

export function formatSarif(report) {
  const levelMap = { critical: "error", high: "error", medium: "warning", low: "note" };
  const rulesMap = new Map();
  for (const f of report.findings) {
    const ruleId = `${f.tool}/${f.rule}`;
    if (!rulesMap.has(ruleId)) {
      rulesMap.set(ruleId, {
        id: ruleId,
        shortDescription: { text: `${f.tool}: ${f.rule}` },
        help: { text: f.fix },
      });
    }
  }
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "perf-lab",
            version: "0.4.0",
            informationUri: "https://github.com/Tiberriver256/perf-lab",
            rules: [...rulesMap.values()],
          },
        },
        results: report.findings.map((f) => ({
          ruleId: `${f.tool}/${f.rule}`,
          level: levelMap[f.severity] ?? "warning",
          message: { text: `[${f.tool}] ${f.message}\nFix: ${f.fix}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                ...(f.line != null
                  ? {
                      region: {
                        startLine: Math.max(1, f.line),
                        ...(f.codeLine ? { snippet: { text: f.codeLine } } : {}),
                      },
                    }
                  : {}),
              },
            },
          ],
          partialFingerprints: { primaryLocationLineHash: f.fingerprint },
        })),
      },
    ],
  };
}

export function formatMarkdown(report, limit = 30) {
  const { bySeverity, totalFindings, baselinedCount, totalMs } = report.summary;
  const activeRuns = report.runs.filter((r) => r.status === "ok" && r.count > 0);
  const lines = [
    `# perf-lab Audit Report`,
    ``,
    `- **Root:** \`${report.rootDir}\``,
    `- **Stack:** include=\`${report.profile.include.join(",")}\` | React=\`${report.profile.hasReact}\` | TanStack Query=\`${report.profile.hasTanstackQuery}\`${report.profile.hasDotnet ? ` | .NET=\`true\`` : ""}${report.profile.hasPython ? ` | Python=\`true\`` : ""}${report.profile.hasCargo ? ` | Cargo/Rust=\`true\`` : ""}${report.profile.entry ? ` | entry=\`${report.profile.entry}\`` : ""}`,
    `- **Findings:** **${totalFindings}** (\`${bySeverity.critical}\` critical, \`${bySeverity.high}\` high, \`${bySeverity.medium}\` medium, \`${bySeverity.low}\` low)${baselinedCount ? ` — ${baselinedCount} baselined` : ""} in \`${totalMs} ms\``,
    ``,
  ];

  if (report.hotspots.length > 0) {
    lines.push(
      `## Top Hotspot Files`,
      ``,
      `| File | Findings | Max Severity | Analyzers |`,
      `| --- | ---: | --- | --- |`,
    );
    for (const h of report.hotspots.slice(0, 8)) {
      lines.push(
        `| \`${h.file}\` | ${h.count} | **${h.maxSeverity.toUpperCase()}** | ${h.tools.map((t) => `\`${t}\``).join(", ")} |`,
      );
    }
    lines.push(``);
  }

  if (report.profile.skippedSourceDirs?.length > 0) {
    const suggested = [...report.profile.include, ...report.profile.skippedSourceDirs].join(",");
    lines.push(
      `> **Warning (Skipped top-level source directories):** Auto-detected \`include=[${report.profile.include.join(", ")}]\` did not scan \`[${report.profile.skippedSourceDirs.join(", ")}]\`. Pass \`--include .\` or \`--include ${suggested}\` to include them.`,
      ``,
    );
  }

  if (report.dotnet && report.dotnet.available === false) {
    lines.push(
      `> **Warning (.NET sidecar unavailable):** ${report.dotnet.reason || "perf-lab-dotnet sidecar binary not found"}`,
      ``,
    );
  }

  if (report.python && report.python.available === false) {
    lines.push(
      `> **Warning (Python sidecar unavailable):** ${report.python.reason || "perf-lab-python sidecar not found"}`,
      ``,
    );
  }

  if (report.cargo && report.cargo.available === false) {
    lines.push(
      `> **Warning (Cargo sidecar unavailable):** ${report.cargo.reason || "perf-lab-cargo sidecar binary not found"}`,
      ``,
    );
  }

  if (activeRuns.length > 0) {
    lines.push(
      `## Analyzer Breakdown`,
      ``,
      `| Analyzer | Findings | Time |`,
      `| --- | ---: | ---: |`,
    );
    for (const r of activeRuns.toSorted((a, b) => b.count - a.count)) {
      lines.push(`| \`${r.id}\` | ${r.count} | ${r.ms} ms |`);
    }
    lines.push(``);
  }

  if (report.symbolic) {
    const s = report.symbolic;
    const trivialNote =
      s.targetsFilteredTrivial > 0 ? `, ${s.targetsFilteredTrivial} trivial skipped` : "";
    const workersNote = s.concurrency > 1 ? `, ${s.concurrency} workers` : "";
    lines.push(
      `## Symbolic Profiling Summary`,
      ``,
      `- **Coverage:** ${s.targetsProfiled} profiled, ${s.targetsFailed} skipped/failed (${s.targetsCandidates ?? s.targetsDiscovered} candidates from ${s.targetsDiscovered} exports${trivialNote}${workersNote} across ${s.filesScanned} files${s.aborted ? ", partial/interrupted" : ""}) in \`${s.totalDurationMs} ms\``,
      `- **Signals:** \`${s.superlinearCount}\` superlinear CPU · \`${s.serialWaterfallCount}\` serial I/O waterfalls · max α=\`${s.maxGlobalAlpha}\` · max projected wall=\`${s.maxPredictedWallMs} ms\` (N=${s.largeN})`,
      ``,
    );
    if (s.topRanked?.length > 0) {
      lines.push(
        `| # | Target | Tier | α | I/O | Wall @ N=${s.largeN} |`,
        `| ---: | --- | --- | ---: | --- | ---: |`,
      );
      for (const r of s.topRanked.slice(0, 5)) {
        lines.push(
          `| ${r.rank} | \`${r.relPath}:${r.line}#${r.exportName}\` | **${r.riskTier.toUpperCase()}** | ${r.globalAlpha.toFixed(2)} | ${r.ioPattern} | ${r.predictedTotalWallMs.toFixed(2)} ms |`,
        );
      }
      lines.push(``);
    }
  }

  const shownCount = Math.min(limit, report.findings.length);
  const truncNote =
    report.findings.length > shownCount
      ? ` (showing top ${shownCount} of ${report.findings.length})`
      : "";
  lines.push(
    `## Top Findings${truncNote}`,
    ``,
    `| # | Severity | Tool | Location | Issue & Recommended Fix |`,
    `| ---: | --- | --- | --- | --- |`,
  );
  for (const [i, f] of report.findings.slice(0, limit).entries()) {
    const msg = String(f.message ?? f.detail ?? f.rule ?? "")
      .replace(/\|/g, "\\|")
      .replace(/\n/g, " ");
    const fix = String(f.fix ?? "").replace(/\|/g, "\\|");
    const code = f.codeLine ? `<br>\`${f.codeLine.replace(/\|/g, "\\|").replace(/`/g, "'")}\`` : "";
    const also =
      f.relatedRules?.length > 0
        ? `<br>*Also matched on line:* ${f.relatedRules.map((r) => `\`${r}\``).join(", ")}`
        : "";
    const loc = f.line != null ? `${f.file}:${f.line}` : f.file;
    lines.push(
      `| ${i + 1} | **${f.severity.toUpperCase()}** | \`${f.tool}\` | \`${loc}\` | ${msg}${code}${also}<br>*Fix:* ${fix} |`,
    );
  }
  return lines.join("\n") + "\n";
}

export function formatText(report, limit = 25) {
  const { bySeverity, totalFindings, baselinedCount, totalMs } = report.summary;
  const activeRuns = report.runs.filter((r) => r.status === "ok" && r.count > 0);
  const lines = [
    `perf-lab scan: ${report.rootDir}`,
    `  stack: include=[${report.profile.include.join(", ")}] react=${report.profile.hasReact} tanstackQuery=${report.profile.hasTanstackQuery}${report.profile.hasDotnet ? ` dotnet=true` : ""}${report.profile.hasPython ? ` python=true` : ""}${report.profile.hasCargo ? ` cargo=true` : ""}${report.profile.entry ? ` entry=${report.profile.entry}` : ""}`,
    `  findings: ${totalFindings} (critical=${bySeverity.critical}, high=${bySeverity.high}, medium=${bySeverity.medium}, low=${bySeverity.low})${baselinedCount ? ` | baselined=${baselinedCount}` : ""} | ${totalMs}ms`,
  ];

  if (report.profile.skippedSourceDirs?.length > 0) {
    const suggested = [...report.profile.include, ...report.profile.skippedSourceDirs].join(",");
    lines.push(
      `  WARNING (skipped source dirs): [${report.profile.skippedSourceDirs.join(", ")}] not scanned by default include=[${report.profile.include.join(", ")}] — pass --include . or --include ${suggested}`,
    );
  }

  if (report.dotnet && report.dotnet.available === false) {
    lines.push(
      `  WARNING (.NET sidecar unavailable): ${report.dotnet.reason || "perf-lab-dotnet sidecar binary not found"}`,
    );
  }

  if (report.python && report.python.available === false) {
    lines.push(
      `  WARNING (Python sidecar unavailable): ${report.python.reason || "perf-lab-python sidecar not found"}`,
    );
  }

  if (report.cargo && report.cargo.available === false) {
    lines.push(
      `  WARNING (Cargo sidecar unavailable): ${report.cargo.reason || "perf-lab-cargo sidecar binary not found"}`,
    );
  }

  if (activeRuns.length > 0) {
    const summaryParts = activeRuns
      .toSorted((a, b) => b.count - a.count)
      .map((r) => `${r.id}:${r.count}`);
    lines.push(`  by tool: ${summaryParts.join(", ")}`);
  }

  if (report.hotspots.length > 0) {
    lines.push("", "Top Hotspot Files:");
    for (const h of report.hotspots.slice(0, 5)) {
      lines.push(
        `  - ${h.file} (${h.count} findings, max=${h.maxSeverity.toUpperCase()}, tools=[${h.tools.join(", ")}])`,
      );
    }
  }

  if (report.symbolic) {
    const s = report.symbolic;
    const trivialNote =
      s.targetsFilteredTrivial > 0 ? `, ${s.targetsFilteredTrivial} trivial skipped` : "";
    const workersNote = s.concurrency > 1 ? `, ${s.concurrency} workers` : "";
    lines.push(
      "",
      `Symbolic Profiling (${s.targetsProfiled}/${s.targetsCandidates ?? s.targetsDiscovered} candidates profiled${trivialNote}, ${s.targetsFailed} skipped/failed${workersNote}${s.aborted ? ", partial" : ""}, ${s.totalDurationMs}ms):`,
      `  superlinear=${s.superlinearCount} | serialWaterfalls=${s.serialWaterfallCount} | maxAlpha=${s.maxGlobalAlpha} | maxWall=${s.maxPredictedWallMs}ms (N=${s.largeN})`,
    );
    for (const r of (s.topRanked ?? []).slice(0, 5)) {
      lines.push(
        `  - [${r.riskTier.toUpperCase()}] ${r.relPath}:${r.line} (${r.exportName}) — α=${r.globalAlpha.toFixed(2)}, io=${r.ioPattern}, wall=${r.predictedTotalWallMs.toFixed(2)}ms`,
      );
    }
  }

  const shownCount = Math.min(limit, report.findings.length);
  if (shownCount === 0) return lines.join("\n");
  const truncNote =
    report.findings.length > shownCount
      ? ` of ${report.findings.length} (use --format json for all)`
      : "";
  lines.push("", `Top ${shownCount}${truncNote} Findings:`);
  for (const [i, f] of report.findings.slice(0, limit).entries()) {
    const fnSuffix = f.fn ? ` (${f.fn})` : "";
    const alsoSuffix = f.relatedRules?.length > 0 ? ` (+ ${f.relatedRules.join(", ")})` : "";
    const loc = f.line != null ? `${f.file}:${f.line}` : f.file;
    lines.push(
      `[${i + 1}] [${f.severity.toUpperCase()}] [${f.tool}/${f.rule}] ${loc}${fnSuffix}${alsoSuffix}`,
    );
    lines.push(`    Issue: ${f.message}`);
    if (f.codeLine) lines.push(`    Code:  ${f.codeLine}`);
    lines.push(`    Fix:   ${f.fix}`);
  }
  return lines.join("\n");
}
