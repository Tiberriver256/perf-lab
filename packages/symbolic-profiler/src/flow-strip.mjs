/**
 * Lightweight, zero-dependency Flow-to-TypeScript syntax preprocessor.
 *
 * Allows SWC's TypeScript parser (and TypeScript AST consumers) to parse and
 * transpile `@flow` JavaScript files (e.g. React core, Scheduler, React Native)
 * without requiring external Babel/Hermes Flow dependencies.
 *
 * Preserves exact line counts by replacing erased spans with spaces + newlines.
 */

const FLOW_HEADER_RE = /@(?:no)?flow\b/i;
const FLOW_STMT_RE =
  /(?:^|\n)\s*(?:import\s+typeof?\b|export\s+(?:opaque\s+)?type\b|opaque\s+type\b|declare\s+(?:class|function|var|let|const|type|opaque|interface|module|export)\b)/;

/**
 * Detect whether a `.js`/`.jsx`/`.mjs`/`.cjs` file uses Flow type annotations.
 */
export function isFlowSource(code, filename = "") {
  if (!code || typeof code !== "string") return false;
  if (/\.[cm]?tsx?$/i.test(filename)) return false;
  const head = code.slice(0, 3000);
  if (FLOW_HEADER_RE.test(head)) return true;
  return FLOW_STMT_RE.test(code);
}

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

const REGEX_PREV_PUNCT = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "?",
  "!",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
  "=>",
  "&&",
  "||",
  "??",
  "==",
  "!=",
  "===",
  "!==",
  "<=",
  ">=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "??=",
  "&&=",
  "||=",
  "{|",
]);

const NON_METHOD_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "with",
  "catch",
  "return",
  "throw",
  "typeof",
  "void",
  "delete",
  "new",
  "await",
  "yield",
  "case",
  "in",
  "of",
  "instanceof",
  "else",
  "do",
]);

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 128;
}

function isIdentPart(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36 ||
    c >= 128
  );
}

/**
 * Tokenize JS/Flow source into non-whitespace/non-comment tokens with exact offsets.
 */
function tokenize(code) {
  const tokens = [];
  const n = code.length;
  let i = 0;

  while (i < n) {
    const ch = code[i];

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const start = i;
      const quote = ch;
      i++;
      while (i < n && code[i] !== quote) {
        if (code[i] === "\\") i++;
        i++;
      }
      i++;
      tokens.push({ type: "string", value: code.slice(start, i), start, end: i });
      continue;
    }

    if (ch === "`") {
      const start = i;
      i++;
      let exprDepth = 0;
      while (i < n) {
        if (code[i] === "\\") {
          i += 2;
          continue;
        }
        if (exprDepth === 0 && code[i] === "`") {
          i++;
          break;
        }
        if (code[i] === "$" && code[i + 1] === "{") {
          exprDepth++;
          i += 2;
          continue;
        }
        if (exprDepth > 0 && code[i] === "{") {
          exprDepth++;
          i++;
          continue;
        }
        if (exprDepth > 0 && code[i] === "}") {
          exprDepth--;
          i++;
          continue;
        }
        i++;
      }
      tokens.push({ type: "template", value: code.slice(start, i), start, end: i });
      continue;
    }

    if (ch === "/") {
      const prev = tokens[tokens.length - 1];
      const canBeRegex =
        !prev ||
        (prev.type === "ident" && REGEX_PREV_KEYWORDS.has(prev.value)) ||
        (prev.type === "punct" && REGEX_PREV_PUNCT.has(prev.value));
      if (canBeRegex) {
        const start = i;
        i++;
        let inClass = false;
        while (i < n) {
          if (code[i] === "\\") {
            i += 2;
            continue;
          }
          if (code[i] === "[") inClass = true;
          else if (code[i] === "]") inClass = false;
          else if (!inClass && code[i] === "/") {
            i++;
            while (i < n && /[a-z]/i.test(code[i])) i++;
            break;
          } else if (code[i] === "\n") {
            i = start + 1;
            break;
          }
          i++;
        }
        if (i > start + 1) {
          tokens.push({ type: "regex", value: code.slice(start, i), start, end: i });
          continue;
        }
        tokens.push({ type: "punct", value: "/", start, end: start + 1 });
        continue;
      }
    }

    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isIdentPart(code[i])) i++;
      tokens.push({ type: "ident", value: code.slice(start, i), start, end: i });
      continue;
    }

    if (ch >= "0" && ch <= "9") {
      const start = i;
      i++;
      while (i < n && /[0-9a-zA-Z_.]/.test(code[i])) i++;
      tokens.push({ type: "number", value: code.slice(start, i), start, end: i });
      continue;
    }

    const three = code.slice(i, i + 3);
    if (
      three === "..." ||
      three === "===" ||
      three === "!==" ||
      three === "??=" ||
      three === "&&=" ||
      three === "||="
    ) {
      tokens.push({ type: "punct", value: three, start: i, end: i + 3 });
      i += 3;
      continue;
    }
    const two = code.slice(i, i + 2);
    if (
      two === "{|" ||
      two === "|}" ||
      two === "=>" ||
      two === "?." ||
      two === "??" ||
      two === "&&" ||
      two === "||" ||
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "+=" ||
      two === "-=" ||
      two === "*=" ||
      two === "/=" ||
      two === "%=" ||
      two === "++" ||
      two === "--" ||
      two === "::"
    ) {
      tokens.push({ type: "punct", value: two, start: i, end: i + 2 });
      i += 2;
      continue;
    }

    tokens.push({ type: "punct", value: ch, start: i, end: i + 1 });
    i++;
  }

  return tokens;
}

