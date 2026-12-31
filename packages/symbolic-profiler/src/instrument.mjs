import path from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { createRequire } from "node:module";
import ts from "typescript";
import { collectFunctionDefUse, extractSymbolicExpr } from "./constraint-solver.mjs";
import { isFlowSource, stripFlowToTypeScript } from "./flow-strip.mjs";
import { IO_PROMISE_META } from "./io-boundary.mjs";

const defaultRequire = createRequire(import.meta.url);

function normalizeTranspileFilename(filename) {
  if (typeof filename !== "string") return "target.ts";
  if (filename.endsWith(".mjs")) return `${filename.slice(0, -4)}.js`;
  if (filename.endsWith(".mts")) return `${filename.slice(0, -4)}.ts`;
  return filename;
}

function hasAsyncModifier(node) {
  return Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
}

function stripAsyncModifier(modifiers) {
  if (!modifiers) return undefined;
  const filtered = modifiers.filter((m) => m.kind !== ts.SyntaxKind.AsyncKeyword);
  return filtered.length > 0 ? filtered : undefined;
}

function detectParallelCombinator(expr) {
  if (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    ts.isIdentifier(expr.expression.expression) &&
    expr.expression.expression.text === "Promise"
  ) {
    const name = expr.expression.name.text;
    if (name === "all" || name === "allSettled" || name === "race" || name === "any") {
      return name;
    }
  }
  return null;
}

/**
 * Instrument a JS/TS source file so every branch (including decomposed && / ||),
 * loop iteration, await suspension point, and function/method entry/exit emits
 * trace records to a global `__SYM__` collector without altering program semantics.
 */
