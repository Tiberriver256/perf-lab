import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { analyzeQuadraticScans } from "../src/index.mjs";

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-quad-"));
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

test("detects nested-linear-scan across for..of, for, while, and array callbacks", () => {
  withTempRepo(
    {
      "src/scans.ts": `
export function filterUsers(users: { id: string }[], blockedIds: string[]) {
  const out = [];
  for (const user of users) {
    if (blockedIds.includes(user.id)) continue;
    out.push(user);
  }
  return out;
}

export function mapOrders(orders: { userId: string }[], users: { id: string }[]) {
  return orders.map((order) => users.find((u) => u.id === order.userId));
}

export function indexedLoop(items: string[], seen: string[]) {
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (seen.indexOf(item) !== -1) return true;
  }
  return false;
}

export function whileLoop(queue: string[], visited: string[]) {
  while (queue.length > 0) {
    const cur = queue.pop()!;
    if (visited.some((v) => v === cur)) continue;
  }
}
`,
    },
    (dir) => {
      const res = analyzeQuadraticScans({ rootDir: dir });
      assert.equal(res.filesScanned, 1);
      const nested = res.findings.filter((f) => f.rule === "nested-linear-scan");
      assert.equal(nested.length, 4);
      assert.deepEqual(nested.map((f) => f.fn).toSorted(), [
        "filterUsers",
        "indexedLoop",
        "mapOrders",
        "whileLoop",
      ]);
      for (const f of nested) {
        assert.equal(f.severity, "medium");
        assert.ok(f.score >= 80);
        assert.equal(f.file, "src/scans.ts");
        assert.ok(f.line > 0);
      }
    },
  );
});

test("skips small constant array literals, Set/Map.has, string checks, and inner-scoped receivers", () => {
  withTempRepo(
    {
      "src/safe.ts": `
const VALID_ROLES = ["admin", "editor", "viewer"] as const;

export function safeChecks(
  items: { id: string; role: string; path: string; tags: string[] }[],
  blockedSet: Set<string>,
  lookupMap: Map<string, number>,
  haystack: string
) {
  for (const item of items) {
    if (["a", "b", "c"].includes(item.role)) continue;
    if (VALID_ROLES.includes(item.role as any)) continue;
    if (blockedSet.has(item.id)) continue;
    if (lookupMap.has(item.id)) continue;
    if (item.path.includes("/")) continue;
    if (item.tags.includes("featured")) continue;
    if (haystack.includes(item.id)) continue;
  }
}
`,
    },
    (dir) => {
      const res = analyzeQuadraticScans({ rootDir: dir });
      assert.equal(res.filesScanned, 1);
      assert.equal(res.findings.length, 0);
    },
  );
});

test("detects sort-comparator-linear-scan in .sort and .toSorted and skips small constant arrays", () => {
  withTempRepo(
    {
      "src/sort.ts": `
const SMALL_ORDER = ["low", "med", "high"];

export function sortByCustomOrder(items: string[], order: string[]) {
  return items.sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

export function sortByLookup(items: { id: string }[], refs: { id: string; rank: number }[]) {
  return items.toSorted((a, b) => {
    const ra = refs.find((r) => r.id === a.id)?.rank ?? 0;
    const rb = refs.findIndex((r) => r.id === b.id);
    return ra - rb;
  });
}

export function safeSort(items: { priority: string; name: string }[]) {
  return items.sort((a, b) => {
    if (a.name.includes("/")) return -1;
    return SMALL_ORDER.indexOf(a.priority) - ["low", "med", "high"].indexOf(b.priority);
  });
}
`,
    },
    (dir) => {
      const res = analyzeQuadraticScans({ rootDir: dir });
      const sortFindings = res.findings.filter((f) => f.rule === "sort-comparator-linear-scan");
      // order.indexOf(a), order.indexOf(b), refs.find(...), refs.findIndex(...)
      assert.equal(sortFindings.length, 4);
      assert.ok(sortFindings.every((f) => f.fn !== "safeSort"));
      assert.ok(sortFindings.every((f) => f.score === 94));
    },
  );
});

test("detects loop-storage-parse for localStorage and sessionStorage with and without JSON.parse", () => {
  withTempRepo(
    {
      "src/storage.ts": `
export function loadAll(keys: string[]) {
  return keys.map((k) => JSON.parse(localStorage.getItem(k) || "{}"));
}

export function scanSession(keys: string[]) {
  const out: string[] = [];
  for (const k of keys) {
    const v = sessionStorage.getItem(k);
    if (v) out.push(v);
  }
  return out;
}

export function safeOutsideLoop() {
  const cached = JSON.parse(localStorage.getItem("config") || "{}");
  return [1, 2, 3].map((x) => x + (cached.offset ?? 0));
}
`,
    },
    (dir) => {
      const res = analyzeQuadraticScans({ rootDir: dir });
      const storageFindings = res.findings.filter((f) => f.rule === "loop-storage-parse");
      assert.equal(storageFindings.length, 2);
      const withParse = storageFindings.find((f) => f.fn === "loadAll");
      const withoutParse = storageFindings.find((f) => f.fn === "scanSession");
      assert.ok(withParse);
      assert.ok(withoutParse);
      assert.equal(withParse.severity, "high");
      assert.equal(withoutParse.severity, "medium");
      assert.ok(withParse.score > withoutParse.score);
    },
  );
});

test("skips ignored directories and test/spec/d.ts files, and CLI --json works", () => {
  withTempRepo(
    {
      "src/app.ts": `
export function bad(a: string[], b: string[]) {
  return a.filter((x) => b.includes(x));
}
`,
      "src/app.test.ts": `
export function ignoredTest(a: string[], b: string[]) {
  return a.filter((x) => b.includes(x));
}
`,
      "src/types.d.ts": `export type Foo = string;`,
      "tests/helper.ts": `
export function ignoredDir(a: string[], b: string[]) {
  return a.filter((x) => b.includes(x));
}
`,
    },
    (dir) => {
      const res = analyzeQuadraticScans({ rootDir: dir });
      assert.equal(res.filesScanned, 1);
      assert.equal(res.findings.length, 1);

      const cliPath = path.resolve(import.meta.dirname, "../src/cli.mjs");
      const out = execFileSync(process.execPath, [cliPath, dir, "--json", "--top", "5"], {
        encoding: "utf8",
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.filesScanned, 1);
      assert.equal(parsed.summary.total, 1);
      assert.equal(parsed.findings[0].rule, "nested-linear-scan");
    },
  );
});
