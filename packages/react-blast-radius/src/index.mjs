import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isNonReactJsxFile } from "../../ast-primitives/src/index.mjs";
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

const HIGH_FREQ_FIELD_RE =
  /\b(scroll\w*|hover\w*|cursor\w*|mouse\w*|pointer\w*|isAtBottom|currentTime|draft\w*|streaming|activeIdx|focused\w*|isFocused|rect|position|offset[XY]?)\b/i;
const ACTION_FIELD_RE =
  /^(on[A-Z]|set[A-Z]|get[A-Z]|scrollTo|navigate|toggle|open|close|reset|clear|submit|dispatch|hold|focus|blur|register|unregister|emit)/;

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (!/\.(ts|tsx|mts|cts|js|jsx|mjs)$/.test(entry.name)) continue;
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

function isInsideUseMemo(node) {
  let cur = node.parent;
  while (cur) {
    if (
      ts.isCallExpression(cur) &&
      ts.isIdentifier(cur.expression) &&
      cur.expression.text === "useMemo"
    ) {
      return true;
    }
    if (ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur)) break;
    cur = cur.parent;
  }
  return false;
}

/**
 * Static React Context & external store subscription blast-radius analyzer.
 * Hardened against bake-off FPs:
 *  - Skips providers whose JSX is already inside useMemo
 *  - Distinguishes continuous high-frequency state (scroll/hover/cursor/currentTime/isAtBottom/isFocused)
 *    from low-frequency toggles (isPlaying/playbackRate)
 *  - Deduplicates mixed-state-and-actions findings per context symbol
 *  - Detects inline subscribe in useSyncExternalStore and whole-state XState/Zustand useSelector
 *  - Aware of babel-plugin-react-compiler (downgrades plain inline objects when Compiler is active)
 */
