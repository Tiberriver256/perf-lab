import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { getCachedSourceFile } from "../../cli/src/source-cache.mjs";

export const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  ".venv",
  "__pycache__",
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

const SOURCE_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_FILE_RE = /(\.test\.|\.spec\.|\.d\.ts$)/;

const EXPENSIVE_MAP_FN_RE =
  /(format|scrub|redact|sanitize|normalize|clone|structuredClone|parse|serialize|deserialize|encode|decode|compress|decompress|hash|digest|render|compile|transform|convert|build|compute|resolve|enrich|hydrate|project|summarize|extract|diff|highlight|markdown|escape|unescape|truncate|slugify|decrypt|encrypt|resize|transcode|tokenize|minify|sharp)/i;

const EXPENSIVE_WORK_RE =
  /(?:^|_)(sharp|encode|decode|compress|decompress|gzip|deflate|brotli|hash|digest|createHash|scrub|redact|sanitize|render|compile|serialize|deserialize|transform|resize|transcode|parse|clone|deepClone|structuredClone|stringify|encrypt|decrypt|format|normalize|minify|bundle|highlight|tokenize|embed|vectorize)/i;

const CHEAP_PARSE_NAMES = new Set([
  "parseInt",
  "parseFloat",
  "Number.parseInt",
  "Number.parseFloat",
  "encodeURI",
  "encodeURIComponent",
  "decodeURI",
  "decodeURIComponent",
]);

const TRIVIAL_MAP_REFS = new Set([
  "String",
  "Number",
  "Boolean",
  "BigInt",
  "Symbol",
  "Math.abs",
  "Math.floor",
  "Math.ceil",
  "Math.round",
  "Math.trunc",
]);

const TRIVIAL_METHOD_NAMES = new Set([
  "trim",
  "trimStart",
  "trimEnd",
  "toLowerCase",
  "toUpperCase",
  "toString",
  "valueOf",
]);

const REGEX_METHODS = new Set(["replace", "replaceAll", "match", "matchAll", "exec", "split"]);

const DEDUP_OBJ_RE =
  /(cache|seen|visited|dedup|dedupe|memo|processed|known|existing|registry|index|history|handled|done|set|map)/i;
const DEDUP_IDENT_RE =
  /^(cached|cacheHit|hit|existing|duplicate|isDup|isDuplicate|dup|seen|visited|alreadySeen|alreadyProcessed|alreadyHandled|deduped|fromCache|inCache)$/i;
const DEDUP_FN_RE = /(dedup|dedupe|isDuplicate|hasSeen|isCached|wasProcessed|alreadySeen)/i;

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (!SOURCE_EXT_RE.test(entry.name)) continue;
      if (SKIP_FILE_RE.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function unwrapExpr(node) {
  let cur = node;
  while (cur) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isNonNullExpression(cur))
      cur = cur.expression;
    else if (ts.isAwaitExpression(cur)) cur = cur.expression;
    else break;
  }
  return cur;
}

function getCalleeInfo(callExpr, sf) {
  const expr = unwrapExpr(callExpr.expression);
  if (ts.isIdentifier(expr)) {
    return { full: expr.text, method: expr.text };
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return { full: expr.getText(sf), method: expr.name.text };
  }
  return { full: expr.getText(sf), method: "" };
}

function isSimpleParamAccess(expr, paramName) {
  const u = unwrapExpr(expr);
  if (!paramName) return false;
  if (ts.isIdentifier(u)) return u.text === paramName;
  if (ts.isPropertyAccessExpression(u)) {
    return isSimpleParamAccess(u.expression, paramName);
  }
  if (ts.isElementAccessExpression(u)) {
    const arg = u.argumentExpression;
    if (arg && (ts.isNumericLiteral(arg) || ts.isStringLiteral(arg))) {
      return isSimpleParamAccess(u.expression, paramName);
    }
  }
  return false;
}

function isCheapCall(callExpr, sf) {
  const { full, method } = getCalleeInfo(callExpr, sf);
  if (CHEAP_PARSE_NAMES.has(full) || CHEAP_PARSE_NAMES.has(method)) return true;
  if (TRIVIAL_MAP_REFS.has(full)) return true;
  if (
    ts.isPropertyAccessExpression(unwrapExpr(callExpr.expression)) &&
    TRIVIAL_METHOD_NAMES.has(method)
  ) {
    return true;
  }
  return false;
}

