import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  hasObjectArgStringProp,
  isInteractiveCliCommandFile,
  isStringType,
} from "../../ast-primitives/src/index.mjs";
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
  ".github",
  "fixtures",
  "testing",
  "migrations",
  "cli",
  "scripts",
  "tools",
  "tooling",
  "release-tooling",
  "generator",
  "generators",
  "codegen",
  "codemods",
  "__fixtures__",
  "eslint-plugin",
  "oxlint-plugin",
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

const SKIP_FILE_RE =
  /(migrate|migration|seed|smoke|fixture|fake-|mock|cli\.|bin\.|\.config\.|build-|bundle[^/]*\.[cm]?[jt]s$|generate[.-]|codegen|jestResolver)/i;
const SKIP_FN_RE = /^(?:migrate|init|setup|shutdown|teardown|pruneRotated|closeAll|fix$)/i;

const SYNC_WEIGHTS = {
  spawnSync: 100,
  execFileSync: 100,
  execSync: 100,
  readFileSync: 45,
  writeFileSync: 45,
  appendFileSync: 40,
  readdirSync: 40,
  readlinkSync: 35,
  statSync: 30,
  lstatSync: 30,
  renameSync: 40,
  unlinkSync: 35,
  mkdirSync: 30,
  gzipSync: 60,
  gunzipSync: 60,
  brotliCompressSync: 70,
  pbkdf2Sync: 90,
  scryptSync: 90,
};

