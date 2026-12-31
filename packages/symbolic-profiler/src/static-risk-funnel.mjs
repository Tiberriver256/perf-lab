import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { discoverExportedFunctions, discoverSourceFiles } from "./directory-scanner.mjs";

const LOOP_ITERATOR_METHODS = new Set([
  "forEach",
  "map",
  "filter",
  "flatMap",
  "reduce",
  "reduceRight",
  "some",
  "every",
  "find",
  "findIndex",
  "findLast",
  "findLastIndex",
]);

const LINEAR_IN_LOOP_METHODS = new Set([
  "includes",
  "indexOf",
  "lastIndexOf",
  "find",
  "findIndex",
  "filter",
  "some",
  "every",
  "sort",
  "toSorted",
  "slice",
  "splice",
  "concat",
  "flat",
  "flatMap",
  "join",
  "split",
  "match",
  "matchAll",
  "replaceAll",
  "localeCompare",
]);

const LINEAR_STATIC_CALLS = new Set([
  "Object.keys",
  "Object.values",
  "Object.entries",
  "Object.fromEntries",
  "Array.from",
  "JSON.stringify",
  "JSON.parse",
  "structuredClone",
]);

const EXPENSIVE_CTORS_IN_LOOP = new Set(["RegExp", "Set", "Map", "Date", "Intl.Collator", "URL"]);

const REACT_HOOK_RE =
  /^use(?:State|Effect|Memo|Callback|Ref|Context|Reducer|SyncExternalStore|LayoutEffect)$/;

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function scriptKindForFile(filePath) {
  if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function getPropertyNameText(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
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

function isArrayIteratorCall(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    LOOP_ITERATOR_METHODS.has(node.expression.name.text) &&
    node.arguments.length >= 1 &&
    (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
  );
}

function getStaticCalleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    return `${expr.expression.text}.${expr.name.text}`;
  }
  return null;
}

/**
 * Analyze a single function/method AST node for structural performance risk signals.
 * Runs in <1ms per function with zero code execution.
 */
export function analyzeFunctionNodeRisk(fnNode, exportName) {
  const shortName = exportName.includes(".") ? exportName.split(".").pop() : exportName;
  const signals = {
    maxLoopDepth: 0,
    loopCount: 0,
    nestedLoops: 0,
    linearOpsInLoop: 0,
    allocsInLoop: 0,
    awaitInLoop: 0,
    sequentialAwaits: 0,
    recursion: false,
    hasSort: false,
    hasRegex: false,
    reactHookCount: 0,
    hasEffectSetState: false,
    renderCollectionOps: 0,
    calleesInLoop: new Set(),
    allCallees: new Set(),
    isAsync: Boolean(fnNode.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)),
  };

  let hasUseEffect = false;
  let hasSetState = false;

  function visit(node, loopDepth, insideFnBoundary) {
    if (!node) return;

    // Don't descend into nested named function declarations except arrow/func callbacks
    // passed directly to array iterators or React hooks.
    if (insideFnBoundary && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node))) {
      return;
    }

    if (isLoopNode(node)) {
      const nextDepth = loopDepth + 1;
      signals.loopCount++;
      if (nextDepth > signals.maxLoopDepth) signals.maxLoopDepth = nextDepth;
      if (nextDepth >= 2) signals.nestedLoops++;
      ts.forEachChild(node, (c) => visit(c, nextDepth, true));
      return;
    }

    if (isArrayIteratorCall(node)) {
      const method = node.expression.name.text;
      if (loopDepth >= 1 && LINEAR_IN_LOOP_METHODS.has(method)) {
        signals.linearOpsInLoop++;
      }
      if (loopDepth === 0 && signals.reactHookCount > 0) {
        signals.renderCollectionOps++;
      }
      const nextDepth = loopDepth + 1;
      signals.loopCount++;
      if (nextDepth > signals.maxLoopDepth) signals.maxLoopDepth = nextDepth;
      if (nextDepth >= 2) signals.nestedLoops++;
      visit(node.expression, loopDepth, true);
      for (let i = 0; i < node.arguments.length; i++) {
        visit(node.arguments[i], i === 0 ? nextDepth : loopDepth, true);
      }
      return;
    }

    if (ts.isAwaitExpression(node)) {
      if (loopDepth >= 1) {
        signals.awaitInLoop++;
      } else {
        signals.sequentialAwaits++;
      }
    }

    if (ts.isNewExpression(node)) {
      const ctorName = getStaticCalleeName(node.expression);
      if (ctorName && EXPENSIVE_CTORS_IN_LOOP.has(ctorName)) {
        if (loopDepth >= 1) signals.allocsInLoop++;
        if (ctorName === "RegExp") signals.hasRegex = true;
      }
    }

    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr)) {
        const callee = expr.text;
        signals.allCallees.add(callee);
        if (loopDepth >= 1) signals.calleesInLoop.add(callee);
        if (callee === shortName || callee === exportName) {
          signals.recursion = true;
        }
        if (REACT_HOOK_RE.test(callee)) {
          signals.reactHookCount++;
          if (callee === "useEffect" || callee === "useLayoutEffect") hasUseEffect = true;
        }
        if (/^set[A-Z]/.test(callee)) hasSetState = true;
      } else if (ts.isPropertyAccessExpression(expr)) {
        const method = expr.name.text;
        const staticName = getStaticCalleeName(expr);
        signals.allCallees.add(method);
        if (loopDepth >= 1) {
          if (expr.expression.kind === ts.SyntaxKind.ThisKeyword) {
            signals.calleesInLoop.add(method);
          }
          if (LINEAR_IN_LOOP_METHODS.has(method)) signals.linearOpsInLoop++;
          if (staticName && LINEAR_STATIC_CALLS.has(staticName)) signals.linearOpsInLoop++;
        }
        if (method === "sort" || method === "toSorted") signals.hasSort = true;
        if (expr.expression.kind === ts.SyntaxKind.ThisKeyword && method === shortName) {
          signals.recursion = true;
        }
      }
    }

    if (ts.isRegularExpressionLiteral(node)) {
      signals.hasRegex = true;
    }

    ts.forEachChild(node, (c) => visit(c, loopDepth, true));
  }

  if (fnNode.body) {
    visit(fnNode.body, 0, false);
  }
  signals.hasEffectSetState = hasUseEffect && hasSetState;

  return computeStaticRiskFromSignals(signals);
}

