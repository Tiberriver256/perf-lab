import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { profileTarget } from "../src/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("recording proxy probe budget terminates infinite inheritance-chain while loops without hanging", async () => {
  const dir = makeTempDir("perf-lab-prisma-probe-budget-");
  try {
    const file = path.join(dir, "contract.ts");
    fs.writeFileSync(
      file,
      `export interface ModelEntry {
  fields?: Record<string, { nullable?: boolean }>;
  base?: { namespace: string; model: string };
}
export interface Contract {
  domain: { namespaces: Record<string, { models: Record<string, ModelEntry> }> };
}
export function domainFieldOf(
  contract: Contract,
  namespaceId: string,
  modelName: string,
  name: string,
): { nullable?: boolean } | undefined {
  let model = contract.domain.namespaces[namespaceId]?.models[modelName];
  while (model !== undefined) {
    const fields = model.fields ?? {};
    if (Object.hasOwn(fields, name)) return fields[name];
    const base = model.base;
    model = base === undefined ? undefined : contract.domain.namespaces[base.namespace]?.models[base.model];
  }
  return undefined;
}
`,
      "utf8",
    );
    const t0 = Date.now();
    const res = await profileTarget({
      file,
      exportName: "domainFieldOf",
      repoRoot: dir,
      fastSweep: true,
    });
    const elapsedMs = Date.now() - t0;
    assert.ok(res && res.scaling, "expected domainFieldOf to profile cleanly");
    assert.ok(elapsedMs < 10_000, `expected fast completion, took ${elapsedMs}ms`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("constructor calling structuredClone on nested descriptor parameter falls back to plain cloneable data", async () => {
  const dir = makeTempDir("perf-lab-prisma-structured-clone-");
  try {
    const file = path.join(dir, "projection.ts");
    fs.writeFileSync(
      file,
      `export interface CodecRef {
  readonly codecId: string;
  readonly typeParams?: Record<string, unknown>;
}
export interface ProjectionExpr {
  rewrite(fn: (x: string) => string): ProjectionExpr;
}
function freezeCodecRef(codec: CodecRef): CodecRef {
  const typeParams = codec.typeParams === undefined ? undefined : structuredClone(codec.typeParams);
  return Object.freeze({ codecId: codec.codecId, typeParams });
}
export class CodecJsonValueProjection {
  readonly codec: CodecRef;
  readonly value: ProjectionExpr;
  constructor(value: ProjectionExpr, codec: CodecRef) {
    this.value = value;
    this.codec = freezeCodecRef(codec);
    Object.freeze(this);
  }
  accept<R>(visitor: { codec(p: CodecJsonValueProjection): R }): R {
    return visitor.codec(this);
  }
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "CodecJsonValueProjection.accept",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected CodecJsonValueProjection.accept to profile cleanly");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("batched scaling and calibration handle SYM_LOOP_LIMIT on recursive graph walks without failing", async () => {
  const dir = makeTempDir("perf-lab-prisma-loop-limit-");
  try {
    const file = path.join(dir, "recursive.ts");
    fs.writeFileSync(
      file,
      `export function walkSelfReferential(nodes: Record<string, { next?: string; value: number }>, start: string): number {
  let curr = nodes[start];
  let sum = 0;
  while (curr) {
    sum += curr.value ?? 1;
    curr = curr.next ? nodes[curr.next] : undefined;
  }
  return sum;
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "walkSelfReferential",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected walkSelfReferential to profile cleanly");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("quick calibration handles domain validation throws on scaled inputs (including non-Error thrown values)", async () => {
  const dir = makeTempDir("perf-lab-prisma-scaled-throw-");
  try {
    const file = path.join(dir, "conflict.ts");
    fs.writeFileSync(
      file,
      `export function requireValidRows(rows: readonly Record<string, unknown>[], maxRows: number): number {
  if (rows.length > Math.max(2, maxRows)) {
    // Mimic throwing a stubbed/non-Error error factory result
    throw Object.assign(() => {}, { code: "ARGUMENT_INVALID" });
  }
  let count = 0;
  for (const row of rows) {
    if (row && typeof row === "object") count++;
  }
  return count;
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "requireValidRows",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected requireValidRows to profile cleanly");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
