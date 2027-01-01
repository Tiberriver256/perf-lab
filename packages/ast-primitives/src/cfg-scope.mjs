import ts from "typescript";

/**
 * Pure TypeScript AST CFG, Scope, Def-Use, and Induction-Variable Primitives.
 * ZERO regexes on source text — every query operates directly on `ts.Node` structure.
 */

export function isLoopNode(node) {
  return (
    ts.isForStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node)
  );
}

/** Unwrap parens, type assertions, non-null assertions, and satisfies expressions. */
export function unwrapExpr(expr) {
  let cur = expr;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isSatisfiesExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

/**
 * Walk a chain of property/element accesses (`nested.body.parsed.parts`) down
 * to its root `ts.Identifier` (returns its text, or `null` if root is not an identifier).
 */
export function getRootIdentifierName(expr) {
  let cur = unwrapExpr(expr);
  while (cur) {
    if (ts.isIdentifier(cur)) return cur.text;
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      cur = unwrapExpr(cur.expression);
      continue;
    }
    break;
  }
  return null;
}

/** Collect all identifier names bound by a BindingName (identifier, array/object destructuring). */
export function collectBindingNames(nameNode, out = new Set()) {
  if (!nameNode) return out;
  if (ts.isIdentifier(nameNode)) {
    out.add(nameNode.text);
  } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingNames(el.name, out);
      }
    }
  }
  return out;
}

/**
 * Collect all variable names declared directly inside a loop (header + body,
 * not descending into nested functions).
 */
export function collectLoopLocalNames(loopNode) {
  const locals = new Set();
  if (!loopNode) return locals;

  if (
    (ts.isForOfStatement(loopNode) || ts.isForInStatement(loopNode)) &&
    ts.isVariableDeclarationList(loopNode.initializer)
  ) {
    for (const decl of loopNode.initializer.declarations) {
      collectBindingNames(decl.name, locals);
    }
  } else if (
    ts.isForStatement(loopNode) &&
    loopNode.initializer &&
    ts.isVariableDeclarationList(loopNode.initializer)
  ) {
    for (const decl of loopNode.initializer.declarations) {
      collectBindingNames(decl.name, locals);
    }
  }

  const walkBody = (n) => {
    if (!n || ts.isFunctionLike(n)) return;
    if (ts.isVariableDeclaration(n)) {
      collectBindingNames(n.name, locals);
    }
    ts.forEachChild(n, walkBody);
  };
  if (loopNode.statement) walkBody(loopNode.statement);
  return locals;
}

/**
 * True if `expr` (or the root of its property-access chain, e.g. `nested.body.parsed.parts`)
 * is bound locally inside any enclosing loop in `loopLocalsStack`.
 */
export function isRootBoundInLoop(expr, loopLocalsStack) {
  const root = getRootIdentifierName(expr);
  if (!root) return false;
  return loopLocalsStack.some((set) => set.has(root));
}

/**
 * Pure AST CFG check: true if `node` is followed unconditionally by `break`,
 * `return`, or `throw` in its enclosing statement block before the enclosing loop
 * can execute another iteration.
 */
export function postDominatesLoopExit(node, stopAtLoop = null) {
  let cur = node;
  while (cur && cur.parent && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
    if (cur === stopAtLoop) break;
    if (ts.isReturnStatement(cur) || ts.isThrowStatement(cur)) return true;
    if (ts.isBlock(cur.parent)) {
      const stmts = cur.parent.statements;
      const idx = stmts.indexOf(cur);
      if (idx >= 0) {
        for (let k = idx + 1; k < stmts.length; k++) {
          const s = stmts[k];
          if (ts.isBreakStatement(s) || ts.isReturnStatement(s) || ts.isThrowStatement(s)) {
            return true;
          }
        }
      }
    }
    if (isLoopNode(cur.parent)) break;
    cur = cur.parent;
  }
  return false;
}

/** True if `node` is inside a `catch (...) { ... }` clause in the same function. */
export function isInsideCatchClause(node) {
  let cur = node?.parent;
  while (cur && !ts.isSourceFile(cur)) {
    if (ts.isCatchClause(cur)) return true;
    if (ts.isFunctionLike(cur)) return false;
    cur = cur.parent;
  }
  return false;
}

/**
 * Pure AST check: true if `identName` is declared with `using` or `await using`
 * in an enclosing `Block` within the same function.
 */
export function isUsingDisposableBinding(node, identName) {
  if (!identName) return false;
  let cur = node?.parent;
  while (cur && !ts.isSourceFile(cur)) {
    if (ts.isBlock(cur)) {
      for (const stmt of cur.statements) {
        if (ts.isVariableStatement(stmt)) {
          const flags = stmt.declarationList.flags;
          const isUsing =
            (flags & ts.NodeFlags.Using) === ts.NodeFlags.Using ||
            (flags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing;
          if (isUsing) {
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name) && decl.name.text === identName) {
                return true;
              }
            }
          }
        }
      }
    }
    if (ts.isFunctionLike(cur)) break;
    cur = cur.parent;
  }
  return false;
}