function isExpensiveExpr(node, sf) {
  let found = null;
  function walk(n) {
    if (found) return;
    if (n !== node && (ts.isFunctionLike(n) || ts.isClassLike(n))) return;

    if (ts.isCallExpression(n)) {
      const { full, method } = getCalleeInfo(n, sf);
      if (!CHEAP_PARSE_NAMES.has(full) && !CHEAP_PARSE_NAMES.has(method)) {
        if (full === "JSON.parse" || full === "JSON.stringify" || full === "structuredClone") {
          found = full;
          return;
        }
        if (REGEX_METHODS.has(method)) {
          found = `.${method}()`;
          return;
        }
        if (EXPENSIVE_MAP_FN_RE.test(method) || EXPENSIVE_MAP_FN_RE.test(full)) {
          found = full;
          return;
        }
      }
    } else if (ts.isNewExpression(n)) {
      const name = n.expression.getText(sf);
      if (
        /^(RegExp|Date|URL|URLSearchParams|Intl\.\w+|TextEncoder|TextDecoder|Buffer)$/.test(name)
      ) {
        found = `new ${name}`;
        return;
      }
    } else if (ts.isRegularExpressionLiteral(n)) {
      found = "regex";
      return;
    }

    ts.forEachChild(n, walk);
  }
  walk(node);
  return found;
}

function getReturnedExpression(fnNode) {
  if (ts.isArrowFunction(fnNode) && !ts.isBlock(fnNode.body)) {
    return unwrapExpr(fnNode.body);
  }
  if (fnNode.body && ts.isBlock(fnNode.body)) {
    const returns = [];
    function findReturns(n) {
      if (n !== fnNode && ts.isFunctionLike(n)) return;
      if (ts.isReturnStatement(n)) returns.push(n.expression ? unwrapExpr(n.expression) : null);
      ts.forEachChild(n, findReturns);
    }
    findReturns(fnNode.body);
    if (returns.length === 1) return returns[0];
  }
  return null;
}

function hasNullishReturn(fnNode) {
  if (!fnNode.body || !ts.isBlock(fnNode.body)) {
    const ret = getReturnedExpression(fnNode);
    return (
      ret &&
      (ret.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(ret) && ret.text === "undefined"))
    );
  }
  let found = false;
  function walk(n) {
    if (found) return;
    if (n !== fnNode && ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n)) {
      if (!n.expression) {
        found = true;
        return;
      }
      const e = unwrapExpr(n.expression);
      if (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined")) {
        found = true;
      }
    }
    ts.forEachChild(n, walk);
  }
  walk(fnNode.body);
  return found;
}

function getFirstParamInfo(fnNode) {
  const param = fnNode.parameters?.[0];
  if (!param) return { name: null, destructuredNames: new Set() };
  if (ts.isIdentifier(param.name)) {
    return { name: param.name.text, destructuredNames: new Set() };
  }
  const destructuredNames = new Set();
  if (ts.isObjectBindingPattern(param.name)) {
    for (const el of param.name.elements) {
      if (ts.isIdentifier(el.name)) destructuredNames.add(el.name.text);
    }
  }
  return { name: null, destructuredNames };
}

/**
 * Classifies a `.map(fn)` callback as trivial vs non-trivial and extracts
 * metadata about returned object properties (passthrough vs computed).
 */
