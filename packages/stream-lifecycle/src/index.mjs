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

const CODE_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_FILE_RE = /\.(test|spec|d)\.[^.]+$|\.d\.ts$/;

const OBJECT_STORAGE_RECV_RE = /(bucket|r2|storage|blobStore|objectStore|objects)/i;
const NON_STORAGE_RECV_RE =
  /^(map|weakMap|cache|headers|searchParams|params|query|cookies|cookie|session|localStorage|sessionStorage|kv|env|req|request|res|response|ctx|context|config|settings|store|state)$/i;

const BODY_READ_PROPS = new Set([
  "body",
  "Body",
  "text",
  "json",
  "arrayBuffer",
  "bytes",
  "blob",
  "formData",
  "stream",
  "transformToByteArray",
  "transformToString",
  "transformToWebStream",
  "pipe",
  "pipeTo",
  "pipeThrough",
]);

const METADATA_PROPS = new Set([
  "size",
  "etag",
  "httpEtag",
  "httpMetadata",
  "customMetadata",
  "uploaded",
  "key",
  "version",
  "checksums",
  "storageClass",
  "range",
  "writeHttpMetadata",
  "ContentLength",
  "ETag",
  "ContentType",
  "Metadata",
  "LastModified",
]);

const RESPONSE_CONSUME_METHODS = new Set([
  "text",
  "json",
  "arrayBuffer",
  "bytes",
  "blob",
  "formData",
]);

const HEADER_HELPER_RE = /(Header|Magic|Dimensions|Signature|Sniff|Prefix|Probe)/i;
const MAX_HEADER_SLICE_BYTES = 65536;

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

function unwrapParens(node) {
  let cur = node;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function unwrapAwait(node) {
  const cur = unwrapParens(node);
  if (cur && ts.isAwaitExpression(cur)) return unwrapParens(cur.expression);
  return cur;
}

function evalConstNumber(node) {
  if (!node) return null;
  const n = unwrapParens(node);
  if (ts.isNumericLiteral(n)) return Number(n.text);
  if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken) {
    const inner = evalConstNumber(n.operand);
    return inner === null ? null : -inner;
  }
  if (ts.isBinaryExpression(n)) {
    const left = evalConstNumber(n.left);
    const right = evalConstNumber(n.right);
    if (left === null || right === null) return null;
    switch (n.operatorToken.kind) {
      case ts.SyntaxKind.AsteriskToken:
        return left * right;
      case ts.SyntaxKind.PlusToken:
        return left + right;
      case ts.SyntaxKind.MinusToken:
        return left - right;
      case ts.SyntaxKind.SlashToken:
        return right !== 0 ? left / right : null;
      case ts.SyntaxKind.LessThanLessThanToken:
        return left << right;
      default:
        return null;
    }
  }
  return null;
}

function getFnName(fnNode, sf) {
  if ((ts.isFunctionDeclaration(fnNode) || ts.isMethodDeclaration(fnNode)) && fnNode.name) {
    return fnNode.name.getText(sf);
  }
  if (ts.isVariableDeclaration(fnNode.parent) && ts.isIdentifier(fnNode.parent.name)) {
    return fnNode.parent.name.text;
  }
  if (ts.isPropertyAssignment(fnNode.parent) && fnNode.parent.name) {
    return fnNode.parent.name.getText(sf);
  }
  return "<anonymous>";
}

function isIdentifierReference(node) {
  if (!ts.isIdentifier(node)) return false;
  const p = node.parent;
  if (!p) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === node) return false;
  if (ts.isPropertyAssignment(p) && p.name === node) return false;
  if (ts.isMethodDeclaration(p) && p.name === node) return false;
  if (ts.isFunctionDeclaration(p) && p.name === node) return false;
  if (ts.isVariableDeclaration(p) && p.name === node) return false;
  if (ts.isParameter(p) && p.name === node) return false;
  if (ts.isBindingElement(p) && p.propertyName === node) return false;
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
  if (ts.isTypeReferenceNode(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p))
    return false;
  return true;
}

function isShadowedInScope(node, varName, rootScope) {
  let cur = node.parent;
  while (cur && cur !== rootScope) {
    if (ts.isFunctionLike(cur)) {
      for (const param of cur.parameters) {
        if (bindingContainsName(param.name, varName)) return true;
      }
    }
    if (ts.isBlock(cur) || ts.isCaseClause(cur)) {
      for (const stmt of cur.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (decl.pos < node.pos && bindingContainsName(decl.name, varName)) return true;
          }
        }
      }
    }
    cur = cur.parent;
  }
  return false;
}

