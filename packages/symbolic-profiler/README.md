# `@perf-lab/symbolic-profiler`

Concolic execution and hybrid V8/Chromium frame-level symbolic profiler that reconstructs Chrome DevTools `.cpuprofile` artifacts at large input sizes (`N`) from small-`N` calibration runs.

## Architecture

`@perf-lab/symbolic-profiler` runs a five-stage pipeline:

1. **Zero-Hint Input & Shape Synthesis (`src/shape-synthesizer.mjs`)**
   Parses TypeScript parameter types (including imported workspace interfaces, `tsconfig.json` `@/*` path aliases, and union or intersection types) and probes the target with a recursive `Proxy`. Synthesizes valid seed inputs, branch-exploring variants, 3-level nested collections and object arrays, cycle-safe recursive types (`recursive-ref`), recursive external SDK client proxies (`WebApi`, `Octokit`, `PrismaClient`, and generic async SDKs), and a parametric input scaler.
2. **Selective Multi-File Slice Bundling & Source Mapping (`src/slice-bundler.mjs`)**
   Uses `esbuild` to tree-shake and bundle only the reachable slice of a workspace target (resolving `tsconfig.json` `paths` / `baseUrl`, `.mjs`/`.mts` CJS transpilation, and Web/Node globals such as `globalThis.crypto`, `__filename`, `__dirname`, and `import.meta.url`). Instruments only workspace files (skipping `node_modules`) with a SHA-256 content-hashed AST cache, and maps projected V8 frames back to original `.ts`/`.tsx` lines via VLQ Source Map v3 while filtering `node:internal/*` harness frames.
3. **Concolic Path Exploration & SMT-Lite Solving (`src/concolic.mjs`, `src/constraint-solver.mjs`, `src/io-boundary.mjs`)**
   Explores feasible branches (sync and `async`/`await`) using a pure-JS constraint solver covering numeric intervals, linear systems, conjunctive string domains, regex synthesis, AST def-use maps, and UNSAT pruning. Tracks deterministic symbolic `fetch`, `fs/promises`, and DB/D1/R2 I/O latencies to distinguish serial `await` waterfalls from `Promise.all` batches.
4. **Parametric Scaling & Adaptive Crossover (`src/scaling.mjs`)**
   Fits global and per-function power-law scaling exponents (`alpha`) across small `N` points (`[16, 32, 64]`), and computes `recommendLargeN` so superlinear bottlenecks cross over linear setup overhead when `--large-n auto` is used.
5. **Hybrid V8 / Chromium Frame-Level Projection & Directory Sweep (`src/v8-projector.mjs`, `src/profile-composer.mjs`, `src/react-harness.mjs`, `src/browser-bundle-profiler.mjs`, `src/directory-scanner.mjs`)**
   Captures a short real V8 CPU profile via `node:inspector` at `calN`, projects every V8 frame (user code, workspace helpers, React reconciler, and V8 builtins) to `largeN`, and emits a valid Chrome DevTools `.cpuprofile`. Supports weighted multi-path composition (`profileMultiPath`), browser-bundled React `.tsx` profiling (`profileReactComponent`, including 2-arg `useSyncExternalStore` SSR fallback), single-IIFE Node-vs-Chromium CDP validation (`profileBrowserRoute` + `compareProfiles`), and multi-export directory sweeps (`scanDirectory` / `--dir`) with round-robin balancing, bottleneck risk scoring, and per-target timeout isolation.

## CLI Usage

Run from the monorepo root with `pnpm symbolic-profile -- ...` or directly via `node packages/symbolic-profiler/src/cli.mjs`:

```bash
# Sweep a directory of JS/TS files and rank exported functions by bottleneck risk
pnpm symbolic-profile -- --dir path/to/src --max-targets 40 --timeout-ms 15000 --format markdown

# Sweep a filtered subset of files and write JSON summary to disk
pnpm symbolic-profile -- --dir path/to/src --include "services/,utils/" --exclude "fixtures/" --format text --json /tmp/sweep.json

# Auto-detect mode (function for .ts/.js, react for .tsx/.jsx), adaptive large N, Markdown report, and .cpuprofile output
pnpm symbolic-profile -- --file path/to/target.ts --export findMatches --large-n auto --format markdown --out /tmp/profile.cpuprofile

# Weighted multi-path composition (fast / typical / worst) as JSON
pnpm symbolic-profile -- --file path/to/target.ts --export findMatches --mode function --multi-path --format json

# React component profiling (.tsx)
pnpm symbolic-profile -- --file path/to/Component.tsx --export MyComponent --mode react --large-n auto

# Browser-identical IIFE route profiling with Chromium CDP comparison
pnpm symbolic-profile -- --file path/to/RoutePage.tsx --export RoutePage --mode browser-route --compare-chromium --large-n auto --format markdown
```