function classifyMapCallback(arg, sf) {
  const fn = unwrapExpr(arg);

  // Case 1: Function reference like `.map(formatUser)` or `.map(String)`
  if (ts.isIdentifier(fn) || ts.isPropertyAccessExpression(fn)) {
    const text = fn.getText(sf);
    const leaf = ts.isPropertyAccessExpression(fn) ? fn.name.text : fn.text;
    if (TRIVIAL_MAP_REFS.has(text) || CHEAP_PARSE_NAMES.has(text)) {
      return { nonTrivial: false };
    }
    if (
      EXPENSIVE_MAP_FN_RE.test(leaf) ||
      text === "JSON.parse" ||
      text === "JSON.stringify" ||
      text === "structuredClone"
    ) {
      return {
        nonTrivial: true,
        reason: `transform \`${text}\``,
        isPureSingleParse: text === "JSON.parse" || /^parse/i.test(leaf),
        objectInfo: null,
        hasNullishReturn: false,
      };
    }
    return { nonTrivial: false };
  }

  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) {
    return { nonTrivial: false };
  }

  const { name: paramName, destructuredNames } = getFirstParamInfo(fn);
  const retExpr = getReturnedExpression(fn);
  const isBlock = fn.body && ts.isBlock(fn.body);
  const stmtCount = isBlock ? fn.body.statements.length : 1;

  // Quick triviality check for single-expression arrow/return functions
  if (stmtCount === 1 && retExpr) {
    if (isSimpleParamAccess(retExpr, paramName)) {
      return { nonTrivial: false };
    }
    if (ts.isIdentifier(retExpr) && destructuredNames.has(retExpr.text)) {
      return { nonTrivial: false };
    }
    if (ts.isCallExpression(retExpr) && isCheapCall(retExpr, sf)) {
      return { nonTrivial: false };
    }
    if (
      ts.isBinaryExpression(retExpr) ||
      ts.isPrefixUnaryExpression(retExpr) ||
      ts.isLiteralExpression(retExpr)
    ) {
      if (!isExpensiveExpr(retExpr, sf)) {
        return { nonTrivial: false };
      }
    }
  }

  const reasons = [];
  let objectInfo = null;

  if (fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) {
    reasons.push("async callback");
  }

  if (stmtCount >= 2) {
    reasons.push(`multi-statement (${stmtCount} statements)`);
  }

  const expensiveOp = isExpensiveExpr(fn.body, sf);
  if (expensiveOp) {
    reasons.push(expensiveOp);
  }

  if (retExpr && ts.isObjectLiteralExpression(retExpr)) {
    const passthroughProps = new Set();
    const computedProps = new Set();
    let hasSpread = false;
    let hasNestedAllocOrCall = false;

    for (const prop of retExpr.properties) {
      if (ts.isSpreadAssignment(prop)) {
        hasSpread = true;
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        const propName = prop.name.text;
        if (propName === paramName || destructuredNames.has(propName)) {
          passthroughProps.add(propName);
        } else {
          computedProps.add(propName);
        }
      } else if (ts.isPropertyAssignment(prop)) {
        const propName =
          ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
            ? prop.name.text
            : prop.name.getText(sf);
        const init = unwrapExpr(prop.initializer);
        if (
          isSimpleParamAccess(init, paramName) ||
          (ts.isIdentifier(init) && destructuredNames.has(init.text))
        ) {
          passthroughProps.add(propName);
        } else {
          computedProps.add(propName);
          if (
            ts.isCallExpression(init) ||
            ts.isNewExpression(init) ||
            ts.isObjectLiteralExpression(init) ||
            ts.isArrayLiteralExpression(init) ||
            ts.isTemplateExpression(init)
          ) {
            hasNestedAllocOrCall = true;
          }
        }
      }
    }

    objectInfo = {
      passthroughProps,
      computedProps,
      hasSpread,
      propCount: retExpr.properties.length,
    };
    if (retExpr.properties.length >= 2 || hasSpread || hasNestedAllocOrCall) {
      reasons.push("object construction");
    }
  }

  if (reasons.length === 0) {
    return { nonTrivial: false };
  }

  // Detect pure single-call parse like `s => JSON.parse(s)` (no object construction, single statement)
  const isPureSingleParse =
    stmtCount === 1 &&
    !objectInfo &&
    retExpr &&
    ts.isCallExpression(retExpr) &&
    (() => {
      const { full, method } = getCalleeInfo(retExpr, sf);
      return full === "JSON.parse" || /^parse/i.test(method);
    })();

  return {
    nonTrivial: true,
    reason: reasons.slice(0, 2).join(" + "),
    isPureSingleParse,
    objectInfo,
    hasNullishReturn: hasNullishReturn(fn),
  };
}

