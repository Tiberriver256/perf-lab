import test from "node:test";
import assert from "node:assert/strict";
import {
  loadInstrumentedModule,
  loadUninstrumentedModule,
  concolicSearch,
  makeGenericMutator,
  fitPowerLaw,
  measureParametricScaling,
  captureRealV8Profile,
  projectV8Profile,
  validateCpuProfile,
  profileTarget,
} from "../src/index.mjs";

test("instrumentSource decomposes && and || branches and tracks loops/functions", () => {
  const src = `
    export function guardedLoop(a: boolean, b: boolean, items: number[]): number {
      if (!a || !b) return 0;
      let sum = 0;
      for (const x of items) {
        if (x > 0 && x < 100) sum += x;
      }
      return sum;
    }
  `;
  const inst = loadInstrumentedModule(src, "guarded.ts");
  assert.ok(inst.branchMeta.size >= 4, "should decompose && and || into distinct branch IDs");

  inst.resetTrace();
  assert.equal(inst.exports.guardedLoop(false, true, [1, 2, 3]), 0);
  const shortCircuitBranches = inst.trace.branches.length;

  inst.resetTrace();
  assert.equal(inst.exports.guardedLoop(true, true, [1, 2, 3]), 6);
  assert.equal(inst.trace.totalLoops, 3);
  assert.ok(inst.trace.branches.length > shortCircuitBranches);
  assert.ok((inst.trace.fnSelfUnits.get("guardedLoop") ?? 0) > 15);
});

test("concolicSearch discovers cache-miss slow path over WeakMap cache-hit fast path", () => {
  const src = `
    const cache = new WeakMap<object, boolean>();
    function expensiveCheck(a: { v: string }, b: { v: string }): boolean {
      let acc = 0;
      for (let i = 0; i < 8; i++) acc += a.v.length + b.v.length;
      return a.v === b.v && acc >= 0;
    }
    export function checkRow(args: { prev: { v: string }; next: { v: string } }): boolean {
      if (cache.has(args.next)) return true;
      const same = expensiveCheck(args.prev, args.next);
      if (same) {
        cache.set(args.next, true);
        return true;
      }
      return false;
    }
  `;
  const inst = loadInstrumentedModule(src, "cache-miss.ts");
  const sameVariant = { prev: { v: "same" }, next: { v: "same" } };
  const diffVariant = { prev: { v: "same" }, next: { v: "diff" } };

  const search = concolicSearch(
    (inp) => {
      inst.resetTrace();
      inst.exports.checkRow(inp);
      return { trace: inst.trace, ok: true, error: null, durationMs: 0 };
    },
    {
      initialInput: sameVariant,
      seedVariants: [diffVariant],
      mutateFromBranch: makeGenericMutator(inst.branchMeta),
      maxSteps: 10,
    },
  );

  assert.equal(search.best.input.next.v, "diff", "steady-state cost should select cache-miss path");
  assert.ok(search.best.steadyCost > 30);
});

test("fitPowerLaw recovers linear and quadratic exponents with high R^2", () => {
  const linear = fitPowerLaw([
    { n: 16, val: 32 },
    { n: 32, val: 64 },
    { n: 64, val: 128 },
  ]);
  assert.ok(Math.abs(linear.alpha - 1.0) < 0.01);
  assert.ok(linear.r2 > 0.999);

  const quad = fitPowerLaw([
    { n: 10, val: 100 },
    { n: 20, val: 400 },
    { n: 40, val: 1600 },
  ]);
  assert.ok(Math.abs(quad.alpha - 2.0) < 0.01);
  assert.ok(quad.r2 > 0.999);
});

test("measureParametricScaling computes distinct per-function alpha_f values", () => {
  const src = `
    function linearPass(arr: number[]): number {
      let s = 0;
      for (let i = 0; i < arr.length; i++) s += arr[i];
      return s;
    }
    function quadraticPass(arr: number[]): number {
      let s = 0;
      for (let i = 0; i < arr.length; i++) {
        for (let j = 0; j < arr.length; j++) {
          s += arr[i] + arr[j];
        }
      }
      return s;
    }
    export function mixed(arr: number[]): number {
      return linearPass(arr) + quadraticPass(arr);
    }
  `;
  const inst = loadInstrumentedModule(src, "mixed.ts");
  const scaling = measureParametricScaling({
    inst,
    instFn: inst.exports.mixed,
    invoke: (fn, inp) => fn(inp),
    templateInput: [1],
    scaleSymbolicInput: (_tmpl, n) => Array.from({ length: n }, (_, i) => i),
    smallNs: [8, 16, 32],
  });

  const linAlpha = scaling.fnAlphas.get("linearPass")?.alpha;
  const quadAlpha = scaling.fnAlphas.get("quadraticPass")?.alpha;
  assert.ok(Math.abs(linAlpha - 1.0) < 0.05, `expected linearPass alpha ~1.0, got ${linAlpha}`);
  assert.ok(Math.abs(quadAlpha - 2.0) < 0.1, `expected quadraticPass alpha ~2.0, got ${quadAlpha}`);
  assert.ok(
    scaling.globalAlpha > 1.7,
    `expected globalAlpha dominated by quadratic, got ${scaling.globalAlpha}`,
  );
});

