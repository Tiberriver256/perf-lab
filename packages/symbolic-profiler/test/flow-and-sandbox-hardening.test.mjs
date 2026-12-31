import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isFlowSource, stripFlowToTypeScript } from "../src/flow-strip.mjs";
import { scanDirectory } from "../src/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("isFlowSource detects @flow, @noflow, and Flow-only statements on JS files only", () => {
  assert.equal(
    isFlowSource("/* @flow */\nexport function f(x: number) { return x; }", "a.js"),
    true,
  );
  assert.equal(isFlowSource("/* @noflow */\nexport function f<T: Node>(x: T) {}", "a.js"), true);
  assert.equal(
    isFlowSource("import typeof * as Foo from './foo';\nexport const x = 1;", "a.js"),
    true,
  );
  assert.equal(isFlowSource("export opaque type Task = { id: number };", "a.js"), true);
  assert.equal(isFlowSource("export function plain(x) { return x + 1; }", "a.js"), false);
  assert.equal(isFlowSource("/* @flow */\nexport function tsFile(x: number) {}", "a.ts"), false);
});

test("stripFlowToTypeScript erases Flow declarations and preserves line counts", () => {
  const src = [
    "/* @flow strict */",
    "import type { PriorityLevel } from './priorities';",
    "import typeof * as Priorities from './priorities';",
    "export opaque type Task = {",
    "  id: number,",
    "  callback: ?(boolean => ?Task),",
    "  ...",
    "};",
    "declare class TaskController {",
    "  constructor(options?: { priority?: string }): TaskController;",
    "  abort(): void;",
    "}",
    "export function useBox<T: { id: number }>(val: ?T): { +current: ?T } {",
    "  let cur: (number => void) | null = null;",
    "  const handler = (cb: T => boolean) => cb;",
    "  return { current: val };",
    "}",
  ].join("\n");

  const stripped = stripFlowToTypeScript(src, "sample.js");
  assert.equal(stripped.split("\n").length, src.split("\n").length, "line count preserved");
  assert.ok(!stripped.includes("opaque type"));
  assert.ok(!stripped.includes("import typeof"));
  assert.ok(!stripped.includes("declare class"));
  assert.ok(stripped.includes("export function useBox"));
  assert.ok(stripped.includes("return { current: val };"));
});

test("scanDirectory profiles Flow JS modules with compile-time flags and window.performance", async () => {
  const dir = makeTempDir("perf-lab-flow-");
  try {
    fs.writeFileSync(
      path.join(dir, "scheduler.js"),
      [
        "/* @flow */",
        "export opaque type Task = { id: number, sortIndex: number, ... };",
        "export function sumTasks<T: { sortIndex: number }>(items: Array<T>): { total: number } {",
        "  const perf = typeof window !== 'undefined' ? window.performance : null;",
        "  const now = perf ? perf.now() : 0;",
        "  if (__EXPERIMENTAL__ && now < 0) return { total: -1 };",
        "  let total = 0;",
        "  for (let i = 0; i < items.length; i++) total += items[i].sortIndex || 1;",
        "  return { total };",
        "}",
      ].join("\n"),
      "utf8",
    );

    const res = await scanDirectory({ dir, maxTargets: 10 });
    assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary.failures));
    assert.equal(res.targetsProfiled, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scanDirectory handles uninstalled fluent schema builders like z.map(...).default(...) and throwing Error.message getters", async () => {
  const dir = makeTempDir("perf-lab-fluent-err-");
  try {
    fs.writeFileSync(
      path.join(dir, "config-validator.ts"),
      [
        "import { z } from 'uninstalled-zod-v4-pkg';",
        "const ConfigSchema = z.object({",
        "  hooks: z.map(z.string(), z.object({ name: z.string() })).default(new Map()),",
        "});",
        "class LazyMessageError extends Error {",
        "  loc: { start?: { line: number } } | undefined;",
        "  constructor(loc?: { start?: { line: number } }) {",
        "    super();",
        "    this.loc = loc;",
        "  }",
        "  get message(): string {",
        "    return `Line ${(this.loc as any).start.line}`;",
        "  }",
        "}",
        "export function validateConfig(items: string[], loc?: { start?: { line: number } }): number {",
        "  if (!loc || !loc.start) throw new LazyMessageError(loc);",
        "  let count = 0;",
        "  for (const item of items) {",
        "    if (ConfigSchema && item.length > 0) count++;",
        "  }",
        "  return count;",
        "}",
      ].join("\n"),
      "utf8",
    );

    const res = await scanDirectory({ dir, maxTargets: 10 });
    assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary.failures));
    assert.equal(res.targetsProfiled, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scanDirectory defines Angular compile-time flags (ngDevMode, ngJitMode, ngI18nClosureMode, ngServerMode)", async () => {
  const dir = makeTempDir("perf-lab-ng-flags-");
  try {
    fs.writeFileSync(
      path.join(dir, "outlet.ts"),
      [
        "declare const ngDevMode: boolean;",
        "declare const ngJitMode: boolean;",
        "declare const ngI18nClosureMode: boolean;",
        "declare const ngServerMode: boolean;",
        "export function activateRoutes(routes: string[]): number {",
        "  if (ngDevMode && routes.length === 0) {",
        "    throw new Error('empty');",
        "  }",
        "  if (ngJitMode || ngI18nClosureMode || ngServerMode) {",
        "    return -1;",
        "  }",
        "  let total = 0;",
        "  for (let i = 0; i < routes.length; i++) total += routes[i].length;",
        "  return total;",
        "}",
      ].join("\n"),
      "utf8",
    );

    const res = await scanDirectory({ dir, maxTargets: 10 });
    assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary.failures));
    assert.equal(res.targetsProfiled, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