export function computeStaticRiskFromSignals(signals, propagated = {}) {
  let score = 0;
  const reasons = [];

  if (signals.nestedLoops > 0) {
    score += 40 + Math.min(20, (signals.nestedLoops - 1) * 10);
    reasons.push(`nested-loop(depth=${signals.maxLoopDepth})`);
  }
  if (signals.awaitInLoop > 0) {
    score += 35 + Math.min(15, (signals.awaitInLoop - 1) * 5);
    reasons.push(`await-in-loop(${signals.awaitInLoop})`);
  }
  if (signals.linearOpsInLoop > 0) {
    score += 30 + Math.min(15, (signals.linearOpsInLoop - 1) * 5);
    reasons.push(`linear-op-in-loop(${signals.linearOpsInLoop})`);
  }
  if (propagated.interproceduralNestedLoop) {
    score += 35;
    reasons.push(`interprocedural-nested-loop(${propagated.interproceduralNestedLoop})`);
  }
  if (propagated.interproceduralAwaitInLoop) {
    score += 35;
    reasons.push(`interprocedural-await-in-loop(${propagated.interproceduralAwaitInLoop})`);
  }
  if (signals.recursion) {
    score += 25;
    reasons.push("recursion");
  }
  if (signals.allocsInLoop > 0) {
    score += 18;
    reasons.push(`alloc-in-loop(${signals.allocsInLoop})`);
  }
  if (signals.sequentialAwaits >= 2) {
    score += 15 + Math.min(15, (signals.sequentialAwaits - 2) * 5);
    reasons.push(`sequential-awaits(${signals.sequentialAwaits})`);
  }
  if (signals.hasEffectSetState || signals.renderCollectionOps > 0) {
    score += 20;
    reasons.push(signals.hasEffectSetState ? "react-effect-cascade" : "react-render-loop");
  }
  if (signals.hasSort) {
    score += 12;
    reasons.push("sort");
  }
  if (signals.loopCount > 0 && score === 0) {
    score += 8;
    reasons.push(`single-loop(${signals.loopCount})`);
  }

  let tier = "o1-glue";
  if (score >= 30) tier = "high";
  else if (score >= 15) tier = "medium";
  else if (score > 0) tier = "low";

  return {
    riskScore: score,
    riskTier: tier,
    reasons,
    signals: {
      maxLoopDepth: signals.maxLoopDepth,
      loopCount: signals.loopCount,
      nestedLoops: signals.nestedLoops,
      linearOpsInLoop: signals.linearOpsInLoop,
      allocsInLoop: signals.allocsInLoop,
      awaitInLoop: signals.awaitInLoop,
      sequentialAwaits: signals.sequentialAwaits,
      recursion: signals.recursion,
      hasSort: signals.hasSort,
      isAsync: signals.isAsync,
      calleesInLoop: [...signals.calleesInLoop],
      allCallees: [...signals.allCallees],
    },
  };
}

