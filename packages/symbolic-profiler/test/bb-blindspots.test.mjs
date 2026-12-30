import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bundleSlice,
  createFluentDbProxy,
  createIoBoundary,
  createLoggerProxy,
  discoverExportedFunctions,
  loadInstrumentedModule,
  profileTarget,
  scanDirectory,
} from "../src/index.mjs";

test("Fix 1: sandbox exposes global alias + Event/EventTarget and wraps/unrefs throwing timers", async () => {
  const sourceText = `
    export function scheduleWithGlobals(items: string[]) {
      const target = new EventTarget();
      const ev = new Event("tick");
      target.dispatchEvent(ev);
      const hasGlobal = typeof global === "object" && global === globalThis;

      // Throwing callbacks on timers and microtasks must not crash the host process.
      setTimeout(() => {
        throw new Error("boom-timeout");
      }, 1);
      const iv = setInterval(() => {
        throw new Error("boom-interval");
      }, 5000);
      if (typeof setImmediate === "function") {
        setImmediate(() => {
          throw new Error("boom-immediate");
        });
      }
      queueMicrotask(() => {
        throw new Error("boom-microtask");
      });

      let count = 0;
      for (const item of items) {
        if (hasGlobal && item.length > 0) count++;
      }
      return { count, hasGlobal, hasTimer: Boolean(iv) };
    }
  `;

  const mod = loadInstrumentedModule(sourceText, "timers.ts");
  const out = mod.exports.scheduleWithGlobals(["a", "b"]);
  assert.equal(out.hasGlobal, true);
  assert.equal(out.count, 2);

  // Allow scheduled 1ms timeout, immediate, and microtask to fire without crashing.
  await new Promise((r) => setTimeout(r, 25));

  const res = await profileTarget({
    sourceText,
    filename: "timers.ts",
    exportName: "scheduleWithGlobals",
    smallNs: [8, 16, 32],
    largeN: 100,
    maxSteps: 10,
    calibrationDurationMs: 25,
  });
  assert.ok(
    res.scaling.globalAlpha >= 0.5,
    `expected linear scaling, got ${res.scaling.globalAlpha}`,
  );
});

test("Fix 2: synchronous fluent Drizzle DB & Logger proxies auto-bind and record symbolic DB ops", async () => {
  const boundary = createIoBoundary();
  const db = boundary.createFluentDbProxy("db");
  const rows = db.select().from("threads").where("active").orderBy("id").limit(10).all();
  assert.ok(Array.isArray(rows) && rows.length > 0);
  const one = db.$client.prepare("SELECT 1").bind("x").get();
  assert.ok(one && typeof one.id === "string");
  const runRes = db.insert("threads").values({ id: "1" }).onConflictDoNothing().run();
  assert.equal(runRes.changes, 1);
  const txRes = db.transaction((tx) => {
    tx.delete("threads").where("old").run();
    return tx.select().from("threads").first();
  });
  assert.ok(txRes && typeof txRes.id === "string");
  assert.ok(boundary.getStats().totalIoOps >= 5);

  const standalone = createFluentDbProxy("standalone");
  assert.equal(standalone.update("t").set({ a: 1 }).where("id=1").run().changes, 1);

  const logger = createLoggerProxy();
  assert.equal(logger.child({ mod: "db" }), logger);
  assert.doesNotThrow(() => {
    logger.info("hi");
    logger.warn("warn");
    logger.error("err");
    logger.debug("dbg");
    logger.trace("trc");
  });

  const syncRepoSource = `
    import type { DbConnection } from "@fake/db";
    import type { Logger } from "@fake/logger";

    export function syncBatchUpsert(db: DbConnection, logger: Logger, items: Array<{ id: string; name: string }>) {
      const log = logger.child({ op: "upsert" });
      return db.transaction((tx) => {
        let updated = 0;
        for (const item of items) {
          const existing = tx.select().from("items").where(item.id).get();
          if (existing) {
            tx.update("items").set(item).where(item.id).run();
          } else {
            tx.insert("items").values(item).onConflictDoNothing().run();
          }
          updated++;
        }
        log.info("done", updated);
        return updated;
      });
    }
  `;

  const res = await profileTarget({
    sourceText: syncRepoSource,
    filename: "repo.ts",
    exportName: "syncBatchUpsert",
    bundle: false,
    smallNs: [4, 8, 16],
    largeN: 64,
    maxSteps: 10,
    calibrationDurationMs: 25,
  });

  assert.ok(res.ioBreakdown.totalIoOps > 0, "expected symbolic DB I/O ops to be recorded");
  assert.ok(
    res.scaling.globalAlpha >= 0.7,
    `expected linear scaling, got ${res.scaling.globalAlpha}`,
  );
});

