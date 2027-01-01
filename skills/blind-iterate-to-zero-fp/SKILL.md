---
name: blind-iterate-to-zero-fp
description: >-
  Run a parallel, black-box false-positive elimination loop for a static/dynamic
  code analyzer CLI (such as perf-lab) against real open-source repositories.
  Spawns 4 hidden blind child threads at a time against the local CLI, verifies
  findings directly against cloned source, fixes every verified FP with unit
  regression tests, and re-runs the exact same repositories until each hits 0
  verified false positives before rotating in the next repo.
---

# Blind Iterate-to-Zero False-Positive Loop

Use this skill to drive false positives in a static, bytecode, or symbolic
analyzer CLI down to **zero** against real-world open-source repositories
without overfitting or leaking analyzer implementation details to the reviewer.

## Core Invariants

1. **Strict black-box child reviewers.** Child threads MUST NEVER read the
   analyzer's source code. They only invoke the local CLI binary as a user
   would, read its JSON report + stderr, and verify findings directly against
   the target repo's cloned source files.
2. **Iterate to zero before retiring a repo.** Never move on from a repository
   after a single fix pass. Keep re-running the exact same repository until a
   full blind pass reports **0 verified false positives** (and `0` analyzer
   runtime errors in `runs`).
3. **Keep 4 slots saturated.** Run **4 parallel hidden BB child threads** at a
   time. As soon as a repo reaches **0 verified FPs**, graduate it and fill its
   slot with the next repo in the queue (including re-auditing earlier repos).
4. **Never mutate the local CLI while blind threads are running.** Wait until
   the active batch completes (or pause spawning) before editing analyzer files,
   running tests, and committing/pushing.
5. **Fast local CLI, not npm publish per pass.** Point child threads directly at
   the local CLI entrypoint (e.g. `node /path/to/perf-lab/packages/cli/src/cli.mjs`)
   instead of publishing to npm between passes. Push verified commits to `main`
   so CI and semantic-release publish automatically.
6. **Disk-safe isolated temp directories.** Clone into `/var/tmp/perf-lab-blind/<slug>`
   (not `/tmp`, which often has a tight tmpfs quota). Each child thread deletes
   **only** its own `<slug>` directory and `<slug>-report.json` — never the
   shared parent directory.

## Loop State Machine

```mermaid
stateDiagram-v2
    [*] --> Spawn4: Pick up to 4 active repos
    Spawn4 --> WaitBatch: 4 hidden blind threads run local CLI
    WaitBatch --> StopThreads: All 4 threads report back
    StopThreads --> GraduateZero: Any repo with 0 verified FPs & 0 errors
    GraduateZero --> FixBatch: Collect remaining FPs & CLI bugs
    FixBatch --> VerifyPush: Patch rules + add regression tests + lint/typecheck + push
    VerifyPush --> Spawn4: Re-queue non-zero repos + fill graduated slots to 4
```

## Step-by-Step Procedure

### 1. Spawn 4 Parallel Blind Child Threads

Use `bb thread spawn` with `--parent-self --visibility hidden --permission-mode full --prompt-file - --json`
(resolve `--project` and `--environment` from `bb status --json` if unknown):

