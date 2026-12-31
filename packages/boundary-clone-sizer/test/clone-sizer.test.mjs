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

test("names ClassName.constructor, downgrades constructor structuredClone and non-loop JSON roundtrip, and skips toJSON normalization", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clone-sizer-fp-"));
  try {
    fs.writeFileSync(
      path.join(dir, "setup.ts"),
      `export class ToolRegistry {
        defs: unknown[] = [];
        constructor(tools: Array<{ inputSchema: unknown }>) {
          for (const tool of tools) {
            this.defs.push(structuredClone(tool.inputSchema));
          }
        }
      }
      export function normalizeSchema(schema: unknown) {
        // A custom toJSON must not silently remove the constraint.
        const json = JSON.stringify(schema);
        return JSON.parse(json);
      }
      export function hotLoopRoundtrip(items: unknown[]) {
        return items.map((x) => JSON.parse(JSON.stringify(x)));
      }\n`,
    );

    const res = analyzeBoundaryClones({ rootDir: dir });
    const ctorFinding = res.findings.find((f) => f.kind === "hot-structured-clone");
    assert.ok(ctorFinding, "expected constructor structuredClone finding");
    assert.equal(ctorFinding.fn, "ToolRegistry.constructor");
    assert.ok(ctorFinding.score < 65, `expected low score (< 65), got ${ctorFinding.score}`);

    const jsonFindings = res.findings.filter((f) => f.kind === "double-json-roundtrip");
    assert.equal(jsonFindings.length, 1, "should skip toJSON-commented non-loop roundtrip");
    assert.equal(jsonFindings[0].fn, "hotLoopRoundtrip");
    assert.ok(jsonFindings[0].score >= 82, "loop double-json-roundtrip should remain high");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
