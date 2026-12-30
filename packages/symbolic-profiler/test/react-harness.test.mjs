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

import { installMiniReactPackages } from "./_react-fixture-helper.mjs";

function writeFixtureFiles(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-react-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  installMiniReactPackages(dir);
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

test("synthetic multi-component React tree with O(N^2) JSX .map() trap: concolic discovery + scaling + ground-truth V8 match", async () => {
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
});

test("browser-bundled React component: RevisionDiffView (CSS Module + workspace helper + React.memo)", async () => {
  const dir = writeFixtureFiles({
    "package.json": JSON.stringify({ name: "rev-diff-fixture", private: true }),
    "RevisionDiffView.module.css": ".wrap { font-family: monospace; } .line { padding: 2px; }",
    "diffUtil.ts": `
      export interface DiffLine { id: string; kind: "add" | "del" | "ctx"; text: string; }
      export function formatLinePrefix(kind: DiffLine["kind"]): string {
        return kind === "add" ? "+" : kind === "del" ? "-" : " ";
      }
    `,
    "RevisionDiffView.tsx": `
      import React from "react";
      import styles from "./RevisionDiffView.module.css";
      import { formatLinePrefix, type DiffLine } from "./diffUtil.js";

      export interface RevisionDiffProps {
        lines: readonly DiffLine[];
        title: string;
      }

      export const RevisionDiffView = React.memo(function RevisionDiffView({
        lines,
        title,
      }: RevisionDiffProps) {
        return (
          <div className="wiki-diff-wrap">
            <h3>{title}</h3>
            <div className={styles.wrap}>
              {lines.map((line) => (
                <div key={line.id} className={styles.line}>
                  <span>{formatLinePrefix(line.kind)}</span>
                  <code>{line.text}</code>
                </div>
              ))}
            </div>
          </div>
        );
      });
    `,
  });

  try {
    const res = await profileReactComponent({
      file: path.join(dir, "RevisionDiffView.tsx"),
      exportName: "RevisionDiffView",
      repoRoot: dir,
      smallNs: [16, 32, 64],
      largeN: 300,
      calibrationDurationMs: 60,
    });

    assert.equal(res.bundle.platform, "browser");
    assert.ok(res.bundle.moduleCount >= 4, `expected >=4 modules, got ${res.bundle.moduleCount}`);
    assert.ok(res.bundle.skippedNodeModulesCount >= 1);
    assert.ok(res.bundle.stubbedStylesCount >= 1);
    assert.equal(res.react.isMemoOrExotic, true);
    assert.ok(res.react.sampleHtmlBytes > 100);
    assert.ok(res.react.sampleHtmlPreview.includes("wiki-diff-wrap"));
    assert.ok(res.scaling.globalAlpha >= 0.7 && res.scaling.globalAlpha <= 1.4);
    assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
    assert.ok(
      res.projection.hotspots.some((h) => h.location?.includes("RevisionDiffView.tsx")),
      "expected source-mapped hotspot in RevisionDiffView.tsx",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("browser-bundled React component: GenBandsLayer (SVG React.memo component)", async () => {
  const dir = writeFixtureFiles({
    "package.json": JSON.stringify({ name: "gen-bands-fixture", private: true }),
    "TreeEdgesLayer.tsx": `
      import React from "react";

      export interface BandItem {
        id: string;
        y: number;
        height: number;
        label: string;
      }

      export const GenBandsLayer = React.memo(function GenBandsLayer({
        bands,
        width,
      }: {
        bands: readonly BandItem[];
        width: number;
      }) {
        return (
          <g className="tree-gen-bands">
            {bands.map((b) => (
              <rect key={b.id} x={0} y={b.y} width={width} height={b.height} data-label={b.label} />
            ))}
          </g>
        );
      });
    `,
  });

  try {
    const res = await profileReactComponent({
      file: path.join(dir, "TreeEdgesLayer.tsx"),
      exportName: "GenBandsLayer",
      repoRoot: dir,
      smallNs: [16, 32, 64],
      largeN: 300,
      calibrationDurationMs: 60,
    });

    assert.equal(res.bundle.platform, "browser");
    assert.ok(res.bundle.moduleCount >= 3);
    assert.equal(res.react.isMemoOrExotic, true);
    assert.ok(res.react.sampleHtmlBytes > 100);
    assert.ok(res.react.sampleHtmlPreview.includes("tree-gen-bands"));
    assert.ok(res.scaling.globalAlpha >= 0.7 && res.scaling.globalAlpha <= 1.35);
    assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("browser-bundled React component with Context wrapper: AppBreadcrumbs (<MemoryRouter>)", async () => {
  const dir = writeFixtureFiles({
    "package.json": JSON.stringify({ name: "breadcrumbs-fixture", private: true }),
    "AppBreadcrumbs.tsx": `
      import React from "react";
      import { Link, useLocation } from "react-router-dom";

      export interface CrumbItem {
        id: string;
        label: string;
        href: string;
      }

      export function AppBreadcrumbs({ items }: { items: readonly CrumbItem[] }) {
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
  });

  try {
    const res = await profileReactComponent({
      file: path.join(dir, "AppBreadcrumbs.tsx"),
      exportName: "AppBreadcrumbs",
      repoRoot: dir,
      wrapperCode:
        'import { MemoryRouter } from "react-router-dom"; export const Wrapper = ({ children }) => <MemoryRouter>{children}</MemoryRouter>;',
      smallNs: [16, 32, 64],
      largeN: 300,
      calibrationDurationMs: 60,
    });

    assert.equal(res.bundle.platform, "browser");
    assert.ok(res.bundle.moduleCount >= 4, `expected >=4 modules, got ${res.bundle.moduleCount}`);
    assert.ok(res.bundle.skippedNodeModulesCount >= 1);
    assert.ok(res.react.sampleHtmlBytes > 100);
    assert.ok(res.react.sampleHtmlPreview.includes("<nav"));
    assert.ok(res.scaling.globalAlpha >= 0.7 && res.scaling.globalAlpha <= 1.35);
    assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
