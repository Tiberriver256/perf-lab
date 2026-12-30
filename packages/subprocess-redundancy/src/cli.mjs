#!/usr/bin/env node
import { analyzeSubprocessRedundancy } from "./index.mjs";

const argv = process.argv.slice(2);
const opts = { rootDir: process.cwd(), include: [], json: false, top: 25, help: false };

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h" || a === "--help") opts.help = true;
  else if (a === "--include" && argv[i + 1])
    opts.include.push(...argv[++i].split(",").filter(Boolean));
  else if (a === "--json") opts.json = true;
  else if (a === "--top" && argv[i + 1]) opts.top = Number(argv[++i]);
  else if (!a.startsWith("-")) opts.rootDir = a;
}

if (opts.help) {
  console.log("Usage: subprocess-redundancy <rootDir> [--include a,b] [--json] [--top N]");
  process.exit(0);
}

const t0 = performance.now();
const res = analyzeSubprocessRedundancy({
  rootDir: opts.rootDir,
  include: opts.include.length > 0 ? opts.include : undefined,
});

if (opts.json) {
  console.log(JSON.stringify(res, null, 2));
} else {
  const elapsed = (performance.now() - t0).toFixed(0);
  console.log(
    `Scanned ${res.filesScanned} files in ${elapsed}ms -> ${res.findings.length} findings`,
  );
  for (const [i, f] of res.findings.slice(0, opts.top).entries()) {
    console.log(
      `[${i + 1}] [${f.rule}] (${f.severity}, score=${f.score}) ${f.file}:${f.line} (${f.fn}) :: ${f.message}`,
    );
  }
}
