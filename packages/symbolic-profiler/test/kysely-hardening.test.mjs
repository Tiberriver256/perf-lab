import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverExportedFunctions, profileTarget, scanDirectory } from "../src/index.mjs";
import { inferParameterSchemasWithChecker } from "../src/ts-type-checker.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("discoverExportedFunctions discovers methods on exported object literals and freeze() factories", () => {
  const src = [
    "function freeze<T>(obj: T): Readonly<T> { return Object.freeze(obj); }",
    "export const SelectQueryNode = freeze({",
    "  is(node: { kind: string }) { return node.kind === 'SelectQueryNode'; },",
    "  cloneWithSelections(select: { selections?: string[] }, items: string[]) {",
    "    return freeze({ ...select, selections: [...(select.selections ?? []), ...items] });",
    "  },",
    "  _internalHelper(x: number) { return x + 1; },",
    "});",
    "export const PlainFactory = Object.freeze({",
    "  build: (rows: string[]) => rows.map((r) => r.trim()),",
    "});",
    "const LocalNs = { compute(items: number[]) { return items.length; } };",
    "export { LocalNs };",
    "export default freeze({",
    "  merge(a: number[], b: number[]) { return [...a, ...b]; },",
    "});",
  ].join("\n");

  const names = discoverExportedFunctions("select-query-node.ts", src).map((e) => e.exportName);
  assert.deepEqual(names, [
    "SelectQueryNode.is",
    "SelectQueryNode.cloneWithSelections",
    "PlainFactory.build",
    "LocalNs.compute",
    "default.merge",
  ]);
});

test("profileTarget, scanDirectory, and TypeChecker handle frozen namespace factory methods", async () => {
  const dir = makeTempDir("perf-lab-kysely-freeze-");
  try {
    fs.writeFileSync(
      path.join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
        },
        include: ["./**/*.ts"],
      }),
      "utf8",
    );

    const file = path.join(dir, "node-factory.ts");
    fs.writeFileSync(
      file,
      [
        "function freeze<T>(obj: T): Readonly<T> { return Object.freeze(obj); }",
        "export interface QueryNode { readonly kind: 'QueryNode'; readonly items: ReadonlyArray<string>; }",
        "export const QueryNodeFactory = freeze({",
        "  cloneWithItems(node: QueryNode, items: ReadonlyArray<string>): Readonly<QueryNode> {",
        "    const out: string[] = [];",
        "    for (const item of items) {",
        "      if (!out.includes(item)) out.push(item);",
        "    }",
        "    return freeze({ kind: 'QueryNode', items: out });",
        "  },",
        "  countItems: (items: ReadonlyArray<string>): number => {",
        "    let total = 0;",
        "    for (let i = 0; i < items.length; i++) total += items[i].length;",
        "    return total;",
        "  },",
        "});",
      ].join("\n"),
      "utf8",
    );

    const inferred = inferParameterSchemasWithChecker(file, "QueryNodeFactory.cloneWithItems", {
      repoRoot: dir,
    });
    assert.ok(inferred && Array.isArray(inferred.params));
    assert.equal(inferred.params.length, 2);

    const res = await profileTarget({
      file,
      exportName: "QueryNodeFactory.cloneWithItems",
      repoRoot: dir,
      useTypeChecker: true,
      fastSweep: true,
    });
    assert.ok(res && typeof res === "object");

    const sweep = await scanDirectory({
      dir,
      repoRoot: dir,
      maxTargets: 10,
      skipTrivial: false,
      useTypeChecker: true,
    });
    assert.equal(sweep.targetsFailed, 0, JSON.stringify(sweep.summary.failures));
    assert.equal(sweep.targetsProfiled, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
