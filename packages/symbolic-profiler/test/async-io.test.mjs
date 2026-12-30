import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  concolicSearchAsync,
  createIoBoundary,
  instrumentSource,
  loadInstrumentedModule,
  makeMultiArg,
  profileTarget,
  validateCpuProfile,
} from "../src/index.mjs";

function createAsyncWorkspaceFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-async-ws-"));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "async-ws-fixture", private: true }),
  );
  const helpersDir = path.join(dir, "helpers");
  fs.mkdirSync(helpersDir, { recursive: true });
  const imports = [];
  const combines = [];
  for (let i = 0; i < 20; i++) {
    fs.writeFileSync(
      path.join(helpersDir, `mod${i}.ts`),
      `export function tag${i}(s: string): string { return s.length > 0 ? s : "v${i}"; }\n`,
    );
    imports.push(`import { tag${i} } from "./helpers/mod${i}.js";`);
    combines.push(`tag${i}`);
  }
  const helperBlock = `${imports.join("\n")}\nconst TAGS = [${combines.join(", ")}];\nfunction applyTags(s: string): string { let out = s; for (let i = 0; i < TAGS.length; i++) out = TAGS[i](out); return out; }\n`;

  const payloadPolicyFile = path.join(dir, "payloadPolicy.ts");
  fs.writeFileSync(
    payloadPolicyFile,
    `${helperBlock}
export interface EntityRef {
  entityType: string;
  entityId: string;
}
export interface EntityRepo {
  getEntitiesBatch?(refs: EntityRef[]): Promise<Array<{ entity_type: string; entity_id: string; data: Record<string, unknown> }>>;
  getEntity(entityType: string, entityId: string): Promise<{ entity_type: string; entity_id: string; data: Record<string, unknown> } | null>;
}
export async function prefetchEntitiesByKey(repo: EntityRepo, refs: EntityRef[]) {
  const map = new Map<string, unknown>();
  if (typeof repo.getEntitiesBatch === "function") {
    const batch = await repo.getEntitiesBatch(refs);
    for (const row of batch) {
      map.set(applyTags(\`\${row.entity_type}:\${row.entity_id}\`), row);
    }
    return map;
  }
  const results = await Promise.all(
    refs.map((ref) => repo.getEntity(ref.entityType, applyTags(ref.entityId))),
  );
  for (let i = 0; i < results.length; i++) {
    const row = results[i];
    if (row) map.set(\`\${refs[i].entityType}:\${refs[i].entityId}\`, row);
  }
  return map;
}
`,
  );

  const mediaServiceFile = path.join(dir, "mediaService.ts");
  fs.writeFileSync(
    mediaServiceFile,
    `${helperBlock}
export interface MediaRepo {
  findMediaUrlsLinkedToLiving?(urls: string[]): Promise<string[]>;
  isMediaUrlLinkedToLivingPerson?(url: string): Promise<boolean>;
  isMediaUrlLinkedToLiving(url: string): Promise<boolean>;
}
export async function findMediaBlobsLinkedToLiving(repo: MediaRepo, urls: string[], concurrency = 4) {
  if (typeof repo.findMediaUrlsLinkedToLiving === "function") {
    return repo.findMediaUrlsLinkedToLiving(urls);
  }
  const linked: string[] = [];
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, concurrency), urls.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < urls.length) {
      const idx = cursor++;
      const url = applyTags(urls[idx]);
      const ok = await repo.isMediaUrlLinkedToLiving(url);
      if (ok) linked.push(url);
    }
  });
  await Promise.all(workers);
  return linked;
}
`,
  );

  return { dir, payloadPolicyFile, mediaServiceFile };
}

