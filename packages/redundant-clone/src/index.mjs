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

const ASSIGNMENT_OPS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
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
  "delete",
  "clear",
  "add",
  "append",
  "setTime",
  "setFullYear",
  "setMonth",
  "setDate",
  "setHours",
  "setMinutes",
  "setSeconds",
  "setMilliseconds",
  "setUTCFullYear",
  "setUTCMonth",
  "setUTCDate",
  "setUTCHours",
  "setUTCMinutes",
  "setUTCSeconds",
  "setUTCMilliseconds",
]);

const MUTATING_HELPER_RE =
  /(mutate|update|set[A-Z]|patch|merge|assign|apply|normalize|sort|shuffle|fill|splice|insert|remove|delete|append|prepend|push|pop|clear|reset|init|populate|enrich|attach|bind|inject|rewrite|modify|edit|swap|reverse|increment|decrement|hydrate|scrub|redact|strip|sanitize)/i;

const FRESH_PARSE_CALLEES = new Set([
  "JSON.parse",
  "yaml.parse",
  "YAML.parse",
  "toml.parse",
  "TOML.parse",
  "structuredClone",
]);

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

function getRootIdentifier(node) {
  let cur = unwrapExpr(node);
  while (cur) {
    if (ts.isIdentifier(cur)) return cur.text;
    if (ts.isPropertyAccessExpression(cur)) cur = unwrapExpr(cur.expression);
    else if (ts.isElementAccessExpression(cur)) cur = unwrapExpr(cur.expression);
    else return null;
  }
  return null;
}

function getCloneInfo(node, sf) {
  const u = unwrapExpr(node);
  if (!ts.isCallExpression(u) || u.arguments.length === 0) return null;

  const callee = unwrapExpr(u.expression);
  if (ts.isIdentifier(callee) && callee.text === "structuredClone") {
    return { kind: "structuredClone", callNode: u, arg: unwrapExpr(u.arguments[0]) };
  }

  if (ts.isPropertyAccessExpression(callee) && callee.getText(sf) === "JSON.parse") {
    const inner = unwrapExpr(u.arguments[0]);
    if (
      ts.isCallExpression(inner) &&
      inner.arguments.length >= 1 &&
      ts.isPropertyAccessExpression(unwrapExpr(inner.expression)) &&
      unwrapExpr(inner.expression).getText(sf) === "JSON.stringify"
    ) {
      return {
        kind: "JSON.parse(JSON.stringify(...))",
        callNode: u,
        arg: unwrapExpr(inner.arguments[0]),
      };
    }
  }

  return null;
}

function isPrimitiveLiteral(node) {
  const u = unwrapExpr(node);
  if (
    ts.isStringLiteral(u) ||
    ts.isNumericLiteral(u) ||
    ts.isBigIntLiteral(u) ||
    ts.isNoSubstitutionTemplateLiteral(u) ||
    u.kind === ts.SyntaxKind.TrueKeyword ||
    u.kind === ts.SyntaxKind.FalseKeyword ||
    u.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(u) && u.text === "undefined")
  ) {
    return true;
  }
  if (ts.isPrefixUnaryExpression(u) && ts.isNumericLiteral(u.operand)) return true;
  return false;
}

/**
 * Returns a description of why `node` produces a completely fresh, unshared object graph,
 * or null if it might contain shared external references.
 */
function classifyFreshExpression(node, sf) {
  const u = unwrapExpr(node);

  if (ts.isCallExpression(u)) {
    const callee = unwrapExpr(u.expression);
    const full = callee.getText(sf);
    if (FRESH_PARSE_CALLEES.has(full)) {
      return `${full}(...)`;
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text;
      if (method === "json" && u.arguments.length === 0) {
        return `${callee.expression.getText(sf)}.json()`;
      }
      if (method === "parse" && /(json|yaml|toml|ini|xml)/i.test(callee.expression.getText(sf))) {
        return `${full}(...)`;
      }
    }
    return null;
  }

  if (ts.isObjectLiteralExpression(u)) {
    for (const prop of u.properties) {
      if (ts.isSpreadAssignment(prop)) return null;
      if (ts.isShorthandPropertyAssignment(prop)) return null;
      if (ts.isPropertyAssignment(prop)) {
        const val = unwrapExpr(prop.initializer);
        if (!isPrimitiveLiteral(val) && !classifyFreshExpression(val, sf)) {
          return null;
        }
      } else {
        return null;
      }
    }
    return "object literal";
  }

  if (ts.isArrayLiteralExpression(u)) {
    for (const el of u.elements) {
      if (ts.isSpreadElement(el)) return null;
      if (!isPrimitiveLiteral(el) && !classifyFreshExpression(el, sf)) {
        return null;
      }
    }
    return "array literal";
  }

  return null;
}

