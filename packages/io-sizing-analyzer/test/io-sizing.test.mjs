import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeIoSizing } from "../src/index.mjs";

test("detects quadratic Buffer.concat, unbounded response.text().slice(), and unbatched sqlite writes while skipping tx helpers & /proc reads", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "io-sizing-"));
  try {
    fs.writeFileSync(
      path.join(dir, "wire.ts"),
      `export function attach(socket: any) {
        let buf = Buffer.alloc(0);
        socket.on("data", (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]); // BUG: quadratic
        });
      }
      export async function checkOauth(url: string) {
        const response = await fetch(url);
        const text = await response.text();
        return text.slice(0, 512); // BUG: unbounded read-then-slice
      }
      export function readProcStat(pid: number) {
        return fs.readFileSync("/proc/" + pid + "/stat", "utf8").slice(0, 64); // OK: /proc
      }
      export function insertInTx(tx: any, rows: string[]) {
        for (const r of rows) tx.prepare("INSERT INTO t VALUES (?)").run(r); // OK: takes tx
      }
      export function insertAutocommit(db: any, rows: string[]) {
        for (const r of rows) db.prepare("INSERT INTO t VALUES (?)").run(r); // BUG: unbatched
      }\n`,
    );

    const res = analyzeIoSizing({ rootDir: dir });
    const kinds = res.findings.map((f) => f.kind).toSorted();
    assert.deepEqual(kinds, [
      "quadratic-buffer-concat",
      "unbatched-sqlite-write-loop",
      "unbounded-read-then-slice",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
