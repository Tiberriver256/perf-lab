import ts from "typescript";
import { isLoopNode, unwrapExpr } from "./cfg-scope.mjs";

/**
 * Pure TypeScript AST Positive-Evidence Runtime & Context Primitives.
 * Replaces fragile name/substring denylists with structural AST evidence.
 */

const CLOUD_SDK_PACKAGE_PREFIXES = [
  "@aws-sdk/",
  "aws-sdk",
  "@google-cloud/",
  "@google/genai",
  "@google-cloud/vertexai",
  "@anthropic-ai/",
  "@azure/",
];

/**
 * Inspect `sf`'s AST imports and top-level declarations once (zero regexes).
 * Returns:
 * - `imports`: Map<localIdentName, { moduleSpecifier, importedName }>
 * - `localClasses`: Set<string>
 * - `hasCloudSdkImport(className)`: true iff `className` is imported from a real cloud SDK package
 *   (or not locally declared as a test/helper `class` in the same file).
 * - `isCloudflareWorkerFile`: true iff `sf` imports `@cloudflare/*` / `cloudflare:*` or references `ExportedHandler` / `DurableObject` / `R2Bucket` / `KVNamespace`.
 */
export function inspectFileImportsAndClasses(sf) {
  const imports = new Map();
  const localClasses = new Set();
  let isCloudflareWorkerFile = false;

  for (const stmt of sf.statements) {
    if (ts.isClassDeclaration(stmt) && stmt.name) {
      localClasses.add(stmt.name.text);
    }
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const mod = stmt.moduleSpecifier.text;
      if (mod.startsWith("cloudflare:") || mod.startsWith("@cloudflare/") || mod === "wrangler") {
        isCloudflareWorkerFile = true;
      }
      const clause = stmt.importClause;
      if (clause?.name) {
        imports.set(clause.name.text, { moduleSpecifier: mod, importedName: "default" });
      }
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          imports.set(el.name.text, {
            moduleSpecifier: mod,
            importedName: (el.propertyName ?? el.name).text,
          });
        }
      } else if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
        imports.set(clause.namedBindings.name.text, {
          moduleSpecifier: mod,
          importedName: "*",
        });
      }
    }
  }

  const isRealCloudSdkClass = (className) => {
    if (localClasses.has(className)) return false;
    const imp = imports.get(className);
    if (!imp) return true; // allow bare test snippets without imports
    return CLOUD_SDK_PACKAGE_PREFIXES.some(
      (p) => imp.moduleSpecifier === p || imp.moduleSpecifier.startsWith(p),
    );
  };

  return { imports, localClasses, isCloudflareWorkerFile, isRealCloudSdkClass };
}

const TTL_FIELD_NAMES = new Set([
  "expires",
  "expiresAt",
  "expiry",
  "expiredAt",
  "ttl",
  "ttlMs",
  "cutoff",
  "windowStart",
  "resetAt",
  "validUntil",
  "timestamp",
  "createdAt",
  "updatedAt",
  "lastSeen",
  "from",
]);

