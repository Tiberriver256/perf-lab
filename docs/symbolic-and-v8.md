# Symbolic Profiling & V8 Engine Analyzers

Static rules catch known anti-patterns; `perf-lab`'s **symbolic profiler** and **V8 engine analyzers** catch algorithmic blowups, hidden-class megamorphism, and Ignition bytecode traps that no AST regex can see.

---

## 1. `@perf-lab/symbolic-profiler`

Reconstructs large-`N` Chrome DevTools `.cpuprofile` hotspots with exact source-map attribution — **without needing a benchmark harness or production dataset**.

### How It Works

1. **Static Risk Funnel & Export Discovery:** Discovers exported ESM functions, classes, class-field arrow methods, CommonJS `module.exports` / `exports.*` / `Ctor.prototype.*`, and frozen object-literal namespaces (`export const Foo = freeze({ ... })`).
2. **Zero-Config Sandboxed Bundling:** Slices and bundles target modules in-memory with zero-dependency **Flow-to-TS syntax stripping** (`flow-strip.mjs`), TypeScript `tsconfig.json` path aliases, `package.json` `#` subpath imports, YAML data imports, and safe stubs for uninstalled `node_modules` and I/O boundaries (`fs`, `http`, `net`, `process.exit`, `AbortController`, DOM/Web Streams).
3. **Type-Guided + Proxy Shape Synthesis:** Uses the TypeScript AST & TypeChecker plus recording Proxies to synthesize realistic structured inputs and automatically discover missing properties/methods.
4. **Concolic Path Exploration & Parametric Scaling:** Explores branches via concolic search, scales inputs across `[16, 32, 64, ...]`, fits the power-law scaling exponent $\alpha$, and calibrates against live V8 CPU sampling to project latency at `--symbolic-large-n`.

### Usage

```bash
# Run as part of the unified CLI (enabled by default)
perf-lab /path/to/repo --symbolic-large-n 500 --concurrency 4

# Symbolic pass only
perf-lab /path/to/repo --symbolic-only --symbolic-max 100

# Standalone single-target .cpuprofile projection (in-repo)
pnpm symbolic-profile -- \
  --file /path/to/file.ts \
  --export targetFn \
  --large-n auto \
  --format markdown \
  --out /tmp/target.cpuprofile

# Standalone directory sweep ranked by bottleneck risk
pnpm symbolic-profile -- --dir /path/to/src --max-targets 40 --format markdown
```

---

## 2. `@perf-lab/v8-bytecode-scanner`

A **zero-execution** static analyzer that transpiles JS/TS/TSX files and feeds them to V8 via `vm.Script` with `--no-lazy --print-bytecode` inside an isolated worker — never executing target code.

### What It Catches Inside Real V8 `JumpLoop` Back-Edges

- `CreateRegExpLiteral` allocated on every loop iteration
- `CreateClosure` + `CreateBlockContext` allocations inside tight loops
- `CallRuntime` slow-path transitions
- `eval` / `with` deoptimization traps
- Dense `CreateObjectLiteral` / `CreateArrayLiteral` allocations in inner loops

```bash
# Via unified CLI
perf-lab /path/to/repo --fast --only v8-bytecode

# Standalone (in-repo)
pnpm v8-bytecode-scan -- --root /path/to/repo --include src
```

---

## 3. `@perf-lab/v8-deopt-miner`

Runs any repository's existing test suite or benchmark under V8's `--trace-deopt`, `--log-ic`, and `--log-deopt` flags, parses the V8 log, and ranks the highest-impact runtime deoptimizations with exact `file:line` attribution:

- `MEGAMORPHIC` and `GENERIC` inline-cache (IC) call sites
- `wrong map` and `not a Smi` deopt loops
- `KeyedLoadIC` elements-kind downgrades (`PACKED_SMI` → `HOLEY_DOUBLE` → `DICTIONARY_ELEMENTS`)

```bash
# Run against any repo's test command (in-repo)
pnpm v8-deopt-mine -- --root /path/to/repo -- node --test test/*.test.mjs
```
