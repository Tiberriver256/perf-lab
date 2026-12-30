import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverExportedFunctions, profileTarget } from "../src/index.mjs";

async function withTempWorkspace(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-vite-hardening-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("discoverExportedFunctions skips type-only export declarations and specifiers", () => {
  const source = `
    class InternalContainer {
      resolveId(id: string) {
        return id;
      }
    }
    class MixedClass {
      run(items: string[]) {
        let total = 0;
        for (const item of items) {
          if (item.length > 0) total += item.length;
        }
        return total;
      }
    }
    export type { InternalContainer };
    export { type InternalContainer as AliasContainer, MixedClass };
  `;
  const found = discoverExportedFunctions("container.ts", source).map((e) => e.exportName);
  assert.ok(!found.some((n) => n.startsWith("InternalContainer")));
  assert.ok(!found.some((n) => n.startsWith("AliasContainer")));
  assert.ok(found.includes("MixedClass.run"));
});

test("workspace VM loader keeps transitive node:fs dependencies inside ioBoundary", async () => {
  await withTempWorkspace(
    {
      "fs-leaf.ts": `
        import fs from "node:fs";
        if (!fs.existsSync("/nonexistent-dist-entry/client.mjs")) {
          throw new Error("CLIENT_ENTRY missing on real disk");
        }
        export function readTag(p: string) {
          return fs.readFileSync(p, "utf8").length;
        }
      `,
      "mid.ts": `
        import { readTag } from "./fs-leaf";
        export function midHelper(p: string) {
          return readTag(p);
        }
      `,
      "entry.ts": `
        import { midHelper } from "./mid";
        export function run(items: string[]) {
          let total = 0;
          for (const item of items) total += midHelper(item);
          return total;
        }
      `,
    },
    async (dir) => {
      const res = await profileTarget({
        file: path.join(dir, "entry.ts"),
        exportName: "run",
        fastSweep: true,
        smallNs: [4, 8, 16],
        maxSteps: 6,
      });
      assert.equal(res.exportName, "run");
    },
  );
});

test("sandbox defines build-time __DEFINE__ globals and Web Component HTMLElement.attachShadow + elem.append", async () => {
  await withTempWorkspace(
    {
      "overlay.ts": `
        declare const __HMR_CONFIG_NAME__: string;
        declare const __HMR_TIMEOUT__: number;
        const tag = __HMR_CONFIG_NAME__ + String(__HMR_TIMEOUT__);
        export class CustomOverlay extends HTMLElement {
          root: any;
          constructor() {
            super();
            this.root = this.attachShadow({ mode: "open" });
          }
          renderItems(items: string[]) {
            const box = document.createElement("div");
            for (const item of items) {
              box.append(tag, item);
            }
            this.root.appendChild(box);
            return box.childNodes.length;
          }
        }
      `,
    },
    async (dir) => {
      const res = await profileTarget({
        file: path.join(dir, "overlay.ts"),
        exportName: "CustomOverlay.renderItems",
        fastSweep: true,
        smallNs: [4, 8, 16],
        maxSteps: 6,
      });
      assert.equal(res.exportName, "CustomOverlay.renderItems");
    },
  );
});

test("ioBoundary mocks node:net/node:http EventEmitter servers, package.json name, and missing *.config.js", async () => {
  await withTempWorkspace(
    {
      "server.ts": `
        import fs from "node:fs";
        import http from "node:http";
        import net from "node:net";

        export async function bootServer(pkgPath: string) {
          if (fs.existsSync("/tmp/app/vite.config.js")) {
            throw new Error("should not see nonexistent config file");
          }
          const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
          if (!pkg.name) throw new Error("missing package name");
          const srv = http.createServer();
          srv.prependOnceListener("error", () => {});
          await new Promise<void>((resolve) => {
            srv.once("listening", () => resolve());
            srv.listen(0, "127.0.0.1");
          });
          const probe = net.createServer();
          await new Promise<void>((resolve) => {
            probe.once("listening", () => probe.close(() => resolve()));
            probe.listen(0, "127.0.0.1");
          });
          return pkg.name;
        }
      `,
    },
    async (dir) => {
      const res = await profileTarget({
        file: path.join(dir, "server.ts"),
        exportName: "bootServer",
        fastSweep: true,
        smallNs: [4, 8, 16],
        maxSteps: 6,
      });
      assert.equal(res.exportName, "bootServer");
    },
  );
});

test("synthesizer handles recursive Set<Node>, Record<string, T> lookup, RegExp discovery, lifecycle booleans, and init()", async () => {
  await withTempWorkspace(
    {
      "graph.ts": `
        interface ModNode {
          url: string;
          importers: Set<ModNode>;
        }
        interface EnvConfig {
          _closing: boolean;
          environments: Record<string, { root: string }>;
        }
        export class DevEnv {
          private ready = false;
          private cfg: EnvConfig;
          constructor(name: string, cfg: EnvConfig) {
            if (!cfg.environments[name] || !cfg.environments["client"]) {
              throw new Error("missing environment");
            }
            this.cfg = cfg;
          }
          async init() {
            this.ready = true;
          }
          walk(mod: ModNode) {
            if (!this.ready) throw new Error("not initialized");
            if (this.cfg._closing) throw new Error("server closed");
            let count = 0;
            mod.importers.forEach((imp) => {
              if (imp.importers.size > 0) count++;
            });
            return count;
          }
        }
        export function matchAlias(pathname: string, aliases: any[]) {
          for (const { find, replacement } of aliases) {
            const ok = typeof find === "string" ? pathname.startsWith(find) : find.test(pathname);
            if (ok) return replacement;
          }
          return pathname;
        }
      `,
    },
    async (dir) => {
      const res1 = await profileTarget({
        file: path.join(dir, "graph.ts"),
        exportName: "DevEnv.walk",
        fastSweep: true,
        smallNs: [4, 8, 16],
        maxSteps: 6,
      });
      assert.equal(res1.exportName, "DevEnv.walk");

      const res2 = await profileTarget({
        file: path.join(dir, "graph.ts"),
        exportName: "matchAlias",
        fastSweep: true,
        smallNs: [4, 8, 16],
        maxSteps: 6,
      });
      assert.equal(res2.exportName, "matchAlias");
    },
  );
});

test("profileTarget completes cleanly when scaling falls back to batch or all concolic paths throw", async () => {
  await withTempWorkspace(
    {
      "strict.ts": `
        export function parseTarget(target: string) {
          if (target !== "esnext" && target !== "chrome100") {
            throw new Error("Unsupported target " + target);
          }
          return target.length;
        }
        export function alwaysGuarded(token: string) {
          if (token.length >= 0) {
            throw new Error("Engine not initialized");
          }
          return 0;
        }
      `,
    },
    async (dir) => {
      const res1 = await profileTarget({
        file: path.join(dir, "strict.ts"),
        exportName: "parseTarget",
        fastSweep: true,
        smallNs: [4, 8, 16],
        maxSteps: 8,
      });
      assert.equal(res1.exportName, "parseTarget");

      const res2 = await profileTarget({
        file: path.join(dir, "strict.ts"),
        exportName: "alwaysGuarded",
        fastSweep: true,
        smallNs: [4, 8, 16],
        maxSteps: 6,
      });
      assert.equal(res2.exportName, "alwaysGuarded");
    },
  );
});
