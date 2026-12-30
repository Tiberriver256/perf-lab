import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeAsyncWaterfalls } from "../src/index.mjs";

test("detects independent read-only await waterfall and skips ordered mutations & early-return loops", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waterfall-dag-"));
  try {
    fs.writeFileSync(
      path.join(dir, "sample.ts"),
      `export async function loadDashboard(id: string) {
        const user = await fetchUser(id);
        const prefs = await readPreferences(id);
        const skills = await discoverSkills(id);
        return { user, prefs, skills };
      }
      export async function orderedMutation(p: string) {
        await writeFile(p + ".tmp", "data");
        await rename(p + ".tmp", p);
      }
      export async function searchFirst(ids: string[]) {
        for (const id of ids) {
          const hit = await fetchItem(id);
          if (hit) return hit;
        }
        return null;
      }\n`,
    );

    const res = analyzeAsyncWaterfalls({ rootDir: dir });
    assert.equal(
      res.findings.length,
      1,
      `expected only loadDashboard waterfall, got ${JSON.stringify(res.findings)}`,
    );
    assert.equal(res.findings[0].fn, "loadDashboard");
    assert.equal(res.findings[0].independentCount, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
