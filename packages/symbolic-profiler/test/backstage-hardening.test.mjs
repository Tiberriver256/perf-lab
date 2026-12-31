import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createConfigProxy, profileTarget } from "../src/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("createConfigProxy provides synchronous read-only config defaults", () => {
  const cfg = createConfigProxy();
  assert.equal(cfg.has("catalog.processingInterval"), false);
  assert.deepEqual(cfg.keys(), []);
  assert.equal(cfg.getOptionalString("backend.cache.store"), undefined);
  assert.equal(cfg.getOptionalNumber("backend.cache.ttl"), undefined);
  assert.equal(cfg.getString("app.title"), "");
  assert.equal(cfg.getNumber("app.port"), 0);
  assert.equal(cfg.getBoolean("app.enabled"), false);
  assert.deepEqual(cfg.getStringArray("app.hosts"), []);
  assert.equal(cfg.getConfig("nested").has("x"), false);
  assert.equal(typeof cfg.subscribe(() => {}).unsubscribe, "function");
});

test("RootConfigService constructor dependency uses synchronous config proxy instead of Promise client", async () => {
  const dir = makeTempDir("perf-lab-backstage-config-");
  try {
    const file = path.join(dir, "builder.ts");
    fs.writeFileSync(
      file,
      `export interface RootConfigService {
  has(key: string): boolean;
  get(key: string): unknown;
  keys(): string[];
}
export class ServiceBuilder {
  private intervalMs: number;
  constructor(env: { config: RootConfigService }) {
    if (!env.config.has("service.interval")) {
      this.intervalMs = 1000;
    } else {
      const raw = env.config.get("service.interval");
      if (raw && typeof (raw as Promise<unknown>).then === "function") {
        throw new Error("Unexpected Promise returned from config.get()");
      }
      this.intervalMs = 500;
    }
  }
  getInterval(multiplier: number): number {
    return this.intervalMs * Math.max(1, multiplier);
  }
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "ServiceBuilder.getInterval",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected ServiceBuilder.getInterval to profile cleanly");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("uninstalled package Node error-first callback settles Promise without SYM_UNSETTLED_PROMISE", async () => {
  const dir = makeTempDir("perf-lab-backstage-cb-");
  try {
    const file = path.join(dir, "cert.ts");
    fs.writeFileSync(
      file,
      `export async function generateDevCert(hostname: string) {
  const selfsigned = require("uninstalled-selfsigned-pkg");
  return new Promise<{ key: string; cert: string }>((resolve, reject) => {
    selfsigned.generate(
      [{ name: "commonName", value: hostname }],
      { days: 30 },
      (err: Error | null, bundle: { private: string; cert: string }) => {
        if (err) reject(err);
        else resolve({ key: String(bundle.private), cert: String(bundle.cert) });
      },
    );
  });
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "generateDevCert",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected callback-wrapped Promise to settle cleanly");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("class constructor validation failure falls back to static fromConfig factory", async () => {
  const dir = makeTempDir("perf-lab-backstage-factory-");
  try {
    const file = path.join(dir, "cache.ts");
    fs.writeFileSync(
      file,
      `export interface RootConfigService {
  getOptionalString(key: string): string | undefined;
}
export class StoreManager {
  private readonly factories: Record<string, () => string> = {
    memory: () => "mem-client",
    redis: () => "redis-client",
  };
  private readonly store: string;

  static fromConfig(config: RootConfigService): StoreManager {
    const store = config.getOptionalString("cache.store") || "memory";
    return new StoreManager(store);
  }

  constructor(store: string) {
    if (!Object.prototype.hasOwnProperty.call(this.factories, store)) {
      throw new Error("Unknown cache store: " + store);
    }
    this.store = store;
  }

  forPlugin(pluginId: string): string {
    return this.factories[this.store]() + ":" + pluginId;
  }
}
`,
      "utf8",
    );
    const res = await profileTarget({
      file,
      exportName: "StoreManager.forPlugin",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && res.scaling, "expected StoreManager.forPlugin to construct via fromConfig");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AbortSignal is preserved across concolic search and aborted after profileTarget teardown", async () => {
  const dir = makeTempDir("perf-lab-backstage-abort-");
  try {
    const file = path.join(dir, "worker.ts");
    fs.writeFileSync(
      file,
      `export class BackgroundWorker {
  private active = 0;

  start(options: { signal: AbortSignal }): void {
    this.active += 1;
    (async () => {
      while (!options.signal.aborted) {
        await Promise.resolve();
      }
      this.active -= 1;
    })();
  }

  ping(count: number): number {
    let sum = 0;
    for (let i = 0; i < Math.min(100, Math.max(0, count)); i++) sum += i;
    return sum;
  }
}
`,
      "utf8",
    );
    const r1 = await profileTarget({
      file,
      exportName: "BackgroundWorker.start",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(r1 && r1.scaling, "expected BackgroundWorker.start to profile cleanly");
    const t0 = Date.now();
    const r2 = await profileTarget({
      file,
      exportName: "BackgroundWorker.ping",
      repoRoot: dir,
      fastSweep: true,
    });
    const elapsed = Date.now() - t0;
    assert.ok(r2 && r2.scaling, "expected BackgroundWorker.ping to profile cleanly");
    assert.ok(
      elapsed < 5000,
      `expected BackgroundWorker.ping not to be starved by leaked loop, took ${elapsed}ms`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
