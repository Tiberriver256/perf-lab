import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  IntervalDomain,
  LinearConstraintSystem,
  StringDomain,
  concolicSearch,
  extractDefUseMap,
  loadInstrumentedModule,
  makeGenericMutator,
  makeMultiArg,
  profileTarget,
  synthesizeFromRegex,
  synthesizeNonMatchingFromRegex,
} from "../src/index.mjs";

test("synthesizeFromRegex handles real-world regexes including negated classes, quantifiers, groups, alternations, and anchors", () => {
  const cases = [
    /,\s*sources\/[^\s,)]+/g,
    /\bancestry\b/i,
    /\s{2,}/g,
    /^[a-z0-9_.-]+@[a-z]+\.(com|org)$/,
    /^\d{4}-\d{2}-\d{2}$/,
    /^diff --git a\/\w+ b\/\w+$/,
    /[\s,;:-]+$/,
  ];

  for (const re of cases) {
    const syn = synthesizeFromRegex(re);
    assert.ok(typeof syn === "string", `expected string for ${re}`);
    const testRe = new RegExp(re.source, re.flags.replace(/[gy]/g, ""));
    assert.equal(testRe.test(syn), true, `synthesized ${JSON.stringify(syn)} should match ${re}`);

    const nonMatch = synthesizeNonMatchingFromRegex(re);
    assert.equal(
      testRe.test(nonMatch),
      false,
      `non-matching ${JSON.stringify(nonMatch)} should NOT match ${re}`,
    );
  }
});

test("IntervalDomain solves conjunctive bounds, exclusions, and detects UNSAT", () => {
  // x > 10 && x < 20 -> 15
  const d1 = new IntervalDomain().addBound(">", 10).addBound("<", 20);
  const r1 = d1.solve();
  assert.equal(r1.sat, true);
  assert.ok(r1.value > 10 && r1.value < 20);
  assert.equal(r1.value, 15);

  // x >= 10 && x <= 10 -> 10
  const d2 = new IntervalDomain().addBound(">=", 10).addBound("<=", 10);
  assert.deepEqual(d2.solve(), { sat: true, value: 10 });

  // x > 10 && x < 10 -> UNSAT
  const d3 = new IntervalDomain().addBound(">", 10).addBound("<", 10);
  assert.equal(d3.isUnsat(), true);
  assert.equal(d3.solve().sat, false);

  // x >= 5 && x <= 5 && x !== 5 -> UNSAT
  const d4 = new IntervalDomain().addBound(">=", 5).addBound("<=", 5).addBound("!==", 5);
  assert.equal(d4.isUnsat(), true);
  assert.equal(d4.solve().sat, false);
});

test("LinearConstraintSystem solves 2-variable linear & array-length relations and detects UNSAT", () => {
  // arr.length >= 3 && idx >= 0 && idx < arr.length - 1
  const sys1 = new LinearConstraintSystem();
  sys1.addBound("arr.length", ">=", 3);
  sys1.addBound("idx", ">=", 0);
  // idx - arr.length < -1
  sys1.addRelation(
    "<",
    [
      { var: "idx", coeff: 1 },
      { var: "arr.length", coeff: -1 },
    ],
    -1,
  );
  const r1 = sys1.solve();
  assert.equal(r1.sat, true);
  const arrLen = r1.values.get("arr.length");
  const idx = r1.values.get("idx");
  assert.ok(arrLen >= 3, `arr.length=${arrLen}`);
  assert.ok(idx >= 0 && idx < arrLen - 1, `idx=${idx}, arr.length=${arrLen}`);

  // a + b === 100 && a > 10 && a < 20
  const sys2 = new LinearConstraintSystem();
  sys2.addBound("a", ">", 10);
  sys2.addBound("a", "<", 20);
  sys2.addRelation(
    "===",
    [
      { var: "a", coeff: 1 },
      { var: "b", coeff: 1 },
    ],
    100,
  );
  const r2 = sys2.solve();
  assert.equal(r2.sat, true);
  const a = r2.values.get("a");
  const b = r2.values.get("b");
  assert.ok(a > 10 && a < 20);
  assert.equal(a + b, 100);

  // UNSAT: a + b === 100 && a > 60 && b > 60
  const sys3 = new LinearConstraintSystem();
  sys3.addBound("a", ">", 60);
  sys3.addBound("b", ">", 60);
  sys3.addRelation(
    "===",
    [
      { var: "a", coeff: 1 },
      { var: "b", coeff: 1 },
    ],
    100,
  );
  assert.equal(sys3.solve().sat, false);
});

test("StringDomain composes conjunctive prefix, includes, regex, suffix, and detects conflicts", () => {
  const sd = new StringDomain()
    .addStartsWith("sources/")
    .addMatchesRegex(/\bancestry\b/i)
    .addIncludes("1920")
    .addEndsWith(".yaml")
    .addNotIncludes("forbidden");

  const res = sd.solve();
  assert.equal(res.sat, true);
  assert.ok(res.value.startsWith("sources/"));
  assert.ok(/\bancestry\b/i.test(res.value));
  assert.ok(res.value.includes("1920"));
  assert.ok(res.value.endsWith(".yaml"));
  assert.ok(!res.value.includes("forbidden"));

  // Conflicting prefixes -> UNSAT
  const unsatPrefix = new StringDomain().addStartsWith("abc").addStartsWith("xyz");
  assert.equal(unsatPrefix.isUnsat(), true);
  assert.equal(unsatPrefix.solve().sat, false);

  // Contradictory length bounds -> UNSAT
  const unsatLen = new StringDomain().addMinLen(10).addMaxLen(5);
  assert.equal(unsatLen.isUnsat(), true);
  assert.equal(unsatLen.solve().sat, false);
});

