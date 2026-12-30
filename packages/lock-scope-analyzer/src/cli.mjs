#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { analyzeLockScopes } from "./index.mjs";

const argv = process.argv.slice(2);
const opts = { rootDir: process.cwd(), include: [], limit: 25, jsonOut: null, help: false };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h" || a === "--help") opts.help = true;
  else if (a === "--root" && argv[i + 1]) opts.rootDir = argv[++i];
  else if (a === "--include" && argv[i + 1])
    opts.include.push(...argv[++i].split(",").filter(Boolean));
  else if (a === "--limit" && argv[i + 1]) opts.limit = Number(argv[++i]);
  else if (a === "--json" && argv[i + 1]) opts.jsonOut = argv[++i];
}
if (opts.help) {
  console.log(
    `Usage: lock-scope-analyzer --root <dir> [--include a,b] [--limit 25] [--json out.json]`,
  );
  process.exit(0);
}
const t0 = performance.now();
const res = analyzeLockScopes(opts);
if (opts.jsonOut) fs.writeFileSync(path.resolve(opts.jsonOut), JSON.stringify(res, null, 2));
console.log(
  `Scanned ${res.stats.filesScanned} files in ${(performance.now() - t0).toFixed(0)}ms -> ${res.stats.totalFindings} inflated locks/txs`,
);
for (const [i, f] of res.findings.slice(0, opts.limit).entries()) {
  console.log(`[${i + 1}] score=${f.score} ${f.file}:${f.line} (${f.lockName})`);
  for (const c of f.crossings) console.log(`    L${c.line} [${c.kind}] ${c.detail}`);
}
