import { fork } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function safeErrorMessage(err) {
  try {
    const msg = err?.message;
    if (msg != null) return String(msg);
  } catch {
    // Custom Error subclasses can define a lazy `get message()` getter that throws.
  }
  try {
    return String(err);
  } catch {
    return "Unknown error";
  }
}
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { clearSandboxTimers } from "./instrument.mjs";
import { profileTarget } from "./index.mjs";
import { detectRepoRoot } from "./slice-bundler.mjs";
import { buildStaticRiskFunnel } from "./static-risk-funnel.mjs";
import { captureAndProfileFromTests } from "./test-seed-capture.mjs";
import { getWorkspaceTypeChecker, inferParameterSchemasWithChecker } from "./ts-type-checker.mjs";

const WORKER_PATH = fileURLToPath(new URL("./profile-worker.mjs", import.meta.url));
const ITERATION_HOFS = new Set([
  "map",
  "filter",
  "reduce",
  "reduceRight",
  "forEach",
  "find",
  "findIndex",
  "some",
  "every",
  "flatMap",
  "sort",
  "toSorted",
]);

const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".git", ".next", "coverage", ".turbo"]);

const SOURCE_EXT_RE = /\.(ts|tsx|js|jsx|mjs)$/i;
const TEST_FILE_RE =
  /(?:\.(?:test|spec|tst|e2e|e2e-spec|e2e-test|bench|story|stories)(?:\.[^./]+)*\.[cm]?[jt]sx?$|(?:^|\/)(?:test-setup|bench-[^/]+)\.[cm]?[jt]sx?$|(?:ContractSuite|ContractTests)\.[cm]?[jt]sx?$|(?:^|\/)[^/]+\.(?:test|spec)\/|(?:^|\/)(?:__tests__|__mocks__|__e2e__|__benchmarks__|tests?|testing|test-utils|test-helpers|test-fixtures|typetest|typeperf|runtimeperf|e2e|__fixtures__|fixtures|vitest|stories|jest\/mocks|graveyard|bench|benchmarks?|\.yarn\/releases)\/)/i;
const SCRIPT_FILE_RE = /(?:^|\/)scripts\//i;
const CLI_ENTRYPOINT_RE =
  /^(?:main|cmd[A-Z].*|runCli|run[A-Z].*(?:Command|Subcommand|Cli)|(?:try)?[Dd]ispatch[A-Z].*Command|start[A-Z].*Server)$/;
const ALWAYS_SKIP_FILE_RE = /(?:\.d\.(?:ts|mts|cts)$|^(?:schema|types)\.ts$)/i;

function normalizeMatcherList(pattern) {
  if (!pattern) return [];
  const items = Array.isArray(pattern) ? pattern : [pattern];
  return items
    .filter((item) => item !== null && item !== undefined && item !== "")
    .map((item) => {
      if (item instanceof RegExp) return item;
      const str = String(item);
      if (/[*?]/.test(str)) {
        const escaped = str
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*\*/g, "___GLOBSTAR___")
          .replace(/\*/g, "[^/]*")
          .replace(/\?/g, "[^/]")
          .replace(/___GLOBSTAR___/g, ".*");
        return new RegExp(escaped, "i");
      }
      return str.toLowerCase();
    });
}

function matchesAny(relPath, matchers) {
  const norm = relPath.replaceAll("\\", "/");
  const lower = norm.toLowerCase();
  return matchers.some((m) => {
    if (m instanceof RegExp) return m.test(norm);
    if (m.endsWith("/") && !m.startsWith("/")) {
      return lower.startsWith(m);
    }
    return lower.includes(m);
  });
}

/**
 * Recursively discover source files under `dir`, skipping tests, specs, declarations,
 * build directories, and schema/types files.
 */
export function discoverSourceFiles(
  dir,
  { include, exclude, includeTests = false, testsOnly = false, skipScripts = false } = {},
) {
  const absDir = path.resolve(dir);
  if (!fs.existsSync(absDir)) {
    throw new Error(`Directory not found: ${absDir}`);
  }
  const includeMatchers = normalizeMatcherList(include);
  const excludeMatchers = normalizeMatcherList(exclude);
  const files = [];

  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(currentDir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SOURCE_EXT_RE.test(entry.name)) continue;
      if (ALWAYS_SKIP_FILE_RE.test(entry.name)) continue;

      const absFile = path.join(currentDir, entry.name);
      const relPath = path.relative(absDir, absFile).replaceAll("\\", "/");
      const isTest = TEST_FILE_RE.test(relPath);
      if (testsOnly && !isTest) continue;
      if (!includeTests && !testsOnly && isTest) continue;
      if (skipScripts && !testsOnly && SCRIPT_FILE_RE.test(relPath)) continue;
      if (includeMatchers.length > 0 && !matchesAny(relPath, includeMatchers)) continue;
      if (excludeMatchers.length > 0 && matchesAny(relPath, excludeMatchers)) continue;
      files.push({ file: absFile, relPath });
    }
  }

  walk(absDir);
  return files;
}

function hasModifier(node, kind) {
  return Boolean(node.modifiers?.some((m) => m.kind === kind));
}

function unwrapInitializer(expr) {
  let cur = expr;
  while (cur) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur)
    ) {
      cur = cur.expression;
      continue;
    }
    break;
  }
  return cur;
}

function isTinyGetterMethod(member) {
  if (!member.body || member.parameters.length > 0) return false;
  if (member.body.statements.length !== 1) return false;
  const stmt = member.body.statements[0];
  if (!ts.isReturnStatement(stmt) || !stmt.expression) return false;
  const expr = stmt.expression;
  if (ts.isIdentifier(expr) || ts.isLiteralExpression(expr)) return true;
  if (ts.isPropertyAccessExpression(expr) && expr.expression.kind === ts.SyntaxKind.ThisKeyword) {
    return true;
  }
  return false;
}

function collectPublicClassMethods(classNode, className, sf) {
  const methods = [];
  if (hasModifier(classNode, ts.SyntaxKind.AbstractKeyword)) return methods;
  for (const member of classNode.members) {
    const isMethod = ts.isMethodDeclaration(member) && Boolean(member.body);
    const propInit =
      ts.isPropertyDeclaration(member) && member.initializer
        ? unwrapInitializer(member.initializer)
        : null;
    const isArrowProp =
      propInit && (ts.isArrowFunction(propInit) || ts.isFunctionExpression(propInit));
    if (!isMethod && !isArrowProp) continue;
    if (
      hasModifier(member, ts.SyntaxKind.PrivateKeyword) ||
      hasModifier(member, ts.SyntaxKind.ProtectedKeyword)
    ) {
      continue;
    }
    if (ts.isPrivateIdentifier(member.name)) continue;
    const methodName = ts.isIdentifier(member.name)
      ? member.name.text
      : ts.isStringLiteral(member.name)
        ? member.name.text
        : null;
    if (!methodName || methodName === "constructor") continue;
    const fnNode = isMethod ? member : propInit;
    if (isTinyGetterMethod(fnNode)) continue;
    methods.push({
      exportName: `${className}.${methodName}`,
      node: fnNode,
      isAsync: hasModifier(fnNode, ts.SyntaxKind.AsyncKeyword),
    });
  }
  return methods;
}

