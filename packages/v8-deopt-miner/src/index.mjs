import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const IC_RECORD_TYPES = new Set([
  "LoadIC",
  "StoreIC",
  "KeyedLoadIC",
  "KeyedStoreIC",
  "DefineNamedOwnIC",
  "DefineKeyedOwnIC",
]);

const KEYED_IC_TYPES = new Set(["KeyedLoadIC", "KeyedStoreIC", "DefineKeyedOwnIC"]);

const HIGH_SIGNAL_DEOPT_RE =
  /wrong map|not a Smi|Insufficient type feedback|out of bounds|not a HeapNumber|lost precision|hole|check maps|Instance migration failed/i;

const ELEMENTS_MODIFIER_RE = /HOLE|DICT|SLOW|GENERIC|OOB|STRING/i;

const SEVERITY_RANK = { high: 3, medium: 2, low: 1 };

/**
 * Split a V8 CSV log line safely (handles quoted fields containing commas).
 */
function splitCsvLine(line) {
  const cols = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cols.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur);
  return cols;
}

function normalizeFilePath(rawFile, rootDir) {
  if (!rawFile) return null;
  let f = rawFile.trim();
  if (f.startsWith("file://")) {
    try {
      f = fileURLToPath(f);
    } catch {
      f = f.slice("file://".length);
    }
  }
  if (rootDir && path.isAbsolute(f)) {
    const rel = path.relative(rootDir, f);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  return f;
}

function isInternalFile(file) {
  if (!file) return true;
  if (file.startsWith("node:")) return true;
  if (file.startsWith("internal/")) return true;
  if (file.startsWith("v8/")) return true;
  if (file === "native" || file === "<unknown>") return true;
  if (/(^|[\\/])node_modules([\\/]|$)/.test(file)) return true;
  return false;
}

/**
 * Parse a V8 location string like:
 *   "readX /path/to/file.mjs:12:5"
 *   "readX file:///path/to/file.mjs:12:5"
 *   "readX [eval]:2:15"
 *   "/path/to/file.mjs:1:1"
 *   " /path/to/file.mjs:10:3"
 */
function parseCodeNameAndLocation(raw, rootDir) {
  if (!raw) return { fnName: "<anonymous>", file: null, line: null, col: null };
  const trimmed = raw.trim();

  // Match trailing `:line:col` first, then fallback to `:line`
  const locMatch = trimmed.match(/^(.*):(\d+):(\d+)$/) ?? trimmed.match(/^(.*):(\d+)$/);
  if (!locMatch) {
    return { fnName: trimmed || "<anonymous>", file: null, line: null, col: null };
  }

  const beforeLoc = locMatch[1];
  const line = Number(locMatch[2]);
  const col = locMatch[3] ? Number(locMatch[3]) : null;

  // Split fnName and file path on the last space before the file path
  let fnName = "<anonymous>";
  let filePart = beforeLoc;

  const lastSpace = beforeLoc.lastIndexOf(" ");
  if (lastSpace !== -1) {
    fnName = beforeLoc.slice(0, lastSpace).trim() || "<anonymous>";
    filePart = beforeLoc.slice(lastSpace + 1).trim();
  }

  return {
    fnName,
    file: normalizeFilePath(filePart, rootDir),
    line,
    col,
  };
}

/**
 * Parse a `code-deopt` source location field like `<[eval]:2:30>` or `</abs/foo.mjs:10:5>`.
 */
function parseDeoptLocation(raw, rootDir) {
  if (!raw) return { file: null, line: null, col: null };
  let inner = raw.trim();
  if (inner.startsWith("<") && inner.endsWith(">")) {
    inner = inner.slice(1, -1);
  }
  const m = inner.match(/^(.*):(\d+):(\d+)$/) ?? inner.match(/^(.*):(\d+)$/);
  if (!m) return { file: normalizeFilePath(inner, rootDir), line: null, col: null };
  return {
    file: normalizeFilePath(m[1], rootDir),
    line: Number(m[2]),
    col: m[3] ? Number(m[3]) : null,
  };
}

function parseHexBigInt(hexStr) {
  if (!hexStr || !hexStr.startsWith("0x")) return null;
  try {
    return BigInt(hexStr);
  } catch {
    return null;
  }
}

/**
 * Binary search the sorted code-creation table for an address `pc`.
 * When multiple entries overlap `pc` (recompilation), picks the most recently created one.
 */
function lookupCodeObject(sortedEntries, pc) {
  if (pc == null || sortedEntries.length === 0) return null;
  let lo = 0;
  let hi = sortedEntries.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sortedEntries[mid].start <= pc) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate === -1) return null;

  // Scan backwards from candidate over entries that might contain `pc`
  let best = null;
  for (let i = candidate; i >= Math.max(0, candidate - 16); i--) {
    const entry = sortedEntries[i];
    if (pc >= entry.start && pc < entry.end) {
      if (!best || entry.seq > best.seq) best = entry;
    }
  }
  return best;
}

