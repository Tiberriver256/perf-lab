import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isUninvokedPreparedStmtProp } from "../../ast-primitives/src/index.mjs";
import { getCachedSourceFile } from "../../cli/src/source-cache.mjs";

export const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  ".venv",
  "__pycache__",
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

const CODE_FILE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SQL_FILE_RE = /\.sql$/i;
const SKIP_FILE_RE = /\.(test|spec)\.[^.]+$|\.d\.ts$/;

const BUILTIN_ROWID_COLS = new Set(["rowid", "_rowid_", "oid", "ctid", "xmin", "xmax", "tableoid"]);
const SQL_KEYWORDS = new Set([
  "select",
  "from",
  "where",
  "and",
  "or",
  "not",
  "in",
  "like",
  "ilike",
  "is",
  "null",
  "true",
  "false",
  "as",
  "on",
  "join",
  "inner",
  "left",
  "right",
  "outer",
  "cross",
  "group",
  "order",
  "by",
  "limit",
  "offset",
  "having",
  "union",
  "set",
  "values",
  "into",
  "case",
  "when",
  "then",
  "else",
  "end",
  "exists",
  "between",
  "distinct",
  "asc",
  "desc",
]);

const SQL_CALL_METHODS = new Set(["prepare", "exec", "all", "first", "run"]);
const SQL_TAG_NAMES = new Set(["sql", "d1", "query"]);
const LOOP_CALLBACK_METHODS = new Set(["forEach", "map", "filter", "reduce", "flatMap"]);

function collectFiles(dir, ignoreDirs, out = { code: [], sql: [] }) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (SKIP_FILE_RE.test(entry.name)) continue;
      if (SQL_FILE_RE.test(entry.name)) {
        out.sql.push(full);
      } else if (CODE_FILE_RE.test(entry.name)) {
        out.code.push(full);
      }
    }
  }
  return out;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function stripSqlComments(sql) {
  return sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
}

