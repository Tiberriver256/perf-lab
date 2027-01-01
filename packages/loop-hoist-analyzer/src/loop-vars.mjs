import ts from "typescript";

export const ARRAY_ITER_METHODS = new Set([
  "map",
  "forEach",
  "filter",
  "flatMap",
  "some",
  "every",
  "reduce",
  "reduceRight",
  "find",
  "findIndex",
]);

export const MUTATING_METHODS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
  "set",
  "add",
  "delete",
  "clear",
]);

const MONADIC_COMBINATOR_RECEIVERS = new Set([
  "Effect",
  "Option",
  "Either",
  "Result",
  "Layer",
  "Exit",
  "Cause",
  "Schema",
  "Deferred",
  "Fiber",
  "Context",
]);

export function isArrayIterCallback(fnNode) {
  if (!ts.isArrowFunction(fnNode) && !ts.isFunctionExpression(fnNode)) return false;
  const p = fnNode.parent;
  if (!p || !ts.isCallExpression(p)) return false;
  if (p.arguments[0] !== fnNode) return false;
  if (!ts.isPropertyAccessExpression(p.expression)) return false;
  // Skip monadic single-value combinators like `Effect.map(...)`, `Effect.flatMap(...)`, `Option.map(...)`
  if (
    ts.isIdentifier(p.expression.expression) &&
    MONADIC_COMBINATOR_RECEIVERS.has(p.expression.expression.text)
  ) {
    return false;
  }
  return ARRAY_ITER_METHODS.has(p.expression.name.text);
}

export function isAssignmentOp(kind) {
  return (
    kind === ts.SyntaxKind.EqualsToken ||
    kind === ts.SyntaxKind.PlusEqualsToken ||
    kind === ts.SyntaxKind.MinusEqualsToken ||
    kind === ts.SyntaxKind.AsteriskEqualsToken ||
    kind === ts.SyntaxKind.SlashEqualsToken ||
    kind === ts.SyntaxKind.PercentEqualsToken ||
    kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken ||
    kind === ts.SyntaxKind.AmpersandEqualsToken ||
    kind === ts.SyntaxKind.BarEqualsToken ||
    kind === ts.SyntaxKind.CaretEqualsToken ||
    kind === ts.SyntaxKind.LessThanLessThanEqualsToken ||
    kind === ts.SyntaxKind.GreaterThanGreaterThanEqualsToken ||
    kind === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken ||
    kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
    kind === ts.SyntaxKind.BarBarEqualsToken ||
    kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken
  );
}

export function getRootIdentifier(expr) {
  let cur = expr;
  while (cur) {
    if (ts.isIdentifier(cur)) return cur.text;
    if (cur.kind === ts.SyntaxKind.ThisKeyword) return "this";
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      cur = cur.expression;
    } else if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur)
    ) {
      cur = cur.expression;
    } else {
      return null;
    }
  }
  return null;
}

/**
 * Recursively collects all identifier names bound by a variable declaration,
 * destructuring binding pattern, parameter, or destructuring assignment target.
 */
export function collectBindingNames(binding, out = new Set()) {
  if (!binding) return out;
  if (ts.isIdentifier(binding)) {
    out.add(binding.text);
  } else if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  } else if (ts.isVariableDeclarationList(binding)) {
    for (const decl of binding.declarations) collectBindingNames(decl.name, out);
  } else if (
    ts.isBinaryExpression(binding) &&
    binding.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    collectBindingNames(binding.left, out);
  } else if (ts.isArrayLiteralExpression(binding)) {
    for (const el of binding.elements) {
      if (ts.isSpreadElement(el)) collectBindingNames(el.expression, out);
      else collectBindingNames(el, out);
    }
  } else if (ts.isObjectLiteralExpression(binding)) {
    for (const prop of binding.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) out.add(prop.name.text);
      else if (ts.isPropertyAssignment(prop)) collectBindingNames(prop.initializer, out);
      else if (ts.isSpreadAssignment(prop)) collectBindingNames(prop.expression, out);
    }
  } else if (ts.isParenthesizedExpression(binding)) {
    collectBindingNames(binding.expression, out);
  }
  return out;
}

