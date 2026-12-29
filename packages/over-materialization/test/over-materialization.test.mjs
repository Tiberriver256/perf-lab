import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeOverMaterialization } from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../src/cli.mjs");

function withFixture(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "over-mat-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("map-before-filter: detects expensive map before filter and skips trivial plucks", () => {
  withFixture(
    {
      "src/items.ts": `
        export function badPassThrough(rows: any[]) {
          return rows
            .map((row) => ({
              id: row.id,
              active: row.active,
              body: scrubHtml(row.rawBody),
            }))
            .filter((item) => item.active);
        }

        export function badSpreadFormat(users: any[]) {
          return users
            .map((u) => ({ ...u, display: formatDisplayName(u) }))
            .filter((u) => u.role === "admin");
        }

        export function badRegexMultiStatement(lines: string[]) {
          return lines
            .map((line) => {
              const cleaned = line.replace(/\\s+/g, " ");
              return { raw: line, cleaned, len: cleaned.length };
            })
            .filter((entry) => entry.raw.length > 0);
        }

        export function goodTrivialPluck(rows: any[]) {
          return rows.map((x) => x.id).filter(Boolean);
        }

        export function goodTrivialString(vals: unknown[]) {
          return vals.map(String).filter(Boolean);
        }

        export function goodTrivialTrim(lines: string[]) {
          return lines.map((s) => s.trim()).filter((s) => s.length > 0);
        }

        export function goodPureParse(rawLines: string[]) {
          return rawLines.map((s) => JSON.parse(s)).filter((obj) => obj.active);
        }

        export function goodFilterThenMap(rows: any[]) {
          return rows
            .filter((row) => row.active)
            .map((row) => ({ id: row.id, body: scrubHtml(row.rawBody) }));
        }
      `,
    },
    (dir) => {
      const res = analyzeOverMaterialization({ rootDir: dir });
      assert.equal(res.filesScanned, 1);
      const rules = res.findings.map((f) => [f.rule, f.fn]);
      assert.deepEqual(rules, [
        ["map-before-filter", "badPassThrough"],
        ["map-before-filter", "badSpreadFormat"],
        ["map-before-filter", "badRegexMultiStatement"],
      ]);
      assert.equal(res.findings[0].severity, "high");
      assert.equal(res.summary.byRule["map-before-filter"], 3);
    },
  );
});

test("map-before-slice: detects map before slice/find and skips sorted or trivial maps", () => {
  withFixture(
    {
      "src/paginate.ts": `
        export function badSlice(items: any[], limit: number) {
          return items
            .filter((x) => x.enabled)
            .map((x) => ({ id: x.id, summary: summarize(x.text) }))
            .slice(0, limit);
        }

        export function badFind(items: any[], targetId: string) {
          return items
            .map((x) => formatRecord(x))
            .find((r) => r.id === targetId);
        }

        export function goodSortedBeforeSlice(items: any[]) {
          return items
            .map((x) => ({ id: x.id, score: computeScore(x) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, 10);
        }

        export function goodSliceBeforeMap(items: any[]) {
          return items
            .slice(0, 10)
            .map((x) => ({ id: x.id, summary: summarize(x.text) }));
        }

        export function goodTrivialSlice(items: any[]) {
          return items.map((x) => x.id).slice(0, 10);
        }

        export function goodFullShallowSlice(items: any[]) {
          return items.map((x) => formatRecord(x)).slice(0);
        }
      `,
    },
    (dir) => {
      const res = analyzeOverMaterialization({ rootDir: dir });
      assert.deepEqual(
        res.findings.map((f) => [f.rule, f.fn]),
        [
          ["map-before-slice", "badSlice"],
          ["map-before-slice", "badFind"],
        ],
      );
      assert.ok(res.findings[0].score >= res.findings[1].score);
    },
  );
});

test("work-before-dedup: detects expensive work before independent cache/dedup guard and skips dependent keys", () => {
  withFixture(
    {
      "src/pipeline.ts": `
        export async function badImageBeforeCache(id: string, buf: Buffer, cache: Map<string, Buffer>) {
          const resized = await sharp(buf).resize(512).toBuffer();
          if (cache.has(id)) return cache.get(id);
          cache.set(id, resized);
          return resized;
        }

        export function badLoopSerializeBeforeSeen(events: any[], seen: Set<string>) {
          const out: string[] = [];
          for (const ev of events) {
            const payload = JSON.stringify(ev);
            if (seen.has(ev.id)) continue;
            seen.add(ev.id);
            out.push(payload);
          }
          return out;
        }

        export function badRedactBeforeDedupHelper(msg: any) {
          const clean = redactSecrets(msg.text);
          if (isDuplicate(msg.id)) return null;
          return clean;
        }

        export function goodContentAddressedHash(buf: Buffer, cache: Map<string, string>) {
          const digest = createHash("sha256").update(buf).digest("hex");
          const key = "blob:" + digest;
          if (cache.has(key)) return cache.get(key);
          const rendered = renderBlob(buf);
          cache.set(key, rendered);
          return rendered;
        }

        export function goodGuardBeforeWork(id: string, data: any, cache: Map<string, string>) {
          if (cache.has(id)) return cache.get(id);
          const encoded = JSON.stringify(data);
          cache.set(id, encoded);
          return encoded;
        }
      `,
    },
    (dir) => {
      const res = analyzeOverMaterialization({ rootDir: dir });
      assert.deepEqual(
        res.findings.map((f) => [f.rule, f.fn]),
        [
          ["work-before-dedup", "badLoopSerializeBeforeSeen"],
          ["work-before-dedup", "badImageBeforeCache"],
          ["work-before-dedup", "badRedactBeforeDedupHelper"],
        ],
      );
      // Loop finding should rank higher than non-loop findings
      assert.ok(res.findings[0].score > res.findings[1].score);
    },
  );
});

test("skips ignored directories and test/spec/d.ts files, and CLI --json/--top work", () => {
  withFixture(
    {
      "src/app.ts": `
        export function run(arr: any[]) {
          return arr.map((x) => ({ id: x.id, label: formatLabel(x) })).slice(0, 5);
        }
      `,
      "src/app.test.ts": `
        export function run(arr: any[]) {
          return arr.map((x) => ({ id: x.id, label: formatLabel(x) })).slice(0, 5);
        }
      `,
      "src/app.spec.ts": `
        export function run(arr: any[]) {
          return arr.map((x) => ({ id: x.id, label: formatLabel(x) })).slice(0, 5);
        }
      `,
      "src/types.d.ts": `export type Foo = string;`,
      "dist/bundle.js": `
        export function run(arr) {
          return arr.map((x) => ({ id: x.id, label: formatLabel(x) })).slice(0, 5);
        }
      `,
    },
    (dir) => {
      const res = analyzeOverMaterialization({ rootDir: dir });
      assert.equal(res.filesScanned, 1);
      assert.equal(res.findings.length, 1);
      assert.equal(res.findings[0].file, path.join("src", "app.ts"));

      const stdout = execFileSync(process.execPath, [CLI_PATH, dir, "--json", "--top", "1"], {
        encoding: "utf8",
      });
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.filesScanned, 1);
      assert.equal(parsed.findings.length, 1);
      assert.equal(parsed.summary.totalFindings, 1);
    },
  );
});
