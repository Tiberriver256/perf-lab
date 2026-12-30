import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  autoSynthesizeForFunction,
  bundleSlice,
  collectImportedTypeSources,
  createBrowserGlobals,
  createIoBoundary,
  inferParameterSchemas,
  loadInstrumentedModule,
  profileReactComponent,
  profileTarget,
  resolveWorkspaceSpecifier,
} from "../src/index.mjs";

test("Round 4 Fix 1: nested array-of-objects with inner arrays synthesizes non-empty distinct inner arrays", async () => {
  const src = `
    export interface SectionEntry {
      readonly id: string;
      readonly label: string;
    }
    export interface DirectorySection {
      readonly id: string;
      readonly title: string;
      readonly entries: readonly SectionEntry[];
    }
    export function countSectionEntries(props: {
      readonly sections: readonly DirectorySection[];
    }): number {
      let total = 0;
      for (const section of props.sections) {
        total += section.entries.length;
        for (const entry of section.entries) {
          if (entry.label.length > 0) total += 1;
        }
      }
      return total;
    }
  `;

  const synth = autoSynthesizeForFunction({
    sourceText: src,
    filename: "section-list.ts",
    exportName: "countSectionEntries",
    rawFn: () => 0,
  });

  // Scaling even the minimal initialInput (`sections: []`) must synthesize full section objects with non-empty inner `entries`
  const scaledFromMinimal = synth.scaleInput(synth.initialInput, 6);
  assert.equal(scaledFromMinimal.sections.length, 6);
  for (const sec of scaledFromMinimal.sections) {
    assert.ok(Array.isArray(sec.entries), "section.entries must be an array");
    assert.ok(sec.entries.length >= 2, "section.entries must be non-empty");
    assert.equal(typeof sec.entries[0].label, "string");
  }
  assert.notEqual(
    scaledFromMinimal.sections[0].entries,
    scaledFromMinimal.sections[1].entries,
    "each section must receive a distinct inner entries array",
  );
  assert.notEqual(
    scaledFromMinimal.sections[0].entries[0].id,
    scaledFromMinimal.sections[1].entries[0].id,
    "inner entry keys must be distinct across sections",
  );

  const prof = await profileTarget({
    sourceText: src,
    filename: "section-list.ts",
    exportName: "countSectionEntries",
    smallNs: [8, 16, 32],
    largeN: 64,
    calibrationDurationMs: 25,
  });
  assert.ok(prof.projection.predictedLargeMs >= 0);
});

test("Round 4 Fix 2: recursive tree types terminate cleanly with empty child arrays instead of strings", async () => {
  const src = `
    export interface TreeNode {
      id: string;
      title: string;
      children: TreeItem[];
    }
    export type TreeItem = { kind: "node"; node: TreeNode };

    function collectNode(node: TreeNode): string[] {
      return [node.title, ...getTreeDescendants(node.children)];
    }

    export function getTreeDescendants(items: readonly TreeItem[]): string[] {
      return items.flatMap((item) => collectNode(item.node));
    }
  `;

  const inferred = inferParameterSchemas(src, "tree.ts", "getTreeDescendants");
  const childrenSchema = inferred.params[0].schema.element.props.node.schema.props.children.schema;
  assert.equal(childrenSchema.kind, "array");
  assert.equal(childrenSchema.element.kind, "recursive-ref");

  const prof = await profileTarget({
    sourceText: src,
    filename: "tree.ts",
    exportName: "getTreeDescendants",
    smallNs: [8, 16, 32],
    largeN: 64,
    calibrationDurationMs: 25,
  });
  assert.ok(prof.projection.predictedLargeMs >= 0);
});

