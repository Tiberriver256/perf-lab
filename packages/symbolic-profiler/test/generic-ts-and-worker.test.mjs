import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSandboxContext } from "../src/instrument.mjs";
import { discoverShapeWithProxy, inferParameterSchemas } from "../src/shape-synthesizer.mjs";
import { createWorkspaceModuleLoader } from "../src/slice-bundler.mjs";

test("discoverShapeWithProxy records callable nested methods and return shapes", () => {
  const fn = (column) => {
    const leaves = column.getLeafColumns();
    let count = 0;
    for (let i = 0; i < leaves.length; i++) {
      if (leaves[i].id) count += 1;
    }
    return count;
  };
  const discovered = discoverShapeWithProxy(fn, [
    {
      name: "column",
      optional: false,
      destructuredProps: null,
      schema: { kind: "external", name: "Column_Internal" },
    },
  ]);
  const getLeaves = discovered[0].schema.props.getLeafColumns;
  assert.equal(getLeaves.schema.kind, "function");
  assert.equal(getLeaves.schema.returnSchema.kind, "array");
  assert.equal(getLeaves.schema.returnSchema.element.props.id.schema.kind, "string");
});

test("inferParameterSchemas unwraps Omit heritage and marks unresolved mixins incomplete for proxy fallback", () => {
  const src = `
    interface BaseColumn {
      id: string;
      depth: number;
      dropped: boolean;
    }
    interface DerivedColumn extends Omit<BaseColumn, "dropped">, UnresolvedFeatureMixin {
      extra: string;
    }
    export function readDerived(col: DerivedColumn) {
      const items = col.getLeafColumns();
      return col.id.length + col.extra.length + items.length;
    }
  `;
  const info = inferParameterSchemas(src, "derived.ts", "readDerived");
  assert.equal(info.found, true);
  const colSchema = info.params[0].schema;
  assert.equal(colSchema.kind, "object");
  assert.equal(colSchema.incomplete, true);
  assert.ok(colSchema.props.id, "inherited id from Omit<BaseColumn, 'dropped'>");
  assert.ok(!colSchema.props.dropped, "omitted property stays omitted");
  assert.ok(colSchema.props.extra, "own property preserved");

  const discovered = discoverShapeWithProxy(
    (col) => col.getLeafColumns().map((x) => x.id).length + col.id.length,
    info.params,
  );
  assert.equal(discovered[0].schema.props.getLeafColumns.schema.kind, "function");
  assert.equal(discovered[0].schema.props.getLeafColumns.schema.returnSchema.kind, "array");
});

test("sync functions with external domain types calling methods stay external instead of async-client", () => {
  const src = `
    export function syncColumnOp(column: Column_Internal) {
      return column.getLeafColumns().length;
    }
  `;
  const info = inferParameterSchemas(src, "sync-op.ts", "syncColumnOp");
  assert.equal(info.params[0].schema.kind, "external");
  assert.equal(info.params[0].schema.name, "Column_Internal");
});

test("createSandboxContext exposes Web Worker self global", () => {
  const { ctx } = createSandboxContext();
  assert.equal(typeof ctx.self, "object");
  assert.equal(typeof ctx.self.addEventListener, "function");
  assert.equal(typeof ctx.self.postMessage, "function");
});

test("createWorkspaceModuleLoader stubs uninstalled bare packages when repo has no node_modules", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-no-nm-"));
  try {
    const entry = path.join(tmpRoot, "entry.ts");
    fs.writeFileSync(
      entry,
      `
      import { Store } from "@uninstalled-pkg/store";
      export function createCount(n: number) {
        const s = new Store(n);
        return typeof s === "function" || typeof s === "object" ? n : 0;
      }
      `,
    );
    const loader = createWorkspaceModuleLoader({ repoRoot: tmpRoot });
    const loaded = loader.loadInstrumented(entry);
    assert.equal(typeof loaded.exports.createCount, "function");
    assert.equal(loaded.exports.createCount(42), 42);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
