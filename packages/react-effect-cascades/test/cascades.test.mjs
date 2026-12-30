import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeEffectCascades } from "../src/index.mjs";

test("detects unstable effect dep & sync effect cascade while ignoring guarded conditional setState & layout-measure rAF", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "effect-cascades-"));
  try {
    fs.writeFileSync(
      path.join(dir, "comp.tsx"),
      `import { useEffect, useLayoutEffect, useState } from "react";
      export function BadFeed({ searchParams, items }: any) {
        const [filter, setFilter] = useState("");
        const active = items.filter((x: any) => x.ok);
        useEffect(() => { console.log(active.length); }, [active]); // BUG: unstable-effect-dep
        useEffect(() => { setFilter(searchParams.get("q") ?? ""); }, [searchParams]); // BUG: cascades into next effect
        useEffect(() => { fetch("/api?q=" + filter); }, [filter]);
        useEffect(() => { if (items.length === 0) return; setFilter("reset"); }, [items]); // OK: guarded by early return
        useLayoutEffect(() => { const r = el.getBoundingClientRect(); requestAnimationFrame(() => setFilter(String(r.top))); }, []); // OK
        return null;
      }\n`,
    );

    const res = analyzeEffectCascades({ rootDir: dir });
    assert.deepEqual(res.findings.map((f) => f.kind).toSorted(), [
      "effect-cascade",
      "unstable-effect-dep",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
