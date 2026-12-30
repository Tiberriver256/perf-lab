#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  profileBrowserRoute,
  profileMultiPath,
  profileReactComponent,
  profileTarget,
  scanDirectory,
} from "./index.mjs";

const VALID_MODES = new Set(["auto", "function", "react", "browser-route"]);
const VALID_FORMATS = new Set(["text", "markdown", "json"]);

export function parseArgs(argv) {
  const opts = {
    dir: null,
    file: null,
    exportName: null,
    mode: "auto",
    seed: null,
    smallNs: [16, 32, 64],
    largeN: null,
    maxTargets: 40,
    perTargetTimeoutMs: 15000,
    concurrency: 1,
    skipTrivial: false,
    riskFunnel: false,
    minRiskTier: "medium",
    useTypeChecker: false,
    seedFromTests: false,
    include: [],
    exclude: [],
    includeTests: false,
    testsOnly: false,
    multiPath: false,
    compareChromium: false,
    format: "text",
    bundle: "auto",
    repoRoot: null,
    external: [],
    outProfile: null,
    jsonOut: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--dir" && argv[i + 1]) opts.dir = argv[++i];
    else if (arg === "--file" && argv[i + 1]) opts.file = argv[++i];
    else if (arg === "--export" && argv[i + 1]) opts.exportName = argv[++i];
    else if (arg === "--mode" && argv[i + 1]) opts.mode = argv[++i];
    else if (arg === "--seed" && argv[i + 1]) opts.seed = argv[++i];
    else if (arg === "--small-ns" && argv[i + 1]) {
      opts.smallNs = argv[++i]
        .split(",")
        .map(Number)
        .filter((n) => Number.isFinite(n) && n > 0);
    } else if (arg === "--large-n" && argv[i + 1]) {
      const raw = argv[++i];
      opts.largeN = raw === "auto" ? "auto" : Number(raw);
    } else if (arg === "--max-targets" && argv[i + 1]) {
      opts.maxTargets = Number(argv[++i]);
    } else if (arg === "--concurrency" && argv[i + 1]) {
      opts.concurrency = Math.max(1, Number(argv[++i]));
    } else if (arg === "--skip-trivial") {
      opts.skipTrivial = true;
    } else if (arg === "--include-trivial") {
      opts.skipTrivial = false;
    } else if (arg === "--funnel") {
      opts.riskFunnel = true;
    } else if (arg === "--min-risk" && argv[i + 1]) {
      opts.minRiskTier = argv[++i];
      opts.riskFunnel = true;
    } else if (arg === "--type-checker") {
      opts.useTypeChecker = true;
    } else if (arg === "--seed-from-tests") {
      opts.seedFromTests = true;
    } else if (arg === "--timeout-ms" && argv[i + 1]) {
      opts.perTargetTimeoutMs = Number(argv[++i]);
    } else if (arg === "--include" && argv[i + 1]) {
      opts.include.push(
        ...argv[++i]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (arg === "--exclude" && argv[i + 1]) {
      opts.exclude.push(
        ...argv[++i]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (arg === "--include-tests") opts.includeTests = true;
    else if (arg === "--tests-only") opts.testsOnly = true;
    else if (arg === "--multi-path") opts.multiPath = true;
    else if (arg === "--compare-chromium") opts.compareChromium = true;
    else if (arg === "--format" && argv[i + 1]) opts.format = argv[++i];
    else if (arg === "--bundle") opts.bundle = true;
    else if (arg === "--no-bundle") opts.bundle = false;
    else if (arg === "--repo-root" && argv[i + 1]) opts.repoRoot = argv[++i];
    else if (arg === "--external" && argv[i + 1]) {
      opts.external = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--out" && argv[i + 1]) opts.outProfile = argv[++i];
    else if (arg === "--json" && argv[i + 1]) opts.jsonOut = argv[++i];
  }
  return opts;
}

export function resolveMode(file, mode, compareChromium) {
  if (mode !== "auto") return mode;
  if (compareChromium) return "browser-route";
  if (/\.(tsx|jsx)$/i.test(file)) return "react";
  return "function";
}

function sanitizeForJson(result) {
  const { cpuProfile: _omitCpu, chromium, composed, paths, concolic, ...rest } = result;
  const clean = { ...rest };
  if (concolic) {
    const { scaleProps: _omitFn, ...cleanConcolic } = concolic;
    clean.concolic = cleanConcolic;
  }
  if (chromium) {
    const { profile: _omitBrProf, ...cleanChromium } = chromium;
    clean.chromium = cleanChromium;
  }
  if (composed) {
    const { cpuProfile: _omitCompProf, ...cleanComposed } = composed;
    clean.composed = cleanComposed;
  }
  if (Array.isArray(paths)) {
    clean.paths = paths.map(({ cpuProfile: _omitPathProf, ...p }) => p);
  }
  return clean;
}

function formatHotspotList(hotspots) {
  return (hotspots ?? [])
    .slice(0, 5)
    .map((h) => `${h.fn}${h.location ? ` [${h.location}]` : ""}(${h.pct}%)`)
    .join(", ");
}

export function formatText(result, { resolvedMode, multiPath }) {
  const lines = [];
  lines.push(
    `Target: ${result.filename}#${result.exportName} (mode: ${resolvedMode}${multiPath ? ", multi-path" : ""})`,
  );
  if (result.bundle?.bundled) {
    const kb = result.bundle.bundledKb != null ? `, ${result.bundle.bundledKb} KB` : "";
    lines.push(
      `Bundle: ${result.bundle.moduleCount} modules, ${result.bundle.bundledLoc} LOC${kb}`,
    );
  }
  lines.push(
    `Concolic: ${result.concolic.pathsExplored} paths | cost ${result.concolic.seedCost} -> ${result.concolic.bestCost} (${result.concolic.slowPathGain}x)`,
  );

  if (multiPath) {
    lines.push(
      `Multi-path projection (N=${result.largeN}): CPU=${result.predictedTotalMs}ms/call, Wall=${result.predictedTotalWallMs}ms/call`,
    );
    for (const p of result.paths ?? []) {
      lines.push(
        `  - ${p.label} (weight=${p.weight}): alpha=${p.globalAlpha}, cal=${p.calPerCallMs}ms -> pred=${p.predictedLargeMs}ms`,
      );
    }
    lines.push(`Top projected hotspots: ${formatHotspotList(result.hotspots)}`);
  } else {
    lines.push(
      `Global symbolic alpha: ${result.scaling.globalAlpha} (R^2=${result.scaling.globalR2})`,
    );
    lines.push(
      `Calibration (N=${result.calibration.calN}): ${result.calibration.calPerCallMs}ms/call -> Projected CPU (N=${result.projection.largeN}): ${result.projection.predictedLargeMs}ms/call (${result.projection.effectiveScale}x)`,
    );
    if (
      result.ioBreakdown &&
      (result.ioBreakdown.totalIoOps > 0 || result.ioBreakdown.totalAwaits > 0)
    ) {
      lines.push(
        `I/O Wall-Time (${result.ioBreakdown.ioPattern}): ops=${result.ioBreakdown.totalIoOps}->${result.ioBreakdown.predictedIoOps}, serialDepth=${result.ioBreakdown.serialAwaitDepth}, parallelBatches=${result.ioBreakdown.parallelBatches}, ioAlpha=${result.ioBreakdown.ioAlpha} -> I/O=${result.ioBreakdown.predictedIoWallMs}ms, TotalWall=${result.ioBreakdown.predictedTotalWallMs}ms (wallAlpha=${result.ioBreakdown.wallAlpha})`,
      );
    }
    if (result.comparison) {
      const c = result.comparison;
      const engine =
        result.chromium?.engine ?? (result.chromium?.available ? "chromium-cdp" : "unavailable");
      lines.push(
        `Chromium comparison (${engine}): top1Match=${c.top1Match}, fileCosine=${c.fileCosine}, rolledUpCosine=${c.rolledUpCosine}, latencyRatio=${c.latencyRatio}`,
      );
    }
    lines.push(`Top projected hotspots: ${formatHotspotList(result.projection.hotspots)}`);
  }

  return lines.join("\n");
}

export function formatMarkdown(result, { resolvedMode, multiPath }) {
  const lines = [];
  lines.push(`# Symbolic Profile: \`${result.filename}#${result.exportName}\``);
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Mode | \`${resolvedMode}${multiPath ? " (multi-path)" : ""}\` |`);
  if (result.bundle?.bundled) {
    lines.push(
      `| Bundle | ${result.bundle.moduleCount} modules, ${result.bundle.bundledLoc} LOC |`,
    );
  }
  lines.push(
    `| Concolic Search | ${result.concolic.pathsExplored} paths (cost ${result.concolic.seedCost} -> ${result.concolic.bestCost}, ${result.concolic.slowPathGain}x) |`,
  );

  if (multiPath) {
    lines.push(`| Target N | ${result.largeN} |`);
    lines.push(`| Projected Weighted CPU | ${result.predictedTotalMs} ms/call |`);
    lines.push(`| Projected Weighted Wall | ${result.predictedTotalWallMs} ms/call |`);
    lines.push("");
    lines.push("## Path Breakdown");
    lines.push("");
    lines.push("| Path | Weight | Alpha | Cal (ms) | Projected CPU (ms) |");
    lines.push("| --- | ---: | ---: | ---: | ---: |");
    for (const p of result.paths ?? []) {
      lines.push(
        `| \`${p.label}\` | ${p.weight} | ${p.globalAlpha} | ${p.calPerCallMs} | ${p.predictedLargeMs} |`,
      );
    }
  } else {
    lines.push(
      `| Global Symbolic Alpha | ${result.scaling.globalAlpha} (R^2 = ${result.scaling.globalR2}) |`,
    );
    lines.push(
      `| Calibration (N=${result.calibration.calN}) | ${result.calibration.calPerCallMs} ms/call |`,
    );
    lines.push(
      `| Projected CPU (N=${result.projection.largeN}) | ${result.projection.predictedLargeMs} ms/call (${result.projection.effectiveScale}x) |`,
    );
    if (
      result.ioBreakdown &&
      (result.ioBreakdown.totalIoOps > 0 || result.ioBreakdown.totalAwaits > 0)
    ) {
      lines.push(
        `| I/O Wall-Time (${result.ioBreakdown.ioPattern}) | ${result.ioBreakdown.predictedIoWallMs} ms I/O, ${result.ioBreakdown.predictedTotalWallMs} ms total (wallAlpha=${result.ioBreakdown.wallAlpha}) |`,
      );
    }
  }

  if (result.comparison) {
    const c = result.comparison;
    const engine =
      result.chromium?.engine ?? (result.chromium?.available ? "chromium-cdp" : "unavailable");
    lines.push("");
    lines.push(`## Chromium CDP Comparison (\`${engine}\`)`);
    lines.push("");
    lines.push("| Metric | Value |");
    lines.push("| --- | --- |");
    lines.push(`| Top-1 Match | ${c.top1Match} |`);
    lines.push(`| File Cosine | ${c.fileCosine} |`);
    lines.push(`| Rolled-Up Cosine | ${c.rolledUpCosine} |`);
    lines.push(`| Latency Ratio | ${c.latencyRatio} |`);
    if (c.alphaError != null) {
      lines.push(`| Alpha Error | ${c.alphaError} |`);
    }
  }

  const hotspots = multiPath ? result.hotspots : result.projection.hotspots;
  lines.push("");
  lines.push("## Top Projected Hotspots");
  lines.push("");
  lines.push("| Function | Location | Share |");
  lines.push("| --- | --- | ---: |");
  for (const h of (hotspots ?? []).slice(0, 10)) {
    lines.push(`| \`${h.fn}\` | ${h.location ? `\`${h.location}\`` : "-"} | ${h.pct}% |`);
  }

  return lines.join("\n");
}

export function formatDirectoryText(report) {
  const lines = [];
  lines.push(`Directory Sweep: ${report.dir}`);
  lines.push(
    `Scanned: ${report.filesScanned} files | Discovered: ${report.targetsDiscovered} exports | Profiled: ${report.targetsProfiled} | Failed: ${report.targetsFailed}`,
  );
  lines.push(
    `Summary (N=${report.summary.largeN}): superlinear=${report.summary.superlinearCount}, serialWaterfalls=${report.summary.serialWaterfallCount}, highRisk=${report.summary.highRiskCount}, duration=${report.summary.totalDurationMs}ms`,
  );
  if (report.ranked.length > 0) {
    lines.push("");
    lines.push("Top Ranked Bottlenecks:");
    for (const r of report.ranked.slice(0, 20)) {
      const hotspot = r.topHotspot ? `${r.topHotspot.fn}(${r.topHotspot.pct}%)` : "-";
      const reasons = r.reasons.length > 0 ? ` [${r.reasons.join("; ")}]` : "";
      lines.push(
        `  #${r.rank} [${r.riskTier.toUpperCase()} ${r.riskScore}] ${r.relPath}:${r.line}#${r.exportName} | alpha=${r.globalAlpha} | io=${r.ioPattern}(depth=${r.serialAwaitDepth}) | wall=${r.predictedTotalWallMs}ms cpu=${r.predictedCpuMs}ms | top=${hotspot}${reasons}`,
      );
    }
  }
  if (report.summary.failures.length > 0) {
    lines.push("");
    lines.push(`Failed Targets (${report.summary.failures.length}):`);
    for (const f of report.summary.failures.slice(0, 10)) {
      lines.push(`  - ${f.relPath}:${f.line}#${f.exportName}: ${f.error}`);
    }
  }
  return lines.join("\n");
}

export function formatDirectoryMarkdown(report) {
  const lines = [];
  lines.push(`# Symbolic Directory Sweep: \`${report.dir}\``);
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Files Scanned | ${report.filesScanned} |`);
  lines.push(`| Exports Discovered | ${report.targetsDiscovered} |`);
  lines.push(`| Targets Profiled | ${report.targetsProfiled} |`);
  lines.push(`| Targets Failed | ${report.targetsFailed} |`);
  lines.push(`| Superlinear CPU (>=1.35) | ${report.summary.superlinearCount} |`);
  lines.push(`| Serial I/O Waterfalls | ${report.summary.serialWaterfallCount} |`);
  lines.push(`| Large N | ${report.summary.largeN} |`);
  lines.push("");
  lines.push("## Ranked Bottlenecks");
  lines.push("");
  lines.push(
    "| Rank | Risk | Target | Alpha | I/O Pattern | Projected CPU (ms) | Projected Wall (ms) | Top Hotspot | Reasons |",
  );
  lines.push("| ---: | --- | --- | ---: | --- | ---: | ---: | --- | --- |");
  for (const r of report.ranked.slice(0, 25)) {
    const hotspot = r.topHotspot ? `\`${r.topHotspot.fn}\` (${r.topHotspot.pct}%)` : "-";
    const reasons = r.reasons.length > 0 ? r.reasons.join("; ") : "-";
    lines.push(
      `| ${r.rank} | **${r.riskTier}** (${r.riskScore}) | \`${r.relPath}:${r.line}#${r.exportName}\` | ${r.globalAlpha} | \`${r.ioPattern}\` | ${r.predictedCpuMs} | ${r.predictedTotalWallMs} | ${hotspot} | ${reasons} |`,
    );
  }
  return lines.join("\n");
}

function usageText() {
  return `Usage:
  symbolic-profiler --file <path> --export <name> [options]
  symbolic-profiler --dir <path> [options]

Options:
  --dir <path>            Sweep a directory of JS/TS files and rank exported functions
  --max-targets <n>       Maximum exported functions to profile in --dir mode (default: 40)
  --timeout-ms <ms>       Per-target timeout in --dir mode (default: 15000)
  --include <a,b>         Comma-separated path filters to include in --dir mode
  --exclude <a,b>         Comma-separated path filters to exclude in --dir mode
  --include-tests         Include test/spec files in --dir sweeps (excluded by default)
  --tests-only            Sweep only test/spec files in --dir mode
  --file <path>           Path to JS/TS/JSX/TSX source file
  --export <name>         Exported function or React component name to profile
  --mode <mode>           Execution mode: auto | function | react | browser-route (default: auto)
  --large-n <n|auto>      Target large N to project to, or "auto" for adaptive crossover
  --multi-path            Compose weighted multi-path .cpuprofile (function mode)
  --compare-chromium      Run Chromium CDP comparison on the same IIFE bundle (browser-route mode)
  --format <fmt>          Output format: text | markdown | json (default: text)
  --out <file.cpuprofile> Write projected Chrome DevTools .cpuprofile JSON to file
  --json <file>           Write structured summary report JSON to file
  --seed <json>           Optional initial JSON seed input (auto-synthesized if omitted)
  --small-ns <a,b,c>      Small N calibration points (default: 16,32,64)
  --bundle                Force multi-file esbuild slice bundling (default: auto)
  --no-bundle             Disable multi-file esbuild slice bundling
  --repo-root <dir>       Override auto-detected monorepo root for workspace resolution
  --external <a,b>        Comma-separated module specifiers to keep external
  -h, --help              Show this help text`;
}

export async function runCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help || (!opts.dir && (!opts.file || !opts.exportName))) {
    console.log(usageText());
    return opts.help ? 0 : 1;
  }
  if (!VALID_FORMATS.has(opts.format)) {
    console.error(`Invalid --format "${opts.format}". Expected one of: text, markdown, json.`);
    return 1;
  }
  if (
    opts.largeN !== null &&
    opts.largeN !== "auto" &&
    (!Number.isFinite(opts.largeN) || opts.largeN <= 0)
  ) {
    console.error(`Invalid --large-n "${opts.largeN}". Expected a positive number or "auto".`);
    return 1;
  }

  if (opts.dir) {
    if (!Number.isFinite(opts.maxTargets) || opts.maxTargets < 0) {
      console.error(
        `Invalid --max-targets "${opts.maxTargets}". Expected a non-negative number (0 = all).`,
      );
      return 1;
    }
    const report = await scanDirectory({
      dir: path.resolve(opts.dir),
      ...(opts.repoRoot ? { repoRoot: path.resolve(opts.repoRoot) } : {}),
      largeN: typeof opts.largeN === "number" ? opts.largeN : 200,
      maxTargets: opts.maxTargets,
      concurrency: opts.concurrency,
      skipTrivial: opts.skipTrivial,
      riskFunnel: opts.riskFunnel,
      minRiskTier: opts.minRiskTier,
      useTypeChecker: opts.useTypeChecker,
      seedFromTests: opts.seedFromTests,
      perTargetTimeoutMs: opts.perTargetTimeoutMs,
      include: opts.include.length > 0 ? opts.include : undefined,
      exclude: opts.exclude.length > 0 ? opts.exclude : undefined,
      includeTests: opts.includeTests,
      testsOnly: opts.testsOnly,
      bundle: opts.bundle,
      external: opts.external,
    });
    if (opts.jsonOut) {
      fs.writeFileSync(path.resolve(opts.jsonOut), JSON.stringify(report, null, 2));
    }
    if (opts.format === "json") {
      console.log(JSON.stringify(report, null, 2));
    } else if (opts.format === "markdown") {
      console.log(formatDirectoryMarkdown(report));
    } else {
      console.log(formatDirectoryText(report));
    }
    return 0;
  }

  if (!VALID_MODES.has(opts.mode)) {
    console.error(
      `Invalid --mode "${opts.mode}". Expected one of: auto, function, react, browser-route.`,
    );
    return 1;
  }

  const absFile = path.resolve(opts.file);
  const resolvedMode = resolveMode(absFile, opts.mode, opts.compareChromium);

  if (opts.multiPath && resolvedMode !== "function") {
    console.error(
      `--multi-path is only supported in function mode (resolved mode: ${resolvedMode}).`,
    );
    return 1;
  }

  const commonOpts = {
    file: absFile,
    exportName: opts.exportName,
    smallNs: opts.smallNs,
    ...(opts.largeN !== null ? { largeN: opts.largeN } : {}),
    ...(opts.repoRoot ? { repoRoot: path.resolve(opts.repoRoot) } : {}),
    ...(opts.external.length > 0 ? { external: opts.external } : {}),
  };

  let parsedSeed;
  if (opts.seed !== null) {
    parsedSeed = JSON.parse(opts.seed);
  }

  let result;
  if (resolvedMode === "browser-route") {
    result = await profileBrowserRoute({
      ...commonOpts,
      captureBrowser: opts.compareChromium ? true : false,
      ...(parsedSeed !== undefined ? { initialProps: parsedSeed } : {}),
    });
  } else if (resolvedMode === "react") {
    result = await profileReactComponent({
      ...commonOpts,
      ...(parsedSeed !== undefined ? { initialProps: parsedSeed } : {}),
    });
  } else if (opts.multiPath) {
    result = await profileMultiPath({
      ...commonOpts,
      bundle: opts.bundle,
      ...(parsedSeed !== undefined ? { initialInput: parsedSeed } : {}),
    });
  } else {
    result = await profileTarget({
      ...commonOpts,
      bundle: opts.bundle,
      ...(parsedSeed !== undefined ? { initialInput: parsedSeed } : {}),
    });
  }

  if (opts.outProfile) {
    fs.writeFileSync(path.resolve(opts.outProfile), JSON.stringify(result.cpuProfile, null, 2));
  }
  const summary = sanitizeForJson(result);
  if (opts.jsonOut) {
    fs.writeFileSync(path.resolve(opts.jsonOut), JSON.stringify(summary, null, 2));
  }

  const meta = { resolvedMode, multiPath: opts.multiPath };
  if (opts.format === "json") {
    console.log(JSON.stringify(summary, null, 2));
  } else if (opts.format === "markdown") {
    console.log(formatMarkdown(result, meta));
  } else {
    console.log(formatText(result, meta));
  }

  return 0;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
