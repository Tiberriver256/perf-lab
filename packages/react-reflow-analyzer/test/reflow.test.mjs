import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeReactReflows } from "../src/index.mjs";

test("detects forced sync reflow & global passive:false wheel while skipping void offsetWidth & PASSIVE consts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reflow-"));
  try {
    fs.writeFileSync(
      path.join(dir, "drag.ts"),
      `const PASSIVE_OPTS = { passive: true };
      export function handleMove(el: any, box: any) {
        el.style.left = "10px";
        const r = box.getBoundingClientRect(); // BUG: forced-sync-reflow
        void el.offsetWidth; // OK: intentional animation restart
        window.addEventListener("wheel", () => {}, PASSIVE_OPTS); // OK
        document.addEventListener("wheel", () => {}, { passive: false }); // BUG
        return r;
      }\n`,
    );
    fs.writeFileSync(
      path.join(dir, "bar.css"),
      `.fill { transition: width 0.2s linear; }\n.instant { transition: width 0ms; }\n`,
    );

    const res = analyzeReactReflows({ rootDir: dir });
    assert.deepEqual(res.findings.map((f) => f.kind).toSorted(), [
      "css-layout-transition",
      "forced-sync-reflow",
      "global-non-passive-listener",
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
