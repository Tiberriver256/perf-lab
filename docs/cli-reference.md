# CLI Reference

`@tiberriver256/perf-lab` follows a single-path, poka-yoke CLI design: point it at a directory and it auto-detects TypeScript/JavaScript, React, TanStack Query, `.NET / C#`, Python, and Cargo/Rust, runs all applicable analyzers, prints live progress to `stderr`, and writes clean reports to `stdout` or `--out`.

```bash
npx @tiberriver256/perf-lab [dir] [options]
```

---

## Options (8 flags total)

| Flag                      | Default         | Description                                                                                             |
| ------------------------- | --------------- | ------------------------------------------------------------------------------------------------------- |
| `[dir]`                   | `process.cwd()` | Repository or subdirectory to scan                                                                      |
| `--only <id\|group,...>`  | all             | Run only specific analyzer IDs or groups (`react`, `context`, `dotnet`, `python`, `cargo`, `rust`, `symbolic`, `v8`) |
| `--format <fmt>`          | `text`          | Output format: `text`, `markdown`, `json`, or `sarif`                                                   |
| `--out <file>`            | `stdout`        | Write formatted report to a file                                                                        |
| `--fail-on <sev>`         | none            | Exit with code `1` if any non-baselined finding is $\ge$ `critical`, `high`, `medium`, or `low`         |
| `--baseline <file>`       | none            | Ignore finding fingerprints saved in a baseline JSON file                                               |
| `--write-baseline <file>` | none            | Save current finding fingerprints to a baseline JSON file                                               |
| `--list`                  | —               | Print all 36 registered analyzer IDs and exit                                                           |
| `-h` / `--help`           | —               | Print CLI usage help and exit                                                                           |

> **Environment variables:**
> - Set `PERF_LAB_DOTNET_BIN=/path/to/perf-lab-dotnet` if your `.NET` sidecar binary is not built inside `sidecars/dotnet/`.
> - Set `PERF_LAB_CARGO_BIN=/path/to/perf-lab-cargo` if your Cargo/Rust sidecar binary is not built inside `sidecars/cargo/`.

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
| `commit-mined`          | `core`     | 176 commit-mined zero-FP perf & leak anti-patterns                                                           |
| `dotnet-roslyn`         | `dotnet`   | Zero-build Roslyn C# AST perf & allocation analyzer (137 rules)                                              |
| `dotnet-il`             | `dotnet`   | Zero-exec ECMA-335 IL bytecode loop boxing, closure & `params` scanner (16 rules)                            |
| `dotnet-symbolic`       | `dotnet`   | Compiled .NET reflection CPU ($\alpha$) & GC allocation ($\alpha_{\text{alloc}}$) scaling profiler (2 rules) |
| `python-ast`            | `python`   | Zero-dependency parallel Python AST perf, async, ORM & data-science analyzer                                 |
| `python-bytecode`       | `python`   | Zero-exec CPython bytecode CFG natural-loop allocation, closure & blocking scanner                           |
| `python-symbolic`       | `python`   | Isolated-subprocess Python CPU ($\alpha$) & tracemalloc allocation ($\alpha_{\text{alloc}}$) scaling profiler|
| `cargo-build`           | `cargo`    | Cargo workspace profile, linker, sccache, proc-macro & derive bloat auditor                                  |
| `cargo-deps`            | `cargo`    | Cargo dependency graph, duplicate crate version & test-only dep auditor                                      |
| `cargo-ci-cache`        | `cargo`    | CI workflow Rust/Cargo build cache configuration auditor                                                     |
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
          npx @tiberriver256/perf-lab . \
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
