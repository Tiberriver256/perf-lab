import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { profileTarget } from "../src/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("resolves workspace dist/<subdir> exports to root-level <subdir>/index.ts when src/ is absent", async () => {
  const dir = makeTempDir("perf-lab-directus-dist-root-");
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "monorepo", private: true, workspaces: ["packages/*"] }),
    );
    const utilsDir = path.join(dir, "packages", "utils");
    fs.mkdirSync(path.join(utilsDir, "shared"), { recursive: true });
    fs.mkdirSync(path.join(utilsDir, "node"), { recursive: true });
    fs.writeFileSync(
      path.join(utilsDir, "package.json"),
      JSON.stringify({
        name: "@acme/utils",
        exports: {
          ".": "./dist/shared/index.js",
          "./node": "./dist/node/index.js",
        },
      }),
    );
    fs.writeFileSync(
      path.join(utilsDir, "shared", "index.ts"),
      `export function isIn<T>(value: unknown, arr: readonly T[]): value is T { return arr.includes(value as T); }\n`,
    );
    fs.writeFileSync(
      path.join(utilsDir, "node", "index.ts"),
      `export function processId(): string { return "proc-123"; }\n`,
    );

    const appDir = path.join(dir, "packages", "app", "src");
    fs.mkdirSync(appDir, { recursive: true });
    const file = path.join(appDir, "check.ts");
    fs.writeFileSync(
      file,
      `import { isIn } from "@acme/utils";
import { processId } from "@acme/utils/node";

export function checkExt(items: string[]): string[] {
  const pid = processId();
  return items.filter((x) => isIn(x, ["js", "ts"])).map((x) => pid + ":" + x);
}
`,
    );

    const res = await profileTarget({
      file,
      exportName: "checkExt",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && typeof res.scaling.globalAlpha === "number");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loads YAML data imports, shebangs, and top-level await in CJS VM sandbox", async () => {
  const dir = makeTempDir("perf-lab-directus-yaml-shebang-");
  try {
    fs.writeFileSync(
      path.join(dir, "fields.yaml"),
      `table: directus_items
fields:
  - field: id
    special: null
  - field: status
    special: string
`,
    );
    const file = path.join(dir, "cli.ts");
    fs.writeFileSync(
      file,
      `#!/usr/bin/env node
import data from "./fields.yaml";

const boot = await Promise.resolve(data.table);

export function listFields(prefix: string): string[] {
  return (data.fields ?? []).map((f: { field: string }) => prefix + ":" + boot + ":" + f.field);
}
`,
    );

    const res = await profileTarget({
      file,
      exportName: "listFields",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && typeof res.scaling.globalAlpha === "number");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("provides node:net BlockList and node:http Agent constructors inside IO boundary", async () => {
  const dir = makeTempDir("perf-lab-directus-net-http-");
  try {
    const file = path.join(dir, "net-driver.ts");
    fs.writeFileSync(
      file,
      `import { BlockList, isIPv6 } from "node:net";
import { Agent as HttpAgent } from "node:http";

export class CustomBlocklist extends BlockList {
  private agent = new HttpAgent({ keepAlive: true });

  checkMany(ips: string[]): boolean[] {
    return ips.map((ip) => (isIPv6(ip) ? this.check(ip, "ipv6") : this.check(ip, "ipv4")));
  }
}
`,
    );

    const res = await profileTarget({
      file,
      exportName: "CustomBlocklist.checkMany",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && typeof res.scaling.globalAlpha === "number");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("uninstalled module proxy supports toString() and .meta() chaining without throwing", async () => {
  const dir = makeTempDir("perf-lab-directus-proxy-");
  try {
    const file = path.join(dir, "schema.ts");
    fs.writeFileSync(
      file,
      `import { z } from "uninstalled-zod-v4-pkg";

const fieldSchema = z.string().meta({ title: "Name" });

export function describeValues(values: string[]): string[] {
  const tag = String(fieldSchema.toString());
  return values.map((v) => tag + v);
}
`,
    );

    const res = await profileTarget({
      file,
      exportName: "describeValues",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && typeof res.scaling.globalAlpha === "number");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("falls back to prototype-backed instance when class constructor validates external config", async () => {
  const dir = makeTempDir("perf-lab-directus-ctor-fallback-");
  try {
    const file = path.join(dir, "oauth.ts");
    fs.writeFileSync(
      file,
      `export class StrictDriver {
  private prefix: string;
  constructor(config: Record<string, string>) {
    if (!config || !config.clientId || !config.clientSecret) {
      throw new Error("Invalid config.");
    }
    this.prefix = config.clientId;
  }

  normalizeScopes(scopes: string[]): string[] {
    return scopes.map((s) => String(this.prefix ?? "") + ":" + s.trim().toLowerCase());
  }
}
`,
    );

    const res = await profileTarget({
      file,
      exportName: "StrictDriver.normalizeScopes",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && typeof res.scaling.globalAlpha === "number");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("handles unsettled promises and HTMLElement.dataset without hanging or throwing", async () => {
  const dir = makeTempDir("perf-lab-directus-unsettled-dom-");
  try {
    const file = path.join(dir, "frame.ts");
    fs.writeFileSync(
      file,
      `export class WidgetFrame {
  readAttr(el: HTMLElement): string[] {
    const raw = el.dataset["directus"]!;
    return raw.split(";").filter(Boolean);
  }

  waitForever(): Promise<boolean> {
    return new Promise<boolean>(() => {});
  }
}
`,
    );

    const domRes = await profileTarget({
      file,
      exportName: "WidgetFrame.readAttr",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(domRes && typeof domRes.scaling.globalAlpha === "number");

    const unsettledRes = await profileTarget({
      file,
      exportName: "WidgetFrame.waitForever",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(unsettledRes && typeof unsettledRes.scaling.globalAlpha === "number");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