function unwrapObjectLiteral(expr) {
  let cur = unwrapInitializer(expr);
  if (cur && ts.isCallExpression(cur) && cur.arguments.length === 1) {
    const callee = cur.expression;
    const isFreezeWrapper =
      (ts.isIdentifier(callee) && (callee.text === "freeze" || callee.text === "seal")) ||
      (ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "Object" &&
        (callee.name.text === "freeze" || callee.name.text === "seal"));
    if (isFreezeWrapper) {
      cur = unwrapInitializer(cur.arguments[0]);
    }
  }
  return cur && ts.isObjectLiteralExpression(cur) ? cur : null;
}

function collectObjectLiteralMethods(objNode, objName) {
  const methods = [];
  for (const prop of objNode.properties) {
    if (ts.isMethodDeclaration(prop) && prop.body) {
      const methodName = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteral(prop.name)
          ? prop.name.text
          : null;
      if (!methodName || methodName.startsWith("_")) continue;
      if (isTinyGetterMethod(prop)) continue;
      methods.push({
        exportName: `${objName}.${methodName}`,
        node: prop,
        isAsync: hasModifier(prop, ts.SyntaxKind.AsyncKeyword),
      });
    } else if (ts.isPropertyAssignment(prop)) {
      const methodName = ts.isIdentifier(prop.name)
        ? prop.name.text
        : ts.isStringLiteral(prop.name)
          ? prop.name.text
          : null;
      if (!methodName || methodName.startsWith("_")) continue;
      const init = unwrapInitializer(prop.initializer);
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
        methods.push({
          exportName: `${objName}.${methodName}`,
          node: init,
          isAsync: hasModifier(init, ts.SyntaxKind.AsyncKeyword),
        });
      }
    }
  }
  return methods;
}

function getFunctionBody(node) {
  if (!node) return null;
  if (ts.isVariableDeclaration(node) && node.initializer) {
    const init = unwrapInitializer(node.initializer);
    if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
      return init.body ?? null;
    }
  }
  return node.body ?? null;
}

/**
 * Cheap pure-AST complexity heuristic for an exported function/method.
 * Returns `score === 0` for trivial exports (no loops, no array HOFs, no recursion, <= 1 await)
 * that cannot be superlinear CPU hotspots or serial I/O waterfalls.
 */
export function scoreExportComplexity(node, exportName) {
  const body = getFunctionBody(node);
  if (!body) {
    return {
      score: 0,
      loopCount: 0,
      maxLoopDepth: 0,
      hofCount: 0,
      awaitCount: 0,
      awaitInLoop: false,
      hasRecursion: false,
    };
  }
  const simpleName = String(exportName ?? "").includes(".")
    ? String(exportName).split(".").pop()
    : String(exportName ?? "");

  let loopCount = 0;
  let maxLoopDepth = 0;
  let hofCount = 0;
  let awaitCount = 0;
  let awaitInLoop = false;
  let hasRecursion = false;

  function visit(n, depth) {
    if (!n) return;
    if (
      ts.isForStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n)
    ) {
      loopCount++;
      const nextDepth = depth + 1;
      if (nextDepth > maxLoopDepth) maxLoopDepth = nextDepth;
      ts.forEachChild(n, (child) => visit(child, nextDepth));
      return;
    }
    if (ts.isAwaitExpression(n)) {
      awaitCount++;
      if (depth > 0) awaitInLoop = true;
    }
    if (ts.isCallExpression(n)) {
      if (
        ts.isPropertyAccessExpression(n.expression) &&
        ITERATION_HOFS.has(n.expression.name.text)
      ) {
        hofCount++;
        const nextDepth = depth + 1;
        if (nextDepth > maxLoopDepth) maxLoopDepth = nextDepth;
        visit(n.expression.expression, depth);
        for (const arg of n.arguments) visit(arg, nextDepth);
        return;
      }
      if (simpleName) {
        if (ts.isIdentifier(n.expression) && n.expression.text === simpleName) {
          hasRecursion = true;
        } else if (
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
          n.expression.name.text === simpleName
        ) {
          hasRecursion = true;
        }
      }
    }
    ts.forEachChild(n, (child) => visit(child, depth));
  }

  visit(body, 0);

  let score = 0;
  if (maxLoopDepth >= 2) score += 50 + (maxLoopDepth - 2) * 20;
  else if (loopCount > 0) score += 20;
  if (awaitInLoop) score += 45;
  if (hasRecursion) score += 35;
  if (hofCount >= 2) score += 25 + Math.min(20, (hofCount - 2) * 5);
  else if (hofCount === 1) score += 12;
  if (awaitCount >= 2) score += 15 + Math.min(25, (awaitCount - 2) * 6);

  return {
    score,
    loopCount,
    maxLoopDepth,
    hofCount,
    awaitCount,
    awaitInLoop,
    hasRecursion,
  };
}

/**
 * Parse a TS/TSX/JS/MJS file and return all exported function declarations,
 * async function declarations, `export const fn = (...) =>` / `function(...)` bindings,
 * and public methods on exported classes (`ClassName.methodName`).
 */