function analyzeFilterPredicate(arg, sf) {
  const fn = unwrapExpr(arg);
  if (ts.isIdentifier(fn) && fn.text === "Boolean") {
    return { isTruthyCheck: true, accessedProps: new Set(), usesWholeParam: false };
  }
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) {
    return { isTruthyCheck: false, accessedProps: new Set(), usesWholeParam: true };
  }

  const { name: paramName, destructuredNames } = getFirstParamInfo(fn);
  const accessedProps = new Set(destructuredNames);
  let usesWholeParam = false;

  const ret = getReturnedExpression(fn);
  if (ret && paramName) {
    // Check `x => Boolean(x)` or `x => x != null` or `x => x !== null && x !== undefined` or `x => !!x`
    const retText = ret.getText(sf).replace(/\s+/g, "");
    if (
      retText === paramName ||
      retText === `Boolean(${paramName})` ||
      retText === `!!${paramName}` ||
      retText === `${paramName}!=null` ||
      retText === `${paramName}!==null` ||
      retText === `${paramName}!==undefined` ||
      retText === `${paramName}!==null&&${paramName}!==undefined`
    ) {
      return { isTruthyCheck: true, accessedProps, usesWholeParam: false };
    }
  }

  if (paramName) {
    function walk(n) {
      if (n !== fn && ts.isFunctionLike(n)) return;
      if (
        ts.isPropertyAccessExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === paramName
      ) {
        accessedProps.add(n.name.text);
        return;
      }
      if (ts.isIdentifier(n) && n.text === paramName) {
        // Ignore parameter declaration itself
        if (n.parent && ts.isParameter(n.parent) && n.parent.name === n) return;
        usesWholeParam = true;
      }
      ts.forEachChild(n, walk);
    }
    walk(fn.body);
  }

  return { isTruthyCheck: false, accessedProps, usesWholeParam };
}

function collectIdentifiers(node, stopAtFunctions = true) {
  const names = new Set();
  function walk(n) {
    if (stopAtFunctions && n !== node && ts.isFunctionLike(n)) return;
    if (ts.isIdentifier(n)) {
      // Skip property names in `obj.prop`
      if (n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) return;
      // Skip property keys in `{ key: val }`
      if (n.parent && ts.isPropertyAssignment(n.parent) && n.parent.name === n) return;
      names.add(n.text);
    }
    ts.forEachChild(n, walk);
  }
  walk(node);
  return names;
}

function findExpensiveWorkInInitializer(init, sf) {
  let found = null;
  function walk(n) {
    if (found) return;
    if (ts.isFunctionLike(n) || ts.isClassLike(n)) return;
    if (ts.isCallExpression(n)) {
      const { full, method } = getCalleeInfo(n, sf);
      if (CHEAP_PARSE_NAMES.has(full) || CHEAP_PARSE_NAMES.has(method)) return;
      if (full === "JSON.stringify" || full === "JSON.parse" || full === "structuredClone") {
        found = full;
        return;
      }
      if (EXPENSIVE_WORK_RE.test(method) || EXPENSIVE_WORK_RE.test(full)) {
        found = full;
        return;
      }
    }
    ts.forEachChild(n, walk);
  }
  walk(init);
  return found;
}

function isEarlyExitStatement(stmt) {
  if (!stmt) return false;
  if (ts.isReturnStatement(stmt) || ts.isContinueStatement(stmt) || ts.isBreakStatement(stmt)) {
    return true;
  }
  if (ts.isBlock(stmt) && stmt.statements.length > 0) {
    const last = stmt.statements[stmt.statements.length - 1];
    return ts.isReturnStatement(last) || ts.isContinueStatement(last) || ts.isBreakStatement(last);
  }
  return false;
}

