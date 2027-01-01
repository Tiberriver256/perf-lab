import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeUiMountAndMotion } from "../src/index.mjs";

function withTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ui-mount-motion-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const full = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("eager-closed-details: flags ungated .map inside <details>, skips open-gated, <summary>, and always-open <details>", () => {
  withTempDir(
    {
      "src/Accordion.tsx": `
        export function BadAccordion({ items }: { items: string[] }) {
          return (
            <details>
              <summary>Items ({items.length})</summary>
              <ul>
                {items.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </details>
          );
        }

        export function GoodGatedAccordion({ items, isOpen }: { items: string[]; isOpen: boolean }) {
          return (
            <details open={isOpen}>
              <summary>{items.slice(0, 2).map((x) => <span key={x}>{x}</span>)}</summary>
              {isOpen && (
                <ul>
                  {items.map((item) => <li key={item}>{item}</li>)}
                </ul>
              )}
            </details>
          );
        }

        export function GoodTernaryAccordion({ items, expanded }: { items: string[]; expanded: boolean }) {
          return (
            <details>
              <summary>More</summary>
              {expanded ? items.map((item) => <div key={item}>{item}</div>) : null}
            </details>
          );
        }

        export function GoodAlwaysOpen({ items }: { items: string[] }) {
          return (
            <details open>
              <summary>Open</summary>
              {items.map((item) => <div key={item}>{item}</div>)}
            </details>
          );
        }
      `,
    },
    (dir) => {
      const res = analyzeUiMountAndMotion({ rootDir: dir });
      const hits = res.findings.filter((f) => f.rule === "eager-closed-details");
      assert.equal(hits.length, 1);
      assert.equal(hits[0].fn, "BadAccordion");
      assert.equal(hits[0].severity, "high");
    },
  );
});

test("static-import-gated-modal: flags statically imported gated modals, skips primitives and unconditionally rendered modals", () => {
  withTempDir(
    {
      "src/App.tsx": `
        import HeavySettingsModal from "./HeavySettingsModal";
        import { ImageLightbox } from "./media";
        import { VideoPlayer } from "./player";
        import { Dialog } from "@radix-ui/react-dialog";
        import { Popover } from "@base-ui/react/popover";
        import { Sheet } from "../components/ui/dialog";
        import { CalendarPicker } from "lucide-react";
        import AlwaysMountedDrawer from "./AlwaysMountedDrawer";

        export function App({ showSettings, showMedia, open }: any) {
          return (
            <div>
              {showSettings && <HeavySettingsModal />}
              {showMedia ? <ImageLightbox /> : null}
              {open && <Dialog />}
              {open && <Popover />}
              {open && <Sheet />}
              {open && <CalendarPicker />}
              <AlwaysMountedDrawer open={open} />
              {open && <VideoPlayer />}
              <VideoPlayer />
            </div>
          );
        }
      `,
    },
    (dir) => {
      const res = analyzeUiMountAndMotion({ rootDir: dir });
      const hits = res.findings.filter((f) => f.rule === "static-import-gated-modal");
      assert.equal(hits.length, 2);
      const msgs = hits.map((h) => h.message).join("\n");
      assert.match(msgs, /HeavySettingsModal/);
      assert.match(msgs, /ImageLightbox/);
      assert.doesNotMatch(
        msgs,
        /Dialog|Popover|Sheet|CalendarPicker|AlwaysMountedDrawer|VideoPlayer/,
      );
    },
  );
});

test("scroll-bound-history-write: flags direct history/searchParams writes in high-freq handlers, skips debounced/throttled/setTimeout", () => {
  withTempDir(
    {
      "src/ScrollSync.tsx": `
        function debounce(fn: any, ms: number) { return fn; }
        function throttle(fn: any, ms: number) { return fn; }

        export function useScrollSync(setSearchParams: any) {
          window.addEventListener("scroll", () => {
            window.history.replaceState(null, "", "#y=" + window.scrollY);
          });

          const onResize = () => {
            history.pushState(null, "", "?w=" + window.innerWidth);
          };
          window.addEventListener("resize", onResize);

          // Safe: wrapped in debounce / throttle / setTimeout
          window.addEventListener("scroll", debounce(() => {
            history.replaceState(null, "", "#safe");
          }, 200));

          const throttledMove = throttle(() => {
            setSearchParams({ x: "1" });
          }, 100);
          window.addEventListener("mousemove", throttledMove);

          window.addEventListener("wheel", () => {
            setTimeout(() => {
              history.replaceState(null, "", "#delayed");
            }, 150);
          });

          return (
            <div onScroll={() => setSearchParams({ top: "1" })}>
              hello
            </div>
          );
        }
      `,
    },
    (dir) => {
      const res = analyzeUiMountAndMotion({ rootDir: dir });
      const hits = res.findings.filter((f) => f.rule === "scroll-bound-history-write");
      assert.equal(hits.length, 3);
      assert.ok(hits.every((h) => h.severity === "high"));
    },
  );
});

test("layout-thrashing-transition: detects CSS/SCSS, inline style, and Tailwind layout transitions while skipping 0ms, border-width, and non-dynamic transition-all", () => {
  withTempDir(
    {
      "src/styles.css": `
        /* transition: width 300ms ease; */
        .progress { transition: width 250ms ease-out; }
        .drawer { transition-property: height, opacity; }
        .instant { transition: width 0ms; }
        .border-only { transition: border-width 150ms ease; }
        .gpu { transition: transform 200ms ease, opacity 200ms ease; }
      `,
      "src/Progress.tsx": `
        export function ProgressBar({ pct }: { pct: number }) {
          return (
            <div>
              <div className="h-2 bg-blue-500 transition-[width] duration-200" style={{ width: pct + "%" }} />
              <div role="progressbar" className="transition-all duration-300" style={{ width: pct + "%" }} />
              <div style={{ transition: "height 200ms ease" }} />
              <button className="transition-all hover:bg-blue-600">Save</button>
              <div className="transition-transform duration-200" />
            </div>
          );
        }
      `,
    },
    (dir) => {
      const res = analyzeUiMountAndMotion({ rootDir: dir });
      const hits = res.findings.filter((f) => f.rule === "layout-thrashing-transition");
      assert.equal(hits.length, 5);
      // Verify sorting and summary shape
      assert.equal(res.filesScanned, 2);
      assert.equal(res.summary.total, res.findings.length);
      assert.equal(res.summary.byRule["layout-thrashing-transition"], 5);
      for (let i = 1; i < res.findings.length; i++) {
        assert.ok(res.findings[i - 1].score >= res.findings[i].score);
      }
    },
  );
});

test("skips ignored directories and *.test.* / *.spec.* / *.d.ts files", () => {
  withTempDir(
    {
      "src/widget.test.tsx": `export const A = ({ xs }: any) => <details>{xs.map((x: any) => <p key={x}>{x}</p>)}</details>;`,
      "src/widget.spec.tsx": `export const B = ({ xs }: any) => <details>{xs.map((x: any) => <p key={x}>{x}</p>)}</details>;`,
      "src/types.d.ts": `export type X = string;`,
      "dist/bundle.css": `.bar { transition: width 200ms; }`,
      "vendor/lib.css": `.bar { transition: height 200ms; }`,
    },
    (dir) => {
      const res = analyzeUiMountAndMotion({ rootDir: dir });
      assert.equal(res.filesScanned, 0);
      assert.equal(res.findings.length, 0);
    },
  );
});
