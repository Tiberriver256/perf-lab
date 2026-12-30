import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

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
]);

const CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i;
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
        if (CODE_EXT_RE.test(ent.name) && !ent.name.endsWith(".d.ts")) {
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

function analyzeCodeFile(sourceText, filePath, relPath) {
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.ES2022,
    true,
    scriptKindForFile(filePath),
  );
  const findings = [];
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
      let hasChunkNewlineGuard = false;

      for (const stmt of stmts) {
        const text = stmt.getText(sf);
        if (
          ts.isExpressionStatement(stmt) &&
          ts.isBinaryExpression(stmt.expression) &&
          stmt.expression.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken
        ) {
          const lhs = stmt.expression.left.getText(sf);
          const rhs = stmt.expression.right.getText(sf);
          if (/(?:buf|buffer|pending|partial|remainder|lineBuf|chunkBuf|acc)/i.test(lhs)) {
            appendedBuf = lhs;
            appendedChunk = rhs;
            appendStmt = stmt;
          }
        }
        if (appendedChunk && text.includes(".includes(") && text.includes("\\n")) {
          hasChunkNewlineGuard = true;
        }
      }
      if (appendedBuf && !hasChunkNewlineGuard) {
        const blockText = node.getText(sf);
        const escapedBuf = appendedBuf.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const singleArgIndexOf = new RegExp(
          `${escapedBuf}\\.indexOf\\(\\s*["'\`]\\\\n(?:\\\\n)?["'\`]\\s*\\)`,
        );
        const fullSplit = new RegExp(`${escapedBuf}\\.split\\(\\s*["'\`]\\\\r?\\\\n["'\`]`);
        if (singleArgIndexOf.test(blockText) || fullSplit.test(blockText)) {
          push(
            "stream-buffer-rescan",
            "high",
            appendStmt,
            `Streaming buffer \`${appendedBuf} += ${appendedChunk}\` rescans from index 0 on every chunk (O(N^2) on large partial lines/SSE events).`,
            `Guard with \`if (!${appendedChunk}.includes("\\n")) return;\` or pass a tracked \`searchFrom\` offset to \`${appendedBuf}.indexOf(..., searchFrom)\`.`,
          );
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
          const isSortLocaleCompare = meth === "localeCompare" && ctx.inSort;
          const hasOptionsArg = node.arguments.length >= 2;
          if (isSortLocaleCompare || hasOptionsArg) {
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
    // Flags `arr.push(...expr)` inside loops where `expr` is not a small literal array.
    // -----------------------------------------------------------------------
    if (
      ctx.inLoop &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      (node.expression.name.text === "push" || node.expression.name.text === "unshift")
    ) {
      for (const arg of node.arguments) {
        if (ts.isSpreadElement(arg) && !ts.isArrayLiteralExpression(arg.expression)) {
          push(
            "spread-push-in-loop",
            "high",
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
          abortAdds.push(node);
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
        push(
          "ttl-map-full-scan",
          "medium",
          node,
          "TTL cache pruning loop scans every entry in the Map without an early `else break` once fresh entries are reached.",
          "For monotonic TTL caches (insertion-ordered Map), add an `else break;` (or track `unorderedUntil` when variable TTLs occur).",
        );
      }
    }

    // Recurse with updated loop / sort context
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
          i === 0 ? { ...ctx, inLoop: true, inSort: ctx.inSort || sortFlag } : ctx,
        );
      }
      return;
    }
    ts.forEachChild(node, (c) => visit(c, ctx));
  }

  visit(sf, { inLoop: false, inSort: false });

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

  return findings;
}

/**
 * Rule 8: infinite-vsync-css-animation (BB #10555)
 * Flags infinite smooth CSS animations (`linear`/`ease`) on spinner/shimmer/pulse/loading
 * rules without `steps(...)` quantization.
 */
function analyzeCssFile(sourceText, relPath) {
  const findings = [];
  const lines = sourceText.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!/\banimation(?:-iteration-count)?\s*:/.test(line)) continue;
    if (!/\binfinite\b/i.test(line)) continue;
    if (/\bsteps\s*\(/i.test(line)) continue;
    if (!/\b(?:linear|ease|ease-in|ease-out|ease-in-out|cubic-bezier)\b/i.test(line)) continue;
    // Check nearby selector context (up to 6 lines above) for spinner/shimmer/pulse/loading indicators
    const context = lines.slice(Math.max(0, i - 6), i + 1).join(" ");
    if (/(?:spin|shimmer|pulse|skeleton|loading|throb|marquee|shine|activity)/i.test(context)) {
      findings.push({
        rule: "infinite-vsync-css-animation",
        severity: "medium",
        score: 50,
        file: relPath,
        line: i + 1,
        message:
          "Infinite smooth CSS indicator animation runs at every display vsync (60–120fps) instead of stepped frames.",
        fix: "Quantize indicator motion with `steps(8, end)` (or similar) and pause offscreen/hidden indicators via IntersectionObserver / document.visibilityState.",
      });
    }
  }
  return findings;
}

/**
 * Analyze a repository or directory using all 8 commit-mined static performance scanners.
 */
export function analyzeCommitMinedPatterns({
  rootDir,
  include = null,
  includeTests = false,
} = {}) {
  const absRoot = path.resolve(rootDir);
  const { codeFiles, cssFiles } = walkFiles(absRoot, { include, includeTests });
  const findings = [];

  for (const { file, relPath } of codeFiles) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    findings.push(...analyzeCodeFile(text, file, relPath));
  }

  for (const { file, relPath } of cssFiles) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    findings.push(...analyzeCssFile(text, relPath));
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