function bindingContainsName(binding, name) {
  if (ts.isIdentifier(binding)) return binding.text === name;
  if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (ts.isBindingElement(el) && bindingContainsName(el.name, name)) return true;
    }
  }
  return false;
}

function collectReferences(scopeNode, varName, declEndPos) {
  const refs = [];
  function walk(n) {
    if (
      n.pos >= declEndPos &&
      ts.isIdentifier(n) &&
      n.text === varName &&
      isIdentifierReference(n)
    ) {
      if (!isShadowedInScope(n, varName, scopeNode)) {
        refs.push(n);
      }
    }
    ts.forEachChild(n, walk);
  }
  walk(scopeNode);
  return refs;
}

function isObjectStorageGetCall(callExpr, sf) {
  if (!ts.isCallExpression(callExpr)) return false;
  if (!ts.isPropertyAccessExpression(callExpr.expression)) return false;
  const methodName = callExpr.expression.name.text;
  if (methodName === "getObject") return true;
  if (methodName !== "get") return false;

  const recv = callExpr.expression.expression;
  const recvName = ts.isPropertyAccessExpression(recv)
    ? recv.name.text
    : ts.isIdentifier(recv)
      ? recv.text
      : recv.getText(sf);

  if (NON_STORAGE_RECV_RE.test(recvName)) return false;
  if (OBJECT_STORAGE_RECV_RE.test(recvName)) return true;
  // Also catch c.env.MY_BUCKET.get / this.r2Bucket.get
  if (OBJECT_STORAGE_RECV_RE.test(recv.getText(sf))) return true;
  return false;
}

function checkR2GetForMetadata(decl, fnBody, fnName, relFile, sf, findings) {
  if (!ts.isIdentifier(decl.name) || !decl.initializer) return;
  const callExpr = unwrapAwait(decl.initializer);
  if (!callExpr || !isObjectStorageGetCall(callExpr, sf)) return;

  const varName = decl.name.text;
  const refs = collectReferences(fnBody, varName, decl.end);
  if (refs.length === 0) return;

  let hasMetadataOrExistence = false;
  let hasBodyReadOrEscape = false;

  for (const ref of refs) {
    const p = ref.parent;
    // Property access: obj.prop or obj?.prop
    if (ts.isPropertyAccessExpression(p) && p.expression === ref) {
      const prop = p.name.text;
      if (BODY_READ_PROPS.has(prop)) {
        hasBodyReadOrEscape = true;
        break;
      }
      if (METADATA_PROPS.has(prop)) {
        hasMetadataOrExistence = true;
        continue;
      }
      // Unknown property access could be a body helper or custom method
      hasBodyReadOrEscape = true;
      break;
    }

    // Destructuring: const { size, etag } = obj
    if (ts.isVariableDeclaration(p) && p.initializer === ref && ts.isObjectBindingPattern(p.name)) {
      let allMeta = true;
      for (const el of p.name.elements) {
        if (el.dotDotDotToken) {
          allMeta = false;
          break;
        }
        const propName = el.propertyName ? el.propertyName.getText(sf) : el.name.getText(sf);
        if (BODY_READ_PROPS.has(propName) || !METADATA_PROPS.has(propName)) {
          allMeta = false;
          break;
        }
      }
      if (allMeta && p.name.elements.length > 0) {
        hasMetadataOrExistence = true;
        continue;
      }
      hasBodyReadOrEscape = true;
      break;
    }

    // Existence checks: !obj, !!obj, Boolean(obj), if (obj), obj ? a : b, obj === null, obj != null, obj && ..., obj ?? ...
    if (
      (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) ||
      (ts.isIfStatement(p) && p.expression === ref) ||
      (ts.isConditionalExpression(p) && p.condition === ref)
    ) {
      hasMetadataOrExistence = true;
      continue;
    }

    if (
      ts.isCallExpression(p) &&
      ts.isIdentifier(p.expression) &&
      p.expression.text === "Boolean" &&
      p.arguments.length === 1 &&
      p.arguments[0] === ref
    ) {
      hasMetadataOrExistence = true;
      continue;
    }

    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      const other = p.left === ref ? p.right : p.left;
      const isNullishCheck =
        (op === ts.SyntaxKind.EqualsEqualsToken ||
          op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsEqualsToken) &&
        (other.kind === ts.SyntaxKind.NullKeyword ||
          (ts.isIdentifier(other) && other.text === "undefined"));
      if (isNullishCheck) {
        hasMetadataOrExistence = true;
        continue;
      }
      if (
        (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken) &&
        p.left === ref &&
        !ts.isReturnStatement(p.parent) &&
        !ts.isVariableDeclaration(p.parent)
      ) {
        hasMetadataOrExistence = true;
        continue;
      }
    }

    // Any other usage (returned, passed to function, assigned, spread) -> escapes
    hasBodyReadOrEscape = true;
    break;
  }

  // R2 bucket.get() is always async (awaited); skip synchronous storage.get() wrappers like browser store2
  // and DurableObjectStorage (`this.#state.storage.get(...)` / `ctx.storage.get(...)`) which has no `.head()`.
  const calleeText = callExpr.expression.getText(sf);
  const isDurableObjectStorage =
    /(?:state|ctx|context)\.storage\.get$/i.test(calleeText) ||
    /\bDurableObjectStorage\b/.test(sf.text);
  const isAwaitedGet =
    callExpr.parent &&
    (ts.isAwaitExpression(callExpr.parent) ||
      (ts.isParenthesizedExpression(callExpr.parent) &&
        ts.isAwaitExpression(callExpr.parent.parent)));
  if (hasMetadataOrExistence && !hasBodyReadOrEscape && isAwaitedGet && !isDurableObjectStorage) {
    findings.push({
      rule: "r2-get-for-metadata",
      severity: "high",
      score: 92,
      file: relFile,
      line: getLine(sf, callExpr),
      fn: fnName,
      message: `\`${callExpr.expression.getText(sf)}(...)\` result \`${varName}\` is only checked for existence/metadata and its body is never read; use \`.head()\` instead`,
    });
  }
}

