import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { isBitmaskShiftIndexUse, isStringType } from "../../ast-primitives/src/index.mjs";
import { getCachedSourceFile } from "../../cli/src/source-cache.mjs";
import {
  collectBindingNames,
  collectLoopVariantVars,
  collectParamNames,
} from "../../loop-hoist-analyzer/src/loop-vars.mjs";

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
  "scripts",
  "bench",
  "evals",
  "vendor",
]);

const CODE_FILE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_FILE_RE = /\.(test|spec)\.[^.]+$|\.d\.ts$/;

const LOOP_CALLBACK_METHODS = new Set([
  "map",
  "filter",
  "forEach",
  "reduce",
  "reduceRight",
  "some",
  "every",
  "flatMap",
  "find",
  "findIndex",
]);

const LINEAR_SCAN_METHODS = new Set([
  "includes",
  "indexOf",
  "lastIndexOf",
  "find",
  "findIndex",
  "some",
]);

const CALLBACK_SCAN_METHODS = new Set(["find", "findIndex", "some"]);
const SORT_METHODS = new Set(["sort", "toSorted"]);
const SORT_SCAN_METHODS = new Set(["indexOf", "findIndex", "find", "includes"]);

const SMALL_ARRAY_LIMIT = 12;

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (!CODE_FILE_RE.test(entry.name)) continue;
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
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function extractBindingNames(binding, out = new Set()) {
  return collectBindingNames(binding, out);
}

function extractParamNames(fnNode) {
  return collectParamNames(fnNode);
}

function getRootIdentifier(expr) {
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

function isStringLiteralLike(node) {
  const cur = unwrapExpr(node);
  return (
    ts.isStringLiteral(cur) ||
    ts.isNoSubstitutionTemplateLiteral(cur) ||
    ts.isTemplateExpression(cur)
  );
}

function isLiteralExpr(node) {
  const cur = unwrapExpr(node);
  return (
    isStringLiteralLike(cur) ||
    ts.isNumericLiteral(cur) ||
    cur.kind === ts.SyntaxKind.TrueKeyword ||
    cur.kind === ts.SyntaxKind.FalseKeyword ||
    cur.kind === ts.SyntaxKind.NullKeyword
  );
}

function referencesAnyVar(node, targetVars, shadowed = new Set()) {
  if (!node || targetVars.size === 0) return false;
  let found = false;

  function visit(n, currentShadow) {
    if (found) return;
    if (ts.isIdentifier(n)) {
      // Ignore property name position in `obj.prop` or `{ prop: val }`
      const parent = n.parent;
      if (parent && ts.isPropertyAccessExpression(parent) && parent.name === n) return;
      if (parent && ts.isPropertyAssignment(parent) && parent.name === n) return;
      if (targetVars.has(n.text) && !currentShadow.has(n.text)) {
        found = true;
      }
      return;
    }
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n)) {
      const nextShadow = new Set(currentShadow);
      for (const name of extractParamNames(n)) nextShadow.add(name);
      ts.forEachChild(n, (c) => visit(c, nextShadow));
      return;
    }
    ts.forEachChild(n, (c) => visit(c, currentShadow));
  }

  visit(node, shadowed);
  return found;
}

function containsJsonParse(node, sf) {
  let found = false;
  function visit(n) {
    if (found) return;
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText(sf).replace(/\s+/g, "");
      if (callee === "JSON.parse") {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(node);
  return found;
}

function isStorageGetItemCall(node, sf) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return null;
  if (node.expression.name.text !== "getItem") return null;
  const target = node.expression.expression.getText(sf).replace(/\s+/g, "");
  if (
    target === "localStorage" ||
    target === "window.localStorage" ||
    target === "globalThis.localStorage"
  ) {
    return "localStorage";
  }
  if (
    target === "sessionStorage" ||
    target === "window.sessionStorage" ||
    target === "globalThis.sessionStorage"
  ) {
    return "sessionStorage";
  }
  return null;
}

function hasJsonParseAncestor(node, stopNode, sf) {
  let cur = node.parent;
  while (cur && cur !== stopNode) {
    if (ts.isCallExpression(cur)) {
      const callee = cur.expression.getText(sf).replace(/\s+/g, "");
      if (callee === "JSON.parse") return true;
    }
    cur = cur.parent;
  }
  return false;
}

function inspectConstTableInitializer(init, smallConstArrays, smallTableProps) {
  let sawArray = false;
  let hasLargeArray = false;
  const localPropArrays = new Map(); // propName -> { sawSmall: bool, sawLarge: bool }

  const recordProp = (propName, isSmall) => {
    let entry = localPropArrays.get(propName);
    if (!entry) {
      entry = { sawSmall: false, sawLarge: false };
      localPropArrays.set(propName, entry);
    }
    if (isSmall) entry.sawSmall = true;
    else entry.sawLarge = true;
  };

  const scan = (n, currentProp) => {
    let u = unwrapExpr(n);
    if (
      ts.isCallExpression(u) &&
      ts.isPropertyAccessExpression(u.expression) &&
      ts.isIdentifier(u.expression.expression) &&
      u.expression.expression.text === "Object" &&
      u.expression.name.text === "freeze" &&
      u.arguments.length === 1
    ) {
      u = unwrapExpr(u.arguments[0]);
    }
    if (ts.isArrayLiteralExpression(u)) {
      sawArray = true;
      const isSmall = u.elements.length <= SMALL_ARRAY_LIMIT;
      if (!isSmall) hasLargeArray = true;
      if (currentProp) recordProp(currentProp, isSmall);
      return;
    }
    if (ts.isIdentifier(u) && smallConstArrays.has(u.text)) {
      sawArray = true;
      if (currentProp) recordProp(currentProp, true);
      return;
    }
    if (ts.isObjectLiteralExpression(u)) {
      for (const prop of u.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const pName =
            ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
          scan(prop.initializer, pName);
        } else if (ts.isSpreadAssignment(prop)) {
          scan(prop.expression, currentProp);
        }
      }
    }
  };

  scan(init, null);
  for (const [pName, info] of localPropArrays) {
    if (info.sawSmall && !info.sawLarge) {
      smallTableProps.add(pName);
    }
  }
  return sawArray && !hasLargeArray;
}