function cleanIdent(raw) {
  if (!raw) return "";
  const stripped = raw.trim().replace(/^[`"[]|[`"\]]$/g, "");
  // Strip optional schema prefix like `main.users` -> `users`
  const parts = stripped.split(".");
  return parts[parts.length - 1].replace(/^[`"[]|[`"\]]$/g, "").toLowerCase();
}

function extractBalancedParens(str, openIdx) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return { content: str.slice(openIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

function splitTopLevel(str, delimiterRe) {
  const parts = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let start = 0;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0) {
      const slice = str.slice(i);
      const match = slice.match(delimiterRe);
      if (match && match.index === 0) {
        parts.push(str.slice(start, i));
        i += match[0].length - 1;
        start = i + 1;
      }
    }
  }
  parts.push(str.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

function ensureTableSchema(schemaMap, tableName) {
  const key = cleanIdent(tableName);
  if (!key) return null;
  if (!schemaMap.has(key)) {
    schemaMap.set(key, {
      primaryKeys: new Set(),
      indexedLeadingCols: new Set(),
      allIndexedCols: new Set(),
      indexes: [],
    });
  }
  return schemaMap.get(key);
}

function parseIndexColumns(colListStr) {
  const parts = splitTopLevel(colListStr, /^,/);
  const cols = [];
  for (const part of parts) {
    // Skip expression indexes like `lower(email)`
    if (/^[a-zA-Z_][\w$]*\s*\(/.test(part)) continue;
    const m = part.match(/^([`"[]?[a-zA-Z_][\w$]*[`"\]]?)/);
    if (m) {
      const col = cleanIdent(m[1]);
      if (col) cols.push(col);
    }
  }
  return cols;
}

export function parseSchemaDdl(sqlText, schemaMap = new Map()) {
  const cleaned = stripSqlComments(sqlText);

  // 1. Parse CREATE TABLE ... ( ... )
  const createTableRe =
    /\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"[]?(?:[a-zA-Z_][\w$]*\.)?[a-zA-Z_][\w$]*[`"\]]?)\s*\(/gi;
  let m;
  while ((m = createTableRe.exec(cleaned)) !== null) {
    const tableName = cleanIdent(m[1]);
    const openIdx = m.index + m[0].length - 1;
    const balanced = extractBalancedParens(cleaned, openIdx);
    if (!balanced) continue;
    const tableSchema = ensureTableSchema(schemaMap, tableName);
    if (!tableSchema) continue;

    // Recognize PostgreSQL/MySQL `PARTITION BY LIST|RANGE|HASH (col)` partition keys as pruned/indexed columns
    const afterParen = cleaned.slice(balanced.endIdx + 1, balanced.endIdx + 120);
    const partMatch = afterParen.match(/^\s*PARTITION\s+BY\s+(?:LIST|RANGE|HASH)\s*\(([^)]+)\)/i);
    if (partMatch) {
      const partCols = parseIndexColumns(partMatch[1]);
      if (partCols.length > 0) {
        tableSchema.indexedLeadingCols.add(partCols[0]);
        for (const c of partCols) tableSchema.allIndexedCols.add(c);
      }
    }

    const defs = splitTopLevel(balanced.content, /^,/);
    for (const def of defs) {
      // Table-level PRIMARY KEY (col1, col2, ...)
      const pkTableMatch = def.match(
        /^(?:CONSTRAINT\s+[`"[]?[\w$]+[`"\]]?\s+)?PRIMARY\s+KEY\s*\(([^)]+)\)/i,
      );
      if (pkTableMatch) {
        const cols = parseIndexColumns(pkTableMatch[1]);
        if (cols.length > 0) {
          tableSchema.primaryKeys.add(cols[0]);
          tableSchema.indexedLeadingCols.add(cols[0]);
          for (const c of cols) tableSchema.allIndexedCols.add(c);
        }
        continue;
      }

      // Table-level UNIQUE (col1, col2, ...)
      const uniqTableMatch = def.match(
        /^(?:CONSTRAINT\s+[`"[]?[\w$]+[`"\]]?\s+)?UNIQUE\s*\(([^)]+)\)/i,
      );
      if (uniqTableMatch) {
        const cols = parseIndexColumns(uniqTableMatch[1]);
        if (cols.length > 0) {
          tableSchema.indexedLeadingCols.add(cols[0]);
          for (const c of cols) tableSchema.allIndexedCols.add(c);
        }
        continue;
      }

      // Skip other table constraints
      if (/^(?:CONSTRAINT|FOREIGN\s+KEY|CHECK)\b/i.test(def)) continue;

      // Column definition
      const colMatch = def.match(/^([`"[]?[a-zA-Z_][\w$]*[`"\]]?)\s+([\s\S]+)$/);
      if (colMatch) {
        const colName = cleanIdent(colMatch[1]);
        const rest = colMatch[2];
        if (/\bPRIMARY\s+KEY\b/i.test(rest)) {
          tableSchema.primaryKeys.add(colName);
          tableSchema.indexedLeadingCols.add(colName);
          tableSchema.allIndexedCols.add(colName);
        } else if (/\bUNIQUE\b/i.test(rest)) {
          tableSchema.indexedLeadingCols.add(colName);
          tableSchema.allIndexedCols.add(colName);
        }
      }
    }
  }

  // 2. Parse CREATE [UNIQUE] INDEX [CONCURRENTLY] [IF NOT EXISTS] name ON table [USING method] (col1, col2, ...)
  const createIndexRe =
    /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:[`"[]?(?:[a-zA-Z_][\w$]*\.)?[a-zA-Z_][\w$]*[`"\]]?)\s+ON\s+([`"[]?(?:[a-zA-Z_][\w$]*\.)?[a-zA-Z_][\w$]*[`"\]]?)\s*(?:USING\s+[a-zA-Z_][\w$]*\s*)?\(/gi;
  while ((m = createIndexRe.exec(cleaned)) !== null) {
    const tableName = cleanIdent(m[1]);
    const openIdx = m.index + m[0].length - 1;
    const balanced = extractBalancedParens(cleaned, openIdx);
    if (!balanced) continue;
    const tableSchema = ensureTableSchema(schemaMap, tableName);
    if (!tableSchema) continue;

    const cols = parseIndexColumns(balanced.content);
    if (cols.length > 0) {
      tableSchema.indexedLeadingCols.add(cols[0]);
      for (const c of cols) tableSchema.allIndexedCols.add(c);
      tableSchema.indexes.push(cols);
    }
    // Recognize partial index predicates (`CREATE INDEX ... ON tbl (col) WHERE fired = 0`)
    const afterIdx = cleaned.slice(balanced.endIdx + 1, balanced.endIdx + 160);
    const partialWhere = afterIdx.match(/^\s*WHERE\s+([^;]+)/i);
    if (partialWhere) {
      for (const wm of partialWhere[1].matchAll(/\b([a-zA-Z_][\w$]*)\s*(?:=|IS\b|<|>)/gi)) {
        const wCol = cleanIdent(wm[1]);
        if (wCol && !/^(?:AND|OR|NOT|NULL|TRUE|FALSE)$/i.test(wCol)) {
          tableSchema.indexedLeadingCols.add(wCol);
          tableSchema.allIndexedCols.add(wCol);
        }
      }
    }
  }

  return schemaMap;
}

function extractStringFromNode(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      out += "__EXPR__" + span.literal.text;
    }
    return out;
  }
  return null;
}

function looksLikeSqlStatement(text) {
  const trimmed = stripSqlComments(text).trim();
  if (trimmed.length < 10) return false;
  return /^(?:SELECT|DELETE|UPDATE|INSERT|WITH|CREATE)\b/i.test(trimmed);
}

function extractTableAliases(cleanedSql) {
  const aliases = new Map();
  let primaryTable = null;

  // FROM <table> [AS] [alias]
  const fromRe =
    /\bFROM\s+([`"[]?(?:[a-zA-Z_][\w$]*\.)?[a-zA-Z_][\w$]*[`"\]]?)(?:\s+(?:AS\s+)?([a-zA-Z_][\w$]*))?/gi;
  let m;
  while ((m = fromRe.exec(cleanedSql)) !== null) {
    const tbl = cleanIdent(m[1]);
    if (!tbl || SQL_KEYWORDS.has(tbl) || tbl === "json_each") continue;
    if (!primaryTable) primaryTable = tbl;
    aliases.set(tbl, tbl);
    if (m[2] && !SQL_KEYWORDS.has(m[2].toLowerCase())) {
      aliases.set(m[2].toLowerCase(), tbl);
    }
  }

  // JOIN <table> [AS] [alias]
  const joinRe =
    /\bJOIN\s+([`"[]?(?:[a-zA-Z_][\w$]*\.)?[a-zA-Z_][\w$]*[`"\]]?)(?:\s+(?:AS\s+)?([a-zA-Z_][\w$]*))?/gi;
  while ((m = joinRe.exec(cleanedSql)) !== null) {
    const tbl = cleanIdent(m[1]);
    if (!tbl || SQL_KEYWORDS.has(tbl) || tbl === "json_each") continue;
    aliases.set(tbl, tbl);
    if (m[2] && !SQL_KEYWORDS.has(m[2].toLowerCase())) {
      aliases.set(m[2].toLowerCase(), tbl);
    }
  }

  // UPDATE <table> [AS] [alias] SET
  const updateMatch = cleanedSql.match(
    /^\s*UPDATE\s+(?:OR\s+\w+\s+)?([`"[]?(?:[a-zA-Z_][\w$]*\.)?[a-zA-Z_][\w$]*[`"\]]?)(?:\s+(?:AS\s+)?([a-zA-Z_][\w$]*))?\s+SET\b/i,
  );
  if (updateMatch) {
    const tbl = cleanIdent(updateMatch[1]);
    if (tbl && !SQL_KEYWORDS.has(tbl)) {
      primaryTable = tbl;
      aliases.set(tbl, tbl);
      if (updateMatch[2] && !SQL_KEYWORDS.has(updateMatch[2].toLowerCase())) {
        aliases.set(updateMatch[2].toLowerCase(), tbl);
      }
    }
  }

  return { primaryTable, aliases };
}

function extractWhereClause(cleanedSql) {
  // Find top-level WHERE (depth 0)
  let depth = 0;
  let inSingle = false;
  let whereStart = -1;

  for (let i = 0; i < cleanedSql.length; i++) {
    const ch = cleanedSql[i];
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0) {
      const slice = cleanedSql.slice(i);
      if (whereStart === -1) {
        const m = slice.match(/^WHERE\b/i);
        if (m && (i === 0 || /\W/.test(cleanedSql[i - 1]))) {
          whereStart = i + m[0].length;
          i += m[0].length - 1;
        }
      } else {
        const endMatch = slice.match(
          /^(?:GROUP\s+BY|ORDER\s+BY|LIMIT|OFFSET|HAVING|UNION|RETURNING)\b|^;/i,
        );
        if (endMatch && /\W/.test(cleanedSql[i - 1])) {
          return cleanedSql.slice(whereStart, i).trim();
        }
      }
    }
  }

  return whereStart !== -1 ? cleanedSql.slice(whereStart).trim() : null;
}

function auditSqlQuery(sqlText, relFile, line, fnName, schemaMap, findings, fnSelectTables) {
  const cleaned = stripSqlComments(sqlText).trim();
  if (!cleaned) return;
  if (/^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+|UNIQUE\s+)?(?:TABLE|INDEX)\b/i.test(cleaned)) return;

  // Rule: unindexed-json-each (skip bulk-insert parameter unpacking like `FROM json_each(?)`)
  const jsonEachMatch = cleaned.match(
    /\b(?:FROM|JOIN|EXISTS)\b[\s\S]*?\bjson_each\s*\(\s*([^,)]+)/i,
  );
  if (jsonEachMatch) {
    const firstArg = jsonEachMatch[1].trim();
    const isBindParam = /^(?:\?\d*|[:@$]\w+|__EXPR__|'[^']*')$/.test(firstArg);
    if (!isBindParam) {
      findings.push({
        rule: "unindexed-json-each",
        severity: "high",
        score: 90,
        file: relFile,
        line,
        fn: fnName,
        message:
          "Query uses `json_each(...)` on a column in a FROM/JOIN/EXISTS clause, forcing a full-table scan and per-row JSON parse in SQLite/D1; consider a normalized join table with an index",
      });
    }
  }

  const { primaryTable, aliases } = extractTableAliases(cleaned);

  // Track SELECT ... FROM <table> for repeated-same-table-select
  if (/^\s*SELECT\b/i.test(cleaned) && primaryTable && fnSelectTables) {
    if (!fnSelectTables.has(primaryTable)) fnSelectTables.set(primaryTable, []);
    fnSelectTables.get(primaryTable).push({ line });
  }

  // Only inspect WHERE on SELECT / UPDATE / DELETE
  if (!/^\s*(?:SELECT|UPDATE|DELETE)\b/i.test(cleaned)) return;

  const whereClause = extractWhereClause(cleaned);
  if (!whereClause) return;

  // Rule: leading-wildcard-like (even on indexed columns!)
  // Exclude template interpolation placeholders (`'__EXPR__...'` whose leading `_` is NOT a SQL wildcard)
  const leadingWildcardCols = new Set();
  const leadingLikeRe =
    /\b(?:([a-zA-Z_][\w$]*)\.)?([a-zA-Z_][\w$]*)\s+(?:NOT\s+)?I?LIKE\s+(?:'%[^']*'|'_(?!_EXPR__)[^']*'|'[%_]'\s*\|\|)/gi;
  let lm;
  while ((lm = leadingLikeRe.exec(whereClause)) !== null) {
    const col = cleanIdent(lm[2]);
    if (SQL_KEYWORDS.has(col) || col === "__expr__") continue;
    leadingWildcardCols.add(col);
    findings.push({
      rule: "leading-wildcard-like",
      severity: "high",
      score: 86,
      file: relFile,
      line,
      fn: fnName,
      message: `Leading-wildcard LIKE on column \`${col}\` prevents B-tree index usage and forces a full-table scan; consider FTS5 or a prefix index`,
    });
  }

  // Rule: unindexed-where-column (only for tables known from repo schema; skip one-off migration scripts & Salesforce SOQL)
  if (/(?:^|\/)(?:migrations|salesforce)\//i.test(relFile)) return;
  const orBranches = splitTopLevel(whereClause, /^OR\b/i);
  const reportedUnindexed = new Set();

  for (const branch of orBranches) {
    const andTerms = splitTopLevel(branch, /^AND\b/i);
    const branchPredicates = [];

    for (const term of andTerms) {
      // Unwrap outer parens around a single predicate
      const trimmed = term.replace(/^\(\s*|\s*\)$/g, "").trim();
      const predMatch = trimmed.match(
        /^(?:[`"[]?([a-zA-Z_][\w$]*)[`"\]]?\.)?[`"[]?([a-zA-Z_][\w$]*)[`"\]]?\s*(=|\bIN\b|\bI?LIKE\b)/i,
      );
      if (!predMatch) continue;

      const aliasName = predMatch[1] ? predMatch[1].toLowerCase() : null;
      const colName = cleanIdent(predMatch[2]);
      if (!colName || SQL_KEYWORDS.has(colName)) continue;

      const tableName = aliasName ? aliases.get(aliasName) : primaryTable;
      if (!tableName || tableName === "__expr__" || colName === "__expr__") continue;

      const tableSchema = schemaMap.get(tableName);
      if (!tableSchema) continue;

      const isLeadingWildcard = leadingWildcardCols.has(colName);
      const isIndexed =
        !isLeadingWildcard &&
        (colName === "id" ||
          BUILTIN_ROWID_COLS.has(colName) ||
          tableSchema.primaryKeys.has(colName) ||
          tableSchema.indexedLeadingCols.has(colName));

      branchPredicates.push({ tableName, colName, isIndexed, isLeadingWildcard });
    }

    if (branchPredicates.length === 0) continue;

    // Rule: sql-leading-range-blocks-second-range
    // When a WHERE branch filters by equality col(s) plus TWO range predicates on distinct
    // columns (`colA < ? AND colB >= ?`), a B-tree index `(eqCols..., colA, colB)` cannot
    // bound `colB` after the leading range on `colA`. Flag if an index has `colA` before `colB`
    // and no index puts `colB` ahead of `colA`.
    const eqCols = new Set(branchPredicates.map((p) => p.colName));
    const rangeCols = [];
    for (const term of andTerms) {
      const trimmed = term.replace(/^\(\s*|\s*\)$/g, "").trim();
      const rangeMatch = trimmed.match(
        /^(?:[`"[]?([a-zA-Z_][\w$]*)[`"\]]?\.)?[`"[]?([a-zA-Z_][\w$]*)[`"\]]?\s*(<=|>=|<|>)/,
      );
      if (!rangeMatch) continue;
      const aliasName = rangeMatch[1] ? rangeMatch[1].toLowerCase() : null;
      const colName = cleanIdent(rangeMatch[2]);
      if (!colName || SQL_KEYWORDS.has(colName)) continue;
      const tableName = aliasName ? aliases.get(aliasName) : primaryTable;
      if (!tableName || !schemaMap.has(tableName)) continue;
      rangeCols.push({ tableName, colName, op: rangeMatch[3] });
    }
    if (rangeCols.length >= 2) {
      const byTable = new Map();
      for (const rc of rangeCols) {
        if (!byTable.has(rc.tableName)) byTable.set(rc.tableName, new Set());
        byTable.get(rc.tableName).add(rc.colName);
      }
      for (const [tbl, colSet] of byTable) {
        if (colSet.size < 2) continue;
        const tsSchema = schemaMap.get(tbl);
        const colsArr = [...colSet];
        const colA = colsArr[0];
        const colB = colsArr[1];
        const indexes = tsSchema.indexes ?? [];
        const hasIndexAB = indexes.some((idxCols) => {
          const iA = idxCols.indexOf(colA);
          const iB = idxCols.indexOf(colB);
          return iA >= 0 && iB > iA;
        });
        const hasIndexBA = indexes.some((idxCols) => {
          const iB = idxCols.indexOf(colB);
          if (iB < 0) return false;
          const iA = idxCols.indexOf(colA);
          const prefixAllEq = idxCols.slice(0, iB).every((c) => eqCols.has(c));
          return prefixAllEq && (iA === -1 || iB < iA);
        });
        if (hasIndexAB && !hasIndexBA) {
          findings.push({
            rule: "sql-leading-range-blocks-second-range",
            severity: "high",
            score: 88,
            file: relFile,
            line,
            fn: fnName,
            message: `WHERE clause combines two range predicates (\`${colA}\` and \`${colB}\`) on \`${tbl}\`, but the index places \`${colA}\` before \`${colB}\` so SQLite cannot bound \`${colB}\` and scans all historical rows matching \`${colA}\`; add an index leading with \`${colB}\` after equality columns.`,
          });
        }
      }
    }

    // If any AND predicate in this OR branch uses a PK or leading index column, the branch can use an index
    const branchHasIndexedFilter = branchPredicates.some((p) => p.isIndexed);
    if (branchHasIndexedFilter) continue;

    for (const pred of branchPredicates) {
      if (pred.isLeadingWildcard) continue; // Already flagged by leading-wildcard-like
      const key = `${pred.tableName}.${pred.colName}`;
      if (reportedUnindexed.has(key)) continue;
      reportedUnindexed.add(key);

      const tableSchema = schemaMap.get(pred.tableName);
      const isNonLeading = tableSchema.allIndexedCols.has(pred.colName);
      findings.push({
        rule: "unindexed-where-column",
        severity: "high",
        score: 88,
        file: relFile,
        line,
        fn: fnName,
        message: isNonLeading
          ? `WHERE filter on \`${pred.tableName}.${pred.colName}\` is not a primary key or leading column of any index on \`${pred.tableName}\` (non-leading index column cannot satisfy this lookup alone)`
          : `WHERE filter on unindexed column \`${pred.tableName}.${pred.colName}\` causes a full-table scan; add an index on \`${pred.tableName}(${pred.colName})\``,
      });
    }
  }
}

function isSqlWriteCallExpr(expr, sf) {
  if (!expr || !ts.isCallExpression(expr) || !ts.isPropertyAccessExpression(expr.expression)) {
    return false;
  }
  const method = expr.expression.name.text;
  if (method === "exec") {
    // Container/process exec taking an argv array (`container.exec(['wget', ...])`) is never SQL
    if (expr.arguments.length >= 1 && ts.isArrayLiteralExpression(expr.arguments[0])) {
      return false;
    }
    const recvText = expr.expression.expression.getText(sf);
    // Avoid RegExp.exec(), Redis pipelines (`pipeline.exec()`), and Mongoose queries (`Model.findOneAndUpdate(...).exec()`)
    if (
      /^\/.*\/[gimsuy]*$/.test(recvText) ||
      /regex|regexp|pattern|re$|pipeline|multi/i.test(recvText) ||
      /\.(?:find|findOne|findOneAndUpdate|findById|updateOne|updateMany|deleteOne|deleteMany|aggregate|countDocuments)\s*\(/.test(
        recvText,
      )
    ) {
      return false;
    }
    // Positive SQL evidence: either first arg is a SQL string/template literal, or receiver is a DB/SQL handle
    const arg0 = expr.arguments[0];
    const arg0IsSqlString =
      arg0 &&
      (ts.isStringLiteral(arg0) ||
        ts.isNoSubstitutionTemplateLiteral(arg0) ||
        ts.isTemplateExpression(arg0)) &&
      /\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|PRAGMA|BEGIN|COMMIT|ROLLBACK|REPLACE|VACUUM|ATTACH)\b/i.test(
        arg0.getText(sf),
      );
    const recvLooksLikeDb =
      /(?:^|\.)(?:db|database|sql|sqlite|sqlite3|d1|pg|pool|conn|connection|tx|trx|client|store|storage|stmt|statement|DB|D1)$/i.test(
        recvText,
      );
    return Boolean(arg0IsSqlString || recvLooksLikeDb);
  }
  if (method === "run") {
    // Check chain for `.prepare(...)` (e.g. `db.prepare(...).run()` or `db.prepare(...).bind(...).run()`)
    let cur = expr.expression.expression;
    while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const m = cur.expression.name.text;
      if (m === "prepare") return true;
      cur = cur.expression.expression;
    }
  }
  return false;
}

function getAwaitedSqlWriteExpr(stmt, sf) {
  if (ts.isExpressionStatement(stmt)) {
    const expr = stmt.expression;
    if (ts.isAwaitExpression(expr) && isSqlWriteCallExpr(expr.expression, sf)) {
      return expr;
    }
    if (
      ts.isBinaryExpression(expr) &&
      expr.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isAwaitExpression(expr.right) &&
      isSqlWriteCallExpr(expr.right.expression, sf)
    ) {
      return expr.right;
    }
  } else if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) {
      if (decl.initializer && ts.isAwaitExpression(decl.initializer)) {
        if (isSqlWriteCallExpr(decl.initializer.expression, sf)) {
          return decl.initializer;
        }
      }
    }
  }
  return null;
}

function isInsideBatchOrTransaction(node) {
  let cur = node.parent;
  while (cur) {
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const m = cur.expression.name.text;
      if (m === "transaction" || m === "batch") return true;
    }
    cur = cur.parent;
  }
  return false;
}

function analyzeCodeFile(relFile, sf, schemaMap, findings) {
  const visitedSqlLiterals = new Set();
  const fnStack = [{ name: "<top-level>", selects: new Map() }];
  let loopDepth = 0;

  function flushFunctionSelects(frame) {
    // Skip module-level SQL template constants (`<top-level>`) and migration descriptor builders
    if (frame.name === "<top-level>" || /(?:^|\/)migrations\//i.test(relFile)) return;
    if (
      /^(?:(?:build|create|make|define|init|prepare)(?:[A-Z]\w*)?(?:Checks|Postchecks|Prechecks|Queries|Statements|Stmts)|(?:sql|db)?Stmts)$/i.test(
        frame.name,
      )
    )
      return;
    for (const [table, hits] of frame.selects.entries()) {
      // Skip dynamic template-expression placeholders (`SELECT ... FROM ${tableName}`)
      if (table === "__expr__") continue;
      if (hits.length >= 3) {
        findings.push({
          rule: "repeated-same-table-select",
          severity: "medium",
          score: 82,
          file: relFile,
          line: hits[0].line,
          fn: frame.name,
          message: `${hits.length} separate SELECT queries target table \`${table}\` in \`${frame.name}\`; consider combining into a single conditional-aggregate or grouped query`,
        });
      }
    }
  }

  function currentFrame() {
    return fnStack[fnStack.length - 1];
  }

  function getFnNameForNode(node) {
    if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
    if (ts.isMethodDeclaration(node) && node.name) return node.name.getText(sf);
    if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.parent) {
      if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
        return node.parent.name.text;
      }
      if (ts.isPropertyAssignment(node.parent)) {
        return node.parent.name.getText(sf);
      }
    }
    return null;
  }

  function checkConsecutiveWrites(statements) {
    if (loopDepth > 0) return;
    let runStart = null;
    let runCount = 0;

    function flushRun() {
      if (runCount >= 3 && runStart) {
        findings.push({
          rule: "unbatched-sql-sequence",
          severity: "high",
          score: 84,
          file: relFile,
          line: getLine(sf, runStart),
          fn: currentFrame().name,
          message: `${runCount} consecutive awaited SQL write statements in \`${currentFrame().name}\`; batch them with \`db.batch([...])\` or wrap in a transaction to avoid round-trip overhead`,
        });
      }
      runStart = null;
      runCount = 0;
    }

    for (const stmt of statements) {
      const awaitedWrite = getAwaitedSqlWriteExpr(stmt, sf);
      if (awaitedWrite && !isInsideBatchOrTransaction(awaitedWrite)) {
        if (!runStart) runStart = awaitedWrite;
        runCount++;
      } else {
        flushRun();
      }
    }
    flushRun();
  }

  function walk(node) {
    // Function boundary tracking
    const isFnBoundary =
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node);

    let pushedFn = false;
    if (isFnBoundary) {
      const name = getFnNameForNode(node);
      // Push a new frame for named functions/methods or top-level-ish callbacks (not tiny inline predicates)
      if (name || (node.body && ts.isBlock(node.body))) {
        fnStack.push({ name: name ?? currentFrame().name, selects: new Map() });
        pushedFn = true;
      }
    }

    // Check consecutive awaited writes in blocks
    if (ts.isBlock(node) || ts.isCaseClause(node) || ts.isSourceFile(node)) {
      checkConsecutiveWrites(node.statements);
    }

    // Check awaited SQL write inside loop
    if (
      loopDepth > 0 &&
      ts.isAwaitExpression(node) &&
      isSqlWriteCallExpr(node.expression, sf) &&
      !isInsideBatchOrTransaction(node)
    ) {
      findings.push({
        rule: "unbatched-sql-sequence",
        severity: "high",
        score: 91,
        file: relFile,
        line: getLine(sf, node),
        fn: currentFrame().name,
        message:
          "Awaited SQL write (`prepare(...).run()` / `exec()`) inside a loop without `db.batch(...)` or `transaction(...)`; causes N sequential round-trips",
      });
    }

    // Extract SQL from db.prepare / db.exec / .all / .first / .run
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (SQL_CALL_METHODS.has(method) && node.arguments.length > 0) {
        const arg0 = node.arguments[0];
        const sqlText = extractStringFromNode(arg0);
        if (sqlText && !visitedSqlLiterals.has(arg0)) {
          visitedSqlLiterals.add(arg0);
          // Prepared-statement factories (`return { get: db.stmt("SELECT ..."), list: db.prepare("SELECT ...") }`)
          // define statements once rather than executing repeated SELECTs in one call.
          const isUninvokedPreparedStmtDef = isUninvokedPreparedStmtProp(node);
          auditSqlQuery(
            sqlText,
            relFile,
            getLine(sf, arg0),
            currentFrame().name,
            schemaMap,
            findings,
            isUninvokedPreparedStmtDef ? null : currentFrame().selects,
          );
        }
      }
    }

    // Extract SQL from tagged template literals: sql`...`
    if (ts.isTaggedTemplateExpression(node)) {
      const tagName = node.tag.getText(sf).split(".").pop()?.toLowerCase();
      if (tagName && SQL_TAG_NAMES.has(tagName)) {
        const sqlText = extractStringFromNode(node.template);
        if (sqlText && !visitedSqlLiterals.has(node.template)) {
          visitedSqlLiterals.add(node.template);
          auditSqlQuery(
            sqlText,
            relFile,
            getLine(sf, node),
            currentFrame().name,
            schemaMap,
            findings,
            currentFrame().selects,
          );
        }
      }
    }

    // Extract standalone SQL string / template literals
    if (
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateExpression(node)) &&
      !visitedSqlLiterals.has(node)
    ) {
      // Skip static LLM few-shot / prompt example data objects (`{ input: "...", query: "SELECT ..." }`)
      const isExampleDataProp =
        node.parent &&
        ts.isPropertyAssignment(node.parent) &&
        node.parent.parent &&
        ts.isObjectLiteralExpression(node.parent.parent) &&
        node.parent.parent.properties.some(
          (p) =>
            ts.isPropertyAssignment(p) &&
            /^(?:input|question|prompt|example|answer|expected)$/i.test(p.name.getText(sf)),
        );
      if (!isExampleDataProp) {
        const text = extractStringFromNode(node);
        if (text && looksLikeSqlStatement(text)) {
          visitedSqlLiterals.add(node);
          auditSqlQuery(
            text,
            relFile,
            getLine(sf, node),
            currentFrame().name,
            schemaMap,
            findings,
            currentFrame().selects,
          );
        }
      }
    }

    // Loop depth tracking
    const isStatementLoop =
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node);

    const isLoopCallbackCall =
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      LOOP_CALLBACK_METHODS.has(node.expression.name.text) &&
      node.arguments[0] &&
      (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]));

    if (isStatementLoop) {
      loopDepth++;
      ts.forEachChild(node, walk);
      loopDepth--;
    } else if (isLoopCallbackCall) {
      walk(node.expression);
      loopDepth++;
      walk(node.arguments[0]);
      loopDepth--;
      for (let i = 1; i < node.arguments.length; i++) walk(node.arguments[i]);
    } else {
      ts.forEachChild(node, walk);
    }

    if (pushedFn) {
      const finished = fnStack.pop();
      flushFunctionSelects(finished);
    }
  }

  walk(sf);
  flushFunctionSelects(fnStack.pop());
}

export function analyzeSqlSchema({ rootDir, include = [], ignoreDirs = [] } = {}) {
  const resolvedRoot = path.resolve(rootDir ?? process.cwd());
  const includeDirs = include && include.length > 0 ? include : ["."];
  const mergedIgnore = new Set([...DEFAULT_IGNORE_DIRS, ...ignoreDirs]);

  const collected = { code: [], sql: [] };
  for (const relDir of includeDirs) {
    collectFiles(path.join(resolvedRoot, relDir), mergedIgnore, collected);
  }

  // Step 1: Discover and parse all CREATE TABLE / CREATE [UNIQUE] INDEX definitions
  const schemaMap = new Map();

  for (const sqlFile of collected.sql) {
    const text = fs.readFileSync(sqlFile, "utf8");
    parseSchemaDdl(text, schemaMap);
  }

  const parsedCode = [];
  for (const codeFile of collected.code) {
    const text = fs.readFileSync(codeFile, "utf8");
    const scriptKind =
      codeFile.endsWith(".tsx") || codeFile.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = getCachedSourceFile(codeFile, text, scriptKind);
    parsedCode.push({ relFile: path.relative(resolvedRoot, codeFile), sf });

    // Also discover Knex migration `createTable` / `alterTable` `.index(...)` definitions
    if (/\.(?:createTable|alterTable)\s*\(/.test(text) && /\.index\s*\(/.test(text)) {
      const knexTableRe =
        /\.(?:createTable|alterTable)\s*\(\s*["'`]([a-zA-Z_][\w$]*)["'`]\s*,\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_][\w$]*)\s*=>\s*\{([\s\S]*?)\n\s*\}\s*\)/g;
      let km;
      while ((km = knexTableRe.exec(text)) !== null) {
        const tbl = ensureTableSchema(schemaMap, km[1]);
        if (!tbl) continue;
        const body = km[2];
        const idxRe = /\.index\s*\(\s*(?:\[([^\]]+)\]|["'`]([a-zA-Z_][\w$]*)["'`])/g;
        let im;
        while ((im = idxRe.exec(body)) !== null) {
          if (im[2]) {
            const c = cleanIdent(im[2]);
            if (c) {
              tbl.indexedLeadingCols.add(c);
              tbl.allIndexedCols.add(c);
            }
          } else if (im[1]) {
            const cols = im[1]
              .split(",")
              .map((s) => cleanIdent(s.replace(/["'`\s]/g, "")))
              .filter(Boolean);
            if (cols.length > 0) {
              tbl.indexedLeadingCols.add(cols[0]);
              for (const c of cols) tbl.allIndexedCols.add(c);
            }
          }
        }
      }
    }

    // Also discover inline DDL in TS/JS string/template literals
    if (/\bCREATE\s+(?:TEMP(?:ORARY)?\s+|UNIQUE\s+)?(?:TABLE|INDEX)\b/i.test(text)) {
      function scanDdl(node) {
        if (
          ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateExpression(node)
        ) {
          const s = extractStringFromNode(node);
          if (s && /\bCREATE\s+(?:TEMP(?:ORARY)?\s+|UNIQUE\s+)?(?:TABLE|INDEX)\b/i.test(s)) {
            parseSchemaDdl(s, schemaMap);
          }
        }
        ts.forEachChild(node, scanDdl);
      }
      scanDdl(sf);
    }
  }

  // Step 2: Audit queries across TS/JS files
  const findings = [];
  for (const { relFile, sf } of parsedCode) {
    analyzeCodeFile(relFile, sf, schemaMap, findings);
  }

  findings.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);

  const byRule = {};
  const bySeverity = {};
  for (const f of findings) {
    byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
    bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  }

  return {
    filesScanned: collected.code.length + collected.sql.length,
    findings,
    summary: {
      total: findings.length,
      tablesDiscovered: schemaMap.size,
      byRule,
      bySeverity,
    },
  };
}
