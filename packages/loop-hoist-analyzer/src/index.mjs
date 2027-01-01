import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { getCachedSourceFile } from "../../cli/src/source-cache.mjs";
import {
  MUTATING_METHODS,
  collectBindingNames,
  collectLoopVariantVars,
  collectParamNames,
  getRootIdentifier,
  isArrayIterCallback,
  isAssignmentOp,
} from "./loop-vars.mjs";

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

const CODE_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_FILE_RE = /\.(test|spec|d)\.[^.]+$|\.d\.ts$/;

const STATEFUL_FULL_CALLEES = new Set([
  "Date.now",
  "Math.random",
  "performance.now",
  "crypto.randomUUID",
  "crypto.randomBytes",
  "crypto.getRandomValues",
  "process.hrtime",
  "process.uptime",
  "process.memoryUsage",
]);

const STATEFUL_RECEIVERS = new Set([
  "console",
  "logger",
  "log",
  "stream",
  "reader",
  "writer",
  "iterator",
  "cursor",
]);

const STATEFUL_METHOD_NAMES = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "next",
  "readLine",
  "readline",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "clearTimeout",
  "clearInterval",
  "queueMicrotask",
  "requestAnimationFrame",
  "emit",
  "dispatch",
  "send",
  "write",
  "append",
  "delete",
  "remove",
  "clear",
  "reset",
  "close",
  "abort",
  "cancel",
  "sleep",
  "delay",
  "wait",
  "tick",
  "step",
  "advance",
  "consume",
  "drain",
  "flush",
  "commit",
  "rollback",
  "lock",
  "unlock",
  "acquire",
  "release",
  "inc",
  "dec",
  "increment",
  "decrement",
  "toggle",
  "log",
  "warn",
  "error",
  "info",
  "debug",
  "trace",
  "require",
]);

/**
 * Known-pure built-in calls that allocate/parse/compile non-trivial results and
 * are genuinely safe to hoist out of a loop when all arguments are loop-invariant.
 */
const KNOWN_PURE_HOISTABLE_BUILTINS = new Set([
  "Object.keys",
  "Object.entries",
  "Object.values",
  "Object.getOwnPropertyNames",
  "Object.fromEntries",
  "JSON.parse",
  "JSON.stringify",
  "Array.from",
  "RegExp",
  "Buffer.from",
  "Buffer.byteLength",
  "encodeURI",
  "encodeURIComponent",
  "decodeURI",
  "decodeURIComponent",
  "atob",
  "btoa",
  "Intl.getCanonicalLocales",
  "Intl.supportedValuesOf",
]);

const MUTABLE_ALLOC_BUILTINS = new Set([
  "Array.from",
  "Object.keys",
  "Object.entries",
  "Object.values",
  "Object.getOwnPropertyNames",
  "Object.fromEntries",
  "Object.assign",
  "JSON.parse",
  "Buffer.from",
  "structuredClone",
]);

const PURE_INTERNAL_BUILTINS = new Set([
  ...KNOWN_PURE_HOISTABLE_BUILTINS,
  "Array.isArray",
  "String",
  "Number",
  "Boolean",
  "BigInt",
  "parseInt",
  "parseFloat",
  "Number.isFinite",
  "Number.isNaN",
  "Number.isInteger",
  "Number.parseInt",
  "Number.parseFloat",
  "Object.hasOwn",
  "Object.freeze",
  "String.fromCharCode",
  "String.fromCodePoint",
]);

const PURE_MATH_METHODS = new Set([
  "abs",
  "acos",
  "acosh",
  "asin",
  "asinh",
  "atan",
  "atan2",
  "atanh",
  "cbrt",
  "ceil",
  "clz32",
  "cos",
  "cosh",
  "exp",
  "expm1",
  "floor",
  "fround",
  "hypot",
  "imul",
  "log",
  "log10",
  "log1p",
  "log2",
  "max",
  "min",
  "pow",
  "round",
  "sign",
  "sin",
  "sinh",
  "sqrt",
  "tan",
  "tanh",
  "trunc",
]);

const PURE_VALUE_METHODS = new Set([
  "slice",
  "substring",
  "split",
  "trim",
  "trimStart",
  "trimEnd",
  "toLowerCase",
  "toUpperCase",
  "replace",
  "replaceAll",
  "match",
  "matchAll",
  "test",
  "join",
  "concat",
  "map",
  "filter",
  "reduce",
  "reduceRight",
  "flatMap",
  "flat",
  "find",
  "findIndex",
  "some",
  "every",
  "includes",
  "indexOf",
  "lastIndexOf",
  "startsWith",
  "endsWith",
  "charAt",
  "charCodeAt",
  "codePointAt",
  "padStart",
  "padEnd",
  "repeat",
  "at",
  "toString",
  "valueOf",
  "has",
  "get",
  "keys",
  "values",
  "entries",
  "format",
]);

const PURE_CTORS = new Set([
  "RegExp",
  "Set",
  "Map",
  "URL",
  "URLSearchParams",
  "TextEncoder",
  "TextDecoder",
  "Uint8Array",
  "Int32Array",
  "Float64Array",
  "Array",
  "Error",
  "TypeError",
  "RangeError",
]);

