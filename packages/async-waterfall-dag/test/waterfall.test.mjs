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

test("skips tiny static iterables, throw early exits, mutating-helper accumulators, and downgrades local FS metadata pairs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waterfall-dag-fp-"));
  try {
    fs.writeFileSync(
      path.join(dir, "fp.ts"),
      `import { promises as fs } from "node:fs";

      export async function tinyConstLoop(home: string) {
        const out = [];
        for (const [k, f] of [["A", "config"], ["B", "creds"]] as const) {
          out.push(await fs.readFile(home + "/" + f, "utf8"));
        }
        return out;
      }

      export async function tinySetLoop(a: string, b: string) {
        const map = new Map<string, string>();
        for (const dir of new Set([a, b])) {
          map.set(dir, await fs.readFile(dir, "utf8"));
        }
        return map;
      }

      export async function validateWithThrow(paths: string[], origin: string) {
        for (const p of paths) {
          if ((await fs.realpath(p)) === origin) throw new Error("conflict");
        }
      }

      function mergeProfiles(profiles: Map<string, string>, name: string, data: string) {
        profiles.set(name, data);
      }

      export async function loadProfiles(files: string[]) {
        const profiles = new Map<string, string>();
        for (const f of files) {
          mergeProfiles(profiles, f, await fs.readFile(f, "utf8"));
        }
        return profiles;
      }

      export async function localStatPair(a: string, b: string) {
        const s1 = await fs.stat(a);
        const s2 = await fs.lstat(b);
        return [s1, s2];
      }
      `,
    );

    const res = analyzeAsyncWaterfalls({ rootDir: dir });
    assert.equal(
      res.findings.filter((f) => f.kind === "serial-await-loop").length,
      0,
      `expected 0 serial-await-loop FPs, got ${JSON.stringify(res.findings)}`,
    );
    const statFinding = res.findings.find((f) => f.fn === "localStatPair");
    assert.ok(statFinding, "expected localStatPair finding");
    assert.ok(statFinding.score < 65, `expected low score (< 65), got ${statFinding.score}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