test("Round 4 Fix 3: Node VM sandbox and CJS slice bundler support __filename, __dirname, and import.meta.url", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-r4-meta-"));
  try {
    const helperPath = path.join(tmpDir, "helper.mjs");
    const entryPath = path.join(tmpDir, "entry.mjs");
    fs.writeFileSync(helperPath, "export function tag(s) { return s.toUpperCase(); }\n", "utf8");
    fs.writeFileSync(
      entryPath,
      `
      import path from "node:path";
      import { fileURLToPath } from "node:url";
      import { tag } from "./helper.mjs";

      const __dir = path.dirname(fileURLToPath(import.meta.url));
      export function formatItems(items) {
        return items.map((x) => tag(__dir + "/" + x));
      }
      `,
      "utf8",
    );

    const bundled = await bundleSlice({
      entryFile: entryPath,
      repoRoot: tmpDir,
      platform: "node",
      format: "cjs",
    });
    const inst = loadInstrumentedModule(bundled.bundledCode, entryPath, { precompiled: true });
    const out = inst.exports.formatItems(["a", "b"]);
    assert.equal(out.length, 2);
    assert.ok(out[0].endsWith("/A"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Round 4 Fix 4: slice-bundler resolves tsconfig.json paths aliases (@/*) with JSONC comments", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-r4-paths-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "src", "lib"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "src", "components"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "tsconfig.json"),
      `{
        // JSONC comment like apps/app/tsconfig.json
        "compilerOptions": {
          "paths": {
            "@/*": ["./src/*"]
          }
        }
      }`,
      "utf8",
    );
    const libFile = path.join(tmpDir, "src", "lib", "types.ts");
    const compFile = path.join(tmpDir, "src", "components", "Card.tsx");
    fs.writeFileSync(libFile, "export interface CardItem { id: string; title: string; }\n", "utf8");
    fs.writeFileSync(
      compFile,
      `import type { CardItem } from "@/lib/types";\nexport function Card(props: { items: CardItem[] }) { return props.items.length; }\n`,
      "utf8",
    );

    const resolved = resolveWorkspaceSpecifier("@/lib/types", path.dirname(compFile), {
      repoRoot: tmpDir,
    });
    assert.equal(resolved, libFile);

    const extras = collectImportedTypeSources(compFile, { repoRoot: tmpDir });
    assert.ok(extras.some((e) => e.filename.endsWith("src/lib/types.ts")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

import { installMiniReactPackages } from "./_react-fixture-helper.mjs";

test("Round 4 Fix 5: browser globals expose EventTarget and React SSR harness handles 2-arg useSyncExternalStore", async () => {
  const globals = createBrowserGlobals();
  assert.equal(typeof globals.EventTarget, "function");
  assert.equal(typeof globals.window.EventTarget, "function");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-round4-toaster-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "toaster-fixture", private: true }),
    );
    installMiniReactPackages(tmpDir);
    const toasterFile = path.join(tmpDir, "AppToasterView.tsx");
    fs.writeFileSync(
      toasterFile,
      `
import React, { useSyncExternalStore } from "react";

let toasts = [{ id: "t1", message: "Saved" }];
const subscribe = (_cb: () => void) => () => {};
const getSnapshot = () => toasts;

export function AppToasterView({ maxItems }: { maxItems: number }) {
  const items = useSyncExternalStore(subscribe, getSnapshot);
  const visible = items.slice(0, Math.max(1, maxItems));
  return (
    <div className="toaster">
      {visible.map((t) => (
        <p key={t.id}>{t.message}</p>
      ))}
    </div>
  );
}
`,
    );
    const res = await profileReactComponent({
      file: toasterFile,
      exportName: "AppToasterView",
      repoRoot: tmpDir,
      smallNs: [2, 4, 8],
      largeN: 16,
      calibrationDurationMs: 25,
    });
    assert.ok(res.projection.predictedLargeMs >= 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Round 4 Fix 6: io-boundary fs mock provides mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync", () => {
  const io = createIoBoundary();
  const fsMock = io.mocks["node:fs"];
  const dir = fsMock.mkdtempSync("/tmp/v8-deopt-");
  assert.equal(typeof dir, "string");
  assert.ok(dir.startsWith("/tmp/v8-deopt-"));
  fsMock.mkdirSync(dir);
  fsMock.writeFileSync(`${dir}/a.js`, "1");
  fsMock.unlinkSync(`${dir}/a.js`);
  fsMock.rmSync(dir);
  assert.ok(io.getStats().totalIoOps >= 5);
});
