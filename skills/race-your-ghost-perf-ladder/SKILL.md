---
name: race-your-ghost-perf-ladder
description: >-
  Run the Mario Kart "Race Your Ghost" multi-round escalating performance audit
  ladder on one flagship repository or a cohort of repositories: each round
  re-runs across the entire codebase with the cumulative ghost log of all prior
  rounds and must discover strictly larger, worse, or higher-user-impact
  performance bugs backed by live equivalence-checked benchmarks, then distill
  generalizable classes into zero-FP perf-lab static, bytecode/IL, and symbolic
  rules.
---

# Race Your Ghost — Escalating Performance Audit Ladder

Use this skill when hunting for **progressively deeper, larger, higher-impact
performance bugs** in a performance-obsessed codebase (or a cohort of flagship
codebases) and compounding those discoveries into generic `@tiberriver256/perf-lab`
static, bytecode/IL, and symbolic rules.

> **The Mario Kart "Race Your Ghost" principle:**
> Every round runs the **exact same track** — covering the **entire codebase**
> with the same core instruction — while racing the **ghost log** of all prior
> rounds. The **only thing that changes** from round $k-1$ to round $k$ is the
> bar: every new finding in round $k$ must be strictly non-duplicative **and**
> worse, larger, or higher real-user impact than the ghost from earlier rounds.

> **Read-only audit rule:** Never modify audited target repositories unless the
> user explicitly asks for a PR/patch. All extracted analyzer rules, tests, and
> calibration fixes land in `perf-lab`.

---

## Why This Beats Single-Pass Audits

A single-pass audit naturally grabs the most visible surface bugs (obvious
allocations, redundant clones, linear scans). Sharding a repo once into
disjoint folders also caps depth because each agent only sees a narrow slice.

Feeding the **full cumulative ghost log** back into a fresh full-codebase run
forces each successive round past surface-level issues into deeper layers:

| Round                       | Typical Discovery Frontier                                                                                                                                                                                                                          |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Round 1 (Set the Ghost)** | Hot-loop heap allocations, uncompiled regexes, redundant hash probes, linear `in list` / `.pop(0)` scans, unguarded `deepcopy` / `.clone()`                                                                                                         |
| **Round 2 (Beat R1)**       | Multi-pass/non-separable numerical or rendering passes, default-path DSP/serialization churn, per-frame/per-request scratch allocations, repeated `rem_euclid` / transcendental math                                                                |
| **Round 3 (Beat R1–R2)**    | Quadratic/cubic algorithmic traps ($O(E^2)$ geometry without sweep-line, $O(N^2)$ tail re-slicing, serialize-then-reparse round-trips, zero-init page-fault readbacks)                                                                              |
| **Round 4 (Beat R1–R3)**    | Exponential $O(2^D)$ DAG/AST traversals, broken cache keys yielding 0% hit rates, undersized recycle pools causing GiB/min page faults, brute-force scans in default pipelines                                                                      |
| **Round 5+ (Peak Ghost)**   | Factorial $O(K!)$ path blowups, dropped memoization across recursion, parallel `.collect()` holding GiBs before serial reduce, unconditional full-frame passes on >99% empty inputs, missing fast paths causing $10^4\times$–$10^6\times$ slowdowns |

---

## Supported Topologies

1. **Single-Repo Escalating Ladder**
   - 1 flagship codebase × $R$ rounds (default: **5 rounds × 10 findings = 50 findings**).
   - Best for deep architectural mastery of one engine, renderer, compiler, or runtime (e.g., `dmtrKovalenko/fframes`).
2. **Multi-Repo Cohort Escalating Ladder**
   - $M$ massive performance-obsessed repos (default: **4 repos**) × $R$ rounds (default: **5 rounds**) × 10 findings per repo per round (e.g., **200 cumulative findings** across `django`, `sqlalchemy`, `mypy`, `pandas`).
   - Run **one dedicated hunter agent per repo per round** in parallel, feeding each repo's own cumulative ghost log into its next round.

---

## Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> PinTargets: Clone read-only & pin full commit SHA(s)
    PinTargets --> Round1: Full-codebase audit (10 vetted, measured findings/repo)
    Round1 --> UpdateGhostLog: Append GitHub permalinks + live measurements
    UpdateGhostLog --> ExtractRules: Distill generalizable patterns -> perf-lab rules + tests

    ExtractRules --> NextRound: Rounds remaining (k < R)
    NextRound --> UpdateGhostLog: Full-codebase run with Rounds 1..k-1 ghost log (must beat ghost!)

    ExtractRules --> BlindFPAudit: Final round complete (k == R)
    BlindFPAudit --> CalibrateSeverity: Verify rules on target + external repos, eliminate FPs
    CalibrateSeverity --> Ship: pnpm check, sidecar tests, npm pack audit, push to main
    Ship --> [*]
```

---

## Hard Quality Gates (Every Single Finding)

Reject any candidate that fails **any** of these gates before logging it:

1. **Pinned GitHub permalink:** Always record exact commit-pinned links:
   `https://github.com/<owner>/<repo>/blob/<full-40-char-sha>/<path>#L<start>-L<end>`
   (never ephemeral local paths or moving `main` branch links).
2. **Production hot paths only:** Exclude tests, benchmarks, examples, docs,
   scaffolding, and cold error-only branches unless the error path itself is
   triggered in hot production loops.
3. **Zero duplicates across all rounds:** No overlapping `(file, function, root cause)`
   with any finding already recorded in Rounds $1 \dots k-1$.
4. **Live empirical measurement + equivalence verification:** Run a real,
   self-contained before-vs-after benchmark matching the exact production code
   and realistic user workload scales:
   - **Rust:** `rustc -O` (release optimizations) with `std::time::Instant` + a custom counting `GlobalAlloc` measuring allocations & bytes.
   - **Python:** CPython `timeit` + `tracemalloc` measuring wall-clock ms and peak heap bytes.
   - **.NET / C#:** `dotnet -c Release` with `Stopwatch` + `GC.GetAllocatedBytesForCurrentThread()`.
   - **JS / TS:** Node `performance.now()` + `process.memoryUsage()` / V8 heap profiler.
   - **Equivalence check required:** Assert bit-exact output equality (or explicitly report max floating-point delta, e.g., `max diff < 1e-6`).
5. **Strict escalation vs. the Ghost:** In Round $k \ge 2$, each finding must
   beat the Round $1 \dots k-1$ ghost in at least one concrete user-impact
   dimension: higher asymptotic class, larger wall-clock time saved on real user
   workloads, larger memory/VRAM/GC/bandwidth savings, or hotter default-path
   frequency.

---

## Step-by-Step Procedure

### Step 1: Pin Target Repo(s) & Initialize the Single Ghost Log

1. Shallow-clone each target repo read-only into scratch space (never inside the `perf-lab` working tree) and capture its exact commit SHA:
   ```bash
   git -C /tmp/audit/<repo> rev-parse HEAD
   ```
2. Create **one unified Markdown log** (e.g., `<ecosystem>_<target>_escalating_ladder_log.md`) containing:
   - Pinned repository URL(s) and full commit SHA(s).
   - Runtime / compiler toolchain version.
   - Cumulative escalation progress table (`Round | Findings | Cumulative | Rules Added | Top Measured Win`).
   - Per-round tables with columns:
     `ID | Permalink | Function | Root Cause | Live Measurement (Speedup / Allocs / RAM) | Extracted perf-lab Rule`.

### Step 2: Run Round $k$ (1 Agent per Repo, Full Codebase)

For Round 1, there is no prior ghost. For every Round $k \ge 2$, pass the
**complete cumulative ghost log from Rounds $1 \dots k-1$** to a fresh subagent
with the prompt template below:

