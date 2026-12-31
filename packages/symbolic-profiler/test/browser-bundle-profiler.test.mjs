import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bundleBrowserSlice,
  compareProfiles,
  profileBrowserRoute,
  serializePropsForBrowser,
  validateCpuProfile,
} from "../src/index.mjs";

import { installMiniReactPackages } from "./_react-fixture-helper.mjs";

function createSyntheticRouteFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-round8-route-"));
  installMiniReactPackages(dir);
  const files = {
    "package.json": JSON.stringify({ name: "synthetic-route-app", private: true }),
    "Route.module.css": ".shell { display: flex; } .card { border: 1px solid #ccc; }",
    "logo.svg": "<svg/>",
    "matcher.ts": `
      export interface RouteRecord {
        id: string;
        category: string;
        title: string;
        score: number;
      }
      export function computeRelatedCount(
        record: RouteRecord,
        allRecords: readonly RouteRecord[],
      ): number {
        let count = 0;
        const targetCat = record.category.toLowerCase();
        for (let i = 0; i < allRecords.length; i++) {
          const other = allRecords[i];
          if (
            other.id !== record.id &&
            other.category.toLowerCase() === targetCat &&
            Math.abs(other.score - record.score) <= 100
          ) {
            count++;
          }
        }
        return count;
      }
    `,
    "RecordCard.tsx": `
      import React from "react";
      import styles from "./Route.module.css";
      import logoUrl from "./logo.svg";
      import { computeRelatedCount, type RouteRecord } from "./matcher.js";

      export const RecordCard: React.FC<{
        record: RouteRecord;
        allRecords: readonly RouteRecord[];
        includeCrossLinks: boolean;
        onInspect: (id: string) => void;
      }> = ({ record, allRecords, includeCrossLinks, onInspect }) => {
        const related = includeCrossLinks ? computeRelatedCount(record, allRecords) : 0;
        return (
          <article className={styles.card} onClick={() => onInspect(record.id)}>
            <img src={logoUrl} alt="" />
            <h3>{record.title}</h3>
            <span>{record.category}</span>
            {includeCrossLinks ? <small>{related} linked</small> : null}
          </article>
        );
      };
    `,
    "CatalogRoutePage.tsx": `
      import React, { useMemo, useState } from "react";
      import styles from "./Route.module.css";
      import { RecordCard } from "./RecordCard.js";
      import type { RouteRecord } from "./matcher.js";

      export interface CatalogRoutePageProps {
        records: readonly RouteRecord[];
        includeCrossLinks: boolean;
        heading?: string;
        onInspect: (id: string) => void;
      }

      export const CatalogRoutePage: React.FC<CatalogRoutePageProps> = ({
        records,
        includeCrossLinks,
        heading,
        onInspect,
      }) => {
        const [activeId] = useState<string | null>(null);
        const sorted = useMemo(() => records.slice(), [records]);
        return (
          <main className={styles.shell} data-active={activeId ?? ""}>
            <header>
              <h1>{heading ?? "Catalog"}</h1>
              <span>{sorted.length} items</span>
            </header>
            <section>
              {sorted.map((rec) => (
                <RecordCard
                  key={rec.id}
                  record={rec}
                  allRecords={sorted}
                  includeCrossLinks={includeCrossLinks}
                  onInspect={onInspect}
                />
              ))}
            </section>
          </main>
        );
      };
    `,
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return { dir, file: path.join(dir, "CatalogRoutePage.tsx") };
}

function makeSyntheticProfile(entries) {
  const nodes = [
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
      children: entries.map((_, idx) => idx + 2),
    },
    ...entries.map((e, idx) => ({
      id: idx + 2,
      callFrame: {
        functionName: e.fn,
        scriptId: "1",
        url: e.url ?? "app.tsx",
        lineNumber: idx + 1,
        columnNumber: 0,
      },
      hitCount: e.hits ?? 1,
    })),
  ];
  const samples = [];
  const timeDeltas = [];
  entries.forEach((e, idx) => {
    const count = e.hits ?? 1;
    const perSample = Math.round((e.timeUs ?? 100) / count);
    for (let i = 0; i < count; i++) {
      samples.push(idx + 2);
      timeDeltas.push(perSample);
    }
  });
  const totalTime = timeDeltas.reduce((a, b) => a + b, 0);
  return { nodes, startTime: 0, endTime: totalTime, samples, timeDeltas };
}

