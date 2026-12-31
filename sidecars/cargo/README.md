# perf-lab-cargo (Cargo / Rust Build Sidecar)

`perf-lab-cargo` is an optional native sidecar for `@tiberriver256/perf-lab` written in Blood. It analyzes Rust/Cargo workspaces for compile-time, dependency-graph, and CI caching bottlenecks without bundling any Rust or Blood toolchain artifacts into the npm package.

## Analyzers

When `perf-lab` scans a directory containing `Cargo.toml` or `.rs` files (or when invoked with `--only cargo` / `--only rust`), it runs three analyzers backed by `perf-lab-cargo`:

- **`cargo-build`** (`group: cargo`): Profile configuration (`[profile.dev.package."*"]` proc-macro opt-level traps, excluded local workspace crates), linker/codegen setup, feature-gate bypass opportunities, derive macro bloat, and serialization bottlenecks.
- **`cargo-deps`** (`group: cargo`): Misplaced test-only `[dependencies]` that belong in `[dev-dependencies]` and duplicate crate versions across the workspace graph.
- **`cargo-ci-cache`** (`group: cargo`): GitHub Actions and Azure DevOps Rust workflow caching (`Swatinem/rust-cache`, `actions/cache`, Blacksmith `stickydisk`, `sccache-action`, `Cache@2`) and `CARGO_INCREMENTAL=0` hygiene.

## Building Locally

Requires the Blood compiler toolchain (`v0.0.28` or newer):

```bash
cd sidecars/cargo
BLOOD_CC=clang-19 blood test
BLOOD_CC=clang-19 blood build -o perf-lab-cargo
```

`perf-lab` automatically discovers `sidecars/cargo/perf-lab-cargo`, a `perf-lab-cargo` binary on `PATH`, or an explicit path via `PERF_LAB_CARGO_BIN`.