function preserveNewlines(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    out += text[i] === "\n" ? "\n" : " ";
  }
  return out;
}

function hasNewlineBetween(code, start, end) {
  const nl = code.indexOf("\n", start);
  return nl !== -1 && nl < end;
}

function skipBalanced(tokens, idx, openVal, closeVal) {
  let depth = 0;
  for (let j = idx; j < tokens.length; j++) {
    const v = tokens[j].value;
    if (v === openVal || (openVal === "{" && v === "{|")) depth++;
    else if (v === closeVal || (closeVal === "}" && v === "|}")) {
      depth--;
      if (depth === 0) return j;
    }
  }
  return tokens.length - 1;
}

/**
 * Skip a Flow type expression starting at `startIdx` until a delimiter in `stopSet`
 * is encountered at depth 0. Returns the index of the LAST token belonging to the type
 * (i.e. one before the delimiter), or `startIdx - 1` if empty.
 */
function skipTypeExpression(tokens, startIdx, stopSet) {
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  for (let j = startIdx; j < tokens.length; j++) {
    const v = tokens[j].value;
    if (brace === 0 && paren === 0 && bracket === 0 && angle === 0 && stopSet.has(v)) {
      // Careful: `=>` inside a function type (e.g. `x: T => U` or `x: (a: T) => U`)
      // is part of the type UNLESS `=>` is in stopSet AND we already finished the return type.
      // For return types `): Ret => body`, `{` or `=>` stops only when not preceded by a type paren/param.
      return j - 1;
    }
    if (v === "{" || v === "{|") brace++;
    else if (v === "}" || v === "|}") {
      if (brace === 0) return j - 1;
      brace--;
    } else if (v === "(") paren++;
    else if (v === ")") {
      if (paren === 0) return j - 1;
      paren--;
    } else if (v === "[") bracket++;
    else if (v === "]") {
      if (bracket === 0) return j - 1;
      bracket--;
    } else if (v === "<") angle++;
    else if (v === ">") {
      if (angle > 0) angle--;
    }
  }
  return tokens.length - 1;
}

/**
 * Skip a Flow type declaration / statement ending at `;` (at depth 0) or ASI.
 */
