# perf-lab

A monorepo of **11 experimental performance profiling and context-switch static analysis tools** for TypeScript and JavaScript codebases.

Each package targets a **disjoint class of performance bugs** — focusing heavily on **context switches and boundary crossings** (Thread ↔ Thread, Process ↔ Process, Process ↔ Disk, Process ↔ Network) that flat CPU flamegraphs and manual code review routinely miss.

---

## Packages

### Core Profiling Suite
| Package | Technique | What It Finds |
| --- | --- | --- |
| [`@perf-lab/ast-path-profiler`](./packages/ast-path-profiler) | Inter-procedural AST call-graph path enumeration | Multi-hop (0–4 hops) loops into SQLite/DB N+1 storms, serial `await` subprocess/fs waterfalls, sync I/O inside `.map()`, nested-loop CPU sinks |
| [`@perf-lab/perffuzz`](./packages/perffuzz) | Complexity-guided scaling fuzzer, mutation hill-climber & ReDoS scanner | Superlinear algorithmic blowups ($O(N^2)$, $O(N^2 \log N)$), worst-case inputs, and catastrophic backtracking regexes |
| [`@perf-lab/async-causal-profiler`](./packages/async-causal-profiler) | Coz-style async critical-path & causal elasticity profiler | Real-world latency bottlenecks with elasticity $E = \Delta T_{\text{total}} / \Delta T_{\text{span}}$, sync SQLite attribution, and counterfactual parallelization speedups |

### Context-Switch Static Analyzers (Hardened for Low False Positives)
| Package | Boundary | CLI Script | What It Flushes Out |
| --- | --- | --- | --- |
| [`@perf-lab/async-waterfall-dag`](./packages/async-waterfall-dag) | Process ↔ Disk / Net / Subproc | `pnpm waterfall-scan` | Sequential independent read-only `await` chains and parallelizable `for ... of { await ... }` loops (filters ordered mutations & early-exit searches) |
| [`@perf-lab/lock-scope-analyzer`](./packages/lock-scope-analyzer) | Thread ↔ Thread / Disk / Net | `pnpm lock-scan` | Locks, mutexes, and SQLite `BEGIN IMMEDIATE` transactions held across network RPCs, subprocesses, sync FS, or nested locks (skips process-lifetime singletons) |
| [`@perf-lab/boundary-clone-sizer`](./packages/boundary-clone-sizer) | Thread ↔ Thread / Process ↔ Process | `pnpm clone-scan` | Double `JSON.stringify`+`JSON.parse` IPC roundtrips, base64-over-boundary bloat, hot-path `structuredClone`, `postMessage` missing `transferList`, and `ipcRenderer.sendSync` |
| [`@perf-lab/abort-drop-graph`](./packages/abort-drop-graph) | Process ↔ Disk / Net / Subproc | `pnpm abort-scan` | Dropped `AbortSignal` before `fetch`, `spawn`/`runGit`, `readFile`, or RPC calls (tracks options-object carriers, `signal: undefined` detached cleanup, and skips non-cancellable `fs.stat`) |
| [`@perf-lab/loopback-detour-detector`](./packages/loopback-detour-detector) | Process ↔ Network → Same Process | `pnpm loopback-scan` | N+1 loopback/SDK RPC loops and duplicate same-block RPCs (skips pagination loops, `/health` polls, and mutually exclusive `if/else` branches) |
| [`@perf-lab/polling-storm-graph`](./packages/polling-storm-graph) | Process ↔ Disk / Net / Subproc | `pnpm polling-scan` | Unbounded `setInterval`, static `refetchInterval`, and un-debounced `fs.watch` callbacks (skips visibility-guarded, backoff-guarded, and heartbeat timers) |
| [`@perf-lab/event-loop-starvation`](./packages/event-loop-starvation) | Thread ↔ Thread / Async | `pnpm starvation-scan` | Uninterrupted synchronous stretches (`spawnSync`, sync FS in loops, `JSON.parse`/`stringify` in loops) in long-running servers/daemons (skips CLI, migrations, and time-sliced loops) |
| [`@perf-lab/io-sizing-analyzer`](./packages/io-sizing-analyzer) | Process ↔ Disk / Process ↔ Process | `pnpm io-sizing-scan` | Quadratic `Buffer.concat` in `socket.on("data")`, unbounded `readFile`/`response.text()` followed by `.slice()`, and unbatched SQLite write loops outside transactions (skips `tx` helpers & `/proc/` reads) |

---

## Quick Start

```bash
pnpm install
pnpm test
```

Run any static analyzer against any TypeScript/JavaScript repository:

```bash
pnpm waterfall-scan  -- --root /path/to/repo --include apps,packages,plugins
pnpm lock-scan       -- --root /path/to/repo --include apps,packages,plugins
pnpm clone-scan      -- --root /path/to/repo --include apps,packages,plugins
pnpm abort-scan      -- --root /path/to/repo --include apps,packages,plugins
pnpm loopback-scan   -- --root /path/to/repo --include apps,packages,plugins
pnpm polling-scan    -- --root /path/to/repo --include apps,packages,plugins
pnpm starvation-scan -- --root /path/to/repo --include apps,packages,plugins
pnpm io-sizing-scan  -- --root /path/to/repo --include apps,packages,plugins
pnpm ast-scan        -- --root /path/to/repo --include apps,packages,plugins
pnpm regex-scan      -- --root /path/to/repo --include apps,packages,plugins
```

Every CLI supports `--root <dir>`, `--include <a,b,c>`, `--limit <n>`, and `--json <file>`.

## License

MIT