/**
 * Find all function/method AST nodes for a file's discovered exports + local helpers.
 */
function indexFileFunctionNodes(sourceText, filePath) {
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.ES2022,
    true,
    scriptKindForFile(filePath),
  );
  const nodesByName = new Map();

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.body) {
      const name = stmt.name?.text ?? "default";
      nodesByName.set(name, stmt);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        let init = decl.initializer;
        while (
          ts.isParenthesizedExpression(init) ||
          ts.isAsExpression(init) ||
          ts.isSatisfiesExpression(init)
        ) {
          init = init.expression;
        }
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          nodesByName.set(decl.name.text, init);
        }
      }
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const clsName = stmt.name.text;
      for (const member of stmt.members) {
        if (ts.isMethodDeclaration(member) && member.body) {
          const mName = getPropertyNameText(member.name);
          if (mName) nodesByName.set(`${clsName}.${mName}`, member);
        }
      }
    } else if (
      ts.isExpressionStatement(stmt) &&
      ts.isBinaryExpression(stmt.expression) &&
      stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const lhs = stmt.expression.left;
      let rhs = stmt.expression.right;
      while (ts.isParenthesizedExpression(rhs)) rhs = rhs.expression;
      if (
        ts.isPropertyAccessExpression(lhs) &&
        ts.isPropertyAccessExpression(lhs.expression) &&
        ts.isIdentifier(lhs.expression.expression) &&
        lhs.expression.name.text === "prototype"
      ) {
        const ctorName = lhs.expression.expression.text;
        const mName = lhs.name.text;
        if (ts.isFunctionExpression(rhs) || ts.isArrowFunction(rhs)) {
          nodesByName.set(`${ctorName}.${mName}`, rhs);
          nodesByName.set(`default.${mName}`, rhs);
        }
        continue;
      }
      const isModuleExports =
        ts.isPropertyAccessExpression(lhs) &&
        ts.isIdentifier(lhs.expression) &&
        lhs.expression.text === "module" &&
        lhs.name.text === "exports";
      const registerExport = (name, val) => {
        if (!val) return;
        if (ts.isArrowFunction(val) || ts.isFunctionExpression(val)) {
          nodesByName.set(name, val);
        } else if (ts.isClassExpression(val)) {
          for (const member of val.members) {
            if (ts.isMethodDeclaration(member) && member.body) {
              const mName = getPropertyNameText(member.name);
              if (mName) nodesByName.set(`${name}.${mName}`, member);
            }
          }
        } else if (ts.isIdentifier(val)) {
          if (nodesByName.has(val.text)) {
            nodesByName.set(name, nodesByName.get(val.text));
          }
          const prefix = `${val.text}.`;
          for (const [k, v] of Array.from(nodesByName.entries())) {
            if (k.startsWith(prefix)) {
              nodesByName.set(`${name}.${k.slice(prefix.length)}`, v);
            }
          }
        }
      };
      if (isModuleExports) {
        if (ts.isObjectLiteralExpression(rhs)) {
          for (const prop of rhs.properties) {
            if (ts.isPropertyAssignment(prop)) {
              const key = getPropertyNameText(prop.name);
              if (key) registerExport(key, prop.initializer);
            } else if (ts.isMethodDeclaration(prop) && prop.body) {
              const key = getPropertyNameText(prop.name);
              if (key) nodesByName.set(key, prop);
            }
          }
        } else {
          registerExport("default", rhs);
        }
      } else if (
        ts.isPropertyAccessExpression(lhs) &&
        ((ts.isIdentifier(lhs.expression) && lhs.expression.text === "exports") ||
          (ts.isPropertyAccessExpression(lhs.expression) &&
            ts.isIdentifier(lhs.expression.expression) &&
            lhs.expression.expression.text === "module" &&
            lhs.expression.name.text === "exports"))
      ) {
        registerExport(lhs.name.text, rhs);
      }
    }
  }
  return nodesByName;
}