const IMPURE_GLOBALS = new Set([
  "fetch",
  "process",
  "fs",
  "document",
  "window",
  "globalThis",
  "global",
  "console",
  "Date",
  "performance",
  "crypto",
  "localStorage",
  "sessionStorage",
  "XMLHttpRequest",
  "WebSocket",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "queueMicrotask",
  "requestAnimationFrame",
  "require",
]);

const LOOP_BUILTIN_DIRECT = new Set(["TextEncoder", "TextDecoder", "RegExp"]);
const LOOP_BUILTIN_INTL = new Set(["DateTimeFormat", "NumberFormat", "Collator", "PluralRules"]);

const COLD_INTL_CTORS = new Set(["DateTimeFormat", "NumberFormat", "Collator"]);

const COLD_FN_NAME_RE = /(Error|Fallback|Failure|Exception|Panic|Crash|Diagnos)/i;
const COLD_IF_COND_RE =
  /\b(err|error|ex|exception|fault|failure|failed)\b|!\s*\w+\.ok\b|\.status\s*>=\s*400/;

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (!CODE_EXT_RE.test(entry.name)) continue;
      if (SKIP_FILE_RE.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out;
}

function getScriptKind(file) {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(ts|mts|cts)$/.test(file)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getEnclosingFnName(node, sf) {
  let cur = node.parent;
  while (cur) {
    if ((ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur)) && cur.name) {
      return cur.name.getText(sf);
    }
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      if (ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) {
        return cur.parent.name.text;
      }
      if (ts.isPropertyAssignment(cur.parent) && cur.parent.name) {
        return cur.parent.name.getText(sf);
      }
      // If it's an array iteration callback, keep walking up to the enclosing named function
      if (!isArrayIterCallback(cur)) {
        return "<anonymous>";
      }
    }
    cur = cur.parent;
  }
  return "<module>";
}

function isIdentifierValueRef(node) {
  if (!ts.isIdentifier(node)) return false;
  const p = node.parent;
  if (!p) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === node) return false;
  if (ts.isPropertyAssignment(p) && p.name === node) return false;
  if (ts.isTypeReferenceNode(p)) return false;
  return true;
}

function isExpressionInvariant(expr, variantVars, sf) {
  if (!expr) return true;
  let invariant = true;

  function walk(n) {
    if (!invariant) return;
    if (ts.isTypeNode(n)) return;

    if (ts.isIdentifier(n) && isIdentifierValueRef(n)) {
      if (variantVars.has(n.text) || n.text === "arguments") {
        invariant = false;
        return;
      }
    } else if (n.kind === ts.SyntaxKind.ThisKeyword) {
      if (variantVars.has("this")) {
        invariant = false;
        return;
      }
    } else if (ts.isYieldExpression(n) || ts.isAwaitExpression(n)) {
      invariant = false;
      return;
    } else if (ts.isCallExpression(n)) {
      const innerInfo = getCalleeInfo(n, sf);
      // An arbitrary nested call (e.g. `readVarString(payload)`) may advance cursor/state;
      // only known-pure builtins are guaranteed loop-invariant inside an outer call's arguments.
      if (
        !innerInfo ||
        isStatefulCall(n, sf) ||
        !KNOWN_PURE_HOISTABLE_BUILTINS.has(innerInfo.full)
      ) {
        invariant = false;
        return;
      }
    }

    ts.forEachChild(n, walk);
  }

  walk(expr);
  return invariant;
}

function getCalleeInfo(callExpr, sf) {
  const expr = callExpr.expression;
  if (ts.isIdentifier(expr)) {
    return { receiver: null, receiverRoot: null, method: expr.text, full: expr.text };
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const method = expr.name.text;
    const recvText = expr.expression.getText(sf);
    const receiverRoot = getRootIdentifier(expr.expression);
    return {
      receiver: expr.expression,
      receiverRoot,
      method,
      full: `${recvText}.${method}`,
    };
  }
  return null;
}

function isStatefulCall(callExpr, sf) {
  const info = getCalleeInfo(callExpr, sf);
  if (!info) return false;
  if (STATEFUL_FULL_CALLEES.has(info.full)) return true;
  if (info.receiverRoot && STATEFUL_RECEIVERS.has(info.receiverRoot)) return true;
  if (STATEFUL_METHOD_NAMES.has(info.method)) return true;
  return false;
}

function isInsideAwaitOrPromiseChain(callExpr, loopNode) {
  let cur = callExpr.parent;
  let prev = callExpr;
  while (cur && cur !== loopNode) {
    if (ts.isAwaitExpression(cur)) return true;
    if (
      ts.isPropertyAccessExpression(cur) &&
      cur.expression === prev &&
      (cur.name.text === "then" || cur.name.text === "catch" || cur.name.text === "finally")
    ) {
      return true;
    }
    prev = cur;
    cur = cur.parent;
  }
  return false;
}

/**
 * Collects top-level same-file functions that are provably pure (no async/await,
 * no `.then`, no I/O, no mutation of non-local state, no impure globals, and only
 * pure built-in or pure helper calls).
 */
