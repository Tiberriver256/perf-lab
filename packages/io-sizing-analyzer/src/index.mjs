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
 * Static analyzer for I/O sizing extremes:
 *  1. quadratic-buffer-concat: Buffer.concat([acc, chunk]) inside stream/socket data handlers
 *  2. unbounded-read-then-slice: readFile / readFileSync / response.text() followed by .slice()/.subarray() or length cap check
 *  3. unbatched-sqlite-write-loop: db.prepare(...).run() inside a loop outside db.transaction() and not taking a `tx` param
 * Hardened against bake-off FPs: skips /proc/ reads, thumbnail helpers, tx-parameterized DB helpers, and stdout/stderr writes.
 */
export function analyzeIoSizing(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const findings = [];

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!/(Buffer\.concat|readFile|response\.text|\.prepare\()/.test(text)) continue;
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const relFile = path.relative(rootDir, file);

    function visitFn(fnNode, fnName) {
      if (!fnNode.body) return;
      const fnText = fnNode.body.getText(sf);
      const paramNames = fnNode.parameters.map((p) => p.name.getText(sf));
      const takesTxParam = paramNames.some((n) => /^(tx|transaction)$/i.test(n));

      // 1. Quadratic Buffer.concat inside socket/stream "data" handler
      // Only flag `buf = Buffer.concat([buf, chunk])` (re-copying the growing buffer every chunk),
      // NOT the good chunk-array pattern `chunks.push(chunk); Buffer.concat(chunks); chunks = [];`.
      if (
        ts.isCallExpression(fnNode.parent) &&
        ts.isPropertyAccessExpression(fnNode.parent.expression) &&
        fnNode.parent.expression.name.text === "on" &&
        fnNode.parent.arguments[0]?.getText(sf).includes("data") &&
        /([A-Za-z_$][\w$.]*)\s*=\s*Buffer\.concat\s*\(\s*\[\s*\1\s*,/.test(fnText)
      ) {
        // Skip bounded header-only framing (`if (headersSent) { write(chunk); return; } ... if (header.length > 64 * 1024) ... headersSent = true; header = Buffer.alloc(0);`)
        const isBoundedHeaderBuffer =
          /\.length\s*(?:>|>=)\s*\d+/.test(fnText) && /Buffer\.alloc\s*\(\s*0\s*\)/.test(fnText);
        if (!isBoundedHeaderBuffer) {
          findings.push({
            kind: "quadratic-buffer-concat",
            score: 98,
            file: relFile,
            fn: fnName,
            line: getLine(sf, fnNode),
            snippet: "Buffer.concat inside 'data' event handler",
          });
        }
      }

      // 2. Unbounded readFile / readFileSync / response.text() followed by slice/subarray/max-size rejection
      // Skip /proc/ reads and tiny thumbnail helpers; require slice/length check on the SAME read variable.
      if (!/\/proc\/|qlmanage|thumbnail/i.test(fnText)) {
        const readAssign = fnText.match(
          /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:(?:[A-Za-z_$][\w$.]*\.)?(?:readFile|readFileSync)|response\.text)\s*\(/,
        );
        const hasUnboundedRead = /\b(readFile|readFileSync)\s*\(|\bresponse\.text\s*\(/.test(
          fnText,
        );
        const readVar = readAssign?.[1] ?? null;
        // Strip `catch (...) { ... }` error-formatting blocks using the AST (handles nested `${...}` braces)
        const catchRanges = [];
        const bodyStart = fnNode.body.getStart(sf);
        const collectCatchRanges = (n) => {
          if (ts.isCatchClause(n)) {
            catchRanges.push([n.getStart(sf) - bodyStart, n.getEnd() - bodyStart]);
            return;
          }
          ts.forEachChild(n, collectCatchRanges);
        };
        collectCatchRanges(fnNode.body);
        let fnTextNoCatch = fnText;
        for (let ci = catchRanges.length - 1; ci >= 0; ci--) {
          const [s, e] = catchRanges[ci];
          fnTextNoCatch = fnTextNoCatch.slice(0, s) + fnTextNoCatch.slice(e);
        }
        const hasPostReadCap = readVar
          ? new RegExp(
              `\\b${readVar}\\.(?:slice|subarray)\\s*\\(\\s*[^,)]+,|\\b${readVar}\\.length\\s*(?:>|<=)\\s*[A-Z0-9_]{3,}`,
            ).test(fnTextNoCatch)
          : /(?:readFileSync?|response\.text)\([^)]*\)(?:\.toString\([^)]*\))?\.(?:slice|subarray)\s*\(\s*[^,)]+,/.test(
              fnTextNoCatch,
            );
        const hasPreStatCap =
          /\b(stat|statSync|fstat|content-length)\b/i.test(fnText) ||
          (/\bfetch\s*\(/.test(fnText) && /\bsize\s*:/.test(fnText));
        // Skip read-modify-write helpers that splice a middle section and write the whole file back
        const isReadModifyWrite = /\b(?:writeFile|writeFileSync)\s*\(/.test(fnText);
        // Skip full-AST source parsing (`ast = parse(code, ...); code.slice(node.start, node.end)`)
        // or full-file regex extraction where `.slice(0, idx).split('\n').length` only computes a line offset
        const isAstSourceSlice =
          Boolean(readVar) &&
          ((new RegExp(
            `\\b(?:parse|parseSync|createSourceFile|tokenize)\\s*\\(\\s*${readVar}\\b`,
          ).test(fnText) &&
            new RegExp(`\\b${readVar}\\.slice\\s*\\([^)]*\\.(?:start|end|pos|range)\\b`).test(
              fnText,
            )) ||
            (new RegExp(`\\.exec\\s*\\(\\s*${readVar}\\s*\\)`).test(fnText) &&
              new RegExp(`\\b${readVar}\\.slice\\s*\\(\\s*0\\s*,[^)]+\\)\\.split\\s*\\(`).test(
                fnText,
              )));
        if (
          hasUnboundedRead &&
          hasPostReadCap &&
          !hasPreStatCap &&
          !isReadModifyWrite &&
          !isAstSourceSlice
        ) {
          findings.push({
            kind: "unbounded-read-then-slice",
            score: /response\.text/.test(fnText) ? 90 : 82,
            file: relFile,
            fn: fnName,
            line: getLine(sf, fnNode),
            snippet:
              fnText.match(/(?:readFileSync?|response\.text)\([^)]*\)/)?.[0]?.slice(0, 100) ??
              "unbounded read",
          });
        }
      }

      // 3. Unbatched db.prepare(...).run() inside a loop outside db.transaction() (and not taking a `tx` param)
      if (!takesTxParam) {
        function walk(n, inLoop, inTx) {
          if (n !== fnNode.body && ts.isFunctionLike(n)) return;
          const nextInTx =
            inTx ||
            (ts.isCallExpression(n) &&
              ts.isPropertyAccessExpression(n.expression) &&
              n.expression.name.text === "transaction");
          const nextInLoop =
            inLoop || ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isWhileStatement(n);

          if (
            nextInLoop &&
            !nextInTx &&
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === "run" &&
            /\.prepare\s*\(/.test(n.expression.expression.getText(sf))
          ) {
            findings.push({
              kind: "unbatched-sqlite-write-loop",
              score: 78,
              file: relFile,
              fn: fnName,
              line: getLine(sf, n),
              snippet: n.getText(sf).slice(0, 100),
            });
          }

          ts.forEachChild(n, (c) => walk(c, nextInLoop, nextInTx));
        }
        walk(fnNode.body, false, false);
      }
    }

    function walkTop(node) {
      if (ts.isFunctionDeclaration(node) && node.name) visitFn(node, node.name.text);
      else if (ts.isMethodDeclaration(node) && node.name) visitFn(node, node.name.getText(sf));
      else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        const name =
          ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
            ? node.parent.name.text
            : "<callback>";
        visitFn(node, name);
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