export function discoverExportedFunctions(file, sourceText) {
  const code = sourceText !== undefined ? sourceText : fs.readFileSync(file, "utf8");
  if (!/\b(?:export|exports)\b/.test(code)) return [];
  const scriptKind = file.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : file.endsWith(".ts")
      ? ts.ScriptKind.TS
      : file.endsWith(".jsx")
        ? ts.ScriptKind.JSX
        : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, false, scriptKind);

  const exportsFound = [];
  const seenNames = new Set();
  const localFunctions = new Map();
  const localClasses = new Map();
  const localObjects = new Map();
  const prototypeMethods = new Map();
  const cjsExports = [];

  function recordProtoMethod(ctorName, methodName, node, isAsync) {
    if (!ctorName || !methodName || methodName === "constructor" || methodName.startsWith("_")) {
      return;
    }
    let list = prototypeMethods.get(ctorName);
    if (!list) {
      list = [];
      prototypeMethods.set(ctorName, list);
    }
    list.push({ methodName, node, isAsync });
  }

  function addCjsTarget(exportName, expr) {
    const unwrapped = unwrapInitializer(expr);
    if (!unwrapped) return;
    if (ts.isIdentifier(unwrapped)) {
      const localClass = localClasses.get(unwrapped.text);
      if (localClass) {
        for (const m of collectPublicClassMethods(localClass, exportName, sf)) {
          addExport(m.exportName, m.node, m.isAsync);
        }
        return;
      }
      const protoList = prototypeMethods.get(unwrapped.text);
      if (protoList && protoList.length > 0) {
        for (const m of protoList) {
          addExport(`${exportName}.${m.methodName}`, m.node, m.isAsync, m.methodName);
        }
        return;
      }
      const localFn = localFunctions.get(unwrapped.text);
      if (localFn) {
        addExport(exportName, localFn.node, localFn.isAsync, unwrapped.text);
      }
      return;
    }
    if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
      const isAsync = hasModifier(unwrapped, ts.SyntaxKind.AsyncKeyword);
      addExport(exportName, unwrapped, isAsync, unwrapped.name?.text ?? exportName);
      return;
    }
    if (ts.isClassExpression(unwrapped)) {
      for (const m of collectPublicClassMethods(unwrapped, exportName, sf)) {
        addExport(m.exportName, m.node, m.isAsync);
      }
    }
  }

  function addExport(name, node, isAsync, localName = name) {
    if (!name || seenNames.has(name)) return;
    seenNames.add(name);
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const complexity = scoreExportComplexity(node, localName);
    exportsFound.push({
      exportName: name,
      line: line + 1,
      isAsync: Boolean(isAsync),
      complexityScore: complexity.score,
      complexity,
    });
  }

  for (const stmt of sf.statements) {
    if (hasModifier(stmt, ts.SyntaxKind.DeclareKeyword)) continue;

    if (ts.isFunctionDeclaration(stmt) && stmt.body) {
      const isExport = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
      const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);
      const isAsync = hasModifier(stmt, ts.SyntaxKind.AsyncKeyword);
      if (isExport && isDefault) {
        addExport("default", stmt, isAsync, stmt.name?.text ?? "default");
      } else if (isExport && stmt.name) {
        addExport(stmt.name.text, stmt, isAsync);
      } else if (stmt.name) {
        localFunctions.set(stmt.name.text, { node: stmt, isAsync });
      }
      continue;
    }

    if (ts.isClassDeclaration(stmt)) {
      const isExport = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
      const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);
      if (isExport && isDefault) {
        for (const m of collectPublicClassMethods(stmt, "default", sf)) {
          addExport(m.exportName, m.node, m.isAsync);
        }
      } else if (isExport && stmt.name) {
        for (const m of collectPublicClassMethods(stmt, stmt.name.text, sf)) {
          addExport(m.exportName, m.node, m.isAsync);
        }
      } else if (stmt.name) {
        localClasses.set(stmt.name.text, stmt);
      }
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      const isExport = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const init = unwrapInitializer(decl.initializer);
        if (!init) continue;
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          const isAsync = hasModifier(init, ts.SyntaxKind.AsyncKeyword);
          if (isExport) {
            addExport(decl.name.text, decl, isAsync);
          } else {
            localFunctions.set(decl.name.text, { node: decl, isAsync });
          }
        } else {
          const objLit = unwrapObjectLiteral(init);
          if (objLit) {
            if (isExport) {
              for (const m of collectObjectLiteralMethods(objLit, decl.name.text)) {
                addExport(m.exportName, m.node, m.isAsync);
              }
            } else {
              localObjects.set(decl.name.text, objLit);
            }
          }
        }
      }
      continue;
    }

    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      const expr = unwrapInitializer(stmt.expression);
      if (!expr) continue;
      if (ts.isIdentifier(expr)) {
        const local = localFunctions.get(expr.text);
        if (local) {
          addExport("default", local.node, local.isAsync, expr.text);
          continue;
        }
        const localClass = localClasses.get(expr.text);
        if (localClass) {
          for (const m of collectPublicClassMethods(localClass, "default", sf)) {
            addExport(m.exportName, m.node, m.isAsync);
          }
          continue;
        }
        const localObj = localObjects.get(expr.text);
        if (localObj) {
          for (const m of collectObjectLiteralMethods(localObj, "default")) {
            addExport(m.exportName, m.node, m.isAsync);
          }
        }
      } else if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
        const isAsync = hasModifier(expr, ts.SyntaxKind.AsyncKeyword);
        addExport("default", expr, isAsync, expr.name?.text ?? "default");
      } else {
        const objLit = unwrapObjectLiteral(expr);
        if (objLit) {
          for (const m of collectObjectLiteralMethods(objLit, "default")) {
            addExport(m.exportName, m.node, m.isAsync);
          }
        }
      }
      continue;
    }

    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const spec of stmt.exportClause.elements) {
        if (spec.isTypeOnly) continue;
        const localName = (spec.propertyName ?? spec.name).text;
        const exportedName = spec.name.text;
        const local = localFunctions.get(localName);
        if (local) {
          addExport(exportedName, local.node, local.isAsync);
          continue;
        }
        const localClass = localClasses.get(localName);
        if (localClass) {
          for (const m of collectPublicClassMethods(localClass, exportedName, sf)) {
            addExport(m.exportName, m.node, m.isAsync);
          }
          continue;
        }
        const localObj = localObjects.get(localName);
        if (localObj) {
          for (const m of collectObjectLiteralMethods(localObj, exportedName)) {
            addExport(m.exportName, m.node, m.isAsync);
          }
        }
      }
      continue;
    }

    // CommonJS exports: `module.exports = ...`, `module.exports.foo = ...`, `exports.foo = ...`,
    // and prototype methods `Ctor.prototype.method = ...`
    if (
      ts.isExpressionStatement(stmt) &&
      ts.isBinaryExpression(stmt.expression) &&
      stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const lhs = stmt.expression.left;
      const rhs = stmt.expression.right;
      // Ctor.prototype.method = function(...) {}
      if (
        ts.isPropertyAccessExpression(lhs) &&
        ts.isPropertyAccessExpression(lhs.expression) &&
        ts.isIdentifier(lhs.expression.expression) &&
        lhs.expression.name.text === "prototype"
      ) {
        const ctorName = lhs.expression.expression.text;
        const methodName = lhs.name.text;
        const init = unwrapInitializer(rhs);
        if (init && (ts.isFunctionExpression(init) || ts.isArrowFunction(init))) {
          recordProtoMethod(
            ctorName,
            methodName,
            init,
            hasModifier(init, ts.SyntaxKind.AsyncKeyword),
          );
        } else if (init && ts.isIdentifier(init)) {
          const localFn = localFunctions.get(init.text);
          if (localFn) {
            recordProtoMethod(ctorName, methodName, localFn.node, localFn.isAsync);
          }
        }
        continue;
      }
      // module.exports = ...
      if (
        ts.isPropertyAccessExpression(lhs) &&
        ts.isIdentifier(lhs.expression) &&
        lhs.expression.text === "module" &&
        lhs.name.text === "exports"
      ) {
        cjsExports.push({ kind: "root", rhs });
        continue;
      }
      // module.exports.foo = ...
      if (
        ts.isPropertyAccessExpression(lhs) &&
        ts.isPropertyAccessExpression(lhs.expression) &&
        ts.isIdentifier(lhs.expression.expression) &&
        lhs.expression.expression.text === "module" &&
        lhs.expression.name.text === "exports"
      ) {
        cjsExports.push({ kind: "named", name: lhs.name.text, rhs });
        continue;
      }
      // exports.foo = ...
      if (
        ts.isPropertyAccessExpression(lhs) &&
        ts.isIdentifier(lhs.expression) &&
        lhs.expression.text === "exports"
      ) {
        cjsExports.push({ kind: "named", name: lhs.name.text, rhs });
        continue;
      }
    }
  }

  // Resolve deferred CommonJS exports after collecting all hoisted functions, classes, and prototype methods.
  for (const entry of cjsExports) {
    if (entry.kind === "root") {
      const rhs = unwrapInitializer(entry.rhs);
      if (!rhs) continue;
      if (ts.isObjectLiteralExpression(rhs)) {
        for (const prop of rhs.properties) {
          if (ts.isShorthandPropertyAssignment(prop)) {
            addCjsTarget(prop.name.text, prop.name);
          } else if (ts.isPropertyAssignment(prop)) {
            const propName = ts.isIdentifier(prop.name)
              ? prop.name.text
              : ts.isStringLiteral(prop.name)
                ? prop.name.text
                : null;
            if (propName) addCjsTarget(propName, prop.initializer);
          } else if (ts.isMethodDeclaration(prop) && prop.body) {
            const propName = ts.isIdentifier(prop.name)
              ? prop.name.text
              : ts.isStringLiteral(prop.name)
                ? prop.name.text
                : null;
            if (propName) {
              addExport(propName, prop, hasModifier(prop, ts.SyntaxKind.AsyncKeyword));
            }
          }
        }
      } else {
        addCjsTarget("default", rhs);
      }
    } else if (entry.kind === "named") {
      addCjsTarget(entry.name, entry.rhs);
    }
  }

  return exportsFound;
}

