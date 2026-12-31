import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createFluentDbProxy, createSymbolicClientProxy, profileTarget } from "../src/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("uninstalled polished parseToRgb returns own numeric RGB properties for spread", async () => {
  const dir = makeTempDir("perf-lab-outline-color-");
  try {
    const file = path.join(dir, "color.ts");
    fs.writeFileSync(
      file,
      `import { parseToRgb } from "polished";
const toHex = (n: number) => n.toString(16).padStart(2, "0");
export const presetHex = (() => {
  const rgb = { ...parseToRgb("#1a2b3c"), alpha: 0.7 };
  return "#" + toHex(rgb.red) + toHex(rgb.green) + toHex(rgb.blue);
})();
export function normalizeHex(input: string) {
  return input.trim().toLowerCase() || presetHex;
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "normalizeHex",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected clean profile for color module");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("uninstalled isPlainObject in JSON.stringify replacer does not infinite-loop", async () => {
  const dir = makeTempDir("perf-lab-outline-queries-");
  try {
    const file = path.join(dir, "queries.ts");
    fs.writeFileSync(
      file,
      `import { isPlainObject } from "es-toolkit";
export class Queries {
  private map = new Map<string, number>();
  static key(endpoint: string, params: Record<string, unknown> = {}): string {
    return endpoint + ":" + JSON.stringify(params, (_k, v) =>
      isPlainObject(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v
    );
  }
  get(endpoint: string, params?: Record<string, unknown>) {
    return this.map.get(Queries.key(endpoint, params)) ?? 0;
  }
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "Queries.get",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected Queries.get to profile without SYM_LOOP_LIMIT");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Reflect.getMetadata polyfill enables legacy decorator modules without reflect-metadata", async () => {
  const dir = makeTempDir("perf-lab-outline-reflect-");
  try {
    const file = path.join(dir, "decorated.ts");
    fs.writeFileSync(
      file,
      `function Public(target: object, key: string) {
  const existing = Reflect.getMetadata("public", target) ?? [];
  Reflect.defineMetadata("public", [...existing, key], target);
}
class Env {
  @Public
  URL = "https://example.com";
}
export function readPublicKeys() {
  const e = new Env();
  return Reflect.getMetadata("public", Object.getPrototypeOf(e)) ?? [];
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "readPublicKeys",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected decorated module to load and profile cleanly");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("browser globals recover lazily across constructors, functions, and HTMLElement checks", async () => {
  const dir = makeTempDir("perf-lab-outline-browser-");
  try {
    const helper = path.join(dir, "storage.ts");
    fs.writeFileSync(
      helper,
      `export const readKey = (k: string) => window.env?.[k] ?? window.location.pathname;\n`,
      "utf8",
    );
    const viewFile = path.join(dir, "view.ts");
    fs.writeFileSync(
      viewFile,
      `import { DOMSerializer } from "prosemirror-model";
import { readKey } from "./storage";
export class CustomNodeView {
  dom: HTMLElement;
  constructor() {
    const { dom, contentDOM } = DOMSerializer.renderSpec(document, ["div", 0]);
    if (!(dom instanceof HTMLElement) || !contentDOM) {
      throw new Error("Invalid toDOM");
    }
    this.dom = dom;
    this.dom.setAttribute("data-path", readKey("APP_KEY"));
    window.addEventListener("storage", () => {});
  }
  update(label: string) {
    this.dom.setAttribute("data-label", label);
    return true;
  }
}
export function isNarrowViewport() {
  return Boolean(window.matchMedia?.("(max-width: 736px)")?.matches);
}
`,
      "utf8",
    );
    const res1 = await profileTarget({
      file: viewFile,
      exportName: "CustomNodeView.update",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res1 && res1.scaling, "expected NodeView class to recover browser globals");
    const res2 = await profileTarget({
      file: viewFile,
      exportName: "isNarrowViewport",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res2 && res2.scaling, "expected browser-only function to recover window global");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("external Node type discovers non-DOM properties and preserves required parent objects", async () => {
  const dir = makeTempDir("perf-lab-outline-node-");
  try {
    const file = path.join(dir, "pm.ts");
    fs.writeFileSync(
      file,
      `import type { Node } from "prosemirror-model";
export class DocTransform {
  schema: unknown;
  constructor(fromDoc: Node) {
    this.schema = fromDoc.type.schema;
  }
  inspect(doc: Node) {
    const pos = doc.resolve(0);
    return pos.parent.type.spec.tableRole === "row";
  }
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "DocTransform.inspect",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(
      res && res.scaling,
      "expected ProseMirror Node shape discovery and parent preservation",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fluent DB and symbolic client proxies terminate parent chain loops cleanly", () => {
  const tx = createFluentDbProxy("Transaction");
  let root = tx;
  let steps = 0;
  while (root.parent && ++steps < 10) {
    root = root.parent;
  }
  assert.equal(steps, 0, "fluent DB proxy .parent must be undefined to terminate root walks");

  const client = createSymbolicClientProxy("Transaction", { recursive: true });
  assert.equal(client.parent, undefined, "symbolic client proxy .parent must be undefined");
});

test("sandboxed process.exit does not terminate the profiler host process", async () => {
  const dir = makeTempDir("perf-lab-outline-exit-");
  try {
    const file = path.join(dir, "env.ts");
    fs.writeFileSync(
      file,
      `process.exit(1);
export function getEnvName(name: string) {
  return name.toUpperCase();
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "getEnvName",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected target calling process.exit(1) to profile safely");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
