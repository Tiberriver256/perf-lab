import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(__dirname, "worker.mjs");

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
  "__tests__",
  "__mocks__",
  "__fixtures__",
  "__e2e__",
  "__benchmarks__",
  "bench",
  "benchmarks",
  "evals",
  "vendor",
]);

const SOURCE_EXT_RE = /\.(js|mjs|cjs|jsx|ts|tsx|mts|cts)$/i;
const TS_OR_JSX_EXT_RE = /\.(ts|tsx|mts|cts|jsx)$/i;
const SKIP_FILE_RE =
  /\.(?:test|spec|e2e|e2e-spec|e2e-test|bench|d)(?:\.[^./]+)*\.[cm]?[jt]sx?$|\.d\.ts$/i;

const IGNORED_RUNTIME_CALLS = new Set([
  "StackGuard",
  "StackGuardWithGap",
  "BytecodeBudgetInterrupt",
  "BytecodeBudgetInterruptWithStackCheck",
  "BytecodeBudgetInterrupt_Ignition",
  "BytecodeBudgetInterruptWithStackCheck_Ignition",
  "DeclareGlobals",
  "ResolvePossiblyDirectEval",
]);

const HEAVY_ALLOC_MNEMONICS = new Set([
  "CreateObjectLiteral",
  "CreateEmptyObjectLiteral",
  "CreateArrayLiteral",
  "CreateEmptyArrayLiteral",
  "CreateClosure",
  "CreateClosureWide",
  "CreateClosureExtraWide",
]);

const SEVERITY_RANK = { high: 3, medium: 2, low: 1 };

function collectFiles(dir, ignoreDirs, maxFiles, out = []) {
  if (!fs.existsSync(dir) || out.length >= maxFiles) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (out.length >= maxFiles) break;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, maxFiles, out);
    } else if (entry.isFile()) {
      if (!SOURCE_EXT_RE.test(entry.name)) continue;
      if (SKIP_FILE_RE.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out;
}

/**
 * Decode Base64 VLQ source map mappings into an array indexed by 0-based generated line,
 * holding the first 1-based original source line for that generated line.
 */
function buildLineMapFromSourceMap(rawSourceMapJson) {
  if (!rawSourceMapJson) return null;
  let sm;
  try {
    sm = typeof rawSourceMapJson === "string" ? JSON.parse(rawSourceMapJson) : rawSourceMapJson;
  } catch {
    return null;
  }
  if (!sm || typeof sm.mappings !== "string") return null;

  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const CHAR_TO_VAL = new Int8Array(128).fill(-1);
  for (let i = 0; i < B64.length; i++) CHAR_TO_VAL[B64.charCodeAt(i)] = i;

  const mappings = sm.mappings;
  const lineMap = [];
  let genLine = 0;
  let srcLine = 0;
  let i = 0;
  const len = mappings.length;

  function readVlq() {
    let result = 0;
    let shift = 0;
    let continuation = true;
    while (continuation && i < len) {
      const code = mappings.charCodeAt(i++);
      const digit = code < 128 ? CHAR_TO_VAL[code] : -1;
      if (digit < 0) return 0;
      continuation = (digit & 32) !== 0;
      result += (digit & 31) << shift;
      shift += 5;
    }
    const isNeg = (result & 1) === 1;
    const val = result >> 1;
    return isNeg ? -val : val;
  }

  while (i < len) {
    const ch = mappings[i];
    if (ch === ";") {
      genLine++;
      i++;
      continue;
    }
    if (ch === ",") {
      i++;
      continue;
    }
    // Field 0: generated column (ignored for line mapping)
    readVlq();
    if (i < len && mappings[i] !== "," && mappings[i] !== ";") {
      // Field 1: source index
      readVlq();
      // Field 2: original line delta (0-based)
      srcLine += readVlq();
      // Field 3: original column delta
      if (i < len && mappings[i] !== "," && mappings[i] !== ";") readVlq();
      // Field 4: name index delta
      if (i < len && mappings[i] !== "," && mappings[i] !== ";") readVlq();
      if (lineMap[genLine] === undefined) {
        lineMap[genLine] = srcLine + 1;
      }
    }
  }
  return lineMap;
}

function buildLineStarts(code) {
  const starts = [0];
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function charOffsetToLine0(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi);
}

/**
 * Preserve exact line count by replacing a matched span with its newlines only.
 */
function blankPreservingNewlines(match) {
  return match.replace(/[^\n]/g, " ");
}

/**
 * Strip ESM import/export syntax and module-only constructs so `new vm.Script`
 * can compile the file without executing it, while preserving 1:1 line numbers.
 */
function stripModuleSyntax(jsCode) {
  let out = jsCode;

  // Replace shebang on line 1 with a comment of equal length
  if (out.startsWith("#!")) {
    const nl = out.indexOf("\n");
    if (nl === -1) return "//" + out.slice(2);
    out = "//" + out.slice(2, nl) + out.slice(nl);
  }

  // Strip `import ... from '...'` (single or multi-line) and bare `import '...'`
  out = out.replace(
    /^[ \t]*import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'][^"'\n]+["'][ \t]*;?/gm,
    blankPreservingNewlines,
  );

  // Strip `export * from '...'` and `export { ... } from '...'` and `export { ... };`
  out = out.replace(
    /^[ \t]*export\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[\s\S]*?\})\s*(?:from\s+["'][^"'\n]+["'])?[ \t]*;?/gm,
    blankPreservingNewlines,
  );

  // `export default async function` / `export default function` / `export default class`
  out = out.replace(
    /^([ \t]*)export\s+default\s+(?=(?:async\s+)?function\b|class\b)/gm,
    (m, indent) => indent + " ".repeat(m.length - indent.length),
  );

  // `export default <expr>` -> `void (<expr>` (or `const __default_export__ = `)
  out = out.replace(
    /^([ \t]*)export\s+default\s+/gm,
    (m, indent) => `${indent}var __default_export__ = `,
  );

  // `export const|let|var|function|async function|class` -> remove `export `
  out = out.replace(
    /^([ \t]*)export\s+(?=(?:async\s+)?function\b|class\b|const\b|let\b|var\b)/gm,
    (m, indent) => indent + " ".repeat(m.length - indent.length),
  );

  // Replace `import.meta` (invalid in Script mode) with `globalThis` (no line change)
  out = out.replace(/\bimport\.meta\b/g, "globalThis");

  return out;
}