/**
 * Compute a Bottleneck Risk Score prioritizing:
 * 1. Superlinear CPU scaling (globalAlpha >= 1.35)
 * 2. Serial I/O waterfalls (ioPattern === "serial-waterfall", ioAlpha >= 0.8, serialAwaitDepth >= 4)
 * 3. Highest projected large-N wall / CPU latency
 */
export function computeBottleneckRiskScore(profileResult) {
  const globalAlpha = Number(profileResult?.scaling?.globalAlpha ?? 0);
  const globalR2 = Number(profileResult?.scaling?.globalR2 ?? 0);
  const io = profileResult?.ioBreakdown ?? {};
  const ioPattern = io.ioPattern ?? "none";
  const ioAlpha = Number(io.ioAlpha ?? 0);
  const serialAwaitDepth = Number(io.serialAwaitDepth ?? 0);
  const predictedCpuMs = Number(
    profileResult?.projection?.predictedCpuMs ?? profileResult?.projection?.predictedLargeMs ?? 0,
  );
  const predictedIoWallMs = Number(
    profileResult?.projection?.predictedIoWallMs ?? io.predictedIoWallMs ?? 0,
  );
  const predictedTotalWallMs = Number(
    profileResult?.projection?.predictedTotalWallMs ?? io.predictedTotalWallMs ?? predictedCpuMs,
  );

  // At small N (e.g. [6, 12, 24]), O(N log N) sorting has a power-law slope of ~1.47.
  // Require alpha >= 1.55 when max(smallNs) <= 32 (or >= 1.45 at larger N) so standard
  // .sort()/.toSorted() calls are not misclassified as quadratic superlinear bottlenecks.
  const smallNs = profileResult?.scaling?.smallNs;
  const maxSmallN = Array.isArray(smallNs) && smallNs.length > 0 ? Math.max(...smallNs) : 32;
  const superlinearThreshold = maxSmallN <= 32 ? 1.55 : 1.45;
  const isSuperlinear = Number.isFinite(globalAlpha) && globalAlpha >= superlinearThreshold;
  const isSerialWaterfall =
    ioPattern === "serial-waterfall" &&
    Number.isFinite(ioAlpha) &&
    ioAlpha >= 0.8 &&
    serialAwaitDepth >= 4;

  let riskScore = 0;
  const reasons = [];

  if (isSuperlinear) {
    const excess = Math.min(2.0, globalAlpha - superlinearThreshold);
    const superlinearPts = 140 + excess * 80;
    const cpuTieBreak = Math.min(35, Math.log10(1 + Math.max(0, predictedCpuMs)) * 14);
    riskScore += superlinearPts + cpuTieBreak;
    reasons.push(`superlinear-cpu (alpha=${globalAlpha.toFixed(2)})`);
  }

  if (isSerialWaterfall) {
    const waterfallPts =
      75 + Math.min(30, ioAlpha * 18) + Math.min(20, Math.log2(1 + serialAwaitDepth) * 4);
    riskScore += waterfallPts;
    reasons.push(`serial-io-waterfall (ioAlpha=${ioAlpha.toFixed(2)}, depth=${serialAwaitDepth})`);
  }

  const peakLatencyMs = Math.max(0, predictedTotalWallMs, predictedCpuMs);
  const latencyPts = Math.min(60, Math.log10(1 + peakLatencyMs) * 18);
  riskScore += latencyPts;
  if (peakLatencyMs >= 10) {
    reasons.push(`projected-wall (${peakLatencyMs.toFixed(2)}ms)`);
  }

  const hd = profileResult?.hookDiagnostics ?? null;
  const hasHookCascade = Boolean(hd && (hd.cascadeCapped || hd.effectCascades >= 2));
  const hasUnstableSnapshot = Boolean(hd && hd.unstableSnapshots >= 1);
  if (hasHookCascade) {
    riskScore += hd.cascadeCapped ? 95 : 55 + Math.min(30, hd.effectCascades * 10);
    reasons.push(
      `react-hook-cascade (cascades=${hd.effectCascades}${hd.cascadeCapped ? ", capped" : ""})`,
    );
  }
  if (hasUnstableSnapshot) {
    riskScore += 45;
    reasons.push(`unstable-external-store-snapshot (${hd.unstableSnapshots})`);
  }

  let riskTier = "low";
  if (isSuperlinear || (isSerialWaterfall && predictedTotalWallMs >= 100) || hd?.cascadeCapped) {
    riskTier = "critical";
  } else if (isSerialWaterfall || peakLatencyMs >= 50 || hasHookCascade || hasUnstableSnapshot) {
    riskTier = "high";
  } else if (peakLatencyMs >= 5 || globalAlpha >= 1.1) {
    riskTier = "medium";
  }

  return {
    riskScore: +riskScore.toFixed(2),
    riskTier,
    isSuperlinear,
    isSerialWaterfall,
    reasons,
    predictedCpuMs,
    predictedIoWallMs,
    predictedTotalWallMs,
  };
}

const WORKSPACE_ROOT_DIRS = new Set(["apps", "packages", "plugins", "libs", "tooling", "services"]);