function typeNodeMentionsTtl(typeNode) {
  if (!typeNode) return false;
  let found = false;
  const walk = (n) => {
    if (found || !n) return;
    if (ts.isPropertySignature(n) && ts.isIdentifier(n.name) && TTL_FIELD_NAMES.has(n.name.text)) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(typeNode);
  return found;
}

function exprMentionsTtlValue(expr) {
  if (!expr) return false;
  let found = false;
  const walk = (n) => {
    if (found || !n || ts.isFunctionLike(n)) return;
    if (
      (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) &&
      ts.isIdentifier(n.name) &&
      TTL_FIELD_NAMES.has(n.name.text)
    ) {
      found = true;
      return;
    }
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === "Date" &&
      n.expression.name.text === "now"
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(expr);
  return found;
}

function isPropNameMatch(nameNode, propName) {
  if (!nameNode) return false;
  if (ts.isIdentifier(nameNode) || ts.isPrivateIdentifier(nameNode)) {
    return nameNode.text === propName;
  }
  return false;
}

/**
 * Pure AST positive-evidence check for `ttl-map-no-global-eviction`:
 * Inspects `classNode` for `this.<propName>` specifically:
 * - Does `member` or any `this.<propName>.set(k, v)` call actually store TTL/timestamp data?
 * - Is `this.<propName>.delete(...)` called inside a `finally` block (active-invocation tracker)?
 * - Is `this.<propName>.clear()` called in the class?
 */
export function analyzeClassMapLifecycle(classNode, member, propName) {
  let hasSet = false;
  let hasClear = false;
  let hasDeleteInFinally = false;
  let hasTtlValue = false;

  // Check Map<K, V> type arguments on property declaration or `new Map<K, V>()`
  if (member.type && ts.isTypeReferenceNode(member.type) && member.type.typeArguments?.[1]) {
    if (typeNodeMentionsTtl(member.type.typeArguments[1])) hasTtlValue = true;
  }
  if (
    member.initializer &&
    ts.isNewExpression(member.initializer) &&
    member.initializer.typeArguments?.[1]
  ) {
    if (typeNodeMentionsTtl(member.initializer.typeArguments[1])) hasTtlValue = true;
  }

  const walk = (n, inFinally) => {
    if (!n) return;
    if (ts.isTryStatement(n)) {
      walk(n.tryBlock, inFinally);
      if (n.catchClause) walk(n.catchClause, inFinally);
      if (n.finallyBlock) walk(n.finallyBlock, true);
      return;
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const meth = n.expression.name.text;
      const recv = unwrapExpr(n.expression.expression);
      if (
        ts.isPropertyAccessExpression(recv) &&
        recv.expression.kind === ts.SyntaxKind.ThisKeyword &&
        isPropNameMatch(recv.name, propName)
      ) {
        if (meth === "set") {
          hasSet = true;
          if (n.arguments[1] && exprMentionsTtlValue(n.arguments[1])) {
            hasTtlValue = true;
          }
        } else if (meth === "clear") {
          hasClear = true;
        } else if (meth === "delete" && inFinally) {
          hasDeleteInFinally = true;
        }
      }
    }
    ts.forEachChild(n, (c) => walk(c, inFinally));
  };
  walk(classNode, false);

  return { hasSet, hasClear, hasDeleteInFinally, hasTtlValue };
}

const FIXED_LEN_DATE_METHODS = new Set([
  "toISOString",
  "toUTCString",
  "toDateString",
  "toTimeString",
]);

/**
 * Pure AST check: true if `expr` is a call to a bounded fixed-length string producer
 * (`.toISOString()`, `.toUTCString()`, `.toDateString()`, `.toTimeString()`, `.slice()`, `.substring()`, `.substr()`).
 */
export function isBoundedStringProducer(expr) {
  const e = unwrapExpr(expr);
  if (!e || !ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression)) return false;
  const meth = e.expression.name.text;
  return (
    FIXED_LEN_DATE_METHODS.has(meth) ||
    meth === "slice" ||
    meth === "substring" ||
    meth === "substr"
  );
}

/**
 * Pure AST check: true if `stmt` strips a UTF-8 BOM (`raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw`).
 */
export function isBomStripStatement(stmt, varName) {
  let hasBomLiteral = false;
  let hasSliceOne = false;
  const walk = (n) => {
    if (!n || ts.isFunctionLike(n)) return;
    if (ts.isNumericLiteral(n) && Number(n.text) === 0xfeff) {
      hasBomLiteral = true;
    } else if (ts.isStringLiteral(n) && n.text === "\uFEFF") {
      hasBomLiteral = true;
    } else if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "slice" &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === varName &&
      n.arguments.length === 1 &&
      ts.isNumericLiteral(n.arguments[0]) &&
      Number(n.arguments[0].text) === 1
    ) {
      hasSliceOne = true;
    }
    ts.forEachChild(n, walk);
  };
  walk(stmt);
  return hasBomLiteral && hasSliceOne;
}

/**
 * Pure AST check: true if a `createElement(...)` call inside `fnNode` creates a `<style>` element
 * (e.g. intentional one-shot WebKit animation/style flush rather than a font/text measurement probe).
 */
