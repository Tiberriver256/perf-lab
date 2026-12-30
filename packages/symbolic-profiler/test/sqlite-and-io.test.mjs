import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  PLAN_CLASSIFICATIONS,
  classifyQueryPlan,
  createSqliteBackedDbProxy,
  createSqlitePlanAuditor,
  extractDdlStatements,
  loadMigrationsFromDir,
  recommendIndexesForQuery,
} from "../src/sqlite-plan-auditor.mjs";

import {
  computePriorWeightedRisk,
  createByteWeightedIoModel,
  inferCardinalityPrior,
  trackPayloadPressure,
} from "../src/payload-and-cardinality.mjs";

const SAMPLE_MIGRATION_SQL = `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL,
    org_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT,
    ts INTEGER NOT NULL
  );

  CREATE INDEX idx_events_user_ts ON events(user_id, ts);
`;

// ============================================================================
// Blind Spot #2: Real SQLite Query-Plan Auditor
// ============================================================================

test("SQLite auditor classifies FULL_TABLE_SCAN, INDEX_SEARCH, COVERING_INDEX, TEMP_B_TREE, and SUBQUERY_SCAN via real EXPLAIN QUERY PLAN", () => {
  const auditor = createSqlitePlanAuditor({ migrationsSql: SAMPLE_MIGRATION_SQL });
  try {
    // 1. Missing index -> FULL_TABLE_SCAN
    const scan = auditor.auditQuery("SELECT * FROM events WHERE kind = ?", ["click"]);
    assert.equal(scan.classification, PLAN_CLASSIFICATIONS.FULL_TABLE_SCAN);
    assert.ok(scan.tablesScanned.includes("events"));
    assert.ok(scan.riskScore >= 80, `expected high riskScore, got ${scan.riskScore}`);
    assert.equal(scan.riskLevel, "critical");
    assert.ok(
      scan.recommendations.some((r) => r.sql && /CREATE INDEX.*ON events\(kind\)/i.test(r.sql)),
      `expected CREATE INDEX recommendation for events(kind), got ${JSON.stringify(scan.recommendations)}`,
    );

    // 2. Indexed lookup -> INDEX_SEARCH
    const indexed = auditor.auditQuery("SELECT * FROM events WHERE user_id = ?", [42]);
    assert.equal(indexed.classification, PLAN_CLASSIFICATIONS.INDEX_SEARCH);
    assert.ok(indexed.indexesUsed.includes("idx_events_user_ts"));
    assert.ok(indexed.riskScore <= 20, `expected low riskScore, got ${indexed.riskScore}`);
    assert.equal(indexed.riskLevel, "low");
    assert.equal(indexed.complexityClass, "O(log N)");

    // 3. Covering index -> COVERING_INDEX
    const covering = auditor.auditQuery("SELECT user_id, ts FROM events WHERE user_id = ?", [42]);
    assert.equal(covering.classification, PLAN_CLASSIFICATIONS.COVERING_INDEX);
    assert.ok(covering.indexesUsed.includes("idx_events_user_ts"));
    assert.ok(covering.riskScore <= 10);
    assert.equal(covering.riskLevel, "low");

    // 4. Temp B-tree for ORDER BY on indexed filter -> TEMP_B_TREE
    const tempBTree = auditor.auditQuery(
      "SELECT * FROM events WHERE user_id = ? ORDER BY kind DESC",
      [42],
    );
    assert.ok(tempBTree.classifications.includes(PLAN_CLASSIFICATIONS.TEMP_B_TREE));
    assert.equal(tempBTree.classification, PLAN_CLASSIFICATIONS.TEMP_B_TREE);
    assert.ok(tempBTree.riskScore >= 50);

    // 5. Subquery -> SUBQUERY_SCAN
    const subquery = auditor.auditQuery(
      "SELECT user_id, ts FROM events WHERE user_id IN (SELECT id FROM users WHERE org_id = ?)",
      ["acme"],
    );
    assert.ok(
      subquery.classifications.includes(PLAN_CLASSIFICATIONS.SUBQUERY_SCAN),
      `expected SUBQUERY_SCAN in ${JSON.stringify(subquery.classifications)} (${JSON.stringify(subquery.details)})`,
    );

    // 6. Applying the concrete recommendation fixes the FULL_TABLE_SCAN!
    const fixSql = scan.recommendations[0].sql;
    auditor.db.exec(fixSql);
    const afterFix = auditor.auditQuery("SELECT * FROM events WHERE kind = ?", ["click"]);
    assert.equal(afterFix.classification, PLAN_CLASSIFICATIONS.INDEX_SEARCH);
    assert.ok(afterFix.riskScore < scan.riskScore);
  } finally {
    auditor.close();
  }
});

