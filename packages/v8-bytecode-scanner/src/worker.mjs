import fs from "node:fs";
import vm from "node:vm";

const manifestPath = process.argv[2];
if (!manifestPath) {
  process.exit(1);
}

const entries = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
for (const entry of entries) {
  fs.writeSync(1, `\n===FILE:${entry.relPath}===\n`);
  try {
    // Compile only — NEVER executes a single instruction of target code.
    new vm.Script(entry.code, { filename: entry.relPath });
  } catch {
    // Ignore syntax or ESM edge cases so a single file never crashes the batch.
  }
}
