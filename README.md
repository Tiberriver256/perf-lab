# perf-lab

A monorepo of experimental performance profiling and bug-hunting tools for TypeScript and JavaScript codebases.

Each package targets a **disjoint class of performance bugs** that traditional line-by-line code review and flat CPU flamegraphs routinely miss:

| Package | Technique | What It Finds |
| --- | --- | --- |
| [`@perf-lab/ast-path-profiler`](./packages/ast-path-profiler) | **Inter-procedural AST call-graph path enumeration** | Multi-hop (0–4 hops) loops into SQLite/DB N+1 storms, serial `await` subprocess/fs waterfalls, sync I/O inside `.map()`, and nested-loop CPU sinks (`JSON.stringify`, hashing, `new RegExp`) |
| [`@perf-lab/perffuzz`](./packages/perffuzz) | **Complexity-guided scaling fuzzer, mutation hill-climber, and ReDoS scanner** | Superlinear algorithmic blowups ($O(N^2)$, $O(N^2 \log N)$), worst-case pathological inputs, and catastrophic backtracking regexes |
| [`@perf-lab/async-causal-profiler`](./packages/async-causal-profiler) | **Coz-style async critical-path & causal elasticity profiler** | Real-world latency bottlenecks with elasticity $E = \Delta T_{\text{total}} / \Delta T_{\text{span}}$, synchronous SQLite stalls per async span, and counterfactual parallelization speedups |

---

## Quick Start

```bash
pnpm install
pnpm test
```

### 1. Inter-Procedural AST Path Profiler (`@perf-lab/ast-path-profiler`)

Walks TypeScript/TSX source files, builds a cross-file call graph (resolving local functions, class/object methods, named/namespace imports, and `export *` re-exports), and enumerates 0-to-4-hop paths from loops and recursion to heavy sinks (`SQLITE`, `IO_SUBPROCESS`, `IO_FS`, `CPU`).

```bash
# Scan a TypeScript repository
pnpm ast-scan -- --root /path/to/your-repo --include src,packages,apps

# Add workspace path aliases and write full JSON output
pnpm ast-scan -- \
  --root /path/to/your-repo \
  --include apps/server/src,packages/db/src \
  --alias @myorg/db=packages/db/src \
  --max-hops 4 \
  --json results.json
```

### 2. PerfFuzz Complexity & ReDoS Fuzzer (`@perf-lab/perffuzz`)

**Repo-wide ReDoS scan CLI:**

```bash
pnpm regex-scan -- --root /path/to/your-repo --include src,packages --threshold-ms 5
```

**Programmatic scaling & mutation fuzzing:**

```js
import { fuzzScaling, fuzzMutate } from "@perf-lab/perffuzz";

// Detect superlinear scaling (alpha > 1.5 flags O(N^2) / O(N^2 log N))
const results = fuzzScaling([
  {
    name: "parseDocument",
    buildInput: (n) => "[a](".repeat(n) + "tail",
    run: (input) => parseDocument(input),
  },
], { sizes: [100, 500, 2000], runs: 5 });

// Mutation hill-climber maximizing execution time per byte
const worst = fuzzMutate({
  name: "formatCommand",
  seeds: ["echo hi && ls -la"],
  dictionary: [" && ", " | ", "; ", "\"", "\\\n", "a".repeat(16)],
  maxLen: 2048,
  run: (input) => formatCommand(input),
}, { iterations: 500 });
```

### 3. Async Causal Profiler (`@perf-lab/async-causal-profiler`)

Measures true **causal elasticity** ($E = \Delta T_{\text{total}} / \Delta T_{\text{span}}$) across `async`/`await` workflows using `AsyncLocalStorage`, `better-sqlite3` query attribution, Coz-style delay injection, and counterfactual concurrency simulation.

```js
import {
  CausalProfiler,
  instrumentSqlite,
  simulateParallelSpeedup,
} from "@perf-lab/async-causal-profiler";

const profiler = new CausalProfiler();
instrumentSqlite(sqliteDb, profiler);

// Run an async workflow with named spans
await profiler.span("boot", async () => {
  await profiler.span("load-plugins", async () => { /* ... */ });
});

// Counterfactual: what if a serial loop ran with concurrency C=4 or C=8?
const sim = simulateParallelSpeedup(perItemDurationsMs, [1, 2, 4, 8]);

// True Coz-style delay injection to measure empirical elasticity E
const elasticity = await profiler.measureElasticity(
  () => runWorkflow(profiler),
  "load-plugins",
  { delayMs: 25, runs: 3 },
);
```

---

## License

MIT
