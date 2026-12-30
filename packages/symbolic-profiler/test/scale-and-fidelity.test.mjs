import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bundleSlice,
  clearAstCache,
  compareProfiles,
  createBrowserPool,
  getAstCacheStats,
  profileBrowserRoute,
  recommendLargeN,
  validateCpuProfile,
} from "../src/index.mjs";

import { installMiniReactPackages } from "./_react-fixture-helper.mjs";

function createMultiFileFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-round9-cache-"));
  const files = {
    "package.json": JSON.stringify({ name: "cache-test-pkg", private: true }),
    "shared.ts": `
      export function scoreItem(x: number): number {
        if (x > 10) return x * 2;
        return x + 1;
      }
    `,
    "routeA.ts": `
      import { scoreItem } from "./shared.js";
      export function runA(items: number[]): number {
        let sum = 0;
        for (let i = 0; i < items.length; i++) {
          if (items[i] >= 0) sum += scoreItem(items[i]);
        }
        return sum;
      }
    `,
    "routeB.ts": `
      import { scoreItem } from "./shared.js";
      export function runB(items: number[]): number {
        let sum = 0;
        for (let i = 0; i < items.length; i++) {
          if (items[i] < 100) sum += scoreItem(items[i]);
        }
        return sum;
      }
    `,
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

function createSyntheticQuadraticRoute() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-round9-route-"));
  const files = {
    "package.json": JSON.stringify({ name: "round9-quad-route", private: true }),
    "Route.module.css": ".shell { display: grid; } .card { padding: 8px; }",
    "matcher.ts": `
      export interface RouteRecord {
        id: string;
        category: string;
        title: string;
      }
      export function computeRelatedCount(
        record: RouteRecord,
        allRecords: readonly RouteRecord[],
      ): number {
        let count = 0;
        for (let i = 0; i < allRecords.length; i++) {
          const other = allRecords[i];
          if (other.id !== record.id && other.category === record.category) {
            count++;
          }
        }
        return count;
      }
    `,
    "RecordCard.tsx": `
      import React from "react";
      import styles from "./Route.module.css";
      import { computeRelatedCount, type RouteRecord } from "./matcher.js";

      export const RecordCard: React.FC<{
        record: RouteRecord;
        allRecords: readonly RouteRecord[];
        includeCrossLinks: boolean;
      }> = ({ record, allRecords, includeCrossLinks }) => {
        const related = includeCrossLinks ? computeRelatedCount(record, allRecords) : 0;
        return (
          <article className={styles.card}>
            <h3>{record.title}</h3>
            {includeCrossLinks ? <small>{related} linked</small> : null}
          </article>
        );
      };
    `,
    "CatalogRoutePage.tsx": `
      import React from "react";
      import styles from "./Route.module.css";
      import { RecordCard } from "./RecordCard.js";
      import type { RouteRecord } from "./matcher.js";

      export const CatalogRoutePage: React.FC<{
        records: readonly RouteRecord[];
        includeCrossLinks: boolean;
      }> = ({ records, includeCrossLinks }) => (
        <main className={styles.shell}>
          {records.map((rec) => (
            <RecordCard
              key={rec.id}
              record={rec}
              allRecords={records}
              includeCrossLinks={includeCrossLinks}
            />
          ))}
        </main>
      );
    `,
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return { dir, file: path.join(dir, "CatalogRoutePage.tsx") };
}

function makeCallTreeProfile(nodes, sampleSpecs) {
  const samples = [];
  const timeDeltas = [];
  for (const s of sampleSpecs) {
    const count = s.hits ?? 1;
    const per = Math.round((s.timeUs ?? 100) / count);
    for (let i = 0; i < count; i++) {
      samples.push(s.nodeId);
      timeDeltas.push(per);
    }
  }
  const total = timeDeltas.reduce((a, b) => a + b, 0);
  return { nodes, startTime: 0, endTime: total, samples, timeDeltas };
}

test("content-hashed AST cache reuses shared workspace modules, rebases branch IDs cleanly, and invalidates on edit", async () => {
  const dir = createMultiFileFixture();
  try {
    clearAstCache();
    assert.deepEqual(getAstCacheStats(), { size: 0, hits: 0, misses: 0 });

    const bA = await bundleSlice({
      entryFile: path.join(dir, "routeA.ts"),
      exportName: "runA",
      repoRoot: dir,
      instrumentWorkspace: true,
    });
    assert.equal(bA.instrumented.astCacheMisses, 2);
    assert.equal(bA.instrumented.astCacheHits, 0);

    // Bundling routeB should hit cache for shared.ts and miss for routeB.ts
    const bB = await bundleSlice({
      entryFile: path.join(dir, "routeB.ts"),
      exportName: "runB",
      repoRoot: dir,
      instrumentWorkspace: true,
    });
    assert.equal(bB.instrumented.astCacheHits, 1, "shared.ts should be a cache hit");
    assert.equal(bB.instrumented.astCacheMisses, 1, "routeB.ts should be a cache miss");

    // Branch IDs across routeB and shared must be distinct (rebased without collision)
    const branchIds = [...bB.instrumented.branchMeta.keys()];
    assert.ok(branchIds.length >= 2, "expected branches from both routeB and shared");
    assert.equal(new Set(branchIds).size, branchIds.length, "branch IDs must not collide");

    // Re-bundling routeA should be 100% cache hit
    const bA2 = await bundleSlice({
      entryFile: path.join(dir, "routeA.ts"),
      exportName: "runA",
      repoRoot: dir,
      instrumentWorkspace: true,
    });
    assert.equal(bA2.instrumented.astCacheHits, 2);
    assert.equal(bA2.instrumented.astCacheMisses, 0);

    // Editing shared.ts changes its sha256 content hash and invalidates only that file
    fs.writeFileSync(
      path.join(dir, "shared.ts"),
      `export function scoreItem(x: number): number { if (x > 20) return x * 3; return x; }\n`,
      "utf8",
    );
    const bA3 = await bundleSlice({
      entryFile: path.join(dir, "routeA.ts"),
      exportName: "runA",
      repoRoot: dir,
      instrumentWorkspace: true,
    });
    assert.equal(bA3.instrumented.astCacheHits, 1, "routeA.ts stays cached");
    assert.equal(bA3.instrumented.astCacheMisses, 1, "modified shared.ts re-instruments");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("compareProfiles computes fileCosine, fileTop1Match, and rolledUpCosine for V8-inlined callees", () => {
  // Symbolic profile: CatalogRoutePage -> RecordCard (100us) -> computeRelatedCount (700us)
  const sym = makeCallTreeProfile(
    [
      {
        id: 1,
        callFrame: {
          functionName: "(root)",
          scriptId: "0",
          url: "",
          lineNumber: -1,
          columnNumber: -1,
        },
        children: [2],
      },
      {
        id: 2,
        callFrame: {
          functionName: "CatalogRoutePage",
          scriptId: "1",
          url: "CatalogRoutePage.tsx",
          lineNumber: 10,
          columnNumber: 0,
        },
        children: [3],
      },
      {
        id: 3,
        callFrame: {
          functionName: "RecordCard",
          scriptId: "1",
          url: "RecordCard.tsx",
          lineNumber: 8,
          columnNumber: 0,
        },
        children: [4],
      },
      {
        id: 4,
        callFrame: {
          functionName: "computeRelatedCount",
          scriptId: "1",
          url: "matcher.ts",
          lineNumber: 5,
          columnNumber: 0,
        },
      },
    ],
    [
      { nodeId: 2, timeUs: 100 },
      { nodeId: 3, timeUs: 100 },
      { nodeId: 4, timeUs: 700 },
    ],
  );

  // Browser profile: V8 TurboFan inlined computeRelatedCount into RecordCard!
  const br = makeCallTreeProfile(
    [
      {
        id: 1,
        callFrame: {
          functionName: "(root)",
          scriptId: "0",
          url: "",
          lineNumber: -1,
          columnNumber: -1,
        },
        children: [2],
      },
      {
        id: 2,
        callFrame: {
          functionName: "CatalogRoutePage",
          scriptId: "1",
          url: "CatalogRoutePage.tsx",
          lineNumber: 10,
          columnNumber: 0,
        },
        children: [3],
      },
      {
        id: 3,
        callFrame: {
          functionName: "RecordCard",
          scriptId: "1",
          url: "RecordCard.tsx",
          lineNumber: 8,
          columnNumber: 0,
        },
      },
    ],
    [
      { nodeId: 2, timeUs: 120 },
      { nodeId: 3, timeUs: 780 },
    ],
  );

  const cmp = compareProfiles(sym, br);
  assert.ok(
    cmp.cosineSimilarity < 0.35,
    `raw cosine depressed by V8 inlining: ${cmp.cosineSimilarity}`,
  );
  assert.ok(
    cmp.rolledUpCosine > 0.99,
    `rolledUpCosine should recover inlined callee attribution: ${cmp.rolledUpCosine}`,
  );
  assert.equal(cmp.rolledUpTop1Match, true);
  assert.equal(cmp.rolledUpTop1Sym, "RecordCard");
  assert.equal(cmp.rolledUpTop1Browser, "RecordCard");

  // Same-file helper inlining should also yield high fileCosine
  const symSameFile = makeCallTreeProfile(
    [
      {
        id: 1,
        callFrame: {
          functionName: "(root)",
          scriptId: "0",
          url: "",
          lineNumber: -1,
          columnNumber: -1,
        },
        children: [2],
      },
      {
        id: 2,
        callFrame: {
          functionName: "parentFn",
          scriptId: "1",
          url: "src/widget.tsx",
          lineNumber: 5,
          columnNumber: 0,
        },
        children: [3],
      },
      {
        id: 3,
        callFrame: {
          functionName: "tinyHelper",
          scriptId: "1",
          url: "src/widget.tsx",
          lineNumber: 20,
          columnNumber: 0,
        },
      },
    ],
    [
      { nodeId: 2, timeUs: 100 },
      { nodeId: 3, timeUs: 900 },
    ],
  );
  const brSameFile = makeCallTreeProfile(
    [
      {
        id: 1,
        callFrame: {
          functionName: "(root)",
          scriptId: "0",
          url: "",
          lineNumber: -1,
          columnNumber: -1,
        },
        children: [2],
      },
      {
        id: 2,
        callFrame: {
          functionName: "parentFn",
          scriptId: "1",
          url: "src/widget.tsx",
          lineNumber: 5,
          columnNumber: 0,
        },
      },
    ],
    [{ nodeId: 2, timeUs: 1000 }],
  );
  const sameFileCmp = compareProfiles(symSameFile, brSameFile);
  assert.equal(sameFileCmp.fileCosine, 1);
  assert.equal(sameFileCmp.fileTop1Match, true);
  assert.equal(sameFileCmp.rolledUpCosine, 1);

  // Unrelated hotspots must NOT falsely inflate rolledUpCosine
  const unrelatedA = makeCallTreeProfile(
    [
      {
        id: 1,
        callFrame: {
          functionName: "(root)",
          scriptId: "0",
          url: "",
          lineNumber: -1,
          columnNumber: -1,
        },
        children: [2],
      },
      {
        id: 2,
        callFrame: {
          functionName: "alphaOnly",
          scriptId: "1",
          url: "a.ts",
          lineNumber: 1,
          columnNumber: 0,
        },
      },
    ],
    [{ nodeId: 2, timeUs: 500 }],
  );
  const unrelatedB = makeCallTreeProfile(
    [
      {
        id: 1,
        callFrame: {
          functionName: "(root)",
          scriptId: "0",
          url: "",
          lineNumber: -1,
          columnNumber: -1,
        },
        children: [2],
      },
      {
        id: 2,
        callFrame: {
          functionName: "betaOnly",
          scriptId: "1",
          url: "b.ts",
          lineNumber: 1,
          columnNumber: 0,
        },
      },
    ],
    [{ nodeId: 2, timeUs: 500 }],
  );
  const unrelatedCmp = compareProfiles(unrelatedA, unrelatedB);
  assert.equal(unrelatedCmp.rolledUpCosine, 0);
  assert.equal(unrelatedCmp.fileCosine, 0);
  assert.equal(unrelatedCmp.rolledUpTop1Match, false);
});

test("recommendLargeN keeps linear targets at defaultLargeN and raises superlinear targets above crossover", () => {
  const linear = recommendLargeN({
    globalAlpha: 1.02,
    calN: 64,
    defaultLargeN: 250,
  });
  assert.equal(linear.isSuperlinear, false);
  assert.equal(linear.recommendedLargeN, 250);
  assert.equal(linear.crossoverN, null);

  // Quadratic leaf taking 15% at calN=64, linear framework taking 85%
  const quad = recommendLargeN({
    globalAlpha: 1.98,
    calN: 64,
    defaultLargeN: 250,
    superlinearShare: 0.15,
    dominanceRatio: 1.5,
  });
  assert.equal(quad.isSuperlinear, true);
  assert.ok(
    quad.crossoverN > 300 && quad.crossoverN < 450,
    `expected crossover ~363..380, got ${quad.crossoverN}`,
  );
  assert.ok(
    quad.recommendedLargeN >= 500,
    `expected recommendedLargeN >= 500 to dominate linear overhead, got ${quad.recommendedLargeN}`,
  );
  assert.equal(quad.reason, "raised-above-superlinear-crossover");
});

test("createBrowserPool shares a single Chromium instance across multiple routes and closes cleanly", async () => {
  const synth = createSyntheticQuadraticRoute();
  installMiniReactPackages(synth.dir);
  const diffFile = path.join(synth.dir, "RevisionDiffView.tsx");
  fs.writeFileSync(
    diffFile,
    `
import React from "react";
export interface DiffLine { id: string; text: string; }
export const RevisionDiffView = React.memo(function RevisionDiffView({
  lines,
}: {
  lines: readonly DiffLine[];
}) {
  return (
    <div className="wiki-diff-wrap">
      {lines.map((l) => (
        <div key={l.id}>{l.text}</div>
      ))}
    </div>
  );
});
`,
  );

  const pool = createBrowserPool();

  try {
    const r1 = await profileBrowserRoute({
      file: synth.file,
      exportName: "CatalogRoutePage",
      repoRoot: synth.dir,
      smallNs: [16, 32, 64],
      largeN: "auto",
      calibrationDurationMs: 60,
      browserDurationMs: 70,
      browserRenderMode: "staticMarkup",
      browserScalingNs: [64, 128, 256],
      captureBrowser: "auto",
      browserPool: pool,
    });

    assert.equal(validateCpuProfile(r1.cpuProfile).valid, true);
    assert.ok(r1.scaling.recommendedLargeN.isSuperlinear, "expected superlinear recommendation");
    assert.equal(r1.projection.largeN, r1.scaling.recommendedLargeN.recommendedLargeN);

    const r2 = await profileBrowserRoute({
      file: diffFile,
      exportName: "RevisionDiffView",
      repoRoot: synth.dir,
      smallNs: [16, 32, 64],
      largeN: 150,
      calibrationDurationMs: 50,
      browserDurationMs: 70,
      browserRenderMode: "staticMarkup",
      captureBrowser: "auto",
      browserPool: pool,
    });

    assert.equal(validateCpuProfile(r2.cpuProfile).valid, true);

    if (r1.chromium?.available && r2.chromium?.available) {
      const stats = pool.stats();
      assert.equal(stats.launchCount, 1, "pool must launch Chromium only once");
      assert.equal(stats.acquireCount, 2, "pool must serve both route profiles");
      assert.ok(r1.comparison.rolledUpCosine >= r1.comparison.cosineSimilarity);
      assert.ok(r2.comparison.fileCosine >= 0 && r2.comparison.fileCosine <= 1);
    }
  } finally {
    await pool.close();
    await pool.close(); // idempotent close
    assert.equal(pool.stats().closed, true);
    await assert.rejects(() => pool.acquire(), /already been closed/);
    fs.rmSync(synth.dir, { recursive: true, force: true });
  }
});
