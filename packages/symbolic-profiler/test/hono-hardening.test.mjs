import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { profileTarget, scanDirectory } from "../src/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("profileTarget settles cleanly when a target returns a Promise backed by sandbox setTimeout", async () => {
  const dir = makeTempDir("perf-lab-hono-sleep-");
  try {
    const file = path.join(dir, "stream.ts");
    fs.writeFileSync(
      file,
      [
        "export class StreamingApi {",
        "  sleep(ms: number): Promise<void> {",
        "    return new Promise((res) => setTimeout(res, ms));",
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );

    const fastRes = await profileTarget({
      file,
      exportName: "StreamingApi.sleep",
      fastSweep: true,
      reuseFileBundle: true,
    });
    assert.ok(fastRes && typeof fastRes === "object");

    const fullRes = await profileTarget({
      file,
      exportName: "StreamingApi.sleep",
      fastSweep: false,
      reuseFileBundle: true,
    });
    assert.ok(fullRes && typeof fullRes === "object");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scanDirectory settles cleanly on targets returning never-resolving Promises", async () => {
  const dir = makeTempDir("perf-lab-hono-unsettled-");
  try {
    fs.writeFileSync(
      path.join(dir, "hang.ts"),
      [
        "export function waitForever(): Promise<never> {",
        "  return new Promise(() => {});",
        "}",
      ].join("\n"),
      "utf8",
    );

    const res = await scanDirectory({ dir, maxTargets: 5 });
    assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary.failures));
    assert.equal(res.targetsProfiled, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