function skipTypeStatementEnd(code, tokens, startIdx) {
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  for (let j = startIdx; j < tokens.length; j++) {
    const t = tokens[j];
    const v = t.value;
    if (v === "{" || v === "{|") brace++;
    else if (v === "}" || v === "|}") {
      brace--;
      if (brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
        const next = tokens[j + 1];
        if (!next) return j;
        if (next.value === ";") return j + 1;
        if (
          hasNewlineBetween(code, t.end, next.start) &&
          next.value !== "|" &&
          next.value !== "&" &&
          next.value !== "=>" &&
          next.value !== "from"
        ) {
          return j;
        }
      }
    } else if (v === "(") paren++;
    else if (v === ")") paren = Math.max(0, paren - 1);
    else if (v === "[") bracket++;
    else if (v === "]") bracket = Math.max(0, bracket - 1);
    else if (v === "<") angle++;
    else if (v === ">") angle = Math.max(0, angle - 1);
    else if (v === ";" && brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
      return j;
    }
  }
  return tokens.length - 1;
}

const PARAM_TYPE_STOPS = new Set([",", ")", "="]);
const VAR_TYPE_STOPS = new Set(["=", ";", ",", "in", "of"]);
/**
 * Skip a function return type expression starting after `):` up to the function body `{`.
 * Correctly skips object return types like `): {current: T} {` or `): {|a: number|} | null {`.
 */
function skipReturnTypeExpression(tokens, startIdx) {
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  for (let j = startIdx; j < tokens.length; j++) {
    const v = tokens[j].value;
    if (brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
      if (v === ";") return j - 1;
      if (v === "{" || v === "{|") {
        // Distinguish object return type `): {a: T} {` from function body `{`
        const closeBrace = skipBalanced(tokens, j, "{", "}");
        const afterClose = tokens[closeBrace + 1]?.value;
        if (
          v === "{|" ||
          afterClose === "{" ||
          afterClose === "|" ||
          afterClose === "&" ||
          afterClose === "=>"
        ) {
          j = closeBrace;
          continue;
        }
        return j - 1;
      }
    }
    if (v === "{" || v === "{|") brace++;
    else if (v === "}" || v === "|}") {
      if (brace === 0) return j - 1;
      brace--;
    } else if (v === "(") paren++;
    else if (v === ")") {
      if (paren === 0) return j - 1;
      paren--;
    } else if (v === "[") bracket++;
    else if (v === "]") {
      if (bracket === 0) return j - 1;
      bracket--;
    } else if (v === "<") angle++;
    else if (v === ">") {
      if (angle > 0) angle--;
    }
  }
  return tokens.length - 1;
}

/**
 * Strip Flow parameter type annotations inside a balanced `(` ... `)` parameter list.
 */
function stripParamListAnnotations(tokens, openParenIdx, closeParenIdx, eraseRange) {
  let j = openParenIdx + 1;
  while (j < closeParenIdx) {
    const tk = tokens[j];
    if (tk.value === ",") {
      j++;
      continue;
    }
    // Optional rest `...`
    if (tk.value === "...") j++;
    if (j >= closeParenIdx) break;

    const paramTok = tokens[j];
    // Destructured param `{ ... }` or `[ ... ]`
    if (paramTok.value === "{" || paramTok.value === "[") {
      j = skipBalanced(tokens, j, paramTok.value, paramTok.value === "{" ? "}" : "]") + 1;
    } else if (paramTok.type === "ident") {
      j++;
    } else {
      // Not a simple parameter list; bail out safely
      return;
    }

    // Optional `?` before `:`
    let optStart = null;
    if (j < closeParenIdx && tokens[j].value === "?" && tokens[j + 1]?.value === ":") {
      optStart = tokens[j].start;
      j++;
    }

    // `: Type`
    if (j < closeParenIdx && tokens[j].value === ":") {
      const colonStart = optStart ?? tokens[j].start;
      const typeEndIdx = skipTypeExpression(tokens, j + 1, PARAM_TYPE_STOPS);
      if (typeEndIdx >= j) {
        eraseRange(colonStart, tokens[typeEndIdx].end);
      }
      j = typeEndIdx + 1;
    }

    // Default value `= expr` (skip to next `,` or `)` at depth 0)
    if (j < closeParenIdx && tokens[j].value === "=") {
      j++;
      let dBrace = 0;
      let dParen = 0;
      let dBracket = 0;
      while (j < closeParenIdx) {
        const v = tokens[j].value;
        if (dBrace === 0 && dParen === 0 && dBracket === 0 && v === ",") break;
        if (v === "{" || v === "{|") dBrace++;
        else if (v === "}" || v === "|}") dBrace--;
        else if (v === "(") dParen++;
        else if (v === ")") dParen--;
        else if (v === "[") dBracket++;
        else if (v === "]") dBracket--;
        j++;
      }
    }
  }
}

