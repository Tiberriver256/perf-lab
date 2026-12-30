import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  autoSynthesizeForFunction,
  discoverShapeWithProxy,
  inferParameterSchemas,
  profileTarget,
} from "../src/index.mjs";
import { inferParameterSchemasWithChecker } from "../src/ts-type-checker.mjs";

test("discoverShapeWithProxy supports Object.values and object spread on nested callable proxies", () => {
  const fn = (input) => {
    const { ...rest } = input.features;
    let sum = Object.values(rest).length;
    for (const item of Object.values(input.registry.items)) {
      sum += item.label.length;
    }
    return sum + input.createdAt.getTime();
  };
  const discovered = discoverShapeWithProxy(fn, [
    { name: "input", optional: false, destructuredProps: null, schema: { kind: "unknown" } },
  ]);
  const root = discovered[0].schema.props;
  assert.equal(root.registry.schema.props.items.schema.kind, "record");
  assert.equal(root.createdAt.schema.kind, "date");
});

test("NonNullable indexed access, object keyword, and intersection-with-union synthesize valid inputs", async () => {
  const src = `
export interface Feature {
  initColumn?: (col: { id: string }) => void;
}
export interface BaseDef {
  footer?: string;
}
export type ColDef = BaseDef & ({ id: string; header?: string } | { header: string; id?: string });
export interface TableLike {
  _initFns: Array<NonNullable<Feature["initColumn"]>>;
  _proto?: object;
}
export function buildColumn(table: TableLike, def: ColDef): { id: string; ran: number } {
  if (!def.id) throw new Error("missing id");
  const col = Object.create(table._proto ?? null);
  col.id = def.id;
  let ran = 0;
  for (let i = 0; i < table._initFns.length; i++) {
    table._initFns[i](col);
    ran++;
  }
  return { id: col.id, ran };
}
`;
  const res = await profileTarget({
    sourceText: src,
    filename: "build-column.ts",
    exportName: "buildColumn",
    fastSweep: true,
    smallNs: [4, 8],
    largeN: 32,
    maxSteps: 10,
    calibrationDurationMs: 25,
  });
  assert.ok(res.concolic.pathsExplored >= 1);
  assert.ok(res.projection.predictedLargeMs >= 0);
});

test("wrapper mapped types preserve wrapper shape and *ById proxy records work with Object.create", async () => {
  const src = `
export interface StateAll {
  pinning: { start: string[]; end: string[] };
}
export type AtomsAll = {
  [K in keyof StateAll]?: ReadonlyAtom<StateAll[K]>;
};
export interface MiniTable {
  atoms: AtomsAll;
  getCoreRowModel(): any;
}
export function rebuildWithAtoms(table: MiniTable) {
  const pinning = table.atoms.pinning?.get() ?? { start: [], end: [] };
  const core = table.getCoreRowModel();
  const rowsById = Object.create(core.rowsById);
  return { count: pinning.start.length, hasMap: typeof rowsById === "object" };
}
`;
  const res = await profileTarget({
    sourceText: src,
    filename: "atoms-and-rows.ts",
    exportName: "rebuildWithAtoms",
    fastSweep: true,
    smallNs: [4, 8],
    largeN: 32,
    maxSteps: 10,
    calibrationDurationMs: 25,
  });
  assert.ok(res.projection.predictedLargeMs >= 0);
});

test("recursive-ref arrays scale as empty arrays and cross-type method back-pointers resolve live ancestors", async () => {
  const src = `
export interface MiniCol {
  id: string;
  columns: Array<MiniCol>;
  table: MiniTbl;
  getFlat(): Array<MiniCol>;
}
export interface MiniTbl {
  options: { enabled: boolean };
  getColumn(id: string): MiniCol;
}
export interface MiniHeader {
  column: MiniCol;
  table: MiniTbl;
}
export function collectFlat(col: MiniCol): Array<MiniCol> {
  return [col, ...col.columns.flatMap((c) => c.getFlat())];
}
export function readHeaderOption(header: MiniHeader): boolean {
  const col = header.table.getColumn(header.column.id);
  return Boolean(col.table.options.enabled);
}
`;
  const r1 = await profileTarget({
    sourceText: src,
    filename: "recursive-cols.ts",
    exportName: "collectFlat",
    fastSweep: true,
    smallNs: [4, 8],
    largeN: 32,
    maxSteps: 10,
    calibrationDurationMs: 25,
  });
  assert.ok(r1.projection.predictedLargeMs >= 0);

  const r2 = await profileTarget({
    sourceText: src,
    filename: "recursive-cols.ts",
    exportName: "readHeaderOption",
    fastSweep: true,
    smallNs: [4, 8],
    largeN: 32,
    maxSteps: 10,
    calibrationDurationMs: 25,
  });
  assert.ok(r2.projection.predictedLargeMs >= 0);
});

test("TypeChecker marks intersections with conditional members incomplete and handles object keyword", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-tc-cond-"));
  try {
    const file = path.join(tmpDir, "cond.ts");
    fs.writeFileSync(
      file,
      `
export type TableWithCond<T extends Record<string, unknown>> = {
  proto?: object;
  id: string;
} & (T extends { extra: any } ? { extraMethod(): number } : {});

export function runTable<T extends Record<string, unknown>>(t: TableWithCond<T>) {
  return t.id;
}
`,
    );
    const inferred = inferParameterSchemasWithChecker(file, "runTable", { repoRoot: tmpDir });
    assert.ok(inferred && inferred.found);
    assert.equal(inferred.params[0].schema.props.proto.schema.kind, "object");
    assert.equal(inferred.params[0].schema.incomplete, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("mutually recursive interfaces terminate quickly during AST schema inference", () => {
  const src = `
export interface A { b: B; c: C; d: D; e: E; f: F; g: G; h: H; }
export interface B { a: A; c: C; d: D; e: E; f: F; g: G; h: H; }
export interface C { a: A; b: B; d: D; e: E; f: F; g: G; h: H; }
export interface D { a: A; b: B; c: C; e: E; f: F; g: G; h: H; }
export interface E { a: A; b: B; c: C; d: D; f: F; g: G; h: H; }
export interface F { a: A; b: B; c: C; d: D; e: E; g: G; h: H; }
export interface G { a: A; b: B; c: C; d: D; e: E; f: F; h: H; }
export interface H { a: A; b: B; c: C; d: D; e: E; f: F; g: G; }
export function touch(x: A) { return Boolean(x); }
`;
  const t0 = performance.now();
  const inf = inferParameterSchemas(src, "mutual.ts", "touch");
  const elapsed = performance.now() - t0;
  assert.equal(inf.found, true);
  assert.ok(elapsed < 500, `Expected <500ms, took ${elapsed.toFixed(1)}ms`);

  const syn = autoSynthesizeForFunction({
    sourceText: src,
    filename: "mutual.ts",
    exportName: "touch",
    rawFn: (x) => Boolean(x),
  });
  assert.equal(typeof syn.seedVariants[0], "object");
});
