import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { hasObjectArgStringProp } from "../../ast-primitives/src/index.mjs";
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
  "scripts",
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

const MUTATING_RE =
  /\b(write|append|rename|unlink|rm|rmdir|mkdir|chmod|chown|copy|move|delete|remove|insert|update|upsert|create|save|set|put|post|patch|commit|stage|add|push|reset|checkout|install|uninstall|publish|sync|fsync|close|destroy|kill|abort|send|emit|flush|drain|migrate|promote|lock|unlock|acquire|release|exec|execFile|execa|spawn|waitForSelector|waitFor\w*|click|check|fill|type|press|goto|evaluate)\b/i;

const IO_BOUNDARY_RE =
  /\b(readFile|readdir|stat|lstat|realpath|access|open|fsync|fetch|request|get|list|load|resolve|discover|inspect|find|query|select|exec|execFile|spawn|runGit|git|rpc|call|invoke|probe|check|lookup|(?:fetch|read|load|list|resolve|discover|inspect|find)[A-Z]\w*)\b/;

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
      if (/smoke|fixture|fake-|mock|ContractSuite|TestSuite/i.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function collectIdentifiers(node, out = new Set()) {
  if (node.kind === ts.SyntaxKind.ThisKeyword) {
    out.add("this");
    return;
  }
  if (ts.isIdentifier(node)) {
    const parent = node.parent;
    if (parent && ts.isPropertyAccessExpression(parent) && parent.name === node) return;
    if (parent && ts.isPropertyAssignment(parent) && parent.name === node) return;
    out.add(node.text);
    return;
  }
  ts.forEachChild(node, (c) => {
    collectIdentifiers(c, out);
  });
}

function collectBindingNames(name, out = new Set()) {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
  } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

function findAwaitExpressions(node, out = []) {
  if (ts.isFunctionLike(node)) return;
  if (ts.isAwaitExpression(node)) {
    out.push(node);
    return;
  }
  ts.forEachChild(node, (c) => {
    findAwaitExpressions(c, out);
  });
}

const PURE_SYNC_CALLEES = new Set([
  "JSON.parse",
  "JSON.stringify",
  "Object.keys",
  "Object.values",
  "Object.entries",
  "Object.fromEntries",
  "Array.isArray",
  "Array.from",
  "String",
  "Number",
  "Boolean",
  "parseInt",
  "parseFloat",
  "encodeURI",
  "encodeURIComponent",
  "decodeURI",
  "decodeURIComponent",
  "path.join",
  "path.resolve",
  "path.dirname",
  "path.basename",
  "path.extname",
  "join",
  "resolve",
  "dirname",
  "basename",
  "extname",
]);

function hasPotentiallySideEffectingSyncCall(node, sf) {
  let found = false;
  function walk(n) {
    if (found || ts.isFunctionLike(n)) return;
    if (ts.isCallExpression(n)) {
      const calleeText = n.expression.getText(sf);
      if (
        !PURE_SYNC_CALLEES.has(calleeText) &&
        !calleeText.startsWith("Math.") &&
        !calleeText.startsWith("Number.")
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  return found;
}

function isAssignmentOp(kind) {
  return (
    kind === ts.SyntaxKind.EqualsToken ||
    kind === ts.SyntaxKind.PlusEqualsToken ||
    kind === ts.SyntaxKind.MinusEqualsToken ||
    kind === ts.SyntaxKind.AsteriskEqualsToken ||
    kind === ts.SyntaxKind.SlashEqualsToken ||
    kind === ts.SyntaxKind.PercentEqualsToken ||
    kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken ||
    kind === ts.SyntaxKind.AmpersandEqualsToken ||
    kind === ts.SyntaxKind.BarEqualsToken ||
    kind === ts.SyntaxKind.CaretEqualsToken ||
    kind === ts.SyntaxKind.LessThanLessThanEqualsToken ||
    kind === ts.SyntaxKind.GreaterThanGreaterThanEqualsToken ||
    kind === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken ||
    kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
    kind === ts.SyntaxKind.BarBarEqualsToken ||
    kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken
  );
}

function collectDestructuringAssignNames(lhs, out) {
  if (!lhs) return;
  if (ts.isIdentifier(lhs)) out.add(lhs.text);
  else if (ts.isParenthesizedExpression(lhs)) collectDestructuringAssignNames(lhs.expression, out);
  else if (ts.isArrayLiteralExpression(lhs)) {
    for (const el of lhs.elements) {
      if (ts.isSpreadElement(el)) collectDestructuringAssignNames(el.expression, out);
      else collectDestructuringAssignNames(el, out);
    }
  } else if (ts.isObjectLiteralExpression(lhs)) {
    for (const prop of lhs.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) out.add(prop.name.text);
      else if (ts.isPropertyAssignment(prop))
        collectDestructuringAssignNames(prop.initializer, out);
      else if (ts.isSpreadAssignment(prop)) collectDestructuringAssignNames(prop.expression, out);
    }
  }
}

function unwrapExpr(expr) {
  let cur = expr;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isTinyStaticIterable(expr) {
  const u = unwrapExpr(expr);
  if (!u) return false;
  if (ts.isArrayLiteralExpression(u)) {
    return u.elements.length <= 2 && !u.elements.some((el) => ts.isSpreadElement(el));
  }
  if (
    ts.isNewExpression(u) &&
    ts.isIdentifier(u.expression) &&
    u.expression.text === "Set" &&
    u.arguments &&
    u.arguments.length === 1
  ) {
    const arg0 = unwrapExpr(u.arguments[0]);
    if (
      arg0 &&
      ts.isArrayLiteralExpression(arg0) &&
      arg0.elements.length <= 2 &&
      !arg0.elements.some((el) => ts.isSpreadElement(el))
    ) {
      return true;
    }
  }
  return false;
}

const MUTATING_HELPER_RE = /^(?:merge|apply|accumulate|assign)/i;
const LOCAL_FS_META_CALL_RE = /(?:^|\.)(?:stat|lstat|fstat|realpath|access)$/;

function collectLocalFsMetaOnlyFns(sf) {
  const metaFns = new Set();
  function checkFn(fnNode, name) {
    if (!fnNode.body || !name) return;
    const awaits = [];
    findAwaitExpressions(fnNode.body, awaits);
    if (awaits.length === 0) return;
    const allMeta = awaits.every((a) =>
      LOCAL_FS_META_CALL_RE.test(getAwaitCalleeText(a.expression, sf)),
    );
    if (allMeta) metaFns.add(name);
  }
  function walk(n) {
    if (ts.isFunctionDeclaration(n) && n.name) checkFn(n, n.name.text);
    else if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      ts.isFunctionLike(n.initializer)
    ) {
      checkFn(n.initializer, n.name.text);
    }
    ts.forEachChild(n, walk);
  }
  walk(sf);
  return metaFns;
}

/**
 * Returns true if the loop reads AND reassigns any variable declared outside
 * the loop (loop-carried accumulator/state like `state = await apply(state, step)`),
 * or passes an outer-declared collection to a mutating helper (`merge*`, `apply*`,
 * `accumulate*`, `assign*`).
 */
function hasLoopCarriedState(forOfNode) {
  const loopDeclared = new Set();
  if (ts.isVariableDeclarationList(forOfNode.initializer)) {
    for (const decl of forOfNode.initializer.declarations) {
      collectBindingNames(decl.name, loopDeclared);
    }
  }

  const assigned = new Set();
  const reads = new Set();
  const mutatedByHelper = new Set();

  function walk(n) {
    if (!n || ts.isFunctionLike(n)) return;
    if (ts.isVariableDeclaration(n)) {
      collectBindingNames(n.name, loopDeclared);
      if (n.initializer) walk(n.initializer);
      return;
    }
    if (ts.isCallExpression(n) && n.arguments.length > 0) {
      const calleeName = ts.isIdentifier(n.expression)
        ? n.expression.text
        : ts.isPropertyAccessExpression(n.expression)
          ? n.expression.name.text
          : "";
      if (MUTATING_HELPER_RE.test(calleeName)) {
        const arg0 = unwrapExpr(n.arguments[0]);
        if (arg0 && ts.isIdentifier(arg0)) {
          mutatedByHelper.add(arg0.text);
        }
      }
    }
    if (ts.isBinaryExpression(n) && isAssignmentOp(n.operatorToken.kind)) {
      if (n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        if (ts.isIdentifier(n.left)) {
          assigned.add(n.left.text);
        } else if (ts.isArrayLiteralExpression(n.left) || ts.isObjectLiteralExpression(n.left)) {
          collectDestructuringAssignNames(n.left, assigned);
        } else {
          walk(n.left);
        }
      } else {
        // Compound assignment (`x += ...`) both reads and assigns `x`
        if (ts.isIdentifier(n.left)) {
          assigned.add(n.left.text);
          reads.add(n.left.text);
        } else {
          walk(n.left);
        }
      }
      walk(n.right);
      return;
    }
    if (
      (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
      (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      if (ts.isIdentifier(n.operand)) {
        assigned.add(n.operand.text);
        reads.add(n.operand.text);
      }
      return;
    }
    if (ts.isIdentifier(n)) {
      const parent = n.parent;
      if (parent && ts.isPropertyAccessExpression(parent) && parent.name === n) return;
      if (parent && ts.isPropertyAssignment(parent) && parent.name === n) return;
      reads.add(n.text);
      return;
    }
    ts.forEachChild(n, walk);
  }

  walk(forOfNode.statement);

  for (const name of assigned) {
    if (!loopDeclared.has(name) && reads.has(name)) {
      return true;
    }
  }
  for (const name of mutatedByHelper) {
    if (!loopDeclared.has(name)) {
      return true;
    }
  }
  return false;
}

function getAwaitCalleeText(expr, sf) {
  let e = expr;
  while (
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isSatisfiesExpression(e)
  ) {
    e = e.expression;
  }
  if (!ts.isCallExpression(e)) {
    return e.getText(sf);
  }
  const parts = [];
  let cur = e;
  while (ts.isCallExpression(cur)) {
    const callee = cur.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      parts.push(callee.name.text);
      cur = callee.expression;
      if (!ts.isCallExpression(cur)) {
        parts.push(cur.getText(sf));
        break;
      }
    } else if (ts.isIdentifier(callee)) {
      parts.push(callee.text);
      break;
    } else {
      parts.push(callee.getText(sf));
      break;
    }
  }
  return parts.reverse().join(".");
}

function getStatementInfo(stmt, sf) {
  const awaits = [];
  ts.forEachChild(stmt, (c) => {
    findAwaitExpressions(c, awaits);
  });
  const writes = new Set();
  const reads = new Set();

  if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) {
      collectBindingNames(decl.name, writes);
      if (decl.initializer) collectIdentifiers(decl.initializer, reads);
    }
  } else if (ts.isExpressionStatement(stmt)) {
    const expr = stmt.expression;
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (ts.isIdentifier(expr.left)) {
        writes.add(expr.left.text);
      } else {
        // Property/element assignment (`rawSnapshot.file = await ...` or `this.#root = await ...`) mutates the root object
        let root = expr.left;
        while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) {
          root = root.expression;
        }
        if (ts.isIdentifier(root)) writes.add(root.text);
        else if (root.kind === ts.SyntaxKind.ThisKeyword) writes.add("this");
        collectIdentifiers(expr.left, reads);
      }
      collectIdentifiers(expr.right, reads);
    } else {
      collectIdentifiers(expr, reads);
    }
  } else {
    collectIdentifiers(stmt, reads);
  }

  const text = stmt.getText(sf);
  // Treat Bun/zx shell tagged templates (`await $\`git clone ...\``), microtask yield barriers
  // (`await Promise.resolve()`), and mutation/import query calls (`this.query(nodeImportQuery, ...)`) as mutating barriers
  const hasShellOrBarrierAwait = awaits.some((a) => {
    let cur = a.expression;
    while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      cur = cur.expression.expression;
    }
    if (ts.isTaggedTemplateExpression(cur) && cur.tag.getText(sf) === "$") return true;
    const exprText = a.expression.getText(sf);
    if (/^Promise\.resolve\s*\(\s*\)$/.test(exprText)) return true;
    if (
      ts.isCallExpression(a.expression) &&
      a.expression.arguments.length >= 1 &&
      /(?:importQuery|writeQuery|upsertQuery|mutationQuery|deleteQuery|insertQuery|mergeQuery)/i.test(
        a.expression.arguments[0].getText(sf),
      )
    ) {
      return true;
    }
    return false;
  });
  const isMutating =
    hasShellOrBarrierAwait ||
    awaits.some((a) => MUTATING_RE.test(getAwaitCalleeText(a.expression, sf)));
  const isIoBoundary = awaits.some((a) =>
    IO_BOUNDARY_RE.test(getAwaitCalleeText(a.expression, sf)),
  );
  const hasNonIoAwait = awaits.some(
    (a) => !IO_BOUNDARY_RE.test(getAwaitCalleeText(a.expression, sf)),
  );
  const hasSyncSideEffect = awaits.length === 0 && hasPotentiallySideEffectingSyncCall(stmt, sf);
  return {
    stmt,
    awaits,
    writes,
    reads,
    text,
    isMutating,
    isIoBoundary,
    hasNonIoAwait,
    hasSyncSideEffect,
    line: getLine(sf, stmt),
  };
}

