# Rust Sidecar (`perf-lab-rust`)

`perf-lab-rust` is an optional, zero-npm-bloat Tree-sitter AST + Z3 SMT symbolic performance analyzer for Rust repositories located in [`sidecars/rust/`](../sidecars/rust). It is automatically invoked by `perf-lab` when `.rs` / `Cargo.toml` files are present (or explicitly via `--only rust`, `--only rust-ast`, or `--only rust-symbolic`) and is **never** bundled in the npm package.

## Setup

Requires Python 3.10+ with `tree-sitter`, `tree-sitter-rust`, and `z3-solver`:

```bash
python3 -m pip install -e sidecars/rust
```

Verify the catalog and test suite:

```bash
python3 -m perf_lab_rust --list-rules
python3 -m unittest discover -s sidecars/rust/tests -v
```

Scan any Rust repository directly or through `perf-lab`:

```bash
python3 -m perf_lab_rust scan --root /path/to/rust-repo
perf-lab /path/to/rust-repo --only rust
```

## Analyzer Coverage (**68 Rules Total**)

| Engine                   | Tool ID         | Rules  | Focus                                                                                                                                                                                                           |
| ------------------------ | --------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tree-sitter Rust AST     | `rust-ast`      | **60** | Baseline Tiers 1–5 (`35`) + 5-Round Escalating Ladder (`25`)                                                                                                                                                    |
| Z3 SMT Symbolic Verifier | `rust-symbolic` | **8**  | Formal proofs of small loop-local `vec!`, cubic loops, AB-BA lock inversion, FIR interior bounds, redundant `(x + 1) % w`, `i / stride` chunking, `FlatMap::size_hint()` loss, and conjunctive filter dominance |

### Escalation Ladder Highlights (`dmtrKovalenko/fframes`, 5 Rounds × 10 Findings = 50 Measured Issues)

All 30 new rules extracted across Rounds 1–5 (`+25` AST + `+5` Z3 symbolic) were derived from live `rustc --edition=2024 -O` equivalence-checked benchmarks on `dmtrKovalenko/fframes` (`bbb8b8bb`) and verified for zero false positives across 213 production `.rs` files:

- **Round 1 (`+5` AST, `+1` Z3)**:
  - `rust-r1-alloc-in-par-for-each` — Rayon `.par_iter().for_each()` allocating non-escaping heap `Vec` per item instead of `.for_each_init()`
  - `rust-r1-to-vec-into-copy-from-slice` — throwaway `.to_{ne,le,be}_bytes().to_vec()` solely copied into a destination slice
  - `rust-r1-redundant-map-double-probe` — repeated `contains_key`/`get`/`insert`/`remove` probes on the same owned/`Copy` key instead of `.entry()`
  - `rust-r1-powf-base10-in-loop` — base-10 `10.powf(...)` inside tight loops instead of `(x * LN_10).exp()`
  - `rust-r1-hashmap-vec-adjacency` — local `HashMap<K, Vec<usize|u32>>` adjacency allocating $O(V)$ heap `Vec`s instead of flat CSR arrays
  - `rust-z3-bounds-checked-fir-loop` _(Z3)_ — proves interior bounds safety for `slice.get(n.wrapping_sub(k))` FIR loops
- **Round 2 (`+5` AST, `+1` Z3)**:
  - `rust-r2-par-chunks-per-pixel-transcendental` — per-pixel `par_chunks_mut(4)` with `powf`/`log2`/`round` onto `u8` pixels
  - `rust-r2-2d-stencil-bilinear-samples` — `>= 4` offset bilinear `.sample()` calls on a Cartesian grid instead of separable 1D passes
  - `rust-r2-rem-euclid-or-mod-in-pixel-loop` — signed `.rem_euclid(...)` integer division inside deeply nested spatial resampling loops
  - `rust-r2-duplicate-resampler-phase-call` — duplicate stereo resampling calls passing identical position to `left` and `right`
  - `rust-r2-per-block-vec-alloc-in-dsp` — per-block scratch `Vec` allocation inside `&mut self` streaming DSP methods or per-call trig window `Vec` allocs
  - `rust-z3-redundant-wrap-mod-after-euclid` _(Z3)_ — formally proves `(x + 1) % w == if x + 1 == w { 0 } else { x + 1 }` when `0 <= x < w`
- **Round 3 (`+5` AST, `+1` Z3)**:
  - `rust-r3-all-pairs-segment-cross-without-sweep` — $O(E^2)$ triangular segment-crossing loop without sweep-line pruning
  - `rust-r3-zero-init-overwrite-vec-in-readback` — full-frame `vec![ZERO; ...]` mmap zero-fill overwritten pixel-by-pixel via software `f16::from_bits().to_f32()`
  - `rust-r3-repeated-window-sum-without-sliding` — $O(N \cdot k)$ repeated `slice[i..i + k].iter().sum()` instead of $O(N)$ sliding sum
  - `rust-r3-vec-extend-bytes-in-loop` — nested sample loop calling `.extend_from_slice(&val.to_*_bytes())` per scalar
  - `rust-r3-serialize-path-to-svg-per-draw` — per-shape `draw`/`render` serializing vector geometry via `.to_svg()` strings only to re-parse every frame
  - `rust-z3-div-index-chunks-exact` _(Z3)_ — formally proves `bucket[i / stride]` inside enumerated loops equals zero-division `chunks_exact(stride)`
- **Round 4 (`+5` AST, `+1` Z3)**:
  - `rust-r4-array-concat-try-into` — `[...].concat().try_into()` heap-allocating a `Vec` solely to flatten a fixed-size array
  - `rust-r4-vec-extend-flat-map-to-bits` — `.extend(slice.iter().flat_map(...to_bits))` scalar packing instead of `bytemuck::cast_slice`
  - `rust-r4-bruteforce-rational-denom-scan` — brute-force linear scan across hundreds of denominators calling `Ratio::new`
  - `rust-r4-loop-calling-full-graph-traversal` — root-node `.fold(...)` invoking whole-graph `.bounds(id)` traversal per root
  - `rust-r4-unreserved-stream-vec-in-decode-loop` — unreserved `vec![Vec::new(); channels]` grown geometrically inside FFmpeg/media decode loops
  - `rust-z3-flat-map-size-hint-loss` _(Z3)_ — formally proves exact byte length of `.chunks(stride).flat_map(|r| &r[..row]).copied().collect()` destroyed by `FlatMap::size_hint() == (0, None)`
- **Round 5 (`+5` AST, `+1` Z3)**:
  - `rust-r5-par-collect-then-serial-reduce` — `.par_iter().map(...).collect::<Vec<_>>().into_iter().reduce(...)` materializing all outputs in RAM and reducing serially
  - `rust-r5-rev-linear-find-on-sorted` — `.iter().enumerate().rev().find/find_map(...)` scanning backwards from the end of sorted slices
  - `rust-r5-char-to-string-in-loop` — `char.to_string()` inside `.chars()` or char-range iteration instead of stack `encode_utf8`
  - `rust-r5-reparse-font-binary-in-resolve` — `Face::parse(...)` re-parsing full font binaries inside per-lookup `resolve_font` methods
  - `rust-r5-retain-in-bfs-worklist` — $O(K^2)$ `.retain(...)` pushing neighbors inside nested BFS worklist loops
  - `rust-z3-unconditional-call-before-filter` _(Z3)_ — proves conjunctive filter dominance when an expensive full-frame diff is computed unconditionally before multi-predicate `&&` filtering