function collectPureSameFileFunctions(sf) {
  const mutableModuleVars = new Set();
  const candidates = new Map(); // name -> FunctionLike

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      candidates.set(stmt.name.text, stmt);
    } else if (ts.isVariableStatement(stmt)) {
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const decl of stmt.declarationList.declarations) {
        if (!isConst) {
          collectBindingNames(decl.name, mutableModuleVars);
        } else if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) &&
          decl.initializer.body
        ) {
          candidates.set(decl.name.text, decl.initializer);
        }
      }
    }
  }

  if (candidates.size === 0) return new Set();

  function isFnPure(fnNode, knownPureNames) {
    if (fnNode.asteriskToken) return false;
    if (fnNode.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return false;
    if (fnNode.type && ts.isTypePredicateNode(fnNode.type)) return false;

    const locals = new Set();
    collectParamNames(fnNode, locals);

    function collectLocalDecls(n) {
      if (!n) return;
      if (n !== fnNode && ts.isFunctionLike(n)) {
        collectParamNames(n, locals);
      }
      if (ts.isVariableDeclaration(n)) {
        collectBindingNames(n.name, locals);
      }
      ts.forEachChild(n, collectLocalDecls);
    }
    collectLocalDecls(fnNode.body);

    let pure = true;

    function walk(n) {
      if (!pure || !n) return;
      if (ts.isTypeNode(n)) return;

      if (
        ts.isAwaitExpression(n) ||
        ts.isYieldExpression(n) ||
        ts.isThrowStatement(n) ||
        n.kind === ts.SyntaxKind.ThisKeyword ||
        ts.isDeleteExpression(n)
      ) {
        pure = false;
        return;
      }

      // A function that returns a fresh closure, array, Set/Map, or mutable state-bag object (>= 4 props
      // or containing nested mutable object/array literals) is a factory — hoisting it out of a loop would
      // share mutable state across iterations.
      const isFactoryExpr = (expr) => {
        let ret = expr;
        while (ts.isParenthesizedExpression(ret) || ts.isAsExpression(ret)) ret = ret.expression;
        return (
          (ts.isObjectLiteralExpression(ret) &&
            (ret.properties.length >= 4 ||
              ret.properties.some(
                (p) =>
                  ts.isSpreadAssignment(p) ||
                  (ts.isPropertyAssignment(p) &&
                    (ts.isObjectLiteralExpression(p.initializer) ||
                      ts.isArrayLiteralExpression(p.initializer))),
              ))) ||
          ts.isArrayLiteralExpression(ret) ||
          ts.isArrowFunction(ret) ||
          ts.isFunctionExpression(ret) ||
          (ts.isNewExpression(ret) &&
            ts.isIdentifier(ret.expression) &&
            /^(?:Set|Map|WeakMap|WeakSet|Array)$/.test(ret.expression.text))
        );
      };
      // Skip trivial 1-expression pure arithmetic helpers (`function twips(px) { return Math.round(px * TWIPS_PER_PX); }`)
      // that V8 TurboFan inlines and constant-folds automatically.
      if (
        ts.isBlock(fnNode.body) &&
        fnNode.body.statements.length === 1 &&
        ts.isReturnStatement(fnNode.body.statements[0]) &&
        fnNode.body.statements[0].expression &&
        /^(?:Math\.(?:round|floor|ceil|trunc|abs)\s*\([^)]+\)|[\w$.\s+\-*/()%]+)$/.test(
          fnNode.body.statements[0].expression.getText(sf).trim(),
        )
      ) {
        pure = false;
        return;
      }

      if (
        (ts.isReturnStatement(n) && n.expression && isFactoryExpr(n.expression)) ||
        (n === fnNode.body && !ts.isBlock(n) && isFactoryExpr(n)) ||
        (ts.isNewExpression(n) &&
          ts.isIdentifier(n.expression) &&
          /^(?:Array|Set|Map|WeakMap|WeakSet)$/.test(n.expression.text))
      ) {
        pure = false;
        return;
      }

      if (ts.isIdentifier(n) && isIdentifierValueRef(n)) {
        if (IMPURE_GLOBALS.has(n.text) || mutableModuleVars.has(n.text)) {
          // Allow Math.max etc. (Math is not in IMPURE_GLOBALS)
          if (!locals.has(n.text)) {
            pure = false;
            return;
          }
        }
      }

      if (ts.isBinaryExpression(n) && isAssignmentOp(n.operatorToken.kind)) {
        const root = getRootIdentifier(n.left);
        if (!root || !locals.has(root)) {
          pure = false;
          return;
        }
        // Mutating a property of a parameter object mutates caller state
        if (
          (ts.isPropertyAccessExpression(n.left) || ts.isElementAccessExpression(n.left)) &&
          fnNode.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === root)
        ) {
          pure = false;
          return;
        }
      }

      if (
        (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
        (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)
      ) {
        const root = getRootIdentifier(n.operand);
        if (!root || !locals.has(root)) {
          pure = false;
          return;
        }
        // Mutating a property of a parameter object (e.g. `ctx.varCounter++`) mutates caller state
        if (
          (ts.isPropertyAccessExpression(n.operand) || ts.isElementAccessExpression(n.operand)) &&
          fnNode.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === root)
        ) {
          pure = false;
          return;
        }
      }

      if (ts.isNewExpression(n)) {
        const ctorText = n.expression.getText(sf);
        if (!PURE_CTORS.has(ctorText) && !ctorText.startsWith("Intl.")) {
          pure = false;
          return;
        }
      }

      if (ts.isCallExpression(n)) {
        const info = getCalleeInfo(n, sf);
        if (!info || isStatefulCall(n, sf)) {
          pure = false;
          return;
        }
        if (info.method === "then" || info.method === "catch" || info.method === "finally") {
          pure = false;
          return;
        }
        if (info.receiver) {
          if (info.receiverRoot === "Math" && PURE_MATH_METHODS.has(info.method)) {
            // pure Math.*
          } else if (PURE_INTERNAL_BUILTINS.has(info.full)) {
            // pure builtin static method
          } else if (PURE_VALUE_METHODS.has(info.method)) {
            // pure value method
          } else if (MUTATING_METHODS.has(info.method)) {
            // Allow mutating only freshly-created local collections (not parameters or outer vars)
            const isParam = fnNode.parameters.some(
              (p) => ts.isIdentifier(p.name) && p.name.text === info.receiverRoot,
            );
            if (!info.receiverRoot || !locals.has(info.receiverRoot) || isParam) {
              pure = false;
              return;
            }
          } else {
            pure = false;
            return;
          }
        } else {
          if (!PURE_INTERNAL_BUILTINS.has(info.method) && !knownPureNames.has(info.method)) {
            pure = false;
            return;
          }
        }
      }

      ts.forEachChild(n, walk);
    }

    walk(fnNode.body);
    return pure;
  }

  const pureNames = new Set();
  for (let pass = 0; pass < 3; pass++) {
    let added = false;
    for (const [name, fnNode] of candidates) {
      if (pureNames.has(name)) continue;
      if (isFnPure(fnNode, pureNames)) {
        pureNames.add(name);
        added = true;
      }
    }
    if (!added) break;
  }

  return pureNames;
}

