import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  autoSynthesizeForFunction,
  bundleSlice,
  createBrowserGlobals,
  inferParameterSchemas,
  loadUninstrumentedModule,
  profileReactComponent,
  validateCpuProfile,
} from "../src/index.mjs";

const KINLOOM_NODE_MODULES = "/home/tiberriver256/repos/kinloom/node_modules";
const KINLOOM_REVISION_DIFF =
  "/home/tiberriver256/repos/kinloom/packages/ui/src/components/wiki/RevisionDiffView.tsx";
const KINLOOM_TREE_EDGES =
  "/home/tiberriver256/repos/kinloom/packages/ui/src/components/tree/TreeEdgesLayer.tsx";
const BB_APP_BREADCRUMBS =
  "/home/tiberriver256/repos/bb/apps/app/src/components/layout/AppBreadcrumbs.tsx";

const HAS_KINLOOM = fs.existsSync(KINLOOM_REVISION_DIFF) && fs.existsSync(KINLOOM_NODE_MODULES);
const HAS_BB = fs.existsSync(BB_APP_BREADCRUMBS);

function writeFixtureFiles(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-react-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

test("createBrowserGlobals provides lightweight browser sandbox globals", () => {
  const g = createBrowserGlobals();
  assert.equal(g.window, g.window.window);
  assert.equal(g.self, g.window);
  assert.equal(g.document.nodeType, 9);
  assert.equal(typeof g.navigator.userAgent, "string");
  assert.equal(g.location.hostname, "localhost");

  g.localStorage.setItem("k", "v");
  assert.equal(g.localStorage.getItem("k"), "v");
  g.localStorage.removeItem("k");
  assert.equal(g.localStorage.getItem("k"), null);

  g.sessionStorage.setItem("s", "1");
  assert.equal(g.sessionStorage.length, 1);

  const mq = g.matchMedia("(prefers-color-scheme: dark)");
  assert.equal(mq.matches, false);
  assert.equal(mq.media, "(prefers-color-scheme: dark)");

  const ro = new g.ResizeObserver(() => {});
  ro.observe(g.document.createElement("div"));
  ro.disconnect();

  const io = new g.IntersectionObserver(() => {});
  assert.deepEqual(io.takeRecords(), []);

  const ev = new g.CustomEvent("ping", { detail: { ok: true } });
  assert.equal(ev.type, "ping");
  assert.deepEqual(ev.detail, { ok: true });

  assert.equal(typeof g.requestAnimationFrame(() => {}), "number");
  assert.ok(new g.HTMLElement("DIV") instanceof g.Node);
  assert.equal(typeof g.performance.now, "function");
  assert.equal(typeof g.URL, "function");
});

test("bundleSlice(platform: browser) handles JSX automatic, CSS Modules Proxy, asset stubs, and NODE_ENV=production", async () => {
  const dir = writeFixtureFiles({
    "package.json": JSON.stringify({ name: "browser-fixture", private: true }),
    "styles.module.css": ".card { color: red; }",
    "plain.css": "body { margin: 0; }",
    "logo.svg": "<svg></svg>",
    "hero.png": "binary",
    "font.woff2": "binary",
    "entry.tsx": `
      import "./plain.css";
      import styles from "./styles.module.css";
      import logoUrl from "./logo.svg";
      import heroUrl from "./hero.png";
      import fontUrl from "./font.woff2";

      export function getAssets() {
        return {
          env: process.env.NODE_ENV,
          cardClass: styles.card,
          nestedClass: styles["diff-row"],
          logoUrl,
          heroUrl,
          fontUrl,
        };
      }
    `,
  });

  try {
    const bundle = await bundleSlice({
      entryFile: path.join(dir, "entry.tsx"),
      exportName: "getAssets",
      repoRoot: dir,
      platform: "browser",
    });

    assert.equal(bundle.platform, "browser");
    assert.ok(
      bundle.stubbedStylesCount >= 2,
      `expected >=2 stubbed styles, got ${bundle.stubbedStylesCount}`,
    );
    assert.ok(
      bundle.stubbedAssetsCount >= 3,
      `expected >=3 stubbed assets, got ${bundle.stubbedAssetsCount}`,
    );
    assert.ok(bundle.bundledBytes > 0);
    assert.ok(bundle.bundledKb > 0);

    const mod = loadUninstrumentedModule(bundle.bundledCode, "entry.cjs", {
      precompiled: true,
      extraGlobals: createBrowserGlobals(),
    });
    const out = mod.getAssets();
    assert.equal(out.env, "production");
    assert.equal(out.cardClass, "card");
    assert.equal(out.nestedClass, "diff-row");
    assert.equal(out.logoUrl, "asset-stub");
    assert.equal(out.heroUrl, "asset-stub");
    assert.equal(out.fontUrl, "asset-stub");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shape-synthesizer recognizes React.FC<Props>, React.memo, ReactNode, callbacks, and scales array props", () => {
  const src = `
    import React, { memo } from "react";
    export interface RowItem {
      id: string;
      label: string;
      weight: number;
    }
    export interface TableProps {
      rows: readonly RowItem[];
      className?: string;
      header?: React.ReactNode;
      onSelect: (id: string) => void;
      showDetails?: boolean;
    }
    const DataTableImpl: React.FC<TableProps> = ({ rows, className, header, onSelect, showDetails }) => {
      return null;
    };
    export const DataTable = memo(DataTableImpl);
  `;

  const inferred = inferParameterSchemas(src, "DataTable.tsx", "DataTable");
  assert.equal(inferred.found, true);
  assert.equal(inferred.params.length, 1);
  const propsSchema = inferred.params[0].schema;
  assert.equal(propsSchema.kind, "object");
  assert.equal(propsSchema.props.rows.schema.kind, "array");
  assert.equal(propsSchema.props.header.schema.kind, "react-node");
  assert.equal(propsSchema.props.onSelect.schema.kind, "function");

  const synth = autoSynthesizeForFunction({
    sourceText: src,
    filename: "DataTable.tsx",
    exportName: "DataTable",
  });
  assert.equal(typeof synth.initialInput.onSelect, "function");
  assert.doesNotThrow(() => synth.initialInput.onSelect("r0"));
  assert.ok(synth.seedVariants.length >= 1);

  const activeProps = synth.seedVariants[0];
  assert.equal(typeof activeProps.onSelect, "function");
  assert.equal(activeProps.className, "sym-class");
  assert.equal(typeof activeProps.header, "string");

  const scaled = synth.scaleInput(activeProps, 25);
  assert.equal(scaled.rows.length, 25);
  assert.equal(new Set(scaled.rows.map((r) => r.id)).size, 25);
});

test(
  "synthetic multi-component React tree with O(N^2) JSX .map() trap: concolic discovery + scaling + ground-truth V8 match",
  { skip: !HAS_KINLOOM },
  async () => {
    const dir = writeFixtureFiles({
      "package.json": JSON.stringify({ name: "react-o2-fixture", private: true }),
      "Board.module.css": ".board { display: grid; }",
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
    });

    try {
      const boardFile = path.join(dir, "Board.tsx");
      const res = await profileReactComponent({
        file: boardFile,
        exportName: "Board",
        repoRoot: dir,
        nodePaths: [KINLOOM_NODE_MODULES],
        smallNs: [16, 32, 64],
        largeN: 250,
        calibrationDurationMs: 60,
      });

      assert.equal(res.bundle.platform, "browser");
      assert.ok(res.bundle.moduleCount >= 5);
      assert.ok(res.bundle.skippedNodeModulesCount >= 1);
      assert.ok(res.bundle.stubbedStylesCount >= 1);
      assert.ok(res.bundle.stubbedAssetsCount >= 1);
      assert.ok(res.react.sampleHtmlBytes > 50);
      assert.ok(res.react.sampleHtmlPreview.includes("<section"));

      // Concolic search should discover the slow `showCrossRefs: true` O(N^2) path
      assert.equal(res.concolic.bestProps.showCrossRefs, true);
      assert.ok(
        res.scaling.globalAlpha >= 1.55 && res.scaling.globalAlpha <= 2.35,
        `expected quadratic alpha ~2.0, got ${res.scaling.globalAlpha}`,
      );
      assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
      assert.ok(res.projection.hotspots.length > 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "real browser-bundled React component: Kinloom RevisionDiffView (CSS Module + @kinloom/core + React.memo)",
  { skip: !HAS_KINLOOM },
  async () => {
    const res = await profileReactComponent({
      file: KINLOOM_REVISION_DIFF,
      exportName: "RevisionDiffView",
      smallNs: [16, 32, 64],
      largeN: 300,
      calibrationDurationMs: 60,
    });

    assert.equal(res.bundle.platform, "browser");
    assert.ok(res.bundle.moduleCount >= 50, `expected >=50 modules, got ${res.bundle.moduleCount}`);
    assert.ok(res.bundle.skippedNodeModulesCount >= 10);
    assert.ok(res.bundle.stubbedStylesCount >= 1);
    assert.equal(res.react.isMemoOrExotic, true);
    assert.ok(res.react.sampleHtmlBytes > 200);
    assert.ok(res.react.sampleHtmlPreview.includes("wiki-diff-wrap"));
    assert.ok(res.scaling.globalAlpha >= 0.7 && res.scaling.globalAlpha <= 1.4);
    assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
    assert.ok(
      res.projection.hotspots.some((h) => h.location?.includes("RevisionDiffView.tsx")),
      "expected source-mapped hotspot in RevisionDiffView.tsx",
    );
  },
);

test(
  "real browser-bundled React component: Kinloom GenBandsLayer (SVG React.memo component)",
  { skip: !HAS_KINLOOM },
  async () => {
    const res = await profileReactComponent({
      file: KINLOOM_TREE_EDGES,
      exportName: "GenBandsLayer",
      smallNs: [16, 32, 64],
      largeN: 300,
      calibrationDurationMs: 60,
    });

    assert.equal(res.bundle.platform, "browser");
    assert.ok(res.bundle.moduleCount >= 5);
    assert.equal(res.react.isMemoOrExotic, true);
    assert.ok(res.react.sampleHtmlBytes > 100);
    assert.ok(res.react.sampleHtmlPreview.includes("tree-gen-bands"));
    assert.ok(res.scaling.globalAlpha >= 0.7 && res.scaling.globalAlpha <= 1.35);
    assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
  },
);

test(
  "real browser-bundled React component with Context wrapper: BB AppBreadcrumbs (<MemoryRouter>)",
  { skip: !HAS_BB },
  async () => {
    const res = await profileReactComponent({
      file: BB_APP_BREADCRUMBS,
      exportName: "AppBreadcrumbs",
      wrapperCode:
        'import { MemoryRouter } from "react-router-dom"; export const Wrapper = ({ children }) => <MemoryRouter>{children}</MemoryRouter>;',
      smallNs: [16, 32, 64],
      largeN: 300,
      calibrationDurationMs: 60,
    });

    assert.equal(res.bundle.platform, "browser");
    assert.ok(
      res.bundle.moduleCount >= 100,
      `expected >=100 modules, got ${res.bundle.moduleCount}`,
    );
    assert.ok(res.bundle.skippedNodeModulesCount >= 50);
    assert.ok(res.react.sampleHtmlBytes > 100);
    assert.ok(res.react.sampleHtmlPreview.includes("<nav"));
    assert.ok(res.scaling.globalAlpha >= 0.7 && res.scaling.globalAlpha <= 1.35);
    assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
  },
);
