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
          if (/(?:buf|buffer|pending|partial|remainder|lineBuf|chunkBuf|acc)/i.test(lhs)) {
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
        const fullSplit = new RegExp(`${escapedBuf}\\.split\\(\\s*["'\`]\\\\r?\\\\n["'\`]`);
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
        (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0])) &&
        (node.arguments[0].text === "pointermove" || node.arguments[0].text === "mousemove")
      ) {
        moveCallback = node.arguments[1];
      } else if (/(?:^|\.)followDrag$/.test(exprText) && node.arguments.length >= 2) {
        moveCallback = node.arguments[1];
      }
      if (moveCallback && (ts.isArrowFunction(moveCallback) || ts.isFunctionExpression(moveCallback))) {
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
      const isDbRecv = /(?:^|\.)(?:db|tx|step|sqlite|conn|connection|prisma|store|stmt|executor|knex)$/i.test(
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
        const lastAssignMatch = bodyText.match(/\bif\s*\([\s\S]*?\)\s*\{?[\s\S]*?\b(last[A-Z]\w*)\s*=\s*([^;\n]+)/);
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
          i === 0 ? { ...ctx, inLoop: true, inSort: ctx.inSort || sortFlag, inCallback: true } : ctx,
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
        (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) &&
        node.name &&
        ts.isIdentifier(node.name)
          ? node.name.text
          : null;
      const isComponent = Boolean(
        isTsx && fnName && /^[A-Z]/.test(fnName) && node.body && /<[A-Za-z]/.test(node.body.getText(sf)),
      );
      const isHook = Boolean(fnName && /^use[A-Z]/.test(fnName));
      const nextCtx = {
        ...ctx,
        inFunction: true,
        inReactComponent: isComponent ? true : ctx.inReactComponent,
        inReactHook: isHook ? true : ctx.inReactHook,
        inCallback: isComponent || isHook ? false : ctx.inReactComponent || ctx.inReactHook ? true : ctx.inCallback,
      };
      ts.forEachChild(node, (c) => visit(c, nextCtx));
      return;
    }
    ts.forEachChild(node, (c) => visit(c, ctx));
  }

  visit(sf, {
    inLoop: false,
    inSort: false,
    inFunction: false,
    inReactComponent: false,
    inReactHook: false,
    inUseMemo: false,
    inCallback: false,
  });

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
