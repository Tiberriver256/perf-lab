import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { profileTarget, scanDirectory } from "../src/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("profileTarget preserves subclass prototype methods including then when extending a stubbed external class", async () => {
  const dir = makeTempDir("perf-lab-drizzle-thenable-");
  try {
    const file = path.join(dir, "count.ts");
    fs.writeFileSync(
      file,
      [
        'import { ExternalBase } from "nonexistent-drizzle-base-pkg";',
        "",
        "export class CountBuilder extends ExternalBase {",
        "  private query: string;",
        "  constructor(query: string) {",
        "    super(query);",
        "    this.mapWith(Number);",
        "    this.query = query;",
        "  }",
        "  then(onFulfilled?: (v: number) => any, onRejected?: (e: any) => any) {",
        "    return Promise.resolve(this.query ? 1 : 0).then(onFulfilled, onRejected);",
        "  }",
        "  compute(items: number[]): number {",
        "    let total = 0;",
        "    for (let i = 0; i < items.length; i++) {",
        "      total += items[i];",
        "    }",
        "    return total;",
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );

    const thenRes = await profileTarget({
      file,
      exportName: "CountBuilder.then",
      fastSweep: true,
    });
    assert.ok(thenRes && typeof thenRes === "object");

    const computeRes = await profileTarget({
      file,
      exportName: "CountBuilder.compute",
      fastSweep: true,
    });
    assert.ok(computeRes && typeof computeRes === "object");
    assert.ok(
      computeRes.concolic.bestCost > 0,
      `expected real subclass method body to execute, got cost=${computeRes.concolic.bestCost}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scanDirectory resolves ancestor tsconfig paths aliases when scanning a package src subdirectory", async () => {
  const dir = makeTempDir("perf-lab-drizzle-tsconfig-");
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "fixture-orm", type: "module" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "~/*": ["./src/*"],
          },
        },
      }),
      "utf8",
    );
    const srcDir = path.join(dir, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(
      path.join(srcDir, "base.ts"),
      [
        "export class BaseQuery {",
        "  chunks: string[];",
        "  constructor(chunks: string[]) { this.chunks = chunks; }",
        "  mapWith(fn: unknown) { return this; }",
        "}",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(srcDir, "count.ts"),
      [
        'import { BaseQuery } from "~/base.ts";',
        "export class SubCount extends BaseQuery {",
        "  constructor(chunks: string[]) { super(chunks); }",
        "  then(onFulfilled?: (v: number) => any) {",
        "    return Promise.resolve(this.chunks.length).then(onFulfilled);",
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );

    const res = await scanDirectory({
      dir: srcDir,
      skipTrivial: false,
      maxTargets: 10,
    });
    assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary.failures));
    assert.ok(res.targetsProfiled >= 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("profileTarget terminates cleanly on sql.js-style while(stmt.step()) cursor loops", async () => {
  const dir = makeTempDir("perf-lab-drizzle-cursor-");
  try {
    const file = path.join(dir, "session.ts");
    fs.writeFileSync(
      file,
      [
        "export class CursorQuery {",
        "  constructor(private client: { prepare(sql: string): { bind(p: unknown[]): void; step(): boolean; getAsObject(): unknown; free(): void } }) {}",
        "  all(params: unknown[]): unknown[] {",
        '    const stmt = this.client.prepare("SELECT * FROM items");',
        "    stmt.bind(params);",
        "    const rows: unknown[] = [];",
        "    while (stmt.step()) {",
        "      rows.push(stmt.getAsObject());",
        "    }",
        "    stmt.free();",
        "    return rows;",
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );

    const t0 = performance.now();
    const res = await profileTarget({
      file,
      exportName: "CursorQuery.all",
      fastSweep: true,
    });
    const elapsedMs = performance.now() - t0;
    assert.ok(res && typeof res === "object");
    assert.ok(res.concolic.bestCost > 0, "expected cursor loop body to execute");
    assert.ok(elapsedMs < 3000, `expected bounded cursor loop, took ${elapsedMs.toFixed(0)}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("profileTarget bails out cleanly on unbounded recursion stack overflow during scaling", async () => {
  const dir = makeTempDir("perf-lab-drizzle-stackoverflow-");
  try {
    const file = path.join(dir, "recurse.ts");
    fs.writeFileSync(
      file,
      [
        "export function recurseEntries(obj: Record<string, unknown>): string[] {",
        "  return Object.entries(obj).reduce<string[]>((acc, [k, v]) => {",
        "    acc.push(k, ...recurseEntries(v as Record<string, unknown>));",
        "    return acc;",
        "  }, []);",
        "}",
      ].join("\n"),
      "utf8",
    );

    const t0 = performance.now();
    const res = await profileTarget({
      file,
      exportName: "recurseEntries",
      fastSweep: true,
    });
    const elapsedMs = performance.now() - t0;
    assert.ok(res && typeof res === "object");
    assert.ok(
      elapsedMs < 3000,
      `expected fast bail-out on stack overflow, took ${elapsedMs.toFixed(0)}ms`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