export function analyzeReactBlastRadius(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const minFanout = options.minFanout ?? 3;
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);
  const compilerEnabled = options.reactCompiler ?? hasReactCompiler(rootDir);

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const contexts = new Map(); // ctxName -> { file, line, consumerFiles: Set, providers: [] }
  const findings = [];
  const seenMixedCtx = new Set();

  const parsed = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!/(createContext|useContext|useSyncExternalStore|useSelector|Provider|atom\()/.test(text))
      continue;
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") || file.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    if (isNonReactJsxFile(sf)) continue;
    parsed.push({ file, relFile: path.relative(rootDir, file), sf, text });
  }

  // Pass 1: index createContext symbols & custom use*Context hooks
  const wrapperHooks = new Map(); // hookName -> ctxName
  for (const { relFile, sf } of parsed) {
    function walk(node) {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isCallExpression(node.initializer) &&
        node.initializer.expression.getText(sf).endsWith("createContext")
      ) {
        const name = node.name.text;
        if (!contexts.has(name)) {
          contexts.set(name, {
            name,
            file: relFile,
            line: getLine(sf, node),
            consumerFiles: new Set(),
            providers: [],
          });
        }
      }
      if (
        ts.isFunctionDeclaration(node) &&
        node.name &&
        /^use[A-Z]/.test(node.name.text) &&
        node.body
      ) {
        const bodyText = node.body.getText(sf);
        const m = bodyText.match(/\buseContext\s*\(\s*([A-Za-z0-9_]+)\s*\)/);
        if (m) wrapperHooks.set(node.name.text, m[1]);
      }
      ts.forEachChild(node, (c) => {
        walk(c);
      });
    }
    walk(sf);
  }

  // Pass 2: count static consumer fan-out (useContext + wrapper hooks) & inspect providers/stores
  for (const { relFile, sf } of parsed) {
    function countConsumers(node) {
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(sf);
        if (
          (callee === "useContext" || callee === "React.useContext") &&
          node.arguments[0] &&
          ts.isIdentifier(node.arguments[0])
        ) {
          const ctx = contexts.get(node.arguments[0].text);
          if (ctx) ctx.consumerFiles.add(relFile);
        } else if (wrapperHooks.has(callee)) {
          const ctx = contexts.get(wrapperHooks.get(callee));
          if (ctx) ctx.consumerFiles.add(relFile);
        }
      }
      ts.forEachChild(node, (c) => {
        countConsumers(c);
      });
    }
    countConsumers(sf);
  }

  // Pass 3: inspect Providers, useSyncExternalStore, useSelector, and allocating derived atoms
  for (const { relFile, sf } of parsed) {
    const isSsrOnlyFile = /(?:^|\/)server(?:\.ssr)?\.tsx$/i.test(relFile);
    // Track local variable initializers per function to resolve value={ctxValue}
    function inspectFn(fnNode, fnName) {
      const isAsyncServerComponent =
        (ts.getCombinedModifierFlags(fnNode) & ts.ModifierFlags.Async) !== 0;
      const localVars = new Map();
      function collectVars(n) {
        if (n !== fnNode && ts.isFunctionLike(n)) return;
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
          localVars.set(n.name.text, n.initializer);
        }
        ts.forEachChild(n, (c) => {
          collectVars(c);
        });
      }
      if (fnNode.body) collectVars(fnNode.body);

      function walk(n) {
        if (n !== fnNode && ts.isFunctionLike(n)) return;

        // 1. <Ctx.Provider value={...}> or React 19 <Ctx value={...}>
        if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
          const tag = n.tagName.getText(sf);
          const ctxName = tag.endsWith(".Provider") ? tag.slice(0, -".Provider".length) : tag;
          const ctx = contexts.get(ctxName);
          if (ctx) {
            const valAttr = n.attributes.properties.find(
              (p) => ts.isJsxAttribute(p) && p.name.getText(sf) === "value",
            );
            if (
              valAttr &&
              valAttr.initializer &&
              ts.isJsxExpression(valAttr.initializer) &&
              valAttr.initializer.expression
            ) {
              const expr = valAttr.initializer.expression;
              const fanout = ctx.consumerFiles.size;
              let resolved = expr;
              let isMemoized = isInsideUseMemo(n);
              if (ts.isIdentifier(expr) && localVars.has(expr.text)) {
                const init = localVars.get(expr.text);
                if (
                  ts.isCallExpression(init) &&
                  ts.isIdentifier(init.expression) &&
                  init.expression.text === "useMemo"
                ) {
                  isMemoized = true;
                  const cb = init.arguments[0];
                  if (cb && ts.isArrowFunction(cb)) {
                    let body = cb.body;
                    if (ts.isParenthesizedExpression(body)) body = body.expression;
                    resolved = body;
                  }
                } else {
                  resolved = init;
                }
              }

              // Unmemoized object literal provider value (skip SSR-only server files and async RSCs)
              if (
                !isMemoized &&
                !isSsrOnlyFile &&
                !isAsyncServerComponent &&
                ts.isObjectLiteralExpression(resolved) &&
                fanout >= minFanout
              ) {
                const capturesProps = /\bprops\./.test(resolved.getText(sf));
                if (!compilerEnabled || capturesProps) {
                  findings.push({
                    kind: "unmemoized-provider-value",
                    severity: capturesProps ? "high" : "medium",
                    score: 70 + Math.min(30, fanout * 2) + (capturesProps ? 15 : 0),
                    file: relFile,
                    fn: fnName,
                    line: getLine(sf, n),
                    context: ctxName,
                    fanout,
                    detail: capturesProps
                      ? "Unmemoized provider value captures `props.*` (defeats React Compiler memoization)"
                      : "Unmemoized object literal passed to Context.Provider",
                  });
                }
              }

              // High-frequency state mixed with stable actions (compiler-proof!)
              if (
                ts.isObjectLiteralExpression(resolved) &&
                fanout >= minFanout &&
                !seenMixedCtx.has(ctxName)
              ) {
                const propNames = resolved.properties
                  .map((p) =>
                    ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p)
                      ? p.name.getText(sf)
                      : "",
                  )
                  .filter(Boolean);
                const isPaginationContext = propNames.some((k) =>
                  /^(?:limit|page|pageSize|totalCount|paginationMode|setLimit|setOffset|setCursor|setPage)$/i.test(
                    k,
                  ),
                );
                const highFreq = propNames.filter(
                  (k) =>
                    HIGH_FREQ_FIELD_RE.test(k) &&
                    !(isPaginationContext && /^(?:offset|cursor)$/i.test(k)),
                );
                const actions = propNames.filter((k) => ACTION_FIELD_RE.test(k));
                if (highFreq.length > 0 && actions.length >= 2) {
                  seenMixedCtx.add(ctxName);
                  findings.push({
                    kind: "mixed-high-freq-and-actions-context",
                    severity: "high",
                    score: 85 + Math.min(25, fanout * 2),
                    file: relFile,
                    fn: fnName,
                    line: getLine(sf, n),
                    context: ctxName,
                    fanout,
                    detail: `Mixes high-freq state [${highFreq.join(", ")}] with ${actions.length} stable actions [${actions.slice(0, 4).join(", ")}]`,
                  });
                }
              }
            }
          }
        }

        // 2. useSyncExternalStore with inline subscribe arrow fn (only inside React components or custom hooks)
        if (
          ts.isCallExpression(n) &&
          n.expression.getText(sf).endsWith("useSyncExternalStore") &&
          (/^[A-Z]/.test(fnName) || /^use[A-Z]/.test(fnName))
        ) {
          const sub = n.arguments[0];
          const isInlineSub = sub && (ts.isArrowFunction(sub) || ts.isFunctionExpression(sub));
          const isUnmemoizedLocalSub =
            sub &&
            ts.isIdentifier(sub) &&
            localVars.has(sub.text) &&
            (ts.isArrowFunction(localVars.get(sub.text)) ||
              ts.isFunctionExpression(localVars.get(sub.text)));
          if (isInlineSub || isUnmemoizedLocalSub) {
            findings.push({
              kind: "unstable-sync-external-store-subscribe",
              severity: compilerEnabled ? "medium" : "high",
              score: compilerEnabled ? 68 : 88,
              file: relFile,
              fn: fnName,
              line: getLine(sf, n),
              context: "useSyncExternalStore",
              fanout: 1,
              detail:
                "Unstable `subscribe` callback causes unsubscribe/resubscribe churn on every render",
            });
          }
        }

        // 3. Whole-state or allocating useSelector (XState / Zustand / Redux)
        if (ts.isCallExpression(n) && n.expression.getText(sf).endsWith("useSelector")) {
          const sel = n.arguments[1] ?? n.arguments[0];
          if (sel && ts.isArrowFunction(sel)) {
            const bodyText = sel.body.getText(sf).trim();
            const paramName = sel.parameters[0]?.name.getText(sf);
            const isIdentity = paramName && bodyText === paramName;
            const allocatesFresh =
              (ts.isParenthesizedExpression(sel.body) &&
                ts.isObjectLiteralExpression(sel.body.expression)) ||
              ts.isObjectLiteralExpression(sel.body) ||
              ts.isArrayLiteralExpression(sel.body) ||
              /\.(filter|map)\s*\(/.test(bodyText);
            const hasComparator = n.arguments.length >= 3;
            if ((isIdentity || allocatesFresh) && !hasComparator) {
              findings.push({
                kind: isIdentity ? "whole-state-selector" : "allocating-store-selector",
                severity: "high",
                score: 84,
                file: relFile,
                fn: fnName,
                line: getLine(sf, n),
                context: "useSelector",
                fanout: 1,
                detail: isIdentity
                  ? "Identity selector subscribes to entire store/actor snapshot"
                  : `Selector allocates fresh object/array without comparator: ${bodyText.slice(0, 70)}`,
              });
            }
          }
        }

        ts.forEachChild(n, (c) => {
          walk(c);
        });
      }

      if (fnNode.body) walk(fnNode.body);
    }

    function walkTop(node) {
      if (ts.isFunctionDeclaration(node) && node.name) inspectFn(node, node.name.text);
      else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isFunctionLike(node.initializer)
      ) {
        inspectFn(node.initializer, node.name.text);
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
      contextsIndexed: contexts.size,
      compilerEnabled,
      totalFindings: findings.length,
    },
    findings,
  };
}