/**
 * Discover test files in a directory tree (e.g., `*.test.ts`, `*.spec.ts`)
 * and map imported basenames + symbol mentions to test file paths.
 */
export function discoverTestFileIndex(rootDir, { maxTestFiles = 2000 } = {}) {
  const absRoot = path.resolve(rootDir);
  const testFiles = [];
  const skipDirs = new Set([
    "node_modules",
    ".git",
    "dist",
    "build",
    ".next",
    "coverage",
    ".turbo",
  ]);

  function walk(dir) {
    if (testFiles.length >= maxTestFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (testFiles.length >= maxTestFiles) return;
      if (ent.isDirectory()) {
        if (!skipDirs.has(ent.name)) walk(path.join(dir, ent.name));
      } else if (ent.isFile() && TEST_FILE_RE.test(ent.name)) {
        testFiles.push(path.join(dir, ent.name));
      }
    }
  }
  walk(absRoot);

  const byBasename = new Map();
  const bySymbol = new Map();

  for (const tf of testFiles) {
    let text;
    try {
      text = fs.readFileSync(tf, "utf8");
    } catch {
      continue;
    }
    // Extract imported relative module basenames (e.g. `from "./access-rules.ts"` -> `access-rules`)
    const importRe = /(?:from|import)\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(text)) !== null) {
      const spec = m[1];
      if (!spec.startsWith(".")) continue;
      const base = path.basename(spec).replace(/\.[cm]?[jt]sx?$/i, "");
      if (!byBasename.has(base)) byBasename.set(base, new Set());
      byBasename.get(base).add(tf);
    }
    // Extract named imports (`import { Foo, bar } from ...`)
    const namedRe = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g;
    while ((m = namedRe.exec(text)) !== null) {
      const spec = m[2];
      if (!spec.startsWith(".")) continue;
      const names = m[1]
        .split(",")
        .map((s) =>
          s
            .trim()
            .replace(/^type\s+/, "")
            .split(/\s+as\s+/)[0]
            .trim(),
        )
        .filter(Boolean);
      for (const name of names) {
        if (!bySymbol.has(name)) bySymbol.set(name, new Set());
        bySymbol.get(name).add(tf);
      }
    }
  }

  return { testFiles, byBasename, bySymbol };
}

/**
 * Stage 1: Static Risk & Reverse Call-Graph Funnel.
 *
 * Scans all source files in `dir` without executing any target code, classifies every
 * exported function/method into `high | medium | low | o1-glue`, propagates loop/await
 * risk across local & workspace callees, and maps each suspect to matching test files.
 */
