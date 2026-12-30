import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeBoundaryClones } from "../src/index.mjs";

test("detects double JSON roundtrip, un-transferred postMessage, and hot structuredClone while skipping small control postMessage", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clone-sizer-"));
  try {
    fs.writeFileSync(
      path.join(dir, "worker.ts"),
      `export function sendResult(worker: any, payload: any, chunkBuffer: Uint8Array) {
        const clean = JSON.parse(JSON.stringify(payload));
        worker.postMessage(chunkBuffer);
        worker.postMessage({ type: "ready" });
        worker.postMessage(chunkBuffer, [chunkBuffer.buffer]);
        return structuredClone(payload.state);
      }\n`,
    );

    const res = analyzeBoundaryClones({ rootDir: dir });
    const kinds = res.findings.map((f) => f.kind).toSorted();
    assert.deepEqual(kinds, [
      "double-json-roundtrip",
      "hot-structured-clone",
      "postMessage-without-transfer",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
