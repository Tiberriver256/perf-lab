import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bundleSlice,
  collectImportedTypeSources,
  createWorkspaceModuleLoader,
  detectRepoRoot,
  discoverWorkspacePackages,
  hasLocalOrWorkspaceImports,
  inferParameterSchemas,
  loadUninstrumentedModule,
  profileTarget,
  validateCpuProfile,
} from "../src/index.mjs";

function createSliceMonorepoFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sym-slice-mono-"));
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "slice-mono-fixture", private: true, workspaces: ["packages/*"] }),
  );

  // @acme/server-contract
  const contractDir = path.join(root, "packages/server-contract");
  fs.mkdirSync(path.join(contractDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(contractDir, "package.json"),
    JSON.stringify({
      name: "@acme/server-contract",
      main: "src/index.ts",
      exports: { ".": "./src/index.ts" },
    }),
  );
  fs.writeFileSync(
    path.join(contractDir, "src/index.ts"),
    `export interface FileChangeRecord {
  path: string;
  diff: string;
  binary?: boolean;
}
`,
  );

  // @acme/text-utils (multiple internal modules for >=5 module closure)
  const textDir = path.join(root, "packages/text-utils");
  fs.mkdirSync(path.join(textDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(textDir, "package.json"),
    JSON.stringify({
      name: "@acme/text-utils",
      main: "src/index.ts",
      exports: { ".": "./src/index.ts" },
    }),
  );
  fs.writeFileSync(
    path.join(textDir, "src/line-split.ts"),
    `export function splitPatchLines(text: string): string[] { return text.replace(/\\r\\n/g, "\\n").split("\\n"); }\n`,
  );
  fs.writeFileSync(
    path.join(textDir, "src/hunk-header.ts"),
    `export function isHunkHeader(line: string): boolean { return line.startsWith("@@ "); }\n`,
  );
  fs.writeFileSync(
    path.join(textDir, "src/path-clean.ts"),
    `export function cleanPath(p: string): string { return p.replace(/^\\/+/, ""); }\n`,
  );
  fs.writeFileSync(
    path.join(textDir, "src/file-change-diff.ts"),
    `import { splitPatchLines } from "./line-split.js";
import { isHunkHeader } from "./hunk-header.js";
import { cleanPath } from "./path-clean.js";

export function getFileChangeAction(diff: string): "create" | "delete" | "modify" {
  const lines = splitPatchLines(diff);
  if (lines.some((l) => l === "--- /dev/null")) return "create";
  if (lines.some((l) => l === "+++ /dev/null")) return "delete";
  return "modify";
}

export function formatDiffSummary(filePath: string, diff: string): { path: string; hunks: number; patch: string } {
  const lines = splitPatchLines(diff);
  let hunks = 0;
  for (const line of lines) {
    if (isHunkHeader(line)) hunks++;
  }
  return { path: cleanPath(filePath), hunks, patch: lines.join("\\n") };
}
`,
  );
  fs.writeFileSync(
    path.join(textDir, "src/index.ts"),
    `export { getFileChangeAction, formatDiffSummary } from "./file-change-diff.js";\n`,
  );

  // @acme/client-core
  const clientDir = path.join(root, "packages/client-core");
  fs.mkdirSync(path.join(clientDir, "src/timeline"), { recursive: true });
  fs.mkdirSync(path.join(clientDir, "src/diff"), { recursive: true });
  fs.writeFileSync(
    path.join(clientDir, "package.json"),
    JSON.stringify({
      name: "@acme/client-core",
      main: "src/index.ts",
      exports: { ".": "./src/index.ts" },
    }),
  );
  fs.writeFileSync(
    path.join(clientDir, "src/timeline/optimistic-timeline-row.ts"),
    `export interface TimelineEntry { id: string; text: string; }
export function isOptimisticEntry(e: TimelineEntry): boolean { return e.id.startsWith("tmp_"); }
`,
  );
  fs.writeFileSync(
    path.join(clientDir, "src/timeline/timeline-merge.ts"),
    `import { isOptimisticEntry, type TimelineEntry } from "./optimistic-timeline-row.js";
export function mergeLoadedTimelineWithLatest(loaded: TimelineEntry[], latest: TimelineEntry[]): TimelineEntry[] {
  const out = loaded.filter((r) => !isOptimisticEntry(r));
  const ids = new Set(out.map((r) => r.id));
  for (const item of latest) {
    if (!ids.has(item.id)) out.push(item);
  }
  return out;
}
`,
  );
  fs.writeFileSync(
    path.join(clientDir, "src/diff/renderable-patch.ts"),
    `import type { FileChangeRecord } from "@acme/server-contract";
import { formatDiffSummary, getFileChangeAction } from "@acme/text-utils";

export function getRenderablePatchText(change: FileChangeRecord) {
  if (change.binary) {
    return { action: "modify" as const, patch: "", hunks: 0, path: change.path };
  }
  const action = getFileChangeAction(change.diff);
  const summary = formatDiffSummary(change.path, change.diff);
  return { action, ...summary };
}
`,
  );

  // @acme/core (transitive closure >= 8 modules)
  const coreDir = path.join(root, "packages/core/src/domain");
  fs.mkdirSync(coreDir, { recursive: true });
  fs.writeFileSync(
    path.join(root, "packages/core/package.json"),
    JSON.stringify({ name: "@acme/core", main: "src/domain/timeSnapshot.ts" }),
  );
  fs.writeFileSync(
    path.join(coreDir, "geoMap.ts"),
    `export function normalizeCoord(n: number): number { return Math.round(n * 100) / 100; }\n`,
  );
  fs.writeFileSync(
    path.join(coreDir, "placesDirectory.ts"),
    `import { normalizeCoord } from "./geoMap.js";
export function formatPlace(name: string, lat: number): string { return \`\${name}@\${normalizeCoord(lat)}\`; }
`,
  );
  const helperImports = [];
  const helperCalls = [];
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(
      path.join(coreDir, `layer${i}.ts`),
      `export function scoreLayer${i}(x: number): number { return x + ${i}; }\n`,
    );
    helperImports.push(`import { scoreLayer${i} } from "./layer${i}.js";`);
    helperCalls.push(`scoreLayer${i}(year)`);
  }
  fs.writeFileSync(
    path.join(coreDir, "timeSnapshot.ts"),
    `import { formatPlace } from "./placesDirectory.js";
${helperImports.join("\n")}
export function computeTimeSnapshot(year: number, place: string) {
  const score = ${helperCalls.join(" + ")};
  return { label: formatPlace(place, year), score };
}
`,
  );

  return root;
}

