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
  "tools",
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

const SKIP_FILE_RE =
  /(migrate|migration|seed|smoke|fixture|fake-|mock|cli\.|bin\.|\.config\.|build-|generate-|codegen)/i;
const SKIP_FN_RE = /^(migrate|init|setup|shutdown|teardown|pruneRotated|closeAll)/i;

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
      if (SKIP_FILE_RE.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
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
    if (!/(Sync\b|JSON\.stringify|JSON\.parse|getBoundingClientRect|getComputedStyle)/.test(text))
      continue;
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const relFile = path.relative(rootDir, file);

    function visitFn(fnNode, fnName) {
      if (!fnNode.body || SKIP_FN_RE.test(fnName)) return;
      const bodyText = fnNode.body.getText(sf);
      // Skip functions that explicitly time-slice via setImmediate / yieldToEventLoop / scheduler.yield
      if (/\b(setImmediate|yieldToEventLoop|yieldThread|scheduler\.yield)\b/.test(bodyText)) return;

      let score = 0;
      const sinks = [];

      function walk(n, loopDepth) {
        if (n !== fnNode.body && ts.isFunctionLike(n)) return;
        const isLoop =
          ts.isForStatement(n) ||
          ts.isForOfStatement(n) ||
          ts.isForInStatement(n) ||
          ts.isWhileStatement(n) ||
          (ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            ["map", "forEach", "filter", "flatMap", "reduce"].includes(n.expression.name.text));
        const nextDepth = isLoop ? loopDepth + 1 : loopDepth;

        if (ts.isCallExpression(n)) {
          const prop = ts.isPropertyAccessExpression(n.expression)
            ? n.expression.name.text
            : ts.isIdentifier(n.expression)
              ? n.expression.text
              : "";
          if (SYNC_WEIGHTS[prop]) {
            const w = SYNC_WEIGHTS[prop] * (nextDepth > 0 ? 1 + nextDepth : 1);
            score += w;
            sinks.push({ sink: prop, line: getLine(sf, n), loopDepth: nextDepth, weight: w });
          } else if (
            nextDepth >= 1 &&
            ts.isPropertyAccessExpression(n.expression) &&
            n.expression.expression.getText(sf) === "JSON" &&
            (prop === "parse" || prop === "stringify")
          ) {
            const w = 25 * nextDepth;
            score += w;
            sinks.push({
              sink: `JSON.${prop}`,
              line: getLine(sf, n),
              loopDepth: nextDepth,
              weight: w,
            });
          } else if (prop === "getBoundingClientRect" || prop === "getComputedStyle") {
            const hasDomWrite =
              /\.(setAttribute|removeAttribute|classList\.(?:add|remove|toggle)|style\.(?!opacity\b|transform\b|backgroundColor\b|color\b|visibility\b|pointerEvents\b|cursor\b|zIndex\b))/.test(
                bodyText,
              );
            if (nextDepth >= 1 && hasDomWrite) {
              const w = 80 * nextDepth;
              score += w;
              sinks.push({
                sink: `${prop}(layout-thrash)`,
                line: getLine(sf, n),
                loopDepth: nextDepth,
                weight: w,
              });
            }
          }
        }

        ts.forEachChild(n, (c) => walk(c, nextDepth));
      }

      walk(fnNode.body, 0);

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