test("instrumentSource & loadInstrumentedModule track async functions, arrows, methods, awaits, and try/catch", async () => {
  const src = `
    export class Service {
      async load(items: string[]) {
        let sum = 0;
        for (const item of items) {
          try {
            const res = await fetch("https://example.test/" + item);
            const data = await res.json();
            if (data.ok) sum += 1;
          } catch {
            sum += 0;
          }
        }
        return sum;
      }
    }
    export const runAll = async (items: string[]) => {
      const svc = new Service();
      return await svc.load(items);
    };
  `;

  const instrumented = instrumentSource(src, "async-svc.ts");
  assert.ok(instrumented.awaitMeta.size >= 3, "should record await metadata");
  assert.equal(instrumented.fnMeta.get("load")?.isAsync, true);
  assert.equal(instrumented.fnMeta.get("runAll")?.isAsync, true);

  const io = createIoBoundary({ defaultRttMs: 12 });
  const mod = loadInstrumentedModule(src, "async-svc.ts", { ioBoundary: io });

  mod.resetTrace();
  const out = await mod.exports.runAll(["a", "b", "c", "d"]);
  assert.equal(out, 4);
  assert.equal(mod.trace.totalIoOps, 4);
  assert.equal(mod.trace.maxSerialDepth, 4);
  assert.equal(mod.trace.maxClockMs, 48);
  assert.equal(mod.trace.parallelBatches, 0);
  assert.ok(mod.trace.totalAwaits >= 9, `expected >= 9 awaits, got ${mod.trace.totalAwaits}`);
  assert.equal(mod.trace.stack.length, 0, "stack should be balanced after async settlement");
  assert.ok(
    (mod.trace.fnSelfUnits.get("load") ?? 0) > 0,
    "should attribute self units to async method",
  );
});

test("createIoBoundary provides deterministic fetch, fs/promises, and DB/D1/R2 Proxy stubs", async () => {
  const io = createIoBoundary({
    defaultRttMs: 15,
    defaultDiskMs: 2,
    defaultDbMs: 5,
    fetchHandler: (url) => ({
      status: 201,
      body: { created: true, url },
    }),
    fsFixtures: {
      "/virtual/config.json": '{"enabled":true}',
      "/virtual/dir": ["a.ts", "b.ts"],
    },
  });

  // fetch stub
  const res = await io.fetch("https://api.example.test/items", { method: "POST" });
  assert.equal(res.ok, true);
  assert.equal(res.status, 201);
  const json = await res.json();
  assert.equal(json.created, true);
  const txt = await res.text();
  assert.ok(txt.includes("created"));
  const buf = await res.arrayBuffer();
  assert.ok(buf.byteLength > 0);
  await res.body.cancel();

  // fs/promises stub
  const cfgText = await io.fsPromises.readFile("/virtual/config.json", "utf8");
  assert.equal(cfgText, '{"enabled":true}');
  const st = await io.fsPromises.stat("/virtual/config.json");
  assert.equal(st.isFile(), true);
  const entries = await io.fsPromises.readdir("/virtual/dir");
  assert.deepEqual(entries, ["a.ts", "b.ts"]);
  await io.fsPromises.access("/virtual/config.json");

  // DB / D1 / R2 Proxy stub
  const db = io.createClientProxy("d1");
  const rows = await db.prepare("SELECT * FROM users WHERE id = ?").bind("u_1").all();
  assert.equal(rows.success, true);
  assert.ok(Array.isArray(rows.results));

  const r2 = io.createClientProxy("r2");
  const obj = await r2.get("avatars/u_1.png");
  assert.equal(obj.key, "avatars/u_1.png");
  const list = await r2.list({ prefix: "avatars/" });
  assert.equal(list.truncated, false);

  const stats = io.getStats();
  assert.equal(stats.byKind.fetch.count, 1);
  assert.equal(stats.byKind.fetch.totalLatencyMs, 15);
  assert.equal(stats.byKind.fs.count, 4);
  assert.equal(stats.byKind.fs.totalLatencyMs, 8);
  assert.equal(stats.byKind.db.count, 3);
  assert.equal(stats.byKind.db.totalLatencyMs, 15);
  assert.equal(stats.totalIoOps, 8);
  assert.equal(stats.totalLatencyMs, 38);
});

