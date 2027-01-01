import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  inspectFileImportsAndClasses,
  isInMemoryMapOrSearchParamsType,
  isInsideOneShotLatch,
} from "../../ast-primitives/src/index.mjs";
import { getCachedSourceFile } from "../../cli/src/source-cache.mjs";

const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".turbo",
  ".next",
  "__tests__",
  "__mocks__",
  "generated",
  "coverage",
  ".git",
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

const BUILTIN_METHODS = new Set([
  "get",
  "set",
  "has",
  "delete",
  "add",
  "clear",
  "size",
  "push",
  "pop",
  "shift",
  "unshift",
  "slice",
  "splice",
  "concat",
  "join",
  "split",
  "trim",
  "trimStart",
  "trimEnd",
  "toLowerCase",
  "toUpperCase",
  "replace",
  "replaceAll",
  "match",
  "matchAll",
  "search",
  "test",
  "startsWith",
  "endsWith",
  "includes",
  "indexOf",
  "lastIndexOf",
  "map",
  "forEach",
  "filter",
  "reduce",
  "reduceRight",
  "flatMap",
  "flat",
  "some",
  "every",
  "find",
  "findIndex",
  "sort",
  "reverse",
  "fill",
  "at",
  "keys",
  "values",
  "entries",
  "from",
  "of",
  "isArray",
  "assign",
  "freeze",
  "toString",
  "valueOf",
  "toJSON",
  "toISOString",
  "getTime",
  "now",
  "then",
  "catch",
  "finally",
  "resolve",
  "reject",
  "all",
  "allSettled",
  "race",
  "next",
  "return",
  "throw",
  "close",
  "end",
  "destroy",
  "abort",
  "unref",
  "ref",
  "on",
  "off",
  "once",
  "emit",
  "addEventListener",
  "removeEventListener",
  "log",
  "warn",
  "error",
  "info",
  "debug",
  "trace",
  "parse",
  "stringify",
  "bind",
  "call",
  "apply",
  "json",
  "text",
  "status",
  "header",
  "req",
  "res",
  "body",
  "send",
  "write",
  "select",
  "insert",
  "update",
  "where",
  "limit",
  "offset",
  "orderBy",
  "groupBy",
  "leftJoin",
  "innerJoin",
  "returning",
  "onConflictDoUpdate",
  "onConflictDoNothing",
  "min",
  "max",
  "floor",
  "ceil",
  "round",
  "abs",
]);

const FS_SINKS = new Set([
  "readFile",
  "readFileSync",
  "writeFile",
  "writeFileSync",
  "stat",
  "statSync",
  "lstat",
  "lstatSync",
  "readdir",
  "readdirSync",
  "access",
  "accessSync",
  "existsSync",
  "realpath",
  "realpathSync",
  "copyFile",
  "copyFileSync",
  "rm",
  "rmSync",
  "unlink",
  "unlinkSync",
  "mkdir",
  "mkdirSync",
  "open",
  "openSync",
]);

const SUBPROCESS_SINKS = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "runGit",
  "execGit",
  "git",
  "execa",
]);

const DB_DIRECT_METHODS = new Set(["select", "insert", "update", "delete", "execute"]);

const DB_TERMINAL_METHODS = new Set(["all", "get", "run", "first"]);

