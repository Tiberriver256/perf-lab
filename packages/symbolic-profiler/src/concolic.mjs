import { types as utilTypes } from "node:util";
import { isMultiArg, makeMultiArg } from "./shape-synthesizer.mjs";
import {
  countBodyRegexMatches,
  enrichInputWithBodyRegexes,
  solvePathCondition,
  synthesizeFromRegex,
} from "./constraint-solver.mjs";

function mutateStringValue(str, meta, strLits) {
  const out = [];
  for (const lit of strLits) {
    if (meta.methods.includes("startsWith") && !str.startsWith(lit)) {
      out.push(lit + str);
      out.push(lit + "x");
    }
    if (meta.methods.includes("endsWith") && !str.endsWith(lit)) {
      out.push(str + lit);
    }
    if (!str.includes(lit)) {
      out.push(str + lit);
      out.push(str + " " + lit + "x");
      out.push(str + lit + "x)");
    }
    if (meta.kind === "eq" || meta.kind === "neq") {
      if (str === lit) {
        out.push(lit + "_other");
      } else {
        out.push(lit);
      }
    }
  }
  if (meta.methods.includes("indexOf") && strLits.length > 0) {
    const chunk = strLits.join("foo");
    out.push(str + " " + chunk);
    for (const lit of strLits) {
      if (!str.includes(lit)) out.push(str + lit);
    }
  }
  // Regex literal synthesis using full AST regex generator
  for (const lit of meta.literals) {
    if (lit && typeof lit === "object" && typeof lit.regex === "string") {
      const syn = synthesizeFromRegex(lit.regex);
      if (syn !== null) {
        out.push(str + syn);
        if (str && !str.endsWith(syn)) {
          out.push(`${str} ${syn}`);
        }
        if (/\\s/.test(lit.regex)) {
          out.push(str + "   ");
        }
      } else if (/\\s/.test(lit.regex)) {
        out.push(str + "   ");
      } else if (/\\d|\[0-9\]/.test(lit.regex)) {
        out.push(str + "123");
      } else if (/\[a-z/i.test(lit.regex)) {
        out.push(str + "abc");
      }
    }
  }
  return out;
}

/**
 * Generic constraint-driven mutator:
 * Uses AST branchMeta (literals, methods, property names, condition text) + optional schemaHint.
 */
export function makeGenericMutator(branchMeta, schemaHint) {
  return function mutateFromBranch(input, branchId, _wantTaken) {
    const out = [];

    if (branchId === null || branchId === undefined) {
      if (schemaHint?.variants) {
        for (const variant of schemaHint.variants) out.push(variant);
      }
      return out;
    }

    const meta = branchMeta.get(branchId);
    if (!meta) return out;
    const strLits = meta.literals.filter((l) => typeof l === "string");
    const numLits = meta.literals.filter((l) => typeof l === "number");

    // Case 0: Multi-argument tuple wrapper
    if (isMultiArg(input)) {
      const args = input.args;
      const paramNames = schemaHint?.paramNames ?? [];
      const bodyHints = schemaHint?.bodyHints;
      const anyMentioned = paramNames.some((pName) => pName && meta.text.includes(pName));
      for (let i = 0; i < args.length; i++) {
        const pName = paramNames[i];
        const argVal = args[i];
        // Prioritize parameters referenced in the branch; if none are directly referenced
        // (e.g. `if (closeIdx === -1)` where `closeIdx = text.indexOf("]")`), mutate all params
        // using both branch literals and AST body literals for that param.
        const mentioned =
          !anyMentioned ||
          !pName ||
          meta.text.includes(pName) ||
          meta.literals.some((l) => l && typeof l === "object");
        if (!mentioned) continue;

        if (typeof argVal === "string") {
          const hintLits =
            pName && bodyHints?.get(pName)
              ? [...bodyHints.get(pName).literals].filter((l) => typeof l === "string")
              : [];
          const combinedLits = [...new Set([...strLits, ...hintLits])];
          for (const nextStr of mutateStringValue(argVal, meta, combinedLits)) {
            const nextArgs = args.slice();
            nextArgs[i] = nextStr;
            out.push(makeMultiArg(nextArgs));
          }
        } else if (typeof argVal === "boolean") {
          const nextArgs = args.slice();
          nextArgs[i] = !argVal;
          out.push(makeMultiArg(nextArgs));
        } else if (typeof argVal === "number") {
          for (const n of [...numLits, argVal + 1, argVal - 1]) {
            const nextArgs = args.slice();
            nextArgs[i] = n;
            out.push(makeMultiArg(nextArgs));
          }
        } else if (
          argVal &&
          typeof argVal === "object" &&
          !Array.isArray(argVal) &&
          !utilTypes.isProxy(argVal)
        ) {
          const subCandidates = mutateFromBranch(argVal, branchId, _wantTaken);
          for (const sub of subCandidates) {
            const nextArgs = args.slice();
            nextArgs[i] = sub;
            out.push(makeMultiArg(nextArgs));
          }
        }
      }
      return out;
    }

    // Case A: String input
    if (typeof input === "string") {
      return mutateStringValue(input, meta, strLits);
    }

    // Case B: Plain object input (mutate properties referenced in the branch)
    if (input && typeof input === "object" && !Array.isArray(input)) {
      const base = { ...input };
      for (const key of Object.keys(base)) {
        if (meta.text.includes(key)) {
          const val = base[key];
          if (typeof val === "boolean") {
            out.push({ ...base, [key]: !val });
          } else if (val === undefined || val === null) {
            if (/href|url/i.test(key)) {
              out.push({ ...base, [key]: "http://127.0.0.1:3000/test" });
            } else if (/host/i.test(key)) {
              out.push({ ...base, [key]: "remote.example.com" });
            } else {
              out.push({ ...base, [key]: "sym_val" });
            }
          } else if (typeof val === "string") {
            for (const lit of strLits) {
              if (lit.endsWith(":")) {
                out.push({ ...base, [key]: `${lit}//127.0.0.1:3000/path` });
              } else if (!val.includes(lit)) {
                out.push({ ...base, [key]: lit });
              }
            }
          } else if (typeof val === "number") {
            for (const n of [...numLits, val + 1, 0]) {
              if (n !== val) out.push({ ...base, [key]: n });
            }
          }
        }
      }

      // Handle URL/hostname literals when any string field looks like a URL
      if (strLits.length > 0) {
        for (const [key, val] of Object.entries(base)) {
          if (typeof val === "string" && /href|url/i.test(key)) {
            for (const lit of strLits) {
              if (lit === "http:" || lit === "https:") {
                out.push({ ...base, [key]: `${lit}//127.0.0.1:8080/a` });
              }
            }
          }
        }
      }

      if (schemaHint?.variants) {
        for (const variant of schemaHint.variants) {
          out.push(variant);
        }
      }
      return out;
    }

    return out;
  };
}

function computeTraceCost(trace) {
  return (
    trace.totalLoops * 10 +
    trace.totalCalls * 2 +
    trace.branches.length +
    (trace.totalIoOps ?? 0) * 20 +
    Math.round(trace.maxClockMs ?? 0)
  );
}

/**
 * Build a deduplicated conjunctive path condition `(b_1, b_2, ..., !b_k)`
 * for flipping branch at index `flipIndex` in `branches`.
 */
function buildConjunctivePathCondition(branches, flipIndex) {
  const seen = new Set();
  const cond = [];
  for (let i = 0; i < flipIndex; i++) {
    const b = branches[i];
    const key = `${b.id}:${b.taken ? 1 : 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cond.push({ id: b.id, taken: b.taken });
  }
  const target = branches[flipIndex];
  cond.push({ id: target.id, taken: !target.taken });
  return cond;
}

/**
 * Concolic cost-guided input synthesizer (WISE / SlowFuzz strategy):
 * - Starts from minimal seed inputs (plus any seedVariants).
 * - Evaluates both first-call and steady-state (2nd-call) cost so non-memoizable /
 *   cache-miss slow paths are ranked above cache-hit fast paths.
 * - Negates observed branches using conjunctive SMT-lite path solving first
 *   (pruning UNSAT branches and preserving earlier path constraints), falling back
 *   to `mutateFromBranch` heuristics when a branch is opaque.
 */
export function concolicSearch(
  runTrace,
  {
    initialInput,
    mutateFromBranch,
    seedVariants = [],
    maxSteps = 40,
    branchMeta = null,
    bodyRegexes = [],
    schemaHint = null,
  } = {},
) {
  const visitedPaths = new Set();
  const queue = [{ input: initialInput, depth: 0, parentCost: Number.MAX_SAFE_INTEGER }];
  for (const variant of seedVariants) {
    queue.push({ input: variant, depth: 0, parentCost: Number.MAX_SAFE_INTEGER - 1 });
  }

  let best = null;
  let unsatPruned = 0;
  let solverSolved = 0;
  const discovered = [];

  function snapshotTraceSummary(res) {
    const trace = res.trace;
    return {
      ok: res.ok,
      error: res.error ?? null,
      durationMs: res.durationMs,
      cost: computeTraceCost(trace),
      branches: trace.branches.slice(),
      sig: trace.branches.map((b) => `${b.id}:${b.taken ? 1 : 0}`).join(","),
      totalLoops: trace.totalLoops,
      totalCalls: trace.totalCalls,
      totalAwaits: trace.totalAwaits ?? 0,
      totalIoOps: trace.totalIoOps ?? 0,
      maxClockMs: trace.maxClockMs ?? 0,
      maxSerialDepth: trace.maxSerialDepth ?? 0,
      parallelBatches: trace.parallelBatches ?? 0,
      fnSelfUnits: new Map(trace.fnSelfUnits),
      fnCalls: new Map(trace.fnCalls),
    };
  }

  function combineSnapshots(input, step, firstSnap, secondSnap) {
    const pathSig =
      firstSnap.sig === secondSnap.sig ? firstSnap.sig : `${firstSnap.sig}||${secondSnap.sig}`;
    const active = secondSnap.cost >= firstSnap.cost ? secondSnap : firstSnap;
    const regexMatches = countBodyRegexMatches(input, bodyRegexes);

    return {
      firstBranches: firstSnap.branches,
      pathSig,
      record: {
        step,
        input,
        ok: firstSnap.ok && secondSnap.ok,
        error: firstSnap.error ?? secondSnap.error ?? null,
        cost: secondSnap.cost,
        firstCost: firstSnap.cost,
        steadyCost: secondSnap.cost,
        regexMatches,
        totalLoops: active.totalLoops,
        totalCalls: active.totalCalls,
        totalAwaits: active.totalAwaits,
        totalIoOps: active.totalIoOps,
        maxClockMs: active.maxClockMs,
        maxSerialDepth: active.maxSerialDepth,
        parallelBatches: active.parallelBatches,
        branchesHit: active.branches.length,
        fnSelfUnits: active.fnSelfUnits,
        fnCalls: active.fnCalls,
        durationMs: secondSnap.durationMs,
        pathSig,
      },
    };
  }

  function evaluateRecord(input, step) {
    const first = runTrace(input);
    const firstSnap = snapshotTraceSummary(first);
    // Second invocation on the same input detects WeakMap/memoization cache hits vs cache misses.
    const second = runTrace(input);
    const secondSnap = snapshotTraceSummary(second);
    return combineSnapshots(input, step, firstSnap, secondSnap);
  }

  function isBetter(candidate, currentBest) {
    if (!currentBest) return true;
    if (candidate.ok !== currentBest.ok) return candidate.ok;
    if (candidate.cost !== currentBest.cost) return candidate.cost > currentBest.cost;
    return (candidate.regexMatches ?? 0) > (currentBest.regexMatches ?? 0);
  }

  let pops = 0;
  const maxPops = maxSteps * 6;
  while (discovered.length < maxSteps && pops < maxPops && queue.length > 0) {
    pops++;
    queue.sort((a, b) => (b.parentCost ?? 0) - (a.parentCost ?? 0));
    const item = queue.shift();

    const { firstBranches, pathSig, record } = evaluateRecord(item.input, discovered.length);
    if (visitedPaths.has(pathSig)) {
      if (isBetter(record, best)) best = record;
      continue;
    }
    visitedPaths.add(pathSig);

    discovered.push(record);
    if (isBetter(record, best)) best = record;

    // Negate each observed branch to synthesize new inputs
    const seenFlip = new Set();
    if (firstBranches.length === 0) {
      const fallback = mutateFromBranch(item.input, null, true);
      for (const nextInput of fallback) {
        queue.push({ input: nextInput, depth: item.depth + 1, parentCost: record.cost });
      }
    } else {
      for (let k = 0; k < firstBranches.length; k++) {
        const b = firstBranches[k];
        const flipKey = `${b.id}:${!b.taken}`;
        if (seenFlip.has(flipKey)) continue;
        seenFlip.add(flipKey);

        if (branchMeta) {
          const pathCond = buildConjunctivePathCondition(firstBranches, k);
          const solved = solvePathCondition(pathCond, branchMeta, item.input, schemaHint);
          if (solved.unsat) {
            unsatPruned++;
            continue;
          }
          if (solved.sat && solved.changed) {
            solverSolved++;
            queue.push({
              input: solved.input,
              depth: item.depth + 1,
              parentCost: record.cost + 100,
            });
          }
        }

        // Also enqueue heuristic fallback candidates at lower priority for opaque/local-index branches
        const candidates = mutateFromBranch(item.input, b.id, !b.taken);
        for (const nextInput of candidates) {
          queue.push({ input: nextInput, depth: item.depth + 1, parentCost: record.cost });
        }
      }
    }
  }

  // Post-search body-regex enrichment: ensure body-level regexes (e.g. replaceAll(/.../g, ''))
  // are also exercised by the winning input without degrading symbolic cost!
  if (best && bodyRegexes.length > 0 && best.regexMatches < bodyRegexes.length) {
    const enrichedCandidates = enrichInputWithBodyRegexes(best.input, bodyRegexes, schemaHint);
    for (const cand of enrichedCandidates) {
      const { record } = evaluateRecord(cand, discovered.length);
      if (record.ok && isBetter(record, best)) {
        discovered.push(record);
        best = record;
      }
    }
  }

  return { best, discovered, unsatPruned, solverSolved };
}

/**
 * Async-aware concolic cost-guided input synthesizer.
 * Identical algorithm to `concolicSearch`, but `await`s each `runTrace(input)`
 * so async targets, Promises, and symbolic I/O boundaries execute cleanly without
 * interleaving trace state.
 */
export async function concolicSearchAsync(
  runTrace,
  {
    initialInput,
    mutateFromBranch,
    seedVariants = [],
    maxSteps = 40,
    branchMeta = null,
    bodyRegexes = [],
    schemaHint = null,
  } = {},
) {
  const visitedPaths = new Set();
  const queue = [{ input: initialInput, depth: 0, parentCost: Number.MAX_SAFE_INTEGER }];
  for (const variant of seedVariants) {
    queue.push({ input: variant, depth: 0, parentCost: Number.MAX_SAFE_INTEGER - 1 });
  }

  let best = null;
  let unsatPruned = 0;
  let solverSolved = 0;
  const discovered = [];

  function snapshotTraceSummary(res) {
    const trace = res.trace;
    return {
      ok: res.ok,
      error: res.error ?? null,
      durationMs: res.durationMs,
      cost: computeTraceCost(trace),
      branches: trace.branches.slice(),
      sig: trace.branches.map((b) => `${b.id}:${b.taken ? 1 : 0}`).join(","),
      totalLoops: trace.totalLoops,
      totalCalls: trace.totalCalls,
      totalAwaits: trace.totalAwaits ?? 0,
      totalIoOps: trace.totalIoOps ?? 0,
      maxClockMs: trace.maxClockMs ?? 0,
      maxSerialDepth: trace.maxSerialDepth ?? 0,
      parallelBatches: trace.parallelBatches ?? 0,
      fnSelfUnits: new Map(trace.fnSelfUnits),
      fnCalls: new Map(trace.fnCalls),
    };
  }

  async function runTraceWithCap(input, capMs = 600) {
    let timer;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            ok: false,
            error: "SYM_UNSETTLED_PROMISE: target awaits external event",
            trace: {
              branches: [],
              totalLoops: 0,
              totalCalls: 0,
              fnSelfUnits: new Map(),
              fnCalls: new Map(),
            },
            durationMs: capMs,
          }),
        capMs,
      );
      if (typeof timer.unref === "function") timer.unref();
    });
    return Promise.race([Promise.resolve(runTrace(input)), timeoutPromise]).finally(() =>
      clearTimeout(timer),
    );
  }

  async function evaluateRecord(input, step) {
    const first = await runTraceWithCap(input);
    const firstSnap = snapshotTraceSummary(first);
    const second =
      firstSnap.error && String(firstSnap.error).includes("SYM_UNSETTLED_PROMISE")
        ? first
        : await runTraceWithCap(input);
    const secondSnap = snapshotTraceSummary(second);

    const pathSig =
      firstSnap.sig === secondSnap.sig ? firstSnap.sig : `${firstSnap.sig}||${secondSnap.sig}`;
    const active = secondSnap.cost >= firstSnap.cost ? secondSnap : firstSnap;
    const regexMatches = countBodyRegexMatches(input, bodyRegexes);

    return {
      firstBranches: firstSnap.branches,
      pathSig,
      record: {
        step,
        input,
        ok: firstSnap.ok && secondSnap.ok,
        error: firstSnap.error ?? secondSnap.error ?? null,
        cost: secondSnap.cost,
        firstCost: firstSnap.cost,
        steadyCost: secondSnap.cost,
        regexMatches,
        totalLoops: active.totalLoops,
        totalCalls: active.totalCalls,
        totalAwaits: active.totalAwaits,
        totalIoOps: active.totalIoOps,
        maxClockMs: active.maxClockMs,
        maxSerialDepth: active.maxSerialDepth,
        parallelBatches: active.parallelBatches,
        branchesHit: active.branches.length,
        fnSelfUnits: active.fnSelfUnits,
        fnCalls: active.fnCalls,
        durationMs: secondSnap.durationMs,
        pathSig,
      },
    };
  }

  function isBetter(candidate, currentBest) {
    if (!currentBest) return true;
    if (candidate.ok !== currentBest.ok) return candidate.ok;
    if (candidate.cost !== currentBest.cost) return candidate.cost > currentBest.cost;
    return (candidate.regexMatches ?? 0) > (currentBest.regexMatches ?? 0);
  }

  let pops = 0;
  const maxPops = maxSteps * 6;
  while (discovered.length < maxSteps && pops < maxPops && queue.length > 0) {
    pops++;
    queue.sort((a, b) => (b.parentCost ?? 0) - (a.parentCost ?? 0));
    const item = queue.shift();

    const { firstBranches, pathSig, record } = await evaluateRecord(item.input, discovered.length);
    if (record.error && String(record.error).includes("SYM_UNSETTLED_PROMISE")) {
      discovered.push(record);
      if (isBetter(record, best)) best = record;
      break;
    }
    if (visitedPaths.has(pathSig)) {
      if (isBetter(record, best)) best = record;
      continue;
    }
    visitedPaths.add(pathSig);

    discovered.push(record);
    if (isBetter(record, best)) best = record;

    const seenFlip = new Set();
    if (firstBranches.length === 0) {
      const fallback = mutateFromBranch(item.input, null, true);
      for (const nextInput of fallback) {
        queue.push({ input: nextInput, depth: item.depth + 1, parentCost: record.cost });
      }
    } else {
      for (let k = 0; k < firstBranches.length; k++) {
        const b = firstBranches[k];
        const flipKey = `${b.id}:${!b.taken}`;
        if (seenFlip.has(flipKey)) continue;
        seenFlip.add(flipKey);

        if (branchMeta) {
          const pathCond = buildConjunctivePathCondition(firstBranches, k);
          const solved = solvePathCondition(pathCond, branchMeta, item.input, schemaHint);
          if (solved.unsat) {
            unsatPruned++;
            continue;
          }
          if (solved.sat && solved.changed) {
            solverSolved++;
            queue.push({
              input: solved.input,
              depth: item.depth + 1,
              parentCost: record.cost + 100,
            });
          }
        }

        const candidates = mutateFromBranch(item.input, b.id, !b.taken);
        for (const nextInput of candidates) {
          queue.push({ input: nextInput, depth: item.depth + 1, parentCost: record.cost });
        }
      }
    }
  }

  if (best && bodyRegexes.length > 0 && best.regexMatches < bodyRegexes.length) {
    const enrichedCandidates = enrichInputWithBodyRegexes(best.input, bodyRegexes, schemaHint);
    for (const cand of enrichedCandidates) {
      const { record } = await evaluateRecord(cand, discovered.length);
      if (record.ok && isBetter(record, best)) {
        discovered.push(record);
        best = record;
      }
    }
  }

  return { best, discovered, unsatPruned, solverSolved };
}