/**
 * Prepare a JS/MJS/CJS/TS/TSX file in memory for `vm.Script` compilation.
 */
export function prepareSourceForV8(source, fileName) {
  let jsCode = source;
  let lineMap = null;

  if (TS_OR_JSX_EXT_RE.test(fileName)) {
    const transpiled = ts.transpileModule(source, {
      fileName,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        jsx: ts.JsxEmit.React,
        allowJs: true,
        sourceMap: true,
      },
    });
    jsCode = transpiled.outputText;
    // Strip inline sourceMappingURL comment if emitted
    jsCode = jsCode.replace(/\/\/# sourceMappingURL=.*$/m, "");
    lineMap = buildLineMapFromSourceMap(transpiled.sourceMapText);
  }

  const scriptCode = stripModuleSyntax(jsCode);
  const lineStarts = buildLineStarts(scriptCode);

  return {
    code: scriptCode,
    lineStarts,
    lineMap,
  };
}

function resolveLine(sourceEntry, charOffset) {
  if (charOffset == null || charOffset < 0 || !sourceEntry) return null;
  let lineStarts;
  let lineMap = null;
  let codeLen = null;

  if (typeof sourceEntry === "string") {
    codeLen = sourceEntry.length;
    lineStarts = buildLineStarts(sourceEntry);
  } else if (sourceEntry && typeof sourceEntry === "object") {
    if (typeof sourceEntry.code === "string") codeLen = sourceEntry.code.length;
    lineStarts =
      sourceEntry.lineStarts ?? (sourceEntry.code ? buildLineStarts(sourceEntry.code) : null);
    lineMap = sourceEntry.lineMap ?? null;
  }
  if (!lineStarts) return null;
  if (codeLen != null && charOffset > codeLen) return null;

  const line0 = charOffsetToLine0(lineStarts, charOffset);
  if (lineMap) {
    if (lineMap[line0] !== undefined) return lineMap[line0];
    // Search backwards briefly if this generated line had no direct mapping
    for (let k = line0 - 1; k >= Math.max(0, line0 - 5); k--) {
      if (lineMap[k] !== undefined) return lineMap[k];
    }
  }
  return line0 + 1;
}

function findNearestCharOffset(instructions, idx) {
  if (instructions[idx].charOffset != null) return instructions[idx].charOffset;
  for (let i = idx - 1; i >= Math.max(0, idx - 12); i--) {
    if (instructions[i].charOffset != null) return instructions[i].charOffset;
  }
  for (let i = idx + 1; i < Math.min(instructions.length, idx + 6); i++) {
    if (instructions[i].charOffset != null) return instructions[i].charOffset;
  }
  return null;
}

function extractJumpLoopHeader(inst) {
  // Format: JumpLoop [78], [0], FBV[13] (0x13e1d13a7f9c @ 4)
  const atMatch = inst.operands.match(/@\s*(\d+)\)/);
  if (atMatch) return Number(atMatch[1]);
  // Fallback: JumpLoop [N], ... -> header = byteOffset - N
  const relMatch = inst.operands.match(/\[(\d+)\]/);
  if (relMatch) return Math.max(0, inst.byteOffset - Number(relMatch[1]));
  return null;
}

function extractRuntimeName(operands) {
  const m = operands.match(/\[([A-Za-z0-9_]+)\]/);
  return m ? m[1] : null;
}

function isIgnoredRuntimeCall(name) {
  if (!name) return true;
  if (IGNORED_RUNTIME_CALLS.has(name)) return true;
  if (name.startsWith("Throw")) return true;
  return false;
}

