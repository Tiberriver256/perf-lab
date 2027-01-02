#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { ANALYZER_REGISTRY } from "./registry.mjs";

const SEVERITY_RANK = { critical: 3, high: 2, medium: 1, low: 0 };
const GROUP_NAMES = new Set([
  "context",
  "react",
  "v8",
  "core",
  "dotnet",
  "python",
  "cargo",
  "rust",
  "symbolic",
]);
const GROUP_ALIASES = {};

const argv = process.argv.slice(2);
const opts = {
  rootDir: process.cwd(),
  include: [],
  only: [],
  format: "text",
  outFile: null,
  failOn: null,
  baseline: null,
  writeBaseline: null,
  allowDownload: true,
  listTools: false,
  version: false,
  help: false,
};

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h" || a === "--help") opts.help = true;
  else if (a === "-v" || a === "--version") opts.version = true;
  else if (a === "--list") opts.listTools = true;
  else if (a === "--no-download" || a === "--offline") opts.allowDownload = false;
  else if (a === "--detectors") opts.detectors = true;
  else if (a === "--include" && argv[i + 1])
    opts.include.push(...argv[++i].split(",").filter(Boolean));
  else if (a.startsWith("--include="))
    opts.include.push(...a.slice("--include=".length).split(",").filter(Boolean));
  else if (a === "--only" && argv[i + 1]) opts.only.push(...argv[++i].split(",").filter(Boolean));
  else if (a === "--format" && argv[i + 1]) opts.format = argv[++i].toLowerCase();
  else if (a === "--out" && argv[i + 1]) opts.outFile = argv[++i];
  else if (a === "--fail-on" && argv[i + 1]) opts.failOn = argv[++i].toLowerCase();
  else if (a === "--baseline" && argv[i + 1]) opts.baseline = argv[++i];
  else if (a === "--write-baseline" && argv[i + 1]) opts.writeBaseline = argv[++i];
  else if (a.startsWith("-")) {
    console.error(`Unknown option: ${a} (run 'perf-lab --help' for usage)`);
    process.exit(1);
  } else {
    opts.rootDir = a;
  }
}

if (opts.version) {
  const pkgPath = new URL("../../../package.json", import.meta.url);
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  console.log(pkg.version ?? "0.0.0");
  process.exit(0);
}

if (opts.help) {
  console.log(`Usage: perf-lab [dir] [options]

Auto-detects TS/JS, React, .NET/C#, Python, and Cargo/Rust in [dir] (default: cwd) and runs the
full performance audit (static + bytecode + symbolic). Language sidecars are downloaded on demand
from GitHub Releases and cached locally.

Options:
  --include <dir,...>       Scan specific directories relative to [dir] (e.g. --include src,tools or --include .)
  --only <id|group,...>     Run only specific analyzers or groups (react, context, dotnet, python, cargo, rust, symbolic, v8)
  --format <fmt>            Output format: text | markdown | json | sarif (default: text)
  --out <file>              Write report to a file instead of stdout
  --fail-on <sev>           Exit 1 if any finding >= severity (critical | high | medium | low)
  --baseline <file>         Ignore findings present in a saved baseline JSON file
  --write-baseline <file>   Save current finding fingerprints to a baseline JSON file
  --no-download, --offline  Disable on-demand sidecar downloads from GitHub Releases
  --detectors               Enable all 10 deep symbolic performance detectors (heap, repeat cost, cliffs, IC, abort, etc.)
  --list                    List all available analyzers
  -v, --version             Show version
  -h, --help                Show help`);
  process.exit(0);
}

if (opts.listTools) {
  for (const t of ANALYZER_REGISTRY) {
    console.log(`${t.id.padEnd(22)} [${t.group.padEnd(8)}] ${t.description}`);
  }
  process.exit(0);
}

// Expand group names passed via --only (e.g. --only react, --only dotnet, --only python, --only cargo, --only rust)
const expandedOnly = [];
for (const rawToken of opts.only) {
  const token = GROUP_ALIASES[rawToken] ?? rawToken;
  if (GROUP_NAMES.has(token)) {
    for (const tool of ANALYZER_REGISTRY) {
      if (tool.group === token) expandedOnly.push(tool.id);
    }
  } else {
    expandedOnly.push(token);
  }
}

const onlySet = expandedOnly.length > 0 ? new Set(expandedOnly) : null;
const isSymbolicOnly = Boolean(onlySet && onlySet.size === 1 && onlySet.has("symbolic-profiler"));
const isDotnetOnly = Boolean(onlySet && [...onlySet].every((id) => id.startsWith("dotnet-")));
const isPythonOnly = Boolean(onlySet && [...onlySet].every((id) => id.startsWith("python-")));
const isCargoOnly = Boolean(onlySet && [...onlySet].every((id) => id.startsWith("cargo-")));
const isRustOnly = Boolean(
  onlySet && [...onlySet].every((id) => id.startsWith("rust-") || id.startsWith("cargo-")),
);
const runSymbolic = onlySet ? onlySet.has("symbolic-profiler") : true;
const lang = isDotnetOnly
  ? "dotnet"
  : isPythonOnly
    ? "python"
    : isCargoOnly
      ? "cargo"
      : isRustOnly
        ? "rust"
        : "auto";