function getLoopDepthRelativeTo(node, ancestor) {
  let depth = 0;
  let cur = node.parent;
  while (cur && cur !== ancestor) {
    if (
      ts.isForStatement(cur) ||
      ts.isForOfStatement(cur) ||
      ts.isForInStatement(cur) ||
      ts.isWhileStatement(cur) ||
      ts.isDoStatement(cur)
    ) {
      depth++;
    }
    cur = cur.parent;
  }
  return depth;
}

function isLoopNode(node) {
  return (
    ts.isForStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node)
  );
}

/**
 * Finds the enclosing lexical block (Block or SourceFile) for a variable declaration.
 */
function getEnclosingBlock(declNode) {
  let cur = declNode.parent;
  while (cur) {
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) return cur;
    cur = cur.parent;
  }
  return null;
}

const READONLY_CALLEES = new Set([
  "console.log",
  "console.info",
  "console.warn",
  "console.error",
  "console.debug",
  "console.trace",
  "console.dir",
  "console.table",
  "JSON.stringify",
  "Object.keys",
  "Object.values",
  "Object.entries",
  "Object.getOwnPropertyNames",
  "Object.getPrototypeOf",
  "Object.isFrozen",
  "Object.isSealed",
  "Object.hasOwn",
  "Array.isArray",
  "Reflect.ownKeys",
  "Reflect.get",
  "Reflect.has",
  "String",
  "Number",
  "Boolean",
  "structuredClone",
]);

/**
 * Analyzes all usages of `varName` (and its local aliases) inside `scopeBlock`
 * after `declEndPos`.
 */