test("detectRepoRoot and discoverWorkspacePackages find monorepo roots and workspace packages", () => {
  const root = createSliceMonorepoFixture();
  try {
    const patchFile = path.join(root, "packages/client-core/src/diff/renderable-patch.ts");
    assert.equal(detectRepoRoot(patchFile), root);

    const pkgs = discoverWorkspacePackages(root);
    assert.ok(pkgs.has("@acme/text-utils"), "Expected @acme/text-utils in workspace");
    assert.ok(pkgs.has("@acme/client-core"), "Expected @acme/client-core in workspace");
    assert.ok(pkgs.has("@acme/server-contract"), "Expected @acme/server-contract in workspace");
    assert.ok(pkgs.has("@acme/core"), "Expected @acme/core in workspace");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("hasLocalOrWorkspaceImports distinguishes type-only imports from runtime imports", () => {
  assert.equal(
    hasLocalOrWorkspaceImports(
      `import type { Foo } from "@bb/server-contract";\nexport const x = 1;`,
      "a.ts",
    ),
    false,
  );
  assert.equal(
    hasLocalOrWorkspaceImports(`import fs from "node:fs";\nexport const x = 1;`, "a.ts"),
    false,
  );
  assert.equal(
    hasLocalOrWorkspaceImports(
      `import { helper } from "./helper.js";\nexport const x = helper();`,
      "a.ts",
    ),
    true,
  );
  assert.equal(
    hasLocalOrWorkspaceImports(
      `import { type Foo, bar } from "@bb/text-utils";\nexport const x = bar();`,
      "a.ts",
    ),
    true,
  );
  assert.equal(hasLocalOrWorkspaceImports(`export { thing } from "./other.js";`, "a.ts"), true);
});

test("bundleSlice resolves relative .js->.ts imports and workspace packages with zero mocks", async () => {
  const root = createSliceMonorepoFixture();
  try {
    // 1. Relative .js -> .ts import
    const timelineBundle = await bundleSlice({
      entryFile: path.join(root, "packages/client-core/src/timeline/timeline-merge.ts"),
      exportName: "mergeLoadedTimelineWithLatest",
    });
    assert.equal(timelineBundle.moduleCount, 2);
    assert.ok(timelineBundle.inputFiles.some((f) => f.endsWith("optimistic-timeline-row.ts")));
    assert.ok(timelineBundle.sourceMap && typeof timelineBundle.sourceMap.mappings === "string");

    const timelineExports = loadUninstrumentedModule(
      timelineBundle.bundledCode,
      "bundle:timeline-merge.cjs",
      {
        precompiled: true,
      },
    );
    assert.equal(typeof timelineExports.mergeLoadedTimelineWithLatest, "function");

    // 2. Monorepo workspace package (@acme/text-utils)
    const patchBundle = await bundleSlice({
      entryFile: path.join(root, "packages/client-core/src/diff/renderable-patch.ts"),
      exportName: "getRenderablePatchText",
    });
    assert.ok(patchBundle.moduleCount >= 5, `Expected >=5 modules, got ${patchBundle.moduleCount}`);
    assert.ok(patchBundle.inputFiles.some((f) => f.includes("packages/text-utils/src/")));

    const patchExports = loadUninstrumentedModule(
      patchBundle.bundledCode,
      "bundle:renderable-patch.cjs",
      {
        precompiled: true,
      },
    );
    const rendered = patchExports.getRenderablePatchText({
      path: "src/app.ts",
      diff: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n",
    });
    assert.ok(rendered && typeof rendered.patch === "string");

    // 3. Larger transitive closure (timeSnapshot.ts)
    const snapshotBundle = await bundleSlice({
      entryFile: path.join(root, "packages/core/src/domain/timeSnapshot.ts"),
      exportName: "computeTimeSnapshot",
    });
    assert.ok(
      snapshotBundle.moduleCount >= 8,
      `Expected >=8 modules, got ${snapshotBundle.moduleCount}`,
    );
    assert.ok(snapshotBundle.inputFiles.some((f) => f.endsWith("placesDirectory.ts")));
    assert.ok(snapshotBundle.inputFiles.some((f) => f.endsWith("geoMap.ts")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("createSourceMapMapper maps bundled JS lines back to original repo-relative file:line across workspace packages", async () => {
  const root = createSliceMonorepoFixture();
  try {
    const entryFile = path.join(root, "packages/client-core/src/diff/renderable-patch.ts");
    const bundle = await bundleSlice({ entryFile, exportName: "getRenderablePatchText" });
    const lines = bundle.bundledCode.split("\n");

    const getRenderableLine0 = lines.findIndex((l) =>
      l.includes("function getRenderablePatchText("),
    );
    assert.ok(getRenderableLine0 >= 0, "Expected getRenderablePatchText in bundle");
    const mappedEntry = bundle.mapper.mapPosition(getRenderableLine0, 0);
    assert.ok(mappedEntry, "Expected source map hit for getRenderablePatchText");
    assert.equal(mappedEntry.file, "packages/client-core/src/diff/renderable-patch.ts");
    assert.ok(
      mappedEntry.line >= 1 && mappedEntry.line <= 20,
      `Unexpected line ${mappedEntry.line}`,
    );

    const workspaceHelperLine0 = lines.findIndex((l) =>
      l.includes("function getFileChangeAction("),
    );
    assert.ok(workspaceHelperLine0 >= 0, "Expected getFileChangeAction in bundle");
    const mappedWorkspace = bundle.mapper.mapPosition(workspaceHelperLine0, 0);
    assert.ok(mappedWorkspace, "Expected source map hit for getFileChangeAction");
    assert.equal(mappedWorkspace.file, "packages/text-utils/src/file-change-diff.ts");

    // Also test mapCpuProfile rewriting
    const fakeProfile = {
      nodes: [
        {
          id: 1,
          callFrame: {
            functionName: "getFileChangeAction",
            scriptId: "1",
            url: "bundle:renderable-patch.ts.cjs",
            lineNumber: workspaceHelperLine0,
            columnNumber: 0,
          },
        },
      ],
      startTime: 0,
      endTime: 100,
      samples: [1],
      timeDeltas: [100],
    };
    const mappedProfile = bundle.mapper.mapCpuProfile(
      fakeProfile,
      "bundle:renderable-patch.ts.cjs",
    );
    assert.equal(
      mappedProfile.nodes[0].callFrame.url,
      "packages/text-utils/src/file-change-diff.ts",
    );
    assert.equal(mappedProfile.nodes[0].callFrame.lineNumber, mappedWorkspace.lineNumber);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("collectImportedTypeSources resolves cross-package TypeScript interfaces for parameter schema inference", async () => {
  const root = createSliceMonorepoFixture();
  try {
    const entryFile = path.join(root, "packages/client-core/src/diff/renderable-patch.ts");
    const extraTypeSources = collectImportedTypeSources(entryFile);
    assert.ok(extraTypeSources.length > 0, "Expected imported type sources");

    const src = fs.readFileSync(entryFile, "utf8");
    const inferred = inferParameterSchemas(src, "renderable-patch.ts", "getRenderablePatchText", {
      extraTypeSources,
    });
    assert.equal(inferred.found, true);
    assert.equal(inferred.params.length, 1);
    assert.equal(inferred.params[0].name, "change");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("profileTarget auto-bundles multi-file slices with ZERO mocks and emits source-mapped .cpuprofile", async () => {
  const root = createSliceMonorepoFixture();
  try {
    const result = await profileTarget({
      file: path.join(root, "packages/client-core/src/diff/renderable-patch.ts"),
      exportName: "getRenderablePatchText",
      smallNs: [16, 32, 64],
      largeN: 200,
      maxSteps: 30,
      calibrationDurationMs: 60,
    });

    assert.equal(result.bundle.bundled, true);
    assert.ok(result.bundle.moduleCount >= 5);
    assert.equal(result.synthesis.autoSynthesized, true);
    assert.equal(validateCpuProfile(result.cpuProfile).valid, true);
    assert.ok(result.projection.hotspots.length > 0);
    assert.ok(
      result.projection.hotspots.some(
        (h) =>
          h.location &&
          (h.location.startsWith("packages/text-utils/") ||
            h.location.startsWith("packages/client-core/")),
      ),
      `Expected source-mapped repo-relative location in hotspots: ${JSON.stringify(result.projection.hotspots.slice(0, 3))}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("discoverWorkspacePackages resolves scoped packages/@scope/* directories", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-scoped-ws-"));
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "mono", workspaces: ["packages/*", "packages/@*/*"] }),
    );
    const scopedPkgDir = path.join(dir, "packages/@acme/widget");
    fs.mkdirSync(path.join(scopedPkgDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(scopedPkgDir, "package.json"),
      JSON.stringify({ name: "@acme/widget", main: "src/index.ts" }),
    );
    fs.writeFileSync(path.join(scopedPkgDir, "src/index.ts"), "export const x = 1;\n");

    const pkgs = discoverWorkspacePackages(dir);
    assert.ok(pkgs.has("@acme/widget"), "expected @acme/widget to be discovered");
    assert.equal(pkgs.get("@acme/widget")?.dir, scopedPkgDir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createWorkspaceModuleLoader resolves relative glob JSON imports (e.g. ../intl/*.json)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-glob-import-"));
  try {
    fs.mkdirSync(path.join(dir, "intl"), { recursive: true });
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "glob-test" }));
    fs.writeFileSync(path.join(dir, "intl/en-US.json"), JSON.stringify({ hello: "Hello" }));
    fs.writeFileSync(path.join(dir, "intl/fr-FR.json"), JSON.stringify({ hello: "Bonjour" }));
    const entry = path.join(dir, "src/index.ts");
    fs.writeFileSync(
      entry,
      `import messages from "../intl/*.json";\nexport function getGreeting(locale: string) { return messages[locale]?.hello ?? ""; }\n`,
    );

    const loader = createWorkspaceModuleLoader({ repoRoot: dir });
    const exports = loader.loadUninstrumented(entry);
    assert.equal(exports.getGreeting("en-US"), "Hello");
    assert.equal(exports.getGreeting("fr-FR"), "Bonjour");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bundleSlice supports experimental TypeScript parameter decorators", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-param-dec-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "dec-test" }));
    const entry = path.join(dir, "src/service.ts");
    fs.writeFileSync(
      entry,
      `function Inject(_target: unknown, _key: string | symbol | undefined, _idx: number) {}
export class Greeter {
  constructor(@Inject private readonly prefix: string) {}
  greet(name: string) { return this.prefix + ":" + name; }
}
`,
    );

    const bundled = await bundleSlice({ entryFile: entry, repoRoot: dir, format: "cjs" });
    assert.ok(bundled.bundledCode.includes("Greeter"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createWorkspaceModuleLoader handles top-level const module shadowing and dynamic import()", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-mod-shadow-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "shadow-test" }));
    const vendored = path.join(dir, "src/vendored.js");
    fs.writeFileSync(
      vendored,
      `const exports = {};
const module = { exports };
module.exports.double = (n) => n * 2;
export const double = module.exports.double;
`,
    );
    const entry = path.join(dir, "src/entry.ts");
    fs.writeFileSync(
      entry,
      `import { double } from "./vendored.js";
export async function run(n: number) {
  const mod = await import("./vendored.js");
  return double(n) + mod.double(n);
}
`,
    );

    const loader = createWorkspaceModuleLoader({ repoRoot: dir });
    const exports = loader.loadUninstrumented(entry);
    assert.equal(await exports.run(5), 20);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