const ARRAY_LOOP_METHODS = new Set([
  "map",
  "forEach",
  "filter",
  "reduce",
  "reduceRight",
  "flatMap",
  "some",
  "every",
  "find",
]);

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (!/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) continue;
      if (/\.(test|spec|d)\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) continue;
      if (entry.name.includes(".test.") || entry.name.includes(".spec.")) continue;
      out.push(full);
    }
  }
  return out;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function hasExportModifier(node) {
  return !!(node.modifiers && node.modifiers.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function detectSink(sf, node) {
  if (ts.isNewExpression(node)) {
    if (ts.isIdentifier(node.expression) && node.expression.text === "RegExp") {
      // Skip dynamically interpolated template patterns (`new RegExp(\`...${ident}...\`, 'g')`)
      // and `new RegExp(loopVar)` where the pattern is a loop/callback variable that varies per iteration.
      if (node.arguments && node.arguments.length >= 1) {
        const arg0 = node.arguments[0];
        if (ts.isTemplateExpression(arg0)) return null;
        if (ts.isIdentifier(arg0)) {
          const argName = arg0.text;
          let anc = node.parent;
          while (anc && !ts.isSourceFile(anc)) {
            if (
              (ts.isForOfStatement(anc) || ts.isForInStatement(anc)) &&
              new RegExp(`\\b${argName}\\b`).test(anc.initializer.getText(sf))
            ) {
              return null;
            }
            if (
              (ts.isArrowFunction(anc) || ts.isFunctionExpression(anc)) &&
              anc.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === argName)
            ) {
              return null;
            }
            anc = anc.parent;
          }
        }
        if (ts.isPropertyAccessExpression(arg0) && arg0.name.text === "source") {
          const baseName = ts.isIdentifier(arg0.expression) ? arg0.expression.text : null;
          let anc = node.parent;
          while (anc && !ts.isSourceFile(anc)) {
            if (
              ts.isIfStatement(anc) &&
              /\binstanceof\s+RegExp\b/.test(anc.expression.getText(sf))
            ) {
              return null;
            }
            if (
              baseName &&
              (ts.isArrowFunction(anc) || ts.isFunctionExpression(anc)) &&
              anc.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === baseName)
            ) {
              return null;
            }
            if (ts.isMethodDeclaration(anc) && /deserialize/i.test(anc.name.getText(sf))) {
              return null;
            }
            anc = anc.parent;
          }
        }
      }
      return { category: "CPU", sinkName: "new RegExp", snippet: node.getText(sf).slice(0, 100) };
    }
    return null;
  }

  if (!ts.isCallExpression(node)) return null;
  const expr = node.expression;

  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text;

    if (prop === "parse" || prop === "stringify") {
      const recvText = expr.expression.getText(sf);
      if (recvText === "JSON") {
        // Skip JSON.stringify inside a throw statement, Error constructor, error-reporting helper,
        // or when serializing a statically narrowed primitive (e.g. `typeof value !== 'object'` or `Object.keys` string key)
        if (prop === "stringify") {
          const arg0 = node.arguments.length >= 1 ? node.arguments[0] : null;
          if (
            arg0 &&
            (ts.isStringLiteral(arg0) ||
              ts.isNoSubstitutionTemplateLiteral(arg0) ||
              ts.isNumericLiteral(arg0) ||
              arg0.kind === ts.SyntaxKind.TrueKeyword ||
              arg0.kind === ts.SyntaxKind.FalseKeyword ||
              arg0.kind === ts.SyntaxKind.NullKeyword)
          ) {
            return null;
          }
          const argId = arg0 && ts.isIdentifier(arg0) ? arg0.text : null;
          let cur = node.parent;
          while (cur && !ts.isSourceFile(cur)) {
            if (ts.isThrowStatement(cur)) return null;
            if (
              ts.isNewExpression(cur) &&
              ts.isIdentifier(cur.expression) &&
              cur.expression.text.endsWith("Error")
            ) {
              return null;
            }
            if (
              ts.isCallExpression(cur) &&
              /(?:reportError|logError|captureException|console\.(?:error|warn|debug|log))$/.test(
                cur.expression.getText(sf),
              )
            ) {
              return null;
            }
            if (argId && ts.isIfStatement(cur)) {
              const condText = cur.expression.getText(sf);
              const primGuardRe = new RegExp(
                `\\btypeof\\s+${argId}\\s*(?:!==?|===?)\\s*['"](?:object|string|number|boolean)['"]`,
              );
              if (primGuardRe.test(condText)) {
                return null;
              }
            }
            if (argId && ts.isForInStatement(cur)) {
              if (cur.initializer.getText(sf).includes(argId)) return null;
            }
            if (argId && ts.isForOfStatement(cur)) {
              const initText = cur.initializer.getText(sf);
              const iterText = cur.expression.getText(sf);
              if (
                new RegExp(`\\b${argId}\\b`).test(initText) &&
                /\bObject\.keys\s*\(/.test(iterText)
              ) {
                return null;
              }
            }
            if (
              ts.isVariableDeclaration(cur) &&
              ts.isIdentifier(cur.name) &&
              /(?:stackToString|formatError|errorMessage|diagnostic)/i.test(cur.name.text)
            ) {
              return null;
            }
            if (
              ts.isFunctionDeclaration(cur) &&
              cur.name &&
              /(?:stackToString|formatError|errorMessage|diagnostic)/i.test(cur.name.text)
            ) {
              return null;
            }
            cur = cur.parent;
          }
        }
        return {
          category: "CPU",
          sinkName: `JSON.${prop}`,
          snippet: node.getText(sf).slice(0, 100),
        };
      }
      return null;
    }
    if (prop === "createHash" || prop === "createHmac") {
      const recvText = expr.expression.getText(sf);
      if (recvText === "crypto" || recvText.endsWith("crypto")) {
        // Skip process-lifetime memoized loaders (`if (cachedSkills) return cachedSkills; ... createHash(...)`)
        let curFn = node.parent;
        while (curFn && !ts.isSourceFile(curFn)) {
          if (
            ts.isFunctionLike(curFn) &&
            /\bif\s*\(\s*cached[A-Z]\w*\s*\)\s*\{?\s*return\s+cached[A-Z]\w*/.test(
              curFn.getText(sf),
            )
          ) {
            return null;
          }
          curFn = curFn.parent;
        }
        return { category: "CPU", sinkName: prop, snippet: node.getText(sf).slice(0, 100) };
      }
      return null;
    }
    if (
      prop === "build" ||
      prop === "transform" ||
      prop === "buildSync" ||
      prop === "transformSync"
    ) {
      const recvText = expr.expression.getText(sf);
      if (recvText.toLowerCase().includes("esbuild")) {
        return {
          category: "CPU",
          sinkName: `esbuild.${prop}`,
          snippet: node.getText(sf).slice(0, 100),
        };
      }
      return null;
    }
    if (
      prop === "gzipSync" ||
      prop === "gunzipSync" ||
      prop === "deflateSync" ||
      prop === "inflateSync" ||
      prop === "brotliCompressSync"
    ) {
      return { category: "CPU", sinkName: prop, snippet: node.getText(sf).slice(0, 100) };
    }

    if (DB_TERMINAL_METHODS.has(prop)) {
      const recvText = expr.expression.getText(sf);
      const isUrlSearchParams =
        (recvText === "query" && sf.text.includes("URLSearchParams")) ||
        ts.isNewExpression(expr.expression);
      // Skip in-memory Map/ReadonlyMap/WeakMap/URLSearchParams via TypeChecker + AST
      const isTypedInMemoryMap = isInMemoryMapOrSearchParamsType(sf, expr.expression) === true;
      const rootMatch = recvText.match(/^([A-Za-z_$][\w$]*)\b/);
      const isWeakOrMapVar =
        Boolean(rootMatch) &&
        new RegExp(`\\b${rootMatch[1]}\\s*=\\s*new\\s+(?:Weak)?Map\\b`).test(sf.text);
      const isInMemoryMapProp =
        isTypedInMemoryMap ||
        isWeakOrMapVar ||
        /\.(?:metadata|cache|map|registry|store|models|schemas|types|lookup|byId|byKey|entrypoints)$/i.test(
          recvText,
        ) ||
        /\bstore\.query\b/i.test(recvText);
      const looksLikeDb =
        !isUrlSearchParams &&
        !isInMemoryMapProp &&
        (/\b(db|tx|sqlite|stmt|statement|database|conn|connection|drizzle|query)\b/i.test(
          recvText,
        ) ||
          /\.(select|insert|update|delete|from|where|limit|orderBy|prepare|values|returning|innerJoin|leftJoin|groupBy)\s*\(/.test(
            recvText,
          ));
      if (looksLikeDb && !/^Promise\b/.test(recvText)) {
        return {
          category: "SQLITE",
          sinkName: `sqlite.${prop}`,
          snippet: node.getText(sf).slice(0, 120),
        };
      }
    }
    if (DB_DIRECT_METHODS.has(prop)) {
      const recvText = expr.expression.getText(sf);
      // Skip HTTP clients (e.g. Effect `HttpClient` `client.execute(...)`) when file uses HttpClient
      const isHttpClientExecute =
        prop === "execute" && recvText === "client" && /\bHttpClient\b/.test(sf.text);
      // Skip unawaited Drizzle subquery AST builders (`db.select(...).from(...).$dynamic()` / `.as(alias)` / ``sql`${db.select(...)}` ``)
      let isSubqueryBuilder = false;
      if (prop === "select") {
        let chainTop = node;
        while (
          chainTop.parent &&
          (ts.isPropertyAccessExpression(chainTop.parent) ||
            (ts.isCallExpression(chainTop.parent) && chainTop.parent.expression === chainTop))
        ) {
          chainTop = chainTop.parent;
        }
        const chainText = chainTop.getText(sf);
        let inAsyncFn = false;
        let fnCur = node.parent;
        while (fnCur && !ts.isSourceFile(fnCur)) {
          if (ts.isFunctionLike(fnCur)) {
            inAsyncFn = Boolean(
              fnCur.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
            );
            break;
          }
          fnCur = fnCur.parent;
        }
        if (
          !ts.isAwaitExpression(chainTop.parent) &&
          (/\.\$dynamic\s*\(|\.\s*as\s*\(/.test(chainText) ||
            ts.isTemplateSpan(chainTop.parent) ||
            (!inAsyncFn && !/\.(?:all|get|run|execute)\s*\(/.test(chainText)))
        ) {
          isSubqueryBuilder = true;
        }
      }
      if (
        !isHttpClientExecute &&
        !isSubqueryBuilder &&
        (/^(this\.)?(db|tx|sqlite|database|conn|connection|client|storeDb|_db)$/.test(recvText) ||
          /\.(db|tx|sqlite|database)$/.test(recvText))
      ) {
        return {
          category: "SQLITE",
          sinkName: `db.${prop}`,
          snippet: node.getText(sf).slice(0, 120),
        };
      }
    }
    if (prop === "exec") {
      const recvText = expr.expression.getText(sf);
      if (/^(this\.)?(sqlite|db|database|conn)$/.test(recvText)) {
        return {
          category: "SQLITE",
          sinkName: "sqlite.exec",
          snippet: node.getText(sf).slice(0, 120),
        };
      }
    }

    if (FS_SINKS.has(prop)) {
      if (isInsideOneShotLatch(node)) return null;
      const recvText = expr.expression.getText(sf);
      const looksLikeFs =
        /^(fs|fsp|fsPromises|promises|nodeFs|fs\.promises)$/.test(recvText) ||
        /\bfs\b/i.test(recvText);
      // Require actual Node `fs` import in the file (skip Emscripten/WASM virtual `pglUtils.FS` parameters)
      const fileImportsFs = [...inspectFileImportsAndClasses(sf).imports.values()].some((imp) =>
        /^(?:node:)?fs(?:\/promises|-extra)?$/.test(imp.moduleSpecifier),
      );
      if (looksLikeFs && (fileImportsFs || /\brequire\s*\(\s*["'](?:node:)?fs/.test(sf.text))) {
        return {
          category: "IO_FS",
          sinkName: `fs.${prop}`,
          snippet: node.getText(sf).slice(0, 100),
        };
      }
    }

    if (SUBPROCESS_SINKS.has(prop)) {
      const recvText = expr.expression.getText(sf);
      if (
        prop === "exec" &&
        !/\b(child_process|childProcess|cp|proc|shell|git|cmd)\b/i.test(recvText)
      ) {
        // Skip RegExp.exec (including names like DIGIT_RE.exec)
      } else {
        return {
          category: "IO_SUBPROCESS",
          sinkName: `${recvText.slice(0, 20)}.${prop}`,
          snippet: node.getText(sf).slice(0, 100),
        };
      }
    }
  } else if (ts.isIdentifier(expr)) {
    const name = expr.text;
    if (name === "createHash" || name === "createHmac") {
      let curFn = node.parent;
      while (curFn && !ts.isSourceFile(curFn)) {
        if (
          ts.isFunctionLike(curFn) &&
          /\bif\s*\(\s*cached[A-Z]\w*\s*\)\s*\{?\s*return\s+cached[A-Z]\w*/.test(curFn.getText(sf))
        ) {
          return null;
        }
        curFn = curFn.parent;
      }
      return { category: "CPU", sinkName: name, snippet: node.getText(sf).slice(0, 100) };
    }
    if (FS_SINKS.has(name)) {
      if (isInsideOneShotLatch(node)) return null;
      // Bare-identifier `access(...)` / `stat(...)` / `open(...)` is only `IO_FS` if this file actually imports `fs`
      if (
        !/(?:from|require\s*\()\s*["'](?:node:)?fs(?:\/promises|-extra)?["']/.test(sf.getText())
      ) {
        return null;
      }
      // Skip async fs calls already batched inside `Promise.all(...)`
      if (!name.endsWith("Sync")) {
        let cur = node.parent;
        while (cur && !ts.isSourceFile(cur)) {
          if (
            ts.isCallExpression(cur) &&
            ts.isPropertyAccessExpression(cur.expression) &&
            cur.expression.expression.getText(sf) === "Promise" &&
            (cur.expression.name.text === "all" || cur.expression.name.text === "allSettled")
          ) {
            return null;
          }
          cur = cur.parent;
        }
      }
      return { category: "IO_FS", sinkName: name, snippet: node.getText(sf).slice(0, 100) };
    }
    if (SUBPROCESS_SINKS.has(name)) {
      return {
        category: "IO_SUBPROCESS",
        sinkName: name,
        snippet: node.getText(sf).slice(0, 100),
      };
    }
  }

  return null;
}

function areBranchStacksCompatible(stackA, stackB) {
  if (!stackA || !stackB || stackA.length === 0 || stackB.length === 0) return true;
  for (const a of stackA) {
    for (const b of stackB) {
      if (a.id === b.id && a.arm !== b.arm) return false;
    }
  }
  return true;
}

function unwrapSimpleExpr(expr) {
  let cur = expr;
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

function isInUnconditionalExitStmt(targetNode, stopNode) {
  let cur = targetNode;
  while (cur && cur !== stopNode) {
    if (ts.isReturnStatement(cur)) return true;
    if (ts.isStatement(cur) && cur.parent && ts.isBlock(cur.parent)) {
      const stmts = cur.parent.statements;
      const idx = stmts.indexOf(cur);
      if (idx >= 0 && idx + 1 < stmts.length) {
        const next = stmts[idx + 1];
        if (ts.isReturnStatement(next) || ts.isBreakStatement(next)) {
          return true;
        }
      }
      return false;
    }
    if (
      ts.isFunctionLike(cur) ||
      ts.isForStatement(cur) ||
      ts.isForOfStatement(cur) ||
      ts.isForInStatement(cur) ||
      ts.isWhileStatement(cur) ||
      ts.isDoStatement(cur)
    ) {
      return false;
    }
    cur = cur.parent;
  }
  return false;
}

/**
 * Analyze a repository for 0-to-N-hop loop-to-sink performance paths.
 *
 * @param {object} options
 * @param {string} options.rootDir - Absolute path to the repository root
 * @param {string[]} [options.include] - Relative subdirectories to scan (defaults to ["."])
 * @param {Record<string, string>} [options.aliases] - Import prefix aliases (e.g. { "@app/db": "packages/db/src" })
 * @param {number} [options.maxHops=4] - Maximum inter-procedural call-graph hops
 * @param {string[]} [options.ignoreDirs] - Additional directory names to skip
 */
export function analyzeRepo(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const aliases = options.aliases ?? {};
  const maxHops = options.maxHops ?? 4;
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) {
    collectFiles(path.join(rootDir, relDir), ignoreDirs, files);
  }
  const fileSet = new Set(files);
  const rel = (f) => path.relative(rootDir, f);

  function resolveImportPath(fromFile, spec) {
    let candidateBase = null;
    for (const [prefix, targetRel] of Object.entries(aliases)) {
      if (spec === prefix) {
        candidateBase = path.join(rootDir, targetRel, "index.ts");
        break;
      }
      if (spec.startsWith(`${prefix}/`)) {
        candidateBase = path.join(rootDir, targetRel, spec.slice(prefix.length + 1));
        break;
      }
    }
    if (!candidateBase && spec.startsWith(".")) {
      candidateBase = path.resolve(path.dirname(fromFile), spec);
    }
    if (!candidateBase) return null;

    const stripped = candidateBase.replace(/\.(js|mjs|cjs|jsx)$/, "");
    const tries = [
      candidateBase,
      `${stripped}.ts`,
      `${stripped}.tsx`,
      `${stripped}.js`,
      `${stripped}.mjs`,
      path.join(stripped, "index.ts"),
      path.join(stripped, "index.tsx"),
      path.join(stripped, "index.js"),
      path.join(stripped, "index.mjs"),
    ];
    for (const t of tries) {
      if (fileSet.has(t)) return t;
    }
    return null;
  }

  const sourceFiles = new Map();
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    const kind = f.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : f.endsWith(".ts")
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;
    sourceFiles.set(f, getCachedSourceFile(f, text, kind));
  }

  const functions = new Map();
  const fileExports = new Map();
  const fileStarReexports = new Map();
  const fileImports = new Map();
  const fileLocalFns = new Map();
  const classMethods = new Map();
  const globalMethodsByName = new Map();

  function registerFn(file, sf, name, node, className = null, exported = false) {
    const rf = rel(file);
    const line = getLine(sf, node);
    const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    let id = `${rf}::${name}`;
    if (functions.has(id)) id = `${rf}::${name}@L${line}`;
    const isAsync = !!(
      node.modifiers && node.modifiers.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
    );
    const fnObj = {
      id,
      file,
      relFile: rf,
      name,
      className,
      line,
      endLine,
      isAsync,
      node,
      sf,
      calls: [],
      sinks: [],
    };
    functions.set(id, fnObj);

    if (!fileLocalFns.has(file)) fileLocalFns.set(file, new Map());
    if (!className) {
      fileLocalFns.get(file).set(name, id);
    } else {
      const ck = `${file}::${className}`;
      if (!classMethods.has(ck)) classMethods.set(ck, new Map());
      classMethods.get(ck).set(name.split(".").pop(), id);
    }

    const shortMethod = name.includes(".") ? name.split(".").pop() : name;
    if (!BUILTIN_METHODS.has(shortMethod) && shortMethod.length >= 4) {
      if (!globalMethodsByName.has(shortMethod)) globalMethodsByName.set(shortMethod, new Set());
      globalMethodsByName.get(shortMethod).add(id);
    }

    if (exported) {
      if (!fileExports.has(file)) fileExports.set(file, new Map());
      fileExports.get(file).set(name, { type: "local", fnId: id });
    }
    return fnObj;
  }

  for (const [file, sf] of sourceFiles) {
    fileImports.set(file, new Map());
    fileExports.set(file, new Map());
    fileStarReexports.set(file, new Set());
    fileLocalFns.set(file, new Map());

    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const targetFile = resolveImportPath(file, stmt.moduleSpecifier.text);
        if (targetFile && stmt.importClause) {
          if (stmt.importClause.name) {
            fileImports.get(file).set(stmt.importClause.name.text, {
              targetFile,
              importedName: "default",
              isNamespace: false,
            });
          }
          const bindings = stmt.importClause.namedBindings;
          if (bindings) {
            if (ts.isNamespaceImport(bindings)) {
              fileImports.get(file).set(bindings.name.text, {
                targetFile,
                importedName: "*",
                isNamespace: true,
              });
            } else if (ts.isNamedImports(bindings)) {
              for (const el of bindings.elements) {
                const localName = el.name.text;
                const importedName = el.propertyName ? el.propertyName.text : localName;
                fileImports.get(file).set(localName, {
                  targetFile,
                  importedName,
                  isNamespace: false,
                });
              }
            }
          }
        }
      }

      if (
        ts.isExportDeclaration(stmt) &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const targetFile = resolveImportPath(file, stmt.moduleSpecifier.text);
        if (targetFile) {
          if (!stmt.exportClause) {
            fileStarReexports.get(file).add(targetFile);
          } else if (ts.isNamedExports(stmt.exportClause)) {
            for (const el of stmt.exportClause.elements) {
              const exportedName = el.name.text;
              const targetName = el.propertyName ? el.propertyName.text : exportedName;
              fileExports.get(file).set(exportedName, { type: "reexport", targetFile, targetName });
            }
          }
        }
      }

      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        registerFn(file, sf, stmt.name.text, stmt, null, hasExportModifier(stmt));
      }

      if (ts.isClassDeclaration(stmt) && stmt.name) {
        const clsName = stmt.name.text;
        for (const member of stmt.members) {
          if (ts.isMethodDeclaration(member) && member.name && member.body) {
            registerFn(file, sf, `${clsName}.${member.name.getText(sf)}`, member, clsName, false);
          } else if (
            ts.isPropertyDeclaration(member) &&
            member.name &&
            member.initializer &&
            (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))
          ) {
            registerFn(
              file,
              sf,
              `${clsName}.${member.name.getText(sf)}`,
              member.initializer,
              clsName,
              false,
            );
          }
        }
      }

      if (ts.isVariableStatement(stmt)) {
        const exp = hasExportModifier(stmt);
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
          const vName = decl.name.text;
          let init = decl.initializer;
          while (
            ts.isAsExpression(init) ||
            ts.isSatisfiesExpression(init) ||
            ts.isParenthesizedExpression(init)
          ) {
            init = init.expression;
          }
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            registerFn(file, sf, vName, init, null, exp);
          } else if (ts.isObjectLiteralExpression(init)) {
            for (const prop of init.properties) {
              if (ts.isMethodDeclaration(prop) && prop.name && prop.body) {
                registerFn(file, sf, `${vName}.${prop.name.getText(sf)}`, prop, vName, false);
              } else if (
                ts.isPropertyAssignment(prop) &&
                prop.name &&
                (ts.isArrowFunction(prop.initializer) || ts.isFunctionExpression(prop.initializer))
              ) {
                registerFn(
                  file,
                  sf,
                  `${vName}.${prop.name.getText(sf)}`,
                  prop.initializer,
                  vName,
                  false,
                );
              }
            }
          }
        }
      }
    }

    function walkNested(node, enclosingFn) {
      if (ts.isFunctionDeclaration(node) && node.name && node.body && enclosingFn) {
        const fnObj = registerFn(
          file,
          sf,
          `${enclosingFn.name}.${node.name.text}`,
          node,
          enclosingFn.name,
          false,
        );
        if (!fileLocalFns.get(file).has(node.name.text)) {
          fileLocalFns.get(file).set(node.name.text, fnObj.id);
        }
        return;
      }
      if (
        ts.isMethodDeclaration(node) &&
        node.name &&
        node.body &&
        enclosingFn &&
        ts.isObjectLiteralExpression(node.parent)
      ) {
        registerFn(
          file,
          sf,
          `${enclosingFn.name}.${node.name.getText(sf)}`,
          node,
          enclosingFn.name,
          false,
        );
        return;
      }
      if (ts.isCallExpression(node) && !enclosingFn) {
        const calleeText = node.expression.getText(sf);
        if (
          /\.(get|post|put|patch|delete|all|use|on|register|handle|command|tool|action)$/.test(
            calleeText,
          )
        ) {
          for (const arg of node.arguments) {
            if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
              const routeHint =
                node.arguments[0] && ts.isStringLiteral(node.arguments[0])
                  ? node.arguments[0].text
                  : calleeText;
              registerFn(file, sf, `handler(${routeHint})`, arg, null, false);
            }
          }
        }
      }
      ts.forEachChild(node, (child) => walkNested(child, enclosingFn));
    }

    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        const fnObj = functions.get(fileLocalFns.get(file).get(stmt.name.text));
        if (fnObj) ts.forEachChild(stmt.body, (c) => walkNested(c, fnObj));
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            const fnId = fileLocalFns.get(file).get(decl.name.text);
            const fnObj = fnId ? functions.get(fnId) : null;
            if (fnObj) ts.forEachChild(decl.initializer, (c) => walkNested(c, fnObj));
          }
        }
      } else {
        walkNested(stmt, null);
      }
    }
  }

  function resolveExport(file, exportName, visited = new Set()) {
    const key = `${file}::${exportName}`;
    if (visited.has(key)) return null;
    visited.add(key);

    const exps = fileExports.get(file);
    if (exps && exps.has(exportName)) {
      const entry = exps.get(exportName);
      if (entry.type === "local") return entry.fnId;
      if (entry.type === "reexport")
        return resolveExport(entry.targetFile, entry.targetName, visited);
    }
    const locals = fileLocalFns.get(file);
    if (locals && locals.has(exportName)) return locals.get(exportName);
    const stars = fileStarReexports.get(file);
    if (stars) {
      for (const target of stars) {
        const found = resolveExport(target, exportName, visited);
        if (found) return found;
      }
    }
    return null;
  }

  for (const fnObj of functions.values()) {
    const { file, sf, node, className } = fnObj;
    const body = node.body;
    if (!body) continue;

    const imports = fileImports.get(file);
    const locals = fileLocalFns.get(file);

    function resolveCallTargets(callExpr) {
      const expr = callExpr.expression;
      const targets = [];

      if (ts.isIdentifier(expr)) {
        const name = expr.text;
        if (locals && locals.has(name)) {
          targets.push({ targetId: locals.get(name), confidence: "exact" });
        }
        const nestedId = `${fnObj.relFile}::${fnObj.name}.${name}`;
        if (functions.has(nestedId)) {
          targets.push({ targetId: nestedId, confidence: "exact" });
        }
        if (imports && imports.has(name)) {
          const imp = imports.get(name);
          if (!imp.isNamespace) {
            const resolved = resolveExport(imp.targetFile, imp.importedName);
            if (resolved) targets.push({ targetId: resolved, confidence: "exact" });
          }
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const prop = expr.name.text;
        const recv = expr.expression;

        if (recv.kind === ts.SyntaxKind.ThisKeyword && className) {
          const cm = classMethods.get(`${file}::${className}`);
          if (cm && cm.has(prop)) targets.push({ targetId: cm.get(prop), confidence: "exact" });
        } else if (ts.isIdentifier(recv)) {
          const recvName = recv.text;
          if (imports && imports.has(recvName)) {
            const imp = imports.get(recvName);
            if (imp.isNamespace) {
              const resolved = resolveExport(imp.targetFile, prop);
              if (resolved) targets.push({ targetId: resolved, confidence: "exact" });
            }
          }
          const objCk = `${file}::${recvName}`;
          if (classMethods.has(objCk) && classMethods.get(objCk).has(prop)) {
            targets.push({ targetId: classMethods.get(objCk).get(prop), confidence: "exact" });
          }
        }

        if (targets.length === 0 && !BUILTIN_METHODS.has(prop) && globalMethodsByName.has(prop)) {
          const candidates = globalMethodsByName.get(prop);
          if (candidates.size <= 3) {
            for (const cid of candidates) {
              targets.push({
                targetId: cid,
                confidence: candidates.size === 1 ? "unique-name" : "method-name",
              });
            }
          }
        }
      }
      return targets;
    }

    let nextBranchId = 0;

    function walkBody(n, ctx) {
      if (n !== body && (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n))) return;
      // Do not descend into deferred closures returned/stored by factory functions (e.g. `return { stageFiles: async () => fs.readFile(...) }`)
      if (
        n !== body &&
        (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
        n.parent &&
        (ts.isPropertyAssignment(n.parent) ||
          ts.isReturnStatement(n.parent) ||
          ts.isVariableDeclaration(n.parent) ||
          ts.isBinaryExpression(n.parent))
      ) {
        return;
      }

      if (ts.isIfStatement(n)) {
        const id = ++nextBranchId;
        walkBody(n.expression, ctx);
        walkBody(n.thenStatement, {
          ...ctx,
          branchStack: [...ctx.branchStack, { id, arm: 0 }],
        });
        if (n.elseStatement) {
          walkBody(n.elseStatement, {
            ...ctx,
            branchStack: [...ctx.branchStack, { id, arm: 1 }],
          });
        }
        return;
      }

      if (ts.isSwitchStatement(n)) {
        const id = ++nextBranchId;
        walkBody(n.expression, ctx);
        n.caseBlock.clauses.forEach((clause, armIdx) => {
          walkBody(clause, {
            ...ctx,
            branchStack: [...ctx.branchStack, { id, arm: armIdx }],
          });
        });
        return;
      }

      if (ts.isForOfStatement(n) || ts.isForInStatement(n)) {
        const loopKind = ts.SyntaxKind[n.kind];
        walkBody(n.initializer, ctx);
        walkBody(n.expression, ctx);
        // Partitioning an array into disjoint batches (`for (const batch of chunk(items, 50))`) + `batch.map(...)`
        // is a single O(N) pass, not a nested O(N^2) loop.
        const isDisjointChunkIter =
          ts.isForOfStatement(n) && /\b(?:chunk|batch)\s*\(/.test(n.expression.getText(sf));
        const nextCtx = isDisjointChunkIter
          ? ctx
          : {
              ...ctx,
              loopDepth: ctx.loopDepth + 1,
              loopKind: ctx.loopKind ? `${ctx.loopKind}>${loopKind}` : loopKind,
              inImperativeLoop: true,
              innermostLoopIsStateMachine: false,
            };
        walkBody(n.statement, nextCtx);
        return;
      }

      if (ts.isForStatement(n)) {
        const loopKind = ts.SyntaxKind[n.kind];
        const isStateMachine = !n.initializer && !n.condition && !n.incrementor;
        const isRetryLoop =
          Boolean(
            n.initializer && /\b(?:attempt|retry|retries|tries)\b/i.test(n.initializer.getText(sf)),
          ) && /\b(?:break|return)\b/.test(n.statement.getText(sf));
        if (n.initializer) walkBody(n.initializer, ctx);
        const nextCtx = isRetryLoop
          ? ctx
          : {
              ...ctx,
              loopDepth: ctx.loopDepth + 1,
              loopKind: ctx.loopKind ? `${ctx.loopKind}>${loopKind}` : loopKind,
              inImperativeLoop: true,
              innermostLoopIsStateMachine: isStateMachine,
            };
        if (n.condition) walkBody(n.condition, nextCtx);
        if (n.incrementor) walkBody(n.incrementor, nextCtx);
        walkBody(n.statement, nextCtx);
        return;
      }

      if (ts.isWhileStatement(n) || ts.isDoStatement(n)) {
        const loopKind = ts.SyntaxKind[n.kind];
        const isStateMachine =
          ts.isWhileStatement(n) && n.expression.kind === ts.SyntaxKind.TrueKeyword;
        const nextCtx = {
          ...ctx,
          loopDepth: ctx.loopDepth + 1,
          loopKind: ctx.loopKind ? `${ctx.loopKind}>${loopKind}` : loopKind,
          inImperativeLoop: true,
          innermostLoopIsStateMachine: isStateMachine,
        };
        ts.forEachChild(n, (c) => walkBody(c, nextCtx));
        return;
      }

      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "transaction"
      ) {
        ts.forEachChild(n, (c) => walkBody(c, { ...ctx, inTransaction: true }));
        return;
      }

      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === "Promise" &&
        (n.expression.name.text === "all" || n.expression.name.text === "allSettled")
      ) {
        // Code inside `Promise.all(chunk.map(async ...))` already uses bounded/parallel async batching
        // rather than serial per-item loops; reset loopDepth for its arguments.
        const batchedCtx = {
          ...ctx,
          loopDepth: 0,
          inImperativeLoop: false,
          innermostLoopIsStateMachine: false,
        };
        for (const arg of n.arguments) walkBody(arg, batchedCtx);
        return;
      }

      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ARRAY_LOOP_METHODS.has(n.expression.name.text)
      ) {
        const method = n.expression.name.text;
        const recvExpr = unwrapSimpleExpr(n.expression.expression);
        const isSmallArrayLiteral =
          recvExpr &&
          ts.isArrayLiteralExpression(recvExpr) &&
          recvExpr.elements.length <= 4 &&
          !recvExpr.elements.some((el) => ts.isSpreadElement(el));
        walkBody(n.expression.expression, ctx);
        const nextCtx = isSmallArrayLiteral
          ? ctx
          : {
              ...ctx,
              loopDepth: ctx.loopDepth + 1,
              loopKind: ctx.loopKind ? `${ctx.loopKind}>.${method}` : `.${method}`,
              innermostLoopIsStateMachine: false,
            };
        for (const arg of n.arguments) walkBody(arg, nextCtx);
        return;
      }

      if (ts.isAwaitExpression(n)) {
        ts.forEachChild(n, (c) => walkBody(c, { ...ctx, inAwait: true }));
        return;
      }

      const sink = detectSink(sf, n);
      if (sink) {
        fnObj.sinks.push({
          ...sink,
          line: getLine(sf, n),
          inLoop: ctx.loopDepth > 0,
          loopDepth: ctx.loopDepth,
          loopKind: ctx.loopKind,
          isAwaitInLoop: ctx.inImperativeLoop && ctx.inAwait,
          inTransaction: ctx.inTransaction,
          branchStack: ctx.branchStack,
        });
      }

      if (ts.isCallExpression(n)) {
        const skipStateMachineExitCall =
          ctx.innermostLoopIsStateMachine && isInUnconditionalExitStmt(n, body);
        if (!skipStateMachineExitCall) {
          const targets = resolveCallTargets(n);
          const line = getLine(sf, n);
          const rawCall = n.expression.getText(sf).slice(0, 60);
          for (const t of targets) {
            fnObj.calls.push({
              targetId: t.targetId,
              confidence: t.confidence,
              line,
              rawCall,
              inLoop: ctx.loopDepth > 0,
              loopDepth: ctx.loopDepth,
              loopKind: ctx.loopKind,
              isAwaitInLoop: ctx.inImperativeLoop && ctx.inAwait,
              inTransaction: ctx.inTransaction,
              branchStack: ctx.branchStack,
            });
          }
        }
      }

      ts.forEachChild(n, (c) => walkBody(c, ctx));
    }

    walkBody(body, {
      loopDepth: 0,
      loopKind: "",
      inImperativeLoop: false,
      innermostLoopIsStateMachine: false,
      inAwait: false,
      inTransaction: false,
      branchStack: [],
    });
  }

  const paths = [];
  const seenPathKeys = new Set();

  function recordPath(
    rootFn,
    hops,
    sink,
    totalLoopDepth,
    isAwaitInLoop,
    inTransaction,
    isRecursive,
  ) {
    const sinkFn = hops.length > 0 ? hops[hops.length - 1].toFn : rootFn;
    const key = `${rootFn.id}@${hops[0]?.line ?? sink.line}=>${sinkFn.id}@${sink.line}:${sink.sinkName}`;
    if (seenPathKeys.has(key)) return;
    seenPathKeys.add(key);

    const hopCount = hops.length;
    // Skip multi-hop (>= 2) call-graph over-approximations for `new RegExp` (e.g. parser `this.next()` -> `readToken` -> `readRegexp`)
    if (sink.sinkName === "new RegExp" && hopCount >= 2) return;
    // Skip memoized cache-factory functions (`if (cached !== undefined) return cached`) for CPU sinks
    if (
      sink.category === "CPU" &&
      rootFn.node?.body &&
      /\bif\s*\(\s*cached\s*!==?\s*undefined\s*\)\s*return\s+cached\b/.test(
        rootFn.sf.text.slice(
          rootFn.node.body.pos,
          Math.min(rootFn.node.body.end, rootFn.node.body.pos + 400),
        ),
      )
    ) {
      return;
    }
    let minConf = "exact";
    for (const h of hops) {
      if (h.confidence === "method-name") minConf = "method-name";
      else if (h.confidence === "unique-name" && minConf === "exact") minConf = "unique-name";
    }

    let score = 0;
    if (sink.category === "SQLITE") {
      score += 40;
      if (hopCount >= 1) score += 25;
      if (hopCount >= 2) score += 10;
      if (
        inTransaction &&
        !sink.sinkName.includes("get") &&
        !sink.sinkName.includes("all") &&
        !sink.sinkName.includes("select")
      ) {
        score -= 15;
      }
    } else if (sink.category === "IO_SUBPROCESS") {
      score += 50;
      if (isAwaitInLoop) score += 25;
    } else if (sink.category === "IO_FS") {
      score += 35;
      if (isAwaitInLoop) score += 25;
      if (sink.sinkName.endsWith("Sync")) score += 20;
    } else if (sink.category === "CPU") {
      score += 20;
      if (totalLoopDepth >= 2) score += 35;
      if (sink.sinkName.includes("esbuild") || sink.sinkName.includes("createHash")) score += 20;
      if (sink.sinkName === "new RegExp") score += 15;
    }

    if (totalLoopDepth >= 2) score += 20;
    if (isRecursive) score += 20;
    if (minConf === "exact") score += 15;
    else if (minConf === "unique-name") score += 5;
    else score -= 15;

    if (/migrate|fixture|seed/i.test(rootFn.relFile)) score -= 40;

    paths.push({
      score,
      category: sink.category,
      sinkName: sink.sinkName,
      hopCount,
      totalLoopDepth,
      isAwaitInLoop,
      inTransaction,
      isRecursive,
      confidence: minConf,
      rootFile: rootFn.relFile,
      rootFn: rootFn.name,
      rootLine: rootFn.line,
      chain: [
        ...hops.map(
          (h) =>
            `${h.fromFn.relFile}:${h.line} (${h.fromFn.name}${h.inLoop ? ` [${h.loopKind}]` : ""})`,
        ),
        `${sinkFn.relFile}:${sink.line} (${sinkFn.name}${sink.inLoop ? ` [${sink.loopKind}]` : ""} -> ${sink.sinkName})`,
      ],
      snippet: sink.snippet,
    });
  }

  function dfsToSinks(
    rootFn,
    currentFn,
    hops,
    visited,
    totalLoopDepth,
    isAwaitInLoop,
    inTransaction,
    isRecursive,
  ) {
    for (const sink of currentFn.sinks) {
      recordPath(
        rootFn,
        hops,
        sink,
        totalLoopDepth + sink.loopDepth,
        isAwaitInLoop || sink.isAwaitInLoop,
        inTransaction || sink.inTransaction,
        isRecursive,
      );
    }
    if (hops.length >= maxHops) return;

    for (const call of currentFn.calls) {
      const nextFn = functions.get(call.targetId);
      if (!nextFn || visited.has(nextFn.id)) continue;

      visited.add(nextFn.id);
      hops.push({
        fromFn: currentFn,
        toFn: nextFn,
        line: call.line,
        inLoop: call.inLoop,
        loopKind: call.loopKind,
        confidence: call.confidence,
      });
      dfsToSinks(
        rootFn,
        nextFn,
        hops,
        visited,
        totalLoopDepth + call.loopDepth,
        isAwaitInLoop || call.isAwaitInLoop,
        inTransaction || call.inTransaction,
        isRecursive,
      );
      hops.pop();
      visited.delete(nextFn.id);
    }
  }

  for (const fnObj of functions.values()) {
    for (const sink of fnObj.sinks) {
      if (sink.inLoop) {
        recordPath(fnObj, [], sink, sink.loopDepth, sink.isAwaitInLoop, sink.inTransaction, false);
      }
    }

    for (const call of fnObj.calls) {
      const nextFn = functions.get(call.targetId);
      if (!nextFn) continue;

      if (call.inLoop && fnObj.id !== nextFn.id) {
        const visited = new Set([fnObj.id, nextFn.id]);
        const hops = [
          {
            fromFn: fnObj,
            toFn: nextFn,
            line: call.line,
            inLoop: true,
            loopKind: call.loopKind,
            confidence: call.confidence,
          },
        ];
        dfsToSinks(
          fnObj,
          nextFn,
          hops,
          visited,
          call.loopDepth,
          call.isAwaitInLoop,
          call.inTransaction,
          false,
        );
      } else if (nextFn.id === fnObj.id) {
        // For self-recursion (including inside loops), only record direct sinks of fnObj
        // that are branch-compatible with the recursive call — never re-traverse unrelated
        // sibling branches of fnObj with stacked loopDepth + isRecursive bonus.
        for (const sink of fnObj.sinks) {
          if (!areBranchStacksCompatible(call.branchStack, sink.branchStack)) continue;
          recordPath(
            fnObj,
            [
              {
                fromFn: fnObj,
                toFn: fnObj,
                line: call.line,
                inLoop: call.inLoop,
                loopKind: call.inLoop ? call.loopKind : "recursion",
                confidence: call.confidence,
              },
            ],
            sink,
            (call.inLoop ? call.loopDepth : 1) + sink.loopDepth,
            call.isAwaitInLoop || sink.isAwaitInLoop,
            call.inTransaction || sink.inTransaction,
            !call.inLoop,
          );
        }
      }
    }
  }

  paths.sort((a, b) => b.score - a.score);

  const stats = {
    filesParsed: files.length,
    functionsIndexed: functions.size,
    totalCallEdges: Array.from(functions.values()).reduce((acc, f) => acc + f.calls.length, 0),
    totalSinks: Array.from(functions.values()).reduce((acc, f) => acc + f.sinks.length, 0),
    totalPaths: paths.length,
    byCategory: {},
    byHopCount: {},
  };

  for (const p of paths) {
    stats.byCategory[p.category] = (stats.byCategory[p.category] || 0) + 1;
    stats.byHopCount[p.hopCount] = (stats.byHopCount[p.hopCount] || 0) + 1;
  }

  return { stats, paths };
}
