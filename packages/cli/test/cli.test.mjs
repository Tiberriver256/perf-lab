import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  detectRepoProfile,
  formatMarkdown,
  formatSarif,
  formatText,
  runFullPerfLabScan,
  runPerfLabScan,
} from "../src/index.mjs";

const CLI_PATH = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

test("unified perf-lab scan auto-detects React + context bugs, exports valid SARIF 2.1.0 & Markdown, and supports baselines", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-cli-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ dependencies: { react: "^19.0.0" } }),
    );
    fs.writeFileSync(
      path.join(dir, "src/app.tsx"),
      `import { useEffect } from "react";
      export function Feed({ items }: any) {
        const active = items.filter((x: any) => x.ok);
        useEffect(() => { console.log(active.length); }, [active]);
        return <div>{items.map((x: any) => sessionStorage.getItem(x.id))}</div>;
      }
      export async function loadAll(id: string) {
        const a = await fetchUser(id);
        const b = await readPrefs(id);
        return { a, b };
      }\n`,
    );

    const report = runPerfLabScan({ rootDir: dir });
    assert.equal(report.profile.hasReact, true);
    assert.ok(report.hotspots.length >= 1);
    assert.ok(report.findings.every((f) => typeof f.message === "string" && f.message.length > 0));
    assert.ok(report.findings.every((f) => typeof f.fix === "string" && f.fix.length > 10));
    // Post-filter run counts must match actual findings per tool
    const totalRunCount = report.runs
      .filter((r) => r.status === "ok")
      .reduce((s, r) => s + r.count, 0);
    assert.equal(totalRunCount, report.findings.length);
    assert.ok(report.findings.some((f) => typeof f.codeLine === "string" && f.codeLine.length > 0));
    assert.ok(
      report.findings.some((f) => f.tool === "react-effects" && f.rule === "unstable-effect-dep"),
    );
    assert.ok(
      report.findings.some((f) => f.tool === "react-render" && f.rule === "map-sync-storage"),
    );
    assert.ok(report.findings.some((f) => f.tool === "waterfalls"));

    const sarif = formatSarif(report);
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs[0].results.length, report.findings.length);
    assert.ok(sarif.runs[0].tool.driver.rules.every((r) => r.help?.text));

    const md = formatMarkdown(report);
    assert.match(md, /# perf-lab Audit Report/);
    assert.match(md, /## Top Hotspot Files/);
    assert.match(md, /\*Fix:\*/);

    // Baseline suppresses all previously recorded findings
    const baselined = runPerfLabScan({
      rootDir: dir,
      baselineFingerprints: report.findings.map((f) => f.fingerprint),
    });
    assert.equal(baselined.findings.length, 0);
    assert.equal(baselined.summary.baselinedCount, report.findings.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runFullPerfLabScan combines static + symbolic profiling, surfaces superlinear CPU bugs, and supports --no-symbolic & abort", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-full-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture" }));
    fs.writeFileSync(
      path.join(dir, "src/pairs.ts"),
      `export function countMatchingPairs(items: { id: string; tag: string }[]): number {
        let count = 0;
        for (let i = 0; i < items.length; i++) {
          for (let j = i + 1; j < items.length; j++) {
            if (\`\${items[i].id}:\${items[i].tag}\`.includes(items[j].tag)) count++;
          }
        }
        return count;
      }\n`,
    );

    const staticEvents = [];
    const symEvents = [];
    const report = await runFullPerfLabScan({
      rootDir: dir,
      symbolic: true,
      symbolicMaxTargets: 5,
      symbolicLargeN: 1000,
      onStaticProgress: (ev) => staticEvents.push(ev.phase),
      onSymbolicProgress: (ev) => symEvents.push(ev.phase),
    });

    assert.ok(staticEvents.includes("start"));
    assert.ok(symEvents.includes("discover"));
    assert.ok(symEvents.includes("target:done"));
    assert.ok(report.symbolic);
    assert.equal(report.symbolic.targetsProfiled, 1);
    assert.ok(report.symbolic.superlinearCount >= 1);

    const symFinding = report.findings.find(
      (f) => f.tool === "symbolic-profiler" && f.rule === "symbolic-superlinear-cpu",
    );
    assert.ok(symFinding, "expected symbolic-superlinear-cpu finding");
    assert.equal(symFinding.severity, "critical");

    const text = formatText(report, 10);
    assert.match(text, /Symbolic Profiling/);
    assert.match(text, /symbolic-superlinear-cpu/);

    const md = formatMarkdown(report, 10);
    assert.match(md, /## Symbolic Profiling Summary/);

    // --no-symbolic skips Phase 2 completely
    const fastReport = await runFullPerfLabScan({ rootDir: dir, symbolic: false });
    assert.equal(fastReport.symbolic, undefined);

    // Pre-aborted signal returns cleanly with aborted=true
    const ac = new AbortController();
    ac.abort();
    const abortedReport = await runFullPerfLabScan({
      rootDir: dir,
      symbolicOnly: true,
      signal: ac.signal,
    });
    assert.equal(abortedReport.symbolic.aborted, true);
    assert.equal(abortedReport.symbolic.targetsProfiled, 0);

    // CLI binary keeps stdout pure JSON while progress goes to stderr
    const jsonOut = execFileSync(
      process.execPath,
      [CLI_PATH, dir, "--only", "symbolic", "--format", "json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const parsed = JSON.parse(jsonOut);
    assert.ok(parsed.symbolic);
    assert.equal(parsed.symbolic.targetsProfiled, 1);

    // Unknown flags fail fast (poka-yoke)
    let unknownErr = null;
    try {
      execFileSync(process.execPath, [CLI_PATH, dir, "--fast"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      unknownErr = err;
    }
    assert.ok(unknownErr && unknownErr.status === 1, "expected exit code 1 for unknown flag");
    assert.match(String(unknownErr.stderr), /Unknown option: --fast/);

    // Every executed static analyzer is registered in ANALYZER_REGISTRY so progress totals match
    const listOut = execFileSync(process.execPath, [CLI_PATH, "--list"], { encoding: "utf8" });
    assert.match(listOut, /^commit-mined\s+/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("detectRepoProfile scans the full source subdirectory instead of narrowing to a nested plugins dir", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-cli-subdir-"));
  try {
    fs.mkdirSync(path.join(dir, "plugins"), { recursive: true });
    fs.mkdirSync(path.join(dir, "document"), { recursive: true });
    fs.writeFileSync(path.join(dir, "index.js"), "export const x = 1;\n");
    fs.writeFileSync(path.join(dir, "document", "printer.js"), "export const y = 2;\n");

    const profile = detectRepoProfile(dir);
    assert.deepEqual(profile.include, ["."]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
