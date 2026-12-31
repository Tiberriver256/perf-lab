import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeLoopHoist } from "../src/index.mjs";

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loop-hoist-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("loop-invariant-call: flags known-pure builtins and provably pure same-file calls and skips unknown, awaited, mutated, stateful, and retry calls", () => {
  withTempRepo(
    {
      "src/loops.ts": `
function compileRule(p: string) {
  return new RegExp(p, "i");
}

function buildSettings(env: string) {
  return { env, strict: env === "prod" };
}

export async function processItems(
  items: any[],
  env: string,
  tenantId: string,
  schema: Record<string, any>,
  readState: () => Promise<any>,
) {
  const out = [];
  for (const item of items) {
    const settings = buildSettings(env);
    const externalCfg = await fetchConfig(tenantId);
    const state = await readState();
    const keys = Object.keys(schema);
    out.push({ item, settings, externalCfg, state, keys });
  }
  return out;
}

export function mapInvariant(items: string[], pattern: string) {
  return items.map((item) => {
    const compiled = compileRule(pattern);
    return compiled.test(item);
  });
}

export function variantAndStatefulOk(items: any[], acc: Record<string, any>, iter: any) {
  const out: any[] = [];
  for (const item of items) {
    const compiled = compileRule(item.pattern);
    acc[item.id] = item;
    const keys = Object.keys(acc);
    const t = Date.now();
    const r = Math.random();
    const p = performance.now();
    const n = iter.next();
    console.log(t, r, p, n, compiled, keys);
    out.push(item);
  }
  return out;
}

export async function retryFetchOk(url: string) {
  for (let i = 0; !(await fetch(url).then((r) => r.ok, () => false)); i++) {
    if (i > 50) throw new Error("not ready");
    await new Promise((r) => setTimeout(r, 100));
  }
}

export function eventListenerInLoopOk(buttons: any[], schema: Record<string, any>) {
  for (const btn of buttons) {
    btn.addEventListener("click", () => {
      return Object.keys(schema);
    });
  }
}

declare function fetchConfig(id: string): Promise<any>;
`,
    },
    (dir) => {
      const res = analyzeLoopHoist({ rootDir: dir });
      const licm = res.findings.filter((f) => f.rule === "loop-invariant-call");
      assert.equal(licm.length, 3);
      assert.deepEqual(licm.map((f) => f.fn).toSorted(), [
        "mapInvariant",
        "processItems",
        "processItems",
      ]);
      const msgs = licm.map((f) => f.message).join("\n");
      assert.ok(msgs.includes("buildSettings"));
      assert.ok(msgs.includes("Object.keys"));
      assert.ok(msgs.includes("compileRule"));
      assert.ok(!msgs.includes("fetchConfig"));
      assert.ok(!msgs.includes("readState"));
      assert.ok(!msgs.includes("fetch("));
    },
  );
});

test("loop-builtin-alloc: flags TextEncoder/TextDecoder/Intl/invariant RegExp in loops and skips variant args, nested callback params, or top-level", () => {
  withTempRepo(
    {
      "src/builtins.ts": `
const topEncoder = new TextEncoder();

export function encodeAll(strings: string[]) {
  const out = [];
  for (const s of strings) {
    const enc = new TextEncoder();
    out.push(enc.encode(s));
  }
  return out;
}

export function formatDates(dates: Date[], locale: string) {
  return dates.map((d) => new Intl.DateTimeFormat(locale).format(d));
}

export function matchAll(lines: string[], pattern: string) {
  return lines.filter((line) => new RegExp(pattern, "i").test(line));
}

export function dynamicArgsOk(items: Array<{ text: string; pattern: string; locale: string }>) {
  return items.map((item) => {
    const re = new RegExp(item.pattern);
    const fmt = new Intl.NumberFormat(item.locale);
    return re.test(item.text) ? fmt.format(1) : topEncoder.encode(item.text);
  });
}

export function nestedCallbackParamOk(texts: string[], names: string[]) {
  const out = [];
  for (const text of texts) {
    out.push(names.filter((name) => new RegExp(\`\\\\b\${name}\\\\b\`).test(text)).length);
  }
  return out;
}
`,
    },
    (dir) => {
      const res = analyzeLoopHoist({ rootDir: dir });
      const allocs = res.findings.filter((f) => f.rule === "loop-builtin-alloc");
      assert.equal(allocs.length, 3);
      assert.deepEqual(allocs.map((f) => f.fn).toSorted(), [
        "encodeAll",
        "formatDates",
        "matchAll",
      ]);
    },
  );
});