function isFetchCall(callExpr, sf) {
  if (!ts.isCallExpression(callExpr)) return false;
  let isFetch = false;
  if (ts.isIdentifier(callExpr.expression) && callExpr.expression.text === "fetch") {
    isFetch = true;
  } else if (
    ts.isPropertyAccessExpression(callExpr.expression) &&
    callExpr.expression.name.text === "fetch"
  ) {
    isFetch = true;
  }
  if (!isFetch) return false;

  // Skip HEAD requests (no response body to leak)
  if (callExpr.arguments.length >= 2) {
    const initText = callExpr.arguments[1].getText(sf);
    if (/method\s*:\s*["'`]HEAD["'`]/i.test(initText)) return false;
  }
  return true;
}

function classifyResponseCondition(cond, varName) {
  const n = unwrapParens(cond);
  // !res.ok
  if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = unwrapParens(n.operand);
    if (
      ts.isPropertyAccessExpression(inner) &&
      ts.isIdentifier(inner.expression) &&
      inner.expression.text === varName &&
      inner.name.text === "ok"
    ) {
      return "error-then";
    }
  }
  // res.ok
  if (
    ts.isPropertyAccessExpression(n) &&
    ts.isIdentifier(n.expression) &&
    n.expression.text === varName &&
    n.name.text === "ok"
  ) {
    return "ok-then";
  }
  // res.status ...
  if (ts.isBinaryExpression(n)) {
    const op = n.operatorToken.kind;
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const l = classifyResponseCondition(n.left, varName);
      const r = classifyResponseCondition(n.right, varName);
      if (l === "error-then" || r === "error-then") return "error-then";
      if (l === "status-check" || r === "status-check") return "status-check";
      return null;
    }
    const leftIsStatus =
      ts.isPropertyAccessExpression(n.left) &&
      ts.isIdentifier(n.left.expression) &&
      n.left.expression.text === varName &&
      n.left.name.text === "status";
    if (leftIsStatus) {
      const num = evalConstNumber(n.right);
      // 204 No Content and 304 Not Modified have no body per HTTP spec
      if (
        (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken) &&
        (num === 204 || num === 304)
      ) {
        return "no-body-status";
      }
      if (
        (op === ts.SyntaxKind.GreaterThanEqualsToken && num !== null && num >= 400) ||
        (op === ts.SyntaxKind.GreaterThanToken && num !== null && num >= 399) ||
        (op === ts.SyntaxKind.EqualsEqualsEqualsToken && num !== null && num >= 400) ||
        (op === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
          num !== null &&
          num >= 200 &&
          num < 300)
      ) {
        return "error-then";
      }
      return "status-check";
    }
  }
  return null;
}

