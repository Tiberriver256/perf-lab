#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { mineV8Deopts } from "./index.mjs";

function parseArgs(argv) {
  const opts = {
    command: null,
    args: [],
    cwd: process.cwd(),
    rootDir: process.cwd(),
    timeoutMs: 60000,
    includeInternals: false,
    limit: 25,
    rule: null,
    jsonOut: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      const rest = argv.slice(i + 1);
      if (rest.length > 0) {
        opts.command = rest[0];
        opts.args = rest.slice(1);
      }
      break;
    }
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--cwd" && argv[i + 1]) opts.cwd = path.resolve(argv[++i]);
    else if (a === "--root" && argv[i + 1]) opts.rootDir = path.resolve(argv[++i]);
    else if (a === "--timeout" && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
    else if (a === "--include-internals") opts.includeInternals = true;
    else if (a === "--limit" && argv[i + 1]) opts.limit = Number(argv[++i]);
    else if (a === "--rule" && argv[i + 1]) opts.rule = argv[++i];
    else if (a === "--json" && argv[i + 1]) opts.jsonOut = argv[++i];
    else if (!opts.command) {
      opts.command = a;
      opts.args = argv.slice(i + 1);
      break;
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help || !opts.command) {
  console.log(`Usage: v8-deopt-miner [options] -- <command> [args...]

Options:
  --cwd <dir>            Working directory for the command (default: cwd)
  --root <dir>           Project root for relative paths (default: cwd)
  --timeout <ms>         Command timeout in ms (default: 60000)
  --include-internals    Include node:* / internal/* / node_modules sites
  --rule <name>          Filter output: megamorphic-ic | deopt-loop | elements-kind-downgrade
  --limit <n>            Max findings to print (default: 25)
  --json <file>          Write full JSON results to file

Example:
  v8-deopt-miner -- node --test test/*.test.mjs`);
  process.exit(opts.help ? 0 : 1);
}

const res = mineV8Deopts(opts);
if (opts.jsonOut) {
  fs.writeFileSync(path.resolve(opts.jsonOut), JSON.stringify(res, null, 2));
}

console.log(
  `Ran "${res.command}" (exit=${res.exitCode}) in ${res.durationMs}ms -> ${res.summary.totalFindings} findings (ICs=${res.rawStats.icEvents}, logDeopts=${res.rawStats.logDeopts}, traceDeopts=${res.rawStats.traceDeopts})`,
);
if (res.summary.totalFindings > 0) {
  console.log("By rule:", JSON.stringify(res.summary.byRule));
}

const filtered = opts.rule ? res.findings.filter((f) => f.rule === opts.rule) : res.findings;
for (const [i, f] of filtered.slice(0, opts.limit).entries()) {
  const loc = f.file ? `${f.file}${f.line != null ? `:${f.line}` : ""}` : "<unknown>";
  console.log(`[${i + 1}] [${f.rule}] (${f.severity}) ${loc} (${f.fn}) :: ${f.detail}`);
}
