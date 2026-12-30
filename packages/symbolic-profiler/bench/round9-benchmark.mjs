#!/usr/bin/env node
/**
 * Round 9 Benchmark — Scale Optimization & Cross-Repo End-to-End Fidelity Ladder
 *
 * Part 1: Measures multi-route profiling wall-time speedup from:
 *   - Shared Playwright Chromium browser pool (`createBrowserPool`)
 *   - Content-hashed AST instrumentation cache (`useAstCache: true`)
 *
 * Part 2: Benchmarks 8 real targets across the full escalation ladder:
 *   1. Single-file pure TS O(N^2) (Node V8)
 *   2. Multi-file @kinloom/core buildExcerpt (zero-hint, Node V8)
 *   3. Multi-file @kinloom/core emitCanonicalYaml (14+ modules, Node V8)
 *   4. 239-module Async Service @kinloom/server prefetchEntitiesByKey (Symbolic DB Proxy)
 *   5. Synthetic CatalogRoutePage O(N^2) with adaptive `largeN: "auto"` (Chromium CDP)
 *   6. Kinloom RevisionDiffView 250+ modules (Chromium CDP staticMarkup)
 *   7. Kinloom RecentChangesPage with POPULATED archive 449+ modules (Chromium CDP staticMarkup)
 *   8. BB AppBreadcrumbs +MemoryRouter 400+ modules (Chromium CDP DOM)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bundleSlice,
  captureRealV8Profile,
  clearAstCache,
  compareProfiles,
  createBrowserPool,
  createIoBoundary,
  getAstCacheStats,
  loadUninstrumentedModule,
  makeMultiArg,
  profileBrowserRoute,
  profileTarget,
  validateCpuProfile,
} from "../src/index.mjs";

const KINLOOM_NODE_MODULES = "/home/tiberriver256/repos/kinloom/node_modules";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createSyntheticCatalogRoute() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-round9-bench-"));
  const files = {
    "package.json": JSON.stringify({ name: "round9-catalog-bench", private: true }),
    "Route.module.css": ".shell { display: grid; } .card { padding: 8px; }",
    "icon.svg": "<svg/>",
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
      import iconUrl from "./icon.svg";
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
            <img src={iconUrl} alt="" />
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

const POPULATED_RECENT_CHANGES_WRAPPER = `
  import { MemoryRouter } from "react-router-dom";
  import { parseKinloomConfig, compileArchive } from "@kinloom/core";
  import { ArchiveProvider } from "../context/ArchiveProvider.js";
  const siteConfig = parseKinloomConfig({
    site: { title: "Alder Historical Archive", familyName: "Alder", gedcomSourceName: "ALDER" },
  });
  const people = Array.from({ length: 12 }, (_, i) => ({
    id: "per_" + i,
    slug: "alder-person-" + i,
    full_name: "Alder Member " + i,
    given_name: "Member" + i,
    surname: "Alder",
    alt_names: [],
    sex: i % 2 === 0 ? "F" : "M",
    is_living: false,
    lineage_group: "ancestor",
    birth_edtf: String(1820 + i * 5) + "-03-14",
    death_edtf: String(1890 + i * 5) + "-11-02",
    portrait_url: null,
  }));
  const places = [
    {
      id: "pl_hud",
      slug: "hudsonville",
      name: "Hudsonville",
      full_name: "Hudsonville, Ottawa County, Michigan, USA",
      place_type: "town",
      parent_id: null,
      lat: 42.87,
      lng: -85.86,
    },
  ];
  const sources = [
    {
      id: "src_deed",
      citation: "Ottawa County Liber 14, Folio 22",
      source_type: "land",
      has_primary_source: true,
    },
    {
      id: "src_census",
      citation: "1880 U.S. Federal Census, Ottawa County, MI",
      source_type: "census",
      has_primary_source: true,
    },
  ];
  const events = Array.from({ length: 8 }, (_, i) => ({
    id: "evt_" + i,
    title: "Archive Record " + i,
    category: "census",
    scope: "family",
    event_kind: "residence_anchor",
    edtf_date: String(1860 + i * 4) + "-06-01",
    place_id: "pl_hud",
    summary: "Recorded in Hudsonville.",
    participants: [{ person_id: "per_" + (i % 12), role: "subject" }],
    sources: [{ source_id: i % 2 === 0 ? "src_deed" : "src_census", confidence: "high" }],
  }));
  const { bundle } = compileArchive({
    siteConfig,
    mode: "public",
    places,
    sources,
    people,
    events,
    narratives: [],
    kinship: [],
  });
  export const Wrapper = ({ children }) => (
    <MemoryRouter initialEntries={["/recent-changes"]}>
      <ArchiveProvider siteConfig={siteConfig} initialBundle={bundle}>
        {children}
      </ArchiveProvider>
    </MemoryRouter>
  );
`;

function makePopulatedRevisionProps(n) {
  const revisions = Array.from({ length: n }, (_, i) => ({
    revision_id: i + 1,
    entity_type: i % 3 === 0 ? "event" : "person",
    entity_id: i % 3 === 0 ? `evt_${i % 8}` : `per_${i % 12}`,
    operation: i % 4 === 0 ? "create" : "update",
    author: i % 2 === 0 ? "alice@alder.org" : "bob@alder.org",
    summary: `Updated citation and dates for entry ${i}`,
    batch_id: i % 5 === 0 ? `batch_${Math.floor(i / 5)}` : null,
    created_at: `2026-05-${String((i % 28) + 1).padStart(2, "0")}T12:00:00.000Z`,
    changed_fields: ["summary", "edtf_date"],
    reviewed_at: i % 3 === 0 ? "2026-05-29T09:00:00.000Z" : null,
    reviewed_by: i % 3 === 0 ? "curator@alder.org" : null,
  }));
  return { initialRevisions: revisions, initialBatches: {} };
}

async function benchPoolingAndCacheSpeedup(synth) {
  const multiTargets = [
    {
      name: "Kinloom RevisionDiffView",
      file: "/home/tiberriver256/repos/kinloom/packages/ui/src/components/wiki/RevisionDiffView.tsx",
      exportName: "RevisionDiffView",
      largeN: 150,
    },
    {
      name: "Kinloom RecentChangesPage (populated)",
      file: "/home/tiberriver256/repos/kinloom/packages/ui/src/pages/RecentChangesPage.tsx",
      exportName: "RecentChangesPage",
      wrapperCode: POPULATED_RECENT_CHANGES_WRAPPER,
      initialProps: makePopulatedRevisionProps(12),
      scaleProps: (_t, n) => makePopulatedRevisionProps(n),
      largeN: 120,
    },
    {
      name: "Synthetic CatalogRoutePage",
      file: synth.file,
      exportName: "CatalogRoutePage",
      repoRoot: synth.dir,
      nodePaths: [KINLOOM_NODE_MODULES],
      largeN: 300,
    },
  ];

  // Baseline: unpooled Chromium (new browser per route) + AST cache disabled
  clearAstCache();
  const tBase0 = performance.now();
  let baseInstMs = 0;
  for (const t of multiTargets) {
    const res = await profileBrowserRoute({
      file: t.file,
      exportName: t.exportName,
      repoRoot: t.repoRoot,
      nodePaths: t.nodePaths ?? [],
      wrapperCode: t.wrapperCode ?? null,
      initialProps: t.initialProps,
      scaleProps: t.scaleProps,
      smallNs: [16, 32, 64],
      largeN: t.largeN,
      calibrationDurationMs: 45,
      browserDurationMs: 65,
      browserRenderMode: "staticMarkup",
      captureBrowser: "auto",
      useAstCache: false,
    });
    baseInstMs += res.bundle.instrumentationMs ?? 0;
  }
  const baseTotalMs = performance.now() - tBase0;

  // Optimized: shared Chromium browser pool + warm content-hashed AST cache
  clearAstCache();
  const pool = createBrowserPool({
    searchRoots: ["/home/tiberriver256/repos/kinloom", "/home/tiberriver256/repos/bb"],
  });
  let optWarmTotalMs = 0;
  let optWarmInstMs = 0;
  let optColdTotalMs = 0;
  let optColdInstMs = 0;

  try {
    // Pass 1 (cold AST cache, pooled Chromium: 1 browser launch for 3 routes)
    const tCold0 = performance.now();
    for (const t of multiTargets) {
      const res = await profileBrowserRoute({
        file: t.file,
        exportName: t.exportName,
        repoRoot: t.repoRoot,
        nodePaths: t.nodePaths ?? [],
        wrapperCode: t.wrapperCode ?? null,
        initialProps: t.initialProps,
        scaleProps: t.scaleProps,
        smallNs: [16, 32, 64],
        largeN: t.largeN,
        calibrationDurationMs: 45,
        browserDurationMs: 65,
        browserRenderMode: "staticMarkup",
        captureBrowser: "auto",
        useAstCache: true,
        browserPool: pool,
      });
      optColdInstMs += res.bundle.instrumentationMs ?? 0;
    }
    optColdTotalMs = performance.now() - tCold0;

    // Pass 2 (warm AST cache + already-launched pooled Chromium)
    const tWarm0 = performance.now();
    for (const t of multiTargets) {
      const res = await profileBrowserRoute({
        file: t.file,
        exportName: t.exportName,
        repoRoot: t.repoRoot,
        nodePaths: t.nodePaths ?? [],
        wrapperCode: t.wrapperCode ?? null,
        initialProps: t.initialProps,
        scaleProps: t.scaleProps,
        smallNs: [16, 32, 64],
        largeN: t.largeN,
        calibrationDurationMs: 45,
        browserDurationMs: 65,
        browserRenderMode: "staticMarkup",
        captureBrowser: "auto",
        useAstCache: true,
        browserPool: pool,
      });
      optWarmInstMs += res.bundle.instrumentationMs ?? 0;
    }
    optWarmTotalMs = performance.now() - tWarm0;
  } finally {
    const poolStats = pool.stats();
    await pool.close();
    const cacheStats = getAstCacheStats();

    console.log(
      "\n=== Part 1: Multi-Route Pooling + Content-Hashed AST Cache Speedup (3 routes) ===\n",
    );
    console.table([
      {
        config: "Unpooled + Uncached (baseline)",
        chromiumLaunches: 3,
        astInstMs: +baseInstMs.toFixed(1),
        totalWallMs: +baseTotalMs.toFixed(0),
        wallSpeedup: "1.00x",
        instSpeedup: "1.00x",
      },
      {
        config: "Pooled Chromium + Cold AST Cache",
        chromiumLaunches: poolStats.launchCount,
        astInstMs: +optColdInstMs.toFixed(1),
        totalWallMs: +optColdTotalMs.toFixed(0),
        wallSpeedup: `${(baseTotalMs / Math.max(1, optColdTotalMs)).toFixed(2)}x`,
        instSpeedup: `${(baseInstMs / Math.max(0.1, optColdInstMs)).toFixed(2)}x`,
      },
      {
        config: "Pooled Chromium + Warm AST Cache",
        chromiumLaunches: 0,
        astInstMs: +optWarmInstMs.toFixed(1),
        totalWallMs: +optWarmTotalMs.toFixed(0),
        wallSpeedup: `${(baseTotalMs / Math.max(1, optWarmTotalMs)).toFixed(2)}x`,
        instSpeedup: `${(baseInstMs / Math.max(0.1, optWarmInstMs)).toFixed(1)}x`,
      },
    ]);
    console.log(
      `Pool stats: launches=${poolStats.launchCount}, acquires=${poolStats.acquireCount}, launchMs=${poolStats.launchMs}ms | AST cache: entries=${cacheStats.size}, hits=${cacheStats.hits}, misses=${cacheStats.misses}`,
    );
  }
}

async function benchFullEscalationLadder(synth) {
  const rows = [];

  // 1. Single-file pure TS O(N^2)
  {
    const src = `
      export function detectDuplicates(items: string[], strict: boolean): number {
        if (!strict) return items.length;
        let dupes = 0;
        for (let i = 0; i < items.length; i++) {
          for (let j = i + 1; j < items.length; j++) {
            if (items[i] === items[j]) dupes++;
          }
        }
        return dupes;
      }
    `;
    const res = await profileTarget({
      sourceText: src,
      filename: "dupes.ts",
      exportName: "detectDuplicates",
      smallNs: [16, 32, 64],
      largeN: 400,
      calibrationDurationMs: 60,
    });
    const gtMod = loadUninstrumentedModule(src, "dupes.ts");
    const largeItems = Array.from({ length: 400 }, (_, i) => `item_${i % 25}`);
    const gt = await captureRealV8Profile(() => gtMod.detectDuplicates(largeItems, true), {
      minDurationMs: 70,
    });
    const gtSmall = await captureRealV8Profile(
      () => gtMod.detectDuplicates(largeItems.slice(0, 100), true),
      { minDurationMs: 50 },
    );
    const trueAlpha =
      Math.log(gt.perCallMs / Math.max(0.001, gtSmall.perCallMs)) / Math.log(400 / 100);
    const cmp = compareProfiles(res.cpuProfile, gt.profile, {
      predMs: res.projection.predictedLargeMs,
      browserMs: gt.perCallMs,
      alphaHat: res.scaling.globalAlpha,
      alphaBrowser: trueAlpha,
    });
    rows.push({
      target: "1. Single-file detectDuplicates O(N^2)",
      modules: res.bundle.moduleCount,
      mode: "Node-V8",
      alphaErr: cmp.alphaError,
      predVsTrueRatio: `${cmp.latencyRatio.toFixed(2)}x`,
      top1Match: cmp.top1Match ? "EXACT" : "NO",
      fileCosine: cmp.fileCosine,
      rolledUpCosine: cmp.rolledUpCosine,
      validCpuprofile: validateCpuProfile(res.cpuProfile).valid ? "PASS" : "FAIL",
    });
  }

  // 2. Multi-file @kinloom/core buildExcerpt (zero-hint)
  {
    const file = "/home/tiberriver256/repos/kinloom/packages/core/src/domain/archiveSearch.ts";
    const res = await profileTarget({
      file,
      exportName: "buildExcerpt",
      smallNs: [32, 64, 128],
      largeN: 512,
      maxSteps: 12,
      calibrationDurationMs: 50,
    });
    const srcText = fs.readFileSync(file, "utf8");
    const gtMod = loadUninstrumentedModule(srcText, "archiveSearch.ts");
    const text128 = "archive historical record ".repeat(128);
    const text512 = "archive historical record ".repeat(512);
    const gtSmall = await captureRealV8Profile(() => gtMod.buildExcerpt(text128, "record"), {
      minDurationMs: 50,
    });
    const gt = await captureRealV8Profile(() => gtMod.buildExcerpt(text512, "record"), {
      minDurationMs: 60,
    });
    const trueAlpha =
      Math.log(Math.max(0.0001, gt.perCallMs) / Math.max(0.0001, gtSmall.perCallMs)) /
      Math.log(512 / 128);
    const cmp = compareProfiles(res.cpuProfile, gt.profile, {
      predMs: res.projection.predictedLargeMs,
      browserMs: gt.perCallMs,
      alphaHat: res.scaling.globalAlpha,
      alphaBrowser: trueAlpha,
    });
    rows.push({
      target: "2. Kinloom buildExcerpt (zero-hint)",
      modules: res.bundle.moduleCount,
      mode: "Node-V8",
      alphaErr: cmp.alphaError,
      predVsTrueRatio: `${cmp.latencyRatio.toFixed(2)}x`,
      top1Match: cmp.top1Match ? "EXACT" : cmp.top1InTop3 ? "TOP3" : "NO",
      fileCosine: cmp.fileCosine,
      rolledUpCosine: cmp.rolledUpCosine,
      validCpuprofile: validateCpuProfile(res.cpuProfile).valid ? "PASS" : "FAIL",
    });
  }

  // 3. Multi-file @kinloom/core emitCanonicalYaml
  {
    const file = "/home/tiberriver256/repos/kinloom/packages/core/src/yamlCodec.ts";
    const makeDoc = (n) => ({
      id: "archive",
      records: Array.from({ length: n }, (_, i) => ({
        id: `p_${i}`,
        name: `Person ${i}`,
        year: 1800 + i,
      })),
    });
    const res = await profileTarget({
      file,
      exportName: "emitCanonicalYaml",
      initialInput: makeDoc(4),
      scaleSymbolicInput: (_t, n) => makeDoc(n),
      smallNs: [32, 64, 128],
      largeN: 256,
      maxSteps: 8,
      calibrationDurationMs: 60,
    });
    const b = await bundleSlice({ entryFile: file, exportName: "emitCanonicalYaml" });
    const gtMod = loadUninstrumentedModule(b.bundledCode, "gt-yaml.cjs", { precompiled: true });
    const doc64 = makeDoc(64);
    const doc256 = makeDoc(256);
    const gtSmall = await captureRealV8Profile(() => gtMod.emitCanonicalYaml(doc64), {
      minDurationMs: 50,
    });
    const gt = await captureRealV8Profile(() => gtMod.emitCanonicalYaml(doc256), {
      minDurationMs: 70,
    });
    const trueAlpha =
      Math.log(Math.max(0.0001, gt.perCallMs) / Math.max(0.0001, gtSmall.perCallMs)) /
      Math.log(256 / 64);
    const mappedGt = b.mapper ? b.mapper.mapCpuProfile(gt.profile, "gt-yaml.cjs") : gt.profile;
    const cmp = compareProfiles(res.cpuProfile, mappedGt, {
      predMs: res.projection.predictedLargeMs,
      browserMs: gt.perCallMs,
      alphaHat: res.scaling.globalAlpha,
      alphaBrowser: trueAlpha,
    });
    rows.push({
      target: "3. Kinloom emitCanonicalYaml",
      modules: res.bundle.moduleCount,
      mode: "Node-V8",
      alphaErr: cmp.alphaError,
      predVsTrueRatio: `${cmp.latencyRatio.toFixed(2)}x`,
      top1Match: cmp.top1Match ? "EXACT" : cmp.top1InTop3 ? "TOP3" : "NO",
      fileCosine: cmp.fileCosine,
      rolledUpCosine: cmp.rolledUpCosine,
      validCpuprofile: validateCpuProfile(res.cpuProfile).valid ? "PASS" : "FAIL",
    });
  }

  // 4. 239-module Async Service: Kinloom prefetchEntitiesByKey (Symbolic DB Proxy)
  {
    const file =
      "/home/tiberriver256/repos/kinloom/packages/server/src/services/wikiWrite/payloadPolicy.ts";
    const dbMs = 5;
    const io = createIoBoundary({ defaultDbMs: dbMs });
    const repo = io.createClientProxy("repository", {
      disabledMethods: ["getEntitiesBatch"],
      methods: {
        getEntity: (entityType, entityId) => ({
          entity_type: entityType,
          entity_id: entityId,
          data: {},
        }),
      },
    });
    const res = await profileTarget({
      file,
      exportName: "prefetchEntitiesByKey",
      ioBoundary: io,
      initialInput: makeMultiArg([repo, [{ entityType: "person", entityId: "p_0" }]]),
      scaleSymbolicInput: (_t, n) =>
        makeMultiArg([
          repo,
          Array.from({ length: n }, (_, i) => ({ entityType: "person", entityId: `p_${i}` })),
        ]),
      smallNs: [8, 16, 32],
      largeN: 64,
      maxSteps: 6,
      calibrationDurationMs: 50,
    });
    const b = await bundleSlice({ entryFile: file, exportName: "prefetchEntitiesByKey" });
    const gtMod = loadUninstrumentedModule(b.bundledCode, "gt-prefetch.cjs", { precompiled: true });
    const gtRepo = {
      async getEntity(entityType, entityId) {
        await sleep(dbMs);
        return { entity_type: entityType, entity_id: entityId, data: {} };
      },
    };
    const keys64 = Array.from({ length: 64 }, (_, i) => ({
      entityType: "person",
      entityId: `p_${i}`,
    }));
    const t0 = performance.now();
    await gtMod.prefetchEntitiesByKey(gtRepo, keys64);
    const gtWallMs = performance.now() - t0;
    rows.push({
      target: "4. Kinloom prefetchEntitiesByKey (Async)",
      modules: res.bundle.moduleCount,
      mode: "Async-IO",
      alphaErr: +Math.abs(res.ioBreakdown.wallAlpha - 0.0).toFixed(3),
      predVsTrueRatio: `${(res.ioBreakdown.predictedTotalWallMs / Math.max(0.1, gtWallMs)).toFixed(2)}x`,
      top1Match: "IO-O(1)",
      fileCosine: "n/a",
      rolledUpCosine: "n/a",
      validCpuprofile: validateCpuProfile(res.cpuProfile).valid ? "PASS" : "FAIL",
    });
  }

  // 5-8. Real Browser Routes via Shared Chromium Browser Pool
  const pool = createBrowserPool({
    searchRoots: ["/home/tiberriver256/repos/kinloom", "/home/tiberriver256/repos/bb"],
  });

  const browserTargets = [
    {
      name: "5. Synthetic CatalogRoute O(N^2) [autoN]",
      file: synth.file,
      exportName: "CatalogRoutePage",
      repoRoot: synth.dir,
      nodePaths: [KINLOOM_NODE_MODULES],
      browserRenderMode: "staticMarkup",
      smallNs: [16, 32, 64],
      browserScalingNs: [64, 128, 256, 400],
      largeN: "auto",
    },
    {
      name: "6. Kinloom RevisionDiffView (Widget)",
      file: "/home/tiberriver256/repos/kinloom/packages/ui/src/components/wiki/RevisionDiffView.tsx",
      exportName: "RevisionDiffView",
      browserRenderMode: "staticMarkup",
      smallNs: [16, 32, 64],
      browserScalingNs: [32, 64, 128, 200],
      largeN: 200,
    },
    {
      name: "7. Kinloom RecentChangesPage (Populated)",
      file: "/home/tiberriver256/repos/kinloom/packages/ui/src/pages/RecentChangesPage.tsx",
      exportName: "RecentChangesPage",
      wrapperCode: POPULATED_RECENT_CHANGES_WRAPPER,
      initialProps: makePopulatedRevisionProps(12),
      scaleProps: (_t, n) => makePopulatedRevisionProps(n),
      browserRenderMode: "staticMarkup",
      smallNs: [16, 32, 64],
      browserScalingNs: [32, 64, 128, 200],
      largeN: 200,
    },
    {
      name: "8. BB AppBreadcrumbs (+Router DOM)",
      file: "/home/tiberriver256/repos/bb/apps/app/src/components/layout/AppBreadcrumbs.tsx",
      exportName: "AppBreadcrumbs",
      wrapperCode:
        'import { MemoryRouter } from "react-router-dom"; export const Wrapper = ({ children }) => <MemoryRouter>{children}</MemoryRouter>;',
      browserRenderMode: "dom",
      smallNs: [16, 32, 64],
      browserScalingNs: [32, 64, 128, 250],
      largeN: 250,
    },
  ];

  try {
    for (const t of browserTargets) {
      const res = await profileBrowserRoute({
        file: t.file,
        exportName: t.exportName,
        repoRoot: t.repoRoot,
        nodePaths: t.nodePaths ?? [],
        wrapperCode: t.wrapperCode ?? null,
        initialProps: t.initialProps,
        scaleProps: t.scaleProps,
        smallNs: t.smallNs,
        largeN: t.largeN,
        browserRenderMode: t.browserRenderMode,
        browserScalingNs: t.browserScalingNs,
        calibrationDurationMs: 60,
        browserDurationMs: 90,
        captureBrowser: "auto",
        browserPool: pool,
      });

      const cmp = res.comparison;
      const symValid = validateCpuProfile(res.cpuProfile).valid;
      const brValid = res.chromium?.valid ?? false;

      rows.push({
        target: t.name,
        modules: res.bundle.moduleCount,
        mode: res.chromium?.available ? `CDP:${t.browserRenderMode}` : "Node-V8",
        alphaErr: cmp?.alphaError ?? "n/a",
        predVsTrueRatio: cmp?.latencyRatio != null ? `${cmp.latencyRatio.toFixed(2)}x` : "n/a",
        top1Match: cmp
          ? cmp.top1Match
            ? "EXACT"
            : cmp.rolledUpTop1Match
              ? "ROLLUP"
              : cmp.top1InTop3
                ? "TOP3"
                : "NO"
          : "n/a",
        fileCosine: cmp ? cmp.fileCosine : "n/a",
        rolledUpCosine: cmp ? cmp.rolledUpCosine : "n/a",
        validCpuprofile: symValid && (!res.chromium?.available || brValid) ? "PASS" : "FAIL",
      });
    }
  } finally {
    await pool.close();
  }

  console.log("\n=== Part 2: 8-Target Cross-Repo Escalation Ladder Unified Fidelity Table ===\n");
  console.table(rows);
}

async function main() {
  const synth = createSyntheticCatalogRoute();
  try {
    await benchPoolingAndCacheSpeedup(synth);
    await benchFullEscalationLadder(synth);
  } finally {
    fs.rmSync(synth.dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