/**
 * Detect independent sequential awaits and parallelizable async for-of loops.
 * By default filters out mutating side-effect sequences to avoid false positives on ordered writes/state machines.
 */
export function analyzeAsyncWaterfalls(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const includeMutating = options.includeMutating ?? false;
  const minIndependentAwaits = options.minIndependentAwaits ?? 2;
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const findings = [];

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes("await")) continue;
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const relFile = path.relative(rootDir, file);
    // DB migration files intentionally execute ordered DDL/extension/index steps sequentially
    if (/(?:^|\/)migrations?\//i.test(relFile.replaceAll("\\", "/"))) continue;
    const localFsMetaFns = collectLocalFsMetaOnlyFns(sf);

    function visit(node, fnName) {
      let currentFn = fnName;
      if (ts.isFunctionDeclaration(node) && node.name) currentFn = node.name.text;
      else if (ts.isMethodDeclaration(node) && node.name) currentFn = node.name.getText(sf);
      else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isFunctionLike(node.initializer)
      ) {
        currentFn = node.name.text;
      }

      // 1. Sequential independent awaits inside a Block
      if (ts.isBlock(node)) {
        const infos = node.statements.map((s) => getStatementInfo(s, sf));
        let run = [];

        const flushRun = () => {
          if (run.length < minIndependentAwaits) {
            run = [];
            return;
          }
          // Build def-use dependency graph among statements in run
          const writtenBy = new Map();
          const independentRoots = [];
          const edges = [];
          for (let i = 0; i < run.length; i++) {
            const info = run[i];
            let hasDep = false;
            for (const r of info.reads) {
              if (writtenBy.has(r)) {
                hasDep = true;
                edges.push([writtenBy.get(r), i]);
              }
            }
            if (!hasDep) independentRoots.push(info);
            for (const w of info.writes) writtenBy.set(w, i);
          }

          const eligible = independentRoots.filter(
            (info) => info.isIoBoundary && (includeMutating || !info.isMutating),
          );
          // Skip ordered SQL session setup / DDL statements, statements sharing an explicit `transaction`
          // or row lock (`FOR UPDATE` / `FOR NO KEY UPDATE`), single-connection `driver.query` / `PRAGMA` / `set_config`
          // introspection probes, void side-effecting `load*`/`resolve*`/`loadPackage` calls, or interactive CLI prompts.
          const hasOrderedDbBarrier = run.some((info) => {
            const t = info.stmt.getText(sf);
            return (
              /\b(?:SET\s+LOCAL|CREATE\s+EXTENSION|CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+(?:INDEX|TABLE)|CREATE\s+(?:UNLOGGED\s+|TEMP(?:ORARY)?\s+)?TABLE|ALTER\s+TABLE|FOR\s+(?:NO\s+KEY\s+)?UPDATE|FOR\s+SHARE|PRAGMA\s+|set_config\s*\(|current_setting\s*\()\b/i.test(
                t,
              ) ||
              /\.\s*forUpdate\s*\(/.test(t) ||
              /\.\s*transacting\s*\(|\(\s*(?:trx|tx)\b|\b(?:trx|tx)\.\w+\s*\(/.test(t) ||
              /\bgit\.(?:fetch|raw|checkout|reset|clean|pull|push|merge|rebase)\s*\(/.test(t) ||
              info.awaits.some((a) => {
                const call = unwrapExpr(a.expression);
                if (!ts.isCallExpression(call)) return false;
                const callee = call.expression;
                const isGitCall =
                  (ts.isIdentifier(callee) && callee.text === "git") ||
                  (ts.isPropertyAccessExpression(callee) && callee.name.text === "git");
                if (!isGitCall || call.arguments.length === 0) return false;
                const arg0 = unwrapExpr(call.arguments[0]);
                if (!ts.isArrayLiteralExpression(arg0) || arg0.elements.length === 0) return false;
                const firstEl = unwrapExpr(arg0.elements[0]);
                return (
                  ts.isStringLiteral(firstEl) &&
                  /^(?:config|add|commit|checkout|reset|rm|mv|branch|tag|merge|rebase|pull|push|fetch|clean|remote|init|clone)$/.test(
                    firstEl.text,
                  )
                );
              }) ||
              /\b(?:serviceRegistry|container|injector)\s*\.\s*get\s*\(/.test(t) ||
              /\b(?:transaction|dbTransaction|SAVEPOINT|ROLLBACK|COMMIT)\b/i.test(t) ||
              (/\bdriver\b/.test(t) && /control-adapter/i.test(relFile)) ||
              /\bloadPackage\s*\(/.test(t) ||
              (/\bresolve[A-Z]\w*\s*\(/.test(t) &&
                /\b(?:prompt|provide|name\s+the|--[a-z])/i.test(t))
            );
          });
          // Skip intentional sequential fallback inside `if (sameClient) { await a; await b; } else { await Promise.allSettled([...]); }`
          const hasParallelSiblingElse =
            node.parent &&
            ts.isIfStatement(node.parent) &&
            node.parent.thenStatement === node &&
            Boolean(node.parent.elseStatement) &&
            /\bPromise\.all(?:Settled)?\s*\(/.test(node.parent.elseStatement.getText(sf));
          // Skip functions wrapped in a transaction helper elsewhere in the same file (`wrapWriteInTransaction(fnName)`)
          const escFn = currentFn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const isWrappedInTransaction =
            currentFn !== "<top-level>" &&
            new RegExp(
              `\\b(?:wrap\\w*InTransaction|withTransaction|inTransaction)\\s*\\(\\s*${escFn}\\s*\\)`,
            ).test(text);
          // Skip waterfalls where an earlier void ExpressionStatement (`await this.loadConfiguration(...)`,
          // mutating HTTP PATCH/POST/PUT/DELETE, or query `.cancel()`/`.invalidate()`) mutates or settles state
          // before a subsequent read.
          const hasVoidSetupExpr = eligible.some((info) => {
            if (!ts.isExpressionStatement(info.stmt)) return false;
            const stmtText = info.stmt.getText(sf);
            const isVoidHeadPreflight = info.awaits.some((a) => {
              const call = unwrapExpr(a.expression);
              return (
                ts.isCallExpression(call) &&
                ts.isIdentifier(call.expression) &&
                call.expression.text === "fetch" &&
                hasObjectArgStringProp(call, "method", "HEAD")
              );
            });
            return (
              isVoidHeadPreflight ||
              /\b(?:load|init|setup|register|configure|prepare|validate)\w*(?:(?:\?\.|\.)\w+)?(?:\?\.)?\s*\(/i.test(
                stmtText,
              ) ||
              /\b(?:batchWrite|reload\w*Config|writeTextFile|writeFile|runGit)\b/.test(stmtText) ||
              /\brequest\s*\([^,]+,\s*\{/.test(stmtText) ||
              /\bmethod\s*:\s*["'](?:POST|PUT|PATCH|DELETE)["']/i.test(stmtText) ||
              /\.\s*(?:cancel|invalidate|reset|flush)\s*\(/i.test(stmtText)
            );
          });
          // Skip 2-statement waterfalls where EVERY await is a conditional ternary (`id ? await ... : null`),
          // since polymorphic entity lookups (`collectionId ? ... : null`, `documentId ? ... : null`) are
          // frequently mutually exclusive at runtime.
          const allConditionalTernaries =
            eligible.length === 2 &&
            eligible.every((info) => {
              if (!ts.isVariableStatement(info.stmt)) return false;
              const decl = info.stmt.declarationList.declarations[0];
              return Boolean(decl?.initializer && ts.isConditionalExpression(decl.initializer));
            });
          const hasSharedTxContextWrites =
            eligible.length >= 2 &&
            eligible.every(
              (info) =>
                ts.isExpressionStatement(info.stmt) &&
                /,\s*(?:ctx|tx|trx|transaction)\s*\)/.test(info.stmt.getText(sf)),
            );
          // Skip waterfalls whose first eligible await is a same-file auth/session gate that throws
          // UNAUTHORIZED / FORBIDDEN (e.g. `resolveRegistrationUser`), which must fail before subsequent work runs.
          const firstIsAuthGate =
            eligible.length >= 2 &&
            eligible[0].awaits.some((a) => {
              const call = unwrapExpr(a.expression);
              if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return false;
              const calleeName = call.expression.text;
              let throwsAuth = false;
              const findFn = (n) => {
                if (throwsAuth || !n) return;
                const isMatch =
                  (ts.isFunctionDeclaration(n) && n.name?.text === calleeName) ||
                  (ts.isVariableDeclaration(n) &&
                    ts.isIdentifier(n.name) &&
                    n.name.text === calleeName &&
                    n.initializer &&
                    ts.isFunctionLike(n.initializer));
                if (isMatch) {
                  const fnBody = ts.isFunctionDeclaration(n) ? n.body : n.initializer.body;
                  if (fnBody) {
                    const scanThrow = (t) => {
                      if (throwsAuth || !t) return;
                      if (
                        ts.isThrowStatement(t) &&
                        /\b(?:UNAUTHORIZED|FORBIDDEN|SESSION_REQUIRED|UNAUTHENTICATED)\b/.test(
                          t.getText(sf),
                        )
                      ) {
                        throwsAuth = true;
                        return;
                      }
                      ts.forEachChild(t, scanThrow);
                    };
                    scanThrow(fnBody);
                  }
                  return;
                }
                ts.forEachChild(n, findFn);
              };
              findFn(sf);
              return throwsAuth;
            });
          if (
            eligible.length >= minIndependentAwaits &&
            !hasOrderedDbBarrier &&
            !hasParallelSiblingElse &&
            !isWrappedInTransaction &&
            !allConditionalTernaries &&
            !hasVoidSetupExpr &&
            !hasSharedTxContextWrites &&
            !firstIsAuthGate
          ) {
            const anyMut = eligible.some((e) => e.isMutating);
            const isLocalFsMetaPair =
              eligible.length === 2 &&
              eligible.every((e) =>
                e.awaits.every((a) => {
                  const callee = getAwaitCalleeText(a.expression, sf);
                  return LOCAL_FS_META_CALL_RE.test(callee) || localFsMetaFns.has(callee);
                }),
              );
            const baseScore = 50 + eligible.length * 15 - (anyMut ? 20 : 0);
            findings.push({
              kind: "sequential-await-waterfall",
              score: isLocalFsMetaPair ? 55 : baseScore,
              file: relFile,
              fn: currentFn,
              line: eligible[0].line,
              endLine: eligible[eligible.length - 1].line,
              independentCount: eligible.length,
              mutating: anyMut,
              awaits: eligible.map((e) => ({
                line: e.line,
                expr: e.awaits[0].expression.getText(sf).slice(0, 100),
              })),
            });
          }
          run = [];
        };

        for (const info of infos) {
          if (
            info.awaits.length > 0 &&
            (ts.isVariableStatement(info.stmt) || ts.isExpressionStatement(info.stmt))
          ) {
            // Any intervening non-I/O, unknown, or mutating await is a state barrier
            // that MUST end the current independent-await run.
            if (!info.isIoBoundary || info.hasNonIoAwait || (!includeMutating && info.isMutating)) {
              flushRun();
            } else {
              run.push(info);
            }
          } else if (
            ts.isVariableStatement(info.stmt) &&
            info.awaits.length === 0 &&
            !info.hasSyncSideEffect
          ) {
            // Pure sync variable binding between awaits: keep run alive
            run.push(info);
          } else {
            flushRun();
          }
        }
        flushRun();
      }

      // 2. Independent for-of { await ... } loops
      if (
        ts.isForOfStatement(node) &&
        !isTinyStaticIterable(node.expression) &&
        !/\b(?:hash|hasher|hmac|sha\d*|md5|cipher|decipher)\s*\.\s*update\s*\(/.test(
          node.statement.getText(sf),
        )
      ) {
        const awaits = [];
        findAwaitExpressions(node.statement, awaits);
        if (awaits.length > 0) {
          const ioAwaits = awaits.filter((a) =>
            IO_BOUNDARY_RE.test(getAwaitCalleeText(a.expression, sf)),
          );
          const mutAwaits = awaits.filter((a) =>
            MUTATING_RE.test(getAwaitCalleeText(a.expression, sf)),
          );
          const hasUnknownAwait = awaits.some(
            (a) => !IO_BOUNDARY_RE.test(getAwaitCalleeText(a.expression, sf)),
          );
          const bodyText = node.statement.getText(sf);
          const iterText = node.expression.getText(sf);
          // Skip loops that break/return/throw early (sequential search/validation), yield lazily in an AsyncGenerator,
          // have unknown/mutating awaits, carry state across iterations, run inside a single SQL transaction, or execute ordered DDL statements.
          const hasEarlyExit = /\b(break|return|throw|yield)\b/.test(bodyText);
          const carriesState = hasLoopCarriedState(node);
          const isOrderedDdlLoop =
            /(?:statements?ToExecute|sqlStatements|ddl|migrations?)/i.test(iterText) ||
            /getSortedPlugin(?:sByHook|Hooks)/i.test(iterText) ||
            /\bLOCK\.(?:NO_KEY_UPDATE|UPDATE|SHARE|KEY_SHARE)\b/.test(bodyText) ||
            /\bmergeConfig\s*\(/.test(bodyText) ||
            /\.\s*(?:init|initialize)(?:\?\.)?\s*\(/.test(bodyText) ||
            (/\bdriver\.query\b/.test(bodyText) &&
              (/control-adapter/i.test(relFile) || /\bPRAGMA\s+/i.test(bodyText))) ||
            (/(?:dStmnt|statement)\b/i.test(bodyText) &&
              /(?:push|migrate|schema|apply)/i.test(currentFn));
          let inTransaction =
            /\bawait\s+(?:trx|tx)\s*(?:<[^>]+>)?\s*\(|\b(?:trx|tx)\s*[),]|transaction['"]?s?\s+connection/i.test(
              node.getFullText(sf),
            );
          let txCur = node.parent;
          while (txCur && !ts.isSourceFile(txCur)) {
            if (
              ts.isIfStatement(txCur) &&
              (/\binTransaction\s*(?:\?\.)?\(/.test(txCur.expression.getText(sf)) ||
                (txCur.elseStatement &&
                  /\b(?:Promise\.all|async\.map)\b/.test(txCur.elseStatement.getText(sf))))
            ) {
              inTransaction = true;
              break;
            }
            if (
              ts.isFunctionLike(txCur) &&
              txCur.parameters?.some((p) =>
                /\b(?:trx|txOpaque|DatabaseTransaction|Knex\.Transaction)\b/.test(p.getText(sf)),
              )
            ) {
              inTransaction = true;
              break;
            }
            if (ts.isBlock(txCur)) {
              const blkText = txCur.getFullText(sf);
              if (
                /(?:\bbeginTransaction\s*\(|['"`]BEGIN['"`]|\.transaction\s*\(|transaction['’]?s?\s+connection)/i.test(
                  blkText,
                )
              ) {
                inTransaction = true;
                break;
              }
            }
            if (
              ts.isCallExpression(txCur) &&
              ts.isPropertyAccessExpression(txCur.expression) &&
              txCur.expression.name.text === "transaction"
            ) {
              inTransaction = true;
              break;
            }
            txCur = txCur.parent;
          }
          // Skip `for await (... of asyncIterable)` streaming iterators (each chunk must be drained sequentially)
          const isForAwait = ts.isForOfStatement(node) && Boolean(node.awaitModifier);
          const isWrappedInTxLoop =
            currentFn !== "<top-level>" &&
            new RegExp(
              `\\b(?:wrap\\w*InTransaction|withTransaction|inTransaction)\\s*\\(\\s*${currentFn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\)`,
            ).test(text);
          if (
            !isForAwait &&
            !isWrappedInTxLoop &&
            ioAwaits.length > 0 &&
            !hasEarlyExit &&
            !carriesState &&
            !hasUnknownAwait &&
            !isOrderedDdlLoop &&
            !inTransaction &&
            (includeMutating || mutAwaits.length === 0)
          ) {
            findings.push({
              kind: "serial-await-loop",
              score: 60 + ioAwaits.length * 10 - (mutAwaits.length > 0 ? 20 : 0),
              file: relFile,
              fn: currentFn,
              line: getLine(sf, node),
              endLine: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
              independentCount: ioAwaits.length,
              mutating: mutAwaits.length > 0,
              awaits: ioAwaits.map((a) => ({
                line: getLine(sf, a),
                expr: a.expression.getText(sf).slice(0, 100),
              })),
            });
          }
        }
      }

      ts.forEachChild(node, (c) => visit(c, currentFn));
    }

    visit(sf, "<top-level>");
  }

  findings.sort((a, b) => b.score - a.score);
  return {
    stats: {
      filesScanned: files.length,
      totalFindings: findings.length,
      waterfalls: findings.filter((f) => f.kind === "sequential-await-waterfall").length,
      serialLoops: findings.filter((f) => f.kind === "serial-await-loop").length,
    },
    findings,
  };
}
