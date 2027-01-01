import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { detectLanguageEcosystems } from "../src/dotnet-bridge.mjs";
import { formatMarkdown, formatSarif, runFullPerfLabScan } from "../src/index.mjs";
import { resolvePythonSidecar } from "../src/python-bridge.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("detectLanguageEcosystems distinguishes pure Python, polyglot JS+Python, and .NET repos", () => {
  const pyDir = makeTempDir("perflab-py-only-");
  const polyDir = makeTempDir("perflab-py-poly-");
  try {
    fs.writeFileSync(path.join(pyDir, "pyproject.toml"), "[project]\nname = 'demo'\n");
    fs.writeFileSync(path.join(pyDir, "app.py"), "def f(x):\n    return x\n");

    fs.writeFileSync(path.join(polyDir, "package.json"), '{"name":"poly"}');
    fs.writeFileSync(path.join(polyDir, "requirements.txt"), "fastapi\n");
    fs.writeFileSync(path.join(polyDir, "api.py"), "x = 1\n");

    assert.deepEqual(detectLanguageEcosystems(pyDir), {
      hasDotnet: false,
      hasPython: true,
      hasCargo: false,
      hasJsTs: false,
    });
    assert.deepEqual(detectLanguageEcosystems(polyDir), {
      hasDotnet: false,
      hasPython: true,
      hasCargo: false,
      hasJsTs: true,
    });
  } finally {
    fs.rmSync(pyDir, { recursive: true, force: true });
    fs.rmSync(polyDir, { recursive: true, force: true });
  }
});

test("resolvePythonSidecar returns clean unavailable error when explicit binary is missing", () => {
  const res = resolvePythonSidecar({ pythonBin: "/nonexistent/perf-lab-python-bin" });
  assert.equal(res.available, false);
  assert.match(res.reason, /does not exist/i);
});

test("unified perf-lab CLI auto-detects Python repo, skips JS symbolic pass, and emits SARIF & Markdown", async () => {
  const pyDir = makeTempDir("perflab-py-e2e-");
  try {
    fs.writeFileSync(path.join(pyDir, "pyproject.toml"), "[project]\nname = 'demo'\n");
    fs.writeFileSync(
      path.join(pyDir, "service.py"),
      [
        "import re",
        "import time",
        "",
        "async def slow_endpoint(items):",
        "    time.sleep(0.5)",
        "    for item in items:",
        "        re.compile(r'\\d+')",
        "        items.insert(0, item)",
        "",
      ].join("\n"),
    );

    const report = await runFullPerfLabScan({ rootDir: pyDir });
    assert.equal(report.profile.hasPython, true);
    assert.equal(report.profile.hasJsTs, false);
    assert.equal(report.symbolic, undefined);
    assert.equal(report.python?.available, true);

    const rules = new Set(report.findings.map((f) => f.rule));
    assert.ok(
      rules.has("py-sync-sleep-in-async"),
      `expected py-sync-sleep-in-async in ${[...rules]}`,
    );
    assert.ok(
      rules.has("py-regex-compile-in-loop"),
      `expected py-regex-compile-in-loop in ${[...rules]}`,
    );
    assert.ok(
      rules.has("py-list-insert-zero-in-loop"),
      `expected py-list-insert-zero-in-loop in ${[...rules]}`,
    );

    const md = formatMarkdown(report);
    assert.match(md, /Python=`true`/);

    const sarif = formatSarif(report);
    assert.equal(sarif.version, "2.1.0");
    assert.ok(sarif.runs[0].results.length >= 3);
  } finally {
    fs.rmSync(pyDir, { recursive: true, force: true });
  }
});