test("serializePropsForBrowser handles functions, Map, Set, Date, RegExp, and circular refs", () => {
  const cyclic = { name: "root" };
  cyclic.self = cyclic;
  const serialized = serializePropsForBrowser({
    onClick: () => 42,
    lookup: new Map([["a", 1]]),
    tags: new Set(["x", "y"]),
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    pattern: /abc/gi,
    cyclic,
  });

  assert.deepEqual(serialized.onClick, { __perfLabType: "fn" });
  assert.deepEqual(serialized.lookup, { __perfLabType: "Map", entries: [["a", 1]] });
  assert.deepEqual(serialized.tags, { __perfLabType: "Set", values: ["x", "y"] });
  assert.deepEqual(serialized.createdAt, {
    __perfLabType: "Date",
    iso: "2026-01-01T00:00:00.000Z",
  });
  assert.deepEqual(serialized.pattern, {
    __perfLabType: "RegExp",
    source: "abc",
    flags: "gi",
  });
  assert.equal(serialized.cyclic.self, null);
});

test("compareProfiles computes Top-1/Top-3/Top-5 overlap, cosine similarity, Spearman, latencyRatio, and alphaError", () => {
  const sym = makeSyntheticProfile([
    { fn: "hotLoop", timeUs: 600 },
    { fn: "formatRow", timeUs: 250 },
    { fn: "renderCard", timeUs: 100 },
    { fn: "helperA", timeUs: 50 },
  ]);
  const br = makeSyntheticProfile([
    { fn: "hotLoop", timeUs: 550 },
    { fn: "formatRow", timeUs: 280 },
    { fn: "renderCard", timeUs: 120 },
    { fn: "helperB", timeUs: 50 },
  ]);

  const cmp = compareProfiles(sym, br, {
    predMs: 24,
    browserMs: 20,
    alphaHat: 1.95,
    alphaBrowser: 1.88,
  });

  assert.equal(cmp.top1Match, true);
  assert.equal(cmp.top1InTop3, true);
  assert.equal(cmp.top3Overlap, 1);
  assert.ok(
    cmp.cosineSimilarity > 0.98,
    `expected high cosine similarity, got ${cmp.cosineSimilarity}`,
  );
  assert.equal(cmp.spearmanCorrelation, 1);
  assert.equal(cmp.latencyRatio, 1.2);
  assert.equal(cmp.alphaError, 0.07);
  assert.equal(cmp.sharedCount, 3);
});

test("bundleBrowserSlice produces an IIFE browser bundle with inline source map and selective workspace instrumentation", async () => {
  const synth = createSyntheticRouteFixture();
  try {
    const res = await bundleBrowserSlice({
      file: synth.file,
      exportName: "CatalogRoutePage",
      repoRoot: synth.dir,
      instrumentWorkspace: true,
    });

    assert.equal(res.rawBundle.format, "iife");
    assert.equal(res.rawBundle.globalName, "__PERF_LAB_SLICE__");
    assert.equal(res.rawBundle.platform, "browser");
    assert.ok(res.rawBundle.bundledCode.includes("var __PERF_LAB_SLICE__"));
    assert.ok(res.rawBundle.sourceMap, "expected inline sourceMap");
    assert.ok(res.rawBundle.stubbedStylesCount >= 1);
    assert.ok(res.rawBundle.stubbedAssetsCount >= 1);
    assert.ok(res.instBundle.instrumented.instrumentedFileCount >= 2);
    assert.ok(res.instBundle.instrumented.skippedNodeModulesCount >= 1);
  } finally {
    fs.rmSync(synth.dir, { recursive: true, force: true });
  }
});