function checkBuiltinNewExpr(newExpr, variantVars, sf, relFile, findings, reportedNodes) {
  if (reportedNodes.has(newExpr.pos)) return;
  const expr = newExpr.expression;
  let builtinName = null;
  let isIntl = false;
  let isRegExp = false;

  if (ts.isIdentifier(expr) && LOOP_BUILTIN_DIRECT.has(expr.text)) {
    builtinName = expr.text;
    isRegExp = expr.text === "RegExp";
  } else if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "Intl" &&
    LOOP_BUILTIN_INTL.has(expr.name.text)
  ) {
    builtinName = `Intl.${expr.name.text}`;
    isIntl = true;
  }

  if (!builtinName) return;

  // Skip lazy singleton initialization (`if (!re) { re = new RegExp(...); }` or `(enc ??= new TextEncoder())`)
  if (
    newExpr.parent &&
    ts.isBinaryExpression(newExpr.parent) &&
    (newExpr.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
      newExpr.parent.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken)
  ) {
    return;
  }
  if (
    newExpr.parent &&
    ts.isBinaryExpression(newExpr.parent) &&
    newExpr.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isIdentifier(newExpr.parent.left)
  ) {
    const targetVar = newExpr.parent.left.text;
    let cur = newExpr.parent.parent;
    while (cur && !ts.isFunctionLike(cur)) {
      if (builtinName === "TextDecoder" && ts.isCatchClause(cur)) {
        return;
      }
      if (
        ts.isIfStatement(cur) &&
        new RegExp(`!\\s*${targetVar}\\b|\\b${targetVar}\\s*===?\\s*(?:undefined|null)`).test(
          cur.expression.getText(sf),
        )
      ) {
        return;
      }
      cur = cur.parent;
    }
  }

  // Skip stateful streaming `new TextDecoder()` instances decoded with `{ stream: true }`,
  // which buffer incomplete multi-byte UTF-8 sequences per stream/connection and cannot be hoisted.
  if (
    builtinName === "TextDecoder" &&
    newExpr.parent &&
    ts.isVariableDeclaration(newExpr.parent) &&
    ts.isIdentifier(newExpr.parent.name)
  ) {
    const decVar = newExpr.parent.name.text;
    let blk = newExpr.parent.parent;
    while (blk && !ts.isBlock(blk) && !ts.isSourceFile(blk)) blk = blk.parent;
    if (
      blk &&
      new RegExp(
        `\\b${decVar.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.decode\\s*\\([^)]*\\bstream\\s*:\\s*true\\b`,
      ).test(blk.getText(sf))
    ) {
      return;
    }
  }

  // All constructor arguments must be loop-invariant
  const args = newExpr.arguments ?? [];
  for (const arg of args) {
    if (!isExpressionInvariant(arg, variantVars, sf)) return;
  }

  reportedNodes.add(newExpr.pos);
  const severity = isIntl || isRegExp ? "high" : "medium";
  const score = isIntl ? 90 : isRegExp ? 86 : 80;

  findings.push({
    rule: "loop-builtin-alloc",
    severity,
    score,
    file: relFile,
    line: getLine(sf, newExpr),
    fn: getEnclosingFnName(newExpr, sf),
    message: `\`new ${builtinName}(...)\` is constructed inside a loop with loop-invariant arguments; hoist outside the loop or to module scope`,
  });
}

