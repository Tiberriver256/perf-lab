import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeReactBlastRadius } from "../src/index.mjs";

test("detects mixed high-freq context, inline useSyncExternalStore subscribe, and whole-state useSelector while skipping useMemo-wrapped providers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blast-radius-"));
  try {
    fs.writeFileSync(
      path.join(dir, "ctx.tsx"),
      `import { createContext, useContext, useMemo, useSyncExternalStore } from "react";
      export const ScrollCtx = createContext<any>(null);
      export function ScrollProvider({ children, isAtBottom, getScrollElement, scrollToBottom }: any) {
        const value = useMemo(() => ({ isAtBottom, getScrollElement, scrollToBottom }), [isAtBottom]);
        return <ScrollCtx.Provider value={value}>{children}</ScrollCtx.Provider>;
      }
      export function useBadStore(store: any) {
        return useSyncExternalStore((cb) => store.sub(cb), () => store.get());
      }
      export function BadSignIn({ actor }: any) {
        const snap = useSelector(actor, (s: any) => s);
        return <div>{snap.value}</div>;
      }\n`,
    );
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(
        path.join(dir, `consumer${i}.tsx`),
        `import { useContext } from "react"; import { ScrollCtx } from "./ctx"; export function C${i}() { return useContext(ScrollCtx); }\n`,
      );
    }

    const res = analyzeReactBlastRadius({ rootDir: dir, minFanout: 3, reactCompiler: false });
    const kinds = res.findings.map((f) => f.kind).toSorted();
    assert.deepEqual(kinds, [
      "mixed-high-freq-and-actions-context",
      "unstable-sync-external-store-subscribe",
      "whole-state-selector",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