test("projectV8Profile projects per-frame native and JS frames and emits valid .cpuprofile", () => {
  const rawProfile = {
    startTime: 1000,
    endTime: 1300,
    nodes: [
      {
        id: 1,
        callFrame: {
          functionName: "(root)",
          scriptId: "0",
          url: "",
          lineNumber: -1,
          columnNumber: -1,
        },
        hitCount: 0,
        children: [2, 3],
      },
      {
        id: 2,
        callFrame: {
          functionName: "linearStage",
          scriptId: "1",
          url: "app.ts",
          lineNumber: 1,
          columnNumber: 0,
        },
        hitCount: 2,
        children: [4],
      },
      {
        id: 3,
        callFrame: {
          functionName: "quadStage",
          scriptId: "1",
          url: "app.ts",
          lineNumber: 10,
          columnNumber: 0,
        },
        hitCount: 1,
        children: [5],
      },
      {
        id: 4,
        callFrame: {
          functionName: "URL.parse",
          scriptId: "0",
          url: "node:internal/url",
          lineNumber: 1,
          columnNumber: 0,
        },
        hitCount: 2,
      },
      {
        id: 5,
        callFrame: {
          functionName: "JSON.stringify",
          scriptId: "0",
          url: "",
          lineNumber: -1,
          columnNumber: -1,
        },
        hitCount: 1,
      },
    ],
    samples: [4, 4, 5],
    timeDeltas: [100, 100, 100],
  };

  const fnAlphas = new Map([
    ["linearStage", { alpha: 1.0, callAlpha: 1.0, isOpaqueWrapper: false, maxUnits: 50 }],
    ["quadStage", { alpha: 2.0, callAlpha: 1.0, isOpaqueWrapper: false, maxUnits: 500 }],
  ]);

  // Scale 10x (calN=10 -> largeN=100):
  // URL.parse (child of linearStage, alpha=1): 100*10 = 1000 each (2000 total)
  // JSON.stringify (child of quadStage, alpha=2): 100*100 = 10000 total
  // At largeN=100, JSON.stringify overtakes URL.parse as #1 hotspot!
  const proj = projectV8Profile({
    rawProfile,
    calN: 10,
    largeN: 100,
    calPerCallMs: 0.3,
    fnAlphas,
    globalAlpha: 1.8,
  });

  const validation = validateCpuProfile(proj.cpuProfile);
  assert.equal(validation.valid, true, `invalid cpuProfile: ${validation.errors.join(", ")}`);
  assert.equal(
    proj.hotspots[0].fn,
    "JSON.stringify",
    "quadratic native child should overtake linear frame at largeN",
  );
  assert.equal(proj.frameScales["URL.parse"].alpha, 1.0);
  assert.equal(proj.frameScales["URL.parse"].source, "caller:linearStage");
  assert.equal(proj.frameScales["JSON.stringify"].alpha, 2.0);
  assert.equal(proj.frameScales["JSON.stringify"].source, "caller:quadStage");
  assert.equal(proj.cpuProfile.timeDeltas[0], 1000);
  assert.equal(proj.cpuProfile.timeDeltas[2], 10000);
  assert.equal(proj.cpuProfile.endTime, 1000 + 1000 + 1000 + 10000);
  // effectiveScale = (2000 + 10000) / 300 = 40 -> predictedLargeMs = 0.3 * 40 = 12ms
  assert.equal(proj.effectiveScale, 40);
  assert.equal(proj.predictedLargeMs, 12);
});

test("profileTarget end-to-end discovers hidden O(N^2) path and emits valid projected .cpuprofile", async () => {
  const src = `
    function pairsEqual(a: string, b: string): boolean {
      return a === b;
    }
    export function findMatches(args: { enabled: boolean; items: string[] }): number {
      if (!args.enabled || args.items.length === 0) return 0;
      let count = 0;
      for (let i = 0; i < args.items.length; i++) {
        for (let j = 0; j < args.items.length; j++) {
          if (pairsEqual(args.items[i], args.items[j])) count++;
        }
      }
      return count;
    }
  `;

  const result = await profileTarget({
    sourceText: src,
    filename: "matches.ts",
    exportName: "findMatches",
    initialInput: { enabled: false, items: [] },
    schemaHint: {
      scale: true,
      variants: [{ enabled: true, items: ["a", "a"] }],
    },
    scaleSymbolicInput: (tmpl, n) => ({
      enabled: tmpl.enabled,
      items: Array.from({ length: n }, () => "a"),
    }),
    smallNs: [16, 32, 64],
    largeN: 256,
    calibrationDurationMs: 60,
  });

  const validation = validateCpuProfile(result.cpuProfile);
  assert.equal(validation.valid, true, `invalid cpuProfile: ${validation.errors.join(", ")}`);
  assert.ok(result.concolic.bestCost > result.concolic.seedCost, "should discover deeper path");
  assert.ok(
    Math.abs(result.scaling.globalAlpha - 2.0) < 0.15,
    `expected globalAlpha ~2.0, got ${result.scaling.globalAlpha}`,
  );
  assert.ok(result.projection.predictedLargeMs > result.calibration.calPerCallMs * 8);
  assert.ok(result.projection.hotspots.length > 0);

  // Verify against real uninstrumented largeN timing
  const raw = loadUninstrumentedModule(src, "matches.ts");
  const gtInput = { enabled: true, items: Array.from({ length: 256 }, () => "a") };
  const gt = await captureRealV8Profile(() => raw.findMatches(gtInput), { minDurationMs: 60 });
  const ratio = result.projection.predictedLargeMs / gt.perCallMs;
  assert.ok(
    ratio > 0.2 && ratio < 5.0,
    `expected reasonable largeN latency ratio, got ${ratio.toFixed(2)}x`,
  );
});
