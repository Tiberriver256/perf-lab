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

| Flag | Description |
| --- | --- |
| `--dir <path>` | Sweep a directory of JS/TS/TSX/MJS files and rank exported functions by bottleneck risk |
| `--max-targets <n>` | Maximum exported functions to profile in `--dir` mode (default: `40`, round-robin balanced across files) |
| `--timeout-ms <ms>` | Per-target timeout in `--dir` mode (default: `15000`) |
| `--include <a,b>` | Comma-separated path or glob filters to include in `--dir` mode |
| `--exclude <a,b>` | Comma-separated path or glob filters to exclude in `--dir` mode |
| `--file <path>` | Path to JS/TS/JSX/TSX source file (required when `--dir` is omitted) |
| `--export <name>` | Exported function or React component name (required when `--dir` is omitted) |
| `--mode <auto\|function\|react\|browser-route>` | Execution mode (default: `auto`) |
| `--large-n <number\|auto>` | Target `N` to project to, or `auto` for adaptive superlinear crossover |
| `--multi-path` | Compose a weighted multi-path `.cpuprofile` (`function` mode) |
| `--compare-chromium` | Run Playwright Chromium CDP on the same IIFE bundle (`browser-route` mode) |
| `--format <text\|markdown\|json>` | Output format on stdout (default: `text`) |
| `--out <file.cpuprofile>` | Write Chrome DevTools `.cpuprofile` JSON to disk |
| `--json <file>` | Write structured summary JSON to disk |
| `--seed <json>` | Optional initial JSON seed input (auto-synthesized when omitted) |
| `--small-ns <a,b,c>` | Calibration points (default: `16,32,64`) |
| `--bundle` / `--no-bundle` | Force or disable multi-file `esbuild` slice bundling (default: `auto`) |
| `--repo-root <dir>` | Override auto-detected monorepo root for workspace resolution |
| `--external <a,b>` | Comma-separated module specifiers to keep external |

## Programmatic API

Main exports from `@perf-lab/symbolic-profiler` (`src/index.mjs`):

- **High-level profilers**: `profileTarget`, `profileMultiPath`, `profileReactComponent`, `profileBrowserRoute`
- **Directory sweep**: `scanDirectory`, `discoverSourceFiles`, `discoverExportedFunctions`, `computeBottleneckRiskScore`
- **Scaling & projection**: `fitPowerLaw`, `measureParametricScaling`, `measureParametricScalingAsync`, `recommendLargeN`, `captureRealV8Profile`, `projectV8Profile`, `extractProfileHotspots`, `validateCpuProfile`
- **Multi-path & browser comparison**: `composeProfiles`, `compareProfiles`, `createBrowserPool`, `captureChromiumProfile`, `bundleBrowserSlice`, `bundleReactSlice`
- **Concolic, solver & synthesis**: `concolicSearch`, `concolicSearchAsync`, `solvePathCondition`, `IntervalDomain`, `LinearConstraintSystem`, `StringDomain`, `autoSynthesizeForFunction`, `discoverShapeWithProxy`
- **Bundling & I/O boundaries**: `bundleSlice`, `createSourceMapMapper`, `createIoBoundary`, `createSymbolicClientProxy`, `getAstCacheStats`, `clearAstCache`

## Dogfooding Highlights (Rounds 1–4)

Validated across 4 real repositories (`perf-lab`, `mcp-server-azure-devops`, `kinloom`, and `bb`), expanding `@perf-lab/symbolic-profiler` from 55 to 75 passing tests:

- **Multi-export directory sweep (`--dir`)**: Added `src/directory-scanner.mjs` with round-robin file balancing, bottleneck risk scoring (combining superlinear `alpha`, serial I/O waterfall depth, and projected wall time), and per-target error/timeout isolation.
- **External SDK auto-proxying**: Recursive async client proxies now synthesize `WebApi`, `Octokit`, `PrismaClient`, and union/intersection parameter types without manual mocks, handling 679-module async Azure DevOps SDK services.
- **Type synthesis & bundling hardening**: Added `tsconfig.json` `@/*` path alias resolution, 3-level nested collection and object-array synthesis, recursive type cycle termination (`recursive-ref`), `.mjs`/`.mts` CJS transpilation, Web/Node globals (`globalThis.crypto`, `__filename`, `__dirname`, `import.meta.url`), 2-arg `useSyncExternalStore` SSR fallback, and `node:internal/*` harness frame filtering.
- **Large-bundle Chromium validation & real wins**: Scaled to 676-module / 3.67 MB Chromium browser bundles (`top1Match=true`, `fileCosine=0.924`, `rolledUpCosine=0.9635`) and uncovered 7 code-verified performance optimizations across external repositories (including a superlinear `buildPlaceBands` hotspot at `alpha=1.476` / `475ms`).

## Rounds 1–9 Capabilities Summary

| Round | Milestone | Key Modules |
| --- | --- | --- |
| 1 | Hybrid V8 frame-level `.cpuprofile` projection & validation | `src/instrument.mjs`, `src/concolic.mjs`, `src/scaling.mjs`, `src/v8-projector.mjs` |
| 2 | Zero-hint TypeScript AST + recursive `Proxy` shape synthesis | `src/shape-synthesizer.mjs` |
| 3 | Pure-JS SMT-lite constraint solver (intervals, linear systems, conjunctive strings, regexes, UNSAT pruning) | `src/constraint-solver.mjs` |
| 4 | Multi-file `esbuild` slice bundler, workspace resolution, VLQ Source Map v3 attribution | `src/slice-bundler.mjs` |
| 5 | `async`/`await` + `Promise.all` critical-path and deterministic symbolic I/O boundaries | `src/io-boundary.mjs` |
| 6 | Weighted multi-path `.cpuprofile` composition (`fast`/`typical`/`worst`) | `src/profile-composer.mjs`, `profileMultiPath` |
| 7 | Browser-bundled React `.tsx` component harness with asset/CSS stubbing | `src/react-harness.mjs` |
| 8 | Single browser-identical IIFE route bundler + Playwright Chromium CDP validation & `compareProfiles` | `src/browser-bundle-profiler.mjs` |
| 9 | Shared Chromium browser pool, SHA-256 AST instrumentation cache, selective workspace-only instrumentation, adaptive `recommendLargeN` | `src/browser-bundle-profiler.mjs`, `src/slice-bundler.mjs`, `src/scaling.mjs` |

## License

MIT
