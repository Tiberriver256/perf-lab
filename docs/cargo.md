# Cargo / Rust Build-Profiling Sidecar (`perf-lab-cargo`)

`perf-lab` auto-detects Rust / Cargo workspaces (`Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml`, or `.rs` files) and runs the `perf-lab-cargo` sidecar (`sidecars/cargo/`) to audit compile-time, dependency-graph, and CI build-cache bottlenecks.

## Analyzers

| Analyzer ID | Group | Focus |
| --- | --- | --- |
| `cargo-build` | `cargo` | Cargo profiles, fast linkers (`lld`/`mold`), `sccache`, `codegen-units`, proc-macro optimization traps, heavy derive bloat, and incremental compilation flags |
| `cargo-deps` | `cargo` | Duplicate crate versions in `Cargo.lock`, test-only crates declared in `[dependencies]`, default-feature bloat, and workspace dependency hygiene |
| `cargo-ci-cache` | `cargo` | GitHub Actions / Azure Pipelines Rust cache coverage (recognizing `Swatinem/rust-cache`, `useblacksmith/stickydisk`, `sccache-action`, and intentional no-third-party-action policies) |

## Usage

```bash
# Auto-detect and audit a Rust/Cargo workspace
perf-lab /path/to/rust-workspace

# Run only Cargo analyzers (--only rust is an alias for --only cargo)
perf-lab /path/to/rust-workspace --only cargo
perf-lab /path/to/rust-workspace --only rust --format markdown

# Output SARIF 2.1.0 or JSON for CI
perf-lab /path/to/rust-workspace --only cargo --format sarif --out cargo.sarif
```

## Sidecar Resolution

`perf-lab` resolves `perf-lab-cargo` in order:
1. `PERF_LAB_CARGO_BIN` environment variable (or `cargoBin` option in programmatic API)
2. Local checkout binary at `sidecars/cargo/perf-lab-cargo`
3. Global `perf-lab-cargo` executable on `PATH`

## Direct Sidecar Commands

The standalone `perf-lab-cargo` binary also supports trace-level compilation profiling beyond static workspace auditing:
- `perf-lab-cargo doctor <workspace> [--format json]`
- `perf-lab-cargo audit <workspace> [--format json]`
- `perf-lab-cargo profile -- cargo check --workspace`
- `perf-lab-cargo diff <before.jsonl> <after.jsonl> --html diff.html`
- `perf-lab-cargo html <trace.jsonl> -o report.html`
