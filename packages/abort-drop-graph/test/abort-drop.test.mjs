import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeAbortDrops } from "../src/index.mjs";

test("detects dropped AbortSignal before fetch/runGit while ignoring options-carried, detached, and stat calls", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "abort-drop-"));
  try {
    fs.writeFileSync(
      path.join(dir, "handler.ts"),
      `export async function listBranches(cwd: string, signal: AbortSignal) {
        const gitOpts = { cwd, signal };
        await runGit(["status"], gitOpts); // OK: carried in gitOpts
        await fetch("https://example.com/cleanup", { signal: undefined }); // OK: intentionally detached
        await fs.stat(cwd); // OK: fs.stat does not take AbortSignal
        return await runGit(["fetch", "origin"], { cwd }); // BUG: dropped signal!
      }\n`,
    );

    const res = analyzeAbortDrops({ rootDir: dir });
    assert.equal(
      res.findings.length,
      1,
      `expected exactly 1 drop, got ${JSON.stringify(res.findings)}`,
    );
    assert.equal(res.findings[0].sink, "runGit");
    assert.equal(res.findings[0].category, "subprocess");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
