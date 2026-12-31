# @tiberriver256/perf-lab

[![CI](https://github.com/Tiberriver256/perf-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/Tiberriver256/perf-lab/actions/workflows/ci.yml)

A single-package CLI (`@tiberriver256/perf-lab`) bundling **29 performance profiling, context-switch, dataflow, SQL, React, V8 bytecode/deopt, commit-mined, and symbolic `.cpuprofile` reconstruction analyzers** for TypeScript and JavaScript codebases.

Each package targets a **disjoint class of performance bugs** — spanning core profiling, OS/network/process context-switch static analysis, dataflow & SQL schema auditing, deep React + `node_modules` analysis, and V8 Ignition bytecode + runtime IC/deopt mining.

---

## Packages

### 1. Core Profiling Suite (4 packages)

| Package                                                               | Technique                                                                                              | What It Finds                                                                                                                                                                                       |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@perf-lab/ast-path-profiler`](./packages/ast-path-profiler)         | Inter-procedural AST call-graph path enumeration                                                       | Multi-hop (0–4 hops) loops into SQLite/DB N+1 storms, serial `await` subprocess/fs waterfalls, sync I/O inside `.map()`, nested-loop CPU sinks                                                      |
| [`@perf-lab/perffuzz`](./packages/perffuzz)                           | Complexity-guided scaling fuzzer, mutation hill-climber & ReDoS scanner                                | Superlinear algorithmic blowups ($O(N^2)$, $O(N^2 \log N)$), worst-case inputs, and catastrophic backtracking regexes                                                                               |
| [`@perf-lab/async-causal-profiler`](./packages/async-causal-profiler) | Coz-style async critical-path & causal elasticity profiler                                             | Real-world latency bottlenecks with elasticity $E = \Delta T_{\text{total}} / \Delta T_{\text{span}}$, sync SQLite attribution, and counterfactual parallelization speedups                         |
| [`@perf-lab/symbolic-profiler`](./packages/symbolic-profiler)         | Concolic execution + hybrid V8/Chromium frame-level `.cpuprofile` projection (`pnpm symbolic-profile`) | Reconstructs large-`N` Chrome DevTools `.cpuprofile` hotspots with source-map attribution across TS functions, async I/O waterfalls, React `.tsx` components, and Chromium-validated browser routes |

### 2. Context-Switch Static Analyzers (8 packages)

| Package                                                                     | Boundary                            | CLI Script             | What It Flushes Out                                                                                                                                                       |
| --------------------------------------------------------------------------- | ----------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@perf-lab/async-waterfall-dag`](./packages/async-waterfall-dag)           | Process ↔ Disk / Net / Subproc      | `pnpm waterfall-scan`  | Sequential independent read-only `await` chains and parallelizable `for ... of { await ... }` loops                                                                       |
| [`@perf-lab/lock-scope-analyzer`](./packages/lock-scope-analyzer)           | Thread ↔ Thread / Disk / Net        | `pnpm lock-scan`       | Locks, mutexes, and SQLite `BEGIN IMMEDIATE` transactions held across network RPCs, subprocesses, sync FS, or nested locks                                                |
| [`@perf-lab/boundary-clone-sizer`](./packages/boundary-clone-sizer)         | Thread ↔ Thread / Process ↔ Process | `pnpm clone-scan`      | Double `JSON.stringify`+`JSON.parse` IPC roundtrips, base64-over-boundary bloat, hot-path `structuredClone`, `postMessage` missing `transferList`, `ipcRenderer.sendSync` |
| [`@perf-lab/abort-drop-graph`](./packages/abort-drop-graph)                 | Process ↔ Disk / Net / Subproc      | `pnpm abort-scan`      | Dropped `AbortSignal` before `fetch`, `spawn`/`runGit`, `readFile`, or RPC calls                                                                                          |
| [`@perf-lab/loopback-detour-detector`](./packages/loopback-detour-detector) | Process ↔ Network → Same Process    | `pnpm loopback-scan`   | N+1 loopback/SDK RPC loops and duplicate same-block RPCs                                                                                                                  |
| [`@perf-lab/polling-storm-graph`](./packages/polling-storm-graph)           | Process ↔ Disk / Net / Subproc      | `pnpm polling-scan`    | Unbounded `setInterval`, static `refetchInterval`, and un-debounced `fs.watch` callbacks                                                                                  |
| [`@perf-lab/event-loop-starvation`](./packages/event-loop-starvation)       | Thread ↔ Thread / Async             | `pnpm starvation-scan` | Uninterrupted sync stretches (`spawnSync`, sync FS/JSON in loops) and DOM layout thrashing                                                                                |
| [`@perf-lab/io-sizing-analyzer`](./packages/io-sizing-analyzer)             | Process ↔ Disk / Process ↔ Process  | `pnpm io-sizing-scan`  | Quadratic `Buffer.concat` in `socket.on("data")`, unbounded `readFile`/`response.text()` followed by `.slice()`, unbatched SQLite write loops                             |

### 3. React & `node_modules` Static Analyzers (6 packages)

| Package                                                                 | CLI Script                 | What It Flushes Out                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@perf-lab/react-blast-radius`](./packages/react-blast-radius)         | `pnpm react-blast-scan`    | High-fan-out Contexts mixing high-frequency state with stable actions (compiler-proof), unmemoized providers capturing `props.*`, inline `useSyncExternalStore` subscribe churn, whole-state/allocating `useSelector`                                 |
| [`@perf-lab/react-bundle-leaks`](./packages/react-bundle-leaks)         | `pnpm react-bundle-scan`   | Walks ES module graphs deep into `node_modules` (reading `exports`, `sideEffects`, and disk byte sizes) to catch broken lazy boundaries, heavy non-core eager packages, and overlapping libraries                                                     |
| [`@perf-lab/react-effect-cascades`](./packages/react-effect-cascades)   | `pnpm react-effects-scan`  | Unstable non-primitive render variables in `useEffect` deps (100% precision), unconditional sync `setState`-in-effect double renders, and sync effect-to-effect cascades                                                                              |
| [`@perf-lab/react-reflow-analyzer`](./packages/react-reflow-analyzer)   | `pnpm react-reflow-scan`   | Straight-line DOM write → layout-read forced synchronous reflows, global `window`/`document` `passive: false` `wheel`/`touchmove` listeners, and layout-triggering CSS transitions                                                                    |
| [`@perf-lab/react-render-amplifier`](./packages/react-render-amplifier) | `pnpm react-render-scan`   | Sync `sessionStorage`/`localStorage.getItem()`, `JSON.stringify`/`parse`, $O(N \cdot M)$ `.find()`/`.indexOf()`, and `new RegExp` inside JSX `.map()` / render bodies (0–1 hop helpers), plus React Compiler-aware `React.memo` prop-identity defeats |
| [`@perf-lab/tanstack-query-auditor`](./packages/tanstack-query-auditor) | `pnpm tanstack-query-scan` | Auto-gated on `node_modules/@tanstack/query-core`: resolves `QueryClient` defaults + policy spreads to catch inverted `refetchOnWindowFocus: true`, `refetchOnMount: "always"`, `staleTime: 0` overrides, and inline `useQueries` `combine` closures  |
| [`@perf-lab/ui-mount-and-motion`](./packages/ui-mount-and-motion)       | `pnpm ui-mount-scan`       | Eagerly mounted `.map()` inside closed `<details>`, statically imported gated modals/drawers, layout-thrashing CSS/Tailwind transitions, and un-debounced scroll-bound `history.replaceState` / `setSearchParams`                                     |

### 4. Dataflow, Resource & SQL Static Analyzers (7 packages)

| Package                                                                   | CLI Script                  | What It Flushes Out                                                                                                                                                                                   |
| ------------------------------------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@perf-lab/over-materialization`](./packages/over-materialization)       | `pnpm over-mat-scan`        | Compute-before-filter (`.map().filter()`), `.map().slice()` / `.map().find()`, and expensive work computed before a dedup/cache early-return guard                                                    |
| [`@perf-lab/redundant-clone`](./packages/redundant-clone)                 | `pnpm redundant-clone-scan` | `structuredClone` / JSON-roundtrip on freshly parsed/owned objects, never-mutated clones, and unconditional clones that only mutate inside a conditional branch (COW candidates)                      |
| [`@perf-lab/stream-lifecycle`](./packages/stream-lifecycle)               | `pnpm stream-scan`          | `bucket.get()` used only for metadata (should be `.head()`), uncancelled `fetch()` bodies on early returns, unbounded error `res.text()`, and full `fs.readFile` immediately sliced to a header       |
| [`@perf-lab/loop-hoist-analyzer`](./packages/loop-hoist-analyzer)         | `pnpm loop-hoist-scan`      | Loop-invariant call motion (LICM), in-loop `new TextEncoder`/`Intl.*Format`/`RegExp` allocations, and eager top-level `Intl.*Format` only used on cold error paths                                    |
| [`@perf-lab/quadratic-scan-detector`](./packages/quadratic-scan-detector) | `pnpm quadratic-scan`       | Hidden $O(N^2)$ `.includes`/`.indexOf`/`.find`/`.some` inside loops, $O(N^2 \log N)$ linear scans inside `.sort()` comparators, and `localStorage`/`sessionStorage.getItem` in loops                  |
| [`@perf-lab/sql-schema-auditor`](./packages/sql-schema-auditor)           | `pnpm sql-scan`             | Schema-aware SQLite/D1 auditor: `json_each(col)` full scans, unindexed `WHERE` columns, leading-wildcard `LIKE '%...'`, unbatched sequential DDL/DML writes, and repeated `SELECT`s on the same table |
| [`@perf-lab/subprocess-redundancy`](./packages/subprocess-redundancy)     | `pnpm subprocess-scan`      | Metadata subprocess spawns (`git ls-files`/`rev-parse`/`wc`/`stat`) on hot paths and duplicate `sharp(p)` / `fs.stat(p)` / `fs.readFile(p)` calls on the same path                                    |