function isUnusedExpressionResult(expr) {
  let cur = expr;
  while (
    cur.parent &&
    (ts.isParenthesizedExpression(cur.parent) ||
      ts.isAsExpression(cur.parent) ||
      ts.isNonNullExpression(cur.parent) ||
      ts.isSatisfiesExpression(cur.parent))
  ) {
    cur = cur.parent;
  }
  return Boolean(cur.parent && ts.isExpressionStatement(cur.parent));
}

function statementContainsContinueGuard(stmt) {
  if (!stmt) return false;
  if (ts.isContinueStatement(stmt)) return true;
  if (ts.isBlock(stmt) && stmt.statements.length > 0) {
    return ts.isContinueStatement(stmt.statements[stmt.statements.length - 1]);
  }
  return false;
}

function isConditionallyGuardedInLoop(node, loopNode) {
  let prev = node;
  let cur = node.parent;
  while (cur && cur !== loopNode) {
    if (ts.isIfStatement(cur) && (cur.thenStatement === prev || cur.elseStatement === prev)) {
      return true;
    }
    if (ts.isBlock(cur)) {
      const idx = cur.statements.indexOf(prev);
      if (idx > 0) {
        for (let i = 0; i < idx; i++) {
          const prior = cur.statements[i];
          if (
            ts.isIfStatement(prior) &&
            (statementContainsContinueGuard(prior.thenStatement) ||
              statementContainsContinueGuard(prior.elseStatement))
          ) {
            return true;
          }
        }
      }
    }
    if (ts.isConditionalExpression(cur) && (cur.whenTrue === prev || cur.whenFalse === prev)) {
      return true;
    }
    if (ts.isSwitchStatement(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      return true;
    }
    if (ts.isCatchClause(cur)) {
      return true;
    }
    if (
      ts.isBinaryExpression(cur) &&
      cur.right === prev &&
      (cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        cur.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        cur.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return true;
    }
    prev = cur;
    cur = cur.parent;
  }
  return false;
}

function isResultEscaping(expr) {
  let cur = expr;
  while (
    cur.parent &&
    (ts.isParenthesizedExpression(cur.parent) ||
      ts.isAsExpression(cur.parent) ||
      ts.isNonNullExpression(cur.parent) ||
      ts.isSatisfiesExpression(cur.parent))
  ) {
    cur = cur.parent;
  }
  const p = cur.parent;
  if (!p) return false;
  if (
    ts.isPropertyAssignment(p) ||
    ts.isArrayLiteralExpression(p) ||
    ts.isSpreadElement(p) ||
    ts.isReturnStatement(p)
  ) {
    return true;
  }
  if (ts.isCallExpression(p) && p.arguments.includes(cur)) {
    return true;
  }
  if (
    ts.isBinaryExpression(p) &&
    p.right === cur &&
    isAssignmentOp(p.operatorToken.kind) &&
    (ts.isPropertyAccessExpression(p.left) || ts.isElementAccessExpression(p.left))
  ) {
    return true;
  }
  return false;
}

function checkInvariantCallExpr(
  callExpr,
  loopNode,
  variantVars,
  pureSameFileFns,
  sf,
  relFile,
  findings,
  reportedNodes,
) {
  if (reportedNodes.has(callExpr.pos)) return;
  if (
    callExpr.expression.kind === ts.SyntaxKind.ImportKeyword ||
    callExpr.expression.kind === ts.SyntaxKind.SuperKeyword
  ) {
    return;
  }

  // Never hoist awaited calls or anything inside an await / Promise (.then/.catch) chain
  if (isInsideAwaitOrPromiseChain(callExpr, loopNode)) return;
  // Never hoist calls whose return value is unused (side-effect / throw) or conditionally guarded
  if (isUnusedExpressionResult(callExpr)) return;
  if (isConditionallyGuardedInLoop(callExpr, loopNode)) return;

  const info = getCalleeInfo(callExpr, sf);
  if (!info) return;
  if (isStatefulCall(callExpr, sf)) return;

  // Never hoist calls that allocate a fresh mutable object/array when the result escapes
  // (hoisting would share a single mutable container across all iterations).
  if (
    (MUTABLE_ALLOC_BUILTINS.has(info.full) || info.full === "Array.from") &&
    isResultEscaping(callExpr)
  ) {
    return;
  }
  // Never hoist `Array.from(...)` when assigned to a local variable that is pushed or element-mutated in the loop
  if (
    info.full === "Array.from" &&
    callExpr.parent &&
    ts.isVariableDeclaration(callExpr.parent) &&
    ts.isIdentifier(callExpr.parent.name)
  ) {
    const arrVar = callExpr.parent.name.text;
    const escArr = arrVar.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const lpTxt = loopNode.getText(sf);
    if (
      new RegExp(
        `\\b${escArr}\\s*\\[[^\\]]+\\]\\s*=|\\.(?:push|set|add)\\s*\\(\\s*${escArr}\\b`,
      ).test(lpTxt)
    ) {
      return;
    }
  }
  // Never hoist a same-file helper call whose object argument (e.g. `done(s)` or `along(furthest.topLeft, ...)`)
  // may be mutated in place by another call in the same loop (`checkPosition(s, ...)`, `moveSubgraph(...)`).
  if (callExpr.arguments.length >= 1 && !info.full.includes(".")) {
    const lpTxt = loopNode.getText(sf);
    const hasMutatingHelperInLoop =
      /\b(?:move|update|mutate|modify|check|search|apply|step|advance|insert|remove|delete|swap|merge)[A-Z]\w*\s*\(/.test(
        lpTxt,
      );
    for (const arg of callExpr.arguments) {
      const root = getRootIdentifier(arg);
      if (!root) continue;
      const escRoot = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const passedToOtherCallInLoop = new RegExp(
        `\\b(?!${info.method.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b)[A-Za-z_$][\\w$.]*\\s*\\([^)]*\\b${escRoot}\\b`,
      ).test(lpTxt);
      if (
        passedToOtherCallInLoop ||
        (ts.isPropertyAccessExpression(arg) && hasMutatingHelperInLoop)
      ) {
        return;
      }
    }
  }

  // Never hoist a call whose identifier argument is a mutable outer/closure variable
  // (`let code = ...;`) that is reassigned elsewhere in the file while the loop calls another
  // function (e.g., `while (digit(next())) { consume(); repr += stringFromCode(code); }` where
  // `consume()` mutates closure variable `code`).
  if (callExpr.arguments.length >= 1) {
    let hasOtherCallInLoop = false;
    const scanOtherCalls = (n) => {
      if (hasOtherCallInLoop || !n) return;
      if (n !== loopNode && ts.isFunctionLike(n)) return;
      if (ts.isCallExpression(n) && n !== callExpr) {
        hasOtherCallInLoop = true;
        return;
      }
      ts.forEachChild(n, scanOtherCalls);
    };
    scanOtherCalls(loopNode);
    if (hasOtherCallInLoop) {
      const fileText = sf.getFullText();
      for (const arg of callExpr.arguments) {
        const root = getRootIdentifier(arg);
        if (!root) continue;
        const escRoot = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (
          new RegExp(`\\b(?:let|var)\\s+${escRoot}\\b`).test(fileText) &&
          new RegExp(`\\b${escRoot}\\s*(?:=(?!=)|\\+\\+|--)`).test(fileText)
        ) {
          return;
        }
      }
    }
  }

  // Never hoist Object.keys/values/entries when the loop contains an `await` suspension point
  // AND accesses/indexes into the same object (e.g. `const r = _def.lazy[key]; await r.load()`
  // mutating `_def.lazy` between iterations).
  if (
    (info.full === "Object.keys" ||
      info.full === "Object.values" ||
      info.full === "Object.entries") &&
    callExpr.arguments.length >= 1
  ) {
    const argText = callExpr.arguments[0].getText(sf);
    const argRoot = getRootIdentifier(callExpr.arguments[0]);
    const loopText = loopNode.getText(sf);
    let hasAwaitInLoop = false;
    const scanAwait = (n) => {
      if (hasAwaitInLoop || !n) return;
      if (n !== loopNode && ts.isFunctionLike(n)) return;
      if (ts.isAwaitExpression(n)) {
        hasAwaitInLoop = true;
        return;
      }
      ts.forEachChild(n, scanAwait);
    };
    scanAwait(loopNode);
    if (
      hasAwaitInLoop &&
      (loopText.includes(`${argText}[`) ||
        /\.current\b/.test(argText) ||
        (argRoot && new RegExp(`\\bawait\\s+[^;\\n]*\\b${argRoot}\\b`).test(loopText)))
    ) {
      return;
    }
  }

  // Never hoist copy/clone helpers or zero-arg fresh mutable-object factories (`emptyTotals()`, `create_role()`, `getInitialState()`),
  // nor calls assigned via `??=` or passed as the mutable target (arg 0) of `Object.assign(call(), ...)`.
  if (
    /^(?:copy|clone|duplicate|shallowCopy|deepCopy|shallowClone|deepClone|empty|initial|default|getInitial|createEmpty|blank|fresh)/i.test(
      info.method,
    ) ||
    (callExpr.arguments.length === 0 && /^(?:create_?|make_?|build_?)/i.test(info.method))
  ) {
    return;
  }
  if (
    callExpr.parent &&
    ts.isBinaryExpression(callExpr.parent) &&
    callExpr.parent.right === callExpr &&
    (callExpr.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
      callExpr.parent.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken)
  ) {
    return;
  }
  if (
    callExpr.parent &&
    ts.isCallExpression(callExpr.parent) &&
    callExpr.parent.arguments[0] === callExpr &&
    callExpr.parent.expression.getText(sf) === "Object.assign"
  ) {
    return;
  }

  const isKnownPureBuiltin = KNOWN_PURE_HOISTABLE_BUILTINS.has(info.full);
  const isPureSameFileFn =
    !info.receiver &&
    pureSameFileFns.has(info.method) &&
    !isShadowedAt(callExpr.expression, info.method, sf);

  if (!isKnownPureBuiltin && !isPureSameFileFn) return;

  // Check receiver invariance
  if (info.receiver && !isExpressionInvariant(info.receiver, variantVars, sf)) return;

  // Check all arguments invariance
  let argUsesThisProp = false;
  for (const arg of callExpr.arguments) {
    if (!isExpressionInvariant(arg, variantVars, sf)) return;
    if (arg.kind === ts.SyntaxKind.ThisKeyword || /\bthis\.[A-Za-z_$]/.test(arg.getText(sf))) {
      argUsesThisProp = true;
    }
  }

  // Skip same-file state predicates (`is_destroyed(owner)`, `hasError(ctx)`), zero-arg
  // stateful getters (`cur()`), or calls passing `this.<prop>` when the loop invokes other
  // functions/methods that could mutate `this.*` or shared state between iterations.
  if (
    isPureSameFileFn &&
    (callExpr.arguments.length === 0 ||
      argUsesThisProp ||
      /^(?:is_|has_|can_|should_|is[A-Z]|has[A-Z])/.test(info.method))
  ) {
    let hasOtherCallInLoop = false;
    const checkOtherCalls = (n) => {
      if (hasOtherCallInLoop || !n) return;
      if (n !== loopNode && ts.isFunctionLike(n)) return;
      if (ts.isCallExpression(n) && n !== callExpr) {
        hasOtherCallInLoop = true;
        return;
      }
      ts.forEachChild(n, checkOtherCalls);
    };
    checkOtherCalls(loopNode);
    if (hasOtherCallInLoop) return;
  }

  // Skip calls inside a throwing/error-formatting call (`throw new Error(...)`, `invalid(\`...\`)`, `fail(...)`)
  // or inside a block ending with an unconditional `return;` (executes at most once per loop).
  {
    let errAnc = callExpr.parent;
    while (errAnc && errAnc !== loopNode && !ts.isSourceFile(errAnc)) {
      if (ts.isThrowStatement(errAnc)) return;
      if (
        ts.isBlock(errAnc) &&
        errAnc.parent &&
        ts.isTryStatement(errAnc.parent) &&
        errAnc.statements.length > 0 &&
        ts.isReturnStatement(errAnc.statements[errAnc.statements.length - 1])
      ) {
        return;
      }
      if (
        ts.isCallExpression(errAnc) &&
        /(?:^|\.)(?:invalid|fail|error|throwError|reportError|formatError|assert|invariant)$/i.test(
          errAnc.expression.getText(sf),
        )
      ) {
        return;
      }
      errAnc = errAnc.parent;
    }
  }

  reportedNodes.add(callExpr.pos);
  const fnName = getEnclosingFnName(callExpr, sf);

  findings.push({
    rule: "loop-invariant-call",
    severity: "medium",
    score: 84,
    file: relFile,
    line: getLine(sf, callExpr),
    fn: fnName,
    message: `Loop-invariant call \`${info.full}(...)\` does not depend on loop state; hoist before the loop`,
  });
}

function inspectLoop(loopNode, pureSameFileFns, sf, relFile, findings, reportedNodes) {
  // Skip `for..of` loops over tiny constant array literals (<= 4 elements)
  if (ts.isForOfStatement(loopNode)) {
    let iter = loopNode.expression;
    while (
      ts.isParenthesizedExpression(iter) ||
      ts.isAsExpression(iter) ||
      ts.isSatisfiesExpression(iter)
    ) {
      iter = iter.expression;
    }
    if (ts.isArrayLiteralExpression(iter) && iter.elements.length <= 4) {
      return;
    }
  }
  const baseVariantVars = collectLoopVariantVars(loopNode, {
    includeLocals: true,
    includeMutatingMethods: true,
    includeNestedCallbackParams: false,
  });

  function walkBody(n, variantVars) {
    if (n !== loopNode && ts.isFunctionLike(n)) {
      if (!isArrayIterCallback(n)) return;
      // Lexical nested callback: add its parameters and internal loop-variant vars
      const nestedVars = new Set(variantVars);
      collectParamNames(n, nestedVars);
      for (const v of collectLoopVariantVars(n, {
        includeLocals: true,
        includeMutatingMethods: true,
        includeNestedCallbackParams: false,
      })) {
        nestedVars.add(v);
      }
      walkBody(n.body, nestedVars);
      return;
    }

    if (ts.isNewExpression(n)) {
      checkBuiltinNewExpr(n, variantVars, sf, relFile, findings, reportedNodes);
    } else if (ts.isCallExpression(n)) {
      checkInvariantCallExpr(
        n,
        loopNode,
        variantVars,
        pureSameFileFns,
        sf,
        relFile,
        findings,
        reportedNodes,
      );
    }

    ts.forEachChild(n, (c) => walkBody(c, variantVars));
  }

  if (ts.isForStatement(loopNode)) {
    if (loopNode.condition) walkBody(loopNode.condition, baseVariantVars);
    walkBody(loopNode.statement, baseVariantVars);
  } else if (ts.isForOfStatement(loopNode) || ts.isForInStatement(loopNode)) {
    walkBody(loopNode.statement, baseVariantVars);
  } else if (ts.isWhileStatement(loopNode) || ts.isDoStatement(loopNode)) {
    walkBody(loopNode.statement, baseVariantVars);
  } else if (ts.isArrowFunction(loopNode) || ts.isFunctionExpression(loopNode)) {
    walkBody(loopNode.body, baseVariantVars);
  }
}

function isExportedStatement(stmt) {
  return Boolean(stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function isModuleLevelIntlCtor(init) {
  if (!init || !ts.isNewExpression(init)) return null;
  const expr = init.expression;
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "Intl" &&
    COLD_INTL_CTORS.has(expr.name.text)
  ) {
    return `Intl.${expr.name.text}`;
  }
  return null;
}

function isShadowedAt(node, varName, sf) {
  let cur = node.parent;
  while (cur && cur !== sf) {
    if (ts.isFunctionLike(cur)) {
      for (const param of cur.parameters) {
        const names = new Set();
        collectBindingNames(param.name, names);
        if (names.has(varName)) return true;
      }
    }
    if (ts.isBlock(cur)) {
      for (const stmt of cur.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (decl.pos < node.pos) {
              const names = new Set();
              collectBindingNames(decl.name, names);
              if (names.has(varName)) return true;
            }
          }
        }
      }
    }
    cur = cur.parent;
  }
  return false;
}

function isInColdContext(refNode, sf) {
  let cur = refNode.parent;
  while (cur && cur !== sf) {
    if (ts.isCatchClause(cur)) return true;
    if (ts.isThrowStatement(cur)) return true;

    if (ts.isIfStatement(cur)) {
      // Only count references inside the `then` branch of an error condition
      const inThen = refNode.pos >= cur.thenStatement.pos && refNode.end <= cur.thenStatement.end;
      if (inThen && COLD_IF_COND_RE.test(cur.expression.getText(sf))) {
        return true;
      }
    }

    if ((ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur)) && cur.name) {
      if (COLD_FN_NAME_RE.test(cur.name.getText(sf))) return true;
    } else if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      if (ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) {
        if (COLD_FN_NAME_RE.test(cur.parent.name.text)) return true;
      } else if (ts.isPropertyAssignment(cur.parent) && cur.parent.name) {
        if (COLD_FN_NAME_RE.test(cur.parent.name.getText(sf))) return true;
      }
    }

    cur = cur.parent;
  }
  return false;
}