function collectLocalConstTables(sf) {
  const smallConstArrays = new Set();
  const smallConstTables = new Set();
  const smallConstObjects = new Set();
  const smallTableProps = new Set();
  const stringVars = new Set();
  const smallArrayReturningFns = new Set();

  const isSmallTupleType = (t) => {
    if (!t) return false;
    const inner = ts.isTypeOperatorNode(t) ? t.type : t;
    return ts.isTupleTypeNode(inner) && inner.elements.length <= SMALL_ARRAY_LIMIT;
  };
  const isSmallLitOrFiltered = (expr) => {
    const u = unwrapExpr(expr);
    if (
      ts.isArrayLiteralExpression(u) &&
      u.elements.length <= SMALL_ARRAY_LIMIT &&
      !u.elements.some((e) => ts.isSpreadElement(e))
    ) {
      return true;
    }
    if (
      ts.isCallExpression(u) &&
      ts.isPropertyAccessExpression(u.expression) &&
      (u.expression.name.text === "filter" || u.expression.name.text === "map")
    ) {
      return isSmallLitOrFiltered(u.expression.expression);
    }
    return false;
  };

  function collectSmallFns(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isArrowFunction(node.initializer) &&
      !ts.isBlock(node.initializer.body) &&
      isSmallLitOrFiltered(node.initializer.body)
    ) {
      smallArrayReturningFns.add(node.name.text);
    }
    ts.forEachChild(node, collectSmallFns);
  }
  collectSmallFns(sf);

  function visit(node) {
    if (ts.isParameter(node) && ts.isIdentifier(node.name) && isSmallTupleType(node.type)) {
      smallConstArrays.add(node.name.text);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text;
      if (node.type && node.type.kind === ts.SyntaxKind.StringKeyword) {
        stringVars.add(name);
      }
      if (isSmallTupleType(node.type)) {
        smallConstArrays.add(name);
      }
      if (node.initializer) {
        let init = unwrapExpr(node.initializer);
        if (
          ts.isCallExpression(init) &&
          ts.isPropertyAccessExpression(init.expression) &&
          ts.isIdentifier(init.expression.expression) &&
          init.expression.expression.text === "Object" &&
          init.expression.name.text === "freeze" &&
          init.arguments.length === 1
        ) {
          init = unwrapExpr(init.arguments[0]);
        }
        const list = node.parent;
        const isConst =
          ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0;
        const isSmallLitArray = (expr) => isSmallLitOrFiltered(expr);
        const isSmallTernaryArray = (expr) => {
          const u = unwrapExpr(expr);
          return (
            ts.isConditionalExpression(u) &&
            isSmallLitArray(u.whenTrue) &&
            isSmallLitArray(u.whenFalse)
          );
        };
        const isSmallHelperCall = (expr) => {
          const u = unwrapExpr(expr);
          return (
            ts.isCallExpression(u) &&
            ts.isIdentifier(u.expression) &&
            smallArrayReturningFns.has(u.expression.text)
          );
        };
        const isNeverGrownVar = (varName) => {
          const esc = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          return !new RegExp(`\\b${esc}\\.(?:push|unshift|splice|concat)\\s*\\(`).test(sf.text);
        };
        if (
          (isSmallLitArray(init) || isSmallTernaryArray(init) || isSmallHelperCall(init)) &&
          (isConst || isNeverGrownVar(name))
        ) {
          smallConstArrays.add(name);
        } else if (
          ts.isCallExpression(init) &&
          ts.isPropertyAccessExpression(init.expression) &&
          init.expression.name.text === "split" &&
          init.arguments.length === 1 &&
          ts.isStringLiteral(init.arguments[0]) &&
          init.arguments[0].text === "" &&
          (isConst || isNeverGrownVar(name)) &&
          (() => {
            const initText = init.getText(sf);
            // Match `const chars = "0123456789".split("")` or `var hanidecChars = numberingSystems.hanidec[0].replace(...).split("")`
            if (ts.isStringLiteral(unwrapExpr(init.expression.expression))) {
              return unwrapExpr(init.expression.expression).text.length <= SMALL_ARRAY_LIMIT;
            }
            const propM = initText.match(/\.([A-Za-z_$][\w$]*)\s*\[\s*0\s*\]/);
            return Boolean(propM && smallTableProps.has(propM[1]));
          })()
        ) {
          smallConstArrays.add(name);
        } else if (
          ts.isCallExpression(init) &&
          ts.isPropertyAccessExpression(init.expression) &&
          /^(?:reverse|slice|filter|map)$/.test(init.expression.name.text) &&
          (() => {
            let root = unwrapExpr(init.expression.expression);
            while (
              ts.isCallExpression(root) &&
              ts.isPropertyAccessExpression(root.expression) &&
              /^(?:slice|reverse|filter|map)$/.test(root.expression.name.text)
            ) {
              root = unwrapExpr(root.expression.expression);
            }
            return (
              (ts.isIdentifier(root) && smallConstArrays.has(root.text)) ||
              (ts.isArrayLiteralExpression(root) && root.elements.length <= SMALL_ARRAY_LIMIT)
            );
          })() &&
          (isConst || isNeverGrownVar(name))
        ) {
          smallConstArrays.add(name);
        } else if (
          isConst &&
          ts.isCallExpression(init) &&
          ts.isPropertyAccessExpression(init.expression) &&
          /^(?:filter|map|slice)$/.test(init.expression.name.text) &&
          ts.isArrayLiteralExpression(unwrapExpr(init.expression.expression)) &&
          unwrapExpr(init.expression.expression).elements.length <= SMALL_ARRAY_LIMIT
        ) {
          smallConstArrays.add(name);
        } else if (
          isConst &&
          ts.isNewExpression(init) &&
          ts.isIdentifier(init.expression) &&
          (init.expression.text === "Map" || init.expression.text === "Set") &&
          init.arguments &&
          init.arguments.length === 1
        ) {
          const arg0 = unwrapExpr(init.arguments[0]);
          if (ts.isArrayLiteralExpression(arg0) && arg0.elements.length <= SMALL_ARRAY_LIMIT) {
            smallConstArrays.add(name);
          }
        } else if (
          isConst &&
          ts.isCallExpression(init) &&
          ts.isPropertyAccessExpression(init.expression) &&
          init.expression.name.text === "slice" &&
          init.arguments.length === 2 &&
          ts.isNumericLiteral(init.arguments[0]) &&
          Number(init.arguments[0].text) === 0 &&
          ts.isNumericLiteral(init.arguments[1]) &&
          Number(init.arguments[1].text) <= 16
        ) {
          smallConstArrays.add(name);
        } else if (
          isConst &&
          ts.isElementAccessExpression(init) &&
          ts.isIdentifier(init.expression) &&
          smallConstTables.has(init.expression.text)
        ) {
          smallConstArrays.add(name);
        } else if (ts.isObjectLiteralExpression(init) && (isConst || isNeverGrownVar(name))) {
          if (
            init.properties.length <= SMALL_ARRAY_LIMIT &&
            !init.properties.some((p) => ts.isSpreadAssignment(p))
          ) {
            smallConstObjects.add(name);
          }
          if (inspectConstTableInitializer(init, smallConstArrays, smallTableProps)) {
            smallConstTables.add(name);
          }
        } else if (
          isStringLiteralLike(init) ||
          (ts.isCallExpression(init) &&
            ts.isPropertyAccessExpression(init.expression) &&
            init.expression.name.text === "getAttribute")
        ) {
          stringVars.add(name);
        }
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      ts.isIdentifier(node.left.expression) &&
      node.left.expression.text === "module" &&
      node.left.name.text === "exports"
    ) {
      const rhs = unwrapExpr(node.right);
      if (ts.isObjectLiteralExpression(rhs)) {
        inspectConstTableInitializer(rhs, smallConstArrays, smallTableProps);
      }
    } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      if (node.type && node.type.kind === ts.SyntaxKind.StringKeyword) {
        stringVars.add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return { smallConstArrays, smallConstTables, smallConstObjects, smallTableProps, stringVars };
}

function resolveRelativeImportPath(fromFile, specifier) {
  if (!fromFile || !specifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.js"),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

function collectFileMetadata(sf, filePath = null, importCache = null) {
  const { smallConstArrays, smallConstTables, smallConstObjects, smallTableProps, stringVars } =
    collectLocalConstTables(sf);

  if (filePath && importCache) {
    const loadDepMeta = (spec) => {
      if (!spec || !spec.startsWith(".")) return null;
      const resolved = resolveRelativeImportPath(filePath, spec);
      if (!resolved) return null;
      let depMeta = importCache.get(resolved);
      if (!depMeta) {
        try {
          const depText = fs.readFileSync(resolved, "utf8");
          const depKind =
            resolved.endsWith(".tsx") || resolved.endsWith(".jsx")
              ? ts.ScriptKind.TSX
              : ts.ScriptKind.TS;
          const depSf = getCachedSourceFile(resolved, depText, depKind);
          depMeta = collectLocalConstTables(depSf);
        } catch {
          depMeta = {
            smallConstArrays: new Set(),
            smallConstTables: new Set(),
            smallConstObjects: new Set(),
            smallTableProps: new Set(),
          };
        }
        importCache.set(resolved, depMeta);
      }
      return depMeta;
    };

    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        stmt.importClause
      ) {
        const depMeta = loadDepMeta(stmt.moduleSpecifier.text);
        if (!depMeta) continue;
        for (const p of depMeta.smallTableProps) smallTableProps.add(p);
        const bindings = stmt.importClause.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const origName = el.propertyName ? el.propertyName.text : el.name.text;
            const localName = el.name.text;
            if (depMeta.smallConstArrays.has(origName)) smallConstArrays.add(localName);
            if (depMeta.smallConstTables.has(origName)) smallConstTables.add(localName);
            if (depMeta.smallConstObjects?.has(origName)) smallConstObjects.add(localName);
          }
        } else if (bindings && ts.isNamespaceImport(bindings)) {
          for (const arrName of depMeta.smallConstArrays) smallTableProps.add(arrName);
          for (const tblName of depMeta.smallConstTables) smallTableProps.add(tblName);
        }
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            decl.initializer &&
            ts.isCallExpression(decl.initializer) &&
            ts.isIdentifier(decl.initializer.expression) &&
            decl.initializer.expression.text === "require" &&
            decl.initializer.arguments.length === 1 &&
            ts.isStringLiteral(decl.initializer.arguments[0])
          ) {
            const depMeta = loadDepMeta(decl.initializer.arguments[0].text);
            if (!depMeta) continue;
            for (const p of depMeta.smallTableProps) smallTableProps.add(p);
            if (ts.isObjectBindingPattern(decl.name)) {
              for (const el of decl.name.elements) {
                const origName = el.propertyName
                  ? el.propertyName.getText(sf)
                  : ts.isIdentifier(el.name)
                    ? el.name.text
                    : null;
                const localName = ts.isIdentifier(el.name) ? el.name.text : null;
                if (origName && localName) {
                  if (depMeta.smallConstArrays.has(origName)) smallConstArrays.add(localName);
                  if (depMeta.smallConstTables.has(origName)) smallConstTables.add(localName);
                  if (depMeta.smallConstObjects?.has(origName)) smallConstObjects.add(localName);
                }
              }
            }
          }
        }
      }
    }
  }

  return { smallConstArrays, smallConstTables, smallConstObjects, smallTableProps, stringVars };
}

