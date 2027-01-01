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
  "scripts",
  "bench",
  "evals",
  "vendor",
]);

const CODE_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_FILE_RE = /(\.test\.|\.spec\.|\.d\.ts$)/;

const SPAWN_FNS = new Set(["execSync", "spawnSync", "execFileSync", "execFile", "spawn", "exec"]);
const SYNC_SPAWN_FNS = new Set(["execSync", "spawnSync", "execFileSync"]);
const GIT_META_SUBCMDS = new Set(["ls-files", "rev-parse", "status"]);
const SHELL_META_UTILS = new Set(["wc", "du", "stat", "file", "identify"]);
const ITERATOR_METHODS = new Set([
  "map",
  "forEach",
  "filter",
  "flatMap",
  "reduce",
  "some",
  "every",
]);

const ROUTE_REG_METHODS = new Set(["get", "post", "put", "delete", "patch", "all", "use", "route"]);
const HANDLER_FN_NAME_RE =
  /^(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|handler|middleware|loader|action)$|(?:handle|handler|route|endpoint|controller|middleware|request|serve|resolve|fetch|onRequest|onMessage|watch|poll|refresh|tick|render|scan|inspect|getStatus|getBranch|getMetadata|listFiles|collect|compute)/i;
const COLD_LIFECYCLE_FN_RE =
  /^(?:init|setup|bootstrap|main|cli|migrate|migration|build|release|publish|teardown|shutdown|seed|install|configure)/i;

const STAT_FNS = new Set(["stat", "statSync", "lstat", "lstatSync"]);
const READ_FNS = new Set(["readFile", "readFileSync"]);
const EXISTS_FNS = new Set(["existsSync", "access", "accessSync"]);
const MUTATE_FS_FNS = new Set([
  "writeFile",
  "writeFileSync",
  "appendFile",
  "appendFileSync",
  "unlink",
  "unlinkSync",
  "rm",
  "rmSync",
  "rename",
  "renameSync",
  "truncate",
  "truncateSync",
  "chmod",
  "chmodSync",
]);
const FS_RECEIVER_RE = /^(?:fs|fsp|fsPromises|nodeFs|fs\.promises|promises)$/;

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (SKIP_FILE_RE.test(entry.name)) continue;
      if (CODE_EXT_RE.test(entry.name)) out.push(full);
    }
  }
  return out;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getScriptKind(file) {
  if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (file.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (file.endsWith(".ts") || file.endsWith(".mts") || file.endsWith(".cts"))
    return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function getFnName(fnNode, sf) {
  if (ts.isFunctionDeclaration(fnNode) && fnNode.name) return fnNode.name.text;
  if (ts.isMethodDeclaration(fnNode) && fnNode.name) return fnNode.name.getText(sf);
  if (ts.isFunctionExpression(fnNode) && fnNode.name) return fnNode.name.text;
  if (
    fnNode.parent &&
    ts.isVariableDeclaration(fnNode.parent) &&
    ts.isIdentifier(fnNode.parent.name)
  ) {
    return fnNode.parent.name.text;
  }
  if (fnNode.parent && ts.isPropertyAssignment(fnNode.parent)) {
    return fnNode.parent.name.getText(sf);
  }
  return "<anonymous>";
}

function collectChildProcessImports(sf) {
  const namespaces = new Set(["cp", "childProcess", "child_process", "nodeChildProcess"]);
  const importedFns = new Set();

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const mod = stmt.moduleSpecifier.text;
      if (mod !== "child_process" && mod !== "node:child_process") continue;
      const clause = stmt.importClause;
      if (!clause) continue;
      if (clause.name) namespaces.add(clause.name.text);
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          namespaces.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            importedFns.add(el.name.text);
          }
        }
      }
    }
  }
  return { namespaces, importedFns };
}

function getSpawnFnName(callNode, sf, cpInfo) {
  const expr = callNode.expression;
  if (ts.isIdentifier(expr)) {
    if (SPAWN_FNS.has(expr.text)) return expr.text;
    return null;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text;
    if (!SPAWN_FNS.has(prop)) return null;
    if (prop === "exec") {
      // Guard against RegExp.prototype.exec (e.g. /foo/.exec(s) or re.exec(s))
      const recvNode = expr.expression;
      if (ts.isRegularExpressionLiteral(recvNode)) return null;
      const recvText = recvNode.getText(sf);
      if (!cpInfo.namespaces.has(recvText)) return null;
    }
    return prop;
  }
  return null;
}

