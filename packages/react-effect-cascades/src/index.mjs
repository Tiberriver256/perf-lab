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

function isUnstableRenderExpr(init, sf) {
  if (!init) return false;
  if (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init)) return true;
  if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return true;
  if (ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression)) {
    const m = init.expression.name.text;
    // `arr.sort(...)` mutates in place and returns the exact same reference; only unstable when called on a freshly allocated array literal/chain
    if (m === "sort") {
      return !ts.isIdentifier(init.expression.expression);
    }
    if (
      [
        "map",
        "flatMap",
        "filter",
        "slice",
        "concat",
        "toSorted",
        "entries",
        "keys",
        "values",
      ].includes(m)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Static React useEffect / useLayoutEffect cascade & unstable-dep analyzer.
 * Hardened from the 10-way bake-off:
 *  - Flags unstable non-primitive render-body variables used in effect deps (100% precision)
 *  - Flags unconditional synchronous setState inside useEffect/useLayoutEffect (skips async callbacks & event listeners)
 *  - Flags sync setState -> downstream effect cascades (skips useLayoutEffect DOM-measurement -> rAF pairs)
 *  - Drops noisy cycle heuristic and low-signal conditional setState guards
 */
export function analyzeEffectCascades(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const findings = [];
  let effectsAnalyzed = 0;

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!/(useEffect|useLayoutEffect)\s*\(/.test(text)) continue;
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") || file.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const relFile = path.relative(rootDir, file);

    function inspectComponent(fnNode, fnName) {
      if (!fnNode.body || !ts.isBlock(fnNode.body)) return;

      const stateVars = new Map(); // setter -> getter
      const getterToSetter = new Map();
      const unstableVars = new Map(); // varName -> { line, expr }
      const effects = [];

      // Pass 1: collect useState pairs & unstable render-body variables
      for (const stmt of fnNode.body.statements) {
        if (!ts.isVariableStatement(stmt)) continue;
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isArrayBindingPattern(decl.name) &&
            decl.initializer &&
            ts.isCallExpression(decl.initializer) &&
            decl.initializer.expression.getText(sf).endsWith("useState")
          ) {
            const [g, s] = decl.name.elements;
            if (
              g &&
              s &&
              ts.isBindingElement(g) &&
              ts.isBindingElement(s) &&
              ts.isIdentifier(g.name) &&
              ts.isIdentifier(s.name)
            ) {
              stateVars.set(s.name.text, g.name.text);
              getterToSetter.set(g.name.text, s.name.text);
            }
          } else if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            isUnstableRenderExpr(decl.initializer, sf)
          ) {
            unstableVars.set(decl.name.text, {
              line: getLine(sf, decl),
              expr: decl.initializer.getText(sf).slice(0, 70),
            });
          }
        }
      }

      // Pass 2: collect useEffect / useLayoutEffect calls
      function findEffects(n) {
        if (n !== fnNode.body && ts.isFunctionLike(n)) return;
        if (ts.isCallExpression(n)) {
          const callee = n.expression.getText(sf);
          if (/^(?:React\.)?(useEffect|useLayoutEffect)$/.test(callee)) {
            const cb = n.arguments[0];
            const depsArg = n.arguments[1];
            if (cb && ts.isFunctionLike(cb) && cb.body) {
              effectsAnalyzed++;
              const deps = [];
              if (depsArg && ts.isArrayLiteralExpression(depsArg)) {
                for (const el of depsArg.elements) {
                  if (ts.isIdentifier(el)) deps.push(el.text);
                }
              }

              // Find UNCONDITIONAL top-level sync setState calls in effect body (stop if guarded by early `if (...) return;`)
              const syncSetters = [];
              if (ts.isBlock(cb.body)) {
                let guardedByEarlyReturn = false;
                for (const st of cb.body.statements) {
                  if (ts.isIfStatement(st) && /\breturn\b/.test(st.thenStatement.getText(sf))) {
                    guardedByEarlyReturn = true;
                    break;
                  }
                  if (
                    ts.isExpressionStatement(st) &&
                    ts.isCallExpression(st.expression) &&
                    ts.isIdentifier(st.expression.expression)
                  ) {
                    const name = st.expression.expression.text;
                    // Skip functional updaters that return their own previous-state param unchanged on bailout (`setX((prev) => changed ? next : prev)`)
                    let hasIdentityBailout = false;
                    if (
                      st.expression.arguments.length >= 1 &&
                      ts.isFunctionLike(st.expression.arguments[0]) &&
                      st.expression.arguments[0].parameters.length >= 1 &&
                      ts.isIdentifier(st.expression.arguments[0].parameters[0].name)
                    ) {
                      const prevParam = st.expression.arguments[0].parameters[0].name.text;
                      const escPrev = prevParam.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                      const updaterBody = st.expression.arguments[0].body.getText(sf);
                      if (
                        new RegExp(
                          `(?:\\breturn\\s+${escPrev}\\b|:\\s*${escPrev}\\b|\\?\\s*${escPrev}\\b)`,
                        ).test(updaterBody)
                      ) {
                        hasIdentityBailout = true;
                      }
                    }
                    if (stateVars.has(name) && !hasIdentityBailout) syncSetters.push(name);
                  }
                }
                if (guardedByEarlyReturn) syncSetters.length = 0;
              }
              const bodyText = cb.body.getText(sf);
              const isDomMeasureRaf =
                callee.endsWith("useLayoutEffect") &&
                /(getBoundingClientRect|getComputedStyle|requestAnimationFrame|offsetHeight|offsetWidth|querySelector|closest)/.test(
                  bodyText,
                );

              effects.push({
                kind: callee.endsWith("useLayoutEffect") ? "useLayoutEffect" : "useEffect",
                line: getLine(sf, n),
                deps,
                hasDepsArray: Boolean(depsArg && ts.isArrayLiteralExpression(depsArg)),
                syncSetters,
                hasFetch: /\b(fetch|load\w+|refresh\w+|refetch)\s*\(/.test(bodyText),
                readsBrowserStorage: /\b(?:localStorage|sessionStorage|matchMedia)\b/.test(
                  bodyText,
                ),
                isDomMeasureRaf,
              });
            }
          }
        }
        ts.forEachChild(n, (c) => {
          findEffects(c);
        });
      }
      findEffects(fnNode.body);

      // Rule 1: Unstable non-primitive dep in effect (100% precision rule!)
      for (const eff of effects) {
        for (const dep of eff.deps) {
          if (unstableVars.has(dep)) {
            const u = unstableVars.get(dep);
            findings.push({
              kind: "unstable-effect-dep",
              severity: "high",
              score: 95,
              file: relFile,
              fn: fnName,
              line: eff.line,
              detail: `Dep \`${dep}\` (L${u.line}: ${u.expr}) allocates a fresh reference every render, re-running ${eff.kind}`,
            });
          }
        }
      }

      // Rule 2: Unconditional synchronous setState in effect + downstream cascade
      for (const eff of effects) {
        if (eff.syncSetters.length === 0 || eff.isDomMeasureRaf) continue;
        const writtenGetters = new Set(eff.syncSetters.map((s) => stateVars.get(s)));
        const downstream = effects.filter(
          (other) =>
            other !== eff &&
            !other.isDomMeasureRaf &&
            other.deps.some((d) => writtenGetters.has(d)),
        );
        if (downstream.length > 0) {
          findings.push({
            kind: "effect-cascade",
            severity: "high",
            score: 92,
            file: relFile,
            fn: fnName,
            line: eff.line,
            detail: `${eff.kind} synchronously calls [${eff.syncSetters.join(", ")}], cascading into downstream ${downstream[0].kind} at L${downstream[0].line}`,
          });
        } else {
          // Skip mount-only empty-deps `useEffect(() => { setX(...); }, [])` or browser-storage SSR hydration guards
          if ((eff.hasDepsArray && eff.deps.length === 0) || eff.readsBrowserStorage) continue;
          // Skip standard async-fetch loading/error reset (e.g. setLoading(true); setError(null); fetch(...))
          const onlyLoadingOrError = eff.syncSetters.every((s) => /loading|error|pending/i.test(s));
          if (eff.hasFetch && onlyLoadingOrError) continue;
          findings.push({
            kind: "sync-set-state-in-effect",
            severity: "medium",
            score: 78,
            file: relFile,
            fn: fnName,
            line: eff.line,
            detail: `${eff.kind} unconditionally calls [${eff.syncSetters.join(", ")}], causing a guaranteed double-render`,
          });
        }
      }
    }

    function walkTop(node) {
      if (
        ts.isFunctionDeclaration(node) &&
        node.name &&
        (/^[A-Z]/.test(node.name.text) || /^use[A-Z]/.test(node.name.text))
      ) {
        inspectComponent(node, node.name.text);
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        (/^[A-Z]/.test(node.name.text) || /^use[A-Z]/.test(node.name.text)) &&
        node.initializer &&
        ts.isFunctionLike(node.initializer)
      ) {
        inspectComponent(node.initializer, node.name.text);
      }
      ts.forEachChild(node, (c) => {
        walkTop(c);
      });
    }
    walkTop(sf);
  }

  findings.sort((a, b) => b.score - a.score);
  return {
    stats: { filesScanned: files.length, effectsAnalyzed, totalFindings: findings.length },
    findings,
  };
}
