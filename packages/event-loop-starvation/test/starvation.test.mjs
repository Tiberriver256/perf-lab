import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeStarvationSpans } from "../src/index.mjs";

test("flags spawnSync & sync FS in loops while skipping migrations and time-sliced functions", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starvation-"));
  try {
    fs.writeFileSync(
      path.join(dir, "server.ts"),
      `export function probeRuntime(bins: string[]) {
        for (const b of bins) spawnSync(b, ["-v"]);
      }
      export function migrateLegacy(paths: string[]) {
        for (const p of paths) fs.readFileSync(p, "utf8"); // OK: skipped migration fn
      }
      export async function slicedImport(paths: string[]) {
        for (const p of paths) { fs.readFileSync(p, "utf8"); await new Promise((r) => setImmediate(r)); } // OK: time-sliced
      export function onScroll(spine: any, sentinel: any, items: any[]) {
        const top = window.getComputedStyle(spine).top;
        const rect = sentinel.getBoundingClientRect();
        spine.setAttribute("data-stuck", String(rect.top < Number(top)));
        for (const el of items) el.getBoundingClientRect();
      }
      export function readOnlyMeasure(items: any[]) {
        // OK: read-only layout queries in a loop only trigger a single layout flush
        const rects = [];
        for (const el of items) rects.push(el.getBoundingClientRect());
        return rects;
      }\n`,
    );

    const res = analyzeStarvationSpans({ rootDir: dir });
    assert.deepEqual(res.findings.map((f) => f.fn).toSorted(), ["onScroll", "probeRuntime"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
