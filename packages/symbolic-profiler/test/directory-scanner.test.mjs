import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeBottleneckRiskScore,
  discoverExportedFunctions,
  discoverSourceFiles,
  scanDirectory,
} from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../src/cli.mjs");

function createFixtureDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-dir-scan-"));

  // Should be skipped
  fs.mkdirSync(path.join(dir, "node_modules/pkg"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "node_modules/pkg/index.js"),
    "export function ignoredNm() { return 1; }\n",
  );
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.writeFileSync(path.join(dir, "dist/out.js"), "export function ignoredDist() { return 1; }\n");
  fs.mkdirSync(path.join(dir, "build"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "build/out.js"),
    "export function ignoredBuild() { return 1; }\n",
  );
  fs.writeFileSync(path.join(dir, "foo.test.ts"), "export function ignoredTest() { return 1; }\n");
  fs.writeFileSync(
    path.join(dir, "bar.spec.unit.ts"),
    "export function ignoredSpec() { return 1; }\n",
  );
  fs.writeFileSync(path.join(dir, "defs.d.ts"), "export declare function ignoredDecl(): void;\n");
  fs.writeFileSync(path.join(dir, "schema.ts"), "export const validate = () => true;\n");
  fs.writeFileSync(path.join(dir, "types.ts"), "export const isType = () => true;\n");

  // Barrel re-export should not duplicate functions
  fs.writeFileSync(path.join(dir, "index.ts"), "export { quadraticMatch } from './cpu.ts';\n");

  // 1. Superlinear O(N^2) CPU target + fast linear arrow function
  fs.writeFileSync(
    path.join(dir, "cpu.ts"),
    `
export const CONSTANT_VALUE = 42;

export function quadraticMatch(items: Array<{ id: string; tag: string }>): number {
  let pairs = 0;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (items[i].tag === items[j].tag) {
        pairs++;
      }
    }
  }
  return pairs;
}

export const linearCount = (items: Array<{ id: string }>): number => {
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    total += items[i].id.length;
  }
  return total;
};
`,
  );

  // 2. Serial async I/O waterfall target
  fs.writeFileSync(
    path.join(dir, "io.ts"),
    `
export interface ApiClient {
  fetchItem(id: string): Promise<{ id: string; ok: boolean }>;
}

export async function serialFetchWaterfall(client: ApiClient, ids: string[]) {
  const out = [];
  for (const id of ids) {
    const res = await client.fetchItem(id);
    out.push(res);
  }
  return out;
}
`,
  );

  // 3. Export that throws at module load time (must be captured gracefully)
  fs.writeFileSync(
    path.join(dir, "broken.mjs"),
    `
throw new Error("broken module init");
export function neverLoads() {
  return 1;
}
`,
  );

  return dir;
}

