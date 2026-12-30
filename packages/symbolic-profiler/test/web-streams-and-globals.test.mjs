import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { profileTarget } from "../src/index.mjs";
import { createWorkspaceModuleLoader } from "../src/slice-bundler.mjs";

test("profileTarget synthesizes native AbortSignal accepted by Web Fetch Request", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-abortsignal-"));
  try {
    const entry = path.join(tmpRoot, "adapter.ts");
    fs.writeFileSync(
      entry,
      `
      export function buildFetchRequest(url: string, signal: AbortSignal) {
        const req = new Request(url.startsWith("http") ? url : "https://example.com/" + url, { signal });
        return req.url.length;
      }
      `,
    );
    const res = await profileTarget({
      file: entry,
      exportName: "buildFetchRequest",
      repoRoot: tmpRoot,
      smallNs: [4, 8, 16],
      largeN: 64,
      fastSweep: true,
    });
    assert.ok(
      res && res.scaling,
      "should profile target using native AbortSignal without throwing",
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("profileTarget scales ReadableStream chunks cleanly without locking across repeated calls", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-stream-"));
  try {
    const entry = path.join(tmpRoot, "stream-buffer.ts");
    fs.writeFileSync(
      entry,
      `
      export async function bufferBody(body: ReadableStream<Uint8Array>): Promise<number> {
        const reader = body.getReader();
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
        }
        return total;
      }
      `,
    );
    const res = await profileTarget({
      file: entry,
      exportName: "bufferBody",
      repoRoot: tmpRoot,
      smallNs: [4, 8, 16],
      largeN: 64,
      fastSweep: true,
    });
    assert.ok(
      res && res.scaling,
      "should profile ReadableStream consumer without locked-stream error",
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("createWorkspaceModuleLoader provides require.resolve and consistent browser globals", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-globals-"));
  try {
    const helper = path.join(tmpRoot, "helper.ts");
    fs.writeFileSync(helper, `export const VALUE = 7;\n`);
    const clientDir = path.join(tmpRoot, "client");
    fs.mkdirSync(clientDir, { recursive: true });
    const entry = path.join(clientDir, "widget.ts");
    fs.writeFileSync(
      entry,
      `
      export function inspectEnv() {
        const resolved = require.resolve("../helper");
        const el = typeof window !== "undefined" ? document.createElement("div") : null;
        const hasSelf = typeof self !== "undefined";
        const obs = new MutationObserver(() => {});
        obs.disconnect();
        return { resolved, hasEl: Boolean(el), hasSelf };
      }
      `,
    );
    const loader = createWorkspaceModuleLoader({ repoRoot: tmpRoot });
    const loaded = loader.loadInstrumented(entry);
    const out = loaded.exports.inspectEnv();
    assert.equal(out.resolved, helper);
    assert.equal(out.hasEl, true);
    assert.equal(out.hasSelf, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
