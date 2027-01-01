import ts from "typescript";
import { unwrapExpr } from "./cfg-scope.mjs";

/**
 * Pure TypeScript AST Lightweight Same-File Call Graph & Effect Summary Primitive.
 * Built once per `SourceFile` (cached in a WeakMap keyed by `sf`) with ZERO regexes.
 *
 * Resolves 1-to-2 hop effects for same-file functions and class methods:
 * - `mutatedVars`: outer identifiers mutated via `=`, `+=`, `++`, `--`, etc.
 * - `deletedProps`: property names on which `.delete(...)` is called (`_sessions.delete(...)`)
 * - `callsDebounceTimer`: calls both `clearTimeout` and `setTimeout`
 * - `callsUnsubscribeOrDispose`: calls `.unsubscribe`/`.off`/`.removeEventListener`/`.abort`/`.dispose`
 */

const CALL_GRAPH_CACHE = new WeakMap();

const ASSIGN_OPS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
]);

const UNSUB_METHOD_NAMES = new Set([
  "unsubscribe",
  "off",
  "offAction",
  "removeListener",
  "removeEventListener",
  "abort",
  "dispose",
]);

function getDeclFnName(node) {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (
    ts.isMethodDeclaration(node) &&
    (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name))
  ) {
    return node.name.text;
  }
  if (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    node.parent &&
    ts.isVariableDeclaration(node.parent) &&
    ts.isIdentifier(node.parent.name)
  ) {
    return node.parent.name.text;
  }
  return null;
}