function bucketKeyForRelPath(relPath) {
  const parts = String(relPath ?? "")
    .replaceAll("\\", "/")
    .split("/");
  if (parts.length <= 1) return ".";
  if (WORKSPACE_ROOT_DIRS.has(parts[0]) && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

function selectTargetsBalanced(targets, maxTargets, priorityFiles = []) {
  const byComplexity = (a, b) => (b.complexityScore ?? 0) - (a.complexityScore ?? 0);

  if (!Number.isFinite(maxTargets) || maxTargets <= 0 || targets.length <= maxTargets) {
    return [...targets].toSorted(byComplexity);
  }

  const prioritySet = new Set(
    (priorityFiles ?? []).map((p) => String(p).replaceAll("\\", "/").replace(/^\.\//, "")),
  );
  const prioritized = [];
  const remaining = [];
  for (const t of targets) {
    const normRel = t.relPath.replaceAll("\\", "/");
    if (prioritySet.size > 0 && (prioritySet.has(normRel) || prioritySet.has(t.file))) {
      prioritized.push(t);
    } else {
      remaining.push(t);
    }
  }
  prioritized.sort(byComplexity);

  // Keep up to 60% of budget for hotspot-prioritized targets so the rest of the repo is still sampled.
  const priorityCap = Math.min(prioritized.length, Math.max(1, Math.ceil(maxTargets * 0.6)));
  const selected = prioritized.slice(0, priorityCap);
  const leftoverBudget = maxTargets - selected.length;
  if (leftoverBudget <= 0) return selected;

  const pool = [...remaining, ...prioritized.slice(priorityCap)];
  const buckets = new Map();
  for (const t of pool) {
    const bucket = bucketKeyForRelPath(t.relPath);
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(t);
  }
  for (const q of buckets.values()) q.sort(byComplexity);
  if (buckets.size <= 1) {
    return [...selected, ...pool.toSorted(byComplexity).slice(0, leftoverBudget)];
  }
  const queues = [...buckets.values()];
  let idx = 0;
  while (selected.length < maxTargets) {
    let addedInRound = false;
    for (const q of queues) {
      if (idx < q.length && selected.length < maxTargets) {
        selected.push(q[idx]);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
    idx++;
  }
  return selected;
}

function runWithTimeout(promiseFactory, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new Error(`Target profiling timed out after ${timeoutMs}ms`);
      err.code = "ETIMEDOUT";
      reject(err);
    }, timeoutMs);
    // Keep the timeout timer ref'd until promiseFactory() settles (clearTimeout always runs on settlement),
    // so unsettled Promises (e.g., server-boot entrypoints) reject with ETIMEDOUT instead of exiting Node with code 13.

    Promise.resolve()
      .then(() => promiseFactory())
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      );
  });
}

function groupTargetsByFile(targets) {
  const groups = new Map();
  for (const t of targets) {
    if (!groups.has(t.file)) groups.set(t.file, []);
    groups.get(t.file).push(t);
  }
  return [...groups.values()];
}

async function runTargetsInWorkerPool({
  targetsToRun,
  concurrency,
  resolvedRepoRoot,
  bundle,
  fastSweep,
  detectors,
  external,
  smallNs,
  largeN,
  maxSteps,
  calibrationDurationMs,
  perTargetTimeoutMs,
  startAll,
  onProgress,
  signal,
  ranked,
  failures,
}) {
  const fileGroups = groupTargetsByFile(targetsToRun);
  // Sort by relative path when sweeping many files so each worker gets contiguous
  // slices of the same package, maximizing sharedRawModules + type-cache locality.
  if (fileGroups.length > concurrency * 4) {
    fileGroups.sort((a, b) => a[0].relPath.localeCompare(b[0].relPath));
  }
  const poolSize = Math.max(1, Math.min(concurrency, fileGroups.length));
  const chunkFiles = fileGroups.length >= poolSize * 8 ? 6 : 1;
  let nextGroupIdx = 0;
  let completed = 0;
  let aborted = false;
  const activeWorkers = new Set();

  const killWorker = (w) => {
    try {
      w.kill("SIGKILL");
    } catch {
      // already exited
    }
  };

  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    for (const w of activeWorkers) {
      killWorker(w);
    }
    activeWorkers.clear();
  };
  if (signal?.aborted) {
    aborted = true;
    onProgress?.({
      phase: "aborted",
      completed: 0,
      total: targetsToRun.length,
      elapsedMs: +(performance.now() - startAll).toFixed(1),
    });
    return true;
  }
  signal?.addEventListener("abort", onAbort, { once: true });

  const workerExecArgv = [];
  for (let i = 0; i < process.execArgv.length; i++) {
    const arg = process.execArgv[i];
    if (
      arg === "--input-type" ||
      arg === "-e" ||
      arg === "--eval" ||
      arg === "-p" ||
      arg === "--print"
    ) {
      i++;
      continue;
    }
    if (
      arg.startsWith("--input-type=") ||
      arg.startsWith("--eval=") ||
      arg.startsWith("--print=")
    ) {
      continue;
    }
    workerExecArgv.push(arg);
  }
  if (detectors && !workerExecArgv.includes("--expose-gc")) {
    workerExecArgv.push("--expose-gc");
  }

  const spawnWorker = () => {
    const w = fork(WORKER_PATH, [], {
      execArgv: workerExecArgv,
      // Use dedicated pipes for stdin/stdout/stderr so fd 0/1/2 never collide with the IPC fd
      // if a profiled target spawns a child process that writes to stderr.
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    w.stdout?.resume();
    w.stderr?.resume();
    activeWorkers.add(w);
    return w;
  };

  const runOneOnWorker = (worker, target, reqId, timeoutMs = perTargetTimeoutMs) =>
    new Promise((resolve) => {
      const t0 = performance.now();
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
      };
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      };
      const onMessage = (msg) => {
        if (!msg || msg.id !== reqId) return;
        finish({ ...msg, needsRespawn: false });
      };
      const onError = (err) => {
        finish({
          ok: false,
          timedOut: false,
          error: safeErrorMessage(err),
          durationMs: +(performance.now() - t0).toFixed(1),
          needsRespawn: true,
        });
      };
      const onExit = (code) => {
        finish({
          ok: false,
          timedOut: false,
          abortedBySignal: aborted,
          error: `Worker exited with code ${code}`,
          durationMs: +(performance.now() - t0).toFixed(1),
          needsRespawn: true,
        });
      };
      const timer = setTimeout(() => {
        activeWorkers.delete(worker);
        killWorker(worker);
        finish({
          ok: false,
          timedOut: true,
          error: `Target profiling timed out after ${timeoutMs}ms`,
          durationMs: +(performance.now() - t0).toFixed(1),
          needsRespawn: true,
        });
      }, timeoutMs);

      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("exit", onExit);

      const targetPlatform = /\.[jt]sx$/i.test(target.file) ? "browser" : "node";
      worker.send({
        type: "profile",
        id: reqId,
        target,
        options: {
          repoRoot: resolvedRepoRoot,
          platform: targetPlatform,
          bundle,
          fastSweep,
          detectors: Boolean(detectors),
          external,
          smallNs,
          largeN,
          maxSteps,
          calibrationDurationMs,
        },
      });
    });

  const runSlot = async (slotId) => {
    let worker = spawnWorker();
    let isColdWorker = true;
    try {
      while (!aborted && !signal?.aborted) {
        const startIdx = nextGroupIdx;
        if (startIdx >= fileGroups.length) break;
        const endIdx = Math.min(fileGroups.length, startIdx + chunkFiles);
        nextGroupIdx = endIdx;
        for (let gIdx = startIdx; gIdx < endIdx; gIdx++) {
          if (aborted || signal?.aborted) break;
          const group = fileGroups[gIdx];
          for (let tIdx = 0; tIdx < group.length; tIdx++) {
            if (aborted || signal?.aborted) break;
            const target = group[tIdx];
            onProgress?.({
              phase: "target:start",
              index: completed + 1,
              total: targetsToRun.length,
              relPath: target.relPath,
              exportName: target.exportName,
              elapsedMs: +(performance.now() - startAll).toFixed(1),
            });

            // Give a fresh worker extra grace on its first target so large shared module graphs
            // (e.g. 400+ workspace modules in apps/app) finish warming sharedRawModules once
            // instead of getting killed and respawned cold in a loop.
            const effectiveTimeoutMs =
              isColdWorker && perTargetTimeoutMs >= 1000
                ? Math.max(perTargetTimeoutMs, 15000)
                : perTargetTimeoutMs;
            const res = await runOneOnWorker(
              worker,
              target,
              `${slotId}:${gIdx}:${tIdx}`,
              effectiveTimeoutMs,
            );
            if (res.abortedBySignal || aborted) break;
            if (!res.needsRespawn) isColdWorker = false;

            completed++;
            if (res.ok) {
              ranked.push(res.entry);
              onProgress?.({
                phase: "target:done",
                index: completed,
                total: targetsToRun.length,
                relPath: target.relPath,
                exportName: target.exportName,
                entry: res.entry,
                durationMs: res.entry.durationMs,
                elapsedMs: +(performance.now() - startAll).toFixed(1),
              });
            } else {
              const failure = {
                file: target.file,
                relPath: target.relPath,
                exportName: target.exportName,
                line: target.line,
                timedOut: Boolean(res.timedOut),
                error: res.error,
                durationMs: res.durationMs,
              };
              failures.push(failure);
              onProgress?.({
                phase: "target:error",
                index: completed,
                total: targetsToRun.length,
                relPath: target.relPath,
                exportName: target.exportName,
                timedOut: failure.timedOut,
                error: failure.error,
                durationMs: failure.durationMs,
                elapsedMs: +(performance.now() - startAll).toFixed(1),
              });
            }

            const hasMore =
              tIdx + 1 < group.length || gIdx + 1 < endIdx || nextGroupIdx < fileGroups.length;
            if (res.needsRespawn && !aborted && hasMore) {
              activeWorkers.delete(worker);
              worker = spawnWorker();
              isColdWorker = true;
            }
          }
        }
      }
    } finally {
      activeWorkers.delete(worker);
      killWorker(worker);
    }
  };

  try {
    await Promise.all(Array.from({ length: poolSize }, (_, s) => runSlot(s)));
  } finally {
    signal?.removeEventListener("abort", onAbort);
    for (const w of activeWorkers) {
      killWorker(w);
    }
    activeWorkers.clear();
  }

  if (aborted) {
    onProgress?.({
      phase: "aborted",
      completed,
      total: targetsToRun.length,
      elapsedMs: +(performance.now() - startAll).toFixed(1),
    });
  }
  return aborted;
}