### Options

| Flag                                            | Description                                                                                              |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `--dir <path>`                                  | Sweep a directory of JS/TS/TSX/MJS files and rank exported functions by bottleneck risk                  |
| `--max-targets <n>`                             | Maximum exported functions to profile in `--dir` mode (default: `40`, round-robin balanced across files) |
| `--timeout-ms <ms>`                             | Per-target timeout in `--dir` mode (default: `15000`)                                                    |
| `--include <a,b>`                               | Comma-separated path or glob filters to include in `--dir` mode                                          |
| `--exclude <a,b>`                               | Comma-separated path or glob filters to exclude in `--dir` mode                                          |
| `--file <path>`                                 | Path to JS/TS/JSX/TSX source file (required when `--dir` is omitted)                                     |
| `--export <name>`                               | Exported function or React component name (required when `--dir` is omitted)                             |
| `--mode <auto\|function\|react\|browser-route>` | Execution mode (default: `auto`)                                                                         |
| `--large-n <number\|auto>`                      | Target `N` to project to, or `auto` for adaptive superlinear crossover                                   |
| `--multi-path`                                  | Compose a weighted multi-path `.cpuprofile` (`function` mode)                                            |
| `--compare-chromium`                            | Run Playwright Chromium CDP on the same IIFE bundle (`browser-route` mode)                               |
| `--format <text\|markdown\|json>`               | Output format on stdout (default: `text`)                                                                |
| `--out <file.cpuprofile>`                       | Write Chrome DevTools `.cpuprofile` JSON to disk                                                         |
| `--json <file>`                                 | Write structured summary JSON to disk                                                                    |
| `--seed <json>`                                 | Optional initial JSON seed input (auto-synthesized when omitted)                                         |
| `--small-ns <a,b,c>`                            | Calibration points (default: `16,32,64`)                                                                 |
| `--bundle` / `--no-bundle`                      | Force or disable multi-file `esbuild` slice bundling (default: `auto`)                                   |
| `--repo-root <dir>`                             | Override auto-detected monorepo root for workspace resolution                                            |
| `--external <a,b>`                              | Comma-separated module specifiers to keep external                                                       |

## Programmatic API

Main exports from `@perf-lab/symbolic-profiler` (`src/index.mjs`):

- **High-level profilers**: `profileTarget`, `profileMultiPath`, `profileReactComponent`, `profileBrowserRoute`
- **Directory sweep**: `scanDirectory`, `discoverSourceFiles`, `discoverExportedFunctions`, `computeBottleneckRiskScore`
- **Scaling & projection**: `fitPowerLaw`, `measureParametricScaling`, `measureParametricScalingAsync`, `recommendLargeN`, `captureRealV8Profile`, `projectV8Profile`, `extractProfileHotspots`, `validateCpuProfile`
- **Multi-path & browser comparison**: `composeProfiles`, `compareProfiles`, `createBrowserPool`, `captureChromiumProfile`, `bundleBrowserSlice`, `bundleReactSlice`
- **Concolic, solver & synthesis**: `concolicSearch`, `concolicSearchAsync`, `solvePathCondition`, `IntervalDomain`, `LinearConstraintSystem`, `StringDomain`, `autoSynthesizeForFunction`, `discoverShapeWithProxy`, `synthesizeConstructorArgs`
- **Bundling & I/O boundaries**: `bundleSlice`, `createSourceMapMapper`, `createIoBoundary`, `createFluentDbProxy`, `createLoggerProxy`, `createSymbolicClientProxy`, `getAstCacheStats`, `clearAstCache`
- **UI interactions, stateful sequences & store synthesis (`src/interaction-driver.mjs`)**: `profileStatefulSequence`, `estimateRetainedSize`, `profileReactInteractions`, `createHookRuntime`, `synthesizeStoreState`, `createSyntheticItems`
- **Real SQLite query plans & payload/cardinality models (`src/sqlite-plan-auditor.mjs`, `src/payload-and-cardinality.mjs`)**: `createSqlitePlanAuditor`, `createSqliteBackedDbProxy`, `classifyQueryPlan`, `recommendIndexesForQuery`, `loadMigrationsFromDir`, `extractDdlStatements`, `trackPayloadPressure`, `createByteWeightedIoModel`, `inferCardinalityPrior`, `computePriorWeightedRisk`
- **Blink CDP, CSS cost & network waterfall (`src/blink-css-profiler.mjs`)**: `captureBlinkMetrics`, `analyzeBlinkMetrics`, `normalizeCdpMetrics`, `analyzeCssCost`, `modelBundleNetworkWaterfall`, `compareNetworkProfiles`
- **Runtime extensions & V8 HeapProfiler (`src/runtime-extensions.mjs`, `src/heap-and-ic-profiler.mjs`)**: `createSymbolicStream`, `createGeneratorTraceCollector`, `instrumentGeneratorAware`, `createWorkerBoundaryStubs`, `estimateStructuredCloneBytes`, `createHeterogeneousArray`, `describeArrayPolymorphism`, `profileModuleColdStart`, `detectNativeAndWasmDeps`, `modelNativeScaling`, `captureV8HeapProfile`, `extractHeapProfileHotspots`, `projectHeapPressure`
- **Zod/format synthesis, factory routes & advanced solvers (`src/zod-and-format-synth.mjs`, `src/advanced-solver.mjs`)**: `synthesizeFromZodSchema`, `synthesizeFromZodAst`, `discoverFactoryRoutes`, `synthesizeFormattedPayload`, `crc32`, `extractInterproceduralConstraints`, `solveBitwiseConstraint`, `solveDateConstraint`, `solveFloatConvergence`, `synthesizeRelationalGraph`, `prioritizeBranches`, `createDeterministicSandbox`, `createMulberry32`

