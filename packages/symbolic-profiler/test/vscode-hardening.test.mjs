import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { countBodyRegexMatches } from "../src/constraint-solver.mjs";
import { scanDirectory } from "../src/index.mjs";
import { isBatch, isMultiArg, makeBatch, makeMultiArg } from "../src/shape-synthesizer.mjs";

function makeTempProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-vscode-hardening-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

describe("vscode-hardening: eager ESM side-effect fallback and DOM event/customElements globals", () => {
  it("retries with eager ESM import order when SWC lazy requires break registry side effects", async () => {
    const root = makeTempProject({
      "package.json": JSON.stringify({ name: "fixture-esm-order", type: "module" }),
      "src/registryUtil.ts": `
        const entries: Record<string, number> = Object.create(null);
        export function register(id: string, value: number | string) {
          if (typeof value === "string") {
            const resolved = entries[value];
            if (resolved === undefined) {
              throw new Error(\`\${id} references an unknown entry: \${value}\`);
            }
            value = resolved;
          }
          entries[id] = value;
          return { id, value };
        }
      `,
      "src/baseLibrary.ts": `
        import { register } from "./registryUtil.js";
        export const baseLibrary = {
          error: register("error", 0xea87),
        };
      `,
      "src/derivedIcons.ts": `
        import { register } from "./registryUtil.js";
        import { baseLibrary } from "./baseLibrary.js";
        export const derived = {
          dialogError: register("dialog-error", "error"),
        };
        export const AllIcons = { ...baseLibrary, ...derived };
      `,
      "src/consumer.ts": `
        import { AllIcons } from "./derivedIcons.js";
        export function countIcons(items: string[]) {
          let total = AllIcons.dialogError.value > 0 ? 1 : 0;
          for (let i = 0; i < items.length; i++) {
            total += items[i].length;
          }
          return total;
        }
      `,
    });

    try {
      const res = await scanDirectory({
        dir: path.join(root, "src"),
        repoRoot: root,
        include: ["consumer.ts"],
        concurrency: 1,
        fastSweep: true,
      });
      assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary?.failures));
      assert.equal(res.targetsProfiled, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("retries with eager ESM import order inside vm.Context when entry uses I/O builtins", async () => {
    const root = makeTempProject({
      "package.json": JSON.stringify({ name: "fixture-esm-order-vm-ctx", type: "module" }),
      "src/registryUtil.ts": `
        const entries: Record<string, number> = Object.create(null);
        export function register(id: string, value: number | string) {
          if (typeof value === "string") {
            const resolved = entries[value];
            if (resolved === undefined) {
              throw new Error(\`\${id} references an unknown entry: \${value}\`);
            }
            value = resolved;
          }
          entries[id] = value;
          return { id, value };
        }
      `,
      "src/baseLibrary.ts": `
        import { register } from "./registryUtil.js";
        export const baseLibrary = {
          error: register("error", 0xea87),
        };
      `,
      "src/derivedIcons.ts": `
        import { register } from "./registryUtil.js";
        import { baseLibrary } from "./baseLibrary.js";
        export const derived = {
          dialogError: register("dialog-error", "error"),
        };
        export const AllIcons = { ...baseLibrary, ...derived };
      `,
      "src/ioConsumer.ts": `
        import { AllIcons } from "./derivedIcons.js";
        export async function fetchIconCount(items: string[]) {
          let total = AllIcons.dialogError.value > 0 ? 1 : 0;
          if (items.length === 0) {
            await fetch("https://example.invalid/icons");
          }
          for (let i = 0; i < items.length; i++) {
            total += items[i].length;
          }
          return total;
        }
      `,
    });

    try {
      const res = await scanDirectory({
        dir: path.join(root, "src"),
        repoRoot: root,
        include: ["ioConsumer.ts"],
        concurrency: 1,
        fastSweep: true,
      });
      assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary?.failures));
      assert.equal(res.targetsProfiled, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("provides MouseEvent and customElements globals for browser-oriented TypeScript modules", async () => {
    const root = makeTempProject({
      "package.json": JSON.stringify({ name: "fixture-dom-globals", type: "module" }),
      "src/domWidget.ts": `
        const hasMouseCtor = typeof MouseEvent === "function";
        const defaultEvt = new MouseEvent("click", { button: 0 });
        if (!customElements.get("x-test-widget")) {
          customElements.define("x-test-widget", class extends HTMLElement {});
        }
        export function processClicks(events: Array<{ button: number }>) {
          let count = hasMouseCtor && defaultEvt.type === "click" ? 0 : -1;
          for (let i = 0; i < events.length; i++) {
            if (events[i].button === 0) count++;
          }
          return count;
        }
      `,
    });

    try {
      const res = await scanDirectory({
        dir: path.join(root, "src"),
        repoRoot: root,
        concurrency: 1,
        fastSweep: true,
      });
      assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary?.failures));
      assert.equal(res.targetsProfiled, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not misclassify catch-all Proxy values as multi-arg or batch envelopes", () => {
    const catchAllProxy = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === "toString") return () => "proxy";
          return () => {};
        },
      },
    );
    assert.equal(isMultiArg(catchAllProxy), false);
    assert.equal(isBatch(catchAllProxy), false);
    assert.equal(isMultiArg(makeMultiArg(["a", "b"])), true);
    assert.equal(isBatch(makeBatch([1, 2])), true);
    assert.equal(
      countBodyRegexMatches(makeMultiArg([catchAllProxy, "hello"]), [{ regex: "/hello/" }]),
      1,
    );
  });
});
