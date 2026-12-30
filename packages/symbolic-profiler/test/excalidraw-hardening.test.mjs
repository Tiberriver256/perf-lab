import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  clearWorkspaceTypeCheckerCache,
  inferParameterSchemasWithChecker,
} from "../src/ts-type-checker.mjs";

function makeTempProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-ts-checker-budget-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

describe("tsTypeToSchema OOM & WebIDL hardening (Excalidraw Round 1)", () => {
  it("short-circuits massive DOM/Canvas WebIDL interfaces without exploding schema size", () => {
    const dir = makeTempProject({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          lib: ["ES2022", "DOM"],
          strict: true,
        },
      }),
      "render.ts": `
        export interface BoxA { type: "a"; x: number; y: number; canvas: HTMLCanvasElement; }
        export interface BoxB { type: "b"; x: number; y: number; doc: Document; }
        export interface BoxC { type: "c"; x: number; y: number; el: HTMLElement; }
        export type Shape = BoxA | BoxB | BoxC;
        export function renderShape(
          ctx: CanvasRenderingContext2D,
          canvas: HTMLCanvasElement,
          shapes: readonly Shape[],
        ): number {
          return shapes.length + ctx.lineWidth + canvas.width;
        }
      `,
    });

    try {
      clearWorkspaceTypeCheckerCache();
      const t0 = performance.now();
      const inferred = inferParameterSchemasWithChecker(
        path.join(dir, "render.ts"),
        "renderShape",
        { repoRoot: dir },
      );
      const elapsedMs = performance.now() - t0;

      assert.ok(inferred, "should infer schemas with TypeChecker");
      assert.equal(inferred.found, true);
      assert.equal(inferred.params.length, 3);
      assert.equal(inferred.params[0].schema.kind, "object");
      assert.equal(inferred.params[0].schema.name, "CanvasRenderingContext2D");
      assert.equal(inferred.params[0].schema.incomplete, true);
      assert.equal(Object.keys(inferred.params[0].schema.props).length, 0);
      assert.equal(inferred.params[1].schema.name, "HTMLCanvasElement");
      assert.equal(inferred.params[1].schema.incomplete, true);
      assert.equal(inferred.params[2].schema.kind, "array");

      const serializedBytes = JSON.stringify(inferred).length;
      assert.ok(
        serializedBytes < 64_000,
        `expected compact schema (<64KB), got ${serializedBytes} bytes`,
      );
      assert.ok(elapsedMs < 15_000, `expected fast inference, took ${elapsedMs}ms`);
    } finally {
      clearWorkspaceTypeCheckerCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces global node budget and per-object property cap on wide combinatorial union graphs", () => {
    const manyFields = Array.from({ length: 80 }, (_, i) => `f${i}: number;`).join("\n  ");
    const variants = Array.from(
      { length: 12 },
      (_, i) =>
        `export interface Variant${i} { kind: "v${i}"; next?: WideUnion; list: WideUnion[]; ${manyFields} }`,
    ).join("\n");

    const dir = makeTempProject({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
        },
      }),
      "wide.ts": `
        ${variants}
        export type WideUnion = ${Array.from({ length: 12 }, (_, i) => `Variant${i}`).join(" | ")};
        export interface BigState {
          items: WideUnion[];
          active: WideUnion | null;
          ${manyFields}
        }
        export function walkWide(state: BigState, items: WideUnion[]): number {
          return state.items.length + items.length;
        }
      `,
    });

    try {
      clearWorkspaceTypeCheckerCache();
      const inferred = inferParameterSchemasWithChecker(path.join(dir, "wide.ts"), "walkWide", {
        repoRoot: dir,
      });

      assert.ok(inferred, "should infer wide union schemas without OOM");
      assert.equal(inferred.found, true);
      assert.equal(inferred.params.length, 2);
      const stateProps = Object.keys(inferred.params[0].schema.props ?? {});
      assert.ok(
        stateProps.length <= 48,
        `expected per-object prop cap <= 48, got ${stateProps.length}`,
      );
      assert.equal(inferred.params[0].schema.incomplete, true);

      const serializedBytes = JSON.stringify(inferred).length;
      assert.ok(
        serializedBytes < 128_000,
        `expected budgeted schema (<128KB), got ${serializedBytes} bytes`,
      );
    } finally {
      clearWorkspaceTypeCheckerCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