## All 20 Closed Blind Spots (`v0.8.0`)

| #   | Blind Spot                                                          | Solution & Key APIs                                                                                                                                                                                                                                                                      | Module                            |
| --- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| 1   | Post-mount UI interactions & stateful multi-call bugs               | `profileStatefulSequence` (`alpha_seq`, retained-state & listener leak detection) + `profileReactInteractions` (mount vs update cost, `useEffect -> setState` cascade detection)                                                                                                         | `src/interaction-driver.mjs`      |
| 2   | Real SQLite query-plan cost                                         | In-memory `node:sqlite` (`DatabaseSync(":memory:")`) migration loader + live `EXPLAIN QUERY PLAN` classifier (`COVERING_INDEX`, `INDEX_SEARCH`, `TEMP_B_TREE`, `SUBQUERY_SCAN`, `FULL_TABLE_SCAN`) & `CREATE INDEX` recommender (`createSqlitePlanAuditor`, `createSqliteBackedDbProxy`) | `src/sqlite-plan-auditor.mjs`     |
| 3   | Real Blink Layout/Style/Paint CDP metrics                           | `captureBlinkMetrics` & `analyzeBlinkMetrics` reading CDP `Performance.getMetrics` (`LayoutCount`, `LayoutDuration`, `RecalcStyleCount`, `Nodes`, `JSHeapUsedSize`, `TaskDuration`, `ScriptDuration`) to flag forced reflow storms, style-recalc storms & DOM bloat                      | `src/blink-css-profiler.mjs`      |
| 4   | Byte-size & memory-pressure scaling                                 | `trackPayloadPressure` & `createByteWeightedIoModel` modeling quadratic `Buffer.concat`, subprocess spawn cost, JSON serde, peak live buffer bytes & OOM risk                                                                                                                            | `src/payload-and-cardinality.mjs` |
| 5   | Domain cardinality priors                                           | `inferCardinalityPrior` (`events`/`rows`/`logs` -> 10k, `users`/`items` -> 1k, `plugins`/`tabs` -> 20, `themes`/`locales` -> 4) & `computePriorWeightedRisk`                                                                                                                             | `src/payload-and-cardinality.mjs` |
| 6   | Zod schema synthesis & factory-closure route discovery              | `synthesizeFromZodSchema` (live Zod v3 & v4), `synthesizeFromZodAst` (TS AST), and `discoverFactoryRoutes` (`app.*`, `router.*`, `server.tool`, `registerRoute`)                                                                                                                         | `src/zod-and-format-synth.mjs`    |
| 7   | Generators & `AsyncIterable` / `ReadableStream`                     | `createSymbolicStream` (sync/async/reader/`ReadableStream`) & `instrumentGeneratorAware` (`function*`, `async function*`, `yield`/`yield*`, `for await`)                                                                                                                                 | `src/runtime-extensions.mjs`      |
| 8   | Worker Threads / `child_process` / Web Worker boundary              | `createWorkerBoundaryStubs` & `estimateStructuredCloneBytes` tracking spawns, structured-clone bytes, `transferList` zero-copy & IPC wall time                                                                                                                                           | `src/runtime-extensions.mjs`      |
| 9   | V8 `HeapProfiler` allocation profiling                              | `captureV8HeapProfile`, `extractHeapProfileHotspots`, & `projectHeapPressure` via `node:inspector` `HeapProfiler.startSampling`/`stopSampling` (`allocAlpha` & GC risk)                                                                                                                  | `src/heap-and-ic-profiler.mjs`    |
| 10  | Heterogeneous union-element scaling (V8 megamorphism)               | `createHeterogeneousArray` & `describeArrayPolymorphism` cycling 4–6+ distinct shapes to expose polymorphic/megamorphic ICs                                                                                                                                                              | `src/runtime-extensions.mjs`      |
| 11  | Cold-start module evaluation profiling                              | `profileModuleColdStart` measuring V8 `vm.Script` parse/compile time, isolated top-level eval CPU, eager `new Intl.*`/RegExp inits & transitive module count                                                                                                                             | `src/runtime-extensions.mjs`      |
| 12  | Native N-API / WASM scaling model                                   | `detectNativeAndWasmDeps` & `modelNativeScaling` for `sharp`, `resvg`, `better-sqlite3`, `node-pty`, `tree-sitter`, and `.wasm`                                                                                                                                                          | `src/runtime-extensions.mjs`      |
| 13  | Inter-procedural constraint propagation                             | `extractInterproceduralConstraints` propagating callee branch constraints back to caller parameters across 1–3 call hops with local-alias resolution                                                                                                                                     | `src/advanced-solver.mjs`         |
| 14  | Format-gated binary / magic-byte & checksum generators              | `synthesizeFormattedPayload` & `crc32` generating spec-valid `png` (CRC32 + zlib IDAT), `jpeg`, `pdf` (byte-offset `xref`), `gzip`, `zip` (EOCD), and `sha256-matched`                                                                                                                   | `src/zod-and-format-synth.mjs`    |
| 15  | Bitwise, Date/clock, & floating-point convergence solver            | `solveBitwiseConstraint`, `solveDateConstraint`, and `solveFloatConvergence` with conjunction & UNSAT detection                                                                                                                                                                          | `src/advanced-solver.mjs`         |
| 16  | Relational multi-collection graph synthesis & budget prioritization | `synthesizeRelationalGraph` (valid foreign keys, `parentById`/`childrenByParent`, fanout) & `prioritizeBranches` (novelty + cost gradient)                                                                                                                                               | `src/advanced-solver.mjs`         |
| 17  | Deterministic environment & state-reset harness                     | `createDeterministicSandbox` & `createMulberry32` seeding `Math.random`, freezing `Date.now`/`performance.now`, snapshotting `process.env`, with `reset()`/`restore()`                                                                                                                   | `src/advanced-solver.mjs`         |
| 18  | Real network & bundle-loading waterfall model                       | `modelBundleNetworkWaterfall` & `compareNetworkProfiles` modeling transfer (gzip/brotli), V8 parse/compile (~1ms/15KB), dynamic-import RTT waterfall & LCP/INP across `desktop-fast`, `4g-mobile`, and `3g-slow`                                                                         | `src/blink-css-profiler.mjs`      |
| 19  | Hydrated store / query-cache state synthesis                        | `synthesizeStoreState` supporting `tanstack-query`, `zustand`, `redux`, and `xstate` in `empty`, `loading`, and `hydrated` modes                                                                                                                                                         | `src/interaction-driver.mjs`      |
| 20  | Real compiled CSS cost                                              | `analyzeCssCost` (`:has()`, deep selectors >= 4, `backdrop-filter: blur()`, layout-triggering transitions, complex universal `*`) + live `page.addStyleTag` injection in `captureBlinkMetrics`                                                                                           | `src/blink-css-profiler.mjs`      |

