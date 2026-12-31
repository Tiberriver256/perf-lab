#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  ANALYZER_REGISTRY,
  detectRepoProfile,
  formatMarkdown,
  formatSarif,
  formatText,
  runFullPerfLabScan,
} from "./index.mjs";
import { createProgressReporter } from "./progress.mjs";

const SEVERITY_RANK = { critical: 3, high: 2, medium: 1, low: 0 };

const argv = process.argv.slice(2);
const opts = {
  rootDir: process.cwd(),
  include: [],
  entry: null,
  only: [],
  skip: [],
  group: null,
  lang: "auto",
  dotnetBin: null,
  dotnetIl: true,
  dotnetAssemblies: [],
  dotnetSymbolic: false,
  format: "text",
  outFile: null,
  limit: 25,
  minSeverity: "low",
  failOn: null,
  baseline: null,
  writeBaseline: null,
  includeTests: false,
  testsOnly: false,
  symbolic: true,
  symbolicOnly: false,
  symbolicMaxTargets: 0,
  symbolicTimeoutMs: 5000,
  symbolicLargeN: 200,
  symbolicConcurrency: undefined,
  skipTrivial: true,
  skipScripts: true,
  quiet: false,
  listTools: false,
  help: false,
};

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h" || a === "--help") opts.help = true;
  else if (a === "--list") opts.listTools = true;
  else if (a === "--root" && argv[i + 1]) opts.rootDir = argv[++i];
  else if (a === "--include" && argv[i + 1])
    opts.include.push(...argv[++i].split(",").filter(Boolean));
  else if (a === "--entry" && argv[i + 1]) opts.entry = argv[++i];
  else if (a === "--only" && argv[i + 1]) opts.only.push(...argv[++i].split(",").filter(Boolean));
  else if (a === "--skip" && argv[i + 1]) opts.skip.push(...argv[++i].split(",").filter(Boolean));
  else if (a === "--lang" && argv[i + 1]) opts.lang = argv[++i].toLowerCase();
  else if (a === "--react-only") opts.group = "react";
  else if (a === "--context-only") opts.group = "context";
  else if (a === "--dotnet-only") {
    opts.lang = "dotnet";
    opts.group = "dotnet";
  } else if (a === "--dotnet-bin" && argv[i + 1]) opts.dotnetBin = argv[++i];
  else if (a === "--dotnet-assembly" && argv[i + 1]) opts.dotnetAssemblies.push(argv[++i]);
  else if (a === "--no-dotnet-il") opts.dotnetIl = false;
  else if (a === "--dotnet-il") opts.dotnetIl = true;
  else if (a === "--dotnet-symbolic") opts.dotnetSymbolic = true;
  else if (a === "--no-symbolic") opts.symbolic = false;
  else if (a === "--symbolic") opts.symbolic = true;
  else if (a === "--symbolic-only") {
    opts.symbolic = true;
    opts.symbolicOnly = true;
  } else if (a === "--symbolic-max" && argv[i + 1]) opts.symbolicMaxTargets = Number(argv[++i]);
  else if (a === "--symbolic-all") opts.symbolicMaxTargets = 0;
  else if (a === "--include-trivial") opts.skipTrivial = false;
  else if (a === "--include-scripts") opts.skipScripts = false;
  else if ((a === "--concurrency" || a === "--symbolic-concurrency") && argv[i + 1]) {
    opts.symbolicConcurrency = Math.max(1, Number(argv[++i]));
  } else if (a === "--symbolic-timeout" && argv[i + 1]) opts.symbolicTimeoutMs = Number(argv[++i]);
  else if (a === "--symbolic-large-n" && argv[i + 1]) opts.symbolicLargeN = Number(argv[++i]);
  else if (a === "-q" || a === "--quiet") opts.quiet = true;
  else if (a === "--format" && argv[i + 1]) opts.format = argv[++i].toLowerCase();
  else if (a === "--out" && argv[i + 1]) opts.outFile = argv[++i];
  else if (a === "--limit" && argv[i + 1]) opts.limit = Number(argv[++i]);
  else if (a === "--min-severity" && argv[i + 1]) opts.minSeverity = argv[++i].toLowerCase();
  else if (a === "--fail-on" && argv[i + 1]) opts.failOn = argv[++i].toLowerCase();
  else if (a === "--baseline" && argv[i + 1]) opts.baseline = argv[++i];
  else if (a === "--write-baseline" && argv[i + 1]) opts.writeBaseline = argv[++i];
  else if (a === "--include-tests") opts.includeTests = true;
  else if (a === "--tests-only") opts.testsOnly = true;
  else if (!a.startsWith("-")) opts.rootDir = a;
}

