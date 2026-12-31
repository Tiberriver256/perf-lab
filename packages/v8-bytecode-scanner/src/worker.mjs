import fs from "node:fs";
import vm from "node:vm";

const manifestPath = process.argv[2];
if (!manifestPath) {
  process.exit(1);
}

const entries = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
// Warm up Node's internal vm.Script wrapper bytecode before printing any sentinel
// so internal bootstrap/wrapper functions are never attributed to a user file.
try {
  new vm.Script("");
} catch {
  // ignore
}
for (let i = 0; i < entries.length; i++) {
  const entry = entries[i];
  const id = entry.id ?? i;
  try {
    // Emit start sentinel via V8's own --print-bytecode stdout stream so libc FILE*
    // buffering can never reorder Node's ESM startup bytecode into target files.
    new vm.Script(`function __PL_START_${id}__() {}`);
  } catch {
    // ignore
  }
  try {
    // Compile only — NEVER executes a single instruction of target code.
    new vm.Script(entry.code, { filename: entry.relPath });
  } catch {
    // Ignore syntax or ESM edge cases so a single file never crashes the batch.
  }
  try {
    new vm.Script(`function __PL_END_${id}__() {}`);
  } catch {
    // ignore
  }
}