## Additional Hardening (`bb` Dogfooding Blind-Spot Fixes)

1. **Safe VM globals & unref'd timers (`src/instrument.mjs`)**: Sandbox exposes `global === globalThis`, `Event`, and `EventTarget`, and wraps/unrefs `setTimeout`, `setInterval`, `setImmediate`, and `queueMicrotask` so throwing callbacks never crash the host process.
2. **Synchronous fluent Drizzle DB & Logger proxies (`src/io-boundary.mjs`, `src/shape-synthesizer.mjs`)**: `createFluentDbProxy` and `createLoggerProxy` auto-bind to `DbConnection`/Drizzle/Logger parameters, supporting `.select().from().where().all()/.get()`, `.$client.prepare().bind()`, `.transaction(tx => ...)`, and `logger.child()` while recording symbolic DB I/O ops.
3. **Exported class-method discovery & instantiation (`src/directory-scanner.mjs`, `src/shape-synthesizer.mjs`, `src/index.mjs`)**: `discoverExportedFunctions` discovers public `export class` methods (`ClassName.method`), `synthesizeConstructorArgs` synthesizes constructor dependencies, and `profileTarget` instantiates and binds methods automatically.
4. **Vite asset/style stubbing & `.tsx` browser platform selection (`src/slice-bundler.mjs`, `src/directory-scanner.mjs`)**: `bundleSlice` stubs `?raw`/`?url`/`?inline` and CSS/SCSS/SVG/PNG/WOFF2/MD assets in `node` mode, and `scanDirectory` automatically selects `platform: "browser"` for `.tsx`/`.jsx` files.