function branchHasEarlyExit(branchNode) {
  let found = false;
  function walk(n) {
    if (found) return;
    if (n !== branchNode && ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) || ts.isThrowStatement(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  }
  walk(branchNode);
  return found;
}

function analyzeBranchResponseUsage(branchNode, varName, sf) {
  let consumed = false;
  let cancelled = false;
  let escaped = false;
  let hasContentLengthCap = false;
  const unboundedTextCalls = [];

  function walk(n) {
    if (n !== branchNode && ts.isFunctionLike(n)) return;

    // Check for content-length cap check: res.headers.get("content-length")
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "get" &&
      /content-length/i.test(n.arguments[0]?.getText(sf) ?? "")
    ) {
      hasContentLengthCap = true;
    }

    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const prop = n.expression.name.text;
      const recv = n.expression.expression;

      // res.text() / res.json() / etc.
      if (ts.isIdentifier(recv) && recv.text === varName) {
        if (RESPONSE_CONSUME_METHODS.has(prop)) {
          consumed = true;
          if (prop === "text") {
            unboundedTextCalls.push(n);
          }
        }
      }

      // res.body?.cancel() / res.body.getReader() / res.body.pipeTo() / res.body.destroy()
      if (
        ts.isPropertyAccessExpression(recv) &&
        ts.isIdentifier(recv.expression) &&
        recv.expression.text === varName &&
        recv.name.text === "body"
      ) {
        if (prop === "cancel" || prop === "destroy") {
          cancelled = true;
        } else if (prop === "getReader" || prop === "pipeTo" || prop === "pipeThrough") {
          consumed = true;
        }
      }
    }

    // for await (const chunk of res.body)
    if (ts.isForOfStatement(n)) {
      const expr = n.expression;
      if (
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === varName &&
        expr.name.text === "body"
      ) {
        consumed = true;
      }
    }

    // return res;
    if (ts.isReturnStatement(n) && n.expression) {
      const ret = unwrapParens(n.expression);
      if (ts.isIdentifier(ret) && ret.text === varName) {
        escaped = true;
      }
    }

    // helper(res) or new Response(res.body, ...)
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      for (const arg of n.arguments ?? []) {
        const a = unwrapParens(arg);
        if (ts.isIdentifier(a) && a.text === varName) {
          escaped = true;
        } else if (
          ts.isPropertyAccessExpression(a) &&
          ts.isIdentifier(a.expression) &&
          a.expression.text === varName &&
          a.name.text === "body"
        ) {
          escaped = true;
        } else if (
          ts.isObjectLiteralExpression(a) &&
          a.properties.some(
            (p) =>
              (ts.isShorthandPropertyAssignment(p) && p.name.text === varName) ||
              (ts.isPropertyAssignment(p) &&
                ts.isIdentifier(unwrapParens(p.initializer)) &&
                unwrapParens(p.initializer).text === varName),
          )
        ) {
          escaped = true;
        }
      }
    }

    // Assigning `response` to an object property (e.g. `(error as any).response = response`) escapes it
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(unwrapParens(n.right)) &&
      unwrapParens(n.right).text === varName
    ) {
      escaped = true;
    }

    ts.forEachChild(n, walk);
  }

  walk(branchNode);
  return { consumed, cancelled, escaped, hasContentLengthCap, unboundedTextCalls };
}