test("profileTarget distinguishes O(N) serial await waterfall from O(1) Promise.all and matches setTimeout ground truth", async () => {
  const src = `
    export async function fetchSerial(ids: string[]) {
      const results = [];
      for (const id of ids) {
        const res = await fetch("https://svc.internal/item/" + id);
        const data = await res.json();
        results.push(data.id ?? id);
      }
      return results;
    }

    export async function fetchParallel(ids: string[]) {
      const results = await Promise.all(
        ids.map(async (id) => {
          const res = await fetch("https://svc.internal/item/" + id);
          const data = await res.json();
          return data.id ?? id;
        }),
      );
      return results;
    }
  `;

  const rttMs = 8;
  const serialProfile = await profileTarget({
    sourceText: src,
    filename: "waterfall-vs-parallel.ts",
    exportName: "fetchSerial",
    ioBoundary: { defaultRttMs: rttMs },
    initialInput: ["id_0", "id_1"],
    scaleSymbolicInput: (_tmpl, n) => Array.from({ length: n }, (_, i) => `id_${i}`),
    smallNs: [4, 8, 16],
    largeN: 64,
    maxSteps: 6,
    calibrationDurationMs: 40,
  });

  const parallelProfile = await profileTarget({
    sourceText: src,
    filename: "waterfall-vs-parallel.ts",
    exportName: "fetchParallel",
    ioBoundary: { defaultRttMs: rttMs },
    initialInput: ["id_0", "id_1"],
    scaleSymbolicInput: (_tmpl, n) => Array.from({ length: n }, (_, i) => `id_${i}`),
    smallNs: [4, 8, 16],
    largeN: 64,
    maxSteps: 6,
    calibrationDurationMs: 40,
  });

  // Serial waterfall assertions
  assert.equal(serialProfile.ioBreakdown.ioPattern, "serial-waterfall");
  assert.equal(serialProfile.ioBreakdown.serialAwaitDepth, 16);
  assert.equal(serialProfile.ioBreakdown.parallelBatches, 0);
  assert.ok(
    Math.abs(serialProfile.ioBreakdown.ioAlpha - 1.0) < 0.05,
    `expected serial ioAlpha ≈ 1.0, got ${serialProfile.ioBreakdown.ioAlpha}`,
  );
  assert.ok(
    Math.abs(serialProfile.ioBreakdown.wallAlpha - 1.0) < 0.05,
    `expected serial wallAlpha ≈ 1.0, got ${serialProfile.ioBreakdown.wallAlpha}`,
  );
  assert.ok(
    Math.abs(serialProfile.ioBreakdown.predictedIoWallMs - 64 * rttMs) < 1,
    `expected serial predictedIoWallMs ≈ ${64 * rttMs}, got ${serialProfile.ioBreakdown.predictedIoWallMs}`,
  );

  // Parallel Promise.all assertions
  assert.equal(parallelProfile.ioBreakdown.ioPattern, "parallel-batched");
  assert.equal(parallelProfile.ioBreakdown.serialAwaitDepth, 1);
  assert.equal(parallelProfile.ioBreakdown.parallelBatches, 1);
  assert.equal(parallelProfile.ioBreakdown.ioAlpha, 0);
  assert.ok(
    Math.abs(parallelProfile.ioBreakdown.ioOpsAlpha - 1.0) < 0.05,
    `expected parallel ioOpsAlpha ≈ 1.0, got ${parallelProfile.ioBreakdown.ioOpsAlpha}`,
  );
  assert.ok(
    parallelProfile.ioBreakdown.wallAlpha < 0.25,
    `expected parallel wallAlpha < 0.25, got ${parallelProfile.ioBreakdown.wallAlpha}`,
  );
  assert.equal(parallelProfile.ioBreakdown.predictedIoWallMs, rttMs);

  // Validate both emitted .cpuprofile payloads
  assert.equal(validateCpuProfile(serialProfile.cpuProfile).valid, true);
  assert.equal(validateCpuProfile(parallelProfile.cpuProfile).valid, true);

  // Ground-truth check with real setTimeout RTTs at N=6 vs N=18
  const realDelayedFetch = (delayMs) => async (id) => {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return { id };
  };
  const gtFetch = realDelayedFetch(rttMs);

  const tS1 = performance.now();
  for (let i = 0; i < 6; i++) await gtFetch(`id_${i}`);
  const gtSerial6 = performance.now() - tS1;

  const tS2 = performance.now();
  for (let i = 0; i < 18; i++) await gtFetch(`id_${i}`);
  const gtSerial18 = performance.now() - tS2;
  const gtSerialAlpha = Math.log(gtSerial18 / gtSerial6) / Math.log(18 / 6);

  const tP1 = performance.now();
  await Promise.all(Array.from({ length: 6 }, (_, i) => gtFetch(`id_${i}`)));
  const gtPar6 = performance.now() - tP1;

  const tP2 = performance.now();
  await Promise.all(Array.from({ length: 18 }, (_, i) => gtFetch(`id_${i}`)));
  const gtPar18 = performance.now() - tP2;
  const gtParAlpha = Math.log(gtPar18 / gtPar6) / Math.log(18 / 6);

  assert.ok(
    Math.abs(serialProfile.ioBreakdown.wallAlpha - gtSerialAlpha) < 0.25,
    `serial wallAlpha ${serialProfile.ioBreakdown.wallAlpha} vs ground truth ${gtSerialAlpha.toFixed(3)}`,
  );
  assert.ok(
    Math.abs(parallelProfile.ioBreakdown.wallAlpha - gtParAlpha) < 0.25,
    `parallel wallAlpha ${parallelProfile.ioBreakdown.wallAlpha} vs ground truth ${gtParAlpha.toFixed(3)}`,
  );
});

