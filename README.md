# @tiberriver256/perf-lab

[![CI](https://github.com/Tiberriver256/perf-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/Tiberriver256/perf-lab/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@tiberriver256/perf-lab.svg)](https://www.npmjs.com/package/@tiberriver256/perf-lab)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**Polyglot performance engineering CLI for TypeScript, JavaScript, .NET/C#, Python, and Rust codebases.**

`@tiberriver256/perf-lab` unifies **38 specialized performance analyzers** behind a single zero-config CLI — combining static AST/dataflow analysis, **176 commit-mined TS/JS rules**, **V8 Ignition bytecode & runtime IC/deopt mining**, **concolic `.cpuprofile` scaling projection**, plus **on-demand zero-npm-bloat native sidecars** for **.NET/C#** (**200 Roslyn AST / ECMA-335 IL / GC-scaling rules** + **100 IDE rules `PLAB001`–`PLAB100`**), **Python** (**197 AST / CPython bytecode / `tracemalloc` rules**), and **Rust** (**68 Tree-sitter AST + Z3 SMT symbolic rules**).

```bash
# Zero-config scan on any TS/JS, .NET/C#, Python, Rust, or polyglot repository
npx @tiberriver256/perf-lab /path/to/your-repo
```

> **Zero npm bloat, zero manual builds:** The npm package ships only the lean TS/JS engine. When you scan a `.NET/C#`, `Python`, or `Rust` repository, `perf-lab` automatically downloads the matching stripped per-platform native binary (Linux x64/arm64, macOS arm64/x64, Windows x64 — e.g. a ~4.8 MiB NativeAOT `.NET` binary requiring no .NET SDK, and a standalone `perf-lab-rust` binary requiring no Python/pip) from **GitHub Releases**, verifies its SHA-256 checksum, and caches it locally. Pass `--no-download` / `PERF_LAB_OFFLINE=1` for air-gapped CI.

---

## Why `perf-lab`?

Most linters catch syntax nits; most profilers only show what happened on one tiny local test input. `perf-lab` bridges both worlds:

- **Disjoint, high-signal analyzers:** Every package targets a distinct failure mode — context-switch waterfalls, React render/effect storms, SQL/ORM N+1s, V8 hidden-class/bytecode traps, ECMA-335 IL boxing, CPython bytecode loop traps, Z3-proven Rust hot-path bugs, and superlinear $O(N^2)$ scaling.
- **Hardened for high precision on real-world repositories:** Tuned and regression-tested across **32 open-source TS/JS repos** (React, Next.js, VS Code, Angular, Svelte 5, Solid, MUI, Vite, Rollup, Webpack, Prettier, Undici, Hono, Fastify, Drizzle, Kysely, Prisma, tRPC, Excalidraw, tldraw, Grafana, Directus, Cal.com, Backstage, TanStack Table), **210+ .NET repos** (EF Core, ASP.NET Core, .NET Runtime, Roslyn, Dapper, Npgsql, Orleans, Avalonia, Jellyfin, OrchardCore), **40 flagship Python repos** (Django, SQLAlchemy, Mypy, Pandas, NumPy, PyTorch, Polars, FastAPI), and major Rust codebases (`openai/codex`, `fframes`).
- **Polyglot without npm bloat:** TS/JS users download zero extra bytes; `.NET`, `Python`, and `Rust` sidecars are fetched on demand from GitHub Releases and cached per version in `~/.cache/perf-lab/sidecars/` (or `~/Library/Caches` / `%LOCALAPPDATA%`).
- **CI-native outputs:** Human-readable terminal reports, GitHub-ready Markdown, JSON, **SARIF 2.1.0** for GitHub Code Scanning, and fingerprint **baselines** (`--write-baseline` / `--baseline` / `--fail-on`).

---

## Architecture

```mermaid
flowchart LR
    CLI["perf-lab CLI<br/>(auto-detects TS/JS, .NET, Python & Rust)"]

    subgraph TS["TypeScript / JavaScript Engine (27 analyzers, bundled)"]
        CTX["Context-Switch & Dataflow<br/>(17 analyzers)"]
        RCT["React & node_modules<br/>(7 analyzers)"]
        CMA["Commit-Mined Auditor<br/>(176 high-precision rules)"]
        V8["V8 Bytecode & Deopt<br/>(Ignition + IC/Deopt)"]
        SYM["Symbolic Profiler<br/>(Concolic + V8 .cpuprofile)"]
    end

    subgraph SIDECARS["On-Demand Sidecars (auto-downloaded from GitHub Releases)"]
        NET[".NET / C# NativeAOT<br/>(200 Roslyn · IL · Symbolic rules)"]
        PY["Python Pure-Stdlib<br/>(197 AST · Bytecode · Symbolic rules)"]
        RS["Rust Standalone + Z3<br/>(68 Tree-sitter AST · Z3 SMT rules)"]
    end

    OUT["Reports & CI Gates<br/>Text · Markdown · JSON · SARIF 2.1.0 · Baselines"]

    CLI --> TS
    CLI --> SIDECARS
    TS --> OUT
    SIDECARS --> OUT
```

---

## Quick Start

```bash
# Auto-detect and scan any TS/JS, .NET/C#, Python, Rust, or polyglot repository
npx @tiberriver256/perf-lab /path/to/repo

# Focus on a single language or analyzer group
npx @tiberriver256/perf-lab /path/to/repo --only react
npx @tiberriver256/perf-lab /path/to/repo --only dotnet
npx @tiberriver256/perf-lab /path/to/repo --only python
npx @tiberriver256/perf-lab /path/to/repo --only rust

# List all 38 registered analyzers
npx @tiberriver256/perf-lab --list
```

### CI Gating, Baselines & SARIF

```bash
# 1. Snapshot existing findings once
npx @tiberriver256/perf-lab . --write-baseline .perf-lab-baseline.json

# 2. Fail CI only on NEW high/critical regressions
npx @tiberriver256/perf-lab . --baseline .perf-lab-baseline.json --fail-on high

# 3. Export SARIF 2.1.0 for GitHub Code Scanning
npx @tiberriver256/perf-lab . --format sarif --out perf-lab.sarif

# 4. Generate a GitHub-ready Markdown audit report
npx @tiberriver256/perf-lab . --format markdown --out perf-report.md
```

> **Air-gapped / custom binary overrides:** Pass `--no-download` (or `PERF_LAB_OFFLINE=1`) to disable automatic sidecar downloads, or override paths explicitly with `PERF_LAB_DOTNET_BIN`, `PERF_LAB_PYTHON_BIN`, `PERF_LAB_RUST_BIN`, `PERF_LAB_CARGO_BIN`, or `PERF_LAB_RELEASE_BASE_URL`.

---

## Documentation

| Guide                                                                      | Contents                                                                                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| **[CLI Reference](./docs/cli-reference.md)**                               | Every CLI flag, all 38 analyzer IDs, exit codes, baselines, GitHub Actions SARIF workflow, and per-package scripts  |
| **[.NET / C# Guide](./docs/dotnet.md)**                                    | NativeAOT sidecar architecture, all 200 Roslyn/IL/Symbolic rules, and Roslyn IDE Analyzer (`PLAB001`–`PLAB100`)     |
| **[Python Guide](./docs/python.md)**                                       | Zero-dependency Python sidecar, all 197 AST/Bytecode/Symbolic rules, and CPython 3.12 empirical benchmarks          |
| **[Rust Guide](./docs/rust.md)**                                           | Standalone Tree-sitter AST + Z3 SMT Rust sidecar, all 68 rules, and escalating benchmark audit notes                |
| **[Cargo Guide](./docs/cargo.md)**                                         | Optional Cargo build-profiling sidecar (`cargo-build`, `cargo-deps`, `cargo-ci-cache`)                              |
| **[Symbolic & V8 Guide](./docs/symbolic-and-v8.md)**                       | Concolic `.cpuprofile` projection, Flow/CJS/ESM/React hardening, V8 Ignition bytecode scanning, and deopt mining    |
| **[Flywheel Skill](./skills/perf-lab-ecosystem-flywheel/SKILL.md)**        | The 4-round ecosystem hardening & commit-mining methodology across TS/JS, .NET, Python, and Rust                    |
| **[Race Your Ghost Skill](./skills/race-your-ghost-perf-ladder/SKILL.md)** | Multi-round escalating performance audit ladder: re-run the full codebase beating each prior round's measured ghost |

---

## Analyzer Suite (38 Registered Analyzers)

### 1. Core Profiling & Commit-Mined Suite (5 packages)

| Analyzer / Package                                                    | Technique                                                                                              | What It Finds                                                                                                                                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@perf-lab/commit-mined-auditor`](./packages/commit-mined-auditor)   | **176 high-precision AST rules** mined from merged perf/leak PRs across 32 flagship waves              | Listener/timer/AbortSignal/Map/DB-pool leaks, $O(N^2)$ loops & spreads, ReDoS/Irregexp bombs, per-request allocs, React/Svelte/Angular/Solid/Prisma/Sequelize/Knex/Drizzle/Kysely anti-patterns |
| [`@perf-lab/symbolic-profiler`](./packages/symbolic-profiler)         | Concolic execution + hybrid V8/Chromium frame-level `.cpuprofile` projection (`pnpm symbolic-profile`) | Reconstructs large-`N` Chrome DevTools `.cpuprofile` hotspots with source-map attribution across ESM, CommonJS, Flow JS, TS, async I/O waterfalls, React `.tsx`, and frozen object namespaces   |
| [`@perf-lab/ast-path-profiler`](./packages/ast-path-profiler)         | Inter-procedural AST call-graph path enumeration                                                       | Multi-hop (0–4 hops) loops into SQLite/DB N+1 storms, serial `await` subprocess/fs waterfalls, sync I/O inside `.map()`, nested-loop CPU sinks                                                  |
| [`@perf-lab/perffuzz`](./packages/perffuzz)                           | Complexity-guided scaling fuzzer, mutation hill-climber & ReDoS scanner                                | Superlinear algorithmic blowups ($O(N^2)$, $O(N^2 \log N)$), worst-case inputs, and catastrophic backtracking regexes                                                                           |
| [`@perf-lab/async-causal-profiler`](./packages/async-causal-profiler) | Coz-style async critical-path & causal elasticity profiler                                             | Real-world latency bottlenecks with elasticity $E = \Delta T_{\text{total}} / \Delta T_{\text{span}}$, sync SQLite attribution, and counterfactual parallelization speedups                     |

### 2. Context-Switch Static Analyzers (8 packages)

| Package                                                                     | Boundary                            | CLI Script             | What It Flushes Out                                                                                                                                                       |
| --------------------------------------------------------------------------- | ----------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@perf-lab/async-waterfall-dag`](./packages/async-waterfall-dag)           | Process ↔ Disk / Net / Subproc      | `pnpm waterfall-scan`  | Sequential independent read-only `await` chains and parallelizable `for ... of { await ... }` loops                                                                       |
| [`@perf-lab/lock-scope-analyzer`](./packages/lock-scope-analyzer)           | Thread ↔ Thread / Disk / Net        | `pnpm lock-scan`       | Locks, mutexes, and SQLite `BEGIN IMMEDIATE` transactions held across network RPCs, subprocesses, sync FS, or nested locks                                                |
| [`@perf-lab/boundary-clone-sizer`](./packages/boundary-clone-sizer)         | Thread ↔ Thread / Process ↔ Process | `pnpm clone-scan`      | Double `JSON.stringify`+`JSON.parse` IPC roundtrips, base64-over-boundary bloat, hot-path `structuredClone`, `postMessage` missing `transferList`, `ipcRenderer.sendSync` |
| [`@perf-lab/abort-drop-graph`](./packages/abort-drop-graph)                 | Process ↔ Disk / Net / Subproc      | `pnpm abort-scan`      | Dropped `AbortSignal` before `fetch`, `spawn`/`runGit`, `readFile`, or RPC calls                                                                                          |
| [`@perf-lab/loopback-detour-detector`](./packages/loopback-detour-detector) | Process ↔ Network → Same Process    | `pnpm loopback-scan`   | N+1 loopback/SDK RPC loops and duplicate same-block RPCs                                                                                                                  |
| [`@perf-lab/polling-storm-graph`](./packages/polling-storm-graph)           | Process ↔ Disk / Net / Subproc      | `pnpm polling-scan`    | Unbounded `setInterval`, static `refetchInterval`, and un-debounced `fs.watch` callbacks                                                                                  |
| [`@perf-lab/event-loop-starvation`](./packages/event-loop-starvation)       | Thread ↔ Thread / Async             | `pnpm starvation-scan` | Uninterrupted sync stretches (`spawnSync`, sync FS/JSON in loops) and interleaved DOM read/write layout thrashing                                                         |
| [`@perf-lab/io-sizing-analyzer`](./packages/io-sizing-analyzer)             | Process ↔ Disk / Process ↔ Process  | `pnpm io-sizing-scan`  | Quadratic `Buffer.concat` in `socket.on("data")`, unbounded `readFile`/`response.text()` followed by `.slice()`, unbatched SQLite write loops                             |

### 3. React & `node_modules` Static Analyzers (7 packages)

| Package                                                                 | CLI Script                 | What It Flushes Out                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@perf-lab/react-blast-radius`](./packages/react-blast-radius)         | `pnpm react-blast-scan`    | High-fan-out Contexts mixing high-frequency state with stable actions (compiler-proof), unmemoized providers capturing `props.*`, inline `useSyncExternalStore` subscribe churn, whole-state/allocating `useSelector`                                 |
| [`@perf-lab/react-bundle-leaks`](./packages/react-bundle-leaks)         | `pnpm react-bundle-scan`   | Walks ES module graphs deep into `node_modules` (reading `exports`, `sideEffects`, and disk byte sizes) to catch broken lazy boundaries, heavy non-core eager packages, and overlapping libraries                                                     |
| [`@perf-lab/react-effect-cascades`](./packages/react-effect-cascades)   | `pnpm react-effects-scan`  | Unstable non-primitive render variables in `useEffect` deps, unconditional sync `setState`-in-effect double renders, and sync effect-to-effect cascades                                                                                               |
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

### 5. V8 Engine Analyzers (2 packages)

| Package                                                           | Mode                                                                    | CLI Script              | What It Flushes Out                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@perf-lab/v8-bytecode-scanner`](./packages/v8-bytecode-scanner) | **Zero-execution static** (`vm.Script` + `--no-lazy --print-bytecode`)  | `pnpm v8-bytecode-scan` | Compiles JS/TS/TSX directly to V8 Ignition bytecode without running target code; detects `CreateRegExpLiteral`, `CreateClosure`+`CreateBlockContext`, `CallRuntime`, `eval`/`with`, and dense literal allocations inside real `JumpLoop` back-edges |
| [`@perf-lab/v8-deopt-miner`](./packages/v8-deopt-miner)           | **Test-suite-driven VM** (`--trace-deopt` + `--log-ic` + `--log-deopt`) | `pnpm v8-deopt-mine`    | Runs any repo's existing test suite or benchmark under V8 IC/deopt logging and ranks `MEGAMORPHIC`/`GENERIC` IC sites, `wrong map`/`not a Smi` deopt loops, and `KeyedLoadIC` elements-kind downgrades with `file:line` attribution                 |

### 6. .NET / C# Sidecar & Roslyn IDE Analyzer (200 CLI Rules + 100 Semantic IDE Rules)

To keep `@tiberriver256/perf-lab` lean on npm, .NET/C# analysis lives in [`sidecars/dotnet/`](./sidecars/dotnet) and is invoked automatically by [`packages/cli/src/dotnet-bridge.mjs`](./packages/cli/src/dotnet-bridge.mjs) whenever a `.NET` project is detected. Hardened across **210+ .NET repositories**.

| Component                 | Engine                                                                           | Coverage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dotnet-roslyn`           | **Zero-build Roslyn `CSharpSyntaxTree`** (**174 rules**, parallel across cores)  | Core allocations/async/LINQ (15), deep concurrency/strings/disposables (19), EF Core/DI/UI ecosystem (15), Blazor/WPF/MAUI (8), .NET Core/graphics/infra (8), Dapper/EF Core/STJ enterprise (8), WinForms/GDI+/IO (8), component libraries & `Expression.Compile`/`.AsQueryable` (8), crypto/GC/async/threading (8), quadratic LINQ & preallocation (8), logging/EF batching/IO handles (8), runtime/Span/sync primitives (8), XmlSerializer leaks/Dict iteration/SIMD strings (8), streaming I/O & LINQ materialization (8), quadratic shifts/WPF MultiSelect/`Regex.Matches` (8), MVVM commands/Directory streaming/StringBuilder & MemoryStream (8), Dictionary `TryAdd`/HttpClient streaming/stream flush (8), Blazor `DotNetObjectReference`/`ValueTask.AsTask`/writers/streams & LINQ milestone pack (13) |
| `dotnet-il`               | **Zero-exec `System.Reflection.Metadata` + `PEReader`** (**24 rules**, PDB maps) | Real ECMA-335 IL CFG natural-loop back-edges + `IAsyncStateMachine.MoveNext` + non-cached `XmlSerializer` leak signatures: `box` value-type/enumerator/`Enum.HasFlag`, `<>c__DisplayClass` closures, delegate allocs, `newobj Regex`/`MemoryStream`/`StringBuilder`/`CancellationTokenSource`/`List`/`Dictionary`/`HashSet`/`CultureInfo`/`Encoding`/`JsonSerializerOptions`/`XmlSerializer`, `Stopwatch::StartNew`, `ValueTask::AsTask`, `AsyncTaskMethodBuilder::Start`, blocking `Task::Wait`/`get_Result`/`Thread::Sleep`/`Stream::CopyTo` in async, reflection, `params` `newarr`, LINQ, `String::Split`/`Concat`/`Format`/`Replace(string, ...)`                                                                                                                                                          |
| `dotnet-symbolic`         | **Compiled reflection + `GC.GetAllocatedBytesForCurrentThread()`** (**2 rules**) | Measures wall-clock CPU scaling ($\alpha_{\text{cpu}} \ge 1.75$) and exact managed heap allocation scaling ($\alpha_{\text{alloc}} \ge 1.75$) across scaled inputs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `PerfLab.DotNet.Analyzer` | **Roslyn `DiagnosticAnalyzer`** (**100 semantic rules**, `PLAB001`–`PLAB100`)    | Real-time IDE squiggles in Visual Studio, Rider, VS Code, and `dotnet build` with zero runtime overhead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

Full .NET setup, rule catalog, and IDE analyzer instructions live in **[docs/dotnet.md](./docs/dotnet.md)**.

### 7. Python Sidecar (197 CLI Rules — Zero `pip` Dependencies, Zero npm Bloat)

Python analysis lives in [`sidecars/python/`](./sidecars/python) (`perf_lab_python`, pure Python 3.10+ stdlib) and is invoked automatically by [`packages/cli/src/python-bridge.mjs`](./packages/cli/src/python-bridge.mjs) whenever Python markers (`pyproject.toml`, `setup.py`, `requirements.txt`, `*.py`) are detected — adding **0 bytes** to the npm download. Hardened and empirically benchmarked on CPython 3.12 across **18 flywheel waves / 40 flagship Python repositories** plus a **5-round escalating audit** yielding **200/200 zero-duplicate, live-measured hot-path findings** across `django/django`, `sqlalchemy/sqlalchemy`, `python/mypy`, and `pandas-dev/pandas`.

| Component         | Engine                                                                  | Coverage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `python-ast`      | **Parallel `ast` + scope/type/loop/async tracker** (**165 rules**)      | CLI startup import bloat, core allocations/$O(N^2)$ shifts/scans/star-unpacks/tuple-concats/BFS visited bugs (`write-only seen`, `seen or set()`, branch-local `seen.union()` $O(K!)$, missing visited), ReDoS, AsyncIO/HTTP/I/O & lock stalls, Django/SQLAlchemy/Pydantic ORM/SQL & `__del__`/`__hash__` traps, Pandas/NumPy/PyTorch/Polars/SciPy vectorization (`any(mask & mask)`, `argsort()[0]`, `df.insert(0)`, `np.arange()[slice]`), `len("".join(...))`, `any([...] for ...)`, `in dir()`, `self.__class__()` cache-drop recursion, memory leaks, and `operator.itemgetter`            |
| `python-bytecode` | **Zero-exec CPython `compile()` + `dis` CFG dominators** (**30 rules**) | True basic-block CFG + iterative dominators (immune to CPython 3.11+/3.12+ out-of-line `except` `JUMP_BACKWARD`): `MAKE_FUNCTION`, `LOAD_BUILD_CLASS`, `IMPORT_NAME`, `re.*`, `eval`/`exec`, blocking calls in `CO_COROUTINE`, `BINARY_OP (+=)` strings/bytes/tuples, `LIST_EXTEND`, `deepcopy`, `.insert(0)`/`.pop(0)`/`del seq[0]`, `.remove()`/`.index()`/`.count()`, `setdefault`, `dir()`/`set()` before `CONTAINS_OP`, `argsort()[0/-1]`, `len("".join(...))`, `len(sorted/copy/take)`, `np.arange()[slice]`, `__hash__` `frozenset`/`sorted`, `DataFrame.iterrows`, and `BINARY_OP (\|)` |
| `python-symbolic` | **Isolated subprocess + `tracemalloc`** (**2 rules**)                   | Measures wall-clock CPU scaling ($\alpha_{\text{cpu}} \ge 1.75$) and exact heap allocation scaling ($\alpha_{\text{alloc}} \ge 1.75$) across scaled inputs                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Full Python setup, CPython 3.12 empirical benchmarks, and rule catalog live in **[docs/python.md](./docs/python.md)**.

### 8. Rust Sidecar (68 CLI Rules — Tree-sitter AST + Z3 SMT Symbolic Prover)

Rust analysis is auto-downloaded on demand from GitHub Releases as a stripped standalone binary (`perf-lab-rust-<os>-<arch>.tar.gz`, zero Python/pip/z3 setup required) via [`packages/cli/src/rust-bridge.mjs`](./packages/cli/src/rust-bridge.mjs) whenever `Cargo.toml` or `.rs` files are detected.

| Component       | Engine                                                    | Coverage                                                                                                                                                                                                                               |
| --------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rust-ast`      | **Parallel Tree-sitter Rust AST analyzer** (**60 rules**) | Rayon `par_for_each` allocs, $O(N^2)$ `Vec::remove(0)` / `retain` / fixpoint / linear scans, GPU `PollType::Wait` & staging buffer allocs, lock-held I/O, unbounded `static Mutex` leaks, `format!` / `char.to_string()` hot allocs    |
| `rust-symbolic` | **Z3 SMT formal solver** (**8 rules**)                    | Bounded-length stack-array proofs, cubic $O(N^3)$ loop-degree proofs, AB-BA static lock-order deadlock cycles, redundant FIR bounds checks, `rem_euclid` wrap-mod elimination, `FlatMap::size_hint` loss, conjunctive filter dominance |

Full Rust rule catalog and benchmark notes live in **[docs/rust.md](./docs/rust.md)**.

---

## Development

```bash
# Install dependencies
pnpm install

# Format, lint (oxlint), and strict TypeScript check
pnpm check

# Run full JS/TS test suite (serialized workspaces, 0 skips)
pnpm test

# Build & test the .NET sidecar and Roslyn IDE analyzer
dotnet test sidecars/dotnet/PerfLab.DotNet.slnx

# Test the Python and Rust sidecars
python3 -m unittest discover -s sidecars/python/tests -v
python3 -m unittest discover -s sidecars/rust/tests -v

# Package sidecar release archives locally (portable + stripped NativeAOT/standalone)
node scripts/package-sidecars.mjs --mode=all
```

### Trunk-Based Automated Releases

`perf-lab` ships directly from `main` via `semantic-release` and **npm Trusted Publishing (OIDC)** with Sigstore provenance (zero long-lived `NPM_TOKEN` secrets). Conventional commits (`feat:`, `fix:`, `perf:`) automatically publish the lean npm CLI and build + attach stripped per-platform sidecar archives (Linux x64/arm64, macOS arm64/x64, Windows x64) with SHA-256 checksums to the matching GitHub Release.

## License

MIT
