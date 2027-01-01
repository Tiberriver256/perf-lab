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

const LAYOUT_READ_PROPS = new Set([
  "getBoundingClientRect",
  "getComputedStyle",
  "offsetWidth",
  "offsetHeight",
  "offsetTop",
  "offsetLeft",
  "scrollWidth",
  "scrollHeight",
  "clientWidth",
  "clientHeight",
]);
const LAYOUT_CSS_PROPS =
  /\b(width|height|top|left|right|bottom|margin|padding|flex-basis|flex-grow|max-height|max-width)\b/i;

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|css)$/.test(entry.name)) continue;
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

function getReadTarget(node, sf) {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    return node.expression.expression.getText(sf);
  }
  if (ts.isPropertyAccessExpression(node)) {
    return node.expression.getText(sf);
  }
  return "";
}

function getWriteTarget(node, sf) {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const recv = node.expression.expression.getText(sf);
    return recv.replace(/\.(?:style|classList)$/, "");
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const leftText = node.left.getText(sf);
    const idx = leftText.indexOf(".style.");
    if (idx > 0) return leftText.slice(0, idx);
  }
  return "";
}

function isLayoutRead(node, sf) {
  if (ts.isCallExpression(node)) {
    const prop = ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : ts.isIdentifier(node.expression)
        ? node.expression.text
        : "";
    if (prop === "getBoundingClientRect" || prop === "getComputedStyle") return prop;
  }
  if (ts.isPropertyAccessExpression(node) && LAYOUT_READ_PROPS.has(node.name.text)) {
    // Ignore assignments like el.scrollTop = ...
    if (ts.isBinaryExpression(node.parent) && node.parent.left === node) return null;
    return node.name.text;
  }
  return null;
}

function isDomWrite(node, sf) {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const prop = node.expression.name.text;
    const recv = node.expression.expression.getText(sf);
    if (prop === "setAttribute" || prop === "removeAttribute" || prop === "toggleAttribute")
      return prop;
    if (prop === "setProperty" && /\.style\b/.test(recv)) return "style.setProperty";
    if ((prop === "add" || prop === "remove" || prop === "toggle") && /\.classList\b/.test(recv))
      return `classList.${prop}`;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const leftText = node.left.getText(sf);
    if (/\.style\.\w+$/.test(leftText)) {
      const styleProp = leftText.slice(leftText.lastIndexOf(".") + 1);
      // Paint/composite-only CSS properties never invalidate layout geometry or trigger reflow
      if (
        /^(?:cursor|color|backgroundColor|opacity|pointerEvents|userSelect|visibility|zIndex|outline|outlineColor|boxShadow|caretColor|accentColor|fill|stroke|transform|transition|transitionDuration|transitionProperty|transitionTimingFunction|transitionDelay|animation|willChange)$/.test(
          styleProp,
        )
      ) {
        return null;
      }
      return leftText.slice(leftText.indexOf(".style.") + 1);
    }
  }
  return null;
}

/**
 * Static Forced-Reflow, Global Non-Passive Listener & Layout-Transition Analyzer.
 * Hardened from bake-off:
 *  - Evaluates write-before-read per straight-line Block (eliminates if/else-if branch FPs!)
 *  - Ignores intentional `void el.offsetWidth;` animation-restart idioms
 *  - Resolves local `const` option identifiers (`PASSIVE_CAPTURE`) for addEventListener
 *  - Skips non-cancelable `scroll` listeners; flags only global window/document `wheel`/`touchmove`/`touchstart`
 *  - Skips `transition-duration: 0ms` in CSS
 */
