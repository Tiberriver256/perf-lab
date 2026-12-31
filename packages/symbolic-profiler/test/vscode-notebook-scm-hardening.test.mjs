import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { scanDirectory } from "../src/index.mjs";

function makeTempProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-vscode-w2-hardening-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

describe("vscode-notebook-scm-hardening: customElements global and eager-import retry", () => {
  it("provides a browser customElements stub when a module defines custom elements at top level", async () => {
    const root = makeTempProject({
      "package.json": JSON.stringify({ name: "fixture-custom-elements", type: "module" }),
      "src/dom-helper.ts": `
        class CustomBanner extends HTMLElement {}
        if (!customElements.get("perf-lab-banner")) {
          customElements.define("perf-lab-banner", CustomBanner);
        }
        export function hasBanner(): boolean {
          return Boolean(customElements.get("perf-lab-banner"));
        }
      `,
      "src/widget.ts": `
        import { hasBanner } from "./dom-helper.js";
        export function countBannerMatches(items: string[]): number {
          const active = hasBanner();
          let count = 0;
          for (let i = 0; i < items.length; i++) {
            if (active && items[i].length > 0) count++;
          }
          return count;
        }
      `,
    });

    try {
      const res = await scanDirectory({
        dir: path.join(root, "src"),
        repoRoot: root,
        include: ["widget.ts"],
        concurrency: 1,
        fastSweep: true,
      });
      assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary?.failures));
      assert.equal(res.targetsProfiled, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("retries module evaluation with eager imports when lazy CommonJS breaks import side-effect order (direct and transitive)", async () => {
    const root = makeTempProject({
      "package.json": JSON.stringify({ name: "fixture-eager-import-retry", type: "module" }),
      "src/registry.ts": `
        const table: Record<string, number> = Object.create(null);
        export function registerIcon(id: string, ref: number | string): { id: string } {
          if (typeof ref === "string") {
            const val = table[ref];
            if (val === undefined) {
              throw new Error(id + " references an unknown icon: " + ref);
            }
            ref = val;
          }
          table[id] = ref;
          return { id };
        }
      `,
      "src/baseIcons.ts": `
        import { registerIcon } from "./registry.js";
        export const baseIcons = {
          error: registerIcon("error", 0xea87),
        };
      `,
      "src/icons.ts": `
        import { registerIcon } from "./registry.js";
        import { baseIcons } from "./baseIcons.js";
        export const derivedIcons = {
          dialogError: registerIcon("dialog-error", "error"),
        };
        export const Icons = { ...baseIcons, ...derivedIcons };
      `,
      "src/directConsumer.ts": `
        import { Icons } from "./icons.js";
        export function matchIconIds(items: string[]): number {
          let hits = 0;
          for (let i = 0; i < items.length; i++) {
            if (items[i] === Icons.dialogError.id) hits++;
          }
          return hits;
        }
      `,
      "src/middle.ts": `
        import { Icons } from "./icons.js";
        export function getDialogIconId(): string {
          return Icons.dialogError.id;
        }
      `,
      "src/transitiveConsumer.ts": `
        import { getDialogIconId } from "./middle.js";
        export function countDialogIcons(items: string[]): number {
          const target = getDialogIconId();
          let hits = 0;
          for (let i = 0; i < items.length; i++) {
            if (items[i] === target) hits++;
          }
          return hits;
        }
      `,
    });

    try {
      const res = await scanDirectory({
        dir: path.join(root, "src"),
        repoRoot: root,
        include: ["directConsumer.ts", "transitiveConsumer.ts"],
        concurrency: 1,
        fastSweep: true,
      });
      assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary?.failures));
      assert.equal(res.targetsProfiled, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
