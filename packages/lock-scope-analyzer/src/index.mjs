import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { getCachedSourceFile } from "../../cli/src/source-cache.mjs";

const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".turbo",
  ".next",
  "__tests__",
  "__mocks__",
  "generated",
  "coverage",
  ".git",
  "fixtures",
  "testing",
  "cli",
  "scripts",
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

const LOCK_CALL_RE =
  /^(with\w*Lock|acquire\w*Lock|serialize(?:Work|Task|Access|Mutation|Write|Op|Lock|Turn|Run|Execution|Calls?)|serialized|transaction|runInTransaction|withMutex|withSemaphore)$/i;
const SINGLETON_LOCK_RE = /acquire(Daemon|Process|Instance|Server|App)Lock/i;

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (!/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name)) continue;
      if (/\.(test|spec|d|stories)\./.test(entry.name)) continue;
      if (/smoke|fixture|fake-|mock/i.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function classifyCrossing(sf, node, isSqliteTx) {
  if (!ts.isCallExpression(node)) return null;
  const exprText = node.expression.getText(sf);
  const prop = ts.isPropertyAccessExpression(node.expression)
    ? node.expression.name.text
    : ts.isIdentifier(node.expression)
      ? node.expression.text
      : "";

  // Network / remote RPC (including DI cloud/hook callbacks)
  if (
    prop === "fetch" ||
    /\b(http|https)\.(request|get)\b/.test(exprText) ||
    /\b(cloud|remote|api|client|provider|hook)\.(fetch|request|invokeHook|getStatus|lookup\w+|create\w+|redeem\w+|revoke\w+)\b/i.test(
      exprText,
    )
  ) {
    return { kind: "network-rpc", severity: 90, detail: exprText.slice(0, 80) };
  }

  // Subprocess
  if (/\b(spawn|spawnSync|execFile|execFileSync|execSync|runGit|execGit|execa)\b/.test(prop)) {
    return { kind: "subprocess", severity: 85, detail: exprText.slice(0, 80) };
  }

  // Sync FS inside SQLite transaction or lock
  if (
    /\b(readFileSync|writeFileSync|renameSync|unlinkSync|rmSync|mkdirSync|readdirSync|copyFileSync|statSync)\b/.test(
      prop,
    )
  ) {
    // Skip double-checked file-lock marker/pid/sentinel files inside a non-SQLite lock
    const arg0Text = node.arguments[0]?.getText(sf) ?? "";
    if (!isSqliteTx && /\b(?:marker|lock|pid|stamp|sentinel|flag)\w*/i.test(arg0Text)) {
      return null;
    }
    return {
      kind: isSqliteTx ? "sync-fs-in-sqlite-tx" : "sync-fs-in-lock",
      severity: isSqliteTx ? 95 : 75,
      detail: exprText.slice(0, 80),
    };
  }

  // Heavy async FS (readFile/writeFile/cp/rm/copyFile) inside lock
  // Skip when the file uses `proper-lockfile` (file-locking mutexes exist specifically to protect atomic read-modify-write).
  if (
    !isSqliteTx &&
    /\b(readFile|writeFile|copyFile|cp|rm)\b/.test(prop) &&
    !/proper-lockfile/.test(sf.text)
  ) {
    return { kind: "async-fs-in-lock", severity: 65, detail: exprText.slice(0, 80) };
  }

  // Nested lock — skip serializer helpers (`serializeLazy`), bare calls to a callback param (`transaction(tx)`),
  // conditional reuse (`knex.isTransaction ? fn(knex) : knex.transaction(fn)`),
  // and synchronous in-memory AST/editor transactions (`csf.transaction(...)`) whose receiver is not a DB/store
  let isIsTransactionGuarded =
    prop === "transaction" &&
    node.parent &&
    ts.isConditionalExpression(node.parent) &&
    /\.isTransaction\b/.test(node.parent.condition.getText(sf));
  if (prop === "transaction" && !isIsTransactionGuarded) {
    let curTx = node.parent;
    while (curTx && !ts.isSourceFile(curTx)) {
      if (
        ts.isIfStatement(curTx) &&
        /!\s*[\w$.]+\.isTransaction\b/.test(curTx.expression.getText(sf))
      ) {
        isIsTransactionGuarded = true;
        break;
      }
      curTx = curTx.parent;
    }
  }
  const isNonDbTransaction =
    prop === "transaction" &&
    ts.isPropertyAccessExpression(node.expression) &&
    !/(?:db|sql|sqlite|prisma|knex|trx|tx|pool|client|conn|store|repo|session|manager|orm|em|uow|sequelize|drizzle|mongo)/i.test(
      node.expression.expression.getText(sf),
    );
  // SQL row-locking / advisory-lock helpers (`lockPlannedRelease`, `acquirePostgresLock`, etc.) use `SELECT ... FOR UPDATE`
  // or `pg_advisory_xact_lock`, which MUST be called inside an active database transaction.
  const isSqlRowLockHelper =
    (ts.isIdentifier(node.expression) && /^lock[A-Z]\w*$/.test(prop)) ||
    /^acquire(?:Postgres|Advisory|Row|Table|Db|Sql)Lock$/i.test(prop);
  if (
    LOCK_CALL_RE.test(prop) &&
    !SINGLETON_LOCK_RE.test(prop) &&
    prop !== "serializeLazy" &&
    !isNonDbTransaction &&
    !isIsTransactionGuarded &&
    !isSqlRowLockHelper &&
    !(ts.isIdentifier(node.expression) && prop === "transaction")
  ) {
    return { kind: "nested-lock", severity: 70, detail: exprText.slice(0, 80) };
  }

  return null;
}

/**
 * Analyze locks, mutex serializers, and SQLite transactions for foreign boundary crossings
 * (network RPCs, subprocesses, sync FS inside SQLite transactions, nested locks).
 * Filters out process-lifetime singleton locks and small non-loop JSON.stringify calls.
 */
export function analyzeLockScopes(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const findings = [];

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!/(Lock|serialize|transaction|Mutex|Semaphore)/i.test(text)) continue;
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const relFile = path.relative(rootDir, file);

    // Index same-file helper functions for 1-hop tracing into lock bodies
    const localFns = new Map();
    function indexFns(n) {
      if (ts.isFunctionDeclaration(n) && n.name && n.body) localFns.set(n.name.text, n.body);
      else if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        ts.isFunctionLike(n.initializer) &&
        n.initializer.body
      ) {
        localFns.set(n.name.text, n.initializer.body);
      }
      ts.forEachChild(n, indexFns);
    }
    indexFns(sf);

    function scanBody(body, isSqliteTx, depth, visited, out, reusesOuterTx = false) {
      function walk(n) {
        // Do not descend into nested functions returned as facade/delegation methods on an object literal
        // (e.g. `return { transaction: (fn) => txCtx.transaction(...) }` or `transaction: cond ? (cb) => db.transaction(...) : false`)
        if (n !== body && ts.isFunctionLike(n)) {
          let p = n.parent;
          while (p && (ts.isParenthesizedExpression(p) || ts.isConditionalExpression(p))) {
            p = p.parent;
          }
          if (p && (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(n))) {
            return;
          }
        }
        const hit = classifyCrossing(sf, n, isSqliteTx);
        if (hit && !(reusesOuterTx && hit.kind === "nested-lock")) {
          out.push({ ...hit, line: getLine(sf, n), hop: depth });
        }
        if (depth < 2 && ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
          const name = n.expression.text;
          if (localFns.has(name) && !visited.has(name)) {
            visited.add(name);
            const helperBody = localFns.get(name);
            const passesTx = n.arguments.some((a) =>
              /\b(?:transaction|trx|tx)\b/.test(a.getText(sf)),
            );
            const passesTrueFlag = n.arguments.some((a) => a.kind === ts.SyntaxKind.TrueKeyword);
            const helperReusesTx =
              passesTx &&
              (/\bif\s*\([^)]*\b(?:transaction|inTransaction|isInTransaction|trx|tx)\b/i.test(
                helperBody.getText(sf),
              ) ||
                (passesTrueFlag && /\binTransaction\b/i.test(helperBody.getText(sf))));
            scanBody(
              helperBody,
              isSqliteTx,
              depth + 1,
              visited,
              out,
              reusesOuterTx || helperReusesTx,
            );
          }
        }
        ts.forEachChild(n, walk);
      }
      walk(body);
    }

    function visit(node, fnName) {
      let currentFn = fnName;
      if (ts.isFunctionDeclaration(node) && node.name) currentFn = node.name.text;
      else if (ts.isMethodDeclaration(node) && node.name) currentFn = node.name.getText(sf);

      if (ts.isCallExpression(node)) {
        const callee = ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : ts.isIdentifier(node.expression)
            ? node.expression.text
            : "";

        if (LOCK_CALL_RE.test(callee) && !SINGLETON_LOCK_RE.test(callee)) {
          const cb = node.arguments.find(
            (a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a),
          );
          if (cb && cb.body) {
            const isSqliteTx = /transaction/i.test(callee);
            const crossings = [];
            scanBody(cb.body, isSqliteTx, 0, new Set(), crossings);
            if (crossings.length > 0) {
              const maxSev = Math.max(...crossings.map((c) => c.severity));
              findings.push({
                score: maxSev + Math.min(20, crossings.length * 4),
                file: relFile,
                fn: currentFn,
                lockName: node.expression.getText(sf).slice(0, 60),
                isSqliteTx,
                line: getLine(sf, node),
                crossings: crossings.slice(0, 8),
              });
            }
          }
        }
      }
      ts.forEachChild(node, (c) => visit(c, currentFn));
    }

    visit(sf, "<top-level>");
  }

  findings.sort((a, b) => b.score - a.score);
  return {
    stats: { filesScanned: files.length, totalFindings: findings.length },
    findings,
  };
}