export function instrumentSource(sourceText, filename = "target.ts", options = {}) {
  const { transpile = true, idState = null } = options;
  const cleanSource =
    typeof sourceText === "string" && sourceText.startsWith("#!")
      ? sourceText.replace(/^#![^\r\n]*/, "")
      : sourceText;
  const flowFile = isFlowSource(cleanSource, filename);
  const normalizedSource = flowFile ? stripFlowToTypeScript(cleanSource, filename) : cleanSource;
  const sf = ts.createSourceFile(
    filename,
    normalizedSource,
    ts.ScriptTarget.ES2022,
    true,
    filename.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : filename.endsWith(".ts") || filename.endsWith(".mts") || filename.endsWith(".cts")
        ? ts.ScriptKind.TS
        : filename.endsWith(".jsx")
          ? flowFile
            ? ts.ScriptKind.TSX
            : ts.ScriptKind.JSX
          : flowFile
            ? ts.ScriptKind.TS
            : ts.ScriptKind.JS,
  );

  const ids = idState ?? { nextBranchId: 1, nextLoopId: 1, nextAwaitId: 1 };
  const branchMeta = new Map();
  const awaitMeta = new Map();
  const fnMeta = new Map();
  const bodyRegexes = [];
  const seenBodyRegex = new Set();

  const fnStack = [];
  const defUseStack = [new Map()];

  function currentDefUse() {
    return defUseStack[defUseStack.length - 1];
  }

  function resolveExprPath(expr) {
    if (!expr) return null;
    if (expr.kind === "var") return expr.name;
    if (expr.kind === "prop") {
      const base = resolveExprPath(expr.target);
      return base ? `${base}.${expr.prop}` : null;
    }
    if (expr.kind === "methodCall" && expr.target) {
      return resolveExprPath(expr.target);
    }
    return null;
  }

  function describeCond(node) {
    const text = node.getText(sf).trim();
    const fnName = fnStack[fnStack.length - 1] ?? null;
    const expr = extractSymbolicExpr(node, sf, currentDefUse());
    const meta = { text, kind: "truthy", literals: [], methods: [], props: [], fnName, expr };

    function scan(n) {
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
        meta.literals.push(n.text);
      } else if (ts.isNumericLiteral(n)) {
        meta.literals.push(Number(n.text));
      } else if (ts.isRegularExpressionLiteral(n)) {
        meta.literals.push({ regex: n.text });
      } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        meta.methods.push(n.expression.name.text);
      } else if (ts.isPropertyAccessExpression(n)) {
        meta.props.push(n.name.text);
      }
      if (ts.isBinaryExpression(n)) {
        const op = n.operatorToken.kind;
        if (
          op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          op === ts.SyntaxKind.EqualsEqualsToken
        ) {
          meta.kind = "eq";
        } else if (
          op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsToken
        ) {
          meta.kind = "neq";
        } else if (op === ts.SyntaxKind.LessThanToken || op === ts.SyntaxKind.LessThanEqualsToken) {
          meta.kind = "lt";
        } else if (
          op === ts.SyntaxKind.GreaterThanToken ||
          op === ts.SyntaxKind.GreaterThanEqualsToken
        ) {
          meta.kind = "gt";
        }
      }
      ts.forEachChild(n, scan);
    }
    scan(node);
    return meta;
  }

  const f = ts.factory;
  function makeBranchCall(condExpr, meta) {
    const id = ids.nextBranchId++;
    branchMeta.set(id, meta);
    return f.createCallExpression(
      f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), "branch"),
      undefined,
      [f.createNumericLiteral(id), condExpr],
    );
  }

  function makeLoopStmt(id) {
    return f.createExpressionStatement(
      f.createCallExpression(
        f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), "loop"),
        undefined,
        [f.createNumericLiteral(id)],
      ),
    );
  }

  function wrapFnBody(fnName, body, info = {}) {
    const isAsync = Boolean(info.isAsync);
    const isGenerator = Boolean(info.isGenerator);
    if (!fnMeta.has(fnName)) {
      fnMeta.set(fnName, {
        name: fnName,
        isCallback: fnName.startsWith("cb:") || fnName === "<anon>",
        isAsync,
        enclosingFn: info.enclosingFn ?? null,
      });
    }

    const tryBlock = ts.isBlock(body) ? body : f.createBlock([f.createReturnStatement(body)], true);

    // Async non-generator functions: wrap in an inner async IIFE so __SYM__.trackPromise
    // binds the returned Promise to this invocation's exact logical clock frame.
    if (isAsync && !isGenerator) {
      const frameId = f.createUniqueName("__symFrame");
      const enterDecl = f.createVariableStatement(
        undefined,
        f.createVariableDeclarationList(
          [
            f.createVariableDeclaration(
              frameId,
              undefined,
              undefined,
              f.createCallExpression(
                f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), "enterAsync"),
                undefined,
                [f.createStringLiteral(fnName)],
              ),
            ),
          ],
          ts.NodeFlags.Const,
        ),
      );
      const exitStmt = f.createExpressionStatement(
        f.createCallExpression(
          f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), "exitAsync"),
          undefined,
          [frameId],
        ),
      );
      const innerAsyncArrow = f.createArrowFunction(
        [f.createModifier(ts.SyntaxKind.AsyncKeyword)],
        undefined,
        [],
        undefined,
        f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
        f.createBlock(
          [f.createTryStatement(tryBlock, undefined, f.createBlock([exitStmt], true))],
          true,
        ),
      );
      const iifeCall = f.createCallExpression(
        f.createParenthesizedExpression(innerAsyncArrow),
        undefined,
        [],
      );
      const returnTracked = f.createReturnStatement(
        f.createCallExpression(
          f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), "trackPromise"),
          undefined,
          [frameId, iifeCall],
        ),
      );
      return f.createBlock([enterDecl, returnTracked], true);
    }

    const enterStmt = f.createExpressionStatement(
      f.createCallExpression(
        f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), "enter"),
        undefined,
        [f.createStringLiteral(fnName)],
      ),
    );
    const exitStmt = f.createExpressionStatement(
      f.createCallExpression(
        f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), "exit"),
        undefined,
        [f.createStringLiteral(fnName)],
      ),
    );
    return f.createBlock(
      [enterStmt, f.createTryStatement(tryBlock, undefined, f.createBlock([exitStmt], true))],
      true,
    );
  }

  const transformer = (context) => {
    function visit(node) {
      // Collect body-level regex operations (replace, replaceAll, match, matchAll, split, search)
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        if (
          (method === "replace" ||
            method === "replaceAll" ||
            method === "match" ||
            method === "matchAll" ||
            method === "split" ||
            method === "search") &&
          node.arguments.length > 0 &&
          ts.isRegularExpressionLiteral(node.arguments[0])
        ) {
          const regex = node.arguments[0].text;
          const fnName = fnStack[fnStack.length - 1] ?? null;
          const key = `${fnName ?? ""}::${regex}`;
          if (!seenBodyRegex.has(key)) {
            seenBodyRegex.add(key);
            const targetExpr = extractSymbolicExpr(node.expression.expression, sf, currentDefUse());
            bodyRegexes.push({
              regex,
              method,
              fnName,
              targetPath: resolveExprPath(targetExpr),
            });
          }
        }
      }

      if (ts.isAwaitExpression(node)) {
        const visitedExpr = ts.visitNode(node.expression, visit);
        // Top-level `await` is invalid inside CJS-transpiled modules; strip the `await` keyword
        // while keeping the expression evaluation so the module still loads cleanly.
        if (fnStack.length === 0) {
          return visitedExpr;
        }
        const id = ids.nextAwaitId++;
        const fnName = fnStack[fnStack.length - 1] ?? "<top>";
        const combinatorName = detectParallelCombinator(node.expression);
        awaitMeta.set(id, {
          id,
          fnName,
          text: node.expression.getText(sf).trim().slice(0, 120),
          isParallelCombinator: combinatorName !== null,
          combinatorName,
        });
        const awaitEnterCall = f.createCallExpression(
          f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), "awaitEnter"),
          undefined,
          [f.createNumericLiteral(id), f.createStringLiteral(fnName), visitedExpr],
        );
        const awaited = f.createAwaitExpression(awaitEnterCall);
        return f.createCallExpression(
          f.createPropertyAccessExpression(f.createIdentifier("__SYM__"), "awaitExit"),
          undefined,
          [f.createNumericLiteral(id), f.createStringLiteral(fnName), awaited],
        );
      }

      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
      ) {
        const leftMeta = describeCond(node.left);
        const rightMeta = describeCond(node.right);
        const left = ts.visitNode(node.left, visit);
        const right = ts.visitNode(node.right, visit);
        return f.updateBinaryExpression(
          node,
          makeBranchCall(left, leftMeta),
          node.operatorToken,
          makeBranchCall(right, rightMeta),
        );
      }
      if (ts.isIfStatement(node)) {
        const meta = describeCond(node.expression);
        const expr = ts.visitNode(node.expression, visit);
        const thenStmt = ts.visitNode(node.thenStatement, visit);
        const elseStmt = node.elseStatement ? ts.visitNode(node.elseStatement, visit) : undefined;
        return f.updateIfStatement(node, makeBranchCall(expr, meta), thenStmt, elseStmt);
      }
      if (ts.isConditionalExpression(node)) {
        const meta = describeCond(node.condition);
        return f.updateConditionalExpression(
          node,
          makeBranchCall(ts.visitNode(node.condition, visit), meta),
          node.questionToken,
          ts.visitNode(node.whenTrue, visit),
          node.colonToken,
          ts.visitNode(node.whenFalse, visit),
        );
      }
      if (ts.isWhileStatement(node)) {
        const lid = ids.nextLoopId++;
        const meta = describeCond(node.expression);
        const expr = makeBranchCall(ts.visitNode(node.expression, visit), meta);
        const body = ts.visitNode(node.statement, visit);
        const stmts = ts.isBlock(body)
          ? [makeLoopStmt(lid), ...body.statements]
          : [makeLoopStmt(lid), body];
        return f.updateWhileStatement(node, expr, f.createBlock(stmts, true));
      }
      if (ts.isDoStatement(node)) {
        const lid = ids.nextLoopId++;
        const meta = describeCond(node.expression);
        const expr = makeBranchCall(ts.visitNode(node.expression, visit), meta);
        const body = ts.visitNode(node.statement, visit);
        const stmts = ts.isBlock(body)
          ? [makeLoopStmt(lid), ...body.statements]
          : [makeLoopStmt(lid), body];
        return f.updateDoStatement(node, f.createBlock(stmts, true), expr);
      }
      if (ts.isForStatement(node)) {
        const lid = ids.nextLoopId++;
        const init = node.initializer ? ts.visitNode(node.initializer, visit) : undefined;
        const cond = node.condition ? ts.visitNode(node.condition, visit) : undefined;
        const inc = node.incrementor ? ts.visitNode(node.incrementor, visit) : undefined;
        const body = ts.visitNode(node.statement, visit);
        const stmts = ts.isBlock(body)
          ? [makeLoopStmt(lid), ...body.statements]
          : [makeLoopStmt(lid), body];
        return f.updateForStatement(node, init, cond, inc, f.createBlock(stmts, true));
      }
      if (ts.isForOfStatement(node)) {
        const lid = ids.nextLoopId++;
        const body = ts.visitNode(node.statement, visit);
        const stmts = ts.isBlock(body)
          ? [makeLoopStmt(lid), ...body.statements]
          : [makeLoopStmt(lid), body];
        return f.updateForOfStatement(
          node,
          node.awaitModifier,
          node.initializer,
          ts.visitNode(node.expression, visit),
          f.createBlock(stmts, true),
        );
      }
      if (ts.isForInStatement(node)) {
        const lid = ids.nextLoopId++;
        const body = ts.visitNode(node.statement, visit);
        const stmts = ts.isBlock(body)
          ? [makeLoopStmt(lid), ...body.statements]
          : [makeLoopStmt(lid), body];
        return f.updateForInStatement(
          node,
          node.initializer,
          ts.visitNode(node.expression, visit),
          f.createBlock(stmts, true),
        );
      }
      if (ts.isFunctionDeclaration(node) && node.body) {
        const fnName = node.name ? node.name.text : "<anon>";
        const enclosingFn = fnStack[fnStack.length - 1] ?? null;
        const isAsync = hasAsyncModifier(node);
        const isGenerator = Boolean(node.asteriskToken);
        fnStack.push(fnName);
        defUseStack.push(collectFunctionDefUse(node, sf));
        const visitedBody = ts.visitNode(node.body, visit);
        defUseStack.pop();
        fnStack.pop();
        return f.updateFunctionDeclaration(
          node,
          isAsync && !isGenerator ? stripAsyncModifier(node.modifiers) : node.modifiers,
          node.asteriskToken,
          node.name,
          node.typeParameters,
          node.parameters,
          node.type,
          wrapFnBody(fnName, visitedBody, { enclosingFn, isAsync, isGenerator }),
        );
      }
      if (ts.isMethodDeclaration(node) && node.body) {
        const fnName = ts.isIdentifier(node.name)
          ? node.name.text
          : ts.isStringLiteral(node.name)
            ? node.name.text
            : "<method>";
        const enclosingFn = fnStack[fnStack.length - 1] ?? null;
        const isAsync = hasAsyncModifier(node);
        const isGenerator = Boolean(node.asteriskToken);
        fnStack.push(fnName);
        defUseStack.push(collectFunctionDefUse(node, sf));
        const visitedBody = ts.visitNode(node.body, visit);
        defUseStack.pop();
        fnStack.pop();
        return f.updateMethodDeclaration(
          node,
          isAsync && !isGenerator ? stripAsyncModifier(node.modifiers) : node.modifiers,
          node.asteriskToken,
          node.name,
          node.questionToken,
          node.typeParameters,
          node.parameters,
          node.type,
          wrapFnBody(fnName, visitedBody, { enclosingFn, isAsync, isGenerator }),
        );
      }
      if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && node.body) {
        let fnName = "<anon>";
        if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
          fnName = node.parent.name.text;
        } else if (
          ts.isCallExpression(node.parent) &&
          ts.isVariableDeclaration(node.parent.parent) &&
          ts.isIdentifier(node.parent.parent.name)
        ) {
          // e.g. `export const MyComp = React.memo((props) => ...)` or `forwardRef(...)`
          fnName = node.parent.parent.name.text;
        } else if (
          ts.isPropertyAssignment(node.parent) &&
          (ts.isIdentifier(node.parent.name) || ts.isStringLiteral(node.parent.name))
        ) {
          fnName = node.parent.name.text;
        } else if (
          ts.isCallExpression(node.parent) &&
          ts.isPropertyAccessExpression(node.parent.expression)
        ) {
          fnName = `cb:${node.parent.expression.name.text}`;
        } else if (ts.isFunctionExpression(node) && node.name) {
          fnName = node.name.text;
        }
        const enclosingFn = fnStack[fnStack.length - 1] ?? null;
        const isAsync = hasAsyncModifier(node);
        const isGenerator = ts.isFunctionExpression(node) ? Boolean(node.asteriskToken) : false;
        fnStack.push(fnName);
        defUseStack.push(collectFunctionDefUse(node, sf));
        const visitedBody = ts.visitNode(node.body, visit);
        defUseStack.pop();
        fnStack.pop();
        if (ts.isArrowFunction(node)) {
          return f.updateArrowFunction(
            node,
            isAsync ? stripAsyncModifier(node.modifiers) : node.modifiers,
            node.typeParameters,
            node.parameters,
            node.type,
            node.equalsGreaterThanToken,
            wrapFnBody(fnName, visitedBody, { enclosingFn, isAsync, isGenerator: false }),
          );
        }
        return f.updateFunctionExpression(
          node,
          isAsync && !isGenerator ? stripAsyncModifier(node.modifiers) : node.modifiers,
          node.asteriskToken,
          node.name,
          node.typeParameters,
          node.parameters,
          node.type,
          wrapFnBody(fnName, visitedBody, { enclosingFn, isAsync, isGenerator }),
        );
      }
      return ts.visitEachChild(node, visit, context);
    }
    return (root) => ts.visitNode(root, visit);
  };

  const transformed = ts.transform(sf, [transformer]);
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
  const printedTs = printer.printFile(transformed.transformed[0]);
  transformed.dispose();

  if (!transpile) {
    return { code: printedTs, branchMeta, awaitMeta, fnMeta, bodyRegexes };
  }

  const transpiled = ts.transpileModule(printedTs, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
    fileName: normalizeTranspileFilename(filename),
  });

  return { code: transpiled.outputText, branchMeta, awaitMeta, fnMeta, bodyRegexes };
}