function checkEagerColdIntl(sf, relFile, findings) {
  const candidates = [];

  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    if (isExportedStatement(stmt)) continue;

    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      const ctorName = isModuleLevelIntlCtor(decl.initializer);
      if (ctorName) {
        candidates.push({ varName: decl.name.text, ctorName, decl });
      }
    }
  }

  if (candidates.length === 0) return;

  for (const { varName, ctorName, decl } of candidates) {
    const refs = [];

    function walk(n) {
      if (
        n.pos >= decl.end &&
        ts.isIdentifier(n) &&
        n.text === varName &&
        isIdentifierValueRef(n) &&
        !isShadowedAt(n, varName, sf)
      ) {
        refs.push(n);
      }
      ts.forEachChild(n, walk);
    }

    walk(sf);

    if (refs.length > 0 && refs.every((r) => isInColdContext(r, sf))) {
      findings.push({
        rule: "eager-cold-intl-format",
        severity: "medium",
        score: 74,
        file: relFile,
        line: getLine(sf, decl),
        fn: "<module>",
        message: `Module-level \`const ${varName} = new ${ctorName}(...)\` is only referenced on cold/error paths; lazy-initialize on first use`,
      });
    }
  }
}

export function analyzeLoopHoist(options = {}) {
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
    if (
      !/(\bfor\b|\bwhile\b|\bdo\b|\.(map|forEach|filter|flatMap|some|every|reduce)\s*\(|Intl\.)/.test(
        text,
      )
    ) {
      continue;
    }

    const sf = getCachedSourceFile(file, text, getScriptKind(file));
    const relFile = path.relative(rootDir, file);
    const reportedNodes = new Set();
    const pureSameFileFns = collectPureSameFileFunctions(sf);

    function walk(node) {
      if (
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node) ||
        isArrayIterCallback(node)
      ) {
        inspectLoop(node, pureSameFileFns, sf, relFile, findings, reportedNodes);
      }
      ts.forEachChild(node, walk);
    }

    walk(sf);
    checkEagerColdIntl(sf, relFile, findings);
  }

  findings.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);

  const byRule = {};
  const bySeverity = { high: 0, medium: 0, low: 0 };
  for (const f of findings) {
    byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
    bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  }

  return {
    filesScanned: files.length,
    findings,
    summary: {
      total: findings.length,
      byRule,
      bySeverity,
    },
  };
}