export function buildStaticRiskFunnel({
  dir,
  include = null,
  exclude = null,
  skipScripts = true,
  includeTests = false,
  minRiskTier = "medium",
  testSearchRoot = null,
} = {}) {
  const absDir = path.resolve(dir);
  const t0 = performance.now();

  const sourceFiles = discoverSourceFiles(absDir, {
    include,
    exclude,
    includeTests,
    skipScripts,
  });
  const allExports = [];
  const localHelpersByFile = new Map();
  const globalByShortName = new Map();

  for (const { file, relPath } of sourceFiles) {
    let sourceText;
    try {
      sourceText = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const exportsInFile = discoverExportedFunctions(file);
    if (exportsInFile.length === 0) continue;

    const nodesByName = indexFileFunctionNodes(sourceText, file);
    const localRiskMap = new Map();

    // Analyze all functions in file (including unexported local helpers for 1-hop propagation)
    for (const [fnName, fnNode] of nodesByName.entries()) {
      const risk = analyzeFunctionNodeRisk(fnNode, fnName);
      localRiskMap.set(fnName, risk);
    }
    localHelpersByFile.set(file, localRiskMap);

    for (const exp of exportsInFile) {
      const baseRisk = localRiskMap.get(exp.exportName) ?? {
        riskScore: 0,
        riskTier: "o1-glue",
        reasons: [],
        signals: {
          maxLoopDepth: 0,
          loopCount: 0,
          nestedLoops: 0,
          linearOpsInLoop: 0,
          allocsInLoop: 0,
          awaitInLoop: 0,
          sequentialAwaits: 0,
          recursion: false,
          hasSort: false,
          isAsync: exp.isAsync,
          calleesInLoop: [],
          allCallees: [],
        },
      };
      const entry = {
        file,
        relPath,
        exportName: exp.exportName,
        line: exp.line,
        isAsync: exp.isAsync,
        ...baseRisk,
      };
      allExports.push(entry);
      const shortName = exp.exportName.includes(".")
        ? exp.exportName.split(".").pop()
        : exp.exportName;
      if (!globalByShortName.has(shortName)) globalByShortName.set(shortName, []);
      globalByShortName.get(shortName).push(entry);
    }
  }

  // 1-hop interprocedural propagation: if fn calls a helper inside a loop that itself loops or awaits,
  // elevate fn to interprocedural-nested-loop / interprocedural-await-in-loop!
  for (const entry of allExports) {
    const localMap = localHelpersByFile.get(entry.file);
    let propNested = null;
    let propAwait = null;
    for (const callee of entry.signals.calleesInLoop) {
      const localTarget = localMap?.get(callee);
      if (localTarget) {
        if (!propNested && (localTarget.signals.loopCount > 0 || localTarget.signals.hasSort)) {
          propNested = callee;
        }
        if (
          !propAwait &&
          (localTarget.signals.isAsync || localTarget.signals.sequentialAwaits > 0)
        ) {
          propAwait = callee;
        }
      } else {
        const globalMatches = globalByShortName.get(callee);
        if (globalMatches && globalMatches.length <= 3) {
          for (const g of globalMatches) {
            if (!propNested && (g.signals.loopCount > 0 || g.signals.hasSort)) {
              propNested = callee;
            }
            if (!propAwait && (g.signals.isAsync || g.signals.sequentialAwaits > 0)) {
              propAwait = callee;
            }
          }
        }
      }
      if (propNested && propAwait) break;
    }
    if (propNested || propAwait) {
      const updated = computeStaticRiskFromSignals(
        {
          ...entry.signals,
          calleesInLoop: new Set(entry.signals.calleesInLoop),
          allCallees: new Set(entry.signals.allCallees),
        },
        {
          interproceduralNestedLoop: propNested,
          interproceduralAwaitInLoop: propAwait,
        },
      );
      entry.riskScore = updated.riskScore;
      entry.riskTier = updated.riskTier;
      entry.reasons = updated.reasons;
    }
  }

  // Map suspects to matching test files in the repo (for Stage 2b Test-Seeded Capture)
  const testIndex = discoverTestFileIndex(testSearchRoot ?? absDir);
  for (const entry of allExports) {
    const base = path.basename(entry.file).replace(/\.[cm]?[jt]sx?$/i, "");
    const symbolKey = entry.exportName.includes(".")
      ? entry.exportName.split(".")[0]
      : entry.exportName;
    const matches = new Set();
    for (const tf of testIndex.bySymbol.get(symbolKey) ?? []) matches.add(tf);
    for (const tf of testIndex.byBasename.get(base) ?? []) matches.add(tf);
    entry.matchingTestFiles = [...matches];
  }

  const tierRank = { high: 3, medium: 2, low: 1, "o1-glue": 0 };
  const minRank = tierRank[minRiskTier] ?? 2;

  const suspects = allExports
    .filter((e) => (tierRank[e.riskTier] ?? 0) >= minRank)
    .toSorted((a, b) => b.riskScore - a.riskScore || a.relPath.localeCompare(b.relPath));

  const counts = { high: 0, medium: 0, low: 0, "o1-glue": 0 };
  for (const e of allExports) counts[e.riskTier] = (counts[e.riskTier] ?? 0) + 1;

  return {
    dir: absDir,
    filesScanned: sourceFiles.length,
    totalExports: allExports.length,
    suspects,
    allExports,
    counts,
    testFilesIndexed: testIndex.testFiles.length,
    durationMs: +(performance.now() - t0).toFixed(1),
  };
}