### 5. V8 Engine Analyzers — Ignition Bytecode & Runtime IC/Deopt Mining (2 packages)

| Package                                                           | Mode                                                                    | CLI Script              | What It Flushes Out                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@perf-lab/v8-bytecode-scanner`](./packages/v8-bytecode-scanner) | **Zero-execution static** (`vm.Script` + `--no-lazy --print-bytecode`)  | `pnpm v8-bytecode-scan` | Compiles JS/TS/TSX directly to V8 Ignition bytecode without running target code; detects `CreateRegExpLiteral`, `CreateClosure`+`CreateBlockContext`, `CallRuntime`, `eval`/`with`, and dense literal allocations inside real `JumpLoop` back-edges |
| [`@perf-lab/v8-deopt-miner`](./packages/v8-deopt-miner)           | **Test-suite-driven VM** (`--trace-deopt` + `--log-ic` + `--log-deopt`) | `pnpm v8-deopt-mine`    | Runs any repo's existing test suite or benchmark under V8 IC/deopt logging and ranks `MEGAMORPHIC`/`GENERIC` IC sites, `wrong map`/`not a Smi` deopt loops, and `KeyedLoadIC` elements-kind downgrades with `file:line` attribution                 |

### 6. .NET / C# Sidecar — Zero-Bloat Roslyn AST, IL Bytecode & Scaling Profiler

To keep the `@tiberriver256/perf-lab` npm package lean for TypeScript/JavaScript users, .NET/C# analysis lives in an optional sidecar under [`sidecars/dotnet/PerfLab.DotNet`](./sidecars/dotnet/PerfLab.DotNet) (excluded from the npm tarball) invoked on demand by the thin bridge in [`packages/cli/src/dotnet-bridge.mjs`](./packages/cli/src/dotnet-bridge.mjs) whenever `.sln`/`.slnx`/`.csproj`/`.cs` files are detected.

| Analyzer          | Technique                                                                           | What It Flushes Out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dotnet-roslyn`   | **Zero-build Roslyn `CSharpSyntaxTree`** (73 rules + 18 semantic `PLAB*` IDE rules) | EF Core N+1 queries, `SaveChangesAsync` in loops, `.ToListAsync().Count/Any`; Dapper `Query().SingleOrDefault()`; `JsonDocument` buffer leaks; `ReadAsStringAsync()`→`Deserialize`; `Thread.Sleep` in `async`; `RegexOptions.Compiled` per call; `new CultureInfo()` allocs; `Activator.CreateInstance` in loops; Blazor JSInterop/`StateHasChanged`/`OnAfterRender`/`IJSObjectReference` traps; WPF unfrozen `Freezable` & `ObservableCollection` loops; `SemaphoreSlim` missing `finally`; `string.Join(seq.ToArray())`; `.OrderBy().First()`; `seq = seq.Concat(...)` in loops; `Encoding.GetBytes`/`Regex`/`List.Contains`/`StringBuilder` in loops; `new JsonSerializerOptions()` per call; `ArrayPool` leaks |
| `dotnet-il`       | **Zero-exec `System.Reflection.Metadata` + `PEReader`** (9 rules, Portable PDB)     | Real ECMA-335 IL loop back-edges containing `box` value-type/enumerator/`Enum.HasFlag` boxing, `<>c__DisplayClass` closures, per-iteration delegate allocations, self-accumulating `String::Concat`, `String::Format` in loops, hidden `params` `newarr` allocations, and `Enumerable.*` loop calls                                                                                                                                                                                                                                                                                                                                                                                                                |
| `dotnet-symbolic` | **Compiled reflection + `GC.GetAllocatedBytesForCurrentThread()`** (2 rules)        | Measures both wall-clock CPU scaling ($\alpha_{\text{cpu}}$) and exact managed heap allocation scaling ($\alpha_{\text{alloc}}$) across scaled inputs to catch $O(N^2)$ CPU and GC churn                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

