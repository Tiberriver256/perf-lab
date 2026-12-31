---
name: perf-lab-ecosystem-flywheel
description: >-
  Run the compounding performance-engineering flywheel on any TypeScript/JavaScript
  or .NET/C# repository: dogfood @tiberriver256/perf-lab (including zero-bloat
  language sidecars), fix scanner crashes and blind spots via 5 Whys, mine git
  history for real merged perf commits, run two-pass swarm deep hunts with
  independent verification, distill generalizable patterns into zero-FP static/IL
  rules, and filter findings by causal user impact.
---

# Perf-Lab Ecosystem Flywheel

Use this skill when auditing a target TypeScript/JavaScript or .NET/C# repository
for real, user-visible performance bugs **and** extending `@tiberriver256/perf-lab`
so every new discovery permanently improves coverage across the entire ecosystem.

> **Read-only rule:** Never modify target repositories under audit unless the user
> explicitly asks to submit a patch. All tooling improvements land in `perf-lab`.

> **Zero-bloat CLI rule:** `@tiberriver256/perf-lab` remains a single unified npm
> CLI (`perf-lab`), and the npm download MUST stay lean. Non-JS language engines
> (such as the .NET Roslyn + IL + symbolic sidecar) live under `sidecars/<lang>/`
> (excluded from npm `files`), invoked via a tiny pure-Node bridge (`packages/<lang>-bridge`)
> that resolves a cached GitHub Release binary, `dotnet tool`, or local SDK build
> on demand — only when scanning a repository of that language.

## Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> DogfoodScan: Select target repo (TS/JS or .NET corpus)
    DogfoodScan --> RootCauseHarden: Crashes / timeouts / blind spots
    RootCauseHarden --> DogfoodScan: 5 Whys fix + regression test

    DogfoodScan --> MineHistory: 0 crashes & <2m scan
    MineHistory --> SynthesizeRules: Extract real merged perf commits
    SynthesizeRules --> CrossRepoVet: Positive + zero-FP tests pass

    CrossRepoVet --> SynthesizeRules: False positive found (tighten AST/IL rule)
    CrossRepoVet --> SwarmDeepHunt: Verified across >=3 repos

    SwarmDeepHunt --> IndependentVerify: Parallel two-pass hunters (10 + 10 each)
    IndependentVerify --> CausalFilter: Verify in source & rank Top 20

    CausalFilter --> SynthesizeRules: Generalizable bug class -> new rule
    CausalFilter --> ReportAndShip: User-visible impact confirmed
    ReportAndShip --> [*]: Push feat/fix/perf to main -> OIDC release
