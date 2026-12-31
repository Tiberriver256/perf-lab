import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveCargoSidecar } from "../src/cargo-bridge.mjs";
import { detectLanguageEcosystems } from "../src/dotnet-bridge.mjs";
import { formatMarkdown, formatSarif, runFullPerfLabScan } from "../src/index.mjs";

const CLI_PATH = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("detectLanguageEcosystems distinguishes pure Cargo/Rust and polyglot Cargo+JS repos", () => {
  const rustDir = makeTempDir("perflab-cargo-only-");
  const polyDir = makeTempDir("perflab-cargo-poly-");
  try {
    fs.mkdirSync(path.join(rustDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(rustDir, "Cargo.toml"), '[package]\nname = "demo"\n');
    fs.writeFileSync(path.join(rustDir, "src/main.rs"), "fn main() {}\n");

    fs.writeFileSync(path.join(polyDir, "Cargo.toml"), '[package]\nname = "poly"\n');
    fs.writeFileSync(path.join(polyDir, "package.json"), '{"name":"poly"}\n');

    assert.deepEqual(detectLanguageEcosystems(rustDir), {
      hasDotnet: false,
      hasPython: false,
      hasCargo: true,
      hasJsTs: false,
    });
    assert.deepEqual(detectLanguageEcosystems(polyDir), {
      hasDotnet: false,
      hasPython: false,
      hasCargo: true,
      hasJsTs: true,
    });
  } finally {
    fs.rmSync(rustDir, { recursive: true, force: true });
    fs.rmSync(polyDir, { recursive: true, force: true });
  }
});

test("resolveCargoSidecar returns a clean unavailable error when explicit binary path is missing", () => {
  const res = resolveCargoSidecar({ cargoBin: "/nonexistent/perf-lab-cargo-missing" });
  assert.equal(res.available, false);
  assert.match(res.reason, /does not exist/i);
});

test("unified perf-lab scan maps native perf-lab-cargo JSON into cargo-build, cargo-deps, and cargo-ci-cache", async () => {
  const repoDir = makeTempDir("perflab-cargo-mock-");
  const binDir = makeTempDir("perflab-cargo-bin-");
  try {
    fs.mkdirSync(path.join(repoDir, ".github/workflows"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "Cargo.toml"), '[workspace]\nmembers = []\n');
    fs.writeFileSync(path.join(repoDir, ".github/workflows/ci.yml"), "name: CI\n");

    const mockBin = path.join(binDir, "mock-cargo-sidecar.mjs");
    fs.writeFileSync(
      mockBin,
      `#!/usr/bin/env node
console.log(JSON.stringify({
  doctor: {
    workspace_dir: process.argv[3],
    health_score: 62,
    checks: [
      {
        severity: "CRITICAL",
        category: "profile",
        id: "PROC_MACRO_OPT_TRAP",
        title: "Proc-macros compiled at opt-level=2 in dev",
        evidence: "Cargo.toml sets [profile.dev.package.\\"*\\"] opt-level = 2",
        impact: "Adds 15-30s to cold builds",
        fix_snippet: "[profile.dev-fast.build-override]\\nopt-level = 0",
        action_cmd: "Add [profile.dev-fast.build-override] opt-level = 0 to Cargo.toml",
        risk: "Safe",
        effort: "2 min"
      },
      {
        severity: "HIGH",
        category: "dependencies",
        id: "TEST_ONLY_NORMAL_DEP",
        title: "Test-only crate in [dependencies]",
        evidence: "Cargo.toml declares test-only crate in [dependencies]",
        impact: "Widens normal dependency graph",
        fix_snippet: "",
        action_cmd: "Move crate to [dev-dependencies]",
        risk: "Low",
        effort: "5 min"
      },
      {
        severity: "MEDIUM",
        category: "ci-cache",
        id: "CI_GHA_NO_RUST_CACHE",
        title: "GitHub Actions workflow lacks Rust cache",
        evidence: ".github/workflows/ci.yml runs cargo without rust-cache",
        impact: "Every CI run compiles dependencies cold",
        fix_snippet: "- uses: Swatinem/rust-cache@v2",
        action_cmd: "Add Swatinem/rust-cache to .github/workflows/ci.yml",
        risk: "Safe",
        effort: "5 min"
      }
    ]
  }
}));
`,
      { mode: 0o755 },
    );

    const report = await runFullPerfLabScan({ rootDir: repoDir, cargoBin: mockBin });
    assert.equal(report.profile.hasCargo, true);
    assert.equal(report.profile.hasJsTs, false);
    assert.equal(report.symbolic, undefined);
    assert.equal(report.cargo?.available, true);
    assert.equal(report.cargo?.healthScore, 62);
    assert.equal(report.findings.length, 3);

    const tools = new Set(report.findings.map((f) => f.tool));
    assert.ok(tools.has("cargo-build"));
    assert.ok(tools.has("cargo-deps"));
    assert.ok(tools.has("cargo-ci-cache"));

    const md = formatMarkdown(report);
    assert.match(md, /Cargo\/Rust=`true`/);

    const sarif = formatSarif(report);
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs[0].results.length, 3);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

test("CLI --only rust expands to Cargo analyzers", () => {
  const out = execFileSync(process.execPath, [CLI_PATH, "--list"], { encoding: "utf8" });
  assert.match(out, /cargo-build\s+\[cargo\s*\]/);
  assert.match(out, /cargo-deps\s+\[cargo\s*\]/);
  assert.match(out, /cargo-ci-cache\s+\[cargo\s*\]/);
});
