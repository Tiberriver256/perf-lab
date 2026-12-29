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
      }\n`,
    );

    const res = analyzeStarvationSpans({ rootDir: dir });
    assert.equal(res.findings.length, 1, `expected only probeRuntime, got ${JSON.stringify(res.findings)}`);
    assert.equal(res.findings[0].fn, "probeRuntime");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