---

## Quick Start (Single-Package CLI)

```bash
# Run directly with npx (no install required)
npx @tiberriver256/perf-lab /path/to/your-repo

# Or install globally
npm install -g @tiberriver256/perf-lab
perf-lab /path/to/your-repo

# Fast static + V8 bytecode scan (skip symbolic profiling)
perf-lab /path/to/your-repo --fast

# Scan a .NET/C# repository (auto-detected, or explicitly scoped)
perf-lab /path/to/dotnet-repo --dotnet-only
perf-lab /path/to/dotnet-repo --dotnet-only --dotnet-assembly path/to/App.dll --dotnet-symbolic

# Generate a GitHub-ready Markdown audit report
perf-lab /path/to/your-repo --format markdown --out perf-report.md

# Export SARIF 2.1.0 for GitHub Code Scanning
perf-lab /path/to/your-repo --format sarif --out perf-lab.sarif

# CI gating with baselines (only fail on NEW high/critical findings)
perf-lab /path/to/your-repo --write-baseline .perf-lab-baseline.json
perf-lab /path/to/your-repo --baseline .perf-lab-baseline.json --fail-on high

# Run only React or only context-switch analyzers
perf-lab /path/to/your-repo --react-only
perf-lab /path/to/your-repo --context-only
```

For local development in this repo:

```bash
pnpm install
pnpm test
pnpm scan -- /path/to/your-repo
```

Or run any individual analyzer directly:

```bash
pnpm react-blast-scan   -- --root /path/to/repo --include src
pnpm react-bundle-scan  -- --root /path/to/repo --entry src/main.tsx
pnpm react-effects-scan -- --root /path/to/repo --include src
pnpm react-reflow-scan  -- --root /path/to/repo --include src
pnpm react-render-scan  -- --root /path/to/repo --include src
# Run V8 IC & deopt miner against any repo's existing test suite
pnpm v8-deopt-mine -- --root /path/to/repo -- node --test test/*.test.mjs
# Reconstruct a projected Chrome DevTools .cpuprofile for a TS function or React route
pnpm symbolic-profile -- --file /path/to/file.ts --export targetFn --large-n auto --format markdown --out /tmp/target.cpuprofile
# Sweep a directory of JS/TS files and rank exported functions by bottleneck risk
pnpm symbolic-profile -- --dir /path/to/src --max-targets 40 --format markdown
```

## License

MIT
