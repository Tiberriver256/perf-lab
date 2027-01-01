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
 * `if (!this.flag) { ...; this.flag = ...; }` or `if (!flag) { ...; flag = ...; }`.
 */
export function isInsideOneShotLatch(node) {
  let cur = node?.parent;
  while (cur && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
    if (
      ts.isIfStatement(cur) &&
      ts.isPrefixUnaryExpression(cur.expression) &&
      cur.expression.operator === ts.SyntaxKind.ExclamationToken
    ) {
      const target = unwrapExpr(cur.expression.operand);
      const targetKey = ts.isIdentifier(target)
        ? target.text
        : ts.isPropertyAccessExpression(target) &&
            target.expression.kind === ts.SyntaxKind.ThisKeyword
          ? `this.${target.name.text}`
          : null;
      if (targetKey && cur.thenStatement) {
        let setsTarget = false;
        const walkThen = (n) => {
          if (setsTarget || !n || ts.isFunctionLike(n)) return;
          if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            const lhs = unwrapExpr(n.left);
            const lhsKey = ts.isIdentifier(lhs)
              ? lhs.text
              : ts.isPropertyAccessExpression(lhs) &&
                  lhs.expression.kind === ts.SyntaxKind.ThisKeyword
                ? `this.${lhs.name.text}`
                : null;
            if (lhsKey === targetKey) {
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
    cur = cur.parent;
  }
  return false;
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
 * Pure AST check: true if `sf` imports a non-React JSX framework (`solid-js`, `vue`, `@vue/*`)
 * and does NOT import `react`.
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
        mod.startsWith("@vue/")
      ) {
        hasNonReactFramework = true;
      }
    }
  }
  return hasNonReactFramework && !hasReact;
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
