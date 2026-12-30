import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createIoBoundary,
  createReactHookDispatcher,
  createReactHookMock,
  profileTarget,
} from "../src/index.mjs";

test("profileTarget auto-profiles React Hooks with full mount + effect + re-render lifecycle and catches O(N^2) useMemo", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-hook-test-"));
  try {
    const file = path.join(dir, "useTagPairs.ts");
    fs.writeFileSync(
      file,
      `import { useMemo, useState, useEffect } from "react";

export function useTagPairs(items: Array<{ id: string; tag: string }>) {
  const [selected, setSelected] = useState<string | null>(null);
  const pairCount = useMemo(() => {
    let pairs = 0;
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        if (items[i].tag === items[j].tag) pairs++;
      }
    }
    return pairs;
  }, [items]);

  useEffect(() => {
    // passive effect without setState cascade
    return () => {};
  }, [items]);

  return { pairCount, selected, setSelected };
}
`,
    );

    const res = await profileTarget({
      file,
      exportName: "useTagPairs",
      smallNs: [8, 16, 32],
      largeN: 200,
      maxSteps: 15,
      calibrationDurationMs: 30,
    });

    assert.ok(
      res.scaling.globalAlpha >= 1.5,
      `Expected O(N^2) alpha >= 1.5, got ${res.scaling.globalAlpha}`,
    );
    assert.ok(res.hookDiagnostics, "expected hookDiagnostics on React hook target");
    assert.equal(res.hookDiagnostics.renders, 2, "expected mount + 1 re-render");
    assert.equal(
      res.hookDiagnostics.memoHits,
      1,
      "expected stable [items] dep to hit useMemo cache on re-render",
    );
    assert.equal(res.hookDiagnostics.effectCascades, 0);
    assert.equal(res.hookDiagnostics.cleanupsRun, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("profileTarget detects React Hook useEffect -> setState cascades and unstable useSyncExternalStore snapshots", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-hook-cascade-"));
  try {
    const file = path.join(dir, "useBadHooks.ts");
    fs.writeFileSync(
      file,
      `import { useEffect, useState, useSyncExternalStore } from "react";

export function useInfiniteCascade(items: string[]) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    setCount((c) => c + 1);
  });
  return { count, len: items.length };
}

const listeners = new Set<() => void>();
export function useUnstableStore(items: string[]) {
  const snap = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => ({ count: items.length }),
  );
  return snap;
}
`,
    );

    const cascadeRes = await profileTarget({
      file,
      exportName: "useInfiniteCascade",
      smallNs: [4, 8, 16],
      largeN: 100,
      maxSteps: 10,
      calibrationDurationMs: 20,
    });
    assert.equal(cascadeRes.hookDiagnostics.cascadeCapped, true);
    assert.ok(cascadeRes.hookDiagnostics.effectCascades >= 8);

    const storeRes = await profileTarget({
      file,
      exportName: "useUnstableStore",
      smallNs: [4, 8, 16],
      largeN: 100,
      maxSteps: 10,
      calibrationDurationMs: 20,
    });
    assert.ok(storeRes.hookDiagnostics.unstableSnapshots >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("io-boundary proxies support Symbol.toPrimitive, fs.openSync, and R2/SDK body.cancel", async () => {
  const io = createIoBoundary();
  const client = io.createClientProxy("d1", { recursive: true });
  assert.equal(`${client}`, "");
  assert.equal(String(client.prepare("SELECT 1")), "");
  assert.equal(Number(client.subClient), 0);

  const fd = io.mocks["node:fs"].openSync("/tmp/test.bin", "r");
  assert.equal(typeof fd, "number");
  const buf = Buffer.alloc(16);
  assert.equal(io.mocks["node:fs"].readSync(fd, buf, 0, 16), 16);
  io.mocks["node:fs"].closeSync(fd);

  const obj = await client.getObject("k1");
  assert.equal(typeof obj.body.cancel, "function");
  await obj.body.cancel();
});

test("profileTarget auto-profiles PascalCase TSX components and synthesizes QueryClient params", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-tsx-qc-"));
  try {
    const file = path.join(dir, "SummaryPanel.tsx");
    fs.writeFileSync(
      file,
      `import React, { useMemo, useState } from "react";
import type { QueryClient } from "@tanstack/react-query";

export function SummaryPanel(props: { items: Array<{ id: string; group: string }>; queryClient: QueryClient }) {
  const [open] = useState(true);
  const cached = props.queryClient.getQueriesData({ queryKey: ["items"] });
  const muts = props.queryClient.getMutationCache().findAll();
  const pairs = useMemo(() => {
    let n = 0;
    for (let i = 0; i < props.items.length; i++) {
      for (let j = i + 1; j < props.items.length; j++) {
        if (props.items[i].group === props.items[j].group) n++;
      }
    }
    return n + cached.length + muts.length;
  }, [props.items, cached.length, muts.length]);
  return open ? <div>{pairs}</div> : null;
}
`,
    );

    const res = await profileTarget({
      file,
      exportName: "SummaryPanel",
      fastSweep: true,
      smallNs: [6, 12, 24],
      largeN: 200,
      maxSteps: 15,
      calibrationDurationMs: 25,
    });

    assert.ok(
      res.scaling.globalAlpha >= 1.6,
      `Expected O(N^2) alpha >= 1.6, got ${res.scaling.globalAlpha}`,
    );
    assert.ok(res.hookDiagnostics, "expected hookDiagnostics for PascalCase TSX component");
    assert.equal(res.hookDiagnostics.renders, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createReactHookMock provides forwardRef, memo, createElement, Children, and createRef fallbacks", () => {
  const dispatcher = createReactHookDispatcher();
  const mock = createReactHookMock(dispatcher);

  assert.equal(typeof mock.forwardRef, "function");
  assert.equal(typeof mock.memo, "function");
  assert.equal(typeof mock.createElement, "function");
  assert.equal(typeof mock.cloneElement, "function");
  assert.equal(typeof mock.isValidElement, "function");
  assert.equal(typeof mock.createRef, "function");
  assert.equal(typeof mock.Children?.toArray, "function");
  assert.equal(mock.default, mock);

  const Forwarded = mock.forwardRef((props, ref) => ({ props, ref }));
  const Memoized = mock.memo(Forwarded);
  assert.equal(typeof Forwarded, "function");
  assert.equal(typeof Memoized, "function");

  const el = mock.createElement("div", { id: "a" }, "hello");
  assert.equal(mock.isValidElement(el), true);
  assert.deepEqual(mock.createRef(), { current: null });
});
