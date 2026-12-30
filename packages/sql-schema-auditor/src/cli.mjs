#!/usr/bin/env node
import { analyzeSqlSchema } from "./index.mjs";

const argv = process.argv.slice(2);
const opts = {
  rootDir: process.cwd(),
  include: [],
  json: false,
  top: 25,
  help: false,
};

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h" || a === "--help") {
    opts.help = true;
  } else if (a === "--json") {
    opts.json = true;
  } else if ((a === "--top" || a === "--limit") && argv[i + 1]) {
    opts.top = Number(argv[++i]);
  } else if (a === "--include" && argv[i + 1]) {
    opts.include.push(...argv[++i].split(",").filter(Boolean));
  } else if (a === "--root" && argv[i + 1]) {
    opts.rootDir = argv[++i];
  } else if (!a.startsWith("-")) {
    opts.rootDir = a;
  }
}

if (opts.help) {
  console.log("Usage: sql-schema-auditor <rootDir> [--include a,b] [--json] [--top N]");
  process.exit(0);
}

const t0 = performance.now();
const res = analyzeSqlSchema({ rootDir: opts.rootDir, include: opts.include });

if (opts.json) {
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

console.log(
  `Scanned ${res.filesScanned} files (${res.summary.tablesDiscovered} tables) in ${(performance.now() - t0).toFixed(0)}ms -> ${res.summary.total} findings`,
);
for (const [i, f] of res.findings.slice(0, opts.top).entries()) {
  console.log(
    `[${i + 1}] [${f.rule}] (${f.severity}, score=${f.score}) ${f.file}:${f.line} (${f.fn}) :: ${f.message}`,
  );
}