test("profileTarget models chunked Promise.all batches and fs/promises disk I/O accurately", async () => {
  const src = `
    import fs from "node:fs/promises";

    export async function readFilesChunked(paths: string[]) {
      const chunkSize = 4;
      const out = [];
      for (let i = 0; i < paths.length; i += chunkSize) {
        const chunk = paths.slice(i, i + chunkSize);
        const contents = await Promise.all(chunk.map((p) => fs.readFile(p, "utf8")));
        out.push(...contents);
      }
      return out;
    }
  `;

  const res = await profileTarget({
    sourceText: src,
    filename: "chunked-fs.ts",
    exportName: "readFilesChunked",
    ioBoundary: { defaultDiskMs: 3 },
    initialInput: ["/a.txt", "/b.txt", "/c.txt", "/d.txt"],
    scaleSymbolicInput: (_tmpl, n) => Array.from({ length: n }, (_, i) => `/f_${i}.txt`),
    smallNs: [8, 16, 32],
    largeN: 128,
    maxSteps: 6,
    calibrationDurationMs: 40,
  });

  assert.equal(res.ioBreakdown.ioPattern, "chunked-parallel");
  assert.equal(res.ioBreakdown.totalIoOps, 32);
  assert.equal(res.ioBreakdown.byKind.fs.count, 32);
  assert.equal(res.ioBreakdown.serialAwaitDepth, 8, "32 files / chunkSize 4 = 8 serial waves");
  assert.equal(res.ioBreakdown.parallelBatches, 8);
  assert.equal(res.ioBreakdown.calIoWallMs, 24, "8 waves * 3ms disk = 24ms");
  assert.ok(Math.abs(res.ioBreakdown.ioAlpha - 1.0) < 0.05);
  assert.ok(Math.abs(res.ioBreakdown.predictedIoWallMs - 96) < 1, "128/4 * 3ms = 96ms");
});

test("concolicSearchAsync discovers hidden async I/O slow path over fast-return path", async () => {
  const src = `
    export async function loadReport(opts: { mode: string; ids: string[] }) {
      if (opts.mode !== "deep") {
        return [];
      }
      const rows = [];
      for (const id of opts.ids) {
        const res = await fetch("https://api.example.test/report/" + id);
        rows.push(await res.json());
      }
      return rows;
    }
  `;

  const io = createIoBoundary({ defaultRttMs: 15 });
  const inst = loadInstrumentedModule(src, "report.ts", { ioBoundary: io });

  const search = await concolicSearchAsync(
    async (inp) => {
      inst.resetTrace();
      const t0 = performance.now();
      let ok = true;
      let error = null;
      try {
        await inst.exports.loadReport(inp);
      } catch (e) {
        ok = false;
        error = String(e?.message ?? e);
      }
      return { trace: inst.trace, ok, error, durationMs: performance.now() - t0 };
    },
    {
      initialInput: { mode: "fast", ids: ["r1", "r2", "r3"] },
      mutateFromBranch: (inp, branchId) => {
        const meta = inst.branchMeta.get(branchId);
        if (meta && meta.literals.includes("deep")) {
          return [{ ...inp, mode: "deep" }];
        }
        return [];
      },
      branchMeta: inst.branchMeta,
      maxSteps: 10,
    },
  );

  assert.equal(search.best.input.mode, "deep");
  assert.equal(search.best.totalIoOps, 3);
  assert.equal(search.best.maxClockMs, 45);
  assert.ok(search.best.cost > search.discovered[0].cost);
});