const TRACE_DEOPT_RE =
  /\[bailout\s+\(kind:\s*([^,]+),\s*reason:\s*([^)]+)\):\s*begin\.\s*deoptimizing\s+0x[0-9a-fA-F]+\s+<JSFunction(?:\s+([^\s(]+))?\s*\(sfi\s*=\s*0x[0-9a-fA-F]+\)>,\s*0x[0-9a-fA-F]+\s+<Code\s+([^>]+)>(?:,\s*opt id\s+(\d+))?(?:,\s*bytecode offset\s+(\d+))?/;

/**
 * Pure parser for V8 `--trace-deopt` stdout/stderr output.
 */
export function parseTraceDeopt(traceText) {
  if (!traceText) return [];
  const events = [];
  const lines = traceText.split(/\r?\n/);
  for (const line of lines) {
    if (!line.includes("[bailout")) continue;
    const m = line.match(TRACE_DEOPT_RE);
    if (!m) continue;
    events.push({
      kind: m[1].trim(),
      reason: m[2].trim(),
      fnName: m[3] ? m[3].trim() : "<anonymous>",
      tier: m[4].trim(),
      optId: m[5] !== undefined ? Number(m[5]) : null,
      bytecodeOffset: m[6] !== undefined ? Number(m[6]) : null,
    });
  }
  return events;
}

/**
 * Pure parser for V8 CSV log output (`--log-ic --log-deopt`).
 */
export function parseV8Log(logText, options = {}) {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : null;
  const includeInternals = Boolean(options.includeInternals);

  const codeEntries = [];
  const rawIcLines = [];
  const rawDeoptLines = [];

  const lines = (logText ?? "").split(/\r?\n/);
  let seq = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const firstComma = line.indexOf(",");
    if (firstComma === -1) continue;
    const tag = line.slice(0, firstComma);

    if (tag === "code-creation") {
      const cols = splitCsvLine(line);
      const codeType = cols[1];
      // Index JS / Script / Eval / LazyCompile / Function code objects
      if (
        codeType === "JS" ||
        codeType === "LazyCompile" ||
        codeType === "Script" ||
        codeType === "Eval" ||
        codeType === "Function"
      ) {
        const start = parseHexBigInt(cols[4]);
        const size = Number(cols[5]) || 1;
        if (start != null) {
          const parsed = parseCodeNameAndLocation(cols[6], rootDir);
          codeEntries.push({
            start,
            end: start + BigInt(Math.max(1, size)),
            seq: seq++,
            ...parsed,
          });
        }
      }
    } else if (IC_RECORD_TYPES.has(tag)) {
      rawIcLines.push(line);
    } else if (tag === "code-deopt") {
      rawDeoptLines.push(line);
    }
  }

  codeEntries.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.seq - b.seq));

  // Aggregate megamorphic ICs and elements-kind downgrades
  const megamorphicMap = new Map();
  const elementsDowngradeMap = new Map();

  for (const line of rawIcLines) {
    const cols = splitCsvLine(line);
    const icType = cols[0];
    const pc = parseHexBigInt(cols[1]);
    const srcLine = Number(cols[3]) || null;
    const srcCol = Number(cols[4]) || null;
    const oldState = (cols[5] ?? "").trim();
    const newState = (cols[6] ?? "").trim();
    const mapHex = (cols[7] ?? "").trim();
    const key = (cols[8] ?? "").trim();
    const modifier = (cols[9] ?? "").trim();

    const codeObj = lookupCodeObject(codeEntries, pc);
    const file = codeObj?.file ?? null;
    const fnName = codeObj?.fnName ?? "<anonymous>";

    if (!includeInternals && isInternalFile(file)) continue;

    // 1. Megamorphic / Generic IC detection
    if (newState === "N" || newState === "G" || oldState === "N" || oldState === "G") {
      const siteKey = `${icType}|${file}|${srcLine}|${srcCol}|${fnName}|${key}`;
      let rec = megamorphicMap.get(siteKey);
      if (!rec) {
        rec = {
          rule: "megamorphic-ic",
          icType,
          file,
          line: srcLine,
          col: srcCol,
          fn: fnName,
          key,
          hits: 0,
          maps: new Set(),
          transitions: new Set(),
          states: new Set(),
        };
        megamorphicMap.set(siteKey, rec);
      }
      rec.hits++;
      if (mapHex && mapHex !== "0x000000000000") rec.maps.add(mapHex);
      rec.transitions.add(`${oldState}->${newState}`);
      if (newState === "N" || newState === "G") rec.states.add(newState);
    }

    // 2. Keyed IC elements-kind downgrade detection
    if (KEYED_IC_TYPES.has(icType)) {
      const hasDowngradeModifier = ELEMENTS_MODIFIER_RE.test(modifier);
      const isGenericOrMega = newState === "G" || newState === "N";
      if (hasDowngradeModifier || isGenericOrMega) {
        const siteKey = `${icType}|${file}|${srcLine}|${srcCol}|${fnName}`;
        let rec = elementsDowngradeMap.get(siteKey);
        if (!rec) {
          rec = {
            rule: "elements-kind-downgrade",
            icType,
            file,
            line: srcLine,
            col: srcCol,
            fn: fnName,
            hits: 0,
            maps: new Set(),
            modifiers: new Set(),
            transitions: new Set(),
          };
          elementsDowngradeMap.set(siteKey, rec);
        }
        rec.hits++;
        if (mapHex && mapHex !== "0x000000000000") rec.maps.add(mapHex);
        if (modifier) rec.modifiers.add(modifier);
        rec.transitions.add(`${oldState}->${newState}`);
      }
    }
  }

  // Parse code-deopt lines
  const deoptEvents = [];
  for (const line of rawDeoptLines) {
    const cols = splitCsvLine(line);
    const codeAddr = parseHexBigInt(cols[3]);
    const deoptKind = (cols[6] ?? "").trim();
    const loc = parseDeoptLocation(cols[7], rootDir);
    const reason = (cols[8] ?? "").trim();

    const codeObj = lookupCodeObject(codeEntries, codeAddr);
    const file = loc.file ?? codeObj?.file ?? null;
    const fnName = codeObj?.fnName ?? "<anonymous>";

    if (!includeInternals && isInternalFile(file)) continue;

    deoptEvents.push({
      kind: deoptKind,
      reason,
      fnName,
      file,
      line: loc.line ?? codeObj?.line ?? null,
      col: loc.col ?? codeObj?.col ?? null,
    });
  }

  const megamorphicFindings = [...megamorphicMap.values()]
    .map((r) => {
      const distinctMaps = r.maps.size;
      const stateLabel = r.states.has("G") ? "GENERIC" : "MEGAMORPHIC";
      const score = r.hits * 2 + distinctMaps * 5;
      const severity = r.hits >= 3 || distinctMaps >= 3 || r.states.has("G") ? "high" : "medium";
      return {
        rule: "megamorphic-ic",
        severity,
        score,
        icType: r.icType,
        file: r.file,
        line: r.line,
        col: r.col,
        fn: r.fn,
        key: r.key,
        hits: r.hits,
        distinctMaps,
        transitions: [...r.transitions],
        detail: `${r.icType} on "${r.key}" transitioned to ${stateLabel} (${r.hits} hits across ${distinctMaps} distinct maps: ${[...r.transitions].join(", ")})`,
      };
    })
    .toSorted((a, b) => b.score - a.score);

  const elementsFindings = [...elementsDowngradeMap.values()]
    .map((r) => {
      const distinctMaps = r.maps.size;
      const modifiers = [...r.modifiers];
      const score = r.hits * 2 + distinctMaps * 4 + modifiers.length * 3;
      const severity = modifiers.length > 0 || distinctMaps >= 3 ? "high" : "medium";
      return {
        rule: "elements-kind-downgrade",
        severity,
        score,
        icType: r.icType,
        file: r.file,
        line: r.line,
        col: r.col,
        fn: r.fn,
        hits: r.hits,
        distinctMaps,
        modifiers,
        transitions: [...r.transitions],
        detail: `${r.icType} downgraded elements kind (${modifiers.length > 0 ? modifiers.join(", ") : "generic/megamorphic"}; ${r.hits} hits, ${distinctMaps} maps, ${[...r.transitions].join(", ")})`,
      };
    })
    .toSorted((a, b) => b.score - a.score);

  // Index codeEntries by function name for correlating --trace-deopt events
  const fnToFile = new Map();
  for (const ce of codeEntries) {
    if (ce.fnName && ce.file && !fnToFile.has(ce.fnName)) {
      fnToFile.set(ce.fnName, ce);
    }
  }

  return {
    megamorphicFindings,
    elementsFindings,
    deoptEvents,
    fnToFile,
    rawStats: {
      codeObjects: codeEntries.length,
      icEvents: rawIcLines.length,
      logDeopts: deoptEvents.length,
    },
  };
}