function isDedupOrCacheGuard(ifStmt, sf, cacheLookupVars, mutatedSets = new Set()) {
  if (!isEarlyExitStatement(ifStmt.thenStatement)) return null;

  const cond = unwrapExpr(ifStmt.expression);
  let reason = null;

  function scanCond(n) {
    if (reason) return;
    if (ts.isFunctionLike(n)) return;

    if (ts.isCallExpression(n)) {
      const { full, method } = getCalleeInfo(n, sf);
      if (method === "has" && ts.isPropertyAccessExpression(n.expression)) {
        const recv = n.expression.expression.getText(sf);
        if (DEDUP_OBJ_RE.test(recv) || mutatedSets.has(recv)) {
          reason = `${recv}.has(...)`;
          return;
        }
      }
      if (method === "get" && ts.isPropertyAccessExpression(n.expression)) {
        const recv = n.expression.expression.getText(sf);
        if (DEDUP_OBJ_RE.test(recv)) {
          reason = `${recv}.get(...)`;
          return;
        }
      }
      if (DEDUP_FN_RE.test(method) || DEDUP_FN_RE.test(full)) {
        reason = `${full}(...)`;
        return;
      }
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InKeyword) {
      const right = n.right.getText(sf);
      if (DEDUP_OBJ_RE.test(right)) {
        reason = `in ${right}`;
        return;
      }
    } else if (ts.isElementAccessExpression(n)) {
      const recv = n.expression.getText(sf);
      if (DEDUP_OBJ_RE.test(recv)) {
        reason = `${recv}[...]`;
        return;
      }
    } else if (ts.isIdentifier(n)) {
      if (cacheLookupVars.has(n.text) || DEDUP_IDENT_RE.test(n.text)) {
        reason = n.text;
        return;
      }
    }

    ts.forEachChild(n, scanCond);
  }

  scanCond(cond);
  return reason;
}

function isCacheLookupInitializer(init, sf) {
  const u = unwrapExpr(init);
  if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression)) {
    const method = u.expression.name.text;
    const recv = u.expression.expression.getText(sf);
    if ((method === "get" || method === "has") && DEDUP_OBJ_RE.test(recv)) return true;
  }
  if (ts.isElementAccessExpression(u)) {
    const recv = u.expression.getText(sf);
    if (DEDUP_OBJ_RE.test(recv)) return true;
  }
  return false;
}

function buildSummary(findings) {
  const byRule = {};
  const bySeverity = {};
  for (const f of findings) {
    byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
    bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  }
  return {
    totalFindings: findings.length,
    byRule,
    bySeverity,
  };
}

/**
 * Static analyzer for compute-before-filter, map-before-slice, and work-before-dedup
 * over-materialization bugs.
 */