test("real multi-file async slice: prefetchEntitiesByKey (20+ modules) with symbolic DB Proxy", async () => {
  const fixture = createAsyncWorkspaceFixture();
  try {
    const io = createIoBoundary({ defaultDbMs: 5 });
    const repo = io.createClientProxy("repository", {
      disabledMethods: ["getEntitiesBatch"],
      methods: {
        getEntity: (entityType, entityId) => ({
          entity_type: entityType,
          entity_id: entityId,
          data: {},
        }),
      },
    });

    const res = await profileTarget({
      file: fixture.payloadPolicyFile,
      exportName: "prefetchEntitiesByKey",
      repoRoot: fixture.dir,
      ioBoundary: io,
      initialInput: makeMultiArg([
        repo,
        [
          { entityType: "person", entityId: "p_0" },
          { entityType: "person", entityId: "p_1" },
        ],
      ]),
      scaleSymbolicInput: (_tmpl, n) =>
        makeMultiArg([
          repo,
          Array.from({ length: n }, (_, i) => ({ entityType: "person", entityId: `p_${i}` })),
        ]),
      smallNs: [8, 16, 32],
      largeN: 256,
      maxSteps: 6,
      calibrationDurationMs: 50,
    });

    assert.equal(res.bundle.bundled, true);
    assert.ok(
      res.bundle.moduleCount >= 20,
      `expected >= 20 modules, got ${res.bundle.moduleCount}`,
    );
    assert.equal(res.ioBreakdown.ioPattern, "parallel-batched");
    assert.equal(res.ioBreakdown.serialAwaitDepth, 1);
    assert.equal(res.ioBreakdown.parallelBatches, 1);
    assert.equal(res.ioBreakdown.ioAlpha, 0);
    assert.ok(Math.abs(res.ioBreakdown.ioOpsAlpha - 1.0) < 0.05);
    assert.equal(res.ioBreakdown.predictedIoOps, 256);
    assert.equal(res.ioBreakdown.predictedIoWallMs, 5);
    assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
    assert.ok(
      res.projection.hotspots.some((h) => h.location?.includes("payloadPolicy.ts")),
      "expected source-mapped hotspot in payloadPolicy.ts",
    );
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("real multi-file async slice: findMediaBlobsLinkedToLiving bounded-concurrency worker pool", async () => {
  const fixture = createAsyncWorkspaceFixture();
  try {
    const io = createIoBoundary({ defaultDbMs: 5 });
    const repo = io.createClientProxy("repository", {
      disabledMethods: ["findMediaUrlsLinkedToLiving", "isMediaUrlLinkedToLivingPerson"],
      methods: {
        isMediaUrlLinkedToLiving: (_url) => true,
      },
    });

    const res = await profileTarget({
      file: fixture.mediaServiceFile,
      exportName: "findMediaBlobsLinkedToLiving",
      repoRoot: fixture.dir,
      ioBoundary: io,
      initialInput: makeMultiArg([repo, ["/media/a.jpg", "/media/b.jpg"]]),
      scaleSymbolicInput: (_tmpl, n) =>
        makeMultiArg([repo, Array.from({ length: n }, (_, i) => `/media/photo_${i}.jpg`)]),
      smallNs: [8, 16, 32],
      largeN: 128,
      maxSteps: 6,
      calibrationDurationMs: 50,
    });

    assert.equal(res.bundle.bundled, true);
    assert.ok(
      res.bundle.moduleCount >= 20,
      `expected >= 20 modules, got ${res.bundle.moduleCount}`,
    );
    assert.equal(res.ioBreakdown.totalIoOps, 32);
    assert.equal(res.ioBreakdown.parallelBatches, 1);
    assert.ok(
      res.ioBreakdown.serialAwaitDepth < 32,
      `bounded concurrency should reduce serial depth below 32, got ${res.ioBreakdown.serialAwaitDepth}`,
    );
    assert.ok(
      res.ioBreakdown.calIoWallMs < 32 * 5,
      `bounded concurrency should reduce wall time below serial 160ms, got ${res.ioBreakdown.calIoWallMs}ms`,
    );
    assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});