function analyzeCloneUsages(scopeBlock, varName, declEndPos, sf) {
  const aliases = new Set([varName]);
  const mutations = []; // { node, reason }
  let escapes = false;

  // Pass 1: collect local aliases (`const sub = copy.items; const alias = copy; for (const el of copy)`)
  function collectAliases(node) {
    if (node !== scopeBlock && ts.isFunctionLike(node)) return;
    if (
      node.getStart(sf) >= declEndPos &&
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const root = getRootIdentifier(node.initializer);
      if (root && aliases.has(root)) {
        aliases.add(node.name.text);
      } else {
        const initU = unwrapExpr(node.initializer);
        if (ts.isObjectLiteralExpression(initU)) {
          const embedsAlias = initU.properties.some(
            (p) =>
              (ts.isShorthandPropertyAssignment(p) && aliases.has(p.name.text)) ||
              (ts.isPropertyAssignment(p) &&
                aliases.has(getRootIdentifier(unwrapExpr(p.initializer)) ?? "")),
          );
          if (embedsAlias) aliases.add(node.name.text);
        }
      }
    } else if (node.getStart(sf) >= declEndPos && ts.isForOfStatement(node)) {
      const iterRoot = getRootIdentifier(node.expression);
      const iterPassesAlias =
        (iterRoot && aliases.has(iterRoot)) ||
        (ts.isCallExpression(node.expression) &&
          node.expression.arguments.some((a) => {
            const r = getRootIdentifier(a);
            return Boolean(r && aliases.has(r));
          }));
      if (iterPassesAlias && ts.isVariableDeclarationList(node.initializer)) {
        const addBindingNames = (nameNode) => {
          if (ts.isIdentifier(nameNode)) {
            aliases.add(nameNode.text);
          } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
            for (const el of nameNode.elements) {
              if (ts.isBindingElement(el)) addBindingNames(el.name);
            }
          }
        };
        for (const decl of node.initializer.declarations) {
          addBindingNames(decl.name);
        }
      }
    }
    ts.forEachChild(node, collectAliases);
  }
  collectAliases(scopeBlock);

  // Pass 2: collect mutations and escapes
  function scan(node) {
    if (node !== scopeBlock && ts.isFunctionLike(node)) {
      // If `copy` is captured inside a nested closure, check if the closure mutates or escapes it
      let closureMutates = false;
      function scanClosure(inner) {
        if (ts.isBinaryExpression(inner) && ASSIGNMENT_OPS.has(inner.operatorToken.kind)) {
          const root = getRootIdentifier(inner.left);
          if (root && aliases.has(root)) {
            closureMutates = true;
            mutations.push({ node: inner, reason: `assignment to ${inner.left.getText(sf)}` });
          }
        } else if (ts.isDeleteExpression(inner)) {
          const root = getRootIdentifier(inner.expression);
          if (root && aliases.has(root)) {
            closureMutates = true;
            mutations.push({ node: inner, reason: `delete ${inner.expression.getText(sf)}` });
          }
        } else if (ts.isCallExpression(inner)) {
          const expr = unwrapExpr(inner.expression);
          const fullCallee = expr.getText(sf);
          if (ts.isPropertyAccessExpression(expr)) {
            const root = getRootIdentifier(expr.expression);
            if (root && aliases.has(root) && MUTATING_METHODS.has(expr.name.text)) {
              closureMutates = true;
              mutations.push({ node: inner, reason: `.${expr.name.text}()` });
            }
          }
          if (!READONLY_CALLEES.has(fullCallee)) {
            for (const arg of inner.arguments) {
              const argRoot = getRootIdentifier(arg);
              if (argRoot && aliases.has(argRoot)) {
                escapes = true;
              }
            }
          }
        }
        ts.forEachChild(inner, scanClosure);
      }
      scanClosure(node);
      if (!closureMutates) {
        // Check if closure returns `copy` directly
        function checkClosureEscape(inner) {
          if (ts.isReturnStatement(inner) && inner.expression) {
            const u = unwrapExpr(inner.expression);
            if (ts.isIdentifier(u) && u.text === varName) escapes = true;
          }
          ts.forEachChild(inner, checkClosureEscape);
        }
        checkClosureEscape(node);
      }
      return;
    }

    if (node.getStart(sf) < declEndPos) {
      ts.forEachChild(node, scan);
      return;
    }

    // 1. Assignment expression: `copy.foo = ...`, `copy[i] = ...`, `copy.a += 1`, or `this.x = copy`
    if (ts.isBinaryExpression(node) && ASSIGNMENT_OPS.has(node.operatorToken.kind)) {
      const leftRoot = getRootIdentifier(node.left);
      if (leftRoot && aliases.has(leftRoot)) {
        // Reassigning a bare `let copy = ...` vs mutating a property of `copy`
        const isBareSelfReassign =
          ts.isIdentifier(unwrapExpr(node.left)) && unwrapExpr(node.left).text === varName;
        if (!isBareSelfReassign) {
          mutations.push({ node, reason: `assignment to \`${node.left.getText(sf)}\`` });
        }
      } else {
        // Check if `copy` (or an alias embedding `copy`) is being stored into an outer property / variable (escape)
        const rightU = unwrapExpr(node.right);
        if (ts.isIdentifier(rightU) && aliases.has(rightU.text)) {
          escapes = true;
        }
      }
    }

    // 2. Prefix/Postfix ++ / -- on property of copy
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken ||
        node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      const root = getRootIdentifier(node.operand);
      if (root && aliases.has(root)) {
        mutations.push({ node, reason: `update of \`${node.operand.getText(sf)}\`` });
      }
    }

    // 3. `delete copy.foo`
    if (ts.isDeleteExpression(node)) {
      const root = getRootIdentifier(node.expression);
      if (root && aliases.has(root)) {
        mutations.push({ node, reason: `delete \`${node.expression.getText(sf)}\`` });
      }
    }

    // 4. Call expressions: mutating methods, Object.assign, mutating helpers, or escaping into unknown calls/stores
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        const fullCallee = callee.getText(sf);
        const recvRoot = getRootIdentifier(callee.expression);

        if (recvRoot && aliases.has(recvRoot) && MUTATING_METHODS.has(method)) {
          mutations.push({ node, reason: `mutating call \`.${method}()\`` });
        } else if (
          (fullCallee === "Object.assign" ||
            fullCallee === "Object.defineProperty" ||
            fullCallee === "Object.defineProperties" ||
            fullCallee === "Object.setPrototypeOf" ||
            fullCallee === "Reflect.set" ||
            fullCallee === "Reflect.deleteProperty") &&
          node.arguments.length >= 1
        ) {
          const targetRoot = getRootIdentifier(node.arguments[0]);
          if (targetRoot && aliases.has(targetRoot)) {
            mutations.push({ node, reason: `\`${fullCallee}(${varName}, ...)\`` });
          }
        } else {
          // Check if `copy` is passed to a mutating helper, stored in a collection, or passed to any unknown call
          for (const arg of node.arguments) {
            const argU = unwrapExpr(arg);
            const argRoot = getRootIdentifier(argU);
            const spreadsAliasInArr =
              ts.isArrayLiteralExpression(argU) &&
              argU.elements.some(
                (el) =>
                  ts.isSpreadElement(el) &&
                  aliases.has(getRootIdentifier(unwrapExpr(el.expression)) ?? ""),
              );
            if (spreadsAliasInArr) {
              escapes = true;
            } else if (argRoot && aliases.has(argRoot)) {
              if (
                ts.isIdentifier(argU) &&
                argU.text === varName &&
                (method === "set" || method === "push" || method === "add" || method === "unshift")
              ) {
                escapes = true;
              } else if (MUTATING_HELPER_RE.test(method)) {
                mutations.push({ node, reason: `passed to mutating helper \`.${method}()\`` });
              } else if (!READONLY_CALLEES.has(fullCallee)) {
                escapes = true;
              }
            }
          }
        }
      } else if (ts.isIdentifier(callee)) {
        const fnName = callee.text;
        for (const arg of node.arguments) {
          const argU = unwrapExpr(arg);
          const argRoot = getRootIdentifier(argU);
          const spreadsAliasInArr =
            ts.isArrayLiteralExpression(argU) &&
            argU.elements.some(
              (el) =>
                ts.isSpreadElement(el) &&
                aliases.has(getRootIdentifier(unwrapExpr(el.expression)) ?? ""),
            );
          if (spreadsAliasInArr) {
            escapes = true;
          } else if (argRoot && aliases.has(argRoot)) {
            const hasCallbackArg = node.arguments.some((a) => ts.isFunctionLike(a));
            if (
              MUTATING_HELPER_RE.test(fnName) ||
              (/^(?:visit|walk|traverse)/i.test(fnName) && hasCallbackArg)
            ) {
              mutations.push({ node, reason: `passed to mutating helper \`${fnName}()\`` });
            } else if (!READONLY_CALLEES.has(fnName)) {
              // Unknown function call may mutate `copy` (e.g. `change(copy)`) -> treat as escape
              escapes = true;
            }
          }
        }
      } else {
        for (const arg of node.arguments) {
          const argRoot = getRootIdentifier(arg);
          if (argRoot && aliases.has(argRoot)) {
            escapes = true;
          }
        }
      }
    }

    // 5. Return statement escaping `copy` directly (e.g., `return copy;`, `return { data: copy };`, or ternary returning `{ model }`)
    if (ts.isReturnStatement(node) && node.expression) {
      const exprEscapesAlias = (expr) => {
        const u = unwrapExpr(expr);
        if (ts.isIdentifier(u) && aliases.has(u.text)) return true;
        if (ts.isConditionalExpression(u)) {
          return exprEscapesAlias(u.whenTrue) || exprEscapesAlias(u.whenFalse);
        }
        if (ts.isObjectLiteralExpression(u)) {
          for (const prop of u.properties) {
            if (ts.isShorthandPropertyAssignment(prop) && aliases.has(prop.name.text)) return true;
            if (ts.isSpreadAssignment(prop) && exprEscapesAlias(prop.expression)) return true;
            if (ts.isPropertyAssignment(prop) && exprEscapesAlias(prop.initializer)) return true;
          }
        }
        if (ts.isArrayLiteralExpression(u)) {
          for (const el of u.elements) {
            if (ts.isSpreadElement(el) && exprEscapesAlias(el.expression)) return true;
            if (exprEscapesAlias(el)) return true;
          }
        }
        return false;
      };
      if (exprEscapesAlias(node.expression)) {
        escapes = true;
      }
    }

    ts.forEachChild(node, scan);
  }

  scan(scopeBlock);
  return { mutations, escapes };
}

