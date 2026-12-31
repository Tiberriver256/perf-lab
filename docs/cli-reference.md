# CLI Reference

`@tiberriver256/perf-lab` exposes a single `perf-lab` command that orchestrates all 30 registered analyzers (27 JS/TS + 3 on-demand .NET sidecar analyzers), deduplicates and ranks findings, prints live progress to `stderr`, and writes clean reports to `stdout` or `--out`.

```bash
npx @tiberriver256/perf-lab [rootDir] [options]
```

---

## Options

### Targeting & Scope

| Flag                         | Default         | Description                                                     |
| ---------------------------- | --------------- | --------------------------------------------------------------- |
| `[rootDir]` / `--root <dir>` | `process.cwd()` | Repository or subdirectory root to scan                         |
| `--include <a,b,c>`          | auto-detected   | Comma-separated subdirectories to scan (repeatable)             |
| `--entry <relPath>`          | auto-detected   | App entrypoint for `@perf-lab/react-bundle-leaks`               |
| `--lang <mode>`              | `auto`          | Ecosystem filter: `auto`, `ts`, `dotnet`, or `all`              |
| `--only <id1,id2>`           | all             | Run only the listed analyzer IDs (see `--list`)                 |
| `--skip <id1,id2>`           | none            | Skip specific analyzer IDs                                      |
| `--react-only`               | off             | Run only React & `node_modules` analyzers                       |
| `--context-only`             | off             | Run only context-switch / backend analyzers                     |
| `--include-tests`            | off             | Include `*.test.*` / `*.spec.*` files in results                |
| `--tests-only`               | off             | Scan only test/spec files (useful for hunting slow test suites) |

### Symbolic Profiling (JS/TS)

| Flag                       | Default        | Description                                                       |
| -------------------------- | -------------- | ----------------------------------------------------------------- |
| `--no-symbolic` / `--fast` | off            | Skip symbolic profiling (static + bytecode only)                  |
| `--symbolic`               | on             | Explicitly enable symbolic profiling                              |
| `--symbolic-only`          | off            | Run only symbolic profiling (skip static analyzers)               |
| `--symbolic-max <n>`       | `0` (all)      | Maximum candidate exports to symbolically profile                 |
| `--symbolic-all`           | on             | Profile all non-trivial candidate exports (`--symbolic-max 0`)    |
| `--include-trivial`        | off            | Include trivial exports without loops/HOFs/recursion/awaits       |
| `--include-scripts`        | off            | Include `scripts/` and CLI command entrypoints in symbolic sweeps |
| `--concurrency <n>`        | `min(4, cpus)` | Worker processes for parallel symbolic profiling                  |
| `--symbolic-timeout <ms>`  | `5000`         | Per-target symbolic profiling timeout in milliseconds             |
| `--symbolic-large-n <n>`   | `200`          | Target `N` for latency projection                                 |

### .NET / C# Sidecar

| Flag                       | Default         | Description                                                                                          |
| -------------------------- | --------------- | ---------------------------------------------------------------------------------------------------- |
| `--dotnet-only`            | off             | Run only `.NET` sidecar analyzers (`--lang dotnet`)                                                  |
| `--dotnet-bin <path>`      | auto-discovered | Explicit path to `PerfLab.DotNet` binary or `.dll` (or set `PERF_LAB_DOTNET_BIN`)                    |
| `--dotnet-assembly <path>` | auto-discovered | Explicit compiled `.dll` assembly for IL / symbolic passes (repeatable)                              |
| `--no-dotnet-il`           | off             | Skip ECMA-335 IL bytecode analysis                                                                   |
| `--dotnet-symbolic`        | off             | Enable compiled reflection CPU ($\alpha$) & GC allocation ($\alpha_{\text{alloc}}$) scaling profiler |

### Output, Baselines & CI Gating

| Flag                      | Default  | Description                                                                               |
| ------------------------- | -------- | ----------------------------------------------------------------------------------------- |
| `--format <fmt>`          | `text`   | Output format: `text`, `markdown`, `json`, or `sarif`                                     |
| `--out <file>`            | `stdout` | Write formatted report to a file                                                          |
| `--limit <n>`             | `25`     | Maximum findings printed in `text`/`markdown` (does not truncate JSON/SARIF or CI gating) |
| `--min-severity <sev>`    | `low`    | Filter findings $\ge$ `critical`, `high`, `medium`, or `low`                              |
| `--fail-on <sev>`         | none     | Exit with code `1` if any non-baselined finding is $\ge$ severity                         |
| `--baseline <file>`       | none     | Ignore finding fingerprints saved in a baseline JSON file                                 |
| `--write-baseline <file>` | none     | Write current finding fingerprints to a baseline JSON file                                |
| `-q` / `--quiet`          | off      | Suppress live progress output on `stderr`                                                 |
| `--list`                  | —        | Print all 30 registered analyzer IDs and exit                                             |
| `-h` / `--help`           | —        | Print CLI usage help and exit                                                             |

---

## Analyzer IDs (`perf-lab --list`)