/**
 * Aggregate `code-deopt` events (from V8 log) and `--trace-deopt` events into ranked `deopt-loop` findings.
 */
function buildDeoptFindings(
  logDeopts,
  traceDeopts,
  fnToFile = new Map(),
  includeInternals = false,
) {
  // Build lookup of trace tiers by (fnName, reason)
  const traceByFnReason = new Map();
  for (const t of traceDeopts) {
    const k = `${t.fnName}|${t.reason}`;
    let entry = traceByFnReason.get(k);
    if (!entry) {
      entry = { count: 0, tiers: new Set(), kinds: new Set(), fnName: t.fnName, reason: t.reason };
      traceByFnReason.set(k, entry);
    }
    entry.count++;
    if (t.tier) entry.tiers.add(t.tier);
    if (t.kind) entry.kinds.add(t.kind);
  }

  const matchedTraceKeys = new Set();
  const grouped = new Map();

  for (const d of logDeopts) {
    const key = `${d.fnName}|${d.file ?? ""}|${d.line ?? ""}|${d.reason}`;
    let rec = grouped.get(key);
    if (!rec) {
      rec = {
        fn: d.fnName,
        file: d.file,
        line: d.line,
        col: d.col,
        reason: d.reason,
        count: 0,
        kinds: new Set(),
        tiers: new Set(),
      };
      grouped.set(key, rec);
    }
    rec.count++;
    if (d.kind) rec.kinds.add(d.kind);

    const traceKey = `${d.fnName}|${d.reason}`;
    const traceMatch = traceByFnReason.get(traceKey);
    if (traceMatch) {
      matchedTraceKeys.add(traceKey);
      for (const tier of traceMatch.tiers) rec.tiers.add(tier);
    }
  }

  // Include unmatched trace-deopt events (correlate against code-creation table when available)
  for (const [traceKey, t] of traceByFnReason.entries()) {
    if (matchedTraceKeys.has(traceKey)) continue;
    // Skip anonymous trace-only deopts when we have no file info unless repeated
    if (t.fnName === "<anonymous>" && t.count < 2) continue;
    const codeMatch = fnToFile.get(t.fnName) ?? null;
    const file = codeMatch?.file ?? null;
    if (!includeInternals && file && isInternalFile(file)) continue;
    if (!includeInternals && !file && fnToFile.size > 0) continue;
    const key = `${t.fnName}|${file ?? ""}|${codeMatch?.line ?? ""}|${t.reason}`;
    grouped.set(key, {
      fn: t.fnName,
      file,
      line: codeMatch?.line ?? null,
      col: codeMatch?.col ?? null,
      reason: t.reason,
      count: t.count,
      kinds: t.kinds,
      tiers: t.tiers,
    });
  }

  const findings = [];
  for (const rec of grouped.values()) {
    const isHighSignal = HIGH_SIGNAL_DEOPT_RE.test(rec.reason);
    if (rec.count < 2 && !isHighSignal) continue;

    const severity =
      rec.count >= 3 || /wrong map|not a Smi|out of bounds/i.test(rec.reason) ? "high" : "medium";
    const score = rec.count * 10 + (isHighSignal ? 5 : 0);
    const tiers = [...rec.tiers];
    const kinds = [...rec.kinds];

    findings.push({
      rule: "deopt-loop",
      severity,
      score,
      file: rec.file,
      line: rec.line,
      col: rec.col,
      fn: rec.fn,
      count: rec.count,
      reason: rec.reason,
      kinds,
      tiers,
      detail: `${rec.fn} deoptimized ${rec.count}x (${kinds.join("/") || "deopt"}${tiers.length ? ` from ${tiers.join("/")}` : ""}): ${rec.reason}`,
    });
  }

  findings.sort((a, b) => b.score - a.score);
  return findings;
}

