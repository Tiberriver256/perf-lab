---
name: perf-lab-ecosystem-flywheel
description: >-
  Run the compounding performance-engineering flywheel on any TypeScript/JavaScript
  repository: dogfood @tiberriver256/perf-lab, fix scanner crashes and blind spots via
  5 Whys, mine git history for real merged perf commits, run two-pass swarm deep hunts
  with independent verification, distill generalizable patterns into zero-FP static rules,
  and filter findings by causal user impact.
---

# Perf-Lab Ecosystem Flywheel

Use this skill when auditing a target TypeScript/JavaScript repository for real,
user-visible performance bugs **and** extending `@tiberriver256/perf-lab` so every
new discovery permanently improves coverage across the entire ecosystem.

> **Read-only rule:** Never modify target repositories under audit unless the user
> explicitly asks to submit a patch. All tooling improvements land in `perf-lab`.

## Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> DogfoodScan: Select target repo from references/target-ecosystems.md
    DogfoodScan --> RootCauseHarden: Crashes / timeouts / blind spots
    RootCauseHarden --> DogfoodScan: 5 Whys fix + regression test

    DogfoodScan --> MineHistory: 0 crashes & <2m scan
    MineHistory --> SynthesizeRules: Extract real merged perf commits
    SynthesizeRules --> CrossRepoVet: Positive + zero-FP tests pass

    CrossRepoVet --> SynthesizeRules: False positive found (tighten AST rule)
    CrossRepoVet --> SwarmDeepHunt: Verified across >=3 repos

    SwarmDeepHunt --> IndependentVerify: Parallel two-pass hunters (10 + 10 each)
    IndependentVerify --> CausalFilter: Verify in source & rank Top 20

    CausalFilter --> SynthesizeRules: Generalizable bug class -> new rule
    CausalFilter --> ReportAndShip: User-visible impact confirmed
    ReportAndShip --> [*]: Push feat/fix/perf to main -> OIDC release
```

## Procedure

### Stage 1: Dogfood & Root-Cause Harden (`Recall`)

1. Run the unified CLI against the target repo:
   ```bash
   perf-lab /path/to/target-repo --format json --out /tmp/target-scan.json
   ```
   Use `--fast` for an initial static + V8 bytecode baseline (<15s), then run the
   symbolic pass to expose synthesis, bundling, or TypeChecker blind spots.
2. For any crash, hang, failure, or unexplained skip:
   - Run **5 Whys** to find the structural root cause (never add repo-specific hacks).
   - Fix the root cause in `perf-lab` and add a **100% self-contained regression test** (never `{ skip: ... }` — use inline/temp fixtures so every test runs locally AND in CI with **0 skips**).
   - **Hard exit gate:** Do NOT move on from Round 1 with known failures (e.g. `17/18` or `87/100`). Iterate until the target sweep hits **0 failures** with actual fixes.

### Stage 2: Git-History Performance Mining

1. Ensure enough commit history is available (deepen shallow clones if needed):
   ```bash
   git -C /path/to/target-repo log --oneline --grep="^perf\|quadratic\|O(n\|leak\|rerender\|re-render\|waterfall\|N+1" -i | head -n 60
   ```
2. Inspect 15–30 real merged `perf:` / `fix:` diffs (`git show <sha> -- ':!*test*'`).
3. Extract **generalizable, mechanical anti-patterns** (e.g. quadratic stream rescans,
   unbatched DB loops, `AbortSignal` listener leaks, unmemoized render sorts/maps,
   uncached `Ajv`/ICU allocations, serial independent awaits).

### Stage 3: Two-Pass Swarm Deep Hunt + Independent Verification

When hunting a large codebase for net-new bugs:

1. Shard the repo into 3–5 non-overlapping slices (e.g. core runtime, server/DB,
   UI/React components, build/CLI/packages).
2. Instruct each hunter to do **2 passes**:
   - **Pass 1:** Find 10 concrete, source-verified perf/leak issues (using `perf-lab`
     output + manual hot-path inspection).
   - **Pass 2:** Dig past the obvious first 10 to find 10 **deeper** architectural
     issues (N+1 queries, reactive fanout, drag/scroll jank, OOM/memory leaks,
     startup waterfalls).
3. Route all candidates to an **independent verifier** who reads the exact source
   lines, drops false positives and micro-nits, checks **expected production
   cardinality (`N`)** (dropping small-`N` internal/compiler/config loops where
   `N < 50` unless backed by a measured bottleneck), verifies **interleaved DOM
   writes** for layout-read loops (dropping read-only `getBoundingClientRect`
   loops), consolidates duplicates, and ranks the **Top 10–20**.

### Stage 4: Distill into Zero-FP Static Rules (`Precision`)

1. For every generalizable bug class from Stage 2 or Stage 3:
   - Add a high-precision AST rule in `packages/commit-mined-auditor/src/index.mjs`
     (or the owning specialized analyzer package).
   - Add **both** positive detection and zero-false-positive fixed-code tests in
     `test/commit-mined-auditor.test.mjs`.
2. Cross-repo vet the new rule across at least 3 distinct real repos.
   - Read a sample of every rule's hits in source code.
   - Tighten any rule that produces false positives until precision is ~100%.

### Stage 5: Causal UX Gate & Ship

1. Before filing issues or notifying repo owners, filter findings through the
   **causal UX & maintainer-worthiness gate**:
   - **Keep:** Visible frame drops/jank, multi-second waits/waterfalls, input/paste
     freezes, OOM/unbounded memory or listener leaks, idle battery/disk wakeups,
     or surgical high-signal fixes a maintainer of that repo would accept without
     pushback.
   - **Cut:** Sub-millisecond internal overhead, cold admin/debug-only paths,
     bounded small-`N` operations (e.g. per-component compiler passes with
     `N ~ 2–15`), and read-only layout-read loops without interleaved DOM writes.
2. Verify `perf-lab` quality gates and ship to `main` (Conventional Commits trigger
   automated `semantic-release` → npm OIDC + GitHub Release tarball):
   ```bash
   pnpm check && pnpm test
   git commit -m "feat(commit-mined-auditor): add <rule> mined from <archetype>"
   git push origin main
   ```

## Target Corpus

Read [references/target-ecosystems.md](references/target-ecosystems.md) for the
curated list of **28 giant TypeScript/JavaScript repositories** spanning distinct
architectural archetypes, along with what each repo stress-tests in `perf-lab`.