const PROMISE_COMBINATOR_PATCH_CODE = `
(function() {
  if (typeof __SYM__ === "undefined" || !__SYM__.trackCombinator) return;
  for (const name of ["all", "allSettled", "race", "any"]) {
    const orig = Promise[name];
    if (typeof orig !== "function") continue;
    Promise[name] = function(iterable) {
      const items = Array.from(iterable || []);
      const result = orig.call(this, items);
      return __SYM__.trackCombinator(name, items, result);
    };
  }
})();
`;

const PROMISE_COMBINATOR_PATCH_SCRIPT = new vm.Script(PROMISE_COMBINATOR_PATCH_CODE, {
  filename: "sym-promise-patch.js",
});

const MAX_VM_SCRIPT_CACHE = 128;
const vmScriptCache = new Map();

function getCachedVmScript(code, filename) {
  const key = `${filename}\0${code}`;
  let script = vmScriptCache.get(key);
  if (script) return script;
  script = new vm.Script(code, {
    filename,
    ...(vm.constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER
      ? { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }
      : {}),
  });
  if (vmScriptCache.size >= MAX_VM_SCRIPT_CACHE) {
    const oldest = vmScriptCache.keys().next().value;
    if (oldest !== undefined) vmScriptCache.delete(oldest);
  }
  vmScriptCache.set(key, script);
  return script;
}

export function clearVmScriptCache() {
  vmScriptCache.clear();
}

const MAX_REQUIRE_CACHE = 256;
const targetRequireCache = new Map();