## Dogfooding Highlights (Rounds 1–4)

Validated across 4 real repositories (`perf-lab`, `mcp-server-azure-devops`, `kinloom`, and `bb`), expanding `@perf-lab/symbolic-profiler` from 55 to 75 passing tests:

- **Multi-export directory sweep (`--dir`)**: Added `src/directory-scanner.mjs` with round-robin file balancing, bottleneck risk scoring (combining superlinear `alpha`, serial I/O waterfall depth, and projected wall time), and per-target error/timeout isolation.
- **External SDK auto-proxying**: Recursive async client proxies now synthesize `WebApi`, `Octokit`, `PrismaClient`, and union/intersection parameter types without manual mocks, handling 679-module async Azure DevOps SDK services.
- **Type synthesis & bundling hardening**: Added `tsconfig.json` `@/*` path alias resolution, 3-level nested collection and object-array synthesis, recursive type cycle termination (`recursive-ref`), `.mjs`/`.mts` CJS transpilation, Web/Node globals (`globalThis.crypto`, `__filename`, `__dirname`, `import.meta.url`), 2-arg `useSyncExternalStore` SSR fallback, and `node:internal/*` harness frame filtering.
- **Large-bundle Chromium validation & real wins**: Scaled to 676-module / 3.67 MB Chromium browser bundles (`top1Match=true`, `fileCosine=0.924`, `rolledUpCosine=0.9635`) and uncovered 7 code-verified performance optimizations across external repositories (including a superlinear `buildPlaceBands` hotspot at `alpha=1.476` / `475ms`).

## Rounds 1–9 Capabilities Summary

| Round | Milestone                                                                                                                             | Key Modules                                                                         |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 1     | Hybrid V8 frame-level `.cpuprofile` projection & validation                                                                           | `src/instrument.mjs`, `src/concolic.mjs`, `src/scaling.mjs`, `src/v8-projector.mjs` |
| 2     | Zero-hint TypeScript AST + recursive `Proxy` shape synthesis                                                                          | `src/shape-synthesizer.mjs`                                                         |
| 3     | Pure-JS SMT-lite constraint solver (intervals, linear systems, conjunctive strings, regexes, UNSAT pruning)                           | `src/constraint-solver.mjs`                                                         |
| 4     | Multi-file `esbuild` slice bundler, workspace resolution, VLQ Source Map v3 attribution                                               | `src/slice-bundler.mjs`                                                             |
| 5     | `async`/`await` + `Promise.all` critical-path and deterministic symbolic I/O boundaries                                               | `src/io-boundary.mjs`                                                               |
| 6     | Weighted multi-path `.cpuprofile` composition (`fast`/`typical`/`worst`)                                                              | `src/profile-composer.mjs`, `profileMultiPath`                                      |
| 7     | Browser-bundled React `.tsx` component harness with asset/CSS stubbing                                                                | `src/react-harness.mjs`                                                             |
| 8     | Single browser-identical IIFE route bundler + Playwright Chromium CDP validation & `compareProfiles`                                  | `src/browser-bundle-profiler.mjs`                                                   |
| 9     | Shared Chromium browser pool, SHA-256 AST instrumentation cache, selective workspace-only instrumentation, adaptive `recommendLargeN` | `src/browser-bundle-profiler.mjs`, `src/slice-bundler.mjs`, `src/scaling.mjs`       |

## License

MIT