export function analyzeOverMaterialization(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) {
    collectFiles(path.join(rootDir, relDir), ignoreDirs, files);
  }

  const findings = [];

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const scriptKind =
      file.endsWith(".tsx") || file.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = getCachedSourceFile(file, text, scriptKind);
    const relFile = path.relative(rootDir, file);

    function analyzeBlockForWorkBeforeDedup(block, currentFn, inLoop) {
      const expensiveVars = []; // { varName, opName, node, stmtIdx, readBeforeGuard }
      const varDeps = new Map(); // varName -> Set<ident>
      const cacheLookupVars = new Set();

      // Collect Set/Map receivers mutated via .add()/.set() in this block (true dedup/cache sets)
      const mutatedSets = new Set();
      function collectMutatedSets(n) {
        if (n !== block && ts.isFunctionLike(n)) return;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          (n.expression.name.text === "add" || n.expression.name.text === "set")
        ) {
          mutatedSets.add(n.expression.expression.getText(sf));
        }
        ts.forEachChild(n, collectMutatedSets);
      }
      collectMutatedSets(block);

      for (let i = 0; i < block.statements.length; i++) {
        const stmt = block.statements[i];

        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (!decl.initializer) continue;
            const deps = collectIdentifiers(decl.initializer, false);
            for (const ev of expensiveVars) {
              if (deps.has(ev.varName)) ev.readBeforeGuard = true;
            }
            if (!ts.isIdentifier(decl.name)) {
              // Track destructured bindings (`const { name, message } = extractCause(serialized)`) in `varDeps`
              const collectBoundIds = (pat) => {
                if (ts.isIdentifier(pat)) {
                  varDeps.set(pat.text, deps);
                } else if (ts.isObjectBindingPattern(pat) || ts.isArrayBindingPattern(pat)) {
                  for (const el of pat.elements) {
                    if (ts.isBindingElement(el)) collectBoundIds(el.name);
                  }
                }
              };
              collectBoundIds(decl.name);
              continue;
            }
            const vName = decl.name.text;
            varDeps.set(vName, deps);

            if (isCacheLookupInitializer(decl.initializer, sf)) {
              cacheLookupVars.add(vName);
              continue;
            }

            const opName = findExpensiveWorkInInitializer(decl.initializer, sf);
            if (opName) {
              expensiveVars.push({
                varName: vName,
                opName,
                node: decl,
                stmtIdx: i,
                readBeforeGuard: false,
              });
            }
          }
        } else if (ts.isIfStatement(stmt) && expensiveVars.length > 0) {
          const guardReason = isDedupOrCacheGuard(stmt, sf, cacheLookupVars, mutatedSets);
          const stmtRefs = collectIdentifiers(stmt);
          if (!guardReason) {
            for (const ev of expensiveVars) {
              if (stmtRefs.has(ev.varName)) ev.readBeforeGuard = true;
            }
            continue;
          }

          // Compute transitive set of identifiers referenced by the guard condition
          const condRefs = collectIdentifiers(stmt.expression);
          const queue = [...condRefs];
          const transitiveRefs = new Set(condRefs);
          while (queue.length > 0) {
            const id = queue.pop();
            const deps = varDeps.get(id);
            if (!deps) continue;
            for (const d of deps) {
              if (!transitiveRefs.has(d)) {
                transitiveRefs.add(d);
                queue.push(d);
              }
            }
          }

          const thenRefs = collectIdentifiers(stmt.thenStatement);

          for (const ev of expensiveVars) {
            if (ev.reported || ev.readBeforeGuard) continue;
            if (transitiveRefs.has(ev.varName)) continue;
            if (thenRefs.has(ev.varName)) continue;

            ev.reported = true;
            const score = inLoop ? 92 : 86;
            findings.push({
              rule: "work-before-dedup",
              severity: "high",
              score,
              file: relFile,
              line: getLine(sf, ev.node),
              fn: currentFn,
              message: `Expensive work \`${ev.opName}\` stored in \`${ev.varName}\` before dedup/cache guard \`if (${guardReason})\` that does not depend on \`${ev.varName}\`.`,
            });
          }
          for (const ev of expensiveVars) {
            if (stmtRefs.has(ev.varName)) ev.readBeforeGuard = true;
          }
        } else if (expensiveVars.length > 0) {
          const stmtRefs = collectIdentifiers(stmt);
          for (const ev of expensiveVars) {
            if (stmtRefs.has(ev.varName)) ev.readBeforeGuard = true;
          }
        }
      }
    }

    function visit(node, fnName, inLoop) {
      let currentFn = fnName;
      if (ts.isFunctionDeclaration(node) && node.name) {
        currentFn = node.name.text;
      } else if (ts.isMethodDeclaration(node) && node.name) {
        currentFn = node.name.getText(sf);
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isFunctionLike(node.initializer)
      ) {
        currentFn = node.name.text;
      }

      const nextInLoop =
        inLoop ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);

      if (ts.isBlock(node)) {
        analyzeBlockForWorkBeforeDedup(node, currentFn, nextInLoop);
      }

      // Check `.map(fn).filter(pred)` and `.map(fn).slice(...)` / `.map(fn).find(...)`
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const outerMethod = node.expression.name.text;
        const receiver = unwrapExpr(node.expression.expression);

        if (
          ts.isCallExpression(receiver) &&
          ts.isPropertyAccessExpression(receiver.expression) &&
          receiver.expression.name.text === "map" &&
          receiver.arguments.length >= 1
        ) {
          const mapInfo = classifyMapCallback(receiver.arguments[0], sf);

          if (mapInfo.nonTrivial) {
            // Rule 1: map-before-filter
            if (outerMethod === "filter" && node.arguments.length >= 1) {
              const mapCb = unwrapExpr(receiver.arguments[0]);
              const mapUsesIndex =
                (ts.isArrowFunction(mapCb) || ts.isFunctionExpression(mapCb)) &&
                mapCb.parameters.length >= 2;
              const predInfo = analyzeFilterPredicate(node.arguments[0], sf);

              // Only flag when the filter checks pass-through properties from the original element
              // rather than values or properties computed by `.map()`, and `.map()` does not use the index param.
              let shouldFlag = false;
              let severity = "medium";
              let score = inLoop ? 86 : 80;
              let detail = `Non-trivial \`.map()\` (${mapInfo.reason}) runs on every element before \`.filter()\`.`;

              if (mapInfo.isPureSingleParse || mapUsesIndex) {
                shouldFlag = false;
              } else if (
                predInfo.isTruthyCheck &&
                mapInfo.hasNullishReturn &&
                !mapInfo.objectInfo
              ) {
                // Fallible transform returning null/undefined filtered with Boolean
                shouldFlag = false;
              } else if (mapInfo.objectInfo) {
                const { passthroughProps, computedProps, hasSpread } = mapInfo.objectInfo;
                if (predInfo.accessedProps.size > 0 && !predInfo.usesWholeParam) {
                  const allFilterableBefore = [...predInfo.accessedProps].every(
                    (p) => passthroughProps.has(p) || (hasSpread && !computedProps.has(p)),
                  );
                  if (allFilterableBefore) {
                    shouldFlag = true;
                    severity = "high";
                    score = inLoop ? 93 : 88;
                    detail = `Non-trivial \`.map()\` (${mapInfo.reason}) runs before \`.filter()\` even though the filter only checks pass-through properties (${[...predInfo.accessedProps].join(", ")}).`;
                  }
                }
              }

              if (shouldFlag) {
                findings.push({
                  rule: "map-before-filter",
                  severity,
                  score,
                  file: relFile,
                  line: getLine(sf, node),
                  fn: currentFn,
                  message: detail,
                });
              }
            }

            // Rule 2: map-before-slice (`.slice(...)` or `.find(...)` / `.findIndex(...)` / `.at(0)`)
            if (outerMethod === "slice" && node.arguments.length >= 1) {
              const isNoOpSlice =
                node.arguments.length === 1 &&
                ts.isNumericLiteral(unwrapExpr(node.arguments[0])) &&
                Number(unwrapExpr(node.arguments[0]).text) === 0;
              // Skip when `.map()` callback performs mandatory side effects (mutating outer variables,
              // populating Maps/Sets, or writing files) or computes the slice bounds themselves.
              const mapCbText = receiver.arguments[0] ? receiver.arguments[0].getText(sf) : "";
              const sliceArgsText = node.arguments.map((a) => a.getText(sf)).join(" ");
              const hasSideEffectInMap =
                /\.(?:set|add|delete|push|splice|write\w*)\s*\(|\bwrite\w*\s*\(|(?<![=!<>])=(?!=)/.test(
                  mapCbText,
                ) &&
                (/\.(?:set|add|write\w*)\s*\(|\bwrite\w*\s*\(/.test(mapCbText) ||
                  (() => {
                    const assignedIds = [
                      ...mapCbText.matchAll(/\b([A-Za-z_$][\w$]*)\s*(?:\+=|=(?!=))/g),
                    ].map((m) => m[1]);
                    return assignedIds.some((id) =>
                      new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(
                        sliceArgsText,
                      ),
                    );
                  })());

              if (!isNoOpSlice && !hasSideEffectInMap) {
                const score = inLoop ? 93 : 88;
                findings.push({
                  rule: "map-before-slice",
                  severity: "high",
                  score,
                  file: relFile,
                  line: getLine(sf, node),
                  fn: currentFn,
                  message: `Non-trivial \`.map()\` (${mapInfo.reason}) materializes the entire array before \`.slice()\` discards most elements; slice before mapping.`,
                });
              }
            } else if (outerMethod === "find" || outerMethod === "findIndex") {
              // Skip tiny literal arrays (e.g. `['.tsx', '/index.tsx', ''].map(...).find(...)`)
              const mapRecv = unwrapExpr(receiver.expression.expression);
              if (ts.isArrayLiteralExpression(mapRecv) && mapRecv.elements.length <= 8) {
                // Tiny fixed candidate list
              } else {
                const score = inLoop ? 92 : 87;
                findings.push({
                  rule: "map-before-slice",
                  severity: "high",
                  score,
                  file: relFile,
                  line: getLine(sf, node),
                  fn: currentFn,
                  message: `Non-trivial \`.map()\` (${mapInfo.reason}) transforms the entire array before \`.${outerMethod}()\` stops at the first match; use a \`for...of\` loop or find before mapping.`,
                });
              }
            }
          }
        }
      }

      ts.forEachChild(node, (child) => visit(child, currentFn, nextInLoop));
    }

    visit(sf, "<top-level>", false);
  }

  findings.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);

  return {
    filesScanned: files.length,
    findings,
    summary: buildSummary(findings),
  };
}