function getCachedTargetRequire(resolveFrom) {
  const abs = path.resolve(resolveFrom);
  const dir = path.dirname(abs);
  if (targetRequireCache.has(dir)) {
    return targetRequireCache.get(dir);
  }
  let req = null;
  try {
    req = createRequire(abs);
  } catch {
    req = null;
  }
  if (targetRequireCache.size >= MAX_REQUIRE_CACHE) {
    const oldest = targetRequireCache.keys().next().value;
    if (oldest !== undefined) targetRequireCache.delete(oldest);
  }
  targetRequireCache.set(dir, req);
  return req;
}

const SILENT_STREAM = {
  isTTY: false,
  write: () => true,
  end: () => {},
  on() {
    return SILENT_STREAM;
  },
  once() {
    return SILENT_STREAM;
  },
  off() {
    return SILENT_STREAM;
  },
};

const SILENT_CONSOLE = {
  log: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  dir: () => {},
  table: () => {},
  time: () => {},
  timeEnd: () => {},
  timeLog: () => {},
  group: () => {},
  groupCollapsed: () => {},
  groupEnd: () => {},
  assert: () => {},
  count: () => {},
  countReset: () => {},
};

const DEFAULT_IMPORT_META_ENV = Object.freeze({
  MODE: "production",
  PROD: true,
  DEV: false,
  SSR: false,
  BASE_URL: "/",
});

function fallbackDeepClone(value, seen = new WeakMap(), depth = 0) {
  if (value === null || typeof value !== "object") {
    return typeof value === "function" || typeof value === "symbol" ? undefined : value;
  }
  if (depth > 16) return undefined;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (ArrayBuffer.isView(value)) {
    try {
      return new value.constructor(
        value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
      );
    } catch {
      return value;
    }
  }
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (let i = 0; i < value.length; i++) {
      try {
        out.push(fallbackDeepClone(value[i], seen, depth + 1));
      } catch {
        out.push(undefined);
      }
    }
    return out;
  }
  if (value instanceof Map) {
    const out = new Map();
    seen.set(value, out);
    for (const [k, v] of value.entries()) {
      out.set(fallbackDeepClone(k, seen, depth + 1), fallbackDeepClone(v, seen, depth + 1));
    }
    return out;
  }
  if (value instanceof Set) {
    const out = new Set();
    seen.set(value, out);
    for (const v of value.values()) {
      out.add(fallbackDeepClone(v, seen, depth + 1));
    }
    return out;
  }
  const out = {};
  seen.set(value, out);
  let keys;
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && i < 64; i++) {
    const k = keys[i];
    try {
      const v = value[k];
      if (typeof v === "function" || typeof v === "symbol") continue;
      out[k] = fallbackDeepClone(v, seen, depth + 1);
    } catch {
      // skip throwing proxy getters
    }
  }
  return out;
}

function safeStructuredClone(value, options) {
  try {
    return options !== undefined ? structuredClone(value, options) : structuredClone(value);
  } catch {
    return fallbackDeepClone(value);
  }
}

export function createSandboxContext(
  mocks = {},
  extraGlobals = {},
  { isolatePromise = false, filename = "target.ts", resolveFrom = null, customRequire = null } = {},
) {
  return makeSandboxGlobals(mocks, extraGlobals, {
    isolatePromise,
    filename,
    resolveFrom,
    customRequire,
  });
}

const activeSandboxTimeouts = new Set();
const activeSandboxIntervals = new Set();
const activeSandboxImmediates = new Set();

export function clearSandboxTimers() {
  for (const h of activeSandboxTimeouts) clearTimeout(h);
  activeSandboxTimeouts.clear();
  for (const h of activeSandboxIntervals) clearInterval(h);
  activeSandboxIntervals.clear();
  for (const h of activeSandboxImmediates) {
    if (typeof clearImmediate === "function") clearImmediate(h);
  }
  activeSandboxImmediates.clear();
}

export function trackSandboxTimeout(fn, delay, ...args) {
  if (typeof fn !== "function") return undefined;
  const numDelay = Number(delay);
  const safeDelay = Number.isFinite(numDelay) && numDelay >= 0 ? numDelay : 0;
  let handle;
  handle = globalThis.setTimeout(() => {
    activeSandboxTimeouts.delete(handle);
    try {
      const ret = fn(...args);
      if (ret && typeof ret.catch === "function") ret.catch(() => {});
    } catch {
      // Swallow uncaught errors from sandbox timers.
    }
  }, safeDelay);
  activeSandboxTimeouts.add(handle);
  if (handle && typeof handle.unref === "function") handle.unref();
  return handle;
}

export function trackSandboxInterval(fn, delay, ...args) {
  if (typeof fn !== "function") return undefined;
  const numDelay = Number(delay);
  const safeDelay = Number.isFinite(numDelay) && numDelay >= 1 ? numDelay : 1;
  const handle = globalThis.setInterval(() => {
    try {
      const ret = fn(...args);
      if (ret && typeof ret.catch === "function") ret.catch(() => {});
    } catch {
      // Swallow uncaught errors from sandbox timers.
    }
  }, safeDelay);
  activeSandboxIntervals.add(handle);
  if (handle && typeof handle.unref === "function") handle.unref();
  return handle;
}

