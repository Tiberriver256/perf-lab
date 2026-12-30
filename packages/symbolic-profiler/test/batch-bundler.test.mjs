import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bundleSlice,
  clearWorkspaceModuleLoaders,
  createWorkspaceModuleLoader,
  getSharedWorkspaceLoader,
} from "../src/slice-bundler.mjs";
import { clearVmScriptCache, loadUninstrumentedModule } from "../src/instrument.mjs";
import { createIoBoundary } from "../src/io-boundary.mjs";

function createMonorepoFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sym-batch-mono-"));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "batch-mono-fixture",
      private: true,
      workspaces: ["packages/*", "apps/*"],
    }),
  );

  // Workspace package @mono/text-utils
  const textUtilsDir = path.join(root, "packages/text-utils");
  fs.mkdirSync(path.join(textUtilsDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(textUtilsDir, "package.json"),
    JSON.stringify({
      name: "@mono/text-utils",
      main: "src/index.ts",
      exports: { ".": "./src/index.ts" },
    }),
  );
  fs.writeFileSync(
    path.join(textUtilsDir, "src/file-change-diff.ts"),
    `export function getFileChangeAction(diff: string): "modify" | "create" {
  return diff.includes("--- /dev/null") ? "create" : "modify";
}
export function normalizePatch(diff: string): string {
  return diff.replace(/\\r\\n/g, "\\n").trim();
}
`,
  );
  fs.writeFileSync(
    path.join(textUtilsDir, "src/index.ts"),
    `export { getFileChangeAction, normalizePatch } from "./file-change-diff.js";\n`,
  );

  // Workspace package @mono/client-core
  const clientCoreDir = path.join(root, "packages/client-core");
  fs.mkdirSync(path.join(clientCoreDir, "src/timeline"), { recursive: true });
  fs.mkdirSync(path.join(clientCoreDir, "src/diff"), { recursive: true });
  fs.writeFileSync(
    path.join(clientCoreDir, "package.json"),
    JSON.stringify({ name: "@mono/client-core", main: "src/index.ts" }),
  );
  fs.writeFileSync(
    path.join(clientCoreDir, "src/timeline/optimistic-timeline-row.ts"),
    `export interface TimelineRow { id: string; seq: number; text: string; }
export function isOptimisticRow(row: TimelineRow): boolean { return row.id.startsWith("opt_"); }
`,
  );
  fs.writeFileSync(
    path.join(clientCoreDir, "src/timeline/timeline-merge.ts"),
    `import { isOptimisticRow, type TimelineRow } from "./optimistic-timeline-row.js";
export function mergeLoadedTimelineWithLatest(loaded: TimelineRow[], latest: TimelineRow[]): TimelineRow[] {
  const seen = new Set(loaded.map((r) => r.id));
  const merged = loaded.filter((r) => !isOptimisticRow(r));
  for (const row of latest) {
    if (!seen.has(row.id)) merged.push(row);
  }
  return merged;
}
`,
  );
  fs.writeFileSync(
    path.join(clientCoreDir, "src/diff/renderable-patch.ts"),
    `import { getFileChangeAction, normalizePatch } from "@mono/text-utils";
export interface FileChange { path: string; diff: string; }
export function getRenderablePatchText(change: FileChange) {
  const action = getFileChangeAction(change.diff);
  const patch = normalizePatch(change.diff);
  if (!patch) return { action, patch: "", lineCount: 0 };
  return { action, patch, lineCount: patch.split("\\n").length };
}
`,
  );

  // Docs routes using fumadocs-mdx macro + virtual imports
  const docsDir = path.join(root, "apps/docs/app");
  fs.mkdirSync(path.join(docsDir, "lib"), { recursive: true });
  fs.mkdirSync(path.join(docsDir, "routes"), { recursive: true });
  fs.writeFileSync(
    path.join(docsDir, "lib/source.ts"),
    `import { defineDocs } from "fumadocs-mdx/macro";
const docs = defineDocs({ dir: "content" });
export const source = docs.toFumadocsSource();
export function getDocPages() { return source.files; }
`,
  );
  fs.writeFileSync(
    path.join(docsDir, "routes/docs-page.tsx"),
    `import { getDocPages } from "../lib/source.js";
export function loader() { return { count: getDocPages().length }; }
`,
  );
  fs.writeFileSync(
    path.join(docsDir, "routes/home.tsx"),
    `import serverBuild from "virtual:react-router/server-build";
export function renderHome() { return Boolean(serverBuild); }
`,
  );
  fs.writeFileSync(
    path.join(docsDir, "routes/search.ts"),
    `import { getDocPages } from "../lib/source.js";
export function searchDocs(q: string) { return getDocPages().filter((f: any) => String(f).includes(q)); }
`,
  );

  // 30 core modules + 10 server modules sharing a common utility for cache-hit testing
  const coreSrc = path.join(root, "packages/core/src");
  const serverSrc = path.join(root, "packages/server/src");
  fs.mkdirSync(coreSrc, { recursive: true });
  fs.mkdirSync(serverSrc, { recursive: true });
  fs.writeFileSync(
    path.join(coreSrc, "shared.ts"),
    `export function clampScore(n: number): number { return n < 0 ? 0 : n > 100 ? 100 : n; }\n`,
  );
  const coreFiles = [];
  for (let i = 0; i < 30; i++) {
    const f = path.join(coreSrc, `mod_${i}.ts`);
    fs.writeFileSync(
      f,
      `import { clampScore } from "./shared.js";
export function compute_${i}(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += clampScore(x + ${i});
  return s;
}
`,
    );
    coreFiles.push(f);
  }
  const serverFiles = [];
  for (let i = 0; i < 10; i++) {
    const f = path.join(serverSrc, `svc_${i}.ts`);
    fs.writeFileSync(
      f,
      `import { clampScore } from "../../core/src/shared.js";
export async function fetchSvc_${i}(id: string): Promise<number> {
  const res = await fetch("https://example.test/item/" + id);
  const data = await res.json();
  return clampScore(Number(data?.score ?? ${i}));
}
`,
    );
    serverFiles.push(f);
  }

  return { root, coreFiles, serverFiles };
}

