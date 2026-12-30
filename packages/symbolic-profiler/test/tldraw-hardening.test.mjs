import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { profileTarget } from "../src/index.mjs";
import { createFluentDbProxy, createSymbolicClientProxy } from "../src/io-boundary.mjs";
import { inferParameterSchemasWithChecker } from "../src/ts-type-checker.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("tldraw-hardening: symbolic profiler regression suite", () => {
  it("terminates Set-expansion parent walks over FluentDbProxy and ClientProxy without OOM", () => {
    const db = createFluentDbProxy("store");
    const dirty = new Set(["a"]);
    let iters = 0;
    for (const id of dirty) {
      iters++;
      assert.ok(iters < 20, "Set expansion over FluentDbProxy must terminate");
      const rec = db.unsafeGetWithoutCapture(id);
      if (rec && rec.parentId) {
        dirty.add(rec.parentId);
      }
    }
    assert.ok(db.query.ids("shape"), "FluentDbProxy chain methods also work as namespaces");

    const client = createSymbolicClientProxy("store", { recursive: true });
    const dirty2 = new Set(["a"]);
    let iters2 = 0;
    for (const id of dirty2) {
      iters2++;
      assert.ok(iters2 < 20, "Set expansion over ClientProxy must terminate");
      const rec = client.unsafeGetWithoutCapture(id);
      if (rec && rec.parentId) {
        dirty2.add(rec.parentId);
      }
    }
  });

  it("extracts public parameter properties from private constructors (factory-instantiated classes)", async () => {
    const dir = makeTempDir("perf-lab-tldraw-ctor-");
    try {
      const schemaFile = path.join(dir, "Schema.ts");
      const storeFile = path.join(dir, "Store.ts");
      fs.writeFileSync(
        schemaFile,
        `export class MySchema {
          private constructor(
            public readonly types: Record<string, { scope: string; typeName: string }>
          ) {}
          static create(types: Record<string, { scope: string; typeName: string }>) {
            return new MySchema(types);
          }
        }\n`,
      );
      fs.writeFileSync(
        storeFile,
        `import { MySchema } from "./Schema";
        export class MyStore {
          readonly count: number;
          constructor(config: { initialData?: Record<string, unknown>; schema: MySchema }) {
            this.count = Object.values(config.schema.types).length;
          }
          getCount(n: number): number {
            let sum = this.count;
            for (let i = 0; i < n; i++) sum += i;
            return sum;
          }
        }\n`,
      );

      const res = await profileTarget({
        file: storeFile,
        exportName: "MyStore.getCount",
        repoRoot: dir,
        fastSweep: true,
      });
      assert.equal(res.exportName, "MyStore.getCount");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("synthesizes constructible functions with unique type properties for constructor interfaces", async () => {
    const dir = makeTempDir("perf-lab-tldraw-util-");
    try {
      const file = path.join(dir, "Registry.ts");
      fs.writeFileSync(
        file,
        `export interface UtilCtor {
          new (host: Registry): { kind: string };
          type: string;
        }
        export class Registry {
          readonly utils: Record<string, { kind: string }> = {};
          constructor(config: { utils: UtilCtor[] }) {
            const seen = new Set<string>();
            for (const Util of config.utils) {
              if (seen.has(Util.type)) {
                throw new Error(\`Duplicate util type "\${Util.type}"\`);
              }
              seen.add(Util.type);
              this.utils[Util.type] = new Util(this);
            }
          }
          listTypes(items: string[]): string[] {
            return items.filter((k) => k in this.utils);
          }
        }\n`,
      );

      const checkerInferred = inferParameterSchemasWithChecker(file, "Registry.constructor", {
        repoRoot: dir,
      });
      assert.equal(checkerInferred.params[0].schema.props.utils.schema.element.kind, "constructor");

      const res = await profileTarget({
        file,
        exportName: "Registry.listTypes",
        repoRoot: dir,
        fastSweep: true,
        checkerCtorInferred: checkerInferred,
      });
      assert.equal(res.exportName, "Registry.listTypes");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("synthesizes false for ignore boolean flags and provides navigator/rAF/Document/HTMLElement", async () => {
    const dir = makeTempDir("perf-lab-tldraw-env-");
    try {
      const file = path.join(dir, "CanvasEnv.ts");
      fs.writeFileSync(
        file,
        `export interface Child {
          ignore?: boolean;
          value: number;
        }
        export class GroupBox {
          readonly active: Child[] = [];
          constructor(config: { children: Child[] }) {
            for (const c of config.children) {
              if (!c.ignore) this.active.push(c);
            }
            if (this.active.length === 0) {
              throw new Error("GroupBox must have at least one active child");
            }
          }
          sumValues(multiplier: number): number {
            const ua = navigator.userAgent;
            requestAnimationFrame(() => {});
            return this.active.reduce((acc, c) => acc + c.value * multiplier, ua.length);
          }
        }
        export function mountIntoContainer(doc: Document, container: HTMLElement, items: string[]): number {
          for (const text of items) {
            const el = doc.createElement("div");
            el.textContent = text;
            container.appendChild(el);
          }
          return items.length;
        }\n`,
      );

      const res1 = await profileTarget({
        file,
        exportName: "GroupBox.sumValues",
        repoRoot: dir,
        fastSweep: true,
      });
      assert.equal(res1.exportName, "GroupBox.sumValues");

      const res2 = await profileTarget({
        file,
        exportName: "mountIntoContainer",
        repoRoot: dir,
        fastSweep: true,
      });
      assert.equal(res2.exportName, "mountIntoContainer");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