/**
 * Checks whether all mutations to `copy` occur exclusively inside `if` branch(es)
 * within `scopeBlock`, and not unconditionally across both `then` and `else` of the same `if`.
 */
function areAllMutationsConditional(mutations, scopeBlock) {
  if (mutations.length === 0) return false;

  // Map each enclosing IfStatement (descendant of scopeBlock) -> Set<"then" | "else">
  const ifBranchCoverage = new Map();

  for (const m of mutations) {
    let cur = m.node;
    let foundIf = false;
    let insideUnconditionalLoop = false;

    while (cur && cur !== scopeBlock) {
      const parent = cur.parent;
      if (parent && ts.isIfStatement(parent)) {
        if (parent.thenStatement === cur) {
          foundIf = true;
          if (!ifBranchCoverage.has(parent)) ifBranchCoverage.set(parent, new Set());
          ifBranchCoverage.get(parent).add("then");
        } else if (parent.elseStatement === cur) {
          foundIf = true;
          if (!ifBranchCoverage.has(parent)) ifBranchCoverage.set(parent, new Set());
          ifBranchCoverage.get(parent).add("else");
        }
      } else if (isLoopNode(cur)) {
        insideUnconditionalLoop = true;
      }
      cur = parent;
    }

    if (!foundIf || insideUnconditionalLoop) return false;
  }

  // If any top-level covering `if` mutates in BOTH `then` and `else`, then mutation happens on every path
  for (const [ifStmt, branches] of ifBranchCoverage.entries()) {
    if (branches.has("then") && branches.has("else")) {
      // Check if this `if` itself is directly in `scopeBlock` (not nested in another `if`)
      let nestedInIf = false;
      let cur = ifStmt.parent;
      while (cur && cur !== scopeBlock) {
        if (ts.isIfStatement(cur)) {
          nestedInIf = true;
          break;
        }
        cur = cur.parent;
      }
      if (!nestedInIf) return false;
    }
  }

  return true;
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
 * Static analyzer for redundant defensive structuredClone / JSON roundtrip deep copies.
 */
export function analyzeRedundantClones(options = {}) {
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
    if (!/(structuredClone|JSON\.parse)/.test(text)) continue;

    const scriptKind =
      file.endsWith(".tsx") || file.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = getCachedSourceFile(file, text, scriptKind);
    const relFile = path.relative(rootDir, file);

    function analyzeFunctionScope(scopeNode, fnName) {
      // Index fresh local variable declarations in this function scope (not descending into nested functions)
      const freshVars = new Map(); // name -> { source, declNode, loopDepth, reassigned, refPositions: number[] }

      function indexFreshVars(node) {
        if (node !== scopeNode && ts.isFunctionLike(node)) return;

        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          const freshSource = classifyFreshExpression(node.initializer, sf);
          if (freshSource) {
            freshVars.set(node.name.text, {
              source: freshSource,
              declNode: node,
              loopDepth: getLoopDepthRelativeTo(node, scopeNode),
              reassigned: false,
              refPositions: [],
            });
          }
        }

        ts.forEachChild(node, indexFreshVars);
      }
      indexFreshVars(scopeNode);

      // Collect all identifier references and reassignments to freshVars in this function scope
      if (freshVars.size > 0) {
        function trackRefs(node) {
          if (node !== scopeNode && ts.isFunctionLike(node)) {
            // If referenced in a nested closure, mark as referenced at closure position (prevents false positive)
            function scanNested(inner) {
              if (ts.isIdentifier(inner) && freshVars.has(inner.text)) {
                if (
                  inner.parent &&
                  ts.isPropertyAccessExpression(inner.parent) &&
                  inner.parent.name === inner
                )
                  return;
                freshVars.get(inner.text).refPositions.push(inner.getStart(sf));
              }
              ts.forEachChild(inner, scanNested);
            }
            scanNested(node);
            return;
          }

          if (ts.isBinaryExpression(node) && ASSIGNMENT_OPS.has(node.operatorToken.kind)) {
            const leftU = unwrapExpr(node.left);
            if (ts.isIdentifier(leftU) && freshVars.has(leftU.text)) {
              freshVars.get(leftU.text).reassigned = true;
            }
          }

          if (ts.isIdentifier(node) && freshVars.has(node.text)) {
            const info = freshVars.get(node.text);
            // Ignore declaration name itself
            if (node.parent === info.declNode && info.declNode.name === node) return;
            // Ignore property names (`obj.x`) and object keys (`{ x: 1 }`)
            if (
              node.parent &&
              ts.isPropertyAccessExpression(node.parent) &&
              node.parent.name === node
            )
              return;
            if (node.parent && ts.isPropertyAssignment(node.parent) && node.parent.name === node)
              return;
            info.refPositions.push(node.getStart(sf));
          }

          ts.forEachChild(node, trackRefs);
        }
        trackRefs(scopeNode);
      }

      // Walk this function scope for clone calls
      function scanClones(node, inLoop) {
        if (node !== scopeNode && ts.isFunctionLike(node)) return;

        const nextInLoop = inLoop || isLoopNode(node);
        const cloneInfo = getCloneInfo(node, sf);

        if (cloneInfo) {
          let flaggedFresh = false;

          // Rule 1: clone-of-fresh-parse (inline fresh expression or exclusive fresh local variable)
          // Skip `Object.getPrototypeOf(structuredClone({}))` cross-realm prototype probes
          // and `structuredClone(toml.parse(...))` (smol-toml returns null-prototype objects).
          const isPrototypeProbe =
            cloneInfo.callNode.parent &&
            ts.isCallExpression(cloneInfo.callNode.parent) &&
            cloneInfo.callNode.parent.expression.getText(sf) === "Object.getPrototypeOf";
          const isNullProtoTomlParse =
            ts.isCallExpression(cloneInfo.arg) &&
            ts.isPropertyAccessExpression(cloneInfo.arg.expression) &&
            cloneInfo.arg.expression.name.text === "parse" &&
            /\btoml\b/i.test(cloneInfo.arg.expression.expression.getText(sf));
          const inlineFresh =
            isPrototypeProbe || isNullProtoTomlParse
              ? null
              : classifyFreshExpression(cloneInfo.arg, sf);
          if (inlineFresh) {
            flaggedFresh = true;
            findings.push({
              rule: "clone-of-fresh-parse",
              severity: "high",
              score: nextInLoop ? 95 : 88,
              file: relFile,
              line: getLine(sf, cloneInfo.callNode),
              fn: fnName,
              message: `Redundant \`${cloneInfo.kind}\` of freshly created ${inlineFresh}; exclusive ownership already exists.`,
            });
          } else if (ts.isIdentifier(cloneInfo.arg) && freshVars.has(cloneInfo.arg.text)) {
            const info = freshVars.get(cloneInfo.arg.text);
            const cloneStart = cloneInfo.callNode.getStart(sf);
            const cloneEnd = cloneInfo.callNode.getEnd();
            const cloneLoopDepth = getLoopDepthRelativeTo(cloneInfo.callNode, scopeNode);

            // Guard: must be declared at the same loop depth (not cloned per-iteration from an outer base object),
            // must not be reassigned or referenced after the clone call, and skip `JSON.parse(JSON.stringify(x))`
            // inside `try { ... } catch` (cycle detection / detachment of shared mutable refs).
            const referencedAfterClone = info.refPositions.some((pos) => pos > cloneEnd);
            const sameLoopDepth = info.loopDepth === cloneLoopDepth;
            let inTryJsonCycleCheck = false;
            if (cloneInfo.kind === "JSON.parse(JSON.stringify(...))") {
              let tc = cloneInfo.callNode.parent;
              while (tc && !ts.isFunctionLike(tc) && !ts.isSourceFile(tc)) {
                if (ts.isTryStatement(tc) && tc.catchClause) {
                  inTryJsonCycleCheck = true;
                  break;
                }
                tc = tc.parent;
              }
            }

            if (
              !info.reassigned &&
              sameLoopDepth &&
              !referencedAfterClone &&
              !inTryJsonCycleCheck &&
              info.declNode.getEnd() < cloneStart
            ) {
              flaggedFresh = true;
              findings.push({
                rule: "clone-of-fresh-parse",
                severity: "high",
                score: nextInLoop ? 94 : 86,
                file: relFile,
                line: getLine(sf, cloneInfo.callNode),
                fn: fnName,
                message: `Redundant \`${cloneInfo.kind}\` of \`${cloneInfo.arg.text}\` (freshly created by ${info.source} in this function and not used afterward); exclusive ownership already exists.`,
              });
            }
          }

          // Rules 2 & 3: analyze variable-bound clones (`const copy = structuredClone(x)`)
          if (
            !flaggedFresh &&
            node.parent &&
            ts.isVariableDeclaration(node.parent) &&
            node.parent.initializer === node &&
            ts.isIdentifier(node.parent.name)
          ) {
            const copyVar = node.parent.name.text;
            const scopeBlock = getEnclosingBlock(node.parent);
            if (scopeBlock) {
              const { mutations, escapes } = analyzeCloneUsages(
                scopeBlock,
                copyVar,
                node.parent.getEnd(),
                sf,
              );

              if (mutations.length === 0 && !escapes) {
                // Skip immutable backup snapshots (`const originalRoutes = structuredClone(routes)` or
                // `const nodes = structuredClone(compiled.workflow.nodes); compiled.workflow = await ...;`)
                const srcId = getRootIdentifier(cloneInfo.arg);
                const isBackupSnapshot =
                  /^(?:original|initial|backup|snapshot|saved|baseline)[A-Z_]/.test(copyVar) ||
                  (srcId !== null &&
                    new RegExp(
                      `\\b${srcId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\[[^\\]]+\\]|\\.[A-Za-z_$][\\w$]*)+\\s*=`,
                    ).test(scopeBlock.getText(sf)));
                if (!isBackupSnapshot) {
                  findings.push({
                    rule: "clone-without-mutation",
                    severity: "high",
                    score: nextInLoop ? 92 : 84,
                    file: relFile,
                    line: getLine(sf, cloneInfo.callNode),
                    fn: fnName,
                    message: `\`${copyVar}\` is deep-cloned via \`${cloneInfo.kind}\` but never mutated or returned in its lexical scope; read the original directly.`,
                  });
                }
              } else if (
                mutations.length > 0 &&
                areAllMutationsConditional(mutations, scopeBlock) &&
                // Skip `JSON.parse(JSON.stringify(...))` inside a `try/catch` block where it also acts as a JSON-serializability validation gate
                !(
                  cloneInfo.kind.startsWith("JSON.") &&
                  scopeBlock.parent &&
                  ts.isTryStatement(scopeBlock.parent) &&
                  scopeBlock.parent.tryBlock === scopeBlock &&
                  Boolean(scopeBlock.parent.catchClause)
                ) &&
                // Skip defensive clones stored into internal state (`this._state.set(next)` / `this.state = next`)
                !new RegExp(`\\bthis\\.[\\w$.]+\\.set\\s*\\(\\s*${copyVar}\\s*\\)`).test(
                  scopeBlock.getText(sf),
                ) &&
                // Skip TypeScript null/object narrowing guards (`if (prop && typeof prop === 'object')`)
                !mutations.every((mut) => {
                  let anc = mut.node?.parent;
                  while (anc && anc !== scopeBlock) {
                    if (ts.isIfStatement(anc)) {
                      const condText = anc.expression.getText(sf);
                      return /\btypeof\s+[A-Za-z_$][\w$.]*\s*===?\s*['"]object['"]/.test(condText);
                    }
                    anc = anc.parent;
                  }
                  return false;
                })
              ) {
                findings.push({
                  rule: "conditional-mutation-clone",
                  severity: nextInLoop ? "high" : "medium",
                  score: nextInLoop ? 88 : 76,
                  file: relFile,
                  line: getLine(sf, cloneInfo.callNode),
                  fn: fnName,
                  message: `\`${copyVar}\` is unconditionally cloned via \`${cloneInfo.kind}\` before any check, but all mutations (${mutations[0].reason}) happen inside an \`if\` branch; clone lazily inside the branch (copy-on-write).`,
                });
              }
            }
          }

          // Do not double-visit the inner JSON.stringify call of JSON.parse(JSON.stringify(...))
          return;
        }

        ts.forEachChild(node, (child) => scanClones(child, nextInLoop));
      }

      scanClones(scopeNode, false);
    }

    function walkFunctions(node, fnName) {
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

      if (ts.isSourceFile(node)) {
        analyzeFunctionScope(node, "<top-level>");
      } else if (ts.isFunctionLike(node) && node.body) {
        analyzeFunctionScope(node.body, currentFn);
      }

      ts.forEachChild(node, (child) => walkFunctions(child, currentFn));
    }

    walkFunctions(sf, "<top-level>");
  }

  findings.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);

  return {
    filesScanned: files.length,
    findings,
    summary: buildSummary(findings),
  };
}
