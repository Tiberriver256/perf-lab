import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeRenderAmplifiers } from "../src/index.mjs";

test("detects sessionStorage in JSX .map(), O(N*M) .find(), and memo defeat while skipping custom-comparator memo & useMemo", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "render-amp-"));
  try {
    fs.writeFileSync(
      path.join(dir, "list.tsx"),
      `import React, { memo, useMemo } from "react";
      const Row = memo(function Row({ onClick }: any) { return <button onClick={onClick} />; });
      const CustomRow = memo(function CustomRow({ opts }: any) { return <div />; }, (a, b) => a.opts.id === b.opts.id);
      export function StoryList({ items, details }: any) {
        const cached = useMemo(() => new RegExp("a"), []); // OK: inside useMemo
        return (
          <div>
            {items.map((s: any) => {
              const draft = sessionStorage.getItem(s.slug); // BUG: map-sync-storage
              const d = details.find((x: any) => x.id === s.id); // BUG: map-n2-scan
              return <Row key={s.id} onClick={() => console.log(draft, d, cached)} />; // BUG: memo-defeat-unstable-prop
            })}
            <CustomRow opts={{ id: 1 }} /> {/* OK: custom comparator */}
          </div>
        );
      }\n`,
    );

    const res = analyzeRenderAmplifiers({ rootDir: dir, reactCompiler: false });
    assert.deepEqual(res.findings.map((f) => f.kind).toSorted(), [
      "map-n2-scan",
      "map-sync-storage",
      "memo-defeat-unstable-prop",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