test("extractDefUseMap resolves local const aliases back to root parameters/properties", () => {
  const src = `
    export function check(change: { diff: string }) {
      const patch = change.diff;
      const trimmed = patch.trimEnd();
      const len = trimmed.length;
      if (len > 5 && trimmed.startsWith("diff --git")) {
        return true;
      }
      return false;
    }
  `;
  const map = extractDefUseMap(src, "check.ts");
  const env = map.get("check");
  assert.ok(env);
  assert.equal(env.get("patch").kind, "prop");
  assert.equal(env.get("patch").prop, "diff");
  assert.equal(env.get("trimmed").kind, "methodCall");
  assert.equal(env.get("trimmed").method, "trimEnd");
  assert.equal(env.get("len").kind, "prop");
  assert.equal(env.get("len").prop, "length");
});

test("concolicSearch with SMT-lite solver preserves conjunctive path constraints and solves linear + def-use guards", () => {
  const src = `
    export function guardedWork(a: number, b: number, tag: string): number {
      const trimmed = tag.trim();
      const len = trimmed.length;
      if (a > 10 && a < 20 && a + b === 100) {
        if (len >= 8 && trimmed.startsWith("srv_") && !trimmed.includes("bad") && trimmed.endsWith("_ok")) {
          let total = 0;
          for (let i = 0; i < 40; i++) total += a + b + i;
          return total;
        }
      }
      return 0;
    }
  `;
  const inst = loadInstrumentedModule(src, "guarded-work.ts");
  const schemaHint = { paramNames: ["a", "b", "tag"] };

  const search = concolicSearch(
    (inp) => {
      inst.resetTrace();
      inst.exports.guardedWork(...inp.args);
      return { trace: inst.trace, ok: true, error: null, durationMs: 0 };
    },
    {
      initialInput: makeMultiArg([0, 0, ""]),
      mutateFromBranch: makeGenericMutator(inst.branchMeta, schemaHint),
      branchMeta: inst.branchMeta,
      schemaHint,
      maxSteps: 30,
    },
  );

  const [a, b, tag] = search.best.input.args;
  assert.ok(a > 10 && a < 20, `expected 10 < a < 20, got a=${a}`);
  assert.equal(a + b, 100, `expected a + b === 100, got ${a} + ${b}`);
  assert.ok(tag.trim().startsWith("srv_"), `expected startsWith srv_, got ${JSON.stringify(tag)}`);
  assert.ok(tag.trim().endsWith("_ok"), `expected endsWith _ok, got ${JSON.stringify(tag)}`);
  assert.ok(!tag.includes("bad"));
  assert.ok(tag.trim().length >= 8);
  assert.ok(search.best.totalLoops >= 40, "should reach the 40-iteration slow loop");
  assert.ok(search.solverSolved > 0, "SMT-lite solver should have solved constraints");
});

test("def-use + regex + conjunctive solver reaches deep branches in formatPublicProvenance and formatPublicCitation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-public-display-"));
  try {
    const file = path.join(tmpDir, "publicDisplay.ts");
    const src = `
export function formatPublicProvenance(provenance?: string): string {
  const trimmed = provenance?.trim() ?? "";
  if (!trimmed) return "Unknown Source";
  if (trimmed.startsWith("sources/") && /\\bancestry\\b/i.test(trimmed)) {
    return "Ancestry Family Archive";
  }
  if (trimmed.startsWith("sources/")) {
    return "Archive Record";
  }
  return trimmed;
}

export function formatPublicCitation(citation: string): string {
  let out = citation.replace(/,\\s*sources\\/[^\\s,)]+/g, "");
  if (out.includes("(sources/")) {
    out = out.replace(/\\(sources\\/[^)]+\\)/g, "(archive)");
  }
  return out.trim();
}
`;
    fs.writeFileSync(file, src, "utf8");

    // 1. formatPublicProvenance: `const trimmed = provenance?.trim() ?? ''` + `trimmed.startsWith('sources/') && /\bancestry\b/i.test(trimmed)`
    const inst = loadInstrumentedModule(src, "publicDisplay.ts");
    const schemaHint = { paramNames: ["provenance"] };
    const search = concolicSearch(
      (inp) => {
        inst.resetTrace();
        inst.exports.formatPublicProvenance(inp);
        return { trace: inst.trace, ok: true, error: null, durationMs: 0 };
      },
      {
        initialInput: "",
        mutateFromBranch: makeGenericMutator(inst.branchMeta, schemaHint),
        branchMeta: inst.branchMeta,
        schemaHint,
        maxSteps: 20,
      },
    );

    const hitAncestry = search.discovered.some(
      (r) => inst.exports.formatPublicProvenance(r.input) === "Ancestry Family Archive",
    );
    assert.equal(
      hitAncestry,
      true,
      "should synthesize input matching startsWith('sources/') && /\\bancestry\\b/i",
    );

    // 2. formatPublicCitation: body regex /,\s*sources\/[^\s,)]+/g should be matched by winning input!
    const res = await profileTarget({
      file,
      exportName: "formatPublicCitation",
      smallNs: [16, 32, 64],
      largeN: 200,
      calibrationDurationMs: 40,
    });
    assert.equal(
      /,\s*sources\/[^\s,)]+/.test(res.concolic.bestInput),
      true,
      `formatPublicCitation bestInput ${JSON.stringify(res.concolic.bestInput)} should match /,\\s*sources\\/[^\\s,)]+/`,
    );
    assert.equal(
      res.concolic.bestInput.includes("(sources/"),
      true,
      `formatPublicCitation bestInput should also preserve (sources/ parenthetical`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
