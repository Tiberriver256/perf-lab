import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { detectLanguageEcosystems, resolveDotnetSidecar } from "../src/dotnet-bridge.mjs";
import { formatMarkdown, formatSarif, runFullPerfLabScan, runPerfLabScan } from "../src/index.mjs";

const CLI_PATH = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

test("detectLanguageEcosystems distinguishes pure .NET, pure JS/TS, and polyglot repos", () => {
  const dotnetDir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-dn-only-"));
  const polyDir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-poly-"));
  try {
    fs.mkdirSync(path.join(dotnetDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dotnetDir, "App.sln"), "");
    fs.writeFileSync(path.join(dotnetDir, "src/Program.cs"), "class P {}");

    assert.deepEqual(detectLanguageEcosystems(dotnetDir), {
      hasDotnet: true,
      hasPython: false,
      hasCargo: false,
      hasJsTs: false,
    });

    fs.writeFileSync(path.join(polyDir, "App.csproj"), "<Project />");
    fs.writeFileSync(path.join(polyDir, "package.json"), "{}");
    assert.deepEqual(detectLanguageEcosystems(polyDir), {
      hasDotnet: true,
      hasPython: false,
      hasCargo: false,
      hasJsTs: true,
    });
  } finally {
    fs.rmSync(dotnetDir, { recursive: true, force: true });
    fs.rmSync(polyDir, { recursive: true, force: true });
  }
});

test("resolveDotnetSidecar returns a clean unavailable error when explicit binary path is missing", () => {
  const res = resolveDotnetSidecar({ dotnetBin: "/nonexistent/perf-lab-dotnet-missing" });
  assert.equal(res.available, false);
  assert.match(res.reason, /does not exist/);
});

test("unified perf-lab CLI invokes custom --dotnet-bin sidecar cleanly without bundling .NET in npm", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-dotnet-mock-"));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-dotnet-bin-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Demo.csproj"), '<Project Sdk="Microsoft.NET.Sdk" />');
    fs.writeFileSync(path.join(dir, "src/App.cs"), "public class App { public void Run() {} }\n");

    const mockBin = path.join(binDir, "mock-sidecar.mjs");
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
console.log(JSON.stringify({
  version: "1",
  engine: "perf-lab-dotnet",
  dotnetVersion: "8.0.0",
  filesScanned: 1,
  assembliesScanned: 0,
  runs: [{ id: "dotnet-roslyn", group: "dotnet", status: "ok", ms: 4, count: 1 }],
  findings: [{
    tool: "dotnet-roslyn",
    rule: "cs-string-concat-in-loop",
    severity: "high",
    score: 88,
    file: "src/App.cs",
    line: 1,
    fn: "App.Run",
    message: "String concatenation in loop",
    fix: "Use StringBuilder outside the loop."
  }]
}));
`,
      { mode: 0o755 },
    );

    const report = await runFullPerfLabScan({ rootDir: dir, dotnetBin: mockBin });
    assert.equal(report.profile.hasDotnet, true);
    assert.equal(report.profile.hasJsTs, false);
    assert.equal(report.symbolic, undefined);
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0].rule, "cs-string-concat-in-loop");
    assert.equal(report.findings[0].fix, "Use StringBuilder outside the loop.");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("unified perf-lab CLI auto-detects .NET repo, skips JS symbolic pass, and emits unified SARIF & Markdown", async () => {
  const sidecar = resolveDotnetSidecar({ allowBuild: true });
  if (!sidecar.available) {
    // Environment has no .NET SDK installed; bridge contract is already verified by the custom --dotnet-bin test above.
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-dotnet-e2e-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Demo.csproj"), '<Project Sdk="Microsoft.NET.Sdk" />');
    fs.writeFileSync(
      path.join(dir, "src/HotService.cs"),
      `using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Text.RegularExpressions;

public class HotService
{
    public string ConcatLoop(string[] parts)
    {
        var acc = "";
        foreach (var p in parts)
        {
            acc += p;
            var rx = new Regex("[0-9]+");
            _ = rx.IsMatch(p);
        }
        return acc;
    }

    public bool HasAttr(ParameterInfo pi) =>
        pi.GetCustomAttributes(true).Any(a => a is ObsoleteAttribute);
}
`,
    );

    const report = await runFullPerfLabScan({ rootDir: dir });
    assert.equal(report.profile.hasDotnet, true);
    assert.equal(report.profile.hasJsTs, false);
    assert.equal(
      report.symbolic,
      undefined,
      "JS symbolic profiler should not run on pure .NET repo",
    );
    assert.ok(report.dotnet?.available);
    assert.equal(report.dotnet.filesScanned, 1);

    assert.ok(
      report.findings.some(
        (f) => f.tool === "dotnet-roslyn" && f.rule === "cs-string-concat-in-loop",
      ),
    );
    assert.ok(
      report.findings.some((f) => f.tool === "dotnet-roslyn" && f.rule === "cs-regex-new-in-loop"),
    );
    assert.ok(
      report.findings.some(
        (f) => f.tool === "dotnet-roslyn" && f.rule === "cs-get-custom-attributes-any",
      ),
    );
    assert.ok(report.findings.every((f) => typeof f.fix === "string" && f.fix.length > 10));
    assert.ok(
      report.findings.every((f) => typeof f.codeLine === "string" && f.codeLine.length > 0),
    );

    const sarif = formatSarif(report);
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs[0].results.length, report.findings.length);

    const md = formatMarkdown(report);
    assert.match(md, /\.NET=`true`/);

    // Baseline suppression works seamlessly for .NET findings
    const baselined = runPerfLabScan({
      rootDir: dir,
      baselineFingerprints: report.findings.map((f) => f.fingerprint),
    });
    assert.equal(baselined.findings.length, 0);
    assert.equal(baselined.summary.baselinedCount, report.findings.length);

    // CLI binary emits pure JSON on stdout with --only dotnet
    const jsonOut = execFileSync(
      process.execPath,
      [CLI_PATH, dir, "--only", "dotnet", "--format", "json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const parsed = JSON.parse(jsonOut);
    assert.ok(parsed.findings.length >= 3);
    assert.equal(parsed.dotnet.filesScanned, 1);

    // Explicit --only dotnet with missing sidecar binary must exit non-zero and warn clearly
    let failedExit = null;
    try {
      execFileSync(process.execPath, [CLI_PATH, dir, "--only", "dotnet"], {
        encoding: "utf8",
        env: { ...process.env, PERF_LAB_DOTNET_BIN: "/nonexistent/perf-lab-dotnet" },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      failedExit = err;
    }
    assert.ok(failedExit && failedExit.status === 1, "expected exit code 1 when sidecar missing");
    assert.match(String(failedExit.stdout), /WARNING \(\.NET sidecar unavailable\)/);
    assert.match(String(failedExit.stderr), /\.NET analysis skipped/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