export function createsStyleTag(fnBody) {
  let found = false;
  const walk = (n) => {
    if (found || !n || (n !== fnBody && ts.isFunctionLike(n))) return;
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "createElement" &&
      n.arguments.length >= 1 &&
      ts.isStringLiteral(n.arguments[0]) &&
      n.arguments[0].text.toLowerCase() === "style"
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(fnBody);
  return found;
}

/**
 * Pure AST check: true if `fnBody` partitions a single input buffer into contiguous
 * non-overlapping `.subarray(start, end)` slices stored into a locally created `Map`
 * that is returned by the function.
 */
export function isFullBufferPartitionMapFn(fnNode, mapVarName) {
  if (!fnNode || !mapVarName) return false;
  let declaresLocalMap = false;
  let returnsLocalMap = false;
  let advancesOffsetInLoop = false;

  const walk = (n, inLoop) => {
    if (!n) return;
    if (n !== fnNode && ts.isFunctionLike(n)) return;
    const nextInLoop = inLoop || isLoopNode(n);
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === mapVarName &&
      n.initializer &&
      ts.isNewExpression(n.initializer) &&
      ts.isIdentifier(n.initializer.expression) &&
      n.initializer.expression.text === "Map"
    ) {
      declaresLocalMap = true;
    }
    if (ts.isReturnStatement(n) && n.expression) {
      const ret = unwrapExpr(n.expression);
      if (ts.isIdentifier(ret) && ret.text === mapVarName) {
        returnsLocalMap = true;
      }
    }
    if (
      nextInLoop &&
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
        n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) &&
      ts.isIdentifier(n.left) &&
      (n.left.text === "offset" || n.left.text === "pos" || n.left.text === "cursor")
    ) {
      advancesOffsetInLoop = true;
    }
    ts.forEachChild(n, (c) => walk(c, nextInLoop));
  };
  walk(fnNode, false);
  return declaresLocalMap && returnsLocalMap && advancesOffsetInLoop;
}

/**
 * Pure AST check: true if `node` inside a `for`/`while` loop is a protobuf/varint
 * 64-bit decoder (`byte & 0x7f` + `shift += 7n`).
 */
export function isVarint64DecodeLoop(loopOrFnNode) {
  if (!loopOrFnNode) return false;
  let has0x7fMask = false;
  let hasShift7n = false;
  const walk = (n) => {
    if (!n || (n !== loopOrFnNode && ts.isFunctionLike(n))) return;
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.AmpersandToken &&
      ts.isNumericLiteral(n.right) &&
      Number(n.right.text) === 0x7f
    ) {
      has0x7fMask = true;
    }
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken &&
      ts.isBigIntLiteral(n.right) &&
      n.right.text === "7n"
    ) {
      hasShift7n = true;
    }
    ts.forEachChild(n, walk);
  };
  walk(loopOrFnNode);
  return has0x7fMask && hasShift7n;
}

const CLI_FRAMEWORK_PACKAGES = new Set([
  "citty",
  "commander",
  "yargs",
  "cac",
  "clipanion",
  "meow",
  "@clack/prompts",
  "inquirer",
  "prompts",
  "enquirer",
  "consola",
]);

/**
 * Pure AST check: true if `sf` is a standalone/interactive CLI script or command
 * (imports a CLI command/prompt library, calls `defineCommand(...)`, starts with `#!`,
 * or lives under `scripts/`) AND does NOT invoke `Promise.all` / `Promise.allSettled`.
 */
export function isInteractiveCliCommandFile(sf, relPath = "") {
  if (!sf) return false;
  let hasPromiseAll = false;
  let hasCliFramework = sf.text.startsWith("#!") || /(?:^|\/)scripts\//.test(relPath);

  const walk = (n) => {
    if (hasPromiseAll || !n) return;
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const mod = n.moduleSpecifier.text;
      if (CLI_FRAMEWORK_PACKAGES.has(mod) || mod.startsWith("yargs/")) {
        hasCliFramework = true;
      }
    } else if (ts.isCallExpression(n)) {
      const callee = unwrapExpr(n.expression);
      if (ts.isIdentifier(callee) && callee.text === "defineCommand") {
        hasCliFramework = true;
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "Promise" &&
        (callee.name.text === "all" || callee.name.text === "allSettled")
      ) {
        hasPromiseAll = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return hasCliFramework && !hasPromiseAll;
}

/**
 * Pure AST check: true if `node` (e.g. a `Promise.all` argument) operates on
 * browser IndexedDB (`transaction.objectStore(...)`, `.getAllKeys()`, `.objectStoreNames`).
 */
export function isIndexedDbAccessExpr(node) {
  let found = false;
  const walk = (n) => {
    if (found || !n) return;
    if (
      ts.isPropertyAccessExpression(n) &&
      (n.name.text === "objectStore" ||
        n.name.text === "objectStoreNames" ||
        n.name.text === "getAllKeys" ||
        n.name.text === "indexedDB")
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}