export function collectParamNames(fnNode, out = new Set()) {
  if (!fnNode?.parameters) return out;
  for (const param of fnNode.parameters) {
    collectBindingNames(param.name, out);
  }
  return out;
}

/**
 * Shared helper that collects every variable name that changes or is bound
 * inside a loop (for / for-of / for-in / while / do-while / array iterator callback):
 * - All loop header bindings (including destructuring patterns like `for (const [k, v] of ...)`)
 * - All variables declared inside the loop body (when `includeLocals` is true)
 * - All variables assigned/reassigned or updated (`=`, `+=`, `++`, `--`, destructuring assign)
 * - All receivers of mutating methods (`.push`, `.set`, etc., when `includeMutatingMethods` is true)
 * - All parameters of nested callbacks/functions walked inside the loop (when `includeNestedCallbackParams` is true)
 */
export function collectLoopVariantVars(
  loopNode,
  {
    includeLocals = true,
    includeMutatingMethods = true,
    includeNestedCallbackParams = true,
    includeConditionIds = false,
  } = {},
) {
  const variant = new Set();

  function recordAssignmentTarget(lhs) {
    const root = getRootIdentifier(lhs);
    if (root) {
      variant.add(root);
    } else if (ts.isArrayLiteralExpression(lhs) || ts.isObjectLiteralExpression(lhs)) {
      collectBindingNames(lhs, variant);
    }
  }

  function walkMutations(node) {
    if (!node) return;
    if (node !== loopNode && ts.isFunctionLike(node)) {
      if (isArrayIterCallback(node)) {
        if (includeNestedCallbackParams) {
          collectParamNames(node, variant);
        }
      } else {
        // Non-iterator nested callback (e.g. setTimeout / event listener / helper):
        // do not treat its internal mutations as mutating the outer loop unless needed,
        // but if caller wants nested callback params we stop here without descending.
        return;
      }
    }

    if (includeLocals && ts.isVariableDeclaration(node)) {
      collectBindingNames(node.name, variant);
    } else if (ts.isBinaryExpression(node) && isAssignmentOp(node.operatorToken.kind)) {
      recordAssignmentTarget(node.left);
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken ||
        node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      const root = getRootIdentifier(node.operand);
      if (root) variant.add(root);
    } else if (
      includeMutatingMethods &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      if (MUTATING_METHODS.has(node.expression.name.text)) {
        const root = getRootIdentifier(node.expression.expression);
        if (root) variant.add(root);
      }
    }

    ts.forEachChild(node, walkMutations);
  }

  if (ts.isForStatement(loopNode)) {
    if (loopNode.initializer) {
      if (ts.isVariableDeclarationList(loopNode.initializer)) {
        collectBindingNames(loopNode.initializer, variant);
      } else {
        walkMutations(loopNode.initializer);
      }
    }
    if (loopNode.incrementor) {
      walkMutations(loopNode.incrementor);
    }
    walkMutations(loopNode.statement);
  } else if (ts.isForOfStatement(loopNode) || ts.isForInStatement(loopNode)) {
    if (ts.isVariableDeclarationList(loopNode.initializer)) {
      collectBindingNames(loopNode.initializer, variant);
    } else {
      recordAssignmentTarget(loopNode.initializer);
    }
    walkMutations(loopNode.statement);
  } else if (ts.isWhileStatement(loopNode) || ts.isDoStatement(loopNode)) {
    if (includeConditionIds && loopNode.expression) {
      function collectCondIds(n) {
        if (ts.isIdentifier(n)) {
          const p = n.parent;
          if (!(p && ts.isPropertyAccessExpression(p) && p.name === n)) {
            variant.add(n.text);
          }
        }
        ts.forEachChild(n, collectCondIds);
      }
      collectCondIds(loopNode.expression);
    }
    walkMutations(loopNode.expression);
    walkMutations(loopNode.statement);
  } else if (ts.isArrowFunction(loopNode) || ts.isFunctionExpression(loopNode)) {
    collectParamNames(loopNode, variant);
    walkMutations(loopNode.body);
  }

  return variant;
}