function summarizeFunctionBody(fnNode) {
  const localDecls = new Set();
  for (const p of fnNode.parameters ?? []) {
    if (ts.isIdentifier(p.name)) localDecls.add(p.name.text);
  }
  const assignedVars = new Set();
  const directCallees = new Set();
  const deletedProps = new Set();
  let callsClearTimeout = false;
  let callsSetTimeout = false;

  const walk = (n) => {
    if (!n) return;
    if (n !== fnNode && ts.isFunctionLike(n)) return;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
      localDecls.add(n.name.text);
    }
    if (
      ts.isBinaryExpression(n) &&
      ASSIGN_OPS.has(n.operatorToken.kind) &&
      ts.isIdentifier(n.left)
    ) {
      assignedVars.add(n.left.text);
    }
    if (
      (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
      (n.operator === ts.SyntaxKind.PlusPlusToken ||
        n.operator === ts.SyntaxKind.MinusMinusToken) &&
      ts.isIdentifier(n.operand)
    ) {
      assignedVars.add(n.operand.text);
    }
    if (ts.isCallExpression(n)) {
      const callee = unwrapExpr(n.expression);
      if (ts.isIdentifier(callee)) {
        directCallees.add(callee.text);
        if (callee.text === "clearTimeout") callsClearTimeout = true;
        if (callee.text === "setTimeout") callsSetTimeout = true;
      } else if (ts.isPropertyAccessExpression(callee)) {
        const meth = callee.name.text;
        directCallees.add(meth);
        if (meth === "clearTimeout") callsClearTimeout = true;
        if (meth === "setTimeout") callsSetTimeout = true;
        if (meth === "delete") {
          const recv = unwrapExpr(callee.expression);
          if (ts.isPropertyAccessExpression(recv)) {
            deletedProps.add(recv.name.text);
          } else if (ts.isIdentifier(recv)) {
            deletedProps.add(recv.text);
          }
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  if (fnNode.body) walk(fnNode.body);

  const mutatedOuterVars = new Set();
  for (const v of assignedVars) {
    if (!localDecls.has(v)) mutatedOuterVars.add(v);
  }

  return {
    mutatedOuterVars,
    directCallees,
    deletedProps,
    callsDebounceTimer: callsClearTimeout && callsSetTimeout,
  };
}

/**
 * Build (or return cached) same-file call graph & effect summary for `sf`.
 */
export function getFileCallGraph(sf) {
  if (!sf) return null;
  const cached = CALL_GRAPH_CACHE.get(sf);
  if (cached) return cached;

  const functions = new Map(); // name -> Array<summary> (multiple classes may share method names like `dispose`)
  let fileHasDebounceTimer = false;
  const fileDeletedProps = new Set();

  const collect = (n) => {
    if (!n) return;
    if (ts.isFunctionLike(n) && n.body) {
      const name = getDeclFnName(n);
      const summary = summarizeFunctionBody(n);
      if (summary.callsDebounceTimer) fileHasDebounceTimer = true;
      for (const p of summary.deletedProps) fileDeletedProps.add(p);
      if (name) {
        let list = functions.get(name);
        if (!list) {
          list = [];
          functions.set(name, list);
        }
        list.push(summary);
      }
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);

  /**
   * True if calling `calleeName` (up to 2 hops in the same file) can mutate outer variable `varName`.
   */
  const canCalleeMutateVar = (calleeName, varName, depth = 0, visited = new Set()) => {
    if (depth > 2 || visited.has(calleeName)) return false;
    visited.add(calleeName);
    const summaries = functions.get(calleeName);
    if (!summaries) return false;
    for (const s of summaries) {
      if (s.mutatedOuterVars.has(varName)) return true;
      for (const next of s.directCallees) {
        if (canCalleeMutateVar(next, varName, depth + 1, visited)) return true;
      }
    }
    return false;
  };

  /**
   * True if any call expression inside `loopNode` (other than `excludeCall`) calls a same-file
   * function that mutates `varName`.
   */
  const doesLoopCallMutateVar = (loopNode, varName, excludeCall = null) => {
    let mutated = false;
    const walk = (n) => {
      if (mutated || !n) return;
      if (n !== loopNode && ts.isFunctionLike(n)) return;
      if (ts.isCallExpression(n) && n !== excludeCall) {
        const callee = unwrapExpr(n.expression);
        const name = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : null;
        if (name && canCalleeMutateVar(name, varName)) {
          mutated = true;
          return;
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(loopNode);
    return mutated;
  };

  /**
   * True if any `dispose` / `close` / `destroy` method in `sf` calls `.<fieldName>.delete(...)`.
   */
  const doesDisposeMethodDeleteField = (fieldName) => {
    for (const mName of ["dispose", "close", "destroy", "cleanup"]) {
      const summaries = functions.get(mName);
      if (summaries?.some((s) => s.deletedProps.has(fieldName))) return true;
    }
    return false;
  };

  /**
   * True if calling `calleeName` (up to 2 hops in the same file) invokes any method/function
   * named `targetMethod` (e.g. `.cancel(...)` or `cancelReader(...)`).
   */
  const doesCalleeInvokeMethod = (calleeName, targetMethod, depth = 0, visited = new Set()) => {
    if (depth > 2 || visited.has(calleeName)) return false;
    visited.add(calleeName);
    if (calleeName === targetMethod) return true;
    const summaries = functions.get(calleeName);
    if (!summaries) return false;
    for (const s of summaries) {
      if (s.directCallees.has(targetMethod)) return true;
      for (const next of s.directCallees) {
        if (doesCalleeInvokeMethod(next, targetMethod, depth + 1, visited)) return true;
      }
    }
    return false;
  };

  /**
   * True if any call inside `node` invokes a function/method that (within 2 hops in `sf`)
   * calls `targetMethod` (e.g. `fail(error)` -> `reader.cancel(error)`).
   */
  const doesSubtreeInvokeMethod = (node, targetMethod) => {
    if (!node) return false;
    let found = false;
    const walk = (n) => {
      if (found || !n) return;
      if (n !== node && ts.isFunctionLike(n)) return;
      if (ts.isCallExpression(n)) {
        const callee = unwrapExpr(n.expression);
        const name = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : null;
        if (name && doesCalleeInvokeMethod(name, targetMethod)) {
          found = true;
          return;
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(node);
    return found;
  };

  const graph = {
    functions,
    fileHasDebounceTimer,
    fileDeletedProps,
    canCalleeMutateVar,
    doesLoopCallMutateVar,
    doesDisposeMethodDeleteField,
    doesCalleeInvokeMethod,
    doesSubtreeInvokeMethod,
  };
  CALL_GRAPH_CACHE.set(sf, graph);
  return graph;
}

/**
 * Pure AST check: true if `blockOrFn` (e.g. a `finally` block or `.finally(cb)` callback)
 * invokes an unsubscribe/dispose method or iterates a `disposables`/`cleanups` collection.
 */
export function hasAstUnsubscribeOrDispose(node) {
  let found = false;
  const walk = (n) => {
    if (found || !n) return;
    if (ts.isCallExpression(n)) {
      const callee = unwrapExpr(n.expression);
      if (ts.isPropertyAccessExpression(callee) && UNSUB_METHOD_NAMES.has(callee.name.text)) {
        found = true;
        return;
      }
      if (ts.isIdentifier(callee)) {
        const lower = callee.text.toLowerCase();
        if (
          lower === "dispose" ||
          lower === "unsubscribe" ||
          lower === "cleanup" ||
          lower.startsWith("dispose") ||
          lower.startsWith("cleanup")
        ) {
          found = true;
          return;
        }
      }
    }
    if (ts.isIdentifier(n)) {
      const lower = n.text.toLowerCase();
      if (lower === "disposables" || lower === "cleanups" || lower === "cleanup") {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}