test("classifyQueryPlan handles REUSE LIST SUBQUERY, automatic covering index, and nested full-table scans", () => {
  const reuseSubquery = classifyQueryPlan(
    [
      {
        id: 3,
        parent: 0,
        notused: 0,
        detail: "SEARCH events USING INDEX idx_events_user_ts (user_id=?)",
      },
      { id: 7, parent: 0, notused: 0, detail: "REUSE LIST SUBQUERY 1" },
    ],
    "SELECT * FROM events WHERE user_id IN (SELECT id FROM users)",
  );
  assert.equal(reuseSubquery.classification, PLAN_CLASSIFICATIONS.SUBQUERY_SCAN);
  assert.ok(reuseSubquery.riskScore >= 70);

  const autoIndex = classifyQueryPlan(
    [
      {
        id: 4,
        parent: 0,
        notused: 0,
        detail: "SEARCH users USING AUTOMATIC COVERING INDEX (org_id=?)",
      },
    ],
    "SELECT * FROM users WHERE org_id = ?",
  );
  assert.equal(autoIndex.classification, PLAN_CLASSIFICATIONS.TEMP_B_TREE);
  assert.ok(autoIndex.riskScore >= 60);

  const nestedScans = classifyQueryPlan(
    [
      { id: 2, parent: 0, notused: 0, detail: "SCAN users" },
      { id: 4, parent: 0, notused: 0, detail: "SCAN events" },
    ],
    "SELECT * FROM users u JOIN events e ON u.email = e.payload",
  );
  assert.equal(nestedScans.classification, PLAN_CLASSIFICATIONS.FULL_TABLE_SCAN);
  assert.equal(nestedScans.complexityClass, "O(N^2)");
  assert.equal(nestedScans.riskScore, 100);
});

