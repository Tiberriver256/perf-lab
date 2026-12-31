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
  "scripts",
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

const MUTATING_RE =
  /\b(write|append|rename|unlink|rm|rmdir|mkdir|chmod|chown|copy|move|delete|remove|insert|update|upsert|create|save|set|put|post|patch|commit|stage|add|push|reset|checkout|install|uninstall|publish|sync|fsync|close|destroy|kill|abort|send|emit|flush|drain|migrate|promote|lock|unlock|acquire|release|waitForSelector|waitFor\w*|click|check|fill|type|press|goto|evaluate)\b/i;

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

/**
 * Returns true if the loop reads AND reassigns any variable declared outside
 * the loop (loop-carried accumulator/state like `state = await apply(state, step)`).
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

  function walk(n) {
    if (!n || ts.isFunctionLike(n)) return;
    if (ts.isVariableDeclaration(n)) {
      collectBindingNames(n.name, loopDeclared);
      if (n.initializer) walk(n.initializer);
      return;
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
      if (ts.isIdentifier(expr.left)) writes.add(expr.left.text);
      else collectIdentifiers(expr.left, reads);
      collectIdentifiers(expr.right, reads);
    } else {
      collectIdentifiers(expr, reads);
    }
  } else {
    collectIdentifiers(stmt, reads);
  }

  const text = stmt.getText(sf);
  const isMutating = awaits.some((a) => MUTATING_RE.test(getAwaitCalleeText(a.expression, sf)));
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
          if (eligible.length >= minIndependentAwaits) {
            const anyMut = eligible.some((e) => e.isMutating);
            findings.push({
              kind: "sequential-await-waterfall",
              score: 50 + eligible.length * 15 - (anyMut ? 20 : 0),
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
      if (ts.isForOfStatement(node)) {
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
          // Skip loops that break/return early (sequential search), have unknown/mutating awaits,
          // or carry state across iterations (e.g. `state = await apply(state, step)`).
          const hasEarlyExit = /\b(break|return)\b/.test(bodyText);
          const carriesState = hasLoopCarriedState(node);
          if (
            ioAwaits.length > 0 &&
            !hasEarlyExit &&
            !carriesState &&
            !hasUnknownAwait &&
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