function extractStaticString(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      out += " __ARG__ " + span.literal.text;
    }
    return out;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = extractStaticString(node.left);
    const right = extractStaticString(node.right);
    if (left !== null || right !== null) {
      return `${left ?? "__ARG__"} ${right ?? "__ARG__"}`;
    }
  }
  return null;
}

function extractStringArray(node) {
  if (!node || !ts.isArrayLiteralExpression(node)) return null;
  const out = [];
  for (const el of node.elements) {
    const s = extractStaticString(el);
    out.push(s !== null ? s.trim() : "__ARG__");
  }
  return out;
}

function detectMetadataCommand(callNode) {
  const arg0 = callNode.arguments[0];
  if (!arg0) return null;
  const cmdStr = extractStaticString(arg0);
  if (!cmdStr) return null;

  const trimmed = cmdStr.trim();
  const arg1 = callNode.arguments[1];
  const argsArr = extractStringArray(arg1);

  // Array-argument form: spawn("git", [...]) / execFileSync("stat", [...])
  if (argsArr) {
    const bin = path.basename(trimmed);
    if (bin === "git") {
      return matchGitArgs(argsArr);
    }
    if (SHELL_META_UTILS.has(bin)) {
      return {
        command: bin,
        kind: "shell-util",
        suggestion: bin === "identify" ? "native image header parsing" : "fs.stat() / native JS",
      };
    }
    return null;
  }

  // Shell-string form: execSync("git ls-files") / exec(`wc -l ${file}`)
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  let idx = 0;
  if (tokens[0] === "env" || tokens[0] === "nice") idx = 1;
  const bin = path.basename(tokens[idx] ?? "");

  if (bin === "git") {
    return matchGitArgs(tokens.slice(idx + 1));
  }
  if (SHELL_META_UTILS.has(bin)) {
    return {
      command: bin,
      kind: "shell-util",
      suggestion: bin === "identify" ? "native image header parsing" : "fs.stat() / native JS",
    };
  }
  return null;
}