test("loadMigrationsFromDir loads ordered .sql files from disk and audits against them", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-auditor-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "001_init.sql"),
      `-- initial schema\nCREATE TABLE items (id INTEGER PRIMARY KEY, slug TEXT, status TEXT);\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "002_indexes.sql"),
      `CREATE UNIQUE INDEX idx_items_slug ON items(slug);\n`,
    );

    const loaded = loadMigrationsFromDir(tmpDir);
    assert.equal(loaded.files.length, 2);
    assert.equal(loaded.statements.length, 2);
    assert.equal(extractDdlStatements(loaded.sql).length, 2);

    const auditor = createSqlitePlanAuditor({ migrationsDir: tmpDir });
    try {
      const bySlug = auditor.auditQuery("SELECT * FROM items WHERE slug = ?", ["abc"]);
      const byStatus = auditor.auditQuery("SELECT * FROM items WHERE status = ?", ["open"]);
      assert.equal(bySlug.classification, PLAN_CLASSIFICATIONS.INDEX_SEARCH);
      assert.equal(byStatus.classification, PLAN_CLASSIFICATIONS.FULL_TABLE_SCAN);
      const report = auditor.getReport();
      assert.equal(report.totalQueries, 2);
      assert.equal(report.byClassification.INDEX_SEARCH, 1);
      assert.equal(report.byClassification.FULL_TABLE_SCAN, 1);
      assert.equal(report.highRiskQueries.length, 1);
      assert.ok(report.recommendations.length >= 1);
    } finally {
      auditor.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createSqliteBackedDbProxy executes real in-memory SQLite queries and returns results + plan diagnostics", () => {
  const proxy = createSqliteBackedDbProxy(SAMPLE_MIGRATION_SQL);
  try {
    proxy.transaction((tx) => {
      tx.prepare("INSERT INTO users (id, email, org_id, created_at) VALUES (?, ?, ?, ?)").run(
        1,
        "alice@example.com",
        "org1",
        1000,
      );
      tx.prepare("INSERT INTO events (id, user_id, kind, payload, ts) VALUES (?, ?, ?, ?, ?)").run(
        10,
        1,
        "click",
        "{}",
        2000,
      );
      tx.prepare("INSERT INTO events (id, user_id, kind, payload, ts) VALUES (?, ?, ?, ?, ?)").run(
        11,
        1,
        "view",
        "{}",
        2001,
      );
    });

    // Indexed query returns real rows + low-risk INDEX_SEARCH plan
    const indexedRes = proxy.query("SELECT * FROM events WHERE user_id = ? ORDER BY ts ASC", [1]);
    assert.equal(indexedRes.rows.length, 2);
    assert.equal(indexedRes.rows[0].kind, "click");
    assert.equal(indexedRes.plan.classification, PLAN_CLASSIFICATIONS.INDEX_SEARCH);

    // Unindexed query returns real rows + high-risk FULL_TABLE_SCAN plan + index recommendation
    const scanRes = proxy.query("SELECT * FROM events WHERE kind = ?", ["view"]);
    assert.equal(scanRes.rows.length, 1);
    assert.equal(scanRes.rows[0].id, 11);
    assert.equal(scanRes.plan.classification, PLAN_CLASSIFICATIONS.FULL_TABLE_SCAN);
    assert.ok(scanRes.plan.recommendations.length > 0);

    // prepare().bind().get() D1-style interface also works
    const single = proxy.prepare("SELECT email FROM users WHERE id = ?").bind(1).get();
    assert.equal(single.email, "alice@example.com");

    const diag = proxy.getDiagnostics();
    assert.ok(diag.totalQueries >= 4);
    assert.ok(diag.byClassification.FULL_TABLE_SCAN >= 1);
    assert.ok(diag.highRiskQueries.length >= 1);
  } finally {
    proxy.close();
  }
});

test("auditor.wrapDatabase intercepts queries on an external DatabaseSync instance", () => {
  const realDb = new DatabaseSync(":memory:");
  realDb.exec(SAMPLE_MIGRATION_SQL);
  realDb.exec("INSERT INTO users (id, email, org_id, created_at) VALUES (1, 'a@b.com', 'o1', 1)");

  const auditor = createSqlitePlanAuditor({ migrationsSql: SAMPLE_MIGRATION_SQL });
  try {
    const wrapped = auditor.wrapDatabase(realDb);
    const rows = wrapped.prepare("SELECT * FROM users WHERE email = ?").all("a@b.com");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].org_id, "o1");

    const report = auditor.getReport();
    assert.equal(report.totalQueries, 1);
    assert.equal(report.queries[0].classification, PLAN_CLASSIFICATIONS.FULL_TABLE_SCAN);
    assert.ok(
      recommendIndexesForQuery(
        "SELECT * FROM users WHERE email = ?",
        report.queries[0].planRows,
      ).some((r) => /ON users\(email\)/i.test(r.sql)),
    );
  } finally {
    auditor.close();
    realDb.close();
  }
});

// ============================================================================
// Blind Spot #4: Byte-Size & Memory-Pressure Scaling
// ============================================================================

test("createByteWeightedIoModel models subprocess spawn cost, quadratic Buffer.concat, JSON serde, and 512 MiB fs.readFile OOM risk", () => {
  const model = createByteWeightedIoModel();
  assert.equal(model.config.spawnCostMs, 25);
  assert.equal(model.config.copyNsPerByte, 0.25);
  assert.equal(model.config.jsonSerdeNsPerByte, 2.0);
  assert.equal(model.config.oomThresholdBytes, 256 * 1024 * 1024);

  // Subprocess spawn cost: 10 spawns * 25 ms = 250 ms
  assert.equal(model.estimateSpawnMs(10), 250);
  const spawnOp = model.estimateOperation({ kind: "spawn", count: 4, bytes: 1024 * 1024 });
  assert.ok(spawnOp.costMs > 100);

  // 512 MiB fs.readFile exceeds 256 MiB OOM threshold
  const hugeRead = model.estimateReadFile({ fileBytes: 512 * 1024 * 1024 });
  assert.equal(hugeRead.oomRisk, true);
  assert.equal(hugeRead.severity, "critical");
  assert.equal(hugeRead.oomRatio, 2);
  assert.ok(hugeRead.recommendation && /Stream/i.test(hugeRead.recommendation));

  // Safe 1 MiB read does not trigger OOM
  const smallRead = model.estimateReadFile({ fileBytes: 1024 * 1024 });
  assert.equal(smallRead.oomRisk, false);
  assert.equal(smallRead.severity, "low");

  // Quadratic Buffer.concat: 1000 chunks of 16 KiB -> ~8 GB copied!
  const quad = model.estimateQuadraticConcat({ chunkBytes: 16 * 1024, numChunks: 1000 });
  assert.equal(quad.finalBytes, 16 * 1024 * 1000);
  assert.equal(quad.totalCopiedBytes, (16 * 1024 * 1000 * 1001) / 2);
  assert.ok(quad.costMs > 1500, `expected >1500ms copy cost, got ${quad.costMs}`);
  assert.ok(quad.recommendation);

  // JSON serde: 100 MB at 2.0 ns/byte = 200 ms
  assert.equal(model.estimateJsonSerdeMs(100_000_000), 200);
});

test("trackPayloadPressure detects quadratic Buffer.concat vs linear concat and projects OOM risk", () => {
  const chunkSize = 256;

  // Quadratic repeated Buffer.concat in a loop
  const quadReport = trackPayloadPressure({
    byteSizes: [4096, 8192, 16384, 32768],
    runAtBytes: (bytes, tracker) => {
      const numChunks = Math.max(1, Math.floor(bytes / chunkSize));
      const chunk = Buffer.alloc(chunkSize, 0x61);
      let acc = Buffer.alloc(0);
      for (let i = 0; i < numChunks; i++) {
        acc = Buffer.concat([acc, chunk]);
        tracker.recordCopy(acc.byteLength);
      }
      return acc;
    },
  });

  assert.equal(quadReport.samples.length, 4);
  assert.ok(
    quadReport.allocScaling.alpha >= 1.85,
    `expected quadratic alloc alpha >= 1.85, got ${quadReport.allocScaling.alpha}`,
  );
  assert.equal(quadReport.isQuadraticCopy, true);
  assert.ok(quadReport.findings.some((f) => f.code === "QUADRATIC_BUFFER_COPY"));

  // Linear single-pass Buffer.concat(chunks) + OOM projection at 512 MiB
  const linearReport = trackPayloadPressure({
    byteSizes: [4096, 8192, 16384, 32768],
    targetBytes: 512 * 1024 * 1024,
    runAtBytes: (bytes, tracker) => {
      const numChunks = Math.max(1, Math.floor(bytes / chunkSize));
      const chunks = [];
      for (let i = 0; i < numChunks; i++) {
        chunks.push(Buffer.alloc(chunkSize, 0x62));
      }
      const out = Buffer.concat(chunks);
      tracker.recordCopy(out.byteLength);
      tracker.recordRead(out.byteLength);
      return out;
    },
  });

  assert.ok(
    linearReport.allocScaling.alpha >= 0.9 && linearReport.allocScaling.alpha <= 1.15,
    `expected linear alloc alpha ~1.0, got ${linearReport.allocScaling.alpha}`,
  );
  assert.equal(linearReport.isQuadraticCopy, false);
  assert.equal(linearReport.projectedAtTarget.oomRisk, true);
  assert.equal(linearReport.oomRisk, true);
  assert.ok(linearReport.findings.some((f) => f.code === "OOM_RISK"));
});

test("trackPayloadPressure supports async runAtBytes callbacks and spawn tracking", async () => {
  const report = await trackPayloadPressure({
    byteSizes: [1024, 4096, 16384],
    runAtBytes: async (bytes, tracker) => {
      await Promise.resolve();
      tracker.recordSpawn(2);
      tracker.alloc(bytes);
      return Buffer.alloc(bytes);
    },
  });

  assert.equal(report.samples.length, 3);
  assert.equal(report.samples[0].spawns, 2);
  assert.ok(report.samples[0].modelCostMs >= 50);
  assert.ok(report.findings.some((f) => f.code === "SUBPROCESS_SPAWN_OVERHEAD"));
});

// ============================================================================
// Blind Spot #5: Domain Cardinality Priors
// ============================================================================

test("inferCardinalityPrior maps all domain buckets, compound names, and schemas accurately", () => {
  // 10000 bucket
  for (const name of [
    "events",
    "rows",
    "messages",
    "files",
    "logs",
    "segments",
    "audit_events",
    "traceSegments",
  ]) {
    const res = inferCardinalityPrior(name);
    assert.equal(res.priorN, 10000, `expected 10000 for ${name}, got ${res.priorN}`);
  }

  // 1000 bucket
  for (const name of ["users", "items", "records", "threads", "activeUsers", "db_records"]) {
    const res = inferCardinalityPrior(name);
    assert.equal(res.priorN, 1000, `expected 1000 for ${name}, got ${res.priorN}`);
  }

  // 20 bucket
  for (const name of ["plugins", "tabs", "hosts", "branches", "installedPlugins", "git_branches"]) {
    const res = inferCardinalityPrior(name);
    assert.equal(res.priorN, 20, `expected 20 for ${name}, got ${res.priorN}`);
  }

  // 4 bucket
  for (const name of [
    "platforms",
    "themes",
    "locales",
    "modes",
    "supportedLocales",
    "color_themes",
  ]) {
    const res = inferCardinalityPrior(name);
    assert.equal(res.priorN, 4, `expected 4 for ${name}, got ${res.priorN}`);
  }

  // Default 200 bucket
  assert.equal(inferCardinalityPrior("widgets").priorN, 200);
  assert.equal(inferCardinalityPrior("payload").priorN, 200);
  assert.equal(inferCardinalityPrior("").priorN, 200);

  // Head-noun precedence in compound identifiers
  assert.equal(inferCardinalityPrior("userEvents").priorN, 10000);
  assert.equal(inferCardinalityPrior("pluginThemes").priorN, 4);

  // Schema overrides: enum, maxItems, explicit priorN, title fallback
  assert.equal(inferCardinalityPrior("color", { enum: ["light", "dark", "hc"] }).priorN, 3);
  assert.equal(inferCardinalityPrior("custom", { maxItems: 50 }).priorN, 50);
  assert.equal(inferCardinalityPrior("custom", { priorN: 50000 }).priorN, 50000);
  assert.equal(inferCardinalityPrior("data", { title: "AuditLogs" }).priorN, 10000);
});

test("computePriorWeightedRisk separates critical O(N^2) on events from harmless O(N^2) on themes", () => {
  // Same quadratic calibration: alpha=2.0, calMs=0.5ms at calN=16
  const themesRisk = computePriorWeightedRisk({
    alpha: 2.0,
    calMs: 0.5,
    calN: 16,
    priorN: inferCardinalityPrior("themes").priorN, // 4
  });

  const eventsRisk = computePriorWeightedRisk({
    alpha: 2.0,
    calMs: 0.5,
    calN: 16,
    priorN: inferCardinalityPrior("events").priorN, // 10000
  });

  assert.ok(
    themesRisk.projectedMs < 0.1,
    `expected tiny projectedMs for themes, got ${themesRisk.projectedMs}`,
  );
  assert.equal(themesRisk.riskTier, "low");
  assert.equal(themesRisk.isActionable, false);

  assert.ok(
    eventsRisk.projectedMs > 100_000,
    `expected massive projectedMs for events, got ${eventsRisk.projectedMs}`,
  );
  assert.equal(eventsRisk.riskTier, "critical");
  assert.equal(eventsRisk.isActionable, true);
  assert.ok(eventsRisk.riskScore > themesRisk.riskScore * 5);

  // Auto-infers priorN from name when priorN is omitted
  const autoPluginsRisk = computePriorWeightedRisk({
    alpha: 1.0,
    calMs: 2.0,
    calN: 10,
    name: "plugins",
  });
  assert.equal(autoPluginsRisk.priorN, 20);
  assert.equal(autoPluginsRisk.projectedMs, 4);
  assert.equal(autoPluginsRisk.riskTier, "low");
});
