import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { scanDirectory } from "../src/index.mjs";
import { loadInstrumentedModule } from "../src/instrument.mjs";

function makeTempProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-vscode-w3-hardening-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

describe("vscode-search-debug-hardening: DOM UIEvent hierarchy in VM sandbox and host globals", () => {
  it("exposes UIEvent and standard DOM event subclasses in loadInstrumentedModule sandbox", () => {
    const mod = loadInstrumentedModule(
      `
      class AcceptSelectedEvent extends UIEvent {}
      class CustomMouseAction extends MouseEvent {}
      class CustomKeyboardAction extends KeyboardEvent {}
      export function classifyEvents(count) {
        let matched = 0;
        for (let i = 0; i < count; i++) {
          const ev = i % 2 === 0 ? new AcceptSelectedEvent("accept") : new CustomMouseAction("click");
          if (ev instanceof UIEvent && ev instanceof Event) matched++;
        }
        return matched + (new CustomKeyboardAction("keydown") instanceof UIEvent ? 1 : 0);
      }
      `,
      "browser/debugActionViewItems.ts",
    );
    assert.equal(mod.exports.classifyEvents(4), 5);
  });

  it("profiles browser modules that subclass UIEvent without ReferenceError", async () => {
    const root = makeTempProject({
      "package.json": JSON.stringify({ name: "fixture-ui-event", type: "module" }),
      "src/browser/events.ts": `
        export class AcceptSelectedEvent extends UIEvent {
          constructor(type: string) {
            super(type);
          }
        }
      `,
      "src/browser/actionItem.ts": `
        import { AcceptSelectedEvent } from "./events.js";
        export function countAccepted(items: string[]): number {
          const ev = new AcceptSelectedEvent("accept");
          let count = 0;
          for (let i = 0; i < items.length; i++) {
            if (ev instanceof UIEvent && items[i].length > 0) count++;
          }
          return count;
        }
      `,
    });

    try {
      const res = await scanDirectory({
        dir: path.join(root, "src/browser"),
        repoRoot: root,
        include: ["actionItem.ts"],
        concurrency: 1,
        fastSweep: true,
      });
      assert.equal(res.targetsFailed, 0, JSON.stringify(res.summary?.failures));
      assert.equal(res.targetsProfiled, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
