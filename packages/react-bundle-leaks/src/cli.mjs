#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { analyzeBundleLeaks } from "./index.mjs";

const argv = process.argv.slice(2);
const opts = {
  rootDir: process.cwd(),
  entry: null,
  minKb: 100,
  limit: 25,
  jsonOut: null,
  help: false,
};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h" || a === "--help") opts.help = true;
  else if (a === "--root" && argv[i + 1]) opts.rootDir = argv[++i];
  else if (a === "--entry" && argv[i + 1]) opts.entry = argv[++i];
  else if (a === "--min-kb" && argv[i + 1]) opts.minKb = Number(argv[++i]);
  else if (a === "--limit" && argv[i + 1]) opts.limit = Number(argv[++i]);
  else if (a === "--json" && argv[i + 1]) opts.jsonOut = argv[++i];
  else if (!a.startsWith("-") && !opts.entry) opts.entry = a;
}
if (opts.help || !opts.entry) {
  console.log(
    `Usage: react-bundle-leaks --root <dir> --entry <rel/path/to/main.tsx> [--min-kb 100] [--limit 25] [--json out.json]`,
  );
  process.exit(opts.help ? 0 : 1);
}
const t0 = performance.now();
const res = analyzeBundleLeaks(opts);
if (opts.jsonOut) fs.writeFileSync(path.resolve(opts.jsonOut), JSON.stringify(res, null, 2));
console.log(
  `Walked ${res.stats.modulesWalked} modules (${res.stats.packagesWalked} packages, ${res.stats.eagerGraphKb} KB eager) in ${(performance.now() - t0).toFixed(0)}ms -> ${res.stats.totalFindings} findings`,
);
for (const [i, f] of res.findings.slice(0, opts.limit).entries()) {
  console.log(`[${i + 1}] [${f.kind}] (${f.severity}) ${f.file}:${f.line} :: ${f.detail}`);
}
