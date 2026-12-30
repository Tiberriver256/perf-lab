import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildStaticRiskFunnel,
  captureAndProfileFromTests,
  inferParameterSchemasWithChecker,
  profileTarget,
  scanDirectory,
} from "../src/index.mjs";

function makeTempWorkspace(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Stage 1: buildStaticRiskFunnel drops O(1) glue, propagates interprocedural loop risk, and indexes tests", () => {
  const dir = makeTempWorkspace("perf-lab-funnel-s1-");
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "test"), { recursive: true });

    fs.writeFileSync(
      path.join(dir, "src", "ops.ts"),
      `
export function trivialGlue(a: number, b: number): number {
  return a + b;
}

export function formatLabel(name: string): string {
  return name.trim();
}

function linearHelper(items: readonly string[], needle: string): boolean {
  for (const x of items) {
    if (x === needle) return true;
  }
  return false;
}

export function quadraticViaHelper(items: readonly string[]): number {
  let hits = 0;
  for (const item of items) {
    if (linearHelper(items, item)) hits++;
  }
  return hits;
}

export async function serialWaterfall(ids: readonly string[], fetchOne: (id: string) => Promise<string>): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids) {
    out.push(await fetchOne(id));
  }
  return out;
}
`,
      "utf8",
    );

    fs.writeFileSync(
      path.join(dir, "test", "ops.test.ts"),
      `
import { quadraticViaHelper } from "../src/ops.ts";
console.log(quadraticViaHelper(["a", "b"]));
`,
      "utf8",
    );

    const funnel = buildStaticRiskFunnel({
      dir: path.join(dir, "src"),
      minRiskTier: "high",
      testSearchRoot: dir,
    });

    assert.equal(funnel.totalExports, 4);
    assert.equal(funnel.counts["o1-glue"], 2);
    assert.equal(funnel.counts.high, 2);

    const names = funnel.suspects.map((s) => s.exportName).toSorted();
    assert.deepEqual(names, ["quadraticViaHelper", "serialWaterfall"]);

    const quad = funnel.suspects.find((s) => s.exportName === "quadraticViaHelper");
    assert.ok(quad.reasons.some((r) => r.startsWith("interprocedural-nested-loop")));
    assert.equal(quad.matchingTestFiles.length, 1);

    const wf = funnel.suspects.find((s) => s.exportName === "serialWaterfall");
    assert.ok(wf.reasons.some((r) => r.startsWith("await-in-loop")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 2a: cached TS TypeChecker resolves ReturnType<typeof ...> and mapped types with zero regex heuristics", async () => {
  const dir = makeTempWorkspace("perf-lab-funnel-s2a-");
  try {
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
          allowImportingTsExtensions: true,
        },
      }),
      "utf8",
    );

    const targetFile = path.join(dir, "mapped.ts");
    fs.writeFileSync(
      targetFile,
      `
function buildBag() {
  return {
    get(k: string): { id: string; score: number } {
      return { id: k, score: 1 };
    },
    rows(): readonly { id: string }[] {
      return [{ id: "a" }];
    },
  };
}

type Bags = {
  readonly alpha: ReturnType<typeof buildBag>;
  readonly beta: ReturnType<typeof buildBag>;
};

type ViewOf<T> = { readonly [K in keyof T]: T[K] };
export type MappedView = ViewOf<Bags>;

export function countPairMatches(view: MappedView, keys: readonly string[]): number {
  let count = 0;
  for (let i = 0; i < keys.length; i++) {
    const a = view.alpha.get(keys[i]);
    for (let j = 0; j < keys.length; j++) {
      const b = view.beta.get(keys[j]);
      if (a.id === b.id) count++;
    }
  }
  return count;
}
`,
      "utf8",
    );

    const inferred = inferParameterSchemasWithChecker(targetFile, "countPairMatches", {
      repoRoot: dir,
    });
    assert.ok(inferred?.found);
    assert.equal(inferred.checkerUsed, true);
    const alphaProps = Object.keys(inferred.params[0].schema.props.alpha.schema.props).toSorted();
    assert.deepEqual(alphaProps, ["get", "rows"]);

    const prof = await profileTarget({
      file: targetFile,
      exportName: "countPairMatches",
      repoRoot: dir,
      useTypeChecker: true,
      fastSweep: true,
      smallNs: [16, 32, 64],
      largeN: 200,
    });
    assert.ok(
      prof.scaling.globalAlpha >= 1.6,
      `Expected superlinear alpha >= 1.6, got ${prof.scaling.globalAlpha}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 2b: test-seeded capture recovers WeakSet-branded class that rejects synthetic objects and proves O(N^2)", async () => {
  const dir = makeTempWorkspace("perf-lab-funnel-s2b-");
  try {
    const srcDir = path.join(dir, "src");
    const testDir = path.join(dir, "test");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(testDir, { recursive: true });

    const ledgerFile = path.join(srcDir, "branded-ledger.mjs");
    fs.writeFileSync(
      ledgerFile,
      `
const VALID_BRANDS = new WeakSet();

export function mintBrand() {
  const token = { tag: "genuine" };
  VALID_BRANDS.add(token);
  return token;
}

export class BrandedLedger {
  #token;
  constructor(token) {
    if (!token || !VALID_BRANDS.has(token)) {
      throw new Error("not a declared contract (synthetic copies are refused)");
    }
    this.#token = token;
  }

  reconcile(entries) {
    if (!VALID_BRANDS.has(this.#token)) throw new Error("invalid brand");
    let collisions = 0;
    for (let i = 0; i < entries.length; i++) {
      for (let j = 0; j < entries.length; j++) {
        if (entries[i].key === entries[j].key) collisions++;
      }
    }
    return collisions;
  }
}
`,
      "utf8",
    );

    const testFile = path.join(testDir, "branded-ledger.test.mjs");
    fs.writeFileSync(
      testFile,
      `
import assert from "node:assert/strict";
import test from "node:test";
import { BrandedLedger, mintBrand } from "../src/branded-ledger.mjs";

test("BrandedLedger reconciles entries", () => {
  const ledger = new BrandedLedger(mintBrand());
  const entries = [{ key: "a" }, { key: "b" }, { key: "a" }];
  assert.equal(ledger.reconcile(entries), 5);
});
`,
      "utf8",
    );

    // Direct Stage 2b capture test
    const cap = await captureAndProfileFromTests({
      testFile,
      cwd: dir,
      targets: [
        {
          file: ledgerFile,
          relPath: "branded-ledger.mjs",
          exportName: "BrandedLedger.reconcile",
        },
      ],
      smallNs: [32, 64, 128, 256],
      largeN: 256,
    });
    assert.equal(cap.ok, true, `Expected test-seeded capture to succeed: ${JSON.stringify(cap)}`);
    assert.equal(cap.captured.length, 1);
    assert.equal(cap.captured[0].exportName, "BrandedLedger.reconcile");
    assert.ok(
      cap.captured[0].globalAlpha >= 1.5,
      `Expected superlinear alpha >= 1.5 on live branded instance, got ${cap.captured[0].globalAlpha}`,
    );

    // Full 3-Stage Funnel scanDirectory integration test
    const scan = await scanDirectory({
      dir: srcDir,
      repoRoot: dir,
      riskFunnel: true,
      minRiskTier: "high",
      seedFromTests: true,
      testSearchRoot: dir,
      smallNs: [32, 64, 128, 256],
      largeN: 256,
      maxTargets: 10,
      concurrency: 1,
    });
    assert.equal(scan.funnelSummary.testSeededCount, 1);
    assert.equal(scan.targetsFailed, 0);
    const hit = scan.ranked.find((r) => r.exportName === "BrandedLedger.reconcile");
    assert.ok(hit, "Expected BrandedLedger.reconcile to be recovered into ranked findings");
    assert.equal(hit.source, "test-seeded");
    assert.equal(hit.isSuperlinear, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
