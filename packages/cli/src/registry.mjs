export const ANALYZER_REGISTRY = [
  { id: "ast-paths", group: "context", description: "Multi-hop loop-to-sink N+1 & sync I/O paths" },
  { id: "regex-redos", group: "context", description: "Catastrophic backtracking ReDoS scanner" },
  {
    id: "waterfalls",
    group: "context",
    description: "Independent sequential awaits & serial async loops",
  },
  { id: "lock-scope", group: "context", description: "Lock & SQLite transaction scope inflation" },
  {
    id: "boundary-clones",
    group: "context",
    description: "Double-JSON IPC, base64 bloat, hot structuredClone",
  },
  {
    id: "abort-drops",
    group: "context",
    description: "Dropped AbortSignal before subprocess/network/disk",
  },
  {
    id: "loopback-detours",
    group: "context",
    description: "N+1 loopback/SDK RPCs & duplicate same-block RPCs",
  },
  {
    id: "polling-storms",
    group: "context",
    description: "Unbounded setInterval, refetchInterval & fs.watch",
  },
  {
    id: "starvation",
    group: "context",
    description: "Event-loop starvation & DOM layout thrash spans",
  },
  {
    id: "io-sizing",
    group: "context",
    description: "Quadratic Buffer.concat, unbounded read-then-slice, unbatched SQLite",
  },
  {
    id: "over-materialization",
    group: "context",
    description: "Compute-before-filter, map-before-slice & work-before-dedup",
  },
  {
    id: "redundant-clone",
    group: "context",
    description: "Redundant structuredClone on fresh parses, read-only & COW paths",
  },
  {
    id: "stream-lifecycle",
    group: "context",
    description: "R2 get-for-metadata, uncancelled fetch bodies & header over-reads",
  },
  {
    id: "loop-hoist",
    group: "context",
    description: "Loop-invariant call motion & hot/boot-path builtin allocations",
  },
  {
    id: "quadratic-scans",
    group: "context",
    description: "Hidden O(N^2) collection/sort scans & in-loop storage parses",
  },
  {
    id: "sql-schema",
    group: "context",
    description: "Schema-aware SQL/D1 full-scan, json_each & unbatched DDL auditor",
  },
  {
    id: "subprocess-redundancy",
    group: "context",
    description: "Metadata subprocess spawns & duplicate path decode/stat calls",
  },
  {
    id: "v8-bytecode",
    group: "v8",
    description: "Zero-exec V8 Ignition bytecode loop allocation & runtime-call scanner",
  },
  {
    id: "react-blast-radius",
    group: "react",
    description: "Context & store subscription fan-out & selector bugs",
  },
  {
    id: "react-bundle-leaks",
    group: "react",
    description: "node_modules bundle leaks & broken lazy boundaries",
  },
  {
    id: "react-effects",
    group: "react",
    description: "Unstable effect deps & sync setState cascades",
  },
  {
    id: "react-reflow",
    group: "react",
    description: "Forced sync DOM reflows, non-passive listeners & CSS transitions",
  },
  {
    id: "react-render",
    group: "react",
    description: "JSX .map() work amplifiers & Compiler-aware React.memo defeats",
  },
  {
    id: "ui-mount-motion",
    group: "react",
    description: "Eager closed <details>, static gated modals & scroll history writes",
  },
  {
    id: "tanstack-query",
    group: "react",
    description: "TanStack Query inverted overrides & inline combine",
  },
  {
    id: "commit-mined",
    group: "core",
    description: "Commit-mined real-world perf & leak anti-patterns",
  },
  {
    id: "dotnet-roslyn",
    group: "dotnet",
    description: "Zero-build Roslyn C# AST perf & allocation analyzer (on-demand sidecar)",
  },
  {
    id: "dotnet-il",
    group: "dotnet",
    description: "Zero-exec ECMA-335 IL bytecode loop boxing, closure & params array scanner",
  },
  {
    id: "dotnet-symbolic",
    group: "dotnet",
    description: "Compiled .NET reflection CPU (α) & GC allocation (α_alloc) scaling profiler",
  },
  {
    id: "python-ast",
    group: "python",
    description: "Zero-dependency parallel Python AST perf, async, ORM & data-science analyzer",
  },
  {
    id: "python-bytecode",
    group: "python",
    description:
      "Zero-exec CPython bytecode CFG natural-loop allocation, closure & blocking scanner",
  },
  {
    id: "python-symbolic",
    group: "python",
    description:
      "Isolated-subprocess Python CPU (α) & tracemalloc allocation (α_alloc) scaling profiler",
  },
  {
    id: "cargo-build",
    group: "cargo",
    description: "Cargo workspace profile, linker, sccache, proc-macro & derive bloat auditor",
  },
  {
    id: "cargo-deps",
    group: "cargo",
    description: "Cargo dependency graph, duplicate crate version & test-only dep auditor",
  },
  {
    id: "cargo-ci-cache",
    group: "cargo",
    description: "CI workflow Rust/Cargo build cache configuration auditor",
  },
  {
    id: "rust-ast",
    group: "rust",
    description: "Parallel Tree-sitter Rust AST perf, O(N^2), GPU/lock & systemic leak analyzer",
  },
  {
    id: "rust-symbolic",
    group: "rust",
    description: "Z3 SMT Rust bounded-loop, cubic polynomial degree & AB-BA lock-order prover",
  },
  {
    id: "symbolic-profiler",
    group: "symbolic",
    description: "Concolic + V8-calibrated scaling exponent (α) & serial I/O waterfall profiler",
  },
];