function matchGitArgs(args) {
  let hasBranch = false;
  let hasShowCurrent = false;
  for (const raw of args) {
    const tok = raw.replace(/^['"]|['"]$/g, "");
    if (GIT_META_SUBCMDS.has(tok)) {
      return {
        command: `git ${tok}`,
        kind: tok === "status" ? "git-status" : "git-meta",
        suggestion:
          tok === "ls-files"
            ? "direct .git/index parsing or cached file walk"
            : tok === "status"
              ? "async execFile('git', ['status', ...]) with caching"
              : "direct .git/HEAD / .git/refs read",
      };
    }
    if (tok === "branch") hasBranch = true;
    if (tok === "--show-current") hasShowCurrent = true;
  }
  if (hasBranch && hasShowCurrent) {
    return {
      command: "git branch --show-current",
      kind: "git-meta",
      suggestion: "direct .git/HEAD read",
    };
  }
  return null;
}

function isRequestHandlerFn(fnNode, fnName) {
  if (HANDLER_FN_NAME_RE.test(fnName)) return true;

  // Check parameters for (req, res), (request, reply), (ctx, next)
  const paramNames = fnNode.parameters
    .map((p) => (ts.isIdentifier(p.name) ? p.name.text : ""))
    .filter(Boolean);
  if (
    paramNames.length >= 2 &&
    /^(?:req|request|ctx|context)$/i.test(paramNames[0]) &&
    /^(?:res|response|reply|next)$/i.test(paramNames[1])
  ) {
    return true;
  }

  // Check if passed as callback to app.get/post/use/http.createServer/server.on("request", ...)
  const parent = fnNode.parent;
  if (parent && ts.isCallExpression(parent)) {
    const callee = parent.expression;
    if (ts.isPropertyAccessExpression(callee)) {
      const m = callee.name.text;
      if (ROUTE_REG_METHODS.has(m)) return true;
      if (m === "createServer") return true;
      if (
        (m === "on" || m === "addEventListener") &&
        parent.arguments[0] &&
        ts.isStringLiteral(parent.arguments[0])
      ) {
        if (/^(?:request|fetch|message|connection|change)$/.test(parent.arguments[0].text))
          return true;
      }
    }
  }
  return false;
}

function classifyPathOp(callNode, sf) {
  const expr = callNode.expression;
  if (callNode.arguments.length === 0) return null;

  let opName = null;
  let category = null;

  if (ts.isIdentifier(expr)) {
    const name = expr.text;
    if (name === "sharp") {
      opName = "sharp";
      category = "sharp";
    } else if (name === "probeImage") {
      opName = "probeImage";
      category = "probeImage";
    } else if (STAT_FNS.has(name)) {
      opName = name;
      category = "stat";
    } else if (READ_FNS.has(name)) {
      opName = name;
      category = "readFile";
    } else if (EXISTS_FNS.has(name)) {
      if (
        (name === "access" || name === "accessSync") &&
        callNode.arguments.length >= 2 &&
        /\b(?:W_OK|X_OK)\b/.test(callNode.arguments[1].getText(sf))
      ) {
        return null;
      }
      opName = name;
      category = "exists";
    } else if (MUTATE_FS_FNS.has(name)) {
      opName = name;
      category = "mutate";
    }
  } else if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text;
    const recv = expr.expression.getText(sf);
    if (prop === "probeImage") {
      opName = `${recv}.probeImage`;
      category = "probeImage";
    } else if (FS_RECEIVER_RE.test(recv)) {
      if (STAT_FNS.has(prop)) {
        opName = `${recv}.${prop}`;
        category = "stat";
      } else if (READ_FNS.has(prop)) {
        opName = `${recv}.${prop}`;
        category = "readFile";
      } else if (EXISTS_FNS.has(prop)) {
        if (
          (prop === "access" || prop === "accessSync") &&
          callNode.arguments.length >= 2 &&
          /\b(?:W_OK|X_OK)\b/.test(callNode.arguments[1].getText(sf))
        ) {
          return null;
        }
        opName = `${recv}.${prop}`;
        category = "exists";
      } else if (MUTATE_FS_FNS.has(prop)) {
        opName = `${recv}.${prop}`;
        category = "mutate";
      }
    }
  }

  if (!category) return null;

  const pathArg = callNode.arguments[0];
  // Skip Buffer / object literals / numeric fd arguments
  if (
    ts.isObjectLiteralExpression(pathArg) ||
    ts.isNumericLiteral(pathArg) ||
    ts.isArrayLiteralExpression(pathArg)
  ) {
    return null;
  }
  const pathKey = pathArg.getText(sf).replace(/\s+/g, " ").trim();
  if (!pathKey) return null;

  return { opName, category, pathKey, line: getLine(sf, callNode) };
}

function areBranchesCompatible(stackA, stackB) {
  for (const a of stackA) {
    for (const b of stackB) {
      if (a.id === b.id && a.arm !== b.arm) return false;
    }
  }
  return true;
}

function isRedundantGroup(ops) {
  if (ops.length < 2) return false;
  const counts = { sharp: 0, probeImage: 0, stat: 0, readFile: 0, exists: 0 };
  for (const op of ops) counts[op.category]++;

  if (counts.sharp >= 2) return true;
  if (counts.probeImage >= 2) return true;
  if (counts.sharp >= 1 && counts.probeImage >= 1) return true;
  if (counts.stat >= 2) return true;
  if (counts.readFile >= 2) return true;
  if (counts.exists >= 1 && (counts.stat >= 1 || counts.readFile >= 1 || counts.exists >= 2))
    return true;
  return false;
}

const NON_FS_MUTATING_METHODS = new Set([
  "metadata",
  "stats",
  "resize",
  "toBuffer",
  "clone",
  "jpeg",
  "png",
  "webp",
  "avif",
  "tiff",
  "gif",
  "rotate",
  "extract",
  "trim",
  "trimStart",
  "trimEnd",
  "toString",
  "split",
  "slice",
  "substring",
  "match",
  "matchAll",
  "replace",
  "replaceAll",
  "startsWith",
  "endsWith",
  "includes",
  "indexOf",
  "lastIndexOf",
  "toLowerCase",
  "toUpperCase",
  "json",
  "text",
  "arrayBuffer",
  "filter",
  "map",
  "find",
  "findIndex",
  "some",
  "every",
  "reduce",
  "flatMap",
  "join",
  "concat",
  "keys",
  "values",
  "entries",
  "parse",
  "stringify",
  "log",
  "warn",
  "info",
  "debug",
  "error",
  "trace",
  "has",
  "get",
  "push",
  "add",
]);

const NON_FS_MUTATING_IDENT_CALLEES = new Set([
  "String",
  "Number",
  "Boolean",
  "BigInt",
  "Array",
  "parseInt",
  "parseFloat",
  "encodeURI",
  "encodeURIComponent",
  "decodeURI",
  "decodeURIComponent",
  "isNaN",
  "isFinite",
]);

function isKnownNonFsMutatingCall(callNode, sf) {
  const expr = callNode.expression;
  if (ts.isIdentifier(expr)) {
    return NON_FS_MUTATING_IDENT_CALLEES.has(expr.text);
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text;
    const recv = expr.expression.getText(sf);
    if (
      recv === "Math" ||
      recv === "Object" ||
      recv === "Array" ||
      recv === "JSON" ||
      recv === "Number"
    ) {
      return true;
    }
    if (
      recv === "path" &&
      /^(?:join|resolve|dirname|basename|extname|normalize|relative|parse|format)$/.test(prop)
    ) {
      return true;
    }
    if (recv === "console") return true;
    if (NON_FS_MUTATING_METHODS.has(prop)) return true;
  }
  return false;
}

function analyzeFnDuplicatePathOps(fnNode, fnName, relFile, sf, findings) {
  if (!fnNode.body) return;
  let nextBranchId = 1;
  const epochByPath = new Map(); // pathKey -> number
  const recordsByPathEpoch = new Map(); // `${pathKey}#${epoch}` -> Array<record>
  const seenPaths = new Set();

  function bumpEpoch(pathKey) {
    epochByPath.set(pathKey, (epochByPath.get(pathKey) ?? 0) + 1);
  }

  function bumpAllEpochs() {
    for (const p of seenPaths) {
      bumpEpoch(p);
    }
  }

  function recordOp(op, branchStack) {
    seenPaths.add(op.pathKey);
    if (op.category === "mutate") {
      bumpEpoch(op.pathKey);
      return;
    }
    const epoch = epochByPath.get(op.pathKey) ?? 0;
    const key = `${op.pathKey}#${epoch}`;
    let list = recordsByPathEpoch.get(key);
    if (!list) {
      list = [];
      recordsByPathEpoch.set(key, list);
    }
    list.push({ ...op, branchStack: [...branchStack] });
  }

  function statementAlwaysExits(stmt) {
    if (!stmt) return false;
    if (
      ts.isReturnStatement(stmt) ||
      ts.isThrowStatement(stmt) ||
      ts.isBreakStatement(stmt) ||
      ts.isContinueStatement(stmt)
    ) {
      return true;
    }
    if (ts.isBlock(stmt)) {
      return stmt.statements.some((s) => statementAlwaysExits(s));
    }
    if (ts.isIfStatement(stmt)) {
      return Boolean(
        stmt.elseStatement &&
        statementAlwaysExits(stmt.thenStatement) &&
        statementAlwaysExits(stmt.elseStatement),
      );
    }
    return false;
  }

  function walk(node, branchStack) {
    if (node !== fnNode.body && ts.isFunctionLike(node)) return;

    // Handle sequential statements in a block so an early-return `if (...) { ... return; }`
    // without an `else` marks subsequent statements as mutually exclusive with the `then` arm.
    if (ts.isBlock(node)) {
      let currentStack = branchStack;
      for (const stmt of node.statements) {
        if (
          ts.isIfStatement(stmt) &&
          !stmt.elseStatement &&
          statementAlwaysExits(stmt.thenStatement)
        ) {
          const id = nextBranchId++;
          walk(stmt.expression, currentStack);
          walk(stmt.thenStatement, [...currentStack, { id, arm: "then" }]);
          currentStack = [...currentStack, { id, arm: "else" }];
          continue;
        }
        walk(stmt, currentStack);
      }
      return;
    }

    // Track variable redeclaration (`const candidate = ...` in sibling loops) or reassignment (`p = ...`)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      walk(node.initializer, branchStack);
      bumpEpoch(node.name.text);
      return;
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      walk(node.right, branchStack);
      bumpEpoch(node.left.text);
      return;
    }

    if (ts.isIfStatement(node)) {
      const id = nextBranchId++;
      walk(node.expression, branchStack);
      walk(node.thenStatement, [...branchStack, { id, arm: "then" }]);
      if (node.elseStatement) {
        walk(node.elseStatement, [...branchStack, { id, arm: "else" }]);
      }
      return;
    }

    if (ts.isConditionalExpression(node)) {
      const id = nextBranchId++;
      walk(node.condition, branchStack);
      walk(node.whenTrue, [...branchStack, { id, arm: "then" }]);
      walk(node.whenFalse, [...branchStack, { id, arm: "else" }]);
      return;
    }

    if (ts.isSwitchStatement(node)) {
      const id = nextBranchId++;
      walk(node.expression, branchStack);
      node.caseBlock.clauses.forEach((clause, idx) => {
        walk(clause, [...branchStack, { id, arm: `case-${idx}` }]);
      });
      return;
    }

    if (ts.isAwaitExpression(node)) {
      ts.forEachChild(node, (c) => walk(c, branchStack));
      // An awaited sleep/setTimeout/delay polling barrier intentionally waits for external FS changes
      if (seenPaths.size > 0 && /\b(?:setTimeout|sleep|delay|wait)\b/i.test(node.getText(sf))) {
        bumpAllEpochs();
      }
      return;
    }

    if (ts.isCallExpression(node)) {
      const op = classifyPathOp(node, sf);
      if (op) {
        // Skip short-circuiting prefix-guarded `existsSync` (`path.startsWith(dirA) && fs.existsSync(path)`)
        // where distinct directory prefixes are mutually exclusive at runtime.
        const isPrefixGuardedExists =
          /\bexistsSync$/.test(op.opName) &&
          node.parent &&
          ts.isBinaryExpression(node.parent) &&
          node.parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
          node.parent.right === node &&
          /\.startsWith\s*\(/.test(node.parent.left.getText(sf));
        if (!isPrefixGuardedExists) {
          recordOp(op, branchStack);
        }
        ts.forEachChild(node, (c) => walk(c, branchStack));
        return;
      }
      // Walk children first (e.g. `sharp(file).metadata()` or `update(readFileSync(file))`),
      // then treat any unknown/non-pure call as a potential filesystem barrier.
      ts.forEachChild(node, (c) => walk(c, branchStack));
      if (seenPaths.size > 0 && !isKnownNonFsMutatingCall(node, sf)) {
        bumpAllEpochs();
      }
      return;
    }

    ts.forEachChild(node, (c) => walk(c, branchStack));
  }

  walk(fnNode.body, []);

  for (const [key, records] of recordsByPathEpoch) {
    if (records.length < 2) continue;
    const pathKey = key.slice(0, key.lastIndexOf("#"));

    // Build maximal compatible cliques (starting from earliest op) to avoid false positives across if/else
    let bestGroup = null;
    for (let i = 0; i < records.length; i++) {
      const group = [records[i]];
      for (let j = i + 1; j < records.length; j++) {
        if (group.every((g) => areBranchesCompatible(g.branchStack, records[j].branchStack))) {
          group.push(records[j]);
        }
      }
      if (isRedundantGroup(group)) {
        if (!bestGroup || group.length > bestGroup.length) {
          bestGroup = group;
        }
      }
    }

    if (bestGroup) {
      const hasDecoder = bestGroup.some(
        (r) => r.category === "sharp" || r.category === "probeImage",
      );
      const opsDesc = bestGroup.map((r) => `${r.opName}() (L${r.line})`).join(" + ");
      const score = hasDecoder ? 90 : bestGroup.length >= 3 ? 86 : 80;
      const severity = hasDecoder || bestGroup.length >= 3 ? "high" : "medium";
      findings.push({
        rule: "duplicate-path-decode-or-stat",
        severity,
        score,
        file: relFile,
        line: bestGroup[0].line,
        fn: fnName,
        message: `Path \`${pathKey}\` is decoded/inspected ${bestGroup.length} times in the same function: ${opsDesc}; reuse a single handle/instance or handle ENOENT directly`,
      });
    }
  }
}

function scanCodeFile(file, relFile, text, findings) {
  const sf = getCachedSourceFile(file, text, getScriptKind(file));
  const cpInfo = collectChildProcessImports(sf);

  function walk(node, ctx) {
    let nextCtx = ctx;

    if (ts.isFunctionLike(node) && node.body) {
      const fnName = getFnName(node, sf);
      const isHandler = isRequestHandlerFn(node, fnName);
      const isCold = COLD_LIFECYCLE_FN_RE.test(fnName);
      // Note: iterator callback (e.g. items.map(() => ...)) stays inside loopDepth!
      const isIteratorCb =
        node.parent &&
        ts.isCallExpression(node.parent) &&
        ts.isPropertyAccessExpression(node.parent.expression) &&
        ITERATOR_METHODS.has(node.parent.expression.name.text);

      nextCtx = {
        fnName,
        inFn: true,
        isHandler: ctx.isHandler || isHandler,
        isCold: !isHandler && isCold,
        loopDepth: isIteratorCb ? ctx.loopDepth : 0,
      };

      // Run Rule 2 on each function body
      analyzeFnDuplicatePathOps(node, fnName, relFile, sf, findings);
    } else {
      const isStmtLoop =
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);

      if (isStmtLoop) {
        nextCtx = { ...ctx, loopDepth: ctx.loopDepth + 1 };
      } else if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ITERATOR_METHODS.has(node.expression.name.text)
      ) {
        // Only the callback arguments run inside the iterator loop — NOT the receiver expression
        // (e.g. `execFileSync('git', ['ls-files']).split('\n').filter(...)` runs execFileSync once at outer depth).
        walk(node.expression, ctx);
        const cbCtx = { ...ctx, loopDepth: ctx.loopDepth + 1 };
        for (const arg of node.arguments) walk(arg, cbCtx);
        return;
      }
    }

    // --- Rule 1: metadata-subprocess-spawn ---
    if (ts.isCallExpression(node)) {
      const spawnFn = getSpawnFnName(node, sf, cpInfo);
      if (spawnFn) {
        const meta = detectMetadataCommand(node);
        if (meta) {
          // Skip error-path diagnostic spawns inside `catch (...) { ... }` blocks
          let inCatch = false;
          let anc = node.parent;
          while (anc && !ts.isSourceFile(anc)) {
            if (ts.isCatchClause(anc)) {
              inCatch = true;
              break;
            }
            if (ts.isFunctionLike(anc)) break;
            anc = anc.parent;
          }
          const isSync = SYNC_SPAWN_FNS.has(spawnFn);
          const inLoop = nextCtx.loopDepth > 0;
          const inHandler = nextCtx.isHandler;
          const inHotPath =
            nextCtx.inFn &&
            !nextCtx.isCold &&
            !inCatch &&
            isSync &&
            meta.kind !== "git-status" &&
            !/(?:^|\/)(?:codemod|migrations?|cli|upgrade)\//i.test(relFile);

          if ((inLoop || inHandler || inHotPath) && !inCatch) {
            const where = inLoop
              ? `inside a loop (depth ${nextCtx.loopDepth})`
              : inHandler
                ? "inside a request/event handler"
                : "on a synchronous hot path";
            const score = inLoop ? 94 : isSync ? 88 : 80;
            const severity = inLoop || isSync ? "high" : "medium";
            findings.push({
              rule: "metadata-subprocess-spawn",
              severity,
              score,
              file: relFile,
              line: getLine(sf, node),
              fn: nextCtx.fnName,
              message: `\`${spawnFn}()\` spawns \`${meta.command}\` ${where}; prefer ${meta.suggestion} instead of spawning a subprocess`,
            });
          }
        }
      }
    }

    ts.forEachChild(node, (c) => walk(c, nextCtx));
  }

  walk(sf, { fnName: "<top-level>", inFn: false, isHandler: false, isCold: false, loopDepth: 0 });
}

function buildSummary(findings) {
  const byRule = {};
  const bySeverity = {};
  for (const f of findings) {
    byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
    bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  }
  return { total: findings.length, byRule, bySeverity };
}

export function analyzeSubprocessRedundancy(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) {
    collectFiles(path.join(rootDir, relDir), ignoreDirs, files);
  }

  const findings = [];
  for (const file of files) {
    const relFile = path.relative(rootDir, file);
    const text = fs.readFileSync(file, "utf8");
    scanCodeFile(file, relFile, text, findings);
  }

  findings.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);

  return {
    filesScanned: files.length,
    findings,
    summary: buildSummary(findings),
  };
}
