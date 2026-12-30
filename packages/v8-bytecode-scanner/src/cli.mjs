#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { analyzeV8Bytecode } from "./index.mjs";

function parseArgs(argv) {
  const opts = {
    rootDir: process.cwd(),
    include: [],
    ignoreDirs: [],
    maxFiles: 500,
    limit: 25,
    rule: null,
    jsonOut: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--root" && argv[i + 1]) opts.rootDir = argv[++i];
    else if (a === "--include" && argv[i + 1])
      opts.include.push(...argv[++i].split(",").filter(Boolean));
    else if (a === "--ignore" && argv[i + 1])
      opts.ignoreDirs.push(...argv[++i].split(",").filter(Boolean));
    else if (a === "--max-files" && argv[i + 1]) opts.maxFiles = Number(argv[++i]);
    else if (a === "--limit" && argv[i + 1]) opts.limit = Number(argv[++i]);
    else if (a === "--rule" && argv[i + 1]) opts.rule = argv[++i];
    else if (a === "--json" && argv[i + 1]) opts.jsonOut = argv[++i];
    else if (!a.startsWith("-")) opts.rootDir = a;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(`Usage: v8-bytecode-scanner --root <dir> [options]

Options:
  --root <dir>       Repository root to scan (default: cwd)
  --include <a,b>    Comma-separated relative subdirectories or files to scan
  --ignore <a,b>     Additional directory names to ignore
  --max-files <n>    Maximum files to compile in batch (default: 500)
  --rule <name>      Filter output by rule name
  --limit <n>        Max findings to print (default: 25)
  --json <file>      Write full JSON results to file`);
  process.exit(0);
}

const t0 = performance.now();
const res = analyzeV8Bytecode(opts);
const elapsedMs = (performance.now() - t0).toFixed(0);

if (opts.jsonOut) {
  fs.writeFileSync(path.resolve(opts.jsonOut), JSON.stringify(res, null, 2));
}

console.log(
  `Scanned ${res.filesScanned} files (${res.functionsCompiled} functions compiled) in ${elapsedMs}ms -> ${res.summary.totalFindings} findings`,
);
if (res.summary.totalFindings > 0) {
  console.log("By rule:", JSON.stringify(res.summary.byRule));
}

const filtered = opts.rule ? res.findings.filter((f) => f.rule === opts.rule) : res.findings;
for (const [i, f] of filtered.slice(0, opts.limit).entries()) {
  const loc = f.line != null ? `${f.file}:${f.line}` : `${f.file}@${f.byteOffset}`;
  console.log(`[${i + 1}] [${f.rule}] (${f.severity}) ${loc} (${f.fn}) :: ${f.detail}`);
}