test("createWorkspaceModuleLoader loads relative .js->.ts and monorepo workspace packages without esbuild.build", () => {
  const { root } = createMonorepoFixture();
  try {
    const loader = createWorkspaceModuleLoader({ repoRoot: root });

    // 1. Relative .js -> .ts import
    const timelineFile = path.join(root, "packages/client-core/src/timeline/timeline-merge.ts");
    const { inst: tlInst, raw: tlRaw } = loader.loadBoth(timelineFile);
    assert.equal(typeof tlRaw.mergeLoadedTimelineWithLatest, "function");
    assert.equal(typeof tlInst.exports.mergeLoadedTimelineWithLatest, "function");
    assert.ok(tlInst.branchMeta.size > 0, "Expected instrumented branch metadata");

    // 2. Monorepo workspace package (@mono/text-utils)
    const patchFile = path.join(root, "packages/client-core/src/diff/renderable-patch.ts");
    const { inst: patchInst, raw: patchRaw } = loader.loadBoth(patchFile);
    assert.equal(typeof patchRaw.getRenderablePatchText, "function");
    const rendered = patchRaw.getRenderablePatchText({
      path: "src/app.ts",
      diff: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n",
    });
    assert.ok(rendered && typeof rendered.patch === "string");

    // Calling instrumented export records branches and function calls
    patchInst.resetTrace();
    const instRendered = patchInst.exports.getRenderablePatchText({
      path: "src/app.ts",
      diff: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n",
    });
    assert.equal(instRendered.patch, rendered.patch);
    assert.ok(patchInst.trace.totalCalls > 0, "Expected trace.totalCalls > 0");
    assert.ok(patchInst.trace.branches.length > 0, "Expected trace.branches.length > 0");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("createWorkspaceModuleLoader isolates __SYM__ tracers across interleaved instrumented modules and handles circular deps", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-vm-loader-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "helper.ts"),
      `
        export function countItems(items: number[]): number {
          let total = 0;
          for (const x of items) {
            if (x > 0) total += x;
          }
          return total;
        }
      `,
    );
    fs.writeFileSync(
      path.join(tmpDir, "a.ts"),
      `
        import { countItems } from "./helper.js";
        export function runA(items: number[]): number {
          if (items.length === 0) return 0;
          return countItems(items) + 1;
        }
      `,
    );
    fs.writeFileSync(
      path.join(tmpDir, "b.ts"),
      `
        import { countItems } from "./helper.js";
        export function runB(items: number[]): number {
          if (items.length > 2) return countItems(items) * 2;
          return -1;
        }
      `,
    );
    // Circular dependency pair
    fs.writeFileSync(
      path.join(tmpDir, "circA.ts"),
      `
        import { fromB } from "./circB.js";
        export const valA = 10;
        export function computeCircular() {
          return valA + fromB();
        }
      `,
    );
    fs.writeFileSync(
      path.join(tmpDir, "circB.ts"),
      `
        import { valA } from "./circA.js";
        export function fromB() {
          return (valA ?? 0) + 5;
        }
      `,
    );

    const loader = createWorkspaceModuleLoader({ repoRoot: tmpDir, includeDirectHelpers: true });
    const instA = loader.loadInstrumented(path.join(tmpDir, "a.ts"));
    const instB = loader.loadInstrumented(path.join(tmpDir, "b.ts"));

    // Interleaved execution must keep traces completely isolated
    instA.resetTrace();
    instB.resetTrace();
    assert.equal(instA.exports.runA([1, 2, 3]), 7);
    assert.ok(instA.trace.totalLoops >= 3, "Expected direct helper loop to be traced in instA");
    assert.equal(instB.trace.totalCalls, 0, "instB trace must remain untouched when instA runs");

    assert.equal(instB.exports.runB([1, 2, 3]), 12);
    assert.ok(instB.trace.totalLoops >= 3, "Expected direct helper loop to be traced in instB");

    // Verify circular dependency resolves cleanly
    const circExports = loader.loadUninstrumented(path.join(tmpDir, "circA.ts"));
    assert.equal(circExports.computeCircular(), 25);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Vite/MDX build-time macros (fumadocs-mdx/*, virtual:*, *.mdx) are cleanly stubbed in bundleSlice and VM loader", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-macro-stub-"));
  try {
    const entryFile = path.join(tmpDir, "route.ts");
    fs.writeFileSync(
      entryFile,
      `
        import { defineDocs } from "fumadocs-mdx/macro";
        import serverBuild from "virtual:react-router/server-build";
        import docContent, { frontmatter, toc } from "./intro.mdx";

        const docs = defineDocs({ dir: "content" });
        export const docsClient = docs.client();
        export const sourceData = docs.toFumadocsSource();
        export function summarizeRoute(slug: string) {
          return {
            slug,
            hasServerBuild: Boolean(serverBuild),
            docLen: docContent.length,
            tocLen: toc.length,
            hasFrontmatter: typeof frontmatter === "object",
            fileCount: sourceData.files.length,
          };
        }
      `,
    );

    // 1. bundleSlice
    const bundled = await bundleSlice({
      entryFile,
      repoRoot: tmpDir,
      externalizeNodeModules: true,
    });
    const bundledExports = loadUninstrumentedModule(bundled.bundledCode, "bundle:route.cjs", {
      precompiled: true,
      resolveFrom: entryFile,
    });
    const sumBundle = bundledExports.summarizeRoute("intro");
    assert.equal(sumBundle.slug, "intro");
    assert.equal(sumBundle.fileCount, 0);
    assert.equal(sumBundle.tocLen, 0);
    assert.equal(sumBundle.hasFrontmatter, true);

    // 2. createWorkspaceModuleLoader
    const loader = createWorkspaceModuleLoader({ repoRoot: tmpDir });
    const { inst, raw } = loader.loadBoth(entryFile);
    const sumVm = raw.summarizeRoute("intro");
    assert.deepEqual({ ...sumVm }, { ...sumBundle });
    inst.resetTrace();
    assert.deepEqual({ ...inst.exports.summarizeRoute("intro") }, { ...sumBundle });
    assert.ok(inst.trace.totalCalls > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("docs routes load cleanly without fumadocs-mdx macro errors", async () => {
  const { root } = createMonorepoFixture();
  try {
    const loader = createWorkspaceModuleLoader({ repoRoot: root });
    const docsRoutes = [
      "apps/docs/app/lib/source.ts",
      "apps/docs/app/routes/docs-page.tsx",
      "apps/docs/app/routes/home.tsx",
      "apps/docs/app/routes/search.ts",
    ];
    for (const rel of docsRoutes) {
      const absFile = path.join(root, rel);
      const { inst, raw } = loader.loadBoth(absFile);
      assert.ok(raw && Object.keys(raw).length > 0, `Expected exports from ${rel}`);
      assert.ok(inst && inst.exports, `Expected instrumented exports from ${rel}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("createWorkspaceModuleLoader handles ioBoundary and shared cache hits across 40 workspace files", () => {
  const { root, coreFiles, serverFiles } = createMonorepoFixture();
  try {
    const files = [...coreFiles, ...serverFiles];
    assert.equal(files.length, 40);

    clearWorkspaceModuleLoaders();
    clearVmScriptCache();
    const loader = getSharedWorkspaceLoader(root);
    const t0 = performance.now();
    for (const f of coreFiles) {
      const { inst, raw } = loader.loadBoth(f);
      assert.ok(raw && inst.exports);
    }
    for (const f of serverFiles) {
      const { inst, raw } = loader.loadBoth(f, {
        instIoBoundary: createIoBoundary(),
        rawIoBoundary: createIoBoundary(),
      });
      assert.ok(raw && inst.exports);
    }
    const coldMs = performance.now() - t0;

    const stats = loader.getStats();
    assert.ok(
      stats.sharedModuleHits > 0,
      `Expected sharedModuleHits > 0, got ${stats.sharedModuleHits}`,
    );
    assert.ok(stats.resolveHits > 0, `Expected resolveHits > 0, got ${stats.resolveHits}`);

    // Second pass (warm in-memory cache, e.g. multi-export files) must be blazingly fast
    const tWarm0 = performance.now();
    for (const f of files) {
      loader.loadBoth(f);
    }
    const warmMs = performance.now() - tWarm0;
    assert.ok(
      warmMs / files.length < 15,
      `Expected warm VM load < 15ms/file, got ${(warmMs / files.length).toFixed(2)}ms/file (cold: ${(coldMs / files.length).toFixed(2)}ms/file)`,
    );
    clearWorkspaceModuleLoaders();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