test("sample.py repro emits low non-quadratic NumPy hint and single low deduplicated regex finding", async () => {
  const pyDir = makeTempDir("perflab-py-repro-");
  try {
    fs.mkdirSync(path.join(pyDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(pyDir, "src/sample.py"),
      [
        "import numpy as np",
        "import re",
        "",
        "def pairs(blocks):",
        "    for block in blocks:",
        "        block[:] = np.column_stack((block[:, 1], block[:, 0]))",
        "",
        "def count_hits(text):",
        "    count = 0",
        "    for i in range(2):",
        '        count += bool(re.compile(r"^a+$").search(text[i]))',
        "    return count",
        "",
      ].join("\n"),
    );

    const report = await runFullPerfLabScan({
      rootDir: path.join(pyDir, "src"),
      include: ["."],
    });

    assert.equal(report.findings.length, 2);
    const byRule = new Map(report.findings.map((f) => [f.rule, f]));
    assert.ok(byRule.has("py-numpy-append-or-concat-in-loop"));
    assert.ok(byRule.has("py-regex-compile-in-loop"));
    assert.ok(!byRule.has("pybc-regex-compile-in-loop"));

    const npFinding = byRule.get("py-numpy-append-or-concat-in-loop");
    assert.equal(npFinding.severity, "low");
    assert.equal(npFinding.line, 6);
    assert.match(npFinding.message, /not O\(N\^2\)/);

    const reFinding = byRule.get("py-regex-compile-in-loop");
    assert.equal(reFinding.severity, "low");
    assert.equal(reFinding.line, 11);
    for (const f of report.findings) {
      assert.equal(typeof f.line, "number");
      assert.ok(!f.fingerprint.endsWith(":false"));
    }
  } finally {
    fs.rmSync(pyDir, { recursive: true, force: true });
  }
});

test("CLI sanitizes boolean line: false from Python sidecar to null and merges unmapped bytecode duplicates", async () => {
  const pyDir = makeTempDir("perflab-py-mock-");
  const binDir = makeTempDir("perflab-py-mock-bin-");
  try {
    fs.writeFileSync(path.join(pyDir, "pyproject.toml"), "[project]\nname = 'demo'\n");
    fs.writeFileSync(path.join(pyDir, "sample.py"), "x = 1\n");

    const mockPy = path.join(binDir, "mock-perf-lab-python.mjs");
    fs.writeFileSync(
      mockPy,
      `#!/usr/bin/env node
console.log(JSON.stringify({
  pythonVersion: "3.14.4",
  rootDir: ".",
  filesScanned: 1,
  runs: [
    { id: "python-ast", group: "python", status: "ok", ms: 1, count: 1 },
    { id: "python-bytecode", group: "python", status: "ok", ms: 1, count: 2 }
  ],
  findings: [
    {
      tool: "python-ast",
      rule: "py-regex-compile-in-loop",
      severity: "low",
      score: 52,
      file: "sample.py",
      line: 11,
      fn: "count_hits",
      message: "fixed 2-iteration loop",
      fix: "hoist"
    },
    {
      tool: "python-bytecode",
      rule: "pybc-regex-compile-in-loop",
      severity: "high",
      score: 84,
      file: "sample.py",
      line: false,
      fn: "count_hits",
      message: "bytecode regex",
      fix: "hoist"
    },
    {
      tool: "python-bytecode",
      rule: "pybc-import-in-loop",
      severity: "high",
      score: 80,
      file: "sample.py",
      line: false,
      fn: "other_fn",
      message: "bytecode import",
      fix: "hoist"
    }
  ],
  symbolicTargets: []
}));
`,
      { mode: 0o755 },
    );

    const report = await runFullPerfLabScan({ rootDir: pyDir, pythonBin: mockPy });
    assert.equal(report.findings.length, 2);

    // Duplicate pybc-regex-compile-in-loop with line: false merged into AST finding at line 11
    const regexFindings = report.findings.filter((f) => f.rule.includes("regex"));
    assert.equal(regexFindings.length, 1);
    assert.equal(regexFindings[0].tool, "python-ast");
    assert.equal(regexFindings[0].line, 11);
    assert.equal(regexFindings[0].severity, "low");

    // Standalone unmapped bytecode finding has line: null (not false) and clean fingerprint/SARIF/MD
    const importFinding = report.findings.find((f) => f.rule === "pybc-import-in-loop");
    assert.ok(importFinding);
    assert.equal(importFinding.line, null);
    assert.ok(!importFinding.fingerprint.endsWith(":false"));
    assert.ok(!importFinding.fingerprint.endsWith(":null"));

    const sarif = formatSarif(report);
    const importSarif = sarif.runs[0].results.find((r) => r.ruleId.endsWith("pybc-import-in-loop"));
    assert.equal(importSarif.locations[0].physicalLocation.region, undefined);

    const md = formatMarkdown(report);
    assert.ok(!md.includes("sample.py:false"));
    assert.ok(!md.includes("sample.py:null"));
  } finally {
    fs.rmSync(pyDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});