if (opts.help) {
  console.log(`Usage: perf-lab [rootDir] [options]

Runs all static + bytecode analyzers (TS/JS and on-demand .NET/C# sidecar) and
hotspot-prioritized symbolic profiling in one command, with live progress on stderr
and clean report output on stdout.

Options:
  --root <dir>              Repository root to scan (default: cwd)
  --include <a,b,c>         Subdirectories to scan (auto-detected if omitted)
  --entry <relPath>         App entrypoint for bundle-leak graph (auto-detected if omitted)
  --lang <mode>             Language ecosystem: auto | ts | dotnet | all (default: auto)
  --only <id1,id2>          Run only specific analyzers (see --list)
  --skip <id1,id2>          Skip specific analyzers
  --react-only              Run only React analyzers
  --context-only            Run only context-switch / backend analyzers
  --dotnet-only             Run only .NET/C# analyzers via the optional sidecar
  --dotnet-bin <path>       Path to perf-lab-dotnet binary or .dll (or PERF_LAB_DOTNET_BIN)
  --dotnet-assembly <path>  Explicit compiled .dll assembly for IL / symbolic passes (repeatable)
  --no-dotnet-il            Skip .NET IL bytecode analysis
  --dotnet-symbolic         Enable .NET reflection CPU & GC allocation scaling profiler
  --no-symbolic             Skip JS/TS symbolic profiling (static + bytecode only)
  --symbolic-only           Run only symbolic profiling (skip static analyzers)
  --symbolic-max <n>        Max candidate exports to symbolically profile (default: 0 = all)
  --symbolic-all            Profile all non-trivial candidate exports (default; same as --symbolic-max 0)
  --include-trivial         Include trivial exports (no loops/HOFs/recursion/awaits) in symbolic pass
  --include-scripts         Include scripts/ and CLI command entrypoints in symbolic pass
  --concurrency <n>         Worker processes for symbolic profiling (default: min(4, cpus))
  --symbolic-timeout <ms>   Per-target symbolic timeout in ms (default: 5000)
  --symbolic-large-n <n>    Target N for symbolic latency projection (default: 200)
  --include-tests           Include test/spec files in results (excluded by default)
  --tests-only              Scan only test/spec files (for hunting slow test suites)
  --format <fmt>            Output format: text | markdown | json | sarif (default: text)
  --out <file>              Write formatted output to a file
  --limit <n>               Max findings printed in text/markdown (default: 25; scan is unaffected)
  --min-severity <sev>      Filter findings >= severity (critical|high|medium|low)
  --fail-on <sev>           Exit 1 if any finding >= severity (critical|high|medium|low)
  --baseline <file>         Ignore findings present in a saved baseline JSON file
  --write-baseline <file>   Save current finding fingerprints as a baseline JSON file
  -q, --quiet               Suppress live progress output on stderr
  --list                    List all available analyzers`);
  process.exit(0);
}

if (opts.listTools) {
  for (const t of ANALYZER_REGISTRY) {
    console.log(`${t.id.padEnd(22)} [${t.group.padEnd(8)}] ${t.description}`);
  }
  process.exit(0);
}

let baselineFingerprints = [];
if (opts.baseline && fs.existsSync(path.resolve(opts.baseline))) {
  baselineFingerprints = JSON.parse(fs.readFileSync(path.resolve(opts.baseline), "utf8"));
}

const resolvedRoot = path.resolve(opts.rootDir);
const profile = detectRepoProfile(resolvedRoot);
const resolvedInclude = opts.include.length > 0 ? opts.include : profile.include;
const onlySet = opts.only.length > 0 ? new Set(opts.only) : null;
const skipSet = new Set(opts.skip);
const enableJsTs =
  opts.lang === "ts" ||
  opts.lang === "all" ||
  (opts.lang === "auto" && (profile.hasJsTs || !profile.hasDotnet));
const willRunStatic =
  !opts.symbolicOnly && !(onlySet && onlySet.size === 1 && onlySet.has("symbolic-profiler"));
const willRunSymbolic =
  enableJsTs &&
  opts.symbolic !== false &&
  !skipSet.has("symbolic-profiler") &&
  (!opts.group || opts.group === "symbolic") &&
  (!onlySet || onlySet.has("symbolic-profiler"));

const progress = createProgressReporter({ quiet: opts.quiet });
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
  include: resolvedInclude,
  hasReact: profile.hasReact,
  hasDotnet: profile.hasDotnet,
  runStatic: willRunStatic,
  runSymbolic: willRunSymbolic,
});

let report;
try {
  report = await runFullPerfLabScan({
    rootDir: resolvedRoot,
    include: opts.include,
    entry: opts.entry,
    lang: opts.lang,
    only: opts.only,
    skip: opts.skip,
    group: opts.group,
    dotnetBin: opts.dotnetBin,
    dotnetIl: opts.dotnetIl,
    dotnetAssemblies: opts.dotnetAssemblies,
    dotnetSymbolic: opts.dotnetSymbolic,
    minSeverity: opts.minSeverity,
    baselineFingerprints,
    includeTests: opts.includeTests,
    testsOnly: opts.testsOnly,
    symbolic: opts.symbolic,
    symbolicOnly: opts.symbolicOnly,
    symbolicMaxTargets: opts.symbolicMaxTargets,
    symbolicTimeoutMs: opts.symbolicTimeoutMs,
    symbolicLargeN: opts.symbolicLargeN,
    symbolicConcurrency: opts.symbolicConcurrency,
    skipTrivial: opts.skipTrivial,
    skipScripts: opts.skipScripts,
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
else if (opts.format === "markdown" || opts.format === "md")
  output = formatMarkdown(report, opts.limit);
else output = formatText(report, opts.limit);

if (opts.outFile) {
  fs.writeFileSync(path.resolve(opts.outFile), output);
  progress.notice(
    `Wrote ${opts.format} report (${report.summary.totalFindings} findings) to ${opts.outFile}`,
  );
} else {
  console.log(output);
}

if (report.dotnet && report.dotnet.available === false) {
  const reason = report.dotnet.reason || "perf-lab-dotnet sidecar binary not found";
  if (!opts.quiet) {
    console.error(`\n⚠️  .NET analysis skipped: ${reason}`);
  }
  if (opts.lang === "dotnet" || opts.group === "dotnet") {
    process.exit(1);
  }
}

if (opts.failOn && SEVERITY_RANK[opts.failOn] !== undefined) {
  const minRank = SEVERITY_RANK[opts.failOn];
  const failing = report.findings.filter((f) => SEVERITY_RANK[f.severity] >= minRank);
  if (failing.length > 0) process.exit(1);
}
