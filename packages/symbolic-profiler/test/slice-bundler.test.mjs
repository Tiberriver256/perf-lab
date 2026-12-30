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

const BB_ROOT = "/home/tiberriver256/repos/bb";
const KINLOOM_ROOT = "/home/tiberriver256/repos/kinloom";
const HAS_LOCAL_REPOS = fs.existsSync(BB_ROOT) && fs.existsSync(KINLOOM_ROOT);

test(
  "detectRepoRoot and discoverWorkspacePackages find monorepo roots and workspace packages",
  { skip: !HAS_LOCAL_REPOS },
  () => {
    const bbFile = path.join(BB_ROOT, "packages/client-core/src/diff/renderable-patch.ts");
    assert.equal(detectRepoRoot(bbFile), BB_ROOT);

    const bbPkgs = discoverWorkspacePackages(BB_ROOT);
    assert.ok(bbPkgs.has("@bb/text-utils"), "Expected @bb/text-utils in bb workspace");
    assert.ok(bbPkgs.has("@bb/client-core"), "Expected @bb/client-core in bb workspace");
    assert.ok(bbPkgs.has("@bb/server-contract"), "Expected @bb/server-contract in bb workspace");

    const kinloomFile = path.join(KINLOOM_ROOT, "packages/core/src/domain/epistemicTiers.ts");
    assert.equal(detectRepoRoot(kinloomFile), KINLOOM_ROOT);

    const kinloomPkgs = discoverWorkspacePackages(KINLOOM_ROOT);
    assert.ok(kinloomPkgs.has("@kinloom/core"), "Expected @kinloom/core in kinloom workspace");
  },
);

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

test(
  "bundleSlice resolves relative .js->.ts imports and workspace packages with zero mocks",
  { skip: !HAS_LOCAL_REPOS },
  async () => {
    // 1. Relative .js -> .ts import
    const timelineBundle = await bundleSlice({
      entryFile: path.join(BB_ROOT, "packages/client-core/src/timeline/timeline-merge.ts"),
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

    // 2. Monorepo workspace package (@bb/text-utils)
    const patchBundle = await bundleSlice({
      entryFile: path.join(BB_ROOT, "packages/client-core/src/diff/renderable-patch.ts"),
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

    // 3. Larger transitive closure (kinloom/timeSnapshot.ts)
    const snapshotBundle = await bundleSlice({
      entryFile: path.join(KINLOOM_ROOT, "packages/core/src/domain/timeSnapshot.ts"),
      exportName: "computeTimeSnapshot",
    });
    assert.ok(
      snapshotBundle.moduleCount >= 8,
      `Expected >=8 modules, got ${snapshotBundle.moduleCount}`,
    );
    assert.ok(snapshotBundle.inputFiles.some((f) => f.endsWith("placesDirectory.ts")));
    assert.ok(snapshotBundle.inputFiles.some((f) => f.endsWith("geoMap.ts")));
  },
);

test(
  "createSourceMapMapper maps bundled JS lines back to original repo-relative file:line across workspace packages",
  { skip: !HAS_LOCAL_REPOS },
  async () => {
    const entryFile = path.join(BB_ROOT, "packages/client-core/src/diff/renderable-patch.ts");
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
      mappedEntry.line > 40 && mappedEntry.line < 90,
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
  },
);

test(
  "collectImportedTypeSources resolves cross-package TypeScript interfaces for parameter schema inference",
  { skip: !HAS_LOCAL_REPOS },
  async () => {
    const entryFile = path.join(BB_ROOT, "packages/client-core/src/diff/renderable-patch.ts");
    const extraTypeSources = collectImportedTypeSources(entryFile);
    assert.ok(extraTypeSources.length > 0, "Expected imported type sources");

    const fs = await import("node:fs");
    const src = fs.readFileSync(entryFile, "utf8");
    const inferred = inferParameterSchemas(src, "renderable-patch.ts", "getRenderablePatchText", {
      extraTypeSources,
    });
    assert.equal(inferred.found, true);
    assert.equal(inferred.params.length, 1);
    assert.equal(inferred.params[0].name, "change");
  },
);

test(
  "profileTarget auto-bundles multi-file slices with ZERO mocks and emits source-mapped .cpuprofile",
  { skip: !HAS_LOCAL_REPOS },
  async () => {
    const result = await profileTarget({
      file: path.join(BB_ROOT, "packages/client-core/src/diff/renderable-patch.ts"),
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
  },
);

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
