#!/usr/bin/env node
import path from "node:path";
import { analyzeCommitMinedPatterns } from "./index.mjs";

const args = process.argv.slice(2);
const targetDir = args.find((a) => !a.startsWith("-")) ?? ".";
const jsonOut = args.includes("--json");
const includeTests = args.includes("--include-tests");

const result = analyzeCommitMinedPatterns({
  rootDir: path.resolve(targetDir),
  includeTests,
});

if (jsonOut) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(
    `commit-mined-auditor: scanned ${result.filesScanned} files, found ${result.findings.length} issues`,
  );
  for (const [rule, count] of Object.entries(result.summary.byRule)) {
    console.log(`  ${rule}: ${count}`);
  }
  for (const f of result.findings.slice(0, 30)) {
    console.log(`[${f.severity}] ${f.file}:${f.line} (${f.rule}) — ${f.message}`);
  }
}
