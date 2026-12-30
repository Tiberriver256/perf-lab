#!/usr/bin/env node
import { analyzeOverMaterialization } from "./index.mjs";

const argv = process.argv.slice(2);
const opts = { rootDir: process.cwd(), include: [], top: 25, json: false, help: false };

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h" || a === "--help") opts.help = true;
  else if (a === "--root" && argv[i + 1]) opts.rootDir = argv[++i];
  else if (a === "--include" && argv[i + 1])
    opts.include.push(...argv[++i].split(",").filter(Boolean));
  else if (a === "--top" && argv[i + 1]) opts.top = Number(argv[++i]);
  else if (a === "--json") opts.json = true;
  else if (!a.startsWith("-")) opts.rootDir = a;
}

if (opts.help) {
  console.log(`Usage: over-materialization [rootDir] [--include a,b] [--json] [--top N]`);
  process.exit(0);
}

const t0 = performance.now();
const res = analyzeOverMaterialization(opts);

if (opts.json) {
  console.log(JSON.stringify(res, null, 2));
} else {
  console.log(
    `Scanned ${res.filesScanned} files in ${(performance.now() - t0).toFixed(0)}ms -> ${res.summary.totalFindings} findings`,
  );
  for (const [i, f] of res.findings.slice(0, opts.top).entries()) {
    console.log(
      `[${i + 1}] [${f.rule}] (${f.severity}, score=${f.score}) ${f.file}:${f.line} (${f.fn}) :: ${f.message}`,
    );
  }
}