```bash
spawn_blind() {
  local owner_repo="$1"
  local slug="$2"
  local title="$3"
  bb thread spawn \
    --project "$BB_PROJECT_ID" \
    --environment "$BB_ENV_ID" \
    --parent-self \
    --visibility hidden \
    --permission-mode full \
    --title "$title" \
    --prompt-file - \
    --json <<EOF
You are running a **blind iterate-to-zero evaluation** of the local CLI against \`${owner_repo}\`.

STRICT RULES:
- Do NOT read any source files inside \`<analyzer-repo-path>\`. Treat the CLI strictly as a black box.
- Use \`/var/tmp/perf-lab-blind\` (not \`/tmp\`). Do NOT delete \`/var/tmp/perf-lab-blind\` itself. Only delete \`/var/tmp/perf-lab-blind/${slug}\` and \`/var/tmp/perf-lab-blind/${slug}-report.json\` when finished.

Steps:
1. \`mkdir -p /var/tmp/perf-lab-blind && rm -rf /var/tmp/perf-lab-blind/${slug} /var/tmp/perf-lab-blind/${slug}-report.json\`
2. Shallow-clone \`https://github.com/${owner_repo}.git\` into \`/var/tmp/perf-lab-blind/${slug}\` (\`git clone --depth 1\`).
3. Run the local CLI and measure wall time with Python \`time.perf_counter()\`:
   \`node <analyzer-repo-path>/packages/cli/src/cli.mjs /var/tmp/perf-lab-blind/${slug} --format json --out /var/tmp/perf-lab-blind/${slug}-report.json\`
   Capture exit code, stdout, and stderr.
4. Audit the JSON report directly against cloned source files:
   - Confirm \`runs\` has zero \`status: "error"\` entries.
   - If total findings <= 50, verify **every single finding**.
   - Otherwise verify **all** \`critical\` findings, **all** \`symbolic-profiler\` findings, and **50+** sampled \`high\`/\`medium\` findings across diverse rules.
5. Delete \`/var/tmp/perf-lab-blind/${slug}\` and \`/var/tmp/perf-lab-blind/${slug}-report.json\` and verify they are gone.
6. Reply with:
   - **1. Run Summary** (exit code, wall time, \`summary.totalMs\`, total findings & severity breakdown, \`runs\` error count, symbolic stats, top rules)
   - **2. False Positives** (EXPLICITLY state "0 verified false positives" if none; otherwise exact rule, file:line, verbatim snippet, and concrete proof)
   - **3. Confirmed Real Issues** (brief summary)
   - **4. CLI UX / Report Bugs** (only if any remain)
EOF
}
```

End your turn after spawning so the system wakes you reactively as each thread finishes.

### 2. Stop Finished Threads & Triage

Once all 4 threads in the wave complete:

1. Stop every finished hidden thread cleanly:
   ```bash
   for id in $THREAD_IDS; do bb thread stop "$id" --json >/dev/null 2>&1 || true; done
   ```
2. Pull latest `origin/main` (`git pull --rebase origin main`) before editing.
3. Classify each repo:
   - **Graduated (0 FPs + 0 analyzer errors):** Mark done; replace its slot in the next wave with the next ungraduated repo.
   - **Needs another pass (>=1 FP or analyzer error):** Keep in the active 4-repo set for the next pass.

### 3. Fix Root Causes + Add Regression Tests

For every verified FP and CLI UX/crash bug:

1. **Fix the general root cause**, never a repo-name hardcode (e.g., trace callback identifiers, stop loop recursion at `ts.isFunctionLike`, recognize `cloneNode` detached writes, skip prototype-pollution-safe `Object.defineProperty` on `Object.entries`, require awaited `.get()` for R2).
2. **Preserve true positives:** Verify existing positive unit tests still fire.
3. **Add a regression test** containing minimal repros of every fixed FP (and asserting `status === "ok"` on every analyzer run).
4. **Verify before committing:**
   ```bash
   npx oxfmt packages/
   node --test packages/cli/test/false-positives-regression.test.mjs <affected-package-tests>
   npx oxlint --quiet packages/
   npm run format:check
   npm run typecheck
   ```
5. **Commit and push** with a conventional commit (`git pull --rebase origin main && git push origin main`).

### 4. Launch the Next Pass Immediately

Re-spawn the non-zero repos (with an incremented slug like `<repo>-p2`, `<repo>-p3`) plus new/older repos to keep **4 threads running at all times**, and repeat until every target repo graduates at **0 verified false positives**.

## Common Pitfalls to Avoid

- **Silent analyzer crashes:** Always surface `status: "error"` runs on stderr and assert `status === "ok"` in regression tests so a typo (e.g. undefined `walk`/`visit`) never silently zeroes out an analyzer.
- **Over-broad `edit_file` targets:** Ensure replacement targets include unique surrounding context so a guard isn't accidentally applied to a second rule in a large monolith file.
- **Missing function-boundary resets:** Any AST walker tracking `inLoop` MUST reset `inLoop = false` when entering `ts.isFunctionLike(node)` so closures defined inside a loop aren't mistaken for loop-body executions.
- **Shared `/tmp` quota exhaustion:** Large monorepos (`remotion`, `storybook`, `angular`, `backstage`) can fill tmpfs `/tmp` when 4 clones run concurrently; always use `/var/tmp/perf-lab-blind`.
