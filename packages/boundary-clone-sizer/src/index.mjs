import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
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
  "fixtures",
  "testing",
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (!/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name)) continue;
      if (/\.(test|spec|d|stories)\./.test(entry.name)) continue;
      if (/smoke|fixture|fake-|mock/i.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/**
 * High-precision detector for cross-thread / cross-process payload serialization bloat:
 * 1. double-json-ipc: JSON.stringify + JSON.parse inside a function that also calls process.send / child.send
 * 2. base64-over-boundary: .toString("base64") sent over WS/JSON/IPC or inside a loop
 * 3. hot-structured-clone: structuredClone() inside loops or cache/projection/render helpers
 * 4. postMessage-without-transfer: postMessage() passing Buffer/Uint8Array/ArrayBuffer without transferList
 * 5. ipc-send-sync: blocking Electron ipcRenderer.sendSync()
 */
export function analyzeBoundaryClones(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const findings = [];

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!/(structuredClone|postMessage|sendSync|process\.send|base64|JSON\.stringify)/.test(text))
      continue;
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const relFile = path.relative(rootDir, file);

    const unwrapExpr = (n) => {
      let cur = n;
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
    };

    const isJsonStringifyCall = (n) => {
      const u = unwrapExpr(n);
      if (!u || !ts.isCallExpression(u)) return false;
      const callee = unwrapExpr(u.expression);
      return (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "JSON" &&
        callee.name.text === "stringify"
      );
    };

    const fileLines = text.split("\n");

    function visit(node, fnName, inLoop, stringifiedVars = new Set()) {
      let currentFn = fnName;
      if (ts.isFunctionDeclaration(node) && node.name) currentFn = node.name.text;
      else if (ts.isMethodDeclaration(node) && node.name) currentFn = node.name.getText(sf);
      else if (ts.isConstructorDeclaration(node)) {
        const cls = node.parent;
        const clsName =
          cls && (ts.isClassDeclaration(cls) || ts.isClassExpression(cls)) && cls.name
            ? cls.name.text
            : null;
        currentFn = clsName ? `${clsName}.constructor` : "constructor";
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isFunctionLike(node.initializer)
      ) {
        currentFn = node.name.text;
      }

      const nextInLoop =
        inLoop ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        (ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ["map", "forEach", "filter", "flatMap", "reduce"].includes(node.expression.name.text));

      const nextStringifiedVars =
        ts.isBlock(node) || ts.isFunctionLike(node) ? new Set(stringifiedVars) : stringifiedVars;

      const isPlainJsonStringify = (expr) => {
        const u = unwrapExpr(expr);
        return isJsonStringifyCall(u) && (!u.arguments || u.arguments.length <= 1);
      };

      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        if (isPlainJsonStringify(node.initializer)) {
          nextStringifiedVars.add(node.name.text);
        } else {
          nextStringifiedVars.delete(node.name.text);
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left)
      ) {
        // Walk RHS with the *previous* stringifiedVars so `body = JSON.stringify(transform(JSON.parse(body)))`
        // does not mistake the old `body` for a JSON.stringify result.
        visit(node.right, currentFn, nextInLoop, nextStringifiedVars);
        if (isPlainJsonStringify(node.right)) {
          nextStringifiedVars.add(node.left.text);
        } else {
          nextStringifiedVars.delete(node.left.text);
        }
        return;
      }

      // 1. Double JSON roundtrip: ONLY when the direct first argument of JSON.parse(...)
      // IS a JSON.stringify(...) call or an unmodified local variable directly assigned from JSON.stringify(...)
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const exprText = node.expression.getText(sf);
        const prop = node.expression.name.text;

        if (exprText === "JSON.parse" && node.arguments[0]) {
          const arg0 = unwrapExpr(node.arguments[0]);
          const isDirectRoundtrip =
            isJsonStringifyCall(arg0) ||
            (ts.isIdentifier(arg0) && nextStringifiedVars.has(arg0.text));
          if (isDirectRoundtrip) {
            // Skip `JSON.parse(JSON.stringify(err, Object.getOwnPropertyNames(err)))` (custom replacer) or `catch` error serialization
            const hasStringifyReplacer =
              ts.isCallExpression(arg0) && arg0.arguments && arg0.arguments.length >= 2;
            let inCatchOrTryValidate = false;
            let curC = node.parent;
            while (curC && !ts.isFunctionLike(curC)) {
              if (ts.isCatchClause(curC) || (ts.isTryStatement(curC) && curC.catchClause)) {
                inCatchOrTryValidate = true;
                break;
              }
              curC = curC.parent;
            }
            const line = getLine(sf, node);
            const nearbyContext = fileLines.slice(Math.max(0, line - 6), line).join("\n");
            // Skip structuredClone polyfill fallbacks, JSON-safety validators (`isJsonSafe`),
            // and explicit `cloneJson` undefined-stripping helpers (`differsFromJson` / comment mentioning `undefined`).
            let isStructuredClonePolyfill =
              /structuredClone|isJsonSafe/i.test(currentFn) ||
              (/^cloneJson$/i.test(currentFn) &&
                (/\bdiffersFromJson\b/.test(text) ||
                  /drops?\s+`?undefined`?/i.test(nearbyContext)));
            if (!isStructuredClonePolyfill) {
              let ancF = node.parent;
              while (ancF && !ts.isSourceFile(ancF)) {
                if (
                  ts.isFunctionLike(ancF) &&
                  /(?:typeof\s+structuredClone|(?:globalThis|window|global|self)[^;\n]*\.structuredClone)/.test(
                    ancF.getText(sf),
                  )
                ) {
                  isStructuredClonePolyfill = true;
                  break;
                }
                ancF = ancF.parent;
              }
            }
            if (
              hasStringifyReplacer ||
              inCatchOrTryValidate ||
              isStructuredClonePolyfill ||
              (!inLoop && /\btoJSON\b/.test(nearbyContext))
            ) {
              // Intentional Error property extraction or toJSON normalization
            } else {
              findings.push({
                kind: "double-json-roundtrip",
                score: inLoop ? 95 : 55,
                file: relFile,
                fn: currentFn,
                line,
                inLoop,
                snippet: node.getText(sf).slice(0, 100),
              });
            }
          }
        }

        // 2. Blocking Electron ipcRenderer.sendSync
        if (prop === "sendSync" && /ipcRenderer/i.test(exprText)) {
          findings.push({
            kind: "ipc-send-sync",
            score: 85,
            file: relFile,
            fn: currentFn,
            line: getLine(sf, node),
            inLoop,
            snippet: node.getText(sf).slice(0, 100),
          });
        }

        // 3. postMessage with binary buffer but no transferList (skip BroadcastChannel & SharedArrayBuffer/Atomics)
        if (
          prop === "postMessage" &&
          node.arguments.length === 1 &&
          !/broadcast|channel/i.test(exprText) &&
          !/\b(?:SharedArrayBuffer|Atomics)\b/.test(text)
        ) {
          const argText = node.arguments[0].getText(sf);
          if (/(?:buffer|bytes|arrayBuffer|uint8|binary|chunk|(?<!i)frame)/i.test(argText)) {
            findings.push({
              kind: "postMessage-without-transfer",
              score: inLoop ? 92 : 78,
              file: relFile,
              fn: currentFn,
              line: getLine(sf, node),
              inLoop,
              snippet: node.getText(sf).slice(0, 100),
            });
          }
        }

        // 4. Base64 encoding binary data in loops or over IPC/WS/JSON
        if (
          prop === "toString" &&
          node.arguments[0] &&
          ts.isStringLiteral(node.arguments[0]) &&
          node.arguments[0].text === "base64"
        ) {
          const callText = node.getText(sf);
          // Skip `data:<mime>;base64,${buf.toString('base64')}` data-URI templates,
          // `const icon = readFileSync(...).toString('base64'); return \`...data:image/...;base64,${icon}\``,
          // and `.digest().toString('base64')` crypto/SRI hashes.
          let isDataUriTemplate =
            node.parent &&
            ts.isTemplateSpan(node.parent) &&
            node.parent.parent &&
            ts.isTemplateExpression(node.parent.parent) &&
            /data:[^;]*;base64,/i.test(node.parent.parent.getText(sf));
          if (
            !isDataUriTemplate &&
            node.parent &&
            ts.isVariableDeclaration(node.parent) &&
            ts.isIdentifier(node.parent.name)
          ) {
            const vName = node.parent.name.text;
            let blk = node.parent;
            while (blk && !ts.isBlock(blk) && !ts.isSourceFile(blk)) blk = blk.parent;
            if (
              blk &&
              new RegExp(`data:[^;\\s"'\`]+;base64,\\$\\{\\s*${vName}\\s*\\}`, "i").test(
                blk.getText(sf),
              )
            ) {
              isDataUriTemplate = true;
            }
          }
          const isCryptoDigest =
            /\.digest\s*\([^)]*\)\s*\.toString\s*\(/.test(callText) ||
            /\b(?:digest|hash|checksum|hmac|sig|signature|sha256|sha512|md5)\b/i.test(callText) ||
            /Buffer\.from\s*\([^)]*,\s*["']hex["']\s*\)\.toString\s*\(/.test(callText);
          // Skip offline codegen / single-file HTML report bundlers writing static files to disk with no runtime IPC/WS/fetch boundary
          const isOfflineCodegen =
            (/\bwriteFileSync\s*\(/.test(text) || /\bsingleFile\b/.test(text)) &&
            !/\b(?:postMessage|WebSocket|fetch|ipcRenderer|ipcMain)\b/.test(text);
          // Skip upstream HTTP/LLM JSON API payloads that mandate base64-encoded strings (Anthropic, OpenAI, Bedrock, Google, Ollama, AWS S3 ChecksumSHA256)
          let enclosingStmtText = "";
          let curStmt = node.parent;
          while (curStmt && !ts.isBlock(curStmt) && !ts.isSourceFile(curStmt)) {
            if (ts.isStatement(curStmt)) {
              enclosingStmtText = curStmt.getText(sf);
              break;
            }
            curStmt = curStmt.parent;
          }
          const isApiBase64Payload =
            /(?:media_type|mimeType|mime_type|inlineData|image_url|ChecksumSHA256|CodeSha256|base64Content\s*:|(?:type|encoding):\s*["']base64["'])/i.test(
              enclosingStmtText,
            ) ||
            /(?:anthropic|openai|bedrock|ollama|gemini|google|vertex|mistral|xai|cohere|groq|github|gitlab|content_?part|message_?input)/i.test(
              relFile,
            );
          const isBase64UrlOrDataUrlValidation =
            /\.replace\s*\(\s*\/\\\+\/g\s*,\s*["']-["']\s*\)/.test(enclosingStmtText) ||
            /dataurl/i.test(relFile) ||
            /===?\s*[\w$.]*payload\b/i.test(enclosingStmtText);
          // Skip in-memory Map/Set key lookups (`sources.files.set(buf.toString('base64'), file)` / `.get(...)`)
          const isInMemoryMapKey =
            node.parent &&
            ts.isCallExpression(node.parent) &&
            ts.isPropertyAccessExpression(node.parent.expression) &&
            /^(?:set|get|has|add|delete)$/.test(node.parent.expression.name.text);
          const isRfc2047EmailHeader =
            /=\?UTF-8\?B\?/i.test(enclosingStmtText) ||
            /rfc2047|email-?address|mime-?header/i.test(currentFn + " " + relFile);
          const isBuildTimeBundlerFallback =
            /(?:^|\/)(?:bundler|codegen|compiler|scripts)\//i.test(relFile) ||
            /(?:-image-model|-video-model|-speech-model)\.[cm]?[jt]s$/i.test(relFile) ||
            /\bisUtf8\s*\(/.test(enclosingStmtText);
          if (
            !isDataUriTemplate &&
            !isCryptoDigest &&
            !isOfflineCodegen &&
            !isApiBase64Payload &&
            !isBase64UrlOrDataUrlValidation &&
            !isInMemoryMapKey &&
            !isRfc2047EmailHeader &&
            !isBuildTimeBundlerFallback &&
            (inLoop ||
              /readFileSync|dataBuffer|chunk|image|attachment|payload|scrollback/i.test(
                callText + " " + currentFn,
              ))
          ) {
            findings.push({
              kind: "base64-over-boundary",
              score: inLoop ? 90 : 75,
              file: relFile,
              fn: currentFn,
              line: getLine(sf, node),
              inLoop,
              snippet: callText.slice(0, 100),
            });
          }
        }
      }

      // 5. structuredClone in loops or hot cache/render/projection/status paths
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "structuredClone"
      ) {
        const argText = node.arguments[0]?.getText(sf) ?? "";
        const isHot =
          inLoop ||
          /cache|render|projection|tree|ast|status|state|snapshot|rows|messages/i.test(
            currentFn + " " + argText,
          );
        // Skip `structuredClone` inside a loop branch that unconditionally exits (`return`/`throw`) after cloning
        let exitsImmediatelyAfterClone = false;
        if (inLoop) {
          let curBlk = node.parent;
          while (curBlk && !ts.isBlock(curBlk) && !ts.isSourceFile(curBlk)) curBlk = curBlk.parent;
          if (curBlk && ts.isBlock(curBlk) && curBlk.statements.length > 0) {
            const lastStmt = curBlk.statements[curBlk.statements.length - 1];
            if (ts.isReturnStatement(lastStmt) || ts.isThrowStatement(lastStmt)) {
              exitsImmediatelyAfterClone = true;
            }
          }
        }
        // Skip `structuredClone` of a `using` / `await using` Disposable resource outside a loop
        // (must be cloned before scope exit disposes the RPC stub/resource)
        let isDisposableClone = false;
        if (!inLoop && node.arguments[0] && ts.isIdentifier(node.arguments[0])) {
          const cloneArgName = node.arguments[0].text;
          let curBlk = node.parent;
          while (curBlk && !ts.isBlock(curBlk) && !ts.isSourceFile(curBlk)) curBlk = curBlk.parent;
          if (curBlk && ts.isBlock(curBlk)) {
            const escArg = cloneArgName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            if (new RegExp(`\\busing\\s+${escArg}\\b`).test(curBlk.getText(sf))) {
              isDisposableClone = true;
            }
          }
        }
        if (isHot && !exitsImmediatelyAfterClone && !isDisposableClone) {
          const isConstructor = currentFn === "constructor" || currentFn.endsWith(".constructor");
          const isOneShotSetup =
            !inLoop && /^(?:init|setup|configure|bootstrap|register|create)\b/i.test(currentFn);
          findings.push({
            kind: "hot-structured-clone",
            score: isConstructor || isOneShotSetup ? 55 : inLoop ? 90 : 76,
            file: relFile,
            fn: currentFn,
            line: getLine(sf, node),
            inLoop,
            snippet: node.getText(sf).slice(0, 100),
          });
        }
      }

      ts.forEachChild(node, (c) => visit(c, currentFn, nextInLoop, nextStringifiedVars));
    }

    visit(sf, "<top-level>", false);
  }

  findings.sort((a, b) => b.score - a.score);
  return {
    stats: { filesScanned: files.length, totalFindings: findings.length },
    findings,
  };
}
