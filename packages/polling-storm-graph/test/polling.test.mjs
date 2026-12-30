import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzePollingStorms } from "../src/index.mjs";

test("flags unbounded setInterval & static refetchInterval, skips visibility-guarded & heartbeat timers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "polling-storm-"));
  try {
    fs.writeFileSync(
      path.join(dir, "poller.ts"),
      `export function startPollers(router: any, ws: any) {
        setInterval(() => router.invalidate(), 3000); // BUG
        setInterval(() => { if (document.visibilityState === "hidden") return; router.invalidate(); }, 3000); // OK
        setInterval(() => ws.ping(), 5000); // OK: heartbeat
        return { refetchInterval: 5000 }; // BUG: static refetchInterval
      }\n`,
    );

    const res = analyzePollingStorms({ rootDir: dir });
    assert.equal(
      res.findings.length,
      2,
      `expected 2 findings, got ${JSON.stringify(res.findings)}`,
    );
    assert.deepEqual(res.findings.map((f) => f.kind).toSorted(), [
      "static-refetchInterval",
      "unbounded-setInterval",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