/**
 * Sweep a directory of JS/TS files, discover exported functions, profile each with
 * per-target error/timeout isolation, and rank results by Bottleneck Risk Score.
 */
export async function scanDirectory({
  dir,
  repoRoot,
  largeN = 200,
  maxTargets = 40,
  perTargetTimeoutMs = 15000,
  include,
  exclude,
  includeTests = false,
  testsOnly = false,
  skipTrivial = false,
  skipScripts = false,
  riskFunnel = false,
  minRiskTier = "medium",
  useTypeChecker = false,
  seedFromTests = false,
  testSearchRoot = null,
  maxTestSeedFiles = 6,
  fastSweep = true,
  detectors = false,
  concurrency = 1,
  priorityFiles = [],
  onProgress = null,
  signal = null,
  smallNs,
  maxSteps = 20,
  calibrationDurationMs = 40,
  bundle = "auto",
  external = [],
  profileFn = profileTarget,
}) {
  const effectiveSmallNs = smallNs ?? (fastSweep ? [6, 12, 24] : [8, 16, 32]);
  const startAll = performance.now();
  const absDir = path.resolve(dir);
  const resolvedRepoRoot = repoRoot ? path.resolve(repoRoot) : detectRepoRoot(absDir);
  let sourceFiles;
  let allDiscovered;
  let candidateTargets;
  let targetsFilteredTrivial = 0;
  let funnelSummary = null;

  if (riskFunnel) {
    const funnel = buildStaticRiskFunnel({
      dir: absDir,
      include,
      exclude,
      skipScripts,
      includeTests,
      minRiskTier,
      testSearchRoot: testSearchRoot ?? resolvedRepoRoot,
    });
    sourceFiles = Array.from({ length: funnel.filesScanned });
    allDiscovered = funnel.allExports;
    candidateTargets = funnel.suspects.map((s) => ({
      file: s.file,
      relPath: s.relPath,
      exportName: s.exportName,
      line: s.line,
      isAsync: s.isAsync,
      complexityScore: s.riskScore,
      staticRiskScore: s.riskScore,
      staticRiskTier: s.riskTier,
      staticRiskReasons: s.reasons,
      matchingTestFiles: s.matchingTestFiles,
    }));
    targetsFilteredTrivial = funnel.totalExports - candidateTargets.length;
    funnelSummary = {
      filesScanned: funnel.filesScanned,
      totalExports: funnel.totalExports,
      counts: funnel.counts,
      o1GlueSkipped: funnel.counts["o1-glue"] ?? 0,
      suspectsSelected: candidateTargets.length,
      testFilesIndexed: funnel.testFilesIndexed,
      stage1DurationMs: funnel.durationMs,
      typeCheckerUsed: Boolean(useTypeChecker),
      testSeededCount: 0,
    };
  } else {
    sourceFiles = discoverSourceFiles(absDir, {
      include,
      exclude,
      includeTests,
      testsOnly,
      skipScripts,
    });

    allDiscovered = [];
    for (const { file, relPath } of sourceFiles) {
      let exportsInFile = [];
      try {
        exportsInFile = discoverExportedFunctions(file);
      } catch {
        continue;
      }
      for (const exp of exportsInFile) {
        if (skipScripts && CLI_ENTRYPOINT_RE.test(exp.exportName)) continue;
        allDiscovered.push({
          file,
          relPath,
          exportName: exp.exportName,
          line: exp.line,
          isAsync: exp.isAsync,
          complexityScore: exp.complexityScore ?? 0,
        });
      }
    }

    candidateTargets = skipTrivial
      ? allDiscovered.filter((t) => t.complexityScore > 0)
      : allDiscovered;
    targetsFilteredTrivial = allDiscovered.length - candidateTargets.length;
  }

  const targetsToRun = selectTargetsBalanced(candidateTargets, maxTargets, priorityFiles);

  // Stage 2a: When useTypeChecker is enabled, group targets by nearest tsconfig.json and create
  // ONE scoped ts.Program per package in the coordinator so monorepos use each package's exact
  // compilerOptions/@/* aliases and workers never duplicate createProgram.
  if (useTypeChecker && targetsToRun.length > 0) {
    const tTc = performance.now();
    const groupsByTsconfig = new Map();
    for (const target of targetsToRun) {
      let dir = path.dirname(path.resolve(target.file));
      let cfgKey = dir;
      while (true) {
        const cand = path.join(dir, "tsconfig.json");
        if (fs.existsSync(cand)) {
          cfgKey = cand;
          break;
        }
        if (dir === resolvedRepoRoot) break;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      if (!groupsByTsconfig.has(cfgKey)) groupsByTsconfig.set(cfgKey, []);
      groupsByTsconfig.get(cfgKey).push(target);
    }

    const ctorCache = new Map();
    for (const groupTargets of groupsByTsconfig.values()) {
      const uniqueFiles = [...new Set(groupTargets.map((t) => t.file))];
      try {
        getWorkspaceTypeChecker(uniqueFiles[0], resolvedRepoRoot, { rootFiles: uniqueFiles });
        for (const target of groupTargets) {
          target.checkerInferred = inferParameterSchemasWithChecker(
            target.file,
            target.exportName,
            {
              repoRoot: resolvedRepoRoot,
            },
          );
          if (target.exportName.includes(".")) {
            const clsName = target.exportName.split(".")[0];
            const ctorKey = `${target.file}#${clsName}`;
            if (!ctorCache.has(ctorKey)) {
              ctorCache.set(
                ctorKey,
                inferParameterSchemasWithChecker(target.file, `${clsName}.constructor`, {
                  repoRoot: resolvedRepoRoot,
                }),
              );
            }
            target.checkerCtorInferred = ctorCache.get(ctorKey);
          }
        }
      } catch {
        // Fall back gracefully to AST-only synthesis for this package
      }
    }
    if (funnelSummary) {
      funnelSummary.typeCheckerDurationMs = +(performance.now() - tTc).toFixed(1);
    }
  }
  const groupedSeqTargets = groupTargetsByFile(targetsToRun).flat();
  const effectiveConcurrency =
    profileFn === profileTarget && concurrency > 1 && targetsToRun.length > 1
      ? Math.min(concurrency, groupTargetsByFile(targetsToRun).length)
      : 1;

  onProgress?.({
    phase: "discover",
    filesScanned: sourceFiles.length,
    targetsDiscovered: allDiscovered.length,
    targetsCandidates: candidateTargets.length,
    targetsFilteredTrivial,
    total: targetsToRun.length,
    concurrency: effectiveConcurrency,
    prioritizedCount:
      priorityFiles.length > 0
        ? targetsToRun.filter((t) => priorityFiles.includes(t.relPath)).length
        : 0,
  });

  const ranked = [];
  const failures = [];
  let aborted = false;

  if (effectiveConcurrency > 1) {
    aborted = await runTargetsInWorkerPool({
      targetsToRun,
      concurrency: effectiveConcurrency,
      resolvedRepoRoot,
      bundle,
      fastSweep,
      detectors,
      external,
      smallNs: effectiveSmallNs,
      largeN,
      maxSteps,
      calibrationDurationMs,
      perTargetTimeoutMs,
      startAll,
      onProgress,
      signal,
      ranked,
      failures,
    });
  } else {
    const swallowSweepAsyncError = () => {
      // Isolate fire-and-forget async rejections or timer errors spawned by target code.
    };
    process.on("unhandledRejection", swallowSweepAsyncError);
    process.on("uncaughtException", swallowSweepAsyncError);

    try {
      for (let i = 0; i < groupedSeqTargets.length; i++) {
        if (signal?.aborted) {
          aborted = true;
          onProgress?.({
            phase: "aborted",
            completed: i,
            total: groupedSeqTargets.length,
            elapsedMs: +(performance.now() - startAll).toFixed(1),
          });
          break;
        }
        const target = groupedSeqTargets[i];
        const t0 = performance.now();
        const targetPlatform = /\.[jt]sx$/i.test(target.file) ? "browser" : "node";
        onProgress?.({
          phase: "target:start",
          index: i + 1,
          total: groupedSeqTargets.length,
          relPath: target.relPath,
          exportName: target.exportName,
          elapsedMs: +(performance.now() - startAll).toFixed(1),
        });
        try {
          const result = await runWithTimeout(
            () =>
              profileFn({
                file: target.file,
                exportName: target.exportName,
                repoRoot: resolvedRepoRoot,
                platform: targetPlatform,
                bundle,
                reuseFileBundle: true,
                fastSweep,
                allowConstructorFallback: !seedFromTests,
                external,
                smallNs: effectiveSmallNs,
                largeN,
                maxSteps,
                calibrationDurationMs,
                checkerInferred: target.checkerInferred ?? null,
                checkerCtorInferred: target.checkerCtorInferred ?? null,
                detectors: Boolean(detectors),
              }),
            perTargetTimeoutMs,
          );

          const risk = computeBottleneckRiskScore(result);
          const hotspots = (result.projection?.hotspots ?? []).slice(0, 5);
          const entry = {
            rank: 0,
            file: target.file,
            relPath: target.relPath,
            exportName: target.exportName,
            line: target.line,
            isAsync: target.isAsync,
            complexityScore: target.complexityScore ?? 0,
            riskScore: risk.riskScore,
            riskTier: risk.riskTier,
            detectorFindings: result.detectorFindings ?? [],
            isSuperlinear: risk.isSuperlinear,
            isSerialWaterfall: risk.isSerialWaterfall,
            reasons: risk.reasons,
            globalAlpha: Number(result.scaling?.globalAlpha ?? 0),
            globalR2: Number(result.scaling?.globalR2 ?? 0),
            ioPattern: result.ioBreakdown?.ioPattern ?? "none",
            ioAlpha: Number(result.ioBreakdown?.ioAlpha ?? 0),
            serialAwaitDepth: Number(result.ioBreakdown?.serialAwaitDepth ?? 0),
            totalIoOps: Number(result.ioBreakdown?.totalIoOps ?? 0),
            predictedCpuMs: +risk.predictedCpuMs.toFixed(4),
            predictedIoWallMs: +risk.predictedIoWallMs.toFixed(4),
            predictedTotalWallMs: +risk.predictedTotalWallMs.toFixed(4),
            wallAlpha: Number(result.projection?.wallAlpha ?? result.ioBreakdown?.wallAlpha ?? 0),
            calN: result.calibration?.calN ?? effectiveSmallNs[effectiveSmallNs.length - 1],
            largeN: result.projection?.largeN ?? largeN,
            topHotspot: hotspots[0] ?? null,
            hotspots,
            pathsExplored: result.concolic?.pathsExplored ?? 0,
            slowPathGain: result.concolic?.slowPathGain ?? 0,
            durationMs: +(performance.now() - t0).toFixed(1),
          };
          ranked.push(entry);
          onProgress?.({
            phase: "target:done",
            index: i + 1,
            total: targetsToRun.length,
            relPath: target.relPath,
            exportName: target.exportName,
            entry,
            durationMs: entry.durationMs,
            elapsedMs: +(performance.now() - startAll).toFixed(1),
          });
        } catch (err) {
          const failure = {
            file: target.file,
            relPath: target.relPath,
            exportName: target.exportName,
            line: target.line,
            timedOut: err?.code === "ETIMEDOUT",
            error: safeErrorMessage(err),
            durationMs: +(performance.now() - t0).toFixed(1),
          };
          failures.push(failure);
          onProgress?.({
            phase: "target:error",
            index: i + 1,
            total: targetsToRun.length,
            relPath: target.relPath,
            exportName: target.exportName,
            timedOut: failure.timedOut,
            error: failure.error,
            durationMs: failure.durationMs,
            elapsedMs: +(performance.now() - startAll).toFixed(1),
          });
        }
      }
    } finally {
      clearSandboxTimers();
      await new Promise((resolve) => setTimeout(resolve, 0));
      process.off("unhandledRejection", swallowSweepAsyncError);
      process.off("uncaughtException", swallowSweepAsyncError);
    }
  }

  // Stage 2b: Test-Seeded Capture-and-Scale fallback for stateful/branded targets that failed
  // isolated synthetic profiling but have matching unit tests in the repo.
  if (seedFromTests && !aborted && failures.length > 0) {
    const failedByKey = new Map();
    for (const f of failures) {
      failedByKey.set(`${f.file}#${f.exportName}`, f);
    }
    const testGroups = new Map();
    for (const target of targetsToRun) {
      const key = `${target.file}#${target.exportName}`;
      if (!failedByKey.has(key)) continue;
      const testFile = target.matchingTestFiles?.[0];
      if (!testFile) continue;
      if (!testGroups.has(testFile)) testGroups.set(testFile, []);
      testGroups.get(testFile).push(target);
    }
    let testRuns = 0;
    const recoveredKeys = new Set();
    for (const [testFile, groupTargets] of testGroups.entries()) {
      if (testRuns >= maxTestSeedFiles || signal?.aborted) break;
      testRuns++;
      const seedRes = await captureAndProfileFromTests({
        testFile,
        targets: groupTargets,
        cwd: resolvedRepoRoot,
        timeoutMs: Math.max(perTargetTimeoutMs, 15000),
        largeN,
        smallNs: effectiveSmallNs,
      });
      for (const cap of seedRes.captured ?? []) {
        const key = `${cap.file}#${cap.exportName}`;
        if (recoveredKeys.has(key)) continue;
        recoveredKeys.add(key);
        const isSuperlinear = cap.globalAlpha >= 1.55 && cap.r2 >= 0.85;
        ranked.push({
          rank: 0,
          file: cap.file,
          relPath: cap.relPath,
          exportName: cap.exportName,
          line: failedByKey.get(key)?.line ?? 1,
          source: "test-seeded",
          riskScore: isSuperlinear
            ? Math.round(50 + cap.globalAlpha * 20)
            : Math.round(cap.globalAlpha * 10),
          riskTier: isSuperlinear ? "high" : "low",
          isSuperlinear,
          isSerialWaterfall: false,
          reasons: isSuperlinear
            ? [`Test-seeded superlinear CPU: alpha=${cap.globalAlpha} (R^2=${cap.r2})`]
            : [`Test-seeded live profile (alpha=${cap.globalAlpha})`],
          globalAlpha: cap.globalAlpha,
          globalR2: cap.r2,
          ioPattern: "none",
          ioAlpha: 0,
          serialAwaitDepth: 0,
          totalIoOps: 0,
          predictedCpuMs: cap.predictedMs,
          predictedIoWallMs: 0,
          predictedTotalWallMs: cap.predictedMs,
          wallAlpha: cap.globalAlpha,
          calN: effectiveSmallNs[effectiveSmallNs.length - 1],
          largeN,
          topHotspot: null,
          hotspots: [],
          pathsExplored: 1,
          slowPathGain: 1,
          durationMs: seedRes.durationMs,
        });
      }
    }
    if (recoveredKeys.size > 0) {
      for (let i = failures.length - 1; i >= 0; i--) {
        if (recoveredKeys.has(`${failures[i].file}#${failures[i].exportName}`)) {
          failures.splice(i, 1);
        }
      }
      if (funnelSummary) funnelSummary.testSeededCount = recoveredKeys.size;
    }
  }

  ranked.sort((a, b) => {
    if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
    if (b.predictedTotalWallMs !== a.predictedTotalWallMs) {
      return b.predictedTotalWallMs - a.predictedTotalWallMs;
    }
    return a.relPath.localeCompare(b.relPath) || a.exportName.localeCompare(b.exportName);
  });

  ranked.forEach((entry, idx) => {
    entry.rank = idx + 1;
  });

  const superlinearCount = ranked.filter((r) => r.isSuperlinear).length;
  const serialWaterfallCount = ranked.filter((r) => r.isSerialWaterfall).length;
  const highRiskCount = ranked.filter(
    (r) => r.riskTier === "critical" || r.riskTier === "high",
  ).length;
  const maxGlobalAlpha = ranked.reduce((m, r) => Math.max(m, r.globalAlpha), 0);
  const maxPredictedWallMs = ranked.reduce((m, r) => Math.max(m, r.predictedTotalWallMs), 0);

  return {
    dir: absDir,
    filesScanned: sourceFiles.length,
    targetsDiscovered: allDiscovered.length,
    targetsCandidates: candidateTargets.length,
    targetsFilteredTrivial,
    targetsProfiled: ranked.length,
    targetsFailed: failures.length,
    concurrency: effectiveConcurrency,
    aborted,
    ranked,
    ...(funnelSummary ? { funnelSummary } : {}),
    summary: {
      largeN,
      maxTargets,
      concurrency: effectiveConcurrency,
      targetsFilteredTrivial,
      truncatedByMaxTargets: candidateTargets.length > targetsToRun.length,
      aborted,
      superlinearCount,
      serialWaterfallCount,
      highRiskCount,
      maxGlobalAlpha: +maxGlobalAlpha.toFixed(3),
      maxPredictedWallMs: +maxPredictedWallMs.toFixed(4),
      totalDurationMs: +(performance.now() - startAll).toFixed(1),
      failures,
    },
  };
}
