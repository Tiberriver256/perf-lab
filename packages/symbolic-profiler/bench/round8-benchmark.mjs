#!/usr/bin/env node
/**
 * Round 8 Benchmark — Browser-Identical IIFE Route Bundles vs Real Headless Chromium CDP
 *
 * Executes the EXACT SAME browser IIFE bundle (`format: "iife"`, `globalName: "__PERF_LAB_SLICE__"`,
 * `platform: "browser"`, `NODE_ENV="production"`, `sourcemap: "inline"`) in:
 *   (a) Headless Symbolic Profiler (Node VM + `node:inspector`)
 *   (b) Real Headless Chromium (Playwright `page.addScriptTag` + CDP `Profiler.start`/`stop`)
 *
 * Benchmarks 3 real app routes/widgets from Kinloom & BB (250–450 modules, 2.1–3.5 MB)
 * + 1 synthetic interactive route with a hidden O(N^2) cross-link trap.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { profileBrowserRoute, validateCpuProfile } from "../src/index.mjs";

const KINLOOM_NODE_MODULES = "/home/tiberriver256/repos/kinloom/node_modules";

function createSyntheticInteractiveRoute() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-round8-bench-"));
  const files = {
    "package.json": JSON.stringify({ name: "interactive-route-bench", private: true }),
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

const KINLOOM_RECENT_CHANGES_WRAPPER = `
  import { MemoryRouter } from "react-router-dom";
  import { parseKinloomConfig, compileArchive } from "@kinloom/core";
  import { ArchiveProvider } from "../context/ArchiveProvider.js";
  const siteConfig = parseKinloomConfig({
    site: { title: "Perf Archive", familyName: "Alder", gedcomSourceName: "ALDER" },
  });
  const { bundle } = compileArchive({
    siteConfig,
    mode: "public",
    places: [],
    sources: [],
    people: [],
    events: [],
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

async function runBenchmark() {
  const synth = createSyntheticInteractiveRoute();
  const targets = [
    {
      name: "Kinloom RecentChangesPage (Route)",
      file: "/home/tiberriver256/repos/kinloom/packages/ui/src/pages/RecentChangesPage.tsx",
      exportName: "RecentChangesPage",
      wrapperCode: KINLOOM_RECENT_CHANGES_WRAPPER,
      browserRenderMode: "staticMarkup",
      smallNs: [16, 32, 64],
      browserScalingNs: [32, 64, 128, 200],
      largeN: 200,
    },
    {
      name: "Kinloom RevisionDiffView (Widget)",
      file: "/home/tiberriver256/repos/kinloom/packages/ui/src/components/wiki/RevisionDiffView.tsx",
      exportName: "RevisionDiffView",
      browserRenderMode: "staticMarkup",
      smallNs: [16, 32, 64],
      browserScalingNs: [32, 64, 128, 200],
      largeN: 200,
    },
    {
      name: "BB AppBreadcrumbs (+Router DOM)",
      file: "/home/tiberriver256/repos/bb/apps/app/src/components/layout/AppBreadcrumbs.tsx",
      exportName: "AppBreadcrumbs",
      wrapperCode:
        'import { MemoryRouter } from "react-router-dom"; export const Wrapper = ({ children }) => <MemoryRouter>{children}</MemoryRouter>;',
      browserRenderMode: "dom",
      smallNs: [16, 32, 64],
      browserScalingNs: [32, 64, 128, 250],
      largeN: 250,
    },
    {
      name: "Synthetic CatalogRoute O(N^2)",
      file: synth.file,
      exportName: "CatalogRoutePage",
      repoRoot: synth.dir,
      nodePaths: [KINLOOM_NODE_MODULES],
      browserRenderMode: "staticMarkup",
      smallNs: [16, 32, 64],
      browserScalingNs: [32, 64, 128, 250],
      largeN: 250,
    },
  ];

  const rows = [];
  try {
    for (const t of targets) {
      const res = await profileBrowserRoute({
        file: t.file,
        exportName: t.exportName,
        repoRoot: t.repoRoot,
        nodePaths: t.nodePaths ?? [],
        wrapperCode: t.wrapperCode ?? null,
        smallNs: t.smallNs,
        largeN: t.largeN,
        browserRenderMode: t.browserRenderMode,
        browserScalingNs: t.browserScalingNs,
        calibrationDurationMs: 60,
        browserDurationMs: 90,
        captureBrowser: "auto",
      });

      const cmp = res.comparison;
      const symValid = validateCpuProfile(res.cpuProfile).valid;
      const brValid = res.chromium?.valid ?? false;

      rows.push({
        target: t.name,
        mode: res.chromium?.available ? `CDP:${t.browserRenderMode}` : "Node-V8",
        modules: res.bundle.moduleCount,
        mb: res.bundle.bundledMb,
        alphaHat: +res.scaling.globalAlpha.toFixed(3),
        alphaBr: res.chromium?.scaling?.alpha ?? "n/a",
        alphaErr: cmp?.alphaError ?? "n/a",
        predMs: +res.projection.predictedLargeMs.toFixed(2),
        browserMs: res.chromium?.perCallMs != null ? +res.chromium.perCallMs.toFixed(2) : "n/a",
        ratio: cmp?.latencyRatio != null ? `${cmp.latencyRatio.toFixed(2)}x` : "n/a",
        top1Match: cmp ? (cmp.top1Match ? "EXACT" : cmp.top1InTop3 ? "TOP3" : "NO") : "n/a",
        top3Ov: cmp ? cmp.top3Overlap : "n/a",
        cosine: cmp ? cmp.cosineSimilarity : "n/a",
        spearman: cmp?.spearmanCorrelation ?? "n/a",
        valid: symValid && (!res.chromium?.available || brValid) ? "PASS" : "FAIL",
      });
    }
  } finally {
    fs.rmSync(synth.dir, { recursive: true, force: true });
  }

  console.log("\n=== Round 8 Benchmark: Symbolic Headless vs Real Headless Chromium CDP ===\n");
  console.table(rows);
}

runBenchmark().catch((err) => {
  console.error(err);
  process.exit(1);
});