function isNodeBinary(command) {
  const base = path.basename(command).toLowerCase();
  return (
    base === "node" ||
    base === "node.exe" ||
    path.resolve(command) === path.resolve(process.execPath)
  );
}

/**
 * Run a target command with V8 IC & deopt tracing enabled, parse both the V8 CSV log
 * and `--trace-deopt` output, and return ranked findings.
 */
export function mineV8Deopts(options = {}) {
  const {
    command = process.execPath,
    args = [],
    cwd = process.cwd(),
    rootDir = cwd,
    timeoutMs = 60000,
    includeInternals = false,
  } = options;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "v8-deopt-miner-"));
  const logPath = path.join(tmpDir, "v8.log");

  const v8Flags = [
    "--trace-deopt",
    "--log-ic",
    "--log-deopt",
    "--no-logfile-per-isolate",
    `--logfile=${logPath}`,
  ];

  const t0 = performance.now();
  try {
    let spawnCmd = command;
    let spawnArgs = [...args];
    const env = { ...process.env };

    if (isNodeBinary(command)) {
      spawnArgs = [...v8Flags, ...args];
    } else {
      // Non-node runner (e.g. npm, pnpm, vitest): prepend a node shim to PATH
      // because Node.js disallows --trace-deopt / --log-ic in NODE_OPTIONS.
      const binDir = path.join(tmpDir, "bin");
      fs.mkdirSync(binDir, { recursive: true });
      const shimPath = path.join(binDir, "node");
      const shimScript = [
        "#!/bin/sh",
        `exec "${process.execPath}" --trace-deopt --log-ic --log-deopt --no-logfile-per-isolate "--logfile=${tmpDir}/v8-$$.log" "$@"`,
        "",
      ].join("\n");
      fs.writeFileSync(shimPath, shimScript, { mode: 0o755 });
      env.PATH = `${binDir}${path.delimiter}${env.PATH ?? ""}`;
    }

    const proc = spawnSync(spawnCmd, spawnArgs, {
      cwd,
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 128 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const durationMs = Math.round(performance.now() - t0);
    const combinedOutput = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`;

    // Collect all v8*.log files generated in tmpDir
    const logFiles = fs
      .readdirSync(tmpDir)
      .filter((f) => f.startsWith("v8") && f.endsWith(".log"))
      .map((f) => path.join(tmpDir, f));

    const allMegamorphic = [];
    const allElements = [];
    const allLogDeopts = [];
    const allFnToFile = new Map();
    const rawStats = { codeObjects: 0, icEvents: 0, logDeopts: 0, traceDeopts: 0 };

    for (const lf of logFiles) {
      const logText = fs.readFileSync(lf, "utf8");
      const parsed = parseV8Log(logText, { rootDir, includeInternals });
      allMegamorphic.push(...parsed.megamorphicFindings);
      allElements.push(...parsed.elementsFindings);
      allLogDeopts.push(...parsed.deoptEvents);
      for (const [k, v] of parsed.fnToFile.entries()) {
        if (!allFnToFile.has(k)) allFnToFile.set(k, v);
      }
      rawStats.codeObjects += parsed.rawStats.codeObjects;
      rawStats.icEvents += parsed.rawStats.icEvents;
      rawStats.logDeopts += parsed.rawStats.logDeopts;
    }

    const traceDeopts = parseTraceDeopt(combinedOutput);
    rawStats.traceDeopts = traceDeopts.length;

    const deoptFindings = buildDeoptFindings(
      allLogDeopts,
      traceDeopts,
      allFnToFile,
      includeInternals,
    );

    const findings = [...allMegamorphic, ...deoptFindings, ...allElements].toSorted((a, b) => {
      const sevDiff = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
      if (sevDiff !== 0) return sevDiff;
      return (b.score ?? 0) - (a.score ?? 0);
    });

    const byRule = {};
    const bySeverity = {};
    for (const f of findings) {
      byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
      bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
    }

    return {
      command: [command, ...args].join(" "),
      exitCode: proc.status ?? -1,
      durationMs,
      findings,
      summary: {
        totalFindings: findings.length,
        byRule,
        bySeverity,
      },
      rawStats,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