| ID                      | Group      | Description                                                                                                  |
| ----------------------- | ---------- | ------------------------------------------------------------------------------------------------------------ |
| `ast-paths`             | `context`  | Multi-hop loop-to-sink N+1 & sync I/O paths                                                                  |
| `regex-redos`           | `context`  | Catastrophic backtracking ReDoS scanner                                                                      |
| `waterfalls`            | `context`  | Independent sequential awaits & serial async loops                                                           |
| `lock-scope`            | `context`  | Lock & SQLite transaction scope inflation                                                                    |
| `boundary-clones`       | `context`  | Double-JSON IPC, base64 bloat, hot `structuredClone`                                                         |
| `abort-drops`           | `context`  | Dropped `AbortSignal` before subprocess/network/disk                                                         |
| `loopback-detours`      | `context`  | N+1 loopback/SDK RPCs & duplicate same-block RPCs                                                            |
| `polling-storms`        | `context`  | Unbounded `setInterval`, `refetchInterval` & `fs.watch`                                                      |
| `starvation`            | `context`  | Event-loop starvation & interleaved DOM layout thrash spans                                                  |
| `io-sizing`             | `context`  | Quadratic `Buffer.concat`, unbounded read-then-slice, unbatched SQLite                                       |
| `over-materialization`  | `context`  | Compute-before-filter, map-before-slice & work-before-dedup                                                  |
| `redundant-clone`       | `context`  | Redundant `structuredClone` on fresh parses, read-only & COW paths                                           |
| `stream-lifecycle`      | `context`  | R2 get-for-metadata, uncancelled fetch bodies & header over-reads                                            |
| `loop-hoist`            | `context`  | Loop-invariant call motion & hot/boot-path builtin allocations                                               |
| `quadratic-scans`       | `context`  | Hidden $O(N^2)$ collection/sort scans & in-loop storage parses                                               |
| `sql-schema`            | `context`  | Schema-aware SQL/D1 full-scan, `json_each` & unbatched DDL auditor                                           |
| `subprocess-redundancy` | `context`  | Metadata subprocess spawns & duplicate path decode/stat calls                                                |
| `v8-bytecode`           | `v8`       | Zero-exec V8 Ignition bytecode loop allocation & runtime-call scanner                                        |
| `react-blast-radius`    | `react`    | Context & store subscription fan-out & selector bugs                                                         |
| `react-bundle-leaks`    | `react`    | `node_modules` bundle leaks & broken lazy boundaries                                                         |
| `react-effects`         | `react`    | Unstable effect deps & sync `setState` cascades                                                              |
| `react-reflow`          | `react`    | Forced sync DOM reflows, non-passive listeners & CSS transitions                                             |
| `react-render`          | `react`    | JSX `.map()` work amplifiers & Compiler-aware `React.memo` defeats                                           |
| `ui-mount-motion`       | `react`    | Eager closed `<details>`, static gated modals & scroll history writes                                        |
| `tanstack-query`        | `react`    | TanStack Query inverted overrides & inline `combine`                                                         |
| `commit-mined`          | `core`     | 166+ commit-mined zero-FP perf & leak anti-patterns                                                          |
| `dotnet-roslyn`         | `dotnet`   | Zero-build Roslyn C# AST perf & allocation analyzer (89 rules)                                               |
| `dotnet-il`             | `dotnet`   | Zero-exec ECMA-335 IL bytecode loop boxing, closure & `params` scanner (9 rules)                             |
| `dotnet-symbolic`       | `dotnet`   | Compiled .NET reflection CPU ($\alpha$) & GC allocation ($\alpha_{\text{alloc}}$) scaling profiler (2 rules) |
| `symbolic-profiler`     | `symbolic` | Concolic + V8-calibrated scaling exponent ($\alpha$) & serial I/O waterfall profiler                         |

---

## GitHub Actions & Code Scanning (SARIF)

```yaml
name: Perf-Lab Audit

on: [pull_request]

permissions:
  contents: read
  security-events: write

jobs:
  perf-lab:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Run perf-lab with baseline gate
        run: |
          npx @tiberriver256/perf-lab . --fast \
            --baseline .perf-lab-baseline.json \
            --fail-on high \
            --format sarif \
            --out perf-lab.sarif
      - name: Upload SARIF to GitHub Code Scanning
        if: always()
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: perf-lab.sarif
```

---

## Individual Package Scripts (In-Repo)

When developing inside the `perf-lab` repository, every analyzer can also be invoked standalone:

```bash
pnpm scan               -- /path/to/repo
pnpm ast-scan           -- --root /path/to/repo --include src
pnpm regex-scan         -- --root /path/to/repo --include src
pnpm waterfall-scan     -- --root /path/to/repo --include src
pnpm lock-scan          -- --root /path/to/repo --include src
pnpm clone-scan         -- --root /path/to/repo --include src
pnpm abort-scan         -- --root /path/to/repo --include src
pnpm loopback-scan      -- --root /path/to/repo --include src
pnpm polling-scan       -- --root /path/to/repo --include src
pnpm starvation-scan    -- --root /path/to/repo --include src
pnpm io-sizing-scan     -- --root /path/to/repo --include src
pnpm react-blast-scan   -- --root /path/to/repo --include src
pnpm react-bundle-scan  -- --root /path/to/repo --entry src/main.tsx
pnpm react-effects-scan -- --root /path/to/repo --include src
pnpm react-reflow-scan  -- --root /path/to/repo --include src
pnpm react-render-scan  -- --root /path/to/repo --include src
pnpm v8-bytecode-scan   -- --root /path/to/repo --include src
pnpm v8-deopt-mine      -- --root /path/to/repo -- node --test test/*.test.mjs
pnpm symbolic-profile   -- --dir /path/to/src --max-targets 40 --format markdown
```