test("Fix 3: discoverExportedFunctions and profileTarget discover and instantiate export class methods", async () => {
  const classSource = `
    import type { DbConnection } from "@fake/db";
    import type { Logger } from "@fake/logger";

    export class SyncService {
      private flag = true;
      constructor(
        private readonly db: DbConnection,
        private readonly logger: Logger,
      ) {}

      get isReady() {
        return this.flag;
      }

      getFlag() {
        return this.flag;
      }

      private hiddenHelper() {
        return 1;
      }

      protected internalHelper() {
        return 2;
      }

      #esPrivate() {
        return 3;
      }

      public async syncItems(items: Array<{ id: string }>) {
        let total = 0;
        for (const item of items) {
          const row = this.db.select().from("items").where(item.id).get();
          if (row) total++;
        }
        this.logger.warn("synced", total);
        return total;
      }

      public countMatches(items: string[]) {
        let count = 0;
        for (const s of items) {
          if (s.length > 0) count++;
        }
        return count;
      }
    }
  `;

  const discovered = discoverExportedFunctions("sync-service.ts", classSource);
  const names = discovered.map((d) => d.exportName);
  assert.deepEqual(names, ["SyncService.syncItems", "SyncService.countMatches"]);
  assert.equal(discovered[0].isAsync, true);
  assert.equal(discovered[1].isAsync, false);

  const asyncRes = await profileTarget({
    sourceText: classSource,
    filename: "sync-service.ts",
    exportName: "SyncService.syncItems",
    bundle: false,
    smallNs: [4, 8, 16],
    largeN: 64,
    maxSteps: 10,
    calibrationDurationMs: 25,
  });
  assert.ok(asyncRes.ioBreakdown.totalIoOps > 0);
  assert.ok(asyncRes.scaling.globalAlpha >= 0.7);

  const syncRes = await profileTarget({
    sourceText: classSource,
    filename: "sync-service.ts",
    exportName: "SyncService.countMatches",
    bundle: false,
    smallNs: [8, 16, 32],
    largeN: 100,
    maxSteps: 10,
    calibrationDurationMs: 25,
  });
  assert.ok(syncRes.scaling.globalAlpha >= 0.7);
});

test("Fix 4: slice-bundler stubs Vite ?raw/?url/?inline and frontend assets in node mode; directory-scanner picks browser for .tsx", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-vite-assets-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "guide.md"), "# Hello\n");
    fs.writeFileSync(path.join(tmpDir, "styles.css"), ".a { color: red; }\n");
    fs.writeFileSync(path.join(tmpDir, "theme.scss"), "$c: blue;\n");
    fs.writeFileSync(path.join(tmpDir, "logo.svg"), "<svg></svg>\n");
    fs.writeFileSync(path.join(tmpDir, "pic.png"), "PNG");
    fs.writeFileSync(path.join(tmpDir, "font.woff2"), "WOFF2");
    const entryFile = path.join(tmpDir, "helper.ts");
    fs.writeFileSync(
      entryFile,
      `
        import rawGuide from "./guide.md?raw";
        import iconUrl from "./logo.svg?url";
        import styles from "./styles.css";
        import "./theme.scss";
        import pic from "./pic.png";
        import font from "./font.woff2";
        import plainMd from "./guide.md";

        export function combineAssets(items: string[]) {
          let total = rawGuide.length + iconUrl.length + pic.length + font.length + plainMd.length + styles.root.length;
          for (const s of items) total += s.length;
          return total;
        }
      `,
    );

    const bundled = await bundleSlice({
      entryFile,
      exportName: "combineAssets",
      repoRoot: tmpDir,
      platform: "node",
    });
    assert.ok(
      bundled.stubbedStylesCount >= 2,
      `expected >=2 stubbed styles, got ${bundled.stubbedStylesCount}`,
    );
    assert.ok(
      bundled.stubbedAssetsCount >= 5,
      `expected >=5 stubbed assets, got ${bundled.stubbedAssetsCount}`,
    );

    const profile = await profileTarget({
      file: entryFile,
      exportName: "combineAssets",
      repoRoot: tmpDir,
      smallNs: [8, 16, 32],
      largeN: 100,
      maxSteps: 10,
      calibrationDurationMs: 25,
    });
    assert.ok(profile.scaling.globalAlpha >= 0.5);

    const tsxFile = path.join(tmpDir, "Widget.tsx");
    fs.writeFileSync(tsxFile, `export function Widget(items: string[]) { return items.length; }\n`);

    const seenPlatforms = new Map();
    await scanDirectory({
      dir: tmpDir,
      repoRoot: tmpDir,
      profileFn: async (opts) => {
        seenPlatforms.set(path.basename(opts.file), opts.platform);
        return {
          scaling: { globalAlpha: 1, globalR2: 1 },
          calibration: { calN: 8 },
          projection: { largeN: 32, predictedCpuMs: 0.1, predictedLargeMs: 0.1, hotspots: [] },
          ioBreakdown: {
            ioPattern: "none",
            ioAlpha: 0,
            serialAwaitDepth: 0,
            totalIoOps: 0,
            predictedIoWallMs: 0,
            predictedTotalWallMs: 0.1,
          },
          concolic: { pathsExplored: 1, slowPathGain: 1 },
        };
      },
    });
    assert.equal(seenPlatforms.get("Widget.tsx"), "browser");
    assert.equal(seenPlatforms.get("helper.ts"), "node");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
