import ts from "typescript";
import { estimateStaticNumberRange, isLoopNode, unwrapExpr } from "./cfg-scope.mjs";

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
  const fnNodes = new Map(); // name -> Array<ts.FunctionLikeDeclaration>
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
        let nodeList = fnNodes.get(name);
        if (!nodeList) {
          nodeList = [];
          fnNodes.set(name, nodeList);
        }
        nodeList.push(n);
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

  /**
   * Pure AST upper-bound estimator for the length of an array expression (up to `depth` same-file calls).
   * Returns a finite integer upper bound when provably bounded, or `Infinity` otherwise.
   */
  const estimateExprMaxArrayLen = (expr, depth = 4, visited = new Set()) => {
    const u = unwrapExpr(expr);
    if (!u) return Infinity;
    if (ts.isArrayLiteralExpression(u)) {
      let total = 0;
      for (const el of u.elements) {
        if (ts.isSpreadElement(el)) {
          const sub = estimateExprMaxArrayLen(el.expression, depth, visited);
          if (!Number.isFinite(sub)) return Infinity;
          total += sub;
        } else {
          total += 1;
        }
      }
      return total;
    }
    if (ts.isConditionalExpression(u)) {
      return Math.max(
        estimateExprMaxArrayLen(u.whenTrue, depth, visited),
        estimateExprMaxArrayLen(u.whenFalse, depth, visited),
      );
    }
    if (
      ts.isBinaryExpression(u) &&
      (u.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return Math.max(
        estimateExprMaxArrayLen(u.left, depth, visited),
        estimateExprMaxArrayLen(u.right, depth, visited),
      );
    }
    if (ts.isIdentifier(u) && depth > 0) {
      let scope = u.parent;
      while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) {
        if (ts.isBlock(scope)) {
          for (const stmt of scope.statements) {
            if (
              ts.isVariableStatement(stmt) &&
              (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
            ) {
              for (const decl of stmt.declarationList.declarations) {
                if (
                  ts.isIdentifier(decl.name) &&
                  decl.name.text === u.text &&
                  decl.initializer &&
                  decl.pos < u.pos
                ) {
                  return estimateExprMaxArrayLen(decl.initializer, depth, visited);
                }
              }
            }
          }
        }
        scope = scope.parent;
      }
      return Infinity;
    }
    if (ts.isCallExpression(u)) {
      const callee = unwrapExpr(u.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const meth = callee.name.text;
        if (meth === "slice" && u.arguments.length === 2) {
          const s = estimateStaticNumberRange(u.arguments[0]);
          const e = estimateStaticNumberRange(u.arguments[1]);
          if (s && e && s.min >= 0 && e.max >= 0) {
            return Math.max(0, e.max - s.min);
          }
        }
        if (meth === "splice" && u.arguments.length >= 2) {
          const cnt = estimateStaticNumberRange(u.arguments[1]);
          if (cnt && cnt.max >= 0) return cnt.max;
        }
      } else if (ts.isIdentifier(callee) && depth > 0) {
        return estimateReturnedArrayMaxLen(callee.text, depth - 1, visited);
      }
    }
    return Infinity;
  };

  /**
   * Pure AST upper-bound estimator for arrays returned by a same-file function `fnName`.
   * Handles direct array literals, ternaries, helper calls, and local `const res = []`
   * accumulators populated via top-level pushes or `.slice(0, K).forEach(...)` bounded loops.
   */
  const estimateReturnedArrayMaxLen = (fnName, depth = 4, visited = new Set()) => {
    if (depth < 0 || visited.has(fnName)) return Infinity;
    const nodes = fnNodes.get(fnName);
    if (!nodes || nodes.length === 0) return Infinity;
    const nextVisited = new Set(visited);
    nextVisited.add(fnName);

    const estimateLocalAccumulator = (fnNode, varName) => {
      let hasEmptyInit = false;
      let total = 0;
      let unbounded = false;
      const walkAcc = (n, loopMultiplier) => {
        if (unbounded || !n) return;
        if (n !== fnNode && ts.isFunctionLike(n)) return;
        if (
          ts.isVariableDeclaration(n) &&
          ts.isIdentifier(n.name) &&
          n.name.text === varName &&
          n.initializer
        ) {
          const init = unwrapExpr(n.initializer);
          if (init && ts.isArrayLiteralExpression(init) && init.elements.length === 0) {
            hasEmptyInit = true;
          } else {
            unbounded = true;
          }
          return;
        }
        if (isLoopNode(n)) {
          walkAcc(n.statement, Infinity);
          return;
        }
        // Handle `arr.slice(0, K).forEach((item) => { ... })` with constant small K <= 16
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "forEach" &&
          n.arguments.length >= 1 &&
          ts.isFunctionLike(unwrapExpr(n.arguments[0]))
        ) {
          const recv = unwrapExpr(n.expression.expression);
          let iterBound = Infinity;
          if (
            recv &&
            ts.isCallExpression(recv) &&
            ts.isPropertyAccessExpression(recv.expression) &&
            recv.expression.name.text === "slice" &&
            recv.arguments.length === 2
          ) {
            const s = estimateStaticNumberRange(recv.arguments[0]);
            const e = estimateStaticNumberRange(recv.arguments[1]);
            if (s && e && s.min >= 0 && e.max >= s.min && e.max - s.min <= 16) {
              iterBound = e.max - s.min;
            }
          }
          const cb = unwrapExpr(n.arguments[0]);
          if (cb.body) {
            const nextMult =
              Number.isFinite(loopMultiplier) && Number.isFinite(iterBound)
                ? loopMultiplier * iterBound
                : Infinity;
            walkAcc(cb.body, nextMult);
          }
          return;
        }
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          ts.isIdentifier(unwrapExpr(n.expression.expression)) &&
          unwrapExpr(n.expression.expression).text === varName
        ) {
          const meth = n.expression.name.text;
          if (meth === "push" || meth === "unshift") {
            if (!Number.isFinite(loopMultiplier)) {
              unbounded = true;
              return;
            }
            let perCall = 0;
            for (const a of n.arguments) {
              if (ts.isSpreadElement(a)) {
                const sub = estimateExprMaxArrayLen(a.expression, depth, nextVisited);
                if (!Number.isFinite(sub)) {
                  unbounded = true;
                  return;
                }
                perCall += sub;
              } else {
                perCall += 1;
              }
            }
            total += perCall * loopMultiplier;
            return;
          }
          if (meth === "splice" || meth === "concat") {
            unbounded = true;
            return;
          }
        }
        ts.forEachChild(n, (c) => walkAcc(c, loopMultiplier));
      };
      walkAcc(fnNode.body, 1);
      return hasEmptyInit && !unbounded ? total : Infinity;
    };

    let overallMax = 0;
    for (const fnNode of nodes) {
      if (!ts.isBlock(fnNode.body)) {
        const b = estimateExprMaxArrayLen(fnNode.body, depth, nextVisited);
        if (!Number.isFinite(b)) return Infinity;
        overallMax = Math.max(overallMax, b);
        continue;
      }
      const returns = [];
      const collectReturns = (n) => {
        if (!n) return;
        if (n !== fnNode && ts.isFunctionLike(n)) return;
        if (ts.isReturnStatement(n)) returns.push(n.expression);
        ts.forEachChild(n, collectReturns);
      };
      collectReturns(fnNode.body);
      if (returns.length === 0) return Infinity;
      for (const retExpr of returns) {
        if (!retExpr) return Infinity;
        let b = estimateExprMaxArrayLen(retExpr, depth, nextVisited);
        if (!Number.isFinite(b)) {
          const u = unwrapExpr(retExpr);
          if (u && ts.isIdentifier(u)) {
            b = estimateLocalAccumulator(fnNode, u.text);
          }
        }
        if (!Number.isFinite(b)) return Infinity;
        overallMax = Math.max(overallMax, b);
      }
    }
    return overallMax;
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
    estimateExprMaxArrayLen,
    estimateReturnedArrayMaxLen,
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
