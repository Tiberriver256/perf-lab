import fs from "node:fs";
import path from "node:path";
import { analyzeAbortDrops } from "@perf-lab/abort-drop-graph";
import { analyzeRepo } from "@perf-lab/ast-path-profiler";
import { analyzeAsyncWaterfalls } from "@perf-lab/async-waterfall-dag";
import { analyzeBoundaryClones } from "@perf-lab/boundary-clone-sizer";
import { analyzeStarvationSpans } from "@perf-lab/event-loop-starvation";
import { analyzeIoSizing } from "@perf-lab/io-sizing-analyzer";
import { analyzeLockScopes } from "@perf-lab/lock-scope-analyzer";
import { analyzeLoopbackDetours } from "@perf-lab/loopback-detour-detector";
import { scanRegexRedos } from "@perf-lab/perffuzz";
import { analyzePollingStorms } from "@perf-lab/polling-storm-graph";
import { analyzeReactBlastRadius } from "@perf-lab/react-blast-radius";
import { analyzeBundleLeaks } from "@perf-lab/react-bundle-leaks";
import { analyzeEffectCascades } from "@perf-lab/react-effect-cascades";
import { analyzeReactReflows } from "@perf-lab/react-reflow-analyzer";
import { analyzeRenderAmplifiers } from "@perf-lab/react-render-amplifier";
import { analyzeTanstackQueries } from "@perf-lab/tanstack-query-auditor";

const SEVERITY_RANK = { critical: 3, high: 2, medium: 1, low: 0 };

export function detectRepoProfile(rootDir) {
  const absRoot = path.resolve(rootDir);
  const candidateDirs = ["apps", "packages", "plugins", "src", "lib", "server", "client", "web"];
  const include = candidateDirs.filter((d) => fs.existsSync(path.join(absRoot, d)));
  if (include.length === 0) include.push(".");

  let hasReact = false;
  let hasTanstackQuery = false;
  const checkPkg = (pkgPath) => {
    if (!fs.existsSync(pkgPath)) return;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
      if (deps.react || deps["react-dom"]) hasReact = true;
      if (deps["@tanstack/react-query"] || deps["@tanstack/query-core"]) hasTanstackQuery = true;
    } catch {
      // ignore
    }
  };
  checkPkg(path.join(absRoot, "package.json"));
  for (const parent of ["apps", "packages"]) {
    const pDir = path.join(absRoot, parent);
    if (!fs.existsSync(pDir)) continue;
    for (const entry of fs.readdirSync(pDir, { withFileTypes: true })) {
      if (entry.isDirectory()) checkPkg(path.join(pDir, entry.name, "package.json"));
    }
  }

  // Auto-detect common React entrypoints for bundle-leak analysis
  const entryCandidates = [
    "src/main.tsx",
    "src/index.tsx",
    "apps/app/src/main.tsx",
    "apps/web/src/main.tsx",
    "packages/ui/src/index.ts",
  ];
  const detectedEntry = entryCandidates.find((rel) => fs.existsSync(path.join(absRoot, rel))) ?? null;

  return { include, hasReact, hasTanstackQuery, detectedEntry };
}

function normalizeSeverity(sev, score) {
  if (sev === "critical" || sev === "high" || sev === "medium" || sev === "low") return sev;
  if (score >= 95) return "critical";
  if (score >= 82) return "high";
  if (score >= 65) return "medium";
  return "low";
}

function fingerprint(f) {
  return `${f.tool}:${f.rule}:${f.file}:${f.line}`;
}

