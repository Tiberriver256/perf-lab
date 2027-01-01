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
        for (const el of items) {
          const r = el.getBoundingClientRect();
          el.style.top = r.top + "px";
        }
      }
      export function readOnlyMeasure(items: any[], spine: any) {
        // OK: read-only layout queries in a loop only trigger at most one layout flush
        spine.setAttribute("data-ready", "1");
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

test("ignores .github and require.main CLI scripts, evaluates loop headers at outer depth, and takes max across mutually exclusive branches", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starvation-fp-"));
  try {
    fs.mkdirSync(path.join(dir, ".github", "actions"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".github", "actions", "probe.cjs"),
      `function main() { spawnSync("node", ["-v"]); }
       main();`,
    );
    fs.writeFileSync(
      path.join(dir, "standalone.cjs"),
      `function main() { spawnSync("node", ["-v"]); }
       if (require.main === module) main();`,
    );
    fs.writeFileSync(
      path.join(dir, "app.ts"),
      `import fs from "node:fs";
       export function listOnce(dir: string) {
         // readdirSync (40) is in header (depth 0), NOT depth 1 (80)
         const names = [];
         for (const f of fs.readdirSync(dir)) names.push(f);
         return names;
       }
       export function exclusiveBranches(flag: boolean, p: string) {
         if (!flag) {
           fs.unlinkSync(p); // 35
           return;
         }
         try {
           fs.readFileSync(p, "utf8"); // 45
         } catch {
           fs.lstatSync(p); // 30
           fs.unlinkSync(p); // 35 -> branch max 65 < 75
         }
       }`,
    );

    const res = analyzeStarvationSpans({ rootDir: dir });
    assert.equal(res.findings.length, 0, `expected 0 FPs, got ${JSON.stringify(res.findings)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