```markdown
You are running **Round <K> of <R>** of a Mario Kart "Race Your Ghost"
escalating performance audit on `<owner>/<repo>` at pinned commit `<SHA>`
(local read-only checkout: `<path>`).

### Track & Rules

1. Cover the **ENTIRE codebase** (every production crate/package/module — do
   not restrict yourself to leftovers).
2. Read the cumulative Ghost Log from Rounds 1..<K-1> attached below. **Zero
   duplicates** with any prior finding (same file/function/root cause).
3. **Beat the Ghost:** Every one of your **10 new findings** must be strictly
   worse, larger, or higher impact on real end users than the prior rounds'
   findings (bigger wall-clock latency saved, worse asymptotic complexity,
   larger memory/allocation/bandwidth churn, or hotter default path).
4. **Production hot paths only** — skip tests, benches, examples, docs, and
   cold one-time CLI/init paths unless startup latency is directly user-facing.
5. **Prove every finding live:** Write and run an isolated benchmark in the
   target language's release/production mode comparing the exact current code
   against your proposed optimization, asserting **output equivalence** and
   reporting exact before -> after wall time, speedup factor, allocation count,
   and peak memory/bandwidth impact.
6. Return exact GitHub permalinks using commit `<SHA>` and concrete line
   ranges, plus note any generalizable static/bytecode/symbolic rule pattern.

### Cumulative Ghost Log (Rounds 1..<K-1> — DO NOT DUPLICATE, BEAT THESE)

<paste full table of prior rounds>
```

### Step 3: Consolidate the Log & Extract Generic `perf-lab` Rules

After each round completes:

1. **Spot-check** the reported lines in the local checkout to confirm accuracy,
   non-duplication, and real user impact.
2. **Append** the round's 10 findings (per repo) to the single unified Markdown
   ghost log with verified GitHub permalinks.
3. **Extract generalizable rules** (skip one-off domain algorithms that cannot
   generalize cleanly across repos) into the appropriate `perf-lab` engine:
   - **Python:** `sidecars/python/perf_lab_python/analyzers/` (AST) + `bytecode_analyzer.py` (CPython CFG) + `rule_catalog.py`
   - **Rust:** `sidecars/rust/src/` (Tree-sitter AST + Z3 SMT symbolic rules)
   - **.NET / C#:** `sidecars/dotnet/PerfLab.DotNet/Analyzers/` (Roslyn AST) + `IlAnalyzers/` (IL bytecode)
   - **JS / TS:** `packages/commit-mined-auditor/src/index.mjs` (or specialized package) + `packages/v8-bytecode-scanner/`
4. **Write positive + zero-FP tests** for every new rule immediately before
   starting Round $k+1$.

### Step 4: Post-Ladder Blind Audit, Severity Calibration & Ship

After the final round ($k = R$):

1. Run the unified `perf-lab` CLI against:
   - The audited repo(s) to confirm the newly extracted rules fire on the real
     target issues (and surface additional instances).
   - At least one **unseen flagship repo** in the same language (e.g.,
     `openai/codex` for Rust/TS) to stress-test precision.
2. **Eliminate false positives** and **calibrate severities from a user's
   perspective:**
   - **`critical`:** Real user-visible stalls, crashes/OOMs, deadlocks,
     blocking I/O on async/UI threads, unbounded leaks, or genuine loop-carried
     $O(N^2)$ / $O(2^D)$ blowups on unbounded inputs.
   - **`high`:** Repeated hot-path overhead on unbounded loops/requests with
     clear measurable cost.
   - **`medium` / `low`:** Bounded/fixed-iteration overhead, cold paths, or
     linear temporary-allocation hints.
3. Run all quality gates and ship via Conventional Commits to `main`:
   ```bash
   pnpm check
   node --test packages/cli/test/*.test.mjs
   python3 -m unittest discover -s sidecars/python/tests -v   # if Python changed
   cargo test --manifest-path sidecars/rust/Cargo.toml        # if Rust changed
   dotnet test sidecars/dotnet/PerfLab.DotNet.slnx            # if .NET changed
   npm --prefix packages/cli pack --dry-run                   # verify 0 sidecars bundled
   ```

---

## Proven Reference Runs

- **Python 4-Repo × 5-Round Cohort Ladder** (`django`, `sqlalchemy`, `mypy`, `pandas`):
  200/200 zero-duplicate, CPython 3.12 live-measured findings (up to `4,999,216x` and `578,015x` wins) yielding **+63 generic AST + bytecode rules** (197 total Python rules).
- **Rust Single-Repo × 5-Round Ladder** (`dmtrKovalenko/fframes`):
  50/50 zero-duplicate, `rustc -O` equivalence-checked findings (up to `696x` speedup, `58x` Lottie round-trip, `209 GiB` GPU staging saved) yielding **generic Tree-sitter AST + Z3 SMT symbolic rules** subsequently blind-audited against `openai/codex`.
