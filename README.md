# perf-lab

[![CI](https://github.com/Tiberriver256/perf-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/Tiberriver256/perf-lab/actions/workflows/ci.yml)

A monorepo of **18 packages** — a unified CLI runner (`@perf-lab/cli`) plus **17 experimental performance profiling, context-switch, and React static analysis tools** for TypeScript and JavaScript codebases.

Each package targets a **disjoint class of performance bugs** — spanning core profiling, OS/network/process context-switch static analysis, and deep React + `node_modules` static analysis.

---

## Packages

### 1. Core Profiling Suite (3 packages)
| Package | Technique | What It Finds |
| --- | --- | --- |
| [`@perf-lab/ast-path-profiler`](./packages/ast-path-profiler) | Inter-procedural AST call-graph path enumeration | Multi-hop (0–4 hops) loops into SQLite/DB N+1 storms, serial `await` subprocess/fs waterfalls, sync I/O inside `.map()`, nested-loop CPU sinks |
| [`@perf-lab/perffuzz`](./packages/perffuzz) | Complexity-guided scaling fuzzer, mutation hill-climber & ReDoS scanner | Superlinear algorithmic blowups ($O(N^2)$, $O(N^2 \log N)$), worst-case inputs, and catastrophic backtracking regexes |
| [`@perf-lab/async-causal-profiler`](./packages/async-causal-profiler) | Coz-style async critical-path & causal elasticity profiler | Real-world latency bottlenecks with elasticity $E = \Delta T_{\text{total}} / \Delta T_{\text{span}}$, sync SQLite attribution, and counterfactual parallelization speedups |

### 2. Context-Switch Static Analyzers (8 packages)
| Package | Boundary | CLI Script | What It Flushes Out |
| --- | --- | --- | --- |
| [`@perf-lab/async-waterfall-dag`](./packages/async-waterfall-dag) | Process ↔ Disk / Net / Subproc | `pnpm waterfall-scan` | Sequential independent read-only `await` chains and parallelizable `for ... of { await ... }` loops |
| [`@perf-lab/lock-scope-analyzer`](./packages/lock-scope-analyzer) | Thread ↔ Thread / Disk / Net | `pnpm lock-scan` | Locks, mutexes, and SQLite `BEGIN IMMEDIATE` transactions held across network RPCs, subprocesses, sync FS, or nested locks |
| [`@perf-lab/boundary-clone-sizer`](./packages/boundary-clone-sizer) | Thread ↔ Thread / Process ↔ Process | `pnpm clone-scan` | Double `JSON.stringify`+`JSON.parse` IPC roundtrips, base64-over-boundary bloat, hot-path `structuredClone`, `postMessage` missing `transferList`, `ipcRenderer.sendSync` |
| [`@perf-lab/abort-drop-graph`](./packages/abort-drop-graph) | Process ↔ Disk / Net / Subproc | `pnpm abort-scan` | Dropped `AbortSignal` before `fetch`, `spawn`/`runGit`, `readFile`, or RPC calls |
| [`@perf-lab/loopback-detour-detector`](./packages/loopback-detour-detector) | Process ↔ Network → Same Process | `pnpm loopback-scan` | N+1 loopback/SDK RPC loops and duplicate same-block RPCs |
| [`@perf-lab/polling-storm-graph`](./packages/polling-storm-graph) | Process ↔ Disk / Net / Subproc | `pnpm polling-scan` | Unbounded `setInterval`, static `refetchInterval`, and un-debounced `fs.watch` callbacks |
| [`@perf-lab/event-loop-starvation`](./packages/event-loop-starvation) | Thread ↔ Thread / Async | `pnpm starvation-scan` | Uninterrupted sync stretches (`spawnSync`, sync FS/JSON in loops) and DOM layout thrashing |
| [`@perf-lab/io-sizing-analyzer`](./packages/io-sizing-analyzer) | Process ↔ Disk / Process ↔ Process | `pnpm io-sizing-scan` | Quadratic `Buffer.concat` in `socket.on("data")`, unbounded `readFile`/`response.text()` followed by `.slice()`, unbatched SQLite write loops |

### 3. React & `node_modules` Static Analyzers (6 packages)
| Package | CLI Script | What It Flushes Out |
| --- | --- | --- |
| [`@perf-lab/react-blast-radius`](./packages/react-blast-radius) | `pnpm react-blast-scan` | High-fan-out Contexts mixing high-frequency state with stable actions (compiler-proof), unmemoized providers capturing `props.*`, inline `useSyncExternalStore` subscribe churn, whole-state/allocating `useSelector` |
| [`@perf-lab/react-bundle-leaks`](./packages/react-bundle-leaks) | `pnpm react-bundle-scan` | Walks ES module graphs deep into `node_modules` (reading `exports`, `sideEffects`, and disk byte sizes) to catch broken lazy boundaries, heavy non-core eager packages, and overlapping libraries |
| [`@perf-lab/react-effect-cascades`](./packages/react-effect-cascades) | `pnpm react-effects-scan` | Unstable non-primitive render variables in `useEffect` deps (100% precision), unconditional sync `setState`-in-effect double renders, and sync effect-to-effect cascades |
| [`@perf-lab/react-reflow-analyzer`](./packages/react-reflow-analyzer) | `pnpm react-reflow-scan` | Straight-line DOM write → layout-read forced synchronous reflows, global `window`/`document` `passive: false` `wheel`/`touchmove` listeners, and layout-triggering CSS transitions |
| [`@perf-lab/react-render-amplifier`](./packages/react-render-amplifier) | `pnpm react-render-scan` | Sync `sessionStorage`/`localStorage.getItem()`, `JSON.stringify`/`parse`, $O(N \cdot M)$ `.find()`/`.indexOf()`, and `new RegExp` inside JSX `.map()` / render bodies (0–1 hop helpers), plus React Compiler-aware `React.memo` prop-identity defeats |
| [`@perf-lab/tanstack-query-auditor`](./packages/tanstack-query-auditor) | `pnpm tanstack-query-scan` | Auto-gated on `node_modules/@tanstack/query-core`: resolves `QueryClient` defaults + policy spreads to catch inverted `refetchOnWindowFocus: true`, `refetchOnMount: "always"`, `staleTime: 0` overrides, and inline `useQueries` `combine` closures |

---

## Quick Start (One-Command Unified Scan)

```bash
pnpm install
pnpm test

# Auto-detect stack (React, TanStack Query, apps/packages/src) and run all relevant analyzers
pnpm scan -- /path/to/your-repo

# Generate a GitHub-ready Markdown audit report
pnpm scan -- /path/to/your-repo --format markdown --out perf-report.md

# Export SARIF 2.1.0 for GitHub Code Scanning
pnpm scan -- /path/to/your-repo --format sarif --out perf-lab.sarif

# CI gating with baselines (only fail on NEW high/critical findings)
pnpm scan -- /path/to/your-repo --write-baseline .perf-lab-baseline.json
pnpm scan -- /path/to/your-repo --baseline .perf-lab-baseline.json --fail-on high

# Run only React or only context-switch analyzers
pnpm scan -- /path/to/your-repo --react-only
pnpm scan -- /path/to/your-repo --context-only
```

Or run any individual analyzer directly:

```bash
pnpm react-blast-scan   -- --root /path/to/repo --include src
pnpm react-bundle-scan  -- --root /path/to/repo --entry src/main.tsx
pnpm react-effects-scan -- --root /path/to/repo --include src
pnpm react-reflow-scan  -- --root /path/to/repo --include src
pnpm react-render-scan  -- --root /path/to/repo --include src
pnpm tanstack-query-scan -- --root /path/to/repo --include src
```

## License

MIT
