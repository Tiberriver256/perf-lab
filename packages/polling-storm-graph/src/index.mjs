import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { getFileCallGraph } from "../../ast-primitives/src/index.mjs";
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
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

const SINK_RE =
  /\b(fetch|request|execFile|spawn|runGit|readFile|readFileSync|readdir|readdirSync|stat|statSync|invalidate|list|refresh|probe|availability)\b/;
const GUARD_RE =
  /\b(visibilityState|hidden|backoff|retryDelay|heartbeat|ping|pong|dirty|cursor|debounce|throttle)\b/i;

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
 * Static detector for unbounded polling timers (setInterval, TanStack refetchInterval)
 * and un-debounced fs.watch callbacks that hit disk/network/subprocess sinks without
 * visibility pause, backoff, debounce, or heartbeat semantics.
 */
export function analyzePollingStorms(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const findings = [];

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!/(setInterval|refetchInterval|fs\.watch|\bwatch\()/.test(text)) continue;
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const relFile = path.relative(rootDir, file);

    // Index local function bodies for 1-hop sink resolution
    const localFns = new Map();
    function indexFns(n) {
      if (ts.isFunctionDeclaration(n) && n.name && n.body)
        localFns.set(n.name.text, n.body.getText(sf));
      else if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        ts.isFunctionLike(n.initializer)
      ) {
        localFns.set(n.name.text, n.initializer.getText(sf));
      }
      ts.forEachChild(n, indexFns);
    }
    indexFns(sf);

    function visit(node, fnName) {
      let currentFn = fnName;
      if (ts.isFunctionDeclaration(node) && node.name) currentFn = node.name.text;
      else if (ts.isMethodDeclaration(node) && node.name) currentFn = node.name.getText(sf);

      // 1. setInterval(cb, ms)
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "setInterval"
      ) {
        const cb = node.arguments[0];
        const intervalArg = node.arguments[1];
        if (cb) {
          let bodyText = cb.getText(sf);
          if (ts.isIdentifier(cb) && localFns.has(cb.text)) bodyText += " " + localFns.get(cb.text);
          // Expand 1-hop local helper calls inside inline arrow callbacks
          for (const [k, v] of localFns) {
            if (bodyText.includes(`${k}(`)) bodyText += " " + v;
          }
          let hasClearOrUnref = /\bclearInterval\s*\(/.test(bodyText);
          if (
            !hasClearOrUnref &&
            node.parent &&
            ts.isVariableDeclaration(node.parent) &&
            ts.isIdentifier(node.parent.name)
          ) {
            const varName = node.parent.name.text;
            const esc = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            if (
              new RegExp(`\\bclearInterval\\s*\\(\\s*${esc}\\b`).test(text) ||
              new RegExp(`\\b${esc}\\??\\.unref\\b`).test(text)
            ) {
              hasClearOrUnref = true;
            }
          } else if (
            !hasClearOrUnref &&
            node.parent &&
            ts.isBinaryExpression(node.parent) &&
            node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            node.parent.right === node
          ) {
            const lhsText = node.parent.left.getText(sf);
            const escLhs = lhsText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            if (
              new RegExp(`\\bclearInterval\\s*\\(\\s*${escLhs}\\b`).test(text) ||
              new RegExp(`${escLhs}\\??\\.unref\\b`).test(text)
            ) {
              hasClearOrUnref = true;
            }
          }
          if (SINK_RE.test(bodyText) && !GUARD_RE.test(bodyText) && !hasClearOrUnref) {
            const ms =
              intervalArg && ts.isNumericLiteral(intervalArg) ? Number(intervalArg.text) : null;
            findings.push({
              kind: "unbounded-setInterval",
              score: ms !== null && ms <= 10_000 ? 90 : 75,
              file: relFile,
              fn: currentFn,
              line: getLine(sf, node),
              intervalMs: ms,
              snippet: node.getText(sf).slice(0, 110),
            });
          }
        }
      }

      // 2. TanStack static refetchInterval: <number>
      if (ts.isPropertyAssignment(node) && node.name.getText(sf) === "refetchInterval") {
        const initText = node.initializer.getText(sf);
        if (ts.isNumericLiteral(node.initializer)) {
          const ms = Number(node.initializer.text);
          findings.push({
            kind: "static-refetchInterval",
            score: ms <= 10_000 ? 82 : 68,
            file: relFile,
            fn: currentFn,
            line: getLine(sf, node),
            intervalMs: ms,
            snippet: `refetchInterval: ${initText}`,
          });
        }
      }

      // 3. Un-debounced fs.watch(dir, cb)
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "watch" &&
        /\bfs\b/i.test(node.expression.expression.getText(sf))
      ) {
        const cb = node.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
        if (cb) {
          let bodyText = cb.getText(sf);
          for (const [k, v] of localFns) {
            if (bodyText.includes(`${k}(`)) bodyText += " " + v;
          }
          // Skip wrapper helpers whose callback delegates to a passed-in handler (`onEvent(...)`)
          // when the file's AST call graph already has a `clearTimeout` + `setTimeout` debounce timer.
          const delegatesToParamWithFileDebounce =
            Boolean(getFileCallGraph(sf)?.fileHasDebounceTimer) &&
            /\bonEvent\s*\(|\bthis\._?(?:collect|schedule|enqueue|debounce|throttle)\w*\s*\(/.test(
              bodyText,
            );
          if (
            !/\b(setTimeout|debounce|throttle)\b/i.test(bodyText) &&
            !delegatesToParamWithFileDebounce
          ) {
            findings.push({
              kind: "undebounced-fs-watch",
              score: 80,
              file: relFile,
              fn: currentFn,
              line: getLine(sf, node),
              intervalMs: null,
              snippet: node.getText(sf).slice(0, 110),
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
    stats: { filesScanned: files.length, totalFindings: findings.length },
    findings,
  };
}