function analyzeFunction(fnBlock, sourceEntry, findings, dedupKeys) {
  const { file, fn, instructions } = fnBlock;
  if (instructions.length === 0) return;

  // 1. Collect all real V8 bytecode loops from JumpLoop back-edges
  const loops = [];
  for (let i = 0; i < instructions.length; i++) {
    const inst = instructions[i];
    if (inst.mnemonic === "JumpLoop") {
      const headerOffset = extractJumpLoopHeader(inst);
      if (headerOffset != null && headerOffset <= inst.byteOffset) {
        loops.push({
          start: headerOffset,
          end: inst.byteOffset,
          size: inst.byteOffset - headerOffset,
          jumpIdx: i,
        });
      }
    }
  }

  function emit(rule, severity, instIdx, detail, extra = {}) {
    const charOffset = findNearestCharOffset(instructions, instIdx);
    const line = resolveLine(sourceEntry, charOffset);
    if (sourceEntry && charOffset != null && line === null) return;
    const key = `${rule}|${file}|${fn}|${line ?? instructions[instIdx].byteOffset}`;
    if (dedupKeys.has(key)) return;
    dedupKeys.add(key);
    findings.push({
      rule,
      severity,
      file,
      fn,
      line,
      byteOffset: instructions[instIdx].byteOffset,
      detail,
      ...extra,
    });
  }

  // 2. Function-wide rule: bytecode-loop-eval-or-with
  for (let i = 0; i < instructions.length; i++) {
    const inst = instructions[i];
    if (inst.mnemonic === "CreateWithContext") {
      emit(
        "bytecode-loop-eval-or-with",
        "high",
        i,
        "CreateWithContext deoptimizes scope chain lookups and blocks TurboFan optimizations",
        { mnemonic: inst.mnemonic },
      );
    } else if (
      inst.mnemonic === "CallRuntime" &&
      extractRuntimeName(inst.operands) === "ResolvePossiblyDirectEval"
    ) {
      // Skip the TypeScript CJS dynamic-import escape hatch: `eval(\`import(...)\`)` / `eval('import(...)')`
      const code = typeof sourceEntry === "string" ? sourceEntry : sourceEntry?.code;
      const charOff = findNearestCharOffset(instructions, i);
      const isDynamicImportEval =
        Boolean(code) &&
        charOff != null &&
        charOff >= 0 &&
        /\beval\s*\(\s*[`'"]import\s*\(/.test(
          code.slice(Math.max(0, charOff - 40), Math.min(code.length, charOff + 120)),
        );
      if (!isDynamicImportEval) {
        emit(
          "bytecode-loop-eval-or-with",
          "high",
          i,
          "CallRuntime [ResolvePossiblyDirectEval] forces dynamic scope chain and blocks TurboFan",
          { mnemonic: inst.mnemonic, runtimeFn: "ResolvePossiblyDirectEval" },
        );
      }
    }
  }

  if (loops.length === 0) return;

  // Build byteOffset -> instruction index map ONCE per function (avoid O(L * I) scans)
  const offsetToIdx = new Map();
  for (let i = 0; i < instructions.length; i++) {
    offsetToIdx.set(instructions[i].byteOffset, i);
  }

  // 3. Per-loop rules
  const isSmallInlineArrayForOf = (loopStartIdx) => {
    const code = typeof sourceEntry === "string" ? sourceEntry : sourceEntry?.code;
    if (!code) return false;
    const charOffset = findNearestCharOffset(instructions, loopStartIdx);
    if (charOffset == null || charOffset < 0) return false;
    const winStart = Math.max(0, charOffset - 160);
    const winEnd = Math.min(code.length, charOffset + 240);
    const slice = code.slice(winStart, winEnd);
    const relPos = charOffset - winStart;
    const forOfMatches = [...slice.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+[^)]+?\bof\s*\[/g)];
    for (const m of forOfMatches) {
      if (m.index > relPos + 24) continue;
      const openIdx = m.index + m[0].length - 1;
      let depth = 0;
      let parenDepth = 0;
      let braceDepth = 0;
      let topCommas = 0;
      let closeIdx = -1;
      let hasSpread = false;
      for (let i = openIdx; i < slice.length; i++) {
        const ch = slice[i];
        if (ch === "'" || ch === '"' || ch === "`") {
          const q = ch;
          i++;
          while (i < slice.length && slice[i] !== q) {
            if (slice[i] === "\\") i++;
            i++;
          }
          continue;
        }
        if (ch === "[") depth++;
        else if (ch === "]") {
          depth--;
          if (depth === 0) {
            closeIdx = i;
            break;
          }
        } else if (depth === 1) {
          if (ch === "(") parenDepth++;
          else if (ch === ")") parenDepth--;
          else if (ch === "{") braceDepth++;
          else if (ch === "}") braceDepth--;
          else if (ch === "," && parenDepth === 0 && braceDepth === 0) topCommas++;
          else if (
            ch === "." &&
            parenDepth === 0 &&
            braceDepth === 0 &&
            slice.slice(i, i + 3) === "..."
          ) {
            hasSpread = true;
          }
        }
      }
      if (closeIdx === -1 || hasSpread || topCommas > 3) continue;
      // Either `charOffset` lies inside the `for (... of [...])` header itself,
      // or immediately after `)` before the loop body starts (no nested loop keyword in between).
      if (relPos >= m.index && relPos <= closeIdx + 1) return true;
      if (relPos > closeIdx) {
        const between = slice.slice(closeIdx + 1, relPos);
        if (/^\s*\)\s*\{?\s*$/.test(between) || !/\b(?:for|while|do)\b/.test(between)) {
          return true;
        }
      }
    }
    return false;
  };

  for (const loop of loops) {
    let startIdx = offsetToIdx.get(loop.start);
    if (startIdx === undefined) {
      // Binary search for first instruction with byteOffset >= loop.start
      let lo = 0;
      let hi = loop.jumpIdx;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (instructions[mid].byteOffset < loop.start) lo = mid + 1;
        else hi = mid;
      }
      startIdx = lo;
    }
    if (isSmallInlineArrayForOf(startIdx)) continue;
    const loopInsts = [];
    for (let i = startIdx; i <= loop.jumpIdx && i < instructions.length; i++) {
      const bo = instructions[i].byteOffset;
      if (bo >= loop.start && bo <= loop.end) {
        loopInsts.push({ inst: instructions[i], idx: i });
      }
    }

    const canReachLoopBackEdge = (startIdx) => {
      const visited = new Set([startIdx]);
      const queue = [startIdx];
      while (queue.length > 0) {
        const cur = queue.pop();
        if (cur === loop.jumpIdx) return true;
        const inst = instructions[cur];
        if (!inst || inst.byteOffset < loop.start || inst.byteOffset > loop.end) continue;
        const nm = inst.mnemonic;
        if (nm === "Return" || nm === "Throw" || nm === "ReThrow") continue;
        if (nm === "JumpLoop") return true;
        if (nm.startsWith("Jump")) {
          const atMatch = inst.operands.match(/@\s*(\d+)\)/);
          if (atMatch) {
            const targetIdx = offsetToIdx.get(Number(atMatch[1]));
            if (targetIdx !== undefined && !visited.has(targetIdx)) {
              visited.add(targetIdx);
              queue.push(targetIdx);
            }
          }
          // Conditional jumps can also fall through to the next instruction
          if (nm !== "Jump" && nm !== "JumpConstant") {
            if (cur + 1 < instructions.length && !visited.has(cur + 1)) {
              visited.add(cur + 1);
              queue.push(cur + 1);
            }
          }
          continue;
        }
        if (cur + 1 < instructions.length && !visited.has(cur + 1)) {
          visited.add(cur + 1);
          queue.push(cur + 1);
        }
      }
      return false;
    };

    let hasBlockContext = false;
    let hasConstruct = false;
    let hasSuspendGenerator = false;
    const regExpGlobalIndices = [];
    const closureIndices = [];
    const heavyAllocIndices = [];

    for (const { inst, idx } of loopInsts) {
      const m = inst.mnemonic;

      // Track CreateBlockContext + CreateClosure + SuspendGenerator (async await in loop)
      if (m === "SuspendGenerator") {
        hasSuspendGenerator = true;
      }
      if (m === "CreateBlockContext") {
        hasBlockContext = true;
      }
      if (m === "CreateClosure" || m === "CreateClosureWide" || m === "CreateClosureExtraWide") {
        closureIndices.push(idx);
      }

      // Rule: bytecode-loop-regexp-alloc (literal; skip regexes that exit the loop before JumpLoop or run in Error constructors)
      if (m === "CreateRegExpLiteral" && !fn.endsWith("Error") && canReachLoopBackEdge(idx)) {
        emit(
          "bytecode-loop-regexp-alloc",
          "high",
          idx,
          `CreateRegExpLiteral inside V8 bytecode loop [${loop.start}..${loop.end}] allocates a RegExp every iteration`,
          { mnemonic: m, loopStart: loop.start, loopEnd: loop.end },
        );
      }

      // Track LdaGlobal ["RegExp"] + Construct (skip `x instanceof RegExp` which is followed by TestInstanceOf)
      if (m === "LdaGlobal" && /"RegExp"/.test(inst.operands)) {
        let isInstanceOfCheck = false;
        for (let k = idx + 1; k <= Math.min(instructions.length - 1, idx + 3); k++) {
          if (instructions[k].mnemonic === "TestInstanceOf") {
            isInstanceOfCheck = true;
            break;
          }
        }
        if (!isInstanceOfCheck) {
          regExpGlobalIndices.push(idx);
        }
      }
      if (m === "Construct" || m === "ConstructWithSpread") {
        hasConstruct = true;
      }

      // Rule: bytecode-loop-runtime-call (skip calls that exit the loop before reaching JumpLoop)
      if (m === "CallRuntime" || m === "CallRuntimeForPair") {
        const rtName = extractRuntimeName(inst.operands);
        if (!isIgnoredRuntimeCall(rtName) && canReachLoopBackEdge(idx)) {
          emit(
            "bytecode-loop-runtime-call",
            "medium",
            idx,
            `CallRuntime [${rtName}] inside V8 bytecode loop [${loop.start}..${loop.end}] triggers a slow C++ VM runtime transition every iteration`,
            { mnemonic: m, runtimeFn: rtName, loopStart: loop.start, loopEnd: loop.end },
          );
        }
      }

      // Track heavy allocations
      if (HEAVY_ALLOC_MNEMONICS.has(m)) {
        heavyAllocIndices.push(idx);
      }
    }

    // Rule: bytecode-loop-regexp-alloc (new RegExp(...) inside loop)
    // Skip Error constructors (formatting a one-shot parse/compile error message)
    const isErrorCtor = fn.endsWith("Error");
    if (hasConstruct && regExpGlobalIndices.length > 0 && !isErrorCtor) {
      for (const idx of regExpGlobalIndices) {
        if (!canReachLoopBackEdge(idx)) continue;
        // Skip loops building a `RegExp[]` collection (`paths.push(new RegExp(...))`)
        const srcCode = typeof sourceEntry === "string" ? sourceEntry : sourceEntry?.code;
        const co = findNearestCharOffset(instructions, idx);
        if (co != null && co >= 0 && srcCode) {
          const ctxSlice = srcCode.slice(Math.max(0, co - 32), Math.min(srcCode.length, co + 24));
          if (/\.push\s*\(\s*new\s+RegExp\b/.test(ctxSlice)) continue;
        }
        emit(
          "bytecode-loop-regexp-alloc",
          "high",
          idx,
          `LdaGlobal ["RegExp"] + Construct inside V8 bytecode loop [${loop.start}..${loop.end}] compiles a RegExp every iteration`,
          { mnemonic: "LdaGlobal+Construct", loopStart: loop.start, loopEnd: loop.end },
        );
      }
    }

    // Rule: bytecode-loop-closure-alloc (CreateClosure + CreateBlockContext in same loop)
    // Ignore closures whose CFG paths all exit the loop (Return/Throw/break) without reaching JumpLoop,
    // one-time `#init` / prototype-method installation loops, event/channel subscription registration loops
    // (`diagnostics.subscribe(...)`, `emitter.addEventListener(...)`), and `queueMicrotask(() => ...)` error-rethrow loops.
    const isPrototypeSetupFn =
      /#init\b/.test(fn) ||
      (instructions.some((inst) => /"prototype"/.test(inst.operands)) &&
        instructions
          .slice(loop.startIdx, loop.endIdx + 1)
          .some((inst) => /SetKeyedProperty|DefineKeyedOwnProperty/.test(inst.mnemonic)));
    const isSubscriberRegistrationLoop = loopInsts.some(
      ({ inst }) =>
        inst.mnemonic === "GetNamedProperty" &&
        /"(?:subscribe|addEventListener|registerResource|registerTool|tap|tapAsync|tapPromise)"/.test(
          inst.operands,
        ),
    );
    let emittedClosureAllocInLoop = false;
    if (
      hasBlockContext &&
      closureIndices.length > 0 &&
      !isPrototypeSetupFn &&
      !isSubscriberRegistrationLoop
    ) {
      for (const idx of closureIndices) {
        if (!canReachLoopBackEdge(idx)) continue;
        let isQueueMicrotask = false;
        for (let k = Math.max(0, idx - 3); k <= Math.min(instructions.length - 1, idx + 3); k++) {
          if (
            instructions[k].mnemonic === "LdaGlobal" &&
            /"queueMicrotask"/.test(instructions[k].operands)
          ) {
            isQueueMicrotask = true;
            break;
          }
        }
        if (isQueueMicrotask) continue;
        // Skip dynamic method/API table builders (`proto[method] = fn` or `atoms[key] = createAtom(() => ..., opts)`),
        // escaping per-item method wrappers (`plugin.props.decorations = (state) => ...`),
        // Tapable/MCP/router/event registrations (`hooks.x.for(type).tap(...)`, `server.registerResource(..., (uri) => ...)`),
        // and non-Promise constructor callback registrations (`new Cron(schedule.cron, async () => ...)`).
        let isKeyedMethodInstall = false;
        for (let k = idx + 1; k <= Math.min(loop.jumpIdx, idx + 14); k++) {
          const mn = instructions[k].mnemonic;
          if (mn === "Return" || mn === "Throw" || mn === "JumpLoop") break;
          if (k <= idx + 4 && /^(?:SetNamedProperty|DefineNamedOwnProperty)$/.test(mn)) {
            isKeyedMethodInstall = true;
            break;
          }
          if (/^(?:SetKeyedProperty|DefineKeyedOwnProperty)$/.test(mn)) {
            isKeyedMethodInstall = true;
            break;
          }
          if (k <= idx + 4 && mn === "Construct") {
            let isPromiseCtor = false;
            for (let p = Math.max(startIdx, idx - 12); p < idx; p++) {
              if (
                instructions[p].mnemonic === "LdaGlobal" &&
                /"Promise"/.test(instructions[p].operands)
              ) {
                isPromiseCtor = true;
                break;
              }
            }
            if (!isPromiseCtor) {
              isKeyedMethodInstall = true;
              break;
            }
          }
        }
        if (!isKeyedMethodInstall) {
          for (let k = Math.max(startIdx, idx - 28); k < idx; k++) {
            if (
              instructions[k].mnemonic === "GetNamedProperty" &&
              /"(?:tap|tapAsync|tapPromise|resource|registerResource|tool|registerTool|subscribe|addEventListener|on|once|get|post|put|patch|delete|use|all|route)"/.test(
                instructions[k].operands,
              )
            ) {
              isKeyedMethodInstall = true;
              break;
            }
          }
        }
        if (isKeyedMethodInstall) continue;
        // Skip async backoff sleep closures (`await new Promise((resolve) => setTimeout(resolve, delay))`)
        // and non-capturing pure inline arrow functions like `.reduce((total, d) => total + d, 0)`.
        const codeText = typeof sourceEntry === "string" ? sourceEntry : sourceEntry?.code;
        const cOff = findNearestCharOffset(instructions, idx);
        if (codeText && cOff != null && cOff >= 0) {
          const lineStart = codeText.lastIndexOf("\n", cOff) + 1;
          const lineEndIdx = codeText.indexOf("\n", cOff);
          const srcLine = codeText.slice(
            lineStart,
            lineEndIdx === -1 ? codeText.length : lineEndIdx,
          );
          if (hasSuspendGenerator && /\bsetTimeout\s*\(/.test(srcLine)) continue;
          const pureArrowMatch = srcLine.match(
            /\(\s*([A-Za-z_$][\w$]*)(?:\s*,\s*([A-Za-z_$][\w$]*))?\s*\)\s*=>\s*([A-Za-z0-9_$.\s+\-*/%()?:!&|<>='"[\]]+)/,
          );
          if (pureArrowMatch && !/\{/.test(pureArrowMatch[3])) {
            const params = new Set([pureArrowMatch[1], pureArrowMatch[2]].filter(Boolean));
            const bodyIds = pureArrowMatch[3].match(/\b[A-Za-z_$][\w$]*\b/g) ?? [];
            if (
              bodyIds.length > 0 &&
              bodyIds.every(
                (id) =>
                  params.has(id) ||
                  /^(?:true|false|null|undefined|Math|Number|String|Boolean)$/.test(id),
              )
            ) {
              continue;
            }
          }
        }
        emittedClosureAllocInLoop = true;
        emit(
          "bytecode-loop-closure-alloc",
          "high",
          idx,
          `CreateClosure + CreateBlockContext inside V8 bytecode loop [${loop.start}..${loop.end}] allocates both a BlockContext and a JSFunction every iteration`,
          {
            mnemonic: "CreateClosure+CreateBlockContext",
            loopStart: loop.start,
            loopEnd: loop.end,
          },
        );
      }
    }

    // Rule: bytecode-loop-heavy-alloc (>= 3 distinct alloc instructions in tight loop < 250 bytes)
    // Ignore allocations whose CFG paths all exit the loop (Return/Throw/break) without ever
    // reaching the JumpLoop back-edge, error-helper payload objects (`e.rune_renamed(...)`, `throwError(...)`),
    // and compute the max allocations reachable on any SINGLE acyclic path through the loop body.
    const isErrorPayloadAlloc = (allocIdx) => {
      if (instructions[allocIdx]?.mnemonic !== "CreateObjectLiteral") return false;
      for (
        let k = Math.max(startIdx, allocIdx - 4);
        k <= Math.min(loop.jumpIdx, allocIdx + 4);
        k++
      ) {
        const op = instructions[k]?.operands ?? "";
        if (
          /"[^"]*(?:error|fail|throw|abort|panic|fatal|invalid|deprecated|removed|renamed|invariant)[^"]*"/i.test(
            op,
          )
        ) {
          return true;
        }
      }
      return false;
    };
    const loopingHeavyAllocs = heavyAllocIndices.filter(
      (allocIdx) => canReachLoopBackEdge(allocIdx) && !isErrorPayloadAlloc(allocIdx),
    );
    const isDuplicateClosuresOnly =
      emittedClosureAllocInLoop &&
      loopingHeavyAllocs.every((allocIdx) => instructions[allocIdx]?.mnemonic === "CreateClosure");
    // Skip guarded output-node construction (`if (!open) { open = []; after.push({ type, attrs: { style }, content: open }); }`)
    const isGuardedOutputPushLoop =
      loopInsts.some(({ inst }) => inst.mnemonic === "JumpIfToBooleanTrue") &&
      loopInsts.some(
        ({ inst }) => inst.mnemonic === "GetNamedProperty" && /"push"/.test(inst.operands),
      ) &&
      loopingHeavyAllocs.every((idx) =>
        /^(?:CreateObjectLiteral|CreateEmptyArrayLiteral|CreateArrayLiteral)$/.test(
          instructions[idx]?.mnemonic ?? "",
        ),
      );
    // Skip single-key equality guards inside `for..in` loops (`for (const key in config) { if (key === 'experimental') { ... } }`)
    // where each property key is visited at most once.
    const isForInSingleKeyGuard =
      loopInsts.some(({ inst }) => inst.mnemonic === "ForInNext") &&
      loopInsts.some(
        ({ inst }) => inst.mnemonic === "TestEqualStrict" || inst.mnemonic === "TestEqual",
      ) &&
      loopInsts.some(
        ({ inst }) => inst.mnemonic === "JumpIfFalse" || inst.mnemonic === "JumpIfFalseConstant",
      );
    const isKeyedRegistryBuilderLoop =
      closureIndices.length > 0 &&
      loopInsts.some(({ inst }) =>
        /^(?:SetKeyedProperty|DefineKeyedOwnProperty)$/.test(inst.mnemonic),
      );
    if (
      !hasSuspendGenerator &&
      !isGuardedOutputPushLoop &&
      !isForInSingleKeyGuard &&
      !isSubscriberRegistrationLoop &&
      !isKeyedRegistryBuilderLoop &&
      !isDuplicateClosuresOnly &&
      loop.size < 250 &&
      loopingHeavyAllocs.length >= 3
    ) {
      const allocSet = new Set(loopingHeavyAllocs);
      const maxPathMemo = new Map();
      const maxAllocsFrom = (curIdx, visiting = new Set()) => {
        if (maxPathMemo.has(curIdx)) return maxPathMemo.get(curIdx);
        if (visiting.has(curIdx)) return 0;
        const inst = instructions[curIdx];
        if (!inst || inst.byteOffset < loop.start || inst.byteOffset > loop.end) return 0;
        const self = allocSet.has(curIdx) ? 1 : 0;
        const nm = inst.mnemonic;
        if (nm === "Return" || nm === "Throw" || nm === "ReThrow" || nm === "JumpLoop") {
          maxPathMemo.set(curIdx, self);
          return self;
        }
        visiting.add(curIdx);
        let bestNext = 0;
        if (nm.startsWith("Jump")) {
          const atMatch = inst.operands.match(/@\s*(\d+)\)/);
          if (atMatch) {
            const targetIdx = offsetToIdx.get(Number(atMatch[1]));
            if (targetIdx !== undefined && targetIdx > curIdx) {
              bestNext = Math.max(bestNext, maxAllocsFrom(targetIdx, visiting));
            }
          }
          if (nm !== "Jump" && nm !== "JumpConstant" && curIdx + 1 < instructions.length) {
            bestNext = Math.max(bestNext, maxAllocsFrom(curIdx + 1, visiting));
          }
        } else if (curIdx + 1 < instructions.length) {
          bestNext = maxAllocsFrom(curIdx + 1, visiting);
        }
        visiting.delete(curIdx);
        const total = self + bestNext;
        maxPathMemo.set(curIdx, total);
        return total;
      };
      const maxPerIter = maxAllocsFrom(startIdx);
      if (maxPerIter >= 3) {
        const allocKinds = loopingHeavyAllocs.map((idx) => instructions[idx].mnemonic);
        emit(
          "bytecode-loop-heavy-alloc",
          "medium",
          loopingHeavyAllocs[0],
          `${maxPerIter} heap allocation instructions (${[...new Set(allocKinds)].join(", ")}) inside a tight ${loop.size}-byte V8 bytecode loop [${loop.start}..${loop.end}]`,
          {
            allocCount: maxPerIter,
            loopSize: loop.size,
            loopStart: loop.start,
            loopEnd: loop.end,
          },
        );
      }
    }
  }
}

const FILE_SENTINEL_RE = /^===FILE:(.+)===$/;
const END_FILE_SENTINEL = "===END_FILE===";
const PL_START_RE = /^__PL_START_(\d+)__$/;
const PL_END_RE = /^__PL_END_(\d+)__$/;
const FN_HEADER_RE =
  /^\[generated bytecode for function:\s*(.*?)\s*\((0x[0-9a-fA-F]+\s+<[^>]+>|[^)]+)\)\]$/;
const INST_LINE_RE =
  /^\s*(?:(\d+)\s+[SE]>\s+)?0x[0-9a-fA-F]+\s+@\s+(\d+)\s+:\s+(?:[0-9a-fA-F]{2}\s+)+([A-Za-z0-9_]+)(?:\s+(.*))?$/;
const CONST_POOL_HEADER_RE = /^Constant pool \(size = \d+\)$/;
const CONST_POOL_ENTRY_RE =
  /^\s*(\d+):\s+0x[0-9a-fA-F]+\s+<String\[\d+\]:\s*(?:#([^>]+)|"([^"]*)")>/;
const CONST_POOL_OPS = new Set([
  "GetNamedProperty",
  "GetNamedPropertyFromSuper",
  "SetNamedProperty",
  "DefineNamedOwnProperty",
  "LdaGlobal",
  "LdaGlobalInsideTypeof",
  "StaGlobal",
  "LdaConstant",
  "CreateRegExpLiteral",
  "CreateObjectLiteral",
]);

function hydrateConstantPoolOperands(instructions, constantPool) {
  if (!constantPool || constantPool.size === 0) return;
  for (const inst of instructions) {
    if (!CONST_POOL_OPS.has(inst.mnemonic)) continue;
    // Skip if V8 (Node 24+/26+) already inlined `[idx:"name"]`
    if (/\[\d+:/.test(inst.operands)) continue;
    // Replace the first `[idx]` operand (constant pool index) with `[idx:"value"]`
    inst.operands = inst.operands.replace(/\[(\d+)\]/, (full, idxStr) => {
      const val = constantPool.get(Number(idxStr));
      return val !== undefined ? `[${idxStr}:"${val}"]` : full;
    });
  }
}

/**
 * Pure parser for V8 `--no-lazy --print-bytecode` stdout.
 *
 * @param {string} stdout - Raw stdout containing V8 `__PL_START_<N>__`/`__PL_END_<N>__` or `===FILE:<relPath>===` sentinels and Ignition bytecode blocks
 * @param {Map<string, any> | Record<string, any>} [sourceMap] - Optional map from relPath to source string or prepared source object
 * @param {Map<number, string> | Record<string, string> | null} [idToFile] - Optional map from sentinel numeric index to relPath
 */
export function parseIgnitionBytecode(stdout, sourceMap = {}, idToFile = null) {
  const getSource = (file) => {
    if (!sourceMap) return null;
    if (sourceMap instanceof Map) return sourceMap.get(file) ?? null;
    return sourceMap[file] ?? null;
  };
  const getFileById = (id) => {
    if (!idToFile) return null;
    if (idToFile instanceof Map) return idToFile.get(id) ?? idToFile.get(String(id)) ?? null;
    return idToFile[id] ?? idToFile[String(id)] ?? null;
  };

  const lines = stdout.split(/\r?\n/);
  const findings = [];
  const dedupKeys = new Set();
  const seenFiles = new Set();
  let functionsCompiled = 0;

  let currentFile = null;
  let currentFn = null;
  let inConstPool = false;

  function flushFunction() {
    inConstPool = false;
    if (!currentFn || !currentFile) {
      currentFn = null;
      return;
    }
    hydrateConstantPoolOperands(currentFn.instructions, currentFn.constantPool);
    analyzeFunction(currentFn, getSource(currentFile), findings, dedupKeys);
    currentFn = null;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const sentinelMatch = line.match(FILE_SENTINEL_RE);
    if (sentinelMatch) {
      flushFunction();
      currentFile = sentinelMatch[1];
      seenFiles.add(currentFile);
      continue;
    }

    if (line === END_FILE_SENTINEL) {
      flushFunction();
      currentFile = null;
      continue;
    }

    const fnMatch = line.match(FN_HEADER_RE);
    if (fnMatch) {
      const rawName = fnMatch[1].trim();
      const startMatch = rawName.match(PL_START_RE);
      if (startMatch) {
        flushFunction();
        const mapped = getFileById(Number(startMatch[1]));
        currentFile = mapped ?? null;
        if (currentFile) seenFiles.add(currentFile);
        continue;
      }
      if (PL_END_RE.test(rawName)) {
        flushFunction();
        currentFile = null;
        continue;
      }
      if (!currentFile) continue;
      flushFunction();
      functionsCompiled++;
      currentFn = {
        file: currentFile,
        fn: rawName || "<anonymous>",
        instructions: [],
        constantPool: new Map(),
      };
      inConstPool = false;
      continue;
    }

    if (!currentFile || !currentFn) continue;

    if (CONST_POOL_HEADER_RE.test(line.trim())) {
      inConstPool = true;
      continue;
    }
    if (inConstPool) {
      const cpMatch = line.match(CONST_POOL_ENTRY_RE);
      if (cpMatch) {
        currentFn.constantPool.set(Number(cpMatch[1]), cpMatch[2] ?? cpMatch[3] ?? "");
      } else if (/^(?:Handler Table|Source Position Table)/i.test(line.trim())) {
        inConstPool = false;
      }
      continue;
    }

    const instMatch = line.match(INST_LINE_RE);
    if (instMatch) {
      currentFn.instructions.push({
        charOffset: instMatch[1] !== undefined ? Number(instMatch[1]) : null,
        byteOffset: Number(instMatch[2]),
        mnemonic: instMatch[3],
        operands: (instMatch[4] ?? "").trim(),
      });
    }
  }
  flushFunction();

  findings.sort((a, b) => {
    const sevDiff = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
    if (sevDiff !== 0) return sevDiff;
    const fileDiff = a.file.localeCompare(b.file);
    if (fileDiff !== 0) return fileDiff;
    return (a.line ?? 0) - (b.line ?? 0);
  });

  const byRule = {};
  const bySeverity = {};
  for (const f of findings) {
    byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
    bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  }

  return {
    filesScanned: seenFiles.size,
    functionsCompiled,
    findings,
    summary: {
      totalFindings: findings.length,
      byRule,
      bySeverity,
    },
  };
}

function hasExecutableLoopOrDynamicScope(jsCode) {
  if (!jsCode || jsCode.trim().length === 0) return false;
  if (!/\b(?:for|while|do|eval|with)\b/.test(jsCode)) return false;
  const scanner = ts.createScanner(
    ts.ScriptTarget.ES2022,
    true,
    ts.LanguageVariant.Standard,
    jsCode,
  );
  let tok = scanner.scan();
  while (tok !== ts.SyntaxKind.EndOfFileToken) {
    if (
      tok === ts.SyntaxKind.ForKeyword ||
      tok === ts.SyntaxKind.WhileKeyword ||
      tok === ts.SyntaxKind.DoKeyword ||
      tok === ts.SyntaxKind.WithKeyword ||
      (tok === ts.SyntaxKind.Identifier && scanner.getTokenText() === "eval")
    ) {
      return true;
    }
    tok = scanner.scan();
  }
  return false;
}

function collectBytecodeManifest(options = {}) {
  const rootDir = path.resolve(options.rootDir ?? process.cwd());
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);
  const maxFiles = options.maxFiles ?? 500;

  const files = [];
  for (const rel of include) {
    const target = path.resolve(rootDir, rel);
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      if (files.length < maxFiles) files.push(target);
    } else {
      collectFiles(target, ignoreDirs, maxFiles, files);
    }
  }

  const manifest = [];
  const sourceMap = new Map();
  const idToFile = new Map();
  for (const absPath of files) {
    let raw;
    try {
      raw = fs.readFileSync(absPath, "utf8");
    } catch {
      continue;
    }
    // Skip files that have no loop or eval/with constructs (cannot trigger any bytecode rule)
    if (!/\b(?:for|while|do|eval|with)\b/.test(raw)) continue;
    const relPath = path.relative(rootDir, absPath) || path.basename(absPath);
    const prepared = prepareSourceForV8(raw, relPath);
    // Re-check after TS transpilation & comment stripping so type-only .ts files are skipped cleanly
    if (prepared.code.trim().length === 0 || !hasExecutableLoopOrDynamicScope(prepared.code)) {
      continue;
    }
    const id = manifest.length;
    manifest.push({ id, relPath, code: prepared.code });
    idToFile.set(id, relPath);
    sourceMap.set(relPath, prepared);
  }
  return { filesScanned: files.length, manifest, sourceMap, idToFile };
}

/**
 * Scan JS/MJS/CJS/TS/TSX files via a single batched `node --no-lazy --print-bytecode`
 * worker process with ZERO execution of target code.
 */
export function analyzeV8Bytecode(options = {}) {
  const { filesScanned, manifest, sourceMap, idToFile } = collectBytecodeManifest(options);
  if (manifest.length === 0) {
    return {
      filesScanned,
      functionsCompiled: 0,
      findings: [],
      summary: { totalFindings: 0, byRule: {}, bySeverity: {} },
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "v8-bytecode-scanner-"));
  const manifestPath = path.join(tmpDir, "manifest.json");
  try {
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
    const proc = spawnSync(
      process.execPath,
      ["--no-lazy", "--print-bytecode", WORKER_PATH, manifestPath],
      {
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout = proc.stdout ?? "";
    const parsed = parseIgnitionBytecode(stdout, sourceMap, idToFile);
    return {
      filesScanned,
      functionsCompiled: parsed.functionsCompiled,
      findings: parsed.findings,
      summary: parsed.summary,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runWorkerShardAsync(manifestPath) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--no-lazy", "--print-bytecode", WORKER_PATH, manifestPath],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

/**
 * Parallel async variant of `analyzeV8Bytecode` that shards files by byte size
 * across up to `concurrency` (default min(4, cpus)) `node --no-lazy --print-bytecode`
 * worker processes simultaneously.
 */
export async function analyzeV8BytecodeAsync(options = {}) {
  const { filesScanned, manifest, sourceMap, idToFile } = collectBytecodeManifest(options);
  if (manifest.length === 0) {
    return {
      filesScanned,
      functionsCompiled: 0,
      findings: [],
      summary: { totalFindings: 0, byRule: {}, bySeverity: {} },
    };
  }

  const maxWorkers = Math.max(1, Math.min(options.concurrency ?? 4, os.cpus()?.length || 2));
  const shardCount = manifest.length >= 4 ? Math.min(maxWorkers, manifest.length) : 1;

  // Greedy LPT byte-size balancing so huge files don't bottleneck a single worker
  const sorted = [...manifest].sort((a, b) => b.code.length - a.code.length);
  const shards = Array.from({ length: shardCount }, () => ({ bytes: 0, items: [] }));
  for (const item of sorted) {
    let minShard = shards[0];
    for (let i = 1; i < shards.length; i++) {
      if (shards[i].bytes < minShard.bytes) minShard = shards[i];
    }
    minShard.items.push(item);
    minShard.bytes += item.code.length;
  }

  const writeShardManifests = (baseDir) => {
    const dir = fs.mkdtempSync(path.join(baseDir, "v8-bytecode-scanner-"));
    try {
      const paths = shards
        .filter((s) => s.items.length > 0)
        .map((s, idx) => {
          const p = path.join(dir, `manifest-${idx}.json`);
          fs.writeFileSync(p, JSON.stringify(s.items), "utf8");
          return p;
        });
      return { tmpDir: dir, paths };
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  };

  let tmpDir;
  let paths;
  try {
    ({ tmpDir, paths } = writeShardManifests(os.tmpdir()));
  } catch (err) {
    const code = err?.code;
    const errno = err?.errno;
    const isQuotaOrSpace =
      code === "EDQUOT" || code === "ENOSPC" || errno === -122 || errno === -28;
    if (isQuotaOrSpace && os.tmpdir() !== "/var/tmp" && fs.existsSync("/var/tmp")) {
      ({ tmpDir, paths } = writeShardManifests("/var/tmp"));
    } else {
      throw err;
    }
  }
  try {
    const stdouts = await Promise.all(paths.map((p) => runWorkerShardAsync(p)));
    // Parse each shard stdout independently so Node bootstrap bytecode from shard N+1
    // can never bleed into shard N's last file.
    const findings = [];
    let functionsCompiled = 0;
    for (const out of stdouts) {
      if (!out) continue;
      const parsed = parseIgnitionBytecode(out, sourceMap, idToFile);
      functionsCompiled += parsed.functionsCompiled;
      for (const f of parsed.findings) findings.push(f);
    }
    findings.sort((a, b) => {
      const sevDiff = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
      if (sevDiff !== 0) return sevDiff;
      const fileDiff = a.file.localeCompare(b.file);
      if (fileDiff !== 0) return fileDiff;
      return (a.line ?? 0) - (b.line ?? 0);
    });
    const byRule = {};
    const bySeverity = {};
    for (const f of findings) {
      byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
      bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
    }
    return {
      filesScanned,
      functionsCompiled,
      findings,
      summary: {
        totalFindings: findings.length,
        byRule,
        bySeverity,
      },
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