const ARRAY_LOOP_METHODS = new Set(["map", "forEach", "filter", "flatMap", "reduce"]);

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        ignoreDirs.has(entry.name) ||
        entry.name.startsWith("create-") ||
        entry.name.startsWith("eslint-plugin-")
      )
        continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (!/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name)) continue;
      if (/\.(test|spec|d|stories)\./.test(entry.name)) continue;
      if (SKIP_FILE_RE.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function isStandaloneCliScript(text) {
  if (/\brequire\.main\s*===\s*module\b/.test(text)) return true;
  if (text.startsWith("#!") && !/\b(?:createServer|express|fastify|hono|koa)\b/.test(text)) {
    return true;
  }
  // Electron preload scripts (`contextBridge.exposeInMainWorld`) run once at window bootstrap
  if (/\bcontextBridge\.exposeInMainWorld\b/.test(text)) return true;
  // One-shot build/CLI scripts invoking `tsup.build` / `esbuild.build` / `parseArgs` with top-level `main()`
  if (
    (/\b(?:tsup|esbuild)\.build\s*\(/.test(text) || /\bparseArgs\s*\(/.test(text)) &&
    /(?:^|\n)\s*main\s*\(\s*\)/.test(text)
  ) {
    return true;
  }
  return false;
}

function stmtAlwaysExits(stmt) {
  if (!stmt) return false;
  if (
    ts.isReturnStatement(stmt) ||
    ts.isThrowStatement(stmt) ||
    ts.isBreakStatement(stmt) ||
    ts.isContinueStatement(stmt)
  ) {
    return true;
  }
  if (ts.isBlock(stmt) && stmt.statements.length > 0) {
    return stmtAlwaysExits(stmt.statements[stmt.statements.length - 1]);
  }
  return false;
}

/**
 * Static event-loop starvation span analyzer for long-running server/daemon/UI processes.
 * Automatically excludes CLI/scripts/migration/shutdown paths and time-sliced loops
 * (setImmediate / yield), scoring uninterrupted synchronous stretches weighted by
 * sync subprocess/FS/zlib/crypto calls and loop depth.
 */
export function analyzeStarvationSpans(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const minScore = options.minScore ?? 75;
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const findings = [];

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (isStandaloneCliScript(text)) continue;
    // Skip Node Module.registerHooks (sync-only loader hook API) and synchronous metro.config helpers
    if (
      /\bregisterHooks\s*\(/.test(text) ||
      /\bmetro\.config\b/i.test(text) ||
      /NativeMetro\.[cm]?[jt]s$/i.test(file)
    ) {
      continue;
    }
    if (!/(Sync\b|JSON\.stringify|JSON\.parse|getBoundingClientRect|getComputedStyle)/.test(text))
      continue;
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const relFile = path.relative(rootDir, file);
    if (isInteractiveCliCommandFile(sf, relFile)) continue;

    function visitFn(fnNode, fnName) {
      if (!fnNode.body || SKIP_FN_RE.test(fnName)) return;
      const bodyText = fnNode.body.getText(sf);
      // Skip functions that explicitly time-slice via setImmediate / yieldToEventLoop / scheduler.yield
      if (/\b(setImmediate|yieldToEventLoop|yieldThread|scheduler\.yield)\b/.test(bodyText)) return;

      const DOM_WRITE_RE =
        /\.(setAttribute|removeAttribute|classList\.(?:add|remove|toggle)|style\.(?!opacity\b|transform\b|backgroundColor\b|color\b|visibility\b|pointerEvents\b|cursor\b|zIndex\b))/;

      function hasDomWriteInEnclosingLoop(node) {
        let cur = node.parent;
        while (cur && cur !== fnNode.body) {
          if (
            ts.isForStatement(cur) ||
            ts.isForOfStatement(cur) ||
            ts.isForInStatement(cur) ||
            ts.isWhileStatement(cur) ||
            ts.isDoStatement(cur)
          ) {
            return DOM_WRITE_RE.test(cur.statement.getText(sf));
          }
          if (
            ts.isCallExpression(cur) &&
            ts.isPropertyAccessExpression(cur.expression) &&
            ARRAY_LOOP_METHODS.has(cur.expression.name.text)
          ) {
            return cur.arguments.some((arg) => DOM_WRITE_RE.test(arg.getText(sf)));
          }
          cur = cur.parent;
        }
        return false;
      }

      function getEqDispatchVar(expr) {
        if (
          ts.isBinaryExpression(expr) &&
          (expr.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            expr.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)
        ) {
          if (
            ts.isIdentifier(expr.left) &&
            (ts.isStringLiteral(expr.right) || ts.isNumericLiteral(expr.right))
          ) {
            return { varName: expr.left.text, literal: expr.right.text };
          }
          if (
            ts.isIdentifier(expr.right) &&
            (ts.isStringLiteral(expr.left) || ts.isNumericLiteral(expr.left))
          ) {
            return { varName: expr.right.text, literal: expr.left.text };
          }
        }
        return null;
      }

      function walkStatements(stmts, startIdx, loopDepth) {
        let score = 0;
        const sinks = [];
        for (let i = startIdx; i < stmts.length; i++) {
          const st = stmts[i];
          // Mutually exclusive `if (v === 'a') { ... } if (v === 'b') { ... }` dispatch chain:
          // at most one branch can run, so take max rather than summing all branches.
          if (ts.isIfStatement(st) && !st.elseStatement) {
            const firstEq = getEqDispatchVar(st.expression);
            if (firstEq) {
              const seenLits = new Set([firstEq.literal]);
              let j = i + 1;
              while (j < stmts.length && ts.isIfStatement(stmts[j]) && !stmts[j].elseStatement) {
                const nextEq = getEqDispatchVar(stmts[j].expression);
                if (!nextEq || nextEq.varName !== firstEq.varName || seenLits.has(nextEq.literal)) {
                  break;
                }
                seenLits.add(nextEq.literal);
                j++;
              }
              if (j > i + 1) {
                let best = { score: 0, sinks: [] };
                for (let k = i; k < j; k++) {
                  const res = walk(stmts[k], loopDepth);
                  if (res.score > best.score) best = res;
                }
                score += best.score;
                sinks.push(...best.sinks);
                i = j - 1;
                continue;
              }
            }
          }
          if (ts.isIfStatement(st) && !st.elseStatement && stmtAlwaysExits(st.thenStatement)) {
            const cond = walk(st.expression, loopDepth);
            const thenRes = walk(st.thenStatement, loopDepth);
            const fallthrough = walkStatements(stmts, i + 1, loopDepth);
            const picked = thenRes.score >= fallthrough.score ? thenRes : fallthrough;
            return {
              score: score + cond.score + picked.score,
              sinks: [...sinks, ...cond.sinks, ...picked.sinks],
            };
          }
          if (
            loopDepth === 0 &&
            ts.isTryStatement(st) &&
            /\bawait\b/.test(st.tryBlock.getText(sf))
          ) {
            const tryRes = walk(st.tryBlock, loopDepth);
            const catchRes = st.catchClause
              ? walk(st.catchClause.block, loopDepth)
              : { score: 0, sinks: [] };
            const finallyRes = st.finallyBlock
              ? walk(st.finallyBlock, loopDepth)
              : { score: 0, sinks: [] };
            const post = walkStatements(stmts, i + 1, loopDepth);
            const beforeAndTry = {
              score: score + tryRes.score,
              sinks: [...sinks, ...tryRes.sinks],
            };
            const afterTurn = {
              score: finallyRes.score + post.score,
              sinks: [...finallyRes.sinks, ...post.sinks],
            };
            let best = beforeAndTry;
            for (const cand of [catchRes, afterTurn]) {
              if (cand.score > best.score) best = cand;
            }
            return best;
          }
          const res = walk(st, loopDepth);
          score += res.score;
          sinks.push(...res.sinks);
        }
        return { score, sinks };
      }

      function walk(n, loopDepth) {
        if (!n) return { score: 0, sinks: [] };
        if (n !== fnNode.body && ts.isFunctionLike(n)) return { score: 0, sinks: [] };

        if (ts.isBlock(n)) {
          return walkStatements(n.statements, 0, loopDepth);
        }

        if (ts.isIfStatement(n)) {
          const cond = walk(n.expression, loopDepth);
          const thenRes = walk(n.thenStatement, loopDepth);
          const elseRes = n.elseStatement
            ? walk(n.elseStatement, loopDepth)
            : { score: 0, sinks: [] };
          const picked = thenRes.score >= elseRes.score ? thenRes : elseRes;
          return {
            score: cond.score + picked.score,
            sinks: [...cond.sinks, ...picked.sinks],
          };
        }

        if (ts.isConditionalExpression(n)) {
          const cond = walk(n.condition, loopDepth);
          const whenTrue = walk(n.whenTrue, loopDepth);
          const whenFalse = walk(n.whenFalse, loopDepth);
          const picked = whenTrue.score >= whenFalse.score ? whenTrue : whenFalse;
          return {
            score: cond.score + picked.score,
            sinks: [...cond.sinks, ...picked.sinks],
          };
        }

        if (ts.isTryStatement(n)) {
          const tryRes = walk(n.tryBlock, loopDepth);
          const catchRes = n.catchClause
            ? walk(n.catchClause.block, loopDepth)
            : { score: 0, sinks: [] };
          const finallyRes = n.finallyBlock
            ? walk(n.finallyBlock, loopDepth)
            : { score: 0, sinks: [] };
          const body = tryRes.score >= catchRes.score ? tryRes : catchRes;
          // If `try` yields via `await`, `finally` runs in a separate event-loop turn — take max instead of summing
          if (/\bawait\b/.test(n.tryBlock.getText(sf))) {
            return body.score >= finallyRes.score ? body : finallyRes;
          }
          return {
            score: body.score + finallyRes.score,
            sinks: [...body.sinks, ...finallyRes.sinks],
          };
        }

        if (ts.isSwitchStatement(n)) {
          const exprRes = walk(n.expression, loopDepth);
          let best = { score: 0, sinks: [] };
          for (const clause of n.caseBlock.clauses) {
            const cRes = walkStatements(clause.statements, 0, loopDepth);
            if (cRes.score > best.score) best = cRes;
          }
          return {
            score: exprRes.score + best.score,
            sinks: [...exprRes.sinks, ...best.sinks],
          };
        }

        if (ts.isForOfStatement(n) || ts.isForInStatement(n)) {
          const initRes = walk(n.initializer, loopDepth);
          const exprRes = walk(n.expression, loopDepth);
          const bodyRes = walk(n.statement, loopDepth + 1);
          return {
            score: initRes.score + exprRes.score + bodyRes.score,
            sinks: [...initRes.sinks, ...exprRes.sinks, ...bodyRes.sinks],
          };
        }

        if (ts.isForStatement(n)) {
          const initRes = n.initializer ? walk(n.initializer, loopDepth) : { score: 0, sinks: [] };
          const condRes = n.condition ? walk(n.condition, loopDepth + 1) : { score: 0, sinks: [] };
          const incRes = n.incrementor
            ? walk(n.incrementor, loopDepth + 1)
            : { score: 0, sinks: [] };
          const bodyRes = walk(n.statement, loopDepth + 1);
          return {
            score: initRes.score + condRes.score + incRes.score + bodyRes.score,
            sinks: [...initRes.sinks, ...condRes.sinks, ...incRes.sinks, ...bodyRes.sinks],
          };
        }

        if (ts.isWhileStatement(n) || ts.isDoStatement(n)) {
          const exprRes = walk(n.expression, loopDepth + 1);
          const bodyRes = walk(n.statement, loopDepth + 1);
          return {
            score: exprRes.score + bodyRes.score,
            sinks: [...exprRes.sinks, ...bodyRes.sinks],
          };
        }

        let score = 0;
        const sinks = [];

        if (ts.isCallExpression(n)) {
          const isHofLoop =
            ts.isPropertyAccessExpression(n.expression) &&
            ARRAY_LOOP_METHODS.has(n.expression.name.text);
          if (isHofLoop) {
            const recvRes = walk(n.expression.expression, loopDepth);
            score += recvRes.score;
            sinks.push(...recvRes.sinks);
            for (const arg of n.arguments) {
              const argRes = walk(arg, loopDepth + 1);
              score += argRes.score;
              sinks.push(...argRes.sinks);
            }
            return { score, sinks };
          }

          const prop = ts.isPropertyAccessExpression(n.expression)
            ? n.expression.name.text
            : ts.isIdentifier(n.expression)
              ? n.expression.text
              : "";
          const isInteractiveInheritSyncProc =
            (prop === "execSync" || prop === "spawnSync" || prop === "execFileSync") &&
            hasObjectArgStringProp(n, "stdio", "inherit");
          if (SYNC_WEIGHTS[prop] && !isInteractiveInheritSyncProc) {
            const w = SYNC_WEIGHTS[prop] * (loopDepth > 0 ? 1 + loopDepth : 1);
            score += w;
            sinks.push({ sink: prop, line: getLine(sf, n), loopDepth, weight: w });
          } else if (
            loopDepth >= 1 &&
            ts.isPropertyAccessExpression(n.expression) &&
            n.expression.expression.getText(sf) === "JSON" &&
            (prop === "parse" || prop === "stringify")
          ) {
            // Skip `JSON.stringify` used solely to quote/escape short primitive strings during codegen
            const arg0 = n.arguments[0];
            const isStringConcatContext =
              (n.parent && ts.isTemplateSpan(n.parent)) ||
              (n.parent &&
                ts.isBinaryExpression(n.parent) &&
                (n.parent.operatorToken.kind === ts.SyntaxKind.PlusToken ||
                  n.parent.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken));
            const isCodegenMethod = /^(?:_?generate\w*|updateHash|toString)$/.test(fnName);
            const isPrimitiveStringQuote =
              prop === "stringify" &&
              n.arguments.length === 1 &&
              arg0 &&
              (ts.isStringLiteral(arg0) ||
                ts.isTemplateExpression(arg0) ||
                ts.isNoSubstitutionTemplateLiteral(arg0) ||
                isStringType(sf, arg0) === true ||
                (ts.isBinaryExpression(arg0) &&
                  arg0.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
                ((isStringConcatContext || isCodegenMethod) &&
                  (/(?:^|[._])(?:name|names|usedName|url|path|id|key|title|label|tag|type|kind|slug|prefix|suffix|file|src|href|module|specifier|export|value|range|entry|localIdentName|glyph|line|word|got|expected|actual|char|token|text)$/i.test(
                    arg0.getText(sf),
                  ) ||
                    (ts.isCallExpression(arg0) &&
                      /(?:unescape|escape|quote|format|normalize|toString|toLowerCase|toUpperCase|trim|getModuleId|lineText)/i.test(
                        arg0.expression.getText(sf),
                      )))));
            // Skip `JSON.stringify` inside throw statements or throw-only/diagnostic error helpers (`refuseDeclaration(...)`, `invariant(...)`, `fault(...)`)
            let inErrorThrowPath = false;
            {
              let errAnc = n.parent;
              while (errAnc && !ts.isFunctionLike(errAnc) && !ts.isSourceFile(errAnc)) {
                if (ts.isThrowStatement(errAnc)) {
                  inErrorThrowPath = true;
                  break;
                }
                if (
                  ts.isCallExpression(errAnc) &&
                  /(?:^|\.)(?:refuse|fail|fault|invariant|assert|throw|invalid|raise)[A-Z]?\w*$/i.test(
                    errAnc.expression.getText(sf),
                  )
                ) {
                  inErrorThrowPath = true;
                  break;
                }
                errAnc = errAnc.parent;
              }
            }
            if (!isPrimitiveStringQuote && !inErrorThrowPath) {
              const w = 25 * loopDepth;
              score += w;
              sinks.push({
                sink: `JSON.${prop}`,
                line: getLine(sf, n),
                loopDepth,
                weight: w,
              });
            }
          } else if (prop === "getBoundingClientRect" || prop === "getComputedStyle") {
            if (
              loopDepth >= 1 &&
              hasDomWriteInEnclosingLoop(n) &&
              !/\b(?:cloneNode|createElement(?:NS)?)\s*\(/.test(bodyText)
            ) {
              const w = 80 * loopDepth;
              score += w;
              sinks.push({
                sink: `${prop}(layout-thrash)`,
                line: getLine(sf, n),
                loopDepth,
                weight: w,
              });
            }
          }
        }

        ts.forEachChild(n, (c) => {
          const r = walk(c, loopDepth);
          score += r.score;
          sinks.push(...r.sinks);
        });
        return { score, sinks };
      }

      const { score, sinks } = walk(fnNode.body, 0);

      if (score >= minScore && sinks.length > 0) {
        findings.push({
          score,
          file: relFile,
          fn: fnName,
          line: getLine(sf, fnNode),
          sinks: sinks.slice(0, 8),
        });
      }
    }

    function walkTop(node) {
      if (ts.isFunctionDeclaration(node) && node.name) visitFn(node, node.name.text);
      else if (ts.isMethodDeclaration(node) && node.name) visitFn(node, node.name.getText(sf));
      else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isFunctionLike(node.initializer)
      ) {
        visitFn(node.initializer, node.name.text);
      }
      ts.forEachChild(node, walkTop);
    }

    walkTop(sf);
  }

  findings.sort((a, b) => b.score - a.score);
  return {
    stats: { filesScanned: files.length, totalFindings: findings.length },
    findings,
  };
}