export const ANALYZER_REGISTRY = [
  { id: "ast-paths", group: "context", description: "Multi-hop loop-to-sink N+1 & sync I/O paths" },
  { id: "regex-redos", group: "context", description: "Catastrophic backtracking ReDoS scanner" },
  { id: "waterfalls", group: "context", description: "Independent sequential awaits & serial async loops" },
  { id: "lock-scope", group: "context", description: "Lock & SQLite transaction scope inflation" },
  { id: "boundary-clones", group: "context", description: "Double-JSON IPC, base64 bloat, hot structuredClone" },
  { id: "abort-drops", group: "context", description: "Dropped AbortSignal before subprocess/network/disk" },
  { id: "loopback-detours", group: "context", description: "N+1 loopback/SDK RPCs & duplicate same-block RPCs" },
  { id: "polling-storms", group: "context", description: "Unbounded setInterval, refetchInterval & fs.watch" },
  { id: "starvation", group: "context", description: "Event-loop starvation & DOM layout thrash spans" },
  { id: "io-sizing", group: "context", description: "Quadratic Buffer.concat, unbounded read-then-slice, unbatched SQLite" },
  { id: "react-blast-radius", group: "react", description: "Context & store subscription fan-out & selector bugs" },
  { id: "react-bundle-leaks", group: "react", description: "node_modules bundle leaks & broken lazy boundaries" },
  { id: "react-effects", group: "react", description: "Unstable effect deps & sync setState cascades" },
  { id: "react-reflow", group: "react", description: "Forced sync DOM reflows, non-passive listeners & CSS transitions" },
  { id: "react-render", group: "react", description: "JSX .map() work amplifiers & Compiler-aware React.memo defeats" },
  { id: "tanstack-query", group: "react", description: "TanStack Query inverted overrides & inline combine" },
];

/**
 * Run all selected perf-lab static analyzers against a repository and return a unified,
 * deduplicated, severity-ranked report.
 */
