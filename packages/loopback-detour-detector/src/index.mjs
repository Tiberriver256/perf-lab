import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isOnlyInLoopHeaderIterable } from "../../ast-primitives/src/index.mjs";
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
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

const RPC_CALL_RE =
  /\b(sdk|services|ctx|client|api)\.[a-zA-Z0-9_.]+\.(get|list|read|fetch|output|metadata)\b/;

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

/**
 * Static detector for N+1 loopback/SDK RPC storms and redundant same-branch RPCs.
 * Hardened against bake-off FP classes:
 *  - Skips offset-pagination loops (while/for updating offset/cursor/page)
 *  - Skips mutually exclusive if/else return branches when detecting duplicate RPCs
 *  - Skips CLI commands and startup /health polling loops
 */
export function analyzeLoopbackDetours(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const findings = [];

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!/(sdk\.|services\.|ctx\.|127\.0\.0\.1|localhost|fetch\()/.test(text)) continue;
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const relFile = path.relative(rootDir, file);

    function visit(node, fnName, inLoop, loopIsPagination) {
      let currentFn = fnName;
      if (ts.isFunctionDeclaration(node) && node.name) currentFn = node.name.text;
      else if (ts.isMethodDeclaration(node) && node.name) currentFn = node.name.getText(sf);

      let nextInLoop = inLoop;
      let nextPagination = loopIsPagination;

      if (ts.isForOfStatement(node) || ts.isForStatement(node) || ts.isWhileStatement(node)) {
        const loopText = node.getText(sf);
        const isPagination =
          /\boffset\s*\+=|\bcursor\s*=|\b(nextCursor|nextPage|hasMore)\b|\/health/.test(loopText);
        // Skip first-match fallback loops that return/break early on first hit
        const isFirstMatchFallback =
          ts.isForOfStatement(node) && /\breturn\b/.test(node.statement.getText(sf));
        nextInLoop = true;
        nextPagination = loopIsPagination || isPagination || isFirstMatchFallback;
      } else if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ["map", "forEach", "flatMap"].includes(node.expression.name.text)
      ) {
        nextInLoop = true;
      }

      // 1. N+1 RPC inside non-pagination loop
      if (nextInLoop && !nextPagination && ts.isCallExpression(node)) {
        const exprText = node.expression.getText(sf);
        const callText = node.getText(sf);
        // Skip synchronous in-memory Map/cache/lookup `.get(...)` (e.g. `ctx.lookup.get(key)`)
        const isSyncMapGet =
          exprText.endsWith(".get") &&
          (!ts.isAwaitExpression(node.parent) ||
            /\.(?:lookup|map|cache|store|registry|byId|byKey|headers|params)\.get$/i.test(
              exprText,
            ));
        // Skip client-side React Query `useQueries(...)` hooks and explicit `if (!batch)` non-batch fallback branches
        let isClientQueryOrNonBatchFallback = false;
        let anc = node.parent;
        while (anc && !ts.isSourceFile(anc)) {
          if (
            ts.isCallExpression(anc) &&
            ts.isIdentifier(anc.expression) &&
            anc.expression.text === "useQueries"
          ) {
            isClientQueryOrNonBatchFallback = true;
            break;
          }
          if (
            ts.isIfStatement(anc) &&
            /!\s*(?:batch|useBatch|batching)\b/i.test(anc.expression.getText(sf))
          ) {
            isClientQueryOrNonBatchFallback = true;
            break;
          }
          anc = anc.parent;
        }
        if (
          RPC_CALL_RE.test(exprText) &&
          !isSyncMapGet &&
          !isClientQueryOrNonBatchFallback &&
          !isOnlyInLoopHeaderIterable(node) &&
          !/\/health/.test(callText)
        ) {
          findings.push({
            kind: "n-plus-1-loopback-rpc",
            score: 85,
            file: relFile,
            fn: currentFn,
            line: getLine(sf, node),
            rpc: exprText.slice(0, 80),
            snippet: callText.slice(0, 110),
          });
        }
      }

      // 2. Duplicate identical RPC call in the same straight-line Block (avoids if/else FP!)
      if (ts.isBlock(node)) {
        const seenInBlock = new Map();
        for (const stmt of node.statements) {
          // Only inspect top-level calls in this block (not inside nested if/else branches)
          if (!ts.isVariableStatement(stmt) && !ts.isExpressionStatement(stmt)) continue;
          const stmtText = stmt.getText(sf);
          const m = stmtText.match(
            /\bawait\s+((?:sdk|services|ctx|client|api)\.[a-zA-Z0-9_.]+\.get\([^)]{1,60}\))/,
          );
          if (m) {
            const key = m[1].replace(/\s+/g, " ");
            if (seenInBlock.has(key)) {
              findings.push({
                kind: "duplicate-same-block-rpc",
                score: 75,
                file: relFile,
                fn: currentFn,
                line: getLine(sf, stmt),
                rpc: key.slice(0, 80),
                firstLine: seenInBlock.get(key),
                snippet: stmtText.slice(0, 110),
              });
            } else {
              seenInBlock.set(key, getLine(sf, stmt));
            }
          }
        }
      }

      ts.forEachChild(node, (c) => visit(c, currentFn, nextInLoop, nextPagination));
    }

    visit(sf, "<top-level>", false, false);
  }

  findings.sort((a, b) => b.score - a.score);
  return {
    stats: { filesScanned: files.length, totalFindings: findings.length },
    findings,
  };
}
