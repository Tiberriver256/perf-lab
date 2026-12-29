import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fuzzMutate, fuzzScaling, scanRegexRedos } from "../src/index.mjs";

test("fuzzScaling distinguishes O(N^2) from O(N)", () => {
  const results = fuzzScaling(
    [
      {
        name: "linear",
        buildInput: (n) => Array.from({ length: n }, (_, i) => i),
        run: (arr) => arr.reduce((a, b) => a + b, 0),
      },
      {
        name: "quadratic",
        buildInput: (n) => Array.from({ length: n }, (_, i) => i),
        run: (arr) => {
          let sum = 0;
          for (let i = 0; i < arr.length; i++) {
            for (let j = 0; j < arr.length; j++) sum += (arr[i] ^ arr[j]) & 1;
          }
          return sum;
        },
      },
    ],
    { sizes: [400, 1200, 3600], runs: 3, warmup: 2, minSlowMs: 2 },
  );

  const quad = results.find((r) => r.name === "quadratic");
  const lin = results.find((r) => r.name === "linear");
  assert.ok(quad.alpha >= 1.5, `expected quadratic alpha >= 1.5, got ${quad.alpha}`);
  assert.equal(quad.superlinear, true);
  assert.equal(lin.superlinear, false);
});

test("fuzzMutate discovers slow repeated inputs", () => {
  const res = fuzzMutate(
    {
      name: "repeatScan",
      seeds: ["a"],
      dictionary: ["[a](", "x"],
      maxLen: 512,
      run: (s) => {
        let count = 0;
        for (let i = 0; i < s.length; i++) {
          if (s[i] === "[") count += s.slice(i).indexOf(")");
        }
        return count;
      },
    },
    { iterations: 80 },
  );
  assert.ok(res.bestLen > 1);
  assert.ok(res.bestMs >= 0);
});

test("scanRegexRedos detects catastrophic backtracking regex", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perffuzz-redos-"));
  try {
    fs.writeFileSync(path.join(dir, "evil.ts"), "export const evil = /(a+)+$/;\n");
    const res = scanRegexRedos(dir, { thresholdMs: 2 });
    assert.equal(res.regexCandidates, 1);
    assert.equal(res.findings.length, 1);
    assert.match(res.findings[0].pattern, /\(a\+\)\+\$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
