import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const PLAN_CLASSIFICATIONS = Object.freeze({
  COVERING_INDEX: "COVERING_INDEX",
  INDEX_SEARCH: "INDEX_SEARCH",
  TEMP_B_TREE: "TEMP_B_TREE",
  SUBQUERY_SCAN: "SUBQUERY_SCAN",
  FULL_TABLE_SCAN: "FULL_TABLE_SCAN",
  OTHER: "OTHER",
});

const CLASSIFICATION_SEVERITY = {
  FULL_TABLE_SCAN: 5,
  SUBQUERY_SCAN: 4,
  TEMP_B_TREE: 3,
  INDEX_SEARCH: 2,
  COVERING_INDEX: 1,
  OTHER: 0,
};

const BASE_RISK_SCORE = {
  FULL_TABLE_SCAN: 85,
  SUBQUERY_SCAN: 70,
  TEMP_B_TREE: 55,
  INDEX_SEARCH: 15,
  COVERING_INDEX: 5,
  OTHER: 0,
};

/**
 * Strip SQL line (`-- ...`) and block (`/* ... *\/`) comments while preserving
 * string literals.
 */
function stripSqlComments(sql) {
  if (typeof sql !== "string") return "";
  let out = "";
  let i = 0;
  const len = sql.length;
  let inSingle = false;
  let inDouble = false;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (!inSingle && !inDouble && ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i++;
      continue;
    }
    if (!inSingle && !inDouble && ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Split a SQL script into individual statements, respecting quoted strings.
 */
function splitSqlStatements(sql) {
  const cleaned = stripSqlComments(sql);
  const statements = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
    } else if (ch === ";" && !inSingle && !inDouble) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

/**
 * Extract DDL statements (`CREATE TABLE`, `CREATE INDEX`, `ALTER TABLE`,
 * `CREATE VIEW`) from a SQL string or array of SQL strings.
 */
export function extractDdlStatements(sqlOrArray) {
  const inputs = Array.isArray(sqlOrArray)
    ? sqlOrArray
    : typeof sqlOrArray === "string"
      ? [sqlOrArray]
      : [];
  const ddl = [];
  const ddlPattern =
    /^\s*(?:CREATE\s+(?:TEMP(?:ORARY)?\s+|UNIQUE\s+)?(?:TABLE|INDEX|VIEW|VIRTUAL\s+TABLE)\b|ALTER\s+TABLE\b)/i;

  for (const chunk of inputs) {
    for (const stmt of splitSqlStatements(chunk)) {
      if (ddlPattern.test(stmt)) {
        ddl.push(stmt);
      }
    }
  }
  return ddl;
}

/**
 * Recursively load `.sql` migration files from a directory in deterministic
 * lexicographical order.
 */
export function loadMigrationsFromDir(dirPath, { extensions = [".sql"], recursive = true } = {}) {
  const resolved = path.resolve(dirPath);
  const extSet = new Set(extensions.map((e) => e.toLowerCase()));
  const files = [];

  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (recursive && !entry.name.startsWith(".") && entry.name !== "node_modules") {
          walk(fullPath);
        }
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (extSet.has(ext)) {
          files.push(fullPath);
        }
      }
    }
  }

  walk(resolved);
  const sqlChunks = files.map((f) => fs.readFileSync(f, "utf8"));
  const statements = extractDdlStatements(sqlChunks);
  return {
    dirPath: resolved,
    files,
    sql: sqlChunks.join("\n;\n"),
    statements,
  };
}

const SQL_KEYWORDS = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "AND",
  "OR",
  "NOT",
  "IN",
  "IS",
  "NULL",
  "TRUE",
  "FALSE",
  "ORDER",
  "BY",
  "GROUP",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "ASC",
  "DESC",
  "AS",
  "ON",
  "JOIN",
  "LEFT",
  "RIGHT",
  "INNER",
  "OUTER",
  "CROSS",
  "UNION",
  "ALL",
  "DISTINCT",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "LIKE",
  "GLOB",
  "BETWEEN",
  "EXISTS",
  "SET",
  "VALUES",
  "INTO",
  "UPDATE",
  "DELETE",
  "INSERT",
  "COLLATE",
  "NOCASE",
]);