function analyzeFile(relFile, sf, findings, filePath = null, importCache = null) {
  const { smallConstArrays, smallConstTables, smallConstObjects, smallTableProps, stringVars } =
    collectFileMetadata(sf, filePath, importCache);
  const loopStack = [];
  const sortStack = [];

  function getAllLoopVars() {
    const out = new Set();
    for (const frame of loopStack) {
      for (const v of frame.vars) out.add(v);
    }
    return out;
  }

  function getAllLoopVariantVars() {
    const out = new Set();
    for (const frame of loopStack) {
      for (const v of frame.locals) out.add(v);
      for (const v of frame.variantVars) out.add(v);
    }
    return out;
  }

  function isLocalToAnyLoop(name) {
    for (const frame of loopStack) {
      if (frame.locals.has(name)) return true;
    }
    return false;
  }

  function getEnclosingFnName(node, currentFn) {
    if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
    if (ts.isMethodDeclaration(node) && node.name) return node.name.getText(sf);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isFunctionLike(node.initializer)
    ) {
      return node.name.text;
    }
    if (ts.isPropertyAssignment(node) && node.initializer && ts.isFunctionLike(node.initializer)) {
      return node.name.getText(sf);
    }
    return currentFn;
  }

  function walk(node, currentFn) {
    const fnName = getEnclosingFnName(node, currentFn);

    // Isolate deferred function bodies (e.g. JSX `onKeyDown={(ev) => ...}` inside `.map(...)`)
    // from outer loops; synchronous iteration callbacks are walked via `walk(cb.body, fnName)`.
    if (ts.isFunctionLike(node) && loopStack.length > 0) {
      const savedLoops = loopStack.splice(0, loopStack.length);
      ts.forEachChild(node, (child) => walk(child, fnName));
      loopStack.push(...savedLoops);
      return;
    }

    // Track loop-local variables & aliases inside active loops
    if (loopStack.length > 0 && ts.isVariableDeclaration(node)) {
      const top = loopStack[loopStack.length - 1];
      const names = extractBindingNames(node.name);
      for (const n of names) top.locals.add(n);
      if (node.initializer) {
        const allVars = getAllLoopVars();
        if (
          referencesAnyVar(node.initializer, allVars) ||
          ((top.kind === "while" || top.kind === "do-while") && !isLiteralExpr(node.initializer))
        ) {
          for (const n of names) top.vars.add(n);
        }
      }
    }

    // Statement loops
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      const vars = extractBindingNames(node.initializer);
      const variantVars = collectLoopVariantVars(node, {
        includeLocals: true,
        includeMutatingMethods: false,
        includeNestedCallbackParams: true,
      });
      const kind = ts.isForOfStatement(node) ? "for..of" : "for..in";
      walk(node.expression, fnName);
      // Skip `for..of` loops over small constant arrays (<= 12 items) or params typed as arrays of small const unions
      let isSmallConstForOf = false;
      if (ts.isForOfStatement(node)) {
        const iter = unwrapExpr(node.expression);
        if (ts.isArrayLiteralExpression(iter) && iter.elements.length <= 12) {
          isSmallConstForOf = true;
        } else if (
          ts.isCallExpression(iter) &&
          ts.isPropertyAccessExpression(iter.expression) &&
          /^(?:keys|values|entries)$/.test(iter.expression.name.text) &&
          ((ts.isIdentifier(iter.expression.expression) &&
            smallConstArrays.has(iter.expression.expression.text)) ||
            (ts.isIdentifier(iter.expression.expression) &&
              iter.expression.expression.text === "Object" &&
              iter.arguments.length === 1 &&
              ts.isIdentifier(iter.arguments[0]) &&
              smallConstObjects.has(iter.arguments[0].text)))
        ) {
          isSmallConstForOf = true;
        } else if (ts.isIdentifier(iter)) {
          if (smallConstArrays.has(iter.text)) {
            isSmallConstForOf = true;
          } else {
            // Check if `iter` is a parameter typed `readonly Encoding[]` where `type Encoding = (typeof SMALL_CONST)[number]`
            let curFn = node.parent;
            while (curFn && !ts.isSourceFile(curFn)) {
              if (ts.isFunctionLike(curFn)) {
                const param = curFn.parameters.find(
                  (p) => ts.isIdentifier(p.name) && p.name.text === iter.text,
                );
                if (param?.type) {
                  const typeText = param.type.getText(sf);
                  const elemMatch = typeText.match(/^(?:readonly\s+)?([A-Z]\w*)\[\]$/);
                  if (elemMatch) {
                    const aliasRe = new RegExp(
                      `\\btype\\s+${elemMatch[1]}\\s*=\\s*\\(?\\s*typeof\\s+([A-Za-z_$][\\w$]*)\\s*\\)?\\s*\\[\\s*number\\s*\\]`,
                    );
                    const am = sf.text.match(aliasRe);
                    if (am && smallConstArrays.has(am[1])) {
                      isSmallConstForOf = true;
                    }
                  }
                }
                break;
              }
              curFn = curFn.parent;
            }
          }
        }
      }
      if (isSmallConstForOf) {
        walk(node.statement, fnName);
        return;
      }
      loopStack.push({ kind, vars, locals: new Set(vars), variantVars, node });
      walk(node.statement, fnName);
      loopStack.pop();
      return;
    }

    if (ts.isForStatement(node)) {
      const vars = extractBindingNames(node.initializer);
      const variantVars = collectLoopVariantVars(node, {
        includeLocals: true,
        includeMutatingMethods: false,
        includeNestedCallbackParams: true,
      });
      if (node.initializer) walk(node.initializer, fnName);
      if (node.condition) walk(node.condition, fnName);
      if (node.incrementor) walk(node.incrementor, fnName);
      // Skip `for (let i = 0; i < smallConstArr.length; i++)` over fixed-size constant arrays
      let isSmallConstFor = false;
      if (node.condition) {
        const condMatch = node.condition.getText(sf).match(/<\s*([A-Za-z_$][\w$]*)\.length\b/);
        if (condMatch && smallConstArrays.has(condMatch[1])) {
          isSmallConstFor = true;
        }
      }
      if (isSmallConstFor) {
        walk(node.statement, fnName);
        return;
      }
      loopStack.push({ kind: "for", vars, locals: new Set(vars), variantVars, node });
      walk(node.statement, fnName);
      loopStack.pop();
      return;
    }

    if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      const kind = ts.isWhileStatement(node) ? "while" : "do-while";
      const vars = new Set();
      // Collect identifiers referenced in the condition (e.g. `while (i < n)`)
      function collectCondIds(n) {
        if (ts.isIdentifier(n)) {
          const p = n.parent;
          if (!(p && ts.isPropertyAccessExpression(p) && p.name === n)) {
            vars.add(n.text);
          }
        }
        ts.forEachChild(n, collectCondIds);
      }
      collectCondIds(node.expression);
      const variantVars = collectLoopVariantVars(node, {
        includeLocals: true,
        includeMutatingMethods: false,
        includeNestedCallbackParams: true,
      });
      walk(node.expression, fnName);
      loopStack.push({ kind, vars, locals: new Set(), variantVars, node });
      walk(node.statement, fnName);
      loopStack.pop();
      return;
    }

    // CallExpression checks
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const methodName = node.expression.name.text;
      const receiver = unwrapExpr(node.expression.expression);

      // Rule 3: loop-storage-parse
      if (loopStack.length > 0) {
        const storageKind = isStorageGetItemCall(node, sf);
        if (storageKind) {
          const topLoop = loopStack[loopStack.length - 1];
          const pairedWithJsonParse =
            hasJsonParseAncestor(node, topLoop.node, sf) || containsJsonParse(topLoop.node, sf);
          findings.push({
            rule: "loop-storage-parse",
            severity: pairedWithJsonParse ? "high" : "medium",
            score: pairedWithJsonParse ? 92 : 80,
            file: relFile,
            line: getLine(sf, node),
            fn: fnName,
            message: pairedWithJsonParse
              ? `${storageKind}.getItem() paired with JSON.parse() inside ${topLoop.kind} loop causes repeated synchronous storage reads and parsing`
              : `${storageKind}.getItem() called inside ${topLoop.kind} loop; hoist storage read outside the loop`,
          });
        }
      }

      // Rule 2: sort-comparator-linear-scan
      let reportedSortScan = false;
      if (sortStack.length > 0 && SORT_SCAN_METHODS.has(methodName)) {
        const sortFrame = sortStack[sortStack.length - 1];
        const arg0 = node.arguments[0];
        const isSmallInlineArray =
          ts.isArrayLiteralExpression(receiver) && receiver.elements.length <= SMALL_ARRAY_LIMIT;
        const isStringRec = isStringLiteralLike(receiver);
        const rootId = getRootIdentifier(receiver);
        const isSmallConst = ts.isIdentifier(receiver) && smallConstArrays.has(receiver.text);
        const recvTextPre = receiver.getText(sf);
        const isStringNamed =
          !CALLBACK_SCAN_METHODS.has(methodName) &&
          /(?:Name|Str|String|Text|Label|Title|Lower|Upper|Trimmed|Path|Url|Key|Id)$/i.test(
            recvTextPre,
          );
        const isKnownString =
          (ts.isIdentifier(receiver) &&
            stringVars.has(receiver.text) &&
            !CALLBACK_SCAN_METHODS.has(methodName)) ||
          isStringNamed;
        const isStringLiteralArgOnParam =
          !CALLBACK_SCAN_METHODS.has(methodName) &&
          arg0 &&
          isStringLiteralLike(arg0) &&
          rootId &&
          sortFrame.params.has(rootId);

        if (
          !isSmallInlineArray &&
          !isStringRec &&
          !isSmallConst &&
          !isKnownString &&
          !isStringLiteralArgOnParam &&
          (ts.isIdentifier(receiver) ||
            ts.isPropertyAccessExpression(receiver) ||
            ts.isElementAccessExpression(receiver) ||
            ts.isArrayLiteralExpression(receiver))
        ) {
          reportedSortScan = true;
          const recvText = receiver.getText(sf);
          findings.push({
            rule: "sort-comparator-linear-scan",
            severity: "high",
            score: 94,
            file: relFile,
            line: getLine(sf, node),
            fn: fnName,
            message: `Linear scan \`${recvText}.${methodName}(...)\` inside \`.${sortFrame.method}()\` comparator degrades O(N log N) sort to O(N^2 log N); precompute a Map/Set lookup table`,
          });
        }
      }

      // Rule 1: nested-linear-scan
      if (!reportedSortScan && loopStack.length > 0 && LINEAR_SCAN_METHODS.has(methodName)) {
        const isSmallInlineArray =
          ts.isArrayLiteralExpression(receiver) &&
          (receiver.elements.length <= SMALL_ARRAY_LIMIT ||
            (!receiver.elements.some(ts.isSpreadElement) && receiver.elements.length <= 32));
        const isStringRec = isStringLiteralLike(receiver);
        const isValidReceiver =
          ts.isIdentifier(receiver) ||
          ts.isPropertyAccessExpression(receiver) ||
          ts.isElementAccessExpression(receiver) ||
          (ts.isArrayLiteralExpression(receiver) && !isSmallInlineArray);

        if (isValidReceiver && !isSmallInlineArray && !isStringRec) {
          const rootId = getRootIdentifier(receiver);
          const allVariantVars = getAllLoopVariantVars();
          const isOuterScoped =
            (!rootId || !isLocalToAnyLoop(rootId)) && !referencesAnyVar(receiver, allVariantVars);
          const isSmallConst =
            (ts.isIdentifier(receiver) && smallConstArrays.has(receiver.text)) ||
            (ts.isElementAccessExpression(receiver) && rootId && smallConstTables.has(rootId)) ||
            (ts.isPropertyAccessExpression(receiver) && smallTableProps.has(receiver.name.text));
          const recvText = receiver.getText(sf);
          const isConstEnumLike =
            /^[A-Z][A-Z0-9_]+$/.test(recvText) ||
            /^[A-Z][A-Z0-9_]+\[/.test(recvText) ||
            recvText.endsWith(".options");
          const isStringNamed =
            !CALLBACK_SCAN_METHODS.has(methodName) &&
            (/(Lower|Upper|Trimmed|Text|Str|String|Joined|Html|Sql|Body|Content|ContentType|Description|Line|Path|Url|Prefix|Suffix|Source|Code|Raw|Combined|Normalized|Rendered|Output|Input|Title|Label|Message|Header|Query|Bounds|Rect|BBox|Viewport|Filename|FileName|Pathname|PathName|Part)$/i.test(
              recvText,
            ) ||
              /^(trimmed|str|text|line|content|html|sql|body|raw|combined|base|haystack|input|output|name|filename|fileName|bundle|characters|chars|flags|validFlags|modifiers|addModifiers|removeModifiers|alphabet)$/i.test(
                recvText,
              ) ||
              ((methodName === "indexOf" || methodName === "lastIndexOf") &&
                node.arguments.length >= 2));
          const isKnownString =
            (!CALLBACK_SCAN_METHODS.has(methodName) && isStringType(sf, receiver) === true) ||
            (ts.isIdentifier(receiver) &&
              stringVars.has(receiver.text) &&
              !CALLBACK_SCAN_METHODS.has(methodName)) ||
            isStringNamed;

          // Skip string-literal union params (`bracket: "}" | "{" | "{}"`) and async `.then((files) => ...)` callback params
          let isStringUnionOrAsyncThenParam = false;
          if (ts.isIdentifier(receiver)) {
            let rName = receiver.text;
            let curFn = node.parent;
            while (curFn && !ts.isSourceFile(curFn)) {
              if (ts.isFunctionLike(curFn)) {
                let param = curFn.parameters.find(
                  (p) => ts.isIdentifier(p.name) && p.name.text === rName,
                );
                // Also resolve `const names = Array.isArray(pluginName) ? pluginName : [pluginName]` aliases to the param
                if (!param && curFn.body && ts.isBlock(curFn.body)) {
                  const escR = rName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                  const aliasM = curFn.body
                    .getText(sf)
                    .match(
                      new RegExp(
                        `\\b(?:const|let|var)\\s+${escR}\\s*=\\s*Array\\.isArray\\s*\\(\\s*([A-Za-z_$][\\w$]*)\\s*\\)`,
                      ),
                    );
                  if (aliasM) {
                    param = curFn.parameters.find(
                      (p) => ts.isIdentifier(p.name) && p.name.text === aliasM[1],
                    );
                  }
                }
                if (param) {
                  if (
                    param.type &&
                    ts.isUnionTypeNode(param.type) &&
                    param.type.types.every(
                      (t) => ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal),
                    )
                  ) {
                    isStringUnionOrAsyncThenParam = true;
                  }
                  if (
                    curFn.parent &&
                    ts.isCallExpression(curFn.parent) &&
                    ts.isPropertyAccessExpression(curFn.parent.expression) &&
                    /^(?:then|catch|finally)$/.test(curFn.parent.expression.name.text)
                  ) {
                    isStringUnionOrAsyncThenParam = true;
                  }
                  // Skip non-exported same-file helper params whose call sites in this file all pass a string literal or small array literal (<= 8 items)
                  const helperDeclName =
                    ts.isFunctionDeclaration(curFn) &&
                    curFn.name &&
                    !curFn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
                      ? curFn.name.text
                      : (ts.isArrowFunction(curFn) || ts.isFunctionExpression(curFn)) &&
                          curFn.parent &&
                          ts.isVariableDeclaration(curFn.parent) &&
                          ts.isIdentifier(curFn.parent.name) &&
                          !(
                            curFn.parent.parent?.parent &&
                            ts.isVariableStatement(curFn.parent.parent.parent) &&
                            curFn.parent.parent.parent.modifiers?.some(
                              (m) => m.kind === ts.SyntaxKind.ExportKeyword,
                            )
                          )
                        ? curFn.parent.name.text
                        : null;
                  if (!isStringUnionOrAsyncThenParam && helperDeclName) {
                    const helperName = helperDeclName;
                    const paramIdx = curFn.parameters.indexOf(param);
                    const callMatches = [];
                    const findCalls = (x) => {
                      if (
                        ts.isCallExpression(x) &&
                        ts.isIdentifier(x.expression) &&
                        x.expression.text === helperName
                      ) {
                        callMatches.push(x);
                      }
                      ts.forEachChild(x, findCalls);
                    };
                    findCalls(sf);
                    if (
                      callMatches.length > 0 &&
                      callMatches.every((c) => {
                        const a = c.arguments[paramIdx];
                        if (!a) return false;
                        const u = unwrapExpr(a);
                        return (
                          ts.isStringLiteral(u) ||
                          (ts.isArrayLiteralExpression(u) && u.elements.length <= 8) ||
                          (ts.isIdentifier(u) && smallConstArrays.has(u.text))
                        );
                      })
                    ) {
                      isStringUnionOrAsyncThenParam = true;
                    }
                  }
                  break;
                }
              }
              curFn = curFn.parent;
            }
          }

          // Skip dev-only `if (process.env.NODE_ENV !== 'production')` blocks stripped in production
          let inDevGuard = false;
          {
            let devAnc = node.parent;
            while (devAnc && !ts.isSourceFile(devAnc)) {
              if (
                ts.isIfStatement(devAnc) &&
                /NODE_ENV\s*!==?\s*['"]production['"]/.test(devAnc.expression.getText(sf))
              ) {
                inDevGuard = true;
                break;
              }
              devAnc = devAnc.parent;
            }
          }

          // Skip `.some()`/`.every()` whose callback performs substring matching (`nameLower.includes(term)` / `.startsWith` / `.endsWith`)
          // because a `Set`/`Map` cannot replace substring search.
          const isSubstringSearchCallback =
            (methodName === "some" || methodName === "every") &&
            node.arguments.length >= 1 &&
            ts.isFunctionLike(node.arguments[0]) &&
            /\.(?:includes|startsWith|endsWith)\s*\(/.test(node.arguments[0].body.getText(sf)) &&
            !/===|!==/.test(node.arguments[0].body.getText(sf));

          // Skip inner linear scans guarded by a unique-ID short-circuit (`user.id === userId && attendees.some(...)`)
          let isGuardedByUniqueIdShortCircuit = false;
          {
            let curG = node.parent;
            while (curG && !ts.isStatement(curG) && !ts.isFunctionLike(curG)) {
              if (
                ts.isBinaryExpression(curG) &&
                curG.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
                curG.right.getStart(sf) <= node.getStart(sf) &&
                curG.right.getEnd() >= node.getEnd()
              ) {
                const lhsText = curG.left.getText(sf);
                if (/\b\w+\.id\s*===\s*\w*Id\b|\bid\s*===\s*\w*Id\b/.test(lhsText)) {
                  isGuardedByUniqueIdShortCircuit = true;
                  break;
                }
              }
              curG = curG.parent;
            }
          }

          // Skip inner linear scans where the receiver's length is explicitly bounded to <= 8 (`keys.length === 2 && ...`)
          let isSmallLengthGuarded = false;
          {
            const escRecvLen = recvText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const lenGuardRe = new RegExp(`\\b${escRecvLen}\\.length\\s*(?:===?|<=)\\s*([0-8])\\b`);
            let curL = node.parent;
            while (
              curL &&
              !ts.isFunctionDeclaration(curL) &&
              !ts.isMethodDeclaration(curL) &&
              !ts.isSourceFile(curL)
            ) {
              if (ts.isIfStatement(curL) && lenGuardRe.test(curL.expression.getText(sf))) {
                isSmallLengthGuarded = true;
                break;
              }
              curL = curL.parent;
            }
          }

          if (
            isOuterScoped &&
            !isSmallConst &&
            !isKnownString &&
            !isConstEnumLike &&
            !isStringUnionOrAsyncThenParam &&
            !inDevGuard &&
            !isSubstringSearchCallback &&
            !isGuardedByUniqueIdShortCircuit &&
            !isSmallLengthGuarded
          ) {
            const allLoopVars = getAllLoopVars();
            const arg0 = node.arguments[0];
            let argRefsLoopVar = false;

            if (CALLBACK_SCAN_METHODS.has(methodName)) {
              if (arg0 && (ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0))) {
                const cbParams = extractParamNames(arg0);
                argRefsLoopVar = referencesAnyVar(arg0.body, allLoopVars, cbParams);
              }
            } else if (arg0 && !isStringLiteralLike(arg0)) {
              argRefsLoopVar = referencesAnyVar(arg0, allLoopVars);
            }

            if (argRefsLoopVar) {
              // Skip `.some(x => x == ...)` loose-equality scans, non-membership predicates
              // (`.endsWith`, `.startsWith`, `.test`, `.match`), predicate-function arrays (`.some(fn => fn(x))`),
              // and Set-intersection checks (`.some(t => set.has(t))`) which cannot be replaced with Set.has.
              const cbText = CALLBACK_SCAN_METHODS.has(methodName) && arg0 ? arg0.getText(sf) : "";
              const usesLooseEq = /[^=!]==[^=]|[^!]!=[^=]/.test(cbText);
              const usesNonMembershipPredicate =
                /\.(?:endsWith|startsWith|test|match|has)\s*\(/.test(cbText) ||
                /\bMath\.abs\s*\(/.test(cbText) ||
                /\btimingSafeEqual\w*\s*\(/i.test(cbText) ||
                /^\(\s*([A-Za-z_$][\w$]*)\s*\)\s*=>\s*\1\s*\(/.test(cbText.trim()) ||
                (methodName === "some" &&
                  !/===|!==|==|!=/.test(cbText) &&
                  (cbText.includes("[") ||
                    /\b(?:is|has|have|can|should|match|check|overlap|conflict|compat|compare|cross|intersect|collide)[A-Z]\w*\s*\(/i.test(
                      cbText,
                    ) ||
                    /\b[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*(?:Can|Match|Overlap|Equal|Compat|Relevant|Valid|Contain)\w*\s*\(/i.test(
                      cbText,
                    )));
              // Skip scans inside a `return`/`throw` statement itself (only for real statement loops, NOT array callbacks like `.filter(u => { return arr.includes(u.id); })`)
              // OR a block that immediately breaks/returns (runs at most once per loop)
              const topLoopForExit = loopStack[loopStack.length - 1];
              const isStatementLoop =
                topLoopForExit &&
                /^(?:for|for\.\.of|for\.\.in|while|do-while)$/.test(topLoopForExit.kind);
              let exitsLoopAfterScan = false;
              let stmtCur = node;
              while (stmtCur && stmtCur.parent && !ts.isBlock(stmtCur.parent)) {
                if (
                  (isStatementLoop && ts.isReturnStatement(stmtCur)) ||
                  ts.isThrowStatement(stmtCur)
                ) {
                  exitsLoopAfterScan = true;
                  break;
                }
                stmtCur = stmtCur.parent;
              }
              if (
                !exitsLoopAfterScan &&
                stmtCur &&
                ((isStatementLoop && ts.isReturnStatement(stmtCur)) || ts.isThrowStatement(stmtCur))
              ) {
                exitsLoopAfterScan = true;
              }
              if (!exitsLoopAfterScan && stmtCur && stmtCur.parent && ts.isBlock(stmtCur.parent)) {
                const stmts = stmtCur.parent.statements;
                const sIdx = stmts.indexOf(stmtCur);
                if (sIdx >= 0) {
                  for (let k = sIdx + 1; k < stmts.length; k++) {
                    if (
                      ts.isBreakStatement(stmts[k]) ||
                      ts.isReturnStatement(stmts[k]) ||
                      ts.isThrowStatement(stmts[k]) ||
                      (ts.isExpressionStatement(stmts[k]) &&
                        /^(?:e\.[a-z_][a-z0-9_]*|throw_error|throwError|fatal|fail)\s*\(/.test(
                          stmts[k].expression.getText(sf),
                        ))
                    ) {
                      exitsLoopAfterScan = true;
                      break;
                    }
                  }
                }
              }
              if (
                !usesLooseEq &&
                !usesNonMembershipPredicate &&
                !exitsLoopAfterScan &&
                !(
                  (methodName === "indexOf" || methodName === "lastIndexOf") &&
                  isBitmaskShiftIndexUse(node)
                )
              ) {
                // Skip cold error-event listeners (`emitter.on('connectionError', ...)`, `.on('error', ...)`)
                let inErrorEventListener = false;
                let ancFn = node.parent;
                while (ancFn && !ts.isSourceFile(ancFn)) {
                  if (
                    ts.isFunctionLike(ancFn) &&
                    ancFn.parent &&
                    ts.isCallExpression(ancFn.parent) &&
                    ts.isPropertyAccessExpression(ancFn.parent.expression) &&
                    /^(?:on|once|addListener|addEventListener)$/.test(
                      ancFn.parent.expression.name.text,
                    ) &&
                    ancFn.parent.arguments.length >= 2 &&
                    ts.isStringLiteral(ancFn.parent.arguments[0]) &&
                    /error$/i.test(ancFn.parent.arguments[0].text)
                  ) {
                    inErrorEventListener = true;
                    break;
                  }
                  ancFn = ancFn.parent;
                }
                if (!inErrorEventListener) {
                  const topLoop = loopStack[loopStack.length - 1];
                  const isDeepNested = loopStack.length > 1;
                  const depthBonus = isDeepNested ? 5 : 0;
                  const baseScore = CALLBACK_SCAN_METHODS.has(methodName) ? 84 : 80;
                  const recvText = receiver.getText(sf).replace(/\s+/g, " ");
                  findings.push({
                    rule: "nested-linear-scan",
                    severity: isDeepNested ? "high" : "medium",
                    score: baseScore + depthBonus,
                    file: relFile,
                    line: getLine(sf, node),
                    fn: fnName,
                    message: `O(N^2) linear scan \`${recvText}.${methodName}(...)\` inside ${topLoop.kind} loop; if \`${recvText}\` can grow beyond a few dozen items, convert it to a Set or Map before the loop`,
                  });
                }
              }
            }
          }
        }
      }

      // Recurse into `.sort(cb)` / `.toSorted(cb)` with comparator context
      if (
        SORT_METHODS.has(methodName) &&
        node.arguments[0] &&
        (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
      ) {
        walk(node.expression, fnName);
        const cb = node.arguments[0];
        sortStack.push({ method: methodName, params: extractParamNames(cb), node: cb });
        walk(cb.body, fnName);
        sortStack.pop();
        for (let i = 1; i < node.arguments.length; i++) walk(node.arguments[i], fnName);
        return;
      }

      // Recurse into array iteration callbacks (`.map`, `.filter`, `.forEach`, etc.) with loop context
      // Skip outer loops over small constant arrays or ALL_CAPS constant enums (O(1) outer trips)
      if (
        LOOP_CALLBACK_METHODS.has(methodName) &&
        node.arguments[0] &&
        (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
      ) {
        walk(node.expression, fnName);
        const iterRecv = unwrapExpr(node.expression.expression);
        const isObjectConstEntries =
          ts.isCallExpression(iterRecv) &&
          ts.isPropertyAccessExpression(iterRecv.expression) &&
          ts.isIdentifier(iterRecv.expression.expression) &&
          iterRecv.expression.expression.text === "Object" &&
          /^(?:entries|keys|values)$/.test(iterRecv.expression.name.text) &&
          iterRecv.arguments.length === 1 &&
          ts.isIdentifier(iterRecv.arguments[0]) &&
          (/^[A-Z][A-Z0-9_]+$/.test(iterRecv.arguments[0].text) ||
            smallConstObjects.has(iterRecv.arguments[0].text));
        const isSmallConstOuter =
          isObjectConstEntries ||
          (ts.isArrayLiteralExpression(iterRecv) &&
            iterRecv.elements.length <= SMALL_ARRAY_LIMIT) ||
          (ts.isIdentifier(iterRecv) &&
            (smallConstArrays.has(iterRecv.text) || /^[A-Z][A-Z0-9_]+$/.test(iterRecv.text)));
        const cb = node.arguments[0];
        if (isSmallConstOuter) {
          walk(cb.body, fnName);
          for (let i = 1; i < node.arguments.length; i++) walk(node.arguments[i], fnName);
          return;
        }
        const params = extractParamNames(cb);
        const variantVars = collectLoopVariantVars(cb, {
          includeLocals: true,
          includeMutatingMethods: false,
          includeNestedCallbackParams: true,
        });
        loopStack.push({
          kind: `.${methodName}()`,
          vars: params,
          locals: new Set(params),
          variantVars,
          node: cb,
        });
        walk(cb.body, fnName);
        loopStack.pop();
        for (let i = 1; i < node.arguments.length; i++) walk(node.arguments[i], fnName);
        return;
      }
    }

    ts.forEachChild(node, (child) => walk(child, fnName));
  }

  walk(sf, "<top-level>");
}

export function analyzeQuadraticScans({ rootDir, include = [], ignoreDirs = [] } = {}) {
  const resolvedRoot = path.resolve(rootDir ?? process.cwd());
  const includeDirs = include && include.length > 0 ? include : ["."];
  const mergedIgnore = new Set([...DEFAULT_IGNORE_DIRS, ...ignoreDirs]);

  const files = [];
  for (const relDir of includeDirs) {
    collectFiles(path.join(resolvedRoot, relDir), mergedIgnore, files);
  }

  const findings = [];
  const importCache = new Map();
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const scriptKind =
      file.endsWith(".tsx") || file.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = getCachedSourceFile(file, text, scriptKind);
    const relFile = path.relative(resolvedRoot, file);
    analyzeFile(relFile, sf, findings, file, importCache);
  }

  findings.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);

  const byRule = {};
  const bySeverity = {};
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
