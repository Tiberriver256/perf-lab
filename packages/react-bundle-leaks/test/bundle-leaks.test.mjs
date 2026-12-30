import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeBundleLeaks } from "../src/index.mjs";

test("detects broken lazy boundary while ignoring pure-type .ts imports", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-leaks-"));
  try {
    fs.writeFileSync(
      path.join(dir, "types.ts"),
      `export interface HugeType { a: string; }\n`.repeat(500),
    );
    fs.writeFileSync(
      path.join(dir, "modal.ts"),
      `export function openModal() { return "modal"; }\n`,
    );
    fs.writeFileSync(
      path.join(dir, "helper.ts"),
      `import { openModal } from "./modal"; export const x = openModal();\n`,
    );
    fs.writeFileSync(
      path.join(dir, "main.ts"),
      `import type { HugeType } from "./types";
      import { x } from "./helper";
      export const loadModal = () => import("./modal");
      export const v: HugeType = { a: x };\n`,
    );

    const res = analyzeBundleLeaks({ rootDir: dir, entry: "main.ts" });
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].kind, "broken-lazy-boundary");
    assert.equal(res.findings[0].file, "modal.ts");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
