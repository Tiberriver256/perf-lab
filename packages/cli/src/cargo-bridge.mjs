import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSidecarAsset } from "./sidecar-downloader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PERF_LAB_ROOT = path.resolve(__dirname, "../../..");

const CARGO_ANALYZER_IDS = ["cargo-build", "cargo-deps", "cargo-ci-cache"];

function commandExists(cmd, args = ["--help"]) {
  const res = spawnSync(cmd, args, { stdio: "ignore", timeout: 4000 });
  return res.status === 0;
}

/**
 * Resolves the zero-bloat Cargo/Rust build-profiling sidecar (`perf-lab-cargo`) without bundling
 * compiled binaries into npm.
 * Resolution order:
 *   1. Explicit `--cargo-bin` or `PERF_LAB_CARGO_BIN`
 *   2. Local perf-lab checkout binary at `<perf-lab>/sidecars/cargo/perf-lab-cargo`
 *   3. Global `perf-lab-cargo` executable on PATH
 *   4. Auto-downloaded native binary from GitHub Releases (`perf-lab-cargo-<os>-<arch>.tar.gz`, when published)
 */
export function resolveCargoSidecar({ cargoBin = null, allowDownload = true } = {}) {
  const explicit = cargoBin || process.env.PERF_LAB_CARGO_BIN || null;
  if (explicit) {
    const absExplicit = path.resolve(explicit);
    if (!fs.existsSync(absExplicit)) {
      return {
        available: false,
        reason: `Configured Cargo sidecar binary does not exist: ${absExplicit}`,
      };
    }
    return {
      available: true,
      cmd: absExplicit,
      prefixArgs: [],
      source: "explicit-bin",
    };
  }

  const localBin = path.join(PERF_LAB_ROOT, "sidecars", "cargo", "perf-lab-cargo");
  if (fs.existsSync(localBin)) {
    return {
      available: true,
      cmd: localBin,
      prefixArgs: [],
      source: "local-sidecar",
    };
  }

  if (commandExists("perf-lab-cargo", ["--help"])) {
    return {
      available: true,
      cmd: "perf-lab-cargo",
      prefixArgs: [],
      source: "path",
    };
  }

  const ext = process.platform === "win32" ? ".exe" : "";
  const nativeAsset = `perf-lab-cargo-${process.platform}-${process.arch}.tar.gz`;
  const nativeChecksums = `sidecar-checksums-${process.platform}-${process.arch}.sha256`;
  const dl = ensureSidecarAsset({
    sidecar: "cargo",
    cacheKey: `cargo-${process.platform}-${process.arch}`,
    assetName: nativeAsset,
    checksumAssetName: nativeChecksums,
    markerRelPath: `perf-lab-cargo${ext}`,
    allowDownload,
  });
  if (dl.available) {
    return {
      available: true,
      cmd: dl.entryPath,
      prefixArgs: [],
      source: dl.source === "cache" ? "release-cache" : "release-downloaded",
    };
  }

  return {
    available: false,
    reason:
      "The optional Cargo build-profiling sidecar (`perf-lab-cargo`) is not installed for this platform. " +
      "Place `perf-lab-cargo` on PATH or set `PERF_LAB_CARGO_BIN=/path/to/perf-lab-cargo`.",
  };
}

function mapCategoryToTool(category) {
  const cat = String(category ?? "").toLowerCase();
  if (cat === "dependencies") return "cargo-deps";
  if (cat === "ci-cache") return "cargo-ci-cache";
  return "cargo-build";
}

function mapSeverity(sev) {
  const s = String(sev ?? "").toUpperCase();
  if (s === "CRITICAL") return { severity: "critical", score: 96 };
  if (s === "HIGH") return { severity: "high", score: 86 };
  if (s === "MEDIUM" || s === "MED") return { severity: "medium", score: 72 };
  return { severity: "low", score: 55 };
}

