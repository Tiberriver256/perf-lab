import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverExportedFunctions, loadInstrumentedModule, profileTarget } from "../src/index.mjs";

test("sandbox intercepts require('node:process') and require('process') so process.exit cannot kill the host", async () => {
  const src = `
    import process from "node:process";
    export function fatalCliHelper(flag: boolean): number {
      if (flag) {
        process.exit(1);
      }
      return 42;
    }
  `;
  const loaded = loadInstrumentedModule(src, "fatal-cli.ts");
  assert.equal(loaded.exports.fatalCliHelper(false), 42);
  assert.throws(() => loaded.exports.fatalCliHelper(true), /SYM_PROCESS_EXIT\(1\)/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-rollup-proc-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "proc-test" }));
    fs.writeFileSync(
      path.join(tmpDir, "logging.ts"),
      `import proc from "node:process";
export function handleError(msg: string): never {
  proc.stderr.write(msg);
  proc.exit(1);
}
`,
    );
    const entryFile = path.join(tmpDir, "watch-proxy.ts");
    fs.writeFileSync(
      entryFile,
      `import { handleError } from "./logging";
export function watch(configs: string[]): number {
  let count = 0;
  for (const c of configs) {
    if (!c) handleError("missing config");
    count += c.length;
  }
  return count;
}
`,
    );

    const res = await profileTarget({
      file: entryFile,
      exportName: "watch",
      repoRoot: tmpDir,
      fastSweep: true,
    });
    assert.ok(res, "profileTarget should return a result instead of exiting the process");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("discoverExportedFunctions discovers public class field arrow methods and profileTarget profiles them", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-rollup-arrow-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "arrow-test" }));
    const file = path.join(tmpDir, "FileEmitter.ts");
    fs.writeFileSync(
      file,
      `export class FileEmitter {
  private secretHelper = (x: number) => x + 1;
  protected internalHelper = (x: number) => x + 2;
  #privHelper = (x: number) => x + 3;
  public emitFiles = (items: string[]): number => {
    let total = 0;
    for (const item of items) {
      total += item.length;
    }
    return total;
  };
  getModuleInfo = (ids: string[]): string[] => {
    const out: string[] = [];
    for (const id of ids) out.push(id.trim());
    return out;
  };
}
`,
    );

    const discovered = discoverExportedFunctions(file);
    const names = discovered.map((d) => d.exportName);
    assert.ok(names.includes("FileEmitter.emitFiles"), `missing emitFiles in ${names.join(", ")}`);
    assert.ok(
      names.includes("FileEmitter.getModuleInfo"),
      `missing getModuleInfo in ${names.join(", ")}`,
    );
    assert.ok(!names.includes("FileEmitter.secretHelper"), "should skip private arrow field");
    assert.ok(!names.includes("FileEmitter.internalHelper"), "should skip protected arrow field");
    assert.ok(!names.some((n) => n.includes("privHelper")), "should skip #private arrow field");

    const prof = await profileTarget({
      file,
      exportName: "FileEmitter.emitFiles",
      repoRoot: tmpDir,
      fastSweep: true,
    });
    assert.equal(prof.exportName, "FileEmitter.emitFiles");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("profileTarget defaults omitted exportName to 'default' without throwing TypeError", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-rollup-default-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "default-test" }));
    const file = path.join(tmpDir, "sum.ts");
    fs.writeFileSync(
      file,
      `export default function sum(xs: number[]): number {
  let acc = 0;
  for (const x of xs) acc += x;
  return acc;
}
`,
    );
    const res = await profileTarget({
      file,
      repoRoot: tmpDir,
      fastSweep: true,
    });
    assert.equal(res.exportName, "default");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