```

## Multi-Language Analysis Layers

| Layer                         | TypeScript / JavaScript (`packages/*`)                               | .NET / C# (`sidecars/dotnet` via `packages/dotnet-bridge`)                                                                                                       |
| ----------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Static AST / Syntax**       | `@swc/core` / TS AST (`commit-mined-auditor`, specialized analyzers) | Roslyn `CSharpSyntaxTree` (zero-build full C# 12/13/14 syntax + control-flow rules)                                                                              |
| **Bytecode / IL (Zero-Exec)** | V8 Ignition bytecode (`v8-bytecode-scanner`)                         | `System.Reflection.Metadata` + `PEReader` IL disassembler (boxing `box` in loops, closure `<>c__DisplayClass` allocs, `params` arrays, `callvirt`/struct copies) |
| **Semantic / Compiled**       | TypeScript `TypeChecker`                                             | Roslyn `CSharpCompilation` / `SemanticModel` & Reflection (`MetadataLoadContext`)                                                                                |
| **Dynamic / Symbolic**        | Concolic scaling profiler ($\alpha$, serial I/O DAG)                 | Scaling + allocation harness ($\alpha_{\text{cpu}}$ & `GC.GetAllocatedBytesForCurrentThread()` $\alpha_{\text{alloc}}$)                                          |

## Procedure

### Stage 1: Dogfood & Root-Cause Harden (`Recall`)

1. Run the unified CLI against the target repo:
   ```bash
   perf-lab /path/to/target-repo --format json --out /tmp/target-scan.json
   ```
   - For **TS/JS repos**: run the full unified scan (or `--no-symbolic` if isolating static + V8 bytecode first)
     (<15s), then run the symbolic pass to expose synthesis, bundling, or TypeChecker
     blind spots.
   - For **.NET/C# repos**: `perf-lab` auto-detects `.sln`/`.slnx`/`.csproj`/`.cs`
     and invokes the .NET sidecar (or pass `--dotnet-only` / `--lang dotnet`).
     Pass `--dotnet-il` (default when compiled assemblies exist under `bin/` or
     `artifacts/`) to run IL bytecode inspection alongside Roslyn syntax rules.
2. For any crash, hang, failure, or unexplained skip:
   - Run **5 Whys** to find the structural root cause (never add repo-specific hacks).
   - Fix the root cause in `perf-lab` (or `sidecars/dotnet`) and add a **100% self-contained
     regression test** (never `{ skip: ... }` — use inline/temp fixtures so every
     test runs locally AND in CI with **0 skips**).
   - **Hard exit gate:** Do NOT move on from Round 1 with known failures (e.g. `17/18`
     or `87/100`). Iterate until the target sweep hits **0 failures** with actual fixes.

### Stage 2: Git-History Performance Mining

1. Ensure enough commit history is available (deepen shallow clones if needed):
   - **TS/JS repos (conventional commits + keywords):**
     ```bash
     git -C /path/to/target-repo log --oneline --grep="^perf\|quadratic\|O(n\|leak\|rerender\|re-render\|waterfall\|N+1" -i | head -n 60
     ```
   - **.NET/C# repos (allocation, boxing, LINQ, Span, async, EF/Kestrel keywords):**
     ```bash
     git -C /path/to/target-repo log --oneline --grep="perf\|alloc\|boxing\|quadratic\|O(n\|closure\|StringBuilder\|ArrayPool\|Span<\|LINQ\|leak\|avoid\|pool\|cache\|async" -i | head -n 80
     ```
2. Inspect 15–30 real merged perf/allocation diffs (`git show <sha> -- ':!*test*' ':!*Test*'`).
3. Extract **generalizable, mechanical anti-patterns**:
   - **TS/JS:** quadratic stream rescans, unbatched DB loops, `AbortSignal` listener
     leaks, unmemoized render sorts/maps, uncached `Ajv`/ICU allocations, serial awaits.
   - **.NET/C#:** LINQ `.Count() > 0` / `.ToList()` / `.ToArray()` inside loops,
     `string` concatenation (`+=`) in loops instead of `StringBuilder`/`ValueStringBuilder`,
     `new Regex(...)` without `Compiled`/`[GeneratedRegex]` in hot paths/loops,
     `async` sync-over-async (`.Result` / `.Wait()` / `.GetAwaiter().GetResult()`),
     `lock` / `SemaphoreSlim` held across `await` or I/O, EF Core N+1 / missing
     `AsNoTracking` / uncompiled queries / `IEnumerable` client evaluation, closure
     captures in loops or hot delegates, `Enum.HasFlag` / value-type boxing in IL,
     redundant `ToLower()`/`ToUpper()` for string comparisons instead of
     `StringComparison.OrdinalIgnoreCase`, `params` array allocations in loops,
     unpooled `new byte[...]` buffers in loops, `Task.Run` wrapping sync work in
     ASP.NET request paths, `HttpClient` instantiation in loops/methods instead of
     `IHttpClientFactory`, missing `CancellationToken` forwarding.

### Stage 3: Two-Pass Swarm Deep Hunt + Independent Verification

When hunting a large codebase for net-new bugs:

1. Shard the repo into 3–5 non-overlapping slices:
   - **TS/JS:** core runtime, server/DB, UI/React components, build/CLI/packages.
   - **.NET/C#:** query/compiler pipeline, HTTP/transport/Kestrel, change-tracking/state,
     DI/middleware/serialization, diagnostics/logging/tooling.
2. Instruct each hunter to do **2 passes**:
   - **Pass 1:** Find 10 concrete, source-verified perf/alloc/leak issues (using
     `perf-lab` output + manual hot-path inspection).
   - **Pass 2:** Dig past the obvious first 10 to find 10 **deeper** architectural
     issues (N+1 queries, hidden IL boxing/closures, GC Gen2/LOH pressure, lock
     contention, thread-pool starvation, reactive fanout, startup waterfalls).
3. Route all candidates to an **independent verifier** who reads the exact source
   lines, drops false positives and micro-nits, checks **expected production
   cardinality (`N`)** (dropping small-`N` internal/compiler/config loops where
   `N < 50` unless backed by a measured bottleneck), verifies **interleaved DOM
   writes** for layout-read loops (dropping read-only `getBoundingClientRect`
   loops), consolidates duplicates, and ranks the **Top 10–20**.

### Stage 4: Distill into Zero-FP Static & IL Rules (`Precision`)

1. For every generalizable bug class from Stage 2 or Stage 3:
   - **TS/JS:** Add a high-precision AST rule in `packages/commit-mined-auditor/src/index.mjs`
     (or the owning specialized analyzer package) with positive + zero-FP tests in
     `test/commit-mined-auditor.test.mjs`.
   - **.NET/C#:** Add a high-precision Roslyn syntax/semantic rule in
     `sidecars/dotnet/PerfLab.DotNet/Analyzers/` (or an IL bytecode rule in
     `sidecars/dotnet/PerfLab.DotNet/IlAnalyzers/`) with **both** positive detection
     and zero-false-positive fixed-code tests in `sidecars/dotnet/PerfLab.DotNet.Tests/`.
     Register fix hints in `packages/cli/src/index.mjs` (or return `fix` directly
     from the sidecar) so unified `text`/`markdown`/`sarif` reports are complete.
2. Cross-repo vet the new rule across at least 3 distinct real repos (or at least 2
   giant repos during bootstrap, expanding to >=3 as waves progress).
   - Read a sample of every rule's hits in source code.
   - Tighten any rule that produces false positives until precision is ~100%.

### Stage 5: Causal UX Gate & Ship

1. Before filing issues or notifying repo owners, filter findings through the
   **causal UX & maintainer-worthiness gate**:
   - **Keep:** Visible frame drops/jank, multi-second waits/waterfalls, request
     tail-latency spikes (p99 GC pauses / LOH allocations / thread-pool starvation),
     input/paste freezes, OOM/unbounded memory or listener leaks, idle battery/disk
     wakeups, or surgical high-signal fixes a maintainer of that repo would accept
     without pushback.
   - **Cut:** Sub-millisecond one-time startup/cold-path overhead, cold admin/debug/
     CLI-only paths, design-time/scaffolding code, bounded small-`N` operations
     (e.g. per-component compiler passes with `N ~ 2–15`), and read-only layout-read
     loops without interleaved DOM writes.
2. Verify `perf-lab` quality gates and ship to `main` (Conventional Commits trigger
   automated `semantic-release` -> npm OIDC + GitHub Release tarball):
   ```bash
   pnpm check && pnpm test
   dotnet test sidecars/dotnet/PerfLab.DotNet.slnx   # when sidecars/dotnet changed
   git commit -m "feat(dotnet): add <rule> mined from <archetype>"
   git push origin main
   ```

## Target Corpora

- **TypeScript / JavaScript:** Read [references/target-ecosystems.md](references/target-ecosystems.md)
  for the curated list of **28 giant TypeScript/JavaScript repositories** spanning
  distinct architectural archetypes, along with what each repo stress-tests in `perf-lab`.
- **.NET / C#:** Read [references/dotnet-target-ecosystems.md](references/dotnet-target-ecosystems.md)
  for the curated list of **15 performance-obsessed .NET repositories** spanning 15
  archetypes (starting with `dotnet/efcore`, `dotnet/aspnetcore`, and `dotnet/runtime`).