const LOGARITHMIC_UPDATE_OPS = new Set([
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
]);

/**
 * Pure AST induction-variable classifier for `for` and `while` loops.
 * Detects logarithmic updates (`width *= 2`, `step <<= 1`, `n /= 2`) and
 * cursor-advancing assignments (`i = helper(...) - 1`, `const end = Math.max(...); i = end`).
 */
export function classifyLoopInduction(loopNode, callNode = null) {
  const indexNames = new Set();
  if (ts.isForStatement(loopNode)) {
    if (loopNode.initializer && ts.isVariableDeclarationList(loopNode.initializer)) {
      for (const d of loopNode.initializer.declarations) {
        if (ts.isIdentifier(d.name)) indexNames.add(d.name.text);
      }
    }
    if (loopNode.condition && ts.isBinaryExpression(loopNode.condition)) {
      const lhs = unwrapExpr(loopNode.condition.left);
      if (ts.isIdentifier(lhs)) indexNames.add(lhs.text);
    }
  } else if (ts.isWhileStatement(loopNode) && ts.isBinaryExpression(loopNode.expression)) {
    const lhs = unwrapExpr(loopNode.expression.left);
    if (ts.isIdentifier(lhs)) indexNames.add(lhs.text);
  }

  let isLogarithmic = false;
  let advancesCursorFromCall = false;

  // Check if any index variable is updated logarithmically in incrementor or loop body:
  // `width *= 2`, `length >>= 8`, `v = Math.floor(v / 256)`, `v = Math.trunc(v / 2)`, `v = v >> 8`, `v = v >>> 8`
  const isLogarithmicRhs = (rhsNode, varName) => {
    const r = unwrapExpr(rhsNode);
    if (!r) return false;
    if (
      ts.isBinaryExpression(r) &&
      (r.operatorToken.kind === ts.SyntaxKind.SlashToken ||
        r.operatorToken.kind === ts.SyntaxKind.GreaterThanGreaterThanToken ||
        r.operatorToken.kind === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken ||
        r.operatorToken.kind === ts.SyntaxKind.AsteriskToken ||
        r.operatorToken.kind === ts.SyntaxKind.LessThanLessThanToken) &&
      ts.isIdentifier(unwrapExpr(r.left)) &&
      unwrapExpr(r.left).text === varName
    ) {
      return true;
    }
    if (
      ts.isCallExpression(r) &&
      ts.isPropertyAccessExpression(r.expression) &&
      ts.isIdentifier(r.expression.expression) &&
      r.expression.expression.text === "Math" &&
      (r.expression.name.text === "floor" || r.expression.name.text === "trunc") &&
      r.arguments.length >= 1
    ) {
      return isLogarithmicRhs(r.arguments[0], varName);
    }
    return false;
  };
  const scanUpdates = (n) => {
    if (!n || ts.isFunctionLike(n)) return;
    if (ts.isBinaryExpression(n) && ts.isIdentifier(n.left) && indexNames.has(n.left.text)) {
      if (
        LOGARITHMIC_UPDATE_OPS.has(n.operatorToken.kind) ||
        (n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          isLogarithmicRhs(n.right, n.left.text))
      ) {
        isLogarithmic = true;
      }
    }
    ts.forEachChild(n, scanUpdates);
  };
  if (ts.isForStatement(loopNode) && loopNode.incrementor) scanUpdates(loopNode.incrementor);
  if (loopNode.statement) scanUpdates(loopNode.statement);

  // Check if `callNode`'s result (directly, via arithmetic, or via Math.max/min into a local var)
  // is assigned back to one of `indexNames` inside `loopNode.statement`.
  if (callNode && indexNames.size > 0) {
    let anc = callNode.parent;
    while (
      anc &&
      (ts.isParenthesizedExpression(anc) ||
        (ts.isBinaryExpression(anc) && anc.operatorToken.kind !== ts.SyntaxKind.EqualsToken) ||
        (ts.isCallExpression(anc) &&
          ts.isPropertyAccessExpression(anc.expression) &&
          ts.isIdentifier(anc.expression.expression) &&
          anc.expression.expression.text === "Math" &&
          (anc.expression.name.text === "max" || anc.expression.name.text === "min")))
    ) {
      anc = anc.parent;
    }
    if (
      anc &&
      ts.isBinaryExpression(anc) &&
      anc.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(anc.left) &&
      indexNames.has(anc.left.text)
    ) {
      advancesCursorFromCall = true;
    } else if (anc && ts.isVariableDeclaration(anc) && ts.isIdentifier(anc.name)) {
      const resVar = anc.name.text;
      const scanAssign = (n) => {
        if (advancesCursorFromCall || !n || ts.isFunctionLike(n)) return;
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(n.left) &&
          indexNames.has(n.left.text)
        ) {
          const rhs = unwrapExpr(n.right);
          if (
            (ts.isIdentifier(rhs) && rhs.text === resVar) ||
            (ts.isPropertyAccessExpression(rhs) &&
              ts.isIdentifier(rhs.expression) &&
              rhs.expression.text === resVar)
          ) {
            advancesCursorFromCall = true;
            return;
          }
        }
        ts.forEachChild(n, scanAssign);
      };
      if (loopNode.statement) scanAssign(loopNode.statement);
    }
  }

  return {
    indexNames,
    isLogarithmic,
    advancesCursorFromCall,
  };
}