function hasEnclosingFinallyCancel(node, varName, stopNode) {
  let cur = node.parent;
  while (cur && cur !== stopNode) {
    if (ts.isTryStatement(cur) && cur.finallyBlock) {
      const finallyText = cur.finallyBlock.getText();
      if (
        new RegExp(`\\b${varName}\\s*\\.\\s*body\\s*\\??\\.\\s*(cancel|destroy)\\s*\\(`).test(
          finallyText,
        )
      ) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

function checkFetchLifecycle(decl, fnBody, fnName, relFile, sf, findings) {
  if (!ts.isIdentifier(decl.name) || !decl.initializer) return;
  const callExpr = unwrapAwait(decl.initializer);
  if (!callExpr || !isFetchCall(callExpr, sf)) return;

  const varName = decl.name.text;
  const declEnd = decl.end;

  function walk(n) {
    if (n !== fnBody && ts.isFunctionLike(n)) return;
    if (n.pos >= declEnd && ts.isIfStatement(n)) {
      const kind = classifyResponseCondition(n.expression, varName);
      if (kind === "error-then" || kind === "status-check") {
        inspectBranch(n.thenStatement, kind === "error-then", n);
      } else if (kind === "ok-then" && n.elseStatement) {
        inspectBranch(n.elseStatement, true, n);
      }
    }
    ts.forEachChild(n, walk);
  }

  function inspectBranch(branchNode, isErrorBranch, ifNode) {
    const usage = analyzeBranchResponseUsage(branchNode, varName, sf);

    if (isErrorBranch && usage.unboundedTextCalls.length > 0 && !usage.hasContentLengthCap) {
      for (const textCall of usage.unboundedTextCalls) {
        findings.push({
          rule: "unbounded-error-body-read",
          severity: "medium",
          score: 78,
          file: relFile,
          line: getLine(sf, textCall),
          fn: fnName,
          message: `Unbounded \`${varName}.text()\` read inside error branch can allocate multi-MB error payloads; cap bytes via stream reader or content-length`,
        });
      }
    }

    // Walk up `else if (...)` chains to find the enclosing Block and top-level `if` statement
    let topIf = ifNode;
    while (topIf.parent && ts.isIfStatement(topIf.parent) && topIf.parent.elseStatement === topIf) {
      topIf = topIf.parent;
    }
    const parentBlock = topIf.parent;
    let consumedBeforeBranch = false;
    if (parentBlock && ts.isBlock(parentBlock)) {
      const idx = parentBlock.statements.indexOf(topIf);
      if (idx > 0) {
        const priorText = parentBlock.statements
          .slice(0, idx)
          .map((s) => s.getText(sf))
          .join("\n");
        const escapedVar = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (
          new RegExp(
            `\\b${escapedVar}\\.(?:text|json|arrayBuffer|bytes|blob|formData)\\s*\\(|\\b${escapedVar}\\.body\\??\\.cancel\\s*\\(`,
          ).test(priorText)
        ) {
          consumedBeforeBranch = true;
        }
      }
    }

    // Skip browser-only React client components calling relative `/api/...` endpoints via `window.fetch`
    // (Node Undici / Cloudflare Workers connection-slot exhaustion does not apply to browser fetch).
    const isBrowserClientRelativeFetch =
      /\.[jt]sx$/i.test(relFile) &&
      (/["']use client["']/.test(sf.text.slice(0, 200)) ||
        /\bfetch\s*\(\s*["'`]\/api\//.test(fnBody.getText(sf)));

    if (
      branchHasEarlyExit(branchNode) &&
      !consumedBeforeBranch &&
      !usage.consumed &&
      !usage.cancelled &&
      !usage.escaped &&
      !hasEnclosingFinallyCancel(ifNode, varName, fnBody) &&
      !isBrowserClientRelativeFetch
    ) {
      findings.push({
        rule: "uncancelled-fetch-body",
        severity: "high",
        score: 88,
        file: relFile,
        line: getLine(sf, ifNode),
        fn: fnName,
        message: `Early exit on \`${varName}\` without consuming body or calling \`${varName}.body?.cancel()\` leaks connection/stream slots`,
      });
    }
  }

  walk(fnBody);
}

function isFsReadFileCall(callExpr, sf) {
  if (!ts.isCallExpression(callExpr)) return false;
  const expr = callExpr.expression;
  let isMatch = false;
  if (ts.isIdentifier(expr) && (expr.text === "readFile" || expr.text === "readFileSync")) {
    isMatch = true;
  } else if (ts.isPropertyAccessExpression(expr)) {
    const prop = expr.name.text;
    if (prop === "readFile" || prop === "readFileSync") {
      const recvText = expr.expression.getText(sf);
      if (/\b(fs|fsp|fsPromises|promises)\b/.test(recvText)) {
        isMatch = true;
      }
    }
  }
  if (!isMatch) return false;
  // Skip /proc/ virtual filesystem reads
  const firstArgText = callExpr.arguments[0]?.getText(sf) ?? "";
  if (/\/proc\//.test(firstArgText)) return false;
  return true;
}

function isSmallPrefixSliceCall(callExpr) {
  if (!ts.isCallExpression(callExpr) || !ts.isPropertyAccessExpression(callExpr.expression))
    return false;
  const method = callExpr.expression.name.text;
  if (method !== "subarray" && method !== "slice") return false;
  if (callExpr.arguments.length < 2) return false;
  const start = evalConstNumber(callExpr.arguments[0]);
  const end = evalConstNumber(callExpr.arguments[1]);
  if (start === null || end === null) return false;
  return start === 0 && end > 0 && end <= MAX_HEADER_SLICE_BYTES;
}

function checkFullReadForHeader(fnBody, fnName, relFile, sf, findings) {
  const reportedReadLines = new Set();

  function walk(n) {
    if (n !== fnBody && ts.isFunctionLike(n)) return;

    // Case 1: Immediately chained: fs.readFileSync(p).subarray(0, N) or (await fs.promises.readFile(p)).slice(0, N)
    if (isSmallPrefixSliceCall(n)) {
      const recv = unwrapAwait(n.expression.expression);
      if (recv && isFsReadFileCall(recv, sf)) {
        const line = getLine(sf, recv);
        if (!reportedReadLines.has(line)) {
          reportedReadLines.add(line);
          findings.push({
            rule: "full-read-for-header",
            severity: "medium",
            score: 82,
            file: relFile,
            line,
            fn: fnName,
            message: `Full file read via \`${recv.expression.getText(sf)}\` immediately sliced to a small prefix; open an FD and read only the header bytes`,
          });
        }
      }
    }

    // Case 2: Assigned to variable: const buf = await fsp.readFile(p);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const callExpr = unwrapAwait(n.initializer);
      if (callExpr && isFsReadFileCall(callExpr, sf)) {
        const varName = n.name.text;
        const refs = collectReferences(fnBody, varName, n.end);
        if (refs.length > 0) {
          let hasHeaderUse = false;
          let hasFullUse = false;

          for (const ref of refs) {
            const p = ref.parent;
            // buf.subarray(0, N) / buf.slice(0, N)
            if (ts.isPropertyAccessExpression(p) && p.expression === ref) {
              if (
                ts.isCallExpression(p.parent) &&
                p.parent.expression === p &&
                isSmallPrefixSliceCall(p.parent)
              ) {
                hasHeaderUse = true;
                continue;
              }
              if (p.name.text === "length" || p.name.text === "byteLength") {
                continue;
              }
              hasFullUse = true;
              break;
            }
            // parseHeader(buf) / detectMagic(buf) / getImageDimensions(buf)
            if (ts.isCallExpression(p) && p.arguments.includes(ref)) {
              const calleeName = ts.isPropertyAccessExpression(p.expression)
                ? p.expression.name.text
                : ts.isIdentifier(p.expression)
                  ? p.expression.text
                  : "";
              if (HEADER_HELPER_RE.test(calleeName)) {
                hasHeaderUse = true;
                continue;
              }
              hasFullUse = true;
              break;
            }
            // Any other usage (returned, passed to non-header fn, etc.)
            hasFullUse = true;
            break;
          }

          if (hasHeaderUse && !hasFullUse) {
            const line = getLine(sf, callExpr);
            if (!reportedReadLines.has(line)) {
              reportedReadLines.add(line);
              findings.push({
                rule: "full-read-for-header",
                severity: "medium",
                score: 82,
                file: relFile,
                line,
                fn: fnName,
                message: `Full file read into \`${varName}\` via \`${callExpr.expression.getText(sf)}\` is only used for header/prefix inspection; open an FD and read just the header bytes`,
              });
            }
          }
        }
      }
    }

    ts.forEachChild(n, walk);
  }

  walk(fnBody);
}

export function analyzeStreamLifecycle(options = {}) {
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
    if (!/(\.get\s*\(|\.getObject\s*\(|\bfetch\s*\(|readFileSync?\s*\()/.test(text)) continue;

    const sf = getCachedSourceFile(file, text, getScriptKind(file));
    const relFile = path.relative(rootDir, file);

    function visitFn(fnNode) {
      if (!fnNode.body) return;
      const fnName = getFnName(fnNode, sf);

      function walkDecls(n) {
        if (n !== fnNode.body && ts.isFunctionLike(n)) return;
        if (ts.isVariableDeclaration(n)) {
          checkR2GetForMetadata(n, fnNode.body, fnName, relFile, sf, findings);
          checkFetchLifecycle(n, fnNode.body, fnName, relFile, sf, findings);
        }
        ts.forEachChild(n, walkDecls);
      }

      walkDecls(fnNode.body);
      checkFullReadForHeader(fnNode.body, fnName, relFile, sf, findings);
    }

    function walkTop(node) {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node)
      ) {
        visitFn(node);
      }
      ts.forEachChild(node, walkTop);
    }

    walkTop(sf);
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
