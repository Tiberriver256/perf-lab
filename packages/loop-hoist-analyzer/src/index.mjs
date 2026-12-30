import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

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

const ARRAY_ITER_METHODS = new Set([
  "map",
  "forEach",
  "filter",
  "flatMap",
  "some",
  "every",
  "reduce",
]);

const MUTATING_METHODS = new Set([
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

const HOISTABLE_EXACT_FULL = new Set([
  "Object.keys",
  "Object.entries",
  "Object.values",
  "Object.getOwnPropertyNames",
]);

const HOISTABLE_NAME_RE =
  /^(getSettings|getConfig|get[A-Z]\w*Ids|(?:load|read|compile|build|parse|prepare|resolve|compute|fetch|query)(?:[A-Z_]\w*)?)$/;

const LOOP_BUILTIN_DIRECT = new Set(["TextEncoder", "TextDecoder", "RegExp"]);
const LOOP_BUILTIN_INTL = new Set(["DateTimeFormat", "NumberFormat", "Collator", "PluralRules"]);

const COLD_INTL_CTORS = new Set(["DateTimeFormat", "NumberFormat", "Collator"]);

const COLD_FN_NAME_RE = /(Error|Fallback|Failure|Exception|Panic|Crash|Diagnos)/i;
const COLD_IF_COND_RE =
  /\b(err|error|ex|exception|fault|failure|failed)\b|!\s*\w+\.ok\b|\.status\s*>=\s*400/;

const RETRY_VAR_RE = /^(attempt|attempts|retry|retries|tryCount|tries)$/i;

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

function isArrayIterCallback(fnNode) {
  if (!ts.isArrowFunction(fnNode) && !ts.isFunctionExpression(fnNode)) return false;
  const p = fnNode.parent;
  if (!p || !ts.isCallExpression(p)) return false;
  if (p.arguments[0] !== fnNode) return false;
  if (!ts.isPropertyAccessExpression(p.expression)) return false;
  return ARRAY_ITER_METHODS.has(p.expression.name.text);
}

function collectBindingNames(binding, out) {
  if (!binding) return;
  if (ts.isIdentifier(binding)) {
    out.add(binding.text);
  } else if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

function getRootIdentifier(expr) {
  let cur = expr;
  while (cur) {
    if (ts.isIdentifier(cur)) return cur.text;
    if (cur.kind === ts.SyntaxKind.ThisKeyword) return "this";
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      cur = cur.expression;
    } else if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isNonNullExpression(cur)
    ) {
      cur = cur.expression;
    } else {
      return null;
    }
  }
  return null;
}

function isAssignmentOp(kind) {
  return (
    kind === ts.SyntaxKind.EqualsToken ||
    kind === ts.SyntaxKind.PlusEqualsToken ||
    kind === ts.SyntaxKind.MinusEqualsToken ||
    kind === ts.SyntaxKind.AsteriskEqualsToken ||
    kind === ts.SyntaxKind.SlashEqualsToken ||
    kind === ts.SyntaxKind.PercentEqualsToken ||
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

function collectLoopVariantVars(loopNode) {
  const variant = new Set();

  if (ts.isForStatement(loopNode)) {
    if (loopNode.initializer) {
      if (ts.isVariableDeclarationList(loopNode.initializer)) {
        for (const decl of loopNode.initializer.declarations) {
          collectBindingNames(decl.name, variant);
        }
      } else {
        collectMutations(loopNode.initializer, variant, loopNode);
      }
    }
    if (loopNode.incrementor) {
      collectMutations(loopNode.incrementor, variant, loopNode);
    }
    collectMutations(loopNode.statement, variant, loopNode);
  } else if (ts.isForOfStatement(loopNode) || ts.isForInStatement(loopNode)) {
    if (ts.isVariableDeclarationList(loopNode.initializer)) {
      for (const decl of loopNode.initializer.declarations) {
        collectBindingNames(decl.name, variant);
      }
    } else {
      const root = getRootIdentifier(loopNode.initializer);
      if (root) variant.add(root);
    }
    collectMutations(loopNode.statement, variant, loopNode);
  } else if (ts.isWhileStatement(loopNode) || ts.isDoStatement(loopNode)) {
    collectMutations(loopNode.expression, variant, loopNode);
    collectMutations(loopNode.statement, variant, loopNode);
  } else if (ts.isArrowFunction(loopNode) || ts.isFunctionExpression(loopNode)) {
    for (const param of loopNode.parameters) {
      collectBindingNames(param.name, variant);
    }
    collectMutations(loopNode.body, variant, loopNode);
  }

  return variant;
}

function collectMutations(node, variant, rootLoop) {
  if (!node) return;
  function walk(n) {
    if (n !== rootLoop && ts.isFunctionLike(n) && !isArrayIterCallback(n)) return;

    if (ts.isVariableDeclaration(n)) {
      collectBindingNames(n.name, variant);
    } else if (ts.isBinaryExpression(n) && isAssignmentOp(n.operatorToken.kind)) {
      const root = getRootIdentifier(n.left);
      if (root) variant.add(root);
    } else if (
      (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
      (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      const root = getRootIdentifier(n.operand);
      if (root) variant.add(root);
    } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      if (MUTATING_METHODS.has(n.expression.name.text)) {
        const root = getRootIdentifier(n.expression.expression);
        if (root) variant.add(root);
      }
    }

    ts.forEachChild(n, walk);
  }
  walk(node);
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
    } else if (ts.isYieldExpression(n)) {
      invariant = false;
      return;
    } else if (ts.isCallExpression(n)) {
      if (isStatefulCall(n, sf)) {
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

function isHoistableCallee(info) {
  if (!info) return false;
  if (HOISTABLE_EXACT_FULL.has(info.full)) return true;
  if (info.full.startsWith("Intl.")) return true;
  if (HOISTABLE_NAME_RE.test(info.method)) return true;
  return false;
}

function isRetryLoop(loopNode, variantVars) {
  for (const v of variantVars) {
    if (RETRY_VAR_RE.test(v)) return true;
  }
  return false;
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

function isPollingOrRetryLoop(loopNode, variantVars, fnName, sf) {
  if (isRetryLoop(loopNode, variantVars)) return true;
  if (/^(waitFor|poll|retry|watch|acquire)/i.test(fnName) || /Retry$/i.test(fnName)) return true;
  if (ts.isWhileStatement(loopNode) || ts.isDoStatement(loopNode)) return true;
  const bodyText = loopNode.getText(sf);
  if (/\b(sleep|delay|setTimeout|backoff|attempt|retries|maxAttempts|deadline)\b/i.test(bodyText)) {
    return true;
  }
  return false;
}

function checkInvariantCallExpr(
  callExpr,
  loopNode,
  variantVars,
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

  const info = getCalleeInfo(callExpr, sf);
  if (!info) return;
  if (isStatefulCall(callExpr, sf)) return;
  if (!isHoistableCallee(info)) return;

  const isAwaited = ts.isAwaitExpression(callExpr.parent);
  const fnName = getEnclosingFnName(callExpr, sf);
  // Skip awaited calls inside polling / wait / retry loops (re-fetching is the purpose of the loop)
  if (isAwaited && isPollingOrRetryLoop(loopNode, variantVars, fnName, sf)) return;
  if (/^fetch/i.test(info.method) && isRetryLoop(loopNode, variantVars)) return;

  // Check receiver invariance
  if (info.receiver && !isExpressionInvariant(info.receiver, variantVars, sf)) return;

  // Check all arguments invariance
  for (const arg of callExpr.arguments) {
    if (!isExpressionInvariant(arg, variantVars, sf)) return;
  }

  reportedNodes.add(callExpr.pos);
  const severity = isAwaited ? "high" : "medium";
  const score = isAwaited ? 92 : 84;

  findings.push({
    rule: "loop-invariant-call",
    severity,
    score,
    file: relFile,
    line: getLine(sf, callExpr),
    fn: fnName,
    message: `Loop-invariant call \`${isAwaited ? "await " : ""}${info.full}(...)\` does not depend on loop state; hoist before the loop`,
  });
}

function inspectLoop(loopNode, sf, relFile, findings, reportedNodes) {
  const variantVars = collectLoopVariantVars(loopNode);

  function walkBody(n) {
    if (n !== loopNode && ts.isFunctionLike(n) && !isArrayIterCallback(n)) return;

    if (ts.isNewExpression(n)) {
      checkBuiltinNewExpr(n, variantVars, sf, relFile, findings, reportedNodes);
    } else if (ts.isCallExpression(n)) {
      checkInvariantCallExpr(n, loopNode, variantVars, sf, relFile, findings, reportedNodes);
    }

    ts.forEachChild(n, walkBody);
  }

  if (ts.isForStatement(loopNode)) {
    if (loopNode.condition) walkBody(loopNode.condition);
    walkBody(loopNode.statement);
  } else if (ts.isForOfStatement(loopNode) || ts.isForInStatement(loopNode)) {
    walkBody(loopNode.statement);
  } else if (ts.isWhileStatement(loopNode) || ts.isDoStatement(loopNode)) {
    walkBody(loopNode.statement);
  } else if (ts.isArrowFunction(loopNode) || ts.isFunctionExpression(loopNode)) {
    walkBody(loopNode.body);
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

    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, getScriptKind(file));
    const relFile = path.relative(rootDir, file);
    const reportedNodes = new Set();

    function walk(node) {
      if (
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node) ||
        isArrayIterCallback(node)
      ) {
        inspectLoop(node, sf, relFile, findings, reportedNodes);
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