export function runPerfLabScan(options) {
  const rootDir = path.resolve(options.rootDir);
  const profile = detectRepoProfile(rootDir);
  const include = options.include && options.include.length > 0 ? options.include : profile.include;
  const entry = options.entry ?? profile.detectedEntry;
  const only = options.only && options.only.length > 0 ? new Set(options.only) : null;
  const skip = new Set(options.skip ?? []);
  const groupFilter = options.group ?? null; // "react" | "context" | null

  const shouldRun = (id, group) => {
    if (only && !only.has(id)) return false;
    if (skip.has(id)) return false;
    if (groupFilter && group !== groupFilter) return false;
    if (group === "react" && !only && !profile.hasReact && groupFilter !== "react") return false;
    if (id === "react-bundle-leaks" && !entry) return false;
    return true;
  };

  const runs = [];
  const rawFindings = [];

  const execTool = (id, group, fn) => {
    if (!shouldRun(id, group)) {
      runs.push({ id, group, status: "skipped", ms: 0, count: 0 });
      return;
    }
    const t0 = performance.now();
    try {
      const items = fn();
      const ms = +(performance.now() - t0).toFixed(0);
      runs.push({ id, group, status: "ok", ms, count: items.length });
      rawFindings.push(...items);
    } catch (err) {
      const ms = +(performance.now() - t0).toFixed(0);
      runs.push({ id, group, status: "error", ms, count: 0, error: String(err?.message ?? err) });
    }
  };

  execTool("ast-paths", "context", () => {
    const res = analyzeRepo({ rootDir, include });
    return res.paths
      .filter((p) => p.score >= 95 && p.confidence === "exact")
      .filter((p) => !(p.category === "IO_FS" && /(^|\/)cli\//i.test(p.rootFile)))
      .slice(0, 30)
      .map((p) => ({
        tool: "ast-paths",
        rule: `${p.category.toLowerCase()}-${p.sinkName}`,
        severity: normalizeSeverity(null, p.score >= 120 ? 95 : 85),
        score: p.score,
        file: p.rootFile,
        line: p.rootLine,
        fn: p.rootFn,
        message: `${p.hopCount}-hop loop (depth ${p.totalLoopDepth}) reaches ${p.category}:${p.sinkName}`,
      }));
  });

  execTool("regex-redos", "context", () => {
    const res = scanRegexRedos(rootDir, { include, thresholdMs: 5 });
    return res.findings.map((f) => ({
      tool: "regex-redos",
      rule: "catastrophic-backtracking",
      severity: f.ms >= 50 ? "critical" : "high",
      score: Math.min(100, 85 + Math.round(f.ms / 20)),
      file: f.file,
      line: f.line,
      fn: "<regex>",
      message: `Regex ${f.pattern} took ${f.ms}ms on n=${f.n} (${f.probe})`,
    }));
  });

  execTool("waterfalls", "context", () => {
    const res = analyzeAsyncWaterfalls({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "waterfalls",
      rule: f.kind,
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `${f.kind} (${f.independentCount} independent awaits)`,
    }));
  });

  execTool("lock-scope", "context", () => {
    const res = analyzeLockScopes({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "lock-scope",
      rule: f.crossings[0]?.kind ?? "lock-scope-inflation",
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `Lock \`${f.lockName}\` held across ${f.crossings.map((c) => c.kind).slice(0, 3).join(", ")}`,
    }));
  });

  execTool("boundary-clones", "context", () => {
    const res = analyzeBoundaryClones({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "boundary-clones",
      rule: f.kind,
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `${f.kind}: ${f.snippet}`,
    }));
  });

  execTool("abort-drops", "context", () => {
    const res = analyzeAbortDrops({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "abort-drops",
      rule: `abort-drop-${f.category}`,
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `Drops [${f.availableCarriers.join(",")}] before ${f.sink}`,
    }));
  });

  execTool("loopback-detours", "context", () => {
    const res = analyzeLoopbackDetours({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "loopback-detours",
      rule: f.kind,
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `${f.kind}: ${f.rpc}`,
    }));
  });

  execTool("polling-storms", "context", () => {
    const res = analyzePollingStorms({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "polling-storms",
      rule: f.kind,
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `${f.kind}: ${f.snippet}`,
    }));
  });

  execTool("starvation", "context", () => {
    const res = analyzeStarvationSpans({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "starvation",
      rule: "event-loop-starvation",
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `Sync starvation span (score=${f.score}): ${f.sinks.map((s) => s.sink).slice(0, 4).join(", ")}`,
    }));
  });

  execTool("io-sizing", "context", () => {
    const res = analyzeIoSizing({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "io-sizing",
      rule: f.kind,
      severity: normalizeSeverity(null, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `${f.kind}: ${f.snippet}`,
    }));
  });

  execTool("react-blast-radius", "react", () => {
    const res = analyzeReactBlastRadius({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "react-blast-radius",
      rule: f.kind,
      severity: normalizeSeverity(f.severity, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: `${f.detail} (fanout=${f.fanout})`,
    }));
  });

  execTool("react-bundle-leaks", "react", () => {
    const res = analyzeBundleLeaks({ rootDir, entry });
    return res.findings.map((f) => ({
      tool: "react-bundle-leaks",
      rule: f.kind,
      severity: normalizeSeverity(f.severity, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: "<module>",
      message: f.detail,
    }));
  });

  execTool("react-effects", "react", () => {
    const res = analyzeEffectCascades({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "react-effects",
      rule: f.kind,
      severity: normalizeSeverity(f.severity, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: f.detail,
    }));
  });

  execTool("react-reflow", "react", () => {
    const res = analyzeReactReflows({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "react-reflow",
      rule: f.kind,
      severity: normalizeSeverity(f.severity, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: f.detail,
    }));
  });

  execTool("react-render", "react", () => {
    const res = analyzeRenderAmplifiers({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "react-render",
      rule: f.kind,
      severity: normalizeSeverity(f.severity, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: f.detail,
    }));
  });

  execTool("tanstack-query", "react", () => {
    const res = analyzeTanstackQueries({ rootDir, include });
    return res.findings.map((f) => ({
      tool: "tanstack-query",
      rule: f.kind,
      severity: normalizeSeverity(f.severity, f.score),
      score: f.score,
      file: f.file,
      line: f.line,
      fn: f.fn,
      message: f.detail,
    }));
  });

  // Deduplicate by (file, line, rule) & apply optional baseline filter
  const baselineSet = new Set(options.baselineFingerprints ?? []);
  const seen = new Set();
  const findings = [];
  let baselinedCount = 0;

  for (const f of rawFindings) {
    const fp = fingerprint(f);
    const dedupKey = `${f.file}:${f.line}:${f.rule}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    if (baselineSet.has(fp)) {
      baselinedCount++;
      continue;
    }
    findings.push({ ...f, fingerprint: fp });
  }

  findings.sort((a, b) => (SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]) || (b.score - a.score));

  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of findings) bySeverity[f.severity]++;

  return {
    rootDir,
    profile: { ...profile, include, entry },
    runs,
    summary: {
      totalFindings: findings.length,
      baselinedCount,
      bySeverity,
      totalMs: runs.reduce((s, r) => s + r.ms, 0),
    },
    findings,
  };
}

export function formatSarif(report) {
  const levelMap = { critical: "error", high: "error", medium: "warning", low: "note" };
  const rulesMap = new Map();
  for (const f of report.findings) {
    const ruleId = `${f.tool}/${f.rule}`;
    if (!rulesMap.has(ruleId)) {
      rulesMap.set(ruleId, {
        id: ruleId,
        shortDescription: { text: `${f.tool}: ${f.rule}` },
      });
    }
  }
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "perf-lab",
            version: "0.4.0",
            informationUri: "https://github.com/Tiberriver256/perf-lab",
            rules: [...rulesMap.values()],
          },
        },
        results: report.findings.map((f) => ({
          ruleId: `${f.tool}/${f.rule}`,
          level: levelMap[f.severity] ?? "warning",
          message: { text: `[${f.tool}] ${f.message}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                region: { startLine: Math.max(1, f.line || 1) },
              },
            },
          ],
          partialFingerprints: { primaryLocationLineHash: f.fingerprint },
        })),
      },
    ],
  };
}

