import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { profileTarget, resolveWorkspaceSpecifier } from "../src/index.mjs";

const INDEX_URL = pathToFileURL(path.resolve(import.meta.dirname, "../src/index.mjs")).href;

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-svelte-hardening-"));
}

test("resolveWorkspaceSpecifier resolves package.json # imports (exact, conditional, wildcard)", () => {
  const root = makeTempRepo();
  try {
    const pkgDir = path.join(root, "packages", "svelte");
    fs.mkdirSync(path.join(pkgDir, "src", "compiler", "utils"), { recursive: true });
    fs.mkdirSync(path.join(pkgDir, "src", "internal"), { recursive: true });

    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "svelte-fixture",
        type: "module",
        imports: {
          "#compiler": {
            types: "./src/compiler/private.d.ts",
            default: "./src/compiler/index.js",
          },
          "#compiler/builders": "./src/compiler/utils/builders.js",
          "#internal/*": "./src/internal/*.js",
        },
      }),
    );

    const indexJs = path.join(pkgDir, "src", "compiler", "index.js");
    const buildersJs = path.join(pkgDir, "src", "compiler", "utils", "builders.js");
    const runtimeJs = path.join(pkgDir, "src", "internal", "runtime.js");
    fs.writeFileSync(indexJs, "export const version = 5;\n");
    fs.writeFileSync(
      buildersJs,
      "export function id(name) { return { type: 'Identifier', name }; }\n",
    );
    fs.writeFileSync(runtimeJs, "export const FLAG = 1;\n");

    const fromDir = path.join(pkgDir, "src", "compiler", "utils");
    assert.equal(resolveWorkspaceSpecifier("#compiler", fromDir, { repoRoot: root }), indexJs);
    assert.equal(
      resolveWorkspaceSpecifier("#compiler/builders", fromDir, { repoRoot: root }),
      buildersJs,
    );
    assert.equal(
      resolveWorkspaceSpecifier("#internal/runtime", fromDir, { repoRoot: root }),
      runtimeJs,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("profileTarget keeps # subpath imports inside sandbox when transitive dep is uninstalled", async () => {
  const root = makeTempRepo();
  try {
    const pkgDir = path.join(root, "packages", "compiler-pkg");
    const utilsDir = path.join(pkgDir, "src", "utils");
    const visitorsDir = path.join(pkgDir, "src", "visitors");
    fs.mkdirSync(utilsDir, { recursive: true });
    fs.mkdirSync(visitorsDir, { recursive: true });

    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: "compiler-pkg",
        type: "module",
        imports: {
          "#compiler/ast": "./src/utils/ast.js",
        },
      }),
    );

    fs.writeFileSync(
      path.join(utilsDir, "ast.js"),
      `import { walk } from "uninstalled-ast-walker-pkg";
export function collectNames(nodes) {
  const out = [];
  for (let i = 0; i < (nodes?.length ?? 0); i++) {
    out.push(nodes[i]);
  }
  if (typeof walk === "function") walk(nodes, null, {});
  return out;
}
`,
    );

    const targetFile = path.join(visitorsDir, "IfBlock.js");
    fs.writeFileSync(
      targetFile,
      `import { collectNames } from "#compiler/ast";
export function visitIfBlock(items) {
  const arr = Array.isArray(items) ? items : [];
  const names = collectNames(arr);
  let total = 0;
  for (let i = 0; i < names.length; i++) total += 1;
  return total;
}
`,
    );

    const res = await profileTarget({
      file: targetFile,
      exportName: "visitIfBlock",
      repoRoot: root,
      bundle: "auto",
      fastSweep: true,
      reuseFileBundle: true,
    });
    assert.ok(res && res.scaling, "should profile target without ERR_MODULE_NOT_FOUND");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("scanDirectory strips --input-type and -e from worker execArgv", () => {
  const root = makeTempRepo();
  try {
    const srcDir = path.join(root, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(
      path.join(srcDir, "sum.js"),
      `export function sumValues(items) {
  const arr = Array.isArray(items) ? items : [];
  let total = 0;
  for (let i = 0; i < arr.length; i++) total += Number(arr[i] ?? 0);
  return total;
}
`,
    );

    const evalScript = `
      import { scanDirectory } from ${JSON.stringify(INDEX_URL)};
      const res = await scanDirectory({
        dir: ${JSON.stringify(srcDir)},
        repoRoot: ${JSON.stringify(root)},
        concurrency: 2,
        skipTrivial: false,
        perTargetTimeoutMs: 4000,
      });
      console.log(JSON.stringify({ profiled: res.targetsProfiled, failed: res.targetsFailed }));
    `;

    const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", evalScript], {
      encoding: "utf8",
      timeout: 20000,
    });
    const parsed = JSON.parse(stdout.trim().split("\n").pop());
    assert.equal(parsed.profiled, 1);
    assert.equal(parsed.failed, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