let baselineFingerprints = [];
if (opts.baseline && fs.existsSync(path.resolve(opts.baseline))) {
  baselineFingerprints = JSON.parse(fs.readFileSync(path.resolve(opts.baseline), "utf8"));
}

const resolvedRoot = path.resolve(opts.rootDir);
const [
  { detectRepoProfile, formatMarkdown, formatSarif, formatText, runFullPerfLabScan },
  { createProgressReporter },
] = await Promise.all([import("./index.mjs"), import("./progress.mjs")]);
const profile = detectRepoProfile(resolvedRoot);
const effectiveInclude = opts.include.length > 0 ? opts.include : profile.include;
const skippedSourceDirs = opts.include.length > 0 ? [] : (profile.skippedSourceDirs ?? []);
const enableJsTs =
  !isDotnetOnly &&
  !isPythonOnly &&
  !isCargoOnly &&
  !isRustOnly &&
  (profile.hasJsTs || (!profile.hasDotnet && !profile.hasPython && !profile.hasCargo));
const willRunStatic = !isSymbolicOnly;
const willRunSymbolic = runSymbolic && enableJsTs;

const progress = createProgressReporter({
  stream: process.stderr,
  quiet: false,
});

const controller = new AbortController();
let sigintCount = 0;
const onSigint = () => {
  sigintCount++;
  if (sigintCount === 1 && willRunSymbolic) {
    controller.abort();
  } else {
    progress.clearLine();
    process.exit(130);
  }
};
process.on("SIGINT", onSigint);

progress.startScan({
  rootDir: resolvedRoot,
  include: effectiveInclude,
  skippedSourceDirs,
  hasReact: profile.hasReact,
  hasDotnet: profile.hasDotnet,
  hasPython: profile.hasPython,
  hasCargo: profile.hasCargo,
  runStatic: willRunStatic,
  runSymbolic: willRunSymbolic,
});

let report;
try {
  report = await runFullPerfLabScan({
    rootDir: resolvedRoot,
    include: opts.include.length > 0 ? opts.include : undefined,
    lang,
    only: expandedOnly,
    baselineFingerprints,
    symbolic: runSymbolic,
    symbolicOnly: isSymbolicOnly,
    symbolicDetectors: Boolean(opts.detectors),
    allowDownload: opts.allowDownload,
    signal: controller.signal,
    onStaticProgress: (ev) => progress.onStaticProgress(ev),
    onStaticDone: (r) => progress.endStatic(r),
    onSymbolicProgress: (ev) => progress.onSymbolicProgress(ev),
    onSymbolicDone: (s) => progress.endSymbolic(s),
  });
} finally {
  process.off("SIGINT", onSigint);
  progress.clearLine();
}

if (opts.writeBaseline) {
  const fps = report.findings.map((f) => f.fingerprint);
  fs.writeFileSync(path.resolve(opts.writeBaseline), JSON.stringify(fps, null, 2) + "\n");
}

let output = "";
if (opts.format === "json") output = JSON.stringify(report, null, 2);
else if (opts.format === "sarif") output = JSON.stringify(formatSarif(report), null, 2);
else if (opts.format === "markdown" || opts.format === "md") output = formatMarkdown(report);
else output = formatText(report);

if (opts.outFile) {
  fs.writeFileSync(path.resolve(opts.outFile), output);
  const totalCount = report.summary.totalFindings;
  progress.notice(
    `Wrote ${opts.format} report (${totalCount} ${totalCount === 1 ? "finding" : "findings"}) to ${opts.outFile}`,
  );
} else {
  console.log(output);
}

if (report.dotnet && report.dotnet.available === false) {
  const reason = report.dotnet.reason || "perf-lab-dotnet sidecar binary not found";
  console.error(`\n⚠️  .NET analysis skipped: ${reason}`);
  if (isDotnetOnly) {
    process.exit(1);
  }
}

if (report.python && report.python.available === false) {
  const reason = report.python.reason || "perf-lab-python sidecar not found";
  console.error(`\n⚠️  Python analysis skipped: ${reason}`);
  if (isPythonOnly) {
    process.exit(1);
  }
}

if (report.cargo && report.cargo.available === false) {
  const reason = report.cargo.reason || "perf-lab-cargo sidecar binary not found";
  console.error(`\n⚠️  Cargo analysis skipped: ${reason}`);
  if (isCargoOnly) {
    process.exit(1);
  }
}

if (opts.failOn && SEVERITY_RANK[opts.failOn] !== undefined) {
  const minRank = SEVERITY_RANK[opts.failOn];
  const failing = report.findings.filter((f) => SEVERITY_RANK[f.severity] >= minRank);
  if (failing.length > 0) process.exit(1);
}
