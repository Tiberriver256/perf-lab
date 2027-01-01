import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isNullOrPrimitiveNarrowed, isStringType } from "../../ast-primitives/src/index.mjs";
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

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (!/\.(tsx|jsx)$/.test(entry.name)) continue;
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

function hasReactCompiler(rootDir) {
  let cur = rootDir;
  for (let i = 0; i < 4; i++) {
    const pkgPath = path.join(cur, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
        if (allDeps["babel-plugin-react-compiler"]) return true;
      } catch {
        // ignore
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function isInsideDeferredScope(node, stopNode) {
  let cur = node.parent;
  while (cur && cur !== stopNode) {
    if (ts.isCallExpression(cur)) {
      const name = ts.isIdentifier(cur.expression)
        ? cur.expression.text
        : ts.isPropertyAccessExpression(cur.expression)
          ? cur.expression.name.text
          : "";
      if (
        /^(useMemo|useCallback|useEffect|useLayoutEffect|addEventListener|setTimeout|setInterval|requestAnimationFrame)$/.test(
          name,
        )
      ) {
        return true;
      }
    }
    if (ts.isJsxAttribute(cur) && /^on[A-Z]/.test(cur.name.getText())) return true;
    cur = cur.parent;
  }
  return false;
}

/**
 * Combined React Render-Body & JSX .map() Work-Amplifier + Compiler-Aware React.memo Defeat Detector.
 * Hardened from Ideas 4 & 5:
 *  - Detects sync sessionStorage/localStorage.getItem, JSON.parse/stringify, new RegExp, structuredClone,
 *    and O(N*M) .find()/.filter()/.indexOf() inside JSX .map() (0-1 hop into local helpers)
 *  - Skips cache-guarded helpers (`if (cache.get(...)) return`), primitive-tuple JSON.stringify([a,b]) dep keys,
 *    and custom-comparator React.memo components
 *  - Detects unstable props passed to React.memo components (for non-Compiler apps AND uncompiled lowercase helpers in Compiler apps)
 */
export function analyzeRenderAmplifiers(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);
  const compilerEnabled = options.reactCompiler ?? hasReactCompiler(rootDir);

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const memoComponents = new Map(); // name -> { file, hasCustomComparator }
  const parsed = [];

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") || file.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const relFile = path.relative(rootDir, file);
    parsed.push({ file, relFile, sf, text });

    // Pass 1: index React.memo / memo components (noting custom comparators!)
    if (text.includes("memo(")) {
      function findMemos(node) {
        if (
          ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.initializer &&
          ts.isCallExpression(node.initializer) &&
          /^(?:React\.)?memo$/.test(node.initializer.expression.getText(sf))
        ) {
          memoComponents.set(node.name.text, {
            file: relFile,
            hasCustomComparator: node.initializer.arguments.length >= 2,
          });
        }
        ts.forEachChild(node, (c) => {
          findMemos(c);
        });
      }
      findMemos(sf);
    }
  }

  const findings = [];

  for (const { relFile, sf } of parsed) {
    // Index local non-cached helper functions that contain heavy sinks (1-hop amplification)
    const heavyHelpers = new Map(); // helperName -> sinkKind
    function indexHelpers(node) {
      if (
        ts.isFunctionDeclaration(node) &&
        node.name &&
        node.body &&
        !/^[A-Z]/.test(node.name.text)
      ) {
        const bodyText = node.body.getText(sf);
        // Skip cache-guarded helpers
        if (/\bcache\.get\s*\(|\bMap\b/.test(bodyText) && /\breturn\b/.test(bodyText)) return;
        if (/(sessionStorage|localStorage)\.getItem\s*\(/.test(bodyText)) {
          heavyHelpers.set(node.name.text, "storage.getItem");
        } else if (/new\s+RegExp\s*\(/.test(bodyText)) {
          heavyHelpers.set(node.name.text, "new RegExp");
        } else {
          // Pure AST check for non-primitive `JSON.stringify(arg)` inside the helper
          let hasHeavyStringify = false;
          const scanStringify = (c) => {
            if (hasHeavyStringify || !c || (c !== node.body && ts.isFunctionLike(c))) return;
            if (
              ts.isCallExpression(c) &&
              ts.isPropertyAccessExpression(c.expression) &&
              ts.isIdentifier(c.expression.expression) &&
              c.expression.expression.text === "JSON" &&
              c.expression.name.text === "stringify" &&
              c.arguments.length >= 1
            ) {
              const arg0 = c.arguments[0];
              const isArrayLit = ts.isArrayLiteralExpression(arg0);
              const isNarrowedPrim =
                ts.isIdentifier(arg0) && isNullOrPrimitiveNarrowed(c, arg0.text);
              const isStr = isStringType(sf, arg0) === true;
              if (!isArrayLit && !isNarrowedPrim && !isStr) {
                hasHeavyStringify = true;
                return;
              }
            }
            ts.forEachChild(c, scanStringify);
          };
          scanStringify(node.body);
          if (hasHeavyStringify) {
            heavyHelpers.set(node.name.text, "JSON.stringify");
          }
        }
      }
      ts.forEachChild(node, (c) => {
        indexHelpers(c);
      });
    }
    indexHelpers(sf);

    function inspectFn(fnNode, fnName, isComponent) {
      if (!fnNode.body) return;
      const isLowercaseHelper = !isComponent && !/^use[A-Z]/.test(fnName);

      function walk(n, mapItemParam) {
        if (n !== fnNode.body && ts.isFunctionLike(n)) {
          // Only descend into callback of `.map(...)`
          const parent = n.parent;
          const isMapCb =
            parent &&
            ts.isCallExpression(parent) &&
            ts.isPropertyAccessExpression(parent.expression) &&
            parent.expression.name.text === "map";
          if (!isMapCb) return;
        }

        const hasJsxNode = (root) => {
          let found = false;
          const scan = (x) => {
            if (found || !x) return;
            if (ts.isJsxElement(x) || ts.isJsxSelfClosingElement(x) || ts.isJsxFragment(x)) {
              found = true;
              return;
            }
            ts.forEachChild(x, scan);
          };
          scan(root);
          return found;
        };
        let nextMapItemParam = mapItemParam;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "map" &&
          (ts.isJsxExpression(n.parent) || hasJsxNode(n))
        ) {
          const cb = n.arguments[0];
          const names = new Set();
          if (cb && ts.isFunctionLike(cb) && cb.parameters[0]) {
            const pName = cb.parameters[0].name;
            if (ts.isIdentifier(pName)) {
              names.add(pName.text);
            } else if (ts.isObjectBindingPattern(pName) || ts.isArrayBindingPattern(pName)) {
              for (const el of pName.elements) {
                if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) {
                  names.add(el.name.text);
                }
              }
            }
          }
          nextMapItemParam = names.size > 0 ? names : "__map__";
        }
        const nextInJsxMap = nextMapItemParam !== null;

        if (!isInsideDeferredScope(n, fnNode.body)) {
          // 1. Inside JSX .map() work amplifiers
          if (nextInJsxMap && ts.isCallExpression(n)) {
            const exprText = n.expression.getText(sf);
            const prop = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : "";

            if (/(sessionStorage|localStorage)\.getItem$/.test(exprText)) {
              findings.push({
                kind: "map-sync-storage",
                severity: "high",
                score: 96,
                file: relFile,
                fn: fnName,
                line: getLine(sf, n),
                detail: `Synchronous \`${exprText}()\` inside JSX .map() runs O(N) storage IPC on every render`,
              });
            } else if (exprText === "JSON.stringify" || exprText === "JSON.parse") {
              // Skip small primitive-tuple dep keys like JSON.stringify([a, b])
              const arg0 = n.arguments[0];
              const isSmallTuple =
                arg0 && ts.isArrayLiteralExpression(arg0) && arg0.elements.length <= 4;
              if (!isSmallTuple) {
                findings.push({
                  kind: "map-json-serde",
                  severity: "high",
                  score: 90,
                  file: relFile,
                  fn: fnName,
                  line: getLine(sf, n),
                  detail: `\`${exprText}()\` inside JSX .map() serializes/parses per item on every render`,
                });
              }
            } else if (prop === "find" || prop === "indexOf") {
              const recv = n.expression.expression.getText(sf);
              // Skip likely string .indexOf() AND per-item sub-array scans like `item.sources.find(...)`
              // or destructured per-item arrays like `rows.map(({ group, lines }) => lines.find(...))`
              const isPerItemSubarray =
                nextMapItemParam instanceof Set &&
                [...nextMapItemParam].some((p) => recv === p || recv.startsWith(`${p}.`));
              if (
                !isPerItemSubarray &&
                !/^(text|str|name|label|title|path|url|line|value)$/i.test(recv)
              ) {
                findings.push({
                  kind: "map-n2-scan",
                  severity: "high",
                  score: 88,
                  file: relFile,
                  fn: fnName,
                  line: getLine(sf, n),
                  detail: `O(N*M) \`${recv}.${prop}()\` linear scan inside JSX .map()`,
                });
              }
            } else if (ts.isIdentifier(n.expression) && heavyHelpers.has(n.expression.text)) {
              findings.push({
                kind: "map-heavy-helper",
                severity: "high",
                score: 91,
                file: relFile,
                fn: fnName,
                line: getLine(sf, n),
                detail: `JSX .map() calls helper \`${n.expression.text}()\` which runs \`${heavyHelpers.get(n.expression.text)}\` per item`,
              });
            }
          }

          // 2. new RegExp(...) directly in render body / .map()
          if (isComponent && ts.isNewExpression(n) && n.expression.getText(sf) === "RegExp") {
            findings.push({
              kind: nextInJsxMap ? "map-new-regexp" : "render-new-regexp",
              severity: "high",
              score: nextInJsxMap ? 92 : 82,
              file: relFile,
              fn: fnName,
              line: getLine(sf, n),
              detail: `Compiles \`new RegExp(...)\` directly during render${nextInJsxMap ? " inside JSX .map()" : ""}`,
            });
          }

          // 3. Compiler-aware React.memo prop-identity defeat
          if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
            const tag = n.tagName.getText(sf);
            const memoInfo = memoComponents.get(tag);
            if (
              memoInfo &&
              !memoInfo.hasCustomComparator &&
              (!compilerEnabled || isLowercaseHelper)
            ) {
              const unstableProps = [];
              for (const attr of n.attributes.properties) {
                if (
                  !ts.isJsxAttribute(attr) ||
                  !attr.initializer ||
                  !ts.isJsxExpression(attr.initializer)
                )
                  continue;
                const expr = attr.initializer.expression;
                if (!expr) continue;
                if (
                  ts.isArrowFunction(expr) ||
                  ts.isFunctionExpression(expr) ||
                  ts.isObjectLiteralExpression(expr) ||
                  ts.isArrayLiteralExpression(expr)
                ) {
                  unstableProps.push(attr.name.getText(sf));
                }
              }
              if (unstableProps.length > 0) {
                findings.push({
                  kind: isLowercaseHelper
                    ? "memo-defeat-uncompiled-helper"
                    : "memo-defeat-unstable-prop",
                  severity: "high",
                  score: 89,
                  file: relFile,
                  fn: fnName,
                  line: getLine(sf, n),
                  detail: `<${tag}> (React.memo) receives unstable props [${unstableProps.join(", ")}]${isLowercaseHelper ? " from uncompiled lowercase helper" : ""}`,
                });
              }
            }
          }
        }

        ts.forEachChild(n, (c) => {
          walk(c, nextMapItemParam);
        });
      }

      walk(fnNode.body, null);
    }

    function walkTop(node) {
      if (ts.isFunctionDeclaration(node) && node.name && node.body) {
        inspectFn(node, node.name.text, /^[A-Z]/.test(node.name.text));
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isFunctionLike(node.initializer)
      ) {
        inspectFn(node.initializer, node.name.text, /^[A-Z]/.test(node.name.text));
      }
      ts.forEachChild(node, (c) => {
        walkTop(c);
      });
    }
    walkTop(sf);
  }

  findings.sort((a, b) => b.score - a.score);
  return {
    stats: {
      filesScanned: files.length,
      memoComponentsIndexed: memoComponents.size,
      compilerEnabled,
      totalFindings: findings.length,
    },
    findings,
  };
}
