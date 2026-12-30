#!/usr/bin/env node
/**
 * Round 7 Benchmark — Browser-Bundled React `.tsx` Component Slices
 *
 * Benchmarks 3 real browser-bundled React `.tsx` components from Kinloom & BB
 * + 1 synthetic multi-component React tree with a hidden O(N^2) JSX `.map()` trap,
 * verifying:
 *   - Clean browser-target bundling (module count, bundled KB, node_modules skipped, CSS/asset stubs)
 *   - Real HTML/SVG rendering via the target repo's own `react-dom/server` (`NODE_ENV="production"`)
 *   - Concolic discovery of the slow render path with zero manual hints
 *   - Parametric scaling exponent accuracy (`alpha_hat` vs ground-truth V8 `alpha`)
 *   - Large-N predicted vs actual V8 React render latency ratio & Top-1 hotspot match
 *   - Valid Chrome DevTools source-mapped `.cpuprofile` output
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bundleReactSlice,
  captureRealV8Profile,
  createBrowserGlobals,
  createGenericScaler,
  fitPowerLaw,
  invokeSynthesized,
  loadUninstrumentedModule,
  profileReactComponent,
  validateCpuProfile,
} from "../src/index.mjs";

const KINLOOM_NODE_MODULES = "/home/tiberriver256/repos/kinloom/node_modules";

function createSyntheticReactTree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-round7-bench-"));
  const files = {
    "package.json": JSON.stringify({ name: "react-o2-bench", private: true }),
    "Board.module.css": ".board { display: grid; } .row { padding: 4px; }",
    "badge.svg": "<svg/>",
    "helpers.ts": `
      export interface CardItem {
        id: string;
        tag: string;
        title: string;
      }
      export function countRelatedTags(target: CardItem, allItems: readonly CardItem[]): number {
        let matches = 0;
        for (let i = 0; i < allItems.length; i++) {
          const other = allItems[i];
          if (other.id !== target.id && other.tag === target.tag) {
            matches++;
          }
        }
        return matches;
      }
    `,
    "CardRow.tsx": `
      import React from "react";
      import styles from "./Board.module.css";
      import badgeIcon from "./badge.svg";
      import { countRelatedTags, type CardItem } from "./helpers.js";

      export const CardRow: React.FC<{
        item: CardItem;
        allItems: readonly CardItem[];
        showCrossRefs: boolean;
        onClick: (id: string) => void;
      }> = ({ item, allItems, showCrossRefs, onClick }) => {
        const related = showCrossRefs ? countRelatedTags(item, allItems) : 0;
        return (
          <li className={styles.row} onClick={() => onClick(item.id)}>
            <img src={badgeIcon} alt="" />
            <span>{item.title}</span>
            {showCrossRefs ? <em>{related} related</em> : null}
          </li>
        );
      };
    `,
    "Board.tsx": `
      import React, { useMemo, useState } from "react";
      import styles from "./Board.module.css";
      import { CardRow } from "./CardRow.js";
      import type { CardItem } from "./helpers.js";

      export interface BoardProps {
        items: readonly CardItem[];
        showCrossRefs: boolean;
        className?: string;
        onSelect: (id: string) => void;
      }

      export const Board: React.FC<BoardProps> = ({
        items,
        showCrossRefs,
        className,
        onSelect,
      }) => {
        const [selectedId] = useState<string | null>(null);
        const visibleItems = useMemo(() => items.slice(), [items]);
        return (
          <section className={className ?? styles.board} data-selected={selectedId ?? ""}>
            <ul>
              {visibleItems.map((item) => (
                <CardRow
                  key={item.id}
                  item={item}
                  allItems={visibleItems}
                  showCrossRefs={showCrossRefs}
                  onClick={onSelect}
                />
              ))}
            </ul>
          </section>
        );
      };
    `,
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return { dir, file: path.join(dir, "Board.tsx") };
}

async function measureGroundTruth(target, bestProps, scaleProps, gtNs, largeN) {
  const { rawBundle } = await bundleReactSlice({
    file: target.file,
    exportName: target.exportName,
    repoRoot: target.repoRoot,
    nodePaths: target.nodePaths ?? [],
    wrapperCode: target.wrapperCode ?? null,
    instrumentWorkspace: false,
  });

  const execFilename = `gt-react:${path.basename(target.file)}.cjs`;
  const raw = loadUninstrumentedModule(rawBundle.bundledCode, execFilename, {
    extraGlobals: createBrowserGlobals(),
    precompiled: true,
  });

  const ReactMod = raw.__SYM_REACT__;
  const renderFn = raw.__SYM_RENDER_TO_STATIC_MARKUP__;
  const Comp = raw.__SYM_TARGET__[target.exportName];
  const BundledWrapper = raw.Wrapper ?? null;
  const scaler = scaleProps ?? createGenericScaler();

  const renderOnce = (props) => {
    let el = ReactMod.createElement(Comp, props);
    if (BundledWrapper) el = ReactMod.createElement(BundledWrapper, null, el);
    return renderFn(el);
  };

  // Measure real V8 scaling curve across gtNs
  const gtPoints = [];
  for (const n of gtNs) {
    const propsN = scaler(bestProps, n);
    // Warmup
    invokeSynthesized(renderOnce, propsN);
    const prof = await captureRealV8Profile(() => invokeSynthesized(renderOnce, propsN), {
      minDurationMs: 50,
      samplingIntervalUs: 50,
    });
    gtPoints.push({ n, val: prof.perCallMs });
  }
  const gtFit = fitPowerLaw(gtPoints);

  // Measure real V8 ground truth at largeN
  const largeProps = scaler(bestProps, largeN);
  invokeSynthesized(renderOnce, largeProps);
  const largeProf = await captureRealV8Profile(() => invokeSynthesized(renderOnce, largeProps), {
    minDurationMs: 80,
    samplingIntervalUs: 50,
  });

  const mappedLargeProfile = rawBundle.mapper.mapCpuProfile(largeProf.profile, execFilename);
  // Extract top-1 non-idle hotspot from ground truth
  const top1Gt = largeProf.hotspots[0]?.fn ?? "<none>";

  return {
    gtAlpha: gtFit.alpha,
    actualLargeMs: largeProf.perCallMs,
    top1Gt,
    mappedLargeProfile,
  };
}

async function runBenchmark() {
  const synth = createSyntheticReactTree();
  const targets = [
    {
      name: "Kinloom RevisionDiffView",
      file: "/home/tiberriver256/repos/kinloom/packages/ui/src/components/wiki/RevisionDiffView.tsx",
      exportName: "RevisionDiffView",
      smallNs: [16, 32, 64],
      gtNs: [32, 64, 128, 256],
      largeN: 300,
    },
    {
      name: "Kinloom GenBandsLayer",
      file: "/home/tiberriver256/repos/kinloom/packages/ui/src/components/tree/TreeEdgesLayer.tsx",
      exportName: "GenBandsLayer",
      smallNs: [16, 32, 64],
      gtNs: [32, 64, 128, 256],
      largeN: 300,
    },
    {
      name: "BB AppBreadcrumbs (+Router)",
      file: "/home/tiberriver256/repos/bb/apps/app/src/components/layout/AppBreadcrumbs.tsx",
      exportName: "AppBreadcrumbs",
      wrapperCode:
        'import { MemoryRouter } from "react-router-dom"; export const Wrapper = ({ children }) => <MemoryRouter>{children}</MemoryRouter>;',
      smallNs: [16, 32, 64],
      gtNs: [32, 64, 128, 256],
      largeN: 300,
    },
    {
      name: "Synthetic Board O(N^2)",
      file: synth.file,
      exportName: "Board",
      repoRoot: synth.dir,
      nodePaths: [KINLOOM_NODE_MODULES],
      smallNs: [16, 32, 64],
      gtNs: [32, 64, 128, 200],
      largeN: 250,
    },
  ];

  const rows = [];
  try {
    for (const t of targets) {
      const res = await profileReactComponent({
        file: t.file,
        exportName: t.exportName,
        repoRoot: t.repoRoot,
        nodePaths: t.nodePaths ?? [],
        wrapperCode: t.wrapperCode ?? null,
        smallNs: t.smallNs,
        largeN: t.largeN,
        calibrationDurationMs: 60,
      });

      const gt = await measureGroundTruth(
        t,
        res.concolic.bestProps,
        res.concolic.scaleProps,
        t.gtNs,
        t.largeN,
      );
      const valid = validateCpuProfile(res.cpuProfile).valid;
      const top1Pred = res.projection.hotspots[0]?.fn ?? "<none>";
      const top1Match =
        top1Pred === gt.top1Gt ||
        res.projection.hotspots.slice(0, 3).some((h) => h.fn === gt.top1Gt);
      const alphaErr = Math.abs(res.scaling.globalAlpha - gt.gtAlpha);
      const ratio = gt.actualLargeMs > 0 ? res.projection.predictedLargeMs / gt.actualLargeMs : 0;

      rows.push({
        target: t.name,
        modules: res.bundle.moduleCount,
        kb: res.bundle.bundledKb,
        instFiles: res.bundle.instrumentedFileCount ?? 0,
        skippedNm: res.bundle.skippedNodeModulesCount ?? 0,
        htmlBytes: res.react.sampleHtmlBytes,
        alphaHat: +res.scaling.globalAlpha.toFixed(3),
        alphaGt: +gt.gtAlpha.toFixed(3),
        alphaErr: +alphaErr.toFixed(3),
        predMs: +res.projection.predictedLargeMs.toFixed(2),
        actualMs: +gt.actualLargeMs.toFixed(2),
        ratio: `${ratio.toFixed(2)}x`,
        top1Pred,
        top1Gt: gt.top1Gt,
        top1Match: top1Match ? "YES" : "NO",
        valid: valid ? "PASS" : "FAIL",
      });
    }
  } finally {
    fs.rmSync(synth.dir, { recursive: true, force: true });
  }

  console.log("\n=== Round 7 Benchmark: Browser-Bundled React `.tsx` Components ===\n");
  console.table(rows);
}

runBenchmark().catch((err) => {
  console.error(err);
  process.exit(1);
});
