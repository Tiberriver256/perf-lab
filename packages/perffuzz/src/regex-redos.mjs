import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  "dist",
  ".next",
  "build",
  "__tests__",
  "generated",
  "coverage",
  ".git",
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

function walkSourceFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ignoreDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, ignoreDirs, out);
    } else if (
      /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) &&
      !/\.(test|spec|d|stories)\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

function extractRegexesFromFile(filePath, rootDir) {
  const src = fs.readFileSync(filePath, "utf8");
  const lines = src.split("\n");
  const results = [];
  const seen = new Set();
  const reLiteral = /(?:[=(,:[!?&|;]\s*|return\s+)\/((?:[^/\\\r\n]|\\.)+)\/([dgimsuvy]*)/g;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trimStart().startsWith("//") || line.trimStart().startsWith("*")) continue;
    reLiteral.lastIndex = 0;
    let m;
    while ((m = reLiteral.exec(line)) !== null) {
      const pattern = m[1];
      const flags = m[2];
      if (!/[+*?{]/.test(pattern)) continue;
      // Skip trivial whitespace-delimiter split on browser-serialized CSS style properties (`style.transitionProperty.split(/\s*,\s*/)`)
      if (/^\\s\*[,;:]\\s\*$/.test(pattern) && /\bstyle\.\w+\.split\s*\(/.test(line)) continue;
      const quantCount = (pattern.match(/[+*]|\{\d+,/g) ?? []).length;
      if (quantCount < 2 && !(quantCount >= 1 && pattern.includes("|"))) continue;
      const key = `${pattern}/${flags}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        // Preserve sticky `y` flag (it anchors matching at lastIndex=0 and prevents O(N^2) retries!)
        const cleanFlags = flags.replace(/g/g, "");
        const re = new RegExp(pattern, cleanFlags);
        results.push({ file: path.relative(rootDir, filePath), line: i + 1, pattern, flags, re });
      } catch {
        // ignore false positive division expressions
      }
    }
  }
  return results;
}

function buildProbes(pattern, n) {
  const literalMatches = pattern.match(/[a-zA-Z0-9_\-./:=><[\]()$`"'*@#;~|]+/g) ?? [];
  const prefix = literalMatches[0]?.slice(0, 8) ?? "";
  const probes = [
    { label: "spaces+!", str: " ".repeat(n) + "!" },
    { label: "a+!", str: "a".repeat(n) + "!" },
    { label: "a_space+!", str: "a ".repeat(Math.ceil(n / 2)) + "!" },
    { label: "path_slashes", str: "/a".repeat(Math.ceil(n / 2)) + "\n!" },
    { label: "brackets", str: "[a](".repeat(Math.ceil(n / 4)) + "!" },
    { label: "backticks", str: "`a ".repeat(Math.ceil(n / 3)) + "!" },
  ];
  if (prefix) {
    probes.push({ label: `prefix(${prefix})+spaces+!`, str: prefix + " ".repeat(n) + "!" });
    probes.push({ label: `prefix(${prefix})+a+!`, str: prefix + "a".repeat(n) + "!" });
    probes.push({
      label: `rep(${prefix})+!`,
      str: (prefix + " ").repeat(Math.ceil(n / (prefix.length + 1))) + "!",
    });
  }
  return probes;
}

/**
 * Scan a codebase for regex literals that exhibit superlinear / catastrophic backtracking.
 *
 * @param {string} rootDir
 * @param {object} [options]
 * @param {string[]} [options.include=["."]]
 * @param {number[]} [options.sizes=[24, 32]] - Small sizes first to catch exponential ReDoS safely, then polynomial sizes
 * @param {number} [options.polySizes=[200, 1000]]
 * @param {number} [options.thresholdMs=5]
 */
function measureMinMs(re, str, runs = 3, abortBelowMs = 0) {
  let minMs = Infinity;
  for (let i = 0; i < runs; i++) {
    re.lastIndex = 0;
    const t0 = performance.now();
    re.exec(str);
    const ms = performance.now() - t0;
    if (ms < minMs) minMs = ms;
    // Fast bailout: if any run is already below threshold, the minimum cannot meet it
    if (abortBelowMs > 0 && minMs < abortBelowMs) return minMs;
  }
  return minMs;
}

/**
 * Confirm a slow probe is genuine superlinear backtracking rather than a single
 * OS scheduling or CPU-contention pause:
 * 1. Repeat the slow probe `confirmRuns` times and take the minimum duration.
 * 2. Measure the same probe at a smaller input length `nSmall` and verify
 *    superlinear growth (`minAtN / max(minAtSmall, 0.005) >= minGrowthRatio`).
 */
export function verifySuperlinearProbe(
  re,
  pattern,
  probeLabel,
  n,
  thresholdMs,
  { confirmRuns = 3, minGrowthRatio = 2.5 } = {},
) {
  const probeAtN = buildProbes(pattern, n).find((p) => p.label === probeLabel);
  if (!probeAtN) return null;

  const minAtN = measureMinMs(re, probeAtN.str, confirmRuns, thresholdMs);
  if (minAtN < thresholdMs) return null;

  const nSmall = n >= 100 ? Math.max(16, Math.floor(n / 2)) : Math.max(8, n - 4);
  const probeAtSmall = buildProbes(pattern, nSmall).find((p) => p.label === probeLabel);
  if (!probeAtSmall) return null;

  const minAtSmall = measureMinMs(re, probeAtSmall.str, confirmRuns);
  const ratio = minAtN / Math.max(minAtSmall, 0.005);
  if (ratio < minGrowthRatio) return null;

  return {
    n,
    probe: probeLabel,
    ms: +minAtN.toFixed(3),
    nSmall,
    smallMs: +minAtSmall.toFixed(3),
    growthRatio: +ratio.toFixed(2),
  };
}

export function scanRegexRedos(rootDir, options = {}) {
  const absRoot = path.resolve(rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const thresholdMs = options.thresholdMs ?? 5;
  const confirmRuns = options.confirmRuns ?? 3;
  const minGrowthRatio = options.minGrowthRatio ?? 2.5;
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);

  const files = [];
  for (const relDir of include) {
    walkSourceFiles(path.join(absRoot, relDir), ignoreDirs, files);
  }

  const candidates = [];
  for (const f of files) {
    candidates.push(...extractRegexesFromFile(f, absRoot));
  }

  const fileLinesCache = new Map();
  const getInputMaxLenGuard = (relFile, lineNum) => {
    let lines = fileLinesCache.get(relFile);
    if (!lines) {
      try {
        lines = fs.readFileSync(path.join(absRoot, relFile), "utf8").split("\n");
      } catch {
        lines = [];
      }
      fileLinesCache.set(relFile, lines);
    }
    const lookback = lines.slice(Math.max(0, lineNum - 12), lineNum).join("\n");
    const m = lookback.match(/\.\s*length\s*>=?\s*(\d+)/);
    if (m) {
      const limit = Number(m[1]);
      if (limit > 0 && limit <= 500) return limit;
    }
    return Infinity;
  };

  const findings = [];
  for (const c of candidates) {
    const maxLenGuard = getInputMaxLenGuard(c.file, c.line);
    let worst = null;
    // Check small sizes first so exponential patterns don't hang the process,
    // and never probe lengths unreachable due to an explicit `str.length > MAX` guard.
    for (const n of [24, 200, 1000]) {
      if (n > maxLenGuard) continue;
      const probes = buildProbes(c.pattern, n);
      let tripped = false;
      for (const p of probes) {
        c.re.lastIndex = 0;
        const t0 = performance.now();
        c.re.exec(p.str);
        const ms = performance.now() - t0;
        if (ms >= thresholdMs) {
          const verified = verifySuperlinearProbe(c.re, c.pattern, p.label, n, thresholdMs, {
            confirmRuns,
            minGrowthRatio,
          });
          if (verified && (!worst || verified.ms > worst.ms)) {
            worst = verified;
          }
          if (verified && verified.ms >= thresholdMs * 4) {
            tripped = true;
            break;
          }
        }
      }
      if (tripped) break;
    }
    if (worst && worst.ms >= thresholdMs) {
      findings.push({
        file: c.file,
        line: c.line,
        pattern: `/${c.pattern}/${c.flags}`,
        ...worst,
      });
    }
  }

  findings.sort((a, b) => b.ms - a.ms);
  return {
    filesScanned: files.length,
    regexCandidates: candidates.length,
    findings,
  };
}
