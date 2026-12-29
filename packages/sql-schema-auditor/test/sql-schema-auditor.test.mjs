import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { analyzeSqlSchema, parseSchemaDdl } from "../src/index.mjs";

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-sql-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("parseSchemaDdl extracts primary keys, unique columns, and index leading columns", () => {
  const schema = parseSchemaDdl(`
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      status TEXT NOT NULL,
      slug TEXT UNIQUE,
      created_at INTEGER
    );
    CREATE INDEX idx_threads_org_created ON threads(org_id, created_at DESC);
    CREATE TABLE memberships (
      org_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT,
      PRIMARY KEY (org_id, user_id)
    );
  `);

  const threads = schema.get("threads");
  assert.ok(threads);
  assert.ok(threads.primaryKeys.has("id"));
  assert.ok(threads.indexedLeadingCols.has("id"));
  assert.ok(threads.indexedLeadingCols.has("slug"));
  assert.ok(threads.indexedLeadingCols.has("org_id"));
  assert.ok(!threads.indexedLeadingCols.has("created_at"));
  assert.ok(threads.allIndexedCols.has("created_at"));
  assert.ok(!threads.indexedLeadingCols.has("status"));

  const memberships = schema.get("memberships");
  assert.ok(memberships);
  assert.ok(memberships.primaryKeys.has("org_id"));
  assert.ok(!memberships.indexedLeadingCols.has("user_id"));
  assert.ok(memberships.allIndexedCols.has("user_id"));
});

test("detects unindexed-where-column, non-leading index column, and leading-wildcard-like while skipping indexed queries", () => {
  withTempRepo(
    {
      "migrations/001_init.sql": `
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL,
          status TEXT NOT NULL,
          title TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_threads_org_created ON threads(org_id, created_at);
      `,
      "src/queries.ts": `
export async function badQueries(db: any) {
  // Unindexed column
  await db.prepare("SELECT * FROM threads WHERE status = ?").bind("open").all();
  // Non-leading composite index column
  await db.prepare("SELECT * FROM threads WHERE created_at = ?").bind(123).all();
  // Leading-wildcard LIKE on indexed column
  await db.prepare("SELECT * FROM threads WHERE org_id LIKE '%abc'").all();
}

export async function goodQueries(db: any) {
  // Primary key
  await db.prepare("SELECT * FROM threads WHERE id = ?").bind("t1").first();
  // Leading index column
  await db.prepare("SELECT * FROM threads WHERE org_id = ? AND status = ?").bind("o1", "open").all();
  // Built-in rowid
  await db.prepare("SELECT * FROM threads WHERE rowid = ?").bind(1).first();
  // Unknown table (not in schema)
  await db.prepare("SELECT * FROM external_logs WHERE status = ?").bind("err").all();
}
`,
    },
    (dir) => {
      const res = analyzeSqlSchema({ rootDir: dir });
      assert.equal(res.summary.tablesDiscovered, 1);

      const unindexed = res.findings.filter((f) => f.rule === "unindexed-where-column");
      assert.equal(unindexed.length, 2);
      assert.ok(unindexed.every((f) => f.fn === "badQueries"));

      const wildcard = res.findings.filter((f) => f.rule === "leading-wildcard-like");
      assert.equal(wildcard.length, 1);
      assert.equal(wildcard[0].fn, "badQueries");
    }
  );
});

test("detects unindexed-json-each in FROM, JOIN, and EXISTS", () => {
  withTempRepo(
    {
      "src/tags.ts": `
export async function findByTag(db: any, tag: string) {
  return db.prepare(\`
    SELECT p.id FROM posts p, json_each(p.tags) AS t WHERE t.value = ?
  \`).bind(tag).all();
}

export async function findByTagExists(db: any, tag: string) {
  return db.prepare(\`
    SELECT id FROM posts WHERE EXISTS (SELECT 1 FROM json_each(posts.tags) WHERE value = ?)
  \`).bind(tag).all();
}
`,
    },
    (dir) => {
      const res = analyzeSqlSchema({ rootDir: dir });
      const jsonEach = res.findings.filter((f) => f.rule === "unindexed-json-each");
      assert.equal(jsonEach.length, 2);
      assert.ok(jsonEach.every((f) => f.severity === "high" && f.score === 90));
    }
  );
});

test("detects unbatched-sql-sequence for 3+ consecutive writes and writes in loops, skips batch/transaction", () => {
  withTempRepo(
    {
      "src/writes.ts": `
export async function consecutiveWrites(db: any) {
  await db.prepare("INSERT INTO logs (msg) VALUES (?)").bind("a").run();
  await db.prepare("INSERT INTO logs (msg) VALUES (?)").bind("b").run();
  await db.prepare("INSERT INTO logs (msg) VALUES (?)").bind("c").run();
}

export async function loopWrites(db: any, rows: string[]) {
  for (const row of rows) {
    await db.prepare("INSERT INTO logs (msg) VALUES (?)").bind(row).run();
  }
}

export async function safeBatched(db: any, rows: string[]) {
  await db.batch(rows.map((r) => db.prepare("INSERT INTO logs (msg) VALUES (?)").bind(r)));
}

export async function safeTransaction(db: any, rows: string[]) {
  await db.transaction(async () => {
    for (const row of rows) {
      await db.prepare("INSERT INTO logs (msg) VALUES (?)").bind(row).run();
    }
  });
}
`,
    },
    (dir) => {
      const res = analyzeSqlSchema({ rootDir: dir });
      const unbatched = res.findings.filter((f) => f.rule === "unbatched-sql-sequence");
      assert.equal(unbatched.length, 2);
      assert.deepEqual(
        unbatched.map((f) => f.fn).sort(),
        ["consecutiveWrites", "loopWrites"]
      );
    }
  );
});

test("detects repeated-same-table-select (3+ SELECTs in same function) and supports inline TS DDL + CLI", () => {
  withTempRepo(
    {
      "src/schema.ts": `
export const INIT_SQL = \`
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL
  );
\`;
`,
      "src/stats.ts": `
export async function getJobStats(db: any) {
  const pending = await db.prepare("SELECT COUNT(*) FROM jobs WHERE state = 'pending'").first();
  const running = await db.prepare("SELECT COUNT(*) FROM jobs WHERE state = 'running'").first();
  const failed = await db.prepare("SELECT COUNT(*) FROM jobs WHERE state = 'failed'").first();
  return { pending, running, failed };
}

export async function twoSelectsOnly(db: any) {
  const a = await db.prepare("SELECT * FROM jobs WHERE id = ?").bind("1").first();
  const b = await db.prepare("SELECT * FROM jobs WHERE id = ?").bind("2").first();
  return [a, b];
}
`,
    },
    (dir) => {
      const res = analyzeSqlSchema({ rootDir: dir });
      assert.equal(res.summary.tablesDiscovered, 1);

      const repeated = res.findings.filter((f) => f.rule === "repeated-same-table-select");
      assert.equal(repeated.length, 1);
      assert.equal(repeated[0].fn, "getJobStats");

      // Also verifies inline TS DDL was parsed so `jobs.state` is flagged as unindexed
      const unindexed = res.findings.filter((f) => f.rule === "unindexed-where-column");
      assert.equal(unindexed.length, 3);

      const cliPath = path.resolve(import.meta.dirname, "../src/cli.mjs");
      const out = execFileSync(process.execPath, [cliPath, dir, "--json", "--top", "10"], {
        encoding: "utf8",
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.summary.tablesDiscovered, 1);
      assert.ok(parsed.findings.length >= 4);
    }
  );
});