export function formatMarkdown(report, limit = 30) {
  const { bySeverity, totalFindings, baselinedCount, totalMs } = report.summary;
  const lines = [
    `# perf-lab Audit Report`,
    ``,
    `- **Root:** \`${report.rootDir}\``,
    `- **Detected stack:** include=\`${report.profile.include.join(",")}\` | React=\`${report.profile.hasReact}\` | TanStack Query=\`${report.profile.hasTanstackQuery}\`${report.profile.entry ? ` | entry=\`${report.profile.entry}\`` : ""}`,
    `- **Findings:** **${totalFindings}** (\`${bySeverity.critical}\` critical, \`${bySeverity.high}\` high, \`${bySeverity.medium}\` medium, \`${bySeverity.low}\` low)${baselinedCount ? ` — ${baselinedCount} baselined` : ""}`,
    `- **Total scan time:** \`${totalMs} ms\``,
    ``,
    `## Top Findings`,
    ``,
    `| # | Severity | Tool | Location | Details |`,
    `| ---: | --- | --- | --- | --- |`,
  ];
  for (const [i, f] of report.findings.slice(0, limit).entries()) {
    const msg = f.message.replace(/\|/g, "\\|").replace(/\n/g, " ");
    lines.push(`| ${i + 1} | **${f.severity.toUpperCase()}** | \`${f.tool}\` | \`${f.file}:${f.line}\` | ${msg} |`);
  }
  return lines.join("\n") + "\n";
}

export function formatText(report, limit = 30) {
  const { bySeverity, totalFindings, baselinedCount, totalMs } = report.summary;
  const lines = [
    `perf-lab scan: ${report.rootDir}`,
    `  include=[${report.profile.include.join(", ")}] react=${report.profile.hasReact} tanstackQuery=${report.profile.hasTanstackQuery} (${totalMs}ms)`,
    `  findings=${totalFindings} (critical=${bySeverity.critical}, high=${bySeverity.high}, medium=${bySeverity.medium}, low=${bySeverity.low})${baselinedCount ? ` baselined=${baselinedCount}` : ""}`,
    "",
  ];
  for (const [i, f] of report.findings.slice(0, limit).entries()) {
    lines.push(`[${i + 1}] [${f.severity.toUpperCase()}] [${f.tool}/${f.rule}] ${f.file}:${f.line} (${f.fn})`);
    lines.push(`    ${f.message}`);
  }
  return lines.join("\n");
}
