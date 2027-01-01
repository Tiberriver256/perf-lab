const BAR_WIDTH = 16;

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0.0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const totalSec = Math.round(sec);
  const mins = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return `${mins}m${String(rem).padStart(2, "0")}s`;
}

function renderBar(done, total) {
  const ratio = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
  const filled = Math.round(ratio * BAR_WIDTH);
  return `${"█".repeat(filled)}${"░".repeat(BAR_WIDTH - filled)}`;
}

function truncateMiddle(str, maxLen = 44) {
  if (!str || str.length <= maxLen) return str ?? "";
  const half = Math.floor((maxLen - 1) / 2);
  return `${str.slice(0, half)}…${str.slice(str.length - (maxLen - 1 - half))}`;
}

/**
 * Create a live progress reporter that writes to `stream` (default: `process.stderr`)
 * so `stdout` stays clean for piping (`--format json`, `--format sarif`, `--format markdown`).
 * Adapts automatically between interactive TTYs (single-line updating bar + ANSI colors)
 * and non-TTY CI/redirected streams (clean milestone lines without `\r` noise).
 */
export function createProgressReporter({ quiet = false, stream = process.stderr } = {}) {
  if (quiet) {
    return {
      isTTY: false,
      startScan() {},
      onStaticProgress() {},
      endStatic() {},
      onSymbolicProgress() {},
      endSymbolic() {},
      notice() {},
      clearLine() {},
    };
  }

  const isTTY = Boolean(stream?.isTTY);
  const useColor = isTTY && !process.env.NO_COLOR;
  const c = {
    bold: (s) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
    dim: (s) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
    cyan: (s) => (useColor ? `\x1b[36m${s}\x1b[0m` : s),
    green: (s) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
    yellow: (s) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
    red: (s) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
  };

  let lineDirty = false;
  let totalPhases = 2;
  let staticStartMs = 0;
  let symbolicStartMs = 0;
  let lastNonTtyLogMs = 0;

  const clearLine = () => {
    if (isTTY && lineDirty) {
      stream.write("\r\x1b[K");
      lineDirty = false;
    }
  };

  const writeLine = (text) => {
    clearLine();
    stream.write(`${text}\n`);
  };

  const writeTransient = (text) => {
    if (!isTTY) return;
    stream.write(`\r\x1b[K${text}`);
    lineDirty = true;
  };

  return {
    isTTY,
    clearLine,
    startScan({
      rootDir,
      include,
      skippedSourceDirs = [],
      hasReact,
      hasDotnet,
      hasPython,
      hasCargo,
      runStatic,
      runSymbolic,
    }) {
      totalPhases = (runStatic ? 1 : 0) + (runSymbolic ? 1 : 0);
      const stack = `include=[${include.join(", ")}]${hasReact ? " · React" : ""}${hasDotnet ? " · .NET" : ""}${hasPython ? " · Python" : ""}${hasCargo ? " · Cargo/Rust" : ""}`;
      writeLine(`${c.bold(c.cyan("perf-lab"))} scanning ${c.bold(rootDir)} ${c.dim(`(${stack})`)}`);
      if (skippedSourceDirs.length > 0) {
        const allDirs = [...include, ...skippedSourceDirs].join(",");
        writeLine(
          `  ${c.yellow("!")} Skipped top-level source dirs not in default include: [${skippedSourceDirs.join(", ")}] (pass --include . or --include ${allDirs} to scan them)`,
        );
      }
      if (isTTY && runSymbolic) {
        writeLine(
          c.dim("  Tip: press Ctrl+C anytime during symbolic profiling to render partial results."),
        );
      }
    },

    onStaticProgress(ev) {
      if (ev.phase === "start") {
        staticStartMs = performance.now();
        writeLine(
          `${c.bold(`Phase 1/${totalPhases}`)} · Static & V8 Bytecode (${ev.total} analyzers)`,
        );
        return;
      }
      if (ev.phase === "tool:start") {
        const elapsed = formatDuration(performance.now() - staticStartMs);
        writeTransient(
          `  [${renderBar(ev.completed, ev.total)}] ${ev.completed}/${ev.total} · ${elapsed} · ${c.cyan(ev.id)}`,
        );
        return;
      }
      if (ev.phase === "tool:done") {
        const now = performance.now();
        const elapsed = formatDuration(now - staticStartMs);
        if (isTTY) {
          writeTransient(
            `  [${renderBar(ev.completed, ev.total)}] ${ev.completed}/${ev.total} · ${elapsed} · ${ev.id} (${ev.count})`,
          );
        } else if (ev.count > 0 && (ev.ms >= 1500 || now - lastNonTtyLogMs >= 4000)) {
          lastNonTtyLogMs = now;
          writeLine(
            `  [${ev.completed}/${ev.total}] ${ev.id}: ${ev.count} ${ev.count === 1 ? "finding" : "findings"} (${formatDuration(ev.ms)})`,
          );
        }
      }
    },

    endStatic(report) {
      const { totalFindings, bySeverity, totalMs } = report.summary;
      const sevSummary = `critical=${bySeverity.critical}, high=${bySeverity.high}, medium=${bySeverity.medium}, low=${bySeverity.low}`;
      writeLine(
        `  ${c.green("✓")} Static pass done in ${c.bold(formatDuration(totalMs))} — ${c.bold(String(totalFindings))} findings (${sevSummary})`,
      );
    },

    onSymbolicProgress(ev) {
      const phaseNum = totalPhases;
      if (ev.phase === "discover") {
        symbolicStartMs = performance.now();
        const parts = [];
        if (ev.targetsFilteredTrivial > 0) {
          parts.push(`${ev.targetsFilteredTrivial} trivial skipped`);
        }
        if (ev.prioritizedCount > 0) {
          parts.push(`${ev.prioritizedCount} hotspot-prioritized`);
        }
        if (ev.concurrency > 1) {
          parts.push(`${ev.concurrency} workers`);
        }
        const detail = parts.length > 0 ? ` · ${parts.join(", ")}` : "";
        const poolLabel =
          ev.targetsFilteredTrivial > 0
            ? `${ev.total} of ${ev.targetsCandidates} candidates (${ev.targetsDiscovered} exports)`
            : `${ev.total} of ${ev.targetsDiscovered} exports`;
        writeLine(
          `${c.bold(`Phase ${phaseNum}/${totalPhases}`)} · Symbolic Profiling (${poolLabel} across ${ev.filesScanned} files${detail})`,
        );
        return;
      }
      if (ev.phase === "target:start") {
        const elapsed = performance.now() - symbolicStartMs;
        const done = ev.index - 1;
        const etaStr =
          done >= 2 && ev.total > done
            ? ` · ETA ~${formatDuration((elapsed / done) * (ev.total - done))}`
            : "";
        const label = truncateMiddle(`${ev.relPath}#${ev.exportName}`, 46);
        writeTransient(
          `  [${renderBar(done, ev.total)}] ${done}/${ev.total} · ${formatDuration(elapsed)}${etaStr} · ${c.cyan(label)}`,
        );
        return;
      }
      if (ev.phase === "target:done") {
        const entry = ev.entry;
        if (entry.isSuperlinear || entry.isSerialWaterfall || entry.riskTier === "critical") {
          const badge = entry.riskTier === "critical" ? c.red("[CRITICAL]") : c.yellow("[HIGH]");
          const detail = entry.isSuperlinear
            ? `α=${entry.globalAlpha.toFixed(2)} (${entry.predictedTotalWallMs.toFixed(1)}ms @ N=${entry.largeN})`
            : `${entry.ioPattern} depth=${entry.serialAwaitDepth} (${entry.predictedTotalWallMs.toFixed(1)}ms @ N=${entry.largeN})`;
          writeLine(`  ${badge} ${entry.relPath}:${entry.line} (${entry.exportName}) · ${detail}`);
        } else if (!isTTY) {
          const milestone = ev.total >= 500 ? 100 : ev.total >= 100 ? 25 : 10;
          if (ev.index % milestone === 0 || ev.index === ev.total) {
            const elapsed = formatDuration(performance.now() - symbolicStartMs);
            writeLine(`  [${ev.index}/${ev.total}] symbolic profiling… (${elapsed})`);
          }
        }
        return;
      }
      if (ev.phase === "target:error") {
        if (!isTTY && ev.timedOut) {
          writeLine(
            `  [${ev.index}/${ev.total}] timeout: ${ev.relPath}#${ev.exportName} (${formatDuration(ev.durationMs)})`,
          );
        }
        return;
      }
      if (ev.phase === "aborted") {
        writeLine(
          `  ${c.yellow("⚡")} Interrupted at ${ev.completed}/${ev.total} symbolic targets (${formatDuration(ev.elapsedMs)}) — rendering partial results…`,
        );
      }
    },

    endSymbolic(sym) {
      const parts = [`${sym.targetsProfiled} profiled`, `${sym.targetsFailed} skipped/failed`];
      if (sym.summary.superlinearCount > 0)
        parts.push(c.red(`${sym.summary.superlinearCount} superlinear`));
      if (sym.summary.serialWaterfallCount > 0)
        parts.push(c.yellow(`${sym.summary.serialWaterfallCount} serial waterfall`));
      const suffix = sym.aborted ? " (partial)" : "";
      writeLine(
        `  ${c.green("✓")} Symbolic pass done${suffix} in ${c.bold(formatDuration(sym.summary.totalDurationMs))} — ${parts.join(", ")}`,
      );
    },

    notice(msg) {
      writeLine(`  ${c.yellow("!")} ${msg}`);
    },
  };
}