test("eager-cold-intl-format: flags module-level Intl formatters used only on error/fallback paths and skips hot-path or exported formatters", () => {
  withTempRepo(
    {
      "src/intl.ts": `
const catchDateFmt = new Intl.DateTimeFormat("en-US");
const errorNumFmt = new Intl.NumberFormat("en-US");
const fallbackCollator = new Intl.Collator("en");
const hotPriceFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const mixedFmt = new Intl.DateTimeFormat("en-US");
export const exportedFmt = new Intl.NumberFormat("en-US");

export function runTask(fn: () => void) {
  try {
    fn();
  } catch (err) {
    console.error("Failed at", catchDateFmt.format(new Date()), err);
  }
}

export function handleResult(err: Error | null, code: number) {
  if (err) {
    return "Error #" + errorNumFmt.format(code);
  }
  return "ok";
}

export function sortFallbackItems(items: string[]) {
  return [...items].sort((a, b) => fallbackCollator.compare(a, b));
}

export function renderPrice(amount: number) {
  return hotPriceFmt.format(amount);
}

export function renderDate(d: Date) {
  try {
    return mixedFmt.format(d);
  } catch {
    return mixedFmt.format(new Date(0));
  }
}
`,
    },
    (dir) => {
      const res = analyzeLoopHoist({ rootDir: dir });
      const cold = res.findings.filter((f) => f.rule === "eager-cold-intl-format");
      assert.equal(cold.length, 3);
      const msgs = cold.map((f) => f.message).join("\n");
      assert.ok(msgs.includes("catchDateFmt"));
      assert.ok(msgs.includes("errorNumFmt"));
      assert.ok(msgs.includes("fallbackCollator"));
      assert.ok(!msgs.includes("hotPriceFmt"));
      assert.ok(!msgs.includes("mixedFmt"));
      assert.ok(!msgs.includes("exportedFmt"));
    },
  );
});

test("ignores test files/dirs, returns sorted summary, and CLI --json works", () => {
  withTempRepo(
    {
      "src/main.ts": `
const errFmt = new Intl.DateTimeFormat("en-US");
export function work(items: string[], schema: Record<string, unknown>) {
  for (const x of items) {
    try {
      const s = Object.keys(schema);
      if (s.length === 0) throw new Error(x);
    } catch {
      console.error(errFmt.format(new Date()));
    }
  }
}
`,
      "src/main.spec.ts": `
export function ignored(items: string[]) {
  for (const x of items) new TextEncoder().encode(x);
}
`,
      "tests/bench.ts": `
export function ignoredDir(items: string[]) {
  for (const x of items) new TextEncoder().encode(x);
}
`,
    },
    (dir) => {
      const res = analyzeLoopHoist({ rootDir: dir });
      assert.equal(res.filesScanned, 1);
      assert.equal(res.findings.length, 2);
      assert.ok(res.findings[0].score >= res.findings[1].score);
      assert.equal(res.findings[0].rule, "loop-invariant-call");
      assert.equal(res.findings[1].rule, "eager-cold-intl-format");

      const cliPath = path.resolve(import.meta.dirname, "../src/cli.mjs");
      const out = execFileSync(process.execPath, [cliPath, dir, "--json", "--top", "5"], {
        encoding: "utf8",
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.filesScanned, 1);
      assert.equal(parsed.summary.total, 2);
    },
  );
});

test("loop-invariant-call: skips TypeScript type predicates and statements after if (...) continue guards", () => {
  withTempRepo(
    {
      "src/guards.ts": `
function isObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function version(stat: { dev: number; ino: number }) {
  return stat.dev + ":" + stat.ino;
}

export function scanEntries(
  entries: Array<[string, unknown]>,
  cfg: unknown,
  target: { dev: number; ino: number },
) {
  const hits: string[] = [];
  for (const [name, item] of entries) {
    if (isObject(cfg) && Object.hasOwn(cfg, name)) continue;
    if (!item) continue;
    const v = version(target);
    hits.push(name + ":" + v);
  }
  return hits;
}
`,
    },
    (dir) => {
      const res = analyzeLoopHoist({ rootDir: dir });
      assert.equal(
        res.findings.length,
        0,
        `expected 0 findings for type predicate and continue-guarded call, got ${JSON.stringify(res.findings)}`,
      );
    },
  );
});
