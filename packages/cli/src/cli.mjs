#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  ANALYZER_REGISTRY,
  formatMarkdown,
  formatSarif,
  formatText,
  runPerfLabScan,
} from "./index.mjs";

const SEVERITY_RANK = { critical: 3, high: 2, medium: 1, low: 0 };

const argv = process.argv.slice(2);
const opts = {
  rootDir: process.cwd(),
  include: [],
  entry: null,
  only: [],
  skip: [],
  group: null,
  format: "text",
  outFile: null,
  limit: 25,
  minSeverity: "low",
  failOn: null,
  baseline: null,
  writeBaseline: null,
  includeTests: false,
  testsOnly: false,
  listTools: false,
  help: false,
};

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h" || a === "--help") opts.help = true;
  else if (a === "--list") opts.listTools = true;
  else if (a === "--root" && argv[i + 1]) opts.rootDir = argv[++i];
  else if (a === "--include" && argv[i + 1]) opts.include.push(...argv[++i].split(",").filter(Boolean));
  else if (a === "--entry" && argv[i + 1]) opts.entry = argv[++i];
  else if (a === "--only" && argv[i + 1]) opts.only.push(...argv[++i].split(",").filter(Boolean));
  else if (a === "--skip" && argv[i + 1]) opts.skip.push(...argv[++i].split(",").filter(Boolean));
  else if (a === "--react-only") opts.group = "react";
  else if (a === "--context-only") opts.group = "context";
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

Options:
  --root <dir>              Repository root to scan (default: cwd)
  --include <a,b,c>         Subdirectories to scan (auto-detected if omitted)
  --entry <relPath>         App entrypoint for bundle-leak graph (auto-detected if omitted)
  --only <id1,id2>          Run only specific analyzers (see --list)
  --skip <id1,id2>          Skip specific analyzers
  --react-only              Run only React analyzers
  --context-only            Run only context-switch / backend analyzers
  --format <fmt>            Output format: text | markdown | json | sarif (default: text)
  --out <file>              Write formatted output to a file
  --limit <n>               Max findings printed in text/markdown (default: 25)
  --min-severity <sev>      Filter findings >= severity (critical|high|medium|low)
  --fail-on <sev>           Exit 1 if any finding >= severity (critical|high|medium|low)
  --baseline <file>         Ignore findings present in a saved baseline JSON file
  --write-baseline <file>   Save current finding fingerprints as a baseline JSON file
  --include-tests           Include test/spec files in results (excluded by default)
  --tests-only              Scan only test/spec files (for hunting slow test suites)
  --list                    List all available analyzers`);
  process.exit(0);
}

if (opts.listTools) {
  for (const t of ANALYZER_REGISTRY) {
    console.log(`${t.id.padEnd(22)} [${t.group.padEnd(7)}] ${t.description}`);
  }
  process.exit(0);
}

let baselineFingerprints = [];
if (opts.baseline && fs.existsSync(path.resolve(opts.baseline))) {
  baselineFingerprints = JSON.parse(fs.readFileSync(path.resolve(opts.baseline), "utf8"));
}

const report = runPerfLabScan({
  rootDir: opts.rootDir,
  include: opts.include,
  entry: opts.entry,
  only: opts.only,
  skip: opts.skip,
  group: opts.group,
  minSeverity: opts.minSeverity,
  baselineFingerprints,
  includeTests: opts.includeTests,
  testsOnly: opts.testsOnly,
});

if (opts.writeBaseline) {
  const fps = report.findings.map((f) => f.fingerprint);
  fs.writeFileSync(path.resolve(opts.writeBaseline), JSON.stringify(fps, null, 2) + "\n");
}

let output = "";
if (opts.format === "json") output = JSON.stringify(report, null, 2);
else if (opts.format === "sarif") output = JSON.stringify(formatSarif(report), null, 2);
else if (opts.format === "markdown" || opts.format === "md") output = formatMarkdown(report, opts.limit);
else output = formatText(report, opts.limit);

if (opts.outFile) {
  fs.writeFileSync(path.resolve(opts.outFile), output);
  console.log(`Wrote ${opts.format} report (${report.summary.totalFindings} findings) to ${opts.outFile}`);
} else {
  console.log(output);
}

if (opts.failOn && SEVERITY_RANK[opts.failOn] !== undefined) {
  const minRank = SEVERITY_RANK[opts.failOn];
  const failing = report.findings.filter((f) => SEVERITY_RANK[f.severity] >= minRank);
  if (failing.length > 0) process.exit(1);
}
