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
