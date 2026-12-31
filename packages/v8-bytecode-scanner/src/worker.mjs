import fs from "node:fs";
import vm from "node:vm";

const manifestPath = process.argv[2];
if (!manifestPath) {
  process.exit(1);
}

const entries = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
// Warm up Node's internal vm.Script wrapper bytecode before printing any ===FILE: sentinel
// so internal bootstrap/wrapper functions are never attributed to a user file.
try {
  new vm.Script("");
} catch {
  // ignore
}
for (const entry of entries) {
  fs.writeSync(1, `\n===FILE:${entry.relPath}===\n`);
  try {
    // Compile only — NEVER executes a single instruction of target code.
    new vm.Script(entry.code, { filename: entry.relPath });
  } catch {
    // Ignore syntax or ESM edge cases so a single file never crashes the batch.
  }
  fs.writeSync(1, "\n===END_FILE===\n");
}
