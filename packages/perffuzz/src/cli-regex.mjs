#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { scanRegexRedos } from "./regex-redos.mjs";

const argv = process.argv.slice(2);
const opts = { rootDir: process.cwd(), include: [], thresholdMs: 5, jsonOut: null, help: false };

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--help" || arg === "-h") opts.help = true;
  else if (arg === "--root" && argv[i + 1]) opts.rootDir = argv[++i];
  else if (arg === "--include" && argv[i + 1])
    opts.include.push(...argv[++i].split(",").filter(Boolean));
  else if (arg === "--threshold-ms" && argv[i + 1]) opts.thresholdMs = Number(argv[++i]);
  else if (arg === "--json" && argv[i + 1]) opts.jsonOut = argv[++i];
}

if (opts.help) {
  console.log(`Usage: perffuzz-regex --root <dir> [options]

Options:
  --root <dir>          Repository root to scan (default: cwd)
  --include <a,b,c>     Comma-separated relative subdirectories to scan
  --threshold-ms <ms>   Report regexes slower than this threshold (default: 5)
  --json <file>         Write full JSON results to file`);
  process.exit(0);
}

const result = scanRegexRedos(opts.rootDir, {
  include: opts.include,
  thresholdMs: opts.thresholdMs,
});

if (opts.jsonOut) {
  fs.writeFileSync(path.resolve(opts.jsonOut), JSON.stringify(result, null, 2));
}

console.log(
  `Scanned ${result.filesScanned} files, tested ${result.regexCandidates} candidate regexes.`,
);
if (result.findings.length === 0) {
  console.log(`No regexes exceeded ${opts.thresholdMs}ms.`);
} else {
  for (const f of result.findings) {
    console.log(`  ${f.ms}ms (n=${f.n}, probe=${f.probe}) ${f.file}:${f.line} ${f.pattern}`);
  }
}
