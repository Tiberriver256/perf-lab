#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { analyzeRepo } from "./index.mjs";

function parseArgs(argv) {
  const opts = {
    rootDir: process.cwd(),
    include: [],
    aliases: {},
    maxHops: 4,
    limit: 20,
    category: null,
    jsonOut: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--root" && argv[i + 1]) opts.rootDir = argv[++i];
    else if (arg === "--include" && argv[i + 1])
      opts.include.push(...argv[++i].split(",").filter(Boolean));
    else if (arg === "--alias" && argv[i + 1]) {
      const [k, v] = argv[++i].split("=");
      if (k && v) opts.aliases[k] = v;
    } else if (arg === "--max-hops" && argv[i + 1]) opts.maxHops = Number(argv[++i]);
    else if (arg === "--limit" && argv[i + 1]) opts.limit = Number(argv[++i]);
    else if (arg === "--category" && argv[i + 1]) opts.category = argv[++i].toUpperCase();
    else if (arg === "--json" && argv[i + 1]) opts.jsonOut = argv[++i];
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(`Usage: ast-path-profiler --root <dir> [options]

Options:
  --root <dir>          Repository root to scan (default: cwd)
  --include <a,b,c>     Comma-separated relative subdirectories to scan
  --alias <pkg=relDir>  Map import alias to a relative source directory (repeatable)
  --max-hops <n>        Max inter-procedural hops from loop to sink (default: 4)
  --category <cat>      Filter output: SQLITE, IO_SUBPROCESS, IO_FS, CPU
  --limit <n>           Max paths to print per category (default: 20)
  --json <file>         Write full JSON results to file`);
  process.exit(0);
}

const t0 = performance.now();
const result = analyzeRepo(opts);
const elapsedMs = (performance.now() - t0).toFixed(0);

if (opts.jsonOut) {
  fs.writeFileSync(path.resolve(opts.jsonOut), JSON.stringify(result, null, 2));
}

console.log(
  `Scanned ${result.stats.filesParsed} files (${result.stats.functionsIndexed} functions, ${result.stats.totalCallEdges} edges) in ${elapsedMs}ms`,
);
console.log("Summary:", JSON.stringify(result.stats.byCategory));

const categories = opts.category ? [opts.category] : ["SQLITE", "IO_SUBPROCESS", "IO_FS", "CPU"];
for (const cat of categories) {
  const hits = result.paths.filter((p) => p.category === cat).slice(0, opts.limit);
  if (hits.length === 0) continue;
  console.log(`\n=== TOP ${cat} PATHS (${hits.length}) ===`);
  for (let i = 0; i < hits.length; i++) {
    const p = hits[i];
    console.log(
      `[${i + 1}] score=${p.score} hops=${p.hopCount} depth=${p.totalLoopDepth} awaitLoop=${p.isAwaitInLoop} conf=${p.confidence} (${p.sinkName})`,
    );
    for (const step of p.chain) console.log(`    -> ${step}`);
  }
}