function cleanIdent(raw) {
  return String(raw ?? "")
    .replace(/^["`[]|["`\]]$/g, "")
    .trim();
}

/**
 * Extract table-to-alias mappings and referenced columns from a SQL query
 * to synthesize concrete `CREATE INDEX` recommendations.
 */
function parseQueryClauses(sql) {
  const cleaned = stripSqlComments(sql).replace(/\s+/g, " ").trim();
  const aliasToTable = new Map();
  const tablesInOrder = [];

  // Match FROM/JOIN/UPDATE/DELETE FROM table [AS] alias
  const tableRefRegex =
    /\b(?:FROM|JOIN|UPDATE)\s+["`[]?([A-Za-z_][\w$]*)["`\]]?(?:\s+(?:AS\s+)?["`[]?([A-Za-z_][\w$]*)["`\]]?)?/gi;
  for (const m of cleaned.matchAll(tableRefRegex)) {
    const table = cleanIdent(m[1]);
    if (!table || SQL_KEYWORDS.has(table.toUpperCase())) continue;
    if (!tablesInOrder.includes(table)) tablesInOrder.push(table);
    aliasToTable.set(table.toLowerCase(), table);
    const maybeAlias = cleanIdent(m[2]);
    if (maybeAlias && !SQL_KEYWORDS.has(maybeAlias.toUpperCase())) {
      aliasToTable.set(maybeAlias.toLowerCase(), table);
    }
  }

  const equalityCols = new Map(); // table -> Set<col>
  const rangeCols = new Map(); // table -> Set<col>
  const sortCols = new Map(); // table -> Set<col>

  function addCol(map, table, col) {
    if (!table || !col) return;
    const upper = col.toUpperCase();
    if (SQL_KEYWORDS.has(upper) || upper === "ROWID" || upper === "_ROWID_" || upper === "OID") {
      return;
    }
    if (!map.has(table)) map.set(table, new Set());
    map.get(table).add(col);
  }

  const defaultTable = tablesInOrder[0] ?? null;

  function resolveRef(qualifier, col) {
    if (qualifier) {
      const resolved = aliasToTable.get(qualifier.toLowerCase());
      if (resolved) return { table: resolved, col };
    }
    return { table: defaultTable, col };
  }

  // Extract WHERE and JOIN ON sections
  const whereMatch = cleaned.match(
    /\bWHERE\b([\s\S]*?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|\bHAVING\b|$)/i,
  );
  const joinOnMatches = [
    ...cleaned.matchAll(
      /\bON\b([\s\S]*?)(?:\bWHERE\b|\bJOIN\b|\bLEFT\b|\bRIGHT\b|\bINNER\b|\bOUTER\b|\bCROSS\b|\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|$)/gi,
    ),
  ];

  const filterFragments = [];
  if (whereMatch) filterFragments.push(whereMatch[1]);
  for (const jm of joinOnMatches) filterFragments.push(jm[1]);

  for (const frag of filterFragments) {
    // Equality & IN predicates: [alias.]col = ... or [alias.]col IN (...) or [alias.]col IS ...
    const eqRegex =
      /(?:["`[]?([A-Za-z_][\w$]*)["`\]]?\.)?["`[]?([A-Za-z_][\w$]*)["`\]]?\s*(?:=|IN\s*\(|IS\s+(?:NOT\s+)?NULL)/gi;
    for (const m of frag.matchAll(eqRegex)) {
      const { table, col } = resolveRef(cleanIdent(m[1]), cleanIdent(m[2]));
      addCol(equalityCols, table, col);
    }

    // Range predicates: [alias.]col > / >= / < / <= / BETWEEN / LIKE
    const rangeRegex =
      /(?:["`[]?([A-Za-z_][\w$]*)["`\]]?\.)?["`[]?([A-Za-z_][\w$]*)["`\]]?\s*(?:>=|<=|<>|!=|>|<|\bBETWEEN\b|\bLIKE\b)/gi;
    for (const m of frag.matchAll(rangeRegex)) {
      const { table, col } = resolveRef(cleanIdent(m[1]), cleanIdent(m[2]));
      addCol(rangeCols, table, col);
    }
  }

  // Extract ORDER BY and GROUP BY columns
  const orderMatch = cleaned.match(/\bORDER\s+BY\b([\s\S]*?)(?:\bLIMIT\b|\bOFFSET\b|$)/i);
  const groupMatch = cleaned.match(
    /\bGROUP\s+BY\b([\s\S]*?)(?:\bHAVING\b|\bORDER\s+BY\b|\bLIMIT\b|$)/i,
  );
  for (const clause of [groupMatch?.[1], orderMatch?.[1]].filter(Boolean)) {
    for (const part of clause.split(",")) {
      const m = part
        .trim()
        .match(/^(?:["`[]?([A-Za-z_][\w$]*)["`\]]?\.)?["`[]?([A-Za-z_][\w$]*)["`\]]?/);
      if (m) {
        const { table, col } = resolveRef(cleanIdent(m[1]), cleanIdent(m[2]));
        addCol(sortCols, table, col);
      }
    }
  }

  return { tablesInOrder, equalityCols, rangeCols, sortCols };
}

/**
 * Generate concrete `CREATE INDEX` recommendations for a query based on its
 * `EXPLAIN QUERY PLAN` rows and SQL clauses.
 */
export function recommendIndexesForQuery(sql, planRows = []) {
  if (!sql || !Array.isArray(planRows) || planRows.length === 0) return [];

  const details = planRows.map((r) => String(r?.detail ?? ""));
  const scannedTables = new Set();
  let hasTempBTree = false;

  for (const detail of details) {
    const scanMatch = detail.match(
      /\bSCAN\s+(?:TABLE\s+)?["`[]?([A-Za-z_][\w$]*)["`\]]?(?:\s+AS\s+\w+)?/i,
    );
    if (
      scanMatch &&
      !/\bCONSTANT\s+ROW\b/i.test(detail) &&
      !/\bSCAN\s+SUBQUERY\b/i.test(detail) &&
      !/\bUSING\s+(?:COVERING\s+)?INDEX\b/i.test(detail)
    ) {
      scannedTables.add(scanMatch[1]);
    }
    const autoMatch = detail.match(
      /\bSEARCH\s+(?:TABLE\s+)?["`[]?([A-Za-z_][\w$]*)["`\]]?.*\bUSING\s+AUTOMATIC\b/i,
    );
    if (autoMatch) {
      scannedTables.add(autoMatch[1]);
      hasTempBTree = true;
    }
    if (/\bUSE\s+TEMP\s+B-TREE\b/i.test(detail)) {
      hasTempBTree = true;
    }
  }

  const parsed = parseQueryClauses(sql);
  const targetTables = new Set(scannedTables);
  if (hasTempBTree && targetTables.size === 0 && parsed.tablesInOrder.length > 0) {
    targetTables.add(parsed.tablesInOrder[0]);
  }

  const recommendations = [];
  const seenSql = new Set();

  for (const table of targetTables) {
    // Follow B-tree leftmost-prefix rule: equality columns first, then sort/range columns
    const orderedCols = [];
    const pushUnique = (set) => {
      if (!set) return;
      for (const c of set) {
        if (!orderedCols.includes(c)) orderedCols.push(c);
      }
    };
    pushUnique(parsed.equalityCols.get(table));
    pushUnique(parsed.sortCols.get(table));
    pushUnique(parsed.rangeCols.get(table));

    if (orderedCols.length > 0) {
      const idxName = `idx_${table}_${orderedCols.join("_")}`.toLowerCase();
      const ddl = `CREATE INDEX IF NOT EXISTS ${idxName} ON ${table}(${orderedCols.join(", ")});`;
      if (!seenSql.has(ddl)) {
        seenSql.add(ddl);
        recommendations.push({
          table,
          columns: orderedCols,
          sql: ddl,
          reason: scannedTables.has(table)
            ? `Eliminate FULL_TABLE_SCAN on ${table}`
            : `Eliminate TEMP_B_TREE sort/group on ${table}`,
        });
      }
    } else {
      recommendations.push({
        table,
        columns: [],
        sql: null,
        reason: `Unfiltered FULL_TABLE_SCAN on ${table}; add a selective WHERE predicate or keyset pagination (LIMIT)`,
      });
    }
  }

  return recommendations;
}

/**
 * Classify raw SQLite `EXPLAIN QUERY PLAN` rows into structured diagnostics:
 *   - `COVERING_INDEX`
 *   - `INDEX_SEARCH`
 *   - `TEMP_B_TREE`
 *   - `SUBQUERY_SCAN`
 *   - `FULL_TABLE_SCAN`
 *   - `OTHER`
 */
export function classifyQueryPlan(planRows = [], sql = "") {
  const normalizedRows = Array.isArray(planRows)
    ? planRows.map((r) => ({
        id: r?.id ?? 0,
        parent: r?.parent ?? 0,
        notused: r?.notused ?? 0,
        detail: String(r?.detail ?? ""),
      }))
    : [];

  const details = normalizedRows.map((r) => r.detail);
  const matchedSet = new Set();
  const tablesScanned = [];
  const indexesUsed = [];
  let fullScanCount = 0;
  let hasCorrelatedSubquery = false;
  let hasAutomaticIndex = false;

  for (const detail of details) {
    // 1. Subquery / materialization / co-routine
    if (
      /\b(?:REUSE\s+)?(?:CORRELATED\s+)?(?:LIST\s+|SCALAR\s+)?SUBQUERY\b/i.test(detail) ||
      /\bSCAN\s+SUBQUERY\b/i.test(detail) ||
      /\bCO-ROUTINE\b/i.test(detail) ||
      /\bMATERIALIZE\b/i.test(detail)
    ) {
      matchedSet.add(PLAN_CLASSIFICATIONS.SUBQUERY_SCAN);
      if (/\bCORRELATED\b/i.test(detail)) hasCorrelatedSubquery = true;
    }

    // 2. Temp B-tree or automatic ephemeral index
    if (
      /\bUSE\s+TEMP\s+B-TREE\b/i.test(detail) ||
      /\bUSING\s+AUTOMATIC\s+(?:PARTIAL\s+)?COVERING\s+INDEX\b/i.test(detail)
    ) {
      matchedSet.add(PLAN_CLASSIFICATIONS.TEMP_B_TREE);
      if (/\bUSING\s+AUTOMATIC\b/i.test(detail)) hasAutomaticIndex = true;
      continue;
    }

    // 3. Covering index (non-automatic)
    const coveringMatch = detail.match(
      /\bUSING\s+COVERING\s+INDEX\s+["`[]?([A-Za-z_][\w$]*)["`\]]?/i,
    );
    if (coveringMatch) {
      matchedSet.add(PLAN_CLASSIFICATIONS.COVERING_INDEX);
      if (!indexesUsed.includes(coveringMatch[1])) indexesUsed.push(coveringMatch[1]);
      continue;
    }

    // 4. Index search / primary key lookup
    const indexSearchMatch = detail.match(
      /\bSEARCH\s+(?:TABLE\s+)?["`[]?([A-Za-z_][\w$]*)["`\]]?(?:\s+AS\s+\w+)?\s+USING\s+(?:INDEX\s+["`[]?([A-Za-z_][\w$]*)["`\]]?|INTEGER\s+PRIMARY\s+KEY|PRIMARY\s+KEY)/i,
    );
    if (indexSearchMatch) {
      matchedSet.add(PLAN_CLASSIFICATIONS.INDEX_SEARCH);
      const idxName = indexSearchMatch[2] || "PRIMARY_KEY";
      if (!indexesUsed.includes(idxName)) indexesUsed.push(idxName);
      continue;
    }

    // 5. Full table scan (`SCAN <table>` without index, excluding constant row & subquery)
    const scanMatch = detail.match(
      /\bSCAN\s+(?:TABLE\s+)?["`[]?([A-Za-z_][\w$]*)["`\]]?(?:\s+AS\s+\w+)?/i,
    );
    if (
      scanMatch &&
      !/\bCONSTANT\s+ROW\b/i.test(detail) &&
      !/\bSCAN\s+SUBQUERY\b/i.test(detail) &&
      !/\bUSING\s+(?:COVERING\s+)?INDEX\b/i.test(detail)
    ) {
      matchedSet.add(PLAN_CLASSIFICATIONS.FULL_TABLE_SCAN);
      fullScanCount++;
      if (!tablesScanned.includes(scanMatch[1])) tablesScanned.push(scanMatch[1]);
    }
  }

  const classifications = [...matchedSet].toSorted(
    (a, b) => (CLASSIFICATION_SEVERITY[b] ?? 0) - (CLASSIFICATION_SEVERITY[a] ?? 0),
  );
  const classification = classifications[0] ?? PLAN_CLASSIFICATIONS.OTHER;

  let riskScore = BASE_RISK_SCORE[classification] ?? 0;
  if (
    matchedSet.has(PLAN_CLASSIFICATIONS.FULL_TABLE_SCAN) &&
    matchedSet.has(PLAN_CLASSIFICATIONS.TEMP_B_TREE)
  ) {
    riskScore += 10;
  }
  if (fullScanCount >= 2) {
    riskScore += 15;
  }
  if (hasCorrelatedSubquery) {
    riskScore += 15;
  }
  if (hasAutomaticIndex && classification === PLAN_CLASSIFICATIONS.TEMP_B_TREE) {
    riskScore += 10;
  }
  riskScore = Math.min(100, riskScore);

  const riskLevel =
    riskScore >= 85 ? "critical" : riskScore >= 65 ? "high" : riskScore >= 30 ? "medium" : "low";

  let complexityClass = "O(1)";
  if (
    fullScanCount >= 2 ||
    (hasCorrelatedSubquery && matchedSet.has(PLAN_CLASSIFICATIONS.FULL_TABLE_SCAN))
  ) {
    complexityClass = "O(N^2)";
  } else if (matchedSet.has(PLAN_CLASSIFICATIONS.FULL_TABLE_SCAN)) {
    complexityClass = matchedSet.has(PLAN_CLASSIFICATIONS.TEMP_B_TREE) ? "O(N log N)" : "O(N)";
  } else if (matchedSet.has(PLAN_CLASSIFICATIONS.SUBQUERY_SCAN)) {
    complexityClass = hasCorrelatedSubquery ? "O(N^2)" : "O(N)";
  } else if (matchedSet.has(PLAN_CLASSIFICATIONS.TEMP_B_TREE)) {
    complexityClass = "O(N log N)";
  } else if (
    matchedSet.has(PLAN_CLASSIFICATIONS.INDEX_SEARCH) ||
    matchedSet.has(PLAN_CLASSIFICATIONS.COVERING_INDEX)
  ) {
    complexityClass = "O(log N)";
  }

  const recommendations = recommendIndexesForQuery(sql, normalizedRows);

  return {
    classification,
    classifications,
    riskScore,
    riskLevel,
    complexityClass,
    tablesScanned,
    indexesUsed,
    details,
    planRows: normalizedRows,
    recommendations,
  };
}

function isExplainableSql(sql) {
  if (typeof sql !== "string") return false;
  const trimmed = stripSqlComments(sql).trim();
  if (!trimmed) return false;
  return /^(?:WITH\b|SELECT\b|UPDATE\b|DELETE\b|INSERT\b|REPLACE\b)/i.test(trimmed);
}

/**
 * Execute DDL migrations into an in-memory `DatabaseSync`.
 * Tries executing the full script first; falls back to statement-by-statement
 * DDL execution so partial/non-SQLite migration directives don't abort loading.
 */
function applyMigrations(db, { migrationsSql, migrationsDir, seedSql } = {}) {
  const loadedFiles = [];
  const errors = [];
  const chunks = [];

  if (migrationsDir) {
    const loaded = loadMigrationsFromDir(migrationsDir);
    loadedFiles.push(...loaded.files);
    if (loaded.sql) chunks.push(loaded.sql);
  }

  if (typeof migrationsSql === "string" && migrationsSql.trim()) {
    chunks.push(migrationsSql);
  } else if (Array.isArray(migrationsSql)) {
    for (const s of migrationsSql) {
      if (typeof s === "string" && s.trim()) chunks.push(s);
    }
  }

  for (const chunk of chunks) {
    try {
      db.exec(chunk);
    } catch {
      const ddlStmts = extractDdlStatements(chunk);
      const stmts = ddlStmts.length > 0 ? ddlStmts : splitSqlStatements(chunk);
      for (const stmt of stmts) {
        try {
          db.exec(stmt);
        } catch (err) {
          errors.push({ statement: stmt.slice(0, 120), error: err.message });
        }
      }
    }
  }

  if (typeof seedSql === "string" && seedSql.trim()) {
    db.exec(seedSql);
  }

  return { loadedFiles, errors };
}

/**
 * Create a real SQLite query-plan auditor backed by `node:sqlite`
 * (`DatabaseSync(":memory:")`).
 */
export function createSqlitePlanAuditor(options = {}) {
  const db = new DatabaseSync(":memory:");
  const migrationStatus = applyMigrations(db, options);
  const onQuery = typeof options.onQuery === "function" ? options.onQuery : null;
  let capturedQueries = [];

  function runExplainQueryPlan(sql, params = []) {
    if (!isExplainableSql(sql)) {
      return {
        sql,
        params,
        explainable: false,
        ...classifyQueryPlan([], sql),
      };
    }

    const explainSql = `EXPLAIN QUERY PLAN ${sql}`;
    try {
      const stmt = db.prepare(explainSql);
      let rows;
      if (Array.isArray(params) && params.length > 0) {
        rows = stmt.all(...params);
      } else if (params && typeof params === "object" && !Array.isArray(params)) {
        rows = stmt.all(params);
      } else {
        rows = stmt.all();
      }
      const classified = classifyQueryPlan(rows, sql);
      return {
        sql,
        params,
        explainable: true,
        error: null,
        ...classified,
      };
    } catch (err) {
      return {
        sql,
        params,
        explainable: true,
        error: err.message,
        classification: PLAN_CLASSIFICATIONS.OTHER,
        classifications: [],
        riskScore: 0,
        riskLevel: "low",
        complexityClass: "unknown",
        tablesScanned: [],
        indexesUsed: [],
        details: [],
        planRows: [],
        recommendations: [],
      };
    }
  }

  function auditQuery(sql, params = []) {
    const entry = runExplainQueryPlan(sql, params);
    capturedQueries.push(entry);
    if (onQuery) onQuery(entry);
    return entry;
  }

  function auditQueries(queries = []) {
    return queries.map((q) =>
      typeof q === "string" ? auditQuery(q) : auditQuery(q.sql, q.params ?? []),
    );
  }

  /**
   * Wrap an existing DB-like object (`prepare`, `exec`, `query`, `all`, `get`, `run`)
   * so every executed SQL query is automatically audited with `EXPLAIN QUERY PLAN`.
   */
  function wrapDatabase(targetDb) {
    return new Proxy(targetDb, {
      get(target, prop, receiver) {
        if (prop === "prepare" && typeof target.prepare === "function") {
          return (sql, ...rest) => {
            const stmt = target.prepare(sql, ...rest);
            if (!stmt || typeof stmt !== "object") return stmt;
            let boundParams = [];
            return new Proxy(stmt, {
              get(sTarget, sProp, sReceiver) {
                if (sProp === "bind" && typeof sTarget.bind === "function") {
                  return (...args) => {
                    boundParams = args;
                    return sTarget.bind(...args);
                  };
                }
                if (
                  (sProp === "all" || sProp === "get" || sProp === "run" || sProp === "iterate") &&
                  typeof sTarget[sProp] === "function"
                ) {
                  return (...args) => {
                    const effectiveParams = args.length > 0 ? args : boundParams;
                    auditQuery(sql, effectiveParams);
                    return sTarget[sProp](...args);
                  };
                }
                const val = Reflect.get(sTarget, sProp, sReceiver);
                return typeof val === "function" ? val.bind(sTarget) : val;
              },
            });
          };
        }

        if (prop === "exec" && typeof target.exec === "function") {
          return (sql, ...rest) => {
            for (const stmt of splitSqlStatements(sql)) {
              if (isExplainableSql(stmt)) auditQuery(stmt);
            }
            return target.exec(sql, ...rest);
          };
        }

        if (
          (prop === "query" || prop === "all" || prop === "get" || prop === "run") &&
          typeof target[prop] === "function"
        ) {
          return (sql, ...rest) => {
            const params = Array.isArray(rest[0]) ? rest[0] : rest;
            if (typeof sql === "string") auditQuery(sql, params);
            return target[prop](sql, ...rest);
          };
        }

        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
  }

  function getReport() {
    const byClassification = {
      COVERING_INDEX: 0,
      INDEX_SEARCH: 0,
      TEMP_B_TREE: 0,
      SUBQUERY_SCAN: 0,
      FULL_TABLE_SCAN: 0,
      OTHER: 0,
    };

    let totalRisk = 0;
    let maxRiskScore = 0;
    const highRiskQueries = [];
    const recommendationMap = new Map();

    for (const q of capturedQueries) {
      byClassification[q.classification] = (byClassification[q.classification] ?? 0) + 1;
      totalRisk += q.riskScore;
      if (q.riskScore > maxRiskScore) maxRiskScore = q.riskScore;
      if (q.riskScore >= 65) highRiskQueries.push(q);
      for (const rec of q.recommendations) {
        const key = rec.sql ?? `${rec.table}:${rec.reason}`;
        if (!recommendationMap.has(key)) recommendationMap.set(key, rec);
      }
    }

    return {
      totalQueries: capturedQueries.length,
      byClassification,
      highRiskQueries,
      maxRiskScore,
      avgRiskScore:
        capturedQueries.length > 0 ? +(totalRisk / capturedQueries.length).toFixed(2) : 0,
      recommendations: [...recommendationMap.values()],
      queries: capturedQueries.slice(),
      migrationStatus,
    };
  }

  function reset() {
    capturedQueries = [];
  }

  function close() {
    db.close();
  }

  return {
    db,
    migrationStatus,
    auditQuery,
    auditQueries,
    wrapDatabase,
    getReport,
    reset,
    close,
  };
}

/**
 * Create a real in-memory SQLite database proxy loaded with `migrationsSql`
 * (or `{ migrationsSql, migrationsDir, seedSql }`).
 *
 * Executes real SQLite queries in memory and returns both results and
 * `EXPLAIN QUERY PLAN` diagnostics.
 */
export function createSqliteBackedDbProxy(migrationsSql, options = {}) {
  const normalizedOptions =
    migrationsSql && typeof migrationsSql === "object" && !Array.isArray(migrationsSql)
      ? { ...migrationsSql, ...options }
      : { migrationsSql, ...options };

  const auditor = createSqlitePlanAuditor(normalizedOptions);
  const { db } = auditor;

  function invokeStatement(stmt, method, params) {
    if (Array.isArray(params)) {
      return params.length > 0 ? stmt[method](...params) : stmt[method]();
    }
    if (params && typeof params === "object") {
      return stmt[method](params);
    }
    return stmt[method]();
  }

  function prepare(sql) {
    const stmt = db.prepare(sql);
    let boundParams = [];

    const wrapper = {
      bind(...params) {
        boundParams = params;
        return wrapper;
      },
      all(...params) {
        const effective = params.length > 0 ? params : boundParams;
        const plan = auditor.auditQuery(sql, effective);
        const rows = invokeStatement(stmt, "all", effective);
        wrapper.lastPlan = plan;
        return rows;
      },
      get(...params) {
        const effective = params.length > 0 ? params : boundParams;
        const plan = auditor.auditQuery(sql, effective);
        const row = invokeStatement(stmt, "get", effective);
        wrapper.lastPlan = plan;
        return row;
      },
      run(...params) {
        const effective = params.length > 0 ? params : boundParams;
        const plan = auditor.auditQuery(sql, effective);
        const result = invokeStatement(stmt, "run", effective);
        wrapper.lastPlan = plan;
        return result;
      },
      iterate(...params) {
        const effective = params.length > 0 ? params : boundParams;
        const plan = auditor.auditQuery(sql, effective);
        wrapper.lastPlan = plan;
        return invokeStatement(stmt, "iterate", effective);
      },
      lastPlan: null,
    };

    return wrapper;
  }

  /**
   * Execute a SQL query and return both real SQLite results and query-plan diagnostics.
   */
  function query(sql, params = []) {
    const plan = auditor.auditQuery(sql, params);
    const stmt = db.prepare(sql);
    const isReader = /^\s*(?:WITH\b|SELECT\b|PRAGMA\b|EXPLAIN\b)/i.test(stripSqlComments(sql));
    if (isReader) {
      const rows = invokeStatement(stmt, "all", params);
      return { rows, plan };
    }
    const result = invokeStatement(stmt, "run", params);
    return {
      rows: [],
      changes: result.changes,
      lastInsertRowid: result.lastInsertRowid,
      plan,
    };
  }

  function all(sql, params = []) {
    return query(sql, params);
  }

  function get(sql, params = []) {
    const plan = auditor.auditQuery(sql, params);
    const stmt = db.prepare(sql);
    const row = invokeStatement(stmt, "get", params);
    return { row, plan };
  }

  function run(sql, params = []) {
    const plan = auditor.auditQuery(sql, params);
    const stmt = db.prepare(sql);
    const result = invokeStatement(stmt, "run", params);
    return {
      changes: result.changes,
      lastInsertRowid: result.lastInsertRowid,
      plan,
    };
  }

  function exec(sql) {
    const plans = [];
    for (const stmt of splitSqlStatements(sql)) {
      if (isExplainableSql(stmt)) {
        plans.push(auditor.auditQuery(stmt));
      }
    }
    db.exec(sql);
    return { plans };
  }

  function transaction(fn) {
    db.exec("BEGIN");
    try {
      const result = fn(proxy);
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure if already rolled back
      }
      throw err;
    }
  }

  const proxy = {
    db,
    auditor,
    prepare,
    query,
    all,
    get,
    run,
    exec,
    transaction,
    auditQuery: auditor.auditQuery,
    getDiagnostics: auditor.getReport,
    getReport: auditor.getReport,
    resetDiagnostics: auditor.reset,
    close: auditor.close,
  };

  return proxy;
}
