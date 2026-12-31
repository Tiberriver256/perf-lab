import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { profileTarget, scanDirectory } from "../src/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("scanDirectory profiles modules with __DEV__/__OBSERVE__/__TEST__ flags and retries observe-only modules", async () => {
  const dir = makeTempDir("perf-lab-solid-flags-");
  try {
    fs.writeFileSync(
      path.join(dir, "core.ts"),
      [
        "declare const __DEV__: boolean;",
        "declare const __OBSERVE__: boolean;",
        "declare const __TEST__: boolean;",
        "export const DEV = __DEV__ ? { guideUrl: (c: string) => `https://docs/${c}` } : undefined;",
        "export const OBSERVE = __OBSERVE__ ? { records: { subscribe: () => {} } } : undefined;",
        "export function checkFlags(n: number): number {",
        "  if (__DEV__ || __OBSERVE__ || __TEST__) return n + 1;",
        "  return n;",
        "}",
      ].join("\n"),
      "utf8",
    );

    fs.writeFileSync(
      path.join(dir, "observe-only.ts"),
      [
        "import { DEV, OBSERVE } from './core';",
        "const records = (OBSERVE as any).records;",
        "const guide = (DEV as any).guideUrl('TEST');",
        "export function readObserveSummary(items: string[]): number {",
        "  return items.length + (records && guide ? 1 : 0);",
        "}",
      ].join("\n"),
      "utf8",
    );

    const res = await scanDirectory({ dir, maxTargets: 10 });
    assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary.failures));
    assert.equal(res.targetsProfiled, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("profileTarget survives target functions that attach throwing getters to mutated input objects", async () => {
  const dir = makeTempDir("perf-lab-solid-getter-");
  try {
    const file = path.join(dir, "dynamic-prop.ts");
    fs.writeFileSync(
      file,
      [
        "export function dynamicProperty(props: Record<string, any>, key: string): Record<string, any> {",
        "  const src = props[key];",
        "  Object.defineProperty(props, key, {",
        "    get() {",
        "      return src();",
        "    },",
        "    enumerable: true,",
        "    configurable: true,",
        "  });",
        "  return props;",
        "}",
      ].join("\n"),
      "utf8",
    );

    const res = await profileTarget({
      file,
      exportName: "dynamicProperty",
      fastSweep: true,
      reuseFileBundle: true,
    });
    assert.ok(res && typeof res === "object");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("profileTarget survives target functions that return Proxies whose .then trap throws", async () => {
  const dir = makeTempDir("perf-lab-solid-proxy-");
  try {
    const file = path.join(dir, "store-proxy.ts");
    fs.writeFileSync(
      file,
      [
        "export function wrapStore(value: unknown): unknown {",
        "  return new Proxy({}, {",
        "    get(_target, prop) {",
        "      if (prop === 'then') throw new TypeError('fn is not a function');",
        "      return value;",
        "    },",
        "  });",
        "}",
        "export function wrapStoreStringThrow(value: unknown): unknown {",
        "  return new Proxy({}, {",
        "    get(_target, prop) {",
        "      if (prop === 'then') throw 'sample';",
        "      return value;",
        "    },",
        "  });",
        "}",
      ].join("\n"),
      "utf8",
    );

    const res = await scanDirectory({ dir, maxTargets: 10 });
    assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary.failures));
    assert.equal(res.targetsProfiled, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