describe("directory-scanner", () => {
  it("discovers source files while skipping tests, specs, declarations, schema/types, and build dirs", () => {
    const dir = createFixtureDir();
    try {
      const files = discoverSourceFiles(dir);
      const relPaths = files.map((f) => f.relPath).toSorted();
      assert.deepEqual(relPaths, ["broken.mjs", "cpu.ts", "index.ts", "io.ts"]);

      const onlyCpu = discoverSourceFiles(dir, { include: "cpu" });
      assert.deepEqual(
        onlyCpu.map((f) => f.relPath),
        ["cpu.ts"],
      );

      const withoutBroken = discoverSourceFiles(dir, { exclude: ["broken", "index.ts"] });
      assert.deepEqual(
        withoutBroken.map((f) => f.relPath),
        ["cpu.ts", "io.ts"],
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers exported function, async function, arrow const, and local named exports", () => {
    const code = `
export const NOT_A_FN = 123;
export interface Foo { a: number }
export function syncFn(x: number) { return x + 1; }
export async function asyncFn(x: number) { return x; }
export const arrowFn = (x: number) => x * 2;
export const asyncArrow = async (x: number) => x;
function localFn(x: number) { return x; }
export { localFn as renamedLocal };
export { externalThing } from "./other.ts";
`;
    const found = discoverExportedFunctions("sample.ts", code);
    assert.deepEqual(
      found.map((f) => ({ exportName: f.exportName, isAsync: f.isAsync })),
      [
        { exportName: "syncFn", isAsync: false },
        { exportName: "asyncFn", isAsync: true },
        { exportName: "arrowFn", isAsync: false },
        { exportName: "asyncArrow", isAsync: true },
        { exportName: "renamedLocal", isAsync: false },
      ],
    );
  });

  it("ranks superlinear CPU above serial I/O waterfall above linear latency", () => {
    const superlinear = computeBottleneckRiskScore({
      scaling: { globalAlpha: 1.98, globalR2: 0.99 },
      ioBreakdown: { ioPattern: "none", ioAlpha: 0, serialAwaitDepth: 0 },
      projection: { predictedCpuMs: 12, predictedTotalWallMs: 12 },
    });
    const waterfall = computeBottleneckRiskScore({
      scaling: { globalAlpha: 1.0, globalR2: 0.99 },
      ioBreakdown: {
        ioPattern: "serial-waterfall",
        ioAlpha: 1.0,
        serialAwaitDepth: 16,
        predictedIoWallMs: 400,
        predictedTotalWallMs: 401,
      },
      projection: { predictedCpuMs: 1, predictedTotalWallMs: 401 },
    });
    const linearSlow = computeBottleneckRiskScore({
      scaling: { globalAlpha: 1.0, globalR2: 0.99 },
      ioBreakdown: { ioPattern: "none", ioAlpha: 0, serialAwaitDepth: 0 },
      projection: { predictedCpuMs: 25, predictedTotalWallMs: 25 },
    });
    const linearFast = computeBottleneckRiskScore({
      scaling: { globalAlpha: 1.0, globalR2: 0.99 },
      ioBreakdown: { ioPattern: "none", ioAlpha: 0, serialAwaitDepth: 0 },
      projection: { predictedCpuMs: 0.2, predictedTotalWallMs: 0.2 },
    });

    assert.equal(superlinear.isSuperlinear, true);
    assert.equal(waterfall.isSerialWaterfall, true);
    assert.ok(superlinear.riskScore > waterfall.riskScore);
    assert.ok(waterfall.riskScore > linearSlow.riskScore);
    assert.ok(linearSlow.riskScore > linearFast.riskScore);
  });

  it("sweeps a directory, isolates failing targets, and ranks bottlenecks accurately", async () => {
    const dir = createFixtureDir();
    try {
      const report = await scanDirectory({
        dir,
        largeN: 200,
        maxTargets: 20,
        perTargetTimeoutMs: 10000,
        smallNs: [8, 16, 32],
        calibrationDurationMs: 30,
      });

      assert.equal(report.filesScanned, 4);
      assert.equal(report.targetsDiscovered, 4);
      assert.equal(report.targetsProfiled, 3);
      assert.equal(report.targetsFailed, 1);
      assert.equal(report.summary.failures[0].exportName, "neverLoads");
      assert.match(report.summary.failures[0].error, /broken module init/);

      const byName = new Map(report.ranked.map((r) => [r.exportName, r]));
      const quad = byName.get("quadraticMatch");
      const wf = byName.get("serialFetchWaterfall");
      const lin = byName.get("linearCount");

      assert.ok(
        quad && quad.isSuperlinear,
        `Expected quadraticMatch to be superlinear, got alpha=${quad?.globalAlpha}`,
      );
      assert.ok(
        wf && wf.isSerialWaterfall,
        `Expected serialFetchWaterfall to be serial-waterfall, got ${wf?.ioPattern}`,
      );
      assert.ok(lin && !lin.isSuperlinear && !lin.isSerialWaterfall);
      assert.equal(report.ranked[0].exportName, "quadraticMatch");
      assert.equal(report.ranked[1].exportName, "serialFetchWaterfall");
      assert.equal(report.ranked[2].exportName, "linearCount");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("captures per-target timeouts without aborting the sweep", async () => {
    const dir = createFixtureDir();
    try {
      const report = await scanDirectory({
        dir,
        include: "cpu.ts",
        perTargetTimeoutMs: 40,
        profileFn: async ({ exportName }) => {
          if (exportName === "quadraticMatch") {
            await new Promise((resolve) => setTimeout(resolve, 500).unref());
          }
          return {
            scaling: { globalAlpha: 1.0, globalR2: 1.0 },
            ioBreakdown: { ioPattern: "none", ioAlpha: 0, serialAwaitDepth: 0 },
            projection: { largeN: 200, predictedCpuMs: 1, predictedTotalWallMs: 1, hotspots: [] },
            calibration: { calN: 32 },
            concolic: { pathsExplored: 1, slowPathGain: 1 },
          };
        },
      });

      assert.equal(report.targetsDiscovered, 2);
      assert.equal(report.targetsProfiled, 1);
      assert.equal(report.targetsFailed, 1);
      assert.equal(report.summary.failures[0].exportName, "quadraticMatch");
      assert.equal(report.summary.failures[0].timedOut, true);
      assert.equal(report.ranked[0].exportName, "linearCount");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports CLI --dir with --max-targets, --large-n, and --format json/markdown/text", () => {
    const dir = createFixtureDir();
    try {
      const jsonOut = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "--dir",
          dir,
          "--include",
          "cpu.ts",
          "--max-targets",
          "5",
          "--large-n",
          "120",
          "--format",
          "json",
        ],
        { encoding: "utf8" },
      );
      const parsed = JSON.parse(jsonOut);
      assert.equal(parsed.targetsProfiled, 2);
      assert.equal(parsed.summary.largeN, 120);
      assert.equal(parsed.ranked[0].exportName, "quadraticMatch");

      const mdOut = execFileSync(
        process.execPath,
        [CLI_PATH, "--dir", dir, "--include", "cpu.ts", "--large-n", "120", "--format", "markdown"],
        { encoding: "utf8" },
      );
      assert.match(mdOut, /# Symbolic Directory Sweep:/);
      assert.match(mdOut, /`cpu\.ts:\d+#quadraticMatch`/);

      const textOut = execFileSync(
        process.execPath,
        [CLI_PATH, "--dir", dir, "--include", "cpu.ts", "--large-n", "120", "--format", "text"],
        { encoding: "utf8" },
      );
      assert.match(textOut, /Directory Sweep:/);
      assert.match(textOut, /Top Ranked Bottlenecks:/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles trailing-slash directory include filters, sandbox process global, and union SDK client URLs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-dir-edges-"));
    try {
      fs.mkdirSync(path.join(dir, "work-items"), { recursive: true });
      fs.mkdirSync(path.join(dir, "work/get-work-items"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "work-items/handler.ts"),
        `
import type { WebApi } from "azure-devops-node-api";
export async function fetchWithEnvAndUrl(
  params: { connection: WebApi | { custom: true }; projectId: string },
) {
  const envFlag = process.env.NODE_ENV ?? "dev";
  const url = new URL("/_apis/test", params.connection.serverUrl);
  const api = await params.connection.getCoreApi();
  const res = await api.getProject(params.projectId);
  return { envFlag, href: url.href, res };
}
`,
      );
      fs.writeFileSync(
        path.join(dir, "work/get-work-items/other.ts"),
        "export function shouldNotMatch() { return 1; }\n",
      );

      const files = discoverSourceFiles(dir, { include: "work-items/" });
      assert.deepEqual(
        files.map((f) => f.relPath),
        ["work-items/handler.ts"],
      );

      const report = await scanDirectory({
        dir,
        include: "work-items/",
        largeN: 100,
        smallNs: [4, 8, 16],
        calibrationDurationMs: 30,
      });
      assert.equal(report.targetsProfiled, 1);
      assert.equal(report.targetsFailed, 0);
      assert.equal(report.ranked[0].exportName, "fetchWithEnvAndUrl");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters trivial exports when skipTrivial=true, supports maxTargets=0 (uncapped), and runs in parallel worker pool", async () => {
    const dir = createFixtureDir();
    try {
      fs.writeFileSync(
        path.join(dir, "trivial.ts"),
        `
export function trivialAdd(a: number, b: number) { return a + b; }
export const trivialFormat = (s: string) => s.trim();
export function recursiveSum(n: number): number { return n <= 0 ? 0 : n + recursiveSum(n - 1); }
`,
      );

      const report = await scanDirectory({
        dir,
        skipTrivial: true,
        maxTargets: 0,
        concurrency: 2,
        largeN: 200,
        perTargetTimeoutMs: 10000,
        smallNs: [8, 16, 32],
        calibrationDurationMs: 30,
      });

      // trivialAdd, trivialFormat, and neverLoads (`return 1`) have complexityScore === 0 and are skipped.
      assert.equal(report.targetsFilteredTrivial, 3);
      assert.equal(report.targetsCandidates, 4); // quadraticMatch, linearCount, serialFetchWaterfall, recursiveSum
      assert.equal(report.concurrency, 2);
      assert.equal(report.targetsProfiled, 4);
      assert.equal(report.targetsFailed, 0);
      assert.equal(report.ranked[0].exportName, "quadraticMatch");
      assert.equal(report.ranked[0].isSuperlinear, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers and profiles default-exported functions, export assignments, and default classes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-dir-default-"));
    try {
      const fnDeclPath = path.join(dir, "defaultFn.ts");
      fs.writeFileSync(
        fnDeclPath,
        `
export default function countPairs(items: number[]) {
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      total += items[i] + items[j];
    }
  }
  return total;
}
`,
      );
      const assignPath = path.join(dir, "defaultAssign.ts");
      fs.writeFileSync(
        assignPath,
        `
function sumItems(items: number[]) {
  let sum = 0;
  for (const x of items) sum += x;
  return sum;
}
export default sumItems;
`,
      );

      assert.deepEqual(
        discoverExportedFunctions(fnDeclPath).map((e) => e.exportName),
        ["default"],
      );
      assert.deepEqual(
        discoverExportedFunctions(assignPath).map((e) => e.exportName),
        ["default"],
      );

      const report = await scanDirectory({
        dir,
        largeN: 100,
        smallNs: [8, 16, 32],
        calibrationDurationMs: 30,
      });
      assert.equal(report.targetsProfiled, 2);
      assert.equal(report.targetsFailed, 0);
      assert.equal(report.ranked[0].exportName, "default");
      assert.equal(report.ranked[0].isSuperlinear, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