function makeSandboxGlobals(
  mocks = {},
  extraGlobals = {},
  { isolatePromise = false, filename = "target.ts", resolveFrom = null, customRequire = null } = {},
) {
  const exportsObj = {};
  const moduleObj = { exports: exportsObj };
  const resolvedMocks = extraGlobals.__mocks ?? mocks;
  const resolvedFilename =
    typeof filename === "string" && filename.length > 0 && !filename.includes(":")
      ? path.resolve(filename)
      : path.resolve(
          process.cwd(),
          String(filename || "target.ts").replace(/[^a-zA-Z0-9._/-]/g, "_"),
        );
  const resolvedDirname = path.dirname(resolvedFilename);
  const targetRequire = resolveFrom ? getCachedTargetRequire(resolveFrom) : null;
  const wrapSafeCallback = (fn, args) => {
    if (typeof fn !== "function") return () => {};
    return () => {
      try {
        const ret = fn(...args);
        if (ret && typeof ret.catch === "function") ret.catch(() => {});
      } catch {
        // Swallow uncaught errors from sandbox timers/microtasks so host sweeps never crash.
      }
    };
  };
  const safeSetTimeout = (fn, delay, ...args) => {
    const cappedDelay = Math.min(Math.max(0, Number(delay) || 0), 5);
    let handle;
    handle = setTimeout(() => {
      activeSandboxTimeouts.delete(handle);
      wrapSafeCallback(fn, args)();
    }, cappedDelay);
    activeSandboxTimeouts.add(handle);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  };
  const safeSetInterval = (fn, delay, ...args) => {
    const numDelay = Number(delay);
    const safeDelay = Number.isFinite(numDelay) && numDelay >= 1 ? numDelay : 1;
    const handle = setInterval(wrapSafeCallback(fn, args), safeDelay);
    activeSandboxIntervals.add(handle);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  };
  const safeSetImmediate =
    typeof setImmediate === "function"
      ? (fn, ...args) => {
          let handle;
          handle = setImmediate(() => {
            activeSandboxImmediates.delete(handle);
            wrapSafeCallback(fn, args)();
          });
          activeSandboxImmediates.add(handle);
          if (handle && typeof handle.unref === "function") handle.unref();
          return handle;
        }
      : undefined;
  const safeQueueMicrotask = (fn) => {
    if (typeof fn !== "function") return;
    queueMicrotask(wrapSafeCallback(fn, []));
  };
  const safeProcess = {
    env: { ...process.env },
    cwd: () => process.cwd(),
    platform: process.platform,
    arch: process.arch,
    version: process.version,
    versions: process.versions,
    pid: process.pid,
    exit: (code = 0) => {
      throw new Error(`SYM_PROCESS_EXIT(${code})`);
    },
    abort: () => {
      throw new Error("SYM_PROCESS_ABORT");
    },
    kill: () => false,
    chdir: () => {},
    exitCode: undefined,
    memoryUsage: () => process.memoryUsage(),
    cpuUsage: (...args) => process.cpuUsage(...args),
    uptime: () => process.uptime(),
    report: {
      excludeNetwork: true,
      getReport: () => ({}),
    },
    getuid: () => (typeof process.getuid === "function" ? process.getuid() : 1000),
    getgid: () => (typeof process.getgid === "function" ? process.getgid() : 1000),
    geteuid: () => (typeof process.geteuid === "function" ? process.geteuid() : 1000),
    argv: [],
    execArgv: [],
    nextTick: (fn, ...args) => process.nextTick(wrapSafeCallback(fn, args)),
    hrtime: process.hrtime,
    stdin: {
      isTTY: false,
      isRaw: false,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {},
      read: () => null,
      on(ev, fn) {
        if (ev === "end" || ev === "close") queueMicrotask(wrapSafeCallback(fn, []));
        return this;
      },
      once(ev, fn) {
        return this.on(ev, fn);
      },
      off() {
        return this;
      },
      removeListener() {
        return this;
      },
      async *[Symbol.asyncIterator]() {},
    },
    stdout: SILENT_STREAM,
    stderr: SILENT_STREAM,
    emitWarning: () => {},
    on() {
      return safeProcess;
    },
    once() {
      return safeProcess;
    },
    off() {
      return safeProcess;
    },
    addListener() {
      return safeProcess;
    },
    removeListener() {
      return safeProcess;
    },
    removeAllListeners() {
      return safeProcess;
    },
    listeners: () => [],
    emit: () => false,
  };
  const sandbox = {
    exports: exportsObj,
    module: moduleObj,
    __filename: resolvedFilename,
    __dirname: resolvedDirname,
    __SYM_IMPORT_META_URL__: pathToFileURL(resolvedFilename).href,
    __SYM_IMPORT_META_ENV__: DEFAULT_IMPORT_META_ENV,
    __DEV__: false,
    __OBSERVE__: false,
    __TEST__: false,
    __EXPERIMENTAL__: false,
    __PROFILE__: false,
    __UMD__: false,
    __VARIANT__: false,
    ...(typeof globalThis.Event === "function" ? { Event: globalThis.Event } : {}),
    ...(typeof globalThis.CustomEvent === "function"
      ? { CustomEvent: globalThis.CustomEvent }
      : {}),
    ...(typeof globalThis.EventTarget === "function"
      ? { EventTarget: globalThis.EventTarget }
      : {}),
    require:
      typeof customRequire === "function"
        ? customRequire
        : (spec) => {
            if (resolvedMocks && resolvedMocks[spec]) return resolvedMocks[spec];
            if (spec === "process" || spec === "node:process") return safeProcess;
            if (targetRequire) {
              try {
                return targetRequire(spec);
              } catch {
                // fall back to profiler's own require
              }
            }
            return defaultRequire(spec);
          },
    process: safeProcess,
    URL,
    URLSearchParams,
    navigator: {
      userAgent: "Mozilla/5.0",
      platform: "Linux x86_64",
      language: "en-US",
      languages: ["en-US"],
      maxTouchPoints: 0,
    },
    requestAnimationFrame: (cb) => {
      queueMicrotask(() => cb(0));
      return 1;
    },
    cancelAnimationFrame: () => {},
    window: {
      location: {
        href: "https://example.com/",
        origin: "https://example.com",
        pathname: "/",
        search: "",
        hash: "",
      },
      navigator: {
        userAgent: "Mozilla/5.0",
        platform: "Linux x86_64",
        language: "en-US",
        languages: ["en-US"],
        maxTouchPoints: 0,
      },
      indexedDB: {
        databases: async () => [],
        open: () => ({ addEventListener() {}, removeEventListener() {} }),
        deleteDatabase: () => ({ addEventListener() {}, removeEventListener() {} }),
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      requestAnimationFrame: (cb) => {
        queueMicrotask(() => cb(0));
        return 1;
      },
      cancelAnimationFrame: () => {},
      getComputedStyle: () => new Proxy({}, { get: () => "" }),
    },
    ...(() => {
      const makeMockEl = (tag = "div") => {
        const el = {
          tagName: String(tag).toUpperCase(),
          children: [],
          childNodes: [],
          textContent: "",
          innerHTML: "",
          className: "",
          style: {},
          dataset: {},
          classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
          setAttribute() {},
          getAttribute: () => null,
          removeAttribute() {},
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent: () => true,
          appendChild(child) {
            this.childNodes.push(child);
            return child;
          },
          append(...nodes) {
            for (const n of nodes) this.childNodes.push(n);
          },
          prepend(...nodes) {
            this.childNodes.unshift(...nodes);
          },
          replaceChildren(...nodes) {
            this.childNodes = [...nodes];
          },
          cloneNode() {
            return makeMockEl(tag);
          },
          removeChild(child) {
            return child;
          },
          remove() {},
          querySelector: () => makeMockEl("div"),
          querySelectorAll: () => [],
          closest: () => null,
          focus() {},
          blur() {},
          click() {},
        };
        return el;
      };
      class SandboxNode {
        static ELEMENT_NODE = 1;
        static TEXT_NODE = 3;
        static DOCUMENT_NODE = 9;
        static DOCUMENT_FRAGMENT_NODE = 11;
        nodeType = 1;
      }
      class SandboxElement extends SandboxNode {}
      class SandboxHTMLElement extends SandboxElement {
        shadowRoot = null;
        style = {};
        classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
        attachShadow() {
          const root = makeMockEl("#shadow-root");
          this.shadowRoot = root;
          return root;
        }
        addEventListener() {}
        removeEventListener() {}
        dispatchEvent() {
          return true;
        }
        setAttribute() {}
        getAttribute() {
          return null;
        }
        remove() {}
        querySelector() {
          return makeMockEl("div");
        }
        querySelectorAll() {
          return [];
        }
      }
      class SandboxSVGElement extends SandboxElement {}
      class SandboxDocumentFragment extends SandboxNode {
        nodeType = 11;
      }
      class SandboxShadowRoot extends SandboxDocumentFragment {}
      const SandboxBaseEvent =
        typeof globalThis.Event === "function"
          ? globalThis.Event
          : class Event {
              constructor(type, init = {}) {
                this.type = type;
                Object.assign(this, init);
              }
            };
      class SandboxUIEvent extends SandboxBaseEvent {
        constructor(type, init = {}) {
          super(type, init);
          this.detail = init?.detail ?? 0;
          this.view = init?.view ?? null;
        }
      }
      class SandboxMouseEvent extends SandboxUIEvent {}
      class SandboxKeyboardEvent extends SandboxUIEvent {}
      class SandboxPointerEvent extends SandboxMouseEvent {}
      class SandboxFocusEvent extends SandboxUIEvent {}
      class SandboxInputEvent extends SandboxUIEvent {}
      class SandboxDragEvent extends SandboxMouseEvent {}
      class SandboxWheelEvent extends SandboxMouseEvent {}
      class SandboxCompositionEvent extends SandboxUIEvent {}
      class SandboxTouchEvent extends SandboxUIEvent {}
      class SandboxClipboardEvent extends SandboxBaseEvent {}
      class SandboxTransitionEvent extends SandboxBaseEvent {}
      class SandboxAnimationEvent extends SandboxBaseEvent {}
      class SandboxHashChangeEvent extends SandboxBaseEvent {}
      class SandboxPopStateEvent extends SandboxBaseEvent {}
      class SandboxStorageEvent extends SandboxBaseEvent {}
      class SandboxDOMRect {
        constructor(x = 0, y = 0, width = 0, height = 0) {
          this.x = x;
          this.y = y;
          this.width = width;
          this.height = height;
          this.top = y;
          this.left = x;
          this.right = x + width;
          this.bottom = y + height;
        }
      }
      class SandboxRange {
        getBoundingClientRect() {
          return new SandboxDOMRect();
        }
        getClientRects() {
          return [];
        }
        selectNodeContents() {}
        collapse() {}
      }
      class SandboxMutationObserver {
        observe() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
      class SandboxResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      class SandboxIntersectionObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
      const registry = new Map();
      return {
        Node: SandboxNode,
        Element: SandboxElement,
        HTMLElement: SandboxHTMLElement,
        SVGElement: SandboxSVGElement,
        DocumentFragment: SandboxDocumentFragment,
        ShadowRoot: SandboxShadowRoot,
        Event: SandboxBaseEvent,
        UIEvent: SandboxUIEvent,
        MouseEvent: SandboxMouseEvent,
        KeyboardEvent: SandboxKeyboardEvent,
        PointerEvent: SandboxPointerEvent,
        FocusEvent: SandboxFocusEvent,
        InputEvent: SandboxInputEvent,
        DragEvent: SandboxDragEvent,
        WheelEvent: SandboxWheelEvent,
        CompositionEvent: SandboxCompositionEvent,
        TouchEvent: SandboxTouchEvent,
        ClipboardEvent: SandboxClipboardEvent,
        TransitionEvent: SandboxTransitionEvent,
        AnimationEvent: SandboxAnimationEvent,
        HashChangeEvent: SandboxHashChangeEvent,
        PopStateEvent: SandboxPopStateEvent,
        StorageEvent: SandboxStorageEvent,
        DOMRect: SandboxDOMRect,
        Range: SandboxRange,
        MutationObserver: SandboxMutationObserver,
        ResizeObserver: SandboxResizeObserver,
        IntersectionObserver: SandboxIntersectionObserver,
        customElements: {
          define(name, ctor) {
            registry.set(String(name), ctor);
          },
          get(name) {
            return registry.get(String(name));
          },
          whenDefined: async () => undefined,
        },
        document: {
          createElement: (tag) => makeMockEl(tag),
          createElementNS: (_ns, tag) => makeMockEl(tag),
          createTextNode: (text) => ({ nodeType: 3, textContent: String(text ?? "") }),
          createDocumentFragment: () => makeMockEl("#fragment"),
          querySelector: () => makeMockEl("div"),
          querySelectorAll: () => [],
          getElementById: () => makeMockEl("div"),
          addEventListener() {},
          removeEventListener() {},
          body: makeMockEl("body"),
          head: makeMockEl("head"),
          documentElement: makeMockEl("html"),
        },
      };
    })(),
    ...(typeof AbortController !== "undefined" ? { AbortController } : {}),
    ...(typeof AbortSignal !== "undefined" ? { AbortSignal } : {}),
    ...(typeof Headers !== "undefined" ? { Headers } : {}),
    ...(typeof Request !== "undefined" ? { Request } : {}),
    ...(typeof Response !== "undefined" ? { Response } : {}),
    ...(typeof atob !== "undefined" ? { atob } : {}),
    ...(typeof btoa !== "undefined" ? { btoa } : {}),
    ...(typeof globalThis.crypto !== "undefined" ? { crypto: globalThis.crypto } : {}),
    ...(safeSetImmediate ? { setImmediate: safeSetImmediate, clearImmediate } : {}),
    setInterval: safeSetInterval,
    clearInterval,
    Set,
    Map,
    WeakMap,
    WeakSet,
    RegExp,
    JSON,
    Math,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Symbol,
    BigInt,
    Date,
    Error,
    TypeError,
    RangeError,
    Int8Array,
    Uint8Array,
    Uint8ClampedArray,
    Int16Array,
    Uint16Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
    ArrayBuffer,
    DataView,
    Buffer,
    Intl,
    TextEncoder,
    TextDecoder,
    performance,
    console: SILENT_CONSOLE,
    setTimeout: safeSetTimeout,
    clearTimeout,
    queueMicrotask: safeQueueMicrotask,
    structuredClone: safeStructuredClone,
    ...extraGlobals,
  };
  if (!("global" in sandbox)) {
    sandbox.global = sandbox;
  }
  if (!("self" in sandbox)) {
    sandbox.self = {
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return true;
      },
      postMessage() {},
      close() {},
      location: { href: "http://localhost/", origin: "http://localhost", pathname: "/" },
    };
  }
  if (!isolatePromise && !("Promise" in extraGlobals)) {
    sandbox.Promise = Promise;
  }
  const ctx = vm.createContext(sandbox);
  return { ctx, moduleObj };
}

/**
 * Create a live `__SYM__` tracer runtime (trace object, resetTrace, clockBridge, and __SYM__ API)
 * shared by both `loadInstrumentedModule` and the zero-bundler VM workspace loader.
 */
export function createSymTracer({
  maxLoops = 200_000,
  maxCalls = maxLoops,
  ioBoundary = null,
} = {}) {
  const promiseClockMap = new WeakMap();

  const trace = {
    branches: [],
    loops: new Map(),
    fnCalls: new Map(),
    fnSelfUnits: new Map(),
    stack: [],
    frameStack: [],
    totalLoops: 0,
    totalCalls: 0,
    totalAwaits: 0,
    totalIoOps: 0,
    maxClockMs: 0,
    maxSerialDepth: 0,
    parallelBatches: 0,
    maxParallelBatchSize: 0,
    awaitsById: new Map(),
    maxLoops,
    maxCalls,
  };

  function resetTrace() {
    trace.branches = [];
    trace.loops.clear();
    trace.fnCalls.clear();
    trace.fnSelfUnits.clear();
    trace.stack = [];
    trace.frameStack = [];
    trace.totalLoops = 0;
    trace.totalCalls = 0;
    trace.totalAwaits = 0;
    trace.totalIoOps = 0;
    trace.maxClockMs = 0;
    trace.maxSerialDepth = 0;
    trace.parallelBatches = 0;
    trace.maxParallelBatchSize = 0;
    trace.awaitsById.clear();
    ioBoundary?.reset?.();
  }

  function currentFrame() {
    return trace.frameStack.length > 0 ? trace.frameStack[trace.frameStack.length - 1] : null;
  }

  function currentFnName() {
    return trace.stack.length > 0 ? trace.stack[trace.stack.length - 1] : null;
  }

  function getPromiseMeta(val) {
    if (!val || (typeof val !== "object" && typeof val !== "function")) return null;
    return promiseClockMap.get(val) ?? val[IO_PROMISE_META] ?? null;
  }

  function removeFrame(frame) {
    const idx = trace.frameStack.lastIndexOf(frame);
    if (idx !== -1) trace.frameStack.splice(idx, 1);
    const sIdx = trace.stack.lastIndexOf(frame.fn);
    if (sIdx !== -1) trace.stack.splice(sIdx, 1);
  }

  function pushFrame(frame) {
    trace.frameStack.push(frame);
    trace.stack.push(frame.fn);
  }

  function recordMaxClock(frame) {
    if (!frame) return;
    if (frame.clockMs > trace.maxClockMs) trace.maxClockMs = frame.clockMs;
    if (frame.serialDepth > trace.maxSerialDepth) trace.maxSerialDepth = frame.serialDepth;
  }

  const clockBridge = {
    getCurrentClock() {
      const top = currentFrame();
      return top
        ? { clockMs: top.clockMs, serialDepth: top.serialDepth }
        : { clockMs: 0, serialDepth: 0 };
    },
    tagPromise(p, meta) {
      if (p && (typeof p === "object" || typeof p === "function")) {
        promiseClockMap.set(p, meta);
      }
    },
    onIoOp(entry) {
      trace.totalIoOps++;
      const top = currentFrame();
      if (top) {
        trace.fnSelfUnits.set(top.fn, (trace.fnSelfUnits.get(top.fn) ?? 0) + 2);
      }
      if (entry.finishMs > trace.maxClockMs) trace.maxClockMs = entry.finishMs;
      if (entry.serialDepth > trace.maxSerialDepth) trace.maxSerialDepth = entry.serialDepth;
    },
  };

  if (ioBoundary) {
    ioBoundary.attachClockBridge(clockBridge);
  }

  const __SYM__ = {
    branch(id, val) {
      trace.branches.push({ id, taken: Boolean(val) });
      const top = currentFnName();
      if (top) trace.fnSelfUnits.set(top, (trace.fnSelfUnits.get(top) ?? 0) + 1);
      return val;
    },
    loop(id) {
      trace.totalLoops++;
      trace.loops.set(id, (trace.loops.get(id) ?? 0) + 1);
      const top = currentFnName();
      if (top) trace.fnSelfUnits.set(top, (trace.fnSelfUnits.get(top) ?? 0) + 5);
      if (trace.totalLoops > trace.maxLoops) throw new Error("SYM_LOOP_LIMIT");
    },
    enter(fn) {
      trace.totalCalls++;
      if (trace.totalCalls > trace.maxCalls) throw new Error("SYM_LOOP_LIMIT");
      trace.fnCalls.set(fn, (trace.fnCalls.get(fn) ?? 0) + 1);
      trace.fnSelfUnits.set(fn, (trace.fnSelfUnits.get(fn) ?? 0) + 2);
      const parent = currentFrame();
      pushFrame({
        fn,
        clockMs: parent?.clockMs ?? 0,
        serialDepth: parent?.serialDepth ?? 0,
        hasIo: false,
      });
    },
    exit(fn) {
      const top = currentFrame();
      if (top && (!fn || top.fn === fn)) {
        trace.frameStack.pop();
        trace.stack.pop();
        recordMaxClock(top);
      } else if (fn) {
        for (let i = trace.frameStack.length - 1; i >= 0; i--) {
          if (trace.frameStack[i].fn === fn) {
            const [removed] = trace.frameStack.splice(i, 1);
            recordMaxClock(removed);
            break;
          }
        }
        const sIdx = trace.stack.lastIndexOf(fn);
        if (sIdx !== -1) trace.stack.splice(sIdx, 1);
      }
    },
    enterAsync(fn) {
      trace.totalCalls++;
      if (trace.totalCalls > trace.maxCalls) throw new Error("SYM_LOOP_LIMIT");
      trace.fnCalls.set(fn, (trace.fnCalls.get(fn) ?? 0) + 1);
      trace.fnSelfUnits.set(fn, (trace.fnSelfUnits.get(fn) ?? 0) + 2);
      const parent = currentFrame();
      const frame = {
        fn,
        clockMs: parent?.clockMs ?? 0,
        serialDepth: parent?.serialDepth ?? 0,
        hasIo: false,
        suspended: false,
      };
      pushFrame(frame);
      return frame;
    },
    exitAsync(frame) {
      if (!frame) return;
      removeFrame(frame);
      recordMaxClock(frame);
    },
    trackPromise(frame, promise) {
      if (promise && (typeof promise === "object" || typeof promise === "function")) {
        promiseClockMap.set(promise, frame);
      }
      return promise;
    },
    trackCombinator(combinator, items, resultPromise) {
      const base = clockBridge.getCurrentClock();
      const finalize = () => {
        let aggClockMs = base.clockMs;
        let aggSerialDepth = base.serialDepth;
        let hasIo = false;
        let ioItemCount = 0;
        let minRaceClock = Number.POSITIVE_INFINITY;
        let minRaceDepth = Number.POSITIVE_INFINITY;

        for (const item of items) {
          const meta = getPromiseMeta(item);
          if (!meta) continue;
          if (meta.hasIo) {
            hasIo = true;
            ioItemCount++;
          }
          if (combinator === "race" || combinator === "any") {
            if (meta.clockMs < minRaceClock) minRaceClock = meta.clockMs;
            if (meta.serialDepth < minRaceDepth) minRaceDepth = meta.serialDepth;
          } else {
            if (meta.clockMs > aggClockMs) aggClockMs = meta.clockMs;
            if (meta.serialDepth > aggSerialDepth) aggSerialDepth = meta.serialDepth;
          }
        }

        if ((combinator === "race" || combinator === "any") && Number.isFinite(minRaceClock)) {
          aggClockMs = Math.max(base.clockMs, minRaceClock);
          aggSerialDepth = Math.max(base.serialDepth, minRaceDepth);
        }

        if (
          (combinator === "all" || combinator === "allSettled") &&
          (ioItemCount >= 2 || (hasIo && items.length >= 2))
        ) {
          trace.parallelBatches++;
          if (items.length > trace.maxParallelBatchSize) {
            trace.maxParallelBatchSize = items.length;
          }
        }

        const outMeta = {
          clockMs: aggClockMs,
          serialDepth: aggSerialDepth,
          hasIo,
          combinator,
          batchSize: items.length,
        };
        promiseClockMap.set(tracked, outMeta);
        if (aggClockMs > trace.maxClockMs) trace.maxClockMs = aggClockMs;
        if (aggSerialDepth > trace.maxSerialDepth) trace.maxSerialDepth = aggSerialDepth;
      };

      const tracked = resultPromise.then(
        (val) => {
          finalize();
          return val;
        },
        (err) => {
          finalize();
          throw err;
        },
      );
      return tracked;
    },
    awaitEnter(id, fnName, value) {
      trace.totalAwaits++;
      trace.awaitsById.set(id, (trace.awaitsById.get(id) ?? 0) + 1);
      const frame = currentFrame();
      if (!frame) return value;

      // Suspend this async frame while awaited promise settles
      removeFrame(frame);
      frame.suspended = true;

      const resume = () => {
        if (!frame.suspended) return;
        frame.suspended = false;
        const meta = getPromiseMeta(value);
        if (meta) {
          if (meta.clockMs > frame.clockMs) frame.clockMs = meta.clockMs;
          if (meta.serialDepth > frame.serialDepth) frame.serialDepth = meta.serialDepth;
          if (meta.hasIo) frame.hasIo = true;
        }
        recordMaxClock(frame);
        pushFrame(frame);
      };

      if (
        value &&
        (typeof value === "object" || typeof value === "function") &&
        typeof value.then === "function"
      ) {
        return value.then(
          (resolved) => {
            resume();
            return resolved;
          },
          (err) => {
            resume();
            throw err;
          },
        );
      }

      // Non-thenable `await 42`: resume on microtask
      return Promise.resolve(value).then((resolved) => {
        resume();
        return resolved;
      });
    },
    awaitExit(_id, _fnName, value) {
      return value;
    },
  };

  return { __SYM__, trace, resetTrace, clockBridge };
}

export function runPromiseCombinatorPatch(ctx) {
  PROMISE_COMBINATOR_PATCH_SCRIPT.runInContext(ctx);
}

/**
 * Compile an instrumented CommonJS bundle into a sandboxed module with a live `__SYM__` tracer
 * supporting synchronous AND async/await + Promise.all critical-path attribution.
 */
export function loadInstrumentedModule(sourceText, filename = "target.ts", options = {}) {
  const {
    mocks = {},
    extraGlobals = {},
    maxLoops = 200_000,
    ioBoundary = null,
    preInstrumented = null,
  } = options;
  const { code, branchMeta, awaitMeta, fnMeta, bodyRegexes } = preInstrumented
    ? {
        code: sourceText,
        branchMeta: preInstrumented.branchMeta ?? new Map(),
        awaitMeta: preInstrumented.awaitMeta ?? new Map(),
        fnMeta: preInstrumented.fnMeta ?? new Map(),
        bodyRegexes: preInstrumented.bodyRegexes ?? [],
      }
    : instrumentSource(sourceText, filename);

  const { __SYM__, trace, resetTrace, clockBridge } = createSymTracer({ maxLoops, ioBoundary });

  const mergedMocks = ioBoundary ? { ...ioBoundary.mocks, ...mocks } : mocks;
  const mergedGlobals = ioBoundary
    ? { ...ioBoundary.globals, ...extraGlobals, __SYM__ }
    : { ...extraGlobals, __SYM__ };

  const { ctx, moduleObj } = makeSandboxGlobals(mergedMocks, mergedGlobals, {
    isolatePromise: true,
    filename,
    resolveFrom: options.resolveFrom ?? null,
  });
  PROMISE_COMBINATOR_PATCH_SCRIPT.runInContext(ctx);
  getCachedVmScript(code, filename).runInContext(ctx);

  const exportedVal = options.globalName ? ctx[options.globalName] : moduleObj.exports;

  return {
    exports: exportedVal,
    trace,
    resetTrace,
    branchMeta,
    awaitMeta,
    fnMeta,
    bodyRegexes,
    clockBridge,
    ioBoundary,
  };
}

/**
 * Compile an uninstrumented CommonJS or IIFE bundle for real V8 CPU profiling at small N.
 * When `options.precompiled` is true (e.g. an esbuild CJS/IIFE bundle), execute directly
 * without re-transpiling so V8 line/column numbers align 1:1 with the bundle's source map.
 */
export function loadUninstrumentedModule(sourceText, filename = "target.ts", options = {}) {
  const {
    mocks = {},
    extraGlobals = {},
    precompiled = false,
    ioBoundary = null,
    globalName = null,
  } = options;
  const code = precompiled
    ? sourceText
    : ts.transpileModule(sourceText, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.CommonJS,
          esModuleInterop: true,
        },
        fileName: normalizeTranspileFilename(filename),
      }).outputText;
  const mergedMocks = ioBoundary ? { ...ioBoundary.mocks, ...mocks } : mocks;
  const mergedGlobals = ioBoundary ? { ...ioBoundary.globals, ...extraGlobals } : extraGlobals;
  const { ctx, moduleObj } = makeSandboxGlobals(mergedMocks, mergedGlobals, {
    filename,
    resolveFrom: options.resolveFrom ?? null,
  });
  getCachedVmScript(code, filename).runInContext(ctx);
  return globalName ? ctx[globalName] : moduleObj.exports;
}
