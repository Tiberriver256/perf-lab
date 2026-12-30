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

test("createWorkspaceModuleLoader supports require.extensions, .d.ts-only relative imports, and window.WebSocket", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-dts-ws-"));
  try {
    fs.writeFileSync(path.join(tmpRoot, "ambient-polyfill.d.ts"), `export {};\n`);
    const clientDir = path.join(tmpRoot, "client");
    fs.mkdirSync(clientDir, { recursive: true });
    const entry = path.join(clientDir, "boot.ts");
    fs.writeFileSync(
      entry,
      `
      import "../ambient-polyfill";
      export function checkRuntime() {
        const hasExt = typeof require.extensions?.[".js"] === "function";
        const hasWs = typeof window !== "undefined" && typeof window.WebSocket === "function";
        return { hasExt, hasWs };
      }
      `,
    );
    const loader = createWorkspaceModuleLoader({ repoRoot: tmpRoot });
    const loaded = loader.loadInstrumented(entry);
    const out = loaded.exports.checkRuntime();
    assert.equal(out.hasExt, true);
    assert.equal(out.hasWs, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("profileTarget handles Promise<T>, recursive tuple trees, in-operator, explicit this param, branded strings, and fs.readlink", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-synth-hardening-"));
  try {
    const entry = path.join(tmpRoot, "targets.ts");
    fs.writeFileSync(
      entry,
      `
      import fsp from "node:fs/promises";

      type Tree = [segment: string, children: Array<[string, Tree]>, meta: { ok: boolean }];
      type BrandedKey = string & { __brand: "BrandedKey" };

      export async function walkTree(tree: Tree): Promise<number> {
        let count = tree[2].ok ? 1 : 0;
        for (const [, child] of tree[1]) {
          count += await walkTree(child);
        }
        return count;
      }

      export async function drainPromises(entries: Array<[string, Promise<{ v: number }>]>): Promise<number> {
        let sum = 0;
        for (const [, p] of entries) {
          const item = await p;
          sum += item.v;
        }
        return sum;
      }

      export function hoistProp(mod: any, name: string) {
        if (name in mod) return mod[name];
        return null;
      }

      export function loaderWithThis(this: { async(): () => void; getOptions(): Record<string, unknown> }, src: string) {
        const cb = this.async();
        const opts = this.getOptions();
        cb();
        return src.length + Object.keys(opts).length;
      }

      export function checkBranded(key: BrandedKey): boolean {
        return key.endsWith(".js");
      }

      export async function inspectLink(p: string): Promise<string> {
        return await fsp.readlink(p);
      }
      `,
    );

    for (const exportName of [
      "walkTree",
      "drainPromises",
      "hoistProp",
      "loaderWithThis",
      "checkBranded",
      "inspectLink",
    ]) {
      const res = await profileTarget({
        file: entry,
        exportName,
        repoRoot: tmpRoot,
        smallNs: [4, 8, 16],
        largeN: 64,
        fastSweep: true,
      });
      assert.ok(res && res.scaling, `expected ${exportName} to profile cleanly`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
