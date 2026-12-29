import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeRepo } from "../src/index.mjs";

test("detects multi-hop SQLite N+1 and await-in-loop subprocess paths", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ast-path-profiler-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src/db.ts"),
      `export function getProjectHost(db: any, id: string) {
        return db.prepare("SELECT * FROM hosts WHERE id = ?").get(id);
      }\n`,
    );
    fs.writeFileSync(
      path.join(dir, "src/service.ts"),
      `import { getProjectHost } from "./db.js";
      import { execFile } from "node:child_process";
      export async function loadAll(db: any, ids: string[]) {
        const out = [];
        for (const id of ids) {
          out.push(getProjectHost(db, id));
          await execFile("git", ["status"]);
        }
        return out;
      }\n`,
    );

    const res = analyzeRepo({ rootDir: dir, include: ["src"] });
    assert.equal(res.stats.filesParsed, 2);

    const nPlusOne = res.paths.find((p) => p.category === "SQLITE" && p.hopCount === 1);
    assert.ok(nPlusOne, "expected 1-hop SQLite N+1 path");
    assert.equal(nPlusOne.confidence, "exact");

    const subproc = res.paths.find((p) => p.category === "IO_SUBPROCESS" && p.isAwaitInLoop);
    assert.ok(subproc, "expected await-in-loop subprocess path");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