/**
 * Pure AST check: true if `varName` is read in `loopNode.statement` at a source
 * position strictly before `writePos`, OR if the loop performs counter increments
 * (`++x` / `x++` / `--x` / `x--` on a non-index variable).
 */
export function isReadBeforeWriteInLoop(varName, writePos, loopNode) {
  let readBefore = false;
  const walk = (n) => {
    if (readBefore || !n || ts.isFunctionLike(n)) return;
    if (n.pos >= writePos) return;
    if (ts.isIdentifier(n) && n.text === varName) {
      const p = n.parent;
      const isWriteLhs =
        p &&
        ts.isBinaryExpression(p) &&
        p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        p.left === n;
      const isPropName = p && ts.isPropertyAccessExpression(p) && p.name === n;
      if (!isWriteLhs && !isPropName) {
        readBefore = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  if (loopNode?.statement) walk(loopNode.statement);
  return readBefore;
}

/**
 * Pure AST check: true if `stmt` contains at least one `await` in the same function
 * that is NOT guarded by a `.catch(...)` handler attached to the awaited expression.
 */
export function hasUncaughtAwaitSameFn(stmt) {
  let found = false;
  const walk = (n) => {
    if (found || !n || ts.isFunctionLike(n)) return;
    if (ts.isAwaitExpression(n)) {
      const inner = unwrapExpr(n.expression);
      const hasCatch =
        inner &&
        ts.isCallExpression(inner) &&
        ts.isPropertyAccessExpression(inner.expression) &&
        inner.expression.name.text === "catch";
      if (!hasCatch) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(stmt);
  return found;
}

/**
 * Pure AST check: true if `expr` is a plain value/literal or a simple `a || b` / `a ?? b`
 * fallback of plain values/literals (e.g. `html || ""`).
 */
export function isPlainValueOrFallbackExpr(expr) {
  const e = unwrapExpr(expr);
  if (!e) return false;
  const isAtom = (x) => {
    const u = unwrapExpr(x);
    return (
      Boolean(u) &&
      (ts.isStringLiteral(u) ||
        ts.isNoSubstitutionTemplateLiteral(u) ||
        ts.isIdentifier(u) ||
        ts.isPropertyAccessExpression(u))
    );
  };
  if (isAtom(e)) return true;
  if (
    ts.isBinaryExpression(e) &&
    (e.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  ) {
    return isAtom(e.left) && isAtom(e.right);
  }
  return false;
}

/**
 * Pure AST check: true if `identName` is declared as a fresh empty object literal
 * (`const x = {}` or `let x = {}`) in the enclosing function or file.
 */
export function isLocalEmptyObjectLiteral(node, identName) {
  if (!identName) return false;
  let scope = node?.parent;
  while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) {
    scope = scope.parent;
  }
  if (!scope) return false;
  let found = false;
  const walk = (n) => {
    if (found || !n) return;
    if (n !== scope && ts.isFunctionLike(n)) return;
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === identName &&
      n.initializer
    ) {
      const init = unwrapExpr(n.initializer);
      if (ts.isObjectLiteralExpression(init) && init.properties.length === 0) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(scope);
  return found;
}

/**
 * Pure AST check: true if `callNode` (`db.stmt("SELECT ...")` / `db.prepare("SELECT ...")`)
 * is directly stored as an object property value without executing it (prepared-statement factory).
 */
export function isUninvokedPreparedStmtProp(callNode) {
  if (!callNode || !ts.isCallExpression(callNode)) return false;
  if (!ts.isPropertyAccessExpression(callNode.expression)) return false;
  const method = callNode.expression.name.text;
  if (method !== "stmt" && method !== "prepare") return false;
  return Boolean(callNode.parent && ts.isPropertyAssignment(callNode.parent));
}

/**
 * Pure AST check: true if `node` is inside the iterable header expression of a
 * `for..of` or `for..in` statement (`for (const x of <HERE>)`) without being
 * enclosed inside an outer loop's body.
 */
export function isOnlyInLoopHeaderIterable(node) {
  let cur = node;
  let inHeader = false;
  while (cur && cur.parent && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
    const p = cur.parent;
    if (ts.isForOfStatement(p) || ts.isForInStatement(p)) {
      if (p.expression === cur) {
        inHeader = true;
      } else if (p.statement === cur) {
        return false; // inside an outer loop body
      }
    } else if (
      (ts.isForStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) &&
      p.statement === cur
    ) {
      return false; // inside an outer loop body
    }
    cur = p;
  }
  return inHeader;
}

/**
 * Pure AST check: true if `node` is inside a one-shot lazy-initialization latch:
 * - `if (!this.flag) { ...; this.flag = ...; }` / `if (!flag) { ...; flag = ...; }`
 * - `if (... && obj.prop) { ...; obj.prop = false; }`
 * - `if (... && obj.prop) { ...; obj = { ...obj, prop: false }; }`
 */
export function isInsideOneShotLatch(node) {
  const propChainText = (e) => {
    const u = unwrapExpr(e);
    if (!u) return null;
    if (ts.isIdentifier(u)) return u.text;
    if (u.kind === ts.SyntaxKind.ThisKeyword) return "this";
    if (ts.isPropertyAccessExpression(u)) {
      const base = propChainText(u.expression);
      return base ? `${base}.${u.name.text}` : null;
    }
    return null;
  };
  const isFalsyResetLiteral = (e) => {
    const u = unwrapExpr(e);
    if (!u) return false;
    return (
      u.kind === ts.SyntaxKind.FalseKeyword ||
      u.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(u) && u.text === "undefined") ||
      (ts.isNumericLiteral(u) && Number(u.text) === 0)
    );
  };
  const collectConjuncts = (expr, out = []) => {
    const u = unwrapExpr(expr);
    if (!u) return out;
    if (
      ts.isBinaryExpression(u) &&
      u.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      collectConjuncts(u.left, out);
      collectConjuncts(u.right, out);
    } else {
      out.push(u);
    }
    return out;
  };

  let cur = node?.parent;
  while (cur && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
    if (ts.isIfStatement(cur) && cur.thenStatement) {
      const conjuncts = collectConjuncts(cur.expression);
      for (const conj of conjuncts) {
        // Form 1: `!flag` / `!this.flag` -> assigned in then-branch
        if (ts.isPrefixUnaryExpression(conj) && conj.operator === ts.SyntaxKind.ExclamationToken) {
          const targetKey = propChainText(conj.operand);
          if (targetKey) {
            let setsTarget = false;
            const walkThen = (n) => {
              if (setsTarget || !n || ts.isFunctionLike(n)) return;
              if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
                if (propChainText(n.left) === targetKey) {
                  setsTarget = true;
                  return;
                }
              }
              ts.forEachChild(n, walkThen);
            };
            walkThen(cur.thenStatement);
            if (setsTarget) return true;
          }
        }
        // Form 2: `obj.prop` (truthy guard) -> reset to false/null/undefined in then-branch
        // either directly (`obj.prop = false`) or via object-spread replacement (`obj = { ...obj, prop: false }`)
        if (ts.isPropertyAccessExpression(conj)) {
          const fullKey = propChainText(conj);
          const parentKey = propChainText(conj.expression);
          const propName = conj.name.text;
          if (fullKey && parentKey) {
            let resetsTarget = false;
            const walkThen = (n) => {
              if (resetsTarget || !n || ts.isFunctionLike(n)) return;
              if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
                const lhsKey = propChainText(n.left);
                if (lhsKey === fullKey && isFalsyResetLiteral(n.right)) {
                  resetsTarget = true;
                  return;
                }
                if (lhsKey === parentKey) {
                  const rhs = unwrapExpr(n.right);
                  if (rhs && ts.isObjectLiteralExpression(rhs)) {
                    for (const p of rhs.properties) {
                      if (
                        ts.isPropertyAssignment(p) &&
                        ts.isIdentifier(p.name) &&
                        p.name.text === propName &&
                        isFalsyResetLiteral(p.initializer)
                      ) {
                        resetsTarget = true;
                        return;
                      }
                    }
                  }
                }
              }
              ts.forEachChild(n, walkThen);
            };
            walkThen(cur.thenStatement);
            if (resetsTarget) return true;
          }
        }
      }
    }
    cur = cur.parent;
  }
  return false;
}

/**
 * Pure AST constant numeric range estimator for literals, unary +/- literals, and
 * ternary expressions (`cond ? 2 : 3` -> `{ min: 2, max: 3 }`).
 */
export function estimateStaticNumberRange(expr) {
  const u = unwrapExpr(expr);
  if (!u) return null;
  if (ts.isNumericLiteral(u)) {
    const v = Number(u.text);
    return Number.isFinite(v) ? { min: v, max: v } : null;
  }
  if (
    ts.isPrefixUnaryExpression(u) &&
    (u.operator === ts.SyntaxKind.MinusToken || u.operator === ts.SyntaxKind.PlusToken) &&
    ts.isNumericLiteral(u.operand)
  ) {
    const raw = Number(u.operand.text);
    const v = u.operator === ts.SyntaxKind.MinusToken ? -raw : raw;
    return Number.isFinite(v) ? { min: v, max: v } : null;
  }
  if (ts.isConditionalExpression(u)) {
    const t = estimateStaticNumberRange(u.whenTrue);
    const f = estimateStaticNumberRange(u.whenFalse);
    if (!t || !f) return null;
    return { min: Math.min(t.min, f.min), max: Math.max(t.max, f.max) };
  }
  return null;
}

/**
 * Pure AST check: true if `identName` is the loop variable of an enclosing `for (const x of iter)`
 * where every branch of `iter` produces bounded small arrays (e.g. `.map((m) => [m])`, or a
 * 1-element `[single]` branch when `node` is guarded by `if (existing)` from a fresh local Map).
 */
export function isForOfElementBoundedSmallArray(node, identName, maxElemLen = 8) {
  if (!node || !identName) return false;
  let loopNode = null;
  let cur = node.parent;
  while (cur && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
    if (
      ts.isForOfStatement(cur) &&
      ts.isVariableDeclarationList(cur.initializer) &&
      cur.initializer.declarations.length === 1 &&
      ts.isIdentifier(cur.initializer.declarations[0].name) &&
      cur.initializer.declarations[0].name.text === identName
    ) {
      loopNode = cur;
      break;
    }
    cur = cur.parent;
  }
  if (!loopNode) return false;

  // Find enclosing function/file scope to resolve `const iter = ...` and local Maps
  let scope = loopNode.parent;
  while (scope && !ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) {
    scope = scope.parent;
  }
  const constInits = new Map();
  if (scope) {
    const collectConsts = (n) => {
      if (!n) return;
      if (n !== scope && ts.isFunctionLike(n)) return;
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        constInits.set(n.name.text, unwrapExpr(n.initializer));
      }
      ts.forEachChild(n, collectConsts);
    };
    collectConsts(scope);
  }

  // Check if `node` is inside `if (existing)` where `existing = localMap.get(...)` and `localMap = new Map()`
  const isGuardedByFreshLocalMapHit = () => {
    let anc = node.parent;
    while (anc && anc !== loopNode && !ts.isFunctionLike(anc)) {
      if (ts.isIfStatement(anc)) {
        const cond = unwrapExpr(anc.expression);
        if (cond && ts.isIdentifier(cond)) {
          const condInit = constInits.get(cond.text);
          if (
            condInit &&
            ts.isCallExpression(condInit) &&
            ts.isPropertyAccessExpression(condInit.expression) &&
            condInit.expression.name.text === "get" &&
            ts.isIdentifier(unwrapExpr(condInit.expression.expression))
          ) {
            const mapName = unwrapExpr(condInit.expression.expression).text;
            const mapInit = constInits.get(mapName);
            if (
              mapInit &&
              ts.isNewExpression(mapInit) &&
              ts.isIdentifier(mapInit.expression) &&
              mapInit.expression.text === "Map"
            ) {
              return true;
            }
          }
        }
      }
      anc = anc.parent;
    }
    return false;
  };

  let iterExpr = unwrapExpr(loopNode.expression);
  if (iterExpr && ts.isIdentifier(iterExpr) && constInits.has(iterExpr.text)) {
    iterExpr = constInits.get(iterExpr.text);
  }
  if (!iterExpr) return false;

  const isSmallNonSpreadArrayLit = (e) => {
    const u = unwrapExpr(e);
    return (
      Boolean(u) &&
      ts.isArrayLiteralExpression(u) &&
      u.elements.length <= maxElemLen &&
      u.elements.every((el) => !ts.isSpreadElement(el))
    );
  };

  const isBranchBounded = (expr) => {
    const u = unwrapExpr(expr);
    if (!u) return false;
    if (ts.isConditionalExpression(u)) {
      return isBranchBounded(u.whenTrue) && isBranchBounded(u.whenFalse);
    }
    // `arr.map((x) => [x])`
    if (
      ts.isCallExpression(u) &&
      ts.isPropertyAccessExpression(u.expression) &&
      u.expression.name.text === "map" &&
      u.arguments.length >= 1
    ) {
      const cb = unwrapExpr(u.arguments[0]);
      if (cb && ts.isArrowFunction(cb) && !ts.isBlock(cb.body)) {
        return isSmallNonSpreadArrayLit(cb.body);
      }
    }
    if (ts.isArrayLiteralExpression(u)) {
      if (u.elements.every((el) => !ts.isSpreadElement(el) && isSmallNonSpreadArrayLit(el))) {
        return true;
      }
      // Single-element outer array `[single]` runs at most 1 iteration -> `if (localMap.get(...))` is unreachable
      if (
        u.elements.length === 1 &&
        !ts.isSpreadElement(u.elements[0]) &&
        isGuardedByFreshLocalMapHit()
      ) {
        return true;
      }
    }
    return false;
  };

  return isBranchBounded(iterExpr);
}

/**
 * Pure AST check: true if `identName` is narrowed to `null`, `undefined`, or a primitive
 * by an enclosing `if (identName === null)` / `if (typeof identName === "string" | "number" | "boolean")`.
 */
export function isNullOrPrimitiveNarrowed(node, identName) {
  if (!identName) return false;
  let cur = node?.parent;
  while (cur && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
    if (ts.isIfStatement(cur) && ts.isBinaryExpression(cur.expression)) {
      const op = cur.expression.operatorToken.kind;
      if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken) {
        const l = unwrapExpr(cur.expression.left);
        const r = unwrapExpr(cur.expression.right);
        const isNullishLit = (e) =>
          e &&
          (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined"));
        if (
          (ts.isIdentifier(l) && l.text === identName && isNullishLit(r)) ||
          (ts.isIdentifier(r) && r.text === identName && isNullishLit(l))
        ) {
          return true;
        }
        const isTypeofPrim = (a, b) =>
          ts.isTypeOfExpression(a) &&
          ts.isIdentifier(unwrapExpr(a.expression)) &&
          unwrapExpr(a.expression).text === identName &&
          ts.isStringLiteral(b) &&
          (b.text === "string" ||
            b.text === "number" ||
            b.text === "boolean" ||
            b.text === "undefined");
        if (isTypeofPrim(l, r) || isTypeofPrim(r, l)) return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

/**
 * Pure AST check: true if `sf` imports a non-React JSX/reactive framework
 * (`solid-js`, `vue`, `@vue/*`, `svelte`, `svelte/*`) and does NOT import `react`.
 */
export function isNonReactJsxFile(sf) {
  let hasReact = false;
  let hasNonReactFramework = false;
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const mod = stmt.moduleSpecifier.text;
      if (mod === "react" || mod.startsWith("react/")) hasReact = true;
      if (
        mod === "solid-js" ||
        mod.startsWith("solid-js/") ||
        mod === "vue" ||
        mod.startsWith("@vue/") ||
        mod === "svelte" ||
        mod.startsWith("svelte/")
      ) {
        hasNonReactFramework = true;
      }
    }
  }
  return hasNonReactFramework && !hasReact;
}

/**
 * Pure AST check: true if `spliceCall` (`queue.splice(0, head + 1)`) is an amortized
 * O(N) half-compaction inside an `if (... && head * 2 > queue.length) { ...; head = -1; }`.
 */
export function isAmortizedQueueCompactionSplice(spliceCall) {
  if (!spliceCall || !ts.isCallExpression(spliceCall) || spliceCall.arguments.length !== 2) {
    return false;
  }
  const arg0 = unwrapExpr(spliceCall.arguments[0]);
  if (!arg0 || !ts.isNumericLiteral(arg0) || Number(arg0.text) !== 0) return false;
  let cur = spliceCall.parent;
  while (cur && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
    if (ts.isIfStatement(cur) && cur.thenStatement) {
      let hasHalfComparison = false;
      const headVars = new Set();
      const scanCond = (n) => {
        if (!n) return;
        if (
          ts.isBinaryExpression(n) &&
          (n.operatorToken.kind === ts.SyntaxKind.GreaterThanToken ||
            n.operatorToken.kind === ts.SyntaxKind.GreaterThanEqualsToken)
        ) {
          const l = unwrapExpr(n.left);
          const r = unwrapExpr(n.right);
          // `head * 2 > queue.length`
          if (
            l &&
            ts.isBinaryExpression(l) &&
            l.operatorToken.kind === ts.SyntaxKind.AsteriskToken &&
            r &&
            ts.isPropertyAccessExpression(r) &&
            r.name.text === "length"
          ) {
            hasHalfComparison = true;
            if (ts.isIdentifier(unwrapExpr(l.left))) headVars.add(unwrapExpr(l.left).text);
            if (ts.isIdentifier(unwrapExpr(l.right))) headVars.add(unwrapExpr(l.right).text);
          }
          // `head > queue.length / 2` or `head > queue.length >> 1`
          if (
            l &&
            ts.isIdentifier(l) &&
            r &&
            ts.isBinaryExpression(r) &&
            (r.operatorToken.kind === ts.SyntaxKind.SlashToken ||
              r.operatorToken.kind === ts.SyntaxKind.GreaterThanGreaterThanToken)
          ) {
            hasHalfComparison = true;
            headVars.add(l.text);
          }
        }
        ts.forEachChild(n, scanCond);
      };
      scanCond(cur.expression);
      if (hasHalfComparison && headVars.size > 0) {
        let resetsHead = false;
        const scanThen = (n) => {
          if (resetsHead || !n || ts.isFunctionLike(n)) return;
          if (
            ts.isBinaryExpression(n) &&
            n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isIdentifier(n.left) &&
            headVars.has(n.left.text)
          ) {
            const rv = estimateStaticNumberRange(n.right);
            if (rv && rv.min >= -1 && rv.max <= 0) {
              resetsHead = true;
              return;
            }
          }
          ts.forEachChild(n, scanThen);
        };
        scanThen(cur.thenStatement);
        if (resetsHead) return true;
      }
    }
    if (isLoopNode(cur)) break;
    cur = cur.parent;
  }
  return false;
}

/**
 * Pure AST check: true if an `.indexOf(...)` / `.lastIndexOf(...)` call's result is used
 * as the shift amount in a 32-bit bitmask shift (`1 << bit`), mathematically bounding the
 * scanned array to <= 31 elements.
 */
export function isBitmaskShiftIndexUse(callNode) {
  if (!callNode) return false;
  // Direct `1 << arr.indexOf(x)`
  if (
    callNode.parent &&
    ts.isBinaryExpression(callNode.parent) &&
    callNode.parent.operatorToken.kind === ts.SyntaxKind.LessThanLessThanToken &&
    callNode.parent.right === callNode
  ) {
    return true;
  }
  // Assigned to a local `const bit = arr.lastIndexOf(x)` and shifted in the same block
  let varName = null;
  if (
    callNode.parent &&
    ts.isVariableDeclaration(callNode.parent) &&
    ts.isIdentifier(callNode.parent.name)
  ) {
    varName = callNode.parent.name.text;
  }
  if (!varName) return false;
  let block = callNode.parent;
  while (block && !ts.isBlock(block) && !ts.isFunctionLike(block) && !ts.isSourceFile(block)) {
    block = block.parent;
  }
  if (!block) return false;
  let usedInShift = false;
  const walk = (n) => {
    if (usedInShift || !n || ts.isFunctionLike(n)) return;
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.LessThanLessThanToken &&
      ts.isIdentifier(unwrapExpr(n.right)) &&
      unwrapExpr(n.right).text === varName
    ) {
      usedInShift = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(block);
  return usedInShift;
}

/**
 * Pure AST check: true if a top-level `ImportDeclaration`'s imported binding is invoked
 * unconditionally at module top-level (outside any `if`/`switch`/function) AND the module
 * has no `--help` / `--version` flag check or subcommand `switch` router.
 */
export function isImportedBindingUsedUnconditionallyAtTopLevel(sf, importDecl) {
  if (!sf || !importDecl || !importDecl.importClause) return false;
  const importedNames = new Set();
  if (importDecl.importClause.name) importedNames.add(importDecl.importClause.name.text);
  const nb = importDecl.importClause.namedBindings;
  if (nb && ts.isNamedImports(nb)) {
    for (const el of nb.elements) importedNames.add(el.name.text);
  } else if (nb && ts.isNamespaceImport(nb)) {
    importedNames.add(nb.name.text);
  }
  if (importedNames.size === 0) return false;

  // If the file checks `--help` or `--version`, deferring heavy imports helps those fast paths
  let hasFastFlagOrRouter = false;
  const scanFlags = (n) => {
    if (hasFastFlagOrRouter || !n) return;
    if (
      ts.isStringLiteral(n) &&
      (n.text === "--help" || n.text === "-h" || n.text === "--version" || n.text === "-v")
    ) {
      hasFastFlagOrRouter = true;
      return;
    }
    ts.forEachChild(n, scanFlags);
  };
  scanFlags(sf);
  if (hasFastFlagOrRouter) return false;

  let usedAtTopLevel = false;
  const scanTopLevelStmt = (n) => {
    if (usedAtTopLevel || !n) return;
    if (
      ts.isFunctionLike(n) ||
      ts.isIfStatement(n) ||
      ts.isSwitchStatement(n) ||
      ts.isConditionalExpression(n)
    ) {
      return;
    }
    if (ts.isIdentifier(n) && importedNames.has(n.text)) {
      const p = n.parent;
      if (!(p && ts.isPropertyAccessExpression(p) && p.name === n)) {
        usedAtTopLevel = true;
        return;
      }
    }
    ts.forEachChild(n, scanTopLevelStmt);
  };
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) continue;
    scanTopLevelStmt(stmt);
    if (usedAtTopLevel) return true;
  }
  return false;
}

/**
 * Pure AST check: true if `callNode` has an object-literal argument containing
 * `<propName>: <expectedString>` (case-insensitive string match), e.g. `fetch(url, { method: "HEAD" })`.
 */
export function hasObjectArgStringProp(callNode, propName, expectedValue) {
  if (!callNode || !ts.isCallExpression(callNode)) return false;
  const target = expectedValue.toLowerCase();
  for (const arg of callNode.arguments) {
    const u = unwrapExpr(arg);
    if (!u || !ts.isObjectLiteralExpression(u)) continue;
    for (const p of u.properties) {
      if (
        ts.isPropertyAssignment(p) &&
        ((ts.isIdentifier(p.name) && p.name.text === propName) ||
          (ts.isStringLiteral(p.name) && p.name.text === propName))
      ) {
        const val = unwrapExpr(p.initializer);
        if (
          val &&
          (ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val)) &&
          val.text.toLowerCase() === target
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Pure AST check: true if `varName` is assigned a fresh non-spread value (`varName = fn(...)`)
 * elsewhere inside `loopNode.statement` (meaning `varName = { ...varName, ... }` does not
 * accumulate keys across iterations).
 */
export function isVarReassignedNonSpreadInLoop(loopNode, varName, excludeAssign) {
  if (!loopNode || !loopNode.statement || !varName) return false;
  let found = false;
  const walk = (n) => {
    if (found || !n) return;
    if (n !== loopNode && ts.isFunctionLike(n)) return;
    if (
      n !== excludeAssign &&
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(n.left) &&
      n.left.text === varName
    ) {
      const rhs = unwrapExpr(n.right);
      const spreadsSelf =
        rhs &&
        ts.isObjectLiteralExpression(rhs) &&
        rhs.properties.some(
          (p) =>
            ts.isSpreadAssignment(p) &&
            ts.isIdentifier(unwrapExpr(p.expression)) &&
            unwrapExpr(p.expression).text === varName,
        );
      if (!spreadsSelf) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(loopNode.statement);
  return found;
}

/**
 * Pure AST check: true if `spreadAssign` (`acc = { ...acc, ...patch }`) inside `loopNode`
 * merges only `acc` and a loop-invariant outer object `patch` inside an `if` guard comparing
 * `acc` against `patch` (one-shot whole-patch merge, not per-key O(N^2) accumulation).
 */
export function isOneShotWholePatchMergeInLoop(loopNode, accName, spreadAssign) {
  if (!loopNode || !spreadAssign || !ts.isObjectLiteralExpression(spreadAssign.right)) {
    return false;
  }
  const loopLocals = collectLoopLocalNames(loopNode);
  const outerPatches = [];
  for (const p of spreadAssign.right.properties) {
    if (!ts.isSpreadAssignment(p)) return false;
    const target = unwrapExpr(p.expression);
    if (!target || !ts.isIdentifier(target)) return false;
    if (target.text === accName) continue;
    if (loopLocals.has(target.text)) return false;
    outerPatches.push(target.text);
  }
  if (outerPatches.length !== 1) return false;
  const patchName = outerPatches[0];
  let cur = spreadAssign.parent;
  while (cur && cur !== loopNode && !ts.isFunctionLike(cur)) {
    if (ts.isIfStatement(cur)) {
      let mentionsAcc = false;
      let mentionsPatch = false;
      const scanCond = (n) => {
        if (!n) return;
        if (ts.isIdentifier(n)) {
          if (n.text === accName) mentionsAcc = true;
          if (n.text === patchName) mentionsPatch = true;
        }
        ts.forEachChild(n, scanCond);
      };
      scanCond(cur.expression);
      if (mentionsAcc && mentionsPatch) return true;
    }
    cur = cur.parent;
  }
  return false;
}

const DESCRIPTOR_META_PROPS = new Set(["get", "set", "enumerable", "writable", "configurable"]);
const DESCRIPTOR_IN_KEYS = new Set([
  "value",
  "get",
  "set",
  "enumerable",
  "writable",
  "configurable",
]);

/**
 * Pure AST check: true if `Object.getOwnPropertyDescriptor(...)`'s result is inspected
 * for PropertyDescriptor metadata (`'value' in desc`, `desc.enumerable`, `desc.get`, etc.),
 * which `Object.hasOwn` cannot replace.
 */
export function isDescriptorMetadataInspected(callNode) {
  if (!callNode || !callNode.parent || !ts.isVariableDeclaration(callNode.parent)) return false;
  if (!ts.isIdentifier(callNode.parent.name)) return false;
  const varName = callNode.parent.name.text;
  let block = callNode.parent;
  while (block && !ts.isBlock(block) && !ts.isFunctionLike(block) && !ts.isSourceFile(block)) {
    block = block.parent;
  }
  if (!block) return false;
  let inspected = false;
  const walk = (n) => {
    if (inspected || !n || ts.isFunctionLike(n)) return;
    if (
      ts.isPropertyAccessExpression(n) &&
      ts.isIdentifier(unwrapExpr(n.expression)) &&
      unwrapExpr(n.expression).text === varName &&
      DESCRIPTOR_META_PROPS.has(n.name.text)
    ) {
      inspected = true;
      return;
    }
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.InKeyword &&
      ts.isStringLiteral(unwrapExpr(n.left)) &&
      DESCRIPTOR_IN_KEYS.has(unwrapExpr(n.left).text) &&
      ts.isIdentifier(unwrapExpr(n.right)) &&
      unwrapExpr(n.right).text === varName
    ) {
      inspected = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(block);
  return inspected;
}

/**
 * Pure AST check: true if `callNode` is the TypeScript CJS dynamic-import escape hatch
 * `eval(\`import(...)\`)` or `eval("import(...)")`.
 */
export function isDynamicImportEvalCall(callNode) {
  if (!callNode || !ts.isCallExpression(callNode)) return false;
  if (!ts.isIdentifier(callNode.expression) || callNode.expression.text !== "eval") return false;
  const arg0 = callNode.arguments[0];
  if (!arg0) return false;
  if (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) {
    return arg0.text.trimStart().startsWith("import(");
  }
  if (ts.isTemplateExpression(arg0)) {
    return arg0.head.text.trimStart().startsWith("import(");
  }
  return false;
}