export function analyzeReactReflows(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const findings = [];

  for (const file of files) {
    const relFile = path.relative(rootDir, file);
    const text = fs.readFileSync(file, "utf8");

    // 1. CSS layout-triggering transitions (skipping 0ms durations)
    if (file.endsWith(".css")) {
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/transition\s*:/i.test(line) && LAYOUT_CSS_PROPS.test(line) && !/\b0m?s\b/.test(line)) {
          findings.push({
            kind: "css-layout-transition",
            severity: "medium",
            score: 70,
            file: relFile,
            fn: "<css>",
            line: i + 1,
            detail: line.trim().slice(0, 100),
          });
        }
      }
      continue;
    }

    if (
      !/(getBoundingClientRect|getComputedStyle|scrollHeight|scrollWidth|offsetHeight|offsetWidth|addEventListener|transition-\[)/.test(
        text,
      )
    ) {
      continue;
    }

    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") || file.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );

    // Index top-level const option objects (e.g., const PASSIVE_OPTS = { passive: true })
    const passiveConsts = new Set();
    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            /passive\s*:\s*true/.test(decl.initializer.getText(sf))
          ) {
            passiveConsts.add(decl.name.text);
          }
        }
      }
    }

    function walk(node, fnName) {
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

      // 2. Forced Synchronous Reflow: DOM write followed by DOM layout read in the SAME straight-line Block
      if (ts.isBlock(node)) {
        let firstWrite = null;
        const detachedVars = new Set();
        const isDetachedCreateCall = (expr) => {
          if (!expr) return false;
          let cur = expr;
          while (
            ts.isParenthesizedExpression(cur) ||
            ts.isAsExpression(cur) ||
            ts.isNonNullExpression(cur)
          ) {
            cur = cur.expression;
          }
          if (!ts.isCallExpression(cur) || !ts.isPropertyAccessExpression(cur.expression)) {
            return false;
          }
          const m = cur.expression.name.text;
          return m === "createElement" || m === "createElementNS" || m === "cloneNode";
        };
        for (const stmt of node.statements) {
          // Track freshly created detached elements (`const el = doc.createElement(...)` / `cloneNode(...)`)
          // until they are appended/inserted into a live (non-detached) document node.
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name) && isDetachedCreateCall(decl.initializer)) {
                detachedVars.add(decl.name.text);
              }
            }
          }
          if (detachedVars.size > 0) {
            const markAttached = (n) => {
              if (!n || ts.isFunctionLike(n)) return;
              if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
                const m = n.expression.name.text;
                if (
                  m === "appendChild" ||
                  m === "append" ||
                  m === "prepend" ||
                  m === "insertBefore" ||
                  m === "replaceChild" ||
                  m === "replaceWith"
                ) {
                  const recv = n.expression.expression;
                  const recvIsDetached = ts.isIdentifier(recv) && detachedVars.has(recv.text);
                  if (!recvIsDetached) {
                    for (const arg of n.arguments) {
                      if (ts.isIdentifier(arg)) detachedVars.delete(arg.text);
                    }
                  }
                }
              }
              ts.forEachChild(n, markAttached);
            };
            markAttached(stmt);
          }
          // Do not merge across branching control-flow statements (eliminates if/else-if FPs)
          if (ts.isIfStatement(stmt) || ts.isSwitchStatement(stmt)) {
            continue;
          }
          // Skip intentional `void el.offsetWidth;` animation-restart idiom
          if (ts.isExpressionStatement(stmt) && ts.isVoidExpression(stmt.expression)) continue;

          let stmtRead = null;
          let stmtWrite = null;
          function scanStmt(n) {
            if (ts.isFunctionLike(n)) return;
            if (
              ts.isVariableDeclaration(n) &&
              ts.isIdentifier(n.name) &&
              isDetachedCreateCall(n.initializer)
            ) {
              detachedVars.add(n.name.text);
            }
            if (!stmtRead) {
              const r = isLayoutRead(n, sf);
              if (r) stmtRead = { prop: r, line: getLine(sf, n), target: getReadTarget(n, sf) };
            }
            if (!stmtWrite) {
              const w = isDomWrite(n, sf);
              if (w) {
                const target = getWriteTarget(n, sf);
                if (!detachedVars.has(target)) {
                  stmtWrite = { prop: w, line: getLine(sf, n), target };
                }
              }
            }
            ts.forEachChild(n, (c) => {
              scanStmt(c);
            });
          }
          scanStmt(stmt);

          if (firstWrite && stmtRead) {
            // Measuring the exact same element immediately after updating its own display/visibility/size
            // outside a loop (e.g. `badge.style.display = 'grid'; const rect = badge.getBoundingClientRect();`)
            // is semantically required and cannot be moved before the write.
            const inLoopBlock =
              node.parent &&
              (ts.isForStatement(node.parent) ||
                ts.isForOfStatement(node.parent) ||
                ts.isForInStatement(node.parent) ||
                ts.isWhileStatement(node.parent) ||
                ts.isDoStatement(node.parent));
            const sameElementDisplayMeasure =
              !inLoopBlock &&
              firstWrite.target &&
              firstWrite.target === stmtRead.target &&
              /^style\.(?:display|visibility|width|height|fontSize|padding|margin)$/.test(
                firstWrite.prop,
              );
            // Skip deliberate standalone unused expression statements (`el.offsetHeight;` or `window.getComputedStyle(panel).height;`)
            // outside any loop, which intentionally flush CSS style transitions or work around WebKit transform bugs.
            const isIntentionalStyleFlushStmt =
              !inLoopBlock &&
              ts.isExpressionStatement(stmt) &&
              ts.isPropertyAccessExpression(stmt.expression) &&
              !ts.isCallExpression(stmt.expression);
            if (!sameElementDisplayMeasure && !isIntentionalStyleFlushStmt) {
              findings.push({
                kind: "forced-sync-reflow",
                severity: "high",
                score: 92,
                file: relFile,
                fn: currentFn,
                line: stmtRead.line,
                detail: `DOM write \`${firstWrite.prop}\` (L${firstWrite.line}) followed by layout read \`${stmtRead.prop}\` (L${stmtRead.line}) forces synchronous reflow`,
              });
            }
            firstWrite = null; // report once per block
          }
          if (stmtWrite && !firstWrite) firstWrite = stmtWrite;
        }
      }

      // 3. Global window/document non-passive wheel/touchmove/touchstart listener
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "addEventListener"
      ) {
        const target = node.expression.expression.getText(sf);
        const evArg = node.arguments[0];
        const optArg = node.arguments[2];
        if (
          (target === "window" || target === "document") &&
          evArg &&
          ts.isStringLiteral(evArg) &&
          (evArg.text === "wheel" || evArg.text === "touchmove" || evArg.text === "touchstart")
        ) {
          const optText = optArg ? optArg.getText(sf) : "";
          const isPassive =
            /passive\s*:\s*true/.test(optText) ||
            (optArg && ts.isIdentifier(optArg) && passiveConsts.has(optArg.text));
          const explicitFalse = /passive\s*:\s*false/.test(optText);
          if (!isPassive && explicitFalse) {
            findings.push({
              kind: "global-non-passive-listener",
              severity: "high",
              score: 86,
              file: relFile,
              fn: currentFn,
              line: getLine(sf, node),
              detail: `Global \`${target}.addEventListener("${evArg.text}", ..., { passive: false })\` blocks compositor-thread scrolling`,
            });
          }
        }
      }

      ts.forEachChild(node, (c) => {
        walk(c, currentFn);
      });
    }

    walk(sf, "<top-level>");
  }

  findings.sort((a, b) => b.score - a.score);
  return {
    stats: { filesScanned: files.length, totalFindings: findings.length },
    findings,
  };
}
