import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  collectBindingNames,
  collectLoopVariantVars,
} from "../../loop-hoist-analyzer/src/loop-vars.mjs";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "coverage",
  ".turbo",
  ".cache",
  "out",
  "target",
  "vendor",
  "third_party",
  "compiled",
]);

const CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i;
const MINIFIED_FILE_RE = /\.min\.[cm]?js$/i;
const CSS_EXT_RE = /\.css$/i;
const TEST_FILE_RE =
  /(?:\.(?:test|spec|e2e|stories)(?:\.[^./]+)*\.[cm]?[jt]sx?$|(?:^|\/)(?:__tests__|tests?|testing|fixtures|__fixtures__|e2e|\.ladle)\/)/i;

const INTL_CTORS = new Set([
  "Collator",
  "DateTimeFormat",
  "NumberFormat",
  "RelativeTimeFormat",
  "ListFormat",
  "PluralRules",
  "Segmenter",
]);

const LOCALE_METHODS = new Set([
  "localeCompare",
  "toLocaleString",
  "toLocaleDateString",
  "toLocaleTimeString",
]);

const LOOP_HOFS = new Set([
  "map",
  "forEach",
  "filter",
  "flatMap",
  "reduce",
  "reduceRight",
  "some",
  "every",
  "find",
  "findIndex",
  "sort",
  "toSorted",
]);

function scriptKindForFile(filePath) {
  if (/\.tsx$/i.test(filePath)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(filePath)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(filePath)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function walkFiles(rootDir, { include = null, includeTests = false } = {}) {
  const absRoot = path.resolve(rootDir);
  const startDirs =
    Array.isArray(include) && include.length > 0 && !(include.length === 1 && include[0] === ".")
      ? include.map((d) => path.resolve(absRoot, d)).filter((d) => fs.existsSync(d))
      : [absRoot];

  const codeFiles = [];
  const cssFiles = [];

  function visitDir(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) visitDir(path.join(dir, ent.name));
      } else if (ent.isFile()) {
        const abs = path.join(dir, ent.name);
        const rel = path.relative(absRoot, abs).replaceAll("\\", "/");
        if (!includeTests && TEST_FILE_RE.test(rel)) continue;
        if (
          CODE_EXT_RE.test(ent.name) &&
          !ent.name.endsWith(".d.ts") &&
          !MINIFIED_FILE_RE.test(ent.name)
        ) {
          codeFiles.push({ file: abs, relPath: rel });
        } else if (CSS_EXT_RE.test(ent.name)) {
          cssFiles.push({ file: abs, relPath: rel });
        }
      }
    }
  }

  for (const d of startDirs) visitDir(d);
  return { codeFiles, cssFiles };
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function isNewlineSplitCall(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  if (node.expression.name.text !== "split" || node.arguments.length === 0) return false;
  const arg0 = node.arguments[0];
  if (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) {
    return arg0.text === "\n" || arg0.text === "\r\n";
  }
  if (ts.isRegularExpressionLiteral(arg0)) {
    return /^\/\\r\?\\n\/|^\/\\n\//.test(arg0.text);
  }
  return false;
}

function isLoopStatement(node) {
  return (
    ts.isForStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node)
  );
}

function isLoopHofCall(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    LOOP_HOFS.has(node.expression.name.text) &&
    node.arguments.length >= 1 &&
    (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
  );
}

function isSortCall(node) {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    (node.expression.name.text === "sort" || node.expression.name.text === "toSorted")
  );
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

const SIZE_BOUNDED_ARRAY_METHODS = new Set([
  "map",
  "filter",
  "slice",
  "reverse",
  "toReversed",
  "sort",
  "toSorted",
]);

function isBoundedSmallArrayExpr(expr, smallConstArrays = null, maxLen = 16, depth = 0) {
  if (!expr || depth > 8) return false;
  const u = unwrapExpr(expr);
  if (ts.isArrayLiteralExpression(u)) {
    if (u.elements.length > maxLen) return false;
    for (const el of u.elements) {
      if (
        ts.isSpreadElement(el) &&
        !isBoundedSmallArrayExpr(el.expression, smallConstArrays, maxLen, depth + 1)
      ) {
        return false;
      }
    }
    return true;
  }
  if (ts.isIdentifier(u) && smallConstArrays?.has(u.text)) {
    return true;
  }
  if (ts.isConditionalExpression(u)) {
    return (
      isBoundedSmallArrayExpr(u.whenTrue, smallConstArrays, maxLen, depth + 1) &&
      isBoundedSmallArrayExpr(u.whenFalse, smallConstArrays, maxLen, depth + 1)
    );
  }
  if (
    ts.isBinaryExpression(u) &&
    (u.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
      u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  ) {
    return (
      isBoundedSmallArrayExpr(u.left, smallConstArrays, maxLen, depth + 1) &&
      isBoundedSmallArrayExpr(u.right, smallConstArrays, maxLen, depth + 1)
    );
  }
  if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression)) {
    const meth = u.expression.name.text;
    if (
      meth === "slice" &&
      u.arguments.length >= 2 &&
      ts.isNumericLiteral(unwrapExpr(u.arguments[1])) &&
      Number(unwrapExpr(u.arguments[1]).text) <= 1000
    ) {
      return true;
    }
    if (SIZE_BOUNDED_ARRAY_METHODS.has(meth)) {
      return isBoundedSmallArrayExpr(u.expression.expression, smallConstArrays, maxLen, depth + 1);
    }
  }
  return false;
}

function collectSmallConstArrays(sf, maxLen = 16) {
  const out = new Set();
  function walk(n) {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const list = n.parent;
      if (
        ts.isVariableDeclarationList(list) &&
        (list.flags & ts.NodeFlags.Const) !== 0 &&
        isBoundedSmallArrayExpr(n.initializer, out, maxLen)
      ) {
        out.add(n.name.text);
      }
    }
    ts.forEachChild(n, walk);
  }
  walk(sf);
  return out;
}

function isNewAbortController(expr) {
  const u = unwrapExpr(expr);
  return (
    Boolean(u) &&
    ts.isNewExpression(u) &&
    ts.isIdentifier(u.expression) &&
    u.expression.text === "AbortController"
  );
}

/**
 * Returns true when `signal.addEventListener("abort", ...)` attaches to an
 * AbortSignal whose AbortController was instantiated locally in the same function.
 */
function isOwnAbortSignal(addCallNode) {
  if (!ts.isPropertyAccessExpression(addCallNode.expression)) return false;
  const recv = unwrapExpr(addCallNode.expression.expression);
  if (!recv) return false;

  // Inline `new AbortController().signal.addEventListener(...)`
  if (
    ts.isPropertyAccessExpression(recv) &&
    recv.name.text === "signal" &&
    isNewAbortController(recv.expression)
  ) {
    return true;
  }

  let fnScope = addCallNode.parent;
  while (fnScope && !ts.isFunctionLike(fnScope) && !ts.isSourceFile(fnScope)) {
    fnScope = fnScope.parent;
  }
  if (!fnScope || ts.isSourceFile(fnScope)) return false;

  const localControllers = new Set();
  const localSignals = new Set();

  function scanDecls(n) {
    if (!n) return;
    if (n !== fnScope && ts.isFunctionLike(n)) return;
    if (ts.isVariableDeclaration(n) && n.initializer) {
      const init = unwrapExpr(n.initializer);
      if (isNewAbortController(init)) {
        if (ts.isIdentifier(n.name)) {
          localControllers.add(n.name.text);
        } else if (ts.isObjectBindingPattern(n.name)) {
          for (const el of n.name.elements) {
            if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) {
              const propName =
                el.propertyName && ts.isIdentifier(el.propertyName)
                  ? el.propertyName.text
                  : el.name.text;
              if (propName === "signal") localSignals.add(el.name.text);
            }
          }
        }
      } else if (
        ts.isPropertyAccessExpression(init) &&
        init.name.text === "signal" &&
        ts.isIdentifier(unwrapExpr(init.expression)) &&
        localControllers.has(unwrapExpr(init.expression).text)
      ) {
        if (ts.isIdentifier(n.name)) localSignals.add(n.name.text);
      } else if (
        ts.isIdentifier(init) &&
        localControllers.has(init.text) &&
        ts.isObjectBindingPattern(n.name)
      ) {
        for (const el of n.name.elements) {
          if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) {
            const propName =
              el.propertyName && ts.isIdentifier(el.propertyName)
                ? el.propertyName.text
                : el.name.text;
            if (propName === "signal") localSignals.add(el.name.text);
          }
        }
      } else if (
        ts.isCallExpression(init) &&
        ts.isPropertyAccessExpression(init.expression) &&
        ts.isIdentifier(init.expression.expression) &&
        init.expression.expression.text === "AbortSignal" &&
        init.expression.name.text === "timeout" &&
        ts.isIdentifier(n.name)
      ) {
        localSignals.add(n.name.text);
      }
    }
    ts.forEachChild(n, scanDecls);
  }
  scanDecls(fnScope.body ?? fnScope);

  if (ts.isIdentifier(recv) && localSignals.has(recv.text)) return true;
  if (
    ts.isPropertyAccessExpression(recv) &&
    recv.name.text === "signal" &&
    ts.isIdentifier(unwrapExpr(recv.expression)) &&
    localControllers.has(unwrapExpr(recv.expression).text)
  ) {
    return true;
  }
  return false;
}

function hasNonReadAwaitInNode(bodyNode, sf) {
  let found = false;
  function walk(n) {
    if (found || !n || ts.isFunctionLike(n)) return;
    if (ts.isAwaitExpression(n)) {
      const exprText = n.expression.getText(sf);
      if (!/\b(?:readFile|esbuildBuild|build|transform|bundle)\s*\(/.test(exprText)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  }
  walk(bodyNode);
  return found;
}

function hasForOfLoopCarriedState(forOfNode) {
  const loopDeclared = new Set();
  if (ts.isVariableDeclarationList(forOfNode.initializer)) {
    collectBindingNames(forOfNode.initializer, loopDeclared);
  }
  const assigned = new Set();
  const reads = new Set();
  function walk(n) {
    if (!n || ts.isFunctionLike(n)) return;
    if (ts.isVariableDeclaration(n)) {
      collectBindingNames(n.name, loopDeclared);
      if (n.initializer) walk(n.initializer);
      return;
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (ts.isIdentifier(n.left)) assigned.add(n.left.text);
      else walk(n.left);
      walk(n.right);
      return;
    }
    if (ts.isIdentifier(n)) {
      const p = n.parent;
      if (p && ts.isPropertyAccessExpression(p) && p.name === n) return;
      if (p && ts.isPropertyAssignment(p) && p.name === n) return;
      reads.add(n.text);
      return;
    }
    ts.forEachChild(n, walk);
  }
  walk(forOfNode.statement);
  for (const name of assigned) {
    if (!loopDeclared.has(name) && reads.has(name)) return true;
  }
  return false;
}

function analyzeCodeFile(sourceText, filePath, relPath) {
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.ES2022,
    true,
    scriptKindForFile(filePath),
  );
  const findings = [];
  const smallConstArrays = collectSmallConstArrays(sf);
  const push = (rule, severity, node, message, fix) => {
    findings.push({
      rule,
      severity,
      score: severity === "high" ? 75 : 50,
      file: relPath,
      line: lineOf(sf, node),
      message,
      fix,
    });
  };

  // Track AbortSignal addEventListener / removeEventListener across the file
  const abortAdds = [];
  let hasAbortRemove = false;

  function visit(node, ctx) {
    if (!node) return;

    // -----------------------------------------------------------------------
    // Rule 1: bounded-string-split (BB #9871, #9853, #9830, #9854)
    // Flags `.split("\n")[0]`, `.split("\n").at(-1)`, `.split("\n").find(...)`,
    // `.split("\n").slice(-k)`, or `Math.min(s.split("\n").length, MAX)`.
    // -----------------------------------------------------------------------
    if (ts.isElementAccessExpression(node) && isNewlineSplitCall(node.expression)) {
      const idx = node.argumentExpression;
      if (ts.isNumericLiteral(idx) && Number(idx.text) === 0) {
        push(
          "bounded-string-split",
          "medium",
          node,
          'Full-string `.split("\\n")[0]` allocates an array of every line just to read the first line.',
          'Use `const nl = s.indexOf("\\n"); const first = nl === -1 ? s : s.slice(0, nl);`.',
        );
      }
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const meth = node.expression.name.text;
      const recv = node.expression.expression;
      if (isNewlineSplitCall(recv)) {
        if (meth === "at" || meth === "find" || meth === "pop" || meth === "shift") {
          push(
            "bounded-string-split",
            "medium",
            node,
            `Full-string \`.split("\\n").${meth}(...)\` allocates an array of every line just to read a single line.`,
            'Scan with `indexOf("\\n")` / `lastIndexOf("\\n")` and `.slice(...)` without splitting the whole string.',
          );
        } else if (meth === "slice" && node.arguments.length === 1) {
          const a0 = node.arguments[0];
          const isNegTail =
            ts.isPrefixUnaryExpression(a0) && a0.operator === ts.SyntaxKind.MinusToken;
          if (isNegTail) {
            push(
              "bounded-string-split",
              "medium",
              node,
              'Full-string `.split("\\n").slice(-k)` splits the entire string just to read the trailing lines.',
              'Walk backwards with `lastIndexOf("\\n")` `k` times and slice once.',
            );
          }
        }
      }
      // Math.min(str.split("\n").length, MAX)
      if (
        meth === "min" &&
        ts.isIdentifier(recv) &&
        recv.text === "Math" &&
        node.arguments.some(
          (a) =>
            ts.isPropertyAccessExpression(a) &&
            a.name.text === "length" &&
            isNewlineSplitCall(a.expression),
        )
      ) {
        push(
          "bounded-string-split",
          "medium",
          node,
          'Full-string `Math.min(str.split("\\n").length, max)` allocates all lines only to cap the count.',
          'Count newlines with an `indexOf("\\n", pos)` loop that stops as soon as `count >= max`.',
        );
      }
    }

    // -----------------------------------------------------------------------
    // Rule 2: stream-buffer-rescan (BB #9866, #9865, #9834, #9864)
    // Flags `buf += chunk` followed in the same block by `buf.indexOf(...)` (1-arg,
    // starting from 0) or `buf.split("\n")` without a `!chunk.includes("\n")` fast path.
    // -----------------------------------------------------------------------
    if (ts.isBlock(node)) {
      const stmts = node.statements;
      let appendedBuf = null;
      let appendedChunk = null;
      let appendStmt = null;
      let appendIdx = -1;
      let hasChunkNewlineGuard = false;

      for (let idx = 0; idx < stmts.length; idx++) {
        const stmt = stmts[idx];
        const text = stmt.getText(sf);
        if (
          ts.isExpressionStatement(stmt) &&
          ts.isBinaryExpression(stmt.expression) &&
          stmt.expression.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken
        ) {
          const lhs = stmt.expression.left.getText(sf);
          const rhs = stmt.expression.right.getText(sf);
          if (
            /(?:buf|buffer|pending|partial|remainder|lineBuf|chunkBuf|acc|aggregate)/i.test(lhs)
          ) {
            appendedBuf = lhs;
            appendedChunk = rhs;
            appendStmt = stmt;
            appendIdx = idx;
          }
        }
        if (appendedChunk && text.includes(".includes(") && text.includes("\\n")) {
          hasChunkNewlineGuard = true;
        }
      }
      if (appendedBuf && appendIdx >= 0 && !hasChunkNewlineGuard) {
        const trailingText = stmts
          .slice(appendIdx + 1)
          .map((s) => s.getText(sf))
          .join("\n");
        const escapedBuf = appendedBuf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const singleArgIndexOf = new RegExp(
          `${escapedBuf}\\.indexOf\\(\\s*["'\`]\\\\n(?:\\\\n)?["'\`]\\s*\\)`,
        );
        const fullSplit = new RegExp(`${escapedBuf}\\.split\\(\\s*["'\`](?:\\\\r)?\\\\n["'\`]`);
        if (singleArgIndexOf.test(trailingText) || fullSplit.test(trailingText)) {
          push(
            "stream-buffer-rescan",
            "high",
            appendStmt,
            `Streaming buffer \`${appendedBuf} += ${appendedChunk}\` rescans from index 0 on every chunk (O(N^2) on large partial lines/SSE events).`,
            `Guard with \`if (!${appendedChunk}.includes("\\n")) return;\` or pass a tracked \`searchFrom\` offset to \`${appendedBuf}.indexOf(..., searchFrom)\`.`,
          );
        }
      }

      // ---------------------------------------------------------------------
      // Rule 9: cumulative-byte-length-in-loop (Pi df24abf2cd)
      // Flags `acc += chunk` inside a loop followed by `byteLength(acc)` /
      // `Buffer.byteLength(acc)` / `utf8ByteLength(acc)` / `encode(acc).length`
      // on the accumulated string (O(N^2) at large maxBytes).
      // ---------------------------------------------------------------------
      if (ctx.inLoop) {
        for (let idx = 0; idx < stmts.length; idx++) {
          const stmt = stmts[idx];
          if (
            ts.isExpressionStatement(stmt) &&
            ts.isBinaryExpression(stmt.expression) &&
            stmt.expression.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken &&
            ts.isIdentifier(stmt.expression.left)
          ) {
            const accName = stmt.expression.left.text;
            const chunkText = stmt.expression.right.getText(sf);
            const afterText = stmts
              .slice(idx + 1)
              .map((s) => s.getText(sf))
              .join("\n");
            const escapedAcc = accName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const fullByteLenRe = new RegExp(
              `(?:Buffer\\.byteLength|utf8ByteLength|byteLength)\\(\\s*${escapedAcc}\\b|\\.encode\\(\\s*${escapedAcc}\\s*\\)\\.(?:byteLength|length)\\b`,
            );
            if (fullByteLenRe.test(afterText)) {
              push(
                "cumulative-byte-length-in-loop",
                "high",
                stmt,
                `Computing UTF-8 byte length of accumulated string \`${accName}\` on every loop chunk is O(N^2) at large limits.`,
                `Track \`size += byteLength(${chunkText})\` incrementally per chunk instead of re-measuring \`${accName}\`.`,
              );
            }
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 3: intl-hot-alloc (BB #9833, #9835, #9851)
    // Flags `localeCompare(..., opts)` in `.sort()` / loops and `new Intl.*` or
    // `toLocale*String(..., opts)` inside loops / `.map()` / `.sort()`.
    // -----------------------------------------------------------------------
    if (ctx.inLoop || ctx.inSort) {
      if (ts.isNewExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const recv = node.expression.expression;
        const ctor = node.expression.name.text;
        if (ts.isIdentifier(recv) && recv.text === "Intl" && INTL_CTORS.has(ctor)) {
          push(
            "intl-hot-alloc",
            "high",
            node,
            `\`new Intl.${ctor}(...)\` allocated inside ${ctx.inSort ? "a sort comparator" : "a loop"} (rebuilds ICU formatter on every iteration).`,
            `Hoist \`new Intl.${ctor}(...)\` to a module-level constant or once before the loop.`,
          );
        }
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const meth = node.expression.name.text;
        if (LOCALE_METHODS.has(meth)) {
          // 1-arg `a.localeCompare(b)` hits V8's fast ASCII path (faster than Intl.Collator);
          // only flag `localeCompare` when a locale or options argument is explicitly passed.
          const hasLocaleOrOptions = node.arguments.length >= 2;
          if (hasLocaleOrOptions) {
            push(
              "intl-hot-alloc",
              ctx.inSort ? "high" : "medium",
              node,
              `\`${meth}(...)\` called inside ${ctx.inSort ? "a sort comparator (O(N log N) ICU lookups)" : "a loop"} with locale/options.`,
              meth === "localeCompare"
                ? "Hoist a reusable `new Intl.Collator(...)` and call `collator.compare(a, b)`."
                : "Hoist a reusable `new Intl.DateTimeFormat(...)` / `new Intl.NumberFormat(...)` outside the loop.",
            );
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 4: spread-push-in-loop (BB #9703)
    // Flags `arr.push(...expr)` inside loops where `expr` is not a bounded small array.
    // -----------------------------------------------------------------------
    if (
      ctx.inLoop &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      (node.expression.name.text === "push" || node.expression.name.text === "unshift")
    ) {
      for (const arg of node.arguments) {
        if (ts.isSpreadElement(arg) && !isBoundedSmallArrayExpr(arg.expression, smallConstArrays)) {
          push(
            "spread-push-in-loop",
            "medium",
            node,
            `\`${node.expression.getText(sf)}(...${arg.expression.getText(sf)})\` inside a loop risks V8 call-stack overflow (>65k items) and copies all elements onto the JS argument stack.`,
            `Append with a \`for (const item of ${arg.expression.getText(sf)}) target.push(item);\` loop instead of argument spreading.`,
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 5: while-shift-trim (BB #9863)
    // Flags `while (arr.length > MAX) arr.shift()` (O(K*N) re-indexing).
    // -----------------------------------------------------------------------
    if (ts.isWhileStatement(node)) {
      const cond = node.expression;
      if (
        ts.isBinaryExpression(cond) &&
        (cond.operatorToken.kind === ts.SyntaxKind.GreaterThanToken ||
          cond.operatorToken.kind === ts.SyntaxKind.GreaterThanEqualsToken) &&
        ts.isPropertyAccessExpression(cond.left) &&
        cond.left.name.text === "length" &&
        !(ts.isNumericLiteral(cond.right) && Number(cond.right.text) === 0)
      ) {
        const arrName = cond.left.expression.getText(sf);
        const bodyText = node.statement.getText(sf);
        if (bodyText.includes(`${arrName}.shift()`)) {
          push(
            "while-shift-trim",
            "high",
            node,
            `\`while (${arrName}.length > ...) ${arrName}.shift()\` shifts the entire array on every excess element (O(K * N)).`,
            `Trim in one operation: \`if (${arrName}.length > max) ${arrName}.splice(0, ${arrName}.length - max);\`.`,
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 6: abort-signal-listener-leak (BB #10164)
    // Collect `signal.addEventListener("abort", ...)` and check for paired removeEventListener.
    // Skip signals owned by a locally instantiated `new AbortController()` in the same function.
    // -----------------------------------------------------------------------
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const meth = node.expression.name.text;
      const arg0 = node.arguments[0];
      if (
        arg0 &&
        (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) &&
        arg0.text === "abort"
      ) {
        if (meth === "addEventListener") {
          if (!isOwnAbortSignal(node)) {
            abortAdds.push(node);
          }
        } else if (meth === "removeEventListener") {
          hasAbortRemove = true;
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 7: ttl-map-full-scan (BB #9711)
    // Flags `for (const [k, v] of map) { if (v.expiresAt <= now) map.delete(k); }`
    // with no `else break` on an insertion-ordered TTL Map.
    // -----------------------------------------------------------------------
    if (ts.isForOfStatement(node)) {
      const bodyText = node.statement.getText(sf);
      if (
        /\.(?:expiresAt|expiredAt|expiry|expireAt)\s*<=?/.test(bodyText) &&
        /\.delete\s*\(/.test(bodyText) &&
        !/\bbreak\b/.test(bodyText)
      ) {
        // Skip caches with non-monotonic expiration order (LRU promotion on read or variable per-entry TTL/JWT exp)
        const fileText = sf.text;
        const isNonMonotonic =
          /\b(?:lru|mru)\b/i.test(fileText) ||
          /options\??\.(?:expiresAt|ttlMs|ttl)\b/.test(fileText) ||
          /Math\.min\([^)]*expiresAt/i.test(fileText) ||
          /\b(?:jwt|token|claims|payload)\??\.exp\b/i.test(fileText);
        if (!isNonMonotonic) {
          push(
            "ttl-map-full-scan",
            "medium",
            node,
            "TTL cache pruning loop scans every entry in the Map without an early `else break` once fresh entries are reached.",
            "For monotonic TTL caches (insertion-ordered Map), add an `else break;` (or track `unorderedUntil` when variable TTLs occur).",
          );
        }
      }

      // ---------------------------------------------------------------------
      // Rule 11: define-property-copy-loop (Pi d0aa218cb1)
      // Flags shallow-copying an object key-by-key via `Object.defineProperty`
      // inside `for (const k of Object.keys(...))` (~25x slower than spread/assign).
      // ---------------------------------------------------------------------
      const exprText = node.expression.getText(sf);
      if (
        /\bObject\.keys\s*\(/.test(exprText) &&
        /\bObject\.defineProperty\s*\(/.test(bodyText) &&
        /\bwritable\s*:\s*true\b/.test(bodyText) &&
        /\benumerable\s*:\s*true\b/.test(bodyText) &&
        /\bconfigurable\s*:\s*true\b/.test(bodyText)
      ) {
        push(
          "define-property-copy-loop",
          "medium",
          node,
          "`Object.defineProperty(...)` per key inside `Object.keys(...)` loop is ~25x slower than `{ ...obj }` or `Object.assign(Object.create(null), obj)`.",
          "Replace the key-by-key `Object.defineProperty` loop with `{ ...value }` (or `Object.assign(Object.create(null), value)` for null-prototype objects).",
        );
      }
    }

    // -----------------------------------------------------------------------
    // Rule 10: ajv-compile-in-function (Pi 993d916e56)
    // Flags `new Ajv(...)` or `ajv.compile(...)` called inside a function/method
    // body instead of hoisting and caching the compiled validator at module scope.
    // -----------------------------------------------------------------------
    if (ctx.inFunction) {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Ajv"
      ) {
        push(
          "ajv-compile-in-function",
          "high",
          node,
          "`new Ajv()` instantiated inside a function/method — recompiling JSON Schema validators runs JS codegen (`new Function`) on every call.",
          "Hoist `const ajv = new Ajv()` and `ajv.compile(schema)` to module scope (or memoize by schema).",
        );
      } else if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "compile" &&
        ts.isIdentifier(node.expression.expression) &&
        /^ajv$/i.test(node.expression.expression.text)
      ) {
        push(
          "ajv-compile-in-function",
          "high",
          node,
          "`ajv.compile(...)` called inside a function/method — triggers dynamic schema codegen on every invocation.",
          "Compile and cache the validator once at module scope via `const validate = ajv.compile(schema)` or `ajv.addSchema` / `ajv.getSchema`.",
        );
      }
    }

    // -----------------------------------------------------------------------
    // Rule 12: array-destructure-assign-in-loop (Pi 5bf34cad29)
    // Flags `[a, b] = [expr1, expr2]` inside a `for`/`while`/`do` loop (allocates
    // a temporary array on every iteration).
    // -----------------------------------------------------------------------
    if (
      ctx.inLoop &&
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isArrayLiteralExpression(node.left) &&
      ts.isArrayLiteralExpression(node.right) &&
      node.left.elements.length >= 2 &&
      node.left.elements.length === node.right.elements.length
    ) {
      // Ignore pure 2-variable swaps `[a, b] = [b, a]` only when it's a literal swap;
      // flag multi-counter updates like `[i, at] = [i + 1, at + 1]`.
      const isSimpleTwoVarSwap =
        node.left.elements.length === 2 &&
        ts.isIdentifier(node.left.elements[0]) &&
        ts.isIdentifier(node.left.elements[1]) &&
        ts.isIdentifier(node.right.elements[0]) &&
        ts.isIdentifier(node.right.elements[1]) &&
        node.left.elements[0].text === node.right.elements[1].text &&
        node.left.elements[1].text === node.right.elements[0].text;
      if (!isSimpleTwoVarSwap) {
        push(
          "array-destructure-assign-in-loop",
          "medium",
          node,
          `Array destructuring assignment \`${node.getText(sf)}\` inside a loop allocates a temporary array on every iteration.`,
          "Assign each variable in separate statements (`i++; at++;`) to avoid per-iteration array allocation.",
        );
      }
    }

    // -----------------------------------------------------------------------
    // Rule 13: unsorted-concurrent-push (Pi 30658531)
    // Flags async functions that run `Promise.all(...)` pushing into a local array
    // and return that array without sorting it — non-deterministic I/O completion
    // order causes endless watcher restarts / React effect churn.
    // -----------------------------------------------------------------------
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)) &&
      node.body &&
      ts.isBlock(node.body) &&
      node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
    ) {
      const fnText = node.body.getText(sf);
      if (/\bPromise\.all\s*\(/.test(fnText)) {
        // Find local arrays declared in this function body (`const arr = []`)
        const localArrays = new Set();
        for (const stmt of node.body.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (
                ts.isIdentifier(decl.name) &&
                decl.initializer &&
                ts.isArrayLiteralExpression(decl.initializer) &&
                decl.initializer.elements.length === 0
              ) {
                localArrays.add(decl.name.text);
              }
            }
          }
        }
        if (localArrays.size > 0) {
          // Check if any `Promise.all(...)` call subtree pushes into a local array
          const pushedInConcurrent = new Set();
          function findPromiseAllPushes(n, inPromiseAll) {
            if (!n) return;
            const nowIn =
              inPromiseAll ||
              (ts.isCallExpression(n) &&
                ts.isPropertyAccessExpression(n.expression) &&
                ts.isIdentifier(n.expression.expression) &&
                n.expression.expression.text === "Promise" &&
                (n.expression.name.text === "all" || n.expression.name.text === "allSettled"));
            if (
              nowIn &&
              ts.isCallExpression(n) &&
              ts.isPropertyAccessExpression(n.expression) &&
              n.expression.name.text === "push" &&
              ts.isIdentifier(n.expression.expression) &&
              localArrays.has(n.expression.expression.text)
            ) {
              pushedInConcurrent.add(n.expression.expression.text);
            }
            ts.forEachChild(n, (c) => findPromiseAllPushes(c, nowIn));
          }
          findPromiseAllPushes(node.body, false);

          for (const arrName of pushedInConcurrent) {
            const escaped = arrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const sortedRe = new RegExp(`\\b${escaped}\\.(?:sort|toSorted)\\s*\\(`);
            const returnedRe = new RegExp(`\\breturn\\b[^;]*\\b${escaped}\\b`);
            if (!sortedRe.test(fnText) && returnedRe.test(fnText)) {
              push(
                "unsorted-concurrent-push",
                "medium",
                node,
                `Local array \`${arrName}\` is populated via \`.push()\` inside \`Promise.all\` and returned without \`.sort()\` — non-deterministic I/O order can trigger watcher/effect restart loops.`,
                `Sort \`${arrName}\` deterministically (e.g. by path or id) after \`Promise.all\` before returning, or map the \`Promise.all\` results in input order.`,
              );
            }
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 14: unmemoized-sort-in-render (Pi 39781cc8a4)
    // Flags `[...items].sort(...)` or `items.slice().sort(...)` directly in a
    // React component render body outside `useMemo(...)`.
    // -----------------------------------------------------------------------
    if (
      ctx.inReactComponent &&
      !ctx.inUseMemo &&
      !ctx.inCallback &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "sort"
    ) {
      const recv = node.expression.expression;
      const isSpreadCopy =
        ts.isArrayLiteralExpression(recv) &&
        recv.elements.length === 1 &&
        ts.isSpreadElement(recv.elements[0]);
      const isSliceCopy =
        ts.isCallExpression(recv) &&
        ts.isPropertyAccessExpression(recv.expression) &&
        recv.expression.name.text === "slice" &&
        recv.arguments.length === 0;
      if (isSpreadCopy || isSliceCopy) {
        push(
          "unmemoized-sort-in-render",
          "medium",
          node,
          `\`${node.getText(sf).slice(0, 60)}\` clones and sorts an array on every React render outside \`useMemo\`.`,
          "Wrap the sort in `useMemo(() => [...items].sort(...), [items])` so unrelated state updates reuse the sorted array.",
        );
      }
    }

    // -----------------------------------------------------------------------
    // Rule 15: array-copy-within-hot-path (Pi 235217b6e7)
    // Flags `.copyWithin(...)` on non-TypedArray arrays (V8 takes the slow
    // generic slot-by-slot path on object arrays; a plain loop is ~7x faster).
    // -----------------------------------------------------------------------
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "copyWithin"
    ) {
      const recvText = node.expression.expression.getText(sf);
      const looksLikeTypedArray =
        /(?:buf|buffer|bytes|u8|u16|u32|i8|i16|i32|f32|f64|uint|int|float|view|typed|ring|data|slab|mem|pcm|audio|pixel|rgba)/i.test(
          recvText,
        );
      if (!looksLikeTypedArray) {
        push(
          "array-copy-within-hot-path",
          "medium",
          node,
          `\`${recvText}.copyWithin(...)\` on JS object arrays runs V8's slow generic path (~7x slower than an explicit index loop).`,
          "Replace `arr.copyWithin(...)` on object arrays with an explicit forward/backward `for` loop.",
        );
      }
    }

    // -----------------------------------------------------------------------
    // Rule 16: drag-move-host-persist (Pi bd5347e9c8)
    // Flags calling `onChange`/`persist`/`save`/`write` directly inside a
    // `pointermove`/`mousemove`/`followDrag` move callback instead of previewing
    // locally and committing once on drag end.
    // -----------------------------------------------------------------------
    if (ts.isCallExpression(node)) {
      const exprText = node.expression.getText(sf);
      let moveCallback = null;
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "addEventListener" &&
        node.arguments.length >= 2 &&
        (ts.isStringLiteral(node.arguments[0]) ||
          ts.isNoSubstitutionTemplateLiteral(node.arguments[0])) &&
        (node.arguments[0].text === "pointermove" || node.arguments[0].text === "mousemove")
      ) {
        moveCallback = node.arguments[1];
      } else if (/(?:^|\.)followDrag$/.test(exprText) && node.arguments.length >= 2) {
        moveCallback = node.arguments[1];
      }
      if (
        moveCallback &&
        (ts.isArrowFunction(moveCallback) || ts.isFunctionExpression(moveCallback))
      ) {
        const cbText = moveCallback.getText(sf);
        if (/\.(?:onChange|persist|saveLayout|saveState|writeFile|putLayout)\s*\(/.test(cbText)) {
          push(
            "drag-move-host-persist",
            "medium",
            moveCallback,
            "Drag move handler calls host `onChange`/persistence directly on every pointermove frame.",
            "Keep live drag preview in local component state and invoke host `onChange`/persistence once on `pointerup` / drag end.",
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 17: unbatched-db-read-in-loop (Pi b4212209f2)
    // Flags `await db/step/tx/stmt.get(...)` or `.findUnique(...)` inside a loop
    // instead of batching keys in a single `IN (...)` / prepared statement.
    // -----------------------------------------------------------------------
    if (
      ctx.inLoop &&
      ts.isAwaitExpression(node) &&
      ts.isCallExpression(node.expression) &&
      ts.isPropertyAccessExpression(node.expression.expression)
    ) {
      const recvText = node.expression.expression.expression.getText(sf);
      const meth = node.expression.expression.name.text;
      const isDbRecv =
        /(?:^|\.)(?:db|tx|step|sqlite|conn|connection|prisma|store|stmt|executor|knex)$/i.test(
          recvText,
        );
      const isPointRead =
        meth === "get" || meth === "findUnique" || meth === "findFirst" || meth === "selectOne";
      if (isDbRecv && isPointRead) {
        push(
          "unbatched-db-read-in-loop",
          "high",
          node,
          `Unbatched point database read \`await ${recvText}.${meth}(...)\` inside a loop (N+1 round-trips/statements).`,
          "Batch keys into chunks (e.g. `WHERE id IN (?, ...)` with a fixed-size prepared statement) outside the inner loop.",
        );
      }
    }

    // -----------------------------------------------------------------------
    // Rule 18: unmemoized-map-index-in-render (Pi 589a0f33db)
    // Flags `new Map(iterable)` or `new Set(iterable)` directly in a React
    // component render body outside `useMemo(...)`.
    // -----------------------------------------------------------------------
    if (
      ctx.inReactComponent &&
      !ctx.inUseMemo &&
      !ctx.inCallback &&
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === "Map" || node.expression.text === "Set") &&
      node.arguments &&
      node.arguments.length >= 1
    ) {
      push(
        "unmemoized-map-index-in-render",
        "medium",
        node,
        `\`new ${node.expression.text}(...)\` rebuilt on every React render outside \`useMemo\` — allocates a fresh index and breaks \`React.memo\` on child rows.`,
        `Wrap \`new ${node.expression.text}(...)\` in \`useMemo(() => new ${node.expression.text}(...), [deps])\`.`,
      );
    }

    // -----------------------------------------------------------------------
    // Rule 19: hot-render-param-serialization (Pi 813db677d6)
    // Flags unconditional `JSON.stringify(...)` in a React component or custom
    // hook (`use*`) render body outside `useMemo`/`useEffect`/event callbacks.
    // -----------------------------------------------------------------------
    if (
      (ctx.inReactComponent || ctx.inReactHook) &&
      !ctx.inUseMemo &&
      !ctx.inCallback &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "JSON" &&
      node.expression.name.text === "stringify"
    ) {
      push(
        "hot-render-param-serialization",
        "medium",
        node,
        "`JSON.stringify(...)` runs unconditionally on every React render/hook call.",
        "Compare flat param fields against a `useRef` cache first (or memoize the serialized key) so unchanged renders skip serialization.",
      );
    }

    // -----------------------------------------------------------------------
    // Rule 20: forward-scan-for-last-match (Pi a8f33fd630, fb693fbc90, 1a97331af1)
    // Flags `for (let i = 0; i < arr.length; i++)` that overwrites `lastX = ...`
    // inside an `if` without `break`/`return` instead of scanning backward.
    // -----------------------------------------------------------------------
    if (ts.isForStatement(node) && node.initializer && node.condition && node.incrementor) {
      const initText = node.initializer.getText(sf);
      const condText = node.condition.getText(sf);
      const incText = node.incrementor.getText(sf);
      const isForwardFromZero =
        /=\s*0\b/.test(initText) &&
        /<\s*[\w$.]+\.length\b/.test(condText) &&
        /\+\+|\+=\s*1\b/.test(incText);
      if (isForwardFromZero) {
        const bodyText = node.statement.getText(sf);
        const hasBreakOrReturn = /\b(?:break|return)\b/.test(bodyText);
        const lastAssignMatch = bodyText.match(
          /\bif\s*\([\s\S]*?\)\s*\{?[\s\S]*?\b(last[A-Z]\w*)\s*=\s*([^;\n]+)/,
        );
        if (!hasBreakOrReturn && lastAssignMatch) {
          const varName = lastAssignMatch[1];
          const rhs = lastAssignMatch[2];
          // Ignore accumulators that reference `varName` on the RHS (e.g. `lastEnd = Math.max(lastEnd, ...)`)
          if (!new RegExp(`\\b${varName}\\b`).test(rhs)) {
            push(
              "forward-scan-for-last-match",
              "medium",
              node,
              `Forward loop scans all elements from 0 to find \`${varName}\` without \`break\`.`,
              `Scan backward (\`for (let i = arr.length - 1; i >= 0; i--)\`) and \`break\` on the first match.`,
            );
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 21: idle-interval-write-tx (Pi swarm #2: telemetry-sqlite/index.ts)
    // Flags `setInterval(...)` callbacks that open a SQLite write transaction
    // (`BEGIN IMMEDIATE`/`BEGIN EXCLUSIVE`) or run `DELETE FROM` without an
    // emptiness guard (`length === 0` / `size === 0`) before writing.
    // -----------------------------------------------------------------------
    if (
      ts.isCallExpression(node) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === "setInterval") ||
        (ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "setInterval")) &&
      node.arguments.length >= 1
    ) {
      const cb = node.arguments[0];
      if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
        const cbText = cb.getText(sf);
        const hasWriteTx = /\bBEGIN\s+(?:IMMEDIATE|EXCLUSIVE)\b|\bDELETE\s+FROM\b/i.test(cbText);
        const hasEmptyGuard =
          /if\s*\([^)]*(?:\.length\s*===?\s*0|\.size\s*===?\s*0|!\s*[\w$.]+\.(?:length|size))\b[^)]*\)\s*(?:\{[^}]*)?\breturn\b/.test(
            cbText,
          );
        if (hasWriteTx && !hasEmptyGuard) {
          push(
            "idle-interval-write-tx",
            "high",
            node,
            "`setInterval` opens a SQLite write transaction or runs `DELETE FROM` on every tick without an early-return emptiness check.",
            "Skip opening a write transaction when pending batches are empty and throttle retention `DELETE`s to a longer interval.",
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 22: loop-slice-from-cursor (Pi swarm #3: stdin-buffer.ts)
    // Flags per-character/byte `while`/`for` parser loops that call
    // `buf.slice(cursor)` (1-arg) or `buf.slice(0, cursor)` on every step (O(N^2)).
    // -----------------------------------------------------------------------
    if (ts.isWhileStatement(node) || ts.isForStatement(node)) {
      const condText = node.condition
        ? node.condition.getText(sf)
        : node.expression
          ? node.expression.getText(sf)
          : "";
      const bodyText = node.statement.getText(sf);
      const incText =
        ts.isForStatement(node) && node.incrementor ? node.incrementor.getText(sf) : "";
      // Match `<cursor> < <buf>.length` or `<cursor> <= <buf>.length`
      const cmp = condText.match(/\b([a-zA-Z_$]\w*)\s*<=?\s*([\w$.]+)\.length\b/);
      if (cmp) {
        const cursor = cmp[1];
        const bufExpr = cmp[2];
        const looksLikeTextBuf =
          /(?:buf|buffer|remaining|input|text|data|chunk|str|line|raw)/i.test(bufExpr);
        const escapedBuf = bufExpr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const escapedCur = cursor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        // Must step cursor incrementally (`pos++`, `++pos`, `pos += 1`), not whole-chunk `read += done.read`
        const stepRe = new RegExp(
          `(?:\\b${escapedCur}\\s*(?:\\+\\+|\\+=\\s*1\\b)|\\+\\+\\s*${escapedCur}\\b)`,
        );
        const isIncrementalStep = stepRe.test(incText) || stepRe.test(bodyText);
        const oneArgSlice = new RegExp(`\\b${escapedBuf}\\.slice\\(\\s*${escapedCur}\\s*\\)`);
        const prefixSlice = new RegExp(
          `\\b${escapedBuf}\\.slice\\(\\s*0\\s*,\\s*${escapedCur}\\s*\\)`,
        );
        // Ignore terminal tail flushes like `if (open === -1) { result += input.slice(pos); break; }` or `return buf.slice(pos)`
        const isOnlyExitFlush = new RegExp(
          `(?:\\breturn\\b[^;\\n]*${escapedBuf}\\.slice\\(\\s*(?:0\\s*,\\s*)?${escapedCur}\\s*\\)|${escapedBuf}\\.slice\\(\\s*${escapedCur}\\s*\\)[^;\\n]*;\\s*\\b(?:break|return)\\b)`,
        );
        if (
          looksLikeTextBuf &&
          isIncrementalStep &&
          (oneArgSlice.test(bodyText) || prefixSlice.test(bodyText)) &&
          !isOnlyExitFlush.test(bodyText)
        ) {
          push(
            "loop-slice-from-cursor",
            "high",
            node,
            `Parser loop calls \`${bufExpr}.slice(...)\` using loop cursor \`${cursor}\` on every iteration (O(N^2) on large inputs/pastes).`,
            "Track cursor offsets directly (`charCodeAt` / `indexOf(delim, pos)`) and slice only when extracting a complete token.",
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 23: pointermove-layout-thrash (Pi swarm #5: pane-splits.tsx / pane-drag.ts)
    // Flags raw `pointermove`/`mousemove` handlers that call `elementFromPoint`
    // or `getBoundingClientRect` without `requestAnimationFrame` coalescing.
    // -----------------------------------------------------------------------
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "addEventListener" &&
      node.arguments.length >= 2 &&
      (ts.isStringLiteral(node.arguments[0]) ||
        ts.isNoSubstitutionTemplateLiteral(node.arguments[0])) &&
      (node.arguments[0].text === "pointermove" || node.arguments[0].text === "mousemove")
    ) {
      const cb = node.arguments[1];
      if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
        const cbText = cb.getText(sf);
        if (
          /\b(?:elementFromPoint|getBoundingClientRect)\s*\(/.test(cbText) &&
          !/\brequestAnimationFrame\b/.test(cbText)
        ) {
          push(
            "pointermove-layout-thrash",
            "high",
            cb,
            "Raw `pointermove`/`mousemove` handler calls layout-forcing `elementFromPoint`/`getBoundingClientRect` on every pixel without `requestAnimationFrame` coalescing.",
            "Coalesce hit-testing/geometry reads to `requestAnimationFrame` (or cache rects on pointerdown/ResizeObserver).",
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 24: serial-independent-awaits (Pi swarm #6: compaction.ts)
    // Flags consecutive `const a = await readOrGen1(); const b = await readOrGen2();`
    // where both are read/fetch/generate calls and the 2nd does not reference `a`.
    // -----------------------------------------------------------------------
    if (ts.isBlock(node) && node.statements.length >= 2) {
      const PURE_READ_CALL_RE =
        /\b(?:readFile|readdir|stat|lstat|fetch|generate\w*|summarize\w*|load\w*|list\w*|find\w*|get\w*|resolve\w*|query\w*|count\w*)\s*\(/;
      const SIDE_EFFECT_RE =
        /\b(?:write|delete|remove|rm|mkdir|unlink|create|insert|update|save|set|put|post|patch|commit|close|open|start|stop|connect|flush|send|emit|exec|run|spawn|kill|lock|unlock|acquire|release|sleep|wait|delay|ensure|init|setup|apply|migrate)\w*\s*\(/i;

      for (let i = 0; i < node.statements.length - 1; i++) {
        const s1 = node.statements[i];
        const s2 = node.statements[i + 1];
        if (!ts.isVariableStatement(s1) || !ts.isVariableStatement(s2)) continue;
        if (
          s1.declarationList.declarations.length !== 1 ||
          s2.declarationList.declarations.length !== 1
        )
          continue;
        const d1 = s1.declarationList.declarations[0];
        const d2 = s2.declarationList.declarations[0];
        if (!d1.initializer || !ts.isAwaitExpression(d1.initializer)) continue;
        if (!d2.initializer || !ts.isAwaitExpression(d2.initializer)) continue;
        if (
          !ts.isCallExpression(d1.initializer.expression) ||
          !ts.isCallExpression(d2.initializer.expression)
        )
          continue;

        const call1Text = d1.initializer.expression.getText(sf);
        const call2Text = d2.initializer.expression.getText(sf);
        if (!PURE_READ_CALL_RE.test(call1Text) || !PURE_READ_CALL_RE.test(call2Text)) continue;
        if (SIDE_EFFECT_RE.test(call1Text) || SIDE_EFFECT_RE.test(call2Text)) continue;

        // Collect all bound identifier names from d1.name
        const boundNames = [];
        function collectBindings(nameNode) {
          if (ts.isIdentifier(nameNode)) boundNames.push(nameNode.text);
          else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
            for (const el of nameNode.elements) {
              if (ts.isBindingElement(el)) collectBindings(el.name);
            }
          }
        }
        collectBindings(d1.name);
        if (boundNames.length === 0) continue;

        const dependsOnFirst = boundNames.some((b) =>
          new RegExp(`\\b${b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(call2Text),
        );
        if (!dependsOnFirst) {
          push(
            "serial-independent-awaits",
            "medium",
            s2,
            "Two independent read/generate `await` calls run sequentially, doubling wall-clock latency.",
            "Run both independent async calls concurrently with `const [a, b] = await Promise.all([...])`.",
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 25: hot-history-stringify (Pi swarm #7: anthropic-messages.ts)
    // Flags `JSON.stringify(messages, replacer)` or `JSON.stringify(messages)`
    // inside a hash/key/prefix/cache/digest function (O(N^2) over session length).
    // -----------------------------------------------------------------------
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "JSON" &&
      node.expression.name.text === "stringify" &&
      node.arguments.length >= 1
    ) {
      const arg0Text = node.arguments[0].getText(sf);
      const isHistoryArg =
        /^(?:messages|history|conversation|turns|transcript|prefixMessages|allMessages)$/i.test(
          arg0Text,
        );
      const hasReplacer =
        node.arguments.length >= 2 &&
        node.arguments[1].kind !== ts.SyntaxKind.NullKeyword &&
        node.arguments[1].kind !== ts.SyntaxKind.UndefinedKeyword;
      const inHashFn = Boolean(
        ctx.fnName && /(?:hash|key|digest|prefix|cache|fingerprint|signature)/i.test(ctx.fnName),
      );
      if (isHistoryArg && (hasReplacer || inHashFn)) {
        push(
          "hot-history-stringify",
          "high",
          node,
          `\`JSON.stringify(${arg0Text}, ...)\` re-serializes the full conversation history (O(N^2) across turns in long/image-heavy sessions).`,
          "Cache per-message normalized digests in a `WeakMap` keyed by message object identity and hash incrementally.",
        );
      }
    }

    // -----------------------------------------------------------------------
    // Rule 26: serial-fs-loop (Pi swarm #14: base-code-changes.ts)
    // Flags `for (... of files)` loops that serially `await` readFile/esbuild/build
    // with no early `break`/`return` and no writes/mutations.
    // -----------------------------------------------------------------------
    if (ts.isForOfStatement(node)) {
      const iterText = node.expression.getText(sf);
      const bodyText = node.statement.getText(sf);
      const isSmallLiteralIter =
        ts.isArrayLiteralExpression(node.expression) && node.expression.elements.length <= 4;
      const hasSerialReadOrBuild =
        /\bawait\s+(?:[\w$.]+\.)?(?:readFile|esbuildBuild|build|transform|bundle)\s*\(/.test(
          bodyText,
        );
      const hasEarlyExit = /\b(?:break|return)\b/.test(bodyText);
      const hasWriteOrMutate =
        /\b(?:writeFile|mkdir|rm|unlink|rename|appendFile|copyFile|chmod)\s*\(/.test(bodyText);
      const hasOtherUnknownAwait = hasNonReadAwaitInNode(node.statement, sf);
      const carriesState = hasForOfLoopCarriedState(node);
      if (
        !isSmallLiteralIter &&
        hasSerialReadOrBuild &&
        !hasEarlyExit &&
        !hasWriteOrMutate &&
        !hasOtherUnknownAwait &&
        !carriesState &&
        !iterText.startsWith("[")
      ) {
        push(
          "serial-fs-loop",
          "medium",
          node,
          "Loop serially awaits `readFile`/build calls one file at a time instead of running with bounded concurrency.",
          "Process independent files with bounded concurrency (e.g. a worker pool of 8 or `Promise.all`).",
        );
      }
    }

    // -----------------------------------------------------------------------
    // Rule 27: async-start-timer-leak (Pi swarm #16: text-session.ts)
    // Flags async functions/methods that directly `await` and then directly call
    // `setInterval(...)` (not in nested closures) without checking a lifecycle
    // closed/disposed/stopped flag in between.
    // -----------------------------------------------------------------------
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)) &&
      node.body &&
      ts.isBlock(node.body) &&
      node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
    ) {
      let lastDirectAwaitPos = -1;
      let directIntervalNode = null;
      function scanOwnScope(n) {
        if (!n) return;
        if (
          n !== node.body &&
          (ts.isFunctionDeclaration(n) ||
            ts.isFunctionExpression(n) ||
            ts.isArrowFunction(n) ||
            ts.isMethodDeclaration(n))
        ) {
          return; // Do not descend into nested functions/closures
        }
        if (ts.isAwaitExpression(n)) {
          if (directIntervalNode === null)
            lastDirectAwaitPos = Math.max(lastDirectAwaitPos, n.getEnd());
        } else if (
          ts.isCallExpression(n) &&
          ((ts.isIdentifier(n.expression) && n.expression.text === "setInterval") ||
            (ts.isPropertyAccessExpression(n.expression) &&
              n.expression.name.text === "setInterval"))
        ) {
          if (directIntervalNode === null) directIntervalNode = n;
        }
        ts.forEachChild(n, scanOwnScope);
      }
      scanOwnScope(node.body);
      if (
        directIntervalNode &&
        lastDirectAwaitPos >= 0 &&
        lastDirectAwaitPos < directIntervalNode.getStart(sf)
      ) {
        const between = sourceText.slice(lastDirectAwaitPos, directIntervalNode.getStart(sf));
        const hasCloseGuard =
          /\b(?:closed|disposed|stopped|aborted|destroyed|cancelled|canceled)\b/i.test(between);
        const fileHasLifecycleFlag = /\b(?:#?closed|#?disposed|#?stopped|#?destroyed)\b/.test(
          sourceText,
        );
        if (!hasCloseGuard && fileHasLifecycleFlag) {
          push(
            "async-start-timer-leak",
            "high",
            directIntervalNode,
            "`setInterval(...)` is started after an `await` without re-checking the closed/disposed flag — early `close()` permanently leaks the timer.",
            "Re-check `if (this.#closed) return;` (and release handles acquired before the await) immediately before calling `setInterval`.",
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 29: jsonl-parse-before-filter (Pi swarm #19: session-manager.ts)
    // Flags JSONL line loops that call `JSON.parse(line)` and immediately
    // `continue` on `parsed.type !== ...` without pre-filtering the raw string.
    // -----------------------------------------------------------------------
    if (ts.isForOfStatement(node) || ts.isForStatement(node) || ts.isWhileStatement(node)) {
      const bodyText = node.statement.getText(sf);
      const parseMatch = bodyText.match(
        /\b(?:const|let)\s+([a-zA-Z_$]\w*)\s*(?::[^=]+)?=\s*JSON\.parse\(\s*([a-zA-Z_$]\w*)\s*\)/,
      );
      if (parseMatch) {
        const parsedVar = parseMatch[1];
        const lineVar = parseMatch[2];
        const parseIdx = parseMatch.index ?? 0;
        const beforeParse = bodyText.slice(0, parseIdx);
        const afterParse = bodyText.slice(parseIdx + parseMatch[0].length);
        const escapedParsed = parsedVar.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const escapedLine = lineVar.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const skipsByType = new RegExp(
          `if\\s*\\([^)]*\\b${escapedParsed}\\.(?:type|kind|role)\\s*!==?[^)]*\\)\\s*(?:\\{[^}]*)?\\bcontinue\\b`,
        ).test(afterParse);
        const hasRawPrefilter = new RegExp(
          `\\b${escapedLine}\\.(?:includes|startsWith|indexOf)\\s*\\(`,
        ).test(beforeParse);
        if (skipsByType && !hasRawPrefilter) {
          push(
            "jsonl-parse-before-filter",
            "medium",
            node,
            `\`JSON.parse(${lineVar})\` parses every JSONL line (including multi-MB entries) before skipping on \`${parsedVar}.type\`/\`kind\`/\`role\`.`,
            `Pre-filter \`${lineVar}\` with a cheap string check (e.g. \`${lineVar}.includes(...)\`) before calling \`JSON.parse\`.`,
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 30: filter-with-invariant-flag (MUI #49884 useAutocomplete.js)
    // Flags `arr.filter((x) => { if (flag && cond(x)) return false; return true; })`,
    // `arr.filter((x) => !flag || cond(x))`, or `arr.filter((x) => (flag ? cond(x) : true))`
    // where `flag` is an outer invariant boolean that causes a wasted full-array
    // scan and allocation when falsy.
    // -----------------------------------------------------------------------
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "filter" &&
      node.arguments.length >= 1 &&
      (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
    ) {
      const cb = node.arguments[0];
      const paramNames = new Set();
      const collectParamIds = (p) => {
        if (!p) return;
        if (ts.isIdentifier(p)) {
          paramNames.add(p.text);
          return;
        }
        ts.forEachChild(p, collectParamIds);
      };
      for (const param of cb.parameters) collectParamIds(param.name);

      const unwrap = (e) => {
        let cur = e;
        while (
          cur &&
          (ts.isParenthesizedExpression(cur) ||
            ts.isAsExpression(cur) ||
            ts.isSatisfiesExpression(cur))
        ) {
          cur = cur.expression;
        }
        return cur;
      };
      let invariantFlag = null;
      if (!ts.isBlock(cb.body)) {
        const expr = unwrap(cb.body);
        if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
          const left = unwrap(expr.left);
          if (
            ts.isPrefixUnaryExpression(left) &&
            left.operator === ts.SyntaxKind.ExclamationToken &&
            ts.isIdentifier(left.operand) &&
            !paramNames.has(left.operand.text)
          ) {
            invariantFlag = left.operand.text;
          }
        } else if (ts.isConditionalExpression(expr)) {
          const cond = unwrap(expr.condition);
          const wf = unwrap(expr.whenFalse);
          if (
            ts.isIdentifier(cond) &&
            !paramNames.has(cond.text) &&
            wf.kind === ts.SyntaxKind.TrueKeyword
          ) {
            invariantFlag = cond.text;
          }
        }
      } else {
        const stmts = cb.body.statements;
        if (
          stmts.length === 2 &&
          ts.isIfStatement(stmts[0]) &&
          !stmts[0].elseStatement &&
          ts.isReturnStatement(stmts[1]) &&
          stmts[1].expression &&
          unwrap(stmts[1].expression).kind === ts.SyntaxKind.TrueKeyword
        ) {
          const cond = unwrap(stmts[0].expression);
          const thenStmt = stmts[0].thenStatement;
          const singleReturn = ts.isReturnStatement(thenStmt)
            ? thenStmt
            : ts.isBlock(thenStmt) &&
                thenStmt.statements.length === 1 &&
                ts.isReturnStatement(thenStmt.statements[0])
              ? thenStmt.statements[0]
              : null;
          if (
            singleReturn?.expression &&
            unwrap(singleReturn.expression).kind === ts.SyntaxKind.FalseKeyword &&
            ts.isBinaryExpression(cond) &&
            cond.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
          ) {
            const lhs = unwrap(cond.left);
            if (ts.isIdentifier(lhs) && !paramNames.has(lhs.text)) {
              invariantFlag = lhs.text;
            }
          }
        }
      }
      if (invariantFlag) {
        push(
          "filter-with-invariant-flag",
          "medium",
          node,
          `\`.filter()\` checks outer invariant flag \`${invariantFlag}\` on every item and still scans/allocates the full array when \`${invariantFlag}\` is falsy.`,
          `Gate the filter outside the loop: \`${invariantFlag} ? items.filter(...) : items\` (or \`items.slice()\` if a copy is required).`,
        );
      }
    }

    // -----------------------------------------------------------------------
    // Rule 31: dom-read-write-in-loop (MUI #43903 Masonry.js layout thrash)
    // Flags loops (for/while/.forEach/.map) whose direct body both reads a
    // synchronous DOM layout property (`getComputedStyle`, `getBoundingClientRect`,
    // `offsetWidth`/`clientHeight`/`scrollHeight`, etc.) and mutates DOM styles/
    // classes/attributes, forcing N consecutive synchronous reflows.
    // -----------------------------------------------------------------------
    const isDomLoop =
      isLoopStatement(node) ||
      (isLoopHofCall(node) &&
        (node.expression.name.text === "forEach" || node.expression.name.text === "map"));
    if (isDomLoop) {
      const loopBody = isLoopStatement(node) ? node.statement : node.arguments[0].body;
      if (loopBody) {
        const LAYOUT_READS = new Set([
          "offsetWidth",
          "offsetHeight",
          "offsetTop",
          "offsetLeft",
          "clientWidth",
          "clientHeight",
          "scrollWidth",
          "scrollHeight",
        ]);
        let layoutRead = null;
        let domWrite = null;
        const scanLoopDom = (n) => {
          if (!n || (layoutRead && domWrite)) return;
          if (
            n !== loopBody &&
            (ts.isFunctionDeclaration(n) ||
              ts.isFunctionExpression(n) ||
              ts.isArrowFunction(n) ||
              ts.isMethodDeclaration(n))
          ) {
            return;
          }
          if (!layoutRead) {
            if (ts.isCallExpression(n)) {
              const callee = ts.isPropertyAccessExpression(n.expression)
                ? n.expression.name.text
                : ts.isIdentifier(n.expression)
                  ? n.expression.text
                  : "";
              if (callee === "getComputedStyle" || callee === "getBoundingClientRect") {
                layoutRead = callee;
              }
            } else if (
              ts.isPropertyAccessExpression(n) &&
              LAYOUT_READS.has(n.name.text) &&
              !(ts.isBinaryExpression(n.parent) && n.parent.left === n) &&
              !ts.isVoidExpression(n.parent)
            ) {
              layoutRead = n.name.text;
            }
          }
          if (!domWrite) {
            if (
              ts.isBinaryExpression(n) &&
              n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              ts.isPropertyAccessExpression(n.left) &&
              ts.isPropertyAccessExpression(n.left.expression) &&
              n.left.expression.name.text === "style" &&
              /^(?:order|display|position|width|height|minWidth|maxWidth|minHeight|maxHeight|top|left|right|bottom|inset|margin|marginTop|marginRight|marginBottom|marginLeft|padding|paddingTop|paddingRight|paddingBottom|paddingLeft|flex|flexBasis|flexGrow|flexShrink|flexDirection|grid|gridTemplate|gridTemplateRows|gridTemplateColumns|gridRow|gridColumn|gap|rowGap|columnGap|fontSize|lineHeight|float|clear|overflow|overflowX|overflowY|transform|cssText)$/.test(
                n.left.name.text,
              )
            ) {
              domWrite = `style.${n.left.name.text}`;
            } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
              const m = n.expression.name.text;
              const r = n.expression.expression;
              if (
                m === "setProperty" &&
                ts.isPropertyAccessExpression(r) &&
                r.name.text === "style"
              ) {
                domWrite = "style.setProperty";
              } else if (
                (m === "add" || m === "remove" || m === "toggle") &&
                ts.isPropertyAccessExpression(r) &&
                r.name.text === "classList"
              ) {
                domWrite = `classList.${m}`;
              }
            }
          }
          ts.forEachChild(n, scanLoopDom);
        };
        scanLoopDom(loopBody);
        if (layoutRead && domWrite) {
          push(
            "dom-read-write-in-loop",
            "high",
            node,
            `Loop interleaves DOM layout read \`${layoutRead}\` with DOM mutation \`${domWrite}\`, forcing a synchronous reflow on every iteration (O(N) forced layouts).`,
            "Split into two passes: read all geometry/computed styles first, then apply all DOM style/class writes in a second pass.",
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 32: spread-in-reduce (O(N^2) accumulator cloning in .reduce())
    // Flags `.reduce((acc, x) => ({ ...acc, ... }), {})` or
    // `.reduce((acc, x) => [...acc, ...], [])` where the freshly initialized
    // accumulator is spread into a new object/array on every iteration.
    // -----------------------------------------------------------------------
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      (node.expression.name.text === "reduce" || node.expression.name.text === "reduceRight") &&
      node.arguments.length >= 2 &&
      (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
    ) {
      const cb = node.arguments[0];
      const initArg = node.arguments[1];
      const unwrapInit = (e) => {
        let cur = e;
        while (
          cur &&
          (ts.isParenthesizedExpression(cur) ||
            ts.isAsExpression(cur) ||
            ts.isSatisfiesExpression(cur))
        ) {
          cur = cur.expression;
        }
        return cur;
      };
      const initVal = unwrapInit(initArg);
      const isFreshEmptyInit =
        (ts.isObjectLiteralExpression(initVal) && initVal.properties.length === 0) ||
        (ts.isArrayLiteralExpression(initVal) && initVal.elements.length === 0);
      if (isFreshEmptyInit && cb.parameters.length >= 1 && ts.isIdentifier(cb.parameters[0].name)) {
        const accName = cb.parameters[0].name.text;
        let spreadHit = null;
        const scanAccSpread = (n) => {
          if (!n || spreadHit) return;
          if (
            n !== cb.body &&
            (ts.isFunctionDeclaration(n) ||
              ts.isFunctionExpression(n) ||
              ts.isArrowFunction(n) ||
              ts.isMethodDeclaration(n))
          ) {
            return;
          }
          if (
            (ts.isSpreadAssignment(n) || ts.isSpreadElement(n)) &&
            ts.isIdentifier(n.expression) &&
            n.expression.text === accName
          ) {
            spreadHit = n;
            return;
          }
          ts.forEachChild(n, scanAccSpread);
        };
        scanAccSpread(cb.body);
        if (spreadHit) {
          push(
            "spread-in-reduce",
            "high",
            spreadHit,
            `Spreading accumulator \`...${accName}\` inside \`.${node.expression.name.text}()\` copies all previous entries on every iteration (O(N^2) time and allocations).`,
            `Mutate the freshly created accumulator \`${accName}\` in place (\`${accName}[k] = v\` or \`${accName}.push(...)\`) and return \`${accName}\`.`,
          );
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 33: object-keys-length-in-loop (MUI #44254 perf: sx isObjectEmpty)
    // Flags `Object.keys(x).length === 0` (or `!== 0`, `> 0`, `!Object.keys(x).length`)
    // inside loops, which allocates a full keys array just to test emptiness.
    // -----------------------------------------------------------------------
    if (ctx.inLoop) {
      const isObjKeysLength = (e) => {
        if (!e || !ts.isPropertyAccessExpression(e) || e.name.text !== "length") return null;
        const call = e.expression;
        if (
          !ts.isCallExpression(call) ||
          !ts.isPropertyAccessExpression(call.expression) ||
          !ts.isIdentifier(call.expression.expression) ||
          call.expression.expression.text !== "Object"
        ) {
          return null;
        }
        const m = call.expression.name.text;
        return m === "keys" || m === "values" || m === "entries" ? m : null;
      };
      const isZero = (e) => ts.isNumericLiteral(e) && Number(e.text) === 0;
      let objMethod = null;
      if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
        objMethod = isObjKeysLength(node.operand);
      } else if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.kind;
        if (
          op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          op === ts.SyntaxKind.EqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsToken ||
          op === ts.SyntaxKind.GreaterThanToken ||
          op === ts.SyntaxKind.LessThanEqualsToken
        ) {
          if (isZero(node.right)) objMethod = isObjKeysLength(node.left);
          else if (isZero(node.left)) objMethod = isObjKeysLength(node.right);
        }
      }
      if (objMethod) {
        push(
          "object-keys-length-in-loop",
          "medium",
          node,
          `\`Object.${objMethod}(...).length\` emptiness check inside a loop allocates an array of all keys on every iteration.`,
          "Use a zero-allocation `for (const _ in obj) return false; return true;` (`isObjectEmpty`) helper instead.",
        );
      }
    }

    // -----------------------------------------------------------------------
    // Rule 34: unremoved-style-tag-in-effect (MUI useLayerOrder.tsx & createCssVarsProvider.tsx)
    // Flags `useEffect`/`useLayoutEffect`/`useEnhancedEffect` that creates a
    // `<style>` element via `createElement('style')` and inserts it into `<head>`
    // (`appendChild`/`prepend`/`append`) without removing it in the effect cleanup.
    // -----------------------------------------------------------------------
    if (
      ts.isCallExpression(node) &&
      node.arguments.length >= 1 &&
      (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
    ) {
      const calleeName = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : "";
      if (
        calleeName === "useEffect" ||
        calleeName === "useLayoutEffect" ||
        calleeName === "useEnhancedEffect"
      ) {
        const effectBody = node.arguments[0].body;
        if (ts.isBlock(effectBody)) {
          const bodyText = effectBody.getText(sf);
          if (
            /\.createElement\s*\(\s*['"]style['"]\s*\)/.test(bodyText) &&
            /\bhead\.(?:appendChild|prepend|append)\s*\(/.test(bodyText)
          ) {
            // Check whether any returned cleanup function removes the style element
            let hasCleanupRemoval = false;
            for (const st of effectBody.statements) {
              if (ts.isReturnStatement(st) && st.expression) {
                const retText = st.expression.getText(sf);
                if (/\.(?:remove|removeChild)\s*\(/.test(retText)) {
                  hasCleanupRemoval = true;
                  break;
                }
              }
            }
            if (!hasCleanupRemoval) {
              push(
                "unremoved-style-tag-in-effect",
                "high",
                node,
                `\`${calleeName}\` injects a \`<style>\` tag into \`head\` without removing it in the cleanup function — remounts or rapid re-runs leak \`<style>\` nodes permanently.`,
                "Remove the injected `<style>` element in the effect cleanup (`style.remove()` or `head.removeChild(style)`).",
              );
            }
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 35: default-object-in-hook-deps (React Spectrum #10961 useListFormatter)
    // Flags a React hook or component parameter with a fresh inline `{}` or `[]`
    // default value passed directly into a `useMemo`/`useCallback`/`useEffect`/
    // `useLayoutEffect` dependency array, defeating memoization on every render.
    // -----------------------------------------------------------------------
    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node)) &&
      node.body &&
      ts.isBlock(node.body)
    ) {
      const fnName =
        (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
        node.name &&
        ts.isIdentifier(node.name)
          ? node.name.text
          : null;
      const isTsxFile = /\.tsx$|\.jsx$/i.test(filePath);
      const isHookFn = Boolean(fnName && /^use[A-Z]/.test(fnName));
      const isCompFn = Boolean(
        isTsxFile && fnName && /^[A-Z]/.test(fnName) && /<[A-Za-z]/.test(node.body.getText(sf)),
      );
      if (isHookFn || isCompFn) {
        const unstableDefaults = new Map(); // name -> initializer kind ("{}" | "[]")
        const collectDefaultBindings = (bindingName, init) => {
          if (
            init &&
            (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init)) &&
            ts.isIdentifier(bindingName)
          ) {
            unstableDefaults.set(bindingName.text, ts.isArrayLiteralExpression(init) ? "[]" : "{}");
          }
          if (ts.isObjectBindingPattern(bindingName) || ts.isArrayBindingPattern(bindingName)) {
            for (const el of bindingName.elements) {
              if (ts.isBindingElement(el)) {
                collectDefaultBindings(el.name, el.initializer);
              }
            }
          }
        };
        for (const param of node.parameters) {
          collectDefaultBindings(param.name, param.initializer);
        }
        if (unstableDefaults.size > 0) {
          const reassigned = new Set();
          const depUses = [];
          const scanHookBody = (n) => {
            if (!n) return;
            // Don't descend into nested hooks or components
            if (
              n !== node &&
              (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n))
            ) {
              const innerName =
                (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)) &&
                n.name &&
                ts.isIdentifier(n.name)
                  ? n.name.text
                  : null;
              if (innerName && (/^use[A-Z]/.test(innerName) || /^[A-Z]/.test(innerName))) return;
            }
            if (
              ts.isBinaryExpression(n) &&
              n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              ts.isIdentifier(n.left) &&
              unstableDefaults.has(n.left.text)
            ) {
              reassigned.add(n.left.text);
            }
            if (ts.isCallExpression(n) && n.arguments.length >= 2) {
              let hookCallee = null;
              if (ts.isIdentifier(n.expression)) hookCallee = n.expression.text;
              else if (
                ts.isPropertyAccessExpression(n.expression) &&
                ts.isIdentifier(n.expression.expression) &&
                n.expression.expression.text === "React"
              ) {
                hookCallee = n.expression.name.text;
              }
              if (
                hookCallee === "useMemo" ||
                hookCallee === "useCallback" ||
                hookCallee === "useEffect" ||
                hookCallee === "useLayoutEffect"
              ) {
                const depsArg = n.arguments[1];
                if (ts.isArrayLiteralExpression(depsArg)) {
                  for (const el of depsArg.elements) {
                    if (ts.isIdentifier(el) && unstableDefaults.has(el.text)) {
                      depUses.push({ name: el.text, hookCallee, node: el });
                    }
                  }
                }
              }
            }
            ts.forEachChild(n, scanHookBody);
          };
          scanHookBody(node.body);
          for (const use of depUses) {
            if (reassigned.has(use.name)) continue;
            const lit = unstableDefaults.get(use.name);
            push(
              "default-object-in-hook-deps",
              "high",
              use.node,
              `Parameter \`${use.name} = ${lit}\` allocates a fresh reference on every render when omitted, causing \`${use.hookCallee}\` to invalidate/re-run on every render.`,
              `Hoist the default to a module-level constant (e.g. \`const EMPTY = ${lit}\`) or stabilize \`${use.name}\` by value before passing it to \`${use.hookCallee}\`.`,
            );
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // Rule 37: flush-sync-in-observer-callback (React Spectrum #11027 TagGroup)
    // Flags `flushSync(...)` called synchronously inside a ResizeObserver,
    // IntersectionObserver, or MutationObserver callback, causing observer loop
    // errors and multi-pass layout thrashing.
    // -----------------------------------------------------------------------
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === "ResizeObserver" ||
        node.expression.text === "IntersectionObserver" ||
        node.expression.text === "MutationObserver") &&
      node.arguments &&
      node.arguments.length >= 1
    ) {
      const obsCtor = node.expression.text;
      const cb = node.arguments[0];
      if ((ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.body) {
        const findFlushSync = (n) => {
          if (!n) return;
          // Skip deferred callbacks (rAF / setTimeout / queueMicrotask / Promise.then)
          if (ts.isCallExpression(n)) {
            const calleeText = ts.isIdentifier(n.expression)
              ? n.expression.text
              : ts.isPropertyAccessExpression(n.expression)
                ? n.expression.name.text
                : "";
            if (
              calleeText === "requestAnimationFrame" ||
              calleeText === "setTimeout" ||
              calleeText === "queueMicrotask" ||
              calleeText === "then"
            ) {
              return;
            }
            if (
              calleeText === "flushSync" &&
              (ts.isIdentifier(n.expression) ||
                (ts.isPropertyAccessExpression(n.expression) &&
                  ts.isIdentifier(n.expression.expression) &&
                  n.expression.expression.text === "ReactDOM"))
            ) {
              push(
                "flush-sync-in-observer-callback",
                "high",
                n,
                `\`flushSync()\` called synchronously inside a \`${obsCtor}\` callback triggers synchronous layout/reconciliation mid-observation, causing observer loop errors and jank.`,
                `Update React state asynchronously without \`flushSync()\` inside \`${obsCtor}\`, or defer to \`requestAnimationFrame\`.`,
              );
              return;
            }
          }
          ts.forEachChild(n, findFlushSync);
        };
        findFlushSync(cb.body);
      }
    }

    // -----------------------------------------------------------------------
    // Rule 38: promise-all-animation-finished (React Spectrum #10783 animation.ts)
    // Flags `Promise.all(...)` awaiting Web Animations `.finished` promises,
    // which reject with AbortError when cancelled and skip cleanup/unmount.
    // -----------------------------------------------------------------------
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "Promise" &&
      node.expression.name.text === "all" &&
      node.arguments.length >= 1
    ) {
      const arg0 = node.arguments[0];
      const argText = arg0.getText(sf);
      if (
        /\.finished\b/.test(argText) &&
        !/\.finished\s*\.catch\s*\(/.test(argText) &&
        (/(?:getAnimations|animate\s*\(|animation)/i.test(argText) ||
          /\bgetAnimations\s*\(/.test(sourceText))
      ) {
        push(
          "promise-all-animation-finished",
          "high",
          node,
          "`Promise.all(...)` awaiting Web Animation `.finished` promises rejects on cancelled animations (`AbortError`), skipping exit/cleanup callbacks and leaking overlays.",
          "Use `Promise.allSettled(...)` so cancelled animations still run cleanup/unmount logic.",
        );
      }
    }

    // -----------------------------------------------------------------------
    // Rule 39: uncleaned-observer-in-effect (React Spectrum observer lifecycle)
    // Flags `new ResizeObserver`/`IntersectionObserver`/`MutationObserver`
    // created and `.observe()`d inside `useEffect`/`useLayoutEffect` with no
    // `.disconnect()`/`.unobserve()` cleanup in the effect.
    // -----------------------------------------------------------------------
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      let effName = null;
      if (ts.isIdentifier(node.expression)) effName = node.expression.text;
      else if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "React"
      ) {
        effName = node.expression.name.text;
      }
      if (effName === "useEffect" || effName === "useLayoutEffect") {
        const effCb = node.arguments[0];
        if (
          (ts.isArrowFunction(effCb) || ts.isFunctionExpression(effCb)) &&
          ts.isBlock(effCb.body)
        ) {
          const bodyText = effCb.body.getText(sf);
          if (
            /\bnew\s+(?:ResizeObserver|IntersectionObserver|MutationObserver)\b/.test(bodyText) &&
            /\.observe\s*\(/.test(bodyText) &&
            !/\.(?:disconnect|unobserve)\s*\(/.test(bodyText)
          ) {
            // Find the local observer variable declarations to ensure they aren't handed off to a ref/helper
            for (const stmt of effCb.body.statements) {
              if (!ts.isVariableStatement(stmt)) continue;
              for (const decl of stmt.declarationList.declarations) {
                if (
                  !ts.isIdentifier(decl.name) ||
                  !decl.initializer ||
                  !ts.isNewExpression(decl.initializer) ||
                  !ts.isIdentifier(decl.initializer.expression)
                ) {
                  continue;
                }
                const obsCtor = decl.initializer.expression.text;
                if (
                  obsCtor !== "ResizeObserver" &&
                  obsCtor !== "IntersectionObserver" &&
                  obsCtor !== "MutationObserver"
                ) {
                  continue;
                }
                const obsVar = decl.name.text;
                const escVar = obsVar.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const observesVar = new RegExp(`\\b${escVar}\\.observe\\s*\\(`).test(bodyText);
                const escapesToRefOrHelper =
                  new RegExp(`\\.current\\s*=\\s*${escVar}\\b`).test(bodyText) ||
                  new RegExp(`\\b\\w+\\([^)]*\\b${escVar}\\b[^)]*\\)`).test(bodyText);
                if (observesVar && !escapesToRefOrHelper) {
                  push(
                    "uncleaned-observer-in-effect",
                    "high",
                    decl,
                    `\`${effName}\` creates a \`${obsCtor}\` and calls \`.observe()\` without calling \`.disconnect()\` or \`.unobserve()\` in a cleanup function — every re-run or unmount leaks a live DOM observer.`,
                    `Return a cleanup function \`return () => ${obsVar}.disconnect();\` from \`${effName}\`.`,
                  );
                }
              }
            }
          }
        }
      }
    }

    // Recurse with updated loop / sort / function / React context
    const isTsx = /\.tsx$|\.jsx$/i.test(filePath);
    if (isLoopStatement(node)) {
      ts.forEachChild(node, (c) => visit(c, { ...ctx, inLoop: true }));
      return;
    }
    if (isLoopHofCall(node)) {
      const sortFlag = isSortCall(node);
      visit(node.expression, ctx);
      for (let i = 0; i < node.arguments.length; i++) {
        visit(
          node.arguments[i],
          i === 0
            ? { ...ctx, inLoop: true, inSort: ctx.inSort || sortFlag, inCallback: true }
            : ctx,
        );
      }
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === "useMemo" ||
        node.expression.text === "useCallback" ||
        node.expression.text === "useEffect" ||
        node.expression.text === "useLayoutEffect")
    ) {
      visit(node.expression, ctx);
      for (const arg of node.arguments) {
        visit(arg, { ...ctx, inUseMemo: true, inCallback: true });
      }
      return;
    }
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const fnName =
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isMethodDeclaration(node)) &&
        node.name &&
        ts.isIdentifier(node.name)
          ? node.name.text
          : null;
      const isComponent = Boolean(
        isTsx &&
        fnName &&
        /^[A-Z]/.test(fnName) &&
        node.body &&
        /<[A-Za-z]/.test(node.body.getText(sf)),
      );
      const isHook = Boolean(fnName && /^use[A-Z]/.test(fnName));
      const nextCtx = {
        ...ctx,
        fnName: fnName ?? ctx.fnName,
        inFunction: true,
        inReactComponent: isComponent ? true : ctx.inReactComponent,
        inReactHook: isHook ? true : ctx.inReactHook,
        inCallback:
          isComponent || isHook
            ? false
            : ctx.inReactComponent || ctx.inReactHook
              ? true
              : ctx.inCallback,
      };
      ts.forEachChild(node, (c) => visit(c, nextCtx));
      return;
    }
    ts.forEachChild(node, (c) => visit(c, ctx));
  }

  visit(sf, {
    fnName: null,
    inLoop: false,
    inSort: false,
    inFunction: false,
    inReactComponent: false,
    inReactHook: false,
    inUseMemo: false,
    inCallback: false,
  });

  // -------------------------------------------------------------------------
  // Rule 28: unbounded-session-cache (Pi swarm #17: openai-codex-responses.ts)
  // Flags module-level `new Map()` / `new Set()` keyed by unbounded per-entity
  // runtime IDs (session/thread/request/client/connection/stats/fallback/trace)
  // that are mutated via `.set`/`.add` with no `.delete`/`.clear` (including
  // via helper calls like `forgetExpired(map)`).
  // -------------------------------------------------------------------------
  const fileHasAnyDeleteOrClear = /\.(?:delete|clear)\s*\(/.test(sourceText);
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer || !ts.isNewExpression(decl.initializer))
        continue;
      if (!ts.isIdentifier(decl.initializer.expression)) continue;
      const ctor = decl.initializer.expression.text;
      if (ctor !== "Map" && ctor !== "Set") continue;
      // Ignore constant lookup tables initialized with static elements
      if (decl.initializer.arguments && decl.initializer.arguments.length > 0) continue;
      const name = decl.name.text;
      if (
        !/(?:session|thread|request|client|connection|stats|fallback|trace|socket|peer)/i.test(name)
      )
        continue;
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const mutates = new RegExp(`\\b${escaped}\\.(?:set|add)\\s*\\(`).test(sourceText);
      const evicts = new RegExp(`\\b${escaped}\\.(?:delete|clear)\\s*\\(`).test(sourceText);
      // Skip if passed into a helper in this file that performs `.delete()`/`.clear()` (e.g. `forgetExpired(map, now)`)
      const passedToEvictHelper =
        fileHasAnyDeleteOrClear &&
        new RegExp(`\\w+\\([^)]*\\b${escaped}\\b[^)]*\\)`).test(sourceText);
      if (mutates && !evicts && !passedToEvictHelper) {
        push(
          "unbounded-session-cache",
          "high",
          decl,
          `Module-level \`${name}\` (${ctor}) grows monotonically via \`.set()\`/\`.add()\` with no \`.delete()\` or \`.clear()\` anywhere in this module.`,
          `Delete entries on session/request teardown and/or enforce a bounded LRU cap on \`${name}\`.`,
        );
      }
    }
  }

  if (abortAdds.length > 0 && !hasAbortRemove) {
    for (const addNode of abortAdds) {
      push(
        "abort-signal-listener-leak",
        "high",
        addNode,
        '`addEventListener("abort", ...)` has no paired `removeEventListener("abort", ...)` in this module — long-lived caller AbortSignals will retain the listener closure even with `{ once: true }`.',
        'Detach the listener in a `finally` / settle cleanup block via `signal.removeEventListener("abort", onAbort)`.',
      );
    }
  }

  // -------------------------------------------------------------------------
  // Rule 36: finalization-registry-missing-unregister-token (React Spectrum #9853 useId)
  // Flags `registry.register(target, heldValue)` (< 3 args) on a FinalizationRegistry
  // that also calls `registry.unregister(...)`, because ECMA-262 ignores `unregister`
  // when no 3rd `unregisterToken` argument was passed to `register`.
  // -------------------------------------------------------------------------
  if (sourceText.includes("FinalizationRegistry") && sourceText.includes(".unregister(")) {
    const frNames = new Set();
    const collectFr = (n) => {
      if (!n) return;
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        ts.isNewExpression(n.initializer) &&
        ts.isIdentifier(n.initializer.expression) &&
        n.initializer.expression.text === "FinalizationRegistry"
      ) {
        frNames.add(n.name.text);
      } else if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left) &&
        ts.isNewExpression(n.right) &&
        ts.isIdentifier(n.right.expression) &&
        n.right.expression.text === "FinalizationRegistry"
      ) {
        frNames.add(n.left.text);
      }
      ts.forEachChild(n, collectFr);
    };
    collectFr(sf);

    if (frNames.size > 0) {
      const unregistered = new Set();
      const shortRegisters = [];
      const scanFrCalls = (n) => {
        if (!n) return;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          ts.isIdentifier(n.expression.expression) &&
          frNames.has(n.expression.expression.text)
        ) {
          const recv = n.expression.expression.text;
          const meth = n.expression.name.text;
          if (meth === "unregister") {
            unregistered.add(recv);
          } else if (
            meth === "register" &&
            n.arguments.length < 3 &&
            !n.arguments.some((a) => ts.isSpreadElement(a))
          ) {
            shortRegisters.push({ recv, node: n });
          }
        }
        ts.forEachChild(n, scanFrCalls);
      };
      scanFrCalls(sf);

      for (const item of shortRegisters) {
        if (!unregistered.has(item.recv)) continue;
        push(
          "finalization-registry-missing-unregister-token",
          "high",
          item.node,
          `\`${item.recv}.register()\` is called with fewer than 3 arguments (missing \`unregisterToken\`), so \`${item.recv}.unregister()\` is a silent no-op and entries leak until GC.`,
          `Pass a 3rd \`unregisterToken\` argument to \`${item.recv}.register(target, heldValue, token)\` matching the token passed to \`.unregister(token)\`.`,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule 40: unregistered-emitter-in-disposable (VS Code #352016 / #354024)
  // Flags classes extending `Disposable` (or using `this._register(...)`) that
  // initialize a field with `new Emitter()`, `new DisposableStore()`,
  // `new MutableDisposable()`, `new DisposableMap()`, `new PauseableEmitter()`,
  // or `new Relay()` without registering or disposing it.
  // -------------------------------------------------------------------------
  const DISPOSABLE_FIELD_CTORS = new Set([
    "Emitter",
    "PauseableEmitter",
    "AsyncEmitter",
    "Relay",
    "DisposableStore",
    "MutableDisposable",
    "DisposableMap",
  ]);
  if (
    /(?:extends\s+\w*Disposable\b|_register\s*\()/.test(sourceText) &&
    /\bnew\s+(?:Emitter|PauseableEmitter|AsyncEmitter|Relay|DisposableStore|MutableDisposable|DisposableMap)\b/.test(
      sourceText,
    )
  ) {
    const scanDisposableClasses = (n) => {
      if (!n) return;
      if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) {
        const extendsDisposable = Boolean(
          n.heritageClauses?.some(
            (hc) =>
              hc.token === ts.SyntaxKind.ExtendsKeyword &&
              hc.types.some((t) => t.expression.getText(sf).endsWith("Disposable")),
          ),
        );
        const classText = n.getText(sf);
        if (extendsDisposable || /\bthis\._register\s*\(/.test(classText)) {
          for (const member of n.members) {
            if (!ts.isPropertyDeclaration(member) || !member.initializer) continue;
            if (member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) continue;
            if (!ts.isNewExpression(member.initializer)) continue;
            const ctorName = ts.isIdentifier(member.initializer.expression)
              ? member.initializer.expression.text
              : null;
            if (!ctorName || !DISPOSABLE_FIELD_CTORS.has(ctorName)) continue;
            const propName = ts.isIdentifier(member.name)
              ? member.name.text
              : ts.isPrivateIdentifier(member.name)
                ? member.name.text
                : null;
            if (!propName) continue;
            const escProp = propName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const isManaged =
              new RegExp(`this\\._register\\s*\\(\\s*this\\.${escProp}\\b`).test(classText) ||
              new RegExp(`this\\._store\\.add\\s*\\(\\s*this\\.${escProp}\\b`).test(classText) ||
              new RegExp(`this\\.${escProp}\\??\\.dispose\\s*\\(`).test(classText) ||
              new RegExp(`\\bdispose\\s*\\([^)]*this\\.${escProp}\\b`).test(classText) ||
              new RegExp(`\\bthis\\._store\\s*=\\s*this\\.${escProp}\\b`).test(classText);
            if (!isManaged) {
              push(
                "unregistered-emitter-in-disposable",
                "high",
                member,
                `Field \`${propName}\` is initialized with \`new ${ctorName}()\` inside a \`Disposable\` class without \`this._register(...)\` or \`dispose()\`, leaking listeners and retained closures.`,
                `Wrap the initializer in \`this._register(new ${ctorName}())\` or dispose \`this.${propName}\` in \`dispose()\`.`,
              );
            }
          }
        }
      }
      ts.forEachChild(n, scanDisposableClasses);
    };
    scanDisposableClasses(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 41: uncleaned-map-entry-on-throw (VS Code #353803 / #354025)
  // Flags `async` blocks that `.set(key, ...)` or `.add(key)` on a Map/Set,
  // `await` an operation, and call `.delete(key)` afterward in the same block
  // without a `try { ... } finally { ... }` cleanup guard.
  // -------------------------------------------------------------------------
  if (/\basync\b/.test(sourceText) && /\.delete\s*\(/.test(sourceText)) {
    const containsAwaitInNode = (node) => {
      let found = false;
      const walk = (c) => {
        if (!c || found) return;
        if (ts.isAwaitExpression(c)) {
          found = true;
          return;
        }
        if (
          ts.isFunctionDeclaration(c) ||
          ts.isFunctionExpression(c) ||
          ts.isArrowFunction(c) ||
          ts.isMethodDeclaration(c)
        ) {
          return;
        }
        ts.forEachChild(c, walk);
      };
      walk(node);
      return found;
    };

    const matchCollectionOp = (stmt, opNames) => {
      if (!ts.isExpressionStatement(stmt)) return null;
      const expr = stmt.expression;
      if (!ts.isCallExpression(expr) || !ts.isPropertyAccessExpression(expr.expression)) {
        return null;
      }
      const meth = expr.expression.name.text;
      if (!opNames.has(meth) || expr.arguments.length === 0) return null;
      const recv = expr.expression.expression.getText(sf);
      const keyText = expr.arguments[0].getText(sf);
      if (!recv || !keyText) return null;
      return { recv, keyText, meth, node: expr };
    };

    const INSERT_OPS = new Set(["set", "add"]);
    const DELETE_OPS = new Set(["delete"]);

    const scanAsyncBlocks = (n, inAsync) => {
      if (!n) return;
      let nextAsync = inAsync;
      if (
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n)
      ) {
        nextAsync = Boolean(n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
      }
      if (nextAsync && ts.isBlock(n) && n.statements.length >= 3) {
        const stmts = n.statements;
        for (let i = 0; i < stmts.length; i++) {
          const ins = matchCollectionOp(stmts[i], INSERT_OPS);
          if (!ins) continue;
          let sawUnguardedAwait = false;
          for (let j = i + 1; j < stmts.length; j++) {
            const st = stmts[j];
            const del = matchCollectionOp(st, DELETE_OPS);
            if (del && del.recv === ins.recv && del.keyText === ins.keyText) {
              if (sawUnguardedAwait) {
                push(
                  "uncleaned-map-entry-on-throw",
                  "high",
                  del.node,
                  `\`${ins.recv}.${ins.meth}(${ins.keyText}, ...)\` is cleaned up via \`${del.recv}.delete(${del.keyText})\` after an \`await\` without a \`try / finally\` block, so rejections permanently leak the entry.`,
                  `Wrap the \`await\` section in \`try { ... } finally { ${del.recv}.delete(${del.keyText}); }\`.`,
                );
              }
              break;
            }
            if (containsAwaitInNode(st)) {
              // If the await is inside a try-statement whose catch/finally cleans up the key,
              // OR whose catch swallows errors without throwing/returning, execution still reaches `.delete()`.
              if (ts.isTryStatement(st)) {
                const cleanupText =
                  (st.finallyBlock?.getText(sf) ?? "") + (st.catchClause?.getText(sf) ?? "");
                const escRecv = ins.recv.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                if (new RegExp(`${escRecv}\\.(?:delete|clear)\\s*\\(`).test(cleanupText)) {
                  continue;
                }
                if (st.catchClause) {
                  let escapes = false;
                  const checkEscape = (c) => {
                    if (!c || escapes) return;
                    if (ts.isThrowStatement(c) || ts.isReturnStatement(c)) {
                      escapes = true;
                      return;
                    }
                    if (
                      ts.isFunctionDeclaration(c) ||
                      ts.isFunctionExpression(c) ||
                      ts.isArrowFunction(c) ||
                      ts.isMethodDeclaration(c)
                    ) {
                      return;
                    }
                    ts.forEachChild(c, checkEscape);
                  };
                  checkEscape(st.catchClause.block);
                  if (!escapes) {
                    continue;
                  }
                }
              }
              sawUnguardedAwait = true;
            }
          }
        }
      }
      ts.forEachChild(n, (c) => scanAsyncBlocks(c, nextAsync));
    };
    scanAsyncBlocks(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 42: typed-array-subarray-retention (VS Code #354023)
  // Flags storing a non-zero-offset `.subarray(offset)` view directly into a
  // persistent property or Map (`this.pending = buf.subarray(idx)`), which pins
  // the entire parent `ArrayBuffer` in memory.
  // -------------------------------------------------------------------------
  if (/\.subarray\s*\(/.test(sourceText)) {
    const scanSubarray = (n) => {
      if (!n) return;
      let subarrayCall = null;
      let targetLabel = null;
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(n.left) &&
        ts.isCallExpression(n.right) &&
        ts.isPropertyAccessExpression(n.right.expression) &&
        n.right.expression.name.text === "subarray"
      ) {
        const leftObj = n.left.expression.getText(sf);
        if (leftObj === "this" || /(?:cache|state|entry|pending|buf|stream)/i.test(leftObj)) {
          subarrayCall = n.right;
          targetLabel = n.left.getText(sf);
        }
      } else if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "set" &&
        n.arguments.length >= 2 &&
        ts.isCallExpression(n.arguments[1]) &&
        ts.isPropertyAccessExpression(n.arguments[1].expression) &&
        n.arguments[1].expression.name.text === "subarray"
      ) {
        subarrayCall = n.arguments[1];
        targetLabel = `${n.expression.expression.getText(sf)}.set(...)`;
      }
      if (subarrayCall && subarrayCall.arguments.length >= 1) {
        const arg0 = subarrayCall.arguments[0];
        const isZeroLiteral = ts.isNumericLiteral(arg0) && Number(arg0.text) === 0;
        const hasEndArg = subarrayCall.arguments.length >= 2;
        if (!isZeroLiteral || hasEndArg) {
          // Skip streaming chunk readers that immediately clear `target = null` before awaiting next chunk
          let enclosingFn = n.parent;
          while (
            enclosingFn &&
            !ts.isMethodDeclaration(enclosingFn) &&
            !ts.isFunctionDeclaration(enclosingFn) &&
            !ts.isArrowFunction(enclosingFn) &&
            !ts.isFunctionExpression(enclosingFn)
          ) {
            enclosingFn = enclosingFn.parent;
          }
          const escTarget = targetLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const clearsTargetInMethod =
            enclosingFn &&
            new RegExp(`${escTarget}\\s*=\\s*(?:null|undefined)\\b`).test(enclosingFn.getText(sf));
          if (!clearsTargetInMethod) {
            push(
              "typed-array-subarray-retention",
              "medium",
              subarrayCall,
              `Storing \`.subarray(...)\` directly into \`${targetLabel}\` retains a view over the entire parent \`ArrayBuffer\`, leaking memory when small tails outlive large reads.`,
              `Copy the retained slice with \`.slice(...)\` or \`new Uint8Array(buf.subarray(...))\` so the parent \`ArrayBuffer\` can be garbage-collected.`,
            );
          }
        }
      }
      ts.forEachChild(n, scanSubarray);
    };
    scanSubarray(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 43: post-await-settimeout-zero (VS Code #354653)
  // Flags fire-and-forget `setTimeout(cb)` / `setTimeout(cb, 0)` immediately
  // following an `await` statement in an `async` function.
  // -------------------------------------------------------------------------
  if (/\basync\b/.test(sourceText) && /\bsetTimeout\s*\(/.test(sourceText)) {
    const hasTopLevelAwait = (stmt) => {
      let found = false;
      const walk = (c) => {
        if (!c || found) return;
        if (ts.isAwaitExpression(c)) {
          found = true;
          return;
        }
        if (
          ts.isFunctionDeclaration(c) ||
          ts.isFunctionExpression(c) ||
          ts.isArrowFunction(c) ||
          ts.isMethodDeclaration(c)
        ) {
          return;
        }
        ts.forEachChild(c, walk);
      };
      walk(stmt);
      return found;
    };

    const DOM_DEFER_RE =
      /\b(?:focus|blur|select|scroll|scrollIntoView|scrollTo|measure|layout|requestAnimationFrame|getBoundingClientRect)\b/;

    const scanPostAwaitTimers = (n, inAsync, inLoop) => {
      if (!n) return;
      let nextAsync = inAsync;
      let nextLoop = inLoop;
      if (
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n)
      ) {
        nextAsync = Boolean(n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
        nextLoop = false;
      } else if (isLoopStatement(n)) {
        nextLoop = true;
      }
      if (nextAsync && !nextLoop && ts.isBlock(n) && n.statements.length >= 2) {
        for (let i = 1; i < n.statements.length; i++) {
          const st = n.statements[i];
          if (!ts.isExpressionStatement(st)) continue;
          const expr = st.expression;
          if (
            !ts.isCallExpression(expr) ||
            !ts.isIdentifier(expr.expression) ||
            expr.expression.text !== "setTimeout"
          ) {
            continue;
          }
          if (expr.arguments.length === 0 || expr.arguments.length > 2) continue;
          const isZeroDelay =
            expr.arguments.length === 1 ||
            (ts.isNumericLiteral(expr.arguments[1]) && Number(expr.arguments[1].text) === 0);
          if (!isZeroDelay) continue;
          if (!hasTopLevelAwait(n.statements[i - 1])) continue;
          const cbText = expr.arguments[0].getText(sf);
          if (DOM_DEFER_RE.test(cbText)) continue;
          push(
            "post-await-settimeout-zero",
            "medium",
            expr,
            "`setTimeout(..., 0)` immediately after `await` unnecessarily defers work into the macrotask queue behind unrelated timers and rendering.",
            "Run the continuation directly after `await` (which already unwound the synchronous call stack).",
          );
        }
      }
      ts.forEachChild(n, (c) => scanPostAwaitTimers(c, nextAsync, nextLoop));
    };
    scanPostAwaitTimers(sf, false, false);
  }

  // -------------------------------------------------------------------------
  // Rule 44: eager-stringify-in-trace-log (VS Code chatServiceImpl / languageModelToolsService)
  // Flags unguarded `logger.trace(...JSON.stringify(...))` / `logger.debug(...JSON.stringify(...))`
  // where `JSON.stringify` executes eagerly on hot paths even when trace/debug logging is disabled.
  // -------------------------------------------------------------------------
  if (/\bJSON\.stringify\s*\(/.test(sourceText) && /\.(?:trace|debug)\s*\(/.test(sourceText)) {
    const LOG_RECV_RE = /(?:^|[._])(?:log|logger|logService|console)$/i;
    const LEVEL_GUARD_RE =
      /\b(?:getLevel|logLevel|LogLevel|isTrace|isDebug|isLevelEnabled|traceEnabled|debugEnabled|verbose|DEBUG)\b/;

    const isInsideLevelGuard = (node) => {
      let cur = node.parent;
      while (cur) {
        if (ts.isIfStatement(cur) && LEVEL_GUARD_RE.test(cur.expression.getText(sf))) {
          return true;
        }
        if (
          ts.isFunctionDeclaration(cur) ||
          ts.isFunctionExpression(cur) ||
          ts.isArrowFunction(cur) ||
          ts.isMethodDeclaration(cur)
        ) {
          break;
        }
        cur = cur.parent;
      }
      return false;
    };

    const containsJsonStringify = (node) => {
      let found = false;
      const walk = (c) => {
        if (!c || found) return;
        if (
          ts.isCallExpression(c) &&
          ts.isPropertyAccessExpression(c.expression) &&
          ts.isIdentifier(c.expression.expression) &&
          c.expression.expression.text === "JSON" &&
          c.expression.name.text === "stringify"
        ) {
          found = true;
          return;
        }
        // Don't cross into lazy callback arguments like `logger.trace(() => JSON.stringify(x))`
        if (ts.isArrowFunction(c) || ts.isFunctionExpression(c)) return;
        ts.forEachChild(c, walk);
      };
      walk(node);
      return found;
    };

    const scanTraceStringify = (n) => {
      if (!n) return;
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        (n.expression.name.text === "trace" || n.expression.name.text === "debug") &&
        n.arguments.length > 0
      ) {
        const recvText = n.expression.expression.getText(sf);
        if (
          (LOG_RECV_RE.test(recvText) ||
            (recvText === "this" && n.expression.name.text === "trace")) &&
          n.arguments.some((arg) => containsJsonStringify(arg)) &&
          !isInsideLevelGuard(n)
        ) {
          push(
            "eager-stringify-in-trace-log",
            "medium",
            n,
            `\`${recvText}.${n.expression.name.text}(...)\` eagerly calls \`JSON.stringify(...)\` before checking log level, serializing payloads on every call even when trace/debug logging is disabled.`,
            "Guard the call with a log-level check (e.g. `if (logger.getLevel() <= LogLevel.Trace)`) or pass a lazy thunk.",
          );
        }
      }
      ts.forEachChild(n, scanTraceStringify);
    };
    scanTraceStringify(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 45: map-has-get-set-double-lookup (TanStack/table #6369 createFacetedUniqueValues)
  // Flags `if (map.has(k)) { ... map.get(k) ... }` inside a loop where the branch also
  // updates/mutates the same key (`.set(k, ...)` or `.get(k).push/add/set`), performing
  // redundant Map hash lookups instead of a single `const prev = map.get(k)`.
  // -------------------------------------------------------------------------
  if (
    /\.has\s*\(/.test(sourceText) &&
    /\.get\s*\(/.test(sourceText) &&
    /\.set\s*\(/.test(sourceText)
  ) {
    const MUTATING_COLLECTION_METHODS = new Set(["push", "add", "set", "unshift"]);
    const isLoopNode = (n) =>
      ts.isForStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n);

    const isLoopHofCall = (n) =>
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      LOOP_HOFS.has(n.expression.name.text);

    const extractHasCall = (expr) => {
      let cur = expr;
      let negated = false;
      while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
      if (ts.isPrefixUnaryExpression(cur) && cur.operator === ts.SyntaxKind.ExclamationToken) {
        negated = true;
        cur = cur.operand;
        while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
      }
      if (
        ts.isCallExpression(cur) &&
        ts.isPropertyAccessExpression(cur.expression) &&
        cur.expression.name.text === "has" &&
        cur.arguments.length === 1 &&
        !ts.isCallExpression(cur.arguments[0])
      ) {
        return {
          negated,
          recv: cur.expression.expression.getText(sf),
          key: cur.arguments[0].getText(sf),
        };
      }
      return null;
    };

    const inspectBranch = (node, recv, key) => {
      let hasGet = false;
      let hasSet = false;
      let hasMutatingGet = false;
      const walk = (c) => {
        if (!c) return;
        if (
          ts.isCallExpression(c) &&
          ts.isPropertyAccessExpression(c.expression) &&
          c.arguments.length >= 1
        ) {
          const method = c.expression.name.text;
          const rText = c.expression.expression.getText(sf);
          const kText = c.arguments[0].getText(sf);
          if (rText === recv && kText === key) {
            if (method === "get" && c.arguments.length === 1) {
              hasGet = true;
              let parent = c.parent;
              while (
                parent &&
                (ts.isNonNullExpression(parent) || ts.isParenthesizedExpression(parent))
              ) {
                parent = parent.parent;
              }
              if (
                parent &&
                ts.isPropertyAccessExpression(parent) &&
                MUTATING_COLLECTION_METHODS.has(parent.name.text) &&
                parent.parent &&
                ts.isCallExpression(parent.parent)
              ) {
                hasMutatingGet = true;
              }
            } else if (method === "set" && c.arguments.length === 2) {
              hasSet = true;
            }
          }
        }
        ts.forEachChild(c, walk);
      };
      walk(node);
      return { hasGet, hasSet, hasMutatingGet };
    };

    const scanMapDoubleLookup = (n, inLoop) => {
      if (!n) return;
      const nextLoop = inLoop || isLoopNode(n) || isLoopHofCall(n);
      if (inLoop && ts.isIfStatement(n)) {
        const info = extractHasCall(n.expression);
        if (info) {
          const hitBranch = info.negated ? n.elseStatement : n.thenStatement;
          const missBranch = info.negated ? n.thenStatement : n.elseStatement;
          if (hitBranch) {
            const hit = inspectBranch(hitBranch, info.recv, info.key);
            const miss = missBranch
              ? inspectBranch(missBranch, info.recv, info.key)
              : { hasGet: false, hasSet: false, hasMutatingGet: false };
            if (hit.hasGet && (hit.hasSet || (hit.hasMutatingGet && miss.hasSet))) {
              push(
                "map-has-get-set-double-lookup",
                "medium",
                n,
                `\`${info.recv}.has(${info.key})\` followed by \`${info.recv}.get(${info.key})\` inside a loop performs redundant hash lookups on every iteration.`,
                `Read once via \`const prev = ${info.recv}.get(${info.key})\` and branch on \`prev !== undefined\`.`,
              );
            }
          }
        }
      }
      ts.forEachChild(n, (c) => scanMapDoubleLookup(c, nextLoop));
    };
    scanMapDoubleLookup(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 46: sort-comparator-heavy-alloc (TanStack/table #6707 & #6371 sortFns)
  // Flags expensive allocations/parsing (`new Date(...)`, `Date.parse(...)`,
  // `JSON.stringify(...)`, `JSON.parse(...)`, `new URL(...)`, `.split(...)`)
  // on comparator parameters inside `.sort((a, b) => ...)` / `.toSorted(...)`.
  // -------------------------------------------------------------------------
  if (/\.(?:sort|toSorted)\s*\(/.test(sourceText)) {
    const collectParamNames = (fn) => {
      const names = new Set();
      for (const p of fn.parameters) {
        if (ts.isIdentifier(p.name)) names.add(p.name.text);
        else if (ts.isObjectBindingPattern(p.name) || ts.isArrayBindingPattern(p.name)) {
          for (const el of p.name.elements) {
            if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) names.add(el.name.text);
          }
        }
      }
      return names;
    };

    const usesAnyParam = (node, paramNames) => {
      let used = false;
      const walk = (c) => {
        if (!c || used) return;
        if (ts.isIdentifier(c) && paramNames.has(c.text)) {
          if (
            !(ts.isPropertyAccessExpression(c.parent) && c.parent.name === c) &&
            !(ts.isPropertyAssignment(c.parent) && c.parent.name === c)
          ) {
            used = true;
            return;
          }
        }
        ts.forEachChild(c, walk);
      };
      walk(node);
      return used;
    };

    const scanSortComparator = (n) => {
      if (!n) return;
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        (n.expression.name.text === "sort" || n.expression.name.text === "toSorted") &&
        n.arguments.length >= 1
      ) {
        const cb = n.arguments[0];
        if ((ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters.length >= 2) {
          const paramNames = collectParamNames(cb);
          if (paramNames.size > 0) {
            let reported = false;
            const walkBody = (c) => {
              if (!c || reported) return;
              if (
                c !== cb &&
                (ts.isArrowFunction(c) || ts.isFunctionExpression(c) || ts.isFunctionDeclaration(c))
              ) {
                return;
              }
              let desc = null;
              if (
                ts.isNewExpression(c) &&
                ts.isIdentifier(c.expression) &&
                (c.expression.text === "Date" || c.expression.text === "URL") &&
                c.arguments?.length &&
                usesAnyParam(c, paramNames)
              ) {
                desc = `new ${c.expression.text}(...)`;
              } else if (
                ts.isCallExpression(c) &&
                ts.isPropertyAccessExpression(c.expression) &&
                ts.isIdentifier(c.expression.expression) &&
                ((c.expression.expression.text === "Date" && c.expression.name.text === "parse") ||
                  (c.expression.expression.text === "JSON" &&
                    (c.expression.name.text === "stringify" ||
                      c.expression.name.text === "parse"))) &&
                c.arguments.length >= 1 &&
                usesAnyParam(c, paramNames)
              ) {
                desc = `${c.expression.expression.text}.${c.expression.name.text}(...)`;
              } else if (
                ts.isCallExpression(c) &&
                ts.isPropertyAccessExpression(c.expression) &&
                c.expression.name.text === "split" &&
                usesAnyParam(c.expression.expression, paramNames)
              ) {
                desc = ".split(...)";
              }
              if (desc) {
                reported = true;
                push(
                  "sort-comparator-heavy-alloc",
                  "high",
                  c,
                  `\`${desc}\` inside \`.${n.expression.name.text}()\` comparator runs O(N log N) times, repeatedly parsing/allocating the same elements.`,
                  "Precompute sort keys once in O(N) (Schwartzian transform / Map) before sorting.",
                );
                return;
              }
              ts.forEachChild(c, walkBody);
            };
            walkBody(cb.body);
          }
        }
      }
      ts.forEachChild(n, scanSortComparator);
    };
    scanSortComparator(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 47: array-concat-in-loop
  // Flags `acc = acc.concat(...)` inside a loop where `acc` is declared outside the loop,
  // causing O(N^2) array copying and GC churn instead of `acc.push(...)`.
  // -------------------------------------------------------------------------
  if (/\.concat\s*\(/.test(sourceText)) {
    const collectLocalDecls = (node) => {
      const locals = new Set();
      const walk = (c) => {
        if (!c) return;
        if (ts.isVariableDeclaration(c) && ts.isIdentifier(c.name)) {
          locals.add(c.name.text);
        }
        if (
          c !== node &&
          (ts.isArrowFunction(c) || ts.isFunctionExpression(c) || ts.isFunctionDeclaration(c))
        ) {
          return;
        }
        ts.forEachChild(c, walk);
      };
      walk(node);
      return locals;
    };

    const isImmediateExitAfter = (stmt) => {
      const parent = stmt.parent;
      if (!parent || !ts.isBlock(parent)) return false;
      const idx = parent.statements.indexOf(stmt);
      if (idx < 0 || idx + 1 >= parent.statements.length) return false;
      const next = parent.statements[idx + 1];
      return ts.isBreakStatement(next) || ts.isReturnStatement(next);
    };

    const scanConcatInLoop = (n, loopLocalsStack) => {
      if (!n) return;
      const isLoop =
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n);
      if (isLoop) {
        const body = n.statement;
        const locals = collectLocalDecls(body);
        loopLocalsStack.push(locals);
        ts.forEachChild(n, (c) => scanConcatInLoop(c, loopLocalsStack));
        loopLocalsStack.pop();
        return;
      }
      if (
        loopLocalsStack.length > 0 &&
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left) &&
        ts.isCallExpression(n.right) &&
        ts.isPropertyAccessExpression(n.right.expression) &&
        n.right.expression.name.text === "concat" &&
        ts.isIdentifier(n.right.expression.expression) &&
        n.right.expression.expression.text === n.left.text
      ) {
        const varName = n.left.text;
        const isDeclaredInsideLoop = loopLocalsStack.some((set) => set.has(varName));
        const enclosingStmt = ts.isExpressionStatement(n.parent) ? n.parent : null;
        if (!isDeclaredInsideLoop && !(enclosingStmt && isImmediateExitAfter(enclosingStmt))) {
          push(
            "array-concat-in-loop",
            "high",
            n,
            `\`${varName} = ${varName}.concat(...)\` inside a loop copies the entire array on every iteration, degrading O(N) accumulation to O(N^2).`,
            `Mutate in place with \`${varName}.push(...)\` (or a nested push loop for large chunks).`,
          );
        }
      }
      ts.forEachChild(n, (c) => scanConcatInLoop(c, loopLocalsStack));
    };
    scanConcatInLoop(sf, []);
  }

  // -------------------------------------------------------------------------
  // Rule 48: array-splice-in-loop
  // Flags `arr.splice(...)` inside a loop without an immediate `break`/`return`
  // when `arr` is declared outside the loop, causing O(N^2) element shifting.
  // -------------------------------------------------------------------------
  if (/\.splice\s*\(/.test(sourceText)) {
    const collectLocalDecls = (node) => {
      const locals = new Set();
      const walk = (c) => {
        if (!c) return;
        if (ts.isVariableDeclaration(c) && ts.isIdentifier(c.name)) {
          locals.add(c.name.text);
        }
        if (
          c !== node &&
          (ts.isArrowFunction(c) || ts.isFunctionExpression(c) || ts.isFunctionDeclaration(c))
        ) {
          return;
        }
        ts.forEachChild(c, walk);
      };
      walk(node);
      return locals;
    };

    const hasExitInSameBlock = (node) => {
      let cur = node;
      while (cur && !ts.isStatement(cur)) cur = cur.parent;
      if (!cur || !cur.parent) return false;
      if (ts.isBlock(cur.parent)) {
        const stmts = cur.parent.statements;
        const idx = stmts.indexOf(cur);
        for (let i = idx + 1; i < stmts.length; i++) {
          if (ts.isBreakStatement(stmts[i]) || ts.isReturnStatement(stmts[i])) return true;
        }
      }
      return false;
    };

    const scanSpliceInLoop = (n, loopLocalsStack) => {
      if (!n) return;
      const isLoop =
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n);
      if (isLoop) {
        const locals = collectLocalDecls(n.statement);
        loopLocalsStack.push(locals);
        ts.forEachChild(n, (c) => scanSpliceInLoop(c, loopLocalsStack));
        loopLocalsStack.pop();
        return;
      }
      if (
        loopLocalsStack.length > 0 &&
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "splice" &&
        n.arguments.length >= 2
      ) {
        const recv = n.expression.expression;
        const rootId = ts.isIdentifier(recv) ? recv.text : null;
        const isDeclaredInsideLoop = rootId
          ? loopLocalsStack.some((set) => set.has(rootId))
          : false;
        // Skip `splice(0, arr.length)` full-clear idioms
        const isFullClear =
          ts.isNumericLiteral(n.arguments[0]) &&
          Number(n.arguments[0].text) === 0 &&
          n.arguments.length === 2 &&
          ts.isPropertyAccessExpression(n.arguments[1]) &&
          n.arguments[1].name.text === "length" &&
          n.arguments[1].expression.getText(sf) === recv.getText(sf);
        if (!isDeclaredInsideLoop && !isFullClear && !hasExitInSameBlock(n)) {
          push(
            "array-splice-in-loop",
            "high",
            n,
            `\`${recv.getText(sf)}.splice(...)\` inside a loop shifts all trailing elements on every iteration, causing O(N^2) work.`,
            "Compact in place with a two-pointer write index (`arr[write++] = arr[read]; arr.length = write`) or build a filtered array in one pass.",
          );
        }
      }
      ts.forEachChild(n, (c) => scanSpliceInLoop(c, loopLocalsStack));
    };
    scanSpliceInLoop(sf, []);
  }

  // -------------------------------------------------------------------------
  // Rule 49: unconditional-structured-clone-before-guard (Next.js #103639)
  // Flags `const x = structuredClone(...)` / `JSON.parse(JSON.stringify(...))`
  // followed in the same block by an early-exit `if (...) return/throw` that
  // never references `x`.
  // -------------------------------------------------------------------------
  if (/\bstructuredClone\s*\(|JSON\.parse\s*\(\s*JSON\.stringify\s*\(/.test(sourceText)) {
    const isDeepCloneExpr = (expr) => {
      if (!expr || !ts.isCallExpression(expr)) return false;
      if (ts.isIdentifier(expr.expression) && expr.expression.text === "structuredClone") {
        return true;
      }
      if (
        ts.isPropertyAccessExpression(expr.expression) &&
        ts.isIdentifier(expr.expression.expression) &&
        expr.expression.expression.text === "JSON" &&
        expr.expression.name.text === "parse" &&
        expr.arguments.length === 1 &&
        ts.isCallExpression(expr.arguments[0]) &&
        ts.isPropertyAccessExpression(expr.arguments[0].expression) &&
        ts.isIdentifier(expr.arguments[0].expression.expression) &&
        expr.arguments[0].expression.expression.text === "JSON" &&
        expr.arguments[0].expression.name.text === "stringify"
      ) {
        return true;
      }
      return false;
    };

    const alwaysExits = (stmt) => {
      if (!stmt) return false;
      if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
      if (ts.isBlock(stmt) && stmt.statements.length > 0) {
        const last = stmt.statements[stmt.statements.length - 1];
        return ts.isReturnStatement(last) || ts.isThrowStatement(last);
      }
      return false;
    };

    const scanCloneGuards = (node) => {
      if (ts.isBlock(node) && node.statements.length >= 2) {
        const stmts = node.statements;
        for (let i = 0; i < stmts.length - 1; i++) {
          const st = stmts[i];
          if (!ts.isVariableStatement(st) || st.declarationList.declarations.length !== 1) continue;
          const decl = st.declarationList.declarations[0];
          if (
            !ts.isIdentifier(decl.name) ||
            !decl.initializer ||
            !isDeepCloneExpr(decl.initializer)
          ) {
            continue;
          }
          const varName = decl.name.text;
          const idRe = new RegExp(`\\b${varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
          for (let j = i + 1; j < stmts.length; j++) {
            const next = stmts[j];
            if (ts.isIfStatement(next) && !next.elseStatement && alwaysExits(next.thenStatement)) {
              if (!idRe.test(next.getText(sf))) {
                push(
                  "unconditional-structured-clone-before-guard",
                  "medium",
                  decl.initializer,
                  `Deep clone \`${varName}\` runs before an early-exit guard that never uses it.`,
                  "Move the `structuredClone(...)` call after all early-return guards so fast-path exits do zero cloning.",
                );
                break;
              }
            }
            if (idRe.test(next.getText(sf))) break;
          }
        }
      }
      ts.forEachChild(node, scanCloneGuards);
    };
    scanCloneGuards(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 50: buffer-alloc-zero-fill-before-overwrite (Next.js #103969)
  // Flags `const buf = Buffer.alloc(dynamicLen)` when a subsequent loop in the
  // same block overwrites `buf` via `buf.set(..., offset)` or `.copy(buf, offset)`.
  // -------------------------------------------------------------------------
  if (/\bBuffer\.alloc\s*\(/.test(sourceText)) {
    const scanBufferAlloc = (node) => {
      if (ts.isBlock(node) && node.statements.length >= 2) {
        const stmts = node.statements;
        for (let i = 0; i < stmts.length - 1; i++) {
          const st = stmts[i];
          if (!ts.isVariableStatement(st) || st.declarationList.declarations.length !== 1) continue;
          const decl = st.declarationList.declarations[0];
          if (
            !ts.isIdentifier(decl.name) ||
            !decl.initializer ||
            !ts.isCallExpression(decl.initializer)
          ) {
            continue;
          }
          const call = decl.initializer;
          if (
            !ts.isPropertyAccessExpression(call.expression) ||
            !ts.isIdentifier(call.expression.expression) ||
            call.expression.expression.text !== "Buffer" ||
            call.expression.name.text !== "alloc" ||
            call.arguments.length !== 1 ||
            (!ts.isIdentifier(call.arguments[0]) &&
              !ts.isPropertyAccessExpression(call.arguments[0]))
          ) {
            continue;
          }
          const bufName = decl.name.text;
          const escBuf = bufName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const overwriteRe = new RegExp(
            `(?:\\b${escBuf}\\.set\\s*\\(|\\.copy\\s*\\(\\s*${escBuf}\\b)`,
          );
          const offsetAdvanceRe = /\+=\s*[\w$.[\]!]+(?:\.(?:byteLength|length))\b/;
          const readBeforeRe = new RegExp(`\\b${escBuf}\\b`);
          for (let j = i + 1; j < Math.min(stmts.length, i + 5); j++) {
            const next = stmts[j];
            if (isLoopStatement(next)) {
              const loopText = next.getText(sf);
              if (
                overwriteRe.test(loopText) &&
                offsetAdvanceRe.test(loopText) &&
                !/\bcontinue\b/.test(loopText)
              ) {
                push(
                  "buffer-alloc-zero-fill-before-overwrite",
                  "medium",
                  call,
                  `\`Buffer.alloc(${call.arguments[0].getText(sf)})\` zero-fills memory immediately before a chunk-copy loop overwrites it.`,
                  "Use `Buffer.allocUnsafe(totalLength)` when every byte is overwritten by the chunk-copy loop, and add a 1-chunk passthrough (`if (chunks.length === 1) return chunks[0]`).",
                );
              }
              break;
            }
            if (readBeforeRe.test(next.getText(sf))) break;
          }
        }
      }
      ts.forEachChild(node, scanBufferAlloc);
    };
    scanBufferAlloc(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 51: unconditional-decode-uri-in-loop (Next.js #103709)
  // Flags `decodeURIComponent(x)` / `decodeURI(x)` inside a loop without a
  // `%` fast-path guard (`includes('%')` / `indexOf('%')`).
  // -------------------------------------------------------------------------
  if (/\bdecodeURI(?:Component)?\s*\(/.test(sourceText)) {
    const PERCENT_GUARD_RE =
      /\.includes\s*\(\s*["'`]%["'`]\s*\)|\.indexOf\s*\(\s*["'`]%["'`]\s*\)|\/%\/\.test\s*\(|===\s*(?:37|0x25)\b/;
    const scanDecodeInLoop = (n, loopNode, fnNode) => {
      const nextFn =
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n)
          ? n
          : fnNode;

      let nextLoop = loopNode;
      if (isLoopStatement(n)) {
        nextLoop = n;
      } else if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        LOOP_HOFS.has(n.expression.name.text) &&
        n.arguments.length >= 1 &&
        (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0]))
      ) {
        // Scan the callback body with `n` as the enclosing loop
        ts.forEachChild(n.expression, (c) => scanDecodeInLoop(c, loopNode, nextFn));
        scanDecodeInLoop(n.arguments[0], n, nextFn);
        for (let a = 1; a < n.arguments.length; a++) {
          scanDecodeInLoop(n.arguments[a], loopNode, nextFn);
        }
        return;
      }

      if (
        nextLoop &&
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        (n.expression.text === "decodeURIComponent" || n.expression.text === "decodeURI") &&
        n.arguments.length >= 1 &&
        !ts.isStringLiteral(n.arguments[0]) &&
        !ts.isNoSubstitutionTemplateLiteral(n.arguments[0])
      ) {
        // Skip early-return inside a non-HOF loop (executes at most once on match)
        let isSingleReturnInForLoop = false;
        if (isLoopStatement(nextLoop)) {
          let cur = n.parent;
          while (cur && cur !== nextLoop) {
            if (ts.isReturnStatement(cur)) {
              isSingleReturnInForLoop = true;
              break;
            }
            if (
              ts.isArrowFunction(cur) ||
              ts.isFunctionExpression(cur) ||
              ts.isFunctionDeclaration(cur)
            ) {
              break;
            }
            cur = cur.parent;
          }
        }
        const loopText = nextLoop.getText(sf);
        const fnText = nextFn ? nextFn.getText(sf) : "";
        if (
          !isSingleReturnInForLoop &&
          !PERCENT_GUARD_RE.test(loopText) &&
          !PERCENT_GUARD_RE.test(fnText)
        ) {
          push(
            "unconditional-decode-uri-in-loop",
            "medium",
            n,
            `\`${n.expression.text}(...)\` runs unconditionally inside a loop without a \`%\` fast-path check.`,
            "Guard with `val.includes('%') ? decodeURIComponent(val) : val` so ASCII segments skip V8's percent-decoding builtin.",
          );
        }
      }

      ts.forEachChild(n, (c) => scanDecodeInLoop(c, nextLoop, nextFn));
    };
    scanDecodeInLoop(sf, null, null);
  }

  // -------------------------------------------------------------------------
  // Rule 52: flush-headers-before-write (Next.js #103710)
  // Flags synchronous `res.flushHeaders()` immediately followed in the same
  // block (no `await` in between) by `res.write(...)` or `res.end(...)`.
  // -------------------------------------------------------------------------
  if (/\.flushHeaders\s*\(/.test(sourceText)) {
    const containsAwait = (node) => {
      let found = false;
      const walk = (c) => {
        if (found) return;
        if (ts.isAwaitExpression(c)) {
          found = true;
          return;
        }
        if (ts.isArrowFunction(c) || ts.isFunctionExpression(c) || ts.isFunctionDeclaration(c)) {
          return;
        }
        ts.forEachChild(c, walk);
      };
      walk(node);
      return found;
    };

    const scanFlushHeaders = (node) => {
      if (ts.isBlock(node) && node.statements.length >= 2) {
        const stmts = node.statements;
        for (let i = 0; i < stmts.length - 1; i++) {
          const st = stmts[i];
          if (!ts.isExpressionStatement(st) || !ts.isCallExpression(st.expression)) continue;
          const call = st.expression;
          if (
            !ts.isPropertyAccessExpression(call.expression) ||
            call.expression.name.text !== "flushHeaders" ||
            call.arguments.length !== 0
          ) {
            continue;
          }
          const recvText = call.expression.expression.getText(sf);
          const escRecv = recvText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const writeRe = new RegExp(`\\b${escRecv}\\.(?:write|end)\\s*\\(`);
          for (let j = i + 1; j < stmts.length; j++) {
            const next = stmts[j];
            if (containsAwait(next) || ts.isReturnStatement(next) || ts.isThrowStatement(next)) {
              break;
            }
            if (writeRe.test(next.getText(sf))) {
              push(
                "flush-headers-before-write",
                "medium",
                call,
                `\`${recvText}.flushHeaders()\` runs synchronously right before \`${recvText}.write()/end()\`, forcing an extra header syscall instead of coalescing headers with the first chunk.`,
                "Remove the eager `flushHeaders()` call before synchronous writes so Node coalesces the status line, headers, and first body chunk into one write.",
              );
              break;
            }
          }
        }
      }
      ts.forEachChild(node, scanFlushHeaders);
    };
    scanFlushHeaders(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 53: text-encoder-alloc-in-function (Next.js #103969)
  // Flags `new TextEncoder()` allocated inside a function body instead of
  // hoisted to module scope (TextEncoder is stateless per WHATWG spec).
  // -------------------------------------------------------------------------
  if (/\bnew\s+TextEncoder\s*\(/.test(sourceText)) {
    const scanTextEncoder = (n, inFn, inCtor) => {
      const isCtor = ts.isConstructorDeclaration(n);
      const isFn =
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n) ||
        ts.isGetAccessorDeclaration(n) ||
        ts.isSetAccessorDeclaration(n);
      const nextInFn = inFn || isFn;
      const nextInCtor = inCtor || isCtor;

      if (
        nextInFn &&
        !nextInCtor &&
        ts.isNewExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === "TextEncoder" &&
        (!n.arguments || n.arguments.length === 0)
      ) {
        // Skip lazy module-level singleton assignments (`if (!enc) enc = new TextEncoder()`, `enc ??= new TextEncoder()`, `this.enc = new TextEncoder()`)
        const p = n.parent;
        const isLazyCacheAssign =
          ts.isBinaryExpression(p) &&
          (p.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
            p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
            p.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken) &&
          (ts.isIdentifier(p.left) || ts.isPropertyAccessExpression(p.left));
        if (!isLazyCacheAssign) {
          push(
            "text-encoder-alloc-in-function",
            "medium",
            n,
            "`new TextEncoder()` is allocated inside a function body on every call; `TextEncoder` is stateless and can be shared.",
            "Hoist `const encoder = new TextEncoder()` to module scope and reuse it across calls.",
          );
        }
      }

      ts.forEachChild(n, (c) => scanTextEncoder(c, nextInFn, nextInCtor));
    };
    scanTextEncoder(sf, false, false);
  }

  // -------------------------------------------------------------------------
  // Rule 54: object-values-find-in-loop (Vite #24478 9ec2b96)
  // Flags `Object.values(obj).find(...)` / `Object.entries(obj).find(...)` /
  // `Object.keys(obj).find(...)` (or `.findIndex`/`.some`/`.filter`) inside a
  // loop when `obj` is loop-invariant, causing O(N*M) scans + allocations.
  // -------------------------------------------------------------------------
  if (
    /\bObject\.(?:values|entries|keys)\s*\(/.test(sourceText) &&
    /\.(?:find|findIndex|some|filter)\s*\(/.test(sourceText)
  ) {
    const OBJ_ARRAY_METHODS = new Set(["values", "entries", "keys"]);
    const LINEAR_SCAN_METHODS = new Set(["find", "findIndex", "some", "filter"]);

    const isLoopStmt = (n) =>
      ts.isForStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n);

    const collectBindingNames = (nameNode, out) => {
      if (!nameNode) return;
      if (ts.isIdentifier(nameNode)) {
        out.add(nameNode.text);
      } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
        for (const el of nameNode.elements) {
          if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
        }
      }
    };

    const collectLocalVars = (node, out) => {
      if (!node) return;
      if (ts.isVariableDeclaration(node)) {
        collectBindingNames(node.name, out);
      }
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node)
      ) {
        return;
      }
      ts.forEachChild(node, (c) => collectLocalVars(c, out));
    };

    const getRootIdentifier = (expr) => {
      let cur = expr;
      while (cur) {
        if (
          ts.isParenthesizedExpression(cur) ||
          ts.isAsExpression(cur) ||
          ts.isNonNullExpression(cur)
        ) {
          cur = cur.expression;
        } else if (ts.isPropertyAccessExpression(cur)) {
          cur = cur.expression;
        } else if (ts.isElementAccessExpression(cur)) {
          cur = cur.expression;
        } else {
          break;
        }
      }
      return cur && ts.isIdentifier(cur) ? cur.text : null;
    };

    const scanObjValuesInLoop = (n, loopLocals) => {
      if (!n) return;

      if (isLoopStmt(n)) {
        const nextLocals = new Set(loopLocals ?? []);
        if (ts.isForOfStatement(n) || ts.isForInStatement(n)) {
          if (ts.isVariableDeclarationList(n.initializer)) {
            for (const d of n.initializer.declarations) collectBindingNames(d.name, nextLocals);
          } else if (ts.isIdentifier(n.initializer)) {
            nextLocals.add(n.initializer.text);
          }
        } else if (
          ts.isForStatement(n) &&
          n.initializer &&
          ts.isVariableDeclarationList(n.initializer)
        ) {
          for (const d of n.initializer.declarations) collectBindingNames(d.name, nextLocals);
        }
        collectLocalVars(n.statement, nextLocals);
        ts.forEachChild(n.statement, (c) => scanObjValuesInLoop(c, nextLocals));
        return;
      }

      if (
        loopLocals &&
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        LINEAR_SCAN_METHODS.has(n.expression.name.text) &&
        ts.isCallExpression(n.expression.expression) &&
        ts.isPropertyAccessExpression(n.expression.expression.expression) &&
        ts.isIdentifier(n.expression.expression.expression.expression) &&
        n.expression.expression.expression.expression.text === "Object" &&
        OBJ_ARRAY_METHODS.has(n.expression.expression.expression.name.text) &&
        n.expression.expression.arguments.length === 1
      ) {
        const objArg = n.expression.expression.arguments[0];
        const rootId = getRootIdentifier(objArg);
        if (rootId && !loopLocals.has(rootId)) {
          const objMethod = n.expression.expression.expression.name.text;
          const scanMethod = n.expression.name.text;
          push(
            "object-values-find-in-loop",
            "high",
            n,
            `\`Object.${objMethod}(${objArg.getText(sf)}).${scanMethod}(...)\` inside a loop allocates a full array and linearly scans \`${objArg.getText(sf)}\` on every iteration (O(N*M)).`,
            "Build a `Map` index once before the loop and look up entries in O(1).",
          );
        }
      }

      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        LOOP_HOFS.has(n.expression.name.text) &&
        n.arguments.length >= 1 &&
        (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0]))
      ) {
        // First scan the receiver in the current loop context
        scanObjValuesInLoop(n.expression.expression, loopLocals);
        const cb = n.arguments[0];
        const nextLocals = new Set(loopLocals ?? []);
        for (const p of cb.parameters) collectBindingNames(p.name, nextLocals);
        collectLocalVars(cb.body, nextLocals);
        scanObjValuesInLoop(cb.body, nextLocals);
        return;
      }

      // Reset loop context on nested non-loop function boundaries
      if (
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n)
      ) {
        ts.forEachChild(n, (c) => scanObjValuesInLoop(c, null));
        return;
      }

      ts.forEachChild(n, (c) => scanObjValuesInLoop(c, loopLocals));
    };
    scanObjValuesInLoop(sf, null);
  }

  // -------------------------------------------------------------------------
  // Rule 55: promise-listener-leak-on-settle (Vite #23922 8109efd)
  // Flags `new Promise((res, rej) => { target.addEventListener('a', ...); target.addEventListener('b', ...); })`
  // when competing listeners are registered on the same target without `removeEventListener`
  // or `{ signal }`, leaking the losing listener and closure on settle.
  // -------------------------------------------------------------------------
  if (/\bnew\s+Promise\b/.test(sourceText) && /\.addEventListener\s*\(/.test(sourceText)) {
    const ONE_SHOT_SETTLE_EVENTS = new Set([
      "load",
      "error",
      "abort",
      "success",
      "complete",
      "finish",
      "end",
      "open",
      "close",
      "cancel",
      "timeout",
      "ended",
      "canplay",
      "loadedmetadata",
      "loadeddata",
    ]);

    const hasSignalOption = (arg) => {
      if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
      return arg.properties.some(
        (p) =>
          (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
          p.name &&
          p.name.getText(sf) === "signal",
      );
    };

    const hasOnceTrueOption = (arg) => {
      if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
      return arg.properties.some(
        (p) =>
          ts.isPropertyAssignment(p) &&
          p.name &&
          p.name.getText(sf) === "once" &&
          p.initializer.kind === ts.SyntaxKind.TrueKeyword,
      );
    };

    const scanPromiseListeners = (n) => {
      if (!n) return;
      if (
        ts.isNewExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === "Promise" &&
        n.arguments &&
        n.arguments.length >= 1 &&
        (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0]))
      ) {
        const execBody = n.arguments[0].body;
        const addedByTarget = new Map(); // recv -> Map<eventName, { node, once }>
        const removedTargets = new Set();

        const inspectExec = (c) => {
          if (!c) return;
          if (ts.isCallExpression(c) && ts.isPropertyAccessExpression(c.expression)) {
            const method = c.expression.name.text;
            const recv = c.expression.expression.getText(sf);
            if (method === "addEventListener" && c.arguments.length >= 2) {
              const evArg = c.arguments[0];
              const optsArg = c.arguments[2];
              if (
                (ts.isStringLiteral(evArg) || ts.isNoSubstitutionTemplateLiteral(evArg)) &&
                ONE_SHOT_SETTLE_EVENTS.has(evArg.text) &&
                !hasSignalOption(optsArg)
              ) {
                let map = addedByTarget.get(recv);
                if (!map) {
                  map = new Map();
                  addedByTarget.set(recv, map);
                }
                if (!map.has(evArg.text)) {
                  map.set(evArg.text, { node: c, once: hasOnceTrueOption(optsArg) });
                }
              }
            } else if (method === "removeEventListener") {
              removedTargets.add(recv);
            }
          }
          ts.forEachChild(c, inspectExec);
        };
        inspectExec(execBody);

        for (const [recv, events] of addedByTarget.entries()) {
          if (events.size < 2 || removedTargets.has(recv)) continue;
          // Skip intentional persistent 'close' handler paired with `{ once: true }` 'open'
          if (
            events.size === 2 &&
            events.has("open") &&
            events.has("close") &&
            events.get("open").once &&
            !events.get("close").once
          ) {
            continue;
          }
          const evList = [...events.keys()].map((e) => `'${e}'`).join(", ");
          const firstNode = events.values().next().value.node;
          push(
            "promise-listener-leak-on-settle",
            "high",
            firstNode,
            `\`new Promise\` registers competing listeners (${evList}) on \`${recv}\` without \`removeEventListener\` or an \`AbortSignal\`; once one event settles the Promise, the other listener and its closure leak.`,
            "Remove both listeners in a shared `onSettle` handler (or pass `{ signal: controller.signal }` and abort on settle).",
          );
        }
      }
      ts.forEachChild(n, scanPromiseListeners);
    };
    scanPromiseListeners(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 56: live-html-collection-scan-in-loop (Vite #23510 cf5c028)
  // Flags scanning a `getElementsByTagName` / `getElementsByClassName` /
  // `getElementsByName` / `querySelectorAll` result inside an enclosing loop,
  // or calling `getElementsByTagName` / `getElementsByClassName` inside a loop.
  // -------------------------------------------------------------------------
  if (
    /\.(?:getElementsByTagName|getElementsByClassName|getElementsByName|querySelectorAll)\s*\(/.test(
      sourceText,
    )
  ) {
    const LIVE_COLLECTION_METHODS = new Set([
      "getElementsByTagName",
      "getElementsByClassName",
      "getElementsByName",
    ]);
    const ALL_DOM_COLLECTION_METHODS = new Set([...LIVE_COLLECTION_METHODS, "querySelectorAll"]);

    const domCollectionVars = new Map(); // varName -> loopDepth where declared
    const isLoopStmt = (n) =>
      ts.isForStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n);

    const collectDomVars = (n, depth) => {
      if (!n) return;
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        ts.isCallExpression(n.initializer) &&
        ts.isPropertyAccessExpression(n.initializer.expression) &&
        ALL_DOM_COLLECTION_METHODS.has(n.initializer.expression.name.text)
      ) {
        domCollectionVars.set(n.name.text, depth);
      }
      if (isLoopStmt(n)) {
        ts.forEachChild(n, (c) => collectDomVars(c, depth + 1));
        return;
      }
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        LOOP_HOFS.has(n.expression.name.text) &&
        n.arguments.length >= 1 &&
        (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0]))
      ) {
        collectDomVars(n.expression.expression, depth);
        collectDomVars(n.arguments[0].body, depth + 1);
        return;
      }
      ts.forEachChild(n, (c) => collectDomVars(c, depth));
    };
    collectDomVars(sf, 0);

    const referencesOuterDomVarLength = (node, currentDepth) => {
      if (!node) return null;
      let hit = null;
      const walk = (c) => {
        if (!c || hit) return;
        if (
          ts.isPropertyAccessExpression(c) &&
          c.name.text === "length" &&
          ts.isIdentifier(c.expression) &&
          domCollectionVars.has(c.expression.text) &&
          domCollectionVars.get(c.expression.text) < currentDepth
        ) {
          hit = c.expression.text;
          return;
        }
        ts.forEachChild(c, walk);
      };
      walk(node);
      return hit;
    };

    const scanDomCollections = (n, loopDepth) => {
      if (!n) return;

      if (loopDepth >= 1) {
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          LIVE_COLLECTION_METHODS.has(n.expression.name.text)
        ) {
          push(
            "live-html-collection-scan-in-loop",
            "high",
            n,
            `\`${n.expression.name.text}(...)\` inside a loop repeatedly queries a live HTMLCollection on every iteration.`,
            "Query the DOM once outside the loop and index the needed attribute (e.g. `href`, `id`) into a `Set` or `Map`.",
          );
        } else if (
          ts.isForOfStatement(n) &&
          ts.isIdentifier(n.expression) &&
          domCollectionVars.has(n.expression.text) &&
          domCollectionVars.get(n.expression.text) < loopDepth
        ) {
          push(
            "live-html-collection-scan-in-loop",
            "high",
            n,
            `Iterating DOM collection \`${n.expression.text}\` inside an enclosing loop causes O(N*M) DOM traversals.`,
            "Index the DOM collection once into a `Set` or `Map` before the outer loop.",
          );
          return;
        } else if (ts.isForStatement(n)) {
          const domVar =
            referencesOuterDomVarLength(n.initializer, loopDepth) ??
            referencesOuterDomVarLength(n.condition, loopDepth);
          if (domVar) {
            push(
              "live-html-collection-scan-in-loop",
              "high",
              n,
              `Scanning DOM collection \`${domVar}\` inside an enclosing loop causes O(N*M) DOM traversals (and re-walks live HTMLCollections after mutations).`,
              "Index the DOM collection once into a `Set` or `Map` before the outer loop.",
            );
            return;
          }
        }
      }

      if (isLoopStmt(n)) {
        ts.forEachChild(n, (c) => scanDomCollections(c, loopDepth + 1));
        return;
      }

      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        LOOP_HOFS.has(n.expression.name.text) &&
        n.arguments.length >= 1 &&
        (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0]))
      ) {
        scanDomCollections(n.expression.expression, loopDepth);
        scanDomCollections(n.arguments[0].body, loopDepth + 1);
        return;
      }

      if (
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n)
      ) {
        ts.forEachChild(n, (c) => scanDomCollections(c, 0));
        return;
      }

      ts.forEachChild(n, (c) => scanDomCollections(c, loopDepth));
    };
    scanDomCollections(sf, 0);
  }

  // -------------------------------------------------------------------------
  // Rule 57: descriptor-roundtrip-clone (Vite #24239 181a3a7)
  // Flags `Object.defineProperties(..., Object.getOwnPropertyDescriptors(...))`
  // or `Object.create(..., Object.getOwnPropertyDescriptors(...))` (including
  // spread `{ ...Object.getOwnPropertyDescriptors(...) }`), which allocates a
  // descriptor object per property and round-trips through `defineProperties`.
  // -------------------------------------------------------------------------
  if (/\bObject\.getOwnPropertyDescriptors\s*\(/.test(sourceText)) {
    const isGetOwnPropDescsCall = (expr) => {
      let cur = expr;
      while (cur && (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur))) {
        cur = cur.expression;
      }
      return (
        cur &&
        ts.isCallExpression(cur) &&
        ts.isPropertyAccessExpression(cur.expression) &&
        ts.isIdentifier(cur.expression.expression) &&
        cur.expression.expression.text === "Object" &&
        cur.expression.name.text === "getOwnPropertyDescriptors"
      );
    };

    const containsGetOwnPropDescs = (expr) => {
      if (!expr) return false;
      let cur = expr;
      while (cur && (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur))) {
        cur = cur.expression;
      }
      if (isGetOwnPropDescsCall(cur)) return true;
      if (ts.isConditionalExpression(cur)) {
        return containsGetOwnPropDescs(cur.whenTrue) || containsGetOwnPropDescs(cur.whenFalse);
      }
      if (ts.isObjectLiteralExpression(cur)) {
        return cur.properties.some(
          (p) => ts.isSpreadAssignment(p) && containsGetOwnPropDescs(p.expression),
        );
      }
      return false;
    };

    const scanDescriptorRoundtrip = (n) => {
      if (!n) return;
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === "Object" &&
        (n.expression.name.text === "defineProperties" || n.expression.name.text === "create") &&
        n.arguments.length >= 2 &&
        containsGetOwnPropDescs(n.arguments[1])
      ) {
        push(
          "descriptor-roundtrip-clone",
          "medium",
          n,
          `\`Object.${n.expression.name.text}(..., Object.getOwnPropertyDescriptors(...))\` allocates a descriptor object for every own key before re-defining it.`,
          "Iterate `Reflect.ownKeys(src)` and assign standard data properties directly (falling back to `Object.defineProperty` only for accessors or non-enumerable/non-writable keys), or use `{ ...src }` when descriptors are not required.",
        );
      }
      ts.forEachChild(n, scanDescriptorRoundtrip);
    };
    scanDescriptorRoundtrip(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 58: set-from-array-in-loop (Excalidraw #12180 84e3f5a4, #12183 74423812)
  // Flags rebuilding `new Set(outer)` / `new Map(outer)` (or `.map()` /
  // `Array.from(outer, ...)` / `Object.keys|values|entries(outer)`) inside a
  // loop when `outer` is loop-invariant and the Set/Map is only read (`.has` /
  // `.get` / `.size`) without mutation or escape — turning O(N) into O(N*M).
  // -------------------------------------------------------------------------
  if (/\bnew\s+(?:Set|Map)\s*\(/.test(sourceText)) {
    const ITER_LOOP_HOFS = new Set([
      "forEach",
      "map",
      "filter",
      "reduce",
      "reduceRight",
      "some",
      "every",
      "find",
      "findIndex",
      "flatMap",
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
    const READONLY_COLLECTION_PROPS = new Set(["has", "get", "size"]);

    const unwrapParens = (expr) => {
      let cur = expr;
      while (cur && (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur))) {
        cur = cur.expression;
      }
      return cur;
    };

    const extractCollectionSourceIdent = (arg) => {
      const cur = unwrapParens(arg);
      if (!cur) return null;
      if (ts.isIdentifier(cur)) return cur.text;
      if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
        const recv = unwrapParens(cur.expression.expression);
        const method = cur.expression.name.text;
        if (
          ts.isIdentifier(recv) &&
          (method === "map" ||
            method === "filter" ||
            method === "keys" ||
            method === "values" ||
            method === "entries")
        ) {
          return recv.text;
        }
        if (
          ts.isIdentifier(recv) &&
          ((recv.text === "Array" && method === "from") ||
            (recv.text === "Object" &&
              (method === "keys" || method === "values" || method === "entries"))) &&
          cur.arguments.length >= 1
        ) {
          const first = unwrapParens(cur.arguments[0]);
          if (ts.isIdentifier(first)) return first.text;
        }
      }
      return null;
    };

    const collectDeclaredInNode = (root) => {
      const names = new Set();
      const addBinding = (binding) => {
        if (!binding) return;
        if (ts.isIdentifier(binding)) {
          names.add(binding.text);
        } else if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
          for (const el of binding.elements) {
            if (ts.isBindingElement(el)) addBinding(el.name);
          }
        }
      };
      const walk = (node) => {
        if (!node) return;
        if (ts.isVariableDeclaration(node)) addBinding(node.name);
        else if (ts.isParameter(node)) addBinding(node.name);
        else if (ts.isFunctionDeclaration(node) && node.name) names.add(node.name.text);
        ts.forEachChild(node, walk);
      };
      walk(root);
      return names;
    };

    const isIdentMutatedInNode = (root, identName) => {
      let mutated = false;
      const walk = (node) => {
        if (!node || mutated) return;
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
          ts.isIdentifier(node.left) &&
          node.left.text === identName
        ) {
          mutated = true;
          return;
        }
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === identName &&
          MUTATING_METHODS.has(node.expression.name.text)
        ) {
          mutated = true;
          return;
        }
        ts.forEachChild(node, walk);
      };
      walk(root);
      return mutated;
    };

    const isReadOnlyNonEscapingVar = (loopNode, declNode, varName) => {
      let readOnlyHits = 0;
      let unsafeUse = false;
      const walk = (node) => {
        if (!node || unsafeUse) return;
        if (node === declNode.name) return;
        if (ts.isIdentifier(node) && node.text === varName) {
          const parent = node.parent;
          if (
            parent &&
            ts.isPropertyAccessExpression(parent) &&
            parent.expression === node &&
            READONLY_COLLECTION_PROPS.has(parent.name.text)
          ) {
            readOnlyHits += 1;
            return;
          }
          // Skip property name position (`obj.s`)
          if (parent && ts.isPropertyAccessExpression(parent) && parent.name === node) {
            return;
          }
          unsafeUse = true;
          return;
        }
        ts.forEachChild(node, walk);
      };
      walk(loopNode);
      return !unsafeUse && readOnlyHits > 0;
    };

    const scanSetInLoop = (n, loopStack) => {
      if (!n) return;
      if (
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n)
      ) {
        ts.forEachChild(n, (c) => scanSetInLoop(c, [...loopStack, n]));
        return;
      }
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ITER_LOOP_HOFS.has(n.expression.name.text) &&
        n.arguments.length >= 1 &&
        (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0]))
      ) {
        const cb = n.arguments[0];
        scanSetInLoop(n.expression, loopStack);
        scanSetInLoop(cb, [...loopStack, cb]);
        for (let i = 1; i < n.arguments.length; i++) {
          scanSetInLoop(n.arguments[i], loopStack);
        }
        return;
      }
      if (
        loopStack.length > 0 &&
        ts.isNewExpression(n) &&
        ts.isIdentifier(n.expression) &&
        (n.expression.text === "Set" || n.expression.text === "Map") &&
        n.arguments &&
        n.arguments.length === 1
      ) {
        const srcName = extractCollectionSourceIdent(n.arguments[0]);
        const innerLoop = loopStack[loopStack.length - 1];
        if (srcName) {
          const declaredInLoop = loopStack.some((lp) => collectDeclaredInNode(lp).has(srcName));
          if (!declaredInLoop && !isIdentMutatedInNode(innerLoop, srcName)) {
            const parent = n.parent;
            const isInlineRead =
              parent &&
              ts.isPropertyAccessExpression(parent) &&
              parent.expression === n &&
              READONLY_COLLECTION_PROPS.has(parent.name.text);
            const isReadOnlyLocal =
              parent &&
              ts.isVariableDeclaration(parent) &&
              parent.initializer === n &&
              ts.isIdentifier(parent.name) &&
              isReadOnlyNonEscapingVar(innerLoop, parent, parent.name.text);

            if (isInlineRead || isReadOnlyLocal) {
              push(
                "set-from-array-in-loop",
                "high",
                n,
                `\`new ${n.expression.text}(${srcName}...)\` rebuilds a lookup collection on every loop iteration from a loop-invariant source (O(N * M)).`,
                `Hoist \`new ${n.expression.text}(...)\` before the loop (or cache it in a WeakMap keyed by \`${srcName}\`) so each iteration does O(1) lookup.`,
              );
            }
          }
        }
      }
      ts.forEachChild(n, (c) => scanSetInLoop(c, loopStack));
    };
    scanSetInLoop(sf, []);
  }

  // -------------------------------------------------------------------------
  // Rule 59: object-spread-accumulate-in-loop (Excalidraw #12692 2c3dcc06)
  // Flags `acc = { ...acc, ... }` inside a `for`/`for..of`/`for..in`/`while`
  // loop where `acc` is declared outside the loop and the branch does not
  // immediately exit (`break`/`return`). Copies all keys on every iteration -> O(N^2).
  // -------------------------------------------------------------------------
  if (/\{\s*\.\.\./.test(sourceText)) {
    const collectLoopDecls = (root) => {
      const names = new Set();
      const addBinding = (b) => {
        if (!b) return;
        if (ts.isIdentifier(b)) names.add(b.text);
        else if (ts.isObjectBindingPattern(b) || ts.isArrayBindingPattern(b)) {
          for (const el of b.elements) if (ts.isBindingElement(el)) addBinding(el.name);
        }
      };
      const walk = (node) => {
        if (!node) return;
        if (ts.isVariableDeclaration(node)) addBinding(node.name);
        ts.forEachChild(node, walk);
      };
      walk(root);
      return names;
    };

    const isSingleShotBranch = (stmt) => {
      if (!stmt || !stmt.parent || !ts.isBlock(stmt.parent)) return false;
      const stmts = stmt.parent.statements;
      const idx = stmts.indexOf(stmt);
      if (idx === -1) return false;
      for (let i = idx + 1; i < stmts.length; i++) {
        if (ts.isBreakStatement(stmts[i]) || ts.isReturnStatement(stmts[i])) return true;
      }
      return false;
    };

    const scanObjectSpreadLoop = (n, loopStack) => {
      if (!n) return;
      if (
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n)
      ) {
        ts.forEachChild(n, (c) => scanObjectSpreadLoop(c, [...loopStack, n]));
        return;
      }
      if (ts.isFunctionLike(n) && !ts.isSourceFile(n)) {
        // Reset loop stack inside nested function boundaries
        ts.forEachChild(n, (c) => scanObjectSpreadLoop(c, []));
        return;
      }
      if (
        loopStack.length > 0 &&
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left) &&
        ts.isObjectLiteralExpression(n.right)
      ) {
        const accName = n.left.text;
        const spreadsSelf = n.right.properties.some(
          (p) =>
            ts.isSpreadAssignment(p) &&
            ts.isIdentifier(p.expression) &&
            p.expression.text === accName,
        );
        // Require a growing key set: either a computed property `[k]: v` or a second
        // spread `...other`. Updating fixed static fields (`{ ...totals, count: x }`)
        // is O(1) keys per iteration, not O(N^2).
        const growsKeySet = n.right.properties.some(
          (p) =>
            (ts.isPropertyAssignment(p) && ts.isComputedPropertyName(p.name)) ||
            (ts.isSpreadAssignment(p) &&
              !(ts.isIdentifier(p.expression) && p.expression.text === accName)),
        );
        if (spreadsSelf && growsKeySet) {
          const declaredInLoop = loopStack.some((lp) => collectLoopDecls(lp).has(accName));
          const exprStmt = n.parent && ts.isExpressionStatement(n.parent) ? n.parent : null;
          if (!declaredInLoop && !isSingleShotBranch(exprStmt)) {
            push(
              "object-spread-accumulate-in-loop",
              "high",
              n,
              `\`${accName} = { ...${accName}, ... }\` inside a loop shallow-copies every accumulated key on each iteration (O(N^2) allocations).`,
              `Clone \`${accName}\` once before the loop (\`const next = { ...${accName} }\`), mutate properties in place inside the loop, and assign once afterward.`,
            );
          }
        }
      }
      ts.forEachChild(n, (c) => scanObjectSpreadLoop(c, loopStack));
    };
    scanObjectSpreadLoop(sf, []);
  }

  // -------------------------------------------------------------------------
  // Rule 60: wasm-delete-without-finally (Excalidraw #12755 f4e5226a)
  // Flags 0-argument `.delete()` calls (Emscripten/WASM C++ heap deallocation;
  // Map/Set/Headers.delete always require 1 key argument) outside a `finally`
  // block when the file has a WASM/Emscripten signal and fallible work precedes it.
  // -------------------------------------------------------------------------
  if (
    /\.delete\s*\(\s*\)/.test(sourceText) &&
    /\b(?:wasm|emscripten|embind|WebAssembly|woff2|canvaskit|opencv|tree-sitter|onnx|yoga)\b/i.test(
      sourceText,
    )
  ) {
    const CLEANUP_FN_RE =
      /(?:dispose|destroy|cleanup|cleanUp|free|close|release|teardown|unmount|delete)/i;
    const NON_WASM_RECEIVER_RE = /^(?:cursor|file|entry|record|row|doc|item|req|request|tx)$/i;

    const isInsideFinallyOfEnclosingFn = (node) => {
      let cur = node.parent;
      while (cur && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
        if (cur.parent && ts.isTryStatement(cur.parent) && cur.parent.finallyBlock === cur) {
          return true;
        }
        cur = cur.parent;
      }
      return false;
    };

    const getEnclosingFunction = (node) => {
      let cur = node.parent;
      while (cur && !ts.isFunctionLike(cur) && !ts.isSourceFile(cur)) {
        cur = cur.parent;
      }
      return cur && ts.isFunctionLike(cur) ? cur : null;
    };

    const getEnclosingFnName = (fnNode) => {
      if (!fnNode) return "";
      if (fnNode.name && ts.isIdentifier(fnNode.name)) return fnNode.name.text;
      if (
        fnNode.parent &&
        ts.isVariableDeclaration(fnNode.parent) &&
        ts.isIdentifier(fnNode.parent.name)
      ) {
        return fnNode.parent.name.text;
      }
      if (
        fnNode.parent &&
        ts.isPropertyAssignment(fnNode.parent) &&
        ts.isIdentifier(fnNode.parent.name)
      ) {
        return fnNode.parent.name.text;
      }
      return "";
    };

    const hasFallibleWorkBefore = (fnNode, callNode) => {
      let found = false;
      const callStart = callNode.getStart(sf);
      const walk = (node) => {
        if (!node || found) return;
        if (node.getStart(sf) >= callStart) return;
        if (
          ts.isForStatement(node) ||
          ts.isForOfStatement(node) ||
          ts.isForInStatement(node) ||
          ts.isWhileStatement(node) ||
          ts.isReturnStatement(node) ||
          ts.isThrowStatement(node) ||
          ts.isNewExpression(node) ||
          (ts.isCallExpression(node) && node !== callNode)
        ) {
          found = true;
          return;
        }
        ts.forEachChild(node, walk);
      };
      if (fnNode.body) walk(fnNode.body);
      return found;
    };

    const scanWasmDelete = (n) => {
      if (!n) return;
      if (
        ts.isCallExpression(n) &&
        n.arguments.length === 0 &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "delete" &&
        ts.isIdentifier(n.expression.expression) &&
        !NON_WASM_RECEIVER_RE.test(n.expression.expression.text)
      ) {
        const fnNode = getEnclosingFunction(n);
        const fnName = getEnclosingFnName(fnNode);
        if (
          fnNode &&
          !CLEANUP_FN_RE.test(fnName) &&
          !isInsideFinallyOfEnclosingFn(n) &&
          hasFallibleWorkBefore(fnNode, n)
        ) {
          push(
            "wasm-delete-without-finally",
            "high",
            n,
            `0-argument \`${n.expression.expression.text}.delete()\` (WASM/native heap free) is called outside a \`finally\` block, leaking linear memory on any thrown error or early return.`,
            `Wrap the use of \`${n.expression.expression.text}\` in \`try { ... } finally { ${n.expression.expression.text}.delete(); }\`.`,
          );
        }
      }
      ts.forEachChild(n, scanWasmDelete);
    };
    scanWasmDelete(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 61: canvas-create-in-loop (Excalidraw #8267 bd7b778f, #13106 9743fa54)
  // Flags creating a throwaway `document.createElement("canvas")` or
  // `new OffscreenCanvas(...)` inside a loop when the canvas variable never
  // escapes the loop (not returned, pushed, stored, or appended to the DOM).
  // -------------------------------------------------------------------------
  if (/(?:createElement\s*\(\s*["']canvas["']\s*\)|new\s+OffscreenCanvas\s*\()/.test(sourceText)) {
    const ITER_LOOP_HOFS = new Set([
      "forEach",
      "map",
      "filter",
      "reduce",
      "reduceRight",
      "flatMap",
    ]);
    const ESCAPE_METHODS = new Set([
      "push",
      "unshift",
      "set",
      "add",
      "appendChild",
      "append",
      "prepend",
      "insertBefore",
      "replaceChild",
      "replaceWith",
      "resolve",
    ]);

    const isCanvasCreateExpr = (expr) => {
      if (!expr) return false;
      if (
        ts.isNewExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === "OffscreenCanvas"
      ) {
        return true;
      }
      if (
        ts.isCallExpression(expr) &&
        ts.isPropertyAccessExpression(expr.expression) &&
        expr.expression.name.text === "createElement" &&
        expr.arguments.length >= 1 &&
        ts.isStringLiteral(expr.arguments[0]) &&
        expr.arguments[0].text === "canvas"
      ) {
        return true;
      }
      return false;
    };

    const canvasVarEscapesLoop = (loopNode, declNode, varName) => {
      let escapes = false;
      const walk = (node) => {
        if (!node || escapes) return;
        if (node === declNode.name) return;
        if (ts.isIdentifier(node) && node.text === varName) {
          const parent = node.parent;
          if (!parent) return;
          if (ts.isPropertyAccessExpression(parent) && parent.name === node) return;
          if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return;
          if (
            ts.isReturnStatement(parent) ||
            ts.isArrayLiteralExpression(parent) ||
            ts.isPropertyAssignment(parent) ||
            ts.isShorthandPropertyAssignment(parent) ||
            ts.isSpreadElement(parent)
          ) {
            escapes = true;
            return;
          }
          if (
            ts.isBinaryExpression(parent) &&
            parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            parent.right === node
          ) {
            escapes = true;
            return;
          }
          if (ts.isCallExpression(parent) && parent.arguments.includes(node)) {
            if (
              ts.isPropertyAccessExpression(parent.expression) &&
              ESCAPE_METHODS.has(parent.expression.name.text)
            ) {
              escapes = true;
              return;
            }
            if (ts.isIdentifier(parent.expression) && parent.expression.text === "resolve") {
              escapes = true;
              return;
            }
          }
        }
        ts.forEachChild(node, walk);
      };
      walk(loopNode);
      return escapes;
    };

    const scanCanvasInLoop = (n, loopStack) => {
      if (!n) return;
      if (
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n)
      ) {
        ts.forEachChild(n, (c) => scanCanvasInLoop(c, [...loopStack, n]));
        return;
      }
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ITER_LOOP_HOFS.has(n.expression.name.text) &&
        n.arguments.length >= 1 &&
        (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0]))
      ) {
        const cb = n.arguments[0];
        scanCanvasInLoop(n.expression, loopStack);
        scanCanvasInLoop(cb, [...loopStack, cb]);
        for (let i = 1; i < n.arguments.length; i++) {
          scanCanvasInLoop(n.arguments[i], loopStack);
        }
        return;
      }
      if (loopStack.length > 0 && isCanvasCreateExpr(n)) {
        const innerLoop = loopStack[loopStack.length - 1];
        const parent = n.parent;
        if (
          parent &&
          ts.isVariableDeclaration(parent) &&
          parent.initializer === n &&
          ts.isIdentifier(parent.name)
        ) {
          if (!canvasVarEscapesLoop(innerLoop, parent, parent.name.text)) {
            push(
              "canvas-create-in-loop",
              "high",
              n,
              `Allocating a throwaway \`${n.getText(sf)}\` inside a loop creates a new 2D/GPU backing store on every iteration.`,
              "Hoist a single scratch canvas outside the loop (or cache it per element/worker) and clear/resize it between iterations.",
            );
          }
        }
      }
      ts.forEachChild(n, (c) => scanCanvasInLoop(c, loopStack));
    };
    scanCanvasInLoop(sf, []);
  }

  // Rule 62: dangerously-set-inner-html-inline-object (tldraw #11791 739bbac6)
  // Passing a fresh `{ __html: expr }` object literal to `dangerouslySetInnerHTML` on every render
  // can cause React to tear down and replace the element's DOM nodes even when the HTML string
  // is unchanged (and breaks React.memo if forwarded).
  if (sourceText.includes("dangerouslySetInnerHTML")) {
    const SKIP_HTML_TAGS = new Set(["script", "style", "noscript"]);
    const isInsideForeignObject = (node) => {
      let cur = node.parent;
      while (cur) {
        if (
          ts.isJsxElement(cur) &&
          ts.isIdentifier(cur.openingElement.tagName) &&
          cur.openingElement.tagName.text === "foreignObject"
        ) {
          return true;
        }
        cur = cur.parent;
      }
      return false;
    };
    const scanDangerousHtml = (n, inFn) => {
      if (!n) return;
      const nextInFn =
        inFn ||
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n);
      if (
        inFn &&
        ts.isJsxAttribute(n) &&
        ts.isIdentifier(n.name) &&
        n.name.text === "dangerouslySetInnerHTML" &&
        n.initializer &&
        ts.isJsxExpression(n.initializer) &&
        n.initializer.expression &&
        !isInsideForeignObject(n)
      ) {
        let expr = n.initializer.expression;
        while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr)) {
          expr = expr.expression;
        }
        if (ts.isObjectLiteralExpression(expr)) {
          // Check enclosing JSX tag name so SSR `<script>` / `<style>` tags are skipped
          const attrs = n.parent;
          const opening = attrs?.parent;
          const tagName =
            opening &&
            (ts.isJsxOpeningElement(opening) || ts.isJsxSelfClosingElement(opening)) &&
            ts.isIdentifier(opening.tagName)
              ? opening.tagName.text.toLowerCase()
              : "";
          if (!SKIP_HTML_TAGS.has(tagName)) {
            const htmlProp = expr.properties.find(
              (p) =>
                ts.isPropertyAssignment(p) &&
                ((ts.isIdentifier(p.name) && p.name.text === "__html") ||
                  (ts.isStringLiteral(p.name) && p.name.text === "__html")),
            );
            if (htmlProp && ts.isPropertyAssignment(htmlProp)) {
              const init = htmlProp.initializer;
              const isStaticLiteral =
                ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init);
              if (!isStaticLiteral) {
                push(
                  "dangerously-set-inner-html-inline-object",
                  "medium",
                  n,
                  "Inline `dangerouslySetInnerHTML={{ __html: ... }}` allocates a fresh wrapper object on every render, causing React to re-apply/replace inner DOM nodes even when the HTML string did not change.",
                  "Memoize the `{ __html }` object with `useMemo(() => ({ __html: ... }), [dep])` so React keeps the existing DOM nodes across unrelated re-renders.",
                );
              }
            }
          }
        }
      }
      ts.forEachChild(n, (c) => scanDangerousHtml(c, nextInFn));
    };
    scanDangerousHtml(sf, false);
  }

  // Rule 63: math-sqrt-in-distance-compare (tldraw #11884 62803c4f, #11829 3f504f35)
  // Comparing `Math.hypot(dx, dy)` or `Math.sqrt(dx * dx + dy * dy)` against a threshold/min
  // with `<`, `<=`, `>`, `>=` inside a loop pays a square root per element when squared distance
  // comparison (`dx * dx + dy * dy < r * r`) is algebraically identical.
  if (sourceText.includes("Math.sqrt") || sourceText.includes("Math.hypot")) {
    const COMPARE_OPS = new Set([
      ts.SyntaxKind.LessThanToken,
      ts.SyntaxKind.LessThanEqualsToken,
      ts.SyntaxKind.GreaterThanToken,
      ts.SyntaxKind.GreaterThanEqualsToken,
    ]);
    const DIST_LOOP_HOFS = new Set([
      "forEach",
      "map",
      "filter",
      "find",
      "findIndex",
      "some",
      "every",
      "reduce",
      "sort",
    ]);
    const isDistanceSqrtCall = (expr) => {
      if (!expr) return null;
      let cur = expr;
      while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
      if (!ts.isCallExpression(cur) || !ts.isPropertyAccessExpression(cur.expression)) return null;
      if (
        !ts.isIdentifier(cur.expression.expression) ||
        cur.expression.expression.text !== "Math"
      ) {
        return null;
      }
      const fn = cur.expression.name.text;
      if (fn === "hypot" && cur.arguments.length >= 2) return "Math.hypot";
      if (fn === "sqrt" && cur.arguments.length === 1) {
        let arg = cur.arguments[0];
        while (ts.isParenthesizedExpression(arg)) arg = arg.expression;
        // Require a sum expression (e.g. `dx * dx + dy * dy`) so prime-sieve `i <= Math.sqrt(n)` is never flagged.
        if (ts.isBinaryExpression(arg) && arg.operatorToken.kind === ts.SyntaxKind.PlusToken) {
          return "Math.sqrt";
        }
      }
      return null;
    };
    const scanMathSqrtCompare = (n, inLoop) => {
      if (!n) return;
      if (
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n)
      ) {
        ts.forEachChild(n, (c) => scanMathSqrtCompare(c, true));
        return;
      }
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        DIST_LOOP_HOFS.has(n.expression.name.text) &&
        n.arguments.length >= 1 &&
        (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0]))
      ) {
        scanMathSqrtCompare(n.expression, inLoop);
        scanMathSqrtCompare(n.arguments[0], true);
        for (let i = 1; i < n.arguments.length; i++) {
          scanMathSqrtCompare(n.arguments[i], inLoop);
        }
        return;
      }
      if (inLoop && ts.isBinaryExpression(n) && COMPARE_OPS.has(n.operatorToken.kind)) {
        const hit = isDistanceSqrtCall(n.left) ?? isDistanceSqrtCall(n.right);
        if (hit) {
          push(
            "math-sqrt-in-distance-compare",
            "medium",
            n,
            `Calling \`${hit}(...)\` inside a loop solely for a relational comparison computes a square root on every iteration.`,
            "Compare squared distances (`dx * dx + dy * dy < threshold * threshold`) inside the loop and only take `Math.sqrt` once on the winning result if needed.",
          );
          return;
        }
      }
      ts.forEachChild(n, (c) => scanMathSqrtCompare(c, inLoop));
    };
    scanMathSqrtCompare(sf, false);
  }

  // Rule 64: inline-callback-prop-in-memo-map (tldraw #11785 616f6c78)
  // Passing an inline arrow/function callback prop (`onClick={() => ...}`) to a same-file
  // `React.memo`/`memo` component inside `.map(...)` defeats memoization on every list re-render.
  if (
    sourceText.includes(".map(") &&
    (sourceText.includes("memo(") || sourceText.includes(".memo("))
  ) {
    const memoComponents = new Set();
    const collectMemoComponents = (n) => {
      if (!n) return;
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        /^[A-Z]/.test(n.name.text) &&
        n.initializer
      ) {
        let init = n.initializer;
        while (ts.isParenthesizedExpression(init) || ts.isAsExpression(init)) {
          init = init.expression;
        }
        if (ts.isCallExpression(init)) {
          const callee = init.expression;
          const isMemoCall =
            (ts.isIdentifier(callee) && callee.text === "memo") ||
            (ts.isPropertyAccessExpression(callee) && callee.name.text === "memo");
          if (isMemoCall) {
            memoComponents.add(n.name.text);
          }
        }
      }
      ts.forEachChild(n, collectMemoComponents);
    };
    collectMemoComponents(sf);

    if (memoComponents.size > 0) {
      const scanMemoMap = (n, inMap) => {
        if (!n) return;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "map" &&
          n.arguments.length >= 1 &&
          (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0]))
        ) {
          scanMemoMap(n.expression, inMap);
          scanMemoMap(n.arguments[0], true);
          return;
        }
        if (
          inMap &&
          (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) &&
          ts.isIdentifier(n.tagName) &&
          memoComponents.has(n.tagName.text)
        ) {
          for (const attr of n.attributes.properties) {
            if (
              ts.isJsxAttribute(attr) &&
              ts.isIdentifier(attr.name) &&
              /^on[A-Z]/.test(attr.name.text) &&
              attr.initializer &&
              ts.isJsxExpression(attr.initializer) &&
              attr.initializer.expression &&
              (ts.isArrowFunction(attr.initializer.expression) ||
                ts.isFunctionExpression(attr.initializer.expression))
            ) {
              push(
                "inline-callback-prop-in-memo-map",
                "high",
                attr,
                `Inline \`${attr.name.text}\` closure passed to memoized \`<${n.tagName.text}>\` inside \`.map()\` creates a new function identity on every render, defeating \`React.memo\`.`,
                `Pass the item/index as a primitive prop and forward a stable \`useCallback\` handler to \`<${n.tagName.text}>\` so unchanged rows skip re-rendering.`,
              );
              break;
            }
          }
        }
        ts.forEachChild(n, (c) => scanMemoMap(c, inMap));
      };
      scanMemoMap(sf, false);
    }
  }

  // Rule 65: effect-only-resets-ref (tldraw #11787 4d7dc7e3)
  // A `useEffect(() => { cacheRef.current = undefined }, [dep])` that only clears/resets a ref
  // runs after paint and often forces the component to subscribe to hot state (camera/scroll/cursor)
  // solely to invalidate a cached ref.
  if (
    (sourceText.includes("useEffect(") || sourceText.includes("useLayoutEffect(")) &&
    sourceText.includes(".current")
  ) {
    const isResetLiteral = (expr) => {
      if (!expr) return false;
      if (expr.kind === ts.SyntaxKind.NullKeyword || expr.kind === ts.SyntaxKind.FalseKeyword) {
        return true;
      }
      if (ts.isIdentifier(expr) && expr.text === "undefined") return true;
      if (ts.isNumericLiteral(expr) && expr.text === "0") return true;
      if (ts.isStringLiteral(expr) && expr.text === "") return true;
      if (ts.isArrayLiteralExpression(expr) && expr.elements.length === 0) return true;
      if (ts.isObjectLiteralExpression(expr) && expr.properties.length === 0) return true;
      if (
        ts.isNewExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        (expr.expression.text === "Map" || expr.expression.text === "Set") &&
        (!expr.arguments || expr.arguments.length === 0)
      ) {
        return true;
      }
      return false;
    };
    const isRefCurrentAccess = (expr) =>
      ts.isPropertyAccessExpression(expr) &&
      expr.name.text === "current" &&
      ts.isIdentifier(expr.expression);

    const scanEffectResetRef = (n) => {
      if (!n) return;
      if (ts.isCallExpression(n) && n.arguments.length >= 2) {
        const callee = n.expression;
        const hookName = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : "";
        if (hookName === "useEffect" || hookName === "useLayoutEffect") {
          const cb = n.arguments[0];
          const deps = n.arguments[1];
          if (
            (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
            ts.isArrayLiteralExpression(deps) &&
            deps.elements.length > 0 &&
            ts.isBlock(cb.body) &&
            cb.body.statements.length === 1 &&
            ts.isExpressionStatement(cb.body.statements[0])
          ) {
            const expr = cb.body.statements[0].expression;
            const isResetAssign =
              ts.isBinaryExpression(expr) &&
              expr.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              isRefCurrentAccess(expr.left) &&
              isResetLiteral(expr.right);
            const isRefClear =
              ts.isCallExpression(expr) &&
              ts.isPropertyAccessExpression(expr.expression) &&
              expr.expression.name.text === "clear" &&
              expr.arguments.length === 0 &&
              isRefCurrentAccess(expr.expression.expression);
            if (isResetAssign || isRefClear) {
              push(
                "effect-only-resets-ref",
                "medium",
                n,
                `\`${hookName}\` only resets a ref (\`${expr.getText(sf)}\`) when dependencies change, which runs a render late (after paint) and can force unnecessary subscriptions/re-renders.`,
                "Store `{ key, value }` in the ref and invalidate lazily when reading it (comparing the current key), eliminating the effect and any subscription added solely to trigger it.",
              );
            }
          }
        }
      }
      ts.forEachChild(n, scanEffectResetRef);
    };
    scanEffectResetRef(sf);
  }

  // Rule 66: use-sync-external-store-unstable-snapshot (tldraw #11777 f23d4044)
  // Returning a fresh object/array literal or `.map`/`.filter`/`.slice`/`Object.keys` allocation
  // directly from `useSyncExternalStore`'s `getSnapshot` callback breaks `Object.is` snapshot
  // caching and causes React infinite re-render loops.
  if (sourceText.includes("useSyncExternalStore")) {
    const ALLOC_ARRAY_METHODS = new Set(["map", "filter", "slice", "concat", "flat", "flatMap"]);
    const ALLOC_OBJ_METHODS = new Set(["keys", "values", "entries", "fromEntries"]);
    const isFreshAllocExpr = (expr) => {
      if (!expr) return false;
      let cur = expr;
      while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur)) {
        cur = cur.expression;
      }
      if (ts.isObjectLiteralExpression(cur) || ts.isArrayLiteralExpression(cur)) {
        return true;
      }
      if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
        const method = cur.expression.name.text;
        if (ALLOC_ARRAY_METHODS.has(method)) return true;
        if (
          ts.isIdentifier(cur.expression.expression) &&
          cur.expression.expression.text === "Object" &&
          ALLOC_OBJ_METHODS.has(method)
        ) {
          return true;
        }
      }
      return false;
    };
    const scanSyncExternalStore = (n) => {
      if (!n) return;
      if (ts.isCallExpression(n) && n.arguments.length >= 2) {
        const callee = n.expression;
        const fnName = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : "";
        if (fnName === "useSyncExternalStore") {
          const getSnapshot = n.arguments[1];
          if (ts.isArrowFunction(getSnapshot) || ts.isFunctionExpression(getSnapshot)) {
            let retExpr = null;
            if (!ts.isBlock(getSnapshot.body)) {
              retExpr = getSnapshot.body;
            } else if (
              getSnapshot.body.statements.length === 1 &&
              ts.isReturnStatement(getSnapshot.body.statements[0])
            ) {
              retExpr = getSnapshot.body.statements[0].expression ?? null;
            }
            if (isFreshAllocExpr(retExpr)) {
              push(
                "use-sync-external-store-unstable-snapshot",
                "high",
                getSnapshot,
                "`useSyncExternalStore` `getSnapshot` returns a freshly allocated object/array on every call, breaking `Object.is` snapshot stability and triggering React infinite re-render loops.",
                "Return a cached snapshot reference from the store (or memoize the last snapshot by version/epoch) so `getSnapshot` returns the same object reference when state is unchanged.",
              );
            }
          }
        }
      }
      ts.forEachChild(n, scanSyncExternalStore);
    };
    scanSyncExternalStore(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 67: prisma-n-plus-one-in-loop (cal.com #28320, #26544, #25901, #25900)
  // Flags `await prisma.<model>.<method>(...)` inside a `for`/`while` loop
  // (excluding cursor/skip pagination and already-batched `in:` chunk loops).
  // -------------------------------------------------------------------------
  const PRISMA_ROOT_RE =
    /(?:^|\.)(?:prisma|prismaClient|prismaRead|prismaWrite|readonlyPrisma|readPrisma|writePrisma|tx|db|dbRead|dbWrite)$/i;
  const PRISMA_LOOP_METHODS = new Set([
    "findUnique",
    "findUniqueOrThrow",
    "findFirst",
    "findFirstOrThrow",
    "findMany",
    "count",
    "aggregate",
    "groupBy",
    "create",
    "update",
    "upsert",
    "delete",
  ]);

  const getPrismaCallInfo = (callNode) => {
    if (!ts.isCallExpression(callNode) || !ts.isPropertyAccessExpression(callNode.expression)) {
      return null;
    }
    const method = callNode.expression.name.text;
    if (!PRISMA_LOOP_METHODS.has(method)) return null;
    const modelExpr = callNode.expression.expression;
    if (!ts.isPropertyAccessExpression(modelExpr)) return null;
    const model = modelExpr.name.text;
    if (!/^[a-z][A-Za-z0-9_]*$/.test(model)) return null;
    const rootText = modelExpr.expression.getText(sf).trim();
    if (!PRISMA_ROOT_RE.test(rootText)) return null;
    return { rootText, model, method };
  };

  const hasPropertyNamed = (node, names) => {
    let found = false;
    const walk = (c) => {
      if (!c || found) return;
      if (ts.isPropertyAssignment(c) || ts.isShorthandPropertyAssignment(c)) {
        const key = ts.isIdentifier(c.name)
          ? c.name.text
          : ts.isStringLiteral(c.name)
            ? c.name.text
            : "";
        if (names.has(key)) {
          found = true;
          return;
        }
      }
      ts.forEachChild(c, walk);
    };
    walk(node);
    return found;
  };

  if (
    /\.(?:findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|findMany|count|aggregate|groupBy|create|update|upsert|delete)\s*\(/.test(
      sourceText,
    )
  ) {
    const PAGINATION_OR_BATCH_KEYS = new Set(["cursor", "skip", "in", "notIn"]);
    const isLoopNode = (n) =>
      ts.isForStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n);

    const scanPrismaInLoop = (n, enclosingLoop) => {
      if (!n) return;
      if (
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n)
      ) {
        ts.forEachChild(n, (c) => scanPrismaInLoop(c, null));
        return;
      }
      if (isLoopNode(n)) {
        // Only walk the loop body (not the while/for condition, which is often a uniqueness probe)
        const body = n.statement;
        if (body) scanPrismaInLoop(body, n);
        return;
      }
      if (enclosingLoop && ts.isAwaitExpression(n) && ts.isCallExpression(n.expression)) {
        const info = getPrismaCallInfo(n.expression);
        if (info) {
          const arg0 = n.expression.arguments[0];
          const isBatchedOrPaginated = arg0
            ? hasPropertyNamed(arg0, PAGINATION_OR_BATCH_KEYS)
            : false;
          // Skip `while (true)` / `while (condition)` retry or cursor loops
          const isWhileLoop = ts.isWhileStatement(enclosingLoop) || ts.isDoStatement(enclosingLoop);
          if (!isBatchedOrPaginated && !isWhileLoop) {
            const batchHint =
              info.method === "create"
                ? "Use `createMany(...)` outside the loop to insert in a single batch."
                : info.method === "update" || info.method === "delete"
                  ? `Batch with \`${info.method}Many({ where: { id: { in: ids } } })\` or a single transaction outside the loop.`
                  : "Pre-fetch all needed records once before the loop using `findMany({ where: { id: { in: ids } } })` and index them in a `Map`.";
            push(
              "prisma-n-plus-one-in-loop",
              "high",
              n,
              `Prisma N+1 query \`await ${info.rootText}.${info.model}.${info.method}(...)\` inside a loop executes one sequential DB round-trip per iteration.`,
              batchHint,
            );
            return;
          }
        }
      }
      ts.forEachChild(n, (c) => scanPrismaInLoop(c, enclosingLoop));
    };
    scanPrismaInLoop(sf, null);
  }

  // -------------------------------------------------------------------------
  // Rule 68: prisma-findmany-for-count (cal.com #27383, #27841, #27145)
  // Flags `const rows = await prisma.<model>.findMany(...)` where `rows` is
  // ONLY ever read via `rows.length`, materializing all rows just to count them.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".findMany(") && sourceText.includes(".length")) {
    const scanFindManyForCount = (n) => {
      if (!n) return;
      if (ts.isBlock(n)) {
        for (const stmt of n.statements) {
          if (!ts.isVariableStatement(stmt)) continue;
          for (const decl of stmt.declarationList.declarations) {
            if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
            if (
              !ts.isAwaitExpression(decl.initializer) ||
              !ts.isCallExpression(decl.initializer.expression)
            ) {
              continue;
            }
            const info = getPrismaCallInfo(decl.initializer.expression);
            if (!info || info.method !== "findMany") continue;
            const varName = decl.name.text;
            let lengthReads = 0;
            let otherReads = 0;
            const walkScope = (c) => {
              if (!c || otherReads > 0) return;
              if (c === decl) return;
              if (ts.isIdentifier(c) && c.text === varName) {
                const p = c.parent;
                // Skip property key names like `{ rows: ... }` or `obj.rows`
                if (ts.isPropertyAccessExpression(p) && p.name === c) return;
                if (ts.isPropertyAssignment(p) && p.name === c) return;
                if (
                  ts.isPropertyAccessExpression(p) &&
                  p.expression === c &&
                  p.name.text === "length"
                ) {
                  lengthReads++;
                  return;
                }
                otherReads++;
                return;
              }
              ts.forEachChild(c, walkScope);
            };
            walkScope(n);
            if (lengthReads > 0 && otherReads === 0) {
              push(
                "prisma-findmany-for-count",
                "high",
                decl.initializer,
                `\`${varName}\` is fetched via \`${info.rootText}.${info.model}.findMany(...)\` but only \`${varName}.length\` is ever read, over-fetching full rows from the database.`,
                `Replace \`findMany(...)\` with \`${info.rootText}.${info.model}.count({ where: ... })\` (or \`findFirst({ select: { id: true } })\` for existence checks).`,
              );
            }
          }
        }
      }
      ts.forEachChild(n, scanFindManyForCount);
    };
    scanFindManyForCount(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 69: promise-all-db-query-in-map (cal.com #27399, #25900, #25901)
  // Flags `Promise.all(items.map(async (...) => prisma.<model>.<query>(...)))`
  // without `in:` batching, firing N concurrent DB queries per request and
  // exhausting the database connection pool.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("Promise.all") &&
    /\.(?:findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|findMany|count|create|update|upsert|delete)\s*\(/.test(
      sourceText,
    )
  ) {
    const BATCH_IN_KEYS = new Set(["in", "notIn"]);
    const scanPromiseAllDbMap = (n) => {
      if (!n) return;
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === "Promise" &&
        (n.expression.name.text === "all" || n.expression.name.text === "allSettled") &&
        n.arguments.length === 1
      ) {
        const arg0 = n.arguments[0];
        if (
          ts.isCallExpression(arg0) &&
          ts.isPropertyAccessExpression(arg0.expression) &&
          arg0.expression.name.text === "map" &&
          arg0.arguments.length >= 1
        ) {
          const targetArr = arg0.expression.expression;
          // Skip small inline literal arrays like `[a, b].map(...)`
          if (ts.isArrayLiteralExpression(targetArr) && targetArr.elements.length <= 3) {
            ts.forEachChild(n, scanPromiseAllDbMap);
            return;
          }
          const cb = arg0.arguments[0];
          if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
            let reported = false;
            const walkCb = (c) => {
              if (!c || reported) return;
              if (
                c !== cb &&
                (ts.isArrowFunction(c) || ts.isFunctionExpression(c) || ts.isFunctionDeclaration(c))
              ) {
                return;
              }
              if (ts.isCallExpression(c)) {
                const info = getPrismaCallInfo(c);
                if (info) {
                  const qArg = c.arguments[0];
                  const isChunkedBatch = qArg ? hasPropertyNamed(qArg, BATCH_IN_KEYS) : false;
                  if (!isChunkedBatch) {
                    reported = true;
                    push(
                      "promise-all-db-query-in-map",
                      "high",
                      c,
                      `\`Promise.${n.expression.name.text}(...map(...))\` fires one concurrent \`${info.rootText}.${info.model}.${info.method}(...)\` query per item, multiplying DB round-trips and risking connection pool exhaustion.`,
                      `Batch keys into a single \`findMany({ where: { id: { in: ids } } })\` (or \`createMany\` / \`updateMany\`), chunking large ID lists instead of issuing one query per item.`,
                    );
                    return;
                  }
                }
              }
              ts.forEachChild(c, walkCb);
            };
            walkCb(cb.body);
          }
        }
      }
      ts.forEachChild(n, scanPromiseAllDbMap);
    };
    scanPromiseAllDbMap(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 70: reduce-early-match-no-short-circuit (cal.com #27599 9de621eb)
  // Flags `arr.reduce((found, item) => { if (found) return found; ... }, null)`
  // which scans the entire array even after finding a match because `.reduce()`
  // cannot short-circuit.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".reduce")) {
    const isAccGuardCondition = (cond, accName) => {
      if (!cond) return false;
      let cur = cond;
      while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
      if (ts.isIdentifier(cur) && cur.text === accName) return true;
      if (
        ts.isBinaryExpression(cur) &&
        (cur.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          cur.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
      ) {
        const leftIsAcc = ts.isIdentifier(cur.left) && cur.left.text === accName;
        const rightIsNullish =
          cur.right.kind === ts.SyntaxKind.NullKeyword ||
          (ts.isIdentifier(cur.right) && cur.right.text === "undefined");
        if (leftIsAcc && rightIsNullish) return true;
      }
      return false;
    };
    const isReturnAcc = (stmt, accName) => {
      if (!stmt) return false;
      const target = ts.isBlock(stmt) && stmt.statements.length === 1 ? stmt.statements[0] : stmt;
      return (
        ts.isReturnStatement(target) &&
        Boolean(target.expression) &&
        ts.isIdentifier(target.expression) &&
        target.expression.text === accName
      );
    };
    const scanReduceEarlyMatch = (n) => {
      if (!n) return;
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "reduce" &&
        n.arguments.length >= 1
      ) {
        const cb = n.arguments[0];
        if (
          (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
          cb.parameters.length >= 2 &&
          ts.isIdentifier(cb.parameters[0].name) &&
          ts.isBlock(cb.body) &&
          cb.body.statements.length >= 2
        ) {
          const accName = cb.parameters[0].name.text;
          const firstStmt = cb.body.statements[0];
          if (
            ts.isIfStatement(firstStmt) &&
            !firstStmt.elseStatement &&
            isAccGuardCondition(firstStmt.expression, accName) &&
            isReturnAcc(firstStmt.thenStatement, accName)
          ) {
            push(
              "reduce-early-match-no-short-circuit",
              "medium",
              n,
              `\`.reduce((${accName}, ...) => { if (${accName}) return ${accName}; ... })\` cannot short-circuit and continues scanning the entire array after finding a match.`,
              "Replace with a `for..of` loop that returns/breaks immediately on match, `.find(...)`, or a pre-built `Map` for O(1) lookup.",
            );
          }
        }
      }
      ts.forEachChild(n, scanReduceEarlyMatch);
    };
    scanReduceEarlyMatch(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 71: sync-kdf-in-runtime (outline/outline #14901 18760ab6)
  // Flags `crypto.scryptSync(...)` / `crypto.pbkdf2Sync(...)` inside runtime
  // functions, which block the Node.js event loop for ~30-150ms per call.
  // -------------------------------------------------------------------------
  if (sourceText.includes("scryptSync") || sourceText.includes("pbkdf2Sync")) {
    const SYNC_KDF_NAMES = new Set(["scryptSync", "pbkdf2Sync"]);
    const scanSyncKdf = (n, inFn) => {
      if (!n) return;
      const isFn =
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n);
      const nextInFn = inFn || isFn;
      if (nextInFn && ts.isCallExpression(n)) {
        let calleeName = null;
        if (ts.isIdentifier(n.expression) && SYNC_KDF_NAMES.has(n.expression.text)) {
          calleeName = n.expression.text;
        } else if (
          ts.isPropertyAccessExpression(n.expression) &&
          SYNC_KDF_NAMES.has(n.expression.name.text)
        ) {
          calleeName = n.expression.name.text;
        }
        if (calleeName) {
          push(
            "sync-kdf-in-runtime",
            "high",
            n,
            `Synchronous key derivation \`${calleeName}(...)\` blocks the Node.js event loop and stalls all concurrent requests.`,
            `Use async \`crypto.${calleeName.replace(/Sync$/, "")}\` (offloaded to the libuv threadpool) for password hashing, or \`crypto.createHmac("sha256", key)\` for session/token MACs.`,
          );
        }
      }
      ts.forEachChild(n, (c) => scanSyncKdf(c, nextInFn));
    };
    scanSyncKdf(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 72: sequelize-n-plus-one-in-loop (outline/outline #14903, #15147)
  // Flags `await Model.findByPk/findOne/findAll/findOrCreate(...)` inside a
  // `for` loop, executing one DB round-trip (or savepoint) per iteration.
  // -------------------------------------------------------------------------
  const SEQUELIZE_QUERY_METHODS = new Set([
    "findByPk",
    "findByPkWithCtx",
    "findOne",
    "findOneWithCtx",
    "findAll",
    "findOrCreate",
    "findOrCreateWithCtx",
    "findAndCountAll",
    "count",
  ]);
  const NON_ORM_PASCAL_GLOBALS = new Set([
    "Object",
    "Array",
    "Promise",
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "Math",
    "JSON",
    "Date",
    "RegExp",
    "Number",
    "String",
    "Boolean",
    "Symbol",
    "BigInt",
    "Buffer",
    "Reflect",
    "Proxy",
    "URL",
    "Error",
    "Intl",
    "Function",
    "Atomics",
    "SharedArrayBuffer",
    "DataView",
    "WebAssembly",
  ]);
  const getSequelizeModelCallInfo = (callNode) => {
    if (!ts.isCallExpression(callNode) || !ts.isPropertyAccessExpression(callNode.expression)) {
      return null;
    }
    const method = callNode.expression.name.text;
    if (!SEQUELIZE_QUERY_METHODS.has(method)) return null;
    let recv = callNode.expression.expression;
    // Unwrap `Model.unscoped()` / `Model.scope(...)`
    while (
      ts.isCallExpression(recv) &&
      ts.isPropertyAccessExpression(recv.expression) &&
      (recv.expression.name.text === "unscoped" || recv.expression.name.text === "scope")
    ) {
      recv = recv.expression.expression;
    }
    if (!ts.isIdentifier(recv)) return null;
    const model = recv.text;
    if (!/^[A-Z][A-Za-z0-9_]*$/.test(model) || NON_ORM_PASCAL_GLOBALS.has(model)) return null;
    // For `.count(...)`, require an options object with `where` so non-ORM `Counter.count()` never matches.
    if (method === "count") {
      const arg0 = callNode.arguments[0];
      if (!arg0 || !hasPropertyNamed(arg0, new Set(["where"]))) return null;
    }
    return { model, method };
  };
  const isOrmQueryBatchedOrPaginated = (callNode) => {
    const text = callNode.getText(sf);
    return /\bOp\.in\b|\bOp\.notIn\b|\boffset\s*:|\bcursor\s*:|\bbatchLimit\s*:/.test(text);
  };

  if (
    /\.(?:findByPk|findByPkWithCtx|findOne|findOneWithCtx|findAll|findOrCreate|findOrCreateWithCtx|findAndCountAll|count)\s*\(/.test(
      sourceText,
    )
  ) {
    const isForLoop = (n) =>
      ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n);
    const isSmallLiteralForOf = (n) =>
      ts.isForOfStatement(n) &&
      ts.isArrayLiteralExpression(n.expression) &&
      n.expression.elements.length <= 3;

    const scanSequelizeInLoop = (n, enclosingLoop) => {
      if (!n) return;
      if (
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n)
      ) {
        ts.forEachChild(n, (c) => scanSequelizeInLoop(c, null));
        return;
      }
      if (isForLoop(n)) {
        if (!isSmallLiteralForOf(n) && n.statement) {
          scanSequelizeInLoop(n.statement, n);
        }
        return;
      }
      if (enclosingLoop && ts.isAwaitExpression(n) && ts.isCallExpression(n.expression)) {
        const directInfo = getSequelizeModelCallInfo(n.expression);
        if (directInfo && !isOrmQueryBatchedOrPaginated(n.expression)) {
          push(
            "sequelize-n-plus-one-in-loop",
            "high",
            n,
            `ORM N+1 query \`await ${directInfo.model}.${directInfo.method}(...)\` inside a loop executes one DB round-trip per iteration.`,
            "Batch lookups before the loop with `findAll({ where: { id: { [Op.in]: ids } } })` and index results in a `Map` (or `bulkCreate` for writes).",
          );
          return;
        }
        // Also catch `await Promise.all([Model.findByPk(...), ...])` inside a loop
        if (
          ts.isPropertyAccessExpression(n.expression.expression) &&
          ts.isIdentifier(n.expression.expression.expression) &&
          n.expression.expression.expression.text === "Promise" &&
          (n.expression.expression.name.text === "all" ||
            n.expression.expression.name.text === "allSettled") &&
          n.expression.arguments.length === 1 &&
          ts.isArrayLiteralExpression(n.expression.arguments[0])
        ) {
          for (const el of n.expression.arguments[0].elements) {
            if (ts.isCallExpression(el)) {
              const info = getSequelizeModelCallInfo(el);
              if (info && !isOrmQueryBatchedOrPaginated(el)) {
                push(
                  "sequelize-n-plus-one-in-loop",
                  "high",
                  el,
                  `ORM N+1 query \`${info.model}.${info.method}(...)\` inside a loop executes one DB round-trip per iteration.`,
                  "Batch lookups before the loop with `findAll({ where: { id: { [Op.in]: ids } } })` and index results in a `Map`.",
                );
                break;
              }
            }
          }
          return;
        }
      }
      ts.forEachChild(n, (c) => scanSequelizeInLoop(c, enclosingLoop));
    };
    scanSequelizeInLoop(sf, null);
  }

  // -------------------------------------------------------------------------
  // Rule 73: promise-all-orm-query-in-map (outline/outline #14613 8893cb26)
  // Flags `Promise.all(ids.map(async (id) => Model.findByPk(id)))` which fires
  // N concurrent static-model ORM queries instead of one batched `Op.in` query.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("Promise.all") &&
    /\.(?:findByPk|findByPkWithCtx|findOne|findOneWithCtx|findAll|findOrCreate|findOrCreateWithCtx|findAndCountAll|count)\s*\(/.test(
      sourceText,
    )
  ) {
    const scanPromiseAllOrmMap = (n) => {
      if (!n) return;
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === "Promise" &&
        (n.expression.name.text === "all" || n.expression.name.text === "allSettled") &&
        n.arguments.length === 1
      ) {
        const arg0 = n.arguments[0];
        if (
          ts.isCallExpression(arg0) &&
          ts.isPropertyAccessExpression(arg0.expression) &&
          arg0.expression.name.text === "map" &&
          arg0.arguments.length >= 1
        ) {
          const targetArr = arg0.expression.expression;
          if (ts.isArrayLiteralExpression(targetArr) && targetArr.elements.length <= 3) {
            ts.forEachChild(n, scanPromiseAllOrmMap);
            return;
          }
          const cb = arg0.arguments[0];
          if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
            let reported = false;
            const walkCb = (c) => {
              if (!c || reported) return;
              if (
                c !== cb &&
                (ts.isArrowFunction(c) || ts.isFunctionExpression(c) || ts.isFunctionDeclaration(c))
              ) {
                return;
              }
              if (ts.isCallExpression(c)) {
                const info = getSequelizeModelCallInfo(c);
                if (info && !isOrmQueryBatchedOrPaginated(c)) {
                  reported = true;
                  push(
                    "promise-all-orm-query-in-map",
                    "high",
                    c,
                    `\`Promise.${n.expression.name.text}(...map(...))\` fires one concurrent \`${info.model}.${info.method}(...)\` query per item, multiplying DB round-trips and risking connection pool exhaustion.`,
                    "Batch keys into a single `findAll({ where: { id: { [Op.in]: ids } } })` query and index results in a `Map`.",
                  );
                  return;
                }
              }
              ts.forEachChild(c, walkCb);
            };
            walkCb(cb.body);
          }
        }
      }
      ts.forEachChild(n, scanPromiseAllOrmMap);
    };
    scanPromiseAllOrmMap(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 74: prosemirror-doc-descendants-on-every-tx (outline/outline #14983)
  // Flags ProseMirror Plugin `props.decorations(state)` calling `.descendants()`
  // on every view update, or `state.apply(tr, ...)` calling `.descendants()`
  // without guarding `tr.docChanged`.
  // -------------------------------------------------------------------------
  if (sourceText.includes("descendants") && sourceText.includes("Plugin")) {
    const findProp = (objLit, propName) => {
      if (!objLit || !ts.isObjectLiteralExpression(objLit)) return null;
      for (const prop of objLit.properties) {
        if (
          (ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) &&
          ((ts.isIdentifier(prop.name) && prop.name.text === propName) ||
            (ts.isStringLiteral(prop.name) && prop.name.text === propName))
        ) {
          return prop;
        }
      }
      return null;
    };
    const getPropFnBody = (prop) => {
      if (!prop) return null;
      if (ts.isMethodDeclaration(prop)) return prop.body ?? null;
      if (
        ts.isPropertyAssignment(prop) &&
        (ts.isArrowFunction(prop.initializer) || ts.isFunctionExpression(prop.initializer))
      ) {
        return prop.initializer.body;
      }
      return null;
    };
    const findDescendantsCall = (root) => {
      let hit = null;
      const walk = (c) => {
        if (!c || hit) return;
        if (
          ts.isCallExpression(c) &&
          ts.isPropertyAccessExpression(c.expression) &&
          c.expression.name.text === "descendants"
        ) {
          hit = c;
          return;
        }
        ts.forEachChild(c, walk);
      };
      walk(root);
      return hit;
    };
    const mentionsDocChanged = (root) => {
      let found = false;
      const walk = (c) => {
        if (!c || found) return;
        if (ts.isIdentifier(c) && c.text === "docChanged") {
          found = true;
          return;
        }
        ts.forEachChild(c, walk);
      };
      walk(root);
      return found;
    };
    const checkPluginSpecObj = (specObj) => {
      if (!specObj || !ts.isObjectLiteralExpression(specObj)) return;
      const propsProp = findProp(specObj, "props");
      if (propsProp && ts.isPropertyAssignment(propsProp)) {
        const decProp = findProp(propsProp.initializer, "decorations");
        const decBody = getPropFnBody(decProp);
        const descHit = decBody ? findDescendantsCall(decBody) : null;
        if (descHit) {
          push(
            "prosemirror-doc-descendants-on-every-tx",
            "high",
            descHit,
            "ProseMirror `props.decorations` walks the full document via `.descendants(...)` on every transaction (including cursor moves and selection changes).",
            "Cache the `DecorationSet` in `Plugin` `state` (`init`/`apply`), map it with `set.map(tr.mapping, tr.doc)`, and recompute only when `tr.docChanged` is true.",
          );
        }
      }
      const stateProp = findProp(specObj, "state");
      if (stateProp && ts.isPropertyAssignment(stateProp)) {
        const applyProp = findProp(stateProp.initializer, "apply");
        const applyBody = getPropFnBody(applyProp);
        const descHit = applyBody ? findDescendantsCall(applyBody) : null;
        if (descHit && !mentionsDocChanged(applyBody)) {
          push(
            "prosemirror-doc-descendants-on-every-tx",
            "high",
            descHit,
            "ProseMirror `state.apply` walks the full document via `.descendants(...)` without checking `tr.docChanged`, re-scanning the entire document on every selection or meta transaction.",
            "Guard the `.descendants(...)` rebuild behind `if (!tr.docChanged) return prevState;` (or map the existing `DecorationSet` via `prevState.map(tr.mapping, tr.doc)`).",
          );
        }
      }
    };
    const scanProseMirrorPlugins = (n, inPluginClass) => {
      if (!n) return;
      if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) {
        const extendsPlugin = Boolean(
          n.heritageClauses?.some((hc) =>
            hc.types.some((t) => /\bPlugin\b/.test(t.expression.getText(sf))),
          ),
        );
        ts.forEachChild(n, (c) => scanProseMirrorPlugins(c, extendsPlugin));
        return;
      }
      if (
        ts.isNewExpression(n) &&
        /\bPlugin$/.test(n.expression.getText(sf)) &&
        n.arguments &&
        n.arguments.length >= 1
      ) {
        checkPluginSpecObj(n.arguments[0]);
      } else if (
        inPluginClass &&
        ts.isCallExpression(n) &&
        n.expression.kind === ts.SyntaxKind.SuperKeyword &&
        n.arguments.length >= 1
      ) {
        checkPluginSpecObj(n.arguments[0]);
      }
      ts.forEachChild(n, (c) => scanProseMirrorPlugins(c, inPluginClass));
    };
    scanProseMirrorPlugins(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 75: unmounted-react-create-root (outline/outline BlockMenu.tsx:33)
  // Flags `createRoot(el).render(...)` inside a function/method/getter where
  // the returned React 18 Root is discarded so `.unmount()` can never be called,
  // leaking a React fiber root and detached DOM subtree on every invocation.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("createRoot") &&
    sourceText.includes(".render(") &&
    !/(?:^|\/)(?:main|index|entry|client)\.[jt]sx?$/i.test(relPath)
  ) {
    const isDomRootLookup = (arg) => {
      if (!arg) return false;
      const t = arg.getText(sf);
      return /\bdocument\.(?:getElementById|querySelector)\s*\(/.test(t);
    };
    const scanUnmountedCreateRoot = (n, inFn) => {
      if (!n) return;
      const isFn =
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n) ||
        ts.isGetAccessorDeclaration(n);
      const nextInFn = inFn || isFn;
      if (
        nextInFn &&
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "render" &&
        ts.isCallExpression(n.expression.expression)
      ) {
        const inner = n.expression.expression;
        const isCreateRootCall =
          (ts.isIdentifier(inner.expression) && inner.expression.text === "createRoot") ||
          (ts.isPropertyAccessExpression(inner.expression) &&
            inner.expression.name.text === "createRoot");
        if (isCreateRootCall && !isDomRootLookup(inner.arguments[0])) {
          push(
            "unmounted-react-create-root",
            "high",
            n,
            "Chaining `createRoot(el).render(...)` discards the React 18 `Root` handle so `root.unmount()` can never be called, leaking a React fiber tree and detached DOM node on every mount.",
            "Store `const root = createRoot(el)` and call `root.unmount()` in the teardown/destroy lifecycle hook.",
          );
        }
      }
      ts.forEachChild(n, (c) => scanUnmountedCreateRoot(c, nextInFn));
    };
    scanUnmountedCreateRoot(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 76: setinterval-cleared-outside-finally (backstage/backstage #37716 4018b1ed19)
  // Flags `const id = setInterval(...); await ...; clearInterval(id);` in the
  // same block without a `try { ... } finally { clearInterval(id); }` guard,
  // which leaks the interval permanently whenever the awaited call rejects.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("setInterval") &&
    sourceText.includes("clearInterval") &&
    sourceText.includes("await")
  ) {
    const containsAwaitSameFn = (node) => {
      let found = false;
      const walk = (n) => {
        if (!n || found) return;
        if (ts.isAwaitExpression(n)) {
          found = true;
          return;
        }
        if (
          ts.isFunctionDeclaration(n) ||
          ts.isFunctionExpression(n) ||
          ts.isArrowFunction(n) ||
          ts.isMethodDeclaration(n)
        ) {
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(node);
      return found;
    };
    const containsClearInterval = (node, idName) => {
      let found = false;
      const walk = (n) => {
        if (!n || found) return;
        if (
          ts.isFunctionDeclaration(n) ||
          ts.isFunctionExpression(n) ||
          ts.isArrowFunction(n) ||
          ts.isMethodDeclaration(n)
        ) {
          return;
        }
        if (
          ts.isCallExpression(n) &&
          ((ts.isIdentifier(n.expression) && n.expression.text === "clearInterval") ||
            (ts.isPropertyAccessExpression(n.expression) &&
              n.expression.name.text === "clearInterval")) &&
          n.arguments.length >= 1 &&
          ts.isIdentifier(n.arguments[0]) &&
          n.arguments[0].text === idName
        ) {
          found = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(node);
      return found;
    };
    const extractSetIntervalVar = (stmt) => {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            ts.isCallExpression(decl.initializer) &&
            ((ts.isIdentifier(decl.initializer.expression) &&
              decl.initializer.expression.text === "setInterval") ||
              (ts.isPropertyAccessExpression(decl.initializer.expression) &&
                decl.initializer.expression.name.text === "setInterval"))
          ) {
            return { name: decl.name.text, node: decl.initializer };
          }
        }
      }
      return null;
    };
    const scanIntervalBlocks = (n, outerFinallyCleared) => {
      if (!n) return;
      if (ts.isTryStatement(n) && n.finallyBlock) {
        const nextCleared = new Set(outerFinallyCleared);
        const collectClears = (c) => {
          if (!c) return;
          if (
            ts.isCallExpression(c) &&
            ((ts.isIdentifier(c.expression) && c.expression.text === "clearInterval") ||
              (ts.isPropertyAccessExpression(c.expression) &&
                c.expression.name.text === "clearInterval")) &&
            c.arguments.length >= 1 &&
            ts.isIdentifier(c.arguments[0])
          ) {
            nextCleared.add(c.arguments[0].text);
          }
          ts.forEachChild(c, collectClears);
        };
        collectClears(n.finallyBlock);
        scanIntervalBlocks(n.tryBlock, nextCleared);
        if (n.catchClause) scanIntervalBlocks(n.catchClause, outerFinallyCleared);
        scanIntervalBlocks(n.finallyBlock, outerFinallyCleared);
        return;
      }
      if (ts.isBlock(n)) {
        const stmts = n.statements;
        for (let i = 0; i < stmts.length; i++) {
          const info = extractSetIntervalVar(stmts[i]);
          if (!info || outerFinallyCleared.has(info.name)) continue;
          let sawUnprotectedAwait = false;
          for (let j = i + 1; j < stmts.length; j++) {
            const s = stmts[j];
            if (containsClearInterval(s, info.name)) {
              // If clearInterval is in a try..finally statement's finallyBlock, it's safe.
              if (
                ts.isTryStatement(s) &&
                s.finallyBlock &&
                containsClearInterval(s.finallyBlock, info.name)
              ) {
                break;
              }
              if (sawUnprotectedAwait) {
                push(
                  "setinterval-cleared-outside-finally",
                  "high",
                  s,
                  `\`clearInterval(${info.name})\` runs after an \`await\` without a \`try { ... } finally { clearInterval(${info.name}); }\` guard; if the awaited operation throws or rejects, the interval leaks forever.`,
                  `Wrap the awaited work in \`try { ... } finally { clearInterval(${info.name}); }\` so the timer is always stopped on both success and failure.`,
                );
              }
              break;
            }
            if (ts.isTryStatement(s)) {
              const safeCatch = s.catchClause && containsClearInterval(s.catchClause, info.name);
              const safeFinally =
                s.finallyBlock && containsClearInterval(s.finallyBlock, info.name);
              if (!safeCatch && !safeFinally && containsAwaitSameFn(s)) {
                sawUnprotectedAwait = true;
              }
            } else if (containsAwaitSameFn(s)) {
              sawUnprotectedAwait = true;
            }
          }
        }
      }
      ts.forEachChild(n, (c) => scanIntervalBlocks(c, outerFinallyCleared));
    };
    scanIntervalBlocks(sf, new Set());
  }

  // -------------------------------------------------------------------------
  // Rule 77: promise-interval-leak-on-settle (backstage/backstage #37961 673fd0e61e)
  // Flags `new Promise((resolve, reject) => { const h = setInterval(() => { ... resolve/reject() }) })`
  // where a branch inside the interval callback settles the Promise without
  // calling `clearInterval(h)`, leaving the timer running after settlement.
  // -------------------------------------------------------------------------
  if (sourceText.includes("new Promise") && sourceText.includes("setInterval")) {
    const blockClearsInterval = (node, idName) => {
      let found = false;
      const walk = (n) => {
        if (!n || found) return;
        if (
          ts.isCallExpression(n) &&
          ((ts.isIdentifier(n.expression) && n.expression.text === "clearInterval") ||
            (ts.isPropertyAccessExpression(n.expression) &&
              n.expression.name.text === "clearInterval")) &&
          n.arguments.length >= 1 &&
          ts.isIdentifier(n.arguments[0]) &&
          n.arguments[0].text === idName
        ) {
          found = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(node);
      return found;
    };
    const scanPromiseIntervals = (n) => {
      if (!n) return;
      if (
        ts.isNewExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === "Promise" &&
        n.arguments &&
        n.arguments.length >= 1
      ) {
        const exec = n.arguments[0];
        if (
          (ts.isArrowFunction(exec) || ts.isFunctionExpression(exec)) &&
          exec.parameters.length >= 1 &&
          ts.isBlock(exec.body)
        ) {
          const settleNames = new Set();
          for (const p of exec.parameters.slice(0, 2)) {
            if (ts.isIdentifier(p.name)) settleNames.add(p.name.text);
          }
          if (settleNames.size > 0) {
            for (const stmt of exec.body.statements) {
              if (!ts.isVariableStatement(stmt)) continue;
              for (const decl of stmt.declarationList.declarations) {
                if (
                  !ts.isIdentifier(decl.name) ||
                  !decl.initializer ||
                  !ts.isCallExpression(decl.initializer)
                ) {
                  continue;
                }
                const init = decl.initializer;
                const isSetInterval =
                  (ts.isIdentifier(init.expression) && init.expression.text === "setInterval") ||
                  (ts.isPropertyAccessExpression(init.expression) &&
                    init.expression.name.text === "setInterval");
                if (!isSetInterval || init.arguments.length < 1) continue;
                const cb = init.arguments[0];
                if (!ts.isArrowFunction(cb) && !ts.isFunctionExpression(cb)) continue;
                const handleName = decl.name.text;
                // Collect local helper functions in the Promise executor that clear `handleName`
                const clearHelperNames = new Set();
                for (const s2 of exec.body.statements) {
                  if (
                    ts.isFunctionDeclaration(s2) &&
                    s2.name &&
                    s2.body &&
                    blockClearsInterval(s2.body, handleName)
                  ) {
                    clearHelperNames.add(s2.name.text);
                  } else if (ts.isVariableStatement(s2)) {
                    for (const d2 of s2.declarationList.declarations) {
                      if (
                        ts.isIdentifier(d2.name) &&
                        d2.initializer &&
                        (ts.isArrowFunction(d2.initializer) ||
                          ts.isFunctionExpression(d2.initializer)) &&
                        blockClearsInterval(d2.initializer.body, handleName)
                      ) {
                        clearHelperNames.add(d2.name.text);
                      }
                    }
                  }
                }
                const blockClearsOrCallsHelper = (node) => {
                  if (blockClearsInterval(node, handleName)) return true;
                  if (clearHelperNames.size === 0) return false;
                  let hit = false;
                  const walkH = (h) => {
                    if (!h || hit) return;
                    if (
                      ts.isCallExpression(h) &&
                      ts.isIdentifier(h.expression) &&
                      clearHelperNames.has(h.expression.text)
                    ) {
                      hit = true;
                      return;
                    }
                    ts.forEachChild(h, walkH);
                  };
                  walkH(node);
                  return hit;
                };
                // Check every direct settle call inside `cb`
                const checkSettles = (cur, enclosingBlockHasClear) => {
                  if (!cur) return;
                  if (
                    cur !== cb &&
                    (ts.isFunctionDeclaration(cur) ||
                      ts.isFunctionExpression(cur) ||
                      ts.isArrowFunction(cur))
                  ) {
                    return;
                  }
                  if (
                    ts.isTryStatement(cur) &&
                    cur.finallyBlock &&
                    blockClearsOrCallsHelper(cur.finallyBlock)
                  ) {
                    return;
                  }
                  if (ts.isBlock(cur)) {
                    const directClear = cur.statements.some((s) => {
                      if (ts.isIfStatement(s) || ts.isSwitchStatement(s)) return false;
                      return blockClearsOrCallsHelper(s);
                    });
                    const hasClear = enclosingBlockHasClear || directClear;
                    for (const s of cur.statements) {
                      checkSettles(s, hasClear);
                    }
                    return;
                  }
                  if (
                    ts.isCallExpression(cur) &&
                    ts.isIdentifier(cur.expression) &&
                    settleNames.has(cur.expression.text) &&
                    !enclosingBlockHasClear
                  ) {
                    push(
                      "promise-interval-leak-on-settle",
                      "high",
                      cur,
                      `\`${cur.expression.text}(...)\` settles the Promise inside \`setInterval\` without calling \`clearInterval(${handleName})\`, leaving the polling timer alive after settlement.`,
                      `Call \`clearInterval(${handleName})\` before \`${cur.expression.text}(...)\` (or in a shared settle helper).`,
                    );
                  }
                  ts.forEachChild(cur, (c) => checkSettles(c, enclosingBlockHasClear));
                };
                checkSettles(cb.body, false);
              }
            }
          }
        }
      }
      ts.forEachChild(n, scanPromiseIntervals);
    };
    scanPromiseIntervals(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 78: knex-n-plus-one-in-loop (backstage/backstage #38008 5efe8fe730)
  // Flags awaiting a single-row Knex table query (`db('table').where(...).update(...)`)
  // inside a non-batched loop, which causes N sequential DB round trips instead
  // of a batched `whereIn` / `updateFrom` / `batchInsert` query.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("await") &&
    !/(?:^|\/)migrations?\//i.test(relPath) &&
    /\b(?:knex|db|tx|trx|database|client)\s*(?:<[^>]+>)?\s*\(\s*['"`][a-z_][a-z0-9_]*['"`]\s*\)/i.test(
      sourceText,
    )
  ) {
    const KNEX_RECEIVER_RE =
      /^(?:knex|db|tx|trx|database|client|#?db|#?knex|#?client|#?database)$/i;
    const KNEX_QUERY_METHODS = new Set([
      "select",
      "first",
      "where",
      "andWhere",
      "update",
      "insert",
      "del",
      "delete",
      "count",
      "increment",
      "decrement",
    ]);
    const KNEX_BATCH_OR_PAGE_METHODS = new Set([
      "whereIn",
      "whereNotIn",
      "updateFrom",
      "batchInsert",
      "onConflict",
      "offset",
    ]);
    const CHUNK_ITER_RE =
      /\b(?:chunk|chunks|batch|batches|page|pages|slice|slices|table|tables)\b/i;
    const RETRY_VAR_RE = /^(?:attempt|attempts|retry|retries|tries|tryCount)$/i;

    const extractKnexChain = (expr) => {
      const methods = [];
      let cur = expr;
      while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
        methods.push(cur.expression.name.text);
        cur = cur.expression.expression;
      }
      if (!ts.isCallExpression(cur) || cur.arguments.length < 1) return null;
      const firstArg = cur.arguments[0];
      if (!ts.isStringLiteral(firstArg) && !ts.isNoSubstitutionTemplateLiteral(firstArg)) {
        return null;
      }
      let receiverOk = false;
      if (ts.isIdentifier(cur.expression) && KNEX_RECEIVER_RE.test(cur.expression.text)) {
        receiverOk = true;
      } else if (
        ts.isPropertyAccessExpression(cur.expression) &&
        KNEX_RECEIVER_RE.test(cur.expression.name.text)
      ) {
        receiverOk = true;
      }
      if (!receiverOk) return null;
      return { table: firstArg.text, methods };
    };

    const isChunkOrRetryLoop = (loopNode) => {
      if (ts.isForOfStatement(loopNode) || ts.isForInStatement(loopNode)) {
        const exprText = loopNode.expression.getText(sf);
        const initText = loopNode.initializer.getText(sf);
        if (CHUNK_ITER_RE.test(exprText) || CHUNK_ITER_RE.test(initText)) return true;
      }
      if (ts.isForStatement(loopNode)) {
        const initText = loopNode.initializer?.getText(sf) ?? "";
        const incText = loopNode.incrementor?.getText(sf) ?? "";
        if (/\+=/.test(incText) || CHUNK_ITER_RE.test(initText)) return true;
        if (
          loopNode.initializer &&
          ts.isVariableDeclarationList(loopNode.initializer) &&
          loopNode.initializer.declarations.some(
            (d) => ts.isIdentifier(d.name) && RETRY_VAR_RE.test(d.name.text),
          )
        ) {
          return true;
        }
      }
      // Skip `while (true)` pagination/drain loops (they usually break on empty batch)
      if (ts.isWhileStatement(loopNode) || ts.isDoStatement(loopNode)) {
        return true;
      }
      return false;
    };

    const scanKnexLoops = (n, inItemLoop) => {
      if (!n) return;
      if (
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n)
      ) {
        ts.forEachChild(n, (c) => scanKnexLoops(c, false));
        return;
      }
      if (
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n)
      ) {
        const nextInLoop = !isChunkOrRetryLoop(n);
        scanKnexLoops(n.statement, nextInLoop);
        return;
      }
      if (inItemLoop && ts.isAwaitExpression(n)) {
        const chain = extractKnexChain(n.expression);
        if (
          chain &&
          chain.methods.some((m) => KNEX_QUERY_METHODS.has(m)) &&
          !chain.methods.some((m) => KNEX_BATCH_OR_PAGE_METHODS.has(m))
        ) {
          push(
            "knex-n-plus-one-in-loop",
            "high",
            n,
            `Awaiting Knex query on table \`${chain.table}\` inside a loop executes N sequential database round trips.`,
            `Batch the query outside the loop using \`.whereIn(...)\`, \`knex.batchInsert(...)\`, or PostgreSQL \`unnest\` / \`.updateFrom(...)\` over chunked arrays.`,
          );
          return;
        }
      }
      ts.forEachChild(n, (c) => scanKnexLoops(c, inItemLoop));
    };
    scanKnexLoops(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 79: knex-single-read-transaction (backstage/backstage 83b1f851d6)
  // Flags `db.transaction(async tx => tx('table').select(...))` wrapping a
  // single read-only Knex SELECT query with no writes, no row locks, and no
  // other uses of `tx`, adding unnecessary BEGIN/COMMIT round trips.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".transaction(")) {
    const KNEX_READ_METHODS = new Set([
      "select",
      "first",
      "count",
      "pluck",
      "max",
      "min",
      "sum",
      "avg",
    ]);
    const KNEX_WRITE_OR_LOCK_METHODS = new Set([
      "insert",
      "update",
      "del",
      "delete",
      "truncate",
      "forUpdate",
      "forShare",
      "forNoKeyUpdate",
      "forKeyShare",
      "skipLocked",
      "noWait",
      "raw",
      "increment",
      "decrement",
      "onConflict",
      "merge",
      "ignore",
      "updateFrom",
      "returning",
      "modify",
      "transacting",
    ]);

    const scanSingleReadTx = (n) => {
      if (!n) return;
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "transaction" &&
        n.arguments.length >= 1
      ) {
        const cb = n.arguments[0];
        if (
          (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
          cb.parameters.length >= 1 &&
          ts.isIdentifier(cb.parameters[0].name)
        ) {
          const txName = cb.parameters[0].name.text;
          let txRefs = 0;
          let hasLoop = false;
          let singleQueryRoot = null;
          const walkBody = (cur) => {
            if (!cur) return;
            if (
              ts.isForStatement(cur) ||
              ts.isForOfStatement(cur) ||
              ts.isForInStatement(cur) ||
              ts.isWhileStatement(cur) ||
              ts.isDoStatement(cur)
            ) {
              hasLoop = true;
            }
            if (ts.isIdentifier(cur) && cur.text === txName) {
              // Ignore property name in `obj.tx`
              if (!(ts.isPropertyAccessExpression(cur.parent) && cur.parent.name === cur)) {
                txRefs++;
                if (
                  ts.isCallExpression(cur.parent) &&
                  cur.parent.expression === cur &&
                  cur.parent.arguments.length >= 1 &&
                  (ts.isStringLiteral(cur.parent.arguments[0]) ||
                    ts.isNoSubstitutionTemplateLiteral(cur.parent.arguments[0]))
                ) {
                  singleQueryRoot = cur.parent;
                }
              }
            }
            ts.forEachChild(cur, walkBody);
          };
          walkBody(cb.body);
          if (!hasLoop && txRefs === 1 && singleQueryRoot) {
            const methods = [];
            let cur = singleQueryRoot;
            while (
              cur.parent &&
              ts.isPropertyAccessExpression(cur.parent) &&
              cur.parent.expression === cur &&
              cur.parent.parent &&
              ts.isCallExpression(cur.parent.parent) &&
              cur.parent.parent.expression === cur.parent
            ) {
              methods.push(cur.parent.name.text);
              cur = cur.parent.parent;
            }
            if (
              methods.some((m) => KNEX_READ_METHODS.has(m)) &&
              !methods.some((m) => KNEX_WRITE_OR_LOCK_METHODS.has(m))
            ) {
              push(
                "knex-single-read-transaction",
                "medium",
                n,
                `\`transaction(...)\` wraps a single read-only Knex query on \`${singleQueryRoot.arguments[0].text}\` with no writes or row locks, adding unnecessary BEGIN/COMMIT round trips.`,
                "Query the Knex database instance directly without opening a transaction.",
              );
            }
          }
        }
      }
      ts.forEachChild(n, scanSingleReadTx);
    };
    scanSingleReadTx(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 80: sse-close-listener-after-await (backstage/backstage #37125 c85c174e33)
  // Flags async HTTP route handlers `(req, res) => { await ...; req.on('close', cleanup); }`
  // that register their `'close'` cleanup listener only after awaiting async work
  // without checking `req.destroyed`/`res.destroyed`/`res.writableEnded`/`req.aborted`,
  // leaking subscriptions/timers if the client disconnects during the await.
  // -------------------------------------------------------------------------
  if (sourceText.includes("await") && /\.(?:on|once)\s*\(\s*['"]close['"]/.test(sourceText)) {
    const CLEANUP_RE =
      /\b(?:unsubscribe|clearInterval|clearTimeout|destroy|close|abort|off|removeListener|end|stop)\b/;
    const DISCONNECT_CHECK_RE =
      /\b(?:req|request|res|response)\.(?:destroyed|writableEnded|closed|aborted)\b|\bsocket\??\.destroyed\b/;

    const isHttpHandler = (fn) => {
      if (!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return false;
      if (fn.parameters.length < 2) return false;
      const p0 = ts.isIdentifier(fn.parameters[0].name) ? fn.parameters[0].name.text : "";
      const p1 = ts.isIdentifier(fn.parameters[1].name) ? fn.parameters[1].name.text : "";
      return /^(?:req|request)$/i.test(p0) && /^(?:res|response)$/i.test(p1);
    };

    const scanSseCloseListeners = (n) => {
      if (!n) return;
      if (
        (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n)) &&
        isHttpHandler(n) &&
        n.body &&
        ts.isBlock(n.body)
      ) {
        const p0 = n.parameters[0].name.text;
        const p1 = n.parameters[1].name.text;
        const bodyText = n.body.getText(sf);
        if (!DISCONNECT_CHECK_RE.test(bodyText)) {
          let firstAwaitPos = Infinity;
          let firstClosePos = Infinity;
          let firstCleanupCloseNode = null;
          const walkHandler = (cur) => {
            if (!cur) return;
            if (
              cur !== n &&
              (ts.isFunctionDeclaration(cur) ||
                ts.isFunctionExpression(cur) ||
                ts.isArrowFunction(cur))
            ) {
              return;
            }
            if (ts.isAwaitExpression(cur)) {
              if (cur.getStart(sf) < firstAwaitPos) firstAwaitPos = cur.getStart(sf);
            }
            if (
              ts.isCallExpression(cur) &&
              ts.isPropertyAccessExpression(cur.expression) &&
              (cur.expression.name.text === "on" || cur.expression.name.text === "once") &&
              ts.isIdentifier(cur.expression.expression) &&
              (cur.expression.expression.text === p0 || cur.expression.expression.text === p1) &&
              cur.arguments.length >= 2 &&
              ts.isStringLiteral(cur.arguments[0]) &&
              cur.arguments[0].text === "close"
            ) {
              const pos = cur.getStart(sf);
              if (pos < firstClosePos) firstClosePos = pos;
              if (!firstCleanupCloseNode && CLEANUP_RE.test(cur.arguments[1].getText(sf))) {
                firstCleanupCloseNode = cur;
              }
            }
            ts.forEachChild(cur, walkHandler);
          };
          walkHandler(n.body);
          if (firstCleanupCloseNode && firstAwaitPos < Infinity && firstClosePos > firstAwaitPos) {
            push(
              "sse-close-listener-after-await",
              "high",
              firstCleanupCloseNode,
              "Registering `'close'` cleanup listener only after an `await` misses clients that disconnect while the awaited work is in flight, leaking subscriptions or timers.",
              `Register \`${p0}.on('close', ...)\` before the first \`await\` and guard post-await setup with \`if (${p0}.destroyed || ${p1}.destroyed || ${p1}.writableEnded) return;\`.`,
            );
          }
        }
      }
      ts.forEachChild(n, scanSseCloseListeners);
    };
    scanSseCloseListeners(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 81: per-call-generator-in-function (prisma/prisma #31681 8ea2243eb)
  // Flags generator or async generator functions (`function*` / `async function*`
  // or object method `*foo()`) declared inside a function or method body.
  // In V8, each invocation allocates a new generator prototype and hidden class
  // (Map) in old-generation space, pinning the enclosing closure scope until
  // major GC (17-28% CPU overhead in Prisma 8 benchmarks).
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("*") &&
    /(?:function\s*\*|\*\s*(?:\[Symbol\.(?:asyncIterator|iterator)\]|[A-Za-z_$][\w$]*)\s*\()/.test(
      sourceText,
    )
  ) {
    const ONE_TIME_FACTORY_RE =
      /^(?:create|make|build|init|setup|configure|define|register|bootstrap|mount|plugin)[A-Z_]/;
    const getEnclosingFnName = (fn) => {
      if (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) {
        return fn.name && ts.isIdentifier(fn.name) ? fn.name.text : "";
      }
      if (fn.parent && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
        return fn.parent.name.text;
      }
      if (fn.parent && ts.isPropertyAssignment(fn.parent) && ts.isIdentifier(fn.parent.name)) {
        return fn.parent.name.text;
      }
      return "";
    };
    const isNestedInsideFunction = (node) => {
      let cur = node.parent;
      while (cur) {
        if (
          ts.isFunctionDeclaration(cur) ||
          ts.isFunctionExpression(cur) ||
          ts.isArrowFunction(cur) ||
          ts.isMethodDeclaration(cur) ||
          ts.isConstructorDeclaration(cur) ||
          ts.isGetAccessorDeclaration(cur) ||
          ts.isSetAccessorDeclaration(cur)
        ) {
          const fnName = getEnclosingFnName(cur);
          if (ONE_TIME_FACTORY_RE.test(fnName)) return false;
          return true;
        }
        cur = cur.parent;
      }
      return false;
    };
    const COROUTINE_DSL_CALLEE_RE =
      /(?:^|\.)(?:gen|fn|fnUntraced|scoped|tryPromise|all|fork|spawn|takeEvery|takeLatest|takeLeading|debounce|throttle)$|^co$/;
    const isCoroutineDslArg = (node) => {
      if (!node.parent || !ts.isCallExpression(node.parent)) return false;
      if (!node.parent.arguments.includes(node)) return false;
      const calleeText = node.parent.expression.getText(sf);
      return COROUTINE_DSL_CALLEE_RE.test(calleeText);
    };
    const scanNestedGenerators = (n) => {
      if (!n) return;
      const isGenFn =
        (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)) && Boolean(n.asteriskToken);
      const isObjGenMethod =
        ts.isMethodDeclaration(n) &&
        Boolean(n.asteriskToken) &&
        n.parent &&
        ts.isObjectLiteralExpression(n.parent);
      if ((isGenFn || isObjGenMethod) && !isCoroutineDslArg(n) && isNestedInsideFunction(n)) {
        push(
          "per-call-generator-in-function",
          "medium",
          n,
          "Generator function declared inside a function or method allocates a new V8 hidden class (Map) in old-generation space on every call, pinning its closure until major GC.",
          "Hoist the generator to a module-level function or class method and pass its inputs as explicit parameters.",
        );
        return;
      }
      ts.forEachChild(n, scanNestedGenerators);
    };
    scanNestedGenerators(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 82: weakmap-value-retains-key (prisma/prisma #31681 8ea2243eb)
  // Flags `weakMap.set(key, { ... key ... })` where a WeakMap entry's value
  // directly references its own key without deleting the entry in the same scope.
  // During V8's minor GC (Scavenger), WeakMap values are treated as live roots;
  // a value referencing its key promotes both to old-gen until a major GC pass.
  // -------------------------------------------------------------------------
  if (sourceText.includes("WeakMap") && sourceText.includes(".set(")) {
    const weakMapNames = new Set();
    const collectWeakMaps = (n) => {
      if (!n) return;
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        ts.isNewExpression(n.initializer) &&
        ts.isIdentifier(n.initializer.expression) &&
        n.initializer.expression.text === "WeakMap"
      ) {
        weakMapNames.add(n.name.text);
      }
      if (
        ts.isPropertyDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        ts.isNewExpression(n.initializer) &&
        ts.isIdentifier(n.initializer.expression) &&
        n.initializer.expression.text === "WeakMap"
      ) {
        weakMapNames.add(n.name.text);
      }
      ts.forEachChild(n, collectWeakMaps);
    };
    collectWeakMaps(sf);

    const exprDirectlyReferencesKey = (expr, keyName) => {
      if (!expr) return false;
      if (ts.isObjectLiteralExpression(expr)) {
        for (const prop of expr.properties) {
          if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === keyName) return true;
          if (
            ts.isPropertyAssignment(prop) &&
            ts.isIdentifier(prop.initializer) &&
            prop.initializer.text === keyName
          ) {
            return true;
          }
        }
      } else if (ts.isArrayLiteralExpression(expr)) {
        for (const el of expr.elements) {
          if (ts.isIdentifier(el) && el.text === keyName) return true;
        }
      }
      return false;
    };

    const scopeHasDelete = (node, mapName, keyName) => {
      let cur = node.parent;
      while (cur) {
        if (
          ts.isFunctionDeclaration(cur) ||
          ts.isFunctionExpression(cur) ||
          ts.isArrowFunction(cur) ||
          ts.isMethodDeclaration(cur) ||
          ts.isSourceFile(cur)
        ) {
          const text = cur.getText(sf);
          return (
            text.includes(`${mapName}.delete(${keyName})`) ||
            text.includes(`.${mapName}.delete(${keyName})`)
          );
        }
        cur = cur.parent;
      }
      return false;
    };

    const scanWeakMapSets = (n) => {
      if (!n) return;
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "set" &&
        n.arguments.length >= 2 &&
        ts.isIdentifier(n.arguments[0])
      ) {
        const recv = n.expression.expression;
        let mapName = null;
        if (ts.isIdentifier(recv) && weakMapNames.has(recv.text)) {
          mapName = recv.text;
        } else if (
          ts.isPropertyAccessExpression(recv) &&
          recv.expression.kind === ts.SyntaxKind.ThisKeyword &&
          weakMapNames.has(recv.name.text)
        ) {
          mapName = recv.name.text;
        }
        if (mapName) {
          const keyName = n.arguments[0].text;
          if (
            exprDirectlyReferencesKey(n.arguments[1], keyName) &&
            !scopeHasDelete(n, mapName, keyName)
          ) {
            push(
              "weakmap-value-retains-key",
              "high",
              n,
              `\`${mapName}.set(${keyName}, ...)\` stores a direct reference to its own key \`${keyName}\` inside the WeakMap value, preventing V8 young-gen GC from reclaiming the key until a full major GC cycle.`,
              `Omit \`${keyName}\` from the stored value (callers already hold \`${keyName}\` when looking it up) or explicitly call \`${mapName}.delete(${keyName})\` when done.`,
            );
          }
        }
      }
      ts.forEachChild(n, scanWeakMapSets);
    };
    scanWeakMapSets(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 83: per-call-getter-in-object-literal (prisma/prisma #31681 8ea2243eb)
  // Flags object-literal `get`/`set` accessors created inside a loop (where
  // every iteration allocates a new getter closure and a distinct V8 hidden
  // class in old-gen, pinning the captured loop/function scope until major GC).
  // -------------------------------------------------------------------------
  if (/(?:\bget\s+[A-Za-z_$[\]]|\bset\s+[A-Za-z_$[\]])/.test(sourceText)) {
    const scanLoopGetters = (n, inLoop) => {
      if (!n) return;
      const isLoop =
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isWhileStatement(n) ||
        ts.isDoStatement(n);
      const isLoopCallback =
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        /^(?:map|forEach|flatMap|reduce|filter)$/.test(n.expression.name.text);
      const nextInLoop = inLoop || isLoop || isLoopCallback;

      if (
        nextInLoop &&
        (ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)) &&
        n.parent &&
        ts.isObjectLiteralExpression(n.parent)
      ) {
        push(
          "per-call-getter-in-object-literal",
          "medium",
          n,
          "Object-literal getter/setter created inside a loop allocates a fresh V8 hidden class (Map) in old-generation space per iteration, retaining its closure scope until major GC.",
          "Use a plain data property, a class with a prototype getter/setter, or a single module-level shared getter function.",
        );
        return;
      }
      ts.forEachChild(n, (c) => scanLoopGetters(c, nextInLoop));
    };
    scanLoopGetters(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 84: per-call-object-create-prototype (prisma/prisma #31681 8ea2243eb)
  // Flags `Object.create(proto)` inside a function or loop where `proto` is a
  // freshly allocated local object literal (or local variable initialized to an
  // object literal). In V8, turning a per-call object into a prototype allocates
  // a new hidden class in old-gen on every call and pins it until major GC.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Object.create(")) {
    const scanLocalObjectCreate = (n, fnLocalObjVars) => {
      if (!n) return;
      const isFn =
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n) ||
        ts.isConstructorDeclaration(n);
      let nextVars = fnLocalObjVars;
      if (isFn) {
        nextVars = new Set();
        const collectLocals = (cur) => {
          if (!cur) return;
          if (
            cur !== n &&
            (ts.isFunctionDeclaration(cur) ||
              ts.isFunctionExpression(cur) ||
              ts.isArrowFunction(cur) ||
              ts.isMethodDeclaration(cur))
          ) {
            return;
          }
          if (
            ts.isVariableDeclaration(cur) &&
            ts.isIdentifier(cur.name) &&
            cur.initializer &&
            ts.isObjectLiteralExpression(cur.initializer)
          ) {
            nextVars.add(cur.name.text);
          }
          ts.forEachChild(cur, collectLocals);
        };
        if (n.body) collectLocals(n.body);
      }

      if (
        nextVars !== null &&
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === "Object" &&
        n.expression.name.text === "create" &&
        n.arguments.length >= 1
      ) {
        const arg0 = n.arguments[0];
        const isInlineObj = ts.isObjectLiteralExpression(arg0);
        const isLocalObjIdent = ts.isIdentifier(arg0) && nextVars.has(arg0.text);
        if (isInlineObj || isLocalObjIdent) {
          push(
            "per-call-object-create-prototype",
            "medium",
            n,
            "`Object.create(...)` with a freshly allocated local object as its prototype creates a new V8 prototype hidden class in old-generation space on every call, pinning the object until major GC.",
            "Copy properties into a plain object (`{ ...base, ...extra }`) or share a single module-level prototype or class.",
          );
        }
      }
      ts.forEachChild(n, (c) => scanLocalObjectCreate(c, nextVars));
    };
    scanLocalObjectCreate(sf, null);
  }

  // -------------------------------------------------------------------------
  // Rule 85: array-from-iterator-short-circuit (trpc/trpc #8234 f322de5a)
  // Flags `Array.from(map.values()).every(cb)` / `[...set.keys()].some(cb)`
  // / `.find(cb)` / `.findIndex(cb)` that materialize an entire Map/Set
  // iterator into a temporary Array only to run a short-circuiting predicate.
  // Skips callbacks that mutate the underlying collection (where a snapshot
  // array is intentionally required).
  // -------------------------------------------------------------------------
  {
    const SHORT_CIRCUIT_METHODS = new Set(["every", "some", "find", "findIndex"]);
    const ITER_METHODS = new Set(["values", "keys", "entries"]);
    const MUTATING_METHODS = new Set(["delete", "clear", "set", "add"]);

    const getIteratorSourceName = (expr) => {
      // Array.from(x.values())
      if (
        ts.isCallExpression(expr) &&
        ts.isPropertyAccessExpression(expr.expression) &&
        ts.isIdentifier(expr.expression.expression) &&
        expr.expression.expression.text === "Array" &&
        expr.expression.name.text === "from" &&
        expr.arguments.length === 1
      ) {
        const arg = expr.arguments[0];
        if (
          ts.isCallExpression(arg) &&
          arg.arguments.length === 0 &&
          ts.isPropertyAccessExpression(arg.expression) &&
          ITER_METHODS.has(arg.expression.name.text)
        ) {
          return {
            receiverText: arg.expression.expression.getText(sf),
            iterMethod: arg.expression.name.text,
            form: "Array.from",
          };
        }
      }
      // [...x.values()]
      if (
        ts.isArrayLiteralExpression(expr) &&
        expr.elements.length === 1 &&
        ts.isSpreadElement(expr.elements[0])
      ) {
        const spreadExpr = expr.elements[0].expression;
        if (
          ts.isCallExpression(spreadExpr) &&
          spreadExpr.arguments.length === 0 &&
          ts.isPropertyAccessExpression(spreadExpr.expression) &&
          ITER_METHODS.has(spreadExpr.expression.name.text)
        ) {
          return {
            receiverText: spreadExpr.expression.expression.getText(sf),
            iterMethod: spreadExpr.expression.name.text,
            form: "spread",
          };
        }
      }
      return null;
    };

    const callbackMutatesReceiver = (cb, receiverText) => {
      let mutates = false;
      const walkCb = (n) => {
        if (mutates) return;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          MUTATING_METHODS.has(n.expression.name.text) &&
          n.expression.expression.getText(sf) === receiverText
        ) {
          mutates = true;
          return;
        }
        ts.forEachChild(n, walkCb);
      };
      walkCb(cb);
      return mutates;
    };

    const scanIteratorShortCircuit = (n) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        SHORT_CIRCUIT_METHODS.has(n.expression.name.text) &&
        n.arguments.length >= 1
      ) {
        const iterInfo = getIteratorSourceName(n.expression.expression);
        if (iterInfo && !callbackMutatesReceiver(n.arguments[0], iterInfo.receiverText)) {
          const method = n.expression.name.text;
          push(
            "array-from-iterator-short-circuit",
            "medium",
            n,
            `${iterInfo.form === "Array.from" ? "Array.from" : "Array spread"} materializes all elements of \`${iterInfo.receiverText}.${iterInfo.iterMethod}()\` into a temporary array before calling short-circuiting \`.${method}()\`.`,
            `Iterate \`${iterInfo.receiverText}.${iterInfo.iterMethod}()\` directly with a \`for...of\` loop (or maintain an O(1) counter) to short-circuit with zero array allocation.`,
          );
        }
      }
      ts.forEachChild(n, scanIteratorShortCircuit);
    };
    scanIteratorShortCircuit(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 86: promise-race-outer-promise-in-loop (trpc/trpc ws.ts / sse.ts / Unpromise)
  // Flags `Promise.race([...])` or `Promise.any([...])` inside a loop where an
  // array element is a Promise identifier declared OUTSIDE the loop and never
  // reassigned inside it. Each iteration attaches a permanent `.then()`/`.catch()`
  // reaction to the long-lived promise that cannot be GC'd until it settles.
  // -------------------------------------------------------------------------
  {
    const isLoopNode = (n) =>
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n) ||
      ts.isForStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n);

    const collectDeclaredNamesInSubtree = (root, stopAtNestedFn = true) => {
      const names = new Set();
      const walk = (n) => {
        if (stopAtNestedFn && n !== root && ts.isFunctionLike(n)) return;
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
          names.add(n.name.text);
        }
        ts.forEachChild(n, walk);
      };
      walk(root);
      return names;
    };

    const isReassignedInSubtree = (root, identName) => {
      let reassigned = false;
      const walk = (n) => {
        if (reassigned) return;
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(n.left) &&
          n.left.text === identName
        ) {
          reassigned = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(root);
      return reassigned;
    };

    const scanPromiseRaceLoop = (n, outerDecls, activeLoop) => {
      let nextOuter = outerDecls;
      if (ts.isFunctionLike(n)) {
        nextOuter = new Set(outerDecls);
        for (const p of n.parameters) {
          if (ts.isIdentifier(p.name)) nextOuter.add(p.name.text);
        }
        // Reset activeLoop across nested function boundaries
        ts.forEachChild(n, (c) => scanPromiseRaceLoop(c, nextOuter, null));
        return;
      }
      if (ts.isBlock(n) && !activeLoop) {
        nextOuter = new Set(outerDecls);
        for (const stmt of n.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const d of stmt.declarationList.declarations) {
              if (ts.isIdentifier(d.name)) nextOuter.add(d.name.text);
            }
          }
        }
      }
      if (isLoopNode(n)) {
        const loopLocalDecls = collectDeclaredNamesInSubtree(n);
        const loopMeta = { node: n, outerDecls: nextOuter, localDecls: loopLocalDecls };
        ts.forEachChild(n, (c) => scanPromiseRaceLoop(c, nextOuter, loopMeta));
        return;
      }
      if (
        activeLoop &&
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === "Promise" &&
        (n.expression.name.text === "race" || n.expression.name.text === "any") &&
        n.arguments.length >= 1 &&
        ts.isArrayLiteralExpression(n.arguments[0])
      ) {
        for (const el of n.arguments[0].elements) {
          if (!ts.isIdentifier(el)) continue;
          const name = el.text;
          if (
            activeLoop.outerDecls.has(name) &&
            !activeLoop.localDecls.has(name) &&
            !isReassignedInSubtree(activeLoop.node, name)
          ) {
            push(
              "promise-race-outer-promise-in-loop",
              "high",
              n,
              `\`Promise.${n.expression.name.text}([..., ${name}])\` inside a loop attaches a new \`.then()\`/\`.catch()\` handler to outer promise \`${name}\` on every iteration, leaking memory until \`${name}\` settles.`,
              `Use an unsubscribe-capable race helper (e.g. \`Unpromise.race\`), attach an \`AbortSignal\` listener cleaned up per iteration, or settle via a single reusable deferred.`,
            );
            break;
          }
        }
      }
      ts.forEachChild(n, (c) => scanPromiseRaceLoop(c, nextOuter, activeLoop));
    };
    scanPromiseRaceLoop(sf, new Set(), null);
  }

  // -------------------------------------------------------------------------
  // Rule 87: abort-listener-after-await (trpc/trpc #8296 f5394450)
  // Flags registering `signal.addEventListener("abort", ...)` or
  // `signal.onabort = ...` AFTER an `await` inside an `async` function when
  // the signal was already in scope before the `await` and there is no
  // `.aborted` / `throwIfAborted` check in the function (so an abort that
  // fires during the `await` is permanently missed, leaking resources).
  // -------------------------------------------------------------------------
  {
    const getRootIdent = (expr) => {
      let cur = expr;
      while (ts.isPropertyAccessExpression(cur)) cur = cur.expression;
      return ts.isIdentifier(cur) ? cur.text : null;
    };

    const getAbortRegistrationTarget = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "addEventListener" &&
        node.arguments.length >= 2
      ) {
        const arg0 = node.arguments[0];
        if (
          (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) &&
          arg0.text === "abort"
        ) {
          return {
            node,
            targetText: node.expression.expression.getText(sf),
            root: getRootIdent(node.expression.expression),
          };
        }
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) &&
        node.left.name.text === "onabort" &&
        node.right.kind !== ts.SyntaxKind.NullKeyword &&
        !(ts.isIdentifier(node.right) && node.right.text === "undefined")
      ) {
        return {
          node,
          targetText: node.left.expression.getText(sf),
          root: getRootIdent(node.left.expression),
        };
      }
      return null;
    };

    const checkAsyncFnForPostAwaitAbort = (fn) => {
      if (!fn.body || !ts.isBlock(fn.body)) return;
      const isAsync = Boolean(fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
      if (!isAsync) return;

      let firstAwaitPos = Infinity;
      let hasAbortedGuard = false;
      const postAwaitDecls = new Set();
      const abortRegs = [];

      const scanBody = (n) => {
        if (n !== fn.body && ts.isFunctionLike(n)) return;
        if (ts.isAwaitExpression(n) && n.pos < firstAwaitPos) {
          firstAwaitPos = n.pos;
        }
        if (
          ts.isPropertyAccessExpression(n) &&
          (n.name.text === "aborted" || n.name.text === "throwIfAborted")
        ) {
          hasAbortedGuard = true;
        }
        if (
          ts.isCallExpression(n) &&
          ts.isIdentifier(n.expression) &&
          /(?:throwIfAborted|isAborted|checkAbort|stoppedByAbort|assertNotAborted)/i.test(
            n.expression.text,
          )
        ) {
          hasAbortedGuard = true;
        }
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.pos > firstAwaitPos) {
          postAwaitDecls.add(n.name.text);
        }
        const reg = getAbortRegistrationTarget(n);
        if (reg) abortRegs.push(reg);
        ts.forEachChild(n, scanBody);
      };
      scanBody(fn.body);

      if (firstAwaitPos === Infinity || hasAbortedGuard || abortRegs.length === 0) return;
      for (const reg of abortRegs) {
        if (reg.node.pos <= firstAwaitPos) continue;
        if (reg.root && postAwaitDecls.has(reg.root)) continue;
        push(
          "abort-listener-after-await",
          "high",
          reg.node,
          `Abort listener registered on \`${reg.targetText}\` after an \`await\` with no \`.aborted\` guard — if the signal aborts during the \`await\`, the listener never fires and the resource leaks.`,
          `Register the abort listener (or check \`${reg.targetText}.aborted\`) before the first \`await\`, and re-check \`${reg.targetText}.aborted\` immediately after awaiting.`,
        );
      }
    };

    const walkAsyncFns = (n) => {
      if (ts.isFunctionLike(n)) checkAsyncFnForPostAwaitAbort(n);
      ts.forEachChild(n, walkAsyncFns);
    };
    walkAsyncFns(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 88: discarded-array-map (trpc/trpc #7704 b135fde4)
  // Flags `.map(fn)` called as a standalone ExpressionStatement whose newly
  // allocated return Array is immediately discarded.
  // -------------------------------------------------------------------------
  {
    const scanDiscardedMap = (n) => {
      if (
        ts.isExpressionStatement(n) &&
        ts.isCallExpression(n.expression) &&
        ts.isPropertyAccessExpression(n.expression.expression) &&
        n.expression.expression.name.text === "map" &&
        n.expression.arguments.length >= 1 &&
        (ts.isArrowFunction(n.expression.arguments[0]) ||
          ts.isFunctionExpression(n.expression.arguments[0]))
      ) {
        push(
          "discarded-array-map",
          "medium",
          n,
          `\`${n.expression.expression.getText(sf)}(...)\` allocates a new array and immediately discards the return value.`,
          `Use a \`for...of\` loop (or \`.forEach()\`) for side effects so no throwaway array is allocated.`,
        );
      }
      ts.forEachChild(n, scanDiscardedMap);
    };
    scanDiscardedMap(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 89: uncleared-performance-measure (grafana/grafana #140201 af9902d8)
  // Flags `performance.measure(...)` called inside a function/method/callback
  // when the file never calls `clearMeasures(...)`. Every `performance.measure`
  // appends an entry to the browser PerformanceTimeline buffer that is never
  // GC'd until cleared, causing unbounded memory growth until the tab OOMs.
  // -------------------------------------------------------------------------
  if (/\bperformance\.measure\s*\(/.test(sourceText) && !/\bclearMeasures\b/.test(sourceText)) {
    const scanPerfMeasure = (n, inFunction) => {
      const nextInFn =
        inFunction ||
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n);
      if (
        inFunction &&
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === "performance" &&
        n.expression.name.text === "measure"
      ) {
        push(
          "uncleared-performance-measure",
          "high",
          n,
          "`performance.measure(...)` inside a function without `performance.clearMeasures(...)` accumulates PerformanceTimeline entries indefinitely until the tab OOMs.",
          "Call `performance.clearMeasures(name)` immediately after reading `.duration` (and `performance.clearMarks(...)` for temporary marks).",
        );
      }
      ts.forEachChild(n, (c) => scanPerfMeasure(c, nextInFn));
    };
    scanPerfMeasure(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 90: hoc-call-in-react-render (grafana/grafana #139596 a065cbd3)
  // Flags calling a React Higher-Order Component factory (`React.memo`, `memo`,
  // `React.forwardRef`, `forwardRef`, `withErrorBoundary`, `withTheme`,
  // `withTheme2`, `withRouter`) directly in a PascalCase React component render
  // body. Creating a new component type on every render forces React to unmount
  // and remount the entire subtree, losing state and re-running all effects.
  // -------------------------------------------------------------------------
  if (
    /\b(?:memo|forwardRef|withErrorBoundary|withTheme2?|withRouter)\s*\(/.test(sourceText) &&
    (relPath.endsWith(".tsx") || relPath.endsWith(".jsx"))
  ) {
    const HOC_FACTORIES = new Set([
      "memo",
      "forwardRef",
      "withErrorBoundary",
      "withTheme",
      "withTheme2",
      "withRouter",
    ]);

    const isHocCall = (node) => {
      if (!ts.isCallExpression(node)) return null;
      if (ts.isIdentifier(node.expression) && HOC_FACTORIES.has(node.expression.text)) {
        return node.expression.text;
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "React" &&
        (node.expression.name.text === "memo" || node.expression.name.text === "forwardRef")
      ) {
        return `React.${node.expression.name.text}`;
      }
      return null;
    };

    const containsJsx = (node) => {
      let found = false;
      const walk = (c) => {
        if (!c || found) return;
        if (ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c) || ts.isJsxFragment(c)) {
          found = true;
          return;
        }
        ts.forEachChild(c, walk);
      };
      walk(node);
      return found;
    };

    const checkComponentRenderBody = (body) => {
      if (!body) return;
      const walkRender = (c) => {
        if (!c) return;
        // Stop descending into nested functions/arrows/classes (e.g. useMemo callbacks, event handlers, helper factories)
        if (
          c !== body &&
          (ts.isFunctionDeclaration(c) ||
            ts.isFunctionExpression(c) ||
            ts.isArrowFunction(c) ||
            ts.isClassDeclaration(c) ||
            ts.isClassExpression(c))
        ) {
          return;
        }
        const hocName = isHocCall(c);
        if (hocName) {
          push(
            "hoc-call-in-react-render",
            "high",
            c,
            `Calling HOC factory \`${hocName}(...)\` directly inside a React component render body creates a new component identity every render, remounting the entire subtree.`,
            "Move the HOC call to module scope (or registration time) so the wrapped component type stays stable across renders.",
          );
          return;
        }
        ts.forEachChild(c, walkRender);
      };
      walkRender(body);
    };

    const scanComponents = (n) => {
      if (
        ts.isFunctionDeclaration(n) &&
        n.name &&
        /^[A-Z][A-Za-z0-9]*$/.test(n.name.text) &&
        n.body &&
        containsJsx(n.body)
      ) {
        checkComponentRenderBody(n.body);
      } else if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        /^[A-Z][A-Za-z0-9]*$/.test(n.name.text) &&
        n.initializer
      ) {
        let fn = n.initializer;
        // Only unwrap memo(...) / React.memo(...) / forwardRef(...) / React.forwardRef(...)
        // at declaration level — never unwrap useMemo(() => memo(...))!
        if (
          ts.isCallExpression(fn) &&
          fn.arguments.length >= 1 &&
          (ts.isArrowFunction(fn.arguments[0]) || ts.isFunctionExpression(fn.arguments[0]))
        ) {
          const callee = fn.expression;
          const isReactWrapper =
            (ts.isIdentifier(callee) && (callee.text === "memo" || callee.text === "forwardRef")) ||
            (ts.isPropertyAccessExpression(callee) &&
              ts.isIdentifier(callee.expression) &&
              callee.expression.text === "React" &&
              (callee.name.text === "memo" || callee.name.text === "forwardRef"));
          if (isReactWrapper) {
            fn = fn.arguments[0];
          }
        }
        if ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && containsJsx(fn.body)) {
          checkComponentRenderBody(fn.body);
        }
      }
      ts.forEachChild(n, scanComponents);
    };
    scanComponents(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 91: rhf-watch-from-form-context (grafana/grafana #136964 01812638a)
  // Flags destructuring `watch` from `useFormContext()` (react-hook-form) and
  // calling `watch(...)` in the render body. Calling `watch()` from
  // `useFormContext()` subscribes at the FormProvider root and re-renders the
  // entire form on every watched field change; use `useWatch({ control, name })`
  // to isolate re-renders to the reading component.
  // -------------------------------------------------------------------------
  if (
    /\buseFormContext\b/.test(sourceText) &&
    /\bwatch\b/.test(sourceText) &&
    /['"]react-hook-form['"]/.test(sourceText)
  ) {
    const scanFormContextWatch = (n) => {
      if (
        (ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
        n.body &&
        ts.isBlock(n.body)
      ) {
        const watchNames = new Set();
        const formObjNames = new Set();
        for (const stmt of n.body.statements) {
          if (!ts.isVariableStatement(stmt)) continue;
          for (const decl of stmt.declarationList.declarations) {
            if (!decl.initializer || !ts.isCallExpression(decl.initializer)) continue;
            const callee = decl.initializer.expression;
            const isUseFormCtx =
              (ts.isIdentifier(callee) && callee.text === "useFormContext") ||
              (ts.isPropertyAccessExpression(callee) && callee.name.text === "useFormContext");
            if (!isUseFormCtx) continue;
            if (ts.isObjectBindingPattern(decl.name)) {
              for (const el of decl.name.elements) {
                const propName = el.propertyName
                  ? ts.isIdentifier(el.propertyName)
                    ? el.propertyName.text
                    : null
                  : ts.isIdentifier(el.name)
                    ? el.name.text
                    : null;
                if (propName === "watch" && ts.isIdentifier(el.name)) {
                  watchNames.add(el.name.text);
                }
              }
            } else if (ts.isIdentifier(decl.name)) {
              formObjNames.add(decl.name.text);
            }
          }
        }

        if (watchNames.size > 0 || formObjNames.size > 0) {
          let reported = false;
          const walkRenderBody = (c) => {
            if (!c || reported) return;
            // Do not descend into nested functions (useEffect/useCallback/event handlers)
            if (
              c !== n.body &&
              (ts.isFunctionDeclaration(c) || ts.isFunctionExpression(c) || ts.isArrowFunction(c))
            ) {
              return;
            }
            if (ts.isCallExpression(c)) {
              const isWatchCall =
                (ts.isIdentifier(c.expression) && watchNames.has(c.expression.text)) ||
                (ts.isPropertyAccessExpression(c.expression) &&
                  ts.isIdentifier(c.expression.expression) &&
                  formObjNames.has(c.expression.expression.text) &&
                  c.expression.name.text === "watch");
              if (isWatchCall) {
                // Skip callback subscription overload: watch((data, info) => ...)
                const firstArg = c.arguments[0];
                if (
                  firstArg &&
                  (ts.isArrowFunction(firstArg) || ts.isFunctionExpression(firstArg))
                ) {
                  return;
                }
                reported = true;
                push(
                  "rhf-watch-from-form-context",
                  "high",
                  c,
                  "Calling `watch()` from `useFormContext()` in render subscribes at the form root and re-renders the entire form on every change.",
                  "Replace with `useWatch({ control, name })` from `react-hook-form` so only this component re-renders.",
                );
                return;
              }
            }
            ts.forEachChild(c, walkRenderBody);
          };
          walkRenderBody(n.body);
        }
      }
      ts.forEachChild(n, scanFormContextWatch);
    };
    scanFormContextWatch(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 92: sort-comparator-linear-scan (grafana/grafana #137611 7708ab649)
  // Flags linear array scans (`.includes()`, `.indexOf()`, `.lastIndexOf()`,
  // `.find()`, `.findIndex()`) on an outer array using a comparator parameter
  // inside `.sort((a, b) => ...)` / `.toSorted((a, b) => ...)`. Turns
  // O(N log N) sorting into O(N * M * log N).
  // -------------------------------------------------------------------------
  if (/\.(?:sort|toSorted)\s*\(/.test(sourceText)) {
    const LINEAR_SCAN_METHODS = new Set([
      "includes",
      "indexOf",
      "lastIndexOf",
      "find",
      "findIndex",
    ]);

    const collectSortParamNames = (fn) => {
      const names = new Set();
      for (const p of fn.parameters) {
        if (ts.isIdentifier(p.name)) names.add(p.name.text);
        else if (ts.isObjectBindingPattern(p.name) || ts.isArrayBindingPattern(p.name)) {
          for (const el of p.name.elements) {
            if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) names.add(el.name.text);
          }
        }
      }
      return names;
    };

    const refsAnyParam = (node, paramNames) => {
      let used = false;
      const walk = (c) => {
        if (!c || used) return;
        if (ts.isIdentifier(c) && paramNames.has(c.text)) {
          if (
            !(ts.isPropertyAccessExpression(c.parent) && c.parent.name === c) &&
            !(ts.isPropertyAssignment(c.parent) && c.parent.name === c)
          ) {
            used = true;
            return;
          }
        }
        ts.forEachChild(c, walk);
      };
      walk(node);
      return used;
    };

    const unwrapExpr = (expr) => {
      let cur = expr;
      while (cur) {
        if (
          ts.isAsExpression(cur) ||
          ts.isSatisfiesExpression(cur) ||
          ts.isParenthesizedExpression(cur) ||
          ts.isTypeAssertionExpression(cur)
        ) {
          cur = cur.expression;
        } else if (
          ts.isCallExpression(cur) &&
          ts.isPropertyAccessExpression(cur.expression) &&
          ts.isIdentifier(cur.expression.expression) &&
          cur.expression.expression.text === "Object" &&
          cur.expression.name.text === "freeze" &&
          cur.arguments.length >= 1
        ) {
          cur = cur.arguments[0];
        } else {
          break;
        }
      }
      return cur;
    };

    // Collect const identifiers bound to small static array literals (<= 12 elements)
    // so tiny constant priority/phase tables (e.g. `const PHASES = ['a', 'b', 'c'] as const`)
    // are not flagged as unbounded O(N * M * log N) scans.
    const smallStaticArrays = new Set();
    const collectSmallArrays = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const inner = unwrapExpr(node.initializer);
        if (ts.isArrayLiteralExpression(inner) && inner.elements.length <= 12) {
          smallStaticArrays.add(node.name.text);
        }
      }
      ts.forEachChild(node, collectSmallArrays);
    };
    collectSmallArrays(sf);

    const isTinyStaticLiteral = (expr) => {
      const inner = unwrapExpr(expr);
      if (
        ts.isStringLiteral(inner) ||
        ts.isNoSubstitutionTemplateLiteral(inner) ||
        ts.isTemplateExpression(inner)
      ) {
        return true;
      }
      if (ts.isArrayLiteralExpression(inner) && inner.elements.length <= 12) {
        return true;
      }
      if (ts.isIdentifier(inner)) {
        if (smallStaticArrays.has(inner.text)) return true;
        // Upper-snake-case imported constant order/phase tables (e.g. LAYER_ORDER, PHASES)
        // are small static enums, not unbounded user-data arrays.
        if (/^[A-Z][A-Z0-9_]{2,}$/.test(inner.text)) return true;
      }
      return false;
    };

    const scanSortLinearScan = (n) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        (n.expression.name.text === "sort" || n.expression.name.text === "toSorted") &&
        n.arguments.length >= 1
      ) {
        const cb = n.arguments[0];
        if ((ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters.length >= 2) {
          const paramNames = collectSortParamNames(cb);
          if (paramNames.size > 0) {
            let reported = false;
            const walkBody = (c) => {
              if (!c || reported) return;
              if (
                c !== cb &&
                (ts.isArrowFunction(c) || ts.isFunctionExpression(c) || ts.isFunctionDeclaration(c))
              ) {
                return;
              }
              if (
                ts.isCallExpression(c) &&
                ts.isPropertyAccessExpression(c.expression) &&
                LINEAR_SCAN_METHODS.has(c.expression.name.text) &&
                c.arguments.length >= 1
              ) {
                const receiver = c.expression.expression;
                const method = c.expression.name.text;
                const arg0 = c.arguments[0];
                if (
                  !isTinyStaticLiteral(receiver) &&
                  !refsAnyParam(receiver, paramNames) &&
                  refsAnyParam(arg0, paramNames)
                ) {
                  reported = true;
                  push(
                    "sort-comparator-linear-scan",
                    "high",
                    c,
                    `\`${receiver.getText(sf)}.${method}(...)\` inside \`.${n.expression.name.text}()\` comparator performs an O(M) linear scan on every comparison, turning sorting into O(N * M * log N).`,
                    "Pre-index the lookup array into a `Set` or `Map<key, index>` in O(M) before calling `.sort()`.",
                  );
                  return;
                }
              }
              ts.forEachChild(c, walkBody);
            };
            walkBody(cb.body);
          }
        }
      }
      ts.forEachChild(n, scanSortLinearScan);
    };
    scanSortLinearScan(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 93: promise-race-timeout-leak (directus/directus #28178 84feabef)
  // Flags `Promise.race([...])` racing a `new Promise` that schedules a
  // `setTimeout` without capturing the timer ID / clearing it via `clearTimeout`
  // (or calling `.unref()`), leaking active timers and closure references on
  // every fast-path win.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Promise.race") && sourceText.includes("setTimeout")) {
    const isNewPromiseWithUncapturedTimeout = (expr) => {
      if (!expr || !ts.isNewExpression(expr)) return false;
      if (!ts.isIdentifier(expr.expression) || expr.expression.text !== "Promise") return false;
      const exec = expr.arguments?.[0];
      if (!exec || !(ts.isArrowFunction(exec) || ts.isFunctionExpression(exec))) return false;
      let hasUncapturedTimeout = false;
      let hasUnref = false;
      const walkExec = (c) => {
        if (!c) return;
        if (
          ts.isCallExpression(c) &&
          ts.isPropertyAccessExpression(c.expression) &&
          c.expression.name.text === "unref"
        ) {
          hasUnref = true;
        }
        if (
          ts.isCallExpression(c) &&
          ts.isIdentifier(c.expression) &&
          c.expression.text === "setTimeout"
        ) {
          const p = c.parent;
          const isCaptured =
            (p && ts.isVariableDeclaration(p) && p.initializer === c) ||
            (p &&
              ts.isBinaryExpression(p) &&
              p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              p.right === c) ||
            (p && ts.isPropertyAccessExpression(p) && p.expression === c);
          if (!isCaptured) {
            hasUncapturedTimeout = true;
          }
        }
        ts.forEachChild(c, walkExec);
      };
      walkExec(exec.body);
      return hasUncapturedTimeout && !hasUnref;
    };

    const scanRaceTimeoutLeak = (fn) => {
      if (!fn || !fn.body) return;
      const bodyText = fn.body.getText(sf);
      if (!bodyText.includes("Promise.race") || !bodyText.includes("setTimeout")) return;
      if (bodyText.includes("clearTimeout")) return;

      const localTimeoutPromises = new Set();
      const collectDecls = (c) => {
        if (!c) return;
        if (c !== fn && ts.isFunctionLike(c)) return;
        if (
          ts.isVariableDeclaration(c) &&
          ts.isIdentifier(c.name) &&
          c.initializer &&
          isNewPromiseWithUncapturedTimeout(c.initializer)
        ) {
          localTimeoutPromises.add(c.name.text);
        }
        ts.forEachChild(c, collectDecls);
      };
      collectDecls(fn.body);

      const findRaces = (c) => {
        if (!c) return;
        if (c !== fn && ts.isFunctionLike(c)) return;
        if (
          ts.isCallExpression(c) &&
          ts.isPropertyAccessExpression(c.expression) &&
          ts.isIdentifier(c.expression.expression) &&
          c.expression.expression.text === "Promise" &&
          c.expression.name.text === "race" &&
          c.arguments.length >= 1 &&
          ts.isArrayLiteralExpression(c.arguments[0])
        ) {
          for (const elem of c.arguments[0].elements) {
            const leaks =
              isNewPromiseWithUncapturedTimeout(elem) ||
              (ts.isIdentifier(elem) && localTimeoutPromises.has(elem.text));
            if (leaks) {
              push(
                "promise-race-timeout-leak",
                "high",
                c,
                "`Promise.race(...)` races a `setTimeout` promise without capturing or clearing the timer ID, leaking an active timer handle on every fast win.",
                "Capture `const timerId = setTimeout(...)` and call `clearTimeout(timerId)` inside a `finally` block after `Promise.race(...)` settles.",
              );
              break;
            }
          }
        }
        ts.forEachChild(c, findRaces);
      };
      findRaces(fn.body);
    };

    const walkForRaceTimeout = (n) => {
      if (ts.isFunctionLike(n)) scanRaceTimeoutLeak(n);
      ts.forEachChild(n, walkForRaceTimeout);
    };
    walkForRaceTimeout(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 94: promise-race-subscribe-leak (directus/directus #28178 84feabef)
  // Flags `Promise.race([...])` where a raced `new Promise(...)` registers a
  // `.subscribe(...)` / `.on(...)` / `.onAction(...)` / `.addEventListener(...)`
  // listener, and the enclosing function has no `finally` cleanup calling
  // `.unsubscribe` / `.off` / `.offAction` / `.removeListener` / `.removeEventListener`.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("Promise.race") &&
    /\.(?:subscribe|on|onAction|addEventListener)\s*\(/.test(sourceText)
  ) {
    const SUB_METHODS = new Set(["subscribe", "on", "onAction", "addEventListener"]);
    const UNSUB_RE = /\.(?:unsubscribe|off|offAction|removeListener|removeEventListener)\s*\(/;

    const isSubscribingPromise = (expr) => {
      if (!expr || !ts.isNewExpression(expr)) return false;
      if (!ts.isIdentifier(expr.expression) || expr.expression.text !== "Promise") return false;
      const exec = expr.arguments?.[0];
      if (!exec || !(ts.isArrowFunction(exec) || ts.isFunctionExpression(exec))) return false;
      let foundSub = false;
      const walkExec = (c) => {
        if (!c || foundSub) return;
        if (
          ts.isCallExpression(c) &&
          ts.isPropertyAccessExpression(c.expression) &&
          SUB_METHODS.has(c.expression.name.text) &&
          c.arguments.length >= 2
        ) {
          // Ignore `{ once: true }` addEventListener registrations
          const optsArg = c.arguments[2];
          if (
            c.expression.name.text === "addEventListener" &&
            optsArg &&
            /\bonce\s*:\s*true\b/.test(optsArg.getText(sf))
          ) {
            return;
          }
          foundSub = true;
        }
        ts.forEachChild(c, walkExec);
      };
      walkExec(exec.body);
      return foundSub;
    };

    const hasFinallyCleanup = (fnBody) => {
      let cleaned = false;
      const walk = (c) => {
        if (!c || cleaned) return;
        if (ts.isTryStatement(c) && c.finallyBlock && UNSUB_RE.test(c.finallyBlock.getText(sf))) {
          cleaned = true;
          return;
        }
        if (
          ts.isCallExpression(c) &&
          ts.isPropertyAccessExpression(c.expression) &&
          c.expression.name.text === "finally" &&
          c.arguments.length >= 1 &&
          UNSUB_RE.test(c.arguments[0].getText(sf))
        ) {
          cleaned = true;
          return;
        }
        ts.forEachChild(c, walk);
      };
      walk(fnBody);
      return cleaned;
    };

    const scanRaceSubLeak = (fn) => {
      if (!fn || !fn.body) return;
      const bodyText = fn.body.getText(sf);
      if (!bodyText.includes("Promise.race")) return;
      if (hasFinallyCleanup(fn.body)) return;

      const localSubPromises = new Set();
      const collectDecls = (c) => {
        if (!c) return;
        if (c !== fn && ts.isFunctionLike(c)) return;
        if (
          ts.isVariableDeclaration(c) &&
          ts.isIdentifier(c.name) &&
          c.initializer &&
          isSubscribingPromise(c.initializer)
        ) {
          localSubPromises.add(c.name.text);
        }
        ts.forEachChild(c, collectDecls);
      };
      collectDecls(fn.body);

      const findRaces = (c) => {
        if (!c) return;
        if (c !== fn && ts.isFunctionLike(c)) return;
        if (
          ts.isCallExpression(c) &&
          ts.isPropertyAccessExpression(c.expression) &&
          ts.isIdentifier(c.expression.expression) &&
          c.expression.expression.text === "Promise" &&
          c.expression.name.text === "race" &&
          c.arguments.length >= 1 &&
          ts.isArrayLiteralExpression(c.arguments[0])
        ) {
          for (const elem of c.arguments[0].elements) {
            const leaks =
              isSubscribingPromise(elem) ||
              (ts.isIdentifier(elem) && localSubPromises.has(elem.text));
            if (leaks) {
              push(
                "promise-race-subscribe-leak",
                "high",
                c,
                "`Promise.race(...)` races a listener/subscription promise without unsubscribing in a `finally` block — when the competing branch settles first, the subscription leaks permanently.",
                "Store the listener reference outside the `Promise` constructor and call `unsubscribe()` / `off()` / `removeEventListener()` inside a `finally` block.",
              );
              break;
            }
          }
        }
        ts.forEachChild(c, findRaces);
      };
      findRaces(fn.body);
    };

    const walkForRaceSub = (n) => {
      if (ts.isFunctionLike(n)) scanRaceSubLeak(n);
      ts.forEachChild(n, walkForRaceSub);
    };
    walkForRaceSub(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 95: timeout-missing-listener-cleanup (directus/directus #28117 63a554b7)
  // Flags a function that pairs `const timer = setTimeout(onTimeout, ms)` with
  // a listener registered via `.on` / `.onAction` / `.addEventListener` whose
  // own callback calls BOTH `clearTimeout(timer)` and `.off`/`.offAction`/
  // `.removeListener`/`.removeEventListener` (proving it is a timeout-guarded
  // listener), while `onTimeout` forgets to deregister the listener.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("setTimeout") &&
    sourceText.includes("clearTimeout") &&
    /\.(?:off|offAction|removeListener|removeEventListener)\s*\(/.test(sourceText)
  ) {
    const ON_METHODS = new Set(["on", "onAction", "addEventListener"]);
    const OFF_METHODS = new Set(["off", "offAction", "removeListener", "removeEventListener"]);

    const scanTimeoutListenerLeak = (fn) => {
      if (!fn || !fn.body || !ts.isBlock(fn.body)) return;
      const bodyText = fn.body.getText(sf);
      if (!bodyText.includes("setTimeout") || !bodyText.includes("clearTimeout")) return;

      const timers = new Map(); // timerVar -> timeoutCallbackNode
      const handlers = new Map(); // handlerVar -> handlerFnNode
      const registeredHandlers = new Set();

      const walk = (c) => {
        if (!c) return;
        if (c !== fn && ts.isFunctionLike(c)) return;
        if (ts.isVariableDeclaration(c) && ts.isIdentifier(c.name) && c.initializer) {
          if (
            ts.isCallExpression(c.initializer) &&
            ts.isIdentifier(c.initializer.expression) &&
            c.initializer.expression.text === "setTimeout" &&
            c.initializer.arguments.length >= 1 &&
            (ts.isArrowFunction(c.initializer.arguments[0]) ||
              ts.isFunctionExpression(c.initializer.arguments[0]))
          ) {
            timers.set(c.name.text, c.initializer.arguments[0]);
          } else if (ts.isArrowFunction(c.initializer) || ts.isFunctionExpression(c.initializer)) {
            handlers.set(c.name.text, c.initializer);
          }
        } else if (ts.isFunctionDeclaration(c) && c.name) {
          handlers.set(c.name.text, c);
        }
        if (
          ts.isCallExpression(c) &&
          ts.isPropertyAccessExpression(c.expression) &&
          ON_METHODS.has(c.expression.name.text) &&
          c.arguments.length >= 2 &&
          ts.isIdentifier(c.arguments[1])
        ) {
          registeredHandlers.add(c.arguments[1].text);
        }
        ts.forEachChild(c, walk);
      };
      walk(fn.body);

      if (timers.size === 0 || registeredHandlers.size === 0) return;

      for (const handlerName of registeredHandlers) {
        const handlerNode = handlers.get(handlerName);
        if (!handlerNode || !handlerNode.body) continue;
        const handlerText = handlerNode.body.getText(sf);
        const deregistersSelf = Array.from(OFF_METHODS).some((m) =>
          new RegExp(`\\.${m}\\s*\\([^)]*\\b${handlerName}\\b`).test(handlerText),
        );
        if (!deregistersSelf) continue;

        for (const [timerName, timeoutCb] of timers.entries()) {
          if (!new RegExp(`\\bclearTimeout\\s*\\(\\s*${timerName}\\s*\\)`).test(handlerText)) {
            continue;
          }
          const timeoutText = timeoutCb.body.getText(sf);
          const timeoutDeregisters =
            Array.from(OFF_METHODS).some((m) =>
              new RegExp(`\\.${m}\\s*\\([^)]*\\b${handlerName}\\b`).test(timeoutText),
            ) || /\bcleanup\s*\(\s*\)/.test(timeoutText);
          if (!timeoutDeregisters) {
            push(
              "timeout-missing-listener-cleanup",
              "high",
              timeoutCb,
              `\`setTimeout\` callback for \`${timerName}\` does not deregister \`${handlerName}\`, even though \`${handlerName}\` clears \`${timerName}\` and removes itself on success — every timeout leaks a permanent listener.`,
              `Deregister \`${handlerName}\` (via \`.off()\` / \`.removeEventListener()\`) inside the \`setTimeout\` callback as well.`,
            );
          }
        }
      }
    };

    const walkForTimeoutListener = (n) => {
      if (ts.isFunctionLike(n)) scanTimeoutListenerLeak(n);
      ts.forEachChild(n, walkForTimeoutListener);
    };
    walkForTimeoutListener(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 96: sequential-await-before-queue-add (directus/directus #27989 b1d7a45a)
  // Flags loops that enqueue tasks into a concurrency-bounded queue
  // (`queue.add(...)`, `pool.add(...)`, `limiter.schedule(...)`) while also
  // directly `await`-ing I/O or async work in the same loop body outside the
  // queued callback, serializing per-item round trips before enqueuing.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("await") &&
    /\b[A-Za-z0-9_$]*(?:queue|pool|limiter|concurrency)[A-Za-z0-9_$]*\.(?:add|enqueue|schedule)\s*\(/i.test(
      sourceText,
    )
  ) {
    const QUEUE_RECV_RE = /(?:queue|pool|limiter|concurrency)/i;
    const QUEUE_ADD_METHODS = new Set(["add", "enqueue", "schedule"]);
    const IO_AWAIT_RE =
      /\b(?:read|readFile|write|writeFile|stat|lstat|mkdir|readdir|open|unlink|copyFile|rename|exists|fetch|request|get|post|put|patch|delete|head|download|upload|query|select|insert|update|exec|execute|compareFileMetadata)\s*\(/i;

    const scanQueueLoops = (n) => {
      if (!n) return;
      if (
        ts.isForStatement(n) ||
        ts.isForOfStatement(n) ||
        ts.isForInStatement(n) ||
        ts.isWhileStatement(n)
      ) {
        let queueAddNode = null;
        let serialAwaitNode = null;
        const walkLoopBody = (c) => {
          if (!c) return;
          if (ts.isFunctionLike(c)) return;
          if (
            !queueAddNode &&
            ts.isCallExpression(c) &&
            ts.isPropertyAccessExpression(c.expression) &&
            QUEUE_ADD_METHODS.has(c.expression.name.text) &&
            QUEUE_RECV_RE.test(c.expression.expression.getText(sf)) &&
            c.arguments.length >= 1 &&
            (ts.isArrowFunction(c.arguments[0]) || ts.isFunctionExpression(c.arguments[0]))
          ) {
            queueAddNode = c;
          }
          if (!serialAwaitNode && ts.isAwaitExpression(c)) {
            const inner = c.expression;
            const isQueueCall =
              ts.isCallExpression(inner) &&
              ts.isPropertyAccessExpression(inner.expression) &&
              QUEUE_RECV_RE.test(inner.expression.expression.getText(sf));
            if (!isQueueCall && IO_AWAIT_RE.test(inner.getText(sf))) {
              serialAwaitNode = c;
            }
          }
          ts.forEachChild(c, walkLoopBody);
        };
        walkLoopBody(n.statement);
        if (
          queueAddNode &&
          serialAwaitNode &&
          serialAwaitNode.getStart(sf) < queueAddNode.getStart(sf)
        ) {
          push(
            "sequential-await-before-queue-add",
            "high",
            serialAwaitNode,
            "Loop `await`s per-item async work before calling `queue.add(...)`, serializing round-trips one-by-one and defeating the concurrency queue.",
            "Move the per-item `await` work inside the async callback passed to `queue.add(() => ...)` so all per-item I/O runs concurrently up to the queue's concurrency limit.",
          );
        }
      }
      ts.forEachChild(n, scanQueueLoops);
    };
    scanQueueLoops(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 97: redis-keys-blocking-scan (directus/directus #28214 9f2d2e48)
  // Flags `redis.keys(pattern)` calls in runtime code: Redis `KEYS` performs an
  // O(N) blocking scan over the entire keyspace on the single-threaded Redis
  // server, stalling all concurrent requests.
  // -------------------------------------------------------------------------
  if (/\.keys\s*\(/.test(sourceText) && /redis/i.test(sourceText)) {
    const REDIS_RECV_RE = /redis/i;
    const scanRedisKeys = (n) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "keys" &&
        REDIS_RECV_RE.test(n.expression.expression.getText(sf)) &&
        n.arguments.length >= 1 &&
        (ts.isStringLiteral(n.arguments[0]) ||
          ts.isNoSubstitutionTemplateLiteral(n.arguments[0]) ||
          ts.isTemplateExpression(n.arguments[0]))
      ) {
        push(
          "redis-keys-blocking-scan",
          "high",
          n,
          `\`${n.expression.getText(sf)}(...)\` invokes Redis \`KEYS\`, which blocks the single-threaded Redis server for O(N) over the entire keyspace.`,
          "Use cursor-based `SCAN` (`scanStream`) for incremental iteration or store namespaced keys in a Redis Hash (`HSET`/`UNLINK`) for O(1) clears.",
        );
      }
      ts.forEachChild(n, scanRedisKeys);
    };
    scanRedisKeys(sf);
  }

  // Rule 93: abort-listener-self-removing-only (facebook/react #37315 77ed3f54)
  // Attaching an `abort` listener to an AbortSignal that only removes itself inside its own
  // handler body leaks the closure (and retains composite/timeout signals as GC roots) on every
  // success path where the signal never aborts.
  if (!sf.parseDiagnostics?.length) {
    const hasOnceOrSignalOption = (optNode) => {
      if (!optNode || !ts.isObjectLiteralExpression(optNode)) return false;
      for (const prop of optNode.properties) {
        if (ts.isSpreadAssignment(prop)) return true;
        if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
          if (prop.name.text === "signal") return true;
          if (prop.name.text === "once" && prop.initializer.kind === ts.SyntaxKind.TrueKeyword) {
            return true;
          }
        } else if (ts.isShorthandPropertyAssignment(prop)) {
          if (prop.name.text === "signal" || prop.name.text === "once") return true;
        }
      }
      return false;
    };

    const isSignalListenerCall = (node, methodName, sigText, handlerName) => {
      if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) {
        return false;
      }
      if (node.expression.name.text !== methodName) return false;
      if (node.arguments.length < 2) return false;
      const arg0 = node.arguments[0];
      const arg1 = node.arguments[1];
      if (!ts.isStringLiteralLike(arg0) || arg0.text !== "abort") return false;
      if (!ts.isIdentifier(arg1) || arg1.text !== handlerName) return false;
      return node.expression.expression.getText(sf) === sigText;
    };

    const scanSelfRemovingAbort = (fnNode) => {
      if (
        (ts.isFunctionDeclaration(fnNode) ||
          ts.isFunctionExpression(fnNode) ||
          ts.isArrowFunction(fnNode) ||
          ts.isMethodDeclaration(fnNode)) &&
        fnNode.body &&
        ts.isBlock(fnNode.body)
      ) {
        // Collect local handler declarations in this function scope
        const localHandlers = new Map();
        for (const stmt of fnNode.body.statements) {
          if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
            localHandlers.set(stmt.name.text, { decl: stmt, body: stmt.body });
          } else if (ts.isVariableStatement(stmt)) {
            for (const d of stmt.declarationList.declarations) {
              if (
                ts.isIdentifier(d.name) &&
                d.initializer &&
                (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
              ) {
                localHandlers.set(d.name.text, { decl: d, body: d.initializer.body });
              }
            }
          }
        }

        if (localHandlers.size > 0) {
          const addCalls = [];
          const findAdds = (n) => {
            if (
              n !== fnNode &&
              (ts.isFunctionDeclaration(n) ||
                ts.isFunctionExpression(n) ||
                ts.isArrowFunction(n) ||
                ts.isMethodDeclaration(n))
            ) {
              return;
            }
            if (
              ts.isCallExpression(n) &&
              ts.isPropertyAccessExpression(n.expression) &&
              n.expression.name.text === "addEventListener" &&
              n.arguments.length >= 2 &&
              ts.isStringLiteralLike(n.arguments[0]) &&
              n.arguments[0].text === "abort" &&
              ts.isIdentifier(n.arguments[1]) &&
              !hasOnceOrSignalOption(n.arguments[2])
            ) {
              const handlerName = n.arguments[1].text;
              if (localHandlers.has(handlerName)) {
                addCalls.push({
                  node: n,
                  sigText: n.expression.expression.getText(sf),
                  handlerName,
                });
              }
            }
            ts.forEachChild(n, findAdds);
          };
          findAdds(fnNode.body);

          for (const { node: addNode, sigText, handlerName } of addCalls) {
            const { decl, body: handlerBody } = localHandlers.get(handlerName);
            let removedInside = false;
            let removedOutside = false;
            let handlerEscapes = false;

            const checkInside = (n) => {
              if (isSignalListenerCall(n, "removeEventListener", sigText, handlerName)) {
                removedInside = true;
              }
              ts.forEachChild(n, checkInside);
            };
            checkInside(handlerBody);
            if (!removedInside) continue;

            const checkOutside = (n) => {
              if (n === decl || n === handlerBody || n === addNode) return;
              if (isSignalListenerCall(n, "removeEventListener", sigText, handlerName)) {
                removedOutside = true;
                return;
              }
              if (ts.isIdentifier(n) && n.text === handlerName) {
                const parent = n.parent;
                const isPropName =
                  (ts.isPropertyAccessExpression(parent) && parent.name === n) ||
                  (ts.isPropertyAssignment(parent) && parent.name === n);
                if (!isPropName) {
                  handlerEscapes = true;
                }
              }
              ts.forEachChild(n, checkOutside);
            };
            checkOutside(fnNode.body);

            if (!removedOutside && !handlerEscapes) {
              push(
                "abort-listener-self-removing-only",
                "high",
                addNode,
                `\`${sigText}.addEventListener('abort', ${handlerName})\` only removes \`${handlerName}\` inside itself; on the normal/success path the listener stays attached and retains its closure (and composite/timeout signals) in memory.`,
                "Remove the abort listener on completion/error (e.g. in a `finally` block) or bind it with `{ signal: lifetimeController.signal }`.",
              );
            }
          }
        }
      }
      ts.forEachChild(fnNode, scanSelfRemovingAbort);
    };
    scanSelfRemovingAbort(sf);
  }

  // Rule 94: write-only-collection (facebook/react #37699 7c6ac13e)
  // A local `new Map()` / `new Set()` populated via `.set`/`.add`/`.delete`/`.clear` but never
  // read, iterated, returned, or passed anywhere wastes heap allocations and hash-table updates.
  if (!sf.parseDiagnostics?.length) {
    const WRITE_ONLY_METHODS = new Set(["set", "add", "delete", "clear"]);

    const isCollectionCtor = (expr) => {
      if (!expr || !ts.isNewExpression(expr)) return null;
      if (ts.isIdentifier(expr.expression)) {
        if (expr.expression.text === "Map" || expr.expression.text === "Set") {
          return expr.expression.text;
        }
      }
      return null;
    };

    const isTypePosition = (node) => {
      let cur = node.parent;
      while (cur) {
        if (
          ts.isTypeNode(cur) ||
          ts.isTypeAliasDeclaration(cur) ||
          ts.isInterfaceDeclaration(cur)
        ) {
          return true;
        }
        cur = cur.parent;
      }
      return false;
    };

    const scanWriteOnlyCollections = (fnNode) => {
      if (
        (ts.isFunctionDeclaration(fnNode) ||
          ts.isFunctionExpression(fnNode) ||
          ts.isArrowFunction(fnNode) ||
          ts.isMethodDeclaration(fnNode)) &&
        fnNode.body &&
        ts.isBlock(fnNode.body)
      ) {
        const candidates = [];
        for (const stmt of fnNode.body.statements) {
          if (!ts.isVariableStatement(stmt)) continue;
          const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
          if (!isConst) continue;
          for (const decl of stmt.declarationList.declarations) {
            if (!ts.isIdentifier(decl.name)) continue;
            const kind = isCollectionCtor(decl.initializer);
            if (kind) {
              candidates.push({ name: decl.name.text, kind, decl });
            }
          }
        }

        for (const { name, kind, decl } of candidates) {
          let writes = 0;
          let readOrEscaped = false;

          const inspect = (n) => {
            if (readOrEscaped) return;
            // If an inner declaration shadows `name`, bail out conservatively
            if (
              n !== decl &&
              (ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isFunctionDeclaration(n)) &&
              n.name &&
              ts.isIdentifier(n.name) &&
              n.name.text === name
            ) {
              readOrEscaped = true;
              return;
            }
            if (ts.isIdentifier(n) && n.text === name) {
              if (n === decl.name) return;
              if (isTypePosition(n)) return;
              const parent = n.parent;
              if (ts.isPropertyAccessExpression(parent) && parent.name === n) return;
              if (ts.isPropertyAssignment(parent) && parent.name === n) return;

              // Check if `name.set(...)` / `name.add(...)` / `name.delete(...)` / `name.clear()`
              // as a standalone statement whose return value is discarded.
              if (
                ts.isPropertyAccessExpression(parent) &&
                parent.expression === n &&
                WRITE_ONLY_METHODS.has(parent.name.text) &&
                parent.parent &&
                ts.isCallExpression(parent.parent) &&
                parent.parent.expression === parent &&
                parent.parent.parent &&
                ts.isExpressionStatement(parent.parent.parent)
              ) {
                writes++;
                return;
              }
              readOrEscaped = true;
              return;
            }
            ts.forEachChild(n, inspect);
          };
          inspect(fnNode.body);

          if (writes >= 1 && !readOrEscaped) {
            push(
              "write-only-collection",
              "medium",
              decl,
              `Local \`${name} = new ${kind}()\` is mutated (${writes} write${writes === 1 ? "" : "s"}) but never read, iterated, returned, or passed anywhere.`,
              `Remove the unused \`${kind}\` allocation and its dead updates.`,
            );
          }
        }
      }
      ts.forEachChild(fnNode, scanWriteOnlyCollections);
    };
    scanWriteOnlyCollections(sf);
  }

  // Rule 95: event-listener-capture-mismatch (facebook/react #36047 142cfde8)
  // Per DOM spec, `removeEventListener` only removes a listener when its `capture` flag matches
  // `addEventListener`. Passing `true` / `{ capture: true }` to one and omitting it (or passing
  // `false`) to the other silently leaves the listener attached and leaks memory.
  if (!sf.parseDiagnostics?.length) {
    const extractCaptureFlag = (optNode, isAdd) => {
      if (!optNode) return { capture: false, autoCleanup: false };
      if (optNode.kind === ts.SyntaxKind.TrueKeyword) return { capture: true, autoCleanup: false };
      if (optNode.kind === ts.SyntaxKind.FalseKeyword)
        return { capture: false, autoCleanup: false };
      if (ts.isObjectLiteralExpression(optNode)) {
        let capture = false;
        let autoCleanup = false;
        for (const prop of optNode.properties) {
          if (ts.isSpreadAssignment(prop)) return { capture: null, autoCleanup: true };
          if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
            const k = prop.name.text;
            if (k === "capture") {
              if (prop.initializer.kind === ts.SyntaxKind.TrueKeyword) capture = true;
              else if (prop.initializer.kind === ts.SyntaxKind.FalseKeyword) capture = false;
              else return { capture: null, autoCleanup: false };
            } else if (isAdd && k === "signal") {
              autoCleanup = true;
            } else if (
              isAdd &&
              k === "once" &&
              prop.initializer.kind === ts.SyntaxKind.TrueKeyword
            ) {
              autoCleanup = true;
            }
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            const k = prop.name.text;
            if (k === "capture") return { capture: null, autoCleanup: false };
            if (isAdd && (k === "signal" || k === "once")) autoCleanup = true;
          }
        }
        return { capture, autoCleanup };
      }
      return { capture: null, autoCleanup: false };
    };

    const listenerRefKey = (arg) => {
      if (ts.isIdentifier(arg)) return arg.text;
      if (ts.isPropertyAccessExpression(arg) && arg.expression.kind === ts.SyntaxKind.ThisKeyword) {
        return `this.${arg.name.text}`;
      }
      return null;
    };

    const checkScopeListeners = (scopeNode) => {
      const groups = new Map();
      const walk = (n) => {
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          (n.expression.name.text === "addEventListener" ||
            n.expression.name.text === "removeEventListener") &&
          n.arguments.length >= 2 &&
          ts.isStringLiteralLike(n.arguments[0])
        ) {
          const isAdd = n.expression.name.text === "addEventListener";
          const fnKey = listenerRefKey(n.arguments[1]);
          if (fnKey) {
            const { capture, autoCleanup } = extractCaptureFlag(n.arguments[2], isAdd);
            if (capture !== null && !autoCleanup) {
              const targetText = n.expression.expression.getText(sf);
              const eventType = n.arguments[0].text;
              const key = `${targetText}::${eventType}::${fnKey}`;
              let g = groups.get(key);
              if (!g) {
                g = { targetText, eventType, fnKey, adds: [], removes: [] };
                groups.set(key, g);
              }
              if (isAdd) g.adds.push({ capture, node: n });
              else g.removes.push({ capture, node: n });
            }
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(scopeNode);

      for (const g of groups.values()) {
        if (g.adds.length === 0 || g.removes.length === 0) continue;
        const addCaptures = new Set(g.adds.map((a) => a.capture));
        const remCaptures = new Set(g.removes.map((r) => r.capture));
        for (const rem of g.removes) {
          if (!addCaptures.has(rem.capture) && !remCaptures.has(!rem.capture)) {
            push(
              "event-listener-capture-mismatch",
              "high",
              rem.node,
              `\`${g.targetText}.removeEventListener('${g.eventType}', ${g.fnKey}, capture=${rem.capture})\` does not match \`addEventListener(..., capture=${!rem.capture})\`; DOM \`removeEventListener\` silently no-ops on capture mismatch and leaks the listener.`,
              `Pass matching \`capture: ${!rem.capture}\` (or \`${!rem.capture}\`) to both \`addEventListener\` and \`removeEventListener\`.`,
            );
            break;
          }
        }
      }
    };

    const scanCaptureMismatch = (n) => {
      if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) {
        checkScopeListeners(n);
        return;
      }
      if (
        (ts.isFunctionDeclaration(n) ||
          ts.isFunctionExpression(n) ||
          ts.isArrowFunction(n) ||
          ts.isMethodDeclaration(n)) &&
        n.body
      ) {
        checkScopeListeners(n.body);
        return;
      }
      ts.forEachChild(n, scanCaptureMismatch);
    };
    scanCaptureMismatch(sf);
  }

  // Rule 96: for-in-typed-array (facebook/react #36913 e71a6393)
  // Enumerating a TypedArray (Uint8Array, Float32Array, Buffer, etc.) with `for...in` forces
  // V8 to materialize a string property key for every element index, freezing the main thread on
  // large binary buffers.
  {
    const TYPED_ARRAY_NAMES = new Set([
      "Int8Array",
      "Uint8Array",
      "Uint8ClampedArray",
      "Int16Array",
      "Uint16Array",
      "Int32Array",
      "Uint32Array",
      "Float16Array",
      "Float32Array",
      "Float64Array",
      "BigInt64Array",
      "BigUint64Array",
      "ArrayBufferView",
      "Buffer",
    ]);

    const isTypedArrayTypeNode = (typeNode) => {
      if (!typeNode) return false;
      if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
        return TYPED_ARRAY_NAMES.has(typeNode.typeName.text);
      }
      return false;
    };

    const isTypedArrayExpr = (expr) => {
      if (!expr) return false;
      if (
        ts.isNewExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        TYPED_ARRAY_NAMES.has(expr.expression.text)
      ) {
        return true;
      }
      if (
        ts.isCallExpression(expr) &&
        ts.isPropertyAccessExpression(expr.expression) &&
        ts.isIdentifier(expr.expression.expression) &&
        expr.expression.expression.text === "Buffer" &&
        (expr.expression.name.text === "from" ||
          expr.expression.name.text === "alloc" ||
          expr.expression.name.text === "allocUnsafe")
      ) {
        return true;
      }
      return false;
    };

    const scanForInTypedArray = (scopeNode, inherited) => {
      const typedVars = new Set(inherited);

      if (
        ts.isFunctionDeclaration(scopeNode) ||
        ts.isFunctionExpression(scopeNode) ||
        ts.isArrowFunction(scopeNode) ||
        ts.isMethodDeclaration(scopeNode)
      ) {
        for (const p of scopeNode.parameters) {
          if (ts.isIdentifier(p.name) && isTypedArrayTypeNode(p.type)) {
            typedVars.add(p.name.text);
          }
        }
      }

      const walk = (n) => {
        if (
          n !== scopeNode &&
          (ts.isFunctionDeclaration(n) ||
            ts.isFunctionExpression(n) ||
            ts.isArrowFunction(n) ||
            ts.isMethodDeclaration(n))
        ) {
          scanForInTypedArray(n, typedVars);
          return;
        }
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
          if (isTypedArrayTypeNode(n.type) || isTypedArrayExpr(n.initializer)) {
            typedVars.add(n.name.text);
          }
        }
        if (ts.isForInStatement(n)) {
          const target = n.expression;
          if (isTypedArrayExpr(target) || (ts.isIdentifier(target) && typedVars.has(target.text))) {
            push(
              "for-in-typed-array",
              "high",
              n,
              `\`for...in\` over typed array \`${target.getText(sf)}\` materializes a string property key for every element index, causing massive allocations and main-thread freezes.`,
              "Use an indexed `for (let i = 0; i < arr.length; i++)` loop or skip binary views with `ArrayBuffer.isView(x)`.",
            );
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(scopeNode);
    };
    scanForInTypedArray(sf, new Set());
  }

  // -------------------------------------------------------------------------
  // Rule 98: spread-map-key-find (sveltejs/svelte #18602 f5f70343)
  // Flags `[...map.keys()].includes(k)`, `Array.from(map.keys()).includes(k)`,
  // `[...map.entries()].find(([k]) => k === target)`, and
  // `[...map].find(([k]) => k === target)` (where `map` is used as a Map).
  // Turns an O(1) `Map.has`/`Map.get` into an O(N) array allocation + linear scan.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes(".find(") || sourceText.includes(".includes(")) &&
    (sourceText.includes("...") || sourceText.includes("Array.from("))
  ) {
    const unwrapSpreadOrArrayFrom = (expr) => {
      if (
        ts.isArrayLiteralExpression(expr) &&
        expr.elements.length === 1 &&
        ts.isSpreadElement(expr.elements[0])
      ) {
        return expr.elements[0].expression;
      }
      if (
        ts.isCallExpression(expr) &&
        ts.isPropertyAccessExpression(expr.expression) &&
        ts.isIdentifier(expr.expression.expression) &&
        expr.expression.expression.text === "Array" &&
        expr.expression.name.text === "from" &&
        expr.arguments.length === 1
      ) {
        return expr.arguments[0];
      }
      return null;
    };

    const isKeyEqualityCallback = (cb) => {
      if (!cb || (!ts.isArrowFunction(cb) && !ts.isFunctionExpression(cb))) return false;
      if (cb.parameters.length === 0) return false;
      const firstParam = cb.parameters[0].name;
      if (!ts.isArrayBindingPattern(firstParam) || firstParam.elements.length === 0) return false;
      const firstEl = firstParam.elements[0];
      if (!ts.isBindingElement(firstEl) || !ts.isIdentifier(firstEl.name)) return false;
      const keyIdent = firstEl.name.text;
      let expr = cb.body;
      if (ts.isBlock(expr)) {
        if (expr.statements.length !== 1 || !ts.isReturnStatement(expr.statements[0])) return false;
        expr = expr.statements[0].expression;
      }
      while (expr && ts.isParenthesizedExpression(expr)) expr = expr.expression;
      if (
        !expr ||
        !ts.isBinaryExpression(expr) ||
        (expr.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken &&
          expr.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsToken)
      ) {
        return false;
      }
      const leftIsKey = ts.isIdentifier(expr.left) && expr.left.text === keyIdent;
      const rightIsKey = ts.isIdentifier(expr.right) && expr.right.text === keyIdent;
      return leftIsKey !== rightIsKey;
    };

    const scanSpreadMapFind = (n) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const method = n.expression.name.text;
        const inner = unwrapSpreadOrArrayFrom(n.expression.expression);
        if (inner) {
          if (
            method === "includes" &&
            n.arguments.length === 1 &&
            ts.isCallExpression(inner) &&
            ts.isPropertyAccessExpression(inner.expression) &&
            inner.expression.name.text === "keys" &&
            inner.arguments.length === 0 &&
            !(
              ts.isIdentifier(inner.expression.expression) &&
              inner.expression.expression.text === "Object"
            )
          ) {
            push(
              "spread-map-key-find",
              "high",
              n,
              `\`${n.expression.expression.getText(sf)}.includes(...)\` materializes all keys into an Array for an O(N) scan instead of O(1) \`.has(key)\`.`,
              "Call `collection.has(key)` directly instead of spreading `.keys()` into an array.",
            );
          } else if (
            method === "find" &&
            n.arguments.length >= 1 &&
            isKeyEqualityCallback(n.arguments[0])
          ) {
            const isEntriesCall =
              ts.isCallExpression(inner) &&
              ts.isPropertyAccessExpression(inner.expression) &&
              inner.expression.name.text === "entries" &&
              inner.arguments.length === 0 &&
              !(
                ts.isIdentifier(inner.expression.expression) &&
                inner.expression.expression.text === "Object"
              );
            const innerText = inner.getText(sf);
            const looksLikeMap =
              isEntriesCall ||
              new RegExp(
                `\\b${innerText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(?:get|set|has)\\s*\\(`,
              ).test(sourceText);
            if (looksLikeMap) {
              push(
                "spread-map-key-find",
                "high",
                n,
                `\`${n.expression.expression.getText(sf)}.find(([k]) => ...)\` materializes a Map into an Array for an O(N) key scan instead of O(1) \`.get(key)\`.`,
                "Use `map.get(key)` (or `map.has(key)`) directly for O(1) lookup.",
              );
            }
          }
        }
      }
      ts.forEachChild(n, scanSpreadMapFind);
    };
    scanSpreadMapFind(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 99: regex-exec-on-sliced-input (sveltejs/svelte #17811 efb651cd)
  // Flags `regex.exec(str.slice(index))` where `slice` takes a single non-zero
  // cursor argument, allocating a full suffix substring on every regex match.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".exec(") && sourceText.includes(".slice(")) {
    const scanRegexExecSlice = (n) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "exec" &&
        n.arguments.length === 1 &&
        ts.isCallExpression(n.arguments[0]) &&
        ts.isPropertyAccessExpression(n.arguments[0].expression) &&
        n.arguments[0].expression.name.text === "slice" &&
        n.arguments[0].arguments.length === 1
      ) {
        const sliceArg = n.arguments[0].arguments[0];
        const isZeroOrNegLiteral =
          (ts.isNumericLiteral(sliceArg) && Number(sliceArg.text) === 0) ||
          (ts.isPrefixUnaryExpression(sliceArg) && sliceArg.operator === ts.SyntaxKind.MinusToken);
        const recv = n.expression.expression;
        const recvText = recv.getText(sf);
        const isDbOrChildProc =
          /\b(?:stmt|statement|db|sql|sqlite|pg|pool|conn|connection|client|child_process|cp|execFile)\b/i.test(
            recvText,
          );
        if (!isZeroOrNegLiteral && !isDbOrChildProc) {
          push(
            "regex-exec-on-sliced-input",
            "medium",
            n,
            `\`${recvText}.exec(${n.arguments[0].getText(sf)})\` allocates a suffix substring on every match instead of matching in-place at the cursor.`,
            "Use a sticky (`/y`) RegExp and set `regex.lastIndex = index` before calling `regex.exec(str)` to avoid O(N) substring allocation.",
          );
        }
      }
      ts.forEachChild(n, scanRegexExecSlice);
    };
    scanRegexExecSlice(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 100: recursive-array-slice-shift (sveltejs/svelte #17846 0965028d)
  // Flags named recursive functions that copy an array parameter with `.slice()`
  // + `.shift()`/`.pop()` (or pass `param.slice(1)` / `param.slice(0, -1)`) on
  // every recursive call, causing O(N^2) array allocations.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".slice(")) {
    const checkRecursiveSlice = (fnNode, fnName) => {
      if (!fnName || !fnNode.body) return;
      const paramNames = new Set();
      for (const p of fnNode.parameters) {
        if (ts.isIdentifier(p.name)) paramNames.add(p.name.text);
      }
      if (paramNames.size === 0) return;

      // Track local variables initialized from `param.slice()` and mutated with `.shift()`/`.pop()`
      const slicedLocals = new Map(); // localName -> initNode
      const shiftedLocals = new Set();
      let directRecursiveSliceNode = null;
      let localRecursiveSliceNode = null;

      const isLengthGuardOrLoop = (node) => {
        let cur = node.parent;
        while (cur && cur !== fnNode.body) {
          if (
            ts.isForStatement(cur) ||
            ts.isForOfStatement(cur) ||
            ts.isForInStatement(cur) ||
            ts.isWhileStatement(cur)
          ) {
            return true;
          }
          if (ts.isIfStatement(cur) || ts.isConditionalExpression(cur)) {
            const condText = (ts.isIfStatement(cur) ? cur.expression : cur.condition).getText(sf);
            let testsParamLen = false;
            for (const p of paramNames) {
              if (condText.includes(`${p}.length`)) {
                testsParamLen = true;
                break;
              }
            }
            if (!testsParamLen) return false;
          }
          cur = cur.parent;
        }
        return true;
      };

      const walkBody = (c) => {
        if (!c) return;
        if (c !== fnNode.body && ts.isFunctionLike(c)) return;

        if (
          ts.isVariableDeclaration(c) &&
          ts.isIdentifier(c.name) &&
          c.initializer &&
          ts.isCallExpression(c.initializer) &&
          ts.isPropertyAccessExpression(c.initializer.expression) &&
          c.initializer.expression.name.text === "slice" &&
          ts.isIdentifier(c.initializer.expression.expression) &&
          paramNames.has(c.initializer.expression.expression.text)
        ) {
          if (c.initializer.arguments.length === 0) {
            slicedLocals.set(c.name.text, c.initializer);
          } else if (
            c.initializer.arguments.length === 1 &&
            ts.isNumericLiteral(c.initializer.arguments[0]) &&
            c.initializer.arguments[0].text === "1"
          ) {
            slicedLocals.set(c.name.text, c.initializer);
            shiftedLocals.add(c.name.text);
          }
        }

        if (
          ts.isCallExpression(c) &&
          ts.isPropertyAccessExpression(c.expression) &&
          (c.expression.name.text === "shift" || c.expression.name.text === "pop") &&
          c.arguments.length === 0 &&
          ts.isIdentifier(c.expression.expression) &&
          slicedLocals.has(c.expression.expression.text)
        ) {
          shiftedLocals.add(c.expression.expression.text);
        }

        if (
          ts.isCallExpression(c) &&
          ts.isIdentifier(c.expression) &&
          c.expression.text === fnName
        ) {
          for (const arg of c.arguments) {
            if (
              !directRecursiveSliceNode &&
              ts.isCallExpression(arg) &&
              ts.isPropertyAccessExpression(arg.expression) &&
              arg.expression.name.text === "slice" &&
              ts.isIdentifier(arg.expression.expression) &&
              paramNames.has(arg.expression.expression.text) &&
              ((arg.arguments.length === 1 &&
                ts.isNumericLiteral(arg.arguments[0]) &&
                arg.arguments[0].text === "1") ||
                (arg.arguments.length === 2 &&
                  ts.isNumericLiteral(arg.arguments[0]) &&
                  arg.arguments[0].text === "0" &&
                  ts.isPrefixUnaryExpression(arg.arguments[1]) &&
                  arg.arguments[1].operator === ts.SyntaxKind.MinusToken &&
                  ts.isNumericLiteral(arg.arguments[1].operand) &&
                  arg.arguments[1].operand.text === "1")) &&
              isLengthGuardOrLoop(c)
            ) {
              directRecursiveSliceNode = arg;
            } else if (
              !localRecursiveSliceNode &&
              ts.isIdentifier(arg) &&
              shiftedLocals.has(arg.text)
            ) {
              localRecursiveSliceNode = slicedLocals.get(arg.text);
            }
          }
        }

        ts.forEachChild(c, walkBody);
      };
      walkBody(fnNode.body);

      const hit = directRecursiveSliceNode || localRecursiveSliceNode;
      if (hit) {
        push(
          "recursive-array-slice-shift",
          "high",
          hit,
          `Recursive function \`${fnName}\` slices/copies its array argument on every call, turning O(N) recursion into O(N²) array allocations.`,
          "Pass an index cursor parameter (`from = 0` / `to = arr.length`) through the recursive calls instead of copying the array with `.slice()`.",
        );
      }
    };

    const scanRecFns = (n) => {
      if (ts.isFunctionDeclaration(n) && n.name) {
        checkRecursiveSlice(n, n.name.text);
      } else if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
      ) {
        checkRecursiveSlice(n.initializer, n.name.text);
      }
      ts.forEachChild(n, scanRecFns);
    };
    scanRecFns(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 101: const-array-linear-includes (sveltejs/svelte #18250 e6110d31)
  // Flags non-exported `const` arrays of >= 12 primitive literals whose ONLY
  // usages in the file are `.includes(...)` or `.indexOf(...)` membership checks.
  // Replacing with `new Set([...])` + `.has(...)` is an unconditional O(N)->O(1) win.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes(".includes(") || sourceText.includes(".indexOf(")) &&
    sourceText.includes("const ")
  ) {
    const candidates = new Map(); // name -> { declNode, len }
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (isExported) continue;
      if (!(stmt.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        let init = decl.initializer;
        if (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) {
          init = init.expression;
        }
        if (!ts.isArrayLiteralExpression(init) || init.elements.length < 12) continue;
        const allPrimitiveLiterals = init.elements.every(
          (el) =>
            ts.isStringLiteral(el) ||
            ts.isNoSubstitutionTemplateLiteral(el) ||
            ts.isNumericLiteral(el),
        );
        if (!allPrimitiveLiterals) continue;
        candidates.set(decl.name.text, { declNode: decl, len: init.elements.length });
      }
    }

    if (candidates.size > 0) {
      const lookupNodes = new Map(); // name -> CallExpression[]
      const disqualified = new Set();

      const walkUsages = (n) => {
        if (ts.isIdentifier(n) && candidates.has(n.text)) {
          const parent = n.parent;
          // Skip the declaration name itself
          if (ts.isVariableDeclaration(parent) && parent.name === n) {
            return;
          }
          // Skip property names in member expressions (`obj.NAME`) and object literal keys (`{ NAME: ... }`)
          if (ts.isPropertyAccessExpression(parent) && parent.name === n) {
            return;
          }
          if (ts.isPropertyAssignment(parent) && parent.name === n) {
            return;
          }
          if (
            ts.isPropertyAccessExpression(parent) &&
            parent.expression === n &&
            (parent.name.text === "includes" || parent.name.text === "indexOf") &&
            ts.isCallExpression(parent.parent) &&
            parent.parent.expression === parent
          ) {
            let arr = lookupNodes.get(n.text);
            if (!arr) {
              arr = [];
              lookupNodes.set(n.text, arr);
            }
            arr.push(parent.parent);
            return;
          }
          // Any other usage (indexing, iteration, passing to a function, exporting, etc.) disqualifies
          disqualified.add(n.text);
          return;
        }
        ts.forEachChild(n, walkUsages);
      };
      walkUsages(sf);

      for (const [name, info] of candidates.entries()) {
        if (disqualified.has(name)) continue;
        const calls = lookupNodes.get(name);
        if (!calls || calls.length === 0) continue;
        push(
          "const-array-linear-includes",
          "medium",
          calls[0],
          `\`${name}\` is a constant ${info.len}-element literal array used only for O(N) \`.includes()\`/\`.indexOf()\` membership checks.`,
          `Store \`${name}\` as a \`new Set([...])\` and replace \`.includes(x)\`/\`.indexOf(x)\` with O(1) \`${name}.has(x)\`.`,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule 102: define-property-getter-retains-closure (sveltejs/svelte #19504 7a7f22fc)
  // Flags `Object.defineProperty(obj, prop, { get() { ... localVar ... } })`
  // paired with `delete obj.prop` in a `finally` block without nulling `localVar`.
  // V8 keeps the getter in the object's cached descriptor array after `delete`,
  // retaining the closed-over object/DOM subtree until GC or next overwrite.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes("defineProperty(") || sourceText.includes("define_property(")) &&
    sourceText.includes("finally") &&
    sourceText.includes("delete ")
  ) {
    const isDefinePropCall = (n) => {
      if (!ts.isCallExpression(n) || n.arguments.length < 3) return false;
      if (ts.isIdentifier(n.expression) && n.expression.text === "define_property") return true;
      if (
        ts.isPropertyAccessExpression(n.expression) &&
        ts.isIdentifier(n.expression.expression) &&
        n.expression.expression.text === "Object" &&
        n.expression.name.text === "defineProperty"
      ) {
        return true;
      }
      return false;
    };

    const getGetterBody = (descArg) => {
      if (!ts.isObjectLiteralExpression(descArg)) return null;
      for (const prop of descArg.properties) {
        if (
          ts.isMethodDeclaration(prop) &&
          ts.isIdentifier(prop.name) &&
          prop.name.text === "get"
        ) {
          return prop.body ?? null;
        }
        if (
          ts.isPropertyAssignment(prop) &&
          ts.isIdentifier(prop.name) &&
          prop.name.text === "get" &&
          (ts.isFunctionExpression(prop.initializer) || ts.isArrowFunction(prop.initializer))
        ) {
          return prop.initializer.body ?? null;
        }
      }
      return null;
    };

    const scanDefinePropLeak = (fnNode) => {
      if (!fnNode.body || !ts.isBlock(fnNode.body)) return;
      const mutableLocals = new Set();
      const reassignedLocals = new Set();
      const defineCalls = [];
      const finallyBlocks = [];

      const collect = (c) => {
        if (!c) return;
        if (c !== fnNode.body && ts.isFunctionLike(c)) return;
        if (ts.isVariableDeclarationList(c) && !(c.flags & ts.NodeFlags.Const)) {
          for (const d of c.declarations) {
            if (ts.isIdentifier(d.name)) mutableLocals.add(d.name.text);
          }
        }
        if (
          ts.isBinaryExpression(c) &&
          c.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(c.left)
        ) {
          reassignedLocals.add(c.left.text);
        }
        if (isDefinePropCall(c)) {
          const getterBody = getGetterBody(c.arguments[2]);
          if (getterBody && ts.isIdentifier(c.arguments[0])) {
            const propName =
              ts.isStringLiteral(c.arguments[1]) ||
              ts.isNoSubstitutionTemplateLiteral(c.arguments[1])
                ? c.arguments[1].text
                : null;
            if (propName) {
              defineCalls.push({
                node: c,
                targetName: c.arguments[0].text,
                propName,
                getterBody,
              });
            }
          }
        }
        if (ts.isTryStatement(c) && c.finallyBlock) {
          finallyBlocks.push(c.finallyBlock);
        }
        ts.forEachChild(c, collect);
      };
      collect(fnNode.body);

      if (defineCalls.length === 0 || finallyBlocks.length === 0 || mutableLocals.size === 0)
        return;

      for (const def of defineCalls) {
        // Find mutable locals that are actually reassigned and referenced inside the getter
        const capturedLocals = new Set();
        const walkGetter = (g) => {
          if (ts.isIdentifier(g) && mutableLocals.has(g.text) && reassignedLocals.has(g.text)) {
            const p = g.parent;
            if (!(ts.isPropertyAccessExpression(p) && p.name === g)) {
              capturedLocals.add(g.text);
            }
          }
          ts.forEachChild(g, walkGetter);
        };
        walkGetter(def.getterBody);
        if (capturedLocals.size === 0) continue;

        for (const fin of finallyBlocks) {
          let deletesTargetProp = false;
          const clearedLocals = new Set();
          const walkFinally = (f) => {
            if (ts.isDeleteExpression(f)) {
              const expr = f.expression;
              if (
                ts.isPropertyAccessExpression(expr) &&
                ts.isIdentifier(expr.expression) &&
                expr.expression.text === def.targetName &&
                expr.name.text === def.propName
              ) {
                deletesTargetProp = true;
              } else if (
                ts.isElementAccessExpression(expr) &&
                ts.isIdentifier(expr.expression) &&
                expr.expression.text === def.targetName &&
                ts.isStringLiteral(expr.argumentExpression) &&
                expr.argumentExpression.text === def.propName
              ) {
                deletesTargetProp = true;
              }
            }
            if (
              ts.isBinaryExpression(f) &&
              f.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              ts.isIdentifier(f.left) &&
              capturedLocals.has(f.left.text) &&
              (f.right.kind === ts.SyntaxKind.NullKeyword ||
                (ts.isIdentifier(f.right) && f.right.text === "undefined"))
            ) {
              clearedLocals.add(f.left.text);
            }
            ts.forEachChild(f, walkFinally);
          };
          walkFinally(fin);

          if (deletesTargetProp) {
            const leaked = [...capturedLocals].filter((v) => !clearedLocals.has(v));
            if (leaked.length > 0) {
              push(
                "define-property-getter-retains-closure",
                "high",
                def.node,
                `\`defineProperty(${def.targetName}, "${def.propName}", { get })\` closes over mutable \`${leaked.join(", ")}\` and deletes the property in \`finally\` without clearing \`${leaked[0]} = null\`. V8 retains the getter in the descriptor cache after \`delete\`, leaking the closed-over object graph.`,
                `Set \`${leaked[0]} = null\` inside the \`finally\` block alongside \`delete ${def.targetName}.${def.propName}\` so the cached getter cannot retain the object.`,
              );
            }
          }
        }
      }
    };

    const walkFns = (n) => {
      if (ts.isFunctionLike(n)) scanDefinePropLeak(n);
      ts.forEachChild(n, walkFns);
    };
    walkFns(sf);
  }

  // Rule 102: unrevoked-object-url (angular/angular 299d0cdd)
  // `URL.createObjectURL(...)` pins the entire Blob/File in browser memory until page unload
  // unless `URL.revokeObjectURL(...)` is called. When the returned URL stays strictly local to a
  // function (e.g. download anchor `a.href = url; a.click();`) and never escapes or gets revoked,
  // every invocation leaks the full payload.
  {
    const isCreateObjectUrlCall = (expr) => {
      if (!expr || !ts.isCallExpression(expr) || !ts.isPropertyAccessExpression(expr.expression)) {
        return false;
      }
      if (expr.expression.name.text !== "createObjectURL") return false;
      const recv = expr.expression.expression;
      if (ts.isIdentifier(recv) && (recv.text === "URL" || recv.text === "webkitURL")) return true;
      if (
        ts.isPropertyAccessExpression(recv) &&
        (recv.name.text === "URL" || recv.name.text === "webkitURL")
      ) {
        return true;
      }
      return false;
    };

    const subtreeHasRevokeObjectUrl = (node) => {
      let found = false;
      const walk = (n) => {
        if (found) return;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "revokeObjectURL"
        ) {
          found = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(node);
      return found;
    };

    const checkFnObjectUrls = (fnNode, enclosingClass) => {
      if (!fnNode.body) return;
      if (subtreeHasRevokeObjectUrl(enclosingClass ?? fnNode.body)) return;

      const localVars = new Set();
      const urlVars = new Map();

      const collect = (n) => {
        if (
          n !== fnNode &&
          (ts.isFunctionDeclaration(n) ||
            ts.isFunctionExpression(n) ||
            ts.isArrowFunction(n) ||
            ts.isMethodDeclaration(n))
        ) {
          return;
        }
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
          localVars.add(n.name.text);
          if (n.initializer && isCreateObjectUrlCall(n.initializer)) {
            urlVars.set(n.name.text, n.initializer);
          }
        }
        ts.forEachChild(n, collect);
      };
      collect(fnNode.body);

      if (urlVars.size === 0) return;

      for (const [varName, callNode] of urlVars) {
        let escaped = false;
        let usedLocally = false;

        const inspectRefs = (n, inReturn) => {
          if (escaped) return;
          if (ts.isReturnStatement(n)) {
            ts.forEachChild(n, (c) => inspectRefs(c, true));
            return;
          }
          if (ts.isIdentifier(n) && n.text === varName) {
            const p = n.parent;
            if (ts.isVariableDeclaration(p) && p.name === n) return;
            if (ts.isPropertyAccessExpression(p) && p.name === n) return;
            if (ts.isPropertyAssignment(p) && p.name === n) return;
            if (inReturn) {
              escaped = true;
              return;
            }
            // Local DOM element assignment: `anchor.href = url` or `img.src = url`
            if (
              ts.isBinaryExpression(p) &&
              p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              p.right === n &&
              ts.isPropertyAccessExpression(p.left) &&
              (p.left.name.text === "href" || p.left.name.text === "src") &&
              ts.isIdentifier(p.left.expression) &&
              localVars.has(p.left.expression.text)
            ) {
              usedLocally = true;
              return;
            }
            // `localEl.setAttribute('href' | 'src', url)` or `window.open(url, ...)`
            if (ts.isCallExpression(p) && p.arguments.includes(n)) {
              if (
                ts.isPropertyAccessExpression(p.expression) &&
                p.expression.name.text === "setAttribute" &&
                ts.isIdentifier(p.expression.expression) &&
                localVars.has(p.expression.expression.text)
              ) {
                usedLocally = true;
                return;
              }
              if (
                ts.isPropertyAccessExpression(p.expression) &&
                p.expression.name.text === "open" &&
                ts.isIdentifier(p.expression.expression) &&
                p.expression.expression.text === "window"
              ) {
                usedLocally = true;
                return;
              }
              escaped = true;
              return;
            }
            // Any other usage (storing in field/object/array, passing to callback, etc.) escapes.
            escaped = true;
            return;
          }
          ts.forEachChild(n, (c) => inspectRefs(c, inReturn));
        };
        inspectRefs(fnNode.body, false);

        if (!escaped && usedLocally) {
          push(
            "unrevoked-object-url",
            "high",
            callNode,
            `\`URL.createObjectURL(...)\` assigned to local \`${varName}\` is never revoked with \`URL.revokeObjectURL(${varName})\`, leaking the entire Blob in memory until page unload.`,
            `Call \`URL.revokeObjectURL(${varName})\` once the download or navigation has been triggered (or in a \`finally\` / cleanup handler).`,
          );
        }
      }
    };

    const scanObjectUrls = (n, enclosingClass) => {
      const nextClass = ts.isClassDeclaration(n) || ts.isClassExpression(n) ? n : enclosingClass;
      if (
        ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n)
      ) {
        checkFnObjectUrls(n, nextClass);
      }
      ts.forEachChild(n, (c) => scanObjectUrls(c, nextClass));
    };
    scanObjectUrls(sf, null);
  }

  // Rule 103: map-set-clone-in-loop (angular/angular 95060309)
  // Cloning an existing `Map` or `Set` (`new Map(prev)` / `new Set(prev)`) on every loop iteration
  // turns O(N) accumulation into O(N^2) allocations and full hash-table copies.
  {
    const isLoopNode = (n) =>
      ts.isForStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n);

    const isForEachCall = (n) =>
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "forEach" &&
      n.arguments.length >= 1 &&
      (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0]));

    const hasImmediateExitAfter = (stmt) => {
      if (!stmt || !stmt.parent || !ts.isBlock(stmt.parent)) return false;
      const stmts = stmt.parent.statements;
      const idx = stmts.indexOf(stmt);
      if (idx === -1 || idx + 1 >= stmts.length) return false;
      const next = stmts[idx + 1];
      return ts.isBreakStatement(next) || ts.isReturnStatement(next);
    };

    const enclosingStmt = (node) => {
      let cur = node;
      while (cur && !ts.isStatement(cur)) cur = cur.parent;
      return cur;
    };

    const isMapOrSetClone = (expr, targetText) => {
      if (!expr || !ts.isNewExpression(expr) || !ts.isIdentifier(expr.expression)) return null;
      const ctor = expr.expression.text;
      if (ctor !== "Map" && ctor !== "Set") return null;
      if (!expr.arguments || expr.arguments.length !== 1) return null;
      if (expr.arguments[0].getText(sf) !== targetText) return null;
      return ctor;
    };

    const scanMapSetClone = (n, inLoop) => {
      if (isForEachCall(n)) {
        scanMapSetClone(n.arguments[0].body, true);
        return;
      }
      // Do not propagate loop context into deferred callbacks/closures created inside a loop.
      if (
        inLoop &&
        (ts.isFunctionDeclaration(n) ||
          ts.isFunctionExpression(n) ||
          ts.isArrowFunction(n) ||
          ts.isMethodDeclaration(n))
      ) {
        ts.forEachChild(n, (c) => scanMapSetClone(c, false));
        return;
      }
      const nextInLoop = inLoop || isLoopNode(n);

      if (inLoop) {
        // Case A: `x = new Map(x)` or `x = new Set(x)` directly inside a loop
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          !hasImmediateExitAfter(enclosingStmt(n))
        ) {
          const lhsText = n.left.getText(sf);
          const ctor = isMapOrSetClone(n.right, lhsText);
          if (ctor) {
            push(
              "map-set-clone-in-loop",
              "high",
              n,
              `Cloning \`${lhsText}\` via \`new ${ctor}(${lhsText})\` inside a loop copies the entire collection on every iteration (O(N^2)).`,
              `Clone or create the \`${ctor}\` once before the loop, mutate it in place during iteration, and assign once after the loop.`,
            );
          }
        }

        // Case B: `signal.update((prev) => { const m = new Map(prev); ... })` or `setState((prev) => new Set(prev))` in a loop
        if (
          ts.isCallExpression(n) &&
          n.arguments.length >= 1 &&
          (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0])) &&
          !hasImmediateExitAfter(enclosingStmt(n))
        ) {
          const calleeName = ts.isPropertyAccessExpression(n.expression)
            ? n.expression.name.text
            : ts.isIdentifier(n.expression)
              ? n.expression.text
              : null;
          if (
            calleeName &&
            (calleeName === "update" || /^set[A-Z]/.test(calleeName)) &&
            n.arguments[0].parameters.length >= 1 &&
            ts.isIdentifier(n.arguments[0].parameters[0].name)
          ) {
            const paramName = n.arguments[0].parameters[0].name.text;
            let cloneNode = null;
            let cloneCtor = null;
            const findClone = (sub) => {
              if (cloneNode) return;
              const ctor = isMapOrSetClone(sub, paramName);
              if (ctor) {
                cloneNode = sub;
                cloneCtor = ctor;
                return;
              }
              ts.forEachChild(sub, findClone);
            };
            findClone(n.arguments[0].body);
            if (cloneNode && cloneCtor) {
              push(
                "map-set-clone-in-loop",
                "high",
                cloneNode,
                `Cloning \`${paramName}\` via \`new ${cloneCtor}(${paramName})\` inside a loop updater (\`${calleeName}\`) copies the entire collection on every iteration (O(N^2)).`,
                `Accumulate updates in a local \`${cloneCtor}\` during the loop and call \`set\` / \`${calleeName}\` once after the loop.`,
              );
            }
          }
        }
      }

      ts.forEachChild(n, (c) => scanMapSetClone(c, nextInLoop));
    };
    scanMapSetClone(sf, false);
  }

  // Rule 104: abort-without-reason-in-loop (angular/angular 833c1f2c)
  // Calling `AbortController.prototype.abort()` with no reason argument inside a loop instantiates
  // a new `DOMException('AbortError')` and captures a full V8 stack trace on every iteration.
  {
    const ABORT_CTRL_NAME_RE = /(?:abort|controller|ctrl|ac)$/i;
    const NON_ABORT_CTRL_RE =
      /(?:xhr|xmlhttp|stream|reader|writer|transaction|tx|span|upload|download|request|req|parser|lexer|tokenizer)/i;

    const isLoopNode = (n) =>
      ts.isForStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n);

    const hasImmediateExitAfter = (stmt) => {
      if (!stmt || !stmt.parent || !ts.isBlock(stmt.parent)) return false;
      const stmts = stmt.parent.statements;
      const idx = stmts.indexOf(stmt);
      if (idx === -1 || idx + 1 >= stmts.length) return false;
      const next = stmts[idx + 1];
      return ts.isBreakStatement(next) || ts.isReturnStatement(next);
    };

    const enclosingStmt = (node) => {
      let cur = node;
      while (cur && !ts.isStatement(cur)) cur = cur.parent;
      return cur;
    };

    const isAbortControllerType = (typeNode) => {
      if (!typeNode) return false;
      if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
        return typeNode.typeName.text === "AbortController";
      }
      return false;
    };

    const isAbortControllerCollectionType = (typeNode) => {
      if (!typeNode) return false;
      return /\bAbortController\b/.test(typeNode.getText(sf));
    };

    const loopHasAwait = (loopNode) => {
      if (ts.isForOfStatement(loopNode) && loopNode.awaitModifier) return true;
      let found = false;
      const walk = (n) => {
        if (found) return;
        if (
          n !== loopNode &&
          (ts.isFunctionDeclaration(n) ||
            ts.isFunctionExpression(n) ||
            ts.isArrowFunction(n) ||
            ts.isMethodDeclaration(n))
        ) {
          return;
        }
        if (ts.isAwaitExpression(n)) {
          found = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(loopNode);
      return found;
    };

    const scanAbortInLoop = (node, inLoop, knownCtrlVars, knownCtrlCollections) => {
      let ctrlVars = knownCtrlVars;
      let ctrlCols = knownCtrlCollections;
      let curInLoop = inLoop;

      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)
      ) {
        curInLoop = false;
        ctrlVars = new Set(knownCtrlVars);
        ctrlCols = new Set(knownCtrlCollections);
        for (const p of node.parameters) {
          if (ts.isIdentifier(p.name)) {
            if (isAbortControllerType(p.type)) ctrlVars.add(p.name.text);
            else if (isAbortControllerCollectionType(p.type)) ctrlCols.add(p.name.text);
          }
        }
      }

      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        if (
          isAbortControllerType(node.type) ||
          (node.initializer &&
            ts.isNewExpression(node.initializer) &&
            ts.isIdentifier(node.initializer.expression) &&
            node.initializer.expression.text === "AbortController")
        ) {
          ctrlVars.add(node.name.text);
        } else if (isAbortControllerCollectionType(node.type)) {
          ctrlCols.add(node.name.text);
        }
      }

      if (ts.isPropertyDeclaration(node) && ts.isIdentifier(node.name)) {
        if (isAbortControllerType(node.type)) ctrlVars.add(`this.${node.name.text}`);
        else if (isAbortControllerCollectionType(node.type)) ctrlCols.add(`this.${node.name.text}`);
      }

      // Track loop variable when iterating over a known AbortController collection
      if (ts.isForOfStatement(node)) {
        const iterText = node.expression.getText(sf);
        const isCtrlIter =
          ctrlCols.has(iterText) ||
          Array.from(ctrlCols).some((c) => iterText.startsWith(`${c}.`)) ||
          /(?:abort|controller|ctrl)s?\b/i.test(iterText);
        if (isCtrlIter && ts.isVariableDeclarationList(node.initializer)) {
          const decl = node.initializer.declarations[0];
          if (decl && ts.isIdentifier(decl.name)) {
            ctrlVars = new Set(ctrlVars);
            ctrlVars.add(decl.name.text);
          }
        }
      }

      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "forEach" &&
        node.arguments.length >= 1 &&
        (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
      ) {
        const recvText = node.expression.expression.getText(sf);
        const isCtrlIter =
          ctrlCols.has(recvText) ||
          Array.from(ctrlCols).some((c) => recvText.startsWith(`${c}.`)) ||
          /(?:abort|controller|ctrl)s?\b/i.test(recvText);
        const nextCtrlVars = new Set(ctrlVars);
        if (
          isCtrlIter &&
          node.arguments[0].parameters.length >= 1 &&
          ts.isIdentifier(node.arguments[0].parameters[0].name)
        ) {
          nextCtrlVars.add(node.arguments[0].parameters[0].name.text);
        }
        scanAbortInLoop(node.arguments[0].body, true, nextCtrlVars, ctrlCols);
        return;
      }

      if (
        curInLoop &&
        ts.isCallExpression(node) &&
        node.arguments.length === 0 &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "abort" &&
        !hasImmediateExitAfter(enclosingStmt(node))
      ) {
        const recv = node.expression.expression;
        const recvText = recv.getText(sf);
        const leafName = ts.isIdentifier(recv)
          ? recv.text
          : ts.isPropertyAccessExpression(recv)
            ? recv.name.text
            : "";
        const isKnown =
          ctrlVars.has(recvText) ||
          (leafName && ABORT_CTRL_NAME_RE.test(leafName) && !NON_ABORT_CTRL_RE.test(recvText));
        if (isKnown) {
          push(
            "abort-without-reason-in-loop",
            "medium",
            node,
            `Calling \`${recvText}.abort()\` without a reason inside a loop allocates a new \`DOMException\` and captures a full V8 stack trace on every iteration.`,
            "Pre-allocate a single shared reason outside the loop (e.g. `const reason = new DOMException('Aborted', 'AbortError')`) and pass `controller.abort(reason)`.",
          );
        }
      }

      let nextInLoop = curInLoop;
      if (isLoopNode(node)) {
        nextInLoop = !loopHasAwait(node);
      }
      ts.forEachChild(node, (c) => scanAbortInLoop(c, nextInLoop, ctrlVars, ctrlCols));
    };
    scanAbortInLoop(sf, false, new Set(), new Set());
  }

  // Rule 105: unbounded-array-for-count-and-last (angular/angular 8d1204a1)
  // A private class array field that only grows via `.push(...)` (never trimmed/cleared) and is
  // only ever read via `.length` and/or last-element indexing (`[arr.length - 1]` or `.at(-1)`)
  // leaks memory unboundedly when two O(1) scalars (`count` and `lastValue`) suffice.
  {
    const isPrivateProp = (member) => {
      if (!ts.isPropertyDeclaration(member)) return false;
      if (ts.isPrivateIdentifier(member.name)) return true;
      return Boolean(member.modifiers?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword));
    };

    const isEmptyArrayInit = (expr) =>
      Boolean(expr && ts.isArrayLiteralExpression(expr) && expr.elements.length === 0);

    const checkClassUnboundedArrays = (clsNode) => {
      const candidates = new Map();
      for (const member of clsNode.members) {
        if (isPrivateProp(member) && isEmptyArrayInit(member.initializer)) {
          const name = member.name.getText(sf);
          candidates.set(name, { decl: member, pushes: 0, countOrLastReads: 0, otherUse: false });
        }
      }
      if (candidates.size === 0) return;

      const walk = (n) => {
        if (ts.isPropertyAccessExpression(n) && n.expression.kind === ts.SyntaxKind.ThisKeyword) {
          const propName = n.name.getText(sf);
          const info = candidates.get(propName);
          if (info && !info.otherUse) {
            const p = n.parent;
            // `this.arr.push(...)`
            if (
              ts.isPropertyAccessExpression(p) &&
              p.expression === n &&
              p.name.text === "push" &&
              ts.isCallExpression(p.parent) &&
              p.parent.expression === p
            ) {
              info.pushes++;
              return;
            }
            // `this.arr.length` (read only, not `this.arr.length = 0`)
            if (
              ts.isPropertyAccessExpression(p) &&
              p.expression === n &&
              p.name.text === "length"
            ) {
              const gp = p.parent;
              if (
                ts.isBinaryExpression(gp) &&
                gp.left === p &&
                gp.operatorToken.kind === ts.SyntaxKind.EqualsToken
              ) {
                info.otherUse = true;
              } else {
                info.countOrLastReads++;
              }
              return;
            }
            // `this.arr.at(-1)`
            if (
              ts.isPropertyAccessExpression(p) &&
              p.expression === n &&
              p.name.text === "at" &&
              ts.isCallExpression(p.parent) &&
              p.parent.expression === p &&
              p.parent.arguments.length === 1 &&
              p.parent.arguments[0].getText(sf).replace(/\s+/g, "") === "-1"
            ) {
              info.countOrLastReads++;
              return;
            }
            // `this.arr[this.arr.length - 1]`
            if (ts.isElementAccessExpression(p) && p.expression === n) {
              const idxText = p.argumentExpression?.getText(sf).replace(/\s+/g, "") ?? "";
              if (idxText === `this.${propName}.length-1`) {
                info.countOrLastReads++;
                return;
              }
            }
            // Any other read/write/call/pass means the array elements are actually needed or trimmed.
            info.otherUse = true;
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(clsNode);

      for (const [name, info] of candidates) {
        if (info.pushes > 0 && info.countOrLastReads > 0 && !info.otherUse) {
          push(
            "unbounded-array-for-count-and-last",
            "medium",
            info.decl,
            `Private array \`this.${name}\` grows unboundedly via \`.push(...)\` while only \`.length\` and/or its last element are ever read.`,
            `Replace \`this.${name}\` with scalar \`count\` and \`last\` fields to avoid unbounded memory growth.`,
          );
        }
      }
    };

    const scanClasses = (n) => {
      if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) {
        checkClassUnboundedArrays(n);
      }
      ts.forEachChild(n, scanClasses);
    };
    scanClasses(sf);
  }

  // Rule 106: signal-write-in-loop (angular/angular 95060309, b11b96b6)
  // Calling `.set(...)` / `.update(...)` on a reactive signal (or `.next(...)` on a BehaviorSubject)
  // inside a synchronous loop notifies reactive dependents on every iteration instead of batching
  // once after the loop.
  {
    const isLoopNode = (n) =>
      ts.isForStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n);

    const hasImmediateExitAfter = (stmt) => {
      if (!stmt || !stmt.parent || !ts.isBlock(stmt.parent)) return false;
      const stmts = stmt.parent.statements;
      const idx = stmts.indexOf(stmt);
      if (idx === -1 || idx + 1 >= stmts.length) return false;
      const next = stmts[idx + 1];
      return ts.isBreakStatement(next) || ts.isReturnStatement(next);
    };

    const enclosingStmt = (node) => {
      let cur = node;
      while (cur && !ts.isStatement(cur)) cur = cur.parent;
      return cur;
    };

    const loopContainsAwait = (loopNode) => {
      if (ts.isForOfStatement(loopNode) && loopNode.awaitModifier) return true;
      let found = false;
      const walk = (n) => {
        if (found) return;
        if (
          n !== loopNode &&
          (ts.isFunctionDeclaration(n) ||
            ts.isFunctionExpression(n) ||
            ts.isArrowFunction(n) ||
            ts.isMethodDeclaration(n))
        ) {
          return;
        }
        if (ts.isAwaitExpression(n)) {
          found = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(loopNode);
      return found;
    };

    const getReactiveKind = (typeNode, initExpr) => {
      if (typeNode) {
        const t = typeNode.getText(sf);
        if (/\bWritableSignal\b/.test(t)) return "signal";
        if (/\bBehaviorSubject\b/.test(t)) return "subject";
      }
      if (initExpr) {
        if (
          ts.isCallExpression(initExpr) &&
          ts.isIdentifier(initExpr.expression) &&
          (initExpr.expression.text === "signal" || initExpr.expression.text === "linkedSignal")
        ) {
          return "signal";
        }
        if (
          ts.isNewExpression(initExpr) &&
          ts.isIdentifier(initExpr.expression) &&
          initExpr.expression.text === "BehaviorSubject"
        ) {
          return "subject";
        }
      }
      return null;
    };

    const scanSignalWrites = (node, inSyncLoop, reactiveVars) => {
      let vars = reactiveVars;
      let curInSyncLoop = inSyncLoop;

      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        curInSyncLoop = false;
        vars = new Map(reactiveVars);
        for (const m of node.members) {
          if (
            ts.isPropertyDeclaration(m) &&
            (ts.isIdentifier(m.name) || ts.isPrivateIdentifier(m.name))
          ) {
            const kind = getReactiveKind(m.type, m.initializer);
            if (kind) vars.set(`this.${m.name.getText(sf)}`, kind);
          }
        }
      } else if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)
      ) {
        curInSyncLoop = false;
        vars = new Map(reactiveVars);
        for (const p of node.parameters) {
          if (ts.isIdentifier(p.name)) {
            const kind = getReactiveKind(p.type, null);
            if (kind) vars.set(p.name.text, kind);
          }
        }
      }

      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        const kind = getReactiveKind(node.type, node.initializer);
        if (kind) vars.set(node.name.text, kind);
      }

      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "forEach" &&
        node.arguments.length >= 1 &&
        (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
      ) {
        const cb = node.arguments[0];
        const isAsyncCb = Boolean(cb.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
        scanSignalWrites(cb.body, !isAsyncCb, vars);
        return;
      }

      if (
        curInSyncLoop &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        !hasImmediateExitAfter(enclosingStmt(node))
      ) {
        const method = node.expression.name.text;
        const recvText = node.expression.expression.getText(sf);
        const kind = vars.get(recvText);
        if (
          (kind === "signal" && (method === "set" || method === "update")) ||
          (kind === "subject" && method === "next")
        ) {
          push(
            "signal-write-in-loop",
            "medium",
            node,
            `Calling \`${recvText}.${method}(...)\` inside a synchronous loop triggers reactive notifications on every iteration.`,
            `Compute the final state in a local variable during the loop and call \`${recvText}.${kind === "signal" ? "set" : "next"}(...)\` once after the loop.`,
          );
        }
      }

      let nextInSyncLoop = curInSyncLoop;
      if (isLoopNode(node)) {
        nextInSyncLoop = !loopContainsAwait(node);
      }
      ts.forEachChild(node, (c) => scanSignalWrites(c, nextInSyncLoop, vars));
    };
    scanSignalWrites(sf, false, new Map());
  }

  // -------------------------------------------------------------------------
  // Rule 111: unconditional-dom-expando-undefined-clear (solidjs/solid #4819 3ce08e95)
  // Flags unconditionally assigning `undefined` / `void 0` to a private DOM
  // expando property (e.g. `node._$classes = undefined`, `el.__handlers = undefined`)
  // on a DOM-element-like parameter without first checking whether the property
  // exists. On V8/Blink DOM wrappers, writing `undefined` to an absent property
  // allocates a new own property and out-of-object properties store per element.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes("undefined") || sourceText.includes("void 0")) &&
    /\.(?:_\$|\$\$|__)[A-Za-z0-9_$]+\s*=\s*(?:undefined|void\s+0)\b/.test(sourceText)
  ) {
    const DOM_NODE_PARAM_RE =
      /^(?:el|elem|element|node|dom|domNode|host|container|parent|child|target|textNode|svg|input|button|div|span)$/i;
    const EXPANDO_PROP_RE = /^(?:_\$|\$\$|__)[A-Za-z0-9_$]+$/;
    const isUndefinedExpr = (expr) =>
      (ts.isIdentifier(expr) && expr.text === "undefined") ||
      (ts.isVoidExpression(expr) &&
        ts.isNumericLiteral(expr.expression) &&
        expr.expression.text === "0");

    const isGuardedByPropCheck = (stmt, objName, propName) => {
      let cur = stmt.parent;
      while (cur && !ts.isFunctionLike(cur)) {
        if (ts.isIfStatement(cur)) {
          const condText = cur.expression.getText(sf);
          if (
            condText.includes(`${objName}.${propName}`) ||
            condText.includes(`"${propName}" in ${objName}`) ||
            condText.includes(`'${propName}' in ${objName}`) ||
            condText.includes(`Object.hasOwn(${objName}, "${propName}")`) ||
            condText.includes(`Object.hasOwn(${objName}, '${propName}')`)
          ) {
            return true;
          }
        }
        cur = cur.parent;
      }
      return false;
    };

    const scanExpandoClear = (fn) => {
      if (!fn.body || !ts.isBlock(fn.body)) return;
      if (ts.isConstructorDeclaration(fn)) return;
      const domParams = new Set();
      for (const p of fn.parameters ?? []) {
        if (ts.isIdentifier(p.name) && DOM_NODE_PARAM_RE.test(p.name.text)) {
          domParams.add(p.name.text);
        }
      }
      if (domParams.size === 0) return;

      const walk = (n) => {
        if (n !== fn && ts.isFunctionLike(n)) return;
        if (
          ts.isExpressionStatement(n) &&
          ts.isBinaryExpression(n.expression) &&
          n.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(n.expression.left) &&
          ts.isIdentifier(n.expression.left.expression) &&
          domParams.has(n.expression.left.expression.text) &&
          EXPANDO_PROP_RE.test(n.expression.left.name.text) &&
          isUndefinedExpr(n.expression.right)
        ) {
          const objName = n.expression.left.expression.text;
          const propName = n.expression.left.name.text;
          if (!isGuardedByPropCheck(n, objName, propName)) {
            push(
              "unconditional-dom-expando-undefined-clear",
              "medium",
              n,
              `Unconditionally assigning \`${objName}.${propName} = undefined\` adds an own property and out-of-object property store to every DOM wrapper even when \`${propName}\` was never set.`,
              `Guard the clear so it only writes when present: \`if (${objName}.${propName} !== undefined) ${objName}.${propName} = undefined;\`.`,
            );
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(fn.body);
    };

    const walkFns = (n) => {
      if (ts.isFunctionLike(n)) scanExpandoClear(n);
      ts.forEachChild(n, walkFns);
    };
    walkFns(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 108: sibling-closure-retains-init-callback (solidjs/solid #4095 3643c5e7)
  // Flags a function taking an init/setup callback parameter (e.g. `createRoot(init)`)
  // that invokes `init` inside a wrapper closure `outer(..., () => init(() => owner.dispose()))`
  // where the inner cleanup/dispose arrow does not reference `init`. In V8, all
  // closures in the same lexical scope share one Context, so holding the inner
  // dispose handle retains `init` and everything `init` closes over until GC.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("=>") &&
    /\b(?:dispose|unsubscribe|cleanup|destroy|abort|close|release|teardown)\b/.test(sourceText)
  ) {
    const INIT_PARAM_RE = /^(?:init|fn|setup|factory|render|callback|cb|runner|mount|effect)$/;
    const CLEANUP_CALL_RE =
      /\b(?:dispose|unsubscribe|cleanup|destroy|abort|close|release|teardown)\s*\(/;

    const identifierUsedIn = (node, name) => {
      let found = false;
      const walk = (n) => {
        if (found) return;
        if (ts.isIdentifier(n) && n.text === name) {
          if (ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) return;
          found = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(node);
      return found;
    };

    const scanSiblingClosureLeak = (fn) => {
      if (!fn.body || !ts.isBlock(fn.body)) return;
      const initParams = new Set();
      for (const p of fn.parameters ?? []) {
        if (ts.isIdentifier(p.name) && INIT_PARAM_RE.test(p.name.text)) {
          initParams.add(p.name.text);
        }
      }
      if (initParams.size === 0) return;

      const walkOuter = (n) => {
        if (n !== fn && ts.isFunctionLike(n)) {
          // n is a direct child closure inside fn's scope (e.g. `() => init(() => owner.dispose())`)
          const checkInner = (cur) => {
            if (
              ts.isCallExpression(cur) &&
              ts.isIdentifier(cur.expression) &&
              initParams.has(cur.expression.text)
            ) {
              const initName = cur.expression.text;
              for (const arg of cur.arguments) {
                if (
                  (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) &&
                  CLEANUP_CALL_RE.test(arg.getText(sf)) &&
                  !identifierUsedIn(arg, initName)
                ) {
                  push(
                    "sibling-closure-retains-init-callback",
                    "high",
                    arg,
                    `Inline cleanup closure inside a wrapper capturing \`${initName}\` shares V8's lexical Context with \`${initName}\`, retaining \`${initName}\` and its entire closure graph for the lifetime of the cleanup handle.`,
                    `Build the cleanup handle with \`.bind(...)\` or a module-level factory function outside this scope so it does not share a V8 Context with \`${initName}\`.`,
                  );
                }
              }
            }
            if (cur !== n && ts.isFunctionLike(cur)) return;
            ts.forEachChild(cur, checkInner);
          };
          checkInner(n);
          return;
        }
        ts.forEachChild(n, walkOuter);
      };
      walkOuter(fn.body);
    };

    const walkFns = (n) => {
      if (ts.isFunctionLike(n)) scanSiblingClosureLeak(n);
      ts.forEachChild(n, walkFns);
    };
    walkFns(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 109: crypto-random-in-trace-id-generator (solidjs/solid #4115 8268cfd9)
  // Flags `crypto.getRandomValues(...)` or `crypto.randomBytes(...)` inside
  // functions specifically named for non-cryptographic trace/span ID generation
  // (e.g. `randomTraceId`, `generateSpanId`). W3C Trace Context / OpenTelemetry
  // only need well-spread uniqueness; CSPRNG syscalls add ~10us per SSR render.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes("getRandomValues") || sourceText.includes("randomBytes")) &&
    /(?:trace|span)/i.test(sourceText)
  ) {
    const TRACE_FN_RE =
      /^(?:random|generate|create|make|new|next|mint)?(?:Trace|Span|Traceparent)(?:Id|Hex)?$/i;
    const SECURITY_NAME_RE =
      /(?:token|secret|nonce|csrf|session|auth|key|salt|password|hmac|sign|crypt)/i;

    const getFnName = (fn) => {
      if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name) {
        return ts.isIdentifier(fn.name) ? fn.name.text : "";
      }
      if (fn.parent && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
        return fn.parent.name.text;
      }
      if (fn.parent && ts.isPropertyAssignment(fn.parent) && ts.isIdentifier(fn.parent.name)) {
        return fn.parent.name.text;
      }
      return "";
    };

    const scanTraceCrypto = (fn) => {
      const name = getFnName(fn);
      if (!name || !TRACE_FN_RE.test(name) || SECURITY_NAME_RE.test(name)) return;
      const walk = (n) => {
        if (n !== fn && ts.isFunctionLike(n)) return;
        if (ts.isCallExpression(n)) {
          const callee = n.expression;
          const isCryptoRandom =
            (ts.isPropertyAccessExpression(callee) &&
              (callee.name.text === "getRandomValues" || callee.name.text === "randomBytes")) ||
            (ts.isIdentifier(callee) && callee.text === "randomBytes");
          if (isCryptoRandom) {
            push(
              "crypto-random-in-trace-id-generator",
              "medium",
              n,
              `\`${callee.getText(sf)}(...)\` inside non-cryptographic trace/span ID generator \`${name}\` invokes a CSPRNG syscall on every request/render (~10us overhead).`,
              "Generate non-cryptographic trace/span IDs from `Math.random()` 32-bit words (matching OpenTelemetry's default IdGenerator).",
            );
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(fn.body);
    };

    const walkFns = (n) => {
      if (ts.isFunctionLike(n) && n.body) scanTraceCrypto(n);
      ts.forEachChild(n, walkFns);
    };
    walkFns(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 110: dom-text-data-read-before-write (solidjs/solid #4735 b3731b00)
  // Flags `if (textNode.data !== next) textNode.data = next` inside a
  // `nodeType === 3` guard without a JS-side cached value check. Reading
  // `Text.prototype.data` crosses the JS->C++ DOM bridge and allocates a new
  // string on every reactive update (~50% of a fine-grained text update).
  // -------------------------------------------------------------------------
  if (sourceText.includes(".data") && sourceText.includes("nodeType")) {
    const isTextNodeGuard = (ifStmt) => {
      const condText = ifStmt.expression.getText(sf);
      const m = condText.match(/\b([A-Za-z_$][\w$]*)\.nodeType\s*===?\s*(?:3|Node\.TEXT_NODE)\b/);
      return m ? m[1] : null;
    };

    const scanTextDataReadWrite = (n) => {
      if (ts.isIfStatement(n)) {
        const textVar = isTextNodeGuard(n);
        if (textVar) {
          const walkThen = (cur) => {
            if (ts.isFunctionLike(cur)) return;
            if (ts.isIfStatement(cur)) {
              const cond = cur.expression;
              const thenText = cur.thenStatement.getText(sf);
              const writesData = new RegExp(`\\b${textVar}\\.data\\s*=`).test(thenText);
              // Direct unguarded `if (prev.data !== ...)` (not `if (last !== val && (last !== undefined || prev.data !== ...))`)
              const isDirectDataCompare =
                ts.isBinaryExpression(cond) &&
                (cond.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
                  cond.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken) &&
                ((ts.isPropertyAccessExpression(cond.left) &&
                  ts.isIdentifier(cond.left.expression) &&
                  cond.left.expression.text === textVar &&
                  cond.left.name.text === "data") ||
                  (ts.isPropertyAccessExpression(cond.right) &&
                    ts.isIdentifier(cond.right.expression) &&
                    cond.right.expression.text === textVar &&
                    cond.right.name.text === "data"));
              if (writesData && isDirectDataCompare) {
                push(
                  "dom-text-data-read-before-write",
                  "medium",
                  cur,
                  `Reading \`${textVar}.data\` on a Text node before every write crosses the JS->C++ DOM bridge and allocates a new string on each update (~50% of a fine-grained text update).`,
                  `Cache the last written value in JS state (e.g. a slot/variable) and compare against the cached value before reading or writing \`${textVar}.data\`.`,
                );
              }
            }
            ts.forEachChild(cur, walkThen);
          };
          walkThen(n.thenStatement);
        }
      }
      ts.forEachChild(n, scanTextDataReadWrite);
    };
    scanTextDataReadWrite(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 107: unconditional-array-copy-before-conditional-mutate (solidjs/solid #5656 4151b59d)
  // Flags eagerly cloning an array (`const copy = arr.slice()` / `[...arr]` /
  // `[].concat(arr)` / `Array.from(arr)`) right before a loop that only mutates
  // `copy` inside an `if (...)` branch and returns the original array when
  // untouched (`return changed ? copy : arr` or `return kept || arr`).
  // -------------------------------------------------------------------------
  if (
    sourceText.includes(".slice(") ||
    sourceText.includes(".concat(") ||
    sourceText.includes("Array.from(") ||
    sourceText.includes("[...")
  ) {
    const MUTATING_METHODS = new Set([
      "push",
      "pop",
      "shift",
      "unshift",
      "splice",
      "sort",
      "reverse",
    ]);

    const getClonedSourceName = (init) => {
      if (!init) return null;
      if (
        ts.isArrayLiteralExpression(init) &&
        init.elements.length === 1 &&
        ts.isSpreadElement(init.elements[0]) &&
        ts.isIdentifier(init.elements[0].expression)
      ) {
        return init.elements[0].expression.text;
      }
      if (ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression)) {
        const method = init.expression.name.text;
        const recv = init.expression.expression;
        if (method === "slice" && ts.isIdentifier(recv) && init.arguments.length <= 1) {
          if (
            init.arguments.length === 0 ||
            (ts.isNumericLiteral(init.arguments[0]) && init.arguments[0].text === "0")
          ) {
            return recv.text;
          }
        }
        if (
          method === "concat" &&
          ts.isArrayLiteralExpression(recv) &&
          recv.elements.length === 0 &&
          init.arguments.length === 1
        ) {
          const arg = init.arguments[0];
          if (ts.isIdentifier(arg)) return arg.text;
          if (
            ts.isBinaryExpression(arg) &&
            (arg.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
              arg.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
            ts.isIdentifier(arg.left)
          ) {
            return arg.left.text;
          }
        }
        if (
          method === "from" &&
          ts.isIdentifier(recv) &&
          recv.text === "Array" &&
          init.arguments.length === 1 &&
          ts.isIdentifier(init.arguments[0])
        ) {
          return init.arguments[0].text;
        }
      }
      return null;
    };

    const scanEagerCopyBeforeConditionalMutate = (fn) => {
      if (!fn.body || !ts.isBlock(fn.body)) return;
      const stmts = fn.body.statements;
      if (stmts.length < 3) return;
      const bodyText = fn.body.getText(sf);

      for (let i = 0; i < stmts.length - 2; i++) {
        const stmt = stmts[i];
        if (!ts.isVariableStatement(stmt)) continue;
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name)) continue;
          const copyName = decl.name.text;
          const srcName = getClonedSourceName(decl.initializer);
          if (!srcName || srcName === copyName) continue;

          // Check that the function returns a conditional falling back to `srcName`
          const fallbackReturnRe = new RegExp(
            `return\\s+(?:[A-Za-z_$][\\w$]*\\s*\\?\\s*${copyName}\\s*:\\s*${srcName}|[A-Za-z_$][\\w$]*\\s*\\|\\|\\s*${srcName})\\b`,
          );
          if (!fallbackReturnRe.test(bodyText)) continue;

          // Verify `copyName` is mutated only inside a conditional inside a loop after this stmt
          let mutatedInCondLoop = false;
          let mutatedUnconditionally = false;
          const walkAfter = (n, inLoop, inCond) => {
            if (ts.isFunctionLike(n)) {
              // Allow `.forEach(...)` callback as a loop body
              if (
                n.parent &&
                ts.isCallExpression(n.parent) &&
                ts.isPropertyAccessExpression(n.parent.expression) &&
                n.parent.expression.name.text === "forEach"
              ) {
                ts.forEachChild(n, (c) => walkAfter(c, true, inCond));
              }
              return;
            }
            const nextInLoop =
              inLoop ||
              ts.isForStatement(n) ||
              ts.isForOfStatement(n) ||
              ts.isForInStatement(n) ||
              ts.isWhileStatement(n) ||
              ts.isDoStatement(n);
            const nextInCond = inCond || ts.isIfStatement(n);

            if (
              ts.isCallExpression(n) &&
              ts.isPropertyAccessExpression(n.expression) &&
              ts.isIdentifier(n.expression.expression) &&
              n.expression.expression.text === copyName &&
              MUTATING_METHODS.has(n.expression.name.text)
            ) {
              if (nextInLoop && nextInCond) mutatedInCondLoop = true;
              else mutatedUnconditionally = true;
            }
            if (
              ts.isBinaryExpression(n) &&
              n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              ts.isElementAccessExpression(n.left) &&
              ts.isIdentifier(n.left.expression) &&
              n.left.expression.text === copyName
            ) {
              if (nextInLoop && nextInCond) mutatedInCondLoop = true;
              else mutatedUnconditionally = true;
            }
            ts.forEachChild(n, (c) => walkAfter(c, nextInLoop, nextInCond));
          };

          for (let j = i + 1; j < stmts.length; j++) {
            walkAfter(stmts[j], false, false);
          }

          if (mutatedInCondLoop && !mutatedUnconditionally) {
            push(
              "unconditional-array-copy-before-conditional-mutate",
              "medium",
              decl,
              `\`${copyName}\` eagerly copies \`${srcName}\` on every call even though it is only mutated conditionally inside a loop and falls back to returning \`${srcName}\` when untouched.`,
              `Defer the copy until the first mutation branch executes (copy-on-write: \`if (!${copyName}) ${copyName} = ${srcName}.slice();\`).`,
            );
          }
        }
      }
    };

    const walkFns = (n) => {
      if (ts.isFunctionLike(n)) scanEagerCopyBeforeConditionalMutate(n);
      ts.forEachChild(n, walkFns);
    };
    walkFns(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 112: object-keys-index-zero (honojs/hono #5176 fc8bd834)
  // Flags `Object.keys(obj)[0]`, `Object.values(obj)[0]`, `Object.entries(obj)[0]`
  // (and `.at(0)`), which allocate an intermediate O(K) array on every call just
  // to read the first own enumerable key/value/entry.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("Object.keys(") ||
    sourceText.includes("Object.values(") ||
    sourceText.includes("Object.entries(")
  ) {
    const OBJECT_FIRST_METHODS = new Set(["keys", "values", "entries"]);
    const isObjectStaticCall = (expr) =>
      ts.isCallExpression(expr) &&
      ts.isPropertyAccessExpression(expr.expression) &&
      ts.isIdentifier(expr.expression.expression) &&
      expr.expression.expression.text === "Object" &&
      OBJECT_FIRST_METHODS.has(expr.expression.name.text) &&
      expr.arguments.length === 1;

    const scanObjectFirstElem = (n) => {
      if (
        ts.isElementAccessExpression(n) &&
        n.argumentExpression &&
        ts.isNumericLiteral(n.argumentExpression) &&
        n.argumentExpression.text === "0" &&
        isObjectStaticCall(n.expression)
      ) {
        const method = n.expression.expression.name.text;
        push(
          "object-keys-index-zero",
          "medium",
          n,
          `\`Object.${method}(...)[0]\` allocates an array of all own enumerable entries just to read the first element.`,
          `Use a \`for (const key in obj)\` loop that breaks/returns on the first iteration to probe the first entry with zero allocations.`,
        );
      } else if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "at" &&
        n.arguments.length === 1 &&
        ts.isNumericLiteral(n.arguments[0]) &&
        n.arguments[0].text === "0" &&
        isObjectStaticCall(n.expression.expression)
      ) {
        const method = n.expression.expression.expression.name.text;
        push(
          "object-keys-index-zero",
          "medium",
          n,
          `\`Object.${method}(...).at(0)\` allocates an array of all own enumerable entries just to read the first element.`,
          `Use a \`for (const key in obj)\` loop that breaks/returns on the first iteration to probe the first entry with zero allocations.`,
        );
      }
      ts.forEachChild(n, scanObjectFirstElem);
    };
    scanObjectFirstElem(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 113: mutate-options-array-param (honojs/hono #4759 bda46ac1)
  // Flags pushing into an array property of a caller-supplied options/config
  // parameter (`options.keys.push(...)`), which mutates long-lived caller state
  // across calls and causes unbounded memory growth.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".push(") || sourceText.includes(".unshift(")) {
    const OPTIONS_PARAM_RE = /^(?:options|opts|config|cfg|settings)$/i;
    const MUTATOR_FN_NAME_RE =
      /^(?:add|register|push|append|set|init|configure|merge|normalize|mutate|apply|patch|update|extend|populate|collect|build|define|install|mount|use|with)/i;

    const getFnName = (fn) => {
      if (fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
      if (fn.parent && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) {
        return fn.parent.name.text;
      }
      if (fn.parent && ts.isPropertyAssignment(fn.parent) && ts.isIdentifier(fn.parent.name)) {
        return fn.parent.name.text;
      }
      return "";
    };

    const scanMutateOptionsParam = (fn) => {
      if (!fn.body || ts.isConstructorDeclaration(fn)) return;
      const fnName = getFnName(fn);
      if (fnName && MUTATOR_FN_NAME_RE.test(fnName)) return;

      const optParams = new Set();
      for (const p of fn.parameters || []) {
        if (ts.isIdentifier(p.name) && OPTIONS_PARAM_RE.test(p.name.text)) {
          optParams.add(p.name.text);
        }
      }
      if (optParams.size === 0) return;

      // Track if `options` or `options.prop` is reassigned to a local clone before mutation.
      const reassignedParams = new Set();
      const reassignedProps = new Set();
      const checkNode = (n) => {
        if (n !== fn && ts.isFunctionLike(n)) return;
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          if (ts.isIdentifier(n.left) && optParams.has(n.left.text)) {
            reassignedParams.add(n.left.text);
          } else if (
            ts.isPropertyAccessExpression(n.left) &&
            ts.isIdentifier(n.left.expression) &&
            optParams.has(n.left.expression.text)
          ) {
            reassignedProps.add(`${n.left.expression.text}.${n.left.name.text}`);
          }
        }
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          (n.expression.name.text === "push" || n.expression.name.text === "unshift") &&
          ts.isPropertyAccessExpression(n.expression.expression) &&
          ts.isIdentifier(n.expression.expression.expression)
        ) {
          const rootName = n.expression.expression.expression.text;
          const propName = n.expression.expression.name.text;
          if (
            optParams.has(rootName) &&
            !reassignedParams.has(rootName) &&
            !reassignedProps.has(`${rootName}.${propName}`)
          ) {
            push(
              "mutate-options-array-param",
              "high",
              n,
              `\`${rootName}.${propName}.${n.expression.name.text}(...)\` mutates an array on caller-supplied \`${rootName}\`, leaking entries across repeated calls with a shared options object.`,
              `Clone the array into a local variable (e.g. \`const local = ${rootName}.${propName} ? [...${rootName}.${propName}] : [];\`) before pushing.`,
            );
          }
        }
        ts.forEachChild(n, checkNode);
      };
      checkNode(fn.body);
    };

    const walkOptFns = (n) => {
      if (ts.isFunctionLike(n)) scanMutateOptionsParam(n);
      ts.forEachChild(n, walkOptFns);
    };
    walkOptFns(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 114: static-array-join-in-handler (honojs/hono #5210 a1e4ac7d)
  // Flags calling `.join(<literal>)` inside a returned inner handler/middleware
  // function on an unmutated outer-factory option or array binding, repeating
  // static string joins on every request/invocation instead of pre-joining once
  // at factory initialization.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".join(")) {
    const ARRAY_MUTATORS = new Set([
      "push",
      "pop",
      "shift",
      "unshift",
      "splice",
      "sort",
      "reverse",
      "fill",
    ]);

    const scanStaticJoinInFactory = (outerFn) => {
      if (!outerFn.body || !ts.isBlock(outerFn.body)) return;

      // Collect outer-scope bindings (params and top-level const/let declarations in outerFn).
      const outerBindings = new Set();
      for (const p of outerFn.parameters || []) {
        if (ts.isIdentifier(p.name)) outerBindings.add(p.name.text);
        else if (ts.isObjectBindingPattern(p.name)) {
          for (const el of p.name.elements) {
            if (ts.isIdentifier(el.name)) outerBindings.add(el.name.text);
          }
        }
      }
      for (const stmt of outerFn.body.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name)) outerBindings.add(decl.name.text);
            else if (ts.isObjectBindingPattern(decl.name)) {
              for (const el of decl.name.elements) {
                if (ts.isIdentifier(el.name)) outerBindings.add(el.name.text);
              }
            }
          }
        }
      }
      if (outerBindings.size === 0) return;

      // Find directly returned inner functions (middleware/request/event handlers).
      const returnedHandlers = [];
      for (const stmt of outerFn.body.statements) {
        if (ts.isReturnStatement(stmt) && stmt.expression && ts.isFunctionLike(stmt.expression)) {
          returnedHandlers.push(stmt.expression);
        }
      }
      if (returnedHandlers.length === 0) return;

      // Track any mutated or reassigned outer bindings/props anywhere in outerFn.
      const mutatedTargets = new Set();
      const collectMutations = (n) => {
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          ARRAY_MUTATORS.has(n.expression.name.text)
        ) {
          mutatedTargets.add(n.expression.expression.getText(sf));
        }
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          mutatedTargets.add(n.left.getText(sf));
        }
        ts.forEachChild(n, collectMutations);
      };
      collectMutations(outerFn.body);

      for (const handler of returnedHandlers) {
        // Collect inner-scope bindings so we never flag inner-local variables.
        const innerBindings = new Set();
        for (const p of handler.parameters || []) {
          if (ts.isIdentifier(p.name)) innerBindings.add(p.name.text);
        }
        const collectInnerLocals = (n) => {
          if (n !== handler && ts.isFunctionLike(n)) return;
          if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
            innerBindings.add(n.name.text);
          }
          ts.forEachChild(n, collectInnerLocals);
        };
        if (handler.body) collectInnerLocals(handler.body);

        const scanHandler = (n) => {
          if (n !== handler && ts.isFunctionLike(n)) return;
          if (
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === "join" &&
            (n.arguments.length === 0 ||
              (n.arguments.length === 1 && ts.isStringLiteral(n.arguments[0])))
          ) {
            const recv = n.expression.expression;
            let rootId = null;
            if (ts.isIdentifier(recv)) {
              rootId = recv.text;
            } else if (
              ts.isPropertyAccessExpression(recv) &&
              ts.isIdentifier(recv.expression) &&
              /^(?:options|opts|config|cfg|settings)$/i.test(recv.expression.text)
            ) {
              rootId = recv.expression.text;
            }
            const recvText = recv.getText(sf);
            if (
              rootId &&
              outerBindings.has(rootId) &&
              !innerBindings.has(rootId) &&
              !mutatedTargets.has(rootId) &&
              !mutatedTargets.has(recvText)
            ) {
              push(
                "static-array-join-in-handler",
                "medium",
                n,
                `\`${recvText}.join(...)\` re-joins a static outer-scope array on every invocation of the returned handler.`,
                `Pre-compute \`const joined = ${recvText}.join(...)\` once in the outer factory before returning the handler.`,
              );
            }
          }
          ts.forEachChild(n, scanHandler);
        };
        if (handler.body) scanHandler(handler.body);
      }
    };

    const walkFactories = (n) => {
      if (ts.isFunctionLike(n)) scanStaticJoinInFactory(n);
      ts.forEachChild(n, walkFactories);
    };
    walkFactories(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 115: single-char-regex-test (honojs/hono #5121 62edfe2c)
  // Flags `/x/.test(str)` (or `/\x/.test(str)`) where the regex has no flags
  // and matches strictly one literal character (not a metacharacter or class).
  // `str.includes(ch)` / `str.indexOf(ch) !== -1` avoids RegExp engine overhead.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".test(")) {
    const REGEX_META_CHARS = new Set([
      ".",
      "^",
      "$",
      "*",
      "+",
      "?",
      "(",
      ")",
      "[",
      "]",
      "{",
      "}",
      "|",
      "\\",
    ]);
    const REGEX_CLASS_ESCAPES = new Set([
      "d",
      "D",
      "w",
      "W",
      "s",
      "S",
      "b",
      "B",
      "0",
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      "c",
      "x",
      "u",
      "p",
      "P",
      "k",
    ]);

    const isSingleLiteralCharRegex = (rawText) => {
      // Must be `/pattern/` with no flags.
      if (!rawText.startsWith("/") || !rawText.endsWith("/")) return false;
      const body = rawText.slice(1, -1);
      if (body.length === 1) {
        return !REGEX_META_CHARS.has(body[0]);
      }
      if (body.length === 2 && body[0] === "\\") {
        return !REGEX_CLASS_ESCAPES.has(body[1]);
      }
      return false;
    };

    const scanSingleCharRegexTest = (n) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "test" &&
        n.arguments.length === 1 &&
        ts.isRegularExpressionLiteral(n.expression.expression)
      ) {
        const raw = n.expression.expression.getText(sf);
        if (isSingleLiteralCharRegex(raw)) {
          push(
            "single-char-regex-test",
            "low",
            n,
            `\`${raw}.test(...)\` invokes the RegExp engine to search for a single literal character.`,
            `Use \`str.includes(...)\` or \`str.indexOf(...) !== -1\` instead of a single-character regex test.`,
          );
        }
      }
      ts.forEachChild(n, scanSingleCharRegexTest);
    };
    scanSingleCharRegexTest(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 116: request-reuse-in-loop (honojs/hono #2186 cceee36c)
  // Flags reusing an outer-scope `Request` instance across loop iterations via
  // `new Request(url, outerReq)` / `fetch(url, outerReq)` / `*.request(url, outerReq)`
  // or calling `outerReq.clone()` inside a loop, which attaches O(N) abort
  // listeners / stream tees and triggers MaxListenersExceededWarning + leaks.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Request(") || sourceText.includes(".clone(")) {
    const isLoopNode = (n) =>
      ts.isForStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n);

    const requestVars = new Map(); // varName -> declaring block/scope node
    const collectRequestVars = (n) => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        ts.isNewExpression(n.initializer) &&
        ts.isIdentifier(n.initializer.expression) &&
        n.initializer.expression.text === "Request"
      ) {
        requestVars.set(n.name.text, n.parent?.parent?.parent || sf);
      }
      ts.forEachChild(n, collectRequestVars);
    };
    collectRequestVars(sf);

    if (requestVars.size > 0) {
      const scanReqReuse = (n, activeLoops) => {
        const nextLoops = isLoopNode(n) ? [...activeLoops, n] : activeLoops;
        if (nextLoops.length > 0) {
          // Case A: `new Request(url, outerReq)` or `fetch(url, outerReq)` or `app.request(url, outerReq)`
          if (
            (ts.isNewExpression(n) &&
              ts.isIdentifier(n.expression) &&
              n.expression.text === "Request" &&
              n.arguments &&
              n.arguments.length >= 2) ||
            (ts.isCallExpression(n) &&
              ((ts.isIdentifier(n.expression) && n.expression.text === "fetch") ||
                (ts.isPropertyAccessExpression(n.expression) &&
                  n.expression.name.text === "request")) &&
              n.arguments.length >= 2)
          ) {
            const initArg = n.arguments[1];
            if (ts.isIdentifier(initArg) && requestVars.has(initArg.text)) {
              const declScope = requestVars.get(initArg.text);
              // Ensure `initArg` was declared outside the innermost loop.
              const declaredInsideLoop = nextLoops.some((lp) => {
                let cur = declScope;
                while (cur) {
                  if (cur === lp) return true;
                  cur = cur.parent;
                }
                return false;
              });
              if (!declaredInsideLoop) {
                push(
                  "request-reuse-in-loop",
                  "high",
                  n,
                  `Reusing outer \`Request\` instance \`${initArg.text}\` inside a loop attaches a new AbortSignal listener on every iteration and triggers memory leak warnings.`,
                  `Extract a plain \`RequestInit\` object (\`{ method: ${initArg.text}.method, headers: ${initArg.text}.headers }\`) once before the loop and pass that instead.`,
                );
              }
            }
          }
          // Case B: `outerReq.clone()` inside a loop
          if (
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === "clone" &&
            n.arguments.length === 0 &&
            ts.isIdentifier(n.expression.expression) &&
            requestVars.has(n.expression.expression.text)
          ) {
            const reqName = n.expression.expression.text;
            const declScope = requestVars.get(reqName);
            const declaredInsideLoop = nextLoops.some((lp) => {
              let cur = declScope;
              while (cur) {
                if (cur === lp) return true;
                cur = cur.parent;
              }
              return false;
            });
            if (!declaredInsideLoop) {
              push(
                "request-reuse-in-loop",
                "high",
                n,
                `Calling \`${reqName}.clone()\` inside a loop tees the underlying body stream and attaches O(N) abort listeners on every iteration.`,
                `Extract a reusable \`RequestInit\` object (and buffered body if needed) once before the loop instead of cloning the same \`Request\` per iteration.`,
              );
            }
          }
        }
        ts.forEachChild(n, (c) => scanReqReuse(c, nextLoops));
      };
      scanReqReuse(sf, []);
    }
  }

  // Rule 117: map-keys-linear-scan (nodejs/undici #6354 abf04ed5)
  // Iterating `map.keys()` (or `set.keys()`/`set.values()`) in a `for..of` loop solely to check
  // `k === target` (or `k === a || k === b`) turns an O(1) hash lookup (`map.has(target)`) into
  // an O(N) linear scan.
  if (sourceText.includes(".keys()") || sourceText.includes(".values()")) {
    const isEqualityChainOn = (expr, varName) => {
      if (!expr) return false;
      let cur = expr;
      while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
      if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
        return isEqualityChainOn(cur.left, varName) && isEqualityChainOn(cur.right, varName);
      }
      if (
        ts.isBinaryExpression(cur) &&
        (cur.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          cur.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)
      ) {
        const leftMatch = ts.isIdentifier(cur.left) && cur.left.text === varName;
        const rightMatch = ts.isIdentifier(cur.right) && cur.right.text === varName;
        return leftMatch !== rightMatch;
      }
      return false;
    };

    const isSimpleFoundAction = (stmt) => {
      if (!stmt) return false;
      const stmts = ts.isBlock(stmt) ? stmt.statements : [stmt];
      if (stmts.length === 0 || stmts.length > 2) return false;
      if (stmts.length === 1) {
        if (ts.isReturnStatement(stmts[0])) return true;
        if (
          ts.isExpressionStatement(stmts[0]) &&
          ts.isBinaryExpression(stmts[0].expression) &&
          stmts[0].expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(stmts[0].expression.left) &&
          (stmts[0].expression.right.kind === ts.SyntaxKind.TrueKeyword ||
            stmts[0].expression.right.kind === ts.SyntaxKind.FalseKeyword)
        ) {
          return true;
        }
        return false;
      }
      const [first, second] = stmts;
      return (
        ts.isExpressionStatement(first) &&
        ts.isBinaryExpression(first.expression) &&
        first.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(first.expression.left) &&
        ts.isBreakStatement(second)
      );
    };

    const scanMapKeysLinear = (node) => {
      if (!node) return;
      if (
        ts.isForOfStatement(node) &&
        ts.isVariableDeclarationList(node.initializer) &&
        node.initializer.declarations.length === 1 &&
        ts.isIdentifier(node.initializer.declarations[0].name) &&
        ts.isCallExpression(node.expression) &&
        node.expression.arguments.length === 0 &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        (node.expression.expression.name.text === "keys" ||
          node.expression.expression.name.text === "values")
      ) {
        const recv = node.expression.expression.expression;
        // Skip Object.keys()/Object.values() — those are plain objects, not Map/Set
        const isObjectStatic = ts.isIdentifier(recv) && recv.text === "Object";
        if (!isObjectStatic) {
          const loopVar = node.initializer.declarations[0].name.text;
          const bodyStmts = ts.isBlock(node.statement)
            ? node.statement.statements
            : [node.statement];
          if (
            bodyStmts.length === 1 &&
            ts.isIfStatement(bodyStmts[0]) &&
            !bodyStmts[0].elseStatement &&
            isEqualityChainOn(bodyStmts[0].expression, loopVar) &&
            isSimpleFoundAction(bodyStmts[0].thenStatement)
          ) {
            const recvText = recv.getText(sf);
            const method = node.expression.expression.name.text;
            push(
              "map-keys-linear-scan",
              "medium",
              node,
              `Linearly scanning \`${recvText}.${method}()\` for equality (\`${loopVar} === ...\`) turns an O(1) \`has()\` check into an O(N) traversal.`,
              `Use \`${recvText}.has(target)\` directly instead of iterating \`${recvText}.${method}()\`.`,
            );
          }
        }
      }
      ts.forEachChild(node, scanMapKeysLinear);
    };
    scanMapKeysLinear(sf);
  }

  // Rule 118: buffer-from-copy-for-text-decode (nodejs/undici #6421 685ab2a1)
  // Calling `decoder.decode(Buffer.from(bytes))` copies an existing Uint8Array/Buffer/ArrayBuffer
  // before decoding even though `TextDecoder.prototype.decode()` accepts any BufferSource directly.
  if (sourceText.includes(".decode(") && sourceText.includes("Buffer.from(")) {
    const decoderVars = new Set();
    const collectDecoders = (node) => {
      if (!node) return;
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isNewExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === "TextDecoder"
      ) {
        decoderVars.add(node.name.text);
      }
      ts.forEachChild(node, collectDecoders);
    };
    collectDecoders(sf);

    const isClearlyStringOrLiteralArray = (expr) => {
      if (!expr) return true;
      let cur = expr;
      while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur)) cur = cur.expression;
      if (
        ts.isStringLiteral(cur) ||
        ts.isNoSubstitutionTemplateLiteral(cur) ||
        ts.isTemplateExpression(cur) ||
        ts.isArrayLiteralExpression(cur)
      ) {
        return true;
      }
      if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        return true;
      }
      if (
        ts.isCallExpression(cur) &&
        ((ts.isIdentifier(cur.expression) && cur.expression.text === "String") ||
          (ts.isPropertyAccessExpression(cur.expression) &&
            (cur.expression.name.text === "toString" || cur.expression.name.text === "join")))
      ) {
        return true;
      }
      return false;
    };

    const scanDecodeCopy = (node) => {
      if (!node) return;
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "decode" &&
        node.arguments.length >= 1
      ) {
        const recv = node.expression.expression;
        const isTextDecoder =
          (ts.isIdentifier(recv) && (decoderVars.has(recv.text) || /decoder/i.test(recv.text))) ||
          (ts.isNewExpression(recv) &&
            ts.isIdentifier(recv.expression) &&
            recv.expression.text === "TextDecoder");
        const arg0 = node.arguments[0];
        if (
          isTextDecoder &&
          ts.isCallExpression(arg0) &&
          arg0.arguments.length === 1 &&
          ts.isPropertyAccessExpression(arg0.expression) &&
          ts.isIdentifier(arg0.expression.expression) &&
          arg0.expression.expression.text === "Buffer" &&
          arg0.expression.name.text === "from" &&
          !isClearlyStringOrLiteralArray(arg0.arguments[0])
        ) {
          const innerText = arg0.arguments[0].getText(sf);
          push(
            "buffer-from-copy-for-text-decode",
            "medium",
            arg0,
            `Wrapping \`${innerText}\` in \`Buffer.from(${innerText})\` before \`decode()\` allocates and copies the entire byte payload unnecessarily.`,
            `Pass \`${innerText}\` directly to \`${recv.getText(sf)}.decode(${innerText})\` because \`TextDecoder.decode()\` accepts any \`Uint8Array\`, \`Buffer\`, or \`ArrayBuffer\` without copying.`,
          );
        }
      }
      ts.forEachChild(node, scanDecodeCopy);
    };
    scanDecodeCopy(sf);
  }

  // Rule 119: map-reduce-boolean-scan (nodejs/undici #5146 7af90e97)
  // `arr.map(fn).reduce((a, b) => a && b, true)` or `(a, b) => a || b, false` allocates an
  // intermediate boolean array and scans every element without short-circuiting instead of
  // `arr.every(fn)` / `arr.some(fn)`.
  if (sourceText.includes(".map(") && sourceText.includes(".reduce(")) {
    const isBooleanCombineReducer = (fnNode, initNode) => {
      if (!fnNode || !initNode) return null;
      if (!ts.isArrowFunction(fnNode) && !ts.isFunctionExpression(fnNode)) return null;
      if (fnNode.parameters.length < 2) return null;
      const p0 = fnNode.parameters[0].name;
      const p1 = fnNode.parameters[1].name;
      if (!ts.isIdentifier(p0) || !ts.isIdentifier(p1)) return null;
      let expr = fnNode.body;
      if (ts.isBlock(expr)) {
        if (expr.statements.length !== 1 || !ts.isReturnStatement(expr.statements[0])) return null;
        expr = expr.statements[0].expression;
      }
      while (expr && ts.isParenthesizedExpression(expr)) expr = expr.expression;
      if (!expr || !ts.isBinaryExpression(expr)) return null;
      const op = expr.operatorToken.kind;
      const isAnd =
        op === ts.SyntaxKind.AmpersandAmpersandToken && initNode.kind === ts.SyntaxKind.TrueKeyword;
      const isOr = op === ts.SyntaxKind.BarBarToken && initNode.kind === ts.SyntaxKind.FalseKeyword;
      if (!isAnd && !isOr) return null;
      const matchesOrder =
        (ts.isIdentifier(expr.left) &&
          expr.left.text === p0.text &&
          ts.isIdentifier(expr.right) &&
          expr.right.text === p1.text) ||
        (ts.isIdentifier(expr.left) &&
          expr.left.text === p1.text &&
          ts.isIdentifier(expr.right) &&
          expr.right.text === p0.text);
      if (!matchesOrder) return null;
      return isAnd ? "every" : "some";
    };

    const scanMapReduceBool = (node) => {
      if (!node) return;
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "reduce" &&
        node.arguments.length >= 2 &&
        ts.isCallExpression(node.expression.expression) &&
        ts.isPropertyAccessExpression(node.expression.expression.expression) &&
        node.expression.expression.expression.name.text === "map" &&
        node.expression.expression.arguments.length >= 1
      ) {
        const replacement = isBooleanCombineReducer(node.arguments[0], node.arguments[1]);
        if (replacement) {
          push(
            "map-reduce-boolean-scan",
            "medium",
            node,
            `\`.map(...).reduce(...)\` allocates an intermediate boolean array and visits every element without short-circuiting.`,
            `Replace \`.map(fn).reduce(...)\` with \`.${replacement}(fn)\` to avoid the intermediate allocation and short-circuit on the first decisive element.`,
          );
        }
      }
      ts.forEachChild(node, scanMapReduceBool);
    };
    scanMapReduceBool(sf);
  }

  // Rule 120: unremoved-stream-drain-listener (nodejs/undici #5986 b4bb7987)
  // Attaching an inline anonymous `'drain'` listener via `.on('drain', () => ...)` on an
  // externally owned writable stream makes it impossible to detach with `removeListener`/`off`,
  // leaking closures and triggering MaxListenersExceededWarning on reused streams.
  if (
    (sourceText.includes("'drain'") || sourceText.includes('"drain"')) &&
    (sourceText.includes(".on(") || sourceText.includes(".addListener("))
  ) {
    const isFnLike = (n) =>
      ts.isFunctionDeclaration(n) ||
      ts.isFunctionExpression(n) ||
      ts.isArrowFunction(n) ||
      ts.isMethodDeclaration(n);

    const scanDrainListener = (node, externalStreams, hasRemoveAllFor) => {
      if (!node) return;
      let curExternal = externalStreams;
      let curRemoveAll = hasRemoveAllFor;
      if (isFnLike(node) && node.body) {
        curExternal = new Set(externalStreams);
        curRemoveAll = new Set(hasRemoveAllFor);
        for (const p of node.parameters ?? []) {
          if (ts.isIdentifier(p.name)) curExternal.add(p.name.text);
        }
        const collectScope = (c) => {
          if (!c) return;
          if (c !== node && isFnLike(c)) return;
          if (ts.isVariableDeclaration(c) && ts.isIdentifier(c.name) && c.initializer) {
            const init = c.initializer;
            if (
              ts.isNewExpression(init) ||
              (ts.isCallExpression(init) &&
                ts.isPropertyAccessExpression(init.expression) &&
                /^create[A-Z]|Writable|PassThrough|Transform/i.test(init.expression.name.text)) ||
              ts.isElementAccessExpression(init)
            ) {
              curExternal.delete(c.name.text);
            } else if (ts.isCallExpression(init)) {
              const calleeName = ts.isIdentifier(init.expression)
                ? init.expression.text
                : ts.isPropertyAccessExpression(init.expression)
                  ? init.expression.name.text
                  : "";
              if (/factory|getStream|getWritable/i.test(calleeName)) {
                curExternal.add(c.name.text);
              }
            }
          }
          if (
            ts.isCallExpression(c) &&
            ts.isPropertyAccessExpression(c.expression) &&
            c.expression.name.text === "removeAllListeners"
          ) {
            curRemoveAll.add(c.expression.expression.getText(sf));
          }
          ts.forEachChild(c, collectScope);
        };
        collectScope(node.body);
      }

      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === "on" || node.expression.name.text === "addListener") &&
        node.arguments.length >= 2 &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text === "drain" &&
        (ts.isArrowFunction(node.arguments[1]) || ts.isFunctionExpression(node.arguments[1]))
      ) {
        const recv = node.expression.expression;
        if (ts.isIdentifier(recv) && curExternal.has(recv.text) && !curRemoveAll.has(recv.text)) {
          push(
            "unremoved-stream-drain-listener",
            "high",
            node,
            `Inline anonymous \`'drain'\` listener on \`${recv.text}\` cannot be removed with \`removeListener('drain', fn)\`, leaking closures on reused writable streams.`,
            `Bind the listener to a named variable (\`const onDrain = () => ...\`) and call \`${recv.text}.removeListener('drain', onDrain)\` when the request or write lifecycle finishes (or use \`.once('drain', ...)\`).`,
          );
        }
      }

      ts.forEachChild(node, (c) => scanDrainListener(c, curExternal, curRemoveAll));
    };
    scanDrainListener(sf, new Set(), new Set());
  }

  // Rule 121: run-in-async-scope-closure-alloc (nodejs/undici #6348 dafe8ea2)
  // `resource.runInAsyncScope(() => obj.method(a, b))` allocates a fresh closure on every I/O
  // chunk/callback when `AsyncResource.prototype.runInAsyncScope(fn, thisArg, ...args)` accepts
  // the function, `thisArg`, and arguments directly with zero closure allocation.
  if (sourceText.includes(".runInAsyncScope(")) {
    const isSimpleReceiver = (expr) => {
      if (!expr) return false;
      if (expr.kind === ts.SyntaxKind.ThisKeyword || ts.isIdentifier(expr)) return true;
      if (
        ts.isPropertyAccessExpression(expr) &&
        !expr.questionDotToken &&
        (expr.expression.kind === ts.SyntaxKind.ThisKeyword || ts.isIdentifier(expr.expression))
      ) {
        return true;
      }
      return false;
    };

    const scanRunInAsyncScope = (node) => {
      if (!node) return;
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "runInAsyncScope" &&
        node.arguments.length === 1
      ) {
        const cb = node.arguments[0];
        if ((ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters.length === 0) {
          let callExpr = cb.body;
          if (ts.isBlock(callExpr)) {
            if (callExpr.statements.length !== 1) callExpr = null;
            else if (ts.isReturnStatement(callExpr.statements[0])) {
              callExpr = callExpr.statements[0].expression ?? null;
            } else if (ts.isExpressionStatement(callExpr.statements[0])) {
              callExpr = callExpr.statements[0].expression;
            } else {
              callExpr = null;
            }
          }
          if (
            callExpr &&
            ts.isCallExpression(callExpr) &&
            ts.isPropertyAccessExpression(callExpr.expression) &&
            !callExpr.expression.questionDotToken &&
            isSimpleReceiver(callExpr.expression.expression)
          ) {
            const recvText = callExpr.expression.expression.getText(sf);
            const methodText = callExpr.expression.name.text;
            push(
              "run-in-async-scope-closure-alloc",
              "medium",
              node,
              `\`runInAsyncScope(() => ${recvText}.${methodText}(...))\` allocates a new closure on every invocation instead of forwarding \`(fn, thisArg, ...args)\`.`,
              `Pass the method, receiver, and arguments directly: \`runInAsyncScope(${recvText}.${methodText}, ${recvText}, ...args)\`.`,
            );
          }
        }
      }
      ts.forEachChild(node, scanRunInAsyncScope);
    };
    scanRunInAsyncScope(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 122: regexp-exec-boolean-context (fastify/fastify #5750 9d9431dd)
  // Flags `re.exec(str)` used purely as a boolean condition (`if`, `while`,
  // `do`, ternary, `!re.exec(...)`, `Boolean(re.exec(...))`) where the
  // allocated RegExpExecArray match object is immediately discarded.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".exec(")) {
    const regexVars = new Set();
    const reassignedVars = new Set();
    const collectRegexVars = (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        let init = n.initializer;
        while (ts.isParenthesizedExpression(init)) init = init.expression;
        if (
          ts.isRegularExpressionLiteral(init) ||
          (ts.isNewExpression(init) &&
            ts.isIdentifier(init.expression) &&
            init.expression.text === "RegExp") ||
          (ts.isCallExpression(init) &&
            ts.isIdentifier(init.expression) &&
            init.expression.text === "RegExp")
        ) {
          regexVars.add(n.name.text);
        }
      } else if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(n.left)
      ) {
        reassignedVars.add(n.left.text);
      }
      ts.forEachChild(n, collectRegexVars);
    };
    collectRegexVars(sf);

    const isProvablyRegex = (expr) => {
      let cur = expr;
      while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
      if (ts.isRegularExpressionLiteral(cur)) return true;
      if (ts.isIdentifier(cur) && regexVars.has(cur.text) && !reassignedVars.has(cur.text)) {
        return true;
      }
      return false;
    };

    const isBooleanOnlyPosition = (callNode) => {
      let cur = callNode;
      while (cur.parent && ts.isParenthesizedExpression(cur.parent)) {
        cur = cur.parent;
      }
      const p = cur.parent;
      if (!p) return false;
      if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) {
        return true;
      }
      if (ts.isIfStatement(p) && p.expression === cur) return true;
      if (ts.isWhileStatement(p) && p.expression === cur) return true;
      if (ts.isDoStatement(p) && p.expression === cur) return true;
      if (ts.isConditionalExpression(p) && p.condition === cur) return true;
      if (
        ts.isCallExpression(p) &&
        ts.isIdentifier(p.expression) &&
        p.expression.text === "Boolean" &&
        p.arguments.length === 1 &&
        p.arguments[0] === cur
      ) {
        return true;
      }
      return false;
    };

    const scanRegexExecBool = (n) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === "exec" &&
        n.arguments.length === 1 &&
        isProvablyRegex(n.expression.expression) &&
        isBooleanOnlyPosition(n)
      ) {
        push(
          "regexp-exec-boolean-context",
          "medium",
          n,
          `\`${n.expression.expression.getText(sf)}.exec(...)\` allocates a RegExpExecArray match object only to discard it in a boolean context.`,
          `Use \`${n.expression.expression.getText(sf)}.test(...)\` instead to avoid match-array allocation.`,
        );
      }
      ts.forEachChild(n, scanRegexExecBool);
    };
    scanRegexExecBool(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 123: stream-set-encoding-with-byte-length (fastify/fastify #7049 e6860c59)
  // Flags calling `<stream>.setEncoding('utf8' | 'utf-8')` and then calling
  // `Buffer.byteLength(<chunk>)` inside that same stream's `'data'` listener or
  // `for await (const <chunk> of <stream>)` loop. Decoding per chunk allocates a
  // StringDecoder, decodes every chunk, re-scans strings in Buffer.byteLength,
  // and miscounts invalid UTF-8 bytes (U+FFFD).
  // -------------------------------------------------------------------------
  if (sourceText.includes("setEncoding(") && sourceText.includes("byteLength(")) {
    const isFnLike = (n) =>
      ts.isFunctionDeclaration(n) ||
      ts.isFunctionExpression(n) ||
      ts.isArrowFunction(n) ||
      ts.isMethodDeclaration(n);

    const bodyCallsByteLengthOn = (node, paramName) => {
      let found = false;
      const walk = (cur) => {
        if (found) return;
        if (
          ts.isCallExpression(cur) &&
          ts.isPropertyAccessExpression(cur.expression) &&
          ts.isIdentifier(cur.expression.expression) &&
          cur.expression.expression.text === "Buffer" &&
          cur.expression.name.text === "byteLength" &&
          cur.arguments.length >= 1 &&
          (!paramName || (ts.isIdentifier(cur.arguments[0]) && cur.arguments[0].text === paramName))
        ) {
          found = true;
          return;
        }
        ts.forEachChild(cur, walk);
      };
      walk(node);
      return found;
    };

    const scanSetEncodingByteLength = (n) => {
      if (isFnLike(n) && n.body) {
        // Map streamText -> setEncoding CallExpression
        const encodedStreams = new Map();
        const flagged = new Set();

        const collectEncodings = (cur) => {
          if (cur !== n && isFnLike(cur)) return;
          if (
            ts.isCallExpression(cur) &&
            ts.isPropertyAccessExpression(cur.expression) &&
            cur.expression.name.text === "setEncoding" &&
            cur.arguments.length >= 1 &&
            ts.isStringLiteral(cur.arguments[0]) &&
            /^utf-?8$/i.test(cur.arguments[0].text)
          ) {
            encodedStreams.set(cur.expression.expression.getText(sf), cur);
          }
          ts.forEachChild(cur, collectEncodings);
        };
        collectEncodings(n.body);

        if (encodedStreams.size > 0) {
          const checkConsumers = (cur) => {
            if (cur !== n && isFnLike(cur)) return;
            // Case A: stream.on('data', (chunk) => { ... Buffer.byteLength(chunk) ... })
            if (
              ts.isCallExpression(cur) &&
              ts.isPropertyAccessExpression(cur.expression) &&
              (cur.expression.name.text === "on" || cur.expression.name.text === "addListener") &&
              cur.arguments.length >= 2 &&
              ts.isStringLiteral(cur.arguments[0]) &&
              cur.arguments[0].text === "data"
            ) {
              const streamText = cur.expression.expression.getText(sf);
              const setEncNode = encodedStreams.get(streamText);
              const handler = cur.arguments[1];
              if (
                setEncNode &&
                !flagged.has(streamText) &&
                (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) &&
                handler.body
              ) {
                const paramName =
                  handler.parameters.length >= 1 && ts.isIdentifier(handler.parameters[0].name)
                    ? handler.parameters[0].name.text
                    : null;
                if (bodyCallsByteLengthOn(handler.body, paramName)) {
                  flagged.add(streamText);
                  push(
                    "stream-set-encoding-with-byte-length",
                    "high",
                    setEncNode,
                    `\`${streamText}.setEncoding('utf8')\` decodes every stream chunk into a string and then re-scans it with \`Buffer.byteLength(...)\`, adding per-chunk UTF-8 decode/encode overhead and miscounting invalid bytes.`,
                    `Read raw Buffer chunks, count bytes via \`chunk.length\`, and decode once at stream end (\`Buffer.concat(chunks).toString('utf8')\`, or \`chunks[0].toString('utf8')\` for single-chunk payloads).`,
                  );
                }
              }
            }
            // Case B: for await (const chunk of stream) { ... Buffer.byteLength(chunk) ... }
            if (ts.isForOfStatement(cur) && cur.awaitModifier) {
              const streamText = cur.expression.getText(sf);
              const setEncNode = encodedStreams.get(streamText);
              if (setEncNode && !flagged.has(streamText)) {
                let paramName = null;
                if (
                  ts.isVariableDeclarationList(cur.initializer) &&
                  cur.initializer.declarations.length === 1 &&
                  ts.isIdentifier(cur.initializer.declarations[0].name)
                ) {
                  paramName = cur.initializer.declarations[0].name.text;
                }
                if (bodyCallsByteLengthOn(cur.statement, paramName)) {
                  flagged.add(streamText);
                  push(
                    "stream-set-encoding-with-byte-length",
                    "high",
                    setEncNode,
                    `\`${streamText}.setEncoding('utf8')\` decodes every stream chunk into a string and then re-scans it with \`Buffer.byteLength(...)\`, adding per-chunk UTF-8 decode/encode overhead and miscounting invalid bytes.`,
                    `Read raw Buffer chunks, count bytes via \`chunk.length\`, and decode once at stream end (\`Buffer.concat(chunks).toString('utf8')\`, or \`chunks[0].toString('utf8')\` for single-chunk payloads).`,
                  );
                }
              }
            }
            ts.forEachChild(cur, checkConsumers);
          };
          checkConsumers(n.body);
        }
      }
      ts.forEachChild(n, scanSetEncodingByteLength);
    };
    scanSetEncodingByteLength(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 124: promise-race-once-listener-leak (fastify/fastify #5522 6514dc75)
  // Flags `Promise.race([...])` racing 2+ Promises that attach `.once(event, ...)`
  // on the same EventEmitter when the losing branch's listener is never removed
  // with `.removeListener(...)` or `.off(...)`.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Promise.race(") && sourceText.includes(".once(")) {
    const isFnLike = (n) =>
      ts.isFunctionDeclaration(n) ||
      ts.isFunctionExpression(n) ||
      ts.isArrowFunction(n) ||
      ts.isMethodDeclaration(n);

    const scanPromiseRaceOnce = (fnNode) => {
      if (isFnLike(fnNode) && fnNode.body) {
        // Map local promise variable names -> initializer node inside this function
        const promiseInits = new Map();
        const raceCalls = [];
        const removedByEmitter = new Map(); // emitterText -> Set<eventName>

        const collect = (cur) => {
          if (
            ts.isVariableDeclaration(cur) &&
            ts.isIdentifier(cur.name) &&
            cur.initializer &&
            ts.isNewExpression(cur.initializer) &&
            ts.isIdentifier(cur.initializer.expression) &&
            cur.initializer.expression.text === "Promise"
          ) {
            promiseInits.set(cur.name.text, cur.initializer);
          }
          if (
            ts.isCallExpression(cur) &&
            ts.isPropertyAccessExpression(cur.expression) &&
            ts.isIdentifier(cur.expression.expression) &&
            cur.expression.expression.text === "Promise" &&
            cur.expression.name.text === "race" &&
            cur.arguments.length >= 1 &&
            ts.isArrayLiteralExpression(cur.arguments[0])
          ) {
            raceCalls.push(cur);
          }
          if (
            ts.isCallExpression(cur) &&
            ts.isPropertyAccessExpression(cur.expression) &&
            (cur.expression.name.text === "removeListener" ||
              cur.expression.name.text === "off" ||
              cur.expression.name.text === "removeAllListeners") &&
            cur.arguments.length >= 1
          ) {
            const emitterText = cur.expression.expression.getText(sf);
            let set = removedByEmitter.get(emitterText);
            if (!set) {
              set = new Set();
              removedByEmitter.set(emitterText, set);
            }
            if (ts.isStringLiteral(cur.arguments[0])) {
              set.add(cur.arguments[0].text);
            } else {
              set.add("*");
            }
          }
          ts.forEachChild(cur, collect);
        };
        collect(fnNode.body);

        for (const raceCall of raceCalls) {
          const elements = raceCall.arguments[0].elements;
          // Track emitterText -> Set<eventName> attached via .once() inside raced promises
          const onceByEmitter = new Map();
          for (const el of elements) {
            const targetExpr = ts.isIdentifier(el) ? promiseInits.get(el.text) : el;
            if (!targetExpr) continue;
            const findOnce = (node) => {
              if (
                ts.isCallExpression(node) &&
                ts.isPropertyAccessExpression(node.expression) &&
                node.expression.name.text === "once" &&
                node.arguments.length >= 2 &&
                ts.isStringLiteral(node.arguments[0])
              ) {
                const emitterText = node.expression.expression.getText(sf);
                let set = onceByEmitter.get(emitterText);
                if (!set) {
                  set = new Set();
                  onceByEmitter.set(emitterText, set);
                }
                set.add(node.arguments[0].text);
              }
              ts.forEachChild(node, findOnce);
            };
            findOnce(targetExpr);
          }

          for (const [emitterText, events] of onceByEmitter.entries()) {
            if (events.size < 2) continue;
            const removed = removedByEmitter.get(emitterText);
            if (removed?.has("*")) continue;
            const missing = [...events].filter((ev) => !removed?.has(ev));
            if (missing.length > 0) {
              push(
                "promise-race-once-listener-leak",
                "high",
                raceCall,
                `\`Promise.race\` races multiple \`.once()\` listeners on \`${emitterText}\` (${[...events].join(", ")}), but ${missing.map((e) => `'${e}'`).join(", ")} is never removed when the other branch settles.`,
                `Store each listener reference and call \`${emitterText}.removeListener(...)\` for every raced event in a shared cleanup helper when either promise settles.`,
              );
            }
          }
        }
      }
      ts.forEachChild(fnNode, scanPromiseRaceOnce);
    };
    scanPromiseRaceOnce(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 125: object-tostring-call-without-typeof-guard (fastify/fastify #6693 aab339f7)
  // Flags `Object.prototype.toString.call(x) === '[object <ObjTag>]'` (or cached
  // `toString.call(x)`) for non-primitive object tags without a preceding
  // `typeof x === 'object'` guard in the same logical chain or enclosing `if`.
  // -------------------------------------------------------------------------
  if (sourceText.includes("toString.call(")) {
    const PRIMITIVE_TOSTRING_TAGS = new Set([
      "[object Object]",
      "[object String]",
      "[object Number]",
      "[object Boolean]",
      "[object Symbol]",
      "[object BigInt]",
      "[object Undefined]",
      "[object Null]",
      "[object Function]",
      "[object AsyncFunction]",
      "[object GeneratorFunction]",
      "[object AsyncGeneratorFunction]",
    ]);

    const isObjectToStringCall = (node) => {
      if (!ts.isCallExpression(node) || node.arguments.length !== 1) return false;
      if (!ts.isPropertyAccessExpression(node.expression)) return false;
      if (node.expression.name.text !== "call") return false;
      const recv = node.expression.expression;
      // `toString.call(x)` or `Object.prototype.toString.call(x)`
      if (ts.isIdentifier(recv) && recv.text === "toString") return true;
      if (
        ts.isPropertyAccessExpression(recv) &&
        recv.name.text === "toString" &&
        ts.isPropertyAccessExpression(recv.expression) &&
        recv.expression.name.text === "prototype" &&
        ts.isIdentifier(recv.expression.expression) &&
        recv.expression.expression.text === "Object"
      ) {
        return true;
      }
      return false;
    };

    const hasTypeofObjectGuard = (expr, targetText) => {
      let found = false;
      const visit = (n) => {
        if (found) return;
        if (
          ts.isBinaryExpression(n) &&
          (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
            n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
            n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
        ) {
          const checkPair = (a, b) =>
            ts.isTypeOfExpression(a) &&
            a.expression.getText(sf) === targetText &&
            ts.isStringLiteral(b) &&
            b.text === "object";
          if (checkPair(n.left, n.right) || checkPair(n.right, n.left)) {
            found = true;
            return;
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(expr);
      return found;
    };

    const isGuardedByEnclosingScope = (binNode, targetText) => {
      // Check left-hand siblings in `&&` chain and enclosing `if (...)` conditions / prior early-return guards
      let cur = binNode;
      while (cur.parent) {
        const p = cur.parent;
        if (
          ts.isBinaryExpression(p) &&
          p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
          p.right === cur &&
          hasTypeofObjectGuard(p.left, targetText)
        ) {
          return true;
        }
        if (ts.isIfStatement(p) && p.thenStatement && p.expression !== cur) {
          if (hasTypeofObjectGuard(p.expression, targetText)) return true;
        }
        if (ts.isBlock(p)) {
          // Check prior statements in the same block for `if (typeof x !== 'object' ...) return`
          for (const stmt of p.statements) {
            if (stmt.pos >= binNode.pos) break;
            if (ts.isIfStatement(stmt) && hasTypeofObjectGuard(stmt.expression, targetText)) {
              return true;
            }
          }
        }
        if (
          ts.isFunctionDeclaration(p) ||
          ts.isFunctionExpression(p) ||
          ts.isArrowFunction(p) ||
          ts.isMethodDeclaration(p)
        ) {
          break;
        }
        cur = p;
      }
      return false;
    };

    const scanToStringCall = (n) => {
      if (
        ts.isBinaryExpression(n) &&
        (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)
      ) {
        let callNode = null;
        let tagLit = null;
        if (isObjectToStringCall(n.left) && ts.isStringLiteral(n.right)) {
          callNode = n.left;
          tagLit = n.right.text;
        } else if (isObjectToStringCall(n.right) && ts.isStringLiteral(n.left)) {
          callNode = n.right;
          tagLit = n.left.text;
        }
        if (
          callNode &&
          tagLit &&
          tagLit.startsWith("[object ") &&
          tagLit.endsWith("]") &&
          !PRIMITIVE_TOSTRING_TAGS.has(tagLit)
        ) {
          const arg = callNode.arguments[0];
          const targetText = arg.getText(sf);
          // Skip standalone 1-expression arrow predicates like `(v) => toString.call(v) === '[object ArrayBuffer]'`
          const isExpressionArrowBody =
            n.parent && ts.isArrowFunction(n.parent) && n.parent.body === n;
          if (!isExpressionArrowBody && !isGuardedByEnclosingScope(n, targetText)) {
            push(
              "object-tostring-call-without-typeof-guard",
              "medium",
              n,
              `\`${callNode.getText(sf)} === '${tagLit}'\` invokes megamorphic \`Object.prototype.toString.call\` without a \`typeof ${targetText} === 'object'\` guard.`,
              `Short-circuit primitives first with \`${targetText} != null && typeof ${targetText} === 'object' && ${callNode.getText(sf)} === '${tagLit}'\`.`,
            );
          }
        }
      }
      ts.forEachChild(n, scanToStringCall);
    };
    scanToStringCall(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 126: async-resource-without-emit-destroy (fastify/fastify #5228 458bb927)
  // Flags `const resource = new AsyncResource(...)` inside a function/method
  // when `resource` does not escape (not returned, stored, or passed out) and
  // either `resource.emitDestroy()` is never called OR an early `return` can
  // exit the function after construction without calling `emitDestroy()`.
  // -------------------------------------------------------------------------
  if (sourceText.includes("AsyncResource(")) {
    const isFnLike = (n) =>
      ts.isFunctionDeclaration(n) ||
      ts.isFunctionExpression(n) ||
      ts.isArrowFunction(n) ||
      ts.isMethodDeclaration(n);

    const scanAsyncResource = (fnNode) => {
      if (isFnLike(fnNode) && fnNode.body && ts.isBlock(fnNode.body)) {
        const resDecls = [];
        const findDecls = (cur) => {
          if (cur !== fnNode && isFnLike(cur)) return;
          if (
            ts.isVariableDeclaration(cur) &&
            ts.isIdentifier(cur.name) &&
            cur.initializer &&
            ts.isNewExpression(cur.initializer) &&
            ((ts.isIdentifier(cur.initializer.expression) &&
              cur.initializer.expression.text === "AsyncResource") ||
              (ts.isPropertyAccessExpression(cur.initializer.expression) &&
                cur.initializer.expression.name.text === "AsyncResource"))
          ) {
            resDecls.push({ name: cur.name.text, node: cur, pos: cur.pos });
          }
          ts.forEachChild(cur, findDecls);
        };
        findDecls(fnNode.body);

        for (const decl of resDecls) {
          let hasEmitDestroy = false;
          let escapes = false;
          let usesBind = false;
          const inspect = (cur) => {
            if (ts.isIdentifier(cur) && cur.text === decl.name && cur !== decl.node.name) {
              const p = cur.parent;
              if (ts.isPropertyAccessExpression(p) && p.expression === cur) {
                const prop = p.name.text;
                if (prop === "emitDestroy") hasEmitDestroy = true;
                else if (prop === "bind") usesBind = true;
              } else if (
                ts.isReturnStatement(p) ||
                ts.isPropertyAssignment(p) ||
                ts.isShorthandPropertyAssignment(p) ||
                ts.isArrayLiteralExpression(p) ||
                (ts.isBinaryExpression(p) &&
                  p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
                  p.right === cur) ||
                (ts.isCallExpression(p) && p.arguments.includes(cur))
              ) {
                escapes = true;
              }
            }
            ts.forEachChild(cur, inspect);
          };
          inspect(fnNode.body);

          if (!escapes && !usesBind && !hasEmitDestroy) {
            push(
              "async-resource-without-emit-destroy",
              "high",
              decl.node,
              `Local \`AsyncResource\` \`${decl.name}\` never calls \`.emitDestroy()\`, leaking its async_hooks tracking entry until GC.`,
              `Call \`${decl.name}.emitDestroy()\` once the async operation completes (or use \`AsyncResource.bind()\`), and defer constructing \`new AsyncResource(...)\` until after early-return guards.`,
            );
          }
        }
      }
      ts.forEachChild(fnNode, scanAsyncResource);
    };
    scanAsyncResource(sf);
  }

  // Rule 127: array-entries-destructure-in-for-of (drizzle-orm utils.ts, relations.ts, sql.ts, dialect.ts)
  // `for (const [i, item] of arr.entries())` allocates an ArrayIterator + a 2-element `[i, item]`
  // tuple per iteration on hot row-mapping and query-building paths. Use an indexed `for` loop.
  if (sourceText.includes(".entries()")) {
    const NON_ARRAY_RECV_RE =
      /(?:^|_)(?:map|set|cache|headers|params|form|dict|store|registry|lookup|entries|buckets|counts|byId|byKey|byName)(?:$|_)/i;
    const INDEX_VAR_RE = /^(?:i|j|k|idx|index|[a-z][a-zA-Z0-9]*Index)$/;
    const NON_ARRAY_TYPES = new Set([
      "Map",
      "ReadonlyMap",
      "Set",
      "ReadonlySet",
      "Headers",
      "URLSearchParams",
      "FormData",
    ]);
    const ARRAY_RETURNING_METHODS = new Set([
      "filter",
      "map",
      "slice",
      "split",
      "concat",
      "flat",
      "flatMap",
    ]);

    const isProvablyArrayExpr = (expr, knownArrays, knownNonArrays) => {
      if (!expr) return false;
      if (ts.isArrayLiteralExpression(expr)) return true;
      if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
        const m = expr.expression.name.text;
        if (ARRAY_RETURNING_METHODS.has(m)) return true;
        if (
          ts.isIdentifier(expr.expression.expression) &&
          expr.expression.expression.text === "Object" &&
          (m === "keys" || m === "values")
        ) {
          return true;
        }
        if (
          ts.isIdentifier(expr.expression.expression) &&
          expr.expression.expression.text === "Array" &&
          m === "from"
        ) {
          return true;
        }
      }
      if (ts.isIdentifier(expr)) {
        if (knownNonArrays.has(expr.text)) return false;
        if (knownArrays.has(expr.text)) return true;
      }
      return false;
    };

    const classifyTypeNode = (t) => {
      if (!t) return "unknown";
      if (ts.isArrayTypeNode(t) || ts.isTupleTypeNode(t)) return "array";
      if (ts.isTypeOperatorNode(t) && t.operator === ts.SyntaxKind.ReadonlyKeyword) {
        return classifyTypeNode(t.type);
      }
      if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName)) {
        const name = t.typeName.text;
        if (name === "Array" || name === "ReadonlyArray") return "array";
        if (NON_ARRAY_TYPES.has(name)) return "non-array";
      }
      return "unknown";
    };

    const classifyInitExpr = (init) => {
      if (!init) return "unknown";
      if (ts.isArrayLiteralExpression(init)) return "array";
      if (ts.isNewExpression(init) && ts.isIdentifier(init.expression)) {
        if (NON_ARRAY_TYPES.has(init.expression.text)) return "non-array";
        if (init.expression.text === "Array") return "array";
      }
      if (ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression)) {
        const m = init.expression.name.text;
        if (ARRAY_RETURNING_METHODS.has(m)) return "array";
        if (
          ts.isIdentifier(init.expression.expression) &&
          init.expression.expression.text === "Object" &&
          (m === "keys" || m === "values" || m === "entries")
        ) {
          return "array";
        }
      }
      return "unknown";
    };

    const scanArrayEntriesForOf = (node, knownArrays, knownNonArrays) => {
      if (!node) return;
      let nextArrays = knownArrays;
      let nextNonArrays = knownNonArrays;

      if (ts.isFunctionLike(node) && Array.isArray(node.parameters) && node.parameters.length > 0) {
        nextArrays = new Set(knownArrays);
        nextNonArrays = new Set(knownNonArrays);
        for (const p of node.parameters) {
          if (ts.isIdentifier(p.name)) {
            const k = classifyTypeNode(p.type);
            if (k === "array") {
              nextArrays.add(p.name.text);
              nextNonArrays.delete(p.name.text);
            } else if (k === "non-array") {
              nextNonArrays.add(p.name.text);
              nextArrays.delete(p.name.text);
            }
          }
        }
      }

      if (ts.isBlock(node)) {
        nextArrays = new Set(nextArrays);
        nextNonArrays = new Set(nextNonArrays);
        for (const stmt of node.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const d of stmt.declarationList.declarations) {
              if (ts.isIdentifier(d.name)) {
                const tk = classifyTypeNode(d.type);
                const ik = tk === "unknown" ? classifyInitExpr(d.initializer) : tk;
                if (ik === "array") {
                  nextArrays.add(d.name.text);
                  nextNonArrays.delete(d.name.text);
                } else if (ik === "non-array") {
                  nextNonArrays.add(d.name.text);
                  nextArrays.delete(d.name.text);
                }
              }
            }
          }
        }
      }

      if (
        ts.isIfStatement(node) &&
        ts.isCallExpression(node.expression) &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        ts.isIdentifier(node.expression.expression.expression) &&
        node.expression.expression.expression.text === "Array" &&
        node.expression.expression.name.text === "isArray" &&
        node.expression.arguments.length === 1 &&
        ts.isIdentifier(node.expression.arguments[0])
      ) {
        const guarded = new Set(nextArrays);
        guarded.add(node.expression.arguments[0].text);
        scanArrayEntriesForOf(node.thenStatement, guarded, nextNonArrays);
        if (node.elseStatement) {
          scanArrayEntriesForOf(node.elseStatement, nextArrays, nextNonArrays);
        }
        return;
      }

      if (
        ts.isForOfStatement(node) &&
        ts.isVariableDeclarationList(node.initializer) &&
        node.initializer.declarations.length === 1 &&
        ts.isArrayBindingPattern(node.initializer.declarations[0].name) &&
        node.initializer.declarations[0].name.elements.length === 2 &&
        ts.isCallExpression(node.expression) &&
        node.expression.arguments.length === 0 &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === "entries"
      ) {
        const idxEl = node.initializer.declarations[0].name.elements[0];
        const recv = node.expression.expression.expression;
        if (ts.isBindingElement(idxEl) && ts.isIdentifier(idxEl.name)) {
          const idxName = idxEl.name.text;
          const recvText = recv.getText(sf);
          const isExplicitArray = isProvablyArrayExpr(recv, nextArrays, nextNonArrays);
          const isKnownNonArray = ts.isIdentifier(recv) && nextNonArrays.has(recv.text);
          const isIndexNamedArray =
            !isKnownNonArray && INDEX_VAR_RE.test(idxName) && !NON_ARRAY_RECV_RE.test(recvText);
          if (isExplicitArray || isIndexNamedArray) {
            push(
              "array-entries-destructure-in-for-of",
              "medium",
              node,
              `\`for (const [${idxName}, ...] of ${recvText}.entries())\` allocates an iterator and a 2-element tuple per element.`,
              `Use an indexed \`for (let ${idxName} = 0; ${idxName} < ${recvText}.length; ${idxName}++)\` loop to avoid per-iteration iterator and tuple allocations.`,
            );
          }
        }
      }

      ts.forEachChild(node, (c) => scanArrayEntriesForOf(c, nextArrays, nextNonArrays));
    };
    scanArrayEntriesForOf(sf, new Set(), new Set());
  }

  // Rule 128: object-keys-length-before-entries (drizzle-orm utils.ts mapResultRow)
  // `if (Object.keys(obj).length > 0) { for (const [k, v] of Object.entries(obj)) ... }` allocates
  // a throwaway keys array just to guard a loop that already no-ops on empty objects.
  if (sourceText.includes("Object.keys(") && sourceText.includes("Object.entries(")) {
    const extractKeysLengthTarget = (expr) => {
      if (!expr) return null;
      if (ts.isParenthesizedExpression(expr)) return extractKeysLengthTarget(expr.expression);
      if (ts.isBinaryExpression(expr)) {
        if (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
          return extractKeysLengthTarget(expr.left) || extractKeysLengthTarget(expr.right);
        }
        const op = expr.operatorToken.kind;
        const isPositiveCheck =
          (op === ts.SyntaxKind.GreaterThanToken &&
            ts.isNumericLiteral(expr.right) &&
            expr.right.text === "0") ||
          (op === ts.SyntaxKind.ExclamationEqualsEqualsToken &&
            ts.isNumericLiteral(expr.right) &&
            expr.right.text === "0") ||
          (op === ts.SyntaxKind.GreaterThanEqualsToken &&
            ts.isNumericLiteral(expr.right) &&
            expr.right.text === "1");
        if (
          isPositiveCheck &&
          ts.isPropertyAccessExpression(expr.left) &&
          expr.left.name.text === "length" &&
          ts.isCallExpression(expr.left.expression) &&
          ts.isPropertyAccessExpression(expr.left.expression.expression) &&
          ts.isIdentifier(expr.left.expression.expression.expression) &&
          expr.left.expression.expression.expression.text === "Object" &&
          expr.left.expression.expression.name.text === "keys" &&
          expr.left.expression.arguments.length === 1
        ) {
          return expr.left.expression.arguments[0].getText(sf);
        }
      }
      return null;
    };

    const getFirstStatement = (stmt) => {
      if (!stmt) return null;
      if (ts.isBlock(stmt)) return stmt.statements.length === 1 ? stmt.statements[0] : null;
      return stmt;
    };

    const scanKeysBeforeEntries = (node) => {
      if (!node) return;
      if (ts.isIfStatement(node) && !node.elseStatement) {
        const targetText = extractKeysLengthTarget(node.expression);
        const firstStmt = getFirstStatement(node.thenStatement);
        if (
          targetText &&
          firstStmt &&
          ts.isForOfStatement(firstStmt) &&
          ts.isCallExpression(firstStmt.expression) &&
          ts.isPropertyAccessExpression(firstStmt.expression.expression) &&
          ts.isIdentifier(firstStmt.expression.expression.expression) &&
          firstStmt.expression.expression.expression.text === "Object" &&
          (firstStmt.expression.expression.name.text === "entries" ||
            firstStmt.expression.expression.name.text === "values" ||
            firstStmt.expression.expression.name.text === "keys") &&
          firstStmt.expression.arguments.length === 1 &&
          firstStmt.expression.arguments[0].getText(sf) === targetText
        ) {
          push(
            "object-keys-length-before-entries",
            "medium",
            node,
            `\`if (Object.keys(${targetText}).length > 0)\` allocates a redundant keys array immediately before iterating \`Object.${firstStmt.expression.expression.name.text}(${targetText})\`.`,
            `Iterate \`for (const key in ${targetText})\` directly (or remove the redundant \`Object.keys(...).length > 0\` guard) so empty objects perform zero allocations.`,
          );
        }
      }
      ts.forEachChild(node, scanKeysBeforeEntries);
    };
    scanKeysBeforeEntries(sf);
  }

  // Rule 129: filter-map-object-from-entries (drizzle-orm utils.ts mapUpdateSet)
  // `Object.fromEntries(Object.entries(obj).filter(...).map(...))` allocates 3+ intermediate
  // arrays and per-entry tuples inside a function just to build one plain object.
  if (sourceText.includes("Object.fromEntries(") && sourceText.includes("Object.entries(")) {
    const isObjectEntriesFilterMapChain = (expr) => {
      if (!expr || !ts.isCallExpression(expr)) return false;
      let hasFilter = false;
      let hasMap = false;
      let cur = expr;
      while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
        const method = cur.expression.name.text;
        if (method === "filter") hasFilter = true;
        else if (method === "map") hasMap = true;
        else if (
          method === "entries" &&
          ts.isIdentifier(cur.expression.expression) &&
          cur.expression.expression.text === "Object" &&
          cur.arguments.length === 1
        ) {
          return hasFilter && hasMap;
        } else {
          return false;
        }
        cur = cur.expression.expression;
      }
      return false;
    };

    const scanFromEntriesChain = (node, inFunction) => {
      if (!node) return;
      const nextInFn = inFunction || ts.isFunctionLike(node);
      if (nextInFn && ts.isBlock(node)) {
        const chainVars = new Set();
        for (const stmt of node.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const d of stmt.declarationList.declarations) {
              if (ts.isIdentifier(d.name) && isObjectEntriesFilterMapChain(d.initializer)) {
                chainVars.add(d.name.text);
              }
            }
          }
        }
        const checkCall = (n) => {
          if (!n) return;
          if (
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            ts.isIdentifier(n.expression.expression) &&
            n.expression.expression.text === "Object" &&
            n.expression.name.text === "fromEntries" &&
            n.arguments.length === 1
          ) {
            const arg = n.arguments[0];
            if (
              isObjectEntriesFilterMapChain(arg) ||
              (ts.isIdentifier(arg) && chainVars.has(arg.text))
            ) {
              push(
                "filter-map-object-from-entries",
                "medium",
                n,
                `\`Object.fromEntries(Object.entries(...).filter(...).map(...))\` allocates 3 intermediate arrays and per-entry tuples to construct one object.`,
                `Build the target object directly in a single \`for (const key in obj)\` loop with zero intermediate arrays.`,
              );
            }
          }
          if (n !== node && ts.isBlock(n)) return;
          ts.forEachChild(n, checkCall);
        };
        checkCall(node);
      }
      ts.forEachChild(node, (c) => scanFromEntriesChain(c, nextInFn));
    };
    scanFromEntriesChain(sf, false);
  }

  // Rule 130: eager-call-before-nullish-coalesce (drizzle-orm pg/mysql/sqlite/gel/singlestore dialect.ts buildUpdateSet)
  // `const fallback = compute(); const value = primary ?? fallback;` invokes `compute()`
  // unconditionally even when `primary` is already defined, wasting work and triggering side effects.
  if (sourceText.includes("??")) {
    const TRIVIAL_COERCIONS = new Set(["Number", "Boolean", "String", "BigInt", "Symbol"]);
    const EXPENSIVE_FALLBACK_METHODS = new Set([
      "filter",
      "map",
      "reduce",
      "flatMap",
      "sort",
      "slice",
      "split",
      "parse",
      "stringify",
      "keys",
      "entries",
      "values",
      "from",
    ]);
    const LOOP_HOFS = new Set(["map", "flatMap", "filter", "forEach", "reduce"]);

    const getCalleeName = (callExpr) => {
      if (ts.isIdentifier(callExpr.expression)) return callExpr.expression.text;
      if (ts.isPropertyAccessExpression(callExpr.expression)) return callExpr.expression.name.text;
      return null;
    };

    const isReactHookCall = (callExpr) => {
      const name = getCalleeName(callExpr);
      return Boolean(name && /^use[A-Z]/.test(name));
    };

    const isNonTrivialFallbackCall = (callExpr, inLoop) => {
      if (isReactHookCall(callExpr)) return false;
      const name = getCalleeName(callExpr);
      if (name && TRIVIAL_COERCIONS.has(name)) return false;
      if (inLoop) return true;
      if (callExpr.questionDotToken) return true;
      if (
        ts.isPropertyAccessExpression(callExpr.expression) &&
        callExpr.expression.questionDotToken
      ) {
        return true;
      }
      if (name === "structuredClone") return true;
      if (ts.isPropertyAccessExpression(callExpr.expression)) {
        return EXPENSIVE_FALLBACK_METHODS.has(callExpr.expression.name.text);
      }
      return false;
    };

    const countIdentifierRefs = (node, name) => {
      let count = 0;
      const walk = (n) => {
        if (!n) return;
        if (ts.isIdentifier(n) && n.text === name) {
          const p = n.parent;
          if (!(
            (ts.isPropertyAccessExpression(p) && p.name === n) ||
            (ts.isPropertyAssignment(p) && p.name === n)
          )) {
            count++;
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(node);
      return count;
    };

    const isUsedOnlyOnNullishRhs = (stmt, varName) => {
      const totalRefs = countIdentifierRefs(stmt, varName);
      if (totalRefs === 0) return false;
      let rhsRefs = 0;
      const walk = (n) => {
        if (!n) return;
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        ) {
          const leftRefs = countIdentifierRefs(n.left, varName);
          const rightRefs = countIdentifierRefs(n.right, varName);
          if (leftRefs === 0 && rightRefs > 0) {
            rhsRefs += rightRefs;
            return;
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(stmt);
      return rhsRefs === totalRefs;
    };

    const isInsideLoopHofCallback = (node) => {
      if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false;
      const p = node.parent;
      return Boolean(
        p &&
        ts.isCallExpression(p) &&
        ts.isPropertyAccessExpression(p.expression) &&
        LOOP_HOFS.has(p.expression.name.text),
      );
    };

    const scanEagerFallback = (node, inLoop) => {
      if (!node) return;
      const nextInLoop =
        inLoop ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node) ||
        isInsideLoopHofCallback(node);
      if (ts.isBlock(node) && node.statements.length >= 2) {
        const stmts = node.statements;
        for (let i = 0; i < stmts.length - 1; i++) {
          const s1 = stmts[i];
          if (
            !ts.isVariableStatement(s1) ||
            s1.declarationList.declarations.length !== 1 ||
            !(s1.declarationList.flags & ts.NodeFlags.Const)
          ) {
            continue;
          }
          const decl = s1.declarationList.declarations[0];
          if (
            !ts.isIdentifier(decl.name) ||
            !decl.initializer ||
            !ts.isCallExpression(decl.initializer)
          ) {
            continue;
          }
          if (!isNonTrivialFallbackCall(decl.initializer, nextInLoop)) continue;
          const varName = decl.name.text;
          const s2 = stmts[i + 1];
          if (!isUsedOnlyOnNullishRhs(s2, varName)) continue;
          let usedLater = false;
          for (let j = i + 2; j < stmts.length; j++) {
            if (countIdentifierRefs(stmts[j], varName) > 0) {
              usedLater = true;
              break;
            }
          }
          if (usedLater) continue;
          push(
            "eager-call-before-nullish-coalesce",
            "high",
            s1,
            `\`${varName}\` is computed eagerly via \`${decl.initializer.getText(sf)}\` before checking the primary value in \`??\`, running even when the primary value is already defined.`,
            `Move the fallback call inside an \`if (primary === undefined)\` branch or directly into the right-hand side of \`??\` so it only executes on fallback.`,
          );
        }
      }
      ts.forEachChild(node, (c) => scanEagerFallback(c, nextInLoop));
    };
    scanEagerFallback(sf, false);
  }

  // Rule 131: spread-typed-array-to-hex (drizzle-orm cache/core/cache.ts hashQuery)
  // `[...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')` boxes every
  // byte into a JS array and allocates 2 strings per byte. Use `Buffer.from(buf).toString('hex')`
  // or a 256-entry lookup table.
  if (sourceText.includes("Uint8Array") && sourceText.includes("padStart")) {
    const isUint8ArrayBox = (expr) => {
      if (!expr) return false;
      if (
        ts.isArrayLiteralExpression(expr) &&
        expr.elements.length === 1 &&
        ts.isSpreadElement(expr.elements[0]) &&
        ts.isNewExpression(expr.elements[0].expression) &&
        ts.isIdentifier(expr.elements[0].expression.expression) &&
        expr.elements[0].expression.expression.text === "Uint8Array"
      ) {
        return true;
      }
      if (
        ts.isCallExpression(expr) &&
        ts.isPropertyAccessExpression(expr.expression) &&
        ts.isIdentifier(expr.expression.expression) &&
        expr.expression.expression.text === "Array" &&
        expr.expression.name.text === "from" &&
        expr.arguments.length >= 1 &&
        ts.isNewExpression(expr.arguments[0]) &&
        ts.isIdentifier(expr.arguments[0].expression) &&
        expr.arguments[0].expression.text === "Uint8Array"
      ) {
        return true;
      }
      return false;
    };

    const isHexMapCallback = (cb) => {
      if (!cb || (!ts.isArrowFunction(cb) && !ts.isFunctionExpression(cb))) return false;
      const bodyText = cb.body.getText(sf);
      return bodyText.includes(".toString(16)") && bodyText.includes(".padStart(2");
    };

    const scanSpreadToHex = (node, boxedVars) => {
      if (!node) return;
      let curBoxed = boxedVars;
      if (ts.isBlock(node)) {
        curBoxed = new Set(boxedVars);
        for (const stmt of node.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const d of stmt.declarationList.declarations) {
              if (ts.isIdentifier(d.name) && isUint8ArrayBox(d.initializer)) {
                curBoxed.add(d.name.text);
              }
            }
          }
        }
      }

      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "join" &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text === "" &&
        ts.isCallExpression(node.expression.expression) &&
        ts.isPropertyAccessExpression(node.expression.expression.expression) &&
        node.expression.expression.expression.name.text === "map" &&
        node.expression.expression.arguments.length >= 1 &&
        isHexMapCallback(node.expression.expression.arguments[0])
      ) {
        const recv = node.expression.expression.expression.expression;
        if (isUint8ArrayBox(recv) || (ts.isIdentifier(recv) && curBoxed.has(recv.text))) {
          push(
            "spread-typed-array-to-hex",
            "medium",
            node,
            `Converting \`Uint8Array\` to hex via \`[...new Uint8Array(...)].map(b => b.toString(16).padStart(2, '0')).join('')\` boxes every byte and allocates 2 strings per byte.`,
            `Use \`Buffer.from(buf).toString('hex')\` (Node/Bun/Workers) or a precomputed 256-entry hex lookup table over the \`Uint8Array\` directly.`,
          );
        }
      }

      ts.forEachChild(node, (c) => scanSpreadToHex(c, curBoxed));
    };
    scanSpreadToHex(sf, new Set());
  }

  // -------------------------------------------------------------------------
  // Rule 132: reduce-accumulator-linear-find (kysely-org/kysely #1774 50499245)
  // Flags `arr.reduce((acc, item) => { ... acc.find/some/includes(...) ... }, [])`
  // where the array accumulator is both linearly scanned and grown on every
  // element, causing O(N^2) grouping/deduplication.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".reduce")) {
    const LINEAR_ACC_METHODS = new Set(["find", "findIndex", "some", "includes", "indexOf"]);
    const scanReduceFind = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "reduce" &&
        node.arguments.length >= 2 &&
        ts.isArrayLiteralExpression(node.arguments[1]) &&
        node.arguments[1].elements.length === 0
      ) {
        const cb = node.arguments[0];
        if (
          (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) &&
          cb.parameters.length >= 1 &&
          ts.isIdentifier(cb.parameters[0].name)
        ) {
          const accName = cb.parameters[0].name.text;
          let scanCall = null;
          let scanMethod = null;
          let growsAcc = false;

          const inspectCb = (cur) => {
            if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
              if (
                ts.isIdentifier(cur.expression.expression) &&
                cur.expression.expression.text === accName
              ) {
                const m = cur.expression.name.text;
                if (LINEAR_ACC_METHODS.has(m) && !scanCall) {
                  scanCall = cur;
                  scanMethod = m;
                } else if (m === "push" || m === "unshift" || m === "concat") {
                  growsAcc = true;
                }
              }
            } else if (
              ts.isSpreadElement(cur) &&
              ts.isIdentifier(cur.expression) &&
              cur.expression.text === accName &&
              cur.parent &&
              ts.isArrayLiteralExpression(cur.parent)
            ) {
              growsAcc = true;
            }
            ts.forEachChild(cur, inspectCb);
          };
          inspectCb(cb.body);

          if (scanCall && growsAcc) {
            push(
              "reduce-accumulator-linear-find",
              "high",
              scanCall,
              `O(N^2) linear scan \`${accName}.${scanMethod}(...)\` on growing \`.reduce(..., [])\` accumulator.`,
              `Index grouped/deduplicated items in a \`Map\` or \`Set\` before returning \`Array.from(map.values())\` so each item is O(1).`,
            );
          }
        }
      }
      ts.forEachChild(node, scanReduceFind);
    };
    scanReduceFind(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 133: unreleased-connection-on-throw (kysely-org/kysely #2080 50ccaf8c, #2136 cbe5eb6d)
  // Flags an unguarded throwing `await` before `<conn|pool|client|lock>.release()`
  // in the same async block (outside `try/finally`), or acquiring a pooled
  // connection and awaiting a fallible call without releasing it on throw.
  // -------------------------------------------------------------------------
  if (sourceText.includes("release(") || sourceText.includes("releaseConnection(")) {
    const ACQUIRE_RE = /^(?:acquireConnection|provideControlledConnection|getConnection|connect)$/;
    const RELEASE_RE = /^(?:release|releaseConnection)$/;
    const CONN_RECEIVER_RE = /(?:conn|connection|client|pool|tx|transaction|driver|lock|mutex)/i;

    const isInFinally = (node) => {
      let cur = node;
      while (cur) {
        if (cur.parent && ts.isTryStatement(cur.parent) && cur.parent.finallyBlock === cur) {
          return true;
        }
        cur = cur.parent;
      }
      return false;
    };

    const hasEnclosingReleaseTry = (blockNode, targetText) => {
      let cur = blockNode;
      while (cur) {
        if (ts.isFunctionLike(cur)) break;
        if (cur.parent && ts.isTryStatement(cur.parent) && cur.parent.tryBlock === cur) {
          const tryStmt = cur.parent;
          const cleanupText =
            (tryStmt.finallyBlock ? tryStmt.finallyBlock.getText(sf) : "") +
            (tryStmt.catchClause ? tryStmt.catchClause.getText(sf) : "");
          if (
            cleanupText.includes(".release(") ||
            cleanupText.includes(".releaseConnection(") ||
            (targetText && cleanupText.includes(`${targetText}(`))
          ) {
            return true;
          }
        }
        cur = cur.parent;
      }
      return false;
    };

    const isSwallowedAwait = (awaitExpr) => {
      const inner = awaitExpr.expression;
      return (
        ts.isCallExpression(inner) &&
        ts.isPropertyAccessExpression(inner.expression) &&
        inner.expression.name.text === "catch"
      );
    };

    const alwaysExitsBlock = (stmt) => {
      if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
      if (ts.isBlock(stmt) && stmt.statements.length > 0) {
        return alwaysExitsBlock(stmt.statements[stmt.statements.length - 1]);
      }
      return false;
    };

    const stmtHasThrowingAwait = (stmt) => {
      if (ts.isTryStatement(stmt)) return false;
      if (ts.isIfStatement(stmt) && !stmt.elseStatement && alwaysExitsBlock(stmt.thenStatement)) {
        return false;
      }
      let found = false;
      const walk = (n) => {
        if (found) return;
        if (ts.isFunctionLike(n)) return;
        if (ts.isAwaitExpression(n)) {
          if (!isSwallowedAwait(n)) {
            found = true;
          }
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(stmt);
      return found;
    };

    const getAcquiredConnVar = (stmt) => {
      if (!ts.isVariableStatement(stmt)) return null;
      for (const decl of stmt.declarationList.declarations) {
        if (
          !ts.isIdentifier(decl.name) ||
          !decl.initializer ||
          !ts.isAwaitExpression(decl.initializer)
        ) {
          continue;
        }
        const awaited = decl.initializer.expression;
        if (!ts.isCallExpression(awaited)) continue;
        const calleeName = ts.isIdentifier(awaited.expression)
          ? awaited.expression.text
          : ts.isPropertyAccessExpression(awaited.expression)
            ? awaited.expression.name.text
            : null;
        if (calleeName && ACQUIRE_RE.test(calleeName)) {
          return { name: decl.name.text, node: decl };
        }
      }
      return null;
    };

    const getDirectReleaseCall = (stmt) => {
      if (!ts.isExpressionStatement(stmt)) return null;
      let expr = stmt.expression;
      if (ts.isAwaitExpression(expr)) expr = expr.expression;
      if (!ts.isCallExpression(expr)) return null;
      if (
        ts.isPropertyAccessExpression(expr.expression) &&
        RELEASE_RE.test(expr.expression.name.text)
      ) {
        const recv = expr.expression.expression;
        const recvText = recv.getText(sf);
        const methodName = expr.expression.name.text;
        if (methodName !== "releaseConnection" && !CONN_RECEIVER_RE.test(recvText)) {
          return null;
        }
        const varName = ts.isIdentifier(recv) ? recv.text : null;
        return { node: expr, targetText: expr.expression.getText(sf), varName };
      }
      return null;
    };

    const scanAsyncBlocks = (node) => {
      if (ts.isBlock(node) && !isInFinally(node)) {
        const stmts = node.statements;
        const acquiredVars = new Map();
        let lastAwaitStmt = null;
        let lastAwaitIdx = -1;

        for (let i = 0; i < stmts.length; i++) {
          const stmt = stmts[i];
          const acq = getAcquiredConnVar(stmt);
          if (acq) {
            acquiredVars.set(acq.name, { idx: i, node: acq.node });
            continue;
          }

          const rel = getDirectReleaseCall(stmt);
          if (rel) {
            if (
              lastAwaitStmt &&
              lastAwaitIdx < i &&
              !hasEnclosingReleaseTry(node, rel.targetText)
            ) {
              push(
                "unreleased-connection-on-throw",
                "high",
                rel.node,
                `\`${rel.targetText}()\` runs after an unguarded \`await\` outside \`try/finally\`, leaking the pooled connection if the awaited call throws.`,
                `Wrap the awaited operation in \`try { ... } finally { ${rel.targetText}(); }\` so the connection is always released.`,
              );
              lastAwaitStmt = null;
            }
            if (rel.varName) acquiredVars.delete(rel.varName);
            continue;
          }

          if (stmtHasThrowingAwait(stmt)) {
            if (acquiredVars.size > 0 && !hasEnclosingReleaseTry(node, null)) {
              for (const [varName, info] of acquiredVars) {
                if (info.idx < i) {
                  const restText = stmts
                    .slice(i)
                    .map((s) => s.getText(sf))
                    .join("\n");
                  if (restText.includes(varName)) {
                    push(
                      "unreleased-connection-on-throw",
                      "high",
                      stmt,
                      `Pooled connection \`${varName}\` is held across an unguarded \`await\` outside \`try/catch\` or \`try/finally\`, leaking the connection on throw.`,
                      `Wrap the post-acquire \`await\` in \`try { ... } catch (err) { ${varName}.release(); throw err; }\` (or \`try/finally\`).`,
                    );
                    acquiredVars.delete(varName);
                  }
                }
              }
            }
            lastAwaitStmt = stmt;
            lastAwaitIdx = i;
          }
        }
      }
      ts.forEachChild(node, scanAsyncBlocks);
    };
    scanAsyncBlocks(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 134: pool-acquire-missing-destroy-check (kysely-org/kysely #2088 af446a05)
  // Flags a driver/pool class that defines `destroy()` tearing down `this.#pool`
  // (or `this._pool`/`this.pool`) and `acquireConnection()` awaiting a pooled
  // client without checking if the pool was destroyed during acquisition and
  // releasing the client.
  // -------------------------------------------------------------------------
  if (sourceText.includes("acquireConnection") && sourceText.includes("destroy")) {
    const POOL_FIELD_RE = /this\.([#_]?pool)\b/;
    const scanPoolDestroyRace = (node) => {
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        let destroyMethod = null;
        let acquireMethod = null;
        for (const member of node.members) {
          if (!ts.isMethodDeclaration(member) || !member.body) continue;
          const mName = ts.isIdentifier(member.name) ? member.name.text : null;
          if (mName === "destroy") destroyMethod = member;
          else if (mName === "acquireConnection") acquireMethod = member;
        }
        if (destroyMethod && acquireMethod) {
          const destroyText = destroyMethod.body.getText(sf);
          const poolMatch = POOL_FIELD_RE.exec(destroyText);
          if (
            poolMatch &&
            (/\.\s*(?:end|destroy|close)\s*\(/.test(destroyText) ||
              new RegExp(
                `this\\.${poolMatch[1].replace("#", "\\#")}\\s*=\\s*(?:undefined|null)`,
              ).test(destroyText))
          ) {
            const poolField = poolMatch[1];
            const acquireText = acquireMethod.body.getText(sf);
            const hasAwaitAcquire =
              /\b(?:const|let|var)\s+\w+\s*=\s*await\s+this\.[#_]?pool\b/.test(acquireText) ||
              /\b(?:const|let|var)\s+\w+\s*=\s*await\s+this\.[#_]?acquireConnection\s*\(/.test(
                acquireText,
              );
            const escapedField = poolField.replace("#", "\\#");
            const hasPostAcquireDestroyCheck =
              new RegExp(`if\\s*\\(\\s*!\\s*this\\.${escapedField}\\b`).test(acquireText) ||
              /if\s*\(\s*this\.[#_]?destroyed\b/.test(acquireText) ||
              /if\s*\(\s*this\.[#_]?isDestroyed\b/.test(acquireText);
            if (hasAwaitAcquire && !hasPostAcquireDestroyCheck) {
              push(
                "pool-acquire-missing-destroy-check",
                "high",
                acquireMethod,
                `\`acquireConnection()\` awaits a pooled connection without checking if \`destroy()\` tore down \`this.${poolField}\` while awaiting, leaking the acquired connection.`,
                `After awaiting the connection, check \`if (!this.${poolField}) { conn.release(); throw new Error('driver destroyed'); }\` (and clear \`this.${poolField} = undefined\` in \`destroy()\`).`,
              );
            }
          }
        }
      }
      ts.forEachChild(node, scanPoolDestroyRace);
    };
    scanPoolDestroyRace(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 135: unconditional-await-cached-init (kysely-org/kysely 9577bf7d)
  // Flags `await this.init()` called unconditionally in an async method when
  // the same class defines `async init()` caching `this.<initPromise>`, paying
  // a microtask tick + Promise allocation on every call after init completes.
  // -------------------------------------------------------------------------
  if (sourceText.includes("await this.")) {
    const INIT_METHOD_RE = /^(?:init|initialize|ensureInitialized|ready)$/;
    const scanClassInit = (node) => {
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        const cachedInitMethods = new Set();
        for (const member of node.members) {
          if (
            ts.isMethodDeclaration(member) &&
            member.body &&
            member.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) &&
            member.parameters.filter((p) => !p.questionToken && !p.initializer).length === 0
          ) {
            const mName = ts.isIdentifier(member.name) ? member.name.text : null;
            if (!mName || !INIT_METHOD_RE.test(mName)) continue;
            const bodyText = member.body.getText(sf);
            if (
              /this\.[#_]?init\w*Promise|this\.[#_]?readyPromise|this\.[#_]?initializePromise/i.test(
                bodyText,
              )
            ) {
              cachedInitMethods.add(mName);
            }
          }
        }

        if (cachedInitMethods.size > 0) {
          for (const member of node.members) {
            if (!ts.isMethodDeclaration(member) || !member.body) continue;
            const mName = ts.isIdentifier(member.name) ? member.name.text : null;
            if (mName && cachedInitMethods.has(mName)) continue;
            for (const stmt of member.body.statements) {
              if (
                ts.isExpressionStatement(stmt) &&
                ts.isAwaitExpression(stmt.expression) &&
                ts.isCallExpression(stmt.expression.expression) &&
                ts.isPropertyAccessExpression(stmt.expression.expression.expression) &&
                stmt.expression.expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword
              ) {
                const called = stmt.expression.expression.expression.name.text;
                if (cachedInitMethods.has(called)) {
                  push(
                    "unconditional-await-cached-init",
                    "medium",
                    stmt,
                    `Unconditional \`await this.${called}()\` allocates a Promise and yields a microtask on every call even after initialization finishes.`,
                    `Track a synchronous boolean flag (e.g. \`if (!this.#initDone) { await this.${called}(); }\`) set when init resolves.`,
                  );
                }
              }
            }
          }
        }
      }
      ts.forEachChild(node, scanClassInit);
    };
    scanClassInit(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 136: promise-zero-delay-setinterval-poll (kysely-org/kysely #1041 8ae5cf42)
  // Flags `setInterval(..., 0)` (or <= 5ms / omitted delay) inside
  // `new Promise((resolve, reject) => ...)` where the timer callback settles
  // the promise by polling state instead of using event-driven callbacks.
  // -------------------------------------------------------------------------
  if (sourceText.includes("setInterval(") && sourceText.includes("new Promise")) {
    const scanPromiseIntervalPoll = (node) => {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Promise" &&
        node.arguments &&
        node.arguments.length >= 1
      ) {
        const exec = node.arguments[0];
        if (
          (ts.isArrowFunction(exec) || ts.isFunctionExpression(exec)) &&
          exec.parameters.length >= 1
        ) {
          const resolveName = ts.isIdentifier(exec.parameters[0].name)
            ? exec.parameters[0].name.text
            : null;
          const rejectName =
            exec.parameters.length >= 2 && ts.isIdentifier(exec.parameters[1].name)
              ? exec.parameters[1].name.text
              : null;

          const inspectExec = (cur) => {
            if (
              ts.isCallExpression(cur) &&
              ((ts.isIdentifier(cur.expression) && cur.expression.text === "setInterval") ||
                (ts.isPropertyAccessExpression(cur.expression) &&
                  cur.expression.name.text === "setInterval")) &&
              cur.arguments.length >= 1
            ) {
              const delayArg = cur.arguments[1];
              const isTightDelay =
                !delayArg || (ts.isNumericLiteral(delayArg) && Number(delayArg.text) <= 5);
              if (isTightDelay) {
                const cbText = cur.arguments[0].getText(sf);
                const settlesPromise =
                  (resolveName && new RegExp(`\\b${resolveName}\\s*\\(`).test(cbText)) ||
                  (rejectName && new RegExp(`\\b${rejectName}\\s*\\(`).test(cbText));
                if (settlesPromise) {
                  push(
                    "promise-zero-delay-setinterval-poll",
                    "high",
                    cur,
                    `\`setInterval\` with <= 5ms delay inside \`new Promise\` busy-polls the event loop to settle the promise.`,
                    `Replace timer polling with an event-driven subscriber/callback or \`Deferred\` resolved when data or completion arrives.`,
                  );
                }
              }
            }
            ts.forEachChild(cur, inspectExec);
          };
          inspectExec(exec.body);
        }
      }
      ts.forEachChild(node, scanPromiseIntervalPoll);
    };
    scanPromiseIntervalPoll(sf);
  }
  // Rule 137: new-url-validation-without-can-parse (fabian-hiller/valibot #1608 5e449cda)
  // Using `try { new URL(input); return true; } catch { return false; }` allocates a full URL
  // instance on every valid input and constructs/throws a TypeError on every invalid input.
  // Prefer `URL.canParse(input)` (with fallback only when `URL.canParse` is unavailable).
  if (sourceText.includes("new URL(")) {
    const isDiscardedNewUrl = (stmt) => {
      if (!stmt || !ts.isExpressionStatement(stmt)) return false;
      const expr = stmt.expression;
      return (
        ts.isNewExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === "URL" &&
        (expr.arguments?.length ?? 0) >= 1
      );
    };

    const returnsBoolLiteral = (stmt, expected) => {
      if (!stmt || !ts.isReturnStatement(stmt) || !stmt.expression) return false;
      return expected
        ? stmt.expression.kind === ts.SyntaxKind.TrueKeyword
        : stmt.expression.kind === ts.SyntaxKind.FalseKeyword;
    };

    const scanUrlTryCatch = (node, fnHasCanParse) => {
      if (!node) return;
      let hasCanParse = fnHasCanParse;
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)
      ) {
        hasCanParse = node.getText(sf).includes("URL.canParse");
      }

      if (!hasCanParse && ts.isTryStatement(node) && node.catchClause) {
        const tryStmts = node.tryBlock.statements;
        const catchStmts = node.catchClause.block.statements;
        const isDirectBoolTry =
          tryStmts.length === 2 &&
          isDiscardedNewUrl(tryStmts[0]) &&
          returnsBoolLiteral(tryStmts[1], true) &&
          catchStmts.length === 1 &&
          returnsBoolLiteral(catchStmts[0], false);

        if (isDirectBoolTry) {
          push(
            "new-url-validation-without-can-parse",
            "medium",
            tryStmts[0],
            "`try { new URL(...); return true; } catch { return false; }` allocates a URL object on valid inputs and throws a TypeError with stack trace on invalid inputs.",
            "Use `URL.canParse(input)` directly (or guard with `if (URL.canParse) return URL.canParse(input);` before falling back to `new URL(...)`).",
          );
        }
      }

      ts.forEachChild(node, (c) => scanUrlTryCatch(c, hasCanParse));
    };
    scanUrlTryCatch(sf, false);
  }

  // Rule 138: split-empty-map-char-loop (fabian-hiller/valibot #1634 d4da61a0)
  // `str.split('').map((c) => parseInt(c))` or `str.split('').forEach(...)` allocates a full
  // single-character string[] array (and a second mapped array) just to iterate characters.
  if (sourceText.includes(".split(")) {
    const isEmptySplitCall = (expr) =>
      expr &&
      ts.isCallExpression(expr) &&
      ts.isPropertyAccessExpression(expr.expression) &&
      expr.expression.name.text === "split" &&
      expr.arguments.length === 1 &&
      ts.isStringLiteral(expr.arguments[0]) &&
      expr.arguments[0].text === "";

    const isCharNumericMapCallback = (cb) => {
      if (!cb || (!ts.isArrowFunction(cb) && !ts.isFunctionExpression(cb))) return false;
      const bodyText = cb.body.getText(sf);
      return (
        bodyText.includes("parseInt(") ||
        bodyText.includes("Number(") ||
        bodyText.includes(".charCodeAt(") ||
        bodyText.includes(".codePointAt(")
      );
    };

    const scanSplitCharLoop = (node) => {
      if (!node) return;
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        isEmptySplitCall(node.expression.expression)
      ) {
        const method = node.expression.name.text;
        const cb = node.arguments[0];
        if (method === "forEach" && cb) {
          push(
            "split-empty-map-char-loop",
            "medium",
            node,
            "`str.split('').forEach(...)` allocates an N-element array of single-character strings just to iterate characters.",
            "Iterate characters directly with `for (let i = 0; i < str.length; i++)` (or `for (const ch of str)` for Unicode code points).",
          );
        } else if (method === "map" && isCharNumericMapCallback(cb)) {
          push(
            "split-empty-map-char-loop",
            "medium",
            node,
            "`str.split('').map(...)` with numeric/charCode conversion allocates both a character array and a mapped array.",
            "Use an index loop with `str.charCodeAt(i)` (e.g. `charCode - 48` for ASCII digits) to avoid intermediate array allocations.",
          );
        }
      }
      ts.forEachChild(node, scanSplitCharLoop);
    };
    scanSplitCharLoop(sf);
  }

  // Rule 139: regex-quantified-fixed-repeat-in-loop (fabian-hiller/valibot #1733 2d66fcf1, #1774 fa85defe)
  // Regex groups of the form `(?:<atom>{k})+` or `(?:<atom>{k})*` (with fixed 2 <= k <= 8)
  // cause V8 Irregexp to allocate stack frames per outer iteration and throw RangeError on
  // multi-megabyte strings (as hit in Valibot's BASE64_REGEX and JWS_COMPACT_REGEX).
  if (sourceText.includes("{") && (sourceText.includes(")+") || sourceText.includes(")*"))) {
    const hasFixedQuantifiedGroupInLoop = (pattern) => {
      // Match `(?:<charClassOrShorthand>{k})+` or `(<charClassOrShorthand>{k})*`
      // where k is a fixed integer 2..8.
      let i = 0;
      const len = pattern.length;
      while (i < len) {
        const ch = pattern[i];
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === "[") {
          i++;
          while (i < len) {
            if (pattern[i] === "\\") i += 2;
            else if (pattern[i] === "]") {
              i++;
              break;
            } else i++;
          }
          continue;
        }
        if (ch === "(") {
          let j = i + 1;
          if (pattern[j] === "?" && pattern[j + 1] === ":") j += 2;
          else if (pattern[j] === "?") {
            i++;
            continue;
          }
          // Parse a single atom inside the group: `[...]` or `\w`/`\d`/`\s` or `.`
          let atomEnd = -1;
          if (pattern[j] === "[") {
            let k = j + 1;
            while (k < len) {
              if (pattern[k] === "\\") k += 2;
              else if (pattern[k] === "]") {
                atomEnd = k + 1;
                break;
              } else k++;
            }
          } else if (pattern[j] === "\\" && j + 1 < len && /[wdsWDS]/.test(pattern[j + 1])) {
            atomEnd = j + 2;
          } else if (pattern[j] === ".") {
            atomEnd = j + 1;
          }

          if (atomEnd > j && pattern[atomEnd] === "{") {
            const closeBrace = pattern.indexOf("}", atomEnd + 1);
            if (closeBrace > atomEnd + 1) {
              const quant = pattern.slice(atomEnd + 1, closeBrace);
              if (/^[2-8]$/.test(quant) && pattern[closeBrace + 1] === ")") {
                const outer = pattern[closeBrace + 2];
                if (outer === "+" || outer === "*") {
                  return pattern.slice(i, closeBrace + 3);
                }
              }
            }
          }
        }
        i++;
      }
      return null;
    };

    const scanRegexFixedRepeat = (node) => {
      if (!node) return;
      if (ts.isRegularExpressionLiteral(node)) {
        const raw = node.text;
        const lastSlash = raw.lastIndexOf("/");
        if (lastSlash > 1) {
          const body = raw.slice(1, lastSlash);
          // Only flag full-string validators (`^...$`) that can receive multi-megabyte inputs,
          // excluding unanchored formatting regexes like `/\B(?=(\d{3})+(?!\d))/g`.
          if (body.startsWith("^") && body.endsWith("$")) {
            const match = hasFixedQuantifiedGroupInLoop(body);
            if (match) {
              push(
                "regex-quantified-fixed-repeat-in-loop",
                "high",
                node,
                `Regex contains fixed-repeat group \`${match}\` inside an unbounded quantifier; V8 Irregexp throws \`RangeError\` on multi-megabyte inputs.`,
                "Unroll the small fixed repeat inside the group (for example, write `(?:[...][...][...][...])*` instead of `(?:[...]{4})*`).",
              );
            }
          }
        }
      }
      ts.forEachChild(node, scanRegexFixedRepeat);
    };
    scanRegexFixedRepeat(sf);
  }

  // Rule 140: intl-cache-raw-locales-key (fabian-hiller/valibot #1521 a3beff96)
  // Caching `new Intl.<Ctor>(locales, ...)` in a `Map` keyed by the raw `locales` parameter
  // misses on every call when `locales` is an array or `Intl.Locale` object (compared by
  // reference in `Map`), leaking unbounded formatter instances.
  if (sourceText.includes("Intl.") && sourceText.includes(".set(")) {
    const VALIBOT_INTL_CTORS = new Set([
      "Segmenter",
      "DateTimeFormat",
      "NumberFormat",
      "Collator",
      "PluralRules",
      "ListFormat",
      "RelativeTimeFormat",
      "DisplayNames",
    ]);

    const isPrimitiveStringType = (typeNode) => {
      if (!typeNode) return false;
      const text = typeNode.getText(sf).replace(/\s+/g, "");
      return (
        text === "string" ||
        text === "string|undefined" ||
        text === "undefined|string" ||
        text === "string|null" ||
        text === "string|null|undefined"
      );
    };

    const getIntlNewLocaleIdent = (expr) => {
      if (!expr || !ts.isNewExpression(expr)) return null;
      if (
        !ts.isPropertyAccessExpression(expr.expression) ||
        !ts.isIdentifier(expr.expression.expression) ||
        expr.expression.expression.text !== "Intl" ||
        !VALIBOT_INTL_CTORS.has(expr.expression.name.text)
      ) {
        return null;
      }
      const firstArg = expr.arguments?.[0];
      if (!firstArg || !ts.isIdentifier(firstArg)) return null;
      return { ctor: expr.expression.name.text, localeName: firstArg.text };
    };

    const scanIntlCache = (node, nonStringParams, intlVars) => {
      if (!node) return;
      let curParams = nonStringParams;
      let curIntlVars = intlVars;
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)
      ) {
        curParams = new Set();
        curIntlVars = new Map();
        const bodyText = node.body ? node.body.getText(sf) : "";
        for (const p of node.parameters) {
          if (ts.isIdentifier(p.name) && !isPrimitiveStringType(p.type)) {
            const pName = p.name.text;
            if (
              !bodyText.includes(`typeof ${pName} === 'string'`) &&
              !bodyText.includes(`typeof ${pName} === "string"`)
            ) {
              curParams.add(pName);
            }
          }
        }
      } else if (ts.isBlock(node)) {
        curIntlVars = new Map(intlVars);
        for (const stmt of node.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const d of stmt.declarationList.declarations) {
              if (ts.isIdentifier(d.name) && d.initializer) {
                const info = getIntlNewLocaleIdent(d.initializer);
                if (info) curIntlVars.set(d.name.text, info);
              }
            }
          } else if (
            ts.isExpressionStatement(stmt) &&
            ts.isBinaryExpression(stmt.expression) &&
            stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isIdentifier(stmt.expression.left)
          ) {
            const info = getIntlNewLocaleIdent(stmt.expression.right);
            if (info) curIntlVars.set(stmt.expression.left.text, info);
          }
        }
      }

      if (
        curParams.size > 0 &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "set" &&
        node.arguments.length >= 2 &&
        ts.isIdentifier(node.arguments[0])
      ) {
        const keyName = node.arguments[0].text;
        if (curParams.has(keyName)) {
          const valArg = node.arguments[1];
          const directInfo = getIntlNewLocaleIdent(valArg);
          const varInfo = ts.isIdentifier(valArg) ? curIntlVars.get(valArg.text) : null;
          const info = directInfo ?? varInfo;
          if (info && info.localeName === keyName) {
            push(
              "intl-cache-raw-locales-key",
              "high",
              node,
              `\`Map.set(${keyName}, new Intl.${info.ctor}(${keyName}, ...))\` keys the cache by raw \`${keyName}\`; array or \`Intl.Locale\` arguments miss on every call and leak formatter instances.`,
              `Normalize the cache key to a primitive string first (e.g. \`const key = String(${keyName});\`) before looking up or inserting into the \`Map\`.`,
            );
          }
        }
      }

      ts.forEachChild(node, (c) => scanIntlCache(c, curParams, curIntlVars));
    };
    scanIntlCache(sf, new Set(), new Map());
  }

  // Rule 141: duplicate-in-operator-in-loop (fabian-hiller/valibot #1639 e6b53838)
  // Evaluating the same `key in obj` check in an `if` condition and again inside the `if` body
  // inside a loop doubles prototype-chain property lookups on every iteration.
  if (sourceText.includes(" in ")) {
    const isSimpleOperand = (expr) =>
      expr && (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr));

    const collectInChecks = (expr, out) => {
      if (!expr) return;
      if (
        ts.isBinaryExpression(expr) &&
        expr.operatorToken.kind === ts.SyntaxKind.InKeyword &&
        isSimpleOperand(expr.left) &&
        isSimpleOperand(expr.right)
      ) {
        out.push({
          key: `${expr.left.getText(sf)} in ${expr.right.getText(sf)}`,
          left: expr.left.getText(sf),
          right: expr.right.getText(sf),
          node: expr,
        });
        return;
      }
      if (
        ts.isFunctionLike(expr) ||
        ts.isForStatement(expr) ||
        ts.isForInStatement(expr) ||
        ts.isForOfStatement(expr) ||
        ts.isWhileStatement(expr)
      ) {
        return;
      }
      ts.forEachChild(expr, (c) => collectInChecks(c, out));
    };

    const hasMutationOf = (body, left, right) => {
      let mutated = false;
      const walk = (n) => {
        if (!n || mutated) return;
        if (ts.isDeleteExpression(n)) {
          mutated = true;
          return;
        }
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          (n.left.getText(sf) === left || n.left.getText(sf) === right)
        ) {
          mutated = true;
          return;
        }
        if (ts.isFunctionLike(n)) return;
        ts.forEachChild(n, walk);
      };
      walk(body);
      return mutated;
    };

    const scanDuplicateIn = (node, loopDepth) => {
      if (!node) return;
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      const nextDepth = isLoop ? loopDepth + 1 : loopDepth;

      if (loopDepth > 0 && ts.isIfStatement(node)) {
        const condChecks = [];
        collectInChecks(node.expression, condChecks);
        if (condChecks.length > 0) {
          const bodyChecks = [];
          collectInChecks(node.thenStatement, bodyChecks);
          if (bodyChecks.length > 0) {
            const seen = new Set();
            for (const c of condChecks) {
              if (seen.has(c.key)) continue;
              const dup = bodyChecks.find((b) => b.key === c.key);
              if (dup && !hasMutationOf(node.thenStatement, c.left, c.right)) {
                seen.add(c.key);
                push(
                  "duplicate-in-operator-in-loop",
                  "medium",
                  dup.node,
                  `\`${c.key}\` is evaluated in both the \`if\` condition and its body inside a loop, doubling property-presence lookups per iteration.`,
                  `Hoist \`const isKeyPresent = ${c.key};\` before the \`if\` statement and reuse the boolean.`,
                );
              }
            }
          }
        }
      }

      if (ts.isFunctionLike(node)) {
        ts.forEachChild(node, (c) => scanDuplicateIn(c, 0));
      } else {
        ts.forEachChild(node, (c) => scanDuplicateIn(c, nextDepth));
      }
    };
    scanDuplicateIn(sf, 0);
  }

  // Rule 142: bigint-bitmask-or-in-loop (webpack/webpack #24295 0663b9f35d)
  // Accumulating a BigInt bitmask via `mask |= 1n << BigInt(i)` inside a loop allocates and
  // copies the entire growing multi-word BigInt on every iteration (O(N^2)).
  if (
    sourceText.includes("<<") &&
    (sourceText.includes("BigInt(") || /\b\d+n\b/.test(sourceText))
  ) {
    const unwrapParens = (expr) => {
      let cur = expr;
      while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
      return cur;
    };
    const isBigIntExpr = (expr) => {
      const e = unwrapParens(expr);
      if (!e) return false;
      if (ts.isBigIntLiteral(e)) return true;
      if (
        ts.isCallExpression(e) &&
        ts.isIdentifier(e.expression) &&
        e.expression.text === "BigInt"
      ) {
        return true;
      }
      if (ts.isIdentifier(e) && /BIG_?INT/i.test(e.text)) return true;
      return false;
    };
    const isBigIntLeftShift = (expr) => {
      const e = unwrapParens(expr);
      if (
        !e ||
        !ts.isBinaryExpression(e) ||
        e.operatorToken.kind !== ts.SyntaxKind.LessThanLessThanToken
      ) {
        return false;
      }
      return isBigIntExpr(e.left) || isBigIntExpr(e.right);
    };
    const isIterCallback = (fnNode) => {
      const p = fnNode.parent;
      if (
        !p ||
        !ts.isCallExpression(p) ||
        !ts.isPropertyAccessExpression(p.expression) ||
        p.arguments[0] !== fnNode
      ) {
        return false;
      }
      return (
        p.expression.name.text === "forEach" ||
        p.expression.name.text === "map" ||
        p.expression.name.text === "reduce"
      );
    };

    const scanBigIntBitmask = (node, loopDepth) => {
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      const nextDepth = isLoop ? loopDepth + 1 : loopDepth;

      if (loopDepth > 0 && ts.isBinaryExpression(node)) {
        let shiftExpr = null;
        if (node.operatorToken.kind === ts.SyntaxKind.BarEqualsToken) {
          if (isBigIntLeftShift(node.right)) shiftExpr = node.right;
        } else if (
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(node.left)
        ) {
          const rhs = unwrapParens(node.right);
          if (
            rhs &&
            ts.isBinaryExpression(rhs) &&
            rhs.operatorToken.kind === ts.SyntaxKind.BarToken
          ) {
            const lhsName = node.left.text;
            if (
              ts.isIdentifier(rhs.left) &&
              rhs.left.text === lhsName &&
              isBigIntLeftShift(rhs.right)
            ) {
              shiftExpr = rhs.right;
            } else if (
              ts.isIdentifier(rhs.right) &&
              rhs.right.text === lhsName &&
              isBigIntLeftShift(rhs.left)
            ) {
              shiftExpr = rhs.left;
            }
          }
        }
        if (shiftExpr) {
          push(
            "bigint-bitmask-or-in-loop",
            "high",
            node,
            `BigInt bitmask accumulation \`${node.getText(sf)}\` inside a loop allocates and copies the entire growing BigInt on every iteration (O(N^2)).`,
            "Accumulate bit positions in a `Uint32Array` word array (`words[i >>> 5] |= 1 << (i & 31)`) and construct the `BigInt` once after the loop, or keep a `Uint32Array` bitset.",
          );
        }
      }

      if (ts.isFunctionLike(node)) {
        const cbDepth = isIterCallback(node) ? loopDepth + 1 : 0;
        ts.forEachChild(node, (c) => scanBigIntBitmask(c, cbDepth));
      } else {
        ts.forEachChild(node, (c) => scanBigIntBitmask(c, nextDepth));
      }
    };
    scanBigIntBitmask(sf, 0);
  }

  // Rule 143: require-in-loop (webpack/webpack #24478 f698077f3a)
  // Calling `require("static-module")` inside a loop executes Node's module resolution and
  // cache lookup on every iteration instead of hoisting or memoizing once.
  if (sourceText.includes("require(")) {
    const isIterCallback = (fnNode) => {
      const p = fnNode.parent;
      if (
        !p ||
        !ts.isCallExpression(p) ||
        !ts.isPropertyAccessExpression(p.expression) ||
        p.arguments[0] !== fnNode
      ) {
        return false;
      }
      const m = p.expression.name.text;
      return m === "forEach" || m === "map" || m === "filter" || m === "reduce" || m === "flatMap";
    };
    const isLazyMemoizedRequire = (callNode) => {
      const parent = callNode.parent;
      if (
        parent &&
        ts.isBinaryExpression(parent) &&
        (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
          parent.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken)
      ) {
        return true;
      }
      // Check `if (!x) x = require(...)` or `if (x === undefined) x = require(...)`
      let assignedIdent = null;
      if (
        parent &&
        ts.isBinaryExpression(parent) &&
        parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(parent.left)
      ) {
        assignedIdent = parent.left.text;
      }
      if (assignedIdent) {
        let cur = parent.parent;
        for (let up = 0; up < 3 && cur; up++) {
          if (ts.isIfStatement(cur)) {
            const condText = cur.expression.getText(sf);
            if (condText.includes(assignedIdent)) return true;
          }
          cur = cur.parent;
        }
      }
      return false;
    };
    const loopDeletesRequireCache = (loopNode) => {
      let found = false;
      const walk = (n) => {
        if (!n || found) return;
        if (ts.isDeleteExpression(n) && n.expression.getText(sf).includes("require.cache")) {
          found = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(loopNode);
      return found;
    };

    const scanRequireInLoop = (node, loopDepth, inTry) => {
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      if (isLoop && loopDeletesRequireCache(node)) return;
      const nextDepth = isLoop ? loopDepth + 1 : loopDepth;
      const nextInTry = inTry || ts.isTryStatement(node);

      if (
        loopDepth > 0 &&
        !inTry &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length === 1 &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        !isLazyMemoizedRequire(node)
      ) {
        const specText = node.arguments[0].text;
        const isColdErrorOrPluginSpec =
          /(?:^|\/)(?:errors|warnings|diagnostics)\//i.test(specText) ||
          /(?:Error|Warning|Diagnostic|Plugin)$/.test(specText);
        let isInsideThrowOrErrorPush = false;
        let cur = node.parent;
        for (let up = 0; up < 5 && cur; up++) {
          if (ts.isThrowStatement(cur)) {
            isInsideThrowOrErrorPush = true;
            break;
          }
          if (
            ts.isCallExpression(cur) &&
            ts.isPropertyAccessExpression(cur.expression) &&
            cur.expression.name.text === "push" &&
            /(?:errors|warnings)\b/i.test(cur.expression.expression.getText(sf))
          ) {
            isInsideThrowOrErrorPush = true;
            break;
          }
          cur = cur.parent;
        }
        if (!isColdErrorOrPluginSpec && !isInsideThrowOrErrorPush) {
          const argText = node.arguments[0].getText(sf);
          push(
            "require-in-loop",
            "medium",
            node,
            `Static \`require(${argText})\` inside a loop runs Node's module resolution and cache lookup on every iteration.`,
            `Hoist \`require(${argText})\` to module top-level or a memoized lazy getter outside the loop.`,
          );
        }
      }

      if (ts.isFunctionLike(node)) {
        const cbDepth = isIterCallback(node) ? loopDepth + 1 : 0;
        ts.forEachChild(node, (c) => scanRequireInLoop(c, cbDepth, false));
      } else {
        ts.forEachChild(node, (c) => scanRequireInLoop(c, nextDepth, nextInTry));
      }
    };
    scanRequireInLoop(sf, 0, false);
  }

  // Rule 144: vm-create-context-in-loop-or-constructor (webpack/webpack #24529 abb9f143e8)
  // Calling `vm.createContext(...)` unconditionally inside a constructor or loop creates a live
  // V8 native context per instance/iteration; V8 walks all live contexts on array/GC operations.
  if (
    sourceText.includes("createContext(") &&
    (sourceText.includes('"vm"') ||
      sourceText.includes("'vm'") ||
      sourceText.includes('"node:vm"') ||
      sourceText.includes("'node:vm'") ||
      /\bgetVm\s*\(/.test(sourceText))
  ) {
    const isVmReceiver = (expr) => {
      if (!expr) return false;
      if (ts.isIdentifier(expr)) {
        return /^(?:vm|nodeVm|node_vm)$/i.test(expr.text);
      }
      if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
        return /^getVm$/i.test(expr.expression.text);
      }
      return false;
    };
    const isGuardedByIsContext = (callNode) => {
      let cur = callNode.parent;
      for (let up = 0; up < 5 && cur; up++) {
        if (ts.isIfStatement(cur) || ts.isConditionalExpression(cur)) {
          const cond = cur.condition ?? cur.expression;
          if (cond && cond.getText(sf).includes("isContext")) return true;
        }
        cur = cur.parent;
      }
      return false;
    };

    const scanVmCreateContext = (node, loopDepth, inCtor) => {
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      const nextDepth = isLoop ? loopDepth + 1 : loopDepth;

      if (
        (loopDepth > 0 || inCtor) &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "createContext" &&
        isVmReceiver(node.expression.expression) &&
        !isGuardedByIsContext(node)
      ) {
        const where = loopDepth > 0 ? "a loop" : "a constructor";
        push(
          "vm-create-context-in-loop-or-constructor",
          "high",
          node,
          `\`${node.getText(sf)}\` eagerly creates a V8 \`vm.Context\` inside ${where}; each live context slows V8 array and GC operations.`,
          "Defer `vm.createContext(obj)` lazily on first `runInContext` call (guarded by `vm.isContext(obj)`) or reuse a single shared context.",
        );
      }

      if (ts.isConstructorDeclaration(node)) {
        ts.forEachChild(node, (c) => scanVmCreateContext(c, 0, true));
      } else if (ts.isFunctionLike(node)) {
        ts.forEachChild(node, (c) => scanVmCreateContext(c, 0, false));
      } else {
        ts.forEachChild(node, (c) => scanVmCreateContext(c, nextDepth, inCtor));
      }
    };
    scanVmCreateContext(sf, 0, false);
  }

  // Rule 145: buffer-hash-for-equality (webpack/webpack #24044 9fa2645990)
  // Hashing two inputs with `createHash().update().digest()` solely to compare them with `===`/`!==`
  // reads and hashes both inputs completely instead of short-circuiting on the first differing byte.
  if (sourceText.includes("createHash(") && sourceText.includes(".digest(")) {
    const unwrapParens = (expr) => {
      let cur = expr;
      while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
      return cur;
    };
    const isCreateHashDigest = (expr) => {
      const e = unwrapParens(expr);
      if (
        !e ||
        !ts.isCallExpression(e) ||
        !ts.isPropertyAccessExpression(e.expression) ||
        e.expression.name.text !== "digest"
      ) {
        return false;
      }
      let cur = e.expression.expression;
      let sawUpdate = false;
      for (let hops = 0; hops < 6 && cur; hops++) {
        cur = unwrapParens(cur);
        if (!ts.isCallExpression(cur)) return false;
        if (ts.isPropertyAccessExpression(cur.expression)) {
          const name = cur.expression.name.text;
          if (name === "update") {
            sawUpdate = true;
            cur = cur.expression.expression;
            continue;
          }
          if (name === "createHash") return sawUpdate;
          return false;
        }
        if (ts.isIdentifier(cur.expression) && cur.expression.text === "createHash") {
          return sawUpdate;
        }
        return false;
      }
      return false;
    };
    const isEqualityOp = (kind) =>
      kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      kind === ts.SyntaxKind.EqualsEqualsToken ||
      kind === ts.SyntaxKind.ExclamationEqualsToken;

    const scanHashEquality = (node) => {
      if (
        ts.isBinaryExpression(node) &&
        isEqualityOp(node.operatorToken.kind) &&
        isCreateHashDigest(node.left) &&
        isCreateHashDigest(node.right)
      ) {
        push(
          "buffer-hash-for-equality",
          "medium",
          node,
          "Comparing two freshly computed `createHash().update().digest()` values for equality hashes both inputs completely instead of short-circuiting on the first differing byte.",
          "Compare Buffers directly with `a.equals(b)` (or strings with `a === b`) so mismatches short-circuit immediately on length or the first differing byte.",
        );
      }

      if (ts.isBlock(node)) {
        const hashVars = new Map();
        for (const stmt of node.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (
                ts.isIdentifier(decl.name) &&
                decl.initializer &&
                isCreateHashDigest(decl.initializer)
              ) {
                hashVars.set(decl.name.text, { decl, uses: 0, cmpNode: null });
              }
            }
          }
        }
        if (hashVars.size >= 2) {
          const countUses = (n) => {
            if (ts.isIdentifier(n) && hashVars.has(n.text)) {
              const entry = hashVars.get(n.text);
              if (n !== entry.decl.name) {
                entry.uses++;
                const p = n.parent;
                if (
                  p &&
                  ts.isBinaryExpression(p) &&
                  isEqualityOp(p.operatorToken.kind) &&
                  ts.isIdentifier(p.left) &&
                  ts.isIdentifier(p.right) &&
                  hashVars.has(p.left.text) &&
                  hashVars.has(p.right.text) &&
                  p.left.text !== p.right.text
                ) {
                  entry.cmpNode = p;
                }
              }
            }
            ts.forEachChild(n, countUses);
          };
          for (const stmt of node.statements) countUses(stmt);
          const reported = new Set();
          for (const entry of hashVars.values()) {
            if (entry.uses === 1 && entry.cmpNode && !reported.has(entry.cmpNode)) {
              const cmp = entry.cmpNode;
              const leftEntry = hashVars.get(cmp.left.text);
              const rightEntry = hashVars.get(cmp.right.text);
              if (leftEntry && rightEntry && leftEntry.uses === 1 && rightEntry.uses === 1) {
                reported.add(cmp);
                push(
                  "buffer-hash-for-equality",
                  "medium",
                  cmp,
                  `Comparing two single-use \`createHash().update().digest()\` locals (\`${cmp.left.text}\` and \`${cmp.right.text}\`) hashes both inputs completely instead of short-circuiting on the first differing byte.`,
                  "Compare Buffers directly with `a.equals(b)` (or strings with `a === b`) instead of hashing both values solely for equality.",
                );
              }
            }
          }
        }
      }

      ts.forEachChild(node, scanHashEquality);
    };
    scanHashEquality(sf);
  }

  // Rule 146: set-from-sliced-prefix-in-loop (webpack/webpack #24168 cbf6769b0b)
  // Rebuilding `new Set(arr.slice(0, i))` (or any dynamic `.slice(...)`) inside a loop is O(N^2)
  // in allocations and copies; index element positions once in a `Map<T, number>` before the loop.
  if (sourceText.includes("new Set(") && sourceText.includes(".slice(")) {
    const unwrapParens = (expr) => {
      let cur = expr;
      while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
      return cur;
    };
    const isNumericLiteral = (expr) => {
      const e = unwrapParens(expr);
      if (!e) return false;
      if (ts.isNumericLiteral(e)) return true;
      if (ts.isPrefixUnaryExpression(e) && ts.isNumericLiteral(e.operand)) return true;
      return false;
    };
    const isIterCallback = (fnNode) => {
      const p = fnNode.parent;
      if (
        !p ||
        !ts.isCallExpression(p) ||
        !ts.isPropertyAccessExpression(p.expression) ||
        p.arguments[0] !== fnNode
      ) {
        return false;
      }
      const m = p.expression.name.text;
      return m === "forEach" || m === "map" || m === "filter" || m === "reduce";
    };

    const collectBoundNames = (binding, out) => {
      if (!binding) return;
      if (ts.isIdentifier(binding)) {
        out.add(binding.text);
      } else if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
        for (const el of binding.elements) {
          if (ts.isBindingElement(el)) collectBoundNames(el.name, out);
        }
      }
    };
    const isZeroLiteral = (expr) => {
      const e = unwrapParens(expr);
      return Boolean(e && ts.isNumericLiteral(e) && e.text === "0");
    };
    const isLoopLocalReceiver = (expr, loopLocals) => {
      let cur = unwrapParens(expr);
      while (cur && (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur))) {
        cur = unwrapParens(cur.expression);
      }
      return Boolean(cur && ts.isIdentifier(cur) && loopLocals.has(cur.text));
    };

    const scanSetFromSlice = (node, loopDepth, loopLocals) => {
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      const nextDepth = isLoop ? loopDepth + 1 : loopDepth;
      let nextLocals = loopLocals;
      if (isLoop) {
        nextLocals = new Set(loopLocals);
        if (
          (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
          ts.isVariableDeclarationList(node.initializer)
        ) {
          for (const d of node.initializer.declarations) collectBoundNames(d.name, nextLocals);
        } else if (
          ts.isForStatement(node) &&
          node.initializer &&
          ts.isVariableDeclarationList(node.initializer)
        ) {
          for (const d of node.initializer.declarations) collectBoundNames(d.name, nextLocals);
        }
        // Also collect `const x = ...` declared directly inside the loop body
        const body = node.statement;
        if (body && ts.isBlock(body)) {
          for (const st of body.statements) {
            if (ts.isVariableStatement(st)) {
              for (const d of st.declarationList.declarations) {
                collectBoundNames(d.name, nextLocals);
              }
            }
          }
        }
      }

      if (
        loopDepth > 0 &&
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Set" &&
        node.arguments &&
        node.arguments.length === 1
      ) {
        const arg = unwrapParens(node.arguments[0]);
        if (
          arg &&
          ts.isCallExpression(arg) &&
          ts.isPropertyAccessExpression(arg.expression) &&
          arg.expression.name.text === "slice" &&
          !isLoopLocalReceiver(arg.expression.expression, nextLocals)
        ) {
          const isPrefixSlice =
            arg.arguments.length === 2 &&
            isZeroLiteral(arg.arguments[0]) &&
            !isNumericLiteral(arg.arguments[1]);
          const isSuffixSlice = arg.arguments.length === 1 && !isNumericLiteral(arg.arguments[0]);
          if (isPrefixSlice || isSuffixSlice) {
            push(
              "set-from-sliced-prefix-in-loop",
              "high",
              node,
              `\`new Set(${arg.getText(sf)})\` rebuilds a \`Set\` from a dynamic array slice on every loop iteration, causing O(N^2) allocations and copies.`,
              "Index each element's position once in a `Map<T, number>` before the loop and check `positions.get(item) < bound` in O(1).",
            );
          }
        }
      }

      if (ts.isFunctionLike(node)) {
        const cbDepth = isIterCallback(node) ? loopDepth + 1 : 0;
        const cbLocals = cbDepth > 0 ? new Set(nextLocals) : new Set();
        if (cbDepth > 0) {
          for (const p of node.parameters) collectBoundNames(p.name, cbLocals);
        }
        ts.forEachChild(node, (c) => scanSetFromSlice(c, cbDepth, cbLocals));
      } else {
        ts.forEachChild(node, (c) => scanSetFromSlice(c, nextDepth, nextLocals));
      }
    };
    scanSetFromSlice(sf, 0, new Set());
  }

  // Rule 147: filter-nested-array-find (rollup/rollup #6534 f48508c7)
  // Calling `arrA.filter(x => ... arrB.find/some/findIndex(y => y.k === x.k))` inside an
  // enclosing loop performs O(L * N * M) repeated linear scans; precompute a Set of keys before
  // the loop for O(1) membership checks.
  if (
    sourceText.includes(".filter(") &&
    (sourceText.includes(".find(") ||
      sourceText.includes(".some(") ||
      sourceText.includes(".findIndex("))
  ) {
    const INNER_SCAN_METHODS = new Set(["find", "some", "findIndex"]);
    const hasEqualityCheck = (body) => {
      let found = false;
      const walk = (n) => {
        if (!n || found) return;
        if (
          ts.isBinaryExpression(n) &&
          (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
            n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
            n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
        ) {
          found = true;
          return;
        }
        if (ts.isFunctionLike(n)) return;
        ts.forEachChild(n, walk);
      };
      walk(body);
      return found;
    };

    const getRootIdentifier = (expr) => {
      let cur = expr;
      while (cur && ts.isPropertyAccessExpression(cur)) cur = cur.expression;
      return cur && ts.isIdentifier(cur) ? cur.text : null;
    };

    const collectBoundNames = (nameNode, out) => {
      if (!nameNode) return;
      if (ts.isIdentifier(nameNode)) {
        out.add(nameNode.text);
      } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
        for (const el of nameNode.elements) {
          if (ts.isBindingElement(el)) collectBoundNames(el.name, out);
        }
      }
    };

    const collectLoopLocalVars = (loopNode, out) => {
      if (ts.isForOfStatement(loopNode) || ts.isForInStatement(loopNode)) {
        if (ts.isVariableDeclarationList(loopNode.initializer)) {
          for (const d of loopNode.initializer.declarations) collectBoundNames(d.name, out);
        } else if (ts.isIdentifier(loopNode.initializer)) {
          out.add(loopNode.initializer.text);
        }
      } else if (ts.isForStatement(loopNode) && loopNode.initializer) {
        if (ts.isVariableDeclarationList(loopNode.initializer)) {
          for (const d of loopNode.initializer.declarations) collectBoundNames(d.name, out);
        }
      }
      if (loopNode.statement && ts.isBlock(loopNode.statement)) {
        for (const stmt of loopNode.statement.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const d of stmt.declarationList.declarations) collectBoundNames(d.name, out);
          }
        }
      }
    };

    const findNestedArrayScan = (filterBody, outerReceiverText, excludedRoots) => {
      let hit = null;
      const walk = (n) => {
        if (!n || hit) return;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          INNER_SCAN_METHODS.has(n.expression.name.text) &&
          n.arguments.length >= 1
        ) {
          const innerReceiver = n.expression.expression;
          const innerCb = n.arguments[0];
          const isStaticRef =
            ts.isIdentifier(innerReceiver) || ts.isPropertyAccessExpression(innerReceiver);
          const rootName = isStaticRef ? getRootIdentifier(innerReceiver) : null;
          if (
            isStaticRef &&
            (!rootName || !excludedRoots.has(rootName)) &&
            innerReceiver.getText(sf) !== outerReceiverText &&
            (ts.isArrowFunction(innerCb) || ts.isFunctionExpression(innerCb)) &&
            hasEqualityCheck(innerCb.body)
          ) {
            hit = {
              node: n,
              method: n.expression.name.text,
              innerReceiver: innerReceiver.getText(sf),
            };
            return;
          }
        }
        if (ts.isFunctionLike(n)) return;
        ts.forEachChild(n, walk);
      };
      walk(filterBody);
      return hit;
    };

    const scanFilterNestedFind = (node, loopDepth, loopLocals) => {
      if (!node) return;
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      const nextDepth = isLoop ? loopDepth + 1 : loopDepth;
      let nextLocals = loopLocals;
      if (isLoop) {
        nextLocals = new Set(loopLocals);
        collectLoopLocalVars(node, nextLocals);
      }

      if (
        loopDepth > 0 &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "filter" &&
        node.arguments.length >= 1
      ) {
        const cb = node.arguments[0];
        if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
          const excludedRoots = new Set(loopLocals);
          for (const p of cb.parameters) collectBoundNames(p.name, excludedRoots);
          const outerReceiverText = node.expression.expression.getText(sf);
          const hit = findNestedArrayScan(cb.body, outerReceiverText, excludedRoots);
          if (hit) {
            push(
              "filter-nested-array-find",
              "high",
              hit.node,
              `\`.filter(...)\` inside a loop linearly scans \`${hit.innerReceiver}.${hit.method}(...)\` on every element (O(L * N * M)).`,
              `Hoist a \`Set\` of keys from \`${hit.innerReceiver}\` before the outer loop and check \`set.has(...)\` in O(1).`,
            );
          }
        }
      }

      if (ts.isFunctionLike(node)) {
        ts.forEachChild(node, (c) => scanFilterNestedFind(c, 0, new Set()));
      } else {
        ts.forEachChild(node, (c) => scanFilterNestedFind(c, nextDepth, nextLocals));
      }
    };
    scanFilterNestedFind(sf, 0, new Set());
  }

  // Rule 148: process-report-getreport-without-exclude-network (rollup/rollup #6404 91b6dc4d)
  // Calling `process.report.getReport()` without setting `report.excludeNetwork = true` first
  // triggers synchronous blocking reverse-DNS (PTR) lookups on open TCP sockets (nodejs/node#55576).
  if (sourceText.includes("getReport(")) {
    const processReportAliases = new Set();
    const processAliases = new Set(["process"]);
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (spec === "process" || spec === "node:process") {
          const clause = stmt.importClause;
          if (clause?.name) processAliases.add(clause.name.text);
          if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              const orig = el.propertyName ? el.propertyName.text : el.name.text;
              if (orig === "report") processReportAliases.add(el.name.text);
            }
          }
        }
      }
    }

    const collectAliasesInScope = (node, pAliases, rAliases) => {
      if (!ts.isVariableDeclaration(node) || !node.initializer) return;
      const initText = node.initializer.getText(sf);
      if (ts.isObjectBindingPattern(node.name)) {
        const isProcessSource =
          pAliases.has(initText) || /require\(\s*['"](?:node:)?process['"]\s*\)/.test(initText);
        if (isProcessSource) {
          for (const el of node.name.elements) {
            const orig = el.propertyName ? el.propertyName.getText(sf) : el.name.getText(sf);
            if (orig === "report" && ts.isIdentifier(el.name)) {
              rAliases.add(el.name.text);
            }
          }
        }
      } else if (ts.isIdentifier(node.name)) {
        if (
          ts.isPropertyAccessExpression(node.initializer) &&
          node.initializer.name.text === "report" &&
          (pAliases.has(node.initializer.expression.getText(sf)) ||
            /require\(\s*['"](?:node:)?process['"]\s*\)/.test(
              node.initializer.expression.getText(sf),
            ))
        ) {
          rAliases.add(node.name.text);
        }
      }
    };

    const hasExcludeNetworkSetBefore = (scopeNode, callPos) => {
      let found = false;
      const walk = (n) => {
        if (!n || found) return;
        if (n.getStart(sf) >= callPos) return;
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(n.left) &&
          n.left.name.text === "excludeNetwork" &&
          n.right.kind === ts.SyntaxKind.TrueKeyword
        ) {
          found = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(scopeNode);
      return found;
    };

    const scanGetReport = (node, enclosingScope, pAliases, rAliases) => {
      if (!node) return;
      let curScope = enclosingScope;
      let curP = pAliases;
      let curR = rAliases;
      if (ts.isFunctionLike(node) || ts.isBlock(node)) {
        curScope = node;
        curP = new Set(pAliases);
        curR = new Set(rAliases);
      }
      collectAliasesInScope(node, curP, curR);

      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "getReport"
      ) {
        const recv = node.expression.expression;
        const isProcessReport =
          (ts.isIdentifier(recv) && curR.has(recv.text)) ||
          (ts.isPropertyAccessExpression(recv) &&
            recv.name.text === "report" &&
            (curP.has(recv.expression.getText(sf)) ||
              /require\(\s*['"](?:node:)?process['"]\s*\)/.test(recv.expression.getText(sf))));
        if (isProcessReport && !hasExcludeNetworkSetBefore(curScope, node.getStart(sf))) {
          push(
            "process-report-getreport-without-exclude-network",
            "high",
            node,
            "`process.report.getReport()` called without setting `report.excludeNetwork = true` first triggers blocking reverse-DNS (PTR) lookups on open TCP sockets.",
            "Set `report.excludeNetwork = true` before calling `report.getReport()` (and restore the previous value afterward).",
          );
        }
      }

      ts.forEachChild(node, (c) => scanGetReport(c, curScope, curP, curR));
    };
    scanGetReport(sf, sf, processAliases, processReportAliases);
  }

  // Rule 149: eager-object-create-collection-field (rollup/rollup #6698 1aa2f092)
  // Class instance fields initialized with `Object.create(null, { ... new Set()/Map() ... })`
  // eagerly allocate null-prototype objects, descriptor objects, and collections on every instance
  // even when the tracker is never populated.
  if (
    sourceText.includes("Object.create(") &&
    (sourceText.includes("new Set") || sourceText.includes("new Map"))
  ) {
    const unwrapExpr = (expr) => {
      let cur = expr;
      while (cur) {
        if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
        else if (ts.isAsExpression(cur) || ts.isTypeAssertionExpression(cur)) cur = cur.expression;
        else if (ts.isNonNullExpression(cur)) cur = cur.expression;
        else break;
      }
      return cur;
    };

    const containsCollectionNew = (node) => {
      let found = false;
      const walk = (n) => {
        if (!n || found) return;
        if (
          ts.isNewExpression(n) &&
          ts.isIdentifier(n.expression) &&
          (n.expression.text === "Set" || n.expression.text === "Map")
        ) {
          found = true;
          return;
        }
        if (ts.isFunctionLike(n)) return;
        ts.forEachChild(n, walk);
      };
      walk(node);
      return found;
    };

    const scanEagerField = (node) => {
      if (!node) return;
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        for (const member of node.members) {
          if (!ts.isPropertyDeclaration(member) || !member.initializer) continue;
          const isStatic = member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword);
          if (isStatic) continue;
          const init = unwrapExpr(member.initializer);
          if (
            init &&
            ts.isCallExpression(init) &&
            ts.isPropertyAccessExpression(init.expression) &&
            ts.isIdentifier(init.expression.expression) &&
            init.expression.expression.text === "Object" &&
            init.expression.name.text === "create" &&
            init.arguments.length >= 2 &&
            init.arguments[0].kind === ts.SyntaxKind.NullKeyword &&
            ts.isObjectLiteralExpression(init.arguments[1]) &&
            containsCollectionNew(init.arguments[1])
          ) {
            push(
              "eager-object-create-collection-field",
              "medium",
              member,
              `Class instance field \`${member.name.getText(sf)}\` eagerly allocates \`Object.create(null, { ... new Set/Map() })\` on every instance construction.`,
              `Initialize \`${member.name.getText(sf)}\` to \`null\` and allocate lazily on first write (\`this.${member.name.getText(sf)} ||= Object.create(...)\`).`,
            );
          }
        }
      }
      ts.forEachChild(node, scanEagerField);
    };
    scanEagerField(sf);
  }

  // Rule 150: repeated-wrapper-mutation-without-guard (rollup/rollup #5114 1d0c6be0)
  // A function that loops over keys and wraps `param[key] = wrap(param[key], ...)` in place
  // without an idempotency guard (`WeakSet.has(param)` or sentinel property check) stacks
  // redundant closures on repeated invocations (e.g., watch-mode rebuilds).
  if (sourceText.includes("for")) {
    const hasIdempotencyGuardOn = (fnBody, paramName) => {
      let guarded = false;
      const walk = (n) => {
        if (!n || guarded) return;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "has" &&
          n.arguments.length === 1 &&
          ts.isIdentifier(n.arguments[0]) &&
          n.arguments[0].text === paramName
        ) {
          guarded = true;
          return;
        }
        if (ts.isIfStatement(n)) {
          const condText = n.expression.getText(sf);
          const hasReturnInThen = (stmt) => {
            let ret = false;
            const w = (x) => {
              if (!x || ret) return;
              if (ts.isReturnStatement(x)) {
                ret = true;
                return;
              }
              if (ts.isFunctionLike(x)) return;
              ts.forEachChild(x, w);
            };
            w(stmt);
            return ret;
          };
          if (
            hasReturnInThen(n.thenStatement) &&
            (new RegExp(`\\b${paramName}\\s*(?:\\.|\\[)`).test(condText) ||
              new RegExp(`\\bin\\s+${paramName}\\b`).test(condText))
          ) {
            guarded = true;
            return;
          }
        }
        if (ts.isFunctionLike(n)) return;
        ts.forEachChild(n, walk);
      };
      walk(fnBody);
      return guarded;
    };

    const exprReferencesElement = (expr, paramName, keyText, aliasVars) => {
      let found = false;
      const walk = (n) => {
        if (!n || found) return;
        if (
          ts.isElementAccessExpression(n) &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === paramName &&
          n.argumentExpression?.getText(sf) === keyText
        ) {
          found = true;
          return;
        }
        if (ts.isIdentifier(n) && aliasVars.has(n.text)) {
          found = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(expr);
      return found;
    };

    const scanWrapperMutation = (node) => {
      if (!node) return;
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node)) &&
        node.body &&
        ts.isBlock(node.body) &&
        node.parameters.length >= 1
      ) {
        const isArrayTypeNode = (t) => {
          if (!t) return false;
          if (ts.isArrayTypeNode(t) || ts.isTupleTypeNode(t)) return true;
          if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName)) {
            return t.typeName.text === "Array" || t.typeName.text === "ReadonlyArray";
          }
          return false;
        };
        const paramNames = new Set();
        for (const p of node.parameters) {
          if (ts.isIdentifier(p.name) && !isArrayTypeNode(p.type)) paramNames.add(p.name.text);
        }
        if (paramNames.size > 0) {
          const flaggedParams = new Set();
          const walkBody = (n, inKeyLoop, aliasMap) => {
            if (!n) return;
            const isKeyLoop = ts.isForInStatement(n) || ts.isForOfStatement(n);
            const nextInLoop = inKeyLoop || isKeyLoop;
            const curAliases = isKeyLoop ? new Map() : aliasMap;

            if (
              nextInLoop &&
              ts.isVariableDeclaration(n) &&
              ts.isIdentifier(n.name) &&
              n.initializer &&
              ts.isElementAccessExpression(n.initializer) &&
              ts.isIdentifier(n.initializer.expression) &&
              paramNames.has(n.initializer.expression.text) &&
              n.initializer.argumentExpression
            ) {
              const pName = n.initializer.expression.text;
              const kText = n.initializer.argumentExpression.getText(sf);
              const mapKey = `${pName}[${kText}]`;
              let set = curAliases.get(mapKey);
              if (!set) {
                set = new Set();
                curAliases.set(mapKey, set);
              }
              set.add(n.name.text);
            }

            if (
              nextInLoop &&
              ts.isBinaryExpression(n) &&
              n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              ts.isElementAccessExpression(n.left) &&
              ts.isIdentifier(n.left.expression) &&
              paramNames.has(n.left.expression.text) &&
              n.left.argumentExpression
            ) {
              const pName = n.left.expression.text;
              const kText = n.left.argumentExpression.getText(sf);
              if (!flaggedParams.has(pName)) {
                const rhs = n.right;
                const aliases = curAliases.get(`${pName}[${kText}]`) ?? new Set();
                const isWrapCall =
                  ts.isCallExpression(rhs) &&
                  rhs.arguments.some((arg) => exprReferencesElement(arg, pName, kText, aliases));
                const isWrapFn =
                  (ts.isArrowFunction(rhs) || ts.isFunctionExpression(rhs)) &&
                  exprReferencesElement(rhs.body, pName, kText, aliases);
                if ((isWrapCall || isWrapFn) && !hasIdempotencyGuardOn(node.body, pName)) {
                  flaggedParams.add(pName);
                  push(
                    "repeated-wrapper-mutation-without-guard",
                    "medium",
                    n,
                    `Mutating \`${pName}[${kText}]\` in a loop by wrapping its existing value without an idempotency guard stacks nested wrappers on repeated calls.`,
                    `Guard the function with a \`WeakSet\` check or sentinel flag on \`${pName}\` (e.g. \`if (wrapped.has(${pName})) return ${pName}; wrapped.add(${pName});\`).`,
                  );
                }
              }
            }

            if (ts.isFunctionLike(n)) return;
            ts.forEachChild(n, (c) => walkBody(c, nextInLoop, curAliases));
          };
          ts.forEachChild(node.body, (c) => walkBody(c, false, new Map()));
        }
      }
      ts.forEachChild(node, scanWrapperMutation);
    };
    scanWrapperMutation(sf);
  }

  // Rule 151: linear-collision-probe-in-loop (rollup/rollup src/utils/exportNames.ts)
  // Resetting a counter to 0/1 inside an outer loop and linearly probing `while (used.has(name))`
  // before inserting `name` into `used` causes O(K^2) probes when K items share the same base name.
  if (sourceText.includes("while") && sourceText.includes(".has(")) {
    const extractHasCheck = (expr) => {
      let match = null;
      const walk = (n) => {
        if (!n || match) return;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          n.expression.name.text === "has" &&
          n.arguments.length === 1 &&
          ts.isIdentifier(n.arguments[0])
        ) {
          match = {
            collection: n.expression.expression.getText(sf),
            candidate: n.arguments[0].text,
          };
          return;
        }
        if (ts.isFunctionLike(n)) return;
        ts.forEachChild(n, walk);
      };
      walk(expr);
      return match;
    };

    const whileMutatesWithCounter = (whileBody, candidateName, resetCounters) => {
      let assignsCandidate = false;
      let incrementsCounter = null;
      const walk = (n) => {
        if (!n) return;
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(n.left) &&
          n.left.text === candidateName
        ) {
          assignsCandidate = true;
        }
        if (
          (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
          n.operator === ts.SyntaxKind.PlusPlusToken &&
          ts.isIdentifier(n.operand) &&
          resetCounters.has(n.operand.text)
        ) {
          incrementsCounter = n.operand.text;
        }
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken &&
          ts.isIdentifier(n.left) &&
          resetCounters.has(n.left.text)
        ) {
          incrementsCounter = n.left.text;
        }
        if (ts.isFunctionLike(n)) return;
        ts.forEachChild(n, walk);
      };
      walk(whileBody);
      return assignsCandidate && incrementsCounter ? incrementsCounter : null;
    };

    const loopInsertsCandidate = (loopBody, collectionText, candidateName) => {
      let inserted = false;
      const walk = (n) => {
        if (!n || inserted) return;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          (n.expression.name.text === "set" || n.expression.name.text === "add") &&
          n.expression.expression.getText(sf) === collectionText &&
          n.arguments.length >= 1 &&
          ts.isIdentifier(n.arguments[0]) &&
          n.arguments[0].text === candidateName
        ) {
          inserted = true;
          return;
        }
        if (ts.isFunctionLike(n)) return;
        ts.forEachChild(n, walk);
      };
      walk(loopBody);
      return inserted;
    };

    const scanLinearProbe = (node) => {
      if (!node) return;
      const isOuterLoop =
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);

      if (isOuterLoop && node.statement && ts.isBlock(node.statement)) {
        const resetCounters = new Set();
        for (const stmt of node.statement.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (
                ts.isIdentifier(decl.name) &&
                decl.initializer &&
                ts.isNumericLiteral(decl.initializer) &&
                (decl.initializer.text === "0" || decl.initializer.text === "1")
              ) {
                resetCounters.add(decl.name.text);
              }
            }
          }
          if (ts.isWhileStatement(stmt) && resetCounters.size > 0) {
            const hasCheck = extractHasCheck(stmt.expression);
            if (hasCheck) {
              const counter = whileMutatesWithCounter(
                stmt.statement,
                hasCheck.candidate,
                resetCounters,
              );
              if (
                counter &&
                loopInsertsCandidate(node.statement, hasCheck.collection, hasCheck.candidate)
              ) {
                push(
                  "linear-collision-probe-in-loop",
                  "high",
                  stmt,
                  `Resetting \`${counter}\` on every outer-loop iteration before \`while (${hasCheck.collection}.has(${hasCheck.candidate}))\` causes O(K^2) linear probing when K items collide on the same base name.`,
                  `Track the next suffix index per base name in a \`Map<string, number>\` outside the loop so each collision resolves in O(1).`,
                );
              }
            }
          }
        }
      }

      ts.forEachChild(node, scanLinearProbe);
    };
    scanLinearProbe(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 152: string-splice-rewrite-in-loop (Prettier #20322)
  // Flags `text = text.slice(0, start) + ... + text.slice(end)` (or `.substring`
  // / template literal) inside a loop on a string declared outside the loop,
  // which copies the entire string on every iteration (O(K * L)).
  // -------------------------------------------------------------------------
  if (sourceText.includes(".slice(") || sourceText.includes(".substring(")) {
    const unwrapParens147 = (expr) => {
      let cur = expr;
      while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
      return cur;
    };
    const isZeroNum147 = (expr) => {
      const e = unwrapParens147(expr);
      return Boolean(e && ts.isNumericLiteral(e) && Number(e.text) === 0);
    };
    const collectBound147 = (nameNode, set) => {
      if (!nameNode) return;
      if (ts.isIdentifier(nameNode)) {
        set.add(nameNode.text);
      } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
        for (const el of nameNode.elements) {
          if (ts.isBindingElement(el)) collectBound147(el.name, set);
        }
      }
    };
    const hasPrefixAndSuffixSlice = (rhs, varName) => {
      let hasPrefix = false;
      let hasSuffix = false;
      const walk = (n) => {
        if (!n || (hasPrefix && hasSuffix)) return;
        if (ts.isFunctionLike(n)) return;
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          (n.expression.name.text === "slice" || n.expression.name.text === "substring") &&
          ts.isIdentifier(n.expression.expression) &&
          n.expression.expression.text === varName
        ) {
          if (n.arguments.length === 2 && isZeroNum147(n.arguments[0])) {
            hasPrefix = true;
          } else if (n.arguments.length === 1) {
            hasSuffix = true;
          }
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(rhs);
      return hasPrefix && hasSuffix;
    };
    const isFollowedByExit147 = (assignNode) => {
      let cur = assignNode;
      while (cur && !ts.isExpressionStatement(cur)) cur = cur.parent;
      if (!cur || !cur.parent || !ts.isBlock(cur.parent)) return false;
      const stmts = cur.parent.statements;
      const idx = stmts.indexOf(cur);
      if (idx < 0 || idx + 1 >= stmts.length) return false;
      const next = stmts[idx + 1];
      return ts.isReturnStatement(next) || ts.isBreakStatement(next) || ts.isThrowStatement(next);
    };
    const scanStringSpliceRewrite = (node, loopDepth, loopLocals) => {
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      const nextDepth = isLoop ? loopDepth + 1 : loopDepth;
      let nextLocals = loopLocals;
      if (isLoop) {
        nextLocals = new Set(loopLocals);
        if (
          (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
          ts.isVariableDeclarationList(node.initializer)
        ) {
          for (const d of node.initializer.declarations) collectBound147(d.name, nextLocals);
        } else if (
          ts.isForStatement(node) &&
          node.initializer &&
          ts.isVariableDeclarationList(node.initializer)
        ) {
          for (const d of node.initializer.declarations) collectBound147(d.name, nextLocals);
        }
        if (node.statement && ts.isBlock(node.statement)) {
          for (const st of node.statement.statements) {
            if (ts.isVariableStatement(st)) {
              for (const d of st.declarationList.declarations) collectBound147(d.name, nextLocals);
            }
          }
        }
      }

      if (
        loopDepth > 0 &&
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left) &&
        !nextLocals.has(node.left.text)
      ) {
        const rhs = unwrapParens147(node.right);
        const isConcatOrTemplate =
          rhs &&
          ((ts.isBinaryExpression(rhs) && rhs.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
            ts.isTemplateExpression(rhs));
        if (
          isConcatOrTemplate &&
          hasPrefixAndSuffixSlice(rhs, node.left.text) &&
          !isFollowedByExit147(node)
        ) {
          push(
            "string-splice-rewrite-in-loop",
            "high",
            node,
            `\`${node.left.text} = ${node.left.text}.slice(0, ...) + ... + ${node.left.text}.slice(...)\` copies the full string on every loop iteration, causing O(K * L) work.`,
            "Accumulate segments with a moving cursor (`result += text.slice(prevEnd, start) + replacement; prevEnd = end`) and append `text.slice(prevEnd)` once after the loop.",
          );
        }
      }

      if (ts.isFunctionLike(node)) {
        ts.forEachChild(node, (c) => scanStringSpliceRewrite(c, 0, new Set()));
      } else {
        ts.forEachChild(node, (c) => scanStringSpliceRewrite(c, nextDepth, nextLocals));
      }
    };
    scanStringSpliceRewrite(sf, 0, new Set());
  }

  // -------------------------------------------------------------------------
  // Rule 153: array-join-in-push-loop (Prettier #18342)
  // Flags `arr.join(...)` inside a loop on an array declared outside the loop
  // that also receives `.push(...)` / `.unshift(...)` in the same loop (outside
  // exit branches), causing O(N^2) repeated flattening of accumulated chunks.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes(".join(") &&
    (sourceText.includes(".push(") || sourceText.includes(".unshift("))
  ) {
    const collectBound148 = (nameNode, set) => {
      if (!nameNode) return;
      if (ts.isIdentifier(nameNode)) {
        set.add(nameNode.text);
      } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
        for (const el of nameNode.elements) {
          if (ts.isBindingElement(el)) collectBound148(el.name, set);
        }
      }
    };
    const isInExitOrResetBranch148 = (callNode, loopNode, recv) => {
      // If `const text = arr.join(...)`, track `text` so `arr = [text]` is NOT treated as a fresh reset.
      let joinVarName = null;
      if (
        callNode.parent &&
        ts.isVariableDeclaration(callNode.parent) &&
        ts.isIdentifier(callNode.parent.name)
      ) {
        joinVarName = callNode.parent.name.text;
      }
      const refsJoinedResult = (expr) => {
        let found = false;
        const walk = (n) => {
          if (!n || found) return;
          if (n === callNode) {
            found = true;
            return;
          }
          if (joinVarName && ts.isIdentifier(n) && n.text === joinVarName) {
            found = true;
            return;
          }
          ts.forEachChild(n, walk);
        };
        walk(expr);
        return found;
      };
      const hasFreshReset = (blockNode) => {
        let found = false;
        const walk = (n) => {
          if (!n || found || ts.isFunctionLike(n)) return;
          if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            // `arr = []` or `arr = [freshItem]` (not referencing the joined string)
            if (
              ts.isIdentifier(n.left) &&
              n.left.text === recv &&
              ts.isArrayLiteralExpression(n.right) &&
              !refsJoinedResult(n.right)
            ) {
              found = true;
              return;
            }
            // `arr.length = 0`
            if (
              ts.isPropertyAccessExpression(n.left) &&
              ts.isIdentifier(n.left.expression) &&
              n.left.expression.text === recv &&
              n.left.name.text === "length" &&
              ts.isNumericLiteral(n.right) &&
              Number(n.right.text) === 0
            ) {
              found = true;
              return;
            }
          }
          // `arr.splice(0)` or `arr.splice(0, arr.length)`
          if (
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            ts.isIdentifier(n.expression.expression) &&
            n.expression.expression.text === recv &&
            n.expression.name.text === "splice" &&
            n.arguments.length >= 1 &&
            ts.isNumericLiteral(n.arguments[0]) &&
            Number(n.arguments[0].text) === 0 &&
            (n.arguments.length === 1 ||
              (n.arguments.length === 2 &&
                ts.isPropertyAccessExpression(n.arguments[1]) &&
                n.arguments[1].name.text === "length"))
          ) {
            found = true;
            return;
          }
          ts.forEachChild(n, walk);
        };
        walk(blockNode);
        return found;
      };
      if (hasFreshReset(loopNode.statement)) {
        return true;
      }
      let cur = callNode;
      while (cur && cur !== loopNode) {
        if (ts.isReturnStatement(cur) || ts.isThrowStatement(cur) || ts.isBreakStatement(cur)) {
          return true;
        }
        if (ts.isBlock(cur) && cur.statements.length > 0) {
          const last = cur.statements[cur.statements.length - 1];
          if (
            ts.isReturnStatement(last) ||
            ts.isThrowStatement(last) ||
            ts.isBreakStatement(last)
          ) {
            return true;
          }
          if (hasFreshReset(cur)) {
            return true;
          }
        }
        cur = cur.parent;
      }
      return false;
    };
    const scanArrayJoinInPushLoop = (node, outerLocals) => {
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      if (isLoop) {
        const bodyLocals = new Set(outerLocals);
        if (
          (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
          ts.isVariableDeclarationList(node.initializer)
        ) {
          for (const d of node.initializer.declarations) collectBound148(d.name, bodyLocals);
        } else if (
          ts.isForStatement(node) &&
          node.initializer &&
          ts.isVariableDeclarationList(node.initializer)
        ) {
          for (const d of node.initializer.declarations) collectBound148(d.name, bodyLocals);
        }
        const pushedNames = new Set();
        const joinCalls = [];
        const declaredInBody = new Set();
        const inspectBody = (c) => {
          if (!c) return;
          if (ts.isFunctionLike(c)) return;
          if (ts.isVariableDeclaration(c)) {
            collectBound148(c.name, declaredInBody);
          }
          if (
            ts.isCallExpression(c) &&
            ts.isPropertyAccessExpression(c.expression) &&
            ts.isIdentifier(c.expression.expression)
          ) {
            const recv = c.expression.expression.text;
            const meth = c.expression.name.text;
            if (meth === "push" || meth === "unshift") {
              pushedNames.add(recv);
            } else if (meth === "join") {
              joinCalls.push({ node: c, recv });
            }
          }
          ts.forEachChild(c, inspectBody);
        };
        inspectBody(node.statement);
        for (const { node: joinNode, recv } of joinCalls) {
          if (
            pushedNames.has(recv) &&
            !declaredInBody.has(recv) &&
            !bodyLocals.has(recv) &&
            !isInExitOrResetBranch148(joinNode, node, recv)
          ) {
            push(
              "array-join-in-push-loop",
              "high",
              joinNode,
              `\`${recv}.join(...)\` inside a loop that pushes to \`${recv}\` repeatedly flattens all accumulated chunks, degrading O(N) output building to O(N^2).`,
              `Accumulate directly into a string (\`output += chunk\`) or track \`totalLength\` incrementally instead of calling \`${recv}.join(...)\` inside the loop.`,
            );
          }
        }
      }
      ts.forEachChild(node, (c) => scanArrayJoinInPushLoop(c, outerLocals));
    };
    scanArrayJoinInPushLoop(sf, new Set());
  }

  // -------------------------------------------------------------------------
  // Rule 154: slice-trim-ends-starts-check (Prettier #18774)
  // Flags `text.slice(0, dynamicEnd).trimEnd().endsWith(...)` or
  // `text.slice(dynamicStart).trimStart().startsWith(...)` (also `.substring`/`.trim`),
  // which allocates two up-to-O(L) substrings just to inspect adjacent characters.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes(".endsWith(") || sourceText.includes(".startsWith(")) &&
    (sourceText.includes(".trimEnd(") ||
      sourceText.includes(".trimStart(") ||
      sourceText.includes(".trim(")) &&
    (sourceText.includes(".slice(") || sourceText.includes(".substring("))
  ) {
    const unwrapParens149 = (expr) => {
      let cur = expr;
      while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
      return cur;
    };
    const isSmallConstNum149 = (expr) => {
      const e = unwrapParens149(expr);
      return Boolean(e && ts.isNumericLiteral(e));
    };
    const isZeroNum149 = (expr) => {
      const e = unwrapParens149(expr);
      return Boolean(e && ts.isNumericLiteral(e) && Number(e.text) === 0);
    };
    const scanSliceTrimCheck = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === "endsWith" || node.expression.name.text === "startsWith")
      ) {
        const trimCall = unwrapParens149(node.expression.expression);
        if (
          trimCall &&
          ts.isCallExpression(trimCall) &&
          ts.isPropertyAccessExpression(trimCall.expression) &&
          (trimCall.expression.name.text === "trimEnd" ||
            trimCall.expression.name.text === "trimStart" ||
            trimCall.expression.name.text === "trim")
        ) {
          const sliceCall = unwrapParens149(trimCall.expression.expression);
          if (
            sliceCall &&
            ts.isCallExpression(sliceCall) &&
            ts.isPropertyAccessExpression(sliceCall.expression) &&
            (sliceCall.expression.name.text === "slice" ||
              sliceCall.expression.name.text === "substring")
          ) {
            const isDynamicPrefix =
              sliceCall.arguments.length === 2 &&
              isZeroNum149(sliceCall.arguments[0]) &&
              !isSmallConstNum149(sliceCall.arguments[1]);
            const isDynamicSuffix =
              sliceCall.arguments.length === 1 && !isSmallConstNum149(sliceCall.arguments[0]);
            if (isDynamicPrefix || isDynamicSuffix) {
              push(
                "slice-trim-ends-starts-check",
                "high",
                node,
                `\`${sliceCall.getText(sf)}.${trimCall.expression.name.text}().${node.expression.name.text}(...)\` allocates two O(L) substrings just to check adjacent non-whitespace characters.`,
                "Scan backwards/forwards from the offset with `charCodeAt` skipping whitespace and compare at that index with zero substring allocations.",
              );
            }
          }
        }
      }
      ts.forEachChild(node, scanSliceTrimCheck);
    };
    scanSliceTrimCheck(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 155: map-then-reduce-string-concat (Prettier #17972)
  // Flags `arr.map(...).reduce((acc, item, ...) => ..., "")` where an
  // intermediate mapped array is allocated solely to concatenate a string.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".map(") && sourceText.includes(".reduce(")) {
    const unwrapParens150 = (expr) => {
      let cur = expr;
      while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
      return cur;
    };
    const scanMapReduceString = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "reduce" &&
        node.arguments.length === 2
      ) {
        const initArg = unwrapParens150(node.arguments[1]);
        const isStringInit =
          initArg && (ts.isStringLiteral(initArg) || ts.isNoSubstitutionTemplateLiteral(initArg));
        const mapCall = unwrapParens150(node.expression.expression);
        if (
          isStringInit &&
          mapCall &&
          ts.isCallExpression(mapCall) &&
          ts.isPropertyAccessExpression(mapCall.expression) &&
          mapCall.expression.name.text === "map" &&
          mapCall.arguments.length >= 1
        ) {
          push(
            "map-then-reduce-string-concat",
            "medium",
            node,
            '`arr.map(...).reduce(..., "")` allocates an intermediate array and runs two closure chains just to concatenate a string.',
            'Accumulate directly into `let result = ""` in a single `for` loop (or use `.join(...)` when joining with a constant separator).',
          );
        }
      }
      ts.forEachChild(node, scanMapReduceString);
    };
    scanMapReduceString(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 156: split-length-presence-check (Prettier string/formatter pattern)
  // Flags `str.split(nonEmptyLiteral).length > 1` / `>= 2` / `=== 1` / `!== 1` /
  // `< 2`, which allocates an O(N) array of substrings just to test `str.includes(sep)`.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".split(") && sourceText.includes(".length")) {
    const unwrapParens151 = (expr) => {
      let cur = expr;
      while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
      return cur;
    };
    const isSplitLengthOnLiteral = (expr) => {
      const e = unwrapParens151(expr);
      if (!e || !ts.isPropertyAccessExpression(e) || e.name.text !== "length") return null;
      const call = unwrapParens151(e.expression);
      if (
        !call ||
        !ts.isCallExpression(call) ||
        !ts.isPropertyAccessExpression(call.expression) ||
        call.expression.name.text !== "split" ||
        call.arguments.length !== 1
      ) {
        return null;
      }
      const sep = unwrapParens151(call.arguments[0]);
      if (
        sep &&
        (ts.isStringLiteral(sep) || ts.isNoSubstitutionTemplateLiteral(sep)) &&
        sep.text.length >= 1
      ) {
        return { call, sepText: sep.text };
      }
      return null;
    };
    const getNumericVal151 = (expr) => {
      const e = unwrapParens151(expr);
      if (e && ts.isNumericLiteral(e)) return Number(e.text);
      return null;
    };
    const scanSplitLengthPresence = (node) => {
      if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.kind;
        const leftSplit = isSplitLengthOnLiteral(node.left);
        const rightNum = getNumericVal151(node.right);
        const rightSplit = !leftSplit ? isSplitLengthOnLiteral(node.right) : null;
        const leftNum = rightSplit ? getNumericVal151(node.left) : null;

        let matched = false;
        let info = null;
        if (leftSplit && rightNum !== null) {
          if (
            (rightNum === 1 &&
              (op === ts.SyntaxKind.GreaterThanToken ||
                op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
                op === ts.SyntaxKind.EqualsEqualsToken ||
                op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
                op === ts.SyntaxKind.ExclamationEqualsToken ||
                op === ts.SyntaxKind.LessThanEqualsToken)) ||
            (rightNum === 2 &&
              (op === ts.SyntaxKind.GreaterThanEqualsToken || op === ts.SyntaxKind.LessThanToken))
          ) {
            matched = true;
            info = leftSplit;
          }
        } else if (rightSplit && leftNum !== null) {
          if (
            (leftNum === 1 &&
              (op === ts.SyntaxKind.LessThanToken ||
                op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
                op === ts.SyntaxKind.EqualsEqualsToken ||
                op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
                op === ts.SyntaxKind.ExclamationEqualsToken ||
                op === ts.SyntaxKind.GreaterThanEqualsToken)) ||
            (leftNum === 2 &&
              (op === ts.SyntaxKind.LessThanEqualsToken || op === ts.SyntaxKind.GreaterThanToken))
          ) {
            matched = true;
            info = rightSplit;
          }
        }
        if (matched && info) {
          push(
            "split-length-presence-check",
            "medium",
            node,
            `\`${node.getText(sf)}\` allocates an array of every split substring just to check whether ${JSON.stringify(info.sepText)} occurs in the string.`,
            `Use \`includes(${JSON.stringify(info.sepText)})\` (or \`!includes(${JSON.stringify(info.sepText)})\`) for O(1) allocation and early exit on the first match.`,
          );
        }
      }
      ts.forEachChild(node, scanSplitLengthPresence);
    };
    scanSplitLengthPresence(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 157: wildcard-regex-uncollapsed-star (VS Code #353915)
  // Flags `.replace(/\*/g, ".*")`, `.replace(/\[\*\]/g, ".*")`, and
  // `.replaceAll("*", ".*")` which turn repeated `*` wildcards into `.*.*.*`
  // causing catastrophic exponential ReDoS backtracking.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes(".replace(") || sourceText.includes(".replaceAll(")) &&
    sourceText.includes(".*")
  ) {
    const WILDCARD_REPL_TARGETS = new Set([".*", ".*?", "(.*)", "(.*?)"]);
    const scanWildcardStar = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === "replace" || node.expression.name.text === "replaceAll") &&
        node.arguments.length === 2
      ) {
        const arg0 = node.arguments[0];
        const arg1 = node.arguments[1];
        const isDotStarTarget =
          (ts.isStringLiteral(arg1) || ts.isNoSubstitutionTemplateLiteral(arg1)) &&
          WILDCARD_REPL_TARGETS.has(arg1.text);
        if (isDotStarTarget) {
          let uncollapsed = false;
          if (ts.isRegularExpressionLiteral(arg0)) {
            const raw = arg0.text;
            const lastSlash = raw.lastIndexOf("/");
            const pattern = raw.slice(1, lastSlash);
            const flags = raw.slice(lastSlash + 1);
            if (
              flags.includes("g") &&
              (pattern === "\\*" || pattern === "[\\*]" || pattern === "[*]")
            ) {
              uncollapsed = true;
            }
          } else if (
            node.expression.name.text === "replaceAll" &&
            (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) &&
            arg0.text === "*"
          ) {
            uncollapsed = true;
          }
          if (uncollapsed) {
            push(
              "wildcard-regex-uncollapsed-star",
              "high",
              node,
              `\`${node.getText(sf)}\` replaces each \`*\` individually with \`${arg1.text}\`, turning repeated asterisks into catastrophic ReDoS backtracking (\`.*.*.*\`).`,
              `Collapse consecutive wildcards first with \`.replace(/\\*+/g, ${JSON.stringify(arg1.text)})\` so runs of \`*\` compile to a single wildcard.`,
            );
          }
        }
      }
      ts.forEachChild(node, scanWildcardStar);
    };
    scanWildcardStar(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 158: object-keys-sort-equality (VS Code #354610)
  // Flags sorting two object key arrays in an equality/comparison predicate
  // (`Object.keys(a).sort()` + `Object.keys(b).sort()`, or two `for..in`
  // key arrays both `.sort()`ed) instead of O(k) key-membership lookup.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes(".sort(") &&
    (sourceText.includes("Object.keys(") || sourceText.includes(" in "))
  ) {
    const SERIALIZER_FN_RE =
      /(?:serializ|canon|stringify|hash|stable|format|dump|encode|normalize)/i;
    const isObjectKeysCall = (expr) =>
      ts.isCallExpression(expr) &&
      ts.isPropertyAccessExpression(expr.expression) &&
      ts.isIdentifier(expr.expression.expression) &&
      expr.expression.expression.text === "Object" &&
      expr.expression.name.text === "keys" &&
      expr.arguments.length === 1;

    const scanObjectKeysSortEq = (node) => {
      if (ts.isFunctionLike(node) && node.body && ts.isBlock(node.body)) {
        const fnName =
          node.name && ts.isIdentifier(node.name)
            ? node.name.text
            : ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
              ? node.parent.name.text
              : "";
        if (!SERIALIZER_FN_RE.test(fnName)) {
          const keyVars = new Set();
          const sortCalls = [];
          let hasBoolReturn = false;

          const inspectBody = (n) => {
            if (n !== node && (ts.isFunctionLike(n) || ts.isClassLike(n))) return;
            if (ts.isReturnStatement(n) && n.expression) {
              if (
                n.expression.kind === ts.SyntaxKind.FalseKeyword ||
                n.expression.kind === ts.SyntaxKind.TrueKeyword
              ) {
                hasBoolReturn = true;
              }
            }
            if (
              ts.isVariableDeclaration(n) &&
              ts.isIdentifier(n.name) &&
              n.initializer &&
              isObjectKeysCall(n.initializer)
            ) {
              keyVars.add(n.name.text);
            }
            if (ts.isForInStatement(n)) {
              const findPush = (sub) => {
                if (sub !== n && (ts.isFunctionLike(sub) || ts.isClassLike(sub))) return;
                if (
                  ts.isCallExpression(sub) &&
                  ts.isPropertyAccessExpression(sub.expression) &&
                  sub.expression.name.text === "push" &&
                  ts.isIdentifier(sub.expression.expression)
                ) {
                  keyVars.add(sub.expression.expression.text);
                }
                ts.forEachChild(sub, findPush);
              };
              findPush(n.statement);
            }
            if (
              ts.isCallExpression(n) &&
              ts.isPropertyAccessExpression(n.expression) &&
              n.expression.name.text === "sort" &&
              n.arguments.length === 0
            ) {
              const recv = n.expression.expression;
              if (isObjectKeysCall(recv) || (ts.isIdentifier(recv) && keyVars.has(recv.text))) {
                sortCalls.push(n);
              }
            }
            ts.forEachChild(n, inspectBody);
          };
          inspectBody(node.body);

          if (hasBoolReturn && sortCalls.length >= 2) {
            push(
              "object-keys-sort-equality",
              "medium",
              sortCalls[0],
              "Sorting both objects' key arrays inside an equality check does O(k log k) sorting and extra allocations on every comparison.",
              "Compare key counts and check membership directly via `Object.prototype.hasOwnProperty.call` (or build a `Set` only if key order diverges) in O(k) time.",
            );
          }
        }
      }
      ts.forEachChild(node, scanObjectKeysSortEq);
    };
    scanObjectKeysSortEq(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 159: string-concat-scan-in-loop (VS Code #353673)
  // Flags loops that append to a string accumulator (`acc += chunk`) and then
  // scan the growing string with `.includes(...)` / `.endsWith(...)` /
  // `.indexOf(...)` / `.lastIndexOf(...)` without resetting/slicing `acc`,
  // forcing V8 ConsString flattening on every iteration (O(n^2)).
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes("+=") || sourceText.includes(" + ")) &&
    (sourceText.includes(".includes(") ||
      sourceText.includes(".endsWith(") ||
      sourceText.includes(".indexOf(") ||
      sourceText.includes(".lastIndexOf("))
  ) {
    const FLAT_SCAN_METHODS = new Set(["includes", "endsWith", "indexOf", "lastIndexOf"]);
    const isLoopNode159 = (n) =>
      ts.isForStatement(n) ||
      ts.isForOfStatement(n) ||
      ts.isForInStatement(n) ||
      ts.isWhileStatement(n) ||
      ts.isDoStatement(n);

    const scanStringConcatLoop = (node) => {
      if (isLoopNode159(node)) {
        const appendedVars = new Set();
        const resetVars = new Set();
        const scanCalls = [];

        const inspectLoop = (n) => {
          if (n !== node && (ts.isFunctionLike(n) || ts.isClassLike(n))) return;
          if (ts.isBinaryExpression(n)) {
            if (n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && ts.isIdentifier(n.left)) {
              appendedVars.add(n.left.text);
            } else if (
              n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              ts.isIdentifier(n.left)
            ) {
              // Plain reassignment (e.g. `buf = buf.slice(idx + 1)` or `buf = ""`) resets/bounds the string.
              const isSelfConcat =
                ts.isBinaryExpression(n.right) &&
                n.right.operatorToken.kind === ts.SyntaxKind.PlusToken &&
                ts.isIdentifier(n.right.left) &&
                n.right.left.text === n.left.text;
              if (isSelfConcat) {
                appendedVars.add(n.left.text);
              } else {
                resetVars.add(n.left.text);
              }
            }
          }
          if (
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            FLAT_SCAN_METHODS.has(n.expression.name.text) &&
            ts.isIdentifier(n.expression.expression) &&
            n.arguments.length >= 1 &&
            (ts.isStringLiteral(n.arguments[0]) ||
              ts.isNoSubstitutionTemplateLiteral(n.arguments[0]))
          ) {
            scanCalls.push({
              node: n,
              varName: n.expression.expression.text,
              method: n.expression.name.text,
            });
          }
          ts.forEachChild(n, inspectLoop);
        };
        inspectLoop(node.statement);

        const reported = new Set();
        for (const sc of scanCalls) {
          if (
            appendedVars.has(sc.varName) &&
            !resetVars.has(sc.varName) &&
            !reported.has(sc.varName)
          ) {
            reported.add(sc.varName);
            push(
              "string-concat-scan-in-loop",
              "high",
              sc.node,
              `Calling \`${sc.varName}.${sc.method}(...)\` inside a loop that grows \`${sc.varName}\` via \`+=\` forces V8 to flatten the ConsString on every iteration (O(n^2)).`,
              "Inspect the newly appended chunk (or track boolean flags / last-chunk suffix incrementally) instead of rescanning the accumulated string each iteration.",
            );
          }
        }
      }
      ts.forEachChild(node, scanStringConcatLoop);
    };
    scanStringConcatLoop(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 160: derived-observable-event-subscription (VS Code #354007 / #354222)
  // Flags creating `observableFromEvent`, `observableSignalFromEvent`, or
  // `addEventListener` directly inside a `derived` / `derivedOpts` /
  // `derivedWithStore` callback, causing subscription churn or leaks on every
  // reactive recomputation.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("derived") &&
    (sourceText.includes("observableFromEvent") ||
      sourceText.includes("observableSignalFromEvent") ||
      sourceText.includes("addEventListener"))
  ) {
    const DERIVED_FNS = new Set([
      "derived",
      "derivedOpts",
      "derivedWithStore",
      "derivedDisposable",
    ]);
    const EVENT_SUB_FNS = new Set(["observableFromEvent", "observableSignalFromEvent"]);

    const scanDerivedSub = (node) => {
      if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const calleeName = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression)
            ? node.expression.name.text
            : "";
        if (DERIVED_FNS.has(calleeName)) {
          const cb = node.arguments.find(
            (a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a),
          );
          if (cb && cb.body) {
            const inspectDerivedBody = (n) => {
              if (n !== cb && (ts.isFunctionLike(n) || ts.isClassLike(n))) return;
              if (ts.isCallExpression(n)) {
                const subName = ts.isIdentifier(n.expression)
                  ? n.expression.text
                  : ts.isPropertyAccessExpression(n.expression)
                    ? n.expression.name.text
                    : "";
                if (EVENT_SUB_FNS.has(subName) || subName === "addEventListener") {
                  push(
                    "derived-observable-event-subscription",
                    "high",
                    n,
                    `Calling \`${subName}(...)\` inside \`${calleeName}(...)\` tears down and re-subscribes (or leaks listeners) on every reactive recomputation.`,
                    "Hoist the event-backed observable outside `derived(...)` (e.g. as a class field or module-level signal) and read it via `reader` inside `derived`.",
                  );
                }
              }
              ts.forEachChild(n, inspectDerivedBody);
            };
            inspectDerivedBody(cb.body);
          }
        }
      }
      ts.forEachChild(node, scanDerivedSub);
    };
    scanDerivedSub(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 161: unreleased-private-map-cache (VS Code #352273)
  // Flags long-lived classes with a private `ResourceMap` or `*cache*`/`*memo*`
  // `Map` field that `.set()`s entries in a method but never calls `.delete()`,
  // `.clear()`, checks `.size` for eviction, or exposes the map for cleanup.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("new ") &&
    (sourceText.includes("Map(") || sourceText.includes("Map<")) &&
    sourceText.includes(".set(")
  ) {
    const CACHE_FIELD_RE = /(?:cache|memo)/i;
    const LONG_LIVED_CLASS_RE =
      /(?:Service|Provider|Controller|Manager|Contribution|Registry|Widget|Model|Editor|View|Store|Host|Engine|Client)$/i;

    const scanUnreleasedMapCache = (node) => {
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        const className = node.name && ts.isIdentifier(node.name) ? node.name.text : "";
        const extendsDisposable = Boolean(
          node.heritageClauses?.some((hc) =>
            hc.types.some((t) => /Disposable/i.test(t.expression.getText(sf))),
          ),
        );
        const hasDisposeMethod = node.members.some(
          (m) =>
            ts.isMethodDeclaration(m) &&
            m.name &&
            ts.isIdentifier(m.name) &&
            m.name.text === "dispose",
        );
        const isLongLivedClass =
          extendsDisposable || hasDisposeMethod || LONG_LIVED_CLASS_RE.test(className);

        const candidates = new Map();
        for (const member of node.members) {
          if (!ts.isPropertyDeclaration(member) || !member.initializer) continue;
          const isStatic = Boolean(
            member.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.StaticKeyword),
          );
          if (isStatic) continue;
          const isPrivate =
            ts.isPrivateIdentifier(member.name) ||
            Boolean(member.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.PrivateKeyword));
          if (!isPrivate) continue;
          const fieldName = member.name.getText(sf);
          if (!ts.isNewExpression(member.initializer)) continue;
          const ctorText = member.initializer.expression.getText(sf);
          const isResourceMap = /(?:^|\.)ResourceMap$/.test(ctorText);
          const isPlainMap = /(?:^|\.)Map$/.test(ctorText);
          if (!isResourceMap && !(isPlainMap && CACHE_FIELD_RE.test(fieldName))) continue;
          if (!isResourceMap && !isLongLivedClass) continue;
          candidates.set(fieldName, {
            node: member,
            ctorText,
            setInMethod: false,
            hasEvictionOrEscape: false,
          });
        }

        if (candidates.size > 0) {
          const inspectClassMember = (member, inConstructor) => {
            const walk = (n) => {
              if (
                ts.isPropertyAccessExpression(n) &&
                n.expression.kind === ts.SyntaxKind.ThisKeyword
              ) {
                const fname = n.name.getText(sf);
                const info = candidates.get(fname);
                if (info) {
                  const parent = n.parent;
                  if (ts.isPropertyAccessExpression(parent) && parent.expression === n) {
                    const prop = parent.name.text;
                    if (prop === "set" && !inConstructor) {
                      info.setInMethod = true;
                    } else if (prop === "delete" || prop === "clear" || prop === "size") {
                      info.hasEvictionOrEscape = true;
                    }
                  } else if (
                    ts.isBinaryExpression(parent) &&
                    parent.left === n &&
                    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
                  ) {
                    info.hasEvictionOrEscape = true;
                  } else if (
                    ts.isReturnStatement(parent) ||
                    (ts.isCallExpression(parent) && parent.arguments.includes(n))
                  ) {
                    info.hasEvictionOrEscape = true;
                  }
                }
              }
              ts.forEachChild(n, walk);
            };
            walk(member);
          };

          for (const member of node.members) {
            if (ts.isPropertyDeclaration(member) && candidates.has(member.name.getText(sf))) {
              continue;
            }
            inspectClassMember(member, ts.isConstructorDeclaration(member));
          }

          for (const [fname, info] of candidates.entries()) {
            if (info.setInMethod && !info.hasEvictionOrEscape) {
              push(
                "unreleased-private-map-cache",
                "high",
                info.node,
                `Private cache field \`${fname}\` (\`new ${info.ctorText}()\`) inserts entries via \`.set()\` but never calls \`.delete()\`, \`.clear()\`, or bounds \`.size\`, retaining closed resources indefinitely.`,
                "Evict entries on resource/model close or disposal (and call `.clear()` in `dispose()`), or bound cache size / use a `WeakMap` keyed by object lifetime.",
              );
            }
          }
        }
      }
      ts.forEachChild(node, scanUnreleasedMapCache);
    };
    scanUnreleasedMapCache(sf);
  }

  /**
   * Rule 162: filter-predicate-at-last (VS Code #354251, chatModel.ts)
   * Flags `<expr>.filter(fn).at(-1)` / `.at(0)` / `[0]` when `fn` is a predicate callback
   * (arrow or function expression), which allocates an entire filtered array and scans
   * every element just to retrieve the last or first match instead of `findLast(fn)` / `find(fn)`.
   */
  if (
    sourceText.includes(".filter(") &&
    (sourceText.includes(".at(") || sourceText.includes(")[0]"))
  ) {
    const scanFilterAtLast = (node) => {
      let filterCall = null;
      let wantLast = false;
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "at" &&
        node.arguments.length === 1 &&
        ts.isCallExpression(node.expression.expression) &&
        ts.isPropertyAccessExpression(node.expression.expression.expression) &&
        node.expression.expression.expression.name.text === "filter" &&
        node.expression.expression.arguments.length === 1
      ) {
        const idxArg = node.arguments[0];
        if (
          ts.isPrefixUnaryExpression(idxArg) &&
          idxArg.operator === ts.SyntaxKind.MinusToken &&
          ts.isNumericLiteral(idxArg.operand) &&
          Number(idxArg.operand.text) === 1
        ) {
          filterCall = node.expression.expression;
          wantLast = true;
        } else if (ts.isNumericLiteral(idxArg) && Number(idxArg.text) === 0) {
          filterCall = node.expression.expression;
          wantLast = false;
        }
      } else if (
        ts.isElementAccessExpression(node) &&
        node.argumentExpression &&
        ts.isNumericLiteral(node.argumentExpression) &&
        Number(node.argumentExpression.text) === 0 &&
        ts.isCallExpression(node.expression) &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === "filter" &&
        node.expression.arguments.length === 1
      ) {
        filterCall = node.expression;
        wantLast = false;
      }

      if (filterCall) {
        const pred = filterCall.arguments[0];
        if (ts.isArrowFunction(pred) || ts.isFunctionExpression(pred)) {
          const replacement = wantLast ? "findLast(fn)" : "find(fn)";
          push(
            "filter-predicate-at-last",
            "medium",
            node,
            `\`${node.getText(sf).slice(0, 90)}\` allocates a full filtered array and scans every element just to take the ${wantLast ? "last" : "first"} match.`,
            `Use \`${replacement}\` (or \`findLastIndex(fn)\`) for O(1) allocation and early exit.`,
          );
        }
      }
      ts.forEachChild(node, scanFilterAtLast);
    };
    scanFilterAtLast(sf);
  }

  /**
   * Rule 163: slice-before-predicate-search (VS Code #354251, chatModel.ts / chatProgressContentPart.ts)
   * Flags `<arr>.slice().<search>(fn)` (always redundant full copy) and `<arr>.slice(start[, end]).<search>(fn)`
   * inside loops (quadratic O(N^2) suffix/prefix array copies during streaming or diffing), where
   * `<search>` is `some`, `every`, `find`, `findIndex`, `findLast`, or `findLastIndex`.
   */
  if (
    sourceText.includes(".slice(") &&
    /\.(?:some|every|find|findIndex|findLast|findLastIndex)\s*\(/.test(sourceText)
  ) {
    const SLICE_PRED_METHODS = new Set([
      "some",
      "every",
      "find",
      "findIndex",
      "findLast",
      "findLastIndex",
    ]);
    const scanSliceBeforeSearch = (node, inLoop) => {
      const nextInLoop =
        inLoop ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);

      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        SLICE_PRED_METHODS.has(node.expression.name.text) &&
        node.arguments.length >= 1 &&
        ts.isCallExpression(node.expression.expression) &&
        ts.isPropertyAccessExpression(node.expression.expression.expression) &&
        node.expression.expression.expression.name.text === "slice"
      ) {
        const sliceCall = node.expression.expression;
        const isFullCopy = sliceCall.arguments.length === 0;
        if (isFullCopy || inLoop) {
          const method = node.expression.name.text;
          push(
            "slice-before-predicate-search",
            inLoop ? "high" : "medium",
            node,
            isFullCopy
              ? `\`.slice().${method}(...)\` allocates an unnecessary full shallow copy of the array just to run a read-only \`${method}\` scan.`
              : `\`.slice(...).${method}(...)\` inside a loop allocates a new array copy on every iteration (O(N^2) copying).`,
            isFullCopy
              ? `Call \`.${method}(...)\` directly on the array without \`.slice()\`.`
              : `Scan with an indexed \`for\` loop over the subrange (or \`findFirstIdx(arr, pred, start)\`) to avoid allocating a slice per iteration.`,
          );
        }
      }

      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        LOOP_HOFS.has(node.expression.name.text)
      ) {
        scanSliceBeforeSearch(node.expression, inLoop);
        for (const arg of node.arguments) {
          const isCb = ts.isArrowFunction(arg) || ts.isFunctionExpression(arg);
          scanSliceBeforeSearch(arg, isCb ? true : inLoop);
        }
        return;
      }

      ts.forEachChild(node, (child) => scanSliceBeforeSearch(child, nextInLoop));
    };
    scanSliceBeforeSearch(sf, false);
  }

  /**
   * Rule 164: map-collection-empty-entry-leak (VS Code #352274, decorationAddon.ts)
   * Flags functions that retrieve a nested array/Set/Map from a non-WeakMap map (`const items = map.get(k)`),
   * remove an element (`items.splice(..., 1)` or `items.delete(...)`) without re-inserting into `items`,
   * and never delete empty entries from the outer `map` (`map.delete(k)`), pinning key objects in memory forever.
   */
  if (
    sourceText.includes(".get(") &&
    (sourceText.includes(".splice(") || sourceText.includes(".delete("))
  ) {
    const weakMapNames = new Set();
    const collectWeakMaps = (node) => {
      if (
        (ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) &&
        node.initializer &&
        ts.isNewExpression(node.initializer) &&
        ts.isIdentifier(node.initializer.expression) &&
        node.initializer.expression.text === "WeakMap"
      ) {
        const name = node.name.getText(sf);
        weakMapNames.add(name);
        weakMapNames.add(`this.${name}`);
      }
      ts.forEachChild(node, collectWeakMaps);
    };
    collectWeakMaps(sf);

    const NON_MAP_RECEIVER_RE =
      /(?:^|\.)(?:searchParams|headers|config|settings|storage|env|metadata|attributes|props|options|context|cookies|params|query|formData|style|styles)$/i;

    const scanMapEmptyLeak = (node) => {
      if (ts.isFunctionLike(node) && node.body) {
        const bodyText = node.body.getText(sf);
        if (
          bodyText.includes(".get(") &&
          (bodyText.includes(".splice(") || bodyText.includes(".delete("))
        ) {
          const mapVars = new Map();
          const mutatedInsertVars = new Set();
          const collectInFn = (n) => {
            if (n !== node && (ts.isFunctionLike(n) || ts.isClassLike(n))) return;
            if (
              ts.isVariableDeclaration(n) &&
              ts.isIdentifier(n.name) &&
              n.initializer &&
              ts.isCallExpression(n.initializer) &&
              ts.isPropertyAccessExpression(n.initializer.expression) &&
              n.initializer.expression.name.text === "get" &&
              n.initializer.arguments.length === 1
            ) {
              const mapExpr = n.initializer.expression.expression.getText(sf);
              if (!weakMapNames.has(mapExpr) && !NON_MAP_RECEIVER_RE.test(mapExpr)) {
                mapVars.set(n.name.text, mapExpr);
              }
            }
            if (
              ts.isCallExpression(n) &&
              ts.isPropertyAccessExpression(n.expression) &&
              ts.isIdentifier(n.expression.expression)
            ) {
              const m = n.expression.name.text;
              if (m === "set" || m === "add" || m === "push" || m === "unshift") {
                mutatedInsertVars.add(n.expression.expression.text);
              }
            }
            ts.forEachChild(n, collectInFn);
          };
          collectInFn(node.body);

          if (mapVars.size > 0) {
            const checkRemovals = (n) => {
              if (n !== node && (ts.isFunctionLike(n) || ts.isClassLike(n))) return;
              if (
                ts.isCallExpression(n) &&
                ts.isPropertyAccessExpression(n.expression) &&
                ts.isIdentifier(n.expression.expression)
              ) {
                const varName = n.expression.expression.text;
                const method = n.expression.name.text;
                const mapExpr = mapVars.get(varName);
                if (
                  mapExpr &&
                  !mutatedInsertVars.has(varName) &&
                  (method === "splice" || method === "delete")
                ) {
                  // For splice, ensure it is a removal (2-arg splice(idx, 1) without replacement args)
                  if (method === "splice" && n.arguments.length > 2) return;
                  const escaped = mapExpr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                  const outerCleanupInFnRe = new RegExp(
                    `${escaped}\\??\\.(?:delete|clear|set)\\s*\\(`,
                  );
                  const outerDeleteAnywhereRe = new RegExp(`${escaped}\\??\\.delete\\s*\\(`);
                  if (
                    !outerCleanupInFnRe.test(bodyText) &&
                    !outerDeleteAnywhereRe.test(sourceText)
                  ) {
                    push(
                      "map-collection-empty-entry-leak",
                      "high",
                      n,
                      `Removing from \`${varName}\` (fetched via \`${mapExpr}.get(...)\`) without deleting the outer map key when empty leaks empty containers and pins key objects in memory.`,
                      `Check \`${varName}.${method === "splice" ? "length" : "size"} === 0\` after removal and call \`${mapExpr}.delete(key)\`.`,
                    );
                  }
                }
              }
              ts.forEachChild(n, checkRemovals);
            };
            checkRemovals(node.body);
          }
        }
      }
      ts.forEachChild(node, scanMapEmptyLeak);
    };
    scanMapEmptyLeak(sf);
  }

  /**
   * Rule 165: forced-reflow-after-class-write (VS Code #354248, chatActivityLabelTransition.ts)
   * Flags synchronous forced-layout reads (`void el.offsetWidth` / `offsetHeight` / `clientHeight` /
   * `scrollHeight`) inside loops, or `el.classList.add/remove/toggle(...)` followed synchronously in
   * the same block by `el.getAnimations()` (forcing per-element style/layout flushes during streaming).
   */
  if (
    /\b(?:offsetWidth|offsetHeight|clientWidth|clientHeight|scrollWidth|scrollHeight|getAnimations)\b/.test(
      sourceText,
    )
  ) {
    const LAYOUT_PROPS = new Set([
      "offsetWidth",
      "offsetHeight",
      "clientWidth",
      "clientHeight",
      "scrollWidth",
      "scrollHeight",
    ]);
    const scanForcedReflow = (node, inLoop) => {
      const nextInLoop =
        inLoop ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);

      if (
        inLoop &&
        ts.isVoidExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        LAYOUT_PROPS.has(node.expression.name.text)
      ) {
        push(
          "forced-reflow-after-class-write",
          "high",
          node,
          `\`${node.getText(sf)}\` forces a synchronous layout reflow on every loop iteration.`,
          "Batch DOM writes first and read layout geometry once outside the loop or inside a `requestAnimationFrame` / `measure()` callback.",
        );
      }

      if (ts.isBlock(node)) {
        const classWriteTargets = new Set();
        for (const stmt of node.statements) {
          const stmtText = stmt.getText(sf);
          const cw = stmtText.match(/\b([A-Za-z0-9_$.]+)\.classList\.(?:add|remove|toggle)\s*\(/);
          if (cw) classWriteTargets.add(cw[1]);
          if (classWriteTargets.size > 0 && stmtText.includes(".getAnimations(")) {
            for (const target of classWriteTargets) {
              if (stmtText.includes(`${target}.getAnimations(`)) {
                // Only flag if not deferred inside a callback (measure / requestAnimationFrame / queueMicrotask / setTimeout)
                if (
                  !/\b(?:requestAnimationFrame|measure|scheduleAtNextAnimationFrame|queueMicrotask|setTimeout)\s*\(/.test(
                    stmtText,
                  )
                ) {
                  push(
                    "forced-reflow-after-class-write",
                    "high",
                    stmt,
                    `Calling \`${target}.getAnimations()\` synchronously after mutating \`${target}.classList\` forces an immediate style/layout flush.`,
                    "Defer `getAnimations()` into a batched `requestAnimationFrame` or `measure()` callback.",
                  );
                }
                break;
              }
            }
          }
        }
      }

      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        LOOP_HOFS.has(node.expression.name.text)
      ) {
        scanForcedReflow(node.expression, inLoop);
        for (const arg of node.arguments) {
          const isCb = ts.isArrowFunction(arg) || ts.isFunctionExpression(arg);
          scanForcedReflow(arg, isCb ? true : inLoop);
        }
        return;
      }

      ts.forEachChild(node, (child) => scanForcedReflow(child, nextInLoop));
    };
    scanForcedReflow(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 167: disposed-collection-not-cleared (VS Code #354299 38f5fa23)
  // Iterating a class-field Map/Set (`this._items`) in a non-dispose method
  // to call `.dispose()` / `.close()` / `.destroy()` on every value without
  // calling `.clear()` or `.delete()` retains disposed objects and causes
  // double-disposal on the next reset.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("this.") &&
    (sourceText.includes(".dispose()") ||
      sourceText.includes(".close()") ||
      sourceText.includes(".destroy()")) &&
    (sourceText.includes(".values()") || sourceText.includes(".forEach("))
  ) {
    const DISPOSE_METHODS = new Set(["dispose", "close", "destroy"]);
    const TEARDOWN_METHOD_NAMES = new Set(["dispose", "destroy", "close"]);

    const getThisFieldFromIterated = (expr) => {
      if (!expr) return null;
      // this.foo.values() / this.foo.entries()
      if (
        ts.isCallExpression(expr) &&
        ts.isPropertyAccessExpression(expr.expression) &&
        (expr.expression.name.text === "values" || expr.expression.name.text === "entries") &&
        expr.arguments.length === 0 &&
        ts.isPropertyAccessExpression(expr.expression.expression) &&
        expr.expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword
      ) {
        return expr.expression.expression.name.text;
      }
      // [...this.foo.values()]
      if (
        ts.isArrayLiteralExpression(expr) &&
        expr.elements.length === 1 &&
        ts.isSpreadElement(expr.elements[0])
      ) {
        return getThisFieldFromIterated(expr.elements[0].expression);
      }
      // Array.from(this.foo.values())
      if (
        ts.isCallExpression(expr) &&
        ts.isPropertyAccessExpression(expr.expression) &&
        ts.isIdentifier(expr.expression.expression) &&
        expr.expression.expression.text === "Array" &&
        expr.expression.name.text === "from" &&
        expr.arguments.length === 1
      ) {
        return getThisFieldFromIterated(expr.arguments[0]);
      }
      return null;
    };

    const callbackUnconditionallyDisposesParam = (fn, paramName) => {
      if (!fn || !paramName) return false;
      const body = fn.body;
      const isDisposeCall = (expr) =>
        ts.isCallExpression(expr) &&
        ts.isPropertyAccessExpression(expr.expression) &&
        DISPOSE_METHODS.has(expr.expression.name.text) &&
        expr.arguments.length === 0 &&
        ts.isIdentifier(expr.expression.expression) &&
        expr.expression.expression.text === paramName;
      if (!ts.isBlock(body)) return isDisposeCall(body);
      for (const stmt of body.statements) {
        if (ts.isExpressionStatement(stmt) && isDisposeCall(stmt.expression)) return true;
      }
      return false;
    };

    const methodClearsThisField = (methodBody, fieldName) => {
      let cleared = false;
      const walk = (n) => {
        if (!n || cleared) return;
        if (ts.isCallExpression(n)) {
          if (
            ts.isPropertyAccessExpression(n.expression) &&
            (n.expression.name.text === "clear" || n.expression.name.text === "delete") &&
            ts.isPropertyAccessExpression(n.expression.expression) &&
            n.expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword &&
            n.expression.expression.name.text === fieldName
          ) {
            cleared = true;
            return;
          }
          if (
            ts.isIdentifier(n.expression) &&
            n.expression.text === "dispose" &&
            n.arguments.some(
              (a) =>
                ts.isPropertyAccessExpression(a) &&
                a.expression.kind === ts.SyntaxKind.ThisKeyword &&
                a.name.text === fieldName,
            )
          ) {
            cleared = true;
            return;
          }
        }
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(n.left) &&
          n.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
          n.left.name.text === fieldName
        ) {
          cleared = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(methodBody);
      return cleared;
    };

    const scanDisposedCollection = (node) => {
      if (ts.isMethodDeclaration(node) && node.body && node.name && ts.isIdentifier(node.name)) {
        if (!TEARDOWN_METHOD_NAMES.has(node.name.text)) {
          const flaggedFields = new Set();
          const walkMethod = (n) => {
            if (!n) return;
            if (n !== node && ts.isFunctionLike(n)) return;
            // Pattern A: [...this.foo.values()].forEach(x => x.dispose()) or this.foo.forEach(x => x.dispose())
            if (
              ts.isCallExpression(n) &&
              ts.isPropertyAccessExpression(n.expression) &&
              n.expression.name.text === "forEach" &&
              n.arguments.length >= 1 &&
              (ts.isArrowFunction(n.arguments[0]) || ts.isFunctionExpression(n.arguments[0]))
            ) {
              const recv = n.expression.expression;
              let fieldName = getThisFieldFromIterated(recv);
              if (
                !fieldName &&
                ts.isPropertyAccessExpression(recv) &&
                recv.expression.kind === ts.SyntaxKind.ThisKeyword
              ) {
                fieldName = recv.name.text;
              }
              const cb = n.arguments[0];
              const param = cb.parameters[0];
              const paramName = param && ts.isIdentifier(param.name) ? param.name.text : null;
              if (
                fieldName &&
                !flaggedFields.has(fieldName) &&
                callbackUnconditionallyDisposesParam(cb, paramName) &&
                !methodClearsThisField(node.body, fieldName)
              ) {
                flaggedFields.add(fieldName);
                push(
                  "disposed-collection-not-cleared",
                  "high",
                  n,
                  `Method \`${node.name.text}\` disposes every element of \`this.${fieldName}\` without calling \`this.${fieldName}.clear()\`, retaining disposed objects and risking double-disposal.`,
                  `Call \`this.${fieldName}.clear()\` after disposing its elements.`,
                );
              }
            }
            // Pattern B: for (const x of this.foo.values()) { x.dispose(); }
            if (ts.isForOfStatement(n)) {
              const fieldName = getThisFieldFromIterated(n.expression);
              let paramName = null;
              if (
                ts.isVariableDeclarationList(n.initializer) &&
                n.initializer.declarations.length === 1 &&
                ts.isIdentifier(n.initializer.declarations[0].name)
              ) {
                paramName = n.initializer.declarations[0].name.text;
              }
              if (fieldName && paramName && !flaggedFields.has(fieldName)) {
                const stmts = ts.isBlock(n.statement) ? n.statement.statements : [n.statement];
                const disposes = stmts.some(
                  (s) =>
                    ts.isExpressionStatement(s) &&
                    ts.isCallExpression(s.expression) &&
                    ts.isPropertyAccessExpression(s.expression.expression) &&
                    DISPOSE_METHODS.has(s.expression.expression.name.text) &&
                    s.expression.arguments.length === 0 &&
                    ts.isIdentifier(s.expression.expression.expression) &&
                    s.expression.expression.expression.text === paramName,
                );
                if (disposes && !methodClearsThisField(node.body, fieldName)) {
                  flaggedFields.add(fieldName);
                  push(
                    "disposed-collection-not-cleared",
                    "high",
                    n,
                    `Method \`${node.name.text}\` disposes every element of \`this.${fieldName}\` without calling \`this.${fieldName}.clear()\`, retaining disposed objects and risking double-disposal.`,
                    `Call \`this.${fieldName}.clear()\` after disposing its elements.`,
                  );
                }
              }
            }
            ts.forEachChild(n, walkMethod);
          };
          walkMethod(node.body);
        }
      }
      ts.forEachChild(node, scanDisposedCollection);
    };
    scanDisposedCollection(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 168: glob-match-in-loop (VS Code #352206 1700b5ec)
  // Calling `glob.match(pattern, path)`, `minimatch(path, pattern)`, or
  // `picomatch.isMatch`/`micromatch.isMatch` inside a loop or array callback
  // with a loop-invariant pattern recompiles the glob on every iteration.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("glob.match(") ||
    sourceText.includes("minimatch(") ||
    sourceText.includes("picomatch.isMatch(") ||
    sourceText.includes("micromatch.isMatch(")
  ) {
    const ITER_CALLBACKS = new Set([
      "forEach",
      "map",
      "filter",
      "some",
      "every",
      "find",
      "findIndex",
      "flatMap",
      "reduce",
    ]);

    const collectPatternBound = (nameNode, out) => {
      if (!nameNode) return;
      if (ts.isIdentifier(nameNode)) out.add(nameNode.text);
      else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
        for (const el of nameNode.elements) {
          if (ts.isBindingElement(el)) collectPatternBound(el.name, out);
        }
      }
    };

    const exprDependsOnLocalsOrCalls = (expr, locals) => {
      let dep = false;
      const walk = (n) => {
        if (!n || dep) return;
        if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
          dep = true;
          return;
        }
        if (ts.isIdentifier(n)) {
          if (
            !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
            locals.has(n.text)
          ) {
            dep = true;
            return;
          }
        }
        ts.forEachChild(n, walk);
      };
      walk(expr);
      return dep;
    };

    const getGlobPatternArg = (callNode) => {
      const callee = callNode.expression;
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "glob" &&
        callee.name.text === "match" &&
        callNode.arguments.length >= 2
      ) {
        return {
          label: "glob.match",
          patternArg: callNode.arguments[0],
          alt: "glob.parse(pattern)",
        };
      }
      if (
        ts.isIdentifier(callee) &&
        callee.text === "minimatch" &&
        callNode.arguments.length >= 2
      ) {
        return {
          label: "minimatch",
          patternArg: callNode.arguments[1],
          alt: "new Minimatch(pattern)",
        };
      }
      if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        (callee.expression.text === "picomatch" || callee.expression.text === "micromatch") &&
        callee.name.text === "isMatch" &&
        callNode.arguments.length >= 2
      ) {
        return {
          label: `${callee.expression.text}.isMatch`,
          patternArg: callNode.arguments[1],
          alt: `${callee.expression.text}(pattern)`,
        };
      }
      return null;
    };

    const scanGlobInLoop = (node, loopDepth, loopLocals) => {
      if (!node) return;
      if (
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node)
      ) {
        const nextLocals = new Set(loopLocals);
        if (
          ts.isForStatement(node) &&
          node.initializer &&
          ts.isVariableDeclarationList(node.initializer)
        ) {
          for (const d of node.initializer.declarations) collectPatternBound(d.name, nextLocals);
        }
        if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
          if (ts.isVariableDeclarationList(node.initializer)) {
            for (const d of node.initializer.declarations) collectPatternBound(d.name, nextLocals);
          } else if (ts.isIdentifier(node.initializer)) {
            nextLocals.add(node.initializer.text);
          }
        }
        if (node.statement && ts.isBlock(node.statement)) {
          for (const stmt of node.statement.statements) {
            if (ts.isVariableStatement(stmt)) {
              for (const d of stmt.declarationList.declarations)
                collectPatternBound(d.name, nextLocals);
            }
          }
        }
        scanGlobInLoop(node.statement, loopDepth + 1, nextLocals);
        return;
      }

      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ITER_CALLBACKS.has(node.expression.name.text) &&
        node.arguments.length >= 1 &&
        (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
      ) {
        const cb = node.arguments[0];
        const nextLocals = new Set(loopLocals);
        for (const p of cb.parameters) collectPatternBound(p.name, nextLocals);
        if (ts.isBlock(cb.body)) {
          for (const stmt of cb.body.statements) {
            if (ts.isVariableStatement(stmt)) {
              for (const d of stmt.declarationList.declarations)
                collectPatternBound(d.name, nextLocals);
            }
          }
        }
        scanGlobInLoop(node.expression, loopDepth, loopLocals);
        scanGlobInLoop(cb.body, loopDepth + 1, nextLocals);
        return;
      }

      if (loopDepth > 0 && ts.isCallExpression(node)) {
        const info = getGlobPatternArg(node);
        if (info && !exprDependsOnLocalsOrCalls(info.patternArg, loopLocals)) {
          push(
            "glob-match-in-loop",
            "high",
            node,
            `\`${info.label}(...)\` is called inside a loop with a loop-invariant glob pattern, recompiling the pattern on every iteration.`,
            `Pre-compile the glob matcher outside the loop with \`${info.alt}\` and invoke the compiled matcher inside the loop.`,
          );
        }
      }

      ts.forEachChild(node, (child) => scanGlobInLoop(child, loopDepth, loopLocals));
    };
    scanGlobInLoop(sf, 0, new Set());
  }

  // -------------------------------------------------------------------------
  // Rule 169: filter-array-includes (VS Code #354108 97d8ab30)
  // Calling `arrA.filter(x => arrB.includes(x))` (or `!arrB.includes(x)` /
  // `arrB.indexOf(x)`) where `arrB` is syntactically proven to be a non-literal
  // Array performs an O(N*M) linear scan; build a `Set` before `.filter()`.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes(".filter(") &&
    (sourceText.includes(".includes(") || sourceText.includes(".indexOf("))
  ) {
    const ARRAY_PRODUCING_METHODS = new Set([
      "filter",
      "map",
      "slice",
      "concat",
      "flatMap",
      "flat",
      "split",
      "keys",
      "values",
      "entries",
      "from",
    ]);

    const isArrayTypeNode = (typeNode) => {
      if (!typeNode) return false;
      if (ts.isArrayTypeNode(typeNode)) return true;
      if (
        ts.isTypeOperatorNode(typeNode) &&
        typeNode.operator === ts.SyntaxKind.ReadonlyKeyword &&
        ts.isArrayTypeNode(typeNode.type)
      ) {
        return true;
      }
      if (
        ts.isTypeReferenceNode(typeNode) &&
        ts.isIdentifier(typeNode.typeName) &&
        (typeNode.typeName.text === "Array" || typeNode.typeName.text === "ReadonlyArray")
      ) {
        return true;
      }
      return false;
    };

    const isSmallConstArrayLiteral = (init) =>
      Boolean(
        init &&
        ts.isArrayLiteralExpression(init) &&
        init.elements.length > 0 &&
        init.elements.length <= 10,
      );

    const isArrayInitExpr = (init) => {
      if (!init) return false;
      if (ts.isArrayLiteralExpression(init))
        return init.elements.length === 0 || init.elements.length > 10;
      if (ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression)) {
        const method = init.expression.name.text;
        const recv = init.expression.expression;
        if (method === "from" && ts.isIdentifier(recv) && recv.text === "Array") return true;
        if (
          (method === "keys" || method === "values" || method === "entries") &&
          ts.isIdentifier(recv) &&
          recv.text === "Object"
        ) {
          return true;
        }
        if (
          method === "filter" ||
          method === "map" ||
          method === "slice" ||
          method === "concat" ||
          method === "flatMap" ||
          method === "flat" ||
          method === "split"
        ) {
          return true;
        }
      }
      return false;
    };

    const provenArrays = new Set();
    const smallLiteralArrays = new Set();
    const provenThisArrays = new Set();

    const collectProvenArrays = (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
        if (isSmallConstArrayLiteral(n.initializer)) {
          smallLiteralArrays.add(n.name.text);
        } else if (isArrayTypeNode(n.type) || isArrayInitExpr(n.initializer)) {
          provenArrays.add(n.name.text);
        }
      } else if (ts.isParameter(n) && ts.isIdentifier(n.name) && isArrayTypeNode(n.type)) {
        provenArrays.add(n.name.text);
      } else if (ts.isPropertyDeclaration(n) && ts.isIdentifier(n.name)) {
        if (
          !isSmallConstArrayLiteral(n.initializer) &&
          (isArrayTypeNode(n.type) || isArrayInitExpr(n.initializer))
        ) {
          provenThisArrays.add(n.name.text);
        }
      }
      ts.forEachChild(n, collectProvenArrays);
    };
    collectProvenArrays(sf);

    const exprUsesParam = (expr, paramName) => {
      let uses = false;
      const walk = (n) => {
        if (!n || uses) return;
        if (
          ts.isIdentifier(n) &&
          n.text === paramName &&
          !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)
        ) {
          uses = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(expr);
      return uses;
    };

    const isIndexOfMembershipComparison = (callNode) => {
      const p = callNode.parent;
      if (!p || !ts.isBinaryExpression(p)) return false;
      const op = p.operatorToken.kind;
      const other = p.left === callNode ? p.right : p.left;
      const text = other.getText(sf).trim();
      if (
        (op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          op === ts.SyntaxKind.EqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsToken) &&
        text === "-1"
      ) {
        return true;
      }
      if (
        (op === ts.SyntaxKind.GreaterThanEqualsToken || op === ts.SyntaxKind.LessThanToken) &&
        text === "0"
      ) {
        return true;
      }
      if (op === ts.SyntaxKind.GreaterThanToken && text === "-1") return true;
      return false;
    };

    const isAllCapsConstant = (expr) =>
      Boolean(ts.isIdentifier(expr) && /^[A-Z][A-Z0-9_]{1,}$/.test(expr.text));

    const scanFilterIncludes = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "filter" &&
        !isAllCapsConstant(node.expression.expression) &&
        !(
          ts.isIdentifier(node.expression.expression) &&
          smallLiteralArrays.has(node.expression.expression.text)
        ) &&
        node.arguments.length >= 1 &&
        (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
      ) {
        const cb = node.arguments[0];
        const param = cb.parameters[0];
        const paramName = param && ts.isIdentifier(param.name) ? param.name.text : null;
        if (paramName) {
          let hit = null;
          const walkCb = (n) => {
            if (!n || hit) return;
            if (n !== cb && ts.isFunctionLike(n)) return;
            if (
              ts.isCallExpression(n) &&
              ts.isPropertyAccessExpression(n.expression) &&
              (n.expression.name.text === "includes" ||
                (n.expression.name.text === "indexOf" && isIndexOfMembershipComparison(n))) &&
              n.arguments.length >= 1 &&
              exprUsesParam(n.arguments[0], paramName)
            ) {
              const recv = n.expression.expression;
              let targetLabel = null;
              if (
                ts.isIdentifier(recv) &&
                provenArrays.has(recv.text) &&
                !smallLiteralArrays.has(recv.text)
              ) {
                targetLabel = recv.text;
              } else if (
                ts.isPropertyAccessExpression(recv) &&
                recv.expression.kind === ts.SyntaxKind.ThisKeyword &&
                provenThisArrays.has(recv.name.text)
              ) {
                targetLabel = `this.${recv.name.text}`;
              }
              if (targetLabel) {
                hit = { node: n, targetLabel, method: n.expression.name.text };
                return;
              }
            }
            ts.forEachChild(n, walkCb);
          };
          walkCb(cb.body);
          if (hit) {
            push(
              "filter-array-includes",
              "high",
              hit.node,
              `\`${hit.targetLabel}.${hit.method}(...)\` inside \`.filter()\` performs an O(N*M) linear scan on every element.`,
              `Convert \`${hit.targetLabel}\` to a \`Set\` before \`.filter()\` and use \`set.has(...)\` for O(1) lookups.`,
            );
          }
        }
      }
      ts.forEachChild(node, scanFilterIncludes);
    };
    scanFilterIncludes(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 170: string-match-in-boolean-context (VS Code debugANSIHandling.ts)
  // Calling `str.match(/.../)` directly as a boolean condition inside a loop
  // allocates a `RegExpMatchArray` on every match instead of using `/.../.test(str)`.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".match(")) {
    const LOOP_CBS = new Set([
      "forEach",
      "map",
      "filter",
      "some",
      "every",
      "find",
      "findIndex",
      "flatMap",
    ]);

    const isBooleanContext = (node) => {
      let cur = node;
      while (cur && cur.parent) {
        const p = cur.parent;
        if (ts.isParenthesizedExpression(p)) {
          cur = p;
          continue;
        }
        if (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) {
          return true;
        }
        if (ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) {
          return p.expression === cur;
        }
        if (ts.isForStatement(p)) {
          return p.condition === cur;
        }
        if (ts.isConditionalExpression(p)) {
          return p.condition === cur;
        }
        if (
          ts.isCallExpression(p) &&
          ts.isIdentifier(p.expression) &&
          p.expression.text === "Boolean" &&
          p.arguments.length === 1 &&
          p.arguments[0] === cur
        ) {
          return true;
        }
        if (
          ts.isBinaryExpression(p) &&
          (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
            p.operatorToken.kind === ts.SyntaxKind.BarBarToken)
        ) {
          cur = p;
          continue;
        }
        return false;
      }
      return false;
    };

    const scanMatchBool = (node, loopDepth) => {
      if (!node) return;
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      if (isLoop) {
        ts.forEachChild(node, (c) => scanMatchBool(c, loopDepth + 1));
        return;
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        LOOP_CBS.has(node.expression.name.text) &&
        node.arguments.length >= 1 &&
        (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
      ) {
        scanMatchBool(node.expression, loopDepth);
        scanMatchBool(node.arguments[0].body, loopDepth + 1);
        return;
      }
      if (
        loopDepth > 0 &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "match" &&
        node.arguments.length === 1
      ) {
        const arg0 = node.arguments[0];
        const isRegexArg =
          ts.isRegularExpressionLiteral(arg0) ||
          (ts.isNewExpression(arg0) &&
            ts.isIdentifier(arg0.expression) &&
            arg0.expression.text === "RegExp");
        if (isRegexArg && isBooleanContext(node)) {
          push(
            "string-match-in-boolean-context",
            "medium",
            node,
            `\`${node.expression.expression.getText(sf)}.match(${arg0.getText(sf)})\` in a boolean condition inside a loop allocates a \`RegExpMatchArray\` on every match.`,
            `Use \`${arg0.getText(sf)}.test(${node.expression.expression.getText(sf)})\` (without \`/g\` flag) to test without allocating a match array.`,
          );
        }
      }
      ts.forEachChild(node, (c) => scanMatchBool(c, loopDepth));
    };
    scanMatchBool(sf, 0);
  }

  // -------------------------------------------------------------------------
  // Rule 171: invariant-url-parse-in-callback (VS Code #352206 1700b5ec)
  // Constructing `new URL(...)`, `URI.file(...)`, or `URI.parse(...)` inside
  // an array iteration callback (`.some`/`.filter`/`.map`/`.find`/`.every`/`.forEach`)
  // with callback-invariant arguments reparses the same URL/URI on every element.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes("new URL(") ||
      sourceText.includes("URI.file(") ||
      sourceText.includes("URI.parse(")) &&
    (sourceText.includes(".some(") ||
      sourceText.includes(".every(") ||
      sourceText.includes(".filter(") ||
      sourceText.includes(".find(") ||
      sourceText.includes(".map(") ||
      sourceText.includes(".forEach("))
  ) {
    const CB_METHODS = new Set(["some", "every", "filter", "find", "map", "forEach"]);
    const URL_MUTATING_PROPS = new Set([
      "href",
      "protocol",
      "username",
      "password",
      "host",
      "hostname",
      "port",
      "pathname",
      "search",
      "hash",
    ]);

    const collectBound = (nameNode, out) => {
      if (!nameNode) return;
      if (ts.isIdentifier(nameNode)) out.add(nameNode.text);
      else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
        for (const el of nameNode.elements) {
          if (ts.isBindingElement(el)) collectBound(el.name, out);
        }
      }
    };

    const isPureInvariantArg = (expr, locals) => {
      let ok = true;
      const walk = (n) => {
        if (!n || !ok) return;
        if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
          ok = false;
          return;
        }
        if (
          ts.isIdentifier(n) &&
          !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) &&
          locals.has(n.text)
        ) {
          ok = false;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(expr);
      return ok;
    };

    const isUrlMutatedOrReturned = (callNode, cbBody) => {
      // If directly returned from .map() callback, caller may expect distinct mutable instances
      if (ts.isReturnStatement(callNode.parent)) return true;
      if (!ts.isVariableDeclaration(callNode.parent) || !ts.isIdentifier(callNode.parent.name)) {
        return false;
      }
      const varName = callNode.parent.name.text;
      let escaped = false;
      const walk = (n) => {
        if (!n || escaped) return;
        if (
          ts.isBinaryExpression(n) &&
          n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(n.left) &&
          ts.isIdentifier(n.left.expression) &&
          n.left.expression.text === varName &&
          URL_MUTATING_PROPS.has(n.left.name.text)
        ) {
          escaped = true;
          return;
        }
        if (
          ts.isCallExpression(n) &&
          ts.isPropertyAccessExpression(n.expression) &&
          ts.isPropertyAccessExpression(n.expression.expression) &&
          n.expression.expression.name.text === "searchParams" &&
          ts.isIdentifier(n.expression.expression.expression) &&
          n.expression.expression.expression.text === varName &&
          (n.expression.name.text === "set" ||
            n.expression.name.text === "append" ||
            n.expression.name.text === "delete" ||
            n.expression.name.text === "sort")
        ) {
          escaped = true;
          return;
        }
        if (
          ts.isReturnStatement(n) &&
          n.expression &&
          ts.isIdentifier(n.expression) &&
          n.expression.text === varName
        ) {
          escaped = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(cbBody);
      return escaped;
    };

    const scanUrlInCallback = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        CB_METHODS.has(node.expression.name.text) &&
        node.arguments.length >= 1 &&
        (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
      ) {
        const cb = node.arguments[0];
        const locals = new Set();
        for (const p of cb.parameters) collectBound(p.name, locals);
        if (ts.isBlock(cb.body)) {
          for (const stmt of cb.body.statements) {
            if (ts.isVariableStatement(stmt)) {
              for (const d of stmt.declarationList.declarations) collectBound(d.name, locals);
            }
          }
        }
        const walkCb = (n) => {
          if (!n) return;
          if (n !== cb && ts.isFunctionLike(n)) return;
          const isNewUrl =
            ts.isNewExpression(n) &&
            ts.isIdentifier(n.expression) &&
            n.expression.text === "URL" &&
            n.arguments &&
            n.arguments.length >= 1;
          const isUriParse =
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            ts.isIdentifier(n.expression.expression) &&
            n.expression.expression.text === "URI" &&
            (n.expression.name.text === "file" || n.expression.name.text === "parse") &&
            n.arguments.length >= 1;
          if (
            (isNewUrl || isUriParse) &&
            n.arguments.every((a) => isPureInvariantArg(a, locals)) &&
            !(isNewUrl && isUrlMutatedOrReturned(n, cb.body))
          ) {
            const label = isNewUrl ? "new URL(...)" : `URI.${n.expression.name.text}(...)`;
            push(
              "invariant-url-parse-in-callback",
              "medium",
              n,
              `\`${label}\` is called inside \`.${node.expression.name.text}()\` with callback-invariant arguments, reparsing the same URL/URI on every element.`,
              `Hoist \`${label}\` outside the \`.${node.expression.name.text}()\` callback so it is parsed once.`,
            );
          }
          ts.forEachChild(n, walkCb);
        };
        walkCb(cb.body);
      }
      ts.forEachChild(node, scanUrlInCallback);
    };
    scanUrlInCallback(sf);
  }

  /**
   * Rule 172: dynamic-import-already-static (VS Code #354652, extensionsWorkbenchService.ts)
   * Flags `import("<spec>")` when the same file already has a value-level (non-`import type`)
   * static `import` of the exact same relative specifier. Dynamic `import()` of an already-bundled
   * module provides zero code-splitting benefit while forcing bundlers (esbuild/Rollup/webpack)
   * to wrap the module and its transitive dependencies in lazy module initializers.
   */
  if (sourceText.includes("import(")) {
    const staticValueSpecs = new Set();
    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        (!stmt.importClause || !stmt.importClause.isTypeOnly)
      ) {
        const named = stmt.importClause?.namedBindings;
        if (
          stmt.importClause &&
          !stmt.importClause.name &&
          named &&
          ts.isNamedImports(named) &&
          named.elements.length > 0 &&
          named.elements.every((el) => el.isTypeOnly)
        ) {
          continue;
        }
        staticValueSpecs.add(stmt.moduleSpecifier.text);
      }
    }
    if (staticValueSpecs.size > 0) {
      const scanDupDynamicImport = (node) => {
        if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments.length >= 1 &&
          ts.isStringLiteral(node.arguments[0]) &&
          node.arguments[0].text.startsWith(".") &&
          staticValueSpecs.has(node.arguments[0].text)
        ) {
          const spec = node.arguments[0].text;
          push(
            "dynamic-import-already-static",
            "medium",
            node,
            `Dynamic \`import('${spec}')\` targets a module already statically imported in this file, forcing bundlers to wrap it in lazy initializers without code-splitting.`,
            "Import the needed symbol from the existing static `import` declaration instead of calling `import(...)` dynamically.",
          );
        }
        ts.forEachChild(node, scanDupDynamicImport);
      };
      scanDupDynamicImport(sf);
    }
  }

  /**
   * Rule 173: spread-collections-in-for-of (VS Code #352153, baseWatcher.ts)
   * Flags `for (const x of [...a, ...b])` where an array literal spreads 2+ collections solely
   * to iterate them in a single `for...of` loop (without mutating the spread sources inside
   * the loop body). Spreading multiple Maps/Sets/arrays allocates a temporary combined array
   * on every call.
   */
  if (sourceText.includes("...")) {
    const MUTATING_COLLECTION_METHODS = new Set([
      "delete",
      "set",
      "add",
      "clear",
      "push",
      "pop",
      "splice",
      "shift",
      "unshift",
    ]);
    const scanSpreadForOf = (node, inLoop) => {
      const isLoopNode =
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);

      if (
        ts.isForOfStatement(node) &&
        ts.isArrayLiteralExpression(node.expression) &&
        node.expression.elements.length >= 2 &&
        node.expression.elements.every((el) => ts.isSpreadElement(el))
      ) {
        let hasHeavyCollectionSpread = inLoop;
        const sourceRoots = new Set();
        for (const el of node.expression.elements) {
          let expr = el.expression;
          if (
            ts.isCallExpression(expr) &&
            ts.isPropertyAccessExpression(expr.expression) &&
            /^(?:values|keys|entries)$/.test(expr.expression.name.text)
          ) {
            hasHeavyCollectionSpread = true;
            expr = expr.expression.expression;
          }
          const txt = expr.getText(sf);
          if (txt.startsWith("this.")) {
            hasHeavyCollectionSpread = true;
          }
          sourceRoots.add(txt);
        }
        if (hasHeavyCollectionSpread) {
          let mutatesSource = false;
          const checkMutation = (sub) => {
            if (mutatesSource) return;
            if (
              ts.isCallExpression(sub) &&
              ts.isPropertyAccessExpression(sub.expression) &&
              MUTATING_COLLECTION_METHODS.has(sub.expression.name.text) &&
              sourceRoots.has(sub.expression.expression.getText(sf))
            ) {
              mutatesSource = true;
              return;
            }
            ts.forEachChild(sub, checkMutation);
          };
          checkMutation(node.statement);
          if (!mutatesSource) {
            push(
              "spread-collections-in-for-of",
              "medium",
              node.expression,
              `\`for (... of ${node.expression.getText(sf)})\` allocates a temporary combined array on every call just to iterate multiple collections.`,
              "Iterate each collection sequentially (`for (const coll of [a, b]) for (const item of coll)`) to avoid intermediate array allocation.",
            );
          }
        }
      }
      ts.forEachChild(node, (child) => scanSpreadForOf(child, inLoop || isLoopNode));
    };
    scanSpreadForOf(sf, false);
  }

  /**
   * Rule 174: eager-snapshot-before-debounced-trigger (VS Code #352153, baseWatcher.ts)
   * Flags building a local array from `this.<field>` inside a loop immediately before passing
   * that array to a debounced/delayed scheduler (`.trigger(...)`, `.schedule(...)`, or
   * `setTimeout(...)`) when the array is only consumed inside that delayed callback. During
   * event bursts, every coalesced trigger allocates and retains a wasted snapshot array.
   */
  if (/\b(?:trigger|schedule|debounce|setTimeout)\s*\(/.test(sourceText)) {
    const SCHEDULER_RECV_RE = /(?:delayer|debouncer|throttler|scheduler|timer)/i;
    const scanEagerDebouncedSnapshot = (node) => {
      if (ts.isBlock(node) && node.statements.length >= 2) {
        const localArrays = new Map();
        for (let i = 0; i < node.statements.length; i++) {
          const stmt = node.statements[i];
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (
                ts.isIdentifier(decl.name) &&
                decl.initializer &&
                ts.isArrayLiteralExpression(decl.initializer) &&
                decl.initializer.elements.length === 0
              ) {
                localArrays.set(decl.name.text, {
                  declStmtIndex: i,
                  populatedFromThisLoop: false,
                  usedOutsideTrigger: false,
                  node: decl,
                });
              }
            }
          }
        }
        if (localArrays.size > 0) {
          for (let i = 0; i < node.statements.length; i++) {
            const stmt = node.statements[i];
            if (
              ts.isForOfStatement(stmt) ||
              ts.isForStatement(stmt) ||
              ts.isForInStatement(stmt) ||
              ts.isWhileStatement(stmt)
            ) {
              const stmtText = stmt.getText(sf);
              if (stmtText.includes("this.")) {
                for (const [name, info] of localArrays) {
                  if (
                    i > info.declStmtIndex &&
                    new RegExp(`\\b${name}\\.push\\s*\\(`).test(stmtText)
                  ) {
                    info.populatedFromThisLoop = true;
                    info.loopStmtIndex = i;
                  }
                }
              }
            }
          }
          for (const [name, info] of localArrays) {
            if (!info.populatedFromThisLoop) continue;
            const identRe = new RegExp(`\\b${name}\\b`);
            let triggerCallNode = null;
            for (let i = info.declStmtIndex + 1; i < node.statements.length; i++) {
              if (i === info.loopStmtIndex) continue;
              const stmt = node.statements[i];
              const stmtText = stmt.getText(sf);
              if (!identRe.test(stmtText)) continue;
              let matchedTrigger = null;
              const findTrigger = (sub) => {
                if (matchedTrigger) return;
                if (ts.isCallExpression(sub)) {
                  const isSchedMethod =
                    ts.isPropertyAccessExpression(sub.expression) &&
                    /^(?:trigger|schedule|debounce)$/.test(sub.expression.name.text) &&
                    SCHEDULER_RECV_RE.test(sub.expression.expression.getText(sf));
                  const isSetTimeout =
                    ts.isIdentifier(sub.expression) && sub.expression.text === "setTimeout";
                  if (
                    (isSchedMethod || isSetTimeout) &&
                    sub.arguments.length >= 1 &&
                    (ts.isArrowFunction(sub.arguments[0]) ||
                      ts.isFunctionExpression(sub.arguments[0])) &&
                    identRe.test(sub.arguments[0].getText(sf))
                  ) {
                    matchedTrigger = sub;
                    return;
                  }
                }
                ts.forEachChild(sub, findTrigger);
              };
              findTrigger(stmt);
              if (matchedTrigger && !triggerCallNode) {
                triggerCallNode = matchedTrigger;
              } else {
                info.usedOutsideTrigger = true;
                break;
              }
            }
            if (triggerCallNode && !info.usedOutsideTrigger) {
              push(
                "eager-snapshot-before-debounced-trigger",
                "medium",
                triggerCallNode,
                `Snapshot array \`${name}\` is built eagerly from \`this.*\` before a debounced/delayed callback, allocating and retaining wasted copies during event bursts.`,
                "Compute the filtered/collected array lazily inside the delayed callback so coalesced burst triggers pay the allocation cost once.",
              );
            }
          }
        }
      }
      ts.forEachChild(node, scanEagerDebouncedSnapshot);
    };
    scanEagerDebouncedSnapshot(sf);
  }

  /**
   * Rule 175: config-inspect-in-render-or-loop (VS Code #352186, accessibilityService.ts / editorConfiguration.ts)
   * Flags calling `.inspect("literal.key")` or `.getValue("literal.key")` on a configuration
   * service receiver with a constant string literal key inside a loop or hot render/layout
   * method. Multi-scope configuration resolution should be hoisted outside loops or cached
   * and updated via `onDidChangeConfiguration`.
   */
  if (/\.(?:inspect|getValue)\s*\(/.test(sourceText) && /config/i.test(sourceText)) {
    const HOT_RENDER_METHOD_RE =
      /^(?:render|doRender|renderElement|renderNode|renderRow|renderBody|paint|draw|layout|updateScreenReaderContent|onRender)\b/;
    const scanConfigInHotPath = (node, inLoop, inRenderMethod) => {
      const nextInLoop =
        inLoop ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);

      let nextInRender = inRenderMethod;
      if (
        (ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) &&
        node.name &&
        ts.isIdentifier(node.name) &&
        HOT_RENDER_METHOD_RE.test(node.name.text)
      ) {
        nextInRender = true;
      }

      if (
        (inLoop || inRenderMethod) &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === "inspect" || node.expression.name.text === "getValue") &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        /config/i.test(node.expression.expression.getText(sf))
      ) {
        const hasDynamicSecondArg =
          node.arguments.length >= 2 && !ts.isStringLiteral(node.arguments[1]);
        if (!hasDynamicSecondArg) {
          const where = inLoop ? "inside a loop" : "inside a render/layout method";
          push(
            "config-inspect-in-render-or-loop",
            "medium",
            node,
            `\`${node.expression.getText(sf)}('${node.arguments[0].text}')\` resolves configuration ${where} with a constant key.`,
            "Hoist constant configuration lookups outside loops or cache the resolved value and update it on configuration change events.",
          );
        }
      }

      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        LOOP_HOFS.has(node.expression.name.text)
      ) {
        scanConfigInHotPath(node.expression, inLoop, nextInRender);
        for (const arg of node.arguments) {
          const isCb = ts.isArrowFunction(arg) || ts.isFunctionExpression(arg);
          scanConfigInHotPath(arg, isCb ? true : inLoop, nextInRender);
        }
        return;
      }

      ts.forEachChild(node, (child) => scanConfigInHotPath(child, nextInLoop, nextInRender));
    };
    scanConfigInHotPath(sf, false, false);
  }

  /**
   * Rule 176: inflight-map-entry-missing-finally-delete (VS Code #353803 extHostTreeViews.ts & #354025 extHostTunnelService.ts)
   * Flags a `try { ... } finally { ... }` block where an instance `Map` (`this.<map>.set(key, ...)`)
   * records an in-flight request/token/controller immediately before or inside `try`, and the
   * `finally` block disposes a token/resource (`.dispose()`, `.abort()`, `.release()`) without
   * ever deleting from that `Map` in `finally` or anywhere in the enclosing method.
   */
  if (sourceText.includes("finally") && sourceText.includes(".set(")) {
    const FINALLY_CLEANUP_RE = /\.(?:dispose|abort|release|close)\s*\(/;
    const scanInflightMapLeak = (node) => {
      if (
        (ts.isMethodDeclaration(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node)) &&
        node.body &&
        ts.isBlock(node.body)
      ) {
        const bodyText = node.body.getText(sf);
        if (bodyText.includes("finally") && bodyText.includes(".set(")) {
          const stmts = node.body.statements;
          const setMapsBeforeTry = new Map();
          for (const stmt of stmts) {
            if (ts.isTryStatement(stmt) && stmt.finallyBlock) {
              const finallyText = stmt.finallyBlock.getText(sf);
              if (!FINALLY_CLEANUP_RE.test(finallyText)) continue;
              const candidateMaps = new Map(setMapsBeforeTry);
              const collectSets = (sub) => {
                if (
                  ts.isCallExpression(sub) &&
                  ts.isPropertyAccessExpression(sub.expression) &&
                  sub.expression.name.text === "set" &&
                  sub.arguments.length >= 2 &&
                  ts.isPropertyAccessExpression(sub.expression.expression) &&
                  sub.expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword
                ) {
                  const mapName = sub.expression.expression.getText(sf);
                  if (
                    /(?:token|request|fetch|inflight|inFlight|pending|active|cts|cancel)/i.test(
                      mapName,
                    )
                  ) {
                    candidateMaps.set(mapName, sub);
                  }
                }
                ts.forEachChild(sub, collectSets);
              };
              collectSets(stmt.tryBlock);

              for (const [mapName, setNode] of candidateMaps) {
                const escaped = mapName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const hasDeleteOrClear = new RegExp(
                  `${escaped}\\.(?:delete|clear|deleteAndDispose|clearAndDisposeAll)\\s*\\(`,
                ).test(bodyText);
                if (!hasDeleteOrClear) {
                  push(
                    "inflight-map-entry-missing-finally-delete",
                    "high",
                    setNode,
                    `\`${mapName}.set(...)\` tracks an in-flight token/request across a \`try/finally\` block whose \`finally\` disposes resources without deleting the map entry.`,
                    `Delete the entry from \`${mapName}\` inside \`finally\` (guarding with identity check if newer requests can overwrite the same key) to prevent unbounded map growth.`,
                  );
                }
              }
            } else {
              const collectTopSets = (sub) => {
                if (
                  ts.isCallExpression(sub) &&
                  ts.isPropertyAccessExpression(sub.expression) &&
                  sub.expression.name.text === "set" &&
                  sub.arguments.length >= 2 &&
                  ts.isPropertyAccessExpression(sub.expression.expression) &&
                  sub.expression.expression.expression.kind === ts.SyntaxKind.ThisKeyword
                ) {
                  const mapName = sub.expression.expression.getText(sf);
                  if (
                    /(?:token|request|fetch|inflight|inFlight|pending|active|cts|cancel)/i.test(
                      mapName,
                    )
                  ) {
                    setMapsBeforeTry.set(mapName, sub);
                  }
                }
                ts.forEachChild(sub, collectTopSets);
              };
              collectTopSets(stmt);
            }
          }
        }
      }
      ts.forEachChild(node, scanInflightMapLeak);
    };
    scanInflightMapLeak(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 177: startup-io-before-server-ready (microsoft/azure-devops-mcp src/index.ts)
  // Flags awaited network/auth/tenant calls executed before `server.connect(...)`
  // inside a startup function without a timeout/race guard, blocking MCP/CLI initialize.
  // -------------------------------------------------------------------------
  if (/\bconnect\s*\(/.test(sourceText) && /\bawait\b/.test(sourceText)) {
    const STARTUP_IO_CALLEE_RE =
      /^(?:fetch|getOrgTenant|fetchTenant|getToken|acquireToken|authenticate|authenticator|login|resolveTenant|discoverTenant)$/i;
    const scanStartupBlockingIo = (node) => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node)) &&
        node.body &&
        ts.isBlock(node.body)
      ) {
        const stmts = node.body.statements;
        const connectIdx = stmts.findIndex((s) =>
          /\b(?:server|mcpServer|app)\s*\.\s*connect\s*\(/.test(s.getText(sf)),
        );
        if (connectIdx > 0) {
          for (let i = 0; i < connectIdx; i++) {
            const stmt = stmts[i];
            const stmtText = stmt.getText(sf);
            if (!/\bawait\b/.test(stmtText)) continue;
            if (/AbortSignal\.timeout|Promise\.race|setTimeout/.test(stmtText)) continue;
            const checkAwait = (sub) => {
              if (ts.isFunctionLike(sub)) return;
              if (ts.isAwaitExpression(sub) && ts.isCallExpression(sub.expression)) {
                const calleeExpr = sub.expression.expression;
                const calleeName = ts.isIdentifier(calleeExpr)
                  ? calleeExpr.text
                  : ts.isPropertyAccessExpression(calleeExpr)
                    ? calleeExpr.name.text
                    : "";
                if (STARTUP_IO_CALLEE_RE.test(calleeName)) {
                  push(
                    "startup-io-before-server-ready",
                    "high",
                    sub,
                    `Awaited \`${calleeName}(...)\` runs before \`server.connect(...)\` with no timeout guard, blocking CLI/MCP startup and initialize handshakes.`,
                    "Connect the transport first and resolve tenant/auth lazily on first tool call (or wrap startup network probes in `AbortSignal.timeout(...)`).",
                  );
                }
              }
              ts.forEachChild(sub, checkAwait);
            };
            checkAwait(stmt);
          }
        }
      }
      ts.forEachChild(node, scanStartupBlockingIo);
    };
    scanStartupBlockingIo(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 178: cli-eager-heavy-sdk-import (microsoft/azure-devops-mcp src/index.ts)
  // Flags static top-level value imports of heavy cloud/browser/native SDKs in
  // CLI or MCP server entrypoints (defer via dynamic `import()` to cut cold start).
  // -------------------------------------------------------------------------
  const isCliEntrypoint =
    !/(?:^|\/)scripts\//i.test(relPath) &&
    (sourceText.startsWith("#!/") ||
      /\bStdioServerTransport\b/.test(sourceText) ||
      /(?:^|\/)(?:cli|bin)\.[cm]?[jt]s$/i.test(relPath));
  if (isCliEntrypoint) {
    const HEAVY_CLI_SDK_RE =
      /^(?:@azure\/identity|@azure\/msal-node|@azure\/msal-node-extensions|azure-devops-node-api|aws-sdk|puppeteer|playwright|googleapis|firebase-admin|keytar|sharp|canvas)(?:\/|$)/;
    // Rule 180: cli-heavy-startup-utility-import (microsoft/azure-devops-mcp src/index.ts)
    // Flags heavy CLI arg-parser / logger packages (yargs ~90ms, winston ~45ms) imported
    // eagerly at top level in a CLI/MCP entrypoint when built-in `node:util` parseArgs or
    // lightweight alternatives take ~0ms.
    const HEAVY_CLI_UTILITY_RE = /^(?:yargs|winston|bunyan|log4js)(?:\/|$)/;
    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        stmt.importClause &&
        !stmt.importClause.isTypeOnly &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const mod = stmt.moduleSpecifier.text;
        if (HEAVY_CLI_SDK_RE.test(mod)) {
          push(
            "cli-eager-heavy-sdk-import",
            "high",
            stmt,
            `CLI entrypoint eagerly imports heavy SDK \`${mod}\` at top level, inflating cold-start parse/load time before any command or tool runs.`,
            `Lazy-load \`${mod}\` inside the command or tool handler via dynamic \`await import("${mod}")\` (or use \`import type\` for types).`,
          );
        } else if (HEAVY_CLI_UTILITY_RE.test(mod)) {
          push(
            "cli-heavy-startup-utility-import",
            "medium",
            stmt,
            `CLI entrypoint eagerly imports heavy utility \`${mod}\` at top level, adding ~45–100 ms of synchronous cold-start parse overhead before any command or tool runs.`,
            `Replace \`${mod}\` with Node's built-in \`node:util\` \`parseArgs\` or a lightweight logger, or lazy-load it on demand.`,
          );
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule 179: default-azure-credential-unbounded-chain (microsoft/azure-devops-mcp src/auth.ts)
  // Flags `new DefaultAzureCredential()` with no options/exclusions, which probes
  // IMDS, Managed Identity, Azure CLI, PowerShell, etc. sequentially on startup.
  // -------------------------------------------------------------------------
  if (sourceText.includes("DefaultAzureCredential")) {
    const scanDefaultAzureCred = (node) => {
      if (
        ts.isNewExpression(node) &&
        ((ts.isIdentifier(node.expression) && node.expression.text === "DefaultAzureCredential") ||
          (ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "DefaultAzureCredential"))
      ) {
        const args = node.arguments ?? [];
        const hasRestriction =
          args.length > 0 &&
          /\b(?:requiredEnvVars|managedIdentityClientId|workloadIdentityClientId|managedIdentityResourceId|authorityHost|additionallyAllowedTenants)\b/.test(
            args[0].getText(sf),
          );
        if (!hasRestriction) {
          push(
            "default-azure-credential-unbounded-chain",
            "high",
            node,
            "`new DefaultAzureCredential()` probes IMDS, Managed Identity, Azure CLI, and PowerShell sequentially, causing multi-second to multi-minute cold-start stalls on developer machines.",
            "Use an explicit credential (`AzureCliCredential` or `ChainedTokenCredential` with only the needed providers) or constrain it via `requiredEnvVars` / `AZURE_TOKEN_CREDENTIALS`.",
          );
        }
      }
      ts.forEachChild(node, scanDefaultAzureCred);
    };
    scanDefaultAzureCred(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 182: mcp-eager-gated-tool-imports (microsoft/azure-devops-mcp src/tools.ts)
  // Flags files that statically import 4+ local ./tools/* or ./commands/* modules
  // at top level only to invoke them conditionally behind runtime domain/command
  // feature gates (e.g. `if (enabledDomains.has(...))`), paying parse + transitive
  // import overhead for disabled domains on every CLI/MCP startup.
  // -------------------------------------------------------------------------
  if (sourceText.includes("import ") && /\b(?:if|switch)\s*\(/.test(sourceText)) {
    const LOCAL_TOOL_MOD_RE = /^\.\.?\/(?:tools|commands|domains|handlers)\//;
    const bindingToMod = new Map();
    const localToolMods = new Set();
    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        stmt.importClause &&
        !stmt.importClause.isTypeOnly &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        LOCAL_TOOL_MOD_RE.test(stmt.moduleSpecifier.text)
      ) {
        const mod = stmt.moduleSpecifier.text;
        localToolMods.add(mod);
        if (stmt.importClause.name) {
          bindingToMod.set(stmt.importClause.name.text, mod);
        }
        const named = stmt.importClause.namedBindings;
        if (named && ts.isNamedImports(named)) {
          for (const el of named.elements) {
            if (!el.isTypeOnly) bindingToMod.set(el.name.text, mod);
          }
        } else if (named && ts.isNamespaceImport(named)) {
          bindingToMod.set(named.name.text, mod);
        }
      }
    }
    if (localToolMods.size >= 4) {
      const GATE_TEST_RE =
        /\b(?:enabledDomains|domains|enabled|features|subcommand|command|cmd|tools)\b.*\.(?:has|includes)\s*\(|\b(?:isEnabled|isDomainEnabled)\s*\(/i;
      const scanGatedRegistry = (node) => {
        if (
          (ts.isFunctionDeclaration(node) ||
            ts.isFunctionExpression(node) ||
            ts.isArrowFunction(node) ||
            ts.isMethodDeclaration(node)) &&
          node.body &&
          ts.isBlock(node.body)
        ) {
          const gatedMods = new Set();
          const walkFn = (sub, inGate) => {
            if (sub !== node && ts.isFunctionLike(sub)) return;
            if (ts.isIfStatement(sub)) {
              const isGate = inGate || GATE_TEST_RE.test(sub.expression.getText(sf));
              walkFn(sub.thenStatement, isGate);
              if (sub.elseStatement) walkFn(sub.elseStatement, isGate);
              return;
            }
            if (inGate && ts.isCallExpression(sub)) {
              const callee = sub.expression;
              const name = ts.isIdentifier(callee)
                ? callee.text
                : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
                  ? callee.expression.text
                  : "";
              const mod = bindingToMod.get(name);
              if (mod) gatedMods.add(mod);
            }
            ts.forEachChild(sub, (c) => walkFn(c, inGate));
          };
          walkFn(node.body, false);
          if (gatedMods.size >= 4) {
            push(
              "mcp-eager-gated-tool-imports",
              "medium",
              node,
              `Eagerly imports ${gatedMods.size} local tool/command modules at top level even though each is conditionally gated at runtime, paying cold-start parse cost for disabled domains.`,
              "Replace static top-level imports with dynamic `await import(...)` inside the enabled-domain branches so disabled tool modules are never loaded at startup.",
            );
            return;
          }
        }
        ts.forEachChild(node, scanGatedRegistry);
      };
      scanGatedRegistry(sf);
    }
  }

  // -------------------------------------------------------------------------
  // Rule 183: mcp-eager-sdk-zod-before-initialize (mcp-server-azure-devops PR #598)
  // Flags MCP stdio server entrypoints that eagerly import `@modelcontextprotocol/sdk`
  // + `zod` (or synchronously register tools before `server.connect(transport)`) without
  // a static tools-manifest / stdio fast path, adding 150–350 ms of cold-start latency.
  // -------------------------------------------------------------------------
  if (
    !/(?:^|\/)scripts\//i.test(relPath) &&
    /\bStdioServerTransport\b/.test(sourceText) &&
    !/tools-manifest|tools-list-all|stdio-fast-path|fastPath/i.test(sourceText)
  ) {
    let sdkStdioImport = null;
    let hasEagerZod = false;
    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        stmt.importClause &&
        !stmt.importClause.isTypeOnly &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        const mod = stmt.moduleSpecifier.text;
        if (/^@modelcontextprotocol\/sdk\/server\/stdio(?:\.js)?$/.test(mod)) {
          sdkStdioImport = stmt;
        } else if (/^zod(?:\/|$)/.test(mod)) {
          hasEagerZod = true;
        }
      }
    }
    if (sdkStdioImport) {
      const registersToolsBeforeConnect =
        hasEagerZod ||
        /\b(?:configureAllTools|registerAllTools|registerTools)\s*\(/.test(sourceText) ||
        /\b(?:server|mcpServer)\s*\.\s*(?:tool|registerTool)\s*\(/.test(sourceText);
      if (registersToolsBeforeConnect) {
        push(
          "mcp-eager-sdk-zod-before-initialize",
          "medium",
          sdkStdioImport,
          "MCP stdio entrypoint eagerly loads `@modelcontextprotocol/sdk` and tool schemas before `initialize`, adding ~150–350 ms of cold-start latency on Node.js.",
          "Pre-generate a build-time `tools-manifest.json` (and pre-serialized `tools/list` payload) and answer `initialize` + static `tools/list` over a lightweight stdio fast path before lazily loading the SDK on `tools/call`.",
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule 184: mcp-runtime-zod-to-json-schema (mcp-server-azure-devops PR #598)
  // Flags runtime `zodToJsonSchema(...)` or `z.toJSONSchema(...)` calls in MCP server
  // code (excluding build/codegen scripts), which burn startup/`tools/list` CPU converting
  // static Zod tool definitions that can be pre-generated into JSON at build time.
  // -------------------------------------------------------------------------
  if (
    !/(?:^|\/)(?:scripts|codegen)\/|generate-.*manifest|build-.*manifest/i.test(relPath) &&
    /(?:zodToJsonSchema|toJSONSchema)\s*\(/.test(sourceText) &&
    /@modelcontextprotocol\/sdk/.test(sourceText) &&
    /\b(?:ListToolsRequestSchema|McpServer|StdioServerTransport|registerTool|setRequestHandler|tools\/list)\b/.test(
      sourceText,
    )
  ) {
    const scanRuntimeZodToJson = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const isZodToJson =
          (ts.isIdentifier(callee) && callee.text === "zodToJsonSchema") ||
          (ts.isPropertyAccessExpression(callee) &&
            (callee.name.text === "toJSONSchema" || callee.name.text === "zodToJsonSchema"));
        if (isZodToJson) {
          push(
            "mcp-runtime-zod-to-json-schema",
            "medium",
            node,
            "Converting Zod schemas to JSON Schema at runtime inside MCP server startup/`tools/list` burns CPU and GC on static tool metadata.",
            "Pre-generate a static `tools-manifest.json` at build time so `tools/list` serves pre-serialized JSON without loading Zod at startup.",
          );
          return;
        }
      }
      ts.forEachChild(node, scanRuntimeZodToJson);
    };
    scanRuntimeZodToJson(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 185: math-minmax-spread-array (BB #10564)
  // Flags `Math.max(...arr)` / `Math.min(...arr)` spreading an unbounded array,
  // which throws `RangeError: Maximum call stack size exceeded` on large arrays
  // and allocates a huge call-frame argument list.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Math.max(") || sourceText.includes("Math.min(")) {
    const scanMathSpread = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "Math" &&
        (node.expression.name.text === "max" || node.expression.name.text === "min")
      ) {
        for (const arg of node.arguments) {
          if (ts.isSpreadElement(arg)) {
            const inner = arg.expression;
            // Skip bounded small arrays (literals <= 16, ternaries of small arrays,
            // .map/.filter/.slice on small arrays, or bounded .slice(0, <= 1000))
            if (isBoundedSmallArrayExpr(inner, smallConstArrays)) continue;
            push(
              "math-minmax-spread-array",
              "medium",
              node,
              `\`Math.${node.expression.name.text}(...${inner.getText(sf)})\` spreads an unbounded array into call arguments, risking \`RangeError: Maximum call stack size exceeded\` on large collections.`,
              `Compute the ${node.expression.name.text} with a simple \`for\` loop instead of spreading into \`Math.${node.expression.name.text}(...)\`.`,
            );
            break;
          }
        }
      }
      ts.forEachChild(node, scanMathSpread);
    };
    scanMathSpread(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 186: esbuild-broad-file-onload-filter (BB #10432)
  // Flags esbuild `build.onLoad({ filter: /.*/ | /\.[cm]?[jt]sx?$/ }, cb)` on
  // the default `"file"` namespace when the callback early-returns `undefined`/`null`,
  // intercepting every `node_modules` file across Go↔Node IPC just to skip it.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".onLoad(")) {
    const scanEsbuildOnLoad = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "onLoad" &&
        node.arguments.length >= 2 &&
        ts.isObjectLiteralExpression(node.arguments[0]) &&
        (ts.isArrowFunction(node.arguments[1]) || ts.isFunctionExpression(node.arguments[1]))
      ) {
        const opts = node.arguments[0];
        let filterText = "";
        let namespaceText = null;
        for (const prop of opts.properties) {
          if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
          if (prop.name.text === "filter") filterText = prop.initializer.getText(sf);
          if (prop.name.text === "namespace") namespaceText = prop.initializer.getText(sf);
        }
        const isFileNamespace =
          namespaceText === null || namespaceText === '"file"' || namespaceText === "'file'";
        const isBroadFilter =
          /^\/\.\*\/[gimsuvy]*$/.test(filterText) ||
          /^\/\\\.(\[cm\]\?)?\[jt\]sx\?\$\/[gimsuvy]*$/.test(filterText);
        if (isFileNamespace && isBroadFilter) {
          const cbText = node.arguments[1].getText(sf);
          if (/\breturn(?:\s+(?:undefined|null))?\s*;/.test(cbText)) {
            push(
              "esbuild-broad-file-onload-filter",
              "medium",
              node,
              `esbuild \`onLoad({ filter: ${filterText} })\` on the \`file\` namespace intercepts every matching file (including \`node_modules\`) across Go↔Node IPC only to skip most of them.`,
              "Narrow the `onLoad` regex filter to the target paths/packages or route matched modules through a dedicated `onResolve` namespace.",
            );
          }
        }
      }
      ts.forEachChild(node, scanEsbuildOnLoad);
    };
    scanEsbuildOnLoad(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 187: json-stringify-equality-compare (BB #10347)
  // Flags `JSON.stringify(a) === JSON.stringify(b)` / `!==` deep-equality checks,
  // which allocate two full JSON strings on every comparison.
  // -------------------------------------------------------------------------
  if (sourceText.includes("JSON.stringify(")) {
    const isJsonStringifyCall = (e) => {
      let cur = e;
      while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
      return (
        ts.isCallExpression(cur) &&
        ts.isPropertyAccessExpression(cur.expression) &&
        ts.isIdentifier(cur.expression.expression) &&
        cur.expression.expression.text === "JSON" &&
        cur.expression.name.text === "stringify"
      );
    };
    const scanStringifyEq = (node) => {
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken) &&
        isJsonStringifyCall(node.left) &&
        isJsonStringifyCall(node.right)
      ) {
        push(
          "json-stringify-equality-compare",
          "medium",
          node,
          "Comparing values via `JSON.stringify(a) === JSON.stringify(b)` allocates two full serialized strings on every check.",
          "Use a shallow/structural field comparator (or reference/version identity) instead of serializing both sides to JSON.",
        );
      }
      ts.forEachChild(node, scanStringifyEq);
    };
    scanStringifyEq(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 188: sqlite-wal-checkpoint-passive-only (BB #9128)
  // Flags SQLite `wal_checkpoint(PASSIVE)` when the file never invokes
  // `wal_checkpoint(TRUNCATE)` or `wal_checkpoint(RESTART)`, allowing the
  // `-wal` file to grow to hundreds of MB permanently on disk.
  // -------------------------------------------------------------------------
  if (
    /wal_checkpoint\s*\(\s*PASSIVE\s*\)/i.test(sourceText) &&
    !/wal_checkpoint\s*\(\s*(?:TRUNCATE|RESTART)\s*\)/i.test(sourceText)
  ) {
    const scanWalPassive = (node) => {
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        /wal_checkpoint\s*\(\s*PASSIVE\s*\)/i.test(node.text)
      ) {
        push(
          "sqlite-wal-checkpoint-passive-only",
          "medium",
          node,
          "SQLite checkpointer runs only `wal_checkpoint(PASSIVE)` and never `TRUNCATE`/`RESTART`, leaving multi-hundred-MB `-wal` files permanently on disk.",
          "Periodically escalate to `PRAGMA wal_checkpoint(TRUNCATE)` (e.g., when WAL size exceeds a threshold or on idle/shutdown) to reclaim disk space.",
        );
      }
      ts.forEachChild(node, scanWalPassive);
    };
    scanWalPassive(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 189: electron-startup-clear-cache (BB #9297)
  // Flags `session.defaultSession.clearCache()` outside explicit reset/logout/
  // clear handlers, which wipes Chromium's HTTP + V8 bytecode cache on launch.
  // -------------------------------------------------------------------------
  if (sourceText.includes("defaultSession") && sourceText.includes("clearCache(")) {
    const EXPLICIT_CLEAR_FN_RE = /(?:clear|reset|logout|signout|wipe|purge|uninstall)/i;
    const scanElectronClearCache = (node, enclosingFnName) => {
      let fnName = enclosingFnName;
      if (ts.isFunctionDeclaration(node) && node.name) {
        fnName = node.name.text;
      } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) {
        fnName = node.name.text;
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        fnName = node.name.text;
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "clearCache" &&
        /defaultSession\b/.test(node.expression.expression.getText(sf)) &&
        !EXPLICIT_CLEAR_FN_RE.test(fnName)
      ) {
        push(
          "electron-startup-clear-cache",
          "high",
          node,
          "Calling `defaultSession.clearCache()` during app startup wipes Chromium's HTTP and V8 bytecode cache on every launch.",
          "Remove unconditional startup `clearCache()` calls and rely on content-hashed asset URLs or explicit user-triggered cache reset.",
        );
      }
      ts.forEachChild(node, (c) => scanElectronClearCache(c, fnName));
    };
    scanElectronClearCache(sf, "");
  }

  // -------------------------------------------------------------------------
  // Rule 190: zod-nested-union-backtracking (BB #8579 / #8494 / #8440)
  // Flags `z.union([...])` wrapping nested `z.union` / `z.discriminatedUnion`
  // or >=4 literal-discriminated `z.object({ type/kind: z.literal(...) })` arms,
  // which causes O(N) branch backtracking (up to 980x slower parsing).
  // -------------------------------------------------------------------------
  if (sourceText.includes(".union(")) {
    const isZodCall = (expr, methodName) =>
      ts.isCallExpression(expr) &&
      ts.isPropertyAccessExpression(expr.expression) &&
      expr.expression.name.text === methodName &&
      ts.isIdentifier(expr.expression.expression) &&
      expr.expression.expression.text === "z";

    const getLiteralDiscriminatorKey = (arm) => {
      if (!isZodCall(arm, "object") || arm.arguments.length < 1) return null;
      const shape = arm.arguments[0];
      if (!ts.isObjectLiteralExpression(shape)) return null;
      for (const prop of shape.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
        if (
          (prop.name.text === "type" || prop.name.text === "kind") &&
          isZodCall(prop.initializer, "literal")
        ) {
          return prop.name.text;
        }
      }
      return null;
    };

    const scanZodUnion = (node) => {
      if (
        isZodCall(node, "union") &&
        node.arguments.length >= 1 &&
        ts.isArrayLiteralExpression(node.arguments[0])
      ) {
        const arms = node.arguments[0].elements;
        let hasNestedUnion = false;
        const discCounts = new Map();
        for (const arm of arms) {
          if (isZodCall(arm, "union") || isZodCall(arm, "discriminatedUnion")) {
            hasNestedUnion = true;
          }
          const key = getLiteralDiscriminatorKey(arm);
          if (key) discCounts.set(key, (discCounts.get(key) ?? 0) + 1);
        }
        const maxDisc = Math.max(0, ...discCounts.values());
        if (hasNestedUnion || maxDisc >= 4) {
          push(
            "zod-nested-union-backtracking",
            "high",
            node,
            hasNestedUnion
              ? "`z.union([...])` wraps nested `z.union` / `z.discriminatedUnion` schemas, causing Zod branch backtracking on every parse."
              : `\`z.union([...])\` contains ${maxDisc} literal-discriminated object branches, causing O(N) linear branch trials on every parse.`,
            'Flatten into a single `z.discriminatedUnion("type", [...])` (or `"kind"`) for O(1) tag dispatch.',
          );
          return;
        }
      }
      ts.forEachChild(node, scanZodUnion);
    };
    scanZodUnion(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 191: zod-lazy-union-json-value (BB Rank #11)
  // Flags `z.lazy(() => z.union([...]))`, which runs multi-arm union backtracking
  // recursively on every nested JSON value.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".lazy(") && sourceText.includes(".union(")) {
    const scanZodLazyUnion = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "lazy" &&
        node.arguments.length >= 1 &&
        (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
      ) {
        const bodyText = node.arguments[0].body.getText(sf);
        if (/\bz\.union\s*\(/.test(bodyText)) {
          push(
            "zod-lazy-union-json-value",
            "medium",
            node,
            "`z.lazy(() => z.union([...]))` runs recursive multi-arm Zod union backtracking on every nested value.",
            "Replace recursive JSON-value `z.lazy(() => z.union(...))` with a direct `z.custom(...)` validator using `typeof` / `Array.isArray`.",
          );
          return;
        }
      }
      ts.forEachChild(node, scanZodLazyUnion);
    };
    scanZodLazyUnion(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 192: regex-replace-before-slice (BB #8495)
  // Flags `str.replace(/.../g, ...).slice(0, N)` where `N` is a small constant
  // preview length, running a full-string regex scan over discarded text.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes(".replace(") || sourceText.includes(".replaceAll(")) &&
    sourceText.includes(".slice(")
  ) {
    const scanReplaceBeforeSlice = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "slice" &&
        node.arguments.length === 2 &&
        ts.isNumericLiteral(node.arguments[0]) &&
        Number(node.arguments[0].text) === 0 &&
        ts.isNumericLiteral(node.arguments[1]) &&
        Number(node.arguments[1].text) > 0 &&
        Number(node.arguments[1].text) <= 500
      ) {
        const inner = node.expression.expression;
        if (
          ts.isCallExpression(inner) &&
          ts.isPropertyAccessExpression(inner.expression) &&
          (inner.expression.name.text === "replace" ||
            inner.expression.name.text === "replaceAll") &&
          inner.arguments.length >= 2 &&
          (inner.expression.name.text === "replaceAll" ||
            (ts.isRegularExpressionLiteral(inner.arguments[0]) &&
              inner.arguments[0].text.endsWith("g"))) &&
          !/\.(?:slice|substring|substr)\s*\(/.test(inner.expression.expression.getText(sf))
        ) {
          const searchArg = inner.arguments[0];
          const replArg = inner.arguments[1];
          const replIsLiteral =
            ts.isStringLiteral(replArg) || ts.isNoSubstitutionTemplateLiteral(replArg);
          const replText = replIsLiteral ? replArg.text : null;

          // Skip replacements that can arbitrarily shorten the string (empty replacement,
          // shorter replaceAll target, or variable-length regex quantifiers like `\s+`, `.*`),
          // because slicing a prefix first changes the returned output.
          let canArbitrarilyShorten = false;
          if (replText === "") {
            canArbitrarilyShorten = true;
          } else if (
            inner.expression.name.text === "replaceAll" &&
            (ts.isStringLiteral(searchArg) || ts.isNoSubstitutionTemplateLiteral(searchArg)) &&
            replText !== null &&
            replText.length < searchArg.text.length
          ) {
            canArbitrarilyShorten = true;
          } else if (ts.isRegularExpressionLiteral(searchArg)) {
            const rawPattern = searchArg.text.slice(1, searchArg.text.lastIndexOf("/"));
            // Unescaped +, *, or {m,} / {m,n} with n > 1 can collapse long runs into a shorter string
            const unescaped = rawPattern.replace(/\\./g, "");
            if (/[+*]|\{\d+,/.test(unescaped)) {
              canArbitrarilyShorten = true;
            }
          }

          if (!canArbitrarilyShorten) {
            push(
              "regex-replace-before-slice",
              "medium",
              node,
              `Running full-string \`.${inner.expression.name.text}(...)\` before \`.slice(0, ${node.arguments[1].text})\` scans the entire input string only to discard everything past the preview cap.`,
              `Slice to a bounded prefix first (e.g. \`.slice(0, ${Number(node.arguments[1].text) * 2})\`) before running \`.${inner.expression.name.text}(...)\` (note: pre-slicing can change output if the replacement shortens the text).`,
            );
          }
          return;
        }
      }
      ts.forEachChild(node, scanReplaceBeforeSlice);
    };
    scanReplaceBeforeSlice(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 193: chained-replace-all-passes (BB #8442)
  // Flags chains of >=5 `.replaceAll(...)` / `.replace(/.../g, ...)` calls on
  // the same string, scanning and allocating a full copy on every pass.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".replaceAll(") || sourceText.includes(".replace(")) {
    const isGlobalReplaceCall = (n) =>
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      (n.expression.name.text === "replaceAll" ||
        (n.expression.name.text === "replace" &&
          n.arguments.length >= 2 &&
          ts.isRegularExpressionLiteral(n.arguments[0]) &&
          n.arguments[0].text.endsWith("g")));

    const reportedChains = new Set();
    const scanReplaceChain = (node) => {
      if (isGlobalReplaceCall(node) && !reportedChains.has(node)) {
        // Only count from the outermost call of a chain
        const parent = node.parent;
        const isOutermost = !(
          parent &&
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          parent.parent &&
          isGlobalReplaceCall(parent.parent)
        );
        if (isOutermost) {
          let count = 0;
          let cur = node;
          while (isGlobalReplaceCall(cur)) {
            count++;
            reportedChains.add(cur);
            cur = cur.expression.expression;
          }
          if (count >= 5) {
            push(
              "chained-replace-all-passes",
              "medium",
              node,
              `Chained ${count} full-string \`.replaceAll\` / global \`.replace\` passes allocate ${count} intermediate string copies on every call.`,
              "Combine the replacements into a single global RegExp with a lookup map callback (`str.replace(COMBINED_RE, (m) => MAP[m])`).",
            );
            return;
          }
        }
      }
      ts.forEachChild(node, scanReplaceChain);
    };
    scanReplaceChain(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 194: dom-universal-query-selector-all (BB Rank #31)
  // Flags `.querySelectorAll("*")` universal wildcard DOM scans across every
  // descendant element.
  // -------------------------------------------------------------------------
  if (sourceText.includes("querySelectorAll(")) {
    const scanUniversalQsa = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "querySelectorAll" &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text.trim() === "*"
      ) {
        push(
          "dom-universal-query-selector-all",
          "medium",
          node,
          '`.querySelectorAll("*")` walks every descendant DOM node in the subtree.',
          'Target a specific selector, `data-*` attribute, or tracked ref instead of scanning every element with `"*"`.',
        );
      }
      ts.forEachChild(node, scanUniversalQsa);
    };
    scanUniversalQsa(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 195: array-unshift-in-loop (Round 1 Pi #2: truncate.ts, branch-summarization.ts)
  // Flags `arr.unshift(...)` inside a loop when not immediately followed by
  // `break`/`return`/`throw`, causing O(K^2) right-shifting of all elements.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".unshift(")) {
    const scanUnshiftInLoop = (node, inLoop) => {
      const nextInLoop =
        inLoop ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      if (
        inLoop &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "unshift"
      ) {
        // Check if immediately followed by break/return/throw in the same block
        const stmt = node.parent;
        let exitsImmediately = false;
        if (stmt && ts.isExpressionStatement(stmt) && stmt.parent && ts.isBlock(stmt.parent)) {
          const idx = stmt.parent.statements.indexOf(stmt);
          const next = stmt.parent.statements[idx + 1];
          if (
            next &&
            (ts.isBreakStatement(next) || ts.isReturnStatement(next) || ts.isThrowStatement(next))
          ) {
            exitsImmediately = true;
          }
        }
        if (!exitsImmediately) {
          push(
            "array-unshift-in-loop",
            "high",
            node,
            `\`${node.expression.getText(sf)}(...)\` inside a loop shifts all existing elements right on every iteration (O(K^2)).`,
            "Append with `.push(...)` inside the loop and call `.reverse()` once after the loop for O(K) time.",
          );
        }
      }
      ts.forEachChild(node, (c) => scanUnshiftInLoop(c, nextInLoop));
    };
    scanUnshiftInLoop(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 196: fifo-shift-drain-loop (Round 1 Pi #1, BB #5, Kinloom #4)
  // Flags `while (...) { ... arr.shift() ... }` FIFO queue/buffer drain loops
  // (BFS `while (q.length > 0)` with `q.push`, or byte-budget/ack drains like
  // `while (bytes > max) arr.shift()`), which cause O(K * N) array re-indexing.
  // Excludes `while (arr.length > MAX) arr.shift()` (already covered by Rule 5).
  // -------------------------------------------------------------------------
  if (sourceText.includes(".shift(") && sourceText.includes("while")) {
    const scanFifoShift = (node) => {
      if (ts.isWhileStatement(node)) {
        const condText = node.expression.getText(sf);
        const bodyText = node.statement.getText(sf);
        const shiftMatch = bodyText.match(/\b([A-Za-z_$][\w$.]*)\.shift\s*\(\s*\)/);
        if (shiftMatch) {
          const arrName = shiftMatch[1];
          // Skip Rule 5's exact `while (arr.length > MAX)` pattern to avoid duplicate findings
          const escaped = arrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const isRule5Trim = new RegExp(
            `^\\s*${escaped}\\.length\\s*>=?\\s*(?!0\\b)\\S+\\s*$`,
          ).test(condText);
          if (!isRule5Trim) {
            const isBfsGrowing =
              new RegExp(`${escaped}\\.length\\s*>\\s*0|\\b${escaped}\\.length\\b`).test(
                condText,
              ) && new RegExp(`${escaped}\\.push\\s*\\(`).test(bodyText);
            const isBudgetOrPrefixDrain =
              !isBfsGrowing &&
              (new RegExp(`${escaped}\\[0\\]`).test(condText) ||
                /\b(?:bytes|chars|size|total|retained|outputBytes|bufferBytes)\b/i.test(condText));
            if (isBfsGrowing || isBudgetOrPrefixDrain) {
              push(
                "fifo-shift-drain-loop",
                "high",
                node,
                `Draining FIFO queue/buffer \`${arrName}\` via \`.shift()\` inside \`while\` re-indexes all remaining elements on every pop (O(K * N)).`,
                "Track a monotonically advancing `head` index (`const item = queue[head++]`) and compact periodically, or use a ring buffer for O(1) amortized dequeue.",
              );
            }
          }
        }
      }
      ts.forEachChild(node, scanFifoShift);
    };
    scanFifoShift(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 197: sort-and-shift-in-while-loop (Round 1 Kinloom #7, BB #2)
  // Flags `while (arr.length > 0) { arr.sort(...); arr.shift(); }` priority-queue
  // anti-patterns (O(K^2 log K)) and fixpoint loops that repeatedly spread & sort
  // the entire accumulated array on every pass.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".sort(") && sourceText.includes("while")) {
    const scanSortShiftWhile = (node) => {
      if (ts.isWhileStatement(node)) {
        const bodyText = node.statement.getText(sf);
        const sortMatch = bodyText.match(/\b([A-Za-z_$][\w$]*)\.sort\s*\(/);
        if (sortMatch) {
          const arrName = sortMatch[1];
          const escaped = arrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (new RegExp(`\\b${escaped}\\.(?:shift|pop)\\s*\\(\\s*\\)`).test(bodyText)) {
            push(
              "sort-and-shift-in-while-loop",
              "high",
              node,
              `Re-sorting \`${arrName}\` and removing one element per \`while\` iteration degrades priority-queue scheduling to O(K^2 log K).`,
              "Use a binary heap (O(K log K)) or scan for the min/max index and swap-pop instead of sorting the full array on every iteration.",
            );
          }
        }
      }
      ts.forEachChild(node, scanSortShiftWhile);
    };
    scanSortShiftWhile(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 198: map-bucket-spread-in-loop (Round 1 Pi #8: task-graph.ts + 7 sites)
  // Flags `map.set(k, [...(map.get(k) ?? []), item])` and self-spread property
  // accumulation `obj.prop = [...(obj.prop ?? []), item]` inside loops (O(N^2)).
  // -------------------------------------------------------------------------
  if (sourceText.includes("...")) {
    const scanMapBucketSpread = (node, inLoop) => {
      const nextInLoop =
        inLoop ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      if (
        inLoop &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "set" &&
        node.arguments.length === 2 &&
        ts.isArrayLiteralExpression(node.arguments[1])
      ) {
        const mapName = node.expression.expression.getText(sf);
        const valText = node.arguments[1].getText(sf);
        const escaped = mapName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        if (new RegExp(`\\.\\.\\.\\s*\\(?\\s*${escaped}\\.get\\s*\\(`).test(valText)) {
          push(
            "map-bucket-spread-in-loop",
            "high",
            node,
            `\`${mapName}.set(key, [...(${mapName}.get(key) ?? []), item])\` clones the entire bucket array on every insertion (O(N^2)).`,
            `Fetch or initialize the bucket array once (\`let list = ${mapName}.get(key); if (!list) { list = []; ${mapName}.set(key, list); } list.push(item);\`) for O(1) amortized append.`,
          );
        }
      }
      ts.forEachChild(node, (c) => scanMapBucketSpread(c, nextInLoop));
    };
    scanMapBucketSpread(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 199: array-includes-dedup-push-in-loop (Round 1 Kinloom #5, Pi #5)
  // Flags `if (... !arr.includes(x) ...) arr.push(x)` inside loops (O(N^2) dedup).
  // -------------------------------------------------------------------------
  if (sourceText.includes(".includes(") && sourceText.includes(".push(")) {
    const scanDedupPush = (node, inLoop) => {
      const nextInLoop =
        inLoop ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      if (inLoop && ts.isIfStatement(node)) {
        const condText = node.expression.getText(sf);
        const thenText = node.thenStatement.getText(sf);
        const m = condText.match(
          /!\s*([A-Za-z_$][\w$.]*)\.includes\s*\(\s*([A-Za-z_$][\w$.]*)\s*\)/,
        );
        if (m) {
          const [, arrName, itemName] = m;
          const escArr = arrName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const escItem = itemName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (
            new RegExp(`\\b${escArr}\\.push\\s*\\(\\s*${escItem}\\s*\\)`).test(thenText) &&
            !new RegExp(`${escArr}\\.length\\s*<\\s*\\d+`).test(condText)
          ) {
            push(
              "array-includes-dedup-push-in-loop",
              "high",
              node,
              `Deduplicating \`${arrName}\` via \`!${arrName}.includes(${itemName})\` + \`${arrName}.push(${itemName})\` inside a loop degrades to O(N^2).`,
              `Track seen items in a \`Set\` (or accumulate directly into a \`Set\` and convert with \`[...set]\` once after the loop) for O(N) deduplication.`,
            );
          }
        }
      }
      ts.forEachChild(node, (c) => scanDedupPush(c, nextInLoop));
    };
    scanDedupPush(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 200: nested-string-includes-over-collection (Round 1 Kinloom #1)
  // Flags an inner `for (const needle of needles)` loop calling `str.includes(needle)`
  // inside an outer loop over surfaces/items (O(C * S * K * L)).
  // -------------------------------------------------------------------------
  if (sourceText.includes(".includes(")) {
    const scanNestedStrIncludes = (node, loopDepth) => {
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      if (isLoop && loopDepth >= 1 && ts.isForOfStatement(node)) {
        const iterExpr = node.expression;
        // Skip small literal arrays
        if (!ts.isArrayLiteralExpression(iterExpr)) {
          let loopVar = null;
          if (
            ts.isVariableDeclarationList(node.initializer) &&
            node.initializer.declarations.length === 1 &&
            ts.isIdentifier(node.initializer.declarations[0].name)
          ) {
            loopVar = node.initializer.declarations[0].name.text;
          }
          if (loopVar) {
            const bodyText = node.statement.getText(sf);
            const escVar = loopVar.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            if (new RegExp(`\\.includes\\s*\\(\\s*${escVar}\\s*\\)`).test(bodyText)) {
              push(
                "nested-string-includes-over-collection",
                "high",
                node,
                `Inner loop over \`${iterExpr.getText(sf)}\` calling \`.includes(${loopVar})\` inside an outer loop scales as O(S * K * L).`,
                "Precompile a single combined RegExp / Aho-Corasick matcher or index tokens in a `Set` outside the outer loop.",
              );
              return;
            }
          }
        }
      }
      ts.forEachChild(node, (c) => scanNestedStrIncludes(c, isLoop ? loopDepth + 1 : loopDepth));
    };
    scanNestedStrIncludes(sf, 0);
  }

  // -------------------------------------------------------------------------
  // Rule 201: sync-write-same-fd-in-loop (Round 1 Pi #9: session-manager.ts)
  // Flags `writeFileSync(fd, ...)` / `appendFileSync(path, ...)` inside a loop
  // with a loop-invariant first argument (N blocking kernel syscalls).
  // -------------------------------------------------------------------------
  if (sourceText.includes("writeFileSync(") || sourceText.includes("appendFileSync(")) {
    const scanSyncWriteInLoop = (node, loopVars) => {
      let nextVars = loopVars;
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      if (isLoop) {
        nextVars = new Set(loopVars ?? []);
        for (const v of collectLoopVariantVars(node, {
          includeLocals: true,
          includeMutatingMethods: false,
          includeNestedCallbackParams: true,
        })) {
          nextVars.add(v);
        }
      }
      if (
        loopVars !== null &&
        ts.isCallExpression(node) &&
        node.arguments.length >= 2 &&
        ((ts.isIdentifier(node.expression) &&
          (node.expression.text === "writeFileSync" ||
            node.expression.text === "appendFileSync")) ||
          (ts.isPropertyAccessExpression(node.expression) &&
            (node.expression.name.text === "writeFileSync" ||
              node.expression.name.text === "appendFileSync")))
      ) {
        const targetText = node.arguments[0].getText(sf);
        let dependsOnLoopVar = false;
        for (const v of loopVars) {
          if (new RegExp(`\\b${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(targetText)) {
            dependsOnLoopVar = true;
            break;
          }
        }
        if (!dependsOnLoopVar) {
          const fnName = ts.isIdentifier(node.expression)
            ? node.expression.text
            : node.expression.name.text;
          push(
            "sync-write-same-fd-in-loop",
            "high",
            node,
            `Calling \`${fnName}(${targetText}, ...)\` per iteration triggers one blocking kernel write syscall per item.`,
            "Buffer serialized lines into an array or chunked buffer and flush in a single write (or bounded 64KB+ chunks).",
          );
        }
      }
      ts.forEachChild(node, (c) =>
        scanSyncWriteInLoop(c, isLoop ? (nextVars ?? new Set()) : loopVars),
      );
    };
    scanSyncWriteInLoop(sf, null);
  }

  // -------------------------------------------------------------------------
  // Rule 202: regexp-compile-replace-in-loop (Round 1 Pi #7, BB #6, Kinloom #8)
  // Flags `new RegExp(...)` constructed inside a loop and immediately executed
  // via `.replace`/`.test`/`.exec`/`.match` inside the same loop.
  // -------------------------------------------------------------------------
  if (sourceText.includes("new RegExp(")) {
    const scanRegexpInLoop = (node, inLoop) => {
      const nextInLoop =
        inLoop ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      if (
        inLoop &&
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "RegExp"
      ) {
        // Check if executed directly (`new RegExp(...).exec(...)`) or assigned to a local and used in the same block
        const parent = node.parent;
        const isDirectExec =
          parent &&
          ts.isPropertyAccessExpression(parent) &&
          /^(?:test|exec|match|replace)$/.test(parent.name.text);
        let isLocalExec = false;
        if (
          parent &&
          ts.isVariableDeclaration(parent) &&
          ts.isIdentifier(parent.name) &&
          parent.parent?.parent?.parent &&
          ts.isBlock(parent.parent.parent.parent)
        ) {
          const varName = parent.name.text;
          const blockText = parent.parent.parent.parent.getText(sf);
          const isCached = /\.(?:set)\s*\([^)]*\b/.test(blockText) && blockText.includes(varName);
          if (
            !isCached &&
            (new RegExp(`\\b${varName}\\.(?:test|exec)\\s*\\(`).test(blockText) ||
              new RegExp(`\\.(?:replace|match|split)\\s*\\(\\s*${varName}\\b`).test(blockText))
          ) {
            isLocalExec = true;
          }
        }
        if (isDirectExec || isLocalExec) {
          push(
            "regexp-compile-replace-in-loop",
            "high",
            node,
            "`new RegExp(...)` compiled and executed inside a loop incurs per-iteration Irregexp compilation (and O(K^2 * S) scans when replacing on a growing string).",
            "Hoist a precompiled RegExp outside the loop, cache compiled patterns in a `Map`, or combine patterns into a single alternation RegExp.",
          );
        }
      }
      ts.forEachChild(node, (c) => scanRegexpInLoop(c, nextInLoop));
    };
    scanRegexpInLoop(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 203: interprocedural-rescan-in-loop (Round 1 Pi #6, Kinloom #2, BB #4)
  // 1-hop same-module call-graph rule: flags a loop over collection `C` calling
  // a same-file helper `fn(..., C, ...)` whose body contains a loop iterating
  // over that same parameter `C`, OR a loop over DOM elements calling a helper
  // that walks `.parentElement` with `getComputedStyle`.
  // -------------------------------------------------------------------------
  {
    const rescanHelpers = new Map(); // fnName -> Set<paramIndex> that it loops over
    const domAncestorHelpers = new Set();
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        const bodyText = stmt.body.getText(sf);
        if (
          /\bwhile\s*\(/.test(bodyText) &&
          /\.parentElement\b/.test(bodyText) &&
          /getComputedStyle\s*\(/.test(bodyText) &&
          !/\b(?:cache|memo|WeakMap|Map)\b/.test(bodyText)
        ) {
          domAncestorHelpers.add(stmt.name.text);
        }
        if (/\b(?:for|while)\s*\(/.test(bodyText)) {
          const loopedParamIdxs = new Set();
          stmt.parameters.forEach((p, idx) => {
            if (!ts.isIdentifier(p.name)) return;
            const pname = p.name.text;
            const esc = pname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            if (
              new RegExp(`\\bfor\\s*\\([^)]*\\b${esc}\\.length\\b`).test(bodyText) ||
              new RegExp(`\\bfor\\s*\\([^)]*\\bof\\s+${esc}\\b`).test(bodyText)
            ) {
              loopedParamIdxs.add(idx);
            }
          });
          if (loopedParamIdxs.size > 0) {
            rescanHelpers.set(stmt.name.text, loopedParamIdxs);
          }
        }
      }
    }
    if (rescanHelpers.size > 0 || domAncestorHelpers.size > 0) {
      const scanInterproc = (node, activeIterables) => {
        let nextIterables = activeIterables;
        const isLoop =
          ts.isForStatement(node) ||
          ts.isForOfStatement(node) ||
          ts.isForInStatement(node) ||
          ts.isWhileStatement(node) ||
          ts.isDoStatement(node);
        if (isLoop) {
          nextIterables = new Set(activeIterables ?? []);
          if (ts.isForOfStatement(node)) {
            nextIterables.add(node.expression.getText(sf));
          } else if (ts.isForStatement(node) && node.condition) {
            const condText = node.condition.getText(sf);
            const m = condText.match(/<\s*([A-Za-z_$][\w$.]*)\.length\b/);
            if (m) nextIterables.add(m[1]);
          }
        }
        if (
          activeIterables !== null &&
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression)
        ) {
          const calleeName = node.expression.text;
          if (domAncestorHelpers.has(calleeName)) {
            push(
              "interprocedural-rescan-in-loop",
              "high",
              node,
              `Calling \`${calleeName}(...)\` inside a loop repeatedly walks \`.parentElement\` with \`getComputedStyle\` per element (O(N * D) layout/style queries).`,
              `Memoize \`${calleeName}\` results per parent element in a \`Map\` outside the loop.`,
            );
          } else if (rescanHelpers.has(calleeName)) {
            const idxs = rescanHelpers.get(calleeName);
            for (const idx of idxs) {
              const arg = node.arguments[idx];
              if (arg && activeIterables.has(arg.getText(sf))) {
                push(
                  "interprocedural-rescan-in-loop",
                  "high",
                  node,
                  `Calling \`${calleeName}(..., ${arg.getText(sf)}, ...)\` inside a loop over \`${arg.getText(sf)}\` rescans the same collection per iteration (O(N^2)).`,
                  "Precompute an index/prefix state in a single O(N) pass outside the loop instead of rescanning the full collection per element.",
                );
                break;
              }
            }
          }
        }
        ts.forEachChild(node, (c) => scanInterproc(c, isLoop ? nextIterables : activeIterables));
      };
      scanInterproc(sf, null);
    }
  }

  // -------------------------------------------------------------------------
  // Rule 204: ephemeral-set-single-lookup-in-loop (Round 1 Kinloom #9)
  // Flags inline `new Set(arr).has(x)` inside loops or array HOF callbacks
  // (allocating and hashing a throwaway Set for a single membership check).
  // -------------------------------------------------------------------------
  if (sourceText.includes("new Set(") && sourceText.includes(".has(")) {
    const HOF_CB = new Set([
      "filter",
      "map",
      "forEach",
      "some",
      "every",
      "find",
      "findIndex",
      "reduce",
    ]);
    const scanEphemeralSet = (node, inLoop) => {
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node);
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        HOF_CB.has(node.expression.name.text) &&
        node.arguments.length >= 1 &&
        (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
      ) {
        scanEphemeralSet(node.expression, inLoop);
        scanEphemeralSet(node.arguments[0], true);
        return;
      }
      if (
        inLoop &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "has" &&
        ts.isNewExpression(node.expression.expression) &&
        ts.isIdentifier(node.expression.expression.expression) &&
        node.expression.expression.expression.text === "Set"
      ) {
        push(
          "ephemeral-set-single-lookup-in-loop",
          "medium",
          node,
          "`new Set(arr).has(x)` inside a loop allocates and hashes a throwaway `Set` for a single lookup on every iteration.",
          "Use `arr.includes(x)` directly (or hoist the `Set` outside the loop if `arr` is loop-invariant).",
        );
      }
      ts.forEachChild(node, (c) => scanEphemeralSet(c, inLoop || isLoop));
    };
    scanEphemeralSet(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 205: sync-busy-wait-spin-loop (Round 2 Pi #1: auth-storage.ts:89, settings-manager.ts:217)
  // Flags `while (Date.now() - start < ms) {}` / `performance.now()` empty busy-wait
  // spin loops that burn 100% CPU and freeze the Node/browser event loop.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("while") &&
    (sourceText.includes("Date.now()") || sourceText.includes("performance.now()"))
  ) {
    const scanBusyWait = (node) => {
      if (ts.isWhileStatement(node)) {
        const condText = node.expression.getText(sf);
        if (/(?:Date|performance)\.now\s*\(\s*\)\s*-\s*[A-Za-z_$][\w$]*\s*<=?/.test(condText)) {
          const isEmptyBody =
            ts.isEmptyStatement(node.statement) ||
            (ts.isBlock(node.statement) && node.statement.statements.length === 0);
          if (isEmptyBody) {
            push(
              "sync-busy-wait-spin-loop",
              "high",
              node,
              `Synchronous busy-wait spin loop \`while (${condText}) {}\` burns 100% CPU and freezes the entire event loop.`,
              "Convert the caller to `async` and yield with `await new Promise(r => setTimeout(r, delayMs))` (or `Atomics.wait` in a worker).",
            );
          }
        }
      }
      ts.forEachChild(node, scanBusyWait);
    };
    scanBusyWait(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 206: unbounded-async-poll-without-deadline (Round 2 Pi #10: llama/client.ts:260,317,361)
  // Flags `while (true)` / `for (;;)` loops in `async` functions that await both
  // a network/RPC poll and a fixed `sleep(...)` / `setTimeout` with no deadline or
  // retry counter, causing permanent hangs when an optional AbortSignal is omitted.
  // -------------------------------------------------------------------------
  if (
    /\b(?:while\s*\(\s*true\s*\)|for\s*\(\s*;\s*;\s*\))/.test(sourceText) &&
    /\bawait\b/.test(sourceText)
  ) {
    const scanUnboundedPoll = (node, inAsync) => {
      const nextAsync =
        inAsync ||
        ((ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node)) &&
          Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)));
      if (
        inAsync &&
        ((ts.isWhileStatement(node) && node.expression.kind === ts.SyntaxKind.TrueKeyword) ||
          (ts.isForStatement(node) && !node.condition))
      ) {
        const bodyText = node.statement.getText(sf);
        const hasSleep = /\bawait\s+(?:sleep|delay)\s*\(\s*\d+/.test(bodyText);
        const hasOtherAwait = (bodyText.match(/\bawait\b/g) ?? []).length >= 2;
        const hasDeadlineOrCap =
          /\b(?:deadline|timeout|maxAttempts|maxRetries|attempt\s*>=?|retries\s*>=?|Date\.now|performance\.now|AbortSignal\.timeout)\b/i.test(
            bodyText,
          );
        if (hasSleep && hasOtherAwait && !hasDeadlineOrCap) {
          push(
            "unbounded-async-poll-without-deadline",
            "high",
            node,
            "Unbounded `while (true)` async polling loop awaits fixed-delay `sleep(...)` with no deadline, max-attempt cap, or backoff, hanging forever if the target stalls.",
            "Enforce an explicit deadline (`Date.now() > deadline` or `AbortSignal.timeout(...)`) and exponential backoff.",
          );
        }
      }
      ts.forEachChild(node, (c) => scanUnboundedPoll(c, nextAsync));
    };
    scanUnboundedPoll(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 207: unbounded-fetch-under-inflight-guard (Round 2 BB #10: codex-device-login.ts:253)
  // Flags `fetch(url, { ... })` / `this.fetch(url, { ... })` with an object literal
  // lacking `signal` inside a `try { ... } finally { flag = false }` in-flight guard.
  // -------------------------------------------------------------------------
  if (sourceText.includes("fetch(") && sourceText.includes("finally")) {
    const scanFetchUnderGuard = (node) => {
      if (ts.isTryStatement(node) && node.finallyBlock) {
        const finallyText = node.finallyBlock.getText(sf);
        if (/=\s*false\b/.test(finallyText)) {
          const checkTry = (sub) => {
            if (ts.isFunctionLike(sub)) return;
            if (
              ts.isCallExpression(sub) &&
              ((ts.isIdentifier(sub.expression) && sub.expression.text === "fetch") ||
                (ts.isPropertyAccessExpression(sub.expression) &&
                  sub.expression.name.text === "fetch"))
            ) {
              const init = sub.arguments[1];
              if (
                init &&
                ts.isObjectLiteralExpression(init) &&
                !init.properties.some(
                  (p) =>
                    ts.isSpreadAssignment(p) ||
                    ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
                      ts.isIdentifier(p.name) &&
                      p.name.text === "signal"),
                )
              ) {
                push(
                  "unbounded-fetch-under-inflight-guard",
                  "high",
                  sub,
                  "`fetch(...)` inside a `try/finally` in-flight mutex guard omits `signal` / `AbortSignal.timeout(...)`, allowing a stalled socket to hold the guard for minutes.",
                  "Pass `signal: AbortSignal.timeout(timeoutMs)` (or combine with caller `AbortSignal.any`) so stalled requests release the in-flight guard promptly.",
                );
              }
            }
            ts.forEachChild(sub, checkTry);
          };
          checkTry(node.tryBlock);
        }
      }
      ts.forEachChild(node, scanFetchUnderGuard);
    };
    scanFetchUnderGuard(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 208: serial-loop-independent-keyed-lock (Round 2 BB #5: plugin-runtime.ts:2952)
  // Flags `for (const id of ids) { ... await with*Lock(id, ...) ... }` where each
  // iteration acquires an independent per-item lock yet runs strictly serially.
  // -------------------------------------------------------------------------
  if (/\bwith[A-Za-z]*Lock\s*\(/.test(sourceText)) {
    const scanKeyedLockLoop = (node) => {
      if (ts.isForOfStatement(node)) {
        let loopVar = null;
        if (
          ts.isVariableDeclarationList(node.initializer) &&
          node.initializer.declarations.length === 1 &&
          ts.isIdentifier(node.initializer.declarations[0].name)
        ) {
          loopVar = node.initializer.declarations[0].name.text;
        }
        if (loopVar) {
          const bodyText = node.statement.getText(sf);
          const esc = loopVar.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (
            new RegExp(
              `\\bawait\\s+(?:[\\w$.]+\\.)?with[A-Za-z]*Lock\\s*\\(\\s*${esc}(?:\\.[\\w$]+)?\\s*,`,
            ).test(bodyText)
          ) {
            push(
              "serial-loop-independent-keyed-lock",
              "high",
              node,
              `Loop acquires independent per-item locks keyed by \`${loopVar}\` yet awaits every iteration strictly serially.`,
              "Run independent keyed-lock items with bounded concurrency (e.g. `mapWithConcurrency(items, 4, ...)`) instead of serializing them.",
            );
          }
        }
      }
      ts.forEachChild(node, scanKeyedLockLoop);
    };
    scanKeyedLockLoop(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 209: sequential-try-await-blocks (Round 2 Kinloom #7: worker/src/index.ts:1069)
  // Flags >=3 consecutive `try { await fn(...); } catch {}` statements in the same
  // block where each is an independent fire-and-forget async task.
  // -------------------------------------------------------------------------
  if (sourceText.includes("try") && sourceText.includes("await")) {
    const isSingleAwaitTry = (stmt) => {
      if (!ts.isTryStatement(stmt) || stmt.tryBlock.statements.length !== 1) return false;
      const inner = stmt.tryBlock.statements[0];
      return ts.isExpressionStatement(inner) && ts.isAwaitExpression(inner.expression);
    };
    const scanSeqTryAwait = (node) => {
      if (ts.isBlock(node) && node.statements.length >= 3) {
        let runStart = -1;
        let runLen = 0;
        for (let i = 0; i < node.statements.length; i++) {
          if (isSingleAwaitTry(node.statements[i])) {
            if (runStart === -1) runStart = i;
            runLen++;
          } else {
            if (runLen >= 3) {
              push(
                "sequential-try-await-blocks",
                "high",
                node.statements[runStart],
                `${runLen} consecutive independent \`try { await ... } catch {}\` blocks serialize unrelated async tasks one-by-one.`,
                "Overlap independent maintenance/backfill tasks with `await Promise.allSettled([...])`.",
              );
            }
            runStart = -1;
            runLen = 0;
          }
        }
        if (runLen >= 3) {
          push(
            "sequential-try-await-blocks",
            "high",
            node.statements[runStart],
            `${runLen} consecutive independent \`try { await ... } catch {}\` blocks serialize unrelated async tasks one-by-one.`,
            "Overlap independent maintenance/backfill tasks with `await Promise.allSettled([...])`.",
          );
        }
      }
      ts.forEachChild(node, scanSeqTryAwait);
    };
    scanSeqTryAwait(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 210: all-or-nothing-sequential-downgrade (Round 2 Pi #6: agent-loop.ts:532)
  // Flags `if (... some(...) ...) return *Sequential(...); return *Parallel(...);`
  // where a single sequential item downgrades the entire batch to serial execution.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Sequential") && sourceText.includes("Parallel")) {
    const scanBatchDowngrade = (node) => {
      if (ts.isBlock(node)) {
        for (let i = 0; i < node.statements.length - 1; i++) {
          const s1 = node.statements[i];
          const s2 = node.statements[i + 1];
          if (ts.isIfStatement(s1) && ts.isReturnStatement(s2)) {
            const thenText = s1.thenStatement.getText(sf);
            const nextText = s2.getText(sf);
            if (/\b\w*Sequential\s*\(/.test(thenText) && /\b\w*Parallel\s*\(/.test(nextText)) {
              push(
                "all-or-nothing-sequential-downgrade",
                "high",
                s1,
                "All-or-nothing batch downgrade forces every parallel-safe item in the turn to execute serially whenever any single item requires sequential mode.",
                "Partition the batch into contiguous parallelizable runs separated by sequential barriers so parallel-safe items still run concurrently.",
              );
            }
          }
        }
      }
      ts.forEachChild(node, scanBatchDowngrade);
    };
    scanBatchDowngrade(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 211: serial-sql-in-chunk-loop (Round 2 Kinloom #9: weeklyDigest/store.ts:721)
  // Flags `for (let offset = 0; offset < arr.length; offset += CHUNK)` loops that
  // serially await read-only `SELECT ... IN (...)` queries per chunk.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes(".slice(") &&
    /\bSELECT\b/i.test(sourceText) &&
    sourceText.includes("await")
  ) {
    const scanSerialSqlChunk = (node) => {
      if (ts.isForStatement(node) && node.incrementor && /\+=/.test(node.incrementor.getText(sf))) {
        const bodyText = node.statement.getText(sf);
        if (
          /\.slice\s*\(/.test(bodyText) &&
          /\bawait\b/.test(bodyText) &&
          /\bSELECT\b[\s\S]*\bIN\s*\(/i.test(bodyText)
        ) {
          push(
            "serial-sql-in-chunk-loop",
            "medium",
            node,
            "Chunked `SELECT ... WHERE col IN (...)` loop awaits each chunk sequentially, multiplying DB round-trip latency.",
            "Execute read-only `IN (...)` chunks concurrently via `db.batch(...)` or bounded `Promise.all`.",
          );
        }
      }
      ts.forEachChild(node, scanSerialSqlChunk);
    };
    scanSerialSqlChunk(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 212: unbounded-promise-all-fetch-or-mutation (Round 2 Kinloom #2, #3, #8)
  // Flags `Promise.all(dynamicArr.map(async (...) => ...))` when the callback
  // awaits `fetch(...)` or mutating write APIs without a concurrency bound.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Promise.all(") && sourceText.includes(".map(")) {
    const MUTATION_OR_FETCH_RE =
      /\bawait\s+(?:[\w$.]+\.)?(?:fetch|mark\w+|clear\w+|delete\w+|remove\w+|update\w+|create\w+|upload\w+|write\w+|post\w*|put\w*|patch\w*)\s*\(/;
    const scanUnboundedPromiseAll = (node, inChunkLoop) => {
      const isChunkLoop =
        inChunkLoop ||
        (ts.isForStatement(node) &&
          Boolean(node.incrementor && /\+=/.test(node.incrementor.getText(sf))));
      if (
        !isChunkLoop &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "Promise" &&
        node.expression.name.text === "all" &&
        node.arguments.length === 1
      ) {
        const arg = node.arguments[0];
        if (
          ts.isCallExpression(arg) &&
          ts.isPropertyAccessExpression(arg.expression) &&
          arg.expression.name.text === "map" &&
          arg.arguments.length >= 1 &&
          (ts.isArrowFunction(arg.arguments[0]) || ts.isFunctionExpression(arg.arguments[0]))
        ) {
          const recv = arg.expression.expression;
          // Skip small literal arrays or bounded .slice(...)
          if (!ts.isArrayLiteralExpression(recv) && !/\.slice\s*\(/.test(recv.getText(sf))) {
            const cbText = arg.arguments[0].getText(sf);
            if (
              MUTATION_OR_FETCH_RE.test(cbText) &&
              !/\b(?:limit|semaphore|pLimit|concurrency)\b/i.test(cbText)
            ) {
              push(
                "unbounded-promise-all-fetch-or-mutation",
                "high",
                node,
                "Unbounded `Promise.all(items.map(async ...))` launches every fetch/mutation simultaneously with no concurrency cap, saturating sockets, DB write locks, and memory.",
                "Use a bounded concurrency pool (e.g. concurrency 4–6) or chunk the array into bounded slices.",
              );
            }
          }
        }
      }
      ts.forEachChild(node, (c) => scanUnboundedPromiseAll(c, isChunkLoop));
    };
    scanUnboundedPromiseAll(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 213: global-promise-mutex-holds-network-io (Round 2 BB #1, Pi #1)
  // Flags `withLockAsync(...)` or singleton promise-chain mutex callbacks that
  // directly await network/OAuth/subprocess calls (`fetch`, `*.refresh`, `spawn`).
  // -------------------------------------------------------------------------
  if (/\b(?:withLockAsync|withEvaluationLock|runExclusive)\s*\(/.test(sourceText)) {
    const scanLockNetworkIo = (node) => {
      if (
        ts.isCallExpression(node) &&
        node.arguments.length >= 1 &&
        ((ts.isIdentifier(node.expression) &&
          /^(?:withLockAsync|withEvaluationLock|runExclusive)$/.test(node.expression.text)) ||
          (ts.isPropertyAccessExpression(node.expression) &&
            /^(?:withLockAsync|runExclusive)$/.test(node.expression.name.text)))
      ) {
        const cb = node.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
        if (cb) {
          const cbText = cb.getText(sf);
          if (
            /\bawait\s+(?:[\w$.]+\.)?(?:fetch|refresh|spawn|execFile|compact\w*)\s*\(/.test(cbText)
          ) {
            push(
              "global-promise-mutex-holds-network-io",
              "high",
              node,
              "Lock/mutex critical section awaits slow network/subprocess/RPC I/O, head-of-line blocking all unrelated callers behind the lock.",
              "Perform network/RPC I/O outside the lock (or shard the lock by resource/provider key) and hold the lock only for the brief state commit.",
            );
          }
        }
      }
      ts.forEachChild(node, scanLockNetworkIo);
    };
    scanLockNetworkIo(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 214: redundant-read-after-write-in-loop (Round 2 BB #7: docs/server.ts:1344)
  // Flags loops that await `writeFile(...)` and then immediately await `readFile(...)`
  // in the same loop body, doubling remote/disk I/O round-trips.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("writeFile") &&
    sourceText.includes("readFile") &&
    sourceText.includes("await")
  ) {
    const scanReadAfterWriteLoop = (node) => {
      if (ts.isForOfStatement(node) || ts.isForStatement(node)) {
        const bodyText = node.statement.getText(sf);
        const writeIdx = bodyText.search(/\bawait\s+(?:[\w$.]+\.)?writeFile\s*\(/);
        if (writeIdx !== -1) {
          const afterWrite = bodyText.slice(writeIdx + 10);
          if (/\bawait\s+(?:[\w$.]+\.)?readFile\s*\(/.test(afterWrite)) {
            push(
              "redundant-read-after-write-in-loop",
              "medium",
              node,
              "Loop awaits `writeFile(...)` and immediately awaits `readFile(...)` on the written file, doubling remote/disk I/O round-trips.",
              "Compute hashes/metadata directly from the written content buffer instead of re-reading the file back from disk/RPC.",
            );
          }
        }
      }
      ts.forEachChild(node, scanReadAfterWriteLoop);
    };
    scanReadAfterWriteLoop(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 215: oneshot-schedule-flag-never-reset (Round 3 BB #4: code-fence-box-memory.ts:36,57)
  // Flags `let flag = false; ... if (flag) return; flag = true; schedule(fn)`
  // where `flag = false` is never reset inside `fn`, permanently disabling periodic
  // trim/flush/gc callbacks after the very first invocation.
  // -------------------------------------------------------------------------
  if (
    /\b(?:setTimeout|requestIdleCallback|requestBrowserIdle|requestAnimationFrame|queueMicrotask)\s*\(/.test(
      sourceText,
    )
  ) {
    const scheduleFlags = new Set();
    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer?.kind === ts.SyntaxKind.FalseKeyword &&
            /(?:scheduled|queued|pending|trim|flush|prune|dirty)/i.test(decl.name.text)
          ) {
            scheduleFlags.add(decl.name.text);
          }
        }
      }
    }
    if (scheduleFlags.size > 0) {
      for (const flag of scheduleFlags) {
        const esc = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const hasGuard = new RegExp(
          `if\\s*\\(\\s*${esc}\\s*\\)\\s*return\\s*;?[\\s\\S]{0,80}${esc}\\s*=\\s*true\\b`,
        ).test(sourceText);
        let hasReset = false;
        const checkReset = (n, inTestResetFn) => {
          const isTestFn =
            inTestResetFn ||
            (ts.isFunctionDeclaration(n) && Boolean(n.name && /ForTest/i.test(n.name.text)));
          if (
            !isTestFn &&
            ts.isBinaryExpression(n) &&
            n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isIdentifier(n.left) &&
            n.left.text === flag &&
            n.right.kind === ts.SyntaxKind.FalseKeyword
          ) {
            hasReset = true;
            return;
          }
          if (!hasReset) ts.forEachChild(n, (c) => checkReset(c, isTestFn));
        };
        checkReset(sf, false);
        if (hasGuard && !hasReset) {
          const scanFlagDecl = (node) => {
            if (
              ts.isVariableDeclaration(node) &&
              ts.isIdentifier(node.name) &&
              node.name.text === flag
            ) {
              push(
                "oneshot-schedule-flag-never-reset",
                "high",
                node,
                `Scheduling guard \`${flag}\` is set to \`true\` before scheduling work but never reset to \`false\` when the callback runs, permanently disabling subsequent trim/flush passes.`,
                `Reset \`${flag} = false\` inside the scheduled callback (in a \`finally\` block) so future writes can reschedule trimming/flushing.`,
              );
            }
            ts.forEachChild(node, scanFlagDecl);
          };
          scanFlagDecl(sf);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule 216: ttl-map-no-global-eviction (Round 3 Kinloom #1/#2, BB #1/#2, Pi #9)
  // Flags a class-level `Map` that tracks per-key expiry/window timestamps and
  // only prunes on single-key lookup or TTL-only sweep with no unconditional
  // max-size eviction, allowing unbounded growth under high key cardinality.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("new Map") &&
    /\b(?:expires|expiresAt|cutoff|windowMs|ttlMs|MINUTE)\b/.test(sourceText)
  ) {
    const scanTtlClass = (node) => {
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        const classText = node.getText(sf);
        const hasCapEviction =
          /\.keys\(\)\.next\(\)\.value/.test(classText) ||
          /\.size\s*>=?\s*(?:MAX_|this\.max|maxEntries|limit)/i.test(classText);
        if (!hasCapEviction) {
          for (const member of node.members) {
            if (
              ts.isPropertyDeclaration(member) &&
              member.initializer &&
              /new\s+Map\b/.test(member.initializer.getText(sf))
            ) {
              const propName = member.name.getText(sf);
              const esc = propName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              if (
                new RegExp(`this\\.${esc}\\.set\\s*\\(`).test(classText) &&
                /\b(?:expires|expiresAt|cutoff|now\s*-\s*\w+\.from)\b/.test(classText)
              ) {
                push(
                  "ttl-map-no-global-eviction",
                  "high",
                  member,
                  `TTL/rate-limiter Map \`${propName}\` has no unconditional max-size eviction cap, allowing unbounded memory growth under high key cardinality.`,
                  `Enforce a hard max-entries cap with LRU/FIFO eviction (\`while (this.${propName}.size >= MAX) this.${propName}.delete(this.${propName}.keys().next().value)\`) alongside TTL pruning.`,
                );
                break;
              }
            }
          }
        }
      }
      ts.forEachChild(node, scanTtlClass);
    };
    scanTtlClass(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 217: byte-loop-charcode-base64 (Round 3 Kinloom #3: crypto.ts:13)
  // Flags `for (const b of bytes) binary += String.fromCharCode(b); btoa(binary)`
  // which allocates millions of ConsString nodes and 3-5x peak RAM on large buffers.
  // -------------------------------------------------------------------------
  if (sourceText.includes("String.fromCharCode") && sourceText.includes("btoa(")) {
    const scanByteBase64 = (node) => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node)) &&
        node.body
      ) {
        const bodyText = node.body.getText(sf);
        if (
          /\bfor\s*\([\s\S]*?\)\s*\{[\s\S]*?\+=\s*String\.fromCharCode\s*\(/.test(bodyText) &&
          /\bbtoa\s*\(/.test(bodyText)
        ) {
          push(
            "byte-loop-charcode-base64",
            "high",
            node,
            "Building a binary string byte-by-byte with `+= String.fromCharCode(byte)` before `btoa(...)` causes massive ConsString/GC amplification on multi-MB payloads.",
            "Use `Buffer.from(bytes).toString('base64')` / `Uint8Array.prototype.toBase64()` or chunked `String.fromCharCode.apply(null, chunk)` (8–32 KiB chunks).",
          );
          return;
        }
      }
      ts.forEachChild(node, scanByteBase64);
    };
    scanByteBase64(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 218: readablestream-async-start-no-cancel (Round 3 Kinloom #8: memberCompileRoute.ts:107)
  // Flags `new ReadableStream({ async start(controller) { ... await ... } })`
  // with no `cancel()` callback, leaving abandoned producers & timers running.
  // -------------------------------------------------------------------------
  if (sourceText.includes("new ReadableStream")) {
    const scanReadableStart = (node) => {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "ReadableStream" &&
        node.arguments &&
        node.arguments.length >= 1 &&
        ts.isObjectLiteralExpression(node.arguments[0])
      ) {
        const props = node.arguments[0].properties;
        let asyncStart = null;
        let hasCancel = false;
        for (const p of props) {
          if (ts.isMethodDeclaration(p) && ts.isIdentifier(p.name)) {
            if (p.name.text === "cancel") hasCancel = true;
            if (
              p.name.text === "start" &&
              p.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
            ) {
              asyncStart = p;
            }
          } else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name)) {
            if (p.name.text === "cancel") hasCancel = true;
            if (
              p.name.text === "start" &&
              (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer)) &&
              p.initializer.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
            ) {
              asyncStart = p;
            }
          }
        }
        if (asyncStart && !hasCancel && /\bawait\b/.test(asyncStart.getText(sf))) {
          push(
            "readablestream-async-start-no-cancel",
            "high",
            node,
            "`new ReadableStream({ async start(...) })` omits a `cancel()` handler, so client disconnects leave heavy async producers and timers running concurrently.",
            "Wire an `AbortController` into `start(...)` and call `abortController.abort()` inside `cancel()` so abandoned streams stop immediately.",
          );
        }
      }
      ts.forEachChild(node, scanReadableStart);
    };
    scanReadableStart(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 219: redundant-response-uint8array-clone (Round 3 Kinloom #9: cookbookExportRoutes.ts:418)
  // Flags `new Response(new Uint8Array(buf), ...)` cloning a local Uint8Array payload.
  // -------------------------------------------------------------------------
  if (sourceText.includes("new Response(") && sourceText.includes("new Uint8Array(")) {
    const scanRespClone = (node) => {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Response" &&
        node.arguments &&
        node.arguments.length >= 1
      ) {
        const arg0 = node.arguments[0];
        if (
          ts.isNewExpression(arg0) &&
          ts.isIdentifier(arg0.expression) &&
          arg0.expression.text === "Uint8Array" &&
          arg0.arguments &&
          arg0.arguments.length === 1 &&
          (ts.isIdentifier(arg0.arguments[0]) || ts.isPropertyAccessExpression(arg0.arguments[0]))
        ) {
          push(
            "redundant-response-uint8array-clone",
            "medium",
            node,
            `\`new Response(${arg0.getText(sf)})\` performs a full synchronous copy of the binary payload right before returning the Response.`,
            "Pass the owned `Uint8Array` (or its `ArrayBuffer` when unshared) directly to `new Response(bytes, ...)` to avoid doubling peak memory.",
          );
        }
      }
      ts.forEachChild(node, scanRespClone);
    };
    scanRespClone(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 220: bounded-inner-unbounded-outer-map (Round 3 BB #8: recentlyClosedPanelTabs.ts)
  // Flags a module-level `Map` whose inner array is bounded via `length > N` +
  // `splice`/`shift`, while the outer Map has no size bound or eviction.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("new Map") &&
    (sourceText.includes(".splice(") || sourceText.includes(".shift("))
  ) {
    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            /new\s+Map\b/.test(decl.initializer.getText(sf))
          ) {
            const mapName = decl.name.text;
            const esc = mapName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const hasOuterCap = new RegExp(`\\b${esc}\\.size\\s*>=?`).test(sourceText);
            const hasInnerTrim = new RegExp(
              `const\\s+(\\w+)\\s*=\\s*${esc}\\.get\\([\\s\\S]{0,180}\\1\\.length\\s*>\\s*\\d+[\\s\\S]{0,80}\\1\\.(?:splice|shift)\\s*\\(`,
            ).test(sourceText);
            if (!hasOuterCap && hasInnerTrim) {
              push(
                "bounded-inner-unbounded-outer-map",
                "high",
                decl,
                `Module-level Map \`${mapName}\` caps its inner per-key array but has no max-size eviction on the outer Map, leaking one bucket per historical key forever.`,
                `Add an LRU/FIFO size cap on \`${mapName}\` (\`if (${mapName}.size > MAX_KEYS) ${mapName}.delete(${mapName}.keys().next().value)\`).`,
              );
            }
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Rule 221: reader-release-lock-without-cancel (Round 3 Pi #7: anthropic-messages.ts:659 + 4 files)
  // Flags `reader = body.getReader(); try { ... } finally { reader.releaseLock(); }`
  // where `finally` releases the lock without cancelling unread streams on early exit.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".getReader(") && sourceText.includes(".releaseLock(")) {
    const scanReaderFinally = (node) => {
      if (ts.isTryStatement(node) && node.finallyBlock) {
        const tryText = node.tryBlock.getText(sf);
        const finallyText = node.finallyBlock.getText(sf);
        const relMatch = finallyText.match(/\b([A-Za-z_$][\w$]*)\.releaseLock\s*\(\s*\)/);
        if (relMatch) {
          const readerName = relMatch[1];
          const esc = readerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const hasEarlyExit = /\b(?:throw|return|yield)\b/.test(tryText);
          const hasCancel =
            new RegExp(`\\b${esc}\\.cancel\\s*\\(`).test(finallyText) ||
            /\.body\??\.cancel\s*\(/.test(finallyText);
          if (hasEarlyExit && !hasCancel && new RegExp(`\\b${esc}\\.read\\s*\\(`).test(tryText)) {
            push(
              "reader-release-lock-without-cancel",
              "high",
              node.finallyBlock,
              `\`${readerName}.releaseLock()\` in \`finally\` without cancelling unread streams leaks the underlying Undici/HTTP socket and receive buffers on abort, throw, or early \`break\`.`,
              `Track \`let finished = false\` (set on \`done\`) and call \`if (!finished) void ${readerName}.cancel().catch(() => {});\` before \`${readerName}.releaseLock()\`.`,
            );
          }
        }
      }
      ts.forEachChild(node, scanReaderFinally);
    };
    scanReaderFinally(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 222: unbounded-stderr-data-concat (Round 3 Pi #8: rpc-client.ts:104)
  // Flags `.on("data", (chunk) => { this.stderr += ... })` accumulating subprocess
  // output onto a class field with no length/slice cap.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".on(") && sourceText.includes("data") && sourceText.includes("+=")) {
    const scanDataConcat = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "on" &&
        node.arguments.length >= 2 &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text === "data" &&
        (ts.isArrowFunction(node.arguments[1]) || ts.isFunctionExpression(node.arguments[1]))
      ) {
        const cbText = node.arguments[1].getText(sf);
        const concatMatch = cbText.match(/\bthis\.([A-Za-z_$][\w$]*)\s*\+=\s*/);
        if (
          concatMatch &&
          !/\.slice\s*\(\s*-|\b(?:maxBytes|maxChars|MAX_|LIMIT|cap|truncate)\b/i.test(cbText)
        ) {
          push(
            "unbounded-stderr-data-concat",
            "high",
            node,
            `Streaming \`.on("data", ...)\` appends unconditionally to \`this.${concatMatch[1]}\` with no length/byte cap, causing unbounded heap growth over long-lived processes.`,
            `Keep only a bounded tail window (e.g. \`if (this.${concatMatch[1]}.length > MAX_TAIL) this.${concatMatch[1]} = this.${concatMatch[1]}.slice(-MAX_TAIL);\`).`,
          );
        }
      }
      ts.forEachChild(node, scanDataConcat);
    };
    scanDataConcat(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 223: inline-abort-listener-in-promise (Round 3 Pi #10: utils/sleep.ts:13, send.ts:62)
  // Flags `signal.addEventListener("abort", () => ...)` inside `new Promise(...)`
  // that also settles independently (`setTimeout`, `onload`, `on("close")`), since
  // an inline listener can never be removed on normal completion.
  // -------------------------------------------------------------------------
  if (sourceText.includes("addEventListener(") && sourceText.includes("new Promise")) {
    const scanInlineAbort = (node) => {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Promise" &&
        node.arguments &&
        node.arguments.length >= 1 &&
        (ts.isArrowFunction(node.arguments[0]) || ts.isFunctionExpression(node.arguments[0]))
      ) {
        const execText = node.arguments[0].getText(sf);
        const hasIndependentSettle =
          /\b(?:setTimeout|onload|onerror|onclose|once\s*\(\s*["'](?:close|exit|end|finish)["'])/.test(
            execText,
          );
        if (hasIndependentSettle) {
          const findInline = (sub) => {
            if (
              ts.isCallExpression(sub) &&
              ts.isPropertyAccessExpression(sub.expression) &&
              sub.expression.name.text === "addEventListener" &&
              sub.arguments.length >= 2 &&
              ts.isStringLiteral(sub.arguments[0]) &&
              sub.arguments[0].text === "abort" &&
              (ts.isArrowFunction(sub.arguments[1]) || ts.isFunctionExpression(sub.arguments[1]))
            ) {
              push(
                "inline-abort-listener-in-promise",
                "high",
                sub,
                'Inline `addEventListener("abort", () => ...)` inside a Promise with normal completion paths can never be removed via `removeEventListener`, leaking closures on long-lived `AbortSignal`s.',
                'Bind a named `const onAbort = () => ...` handler and call `signal?.removeEventListener("abort", onAbort)` when the Promise settles normally.',
              );
            }
            ts.forEachChild(sub, findInline);
          };
          findInline(node.arguments[0]);
        }
      }
      ts.forEachChild(node, scanInlineAbort);
    };
    scanInlineAbort(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 224: offscreen-canvas-toblob-no-release (Round 3 Kinloom #10: wallPrintExport.ts:285)
  // Flags offscreen `document.createElement("canvas")` passed to `.toBlob(...)`
  // without releasing the backing store (`canvas.width = 0; canvas.height = 0`).
  // -------------------------------------------------------------------------
  if (sourceText.includes("createElement(") && sourceText.includes(".toBlob(")) {
    const scanOffscreenCanvas = (node) => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node)) &&
        node.body
      ) {
        const bodyText = node.body.getText(sf);
        const m = bodyText.match(
          /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*document\.createElement\s*\(\s*["']canvas["']\s*\)/,
        );
        if (m) {
          const cv = m[1];
          const esc = cv.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const callsToBlob = new RegExp(`\\b${esc}\\.toBlob\\s*\\(`).test(bodyText);
          const attachedToDom = new RegExp(
            `(?:appendChild|append|replaceChildren)\\s*\\([^)]*\\b${esc}\\b`,
          ).test(bodyText);
          const released = new RegExp(`\\b${esc}\\.width\\s*=\\s*0\\b`).test(bodyText);
          if (callsToBlob && !attachedToDom && !released) {
            push(
              "offscreen-canvas-toblob-no-release",
              "medium",
              node,
              `Offscreen canvas \`${cv}\` calls \`.toBlob(...)\` without releasing its RGBA backing store (\`${cv}.width = 0; ${cv}.height = 0\`), pinning tens of MB of GPU/RAM on mobile Safari.`,
              `Reset \`${cv}.width = 0; ${cv}.height = 0;\` inside the \`.toBlob(...)\` callback once encoding finishes.`,
            );
            return;
          }
        }
      }
      ts.forEachChild(node, scanOffscreenCanvas);
    };
    scanOffscreenCanvas(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 225: sqlite-wal-missing-synchronous-normal (Round 4 BB #1: plugin-api.ts:860)
  // Flags SQLite `journal_mode = WAL` initialization when `synchronous` is never
  // configured on the handle (leaving `synchronous = FULL`, which forces per-commit
  // fsync / F_FULLFSYNC blocking the event loop).
  // -------------------------------------------------------------------------
  if (/journal_mode\s*=\s*WAL/i.test(sourceText) && !/\bsynchronous\s*=/i.test(sourceText)) {
    const scanWalSync = (node) => {
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        /journal_mode\s*=\s*WAL/i.test(node.text)
      ) {
        push(
          "sqlite-wal-missing-synchronous-normal",
          "high",
          node,
          "SQLite enables `journal_mode = WAL` without setting `PRAGMA synchronous = NORMAL`, leaving `synchronous = FULL` (blocking `fsync`/`F_FULLFSYNC` on every write transaction).",
          "Set `PRAGMA synchronous = NORMAL` alongside `journal_mode = WAL` (crash-safe in WAL mode without per-commit fsync stalls).",
        );
      }
      ts.forEachChild(node, scanWalSync);
    };
    scanWalSync(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 226: drizzle-pg-unindexed-cascade-fk (Round 4 BB #3: connect-db/src/schema.ts)
  // Flags Drizzle `pgTable(...)` foreign-key columns with `onDelete: "cascade"`
  // or `"set null"` that have no matching `index(...)`/`uniqueIndex(...)` leading
  // on that column (PostgreSQL never auto-indexes FKs -> full Seq Scan on parent DELETE).
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("pgTable(") &&
    /onDelete\s*:\s*["'](?:cascade|set null)["']/.test(sourceText)
  ) {
    const scanPgTableFks = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "pgTable" &&
        node.arguments.length >= 2 &&
        ts.isObjectLiteralExpression(node.arguments[1])
      ) {
        const colsObj = node.arguments[1];
        const indexesArg = node.arguments[2];
        const indexesText = indexesArg ? indexesArg.getText(sf) : "";
        for (const prop of colsObj.properties) {
          if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
          const colName = prop.name.text;
          const initText = prop.initializer.getText(sf);
          if (
            /\.references\s*\([\s\S]*onDelete\s*:\s*["'](?:cascade|set null)["']/.test(initText) &&
            !/\.(?:primaryKey|unique)\s*\(/.test(initText)
          ) {
            const esc = colName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const isLeadingIndexed = new RegExp(
              `(?:uniqueIndex|index)\\s*\\([^)]*\\)\\s*\\.on\\s*\\(\\s*\\w+\\.${esc}\\b`,
            ).test(indexesText);
            if (!isLeadingIndexed) {
              push(
                "drizzle-pg-unindexed-cascade-fk",
                "high",
                prop,
                `PostgreSQL foreign key \`${colName}\` has \`onDelete: cascade/set null\` with no leading index, causing a full \`Seq Scan\` whenever a parent row is deleted.`,
                `Add \`index("...").on(table.${colName})\` to the \`pgTable\` index list.`,
              );
            }
          }
        }
      }
      ts.forEachChild(node, scanPgTableFks);
    };
    scanPgTableFks(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 227: sql-unbounded-cte-groupby-before-limit (Round 4 Pi #1: telemetry-sqlite/store.ts:121)
  // Flags `WITH <cte> AS (SELECT ... GROUP BY ...)` (with no inner WHERE/LIMIT)
  // followed by an outer `SELECT ... FROM <cte> ... ORDER BY ... LIMIT`.
  // -------------------------------------------------------------------------
  if (
    /\bWITH\b/i.test(sourceText) &&
    /\bGROUP\s+BY\b/i.test(sourceText) &&
    /\bLIMIT\b/i.test(sourceText)
  ) {
    const scanUnboundedCte = (node) => {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateExpression(node)
      ) {
        const text = node.getText(sf);
        const cteMatch = text.match(
          /\bWITH\s+(\w+)\s+AS\s*\(\s*SELECT\b([\s\S]*?)\bGROUP\s+BY\b([\s\S]*?)\)\s*SELECT\b([\s\S]*)\bORDER\s+BY\b[\s\S]*\bLIMIT\b/i,
        );
        if (cteMatch) {
          const innerBody = cteMatch[2] + cteMatch[3];
          if (!/\bWHERE\b/i.test(innerBody) && !/\bLIMIT\b/i.test(innerBody)) {
            push(
              "sql-unbounded-cte-groupby-before-limit",
              "high",
              node,
              `Unbounded CTE \`${cteMatch[1]}\` runs \`GROUP BY\` over the entire table before the outer \`ORDER BY ... LIMIT\`, preventing SQLite from pushing filters or limits down into the index.`,
              "Filter the base table inside the CTE (or pre-aggregate / index the outer sort key) before running `GROUP BY`.",
            );
            return;
          }
        }
      }
      ts.forEachChild(node, scanUnboundedCte);
    };
    scanUnboundedCte(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 228: sql-or-equality-disables-index-seek (Round 4 Kinloom #1: sqlRecipesRepository.ts:238)
  // Flags `WHERE ... (colA = ? OR colB = ?) ... ORDER BY CASE WHEN colA = ? ... LIMIT 1`
  // which causes SQLite to abandon index seeks and full-scan the table instead of UNION ALL.
  // -------------------------------------------------------------------------
  if (/\bORDER\s+BY\s+CASE\s+WHEN\b/i.test(sourceText) && /\bOR\b/i.test(sourceText)) {
    const scanOrCaseLimit = (node) => {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateExpression(node)
      ) {
        const text = node.getText(sf);
        const m = text.match(
          /\(\s*([a-zA-Z_][\w.]*)\s*=\s*\?\s+OR\s+([a-zA-Z_][\w.]*)\s*=\s*\?\s*\)[\s\S]*\bORDER\s+BY\s+CASE\s+WHEN\b[\s\S]*\bLIMIT\s+1\b/i,
        );
        if (m && m[1] !== m[2]) {
          push(
            "sql-or-equality-disables-index-seek",
            "high",
            node,
            `\`(${m[1]} = ? OR ${m[2]} = ?)\` combined with \`ORDER BY CASE WHEN ... LIMIT 1\` defeats SQLite index seeks and forces a full-table scan + temp B-tree sort.`,
            `Rewrite as two indexed point seeks joined by \`UNION ALL\` (or query \`${m[1]} = ?\` first and fall back to \`${m[2]} = ?\`).`,
          );
          return;
        }
      }
      ts.forEachChild(node, scanOrCaseLimit);
    };
    scanOrCaseLimit(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 229: sql-offset-pagination-loop (Round 4 Kinloom #5: memberCompileEpub.ts:81)
  // Flags `while`/`for` loops that increment `offset += ...` while awaiting a
  // paginated DB/repo call passing `offset` (O(P * N) OFFSET skip amplification).
  // -------------------------------------------------------------------------
  if (/\boffset\s*\+=/i.test(sourceText) && sourceText.includes("await")) {
    const scanOffsetLoop = (node) => {
      if (ts.isWhileStatement(node) || ts.isForStatement(node) || ts.isDoStatement(node)) {
        const bodyText = node.statement.getText(sf);
        if (
          /\boffset\s*\+=/i.test(bodyText) &&
          /\bawait\b[\s\S]*\boffset\b/.test(bodyText) &&
          !/\bcursor\b/i.test(bodyText)
        ) {
          push(
            "sql-offset-pagination-loop",
            "high",
            node,
            "Paginating a database query in a loop by incrementing `offset += ...` scans and discards O(P * N) rows across pages.",
            "Use keyset/cursor pagination (`WHERE id > ? ORDER BY id LIMIT ?`) or fetch only the needed scalar columns in a single bounded query.",
          );
          return;
        }
      }
      ts.forEachChild(node, scanOffsetLoop);
    };
    scanOffsetLoop(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 230: sql-non-sargable-lower-like (Round 4 Kinloom #6, BB #4)
  // Flags SQL `LOWER(col) LIKE ?` predicates which prevent B-tree index usage.
  // -------------------------------------------------------------------------
  if (/\bLOWER\s*\([^)]+\)\s+LIKE\s+\?/i.test(sourceText)) {
    const scanLowerLike = (node) => {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateExpression(node)
      ) {
        const text = node.getText(sf);
        if (/\bLOWER\s*\(\s*[a-zA-Z_][\w.]*\s*\)\s+LIKE\s+\?/i.test(text)) {
          push(
            "sql-non-sargable-lower-like",
            "medium",
            node,
            "Non-sargable `LOWER(col) LIKE ?` predicate defeats B-tree indexes and forces a full-table scan.",
            "Use an FTS5 virtual table for substring search, or a `COLLATE NOCASE` / normalized column index for prefix search.",
          );
          return;
        }
      }
      ts.forEachChild(node, scanLowerLike);
    };
    scanLowerLike(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 231: fs-path-append-in-for-await-stream (Round 4 Pi #7: sync/filesystem.ts:360)
  // Flags `for await (const chunk of stream)` calling `appendFile(path, chunk)`
  // per chunk (open + write + close syscalls on every stream chunk).
  // -------------------------------------------------------------------------
  if (sourceText.includes("appendFile(") && /for\s+await\s*\(/.test(sourceText)) {
    const scanStreamAppend = (node) => {
      if (ts.isForOfStatement(node) && node.awaitModifier) {
        const bodyText = node.statement.getText(sf);
        if (/\bappendFile\s*\(/.test(bodyText)) {
          push(
            "fs-path-append-in-for-await-stream",
            "high",
            node,
            "Calling path-based `appendFile(path, chunk)` inside `for await (const chunk of stream)` opens, writes, and closes the file on every chunk.",
            "Open a single `FileHandle` (`fs.promises.open`) or `createWriteStream(path)` before the loop and write chunks through the open descriptor.",
          );
          return;
        }
      }
      ts.forEachChild(node, scanStreamAppend);
    };
    scanStreamAppend(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 232: localstorage-keyscan-in-read (Round 4 BB #9: last-known-cache.ts:54-110)
  // Flags `localStorage.key(i)` loops inside a cache `read`/`get` method or
  // invoked unconditionally from a `read:` property handler.
  // -------------------------------------------------------------------------
  if (sourceText.includes("localStorage.key(") && sourceText.includes("localStorage.length")) {
    const scanLsKeyScan = (node) => {
      if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        (node.name.text === "read" || node.name.text === "get") &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        const fnText = node.initializer.getText(sf);
        if (
          /\b(?:prune|trim|sweep|cleanup)\w*\s*\(/.test(fnText) ||
          /localStorage\.key\s*\(/.test(fnText)
        ) {
          push(
            "localstorage-keyscan-in-read",
            "high",
            node,
            "Cache `read`/`get` path triggers a synchronous O(N) `localStorage.key(i)` full keyspace scan on every lookup.",
            "Move `localStorage` pruning to `write()` (only when inserting a new key past `maxEntries`) and keep reads O(1).",
          );
        }
      }
      ts.forEachChild(node, scanLsKeyScan);
    };
    scanLsKeyScan(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 233: idb-full-keys-scan-prefix-filter (Round 4 BB #10: voice-recording-store.ts:103)
  // Flags `(await keys(store)).filter(...)` / `(await store.getAllKeys()).filter(...)`
  // filtering IndexedDB keys in JS by prefix/tuple instead of `IDBKeyRange.bound`.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes("keys(") || sourceText.includes("getAllKeys(")) &&
    sourceText.includes(".filter(")
  ) {
    const scanIdbKeysFilter = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "filter" &&
        node.arguments.length >= 1
      ) {
        const recvText = node.expression.expression.getText(sf);
        const cbText = node.arguments[0].getText(sf);
        const isIdbKeys = /\bawait\s+(?:keys\s*\([^)]*store|[\w$.]+\.getAllKeys\s*\(\s*\))/i.test(
          recvText,
        );
        const isPrefixFilter = /\[\s*0\s*\]\s*===|\.startsWith\s*\(/.test(cbText);
        if (isIdbKeys && isPrefixFilter) {
          push(
            "idb-full-keys-scan-prefix-filter",
            "high",
            node,
            "Scanning all IndexedDB keys via `keys(store)` / `getAllKeys()` and filtering by prefix/tuple in JS performs a full object-store scan on every lookup.",
            'Query a bounded B-tree range using `IDBKeyRange.bound([prefix, ""], [prefix, "\\uffff"])` (or hydrate once globally).',
          );
        }
      }
      ts.forEachChild(node, scanIdbKeysFilter);
    };
    scanIdbKeysFilter(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 234: sqlite-select-one-before-insert-in-loop (Round 4 Pi #5: host-data.ts:464)
  // Flags `for` loops that `await step.get(exists, ...)` (`SELECT 1 ...`) before
  // inserting each row, doubling SQL round-trips inside a write transaction.
  // -------------------------------------------------------------------------
  if (/\bSELECT\s+1\b/i.test(sourceText) && sourceText.includes("await")) {
    const scanSelectBeforeInsert = (node) => {
      if (ts.isForOfStatement(node) || ts.isForStatement(node)) {
        const bodyText = node.statement.getText(sf);
        if (
          /\bawait\s+[\w$.]+\.get\s*\(\s*(?:exists\b|["'`]\s*SELECT\s+1\b)/i.test(bodyText) &&
          /\bawait\s+(?:applyWrite|[\w$.]+\.(?:run|put|insert))\s*\(/i.test(bodyText)
        ) {
          push(
            "sqlite-select-one-before-insert-in-loop",
            "high",
            node,
            "Running a per-row `SELECT 1` existence probe before each `INSERT` inside a loop doubles SQL round-trips while holding the write transaction lock.",
            "Let SQLite's `PRIMARY KEY` / `UNIQUE` constraint enforce uniqueness (or batch-check keys once with `json_each(?)` before the loop).",
          );
        }
      }
      ts.forEachChild(node, scanSelectBeforeInsert);
    };
    scanSelectBeforeInsert(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 235: top-level-schema-jit-compile (Round 5 Pi #1: theme-schema.ts:92,
  // Kinloom #5: builtinAdminDocs.ts:170)
  // Flags module top-level `TypeCompiler.Compile(...)`, `Compile(*Schema)`,
  // `ajv.compile(...)`, or `*Schema.parse(...)` on static literal arrays, which
  // burns hundreds of milliseconds of JIT compilation/validation on every cold boot.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("Compile(") ||
    sourceText.includes(".compile(") ||
    sourceText.includes(".parse(")
  ) {
    const scanTopLevelInit = (node) => {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node)
      ) {
        return;
      }
      if (ts.isCallExpression(node)) {
        const calleeText = node.expression.getText(sf);
        const firstArgText = node.arguments[0]?.getText(sf) ?? "";
        const isJitCompile =
          /(?:^|\.)(?:TypeCompiler\.Compile|ajv\.compile)$/.test(calleeText) ||
          (calleeText === "Compile" && /schema/i.test(firstArgText));
        const isTopLevelLiteralParse =
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "map" &&
          node.arguments.length >= 1 &&
          /^[A-Z][A-Z0-9_]{3,}$/.test(node.expression.expression.getText(sf)) &&
          /Schema\.parse\s*\(/.test(firstArgText);
        if (isJitCompile || isTopLevelLiteralParse) {
          push(
            "top-level-schema-jit-compile",
            "high",
            node,
            `Eager top-level \`${calleeText}(...)\` executes schema JIT compilation or static-data validation on every module import, adding cold-start latency even when never called.`,
            "Wrap schema compilation / static-data validation in a lazy getter initialized on first call.",
          );
          return;
        }
      }
      ts.forEachChild(node, scanTopLevelInit);
    };
    for (const stmt of sf.statements) {
      scanTopLevelInit(stmt);
    }
  }

  // -------------------------------------------------------------------------
  // Rule 236: dual-static-and-dynamic-import (Round 5 Kinloom #2:
  // pluginAndGuideCommands.ts:6 & :183, Pi #1: main.ts:75)
  // Flags files that both statically import runtime values from a module AND
  // dynamically `import(...)` the exact same specifier, defeating lazy loading.
  // -------------------------------------------------------------------------
  if (sourceText.includes("import(") && sourceText.includes("from ")) {
    const staticSpecs = new Map();
    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        stmt.importClause &&
        !stmt.importClause.isTypeOnly
      ) {
        const clause = stmt.importClause;
        const hasValueBinding =
          Boolean(clause.name) ||
          (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) ||
          (clause.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.some((el) => !el.isTypeOnly));
        if (hasValueBinding && !stmt.moduleSpecifier.text.startsWith("node:")) {
          staticSpecs.set(stmt.moduleSpecifier.text, stmt);
        }
      }
    }
    if (staticSpecs.size > 0) {
      const flaggedSpecs = new Set();
      const scanDynamicImports = (node) => {
        if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments.length >= 1 &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          const spec = node.arguments[0].text;
          if (staticSpecs.has(spec) && !flaggedSpecs.has(spec)) {
            flaggedSpecs.add(spec);
            push(
              "dual-static-and-dynamic-import",
              "high",
              staticSpecs.get(spec),
              `Module \`${spec}\` is both statically imported at top level and dynamically \`import()\`-ed in this file, defeating lazy loading and pulling its full dependency graph into cold start.`,
              "Extract small constants/help metadata into a lightweight leaf module or load all bindings through the dynamic `import()`.",
            );
          }
        }
        ts.forEachChild(node, scanDynamicImports);
      };
      scanDynamicImports(sf);
    }
  }

  // -------------------------------------------------------------------------
  // Rule 237: sync-subprocess-in-async-prelude (Round 5 Pi #6: tools-manager.ts:60)
  // Flags `spawnSync` / `execSync` / `execFileSync` inside an `async` function,
  // blocking the event loop and serializing concurrent `Promise.all` boot work.
  // -------------------------------------------------------------------------
  if (
    /\b(?:spawnSync|execSync|execFileSync)\s*\(/.test(sourceText) &&
    sourceText.includes("async")
  ) {
    const scanSyncInAsync = (node, inAsync) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      const nextInAsync = isFn
        ? Boolean(node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))
        : inAsync;
      if (nextInAsync && ts.isCallExpression(node)) {
        const name = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression)
            ? node.expression.name.text
            : "";
        if (name === "spawnSync" || name === "execSync" || name === "execFileSync") {
          push(
            "sync-subprocess-in-async-prelude",
            "high",
            node,
            `Calling synchronous \`${name}()\` inside an \`async\` function blocks the event loop and defeats concurrent \`Promise.all\` execution.`,
            "Use async `execFile` / `spawn` (promisified) so subprocesses run concurrently without stalling the event loop.",
          );
        }
      }
      ts.forEachChild(node, (child) => scanSyncInAsync(child, nextInAsync));
    };
    scanSyncInAsync(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 238: runtime-esbuild-for-exports-introspection (Round 5 Pi #9:
  // packages/chord/src/node/plugins/host-exports.ts:50-87)
  // Flags `esbuild.build({ bundle: true, metafile: true, write: false })` used
  // at runtime solely to inspect `.exports` from the metafile (~1s cold-boot tax).
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("metafile") &&
    sourceText.includes("write") &&
    sourceText.includes("exports")
  ) {
    const scanEsbuildIntrospect = (node, fnText) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      const nextFnText = isFn ? node.getText(sf) : fnText;
      if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const callee = node.expression.getText(sf);
        if (/(?:^|\.)build$/.test(callee) && ts.isObjectLiteralExpression(node.arguments[0])) {
          const objText = node.arguments[0].getText(sf);
          if (
            /\bbundle\s*:\s*true\b/.test(objText) &&
            /\bmetafile\s*:\s*true\b/.test(objText) &&
            /\bwrite\s*:\s*false\b/.test(objText) &&
            /\.metafile\b/.test(nextFnText) &&
            /\.exports\b/.test(nextFnText)
          ) {
            push(
              "runtime-esbuild-for-exports-introspection",
              "high",
              node,
              "Running `esbuild.build({ bundle: true, metafile: true, write: false })` at runtime solely to discover module exports adds ~1s of bundling CPU to server startup.",
              "Extract exports at build time into a static manifest or use a lightweight ESM lexer (`es-module-lexer`) instead of bundling at runtime.",
            );
          }
        }
      }
      ts.forEachChild(node, (child) => scanEsbuildIntrospect(child, nextFnText));
    };
    scanEsbuildIntrospect(sf, sourceText);
  }

  // -------------------------------------------------------------------------
  // Rule 239: uncached-jiti-in-loader (Round 5 Pi #10: loader.ts:627)
  // Flags `createJiti(..., { moduleCache: false })` in production loaders,
  // forcing full re-transpilation of shared dependencies per plugin/extension.
  // -------------------------------------------------------------------------
  if (sourceText.includes("createJiti") && sourceText.includes("moduleCache")) {
    const scanUncachedJiti = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression)
            ? node.expression.name.text
            : "";
        if (callee === "createJiti") {
          for (const arg of node.arguments) {
            if (
              ts.isObjectLiteralExpression(arg) &&
              /\bmoduleCache\s*:\s*false\b/.test(arg.getText(sf))
            ) {
              push(
                "uncached-jiti-in-loader",
                "high",
                node,
                "`createJiti(..., { moduleCache: false })` disables module caching and forces redundant re-transpilation of dependencies on every load.",
                "Reuse a shared cached `jiti` instance (`moduleCache: true`) across extension/plugin loads, or clear only the reloaded target entry.",
              );
              break;
            }
          }
        }
      }
      ts.forEachChild(node, scanUncachedJiti);
    };
    scanUncachedJiti(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 240: unconditional-post-boot-full-pack-import (Round 5 Pi #5:
  // interactive-mode.ts:1286 -> syntax-highlight.ts:46)
  // Flags `setImmediate` / `setTimeout(..., 0)` eagerly importing heavy full packs
  // (`highlight.js`, `monaco-editor`, `mermaid`, `shiki`) on startup instead of on demand.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes("setImmediate(") || sourceText.includes("setTimeout(")) &&
    sourceText.includes("import(")
  ) {
    const HEAVY_PACK_RE =
      /import\s*\(\s*["'`](?:highlight\.js(?:\/lib\/index(?:\.js)?)?|monaco-editor|mermaid|shiki)["'`]\s*\)/;
    const scanPostBootImport = (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const fn = node.expression.text;
        if (
          (fn === "setImmediate" && node.arguments.length >= 1) ||
          (fn === "setTimeout" &&
            node.arguments.length >= 2 &&
            /^\s*0\s*$/.test(node.arguments[1].getText(sf)))
        ) {
          const cbText = node.arguments[0].getText(sf);
          if (HEAVY_PACK_RE.test(cbText)) {
            push(
              "unconditional-post-boot-full-pack-import",
              "high",
              node,
              `Unconditional \`${fn}()\` dynamically imports a heavy full-language/editor pack right after startup, causing a main-thread parse stall even if never rendered.`,
              "Defer the dynamic `import()` until the first syntax-highlighted block, diagram, or editor actually mounts, and import only needed languages.",
            );
          }
        }
      }
      ts.forEachChild(node, scanPostBootImport);
    };
    scanPostBootImport(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 241: pre-mount-async-waterfall (Round 5 Kinloom #4 & #10:
  // scripts/worker-spa/src/main.tsx:241-256, examples/demo/src/main.tsx:59-88)
  // Flags async bootstrap functions with >= 2 sequential `await` statements
  // before `createRoot(...).render(...)` or `hydrateRoot(...)`, delaying FCP/LCP.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes("createRoot(") || sourceText.includes("hydrateRoot(")) &&
    sourceText.includes("await ")
  ) {
    const scanPreMountWaterfall = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (
        isFn &&
        node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) &&
        node.body &&
        ts.isBlock(node.body)
      ) {
        let awaitCount = 0;
        let sawEarlierRender = false;
        for (const stmt of node.body.statements) {
          const stmtText = stmt.getText(sf);
          if (/\b(?:createRoot|hydrateRoot)\s*\(/.test(stmtText)) {
            if (!sawEarlierRender && awaitCount >= 2) {
              push(
                "pre-mount-async-waterfall",
                "high",
                stmt,
                `${awaitCount} sequential \`await\` steps block \`createRoot/hydrateRoot\` mount, creating a multi-hop waterfall before first paint.`,
                "Mount the React shell immediately and stream/lazy-load bootstrap data and optional plugins in parallel with `Suspense`.",
              );
            }
            break;
          }
          if (/\.render\s*\(/.test(stmtText)) sawEarlierRender = true;
          if (/\bawait\s+/.test(stmtText)) awaitCount++;
        }
      }
      ts.forEachChild(node, scanPreMountWaterfall);
    };
    scanPreMountWaterfall(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 242: unbounded-inline-stylesheet-in-html-transform (Round 5 Kinloom #7:
  // examples/demo/vite.config.ts:91-104, scripts/package-worker-release.mjs:134-142)
  // Flags HTML transform hooks that inline every `<link rel="stylesheet">` into
  // `<style>...</style>` without a byte-size guard, bloating HTML past IW10 and
  // destroying browser CSS caching across routes.
  // -------------------------------------------------------------------------
  if (sourceText.includes("stylesheet") && sourceText.includes("<style>")) {
    const scanInlineCss = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "replace" &&
        node.arguments.length >= 2
      ) {
        const patternText = node.arguments[0].getText(sf);
        const replacerText = node.arguments[1].getText(sf);
        if (
          /stylesheet/i.test(patternText) &&
          /<style>\$\{/.test(replacerText) &&
          !/\.length\s*<=?\s*\d|MAX_INLINE|critical/i.test(replacerText)
        ) {
          push(
            "unbounded-inline-stylesheet-in-html-transform",
            "high",
            node,
            'Unconditionally inlining `<link rel="stylesheet">` into `<style>` without a size cap bloats every HTML response past the 14 KB TCP initial window and destroys cross-page CSS caching.',
            "Keep full stylesheets external (cacheable) or guard inlining behind a strict critical-CSS byte threshold (e.g. `<= 16_384` bytes).",
          );
        }
      }
      ts.forEachChild(node, scanInlineCss);
    };
    scanInlineCss(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 243: hex-encoded-binary-blob-in-js (Round 5 Kinloom #6:
  // cookbookFontData.ts:17, ogFontData.ts:10)
  // Flags large (>= 4,096 chars) hex-encoded binary string literals embedded in
  // JS/TS modules, causing 2x bundle bloat and slow V8 string parsing on boot.
  // -------------------------------------------------------------------------
  const scanHexBlob = (node) => {
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      node.text.length >= 4096 &&
      /^[0-9a-fA-F]+$/.test(node.text)
    ) {
      push(
        "hex-encoded-binary-blob-in-js",
        "high",
        node,
        `Embedded ${Math.round(node.text.length / 1024)} KB hex-encoded binary literal in JS causes 2x size inflation over raw binary (1.5x over base64) and adds cold-start parse overhead.`,
        "Serve binary assets externally (static assets/R2/fs) or use binary data imports instead of hex strings in JS bundles.",
      );
    }
    ts.forEachChild(node, scanHexBlob);
  };
  scanHexBlob(sf);

  // -------------------------------------------------------------------------
  // Rule 244: blocking-login-shell-probe (Round 5 BB #8:
  // apps/desktop/src/main.ts:3290,3673, host-toolchain.ts:288)
  // Flags spawning an interactive login shell (`-ilc` / `-lic`), which sources
  // `.zshrc`/`.bashrc` + user plugins/nvm/conda and stalls cold boot for 1–6s.
  // -------------------------------------------------------------------------
  if (sourceText.includes("-ilc") || sourceText.includes("-lic")) {
    const scanLoginShell = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression)
            ? node.expression.name.text
            : "";
        if (
          callee === "spawn" ||
          callee === "spawnSync" ||
          callee === "execFile" ||
          callee === "execFileSync"
        ) {
          for (const arg of node.arguments) {
            if (ts.isArrayLiteralExpression(arg)) {
              const hasInteractiveLogin = arg.elements.some(
                (el) => ts.isStringLiteral(el) && (el.text === "-ilc" || el.text === "-lic"),
              );
              if (hasInteractiveLogin) {
                push(
                  "blocking-login-shell-probe",
                  "high",
                  node,
                  `Spawning an interactive login shell (\`-ilc\`/\`-lic\`) via \`${callee}()\` sources user shell rc files and plugins (nvm/conda/oh-my-zsh), stalling cold startup by 1–6 seconds.`,
                  "Resolve binaries directly from `PATH`/known install locations or run a non-interactive probe asynchronously after startup.",
                );
                break;
              }
            }
          }
        }
      }
      ts.forEachChild(node, scanLoginShell);
    };
    scanLoginShell(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 245: unbounded-push-stream-no-backpressure (Round 6 BB #3:
  // apps/connect/src/tunnel-do.ts:815-824)
  // Flags unbounded `writeChain = writeChain.then(() => writer.write(chunk))`
  // promise queues that ignore `writer.desiredSize` and have no pending-byte cap,
  // causing OOM crashes under slow consumers (e.g. 128 MB Worker/DO isolates).
  // -------------------------------------------------------------------------
  if (sourceText.includes(".then(") && sourceText.includes(".write(")) {
    const scanUnboundedWriteChain = (node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isCallExpression(node.right)
      ) {
        const lhsText = node.left.getText(sf);
        const rhsText = node.right.getText(sf);
        if (
          rhsText.startsWith(`${lhsText}.then(`) &&
          /\.write\s*\(/.test(rhsText) &&
          !/desiredSize|pendingBytes|maxPending|MAX_PENDING|highWater/i.test(
            node.parent?.parent?.getText(sf) ?? "",
          )
        ) {
          push(
            "unbounded-push-stream-no-backpressure",
            "high",
            node,
            `Unbounded promise-chain stream write (\`${lhsText} = ${lhsText}.then(() => ...write(...))\`) buffers incoming chunks without checking \`desiredSize\` or capping pending bytes, risking OOM under slow consumers.`,
            "Check `writer.desiredSize` / track pending bytes against a high-water mark and pause or abort the upstream producer when exceeded.",
          );
        }
      }
      ts.forEachChild(node, scanUnboundedWriteChain);
    };
    scanUnboundedWriteChain(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 246: ws-fanout-unguarded-send (Round 6 BB #8:
  // apps/server/src/ws/hub.ts:1465-1472)
  // Flags WebSocket broadcast loops (`for (const socket of sockets) { socket.send(...); }`)
  // with neither a `bufferedAmount` backpressure guard nor per-socket `try/catch`,
  // letting one closed socket abort fan-out or one slow client OOM the server.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".send(") && sourceText.includes("for")) {
    const scanWsFanout = (node) => {
      if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
        const decl = node.initializer.declarations[0];
        if (decl && ts.isIdentifier(decl.name)) {
          const sockVar = decl.name.text;
          const iterText = node.expression.getText(sf);
          const bodyText = node.statement.getText(sf);
          const isSocketVar =
            /sock|client|ws|conn|peer|sub/i.test(sockVar) ||
            /sock|client|ws|conn|peer|sub/i.test(iterText);
          if (
            isSocketVar &&
            new RegExp(`\\b${sockVar}\\.send\\s*\\(`).test(bodyText) &&
            !/\btry\s*\{/.test(bodyText) &&
            !/bufferedAmount/.test(bodyText)
          ) {
            push(
              "ws-fanout-unguarded-send",
              "high",
              node,
              `WebSocket fan-out loop calls \`${sockVar}.send()\` without \`try/catch\` or a \`bufferedAmount\` backpressure guard; one errored socket aborts delivery to remaining subscribers and a slow client can grow buffers unboundedly.`,
              "Guard each send with a `bufferedAmount` high-water check and wrap `socket.send()` in per-socket `try/catch`.",
            );
          }
        }
      }
      ts.forEachChild(node, scanWsFanout);
    };
    scanWsFanout(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 247: ws-relay-redundant-buffer-transcode (Round 6 BB #4:
  // packages/tunnel-client/src/session.ts:615)
  // Flags `Buffer.from(buf.toString())` (UTF-8 -> UTF-16 -> UTF-8 round-trip),
  // which performs two redundant transcodes and a full buffer copy per frame.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Buffer.from(") && sourceText.includes(".toString(")) {
    const scanRedundantTranscode = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText(sf) === "Buffer" &&
        node.expression.name.text === "from" &&
        node.arguments.length >= 1 &&
        ts.isCallExpression(node.arguments[0]) &&
        ts.isPropertyAccessExpression(node.arguments[0].expression) &&
        node.arguments[0].expression.name.text === "toString" &&
        node.arguments[0].arguments.length === 0 &&
        (node.arguments.length === 1 ||
          (ts.isStringLiteral(node.arguments[1]) && /^utf-?8$/i.test(node.arguments[1].text)))
      ) {
        push(
          "ws-relay-redundant-buffer-transcode",
          "high",
          node,
          "`Buffer.from(x.toString())` decodes UTF-8 into a UTF-16 JS string and immediately re-encodes it back to UTF-8, wasting CPU and allocating extra copies on every message.",
          "Forward the `Buffer` / `Uint8Array` bytes directly (or create a zero-copy `Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)` view).",
        );
      }
      ts.forEachChild(node, scanRedundantTranscode);
    };
    scanRedundantTranscode(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 248: ignored-writestream-backpressure-on-data (Round 6 Pi #6:
  // packages/coding-agent/src/utils/output-files.ts:68-71, bash.ts:176)
  // Flags `.on("data", ...)` handlers calling `writeStream.write(chunk)` while
  // discarding its boolean return value and never pausing / awaiting `"drain"`.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".on(") && sourceText.includes(".write(")) {
    const scanIgnoredWriteBackpressure = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "on" &&
        node.arguments.length >= 2 &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text === "data" &&
        (ts.isArrowFunction(node.arguments[1]) || ts.isFunctionExpression(node.arguments[1]))
      ) {
        const cbBody = node.arguments[1].body;
        const cbText = cbBody.getText(sf);
        if (!/\.pause\s*\(|["']drain["']/.test(cbText)) {
          const findBareWrite = (n) => {
            if (
              ts.isExpressionStatement(n) &&
              ts.isCallExpression(n.expression) &&
              ts.isPropertyAccessExpression(n.expression.expression) &&
              n.expression.expression.name.text === "write"
            ) {
              const recv = n.expression.expression.expression.getText(sf);
              if (
                /(?:write|file|out|dest|sink|temp)/i.test(recv) &&
                !/process\.(?:stdout|stderr)/.test(recv)
              ) {
                push(
                  "ignored-writestream-backpressure-on-data",
                  "high",
                  n,
                  `Discarding the boolean return value of \`${recv}.write()\` inside a flowing \`"data"\` listener disables backpressure and can buffer unbounded chunks in RAM.`,
                  "Check `if (!writable.write(chunk)) { readable.pause(); writable.once('drain', () => readable.resume()); }` or use `stream.pipeline()`.",
                );
              }
            }
            ts.forEachChild(n, findBareWrite);
          };
          findBareWrite(cbBody);
        }
      }
      ts.forEachChild(node, scanIgnoredWriteBackpressure);
    };
    scanIgnoredWriteBackpressure(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 249: framing-scanner-quadratic-prefix-slice (Round 6 Pi #7:
  // packages/tui/src/stdin-buffer.ts:196-276)
  // Flags `while (pos < buffer.length)` loops that call `buffer.slice(pos)` and
  // advance `pos++` one character at a time, causing O(N^2) substring allocations.
  // -------------------------------------------------------------------------
  if (sourceText.includes("while") && sourceText.includes(".slice(")) {
    const scanQuadraticSliceLoop = (node) => {
      if (ts.isWhileStatement(node) && ts.isBinaryExpression(node.expression)) {
        const condText = node.expression.getText(sf);
        const m = condText.match(/^\s*([A-Za-z_$][\w$]*)\s*<\s*([A-Za-z_$][\w$.]*)\.length\s*$/);
        if (m) {
          const idxVar = m[1];
          const bufExpr = m[2];
          const bodyText = node.statement.getText(sf);
          const escapedBuf = bufExpr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          if (
            new RegExp(`\\b${escapedBuf}\\.slice\\s*\\(\\s*${idxVar}\\s*\\)`).test(bodyText) &&
            new RegExp(`(?:\\b${idxVar}\\s*\\+\\+|\\b${idxVar}\\s*\\+=\\s*1\\b)`).test(bodyText) &&
            !/\.indexOf\s*\(/.test(bodyText)
          ) {
            push(
              "framing-scanner-quadratic-prefix-slice",
              "high",
              node,
              `Calling \`${bufExpr}.slice(${idxVar})\` inside a \`while (${idxVar} < ${bufExpr}.length)\` loop that steps \`${idxVar}\` by 1 causes O(N^2) substring allocations on large stream chunks.`,
              "Index directly via `charCodeAt(pos)` / `indexOf()` and slice only once when extracting a complete token or final remainder.",
            );
          }
        }
      }
      ts.forEachChild(node, scanQuadraticSliceLoop);
    };
    scanQuadraticSliceLoop(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 250: unanchored-weakref-local-cache (Round 6 Pi #2:
  // packages/tui/src/components/markdown.ts:505-507)
  // Flags `new WeakRef(localObj)` where `localObj` is a newly allocated local
  // `Map`/`Set`/object literal with no strong reference escaping the function,
  // making it immediately eligible for V8 young-gen GC eviction.
  // -------------------------------------------------------------------------
  if (sourceText.includes("WeakRef(")) {
    const scanUnanchoredWeakRef = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFn && node.body && ts.isBlock(node.body)) {
        const localAllocs = new Set();
        const weakRefCalls = [];
        const escapedVars = new Set();
        const collectLocals = (n) => {
          if (
            n !== node &&
            (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n))
          ) {
            return;
          }
          if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
            if (
              ts.isObjectLiteralExpression(n.initializer) ||
              (ts.isNewExpression(n.initializer) &&
                ts.isIdentifier(n.initializer.expression) &&
                (n.initializer.expression.text === "Map" ||
                  n.initializer.expression.text === "Set"))
            ) {
              localAllocs.add(n.name.text);
            }
          }
          if (
            ts.isNewExpression(n) &&
            ts.isIdentifier(n.expression) &&
            n.expression.text === "WeakRef" &&
            n.arguments &&
            n.arguments.length >= 1 &&
            ts.isIdentifier(n.arguments[0])
          ) {
            weakRefCalls.push({ node: n, name: n.arguments[0].text });
          }
          if (ts.isReturnStatement(n) && n.expression) {
            const retText = n.expression.getText(sf);
            for (const v of localAllocs) {
              if (new RegExp(`\\b${v}\\b`).test(retText)) escapedVars.add(v);
            }
          }
          if (
            ts.isBinaryExpression(n) &&
            n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isIdentifier(n.right) &&
            localAllocs.has(n.right.text)
          ) {
            escapedVars.add(n.right.text);
          }
          ts.forEachChild(n, collectLocals);
        };
        collectLocals(node.body);
        for (const { node: wrNode, name } of weakRefCalls) {
          if (localAllocs.has(name) && !escapedVars.has(name)) {
            push(
              "unanchored-weakref-local-cache",
              "high",
              wrNode,
              `\`new WeakRef(${name})\` wraps a freshly allocated local object with no strong reference escaping the function, allowing V8 young-gen GC to evict the cache immediately.`,
              "Hold the cache in a bounded strong LRU/Map (or keep a strong reference for the active lifecycle) instead of an unanchored `WeakRef`.",
            );
          }
        }
      }
      ts.forEachChild(node, scanUnanchoredWeakRef);
    };
    scanUnanchoredWeakRef(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 251: multipart-upload-full-arraybuffer-copy (Round 6 Kinloom #1:
  // packages/server/src/http/routes/mediaAndTalkRoutes.ts:64,135,154)
  // Flags HTTP upload handlers that call `await req.formData()` AND
  // `await file.arrayBuffer()` without checking `content-length` or `.size`
  // first, double-buffering large uploads in RAM (OOM on 128 MB Workers).
  // -------------------------------------------------------------------------
  if (sourceText.includes(".formData(") && sourceText.includes(".arrayBuffer(")) {
    const scanMultipartDoubleBuffer = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFn && node.body) {
        const bodyText = node.body.getText(sf);
        const fdIdx = bodyText.indexOf(".formData(");
        const abIdx = bodyText.indexOf(".arrayBuffer(");
        if (fdIdx >= 0 && abIdx > fdIdx) {
          const beforeAb = bodyText.slice(0, abIdx);
          if (!/content-length|\.size\b/i.test(beforeAb)) {
            push(
              "multipart-upload-full-arraybuffer-copy",
              "high",
              node,
              "Calling `formData()` followed by `file.arrayBuffer()` without a prior `Content-Length` or `file.size` cap double-buffers the entire upload in memory and risks OOM on large files.",
              "Enforce a strict `Content-Length` / `file.size` limit before reading, or stream `file.stream()` directly to multipart object storage.",
            );
          }
        }
      }
      ts.forEachChild(node, scanMultipartDoubleBuffer);
    };
    scanMultipartDoubleBuffer(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 252: response-redundant-uint8array-clone (Round 6 Kinloom #4:
  // packages/server/src/plugins/recipes/cookbookExportRoutes.ts:421,439)
  // Flags `new Response(new Uint8Array(bytes), ...)` when `bytes` is already a
  // `Uint8Array`, performing an unnecessary full-payload byte-for-byte copy.
  // -------------------------------------------------------------------------
  if (sourceText.includes("new Response(") && sourceText.includes("new Uint8Array(")) {
    const uint8Vars = new Set();
    const collectUint8 = (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
        const typeText = n.type?.getText(sf) ?? "";
        const initText = n.initializer?.getText(sf) ?? "";
        if (
          /\bUint8Array\b/.test(typeText) ||
          /\b(?:new\s+Uint8Array|readStreamToBytes|emit\w*Bytes|render\w*Bytes)\s*\(/.test(initText)
        ) {
          uint8Vars.add(n.name.text);
        }
      }
      if (
        ts.isParameter(n) &&
        ts.isIdentifier(n.name) &&
        /\bUint8Array\b/.test(n.type?.getText(sf) ?? "")
      ) {
        uint8Vars.add(n.name.text);
      }
      ts.forEachChild(n, collectUint8);
    };
    collectUint8(sf);
    if (uint8Vars.size > 0) {
      const scanRespClone = (node) => {
        if (
          ts.isNewExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === "Response" &&
          node.arguments &&
          node.arguments.length >= 1 &&
          ts.isNewExpression(node.arguments[0]) &&
          ts.isIdentifier(node.arguments[0].expression) &&
          node.arguments[0].expression.text === "Uint8Array" &&
          node.arguments[0].arguments &&
          node.arguments[0].arguments.length === 1 &&
          ts.isIdentifier(node.arguments[0].arguments[0]) &&
          uint8Vars.has(node.arguments[0].arguments[0].text)
        ) {
          const argName = node.arguments[0].arguments[0].text;
          push(
            "response-redundant-uint8array-clone",
            "high",
            node,
            `\`new Response(new Uint8Array(${argName}))\` clones an existing \`Uint8Array\` byte-for-byte right at response creation, doubling peak memory for large exports.`,
            `Pass \`${argName}\` directly (or stream chunks via \`ReadableStream\`) without cloning.`,
          );
        }
        ts.forEachChild(node, scanRespClone);
      };
      scanRespClone(sf);
    }
  }

  // -------------------------------------------------------------------------
  // Rule 253: unthrottled-pointermove-layout-reflow (Round 6 Kinloom #7:
  // packages/ui/src/components/discussions/LightboxRegionAnnotator.tsx:134,155)
  // Flags `pointermove` / `mousemove` handlers that synchronously call
  // `.getBoundingClientRect()` on every 120-240 Hz pointer event without rAF.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("getBoundingClientRect(") &&
    /(?:pointermove|mousemove|onPointerMove|onMouseMove)/i.test(sourceText)
  ) {
    const scanPointerMoveReflow = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "addEventListener" &&
        node.arguments.length >= 2 &&
        ts.isStringLiteral(node.arguments[0]) &&
        (node.arguments[0].text === "pointermove" || node.arguments[0].text === "mousemove")
      ) {
        const cbText = node.arguments[1].getText(sf);
        if (
          cbText.includes("getBoundingClientRect(") &&
          !cbText.includes("requestAnimationFrame")
        ) {
          push(
            "unthrottled-pointermove-layout-reflow",
            "high",
            node,
            `Calling \`getBoundingClientRect()\` synchronously inside a \`${node.arguments[0].text}\` listener forces layout reflow at 120–240 Hz.`,
            "Cache the element rect on `pointerdown` and coalesce pointer updates with `requestAnimationFrame`.",
          );
        }
      }
      if (
        ts.isJsxAttribute(node) &&
        ts.isIdentifier(node.name) &&
        (node.name.text === "onPointerMove" || node.name.text === "onMouseMove") &&
        node.initializer &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression
      ) {
        const exprText = node.initializer.expression.getText(sf);
        if (
          exprText.includes("getBoundingClientRect(") &&
          !exprText.includes("requestAnimationFrame")
        ) {
          push(
            "unthrottled-pointermove-layout-reflow",
            "high",
            node,
            `Calling \`getBoundingClientRect()\` synchronously inside \`${node.name.text}\` forces layout reflow on every pointer pixel.`,
            "Cache the bounding rect in `onPointerDown` and coalesce drag updates with `requestAnimationFrame`.",
          );
        }
      }
      ts.forEachChild(node, scanPointerMoveReflow);
    };
    scanPointerMoveReflow(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 254: timeupdate-mediasession-position-churn (Round 6 Kinloom #5:
  // packages/ui/src/hooks/useMediaSession.ts:192-222)
  // Flags `useEffect` hooks that call `mediaSession.setPositionState(...)` with
  // a continuously-updating `position`/`currentTime`/`elapsedMs` dependency,
  // firing OS MediaSession IPC 4-60x/sec instead of letting browsers extrapolate.
  // -------------------------------------------------------------------------
  if (sourceText.includes("setPositionState(") && sourceText.includes("useEffect(")) {
    const scanMediaSessionChurn = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "useEffect" &&
        node.arguments.length >= 2 &&
        ts.isArrayLiteralExpression(node.arguments[1])
      ) {
        const cbText = node.arguments[0].getText(sf);
        if (cbText.includes("setPositionState(")) {
          const hasPositionDep = node.arguments[1].elements.some(
            (el) =>
              ts.isIdentifier(el) &&
              /^(?:position|currentTime|elapsedMs|timeMs|playbackPosition)$/i.test(el.text),
          );
          if (hasPositionDep) {
            push(
              "timeupdate-mediasession-position-churn",
              "medium",
              node,
              "`useEffect` calls `mediaSession.setPositionState()` on every `position`/`currentTime` tick, causing continuous browser/OS IPC churn.",
              "Only call `setPositionState()` on discrete transport events (`play`, `pause`, `seeked`, `ratechange`); browsers extrapolate position automatically via `playbackRate`.",
            );
          }
        }
      }
      ts.forEachChild(node, scanMediaSessionChurn);
    };
    scanMediaSessionChurn(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 255: raf-interleaved-layout-thrash (Round 7 BB #1:
  // plugins/agent-annotations/page-script.ts:307-335)
  // Flags loops that interleave DOM layout reads (`getBoundingClientRect`,
  // `offsetHeight`, etc.) with layout-mutating `.style.{left,top,width,height,display}`
  // writes in the same iteration, causing N forced synchronous reflows per frame.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes(".style.") &&
    /(?:getBoundingClientRect|offsetHeight|offsetWidth|clientHeight|clientWidth|scrollHeight|scrollWidth)/.test(
      sourceText,
    )
  ) {
    const LAYOUT_READ_RE =
      /\.(?:getBoundingClientRect\s*\(|(?:offset|client|scroll)(?:Width|Height|Top|Left)\b)/;
    const LAYOUT_STYLE_WRITE_RE =
      /\.style\.(?:left|top|right|bottom|width|height|display|margin|padding)\s*=/;
    const scanInterleavedLoopThrash = (node) => {
      if (ts.isForOfStatement(node) || ts.isForStatement(node) || ts.isWhileStatement(node)) {
        const bodyText = node.statement.getText(sf);
        if (LAYOUT_READ_RE.test(bodyText) && LAYOUT_STYLE_WRITE_RE.test(bodyText)) {
          push(
            "raf-interleaved-layout-thrash",
            "high",
            node,
            "Loop interleaves DOM layout reads (`getBoundingClientRect`/`offset*`) with layout-invalidating `.style.*` writes in the same iteration, forcing N synchronous layout reflows.",
            "Batch all DOM reads into an array in a first loop, then apply `.style.*` (or compositor-only `transform`) writes in a second loop.",
          );
          return;
        }
      }
      ts.forEachChild(node, scanInterleavedLoopThrash);
    };
    scanInterleavedLoopThrash(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 256: loop-style-write-getcomputedstyle-thrash (Round 7 BB #9:
  // apps/app/src/components/thread/terminal/terminal-appearance.ts:38-87)
  // Flags loops that write `.style.<prop> = ...` and read `getComputedStyle`
  // (or a live CSSStyleDeclaration from `getComputedStyle`) in the same iteration.
  // -------------------------------------------------------------------------
  if (sourceText.includes("getComputedStyle(") && sourceText.includes(".style.")) {
    const computedVars = new Set();
    const collectComputed = (n) => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        /\bgetComputedStyle\s*\(/.test(n.initializer.getText(sf))
      ) {
        computedVars.add(n.name.text);
      }
      ts.forEachChild(n, collectComputed);
    };
    collectComputed(sf);
    const scanComputedLoop = (node) => {
      const isLoopOrCb =
        ts.isForOfStatement(node) ||
        ts.isForStatement(node) ||
        (ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === "map" || node.expression.name.text === "forEach") &&
          node.arguments.length >= 1);
      if (isLoopOrCb) {
        const bodyText = ts.isCallExpression(node)
          ? node.arguments[0].getText(sf)
          : node.statement.getText(sf);
        const writeMatch = bodyText.match(/\.style\.[A-Za-z_$][\w$]*\s*=/);
        if (writeMatch && writeMatch.index !== undefined) {
          const afterWrite = bodyText
            .slice(writeMatch.index + writeMatch[0].length)
            .replace(/^[^;\n]*/, "");
          let hasComputedReadAfterWrite = /\bgetComputedStyle\s*\(/.test(afterWrite);
          if (!hasComputedReadAfterWrite && computedVars.size > 0) {
            for (const v of computedVars) {
              if (new RegExp(`\\b${v}\\.[A-Za-z_$]`).test(afterWrite)) {
                hasComputedReadAfterWrite = true;
                break;
              }
            }
          }
          if (hasComputedReadAfterWrite) {
            push(
              "loop-style-write-getcomputedstyle-thrash",
              "high",
              node,
              "Writing `.style.*` and reading `getComputedStyle()` inside a loop forces a synchronous style recalculation on every iteration.",
              "Batch all probe elements into a single `DocumentFragment` append before reading computed styles in a separate pass, and cache results per theme epoch.",
            );
            return;
          }
        }
      }
      ts.forEachChild(node, scanComputedLoop);
    };
    scanComputedLoop(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 257: phased-observer-read-in-write (Round 7 BB #2:
  // apps/app/src/views/RootComposeHome.tsx:76-101, QueuedMessagesList.tsx:1476)
  // Flags phased read/write observer registrations (`observeSharedResize`) that
  // pass a no-op `read: () => undefined` while performing DOM layout reads in `write`.
  // -------------------------------------------------------------------------
  if (sourceText.includes("observeSharedResize(")) {
    const localFnsWithLayoutReads = new Set();
    const LAYOUT_READ_RE =
      /\.(?:getBoundingClientRect\s*\(|(?:offset|client|scroll)(?:Width|Height|Top|Left)\b)|\bgetComputedStyle\s*\(/;
    const collectLayoutFns = (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        if (LAYOUT_READ_RE.test(n.initializer.getText(sf)))
          localFnsWithLayoutReads.add(n.name.text);
      } else if (ts.isFunctionDeclaration(n) && n.name && n.body) {
        if (LAYOUT_READ_RE.test(n.body.getText(sf))) localFnsWithLayoutReads.add(n.name.text);
      }
      ts.forEachChild(n, collectLayoutFns);
    };
    collectLayoutFns(sf);
    const scanPhasedObserver = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "observeSharedResize"
      ) {
        for (const arg of node.arguments) {
          if (ts.isObjectLiteralExpression(arg)) {
            let readNoop = false;
            let writeReadsLayout = false;
            for (const prop of arg.properties) {
              if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
              const initText = prop.initializer.getText(sf).trim();
              if (
                prop.name.text === "read" &&
                /^\(\s*\)\s*=>\s*(?:undefined|\{\s*\})$/.test(initText)
              ) {
                readNoop = true;
              }
              if (prop.name.text === "write") {
                if (
                  LAYOUT_READ_RE.test(initText) ||
                  (ts.isIdentifier(prop.initializer) &&
                    localFnsWithLayoutReads.has(prop.initializer.text))
                ) {
                  writeReadsLayout = true;
                }
              }
            }
            if (readNoop && writeReadsLayout) {
              push(
                "phased-observer-read-in-write",
                "high",
                node,
                "`observeSharedResize` passes a no-op `read: () => undefined` while running DOM layout reads inside `write`, sabotaging the shared read/write batching barrier and causing cascading reflows.",
                "Move all DOM layout measurements (`getBoundingClientRect`/`offset*`/`client*`) into the `read` callback and pass the measured values to `write`.",
              );
            }
          }
        }
      }
      ts.forEachChild(node, scanPhasedObserver);
    };
    scanPhasedObserver(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 258: scroll-spy-rect-loop-on-scroll (Round 7 Kinloom #6:
  // packages/ui/src/components/atoms/DirectoryJumpStrip.tsx:42-87)
  // Flags scroll-spy functions that loop over sections calling `getBoundingClientRect()`
  // on every scroll tick, forcing layout across `content-visibility: auto` subtrees.
  // -------------------------------------------------------------------------
  if (sourceText.includes("getBoundingClientRect(") && /scroll|ActiveSection/i.test(sourceText)) {
    const scanScrollSpy = (node, inScrollCtx) => {
      let nextInScroll = inScrollCtx;
      if (
        (ts.isFunctionDeclaration(node) &&
          node.name &&
          /scroll|activeSection/i.test(node.name.text)) ||
        (ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          /scroll|activeSection/i.test(node.name.text))
      ) {
        nextInScroll = true;
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "addEventListener" &&
        node.arguments.length >= 2 &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text === "scroll"
      ) {
        nextInScroll = true;
      }
      if (
        nextInScroll &&
        (ts.isForOfStatement(node) || ts.isForStatement(node)) &&
        node.statement.getText(sf).includes("getBoundingClientRect(")
      ) {
        push(
          "scroll-spy-rect-loop-on-scroll",
          "high",
          node,
          "Looping over sections with `getBoundingClientRect()` inside a scroll-spy handler forces layout across off-screen `content-visibility: auto` subtrees on every scroll frame.",
          "Use `IntersectionObserver` to track active sections without per-frame DOM geometry queries.",
        );
        return;
      }
      ts.forEachChild(node, (child) => scanScrollSpy(child, nextInScroll));
    };
    scanScrollSpy(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 259: resize-observer-dom-probe-thrash (Round 7 Pi #8:
  // apps/roam/plugins/terminals/screen.ts:192-202)
  // Flags DOM probe functions that `createElement` -> `append` ->
  // `getBoundingClientRect` -> `remove` synchronously, forcing layout reflows.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("createElement(") &&
    sourceText.includes("getBoundingClientRect(") &&
    sourceText.includes(".remove(")
  ) {
    const scanDomProbe = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFn && node.body) {
        const bodyText = node.body.getText(sf);
        if (
          /\bcreateElement\s*\(/.test(bodyText) &&
          /\.append(?:Child)?\s*\(/.test(bodyText) &&
          /\.getBoundingClientRect\s*\(/.test(bodyText) &&
          /\.remove(?:Child)?\s*\(/.test(bodyText)
        ) {
          push(
            "resize-observer-dom-probe-thrash",
            "high",
            node,
            "Appending a temporary DOM probe element, calling `getBoundingClientRect()`, and removing it forces synchronous layout recalculation (especially costly inside `ResizeObserver` or render).",
            "Cache font/cell metrics per font family & size (or use `CanvasRenderingContext2D.measureText()`) instead of inserting/measuring/removing a live DOM probe.",
          );
          return;
        }
      }
      ts.forEachChild(node, scanDomProbe);
    };
    scanDomProbe(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 260: layout-effect-no-deps-dom-read-write (Round 7 Pi #9:
  // apps/roam/plugins/chrome/title-bar-fold.ts:51)
  // Flags `useLayoutEffect(fn)` with NO dependency array that calls layout/DOM/setState
  // work on every single render (skipping pure `ref.current = x` mirror effects).
  // -------------------------------------------------------------------------
  if (sourceText.includes("useLayoutEffect(")) {
    const scanLayoutEffectNoDeps = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "useLayoutEffect" &&
        node.arguments.length === 1
      ) {
        const cbText = node.arguments[0].getText(sf);
        if (
          /\b(?:getBoundingClientRect|getComputedStyle|set[A-Z]\w*|\w+\.current)\s*\(/.test(cbText)
        ) {
          push(
            "layout-effect-no-deps-dom-read-write",
            "high",
            node,
            "`useLayoutEffect` without a dependency array executes DOM measurement or state updates synchronously before paint on every render.",
            "Pass an explicit dependency array to `useLayoutEffect` and drive resize-based layout from `ResizeObserver`.",
          );
        }
      }
      ts.forEachChild(node, scanLayoutEffectNoDeps);
    };
    scanLayoutEffectNoDeps(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 261: global-body-subtree-mutation-observer (Round 7 Kinloom #10:
  // packages/ui/src/components/topBar/useTopBarBehavior.ts:453)
  // Flags `MutationObserver.observe(document.body, { childList: true, subtree: true })`,
  // which fires microtask MutationRecord callbacks on every DOM mutation in the app.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".observe(") && sourceText.includes("subtree")) {
    const scanGlobalMutationObserver = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "observe" &&
        node.arguments.length >= 2
      ) {
        const targetText = node.arguments[0].getText(sf).trim();
        const optsText = node.arguments[1].getText(sf);
        if (
          (targetText === "document.body" || targetText === "document.documentElement") &&
          /\bsubtree\s*:\s*true\b/.test(optsText) &&
          /\bchildList\s*:\s*true\b/.test(optsText)
        ) {
          push(
            "global-body-subtree-mutation-observer",
            "high",
            node,
            `Observing \`${targetText}\` with \`{ childList: true, subtree: true }\` triggers MutationObserver callbacks on every DOM insertion/removal across the entire application.`,
            "Scope the `MutationObserver` to a specific local container ref or gate it behind an active feature/media-query check.",
          );
        }
      }
      ts.forEachChild(node, scanGlobalMutationObserver);
    };
    scanGlobalMutationObserver(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 262: imperative-webgl-map-effect-volatile-dep (Round 7 Kinloom #1:
  // packages/ui/src/pages/map/useMigrationMapController.ts:386-771)
  // Flags `useEffect` that constructs `MapLibreMap`/`mapboxgl.Map` (with `.remove()`
  // cleanup) while listing volatile filter/selection/bounds state in its dep array,
  // tearing down and recreating the entire WebGL context on every filter change.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("useEffect(") &&
    /(?:MapLibreMap|mapboxgl\.Map|maplibregl\.Map)\s*\(/.test(sourceText)
  ) {
    const scanWebglMapEffect = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "useEffect" &&
        node.arguments.length >= 2 &&
        ts.isArrayLiteralExpression(node.arguments[1])
      ) {
        const cbText = node.arguments[0].getText(sf);
        if (/(?:MapLibreMap|mapboxgl\.Map|maplibregl\.Map)\s*\(/.test(cbText)) {
          const volatileDep = node.arguments[1].elements.find((el) =>
            /bounds|filter|selected|search|query/i.test(el.getText(sf)),
          );
          if (volatileDep) {
            push(
              "imperative-webgl-map-effect-volatile-dep",
              "high",
              node,
              `WebGL map initialization \`useEffect\` depends on volatile \`${volatileDep.getText(sf)}\`, destroying and recreating the entire WebGL context and tile cache whenever that state changes.`,
              "Read initial bounds/options from a ref on mount and update camera/layers in a separate lightweight effect.",
            );
          }
        }
      }
      ts.forEachChild(node, scanWebglMapEffect);
    };
    scanWebglMapEffect(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 263: unmemoized-context-provider-object-literal (Round 7 BB #10:
  // plugins/thread-list/app/list/ProjectList.tsx:1713)
  // Flags `<*Provider value={{ a, b, ... }}>` inline object literals with >= 2
  // properties passed directly to a Context Provider, re-rendering all consumers
  // on every parent render.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Provider") && sourceText.includes("value={{")) {
    const scanUnmemoizedProvider = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tagText = node.tagName.getText(sf);
        if (tagText.endsWith("Provider")) {
          for (const attr of node.attributes.properties) {
            if (
              ts.isJsxAttribute(attr) &&
              ts.isIdentifier(attr.name) &&
              attr.name.text === "value" &&
              attr.initializer &&
              ts.isJsxExpression(attr.initializer) &&
              attr.initializer.expression &&
              ts.isObjectLiteralExpression(attr.initializer.expression) &&
              attr.initializer.expression.properties.length >= 2
            ) {
              push(
                "unmemoized-context-provider-object-literal",
                "high",
                attr,
                `Passing an inline object literal directly to \`<${tagText} value={{ ... }}>\` allocates a new reference on every parent render, forcing all context consumers to re-render.`,
                "Memoize the provider value object with `useMemo` (or split fast-changing state from stable actions into separate contexts).",
              );
            }
          }
        }
      }
      ts.forEachChild(node, scanUnmemoizedProvider);
    };
    scanUnmemoizedProvider(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 264: unanchored-universal-css-has (Round 7 BB #7:
  // apps/app/src/components/secondary-panel/info/ThreadInfo.tsx:85-92)
  // Flags unanchored Tailwind arbitrary `:has()` / `:not(:has())` variants
  // (`[:not(:has(...))>&]` / `[:has(...)>&]`) that emit universal `*:has(...)`
  // CSS selectors and trigger Blink subtree style-recalc cliffs on DOM mutations.
  // -------------------------------------------------------------------------
  if (sourceText.includes(":has(")) {
    const scanUnanchoredHas = (node) => {
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        /\[:(?:not\()?:has\(/.test(node.text)
      ) {
        push(
          "unanchored-universal-css-has",
          "high",
          node,
          "Unanchored arbitrary Tailwind `[:has(...)]` / `[:not(:has(...))]` variant compiles to a universal subject `:has()` CSS selector, triggering Blink subtree style invalidations on DOM mutations.",
          "Anchor the `:has()` selector to an explicit parent class/data-attribute or toggle an explicit state class in React.",
        );
      }
      ts.forEachChild(node, scanUnanchoredHas);
    };
    scanUnanchoredHas(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 265: json-parse-stringify-deep-clone (Round 8 Kinloom #10: merge.ts:133,
  // Pi #3: transcript.ts:127)
  // Flags `JSON.parse(JSON.stringify(x))` deep-cloning, which forces full string
  // serialization + full JSON lexing/parsing on every call.
  // -------------------------------------------------------------------------
  if (sourceText.includes("JSON.parse(") && sourceText.includes("JSON.stringify(")) {
    const scanJsonRoundtripClone = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText(sf) === "JSON" &&
        node.expression.name.text === "parse" &&
        node.arguments.length === 1 &&
        ts.isCallExpression(node.arguments[0]) &&
        ts.isPropertyAccessExpression(node.arguments[0].expression) &&
        node.arguments[0].expression.expression.getText(sf) === "JSON" &&
        node.arguments[0].expression.name.text === "stringify" &&
        node.arguments[0].arguments.length === 1
      ) {
        push(
          "json-parse-stringify-deep-clone",
          "high",
          node,
          "`JSON.parse(JSON.stringify(...))` performs a full string serialization and re-parse just to clone an object, causing heavy CPU and GC churn.",
          "Use `structuredClone(...)` or a lightweight recursive plain-JSON clone helper (and skip cloning immutable/read-only values altogether).",
        );
      }
      ts.forEachChild(node, scanJsonRoundtripClone);
    };
    scanJsonRoundtripClone(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 266: locale-compare-on-object-keys (Round 8 Kinloom #10: merge.ts:148)
  // Flags `Object.keys(x).sort((a, b) => a.localeCompare(b))` / `.toSorted(...)`,
  // which invokes expensive ICU collation just to canonically order JSON keys.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Object.keys(") && sourceText.includes("localeCompare(")) {
    const scanObjectKeysLocaleSort = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === "sort" || node.expression.name.text === "toSorted") &&
        node.arguments.length >= 1 &&
        /^Object\.keys\s*\(/.test(node.expression.expression.getText(sf)) &&
        node.arguments[0].getText(sf).includes("localeCompare(")
      ) {
        push(
          "locale-compare-on-object-keys",
          "medium",
          node,
          "Sorting `Object.keys(...)` with `localeCompare()` invokes expensive ICU collation on every object in canonical serialization/hashing.",
          "Use code-unit ordering (`Object.keys(obj).sort()` or `(a, b) => (a < b ? -1 : a > b ? 1 : 0)`) for deterministic key ordering.",
        );
      }
      ts.forEachChild(node, scanObjectKeysLocaleSort);
    };
    scanObjectKeysLocaleSort(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 267: redundant-uint8array-from-buffer-slice (Round 8 BB #5:
  // apps/server/src/services/hosts/daemon-file-response.ts:55)
  // Flags `Uint8Array.from(x).buffer.slice(...)` or `const v = Uint8Array.from(x); v.buffer.slice(...)`,
  // which makes a 100% redundant full-buffer copy of an already freshly-owned ArrayBuffer.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Uint8Array.from(") && sourceText.includes(".buffer.slice(")) {
    const freshUint8Vars = new Set();
    const collectFreshUint8 = (n) => {
      if (
        ts.isVariableDeclaration(n) &&
        ts.isIdentifier(n.name) &&
        n.initializer &&
        /^Uint8Array\.from\s*\(/.test(n.initializer.getText(sf))
      ) {
        freshUint8Vars.add(n.name.text);
      }
      ts.forEachChild(n, collectFreshUint8);
    };
    collectFreshUint8(sf);
    const scanRedundantSlice = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "slice" &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === "buffer"
      ) {
        const owner = node.expression.expression.expression;
        const isFreshInline = /^Uint8Array\.from\s*\(/.test(owner.getText(sf));
        const isFreshVar = ts.isIdentifier(owner) && freshUint8Vars.has(owner.text);
        if (isFreshInline || isFreshVar) {
          push(
            "redundant-uint8array-from-buffer-slice",
            "high",
            node,
            "Calling `.buffer.slice(...)` on a `Uint8Array.from(...)` result performs a 100% redundant full-buffer copy because `Uint8Array.from()` already allocates a fresh unshared `ArrayBuffer`.",
            "Return `view.buffer` directly (or pass the `Buffer`/`Uint8Array` directly to `new Response(...)` without copying).",
          );
        }
      }
      ts.forEachChild(node, scanRedundantSlice);
    };
    scanRedundantSlice(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 268: redundant-json-value-schema-after-json-parse (Round 8 BB #6:
  // packages/plugin-sdk/src/internal/rpc-query-host.ts:146,399)
  // Flags validating `JSON.parse(...)` or `response.json()` output through a
  // recursive `jsonValueSchema`, since `JSON.parse` can only return valid JSON values.
  // -------------------------------------------------------------------------
  if (/jsonValueSchema\.(?:safe)?[Pp]arse\s*\(/.test(sourceText)) {
    const jsonParsedVars = new Set();
    const collectJsonVars = (n) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const initText = n.initializer.getText(sf);
        if (/\bJSON\.parse\s*\(|\.\s*json\s*\(\s*\)/.test(initText)) {
          jsonParsedVars.add(n.name.text);
        }
      }
      ts.forEachChild(n, collectJsonVars);
    };
    collectJsonVars(sf);
    const scanRedundantJsonValueSchema = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === "parse" || node.expression.name.text === "safeParse") &&
        /(?:^|\.)jsonValueSchema$/i.test(node.expression.expression.getText(sf)) &&
        node.arguments.length >= 1
      ) {
        const arg = node.arguments[0];
        const argText = arg.getText(sf);
        if (
          /\bJSON\.parse\s*\(/.test(argText) ||
          (ts.isIdentifier(arg) && jsonParsedVars.has(arg.text))
        ) {
          push(
            "redundant-json-value-schema-after-json-parse",
            "high",
            node,
            "Running recursive `jsonValueSchema` validation on output already produced by `JSON.parse()` or `response.json()` walks the entire JSON AST redundantly.",
            "Treat `JSON.parse()` / `response.json()` output as `JsonValue` directly (or validate only against a concrete domain schema).",
          );
        }
      }
      ts.forEachChild(node, scanRedundantJsonValueSchema);
    };
    scanRedundantJsonValueSchema(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 269: structured-clone-before-empty-listener-check (Round 8 Pi #2:
  // packages/coding-agent/src/core/extensions/runner.ts:1320)
  // Flags `structuredClone(arg)` executed unconditionally before a listener/handler
  // loop without first checking if zero listeners are registered.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("structuredClone(") &&
    /(?:handlers|listeners|subscribers)/i.test(sourceText)
  ) {
    const scanCloneBeforeListeners = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFn && node.body && ts.isBlock(node.body)) {
        const bodyText = node.body.getText(sf);
        const cloneIdx = bodyText.indexOf("structuredClone(");
        const loopMatch = bodyText.match(
          /\bfor\s*\([^)]*\bof\s+[^)]*(?:handlers|listeners|subscribers|EventHandlers)/i,
        );
        if (
          cloneIdx >= 0 &&
          loopMatch &&
          loopMatch.index !== undefined &&
          loopMatch.index > cloneIdx
        ) {
          const beforeClone = bodyText.slice(0, cloneIdx);
          if (!/\.length\s*===\s*0|\.size\s*===\s*0|hasListeners|hasHandlers/i.test(beforeClone)) {
            push(
              "structured-clone-before-empty-listener-check",
              "high",
              node,
              "`structuredClone(...)` deep-clones the entire payload unconditionally before checking whether any event handlers/listeners are registered.",
              "Check whether handlers/listeners are empty first and return the original payload without cloning when zero listeners exist.",
            );
          }
        }
      }
      ts.forEachChild(node, scanCloneBeforeListeners);
    };
    scanCloneBeforeListeners(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 270: json-stringify-replacer-for-hash (Round 8 Pi #5:
  // packages/ai/src/api/anthropic-messages.ts:328)
  // Flags `JSON.stringify(x, (k, v) => ...)` inside a hashing/digest helper,
  // which disables V8's fast C++ serializer and invokes a JS callback per field.
  // -------------------------------------------------------------------------
  if (sourceText.includes("JSON.stringify(") && /hash|digest|fingerprint/i.test(sourceText)) {
    const scanReplacerHash = (node, inHashFn) => {
      let nextInHash = inHashFn;
      if (
        (ts.isFunctionDeclaration(node) &&
          node.name &&
          /hash|digest|fingerprint/i.test(node.name.text)) ||
        (ts.isMethodDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          /hash|digest|fingerprint/i.test(node.name.text)) ||
        (ts.isVariableDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          /hash|digest|fingerprint/i.test(node.name.text))
      ) {
        nextInHash = true;
      }
      if (
        nextInHash &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText(sf) === "JSON" &&
        node.expression.name.text === "stringify" &&
        node.arguments.length >= 2 &&
        (ts.isArrowFunction(node.arguments[1]) || ts.isFunctionExpression(node.arguments[1]))
      ) {
        push(
          "json-stringify-replacer-for-hash",
          "high",
          node,
          "Passing a JS replacer function to `JSON.stringify()` inside a hashing helper disables V8's fast C++ serializer and invokes a JS callback on every property and array element.",
          "Hash items incrementally (caching per-item digests by reference) or normalize once without a per-property JS replacer.",
        );
      }
      ts.forEachChild(node, (child) => scanReplacerHash(child, nextInHash));
    };
    scanReplacerHash(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 271: descriptor-allocation-in-array-index-loop (Round 8 Pi #7:
  // packages/chord/src/delta/revision-validator.ts:68)
  // Flags `Object.getOwnPropertyDescriptor(arr, String(i))` inside a loop,
  // allocating a decimal string and PropertyDescriptor object per array element.
  // -------------------------------------------------------------------------
  if (sourceText.includes("getOwnPropertyDescriptor(") && sourceText.includes("String(")) {
    const scanDescriptorInLoop = (node, inLoop) => {
      const nextInLoop =
        inLoop || ts.isForStatement(node) || ts.isWhileStatement(node) || ts.isForOfStatement(node);
      if (
        nextInLoop &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "getOwnPropertyDescriptor" &&
        node.arguments.length >= 2 &&
        /^String\s*\(/.test(node.arguments[1].getText(sf))
      ) {
        push(
          "descriptor-allocation-in-array-index-loop",
          "high",
          node,
          "Calling `Object.getOwnPropertyDescriptor(arr, String(i))` inside an array loop allocates a heap string and a `PropertyDescriptor` object for every element.",
          "Use `Object.hasOwn(arr, i)` (or direct index checks) for dense-array validation instead of allocating descriptors per element.",
        );
      }
      ts.forEachChild(node, (child) => scanDescriptorInLoop(child, nextInLoop));
    };
    scanDescriptorInLoop(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 272: full-reserialize-in-trim-while-loop (Round 8 Kinloom #8:
  // packages/server/src/plugins/weeklyDigest/emailTemplate.ts:806-850)
  // Flags `while (bytes >= maxBytes)` loops that pop 1 item and re-serialize
  // the entire HTML/JSON document on every iteration (O(N^2) serialization).
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("while") &&
    (sourceText.includes(".pop()") || sourceText.includes(".shift()"))
  ) {
    const scanTrimWhileLoop = (node) => {
      if (ts.isWhileStatement(node)) {
        const condText = node.expression.getText(sf);
        const bodyText = node.statement.getText(sf);
        if (
          /(?:bytes|size|len|length)\s*>=?\s*[A-Za-z_$\d]/i.test(condText) &&
          /\.(?:pop|shift)\s*\(\s*\)/.test(bodyText) &&
          /\b(?:JSON\.stringify|render\w*Html|serialize\w*)\s*\(/i.test(bodyText)
        ) {
          push(
            "full-reserialize-in-trim-while-loop",
            "high",
            node,
            "Popping one item at a time and re-serializing the entire document inside a `while (bytes >= max)` loop causes O(N^2) serialization CPU and garbage.",
            "Pre-measure item byte lengths incrementally or binary-search the item count in O(log N) serializations.",
          );
        }
      }
      ts.forEachChild(node, scanTrimWhileLoop);
    };
    scanTrimWhileLoop(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 273: duplicate-diff-pass-same-operands (Round 8 Pi #10:
  // packages/durable/src/tools/edit.ts:135-138, coding-agent/edit-diff.ts:604-618)
  // Flags calling both `diffLines(old, new)` AND `createTwoFilesPatch`/`structuredPatch`
  // with the exact same `(old, new)` operands in the same function (2x Myers diff).
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("diffLines(") &&
    /(?:createTwoFilesPatch|createPatch|structuredPatch)\s*\(/.test(sourceText)
  ) {
    const scanDupDiff = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFn && node.body) {
        const diffPairs = new Set();
        let dupNode = null;
        const walkFn = (n) => {
          if (ts.isCallExpression(n)) {
            const name = ts.isIdentifier(n.expression)
              ? n.expression.text
              : ts.isPropertyAccessExpression(n.expression)
                ? n.expression.name.text
                : "";
            if (name === "diffLines" && n.arguments.length >= 2) {
              diffPairs.add(`${n.arguments[0].getText(sf)}||${n.arguments[1].getText(sf)}`);
            } else if (
              (name === "createTwoFilesPatch" || name === "structuredPatch") &&
              n.arguments.length >= 4
            ) {
              const pair = `${n.arguments[2].getText(sf)}||${n.arguments[3].getText(sf)}`;
              if (diffPairs.has(pair)) dupNode = n;
            } else if (name === "createPatch" && n.arguments.length >= 3) {
              const pair = `${n.arguments[1].getText(sf)}||${n.arguments[2].getText(sf)}`;
              if (diffPairs.has(pair)) dupNode = n;
            }
          }
          ts.forEachChild(n, walkFn);
        };
        walkFn(node.body);
        if (dupNode) {
          push(
            "duplicate-diff-pass-same-operands",
            "high",
            dupNode,
            "Running both `diffLines(old, new)` and `createTwoFilesPatch`/`structuredPatch(..., old, new)` on the exact same operands runs Myers O((N+M)D) diff twice.",
            "Compute the diff once (e.g. `structuredPatch`) and derive both the display diff and unified patch from the single hunk set.",
          );
        }
      }
      ts.forEachChild(node, scanDupDiff);
    };
    scanDupDiff(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 274: parser-from-schema-in-loop (Round 8 BB #9:
  // plugins/docs/markdown-blocks.ts:29,115)
  // Flags constructing heavy parser instances (`DOMParser.fromSchema(...)`,
  // `new Ajv(...)`, `new MarkdownIt(...)`, `new DOMParser()`) inside loops.
  // -------------------------------------------------------------------------
  if (/(?:DOMParser\.fromSchema|new\s+(?:Ajv|MarkdownIt|DOMParser))\s*\(/.test(sourceText)) {
    const scanParserInLoop = (node, inLoop) => {
      const isLoopOrCb =
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isWhileStatement(node) ||
        (ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === "forEach" || node.expression.name.text === "map"));
      const nextInLoop = inLoop || isLoopOrCb;
      if (inLoop) {
        const isFromSchema =
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.expression.getText(sf) === "DOMParser" &&
          node.expression.name.text === "fromSchema";
        const isHeavyNew =
          ts.isNewExpression(node) &&
          ts.isIdentifier(node.expression) &&
          (node.expression.text === "Ajv" ||
            node.expression.text === "MarkdownIt" ||
            node.expression.text === "DOMParser");
        if (isFromSchema || isHeavyNew) {
          push(
            "parser-from-schema-in-loop",
            "high",
            node,
            `Constructing \`${node.expression.getText(sf)}(...)\` inside a loop rebuilds parser tables and regex rules on every iteration.`,
            "Hoist the parser instance outside the loop (or memoize it in a `WeakMap` keyed by schema).",
          );
        }
      }
      ts.forEachChild(node, (child) => scanParserInLoop(child, nextInLoop));
    };
    scanParserInLoop(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 275: ws-initial-connect-full-cache-invalidation (Round 9 BB #3:
  // apps/app/src/hooks/realtime-cache-effects.ts:700-724)
  // Flags WebSocket `handleConnected`/`onConnected` handlers that invalidate
  // query caches or synthesize change events on initial connect (`!reconnected`),
  // triggering a 2x cold-start thundering herd that defeats SSR/prefetch.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("reconnected") &&
    /(?:invalidateQueries|invalidateRealtimeQueries|applySystemChanges)/.test(sourceText)
  ) {
    const scanWsInitialConnect = (node) => {
      const isNamedHandler =
        (ts.isPropertyAssignment(node) &&
          ts.isIdentifier(node.name) &&
          /^(?:handleConnected|onConnected|onOpen|onopen)$/.test(node.name.text) &&
          (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) ||
        (ts.isFunctionDeclaration(node) &&
          node.name &&
          /^(?:handleConnected|onConnected|onOpen|onopen)$/.test(node.name.text));
      if (isNamedHandler) {
        const fn = ts.isPropertyAssignment(node) ? node.initializer : node;
        if (fn.body && ts.isBlock(fn.body)) {
          for (const stmt of fn.body.statements) {
            if (ts.isIfStatement(stmt) && stmt.expression.getText(sf).includes("reconnected")) {
              continue;
            }
            const stmtText = stmt.getText(sf);
            if (
              /\b(?:invalidateQueries|invalidateRealtimeQueries\w*|applySystemChanges)\s*\(/.test(
                stmtText,
              )
            ) {
              push(
                "ws-initial-connect-full-cache-invalidation",
                "high",
                stmt,
                "Invalidating query caches or synthesizing system change events on initial WebSocket connect (`!event.reconnected`) triggers a 2x cold-start refetch thundering herd.",
                "Restrict full cache invalidation to `if (event.reconnected)` (disconnect recovery) or gate catch-up behind a server-sent revision watermark.",
              );
              break;
            }
          }
        }
      }
      ts.forEachChild(node, scanWsInitialConnect);
    };
    scanWsInitialConnect(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 276: per-request-env-mutation-in-worker (Round 9 BB #1:
  // apps/host-daemon/src/plugin-host-worker.ts:6-30)
  // Flags mutating `process.env[k] = v` inside a `for..of Object.entries(...)`
  // loop in a per-call/per-request helper, causing hundreds of native C++
  // `setenv`/`unsetenv` syscalls per RPC.
  // -------------------------------------------------------------------------
  if (sourceText.includes("process.env[") && sourceText.includes("Object.entries(")) {
    const scanProcessEnvLoop = (node, fnName) => {
      let nextFnName = fnName;
      if (ts.isFunctionDeclaration(node) && node.name) nextFnName = node.name.text;
      else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name))
        nextFnName = node.name.text;
      else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name))
        nextFnName = node.name.text;

      if (
        ts.isForOfStatement(node) &&
        node.expression.getText(sf).includes("Object.entries(") &&
        !/^(?:init|boot|loadEnv|setup|configure)/i.test(nextFnName) &&
        /process\.env\[[^\]]+\]\s*=/.test(node.statement.getText(sf))
      ) {
        push(
          "per-request-env-mutation-in-worker",
          "high",
          node,
          "Mutating `process.env[k] = v` in a loop over `Object.entries(...)` executes hundreds of native C++ `setenv`/`unsetenv` calls per RPC.",
          "Apply environment updates only when an env revision changes (or pass explicit `env` maps to child processes instead of mutating global `process.env`).",
        );
      }
      ts.forEachChild(node, (child) => scanProcessEnvLoop(child, nextFnName));
    };
    scanProcessEnvLoop(sf, "");
  }

  // -------------------------------------------------------------------------
  // Rule 277: duration-gated-cache-refusal (Round 9 BB #9:
  // apps/host-daemon/src/command-handlers/file-list.ts:165-170)
  // Flags `if (elapsed >= THRESHOLD) cache.set(...) else cache.delete(...)`,
  // which discards 50–499 ms walks and causes full re-scans on every keystroke.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".delete(") && />=/.test(sourceText)) {
    const scanDurationGatedCache = (node) => {
      if (ts.isIfStatement(node) && node.elseStatement) {
        const condText = node.expression.getText(sf);
        const thenText = node.thenStatement.getText(sf);
        const elseText = node.elseStatement.getText(sf);
        const isDurationCond =
          /(?:completedAt\s*-\s*startedAt|Date\.now\(\)\s*-\s*\w+|elapsed|duration)\s*>=/.test(
            condText,
          );
        if (
          isDurationCond &&
          /(?:cache\w*\s*\(|\.\s*set\s*\()/i.test(thenText) &&
          /\.\s*delete\s*\(/.test(elseText)
        ) {
          push(
            "duration-gated-cache-refusal",
            "high",
            node,
            "Gating cache insertion behind a minimum execution duration (`elapsed >= THRESHOLD`) and deleting faster results forces repeated full rescans on interactive typeahead/polling endpoints.",
            "Cache every result with a short TTL regardless of duration so subsequent keystrokes hit memory in O(1).",
          );
        }
      }
      ts.forEachChild(node, scanDurationGatedCache);
    };
    scanDurationGatedCache(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 278: unclosed-db-client-destructure (Round 9 BB #10:
  // apps/connect/src/worker.ts:506, servers.ts:146,187, machine-label.ts:144)
  // Flags `const { db } = open*Db(...)` / `connect*Db(...)` destructuring that
  // discards the `close`/`end`/`dispose` handle, leaking per-request DB sockets.
  // -------------------------------------------------------------------------
  if (/(?:open|connect)[A-Z]\w*Db\s*\(/.test(sourceText)) {
    const scanUnclosedDb = (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer &&
        ts.isCallExpression(node.initializer)
      ) {
        const callee = node.initializer.expression.getText(sf);
        if (/(?:^|\.)(?:open|connect)[A-Z]\w*Db$/.test(callee)) {
          const boundNames = node.name.elements.map((el) =>
            (el.propertyName ?? el.name).getText(sf),
          );
          const hasCleanup = boundNames.some((n) =>
            /^(?:close|end|dispose|cleanup|release)$/i.test(n),
          );
          if (!hasCleanup && boundNames.length > 0) {
            push(
              "unclosed-db-client-destructure",
              "high",
              node,
              `Destructuring \`${callee}(...)\` without binding its \`close\`/\`end\` cleanup handle leaks per-request database connections (especially harmful on Cloudflare Hyperdrive / Workers).`,
              "Bind `close` and call `await close()` inside a `try/finally` block (or `ctx.waitUntil(close())`).",
            );
          }
        }
      }
      ts.forEachChild(node, scanUnclosedDb);
    };
    scanUnclosedDb(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 279: full-collection-rescan-in-candidate-loop (Round 9 BB #5:
  // plugins/storage-retention/src/service.ts:62-104)
  // Flags `for..of` loops that call a full-collection loader (`readThreads`,
  // `listAll*`, `fetchAll*`) on every candidate and immediately `.find(...)` one item.
  // -------------------------------------------------------------------------
  if (sourceText.includes("await") && sourceText.includes(".find(")) {
    const scanRescanInLoop = (node) => {
      if (ts.isForOfStatement(node)) {
        const bodyText = node.statement.getText(sf);
        const match = bodyText.match(
          /\bawait\s+(?:readThreads|listAll\w*|fetchAll\w*|loadAll\w*)\s*\(/,
        );
        if (match && bodyText.includes(".find(")) {
          push(
            "full-collection-rescan-in-candidate-loop",
            "high",
            node,
            `Calling full-collection loader inside a \`for..of\` loop and filtering to one item with \`.find()\` causes O(B * T) full-table scans.`,
            "Fetch only the candidate ID (e.g., `readThreadsById([candidate.id])` / `getById`) or reuse a single batched lookup.",
          );
        }
      }
      ts.forEachChild(node, scanRescanInLoop);
    };
    scanRescanInLoop(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 280: ephemeral-server-in-worker-fetch (Round 9 Kinloom #1 & #3:
  // packages/worker/src/index.ts:979)
  // Flags Cloudflare Worker `fetch(request, env, ctx)` handlers that unconditionally
  // call `create*Server(...)` or `new Hono()` on every request without isolate caching.
  // -------------------------------------------------------------------------
  if (
    /\bfetch\s*\(/.test(sourceText) &&
    /(?:create[A-Z]\w*Server|new\s+Hono)\s*\(/.test(sourceText)
  ) {
    const scanWorkerFetchRebuild = (node) => {
      const isFetchFn =
        (ts.isMethodDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === "fetch") ||
        (ts.isFunctionDeclaration(node) && node.name?.text === "fetch");
      if (isFetchFn && node.parameters.length >= 2 && node.body) {
        const p0 = node.parameters[0].name.getText(sf);
        const p1 = node.parameters[1].name.getText(sf);
        if (/req/i.test(p0) && /env/i.test(p1)) {
          const bodyText = node.body.getText(sf);
          if (
            /(?:create[A-Z]\w*Server|new\s+Hono)\s*\(/.test(bodyText) &&
            !/\bcached\w*|\?\?=|WeakMap/i.test(bodyText)
          ) {
            push(
              "ephemeral-server-in-worker-fetch",
              "high",
              node,
              "Constructing a fresh server/router instance unconditionally inside a Worker `fetch(request, env, ctx)` handler rebuilds services and wipes instance-scoped caches on every request (0% cache hit rate).",
              "Cache the compiled server/router instance at isolate scope keyed by `(env binding, config fingerprint)`.",
            );
          }
        }
      }
      ts.forEachChild(node, scanWorkerFetchRebuild);
    };
    scanWorkerFetchRebuild(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 281: blocking-db-write-in-onresponse-hook (Round 9 Kinloom #10:
  // packages/server/src/plugins/pageVisitStats.ts:1229-1263)
  // Flags `async onResponse(...)` hooks that directly `await` unbatched DB/analytics
  // writes on the critical response path instead of deferring via `waitUntil`.
  // -------------------------------------------------------------------------
  if (sourceText.includes("onResponse") && sourceText.includes("await")) {
    const scanOnResponseDbWrite = (node) => {
      const isOnResponse =
        (ts.isMethodDeclaration(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === "onResponse") ||
        (ts.isPropertyAssignment(node) &&
          ts.isIdentifier(node.name) &&
          node.name.text === "onResponse") ||
        (ts.isFunctionDeclaration(node) && node.name?.text === "onResponse");
      if (isOnResponse) {
        const fnText = node.getText(sf);
        if (
          /\bawait\s+[\w$.]+\.(?:increment\w*|record\w*Event|insert\w*|run)\s*\(/i.test(fnText) &&
          !/waitUntil\s*\(/.test(fnText)
        ) {
          push(
            "blocking-db-write-in-onresponse-hook",
            "high",
            node,
            "`onResponse` hook directly `await`s an unbatched database write on the critical response path, adding write-lock latency to every GET/304 response.",
            "Buffer/sample metrics in memory or defer telemetry writes via `ctx.waitUntil(...)` / Analytics Engine.",
          );
        }
      }
      ts.forEachChild(node, scanOnResponseDbWrite);
    };
    scanOnResponseDbWrite(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 282: cold-worker-spawn-terminate-per-call (Round 9 Pi #8:
  // packages/codemode/src/runtime/host.ts:20-67)
  // Flags functions that unconditionally `new Worker(...)` and `.terminate()`
  // inside the same execution function (30-120ms OS thread + V8 isolate cold boot
  // on every single tool/RPC call).
  // -------------------------------------------------------------------------
  if (sourceText.includes("new Worker(") && sourceText.includes(".terminate(")) {
    const scanColdWorkerPerCall = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFn && node.body) {
        const fnName =
          ts.isFunctionDeclaration(node) && node.name
            ? node.name.text
            : ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)
              ? node.name.text
              : "";
        if (!/pool|shutdown|dispose|cleanup/i.test(fnName)) {
          const bodyText = node.body.getText(sf);
          if (bodyText.includes("new Worker(") && bodyText.includes(".terminate(")) {
            push(
              "cold-worker-spawn-terminate-per-call",
              "high",
              node,
              "Cold-spawning `new Worker(...)` and calling `.terminate()` inside a single execution function pays 30–120 ms of OS thread + V8 isolate bootstrap on every call.",
              "Reuse a warm idle `Worker` from a pool and only terminate it on timeout, abort, or fatal error.",
            );
            return;
          }
        }
      }
      ts.forEachChild(node, scanColdWorkerPerCall);
    };
    scanColdWorkerPerCall(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 283: unbounded-select-distinct-prepare-all (Round 9 Pi #6:
  // apps/roam/plugins/search/database.ts:106)
  // Flags `.prepare("SELECT DISTINCT ...").all(...)` without a `LIMIT` clause,
  // returning unbounded rows that trigger O(N) downstream auth/RPC storms.
  // -------------------------------------------------------------------------
  if (/SELECT\s+DISTINCT\b/i.test(sourceText) && sourceText.includes(".all(")) {
    const scanUnboundedSelectDistinct = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "all" &&
        ts.isCallExpression(node.expression.expression) &&
        ts.isPropertyAccessExpression(node.expression.expression.expression) &&
        node.expression.expression.expression.name.text === "prepare"
      ) {
        const sqlText = node.expression.expression.arguments[0]?.getText(sf) ?? "";
        if (/\bSELECT\s+DISTINCT\b/i.test(sqlText) && !/\bLIMIT\b/i.test(sqlText)) {
          push(
            "unbounded-select-distinct-prepare-all",
            "medium",
            node,
            "Unbounded `SELECT DISTINCT ...` without `LIMIT` materializes every matching row/session at once and amplifies downstream per-item authorization or RPC work.",
            "Paginate with `ORDER BY ... LIMIT ?` (cursor/keyset pagination) and check permissions incrementally per page.",
          );
        }
      }
      ts.forEachChild(node, scanUnboundedSelectDistinct);
    };
    scanUnboundedSelectDistinct(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 284: single-slot-cache-evict-on-key-mismatch (Round 9 Pi #7:
  // apps/roam/plugins/files/file-index.ts:29-56)
  // Flags single-slot `#current` / `current` caches that close and replace the
  // active handle whenever a different key arrives (`walk.folder !== folder`),
  // causing 100% mutual eviction thrashing under 2+ concurrent scopes.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".close()") && /this\.(?:#?current)\s*=/.test(sourceText)) {
    const scanSingleSlotThrash = (node) => {
      if (ts.isIfStatement(node)) {
        const condText = node.expression.getText(sf);
        const thenText = node.thenStatement.getText(sf);
        if (
          /\.([A-Za-z_$][\w$]*)\s*!==\s*\1\b/.test(condText) &&
          thenText.includes(".close()") &&
          /this\.(?:#?current)\s*=/.test(thenText)
        ) {
          push(
            "single-slot-cache-evict-on-key-mismatch",
            "high",
            node,
            "Single-slot `#current` cache closes and restarts on any key mismatch, causing 100% mutual-eviction thrashing when 2+ concurrent scopes query different keys.",
            "Replace the single slot with a small bounded LRU `Map<string, Handle>` (e.g. 8–16 entries) keyed by scope.",
          );
        }
      }
      ts.forEachChild(node, scanSingleSlotThrash);
    };
    scanSingleSlotThrash(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 285: v8-delete-on-cloned-object-dict-mode (Round 10 BB #1, Pi #3/#4/#7:
  // thread-timeline-delta.ts:269, apply-immutable-trusted.ts:44, coerce.ts:143)
  // Flags `delete copy[k]` or `Reflect.deleteProperty(copy, k)` on a freshly
  // shallow-cloned `{ ...src }` object, immediately transitioning it to V8 slow
  // dictionary mode (`%HasFastProperties: false`).
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("...") &&
    (sourceText.includes("delete ") || sourceText.includes("Reflect.deleteProperty("))
  ) {
    const scanCloneDelete = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFn && node.body) {
        const clonedVars = new Set();
        const findClones = (n) => {
          if (
            ts.isVariableDeclaration(n) &&
            ts.isIdentifier(n.name) &&
            n.initializer &&
            ts.isObjectLiteralExpression(n.initializer) &&
            n.initializer.properties.some((p) => ts.isSpreadAssignment(p))
          ) {
            clonedVars.add(n.name.text);
          }
          if (
            ts.isBinaryExpression(n) &&
            (n.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
              n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken) &&
            ts.isIdentifier(n.left) &&
            ts.isObjectLiteralExpression(n.right) &&
            n.right.properties.some((p) => ts.isSpreadAssignment(p))
          ) {
            clonedVars.add(n.left.text);
          }
          ts.forEachChild(n, findClones);
        };
        findClones(node.body);
        if (clonedVars.size > 0) {
          const findDeletes = (n) => {
            if (
              ts.isDeleteExpression(n) &&
              (ts.isElementAccessExpression(n.expression) ||
                ts.isPropertyAccessExpression(n.expression)) &&
              ts.isIdentifier(n.expression.expression) &&
              clonedVars.has(n.expression.expression.text)
            ) {
              push(
                "v8-delete-on-cloned-object-dict-mode",
                "high",
                n,
                `Running \`delete\` on freshly cloned object \`${n.expression.expression.text}\` transitions it permanently to V8 slow dictionary mode (\`NameDictionary\`).`,
                "Omit the excluded key while constructing the new object (or assign `undefined` / use a `Map`) so the object keeps V8 fast properties.",
              );
            } else if (
              ts.isCallExpression(n) &&
              ts.isPropertyAccessExpression(n.expression) &&
              n.expression.expression.getText(sf) === "Reflect" &&
              n.expression.name.text === "deleteProperty" &&
              n.arguments.length >= 2 &&
              ts.isIdentifier(n.arguments[0]) &&
              clonedVars.has(n.arguments[0].text)
            ) {
              push(
                "v8-delete-on-cloned-object-dict-mode",
                "high",
                n,
                `Calling \`Reflect.deleteProperty\` on freshly cloned object \`${n.arguments[0].text}\` transitions it permanently to V8 slow dictionary mode.`,
                "Omit the excluded key while copying the object (or use a `Map`) so downstream readers stay in V8 fast-property mode.",
              );
            }
            ts.forEachChild(n, findDeletes);
          };
          findDeletes(node.body);
        }
      }
      ts.forEachChild(node, scanCloneDelete);
    };
    scanCloneDelete(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 286: v8-array-length-grow-holey-elements (Round 10 Pi #3:
  // packages/chord/src/delta/apply-immutable-trusted.ts:109)
  // Flags `arr.length = oldLength + delta` (growing `.length`), which permanently
  // transitions the array from V8 `PACKED_ELEMENTS` to `HOLEY_ELEMENTS`.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".length =")) {
    const scanLengthGrow = (node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) &&
        node.left.name.text === "length" &&
        ts.isBinaryExpression(node.right) &&
        node.right.operatorToken.kind === ts.SyntaxKind.PlusToken
      ) {
        push(
          "v8-array-length-grow-holey-elements",
          "high",
          node,
          "Growing an array via `arr.length = oldLength + delta` permanently transitions it to V8 `HOLEY_ELEMENTS` (one-way lattice transition even after filling all slots).",
          "Push elements or construct a packed array of the new size with `Array.from` / loop `push()` to preserve `PACKED_ELEMENTS`.",
        );
      }
      ts.forEachChild(node, scanLengthGrow);
    };
    scanLengthGrow(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 287: v8-define-property-plain-data-in-loop (Round 10 BB #1, Pi #1/#3:
  // thread-timeline-delta.ts:277, packages/chord/src/json.ts:84)
  // Flags `Object.defineProperty(obj, key, { configurable: true, enumerable: true,
  // value, writable: true })` without a `__proto__` guard, bypassing V8 StoreIC
  // into slow C++ `DefineOwnPropertyIgnoreAttributes`.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Object.defineProperty(")) {
    const scanPlainDefineProp = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText(sf) === "Object" &&
        node.expression.name.text === "defineProperty" &&
        node.arguments.length >= 3 &&
        ts.isObjectLiteralExpression(node.arguments[2])
      ) {
        const descText = node.arguments[2].getText(sf);
        const parentText =
          node.parent?.parent?.parent?.getText(sf) ?? node.parent?.parent?.getText(sf) ?? "";
        if (
          /\bconfigurable\s*:\s*true\b/.test(descText) &&
          /\benumerable\s*:\s*true\b/.test(descText) &&
          /\bwritable\s*:\s*true\b/.test(descText) &&
          /\bvalue\b/.test(descText) &&
          !/\b(?:get|set)\b/.test(descText) &&
          !parentText.includes("__proto__")
        ) {
          push(
            "v8-define-property-plain-data-in-loop",
            "medium",
            node,
            "`Object.defineProperty` with an all-true plain data descriptor allocates a descriptor object and bypasses V8's fast `StoreIC` path.",
            "Guard `key === '__proto__'` once and use direct property assignment (`target[key] = value`) for normal keys.",
          );
        }
      }
      ts.forEachChild(node, scanPlainDefineProp);
    };
    scanPlainDefineProp(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 288: v8-regexp-clone-from-source-breaks-cache (Round 10 Kinloom #1:
  // ogContentResolvers.ts:544, seoRoutes.ts:159, cookbookExporter.ts:196, etc.)
  // Flags `new RegExp(existing.source, flags)` without WeakMap memoization,
  // recompiling large regexes per call and breaking WeakMap<RegExp, ...> prefilters.
  // -------------------------------------------------------------------------
  if (sourceText.includes("new RegExp(") && sourceText.includes(".source")) {
    const scanRegExpSourceClone = (node, hasWeakMap) => {
      const nextHasWeakMap =
        hasWeakMap ||
        ((ts.isFunctionDeclaration(node) ||
          ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node) ||
          ts.isMethodDeclaration(node)) &&
          node.getText(sf).includes("WeakMap"));
      if (
        !nextHasWeakMap &&
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "RegExp" &&
        node.arguments &&
        node.arguments.length >= 1 &&
        ts.isPropertyAccessExpression(node.arguments[0]) &&
        node.arguments[0].name.text === "source"
      ) {
        push(
          "v8-regexp-clone-from-source-breaks-cache",
          "high",
          node,
          `\`new RegExp(${node.arguments[0].getText(sf)}, ...)\` recompiles the regex from scratch on every call and breaks \`WeakMap<RegExp, ...>\` identity-keyed prefilters.`,
          "Memoize derived flag variants in a `WeakMap<RegExp, RegExp>` (or construct the needed flags once when compiling the base pattern).",
        );
      }
      ts.forEachChild(node, (child) => scanRegExpSourceClone(child, nextHasWeakMap));
    };
    scanRegExpSourceClone(sf, sourceText.includes("new WeakMap"));
  }

  // -------------------------------------------------------------------------
  // Rule 289: v8-unconditional-intl-segmenter-spread (Round 10 Pi #9:
  // packages/tui/src/components/editor.ts:127)
  // Flags `[...segmenter.segment(str)]` or `Array.from(segmenter.segment(str))`
  // without an ASCII fast-path guard (15-17x slower on printable ASCII strings).
  // -------------------------------------------------------------------------
  if (sourceText.includes(".segment(")) {
    const scanSegmenterSpread = (node, hasAsciiGuard) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      const nextGuard = isFn
        ? /0x80|\b128\b|isAscii|isPrintableAscii|\\x7e|\\x7f|charCodeAt/i.test(node.getText(sf))
        : hasAsciiGuard;
      if (!nextGuard) {
        const isSpreadSegment =
          ts.isArrayLiteralExpression(node) &&
          node.elements.length === 1 &&
          ts.isSpreadElement(node.elements[0]) &&
          /\.segment\s*\(/.test(node.elements[0].expression.getText(sf));
        const isArrayFromSegment =
          ts.isCallExpression(node) &&
          node.expression.getText(sf) === "Array.from" &&
          node.arguments.length >= 1 &&
          /\.segment\s*\(/.test(node.arguments[0].getText(sf));
        if (isSpreadSegment || isArrayFromSegment) {
          push(
            "v8-unconditional-intl-segmenter-spread",
            "high",
            node,
            "Unconditionally materializing `Intl.Segmenter.segment(str)` into an array allocates a `SegmentData` object per character and is 15–17x slower on printable ASCII.",
            "Add an ASCII fast path (`charCodeAt(i) < 0x80`) before invoking `Intl.Segmenter`.",
          );
        }
      }
      ts.forEachChild(node, (child) => scanSegmenterSpread(child, nextGuard));
    };
    scanSegmenterSpread(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 290: v8-megamorphic-in-chain-entries-fallback (Round 10 Pi #4:
  // packages/chord/src/store/evaluate.ts:22-49)
  // Flags functions with >= 4 sequential `"prop" in node` checks that fall through
  // to `Object.entries(node)[0]` / `Object.keys(node)[0]`, causing megamorphic ICs
  // and 2 array allocations per leaf evaluation.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes(" in ") &&
    (sourceText.includes("Object.entries(") || sourceText.includes("Object.keys("))
  ) {
    const scanMegamorphicInChain = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFn && node.body) {
        const bodyText = node.body.getText(sf);
        const inMatches = bodyText.match(/["'][\w$]+["']\s+in\s+([A-Za-z_$][\w$]*)/g);
        if (
          inMatches &&
          inMatches.length >= 4 &&
          /Object\.(?:entries|keys)\s*\([^)]+\)\s*\[\s*0\s*\]/.test(bodyText)
        ) {
          push(
            "v8-megamorphic-in-chain-entries-fallback",
            "high",
            node,
            `Dispatching an untagged union via ${inMatches.length} \`"prop" in node\` checks plus \`Object.entries(node)[0]\` saturates V8 inline caches (megamorphic) and allocates transient arrays on every leaf.`,
            "Use a discriminated union with a single `switch (node.kind)` tag so V8 compiles monomorphic/tagged dispatch with zero allocations.",
          );
          return;
        }
      }
      ts.forEachChild(node, scanMegamorphicInChain);
    };
    scanMegamorphicInChain(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 291: v8-holey-new-array-sparse-read (Round 10 Kinloom #4:
  // packages/core/src/compile/personEventAggregation.ts:133-136)
  // Flags `const arr = new Array(n)` (without `.fill(...)`) that is indexed
  // sparsely inside a `for..of` loop without dense `0..n-1` initialization,
  // hitting V8 `HOLEY_ELEMENTS` `TheHole` prototype checks on every empty slot.
  // -------------------------------------------------------------------------
  if (/\bnew\s+Array\s*[<(]/.test(sourceText)) {
    const scanHoleyNewArray = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFn && node.body) {
        const bodyText = node.body.getText(sf);
        const holeyDecls = [];
        const findDecls = (n) => {
          if (
            ts.isVariableDeclaration(n) &&
            ts.isIdentifier(n.name) &&
            n.initializer &&
            ts.isNewExpression(n.initializer) &&
            ts.isIdentifier(n.initializer.expression) &&
            n.initializer.expression.text === "Array" &&
            n.initializer.arguments &&
            n.initializer.arguments.length === 1 &&
            !ts.isNumericLiteral(n.initializer.arguments[0])
          ) {
            holeyDecls.push({ node: n, name: n.name.text });
          }
          ts.forEachChild(n, findDecls);
        };
        findDecls(node.body);
        for (const { node: declNode, name } of holeyDecls) {
          const denseInitRe = new RegExp(
            `for\\s*\\(\\s*let\\s+(\\w+)\\s*=\\s*0[^{]*\\{[\\s\\S]*?\\b${name}\\[\\1\\]\\s*=`,
          );
          const forOfUseRe = new RegExp(`for\\s*\\([^)]*\\bof\\b[^{]*\\{[\\s\\S]*?\\b${name}\\[`);
          if (forOfUseRe.test(bodyText) && !denseInitRe.test(bodyText)) {
            push(
              "v8-holey-new-array-sparse-read",
              "medium",
              declNode,
              `\`new Array(n)\` without \`.fill(undefined)\` / \`.fill(null)\` creates a V8 \`HOLEY_ELEMENTS\` array; sparse reads hit \`TheHole\` sentinel and trigger prototype-chain checks.`,
              "Initialize with `new Array(n).fill(undefined)` (or `.fill(null)`) so V8 keeps `PACKED_ELEMENTS`.",
            );
          }
        }
      }
      ts.forEachChild(node, scanHoleyNewArray);
    };
    scanHoleyNewArray(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 292: algo-deep-equal-inside-nested-dp-loop (Round 10 Pi #5:
  // packages/chord/src/delta/diff.ts:93-120)
  // Flags calling a recursive deep-equality helper (`equalJson`, `deepEqual`,
  // `sameJsonValue`, `isDeepStrictEqual`) inside a doubly-nested `for` loop,
  // producing O(N * M * K) comparison cliffs.
  // -------------------------------------------------------------------------
  if (/(?:equalJson|deepEqual|sameJsonValue|isDeepStrictEqual)\s*\(/.test(sourceText)) {
    const scanDeepEqualNested = (node, loopDepth) => {
      const isLoop =
        ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isWhileStatement(node);
      const nextDepth = isLoop ? loopDepth + 1 : loopDepth;
      if (
        loopDepth >= 2 &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        /^(?:equalJson|deepEqual|sameJsonValue|isDeepStrictEqual)$/.test(node.expression.text)
      ) {
        push(
          "algo-deep-equal-inside-nested-dp-loop",
          "high",
          node,
          `Calling recursive deep equality \`${node.expression.text}()\` inside a nested loop causes O(N * M * K) traversal and key-array allocation cliffs.`,
          "Pre-hash or fingerprint each element once in O((N + M) * K) and compare O(1) hashes inside the nested loop.",
        );
      }
      ts.forEachChild(node, (child) => scanDeepEqualNested(child, nextDepth));
    };
    scanDeepEqualNested(sf, 0);
  }

  // -------------------------------------------------------------------------
  // Rule 293: untrusted-dynamic-regexp-in-line-loop (Round 10 BB #10:
  // plugins/bb-harness/src/script-outputs.ts:306-335)
  // Flags compiling `new RegExp(opts.grep, ...)` directly from dynamic options
  // without escaping/RE2 and running `.test()` in a loop over lines (O(2^L) ReDoS).
  // -------------------------------------------------------------------------
  if (sourceText.includes("new RegExp(") && sourceText.includes(".test(")) {
    const scanDynamicRegexLoop = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFn && node.body) {
        const bodyText = node.body.getText(sf);
        const regexVars = [];
        const findRe = (n) => {
          if (
            ts.isNewExpression(n) &&
            ts.isIdentifier(n.expression) &&
            n.expression.text === "RegExp" &&
            n.arguments &&
            n.arguments.length >= 1 &&
            ts.isPropertyAccessExpression(n.arguments[0]) &&
            /^(?:grep|pattern|regex|regexp)$/i.test(n.arguments[0].name.text)
          ) {
            const parent = n.parent;
            let varName = null;
            if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
              varName = parent.name.text;
            } else if (
              ts.isBinaryExpression(parent) &&
              parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              ts.isIdentifier(parent.left)
            ) {
              varName = parent.left.text;
            }
            if (varName) regexVars.push({ node: n, name: varName });
          }
          ts.forEachChild(n, findRe);
        };
        findRe(node.body);
        for (const { node: reNode, name } of regexVars) {
          if (new RegExp(`for\\s*\\([\\s\\S]*?\\b${name}\\.test\\s*\\(`).test(bodyText)) {
            push(
              "untrusted-dynamic-regexp-in-line-loop",
              "high",
              reNode,
              "Compiling an unvalidated dynamic `grep`/`pattern` string into `new RegExp(...)` and running `.test()` in a loop exposes the event loop to O(2^L) catastrophic backtracking (ReDoS).",
              "Use a linear-time regex engine (`re2`), escape literal patterns, or validate/isolate regex execution with a hard timeout.",
            );
          }
        }
      }
      ts.forEachChild(node, scanDynamicRegexLoop);
    };
    scanDynamicRegexLoop(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 294: algo-insertion-splice-in-loop (Round 10 Pi #10:
  // apps/roam/src/things/world-view.ts:580, BB #9: keyed-store.ts:366)
  // Flags `arr.splice(idx, 0, item)` insertion inside a loop, causing O(k * n)
  // array element shifts instead of a single O(n + k) linear merge pass.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".splice(")) {
    const scanInsertSpliceInLoop = (node, inLoop) => {
      const nextInLoop =
        inLoop || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isWhileStatement(node);
      if (
        inLoop &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "splice" &&
        node.arguments.length >= 3 &&
        ts.isNumericLiteral(node.arguments[1]) &&
        node.arguments[1].text === "0"
      ) {
        push(
          "algo-insertion-splice-in-loop",
          "high",
          node,
          "Inserting into an array with `.splice(idx, 0, item)` inside a loop shifts O(N) elements per insertion, degrading to O(k * N) / O(N^2).",
          "Build the merged array in a single O(N + k) linear pass instead of mutating via `.splice(idx, 0, ...)` inside a loop.",
        );
      }
      ts.forEachChild(node, (child) => scanInsertSpliceInLoop(child, nextInLoop));
    };
    scanInsertSpliceInLoop(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 295: per-request-cloud-sdk-client-instantiation (Unscoped W1 Pi #3 & #4:
  // packages/ai/src/api/google-vertex.ts:382, bedrock-converse-stream.ts:279)
  // Flags constructing stateful cloud auth/transport SDK clients (`new GoogleGenAI`,
  // `new BedrockRuntimeClient`, `new S3Client`, `new AnthropicVertex`) inside a
  // per-request/stream function without caching or `.destroy()`, busting OAuth2/H2
  // caches and leaking HTTP/2 sessions on every turn.
  // -------------------------------------------------------------------------
  if (
    /\bnew\s+(?:GoogleGenAI|BedrockRuntimeClient|AnthropicVertex|S3Client)\s*\(/.test(sourceText)
  ) {
    const scanPerReqCloudClient = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFn && node.body) {
        const fnName =
          ts.isFunctionDeclaration(node) && node.name
            ? node.name.text
            : ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)
              ? node.name.text
              : "";
        const bodyText = node.body.getText(sf);
        const m = bodyText.match(
          /\bnew\s+(GoogleGenAI|BedrockRuntimeClient|AnthropicVertex|S3Client)\s*\(/,
        );
        if (
          m &&
          !/constructor|init|singleton|pool|cache/i.test(fnName) &&
          !/\.get\s*\(|\.has\s*\(|cached\w*|\?\?=|\.destroy\s*\(/i.test(bodyText)
        ) {
          push(
            "per-request-cloud-sdk-client-instantiation",
            "high",
            node,
            `Constructing \`new ${m[1]}(...)\` per request without caching or \`.destroy()\` busts OAuth2/credential caches, loses HTTP/2 connection pooling, and leaks client sessions.`,
            `Memoize \`${m[1]}\` instances by \`(region, project, authKey)\` at module/service scope (and call \`.destroy()\` on eviction).`,
          );
          return;
        }
      }
      ts.forEachChild(node, scanPerReqCloudClient);
    };
    scanPerReqCloudClient(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 296: undo-stack-structured-clone-on-push (Unscoped W1 Pi #1:
  // packages/tui/src/undo-stack.ts:18)
  // Flags `this.stack.push(structuredClone(state))` in undo/history stacks,
  // which duplicates immutable strings/Maps up to N times (multi-GB OOM).
  // -------------------------------------------------------------------------
  if (sourceText.includes("structuredClone(") && sourceText.includes(".push(")) {
    const scanUndoClone = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "push" &&
        node.arguments.length === 1 &&
        ts.isCallExpression(node.arguments[0]) &&
        ts.isIdentifier(node.arguments[0].expression) &&
        node.arguments[0].expression.text === "structuredClone"
      ) {
        const recvText = node.expression.expression.getText(sf);
        if (/(?:stack|undo|history|snapshots)/i.test(recvText)) {
          push(
            "undo-stack-structured-clone-on-push",
            "high",
            node,
            `\`${recvText}.push(structuredClone(...))\` deep-clones all immutable strings/buffers on every history snapshot, causing multi-GB heap OOM on large pastes/documents.`,
            "Use structural sharing (shallow-clone only mutated containers/Maps while sharing immutable string values) instead of `structuredClone`.",
          );
        }
      }
      ts.forEachChild(node, scanUndoClone);
    };
    scanUndoClone(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 297: split-empty-filter-join-char-strip (Unscoped W1 Pi #1:
  // packages/tui/src/components/editor.ts:1233-1236)
  // Flags `str.split("").filter(...).join("")` character filtering, which
  // allocates an N-element string array + filtered array (~100MB spike on paste).
  // -------------------------------------------------------------------------
  if (
    sourceText.includes(".split(") &&
    sourceText.includes(".filter(") &&
    sourceText.includes(".join(")
  ) {
    const scanSplitFilterJoin = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "join" &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text === ""
      ) {
        const text = node.getText(sf);
        if (/\.split\s*\(\s*["']{2}\s*\)\s*\.filter\s*\(/.test(text)) {
          push(
            "split-empty-filter-join-char-strip",
            "high",
            node,
            '`str.split("").filter(...).join("")` allocates two N-element arrays and N single-character strings just to strip characters.',
            "Replace with a single regex `.replace(...)` (e.g. `str.replace(/[\\x00-\\x09\\x0b-\\x1f]/g, '')`) or chunked index loop.",
          );
        }
      }
      ts.forEachChild(node, scanSplitFilterJoin);
    };
    scanSplitFilterJoin(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 298: stream-data-quadratic-buffer-bytelength (Unscoped W1 BB #9:
  // plugins/mcp-gateway/src/stdio/host-runtime.ts:375)
  // Flags `.on("data", ...)` handlers that accumulate `pending + chunk` and
  // call `Buffer.byteLength(text)` on the growing accumulated string every chunk,
  // causing O(N^2) UTF-8 scanning and V8 ConsString flattening.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Buffer.byteLength(") && sourceText.includes(".on(")) {
    const scanQuadraticByteLength = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "on" &&
        node.arguments.length >= 2 &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text === "data"
      ) {
        const cbText = node.arguments[1].getText(sf);
        const m = cbText.match(
          /(?:let|const)\s+(\w+)\s*=\s*\w+\s*\+\s*\w+[\s\S]*?Buffer\.byteLength\s*\(\s*\1\s*\)/,
        );
        if (m) {
          push(
            "stream-data-quadratic-buffer-bytelength",
            "high",
            node,
            `Calling \`Buffer.byteLength(${m[1]})\` on the accumulated stream string inside \`on("data")\` flattens V8 ConsStrings and scans UTF-8 bytes from offset 0 on every chunk (O(N^2)).`,
            "Track `pendingBytes += Buffer.byteLength(chunk)` incrementally per incoming chunk instead of rescanning the accumulated buffer.",
          );
        }
      }
      ts.forEachChild(node, scanQuadraticByteLength);
    };
    scanQuadraticByteLength(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 299: mutation-observer-subtree-sync-layout-read (Unscoped W1 BB #6:
  // apps/app/src/components/ui/scroll-position-keeper.ts:335-343)
  // Flags `new MutationObserver(...)` observed with `{ subtree: true }` whose
  // callback synchronously calls `.getBoundingClientRect()`, forcing full
  // synchronous layout on every DOM/token mutation.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("MutationObserver") &&
    sourceText.includes("getBoundingClientRect(") &&
    sourceText.includes("subtree")
  ) {
    const scanMoLayoutRead = (node) => {
      const isFn =
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node);
      if (isFn && node.body) {
        const bodyText = node.body.getText(sf);
        if (
          /new\s+MutationObserver\s*\(/.test(bodyText) &&
          /getBoundingClientRect\s*\(/.test(bodyText) &&
          !/requestAnimationFrame/.test(bodyText)
        ) {
          push(
            "mutation-observer-subtree-sync-layout-read",
            "high",
            node,
            "Calling `getBoundingClientRect()` synchronously inside a `MutationObserver` callback forces a synchronous layout calculation in the microtask after every DOM mutation.",
            "Use `ResizeObserver` (reading `entry.contentRect`) or coalesce geometry reads into a single `requestAnimationFrame`.",
          );
          return;
        }
      }
      ts.forEachChild(node, scanMoLayoutRead);
    };
    scanMoLayoutRead(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 300: svg-data-uri-encodeuricomponent-on-image (Unscoped W1 Kinloom #6:
  // packages/ui/src/components/wallPrint/wallPrintExport.ts:285)
  // Flags `` `data:image/svg+xml...${encodeURIComponent(svg)}` `` which expands
  // large SVGs 2-3x into giant UTF-16 strings and triggers Chromium tab OOM.
  // -------------------------------------------------------------------------
  if (sourceText.includes("data:image/svg+xml") && sourceText.includes("encodeURIComponent(")) {
    const scanSvgDataUri = (node) => {
      if (ts.isTemplateExpression(node)) {
        const text = node.getText(sf);
        if (/data:image\/svg\+xml[^`]*\$\{\s*encodeURIComponent\s*\(/.test(text)) {
          push(
            "svg-data-uri-encodeuricomponent-on-image",
            "high",
            node,
            "Building a `data:image/svg+xml` URL with `encodeURIComponent(svg)` expands large SVGs 2–3x into giant UTF-16 strings and can crash browser tabs with OOM.",
            "Create a Blob URL via `URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))` and revoke it after `img.onload`.",
          );
        }
      }
      ts.forEachChild(node, scanSvgDataUri);
    };
    scanSvgDataUri(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 301: inverted-etag-disables-ttl-cache (Unscoped W1 Kinloom #7:
  // packages/server/src/http/ogContentResolvers.ts:292)
  // Flags `if (!hasValidator && cached.expiresAtMs ... && Date.now() < ...)`
  // where standard ETag/Last-Modified headers permanently disable the TTL fast path.
  // -------------------------------------------------------------------------
  if (sourceText.includes("hasValidator") && sourceText.includes("expiresAt")) {
    const scanInvertedEtagTtl = (node) => {
      if (ts.isIfStatement(node)) {
        const condText = node.expression.getText(sf);
        if (
          /!\s*hasValidator\b/.test(condText) &&
          /expiresAt\w*/.test(condText) &&
          /Date\.now\(\)/.test(condText)
        ) {
          push(
            "inverted-etag-disables-ttl-cache",
            "high",
            node,
            "Gating the in-memory TTL fast path on `!hasValidator` makes TTL caching dead code whenever upstream static assets return standard `ETag` or `Last-Modified` headers.",
            "Honor a short fresh-TTL window even when an `ETag` is present, and only send conditional `If-None-Match` revalidation after the TTL expires.",
          );
        }
      }
      ts.forEachChild(node, scanInvertedEtagTtl);
    };
    scanInvertedEtagTtl(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 302: unchunked-d1-batch-from-array-map (Unscoped W1 Kinloom #9:
  // packages/server/src/plugins/weeklyDigest/store.ts:925-937)
  // Flags `db.batch([...header, ...items.map(...)])` / `db.batch(items.map(...))`
  // sending an unbounded runtime array in a single D1/SQLite batch without chunking.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".batch(") && sourceText.includes(".map(")) {
    const scanUnchunkedBatch = (node, inLoop) => {
      const nextInLoop =
        inLoop || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isWhileStatement(node);
      if (
        !nextInLoop &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "batch" &&
        node.arguments.length === 1
      ) {
        const argText = node.arguments[0].getText(sf);
        const parentText =
          node.parent?.parent?.parent?.getText(sf) ?? node.parent?.parent?.getText(sf) ?? "";
        const isInlineMap = /\.map\s*\(/.test(argText);
        const isSpreadMapVar =
          ts.isIdentifier(node.arguments[0]) &&
          new RegExp(
            `const\\s+${node.arguments[0].text}\\b[\\s\\S]*?\\.\\.\\.\\w+\\.map\\s*\\(`,
          ).test(parentText);
        if (
          (isInlineMap || isSpreadMapVar) &&
          !/\.slice\s*\(|chunk|BATCH_LIMIT/i.test(parentText)
        ) {
          push(
            "unchunked-d1-batch-from-array-map",
            "high",
            node,
            "Passing an unbounded `.map(...)` statement array directly to `db.batch(...)` without chunking risks D1/SQLite batch size limits and timeouts.",
            "Chunk statements into bounded batches (e.g., 50 statements) or use a single set-based `INSERT ... SELECT ... FROM json_each(?)`.",
          );
        }
      }
      ts.forEachChild(node, (child) => scanUnchunkedBatch(child, nextInLoop));
    };
    scanUnchunkedBatch(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 303: unbounded-history-table-json-blob-scan (Unscoped W1 Kinloom #10:
  // packages/worker/src/adapters/d1/entityReadStore.ts:1176)
  // Flags `SELECT before_json, after_json FROM revisions` (or audit/history
  // tables) without `LIMIT`, risking 128 MB Worker OOM as history grows.
  // -------------------------------------------------------------------------
  if (/(?:before_json|after_json)/i.test(sourceText) && /\bFROM\s+revisions\b/i.test(sourceText)) {
    const scanUnboundedHistoryScan = (node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const sql = node.text;
        if (
          /\bSELECT\b[\s\S]*?\b(?:before_json|after_json)\b[\s\S]*?\bFROM\s+(?:revisions|audit_log|history)\b/i.test(
            sql,
          ) &&
          !/\bLIMIT\b/i.test(sql) &&
          !/\b(?:entity_id|revision_id|id)\s*=\s*\?/i.test(sql)
        ) {
          push(
            "unbounded-history-table-json-blob-scan",
            "high",
            node,
            "Unbounded `SELECT before_json, after_json FROM revisions` without `LIMIT` or ID filter loads the entire append-only revision history into memory, risking 128 MiB Worker OOM.",
            "Use an indexed projection table, `json_extract(...)` filtering, or cursor-paginated `WHERE revision_id > ? LIMIT ?` scans.",
          );
        }
      }
      ts.forEachChild(node, scanUnboundedHistoryScan);
    };
    scanUnboundedHistoryScan(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 304: compute-and-discard-strict-schema-clone (Unscoped W1 Pi #6:
  // packages/ai/src/api/constrained-sampling.ts:251-263)
  // Flags `try { makeStrictJsonSchema(...); return true; } catch` predicates
  // that deep-clone and rewrite a full JSON Schema only to discard it.
  // -------------------------------------------------------------------------
  if (sourceText.includes("makeStrictJsonSchema(") && sourceText.includes("return true")) {
    const scanComputeDiscardSchema = (node) => {
      if (ts.isTryStatement(node)) {
        const tryText = node.tryBlock.getText(sf);
        if (
          /(?:^|[\s;{])makeStrictJsonSchema\s*\(/.test(tryText) &&
          !/=\s*makeStrictJsonSchema\s*\(/.test(tryText) &&
          /\breturn\s+true\b/.test(tryText)
        ) {
          push(
            "compute-and-discard-strict-schema-clone",
            "high",
            node,
            "`try { makeStrictJsonSchema(...); return true; }` deep-clones and recursively rewrites the entire JSON Schema only to discard the result, forcing callers to recompute it on the next line.",
            "Memoize `makeStrictJsonSchema` in a `WeakMap` or return `{ ok: true, schema }` so callers reuse the transformed schema directly.",
          );
        }
      }
      ts.forEachChild(node, scanComputeDiscardSchema);
    };
    scanComputeDiscardSchema(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 305: sqlite-fts5-snippet-before-limit (Unscoped W2 Pi #1:
  // apps/roam/plugins/search/database.ts:95-141, 142x speedup)
  // Flags SQLite FTS5 `SELECT ... snippet(...) ... MATCH ... ORDER BY ... LIMIT`
  // evaluated in the same query instead of deferring `snippet()` to an outer
  // SELECT over a LIMIT-ed CTE/subquery.
  // -------------------------------------------------------------------------
  if (/\bsnippet\s*\(/i.test(sourceText) && /\bMATCH\b/i.test(sourceText)) {
    const scanFts5Snippet = (node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        const sql = node.text;
        if (
          /\bSELECT\b[\s\S]*?\bsnippet\s*\(/i.test(sql) &&
          /\bMATCH\b/i.test(sql) &&
          /\bORDER\s+BY\b[\s\S]*?\bLIMIT\b/i.test(sql) &&
          !/\bWITH\b[\s\S]*?\bLIMIT\b[\s\S]*?\)\s*SELECT\b[\s\S]*?\bsnippet\s*\(/i.test(sql) &&
          !/\bFROM\s*\(\s*SELECT\b[\s\S]*?\bLIMIT\b/i.test(sql)
        ) {
          push(
            "sqlite-fts5-snippet-before-limit",
            "high",
            node,
            "SQLite FTS5 `snippet()` is evaluated in the same SELECT as `MATCH ... ORDER BY ... LIMIT`, forcing SQLite to reconstruct and highlight every matching row before sorting and truncating.",
            "Wrap the `MATCH ... ORDER BY ... LIMIT ?` in a CTE or subquery returning only `rowid`, then join and call `snippet()` only on the top-K rows.",
          );
        }
      }
      ts.forEachChild(node, scanFts5Snippet);
    };
    scanFts5Snippet(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 306: base64-full-decode-for-small-header (Unscoped W2 Pi #4:
  // packages/tui/src/terminal-image.ts:606-700, 1,489x faster)
  // Flags `Buffer.from(base64Data, "base64")` in image header/dimension
  // readers that never slice the base64 prefix first.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Buffer.from(") && /["']base64["']/.test(sourceText)) {
    const scanBase64Header = (node) => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node)) &&
        node.body
      ) {
        const name =
          ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)
            ? (node.name?.getText(sf) ?? "")
            : ts.isVariableDeclaration(node.parent)
              ? node.parent.name.getText(sf)
              : "";
        if (/(?:dimension|header|magic|mime|size)/i.test(name)) {
          const bodyText = node.body.getText(sf);
          if (
            /\bBuffer\.from\s*\(\s*[A-Za-z_$][\w$]*\s*,\s*["']base64["']\s*\)/.test(bodyText) &&
            /\breadUInt(?:16|32)(?:BE|LE)\s*\(/.test(bodyText) &&
            !/\.slice\s*\(\s*0\s*,/.test(bodyText) &&
            !/\.subarray\s*\(\s*0\s*,/.test(bodyText)
          ) {
            push(
              "base64-full-decode-for-small-header",
              "high",
              node,
              "`Buffer.from(base64, 'base64')` decodes the entire multi-MB image payload just to read a few header bytes with `readUInt*`.",
              "Slice the first ~64–128 base64 characters (multiple of 4) before calling `Buffer.from(..., 'base64')` for fixed-offset header parsing.",
            );
          }
        }
      }
      ts.forEachChild(node, scanBase64Header);
    };
    scanBase64Header(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 307: stream-buffer-concat-in-pull-loop (Unscoped W2 BB #4:
  // packages/server-archive/src/tar-format.ts:71-100, O(N^2) byte copying)
  // Flags `buf = Buffer.concat([buf, chunk])` inside a `while`/`for` loop.
  // -------------------------------------------------------------------------
  if (sourceText.includes("Buffer.concat(")) {
    const scanStreamBufConcat = (node, inLoop) => {
      const nextInLoop =
        inLoop ||
        ts.isWhileStatement(node) ||
        ts.isDoStatement(node) ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node);
      if (
        nextInLoop &&
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isCallExpression(node.right) &&
        ts.isPropertyAccessExpression(node.right.expression) &&
        node.right.expression.expression.getText(sf) === "Buffer" &&
        node.right.expression.name.text === "concat" &&
        node.right.arguments.length >= 1 &&
        ts.isArrayLiteralExpression(node.right.arguments[0]) &&
        node.right.arguments[0].elements.length >= 2
      ) {
        const lhs = node.left.getText(sf);
        const firstElem = node.right.arguments[0].elements[0].getText(sf);
        if (lhs === firstElem) {
          push(
            "stream-buffer-concat-in-pull-loop",
            "high",
            node,
            "`" +
              lhs +
              " = Buffer.concat([" +
              lhs +
              ", chunk])` inside a loop reallocates and copies all accumulated bytes on every chunk (O(N^2) memory bandwidth).",
            "Push chunks into a `Uint8Array[]` / `Buffer[]` array (tracking total length and head offset) and call `Buffer.concat(chunks)` once when needed.",
          );
        }
      }
      ts.forEachChild(node, (c) => scanStreamBufConcat(c, nextInLoop));
    };
    scanStreamBufConcat(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 308: ttl-map-full-sweep-missing-break (Unscoped W2 BB #2:
  // apps/server/src/services/access/access-service.ts:291-298)
  // Flags `for (const [k, exp] of map) { if (exp <= now) map.delete(k); }`
  // without `else break`, causing O(N) full-Map scans on every hot request.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".delete(") && /\bfor\s*\(\s*const\s*\[/.test(sourceText)) {
    const scanTtlMapSweep = (node) => {
      if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
        const decl = node.initializer.declarations[0];
        if (decl && ts.isArrayBindingPattern(decl.name) && decl.name.elements.length === 2) {
          const valElem = decl.name.elements[1];
          const valName =
            ts.isBindingElement(valElem) && ts.isIdentifier(valElem.name) ? valElem.name.text : "";
          if (/^(?:exp|expires|expiresAt|expiresAtMs|expiry|deadline|until)$/i.test(valName)) {
            const bodyText = node.statement.getText(sf);
            if (
              bodyText.includes(".delete(") &&
              new RegExp(`\\b${valName}\\s*<=`).test(bodyText) &&
              !/\bbreak\b/.test(bodyText)
            ) {
              push(
                "ttl-map-full-sweep-missing-break",
                "high",
                node,
                "TTL Map prune loop checks every entry (`" +
                  valName +
                  " <= ...`) without an `else break`, turning O(expired) insertion-order eviction into an O(N) full-Map scan on every request.",
                "Add `else break` for fixed-TTL insertion-ordered Maps (or maintain a min-heap / bounded sweep cap + max Map size).",
              );
            }
          }
        }
      }
      ts.forEachChild(node, scanTtlMapSweep);
    };
    scanTtlMapSweep(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 309: discarded-capture-page-in-tight-poll (Unscoped W2 BB #9:
  // apps/desktop/src/desktop-browser-capture.ts:36-62, 4.8 GB GPU readback)
  // Flags `await contents.capturePage()` with discarded return value inside
  // a polling loop.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".capturePage(")) {
    const scanDiscardedCapturePage = (node, inLoop) => {
      const nextInLoop =
        inLoop || ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isForStatement(node);
      if (nextInLoop && ts.isExpressionStatement(node)) {
        const expr = ts.isAwaitExpression(node.expression)
          ? node.expression.expression
          : node.expression;
        if (
          ts.isCallExpression(expr) &&
          ts.isPropertyAccessExpression(expr.expression) &&
          expr.expression.name.text === "capturePage"
        ) {
          push(
            "discarded-capture-page-in-tight-poll",
            "high",
            node,
            "`capturePage()` is called inside a loop with its bitmap result discarded, forcing expensive GPU->CPU full-frame RGBA readbacks on every iteration.",
            "Replace polling `capturePage()` warm-up loops with event-driven frame/paint readiness (`requestAnimationFrame` or DevTools `Page.captureScreenshot`).",
          );
        }
      }
      ts.forEachChild(node, (c) => scanDiscardedCapturePage(c, nextInLoop));
    };
    scanDiscardedCapturePage(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 310: setimmediate-shift-one-per-tick (Unscoped W2 BB #8:
  // plugins/provider-pi/src/bridge/rpc-child.ts:307-327, 200M shifts)
  // Flags `setImmediate(() => { const item = queue.shift(); ... })` draining
  // one item per tick with O(N) `Array.shift()`.
  // -------------------------------------------------------------------------
  if (sourceText.includes("setImmediate(") && sourceText.includes(".shift(")) {
    const scanSetImmediateShift = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "setImmediate" &&
        node.arguments.length >= 1
      ) {
        const arg = node.arguments[0];
        if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
          const text = arg.getText(sf);
          if (/\.\s*shift\s*\(\s*\)/.test(text) && !/\bwhile\s*\(/.test(text)) {
            push(
              "setimmediate-shift-one-per-tick",
              "high",
              node,
              "`setImmediate` drains a queue using `Array.shift()` one item per tick, causing O(N^2) element shifts and starving throughput during bursts.",
              "Use a head-index cursor (`const item = queue[head++]`) or ring buffer and drain a bounded batch per tick.",
            );
          }
        }
      }
      ts.forEachChild(node, scanSetImmediateShift);
    };
    scanSetImmediateShift(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 311: unbounded-diff-words-no-length-cap (Unscoped W2 Pi #5:
  // packages/coding-agent/src/modes/interactive/components/diff.ts:36)
  // Flags `Diff.diffWords(...)` / `diffWords(...)` / `diffChars(...)` in a
  // function with no `.length` size cap, risking multi-second Myers stalls.
  // -------------------------------------------------------------------------
  if (/\b(?:diffWords|diffChars)\s*\(/.test(sourceText)) {
    const scanUnboundedDiffWords = (node) => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node)) &&
        node.body
      ) {
        const bodyText = node.body.getText(sf);
        if (
          /\b(?:diffWords|diffChars)\s*\(/.test(bodyText) &&
          !/\.length\s*(?:>|>=|<|<=)/.test(bodyText)
        ) {
          push(
            "unbounded-diff-words-no-length-cap",
            "high",
            node,
            "`diffWords()`/`diffChars()` runs without an input length cap; minified lines or large edits trigger O(D*N) Myers diff stalls (100ms–2s+).",
            "Guard intra-line `diffWords`/`diffChars` with a character length cap (e.g., `if (oldStr.length + newStr.length > 2000) return fallback`).",
          );
        }
      }
      ts.forEachChild(node, scanUnboundedDiffWords);
    };
    scanUnboundedDiffWords(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 312: serial-await-script-fetch-loop (Unscoped W2 Pi #8:
  // packages/chord/src/surfaces/client.ts:374-386, 44-plugin waterfall)
  // Flags `for (...) { ... await fetchScript/loadScript/loadPlugin(...) }`
  // fetching scripts sequentially instead of in parallel.
  // -------------------------------------------------------------------------
  if (/\b(?:fetchScript|loadScript|loadPlugin|fetchPlugin|fetchModule)\s*\(/.test(sourceText)) {
    const scanSerialScriptFetch = (node, inLoop) => {
      const nextInLoop =
        inLoop || ts.isForOfStatement(node) || ts.isForStatement(node) || ts.isWhileStatement(node);
      if (nextInLoop && ts.isAwaitExpression(node) && ts.isCallExpression(node.expression)) {
        const callee = node.expression.expression.getText(sf);
        if (/(?:^|\.)(?:fetchScript|loadScript|loadPlugin|fetchPlugin|fetchModule)$/.test(callee)) {
          push(
            "serial-await-script-fetch-loop",
            "high",
            node,
            "`await " +
              callee +
              "(...)` inside a loop serializes plugin/script network fetches into a sequential waterfall.",
            "Prefetch all script payloads in parallel with `Promise.all(entries.map(...))`, then evaluate/register them in deterministic order.",
          );
        }
      }
      ts.forEachChild(node, (c) => scanSerialScriptFetch(c, nextInLoop));
    };
    scanSerialScriptFetch(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 313: nested-unconstrained-graph-reach-bfs (Unscoped W2 Kinloom #6:
  // packages/server/src/plugins/bookPublishing/ngsqSequencer.ts:1572-1676)
  // Flags calling a graph-reachability traversal (`collectGraphReach`,
  // `findReachable`, `bfsReach`, `traverseGraph`) inside nested loops.
  // -------------------------------------------------------------------------
  if (/\b(?:collectGraphReach|findReachable|bfsReach|traverseGraph)\s*\(/.test(sourceText)) {
    const scanNestedGraphReach = (node, loopDepth) => {
      const isLoop =
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isWhileStatement(node) ||
        (ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === "forEach" ||
            node.expression.name.text === "map" ||
            node.expression.name.text === "filter"));
      const nextDepth = loopDepth + (isLoop ? 1 : 0);
      if (
        nextDepth >= 2 &&
        ts.isCallExpression(node) &&
        /(?:^|\.)(?:collectGraphReach|findReachable|bfsReach|traverseGraph)$/.test(
          node.expression.getText(sf),
        )
      ) {
        push(
          "nested-unconstrained-graph-reach-bfs",
          "high",
          node,
          "Graph reachability traversal `" +
            node.expression.getText(sf) +
            "(...)` is invoked inside nested loops (O(N^3) blowup on dense graphs).",
          "Precompute connected components or cache reachability per root node once before the outer loop.",
        );
      }
      ts.forEachChild(node, (c) => scanNestedGraphReach(c, nextDepth));
    };
    scanNestedGraphReach(sf, 0);
  }

  // -------------------------------------------------------------------------
  // Rule 314: idb-readwrite-tx-per-mint-id (Unscoped W2 Pi #10:
  // packages/durable/src/storage/indexeddb.ts:470-515)
  // Flags `mintId` / `nextId` / `allocateId` opening an IndexedDB `readwrite`
  // transaction on every single ID allocation.
  // -------------------------------------------------------------------------
  if (sourceText.includes('"readwrite"') || sourceText.includes("'readwrite'")) {
    const scanIdbMintId = (node) => {
      if (
        (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
        node.name &&
        node.body &&
        /^(?:mintId|nextId|allocateId|generateId)$/i.test(node.name.getText(sf))
      ) {
        const bodyText = node.body.getText(sf);
        if (/\.transaction\s*\([\s\S]*?["']readwrite["']/.test(bodyText)) {
          push(
            "idb-readwrite-tx-per-mint-id",
            "high",
            node,
            "`" +
              node.name.getText(sf) +
              "()` opens an IndexedDB `readwrite` transaction per single ID, incurring a full disk fsync on every allocation.",
            "Reserve a contiguous range of IDs (e.g., 1,000) in a single `readwrite` transaction and serve individual IDs synchronously from memory.",
          );
        }
      }
      ts.forEachChild(node, scanIdbMintId);
    };
    scanIdbMintId(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 315: unconditional-clone-before-handler-loop (Unscoped W3 Pi #1:
  // packages/coding-agent/src/core/extensions/runner.ts:1318-1326)
  // Flags `structuredClone(messages)` executed unconditionally before a loop
  // over dynamically fetched handlers that may be empty.
  // -------------------------------------------------------------------------
  if (sourceText.includes("structuredClone(")) {
    const scanCloneBeforeEmptyDispatch = (node) => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isArrowFunction(node)) &&
        node.body &&
        ts.isBlock(node.body)
      ) {
        const stmts = node.body.statements;
        for (let i = 0; i < stmts.length; i++) {
          const stText = stmts[i].getText(sf);
          if (
            /\bstructuredClone\s*\(\s*(?:messages|items|events|entries|state)\s*\)/.test(stText)
          ) {
            const rest = stmts
              .slice(i + 1)
              .map((s) => s.getText(sf))
              .join("\n");
            const before = stmts
              .slice(0, i)
              .map((s) => s.getText(sf))
              .join("\n");
            if (
              /\bfor\s*\([\s\S]*?\b(?:handlers|listeners|subscribers|snapshotEventHandlers|extensions)\b/.test(
                rest,
              ) &&
              !/\.length\s*===?\s*0/.test(before)
            ) {
              push(
                "unconditional-clone-before-handler-loop",
                "high",
                stmts[i],
                "`structuredClone(...)` deep-clones the entire collection unconditionally before checking if any event handlers are registered.",
                "Resolve the handler list first and return the original input immediately when `handlers.length === 0`.",
              );
              break;
            }
          }
        }
      }
      ts.forEachChild(node, scanCloneBeforeEmptyDispatch);
    };
    scanCloneBeforeEmptyDispatch(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 316: unbounded-ws-to-stream-enqueue (Unscoped W3 BB #1:
  // apps/connect/src/tunnel-do.ts:576-584, 128 MB DO OOM)
  // Flags `x.writeChain = x.writeChain.then(() => x.writer.write(...))`
  // chaining stream writes onto a Promise without backpressure / desiredSize.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".write(") && sourceText.includes(".then(")) {
    const scanUnboundedWriteChain = (node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isCallExpression(node.right) &&
        ts.isPropertyAccessExpression(node.right.expression) &&
        node.right.expression.name.text === "then"
      ) {
        const lhs = node.left.getText(sf);
        const rhsText = node.right.getText(sf);
        if (
          rhsText.startsWith(lhs + ".then(") &&
          /\.writer!?\s*\.write\s*\(/.test(rhsText) &&
          !rhsText.includes("desiredSize")
        ) {
          push(
            "unbounded-ws-to-stream-enqueue",
            "high",
            node,
            "`" +
              lhs +
              " = " +
              lhs +
              ".then(() => writer.write(...))` queues unbounded chunks in memory without backpressure, risking 128 MiB Worker/DO OOM on slow consumers.",
            "Enforce a bounded per-stream byte window / `desiredSize` check and pause upstream frame production until downstream drains.",
          );
        }
      }
      ts.forEachChild(node, scanUnboundedWriteChain);
    };
    scanUnboundedWriteChain(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 317: unbounded-zstd-decompress-length (Unscoped W3 BB #2:
  // apps/server/src/services/threads/thread-files/thread-file.ts:120-131)
  // Flags `zstdDecompress` / `brotliDecompress` / `gunzip` / `inflate` where
  // `maxOutputLength` is passed from an uncapped variable without `Math.min`.
  // -------------------------------------------------------------------------
  if (/\b(?:zstdDecompress|brotliDecompress|gunzip|inflate)(?:Sync)?\s*\(/.test(sourceText)) {
    const scanUnboundedDecompress = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(sf);
        if (/(?:^|\.)(?:zstdDecompress|brotliDecompress|gunzip|inflate)(?:Sync)?$/.test(callee)) {
          const optArg = node.arguments[1];
          if (optArg && ts.isObjectLiteralExpression(optArg)) {
            for (const prop of optArg.properties) {
              if (ts.isPropertyAssignment(prop) && prop.name.getText(sf) === "maxOutputLength") {
                const valText = prop.initializer.getText(sf);
                if (
                  !/^\d+(?:_\d+)*$/.test(valText) &&
                  !/\bMath\.min\s*\(/.test(valText) &&
                  !/^[A-Z0-9_]+$/.test(valText)
                ) {
                  push(
                    "unbounded-zstd-decompress-length",
                    "high",
                    prop,
                    "`maxOutputLength: " +
                      valText +
                      "` passes a dynamic/untrusted byte length directly into decompression without a hard `Math.min(..., MAX_BYTES)` cap (zip-bomb OOM risk).",
                    "Clamp `maxOutputLength` with `Math.min(declaredBytes, HARD_MAX_BYTES)` before decompressing untrusted payloads.",
                  );
                }
              }
            }
          }
        }
      }
      ts.forEachChild(node, scanUnboundedDecompress);
    };
    scanUnboundedDecompress(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 318: discarded-db-close-handle (Unscoped W3 BB #3:
  // apps/connect/src/worker.ts:506, apps/ai-gateway/src/worker.ts:33)
  // Flags `openConnectDb(env).db` or `const { db } = openConnectDb(env)`
  // discarding the returned `close` handle and leaking TCP/Hyperdrive sockets.
  // -------------------------------------------------------------------------
  if (/\b(?:openConnectDb|openGateDb|openDatabase|connectDb)\s*\(/.test(sourceText)) {
    const scanDiscardedDbClose = (node) => {
      // Case 1: openConnectDb(env).db
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === "db" &&
        ts.isCallExpression(node.expression) &&
        /\b(?:openConnectDb|openGateDb|openDatabase)$/.test(node.expression.expression.getText(sf))
      ) {
        push(
          "discarded-db-close-handle",
          "high",
          node,
          "`" +
            node.getText(sf) +
            "` discards the returned `close()` handle, leaking a Postgres/Hyperdrive TCP connection on every request.",
          "Capture `const opened = openConnectDb(env)` and call `await opened.close()` in a `finally` block (or `ctx.waitUntil(opened.close())`).",
        );
      }
      // Case 2: const { db } = openConnectDb(env) without `close`
      if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer &&
        ts.isCallExpression(node.initializer) &&
        /\b(?:openConnectDb|openGateDb|openDatabase)$/.test(node.initializer.expression.getText(sf))
      ) {
        const names = node.name.elements.map((e) =>
          e.propertyName ? e.propertyName.getText(sf) : e.name.getText(sf),
        );
        if (names.includes("db") && !names.includes("close") && !names.includes("dispose")) {
          push(
            "discarded-db-close-handle",
            "high",
            node,
            "Destructuring `{ db }` without `close` discards the DB connection teardown handle and leaks TCP sockets.",
            "Destructure `{ db, close }` and call `await close()` in `finally` / `ctx.waitUntil(close())`.",
          );
        }
      }
      ts.forEachChild(node, scanDiscardedDbClose);
    };
    scanDiscardedDbClose(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 319: unbounded-request-text-before-length-check (Unscoped W3 BB #5:
  // apps/telemetry/src/handler.ts:64-65, 128 MB public Worker OOM)
  // Flags `const body = await request.text()` / `.arrayBuffer()` followed by
  // `if (body.length > MAX)` / `if (body.byteLength > MAX)`.
  // -------------------------------------------------------------------------
  if (
    (sourceText.includes(".text()") || sourceText.includes(".arrayBuffer()")) &&
    /\.(?:length|byteLength)\s*>/.test(sourceText)
  ) {
    const scanUnboundedReqBody = (node) => {
      if (ts.isBlock(node)) {
        const stmts = node.statements;
        for (let i = 0; i < stmts.length - 1; i++) {
          const st = stmts[i];
          if (ts.isVariableStatement(st) && st.declarationList.declarations.length === 1) {
            const decl = st.declarationList.declarations[0];
            if (
              ts.isIdentifier(decl.name) &&
              decl.initializer &&
              ts.isAwaitExpression(decl.initializer) &&
              ts.isCallExpression(decl.initializer.expression) &&
              ts.isPropertyAccessExpression(decl.initializer.expression.expression) &&
              (decl.initializer.expression.expression.name.text === "text" ||
                decl.initializer.expression.expression.name.text === "arrayBuffer") &&
              /^(?:req|request)$/i.test(
                decl.initializer.expression.expression.expression.getText(sf),
              )
            ) {
              const varName = decl.name.text;
              const nextText = stmts[i + 1].getText(sf);
              if (new RegExp(`\\b${varName}\\.(?:length|byteLength)\\s*>`).test(nextText)) {
                push(
                  "unbounded-request-text-before-length-check",
                  "high",
                  st,
                  "`await request.text()`/`.arrayBuffer()` buffers the entire unbounded HTTP body into heap before checking `" +
                    varName +
                    ".length > ...`, allowing chunked/gzip-bomb OOM.",
                  "Read `request.body.getReader()` in chunks and abort with HTTP 413 as soon as cumulative `chunk.byteLength` exceeds the limit.",
                );
              }
            }
          }
        }
      }
      ts.forEachChild(node, scanUnboundedReqBody);
    };
    scanUnboundedReqBody(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 320: ws-broadcast-without-backpressure (Unscoped W3 BB #7:
  // apps/server/src/ws/hub.ts:1192-1200, 1456-1464)
  // Flags `for (const socket of ...) { socket.send(...); }` fan-out loops
  // where `bufferedAmount` is never checked in the enclosing function.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".send(") && !sourceText.includes("bufferedAmount")) {
    const scanWsBroadcast = (node, inForOf) => {
      const nextInForOf = inForOf || ts.isForOfStatement(node);
      if (
        nextInForOf &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "send" &&
        /^(?:socket|ws|client|peer|conn)$/i.test(node.expression.expression.getText(sf))
      ) {
        push(
          "ws-broadcast-without-backpressure",
          "high",
          node,
          "WebSocket broadcast loop calls `" +
            node.expression.getText(sf) +
            "(...)` without checking `bufferedAmount`, allowing a single slow/stalled client to queue gigabytes in server RAM and OOM.",
          "Check `socket.bufferedAmount` against a high-water mark before sending; coalesce/drop superseded updates or evict stalled sockets.",
        );
      }
      ts.forEachChild(node, (c) => scanWsBroadcast(c, nextInForOf));
    };
    scanWsBroadcast(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 321: execute-js-star-selector-in-loop (Unscoped W3 BB #10:
  // apps/desktop/src/desktop-browser-view.ts:703-717)
  // Flags `executeJavaScript(...)` containing `querySelectorAll("*")` inside
  // a loop over frames/views/tabs.
  // -------------------------------------------------------------------------
  if (sourceText.includes("executeJavaScript(") && sourceText.includes("querySelectorAll(")) {
    const scanExecJsStar = (node, inLoop) => {
      const nextInLoop =
        inLoop || ts.isForOfStatement(node) || ts.isForStatement(node) || ts.isWhileStatement(node);
      if (
        nextInLoop &&
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "executeJavaScript"
      ) {
        const argText = node.arguments[0]?.getText(sf) ?? "";
        if (/querySelectorAll\s*\(\s*["']\*["']\s*\)/.test(argText)) {
          push(
            "execute-js-star-selector-in-loop",
            "high",
            node,
            '`executeJavaScript` runs `querySelectorAll("*")` inside a loop over frames/views, waking every renderer process to walk the entire DOM.',
            "Avoid `*` DOM walks across hidden frames; gate on `isCurrentlyAudible()` / visibility transitions or track targets via targeted selectors.",
          );
        }
      }
      ts.forEachChild(node, (c) => scanExecJsStar(c, nextInLoop));
    };
    scanExecJsStar(sf, false);
  }

  // -------------------------------------------------------------------------
  // Rule 322: redundant-uint8array-copy-in-response (Unscoped W3 Kinloom #3:
  // packages/server/src/plugins/recipes/cookbookExportRoutes.ts:444)
  // Flags `new Response(new Uint8Array(x.bytes), ...)` duplicating an
  // existing Uint8Array payload right before sending an HTTP Response.
  // -------------------------------------------------------------------------
  if (sourceText.includes("new Response(") && sourceText.includes("new Uint8Array(")) {
    const scanRedundantResponseCopy = (node) => {
      if (
        ts.isNewExpression(node) &&
        node.expression.getText(sf) === "Response" &&
        node.arguments &&
        node.arguments.length >= 1 &&
        ts.isNewExpression(node.arguments[0]) &&
        node.arguments[0].expression.getText(sf) === "Uint8Array" &&
        node.arguments[0].arguments &&
        node.arguments[0].arguments.length === 1
      ) {
        const innerArg = node.arguments[0].arguments[0].getText(sf);
        if (/(?:bytes|pdf|epub|zip|body|payload|buffer|data)$/i.test(innerArg)) {
          push(
            "redundant-uint8array-copy-in-response",
            "medium",
            node,
            "`new Response(new Uint8Array(" +
              innerArg +
              "))` allocates a full duplicate copy of a potentially multi-MB binary payload just to wrap it in a Response.",
            "Pass `" +
              innerArg +
              "` directly to `new Response(...)` (or stream chunks via `ReadableStream`).",
          );
        }
      }
      ts.forEachChild(node, scanRedundantResponseCopy);
    };
    scanRedundantResponseCopy(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 323: unconditional-cache-clear-in-setter (Unscoped W3 Pi #7:
  // packages/tui/src/components/markdown.ts:448-451)
  // Flags `setText(v)` / `setContent(v)` / `setValue(v)` methods that
  // unconditionally call `clearRenderCache()` / `clearCache()` without an
  // equality early-return (`if (v === this.text) return`).
  // -------------------------------------------------------------------------
  if (/\bclear(?:Render)?Cache\s*\(/.test(sourceText)) {
    const scanUnconditionalCacheClear = (node) => {
      if (
        ts.isMethodDeclaration(node) &&
        node.name &&
        node.body &&
        /^(?:setText|setContent|setValue|setMarkdown|setSource)$/.test(node.name.getText(sf)) &&
        node.parameters.length === 1
      ) {
        const bodyText = node.body.getText(sf);
        if (
          /\bthis\.clear(?:Render)?Cache\s*\(\s*\)/.test(bodyText) &&
          !/===?\s*this\./.test(bodyText) &&
          !/this\.[A-Za-z_$][\w$]*\s*===?/.test(bodyText)
        ) {
          push(
            "unconditional-cache-clear-in-setter",
            "medium",
            node,
            "`" +
              node.name.getText(sf) +
              "()` unconditionally clears the render cache even when the incoming value is identical to the current value.",
            "Add an early return (`if (value === this.value) return;`) before invalidating cached layout/tokens.",
          );
        }
      }
      ts.forEachChild(node, scanUnconditionalCacheClear);
    };
    scanUnconditionalCacheClear(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 324: json-stringify-replacer-on-messages (Unscoped W3 Pi #5:
  // packages/ai/src/api/anthropic-messages.ts:323-355, 5 GB slow-path JSON)
  // Flags `JSON.stringify(messages, (key, value) => ...)` with a JS replacer
  // callback on conversation/history arrays, forcing V8 off the C++ fast path.
  // -------------------------------------------------------------------------
  if (sourceText.includes("JSON.stringify(")) {
    const scanStringifyReplacerMessages = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText(sf) === "JSON" &&
        node.expression.name.text === "stringify" &&
        node.arguments.length >= 2 &&
        (ts.isArrowFunction(node.arguments[1]) || ts.isFunctionExpression(node.arguments[1]))
      ) {
        const targetText = node.arguments[0].getText(sf);
        if (/(?:messages|history|conversation|transcript|events|entries)$/i.test(targetText)) {
          push(
            "json-stringify-replacer-on-messages",
            "high",
            node,
            "`JSON.stringify(" +
              targetText +
              ", replacerFn)` forces V8 off its C++ fast-path serializer and invokes a JS callback for every key/element in the growing history.",
            "Hash or normalize each message once incrementally (caching per-message hashes in a `WeakMap`) instead of re-stringifying the entire array with a replacer on every turn.",
          );
        }
      }
      ts.forEachChild(node, scanStringifyReplacerMessages);
    };
    scanStringifyReplacerMessages(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 325: sqlite-wal-missing-synchronous-normal (Unscoped W4 BB #1:
  // apps/server/src/services/plugins/plugin-api.ts:861-868)
  // Flags SQLite initialization calling `.pragma("journal_mode = WAL")`
  // without `.pragma("synchronous = NORMAL")` (leaving blocking FULL fsync).
  // -------------------------------------------------------------------------
  if (/journal_mode\s*=\s*WAL/i.test(sourceText) && sourceText.includes(".pragma(")) {
    const scanWalSyncFull = (node) => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node)) &&
        node.body
      ) {
        const bodyText = node.body.getText(sf);
        if (
          /\.pragma\s*\(\s*["']journal_mode\s*=\s*WAL["']\s*\)/i.test(bodyText) &&
          !/synchronous\s*=\s*(?:NORMAL|OFF|0|1)\b/i.test(bodyText)
        ) {
          push(
            "sqlite-wal-missing-synchronous-normal",
            "high",
            node,
            "SQLite DB enables `journal_mode = WAL` without setting `synchronous = NORMAL`, leaving default `synchronous = FULL` which blocks the event loop on `fsync()`/`F_FULLFSYNC` on every commit.",
            'Add `db.pragma("synchronous = NORMAL")` alongside `journal_mode = WAL` (crash-safe in WAL mode and eliminates per-commit fsync stalls).',
          );
        }
      }
      ts.forEachChild(node, scanWalSyncFull);
    };
    scanWalSyncFull(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 326: unbounded-readfile-before-slice (Unscoped W4 BB #2:
  // plugins/bb-harness/host.ts:154-169, full-file readFile OOM before slice)
  // Flags `const x = await readFile(p, ...)` followed by `x.slice(offset, ...)`
  // with no `stat(p)` check preceding `readFile`.
  // -------------------------------------------------------------------------
  if (sourceText.includes("readFile(") && sourceText.includes(".slice(")) {
    const scanReadFileBeforeSlice = (node) => {
      if (ts.isBlock(node)) {
        const stmts = node.statements;
        for (let i = 0; i < stmts.length - 1; i++) {
          const st = stmts[i];
          if (ts.isVariableStatement(st) && st.declarationList.declarations.length === 1) {
            const decl = st.declarationList.declarations[0];
            if (
              ts.isIdentifier(decl.name) &&
              decl.initializer &&
              ts.isAwaitExpression(decl.initializer) &&
              ts.isCallExpression(decl.initializer.expression) &&
              /(?:^|\.)readFile$/.test(decl.initializer.expression.expression.getText(sf))
            ) {
              const varName = decl.name.text;
              const beforeText = stmts
                .slice(0, i)
                .map((s) => s.getText(sf))
                .join("\n");
              const afterText = stmts
                .slice(i + 1, i + 4)
                .map((s) => s.getText(sf))
                .join("\n");
              if (
                !/\bstat\s*\(/.test(beforeText) &&
                new RegExp(`\\b${varName}\\.slice\\s*\\(`).test(afterText)
              ) {
                push(
                  "unbounded-readfile-before-slice",
                  "high",
                  st,
                  "`await readFile(...)` reads the entire file into RAM before `.slice(...)` without a prior `stat()` size guard, risking OOM / `ERR_STRING_TOO_LONG` on large files.",
                  "Call `stat(path)` first and read only the bounded byte window via `fileHandle.read(...)` instead of loading the entire file.",
                );
              }
            }
          }
        }
      }
      ts.forEachChild(node, scanReadFileBeforeSlice);
    };
    scanReadFileBeforeSlice(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 327: readable-stream-on-data-without-backpressure (Unscoped W4 BB #3:
  // plugins/mcp-gateway/src/oauth/guard.ts:169-194)
  // Flags `new ReadableStream({ start(controller) { ... .on("data", ... controller.enqueue(...)) } })`
  // with no `pull(` and no `desiredSize` pause/resume backpressure.
  // -------------------------------------------------------------------------
  if (sourceText.includes("new ReadableStream(") && sourceText.includes(".enqueue(")) {
    const scanStreamNoBackpressure = (node) => {
      if (
        ts.isNewExpression(node) &&
        node.expression.getText(sf) === "ReadableStream" &&
        node.arguments &&
        node.arguments.length >= 1
      ) {
        const argText = node.arguments[0].getText(sf);
        if (
          /\.on\s*\(\s*["']data["']/.test(argText) &&
          argText.includes(".enqueue(") &&
          !/\bpull\s*\(/.test(argText) &&
          !argText.includes("desiredSize")
        ) {
          push(
            "readable-stream-on-data-without-backpressure",
            "high",
            node,
            "`new ReadableStream` pushes Node `.on('data')` chunks via `controller.enqueue()` without `desiredSize` pause/resume or `pull()`, buffering unbounded memory on slow consumers.",
            "Use `Readable.toWeb(incoming)` or pause the source stream when `(controller.desiredSize ?? 0) <= 0` and resume inside `pull()`.",
          );
        }
      }
      ts.forEachChild(node, scanStreamNoBackpressure);
    };
    scanStreamNoBackpressure(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 328: buffered-subprocess-stdout-to-stdin (Unscoped W4 BB #5:
  // plugins/git/host/commit-cache.ts:194-205, 512-768 MiB RAM spike)
  // Flags `const x = await run(...)` followed by `await run(..., { input: x.stdout })`
  // buffering a huge subprocess stdout into RAM only to feed another subprocess.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".stdout") && sourceText.includes("input:")) {
    const scanBufferedSubprocessPipe = (node) => {
      if (ts.isBlock(node)) {
        const stmts = node.statements;
        for (let i = 0; i < stmts.length - 1; i++) {
          const st = stmts[i];
          if (ts.isVariableStatement(st) && st.declarationList.declarations.length === 1) {
            const decl = st.declarationList.declarations[0];
            if (
              ts.isIdentifier(decl.name) &&
              decl.initializer &&
              ts.isAwaitExpression(decl.initializer) &&
              ts.isCallExpression(decl.initializer.expression) &&
              /(?:^|\.)(?:run|runGit|execFile|exec|spawnAsync)$/.test(
                decl.initializer.expression.expression.getText(sf),
              )
            ) {
              const varName = decl.name.text;
              const restText = stmts
                .slice(i + 1, i + 4)
                .map((s) => s.getText(sf))
                .join("\n");
              if (new RegExp(`\\binput\\s*:\\s*${varName}\\.stdout\\b`).test(restText)) {
                push(
                  "buffered-subprocess-stdout-to-stdin",
                  "high",
                  st,
                  "Full subprocess output `" +
                    varName +
                    ".stdout` is buffered into JS heap and re-encoded into `{ input: " +
                    varName +
                    ".stdout }` of a second subprocess (3x RAM amplification).",
                  "Stream directly between child processes via `child1.stdout.pipe(child2.stdin)` with a byte-counting passthrough cap.",
                );
              }
            }
          }
        }
      }
      ts.forEachChild(node, scanBufferedSubprocessPipe);
    };
    scanBufferedSubprocessPipe(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 329: readdir-without-filetypes-then-stat (Unscoped W4 BB #7:
  // apps/host-daemon/src/command-handlers/find-git-repos.ts:68-92)
  // Flags `fs.readdir(dir)` (without `{ withFileTypes: true }`) inside a
  // directory-listing function that calls `isDirectory` / `stat` on every entry.
  // -------------------------------------------------------------------------
  if (sourceText.includes("readdir(") && !sourceText.includes("withFileTypes")) {
    const scanReaddirThenStat = (node) => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isArrowFunction(node)) &&
        node.body
      ) {
        const bodyText = node.body.getText(sf);
        if (
          /\breaddir\s*\(\s*[^,)]+\s*\)/.test(bodyText) &&
          /\b(?:isDirectory|fs\.stat|stat\s*\()/.test(bodyText)
        ) {
          push(
            "readdir-without-filetypes-then-stat",
            "medium",
            node,
            "`readdir(dir)` omits `{ withFileTypes: true }` and then runs `stat()` / `isDirectory` on every entry (including regular files).",
            "Pass `{ withFileTypes: true }` to `readdir` and check `dirent.isDirectory()` directly, only calling `stat()` for symlinks.",
          );
        }
      }
      ts.forEachChild(node, scanReaddirThenStat);
    };
    scanReaddirThenStat(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 330: double-serialize-equality-wrapper (Unscoped W4 Pi #1:
  // packages/ai/src/utils/transcript.ts:132-133, 14x JSON round-trips/tool)
  // Flags `JSON.stringify(fn(a)) === JSON.stringify(fn(b))` (or `!==`)
  // serializing wrapper outputs on both sides for equality.
  // -------------------------------------------------------------------------
  if (sourceText.includes("JSON.stringify(")) {
    const scanDoubleSerializeEq = (node) => {
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) &&
        ts.isCallExpression(node.left) &&
        ts.isCallExpression(node.right) &&
        node.left.expression.getText(sf) === "JSON.stringify" &&
        node.right.expression.getText(sf) === "JSON.stringify" &&
        node.left.arguments.length >= 1 &&
        node.right.arguments.length >= 1 &&
        ts.isCallExpression(node.left.arguments[0]) &&
        ts.isCallExpression(node.right.arguments[0])
      ) {
        push(
          "double-serialize-equality-wrapper",
          "high",
          node,
          "`JSON.stringify(fn(a)) === JSON.stringify(fn(b))` runs a normalizing wrapper + full JSON serialization on both inputs on every comparison.",
          "Cache the canonical serialized string per object in a `WeakMap` or compare structurally without repeated `JSON.stringify`/`JSON.parse` round-trips.",
        );
      }
      ts.forEachChild(node, scanDoubleSerializeEq);
    };
    scanDoubleSerializeEq(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 331: json-stringify-in-shift-eviction-loop (Unscoped W4 Pi #8:
  // apps/roam/plugins/canvas/undo.ts:52-63, O(N^2) JSON.stringify + shift)
  // Flags `while (...) { ... arr.shift(); }` where the loop condition calls
  // `JSON.stringify(...)` or `bytesOf(...)` (re-measuring entire array/step).
  // -------------------------------------------------------------------------
  if (
    sourceText.includes(".shift(") &&
    (sourceText.includes("JSON.stringify(") || sourceText.includes("bytesOf("))
  ) {
    const scanStringifyEvictionLoop = (node) => {
      if (ts.isWhileStatement(node)) {
        const condText = node.expression.getText(sf);
        const bodyText = node.statement.getText(sf);
        if (
          /\b(?:JSON\.stringify|bytesOf)\s*\(/.test(condText) &&
          /\.\s*(?:shift|pop)\s*\(\s*\)/.test(bodyText)
        ) {
          push(
            "json-stringify-in-shift-eviction-loop",
            "high",
            node,
            "`while (... JSON.stringify/bytesOf(arr) ...) arr.shift()` re-serializes the entire array on every single eviction step (O(N^2) serialization + shifts).",
            "Cache each entry's byte size once on push, track running total bytes, compute `dropCount` in O(N), and `arr.slice(dropCount)` once.",
          );
        }
      }
      ts.forEachChild(node, scanStringifyEvictionLoop);
    };
    scanStringifyEvictionLoop(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 332: progressive-prefix-slice-in-while-loop (Unscoped W4 Pi #7:
  // packages/tui/src/stdin-buffer.ts:206-235, O(M^2) slice(0, seqEnd))
  // Flags `while (end <= str.length) { ... str.slice(0, end) ... end++; }`
  // prefix-probing a string one character at a time.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".slice(0,")) {
    const scanPrefixSliceLoop = (node) => {
      if (ts.isWhileStatement(node)) {
        const bodyText = node.statement.getText(sf);
        const m = bodyText.match(/\.slice\s*\(\s*0\s*,\s*([A-Za-z_$][\w$]*)\s*\)/);
        if (
          m &&
          new RegExp(`\\b${m[1]}\\s*(?:\\+\\+|\\+=\\s*1)`).test(bodyText) &&
          node.expression.getText(sf).includes(m[1])
        ) {
          push(
            "progressive-prefix-slice-in-while-loop",
            "high",
            node,
            "Progressive prefix slicing `str.slice(0, " +
              m[1] +
              ")` with `" +
              m[1] +
              "++` inside a `while` loop causes O(M^2) allocations and rescans on long sequences.",
            "Locate the terminator directly in O(M) using `indexOf` or a single character-code scan without slicing every prefix.",
          );
        }
      }
      ts.forEachChild(node, scanPrefixSliceLoop);
    };
    scanPrefixSliceLoop(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 333: full-wrap-render-then-small-slice (Unscoped W4 Pi #2:
  // packages/coding-agent/src/modes/interactive/components/visual-truncate.ts:36-46)
  // Flags `new Text(...).render(width)` immediately followed by `.slice(0, k)`
  // or `.slice(-k)` discarding 99%+ of wrapped visual lines.
  // -------------------------------------------------------------------------
  if (
    sourceText.includes("new Text(") &&
    sourceText.includes(".render(") &&
    sourceText.includes(".slice(")
  ) {
    const scanFullWrapSlice = (node) => {
      if (ts.isBlock(node)) {
        const text = node.getText(sf);
        if (
          /\bnew\s+Text\s*\(/.test(text) &&
          /\.render\s*\(/.test(text) &&
          /\.slice\s*\(\s*(?:0\s*,|-)/.test(text)
        ) {
          for (const st of node.statements) {
            if (st.getText(sf).includes(".render(")) {
              push(
                "full-wrap-render-then-small-slice",
                "high",
                st,
                "`new Text(...).render(width)` wraps the entire multi-KB buffer before `.slice(...)` keeps only a handful of preview lines.",
                "Bound the input lines/characters before wrapping (or stop wrapping once `maxVisualLines` are produced).",
              );
              break;
            }
          }
        }
      }
      ts.forEachChild(node, scanFullWrapSlice);
    };
    scanFullWrapSlice(sf);
  }

  // -------------------------------------------------------------------------
  // Rule 334: full-binary-decode-for-pdf-regex (Unscoped W4 Kinloom #8:
  // packages/server/src/plugins/bookPublishing/pdfEngine.ts:1360-1413)
  // Flags `TextDecoder.decode(bytes)` on a full PDF buffer followed by
  // `%PDF-` / `/Type\s*\/Page/` regexes across the entire decoded binary.
  // -------------------------------------------------------------------------
  if (sourceText.includes(".decode(") && sourceText.includes("%PDF-")) {
    const scanFullPdfDecode = (node) => {
      if (
        (ts.isFunctionDeclaration(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isArrowFunction(node)) &&
        node.body
      ) {
        const bodyText = node.body.getText(sf);
        if (
          /\.decode\s*\(\s*[A-Za-z_$][\w$]*\s*\)/.test(bodyText) &&
          bodyText.includes("%PDF-") &&
          /\.match\s*\(\s*\/\\\/(?:Type|Subtype)/.test(bodyText)
        ) {
          push(
            "full-binary-decode-for-pdf-regex",
            "high",
            node,
            "`TextDecoder.decode(bytes)` decodes the entire binary PDF (including compressed JPEG/Flate streams) into a giant UTF-16 string for global regex scans.",
            "Check `%PDF-`/`%%EOF` on `bytes.subarray(0, 16)`/`bytes.subarray(-64)` and scan PDF dictionaries in bounded 64 KiB windows skipping `stream..endstream`.",
          );
        }
      }
      ts.forEachChild(node, scanFullPdfDecode);
    };
    scanFullPdfDecode(sf);
  }

  return findings;
}

const COMPOSITOR_ONLY_CSS_PROPS = new Set(["transform", "opacity"]);
const CSS_ANIM_KEYWORDS = new Set([
  "none",
  "normal",
  "reverse",
  "alternate",
  "alternate-reverse",
  "forwards",
  "backwards",
  "both",
  "running",
  "paused",
  "infinite",
  "linear",
  "ease",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "step-start",
  "step-end",
  "initial",
  "inherit",
  "unset",
  "revert",
]);

function normalizeCssProp(prop) {
  return prop
    .trim()
    .toLowerCase()
    .replace(/^-(?:webkit|moz|ms|o)-/, "");
}

function extractKeyframesProperties(strippedCss, out = new Map()) {
  const kfRe = /@(?:-[a-z]+-)?keyframes\s+["']?([A-Za-z0-9_-]+)["']?\s*\{/gi;
  let m;
  while ((m = kfRe.exec(strippedCss)) !== null) {
    const name = m[1];
    let depth = 1;
    let idx = kfRe.lastIndex;
    while (idx < strippedCss.length && depth > 0) {
      const ch = strippedCss.charCodeAt(idx);
      if (ch === 123) depth++; // {
      else if (ch === 125) depth--; // }
      idx++;
    }
    const body = strippedCss.slice(kfRe.lastIndex, Math.max(kfRe.lastIndex, idx - 1));
    let props = out.get(name);
    if (!props) {
      props = new Set();
      out.set(name, props);
    }
    // Extract declaration property names inside each keyframe stop block `{ ... }`
    const stopBlockRe = /\{([^{}]*)\}/g;
    let sm;
    while ((sm = stopBlockRe.exec(body)) !== null) {
      const decls = sm[1];
      const propRe = /(?:^|[;\s])(-?[a-z][a-z0-9-]*)\s*:/gi;
      let pm;
      while ((pm = propRe.exec(decls)) !== null) {
        const normalized = normalizeCssProp(pm[1]);
        if (normalized && !normalized.startsWith("--")) {
          props.add(normalized);
        }
      }
    }
  }
  return out;
}

function findAnimationNames(line, context) {
  const names = [];
  const animNameMatch = context.match(/\banimation-name\s*:\s*([^;}\n]+)/i);
  if (animNameMatch) {
    for (const part of animNameMatch[1].split(",")) {
      const tok = part.trim().replace(/^["']|["']$/g, "");
      if (tok && !CSS_ANIM_KEYWORDS.has(tok.toLowerCase())) names.push(tok);
    }
  }
  const shorthandMatch = line.match(/\banimation\s*:\s*([^;}\n]+)/i);
  if (shorthandMatch) {
    const cleaned = shorthandMatch[1].replace(/\([^)]*\)/g, " ");
    for (const seg of cleaned.split(",")) {
      for (const rawTok of seg.trim().split(/\s+/)) {
        const tok = rawTok.replace(/^["']|["']$/g, "");
        if (!tok) continue;
        if (/^\d+(?:\.\d+)?(?:m?s)?$/i.test(tok)) continue;
        if (CSS_ANIM_KEYWORDS.has(tok.toLowerCase())) continue;
        if (/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(tok)) names.push(tok);
      }
    }
  }
  return names;
}

/**
 * Rule 8: infinite-vsync-css-animation (BB #10555)
 * Flags infinite smooth CSS animations (`linear`/`ease`) on spinner/shimmer/pulse/loading
 * rules without `steps(...)` quantization, skipping animations whose `@keyframes` only
 * animate compositor-promoted properties (`transform`, `opacity`).
 */
function analyzeCssFile(sourceText, relPath, repoKeyframesProps = null) {
  const findings = [];
  // Strip block comments while preserving line numbers so comments don't trigger CSS rules.
  const stripped = sourceText.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  const localKeyframesProps = extractKeyframesProperties(stripped);
  const lines = stripped.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Rule 166: css-negated-has-descendant-selector (VS Code #355129, chat.css)
    // Flags `:not(:has(.descendant-class))` followed by a descendant combinator (` .child`),
    // which forces Chromium/Blink style invalidation across the container subtree on DOM mutations.
    if (/:not\(\s*:has\(\s*[^)]*\.[A-Za-z_-]/.test(line)) {
      const m = line.match(/:not\(\s*:has\(([^)]+)\)\s*\)\s+[.#A-Za-z_>~+]/);
      if (m && !/:(?:focus|focus-visible|disabled|checked|hover|active|empty)\b/.test(m[1])) {
        findings.push({
          rule: "css-negated-has-descendant-selector",
          severity: "medium",
          score: 55,
          file: relPath,
          line: i + 1,
          message:
            "Negated `:not(:has(.class))` ancestor selector with descendant combinator forces style invalidation across the container subtree on every DOM mutation.",
          fix: "Toggle an explicit state class on the container when the descendant mounts/unmounts instead of matching `:not(:has(...))` dynamically.",
        });
      }
    }

    if (!/\banimation(?:-iteration-count)?\s*:/.test(line)) continue;
    if (!/\binfinite\b/i.test(line)) continue;
    if (/\bsteps\s*\(/i.test(line)) continue;
    if (!/\b(?:linear|ease|ease-in|ease-out|ease-in-out|cubic-bezier)\b/i.test(line)) continue;
    // Check nearby selector context (up to 6 lines above) for spinner/shimmer/pulse/loading indicators
    const context = lines.slice(Math.max(0, i - 6), i + 1).join(" ");
    if (/(?:spin|shimmer|pulse|skeleton|loading|throb|marquee|shine|activity)/i.test(context)) {
      // Inspect @keyframes block(s): skip animations that only animate compositor-only
      // properties (`transform`, `opacity`), which incur 0 main-thread style recalculations.
      const animNames = findAnimationNames(line, context);
      const matchedProps = [];
      for (const animName of animNames) {
        const props = localKeyframesProps.get(animName) ?? repoKeyframesProps?.get(animName);
        if (props && props.size > 0) {
          matchedProps.push(props);
        }
      }
      if (
        matchedProps.length > 0 &&
        matchedProps.every((props) => [...props].every((p) => COMPOSITOR_ONLY_CSS_PROPS.has(p)))
      ) {
        continue;
      }

      findings.push({
        rule: "infinite-vsync-css-animation",
        severity: "medium",
        score: 50,
        file: relPath,
        line: i + 1,
        message:
          "Infinite smooth CSS indicator animation runs at every display vsync (60–120fps) and animates non-compositor properties (layout/paint).",
        fix: "Animate compositor-only `transform`/`opacity`, or quantize with `steps(8, end)` and pause offscreen/hidden indicators via IntersectionObserver / document.visibilityState.",
      });
    }
  }
  return findings;
}

/**
 * Analyze a repository or directory using all 8 commit-mined static performance scanners.
 */
export function analyzeCommitMinedPatterns({ rootDir, include = null, includeTests = false } = {}) {
  const absRoot = path.resolve(rootDir);
  const { codeFiles, cssFiles } = walkFiles(absRoot, { include, includeTests });
  const findings = [];

  for (const { file, relPath } of codeFiles) {
    let text;
    try {
      const stat = fs.statSync(file);
      if (stat.size > 512 * 1024) continue;
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (text.length > 8192) {
      let newlines = 0;
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10) newlines++;
      }
      if (text.length / (newlines + 1) > 400) continue;
    }
    findings.push(...analyzeCodeFile(text, file, relPath));
  }

  const cssLoaded = [];
  const repoKeyframesProps = new Map();
  for (const { file, relPath } of cssFiles) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    cssLoaded.push({ relPath, text });
    const stripped = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
    extractKeyframesProperties(stripped, repoKeyframesProps);
  }
  for (const { relPath, text } of cssLoaded) {
    findings.push(...analyzeCssFile(text, relPath, repoKeyframesProps));
  }

  // Rule 181: cli-unbundled-tsc-bin (microsoft/azure-devops-mcp package.json)
  // Flags CLI packages with 5+ runtime dependencies whose `bin` points to compiled
  // output (`dist/`, `build/`, `lib/`, `out/`) built only with raw `tsc` (no bundler),
  // forcing Node to stat/resolve hundreds of files across node_modules on every launch.
  const pkgJsonPath = path.join(absRoot, "package.json");
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const rawPkg = fs.readFileSync(pkgJsonPath, "utf8");
      const pkg = JSON.parse(rawPkg);
      const bins =
        typeof pkg.bin === "string"
          ? [pkg.bin]
          : pkg.bin && typeof pkg.bin === "object"
            ? Object.values(pkg.bin).filter((v) => typeof v === "string")
            : [];
      const hasCompiledBin = bins.some((b) =>
        /^(?:\.\/)?(?:dist|build|lib|out)\/.*\.[cm]?js$/i.test(b),
      );
      const buildScript = typeof pkg.scripts?.build === "string" ? pkg.scripts.build : "";
      const usesRawTsc =
        /\btsc\b/.test(buildScript) &&
        !/\b(?:esbuild|tsup|rolldown|rollup|vite|webpack|parcel|bun\s+build|pkgroll|unbuild|tsdown|ncc|swc)\b/i.test(
          buildScript,
        );
      const depCount =
        pkg.dependencies && typeof pkg.dependencies === "object"
          ? Object.keys(pkg.dependencies).length
          : 0;
      if (hasCompiledBin && usesRawTsc && depCount >= 5) {
        const lines = rawPkg.split("\n");
        const buildLineIdx = lines.findIndex((l) => /"build"\s*:/.test(l));
        findings.push({
          rule: "cli-unbundled-tsc-bin",
          severity: "medium",
          score: 55,
          file: "package.json",
          line: buildLineIdx >= 0 ? buildLineIdx + 1 : 1,
          message: `CLI \`bin\` ships unbundled \`tsc\` output with ${depCount} runtime dependencies, forcing Node to stat and parse hundreds of \`node_modules\` files on every cold start.`,
          fix: "Bundle the CLI entrypoint with `esbuild`, `tsup`, or `rolldown` into a single file to cut cold-start module resolution overhead by 2–3x.",
        });
      }
    } catch {
      // ignore malformed package.json
    }
  }

  const byRule = {};
  for (const f of findings) {
    byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
  }

  return {
    rootDir: absRoot,
    filesScanned: codeFiles.length + cssFiles.length,
    findings,
    summary: {
      total: findings.length,
      byRule,
    },
  };
}