function normalizeRuleId(rawId) {
  return String(rawId ?? "cargo-check")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function extractRelativeFile(rootDir, check) {
  const absRoot = path.resolve(rootDir);
  const sources = [check.evidence, check.action_cmd, check.title];
  for (const text of sources) {
    if (!text) continue;
    // Match absolute path inside workspace
    const rootPrefix = absRoot.endsWith(path.sep) ? absRoot : `${absRoot}${path.sep}`;
    const idx = text.indexOf(rootPrefix);
    if (idx !== -1) {
      const rest = text.slice(idx + rootPrefix.length);
      const token = rest.split(/[\s,;:)"'`]+/)[0];
      if (token && fs.existsSync(path.join(absRoot, token))) {
        return token.replaceAll("\\", "/");
      }
    }
    // Match relative path like crates/foo/Cargo.toml or .github/workflows/ci.yml
    const relMatch = text.match(
      /(?:\.github\/workflows\/[^\s,;:)"'`]+\.ya?ml|(?:[\w./-]+\/)?Cargo\.toml|\.cargo\/config\.toml)/,
    );
    if (relMatch) {
      const cand = relMatch[0];
      if (fs.existsSync(path.join(absRoot, cand))) {
        return cand.replaceAll("\\", "/");
      }
    }
  }
  return fs.existsSync(path.join(absRoot, "Cargo.toml")) ? "Cargo.toml" : ".";
}

function buildFixText(check) {
  const action = String(check.action_cmd ?? "").trim();
  const snippet = String(check.fix_snippet ?? "")
    .trim()
    .split("\n")
    .slice(0, 3)
    .join(" ");
  if (action && !action.startsWith("Update ")) return action;
  if (snippet) return snippet;
  if (action) return action;
  return String(check.impact ?? "Review Cargo workspace configuration.").trim();
}

/**
 * Invokes `perf-lab-cargo audit <rootDir> --format json` and maps Doctor findings into the
 * unified perf-lab schema across `cargo-build`, `cargo-deps`, and `cargo-ci-cache`.
 */
export function runCargoSidecarScan(options) {
  const resolved = resolveCargoSidecar({
    cargoBin: options.cargoBin ?? null,
    allowDownload: options.allowDownload !== false,
  });

  const requestedIds =
    options.only && options.only.length > 0
      ? CARGO_ANALYZER_IDS.filter((id) => options.only.includes(id))
      : [...CARGO_ANALYZER_IDS];

  if (!resolved.available) {
    return {
      available: false,
      reason: resolved.reason,
      runs: requestedIds.map((id) => ({
        id,
        group: "cargo",
        status: "skipped",
        ms: 0,
        count: 0,
        error: resolved.reason,
      })),
      findings: [],
      healthScore: null,
    };
  }

  const absRoot = path.resolve(options.rootDir);
  const t0 = performance.now();
  const args = [...resolved.prefixArgs, "audit", absRoot, "--format", "json"];
  const stdout = execFileSync(resolved.cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs ?? 120_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const totalMs = +(performance.now() - t0).toFixed(0);

  const parsed = JSON.parse(stdout.trim());

  // Support both native `perf-lab-cargo` JSON (`{ doctor: { checks: [...] } }`) and pre-normalized
  // mock sidecar JSON (`{ runs: [...], findings: [...] }`).
  if (Array.isArray(parsed.findings) && Array.isArray(parsed.runs)) {
    const requestedSet = new Set(requestedIds);
    return {
      available: true,
      source: resolved.source,
      healthScore: parsed.healthScore ?? null,
      runs: parsed.runs.filter((r) => requestedSet.has(r.id)),
      findings: parsed.findings.filter((f) => requestedSet.has(f.tool)),
    };
  }

  const doctor = parsed.doctor ?? {};
  const checks = Array.isArray(doctor.checks) ? doctor.checks : [];
  const requestedSet = new Set(requestedIds);

  const findings = [];
  const countByTool = new Map(requestedIds.map((id) => [id, 0]));

  for (const check of checks) {
    const tool = mapCategoryToTool(check.category);
    if (!requestedSet.has(tool)) continue;

    const { severity, score } = mapSeverity(check.severity);
    const rule = normalizeRuleId(check.id);
    const file = extractRelativeFile(absRoot, check);
    const riskTag = check.risk ? `[risk:${String(check.risk).toLowerCase()}] ` : "";
    const title = String(check.title ?? rule).trim();
    const evidence = String(check.evidence ?? "").trim();
    const message = evidence ? `${riskTag}${title} - ${evidence}` : `${riskTag}${title}`;

    findings.push({
      tool,
      rule,
      severity,
      score,
      file,
      line: 1,
      fn: String(check.category ?? "cargo"),
      message,
      fix: buildFixText(check),
    });
    countByTool.set(tool, (countByTool.get(tool) ?? 0) + 1);
  }

  const perToolMs = requestedIds.length > 0 ? Math.round(totalMs / requestedIds.length) : totalMs;
  const runs = requestedIds.map((id) => ({
    id,
    group: "cargo",
    status: "ok",
    ms: perToolMs,
    count: countByTool.get(id) ?? 0,
  }));

  return {
    available: true,
    source: resolved.source,
    healthScore: typeof doctor.health_score === "number" ? doctor.health_score : null,
    runs,
    findings,
  };
}
