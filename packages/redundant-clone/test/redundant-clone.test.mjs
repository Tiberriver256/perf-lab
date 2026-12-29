import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeRedundantClones } from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../src/cli.mjs");

function withFixture(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "red-clone-"));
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

test("clone-of-fresh-parse: detects cloning fresh parses/literals and skips shared/reused values", () => {
  withFixture(
    {
      "src/parse.ts": `
        export function badInlineJson(raw: string) {
          return structuredClone(JSON.parse(raw));
        }

        export async function badResJson(res: Response) {
          const data = await res.json();
          const copy = structuredClone(data);
          copy.loaded = true;
          return copy;
        }

        export function badYamlJsonRoundtrip(src: string) {
          const doc = yaml.parse(src);
          return JSON.parse(JSON.stringify(doc));
        }

        export function badLiteralClone() {
          const base = { a: 1, b: [2, 3] };
          return structuredClone(base);
        }

        export function goodOriginalKept(raw: string) {
          const original = JSON.parse(raw);
          const modified = structuredClone(original);
          modified.flag = true;
          return { original, modified };
        }

        export function goodOuterBaseClonedInLoop(raw: string, items: string[]) {
          const template = JSON.parse(raw);
          return items.map((id) => {
            const copy = structuredClone(template);
            copy.id = id;
            return copy;
          });
        }

        export function goodLiteralWithExternalRef(shared: any) {
          const wrapper = { nested: shared };
          const copy = structuredClone(wrapper);
          copy.nested.x = 1;
          return copy;
        }
      `,
    },
    (dir) => {
      const res = analyzeRedundantClones({ rootDir: dir });
      assert.equal(res.filesScanned, 1);
      assert.deepEqual(
        res.findings.map((f) => [f.rule, f.fn]),
        [
          ["clone-of-fresh-parse", "badInlineJson"],
          ["clone-of-fresh-parse", "badResJson"],
          ["clone-of-fresh-parse", "badYamlJsonRoundtrip"],
          ["clone-of-fresh-parse", "badLiteralClone"],
        ],
      );
      assert.equal(res.summary.byRule["clone-of-fresh-parse"], 4);
    },
  );
});

test("clone-without-mutation: detects read-only clones and skips mutated or returned defensive copies", () => {
  withFixture(
    {
      "src/readonly.ts": `
        export function badReadOnlyClone(cfg: any) {
          const copy = structuredClone(cfg);
          console.log(copy.host);
          return copy.port + 1;
        }

        export function badReadOnlyLoop(items: any[]) {
          let total = 0;
          for (const item of items) {
            const copy = structuredClone(item);
            total += copy.value;
          }
          return total;
        }

        export function goodPropMutation(cfg: any) {
          const copy = structuredClone(cfg);
          copy.port = 8080;
          return copy.port;
        }

        export function goodDeleteMutation(cfg: any) {
          const copy = structuredClone(cfg);
          delete copy.secret;
          return JSON.stringify(copy);
        }

        export function goodArrayMethodMutation(state: any) {
          const copy = structuredClone(state);
          copy.items.push("new");
          return copy.items.length;
        }

        export function goodAliasMutation(state: any) {
          const copy = structuredClone(state);
          const list = copy.items;
          list.splice(0, 1);
          return copy.items.length;
        }

        export function goodMutatingHelper(cfg: any) {
          const copy = structuredClone(cfg);
          normalizeConfig(copy);
          return copy.port;
        }

        export function goodDefensiveReturn(state: any) {
          const copy = structuredClone(state);
          return copy;
        }
      `,
    },
    (dir) => {
      const res = analyzeRedundantClones({ rootDir: dir });
      assert.deepEqual(
        res.findings.map((f) => [f.rule, f.fn]),
        [
          ["clone-without-mutation", "badReadOnlyLoop"],
          ["clone-without-mutation", "badReadOnlyClone"],
        ],
      );
      assert.ok(res.findings[0].score > res.findings[1].score);
    },
  );
});

test("conditional-mutation-clone: detects copy-on-write candidates and skips always-mutated paths", () => {
  withFixture(
    {
      "src/cow.ts": `
        export function badConditionalPatch(input: any, shouldPatch: boolean) {
          const copy = structuredClone(input);
          if (shouldPatch) {
            copy.patched = true;
          }
          return copy;
        }

        export function badLoopConditionalPatch(items: any[]) {
          const out = [];
          for (const item of items) {
            const copy = structuredClone(item);
            if (item.needsFix) {
              copy.fixed = true;
            }
            out.push(copy);
          }
          return out;
        }

        export function goodBothBranchesMutate(input: any, flag: boolean) {
          const copy = structuredClone(input);
          if (flag) {
            copy.mode = "a";
          } else {
            copy.mode = "b";
          }
          return copy;
        }

        export function goodAlreadyLazy(input: any, shouldPatch: boolean) {
          if (shouldPatch) {
            const copy = structuredClone(input);
            copy.patched = true;
            return copy;
          }
          return input;
        }

        export function goodUnconditionalAndConditional(input: any, extra: boolean) {
          const copy = structuredClone(input);
          copy.touched = true;
          if (extra) {
            copy.extra = true;
          }
          return copy;
        }
      `,
    },
    (dir) => {
      const res = analyzeRedundantClones({ rootDir: dir });
      assert.deepEqual(
        res.findings.map((f) => [f.rule, f.fn]),
        [
          ["conditional-mutation-clone", "badLoopConditionalPatch"],
          ["conditional-mutation-clone", "badConditionalPatch"],
        ],
      );
      assert.equal(res.findings[0].severity, "high");
      assert.equal(res.findings[1].severity, "medium");
    },
  );
});

test("skips ignored dirs and test files, and CLI supports --json and --top", () => {
  withFixture(
    {
      "src/a.ts": `
        export function f(raw: string) {
          return structuredClone(JSON.parse(raw));
        }
      `,
      "src/a.test.ts": `
        export function f(raw: string) {
          return structuredClone(JSON.parse(raw));
        }
      `,
      "tests/b.ts": `
        export function f(raw: string) {
          return structuredClone(JSON.parse(raw));
        }
      `,
    },
    (dir) => {
      const res = analyzeRedundantClones({ rootDir: dir });
      assert.equal(res.filesScanned, 1);
      assert.equal(res.findings.length, 1);

      const stdout = execFileSync(process.execPath, [CLI_PATH, dir, "--json", "--top", "5"], {
        encoding: "utf8",
      });
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.filesScanned, 1);
      assert.equal(parsed.findings.length, 1);
      assert.equal(parsed.summary.totalFindings, 1);
    },
  );
});