test("profileBrowserRoute runs identical IIFE bundle in Symbolic VM and Real Headless Chromium CDP", async () => {
  const synth = createSyntheticRouteFixture();
  try {
    const res = await profileBrowserRoute({
      file: synth.file,
      exportName: "CatalogRoutePage",
      repoRoot: synth.dir,
      smallNs: [16, 32, 64],
      largeN: 400,
      calibrationDurationMs: 80,
      browserDurationMs: 80,
      browserRenderMode: "staticMarkup",
      browserScalingNs: [64, 128, 256, 400],
      captureBrowser: "auto",
    });

    assert.equal(res.bundle.format, "iife");
    assert.ok(
      res.scaling.globalAlpha >= 1.7,
      `expected O(N^2) alpha >= 1.7, got ${res.scaling.globalAlpha}`,
    );
    assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
    assert.equal(res.projection.hotspots[0]?.fn, "computeRelatedCount");

    if (res.chromium?.available) {
      assert.equal(res.chromium.engine, "chromium-cdp");
      assert.equal(res.chromium.valid, true);
      assert.ok(res.chromium.perCallMs > 0);
      assert.ok(res.comparison, "expected comparison metrics");
      const allowedTop1 = new Set(["computeRelatedCount", "RecordCard"]);
      assert.ok(
        res.comparison.top1Match ||
          res.comparison.top1InTop3 ||
          allowedTop1.has(res.comparison.top1Browser),
        `expected Top-1 hotspot in Chromium to match computeRelatedCount or its inlining caller RecordCard, got sym=${res.comparison.top1Sym} br=${res.comparison.top1Browser}`,
      );
      assert.ok(
        res.comparison.sharedCount >= 2,
        `expected >= 2 shared functions between symbolic and Chromium profiles, got ${res.comparison.sharedCount}`,
      );
    }
  } finally {
    fs.rmSync(synth.dir, { recursive: true, force: true });
  }
});

test("profileBrowserRoute handles AppBreadcrumbs route bundle with Context wrapper in Chromium DOM mode", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-round8-breadcrumbs-"));
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "breadcrumbs-route-fixture", private: true }),
    );
    installMiniReactPackages(dir);
    const file = path.join(dir, "AppBreadcrumbs.tsx");
    fs.writeFileSync(
      file,
      `
import React from "react";
import { Link, useLocation } from "react-router-dom";

export interface BreadcrumbItem {
  id: string;
  label: string;
  href: string;
}

export function AppBreadcrumbs({ items }: { items: readonly BreadcrumbItem[] }) {
  const loc = useLocation();
  return (
    <nav aria-label="Breadcrumb" data-path={loc.pathname}>
      <ol>
        {items.map((item) => (
          <li key={item.id}>
            <Link to={item.href}>{item.label}</Link>
          </li>
        ))}
      </ol>
    </nav>
  );
}
`,
    );

    const res = await profileBrowserRoute({
      file,
      exportName: "AppBreadcrumbs",
      repoRoot: dir,
      wrapperCode:
        'import { MemoryRouter } from "react-router-dom"; export const Wrapper = ({ children }) => <MemoryRouter>{children}</MemoryRouter>;',
      smallNs: [16, 32, 64],
      largeN: 200,
      calibrationDurationMs: 60,
      browserDurationMs: 100,
      browserRenderMode: "dom",
      browserScalingNs: [32, 64, 128],
      captureBrowser: "auto",
    });

    assert.ok(res.bundle.moduleCount >= 4, `expected >= 4 modules, got ${res.bundle.moduleCount}`);
    assert.ok(res.bundle.skippedNodeModulesCount >= 1);
    assert.equal(validateCpuProfile(res.cpuProfile).valid, true);

    if (res.chromium?.available) {
      assert.equal(res.chromium.browserRenderMode, "dom");
      assert.ok(
        res.chromium.domNodes > 0,
        `expected real DOM nodes in Chromium, got ${res.chromium.domNodes}`,
      );
      assert.equal(res.chromium.valid, true);
      assert.ok(
        res.comparison.latencyRatio > 0.1 && res.comparison.latencyRatio < 20,
        `expected latencyRatio in (0.1, 20), got ${res.comparison.latencyRatio}`,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
