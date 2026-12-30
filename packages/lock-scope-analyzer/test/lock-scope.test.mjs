import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeLockScopes } from "../src/index.mjs";

test("flags network/sync-fs inside locks & SQLite tx, ignores process singleton locks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-scope-"));
  try {
    fs.writeFileSync(
      path.join(dir, "service.ts"),
      `export async function updatePlugin(db: any, p: string) {
        await withPluginLock("global", async () => {
          await fetch("https://registry.npmjs.org/pkg");
        });
        db.transaction(() => {
          fs.renameSync(p + ".tmp", p);
        });
        await acquireDaemonLock(async () => {
          await fetch("http://localhost:8080/health");
        });
      }\n`,
    );

    const res = analyzeLockScopes({ rootDir: dir });
    assert.equal(
      res.findings.length,
      2,
      `expected 2 findings (excluding singleton lock), got ${res.findings.length}`,
    );
    assert.ok(res.findings.some((f) => f.crossings.some((c) => c.kind === "sync-fs-in-sqlite-tx")));
    assert.ok(res.findings.some((f) => f.crossings.some((c) => c.kind === "network-rpc")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