/**
 * Preprocess Flow syntax into TypeScript-compatible syntax that SWC's TypeScript
 * parser can cleanly erase into ES2022 JavaScript.
 */
export function stripFlowToTypeScript(code, filename = "") {
  if (!isFlowSource(code, filename)) return code;

  const tokens = tokenize(code);
  if (tokens.length === 0) return code;

  const edits = [];
  const addEdit = (start, end, text) => {
    edits.push({ start, end, text });
  };
  const eraseRange = (start, end) => {
    if (end <= start) return;
    edits.push({ start, end, text: preserveNewlines(code.slice(start, end)) });
  };

  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    const prev = tokens[i - 1];

    const atTopLevel = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;

    // 1. Top-level Flow-only declarations to erase completely
    if (atTopLevel) {
      // `import type ...` / `import typeof ...`
      if (
        t.type === "ident" &&
        t.value === "import" &&
        next &&
        next.type === "ident" &&
        (next.value === "type" || next.value === "typeof") &&
        tokens[i + 2] &&
        tokens[i + 2].value !== "from" &&
        tokens[i + 2].value !== ","
      ) {
        let j = i + 2;
        while (j < tokens.length) {
          if (tokens[j].value === ";") break;
          if (
            tokens[j].type === "ident" &&
            tokens[j].value === "from" &&
            tokens[j + 1]?.type === "string"
          ) {
            j = j + 1;
            if (tokens[j + 1]?.value === ";") j++;
            break;
          }
          j++;
        }
        eraseRange(t.start, tokens[Math.min(j, tokens.length - 1)].end);
        i = j;
        continue;
      }

      // `export type ...` / `export opaque type ...` / `export interface ...`
      if (
        t.type === "ident" &&
        t.value === "export" &&
        next &&
        next.type === "ident" &&
        (next.value === "type" ||
          next.value === "interface" ||
          (next.value === "opaque" && tokens[i + 2]?.value === "type"))
      ) {
        const endIdx =
          next.value === "interface"
            ? (() => {
                let k = i + 2;
                while (k < tokens.length && tokens[k].value !== "{" && tokens[k].value !== "{|")
                  k++;
                return skipBalanced(tokens, k, "{", "}");
              })()
            : skipTypeStatementEnd(code, tokens, i + 2);
        eraseRange(t.start, tokens[endIdx].end);
        i = endIdx;
        continue;
      }

      // `opaque type Name = ...` / `type Name = ...`
      if (
        t.type === "ident" &&
        ((t.value === "opaque" && next?.value === "type") ||
          (t.value === "type" &&
            next?.type === "ident" &&
            (tokens[i + 2]?.value === "=" ||
              tokens[i + 2]?.value === "<" ||
              tokens[i + 2]?.value === ":")))
      ) {
        const endIdx = skipTypeStatementEnd(code, tokens, i + 1);
        eraseRange(t.start, tokens[endIdx].end);
        i = endIdx;
        continue;
      }

      // `interface Name { ... }`
      if (t.type === "ident" && t.value === "interface" && next?.type === "ident") {
        let k = i + 2;
        while (k < tokens.length && tokens[k].value !== "{" && tokens[k].value !== "{|") k++;
        if (k < tokens.length) {
          const endIdx = skipBalanced(tokens, k, "{", "}");
          eraseRange(t.start, tokens[endIdx].end);
          i = endIdx;
          continue;
        }
      }

      // `declare ...`
      if (
        t.type === "ident" &&
        t.value === "declare" &&
        next?.type === "ident" &&
        /^(?:class|function|var|let|const|type|opaque|interface|module|export)$/.test(next.value)
      ) {
        let endIdx;
        if (next.value === "class" || next.value === "interface" || next.value === "module") {
          let k = i + 2;
          while (k < tokens.length && tokens[k].value !== "{" && tokens[k].value !== "{|") k++;
          endIdx =
            k < tokens.length
              ? skipBalanced(tokens, k, "{", "}")
              : skipTypeStatementEnd(code, tokens, i + 2);
        } else {
          endIdx = skipTypeStatementEnd(code, tokens, i + 2);
        }
        eraseRange(t.start, tokens[endIdx].end);
        i = endIdx;
        continue;
      }
    }

    // 2. Variable declaration type annotations: `let|const|var ident: Type [= ...]`
    if (
      t.type === "ident" &&
      (t.value === "let" || t.value === "const" || t.value === "var") &&
      next?.type === "ident" &&
      tokens[i + 2]?.value === ":"
    ) {
      const colonIdx = i + 2;
      const typeEndIdx = skipTypeExpression(tokens, colonIdx + 1, VAR_TYPE_STOPS);
      if (typeEndIdx >= colonIdx) {
        eraseRange(tokens[colonIdx].start, tokens[typeEndIdx].end);
      }
      i = typeEndIdx;
      continue;
    }

    // 3. Function / method declarations: `function [name][<T>](params): Ret {`
    //    or object/class methods: `name[<T>](params): Ret {`
    if (
      t.type === "ident" &&
      (t.value === "function" ||
        (!NON_METHOD_KEYWORDS.has(t.value) &&
          prev &&
          (prev.value === "{" ||
            prev.value === "}" ||
            prev.value === ";" ||
            prev.value === "," ||
            prev.value === "async" ||
            prev.value === "static" ||
            prev.value === "get" ||
            prev.value === "set")))
    ) {
      let k = i + 1;
      if (t.value === "function") {
        if (tokens[k]?.value === "*") k++;
        if (tokens[k]?.type === "ident") k++;
      }
      // Optional generic parameter list `<...>`
      let genericStartIdx = -1;
      let genericEndIdx = -1;
      if (tokens[k]?.value === "<") {
        const closeAng = skipBalanced(tokens, k, "<", ">");
        if (tokens[closeAng + 1]?.value === "(") {
          genericStartIdx = k;
          genericEndIdx = closeAng;
          k = closeAng + 1;
        }
      }
      if (tokens[k]?.value === "(") {
        const openParen = k;
        const closeParen = skipBalanced(tokens, openParen, "(", ")");
        // Check if followed by `{` or `: ReturnType {`
        let retColonIdx = -1;
        let retEndIdx = -1;
        let isFuncLike = false;
        if (tokens[closeParen + 1]?.value === "{") {
          isFuncLike = true;
        } else if (tokens[closeParen + 1]?.value === ":") {
          const candidateEnd = skipReturnTypeExpression(tokens, closeParen + 2);
          if (tokens[candidateEnd + 1]?.value === "{") {
            isFuncLike = true;
            retColonIdx = closeParen + 1;
            retEndIdx = candidateEnd;
          }
        }
        if (isFuncLike) {
          if (genericStartIdx !== -1) {
            eraseRange(tokens[genericStartIdx].start, tokens[genericEndIdx].end);
          }
          stripParamListAnnotations(tokens, openParen, closeParen, eraseRange);
          if (retColonIdx !== -1) {
            eraseRange(tokens[retColonIdx].start, tokens[retEndIdx].end);
          }
          i = retEndIdx !== -1 ? retEndIdx : closeParen;
          continue;
        }
      }
    }

    // 4. Class generic parameter list: `class Foo<T: Base>`
    if (
      t.type === "ident" &&
      t.value === "class" &&
      next?.type === "ident" &&
      tokens[i + 2]?.value === "<"
    ) {
      const closeAng = skipBalanced(tokens, i + 2, "<", ">");
      const after = tokens[closeAng + 1];
      if (
        after &&
        (after.value === "{" || after.value === "extends" || after.value === "implements")
      ) {
        eraseRange(tokens[i + 2].start, tokens[closeAng].end);
        i = closeAng;
        continue;
      }
    }

    // 4.5. Arrow function parameter & return type annotations: `(a: T, b: U) =>` or `(a: T): Ret =>`
    if (t.value === "(") {
      const closeParen = skipBalanced(tokens, i, "(", ")");
      if (closeParen > i) {
        const afterParen = tokens[closeParen + 1];
        if (afterParen?.value === "=>") {
          stripParamListAnnotations(tokens, i, closeParen, eraseRange);
        } else if (afterParen?.value === ":") {
          // Check if followed by `=>` (return type of arrow function)
          let b = 0;
          let p = 0;
          let br = 0;
          let ang = 0;
          let arrowIdx = -1;
          for (let m = closeParen + 2; m < tokens.length; m++) {
            const mv = tokens[m].value;
            if (b === 0 && p === 0 && br === 0 && ang === 0) {
              if (mv === "=>") {
                arrowIdx = m;
                break;
              }
              if (mv === ";" || mv === "{" || mv === ")" || mv === "," || mv === "=") break;
            }
            if (mv === "{" || mv === "{|") b++;
            else if (mv === "}" || mv === "|}") b--;
            else if (mv === "(") p++;
            else if (mv === ")") p--;
            else if (mv === "[") br++;
            else if (mv === "]") br--;
            else if (mv === "<") ang++;
            else if (mv === ">") ang = Math.max(0, ang - 1);
          }
          if (arrowIdx !== -1) {
            stripParamListAnnotations(tokens, i, closeParen, eraseRange);
            eraseRange(afterParen.start, tokens[arrowIdx - 1].end);
          }
        }
      }
    }

    // 5. Exact object braces `{|` / `|}` -> `{ ` / ` }`
    if (t.value === "{|") {
      addEdit(t.start, t.end, "{ ");
      braceDepth++;
      continue;
    }
    if (t.value === "|}") {
      addEdit(t.start, t.end, " }");
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }

    // 6. Inexact object type `...` followed by `}` or `|}` or `,`
    if (
      t.value === "..." &&
      next &&
      (next.value === "}" || next.value === "|}" || next.value === ",")
    ) {
      eraseRange(t.start, t.end);
      continue;
    }

    // 7. Flow maybe-type prefix `?Type` in remaining type positions
    if (
      t.value === "?" &&
      prev &&
      (prev.value === ":" ||
        prev.value === "=>" ||
        prev.value === "<" ||
        prev.value === "|" ||
        prev.value === "&" ||
        (prev.value === "(" &&
          tokens[i - 2] &&
          (tokens[i - 2].value === ":" ||
            tokens[i - 2].value === "=>" ||
            tokens[i - 2].value === "|" ||
            tokens[i - 2].value === "&" ||
            tokens[i - 2].value === "<" ||
            tokens[i - 2].value === ",")))
    ) {
      eraseRange(t.start, t.end);
      continue;
    }

    if (t.value === "{") braceDepth++;
    else if (t.value === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (t.value === "(") parenDepth++;
    else if (t.value === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (t.value === "[") bracketDepth++;
    else if (t.value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
  }

  if (edits.length === 0) return code;

  edits.sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  for (const e of edits) {
    if (e.start < cursor) continue;
    out += code.slice(cursor, e.start) + e.text;
    cursor = e.end;
  }
  out += code.slice(cursor);
  return out;
}
