import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { scanDirectory } from "../src/index.mjs";

function makeTempProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-prettier-hardening-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

describe("prettier-hardening: uninstalled transitive init fallback and parent-walk termination", () => {
  it("falls back to a stub when a transitive dependency throws after importing an uninstalled package", async () => {
    const root = makeTempProject({
      "package.json": JSON.stringify({ name: "fixture-no-deps", type: "module" }),
      "src/visitor-keys.evaluate.js": `
        import { VISITOR_KEYS } from "@uninstalled-fake-pkg/visitor-keys";
        const keys = { ...VISITOR_KEYS };
        if (!Object.hasOwn(keys, "Import")) {
          throw new Error('Node type "Import" does not exists in visitor keys.');
        }
        export default keys;
      `,
      "src/get-visitor-keys.js": `
        import visitorKeys from "./visitor-keys.evaluate.js";
        export default function getVisitorKeys(node) {
          return visitorKeys[node?.type] ?? [];
        }
      `,
      "src/print-node.js": `
        import getVisitorKeys from "./get-visitor-keys.js";
        export function printNode(node, items) {
          const keys = getVisitorKeys(node);
          let count = keys.length || 0;
          for (let i = 0; i < items.length; i++) {
            count += items[i] ? 1 : 0;
          }
          return count;
        }
      `,
    });

    try {
      const res = await scanDirectory({
        dir: path.join(root, "src"),
        repoRoot: root,
        include: ["print-node.js"],
        concurrency: 1,
        fastSweep: true,
      });
      assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary?.failures));
      assert.equal(res.targetsProfiled, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("terminates indexed getParentNode() do-while ancestor walks instead of hanging", async () => {
    const root = makeTempProject({
      "package.json": JSON.stringify({ name: "fixture-parent-walk", type: "module" }),
      "src/ternary.js": `
        export function printTernary(path, options) {
          const { node } = path;
          let currentParent;
          let previousParent;
          let i = 0;
          do {
            previousParent = currentParent || node;
            currentParent = path.getParentNode(i);
            i++;
          } while (
            currentParent &&
            currentParent.type === node.type &&
            currentParent.test !== previousParent
          );
          return (options?.tabWidth ?? 2) + i;
        }
      `,
    });

    try {
      const t0 = Date.now();
      const res = await scanDirectory({
        dir: path.join(root, "src"),
        repoRoot: root,
        concurrency: 1,
        fastSweep: true,
      });
      const elapsed = Date.now() - t0;
      assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary?.failures));
      assert.equal(res.targetsProfiled, 1);
      assert.ok(elapsed < 10_000, `Expected fast completion, took ${elapsed}ms`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
