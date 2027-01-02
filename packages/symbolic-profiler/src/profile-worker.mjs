import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeBottleneckRiskScore } from "./directory-scanner.mjs";
import { profileTarget } from "./index.mjs";

// Prevent any child process spawned by a profiled target from inheriting the
// worker's IPC channel fd and writing non-JSON output into parent parseChannelMessages.
delete process.env.NODE_CHANNEL_FD;
delete process.env.NODE_CHANNEL_SERIALIZATION_MODE;

// Isolate each worker's cwd inside an empty temp dir so no target can ever mutate the host repo.
let workerSandboxDir = null;
function cleanupWorkerSandbox() {
  if (!workerSandboxDir) return;
  const dir = workerSandboxDir;
  workerSandboxDir = null;
  try {
    process.chdir(os.tmpdir());
  } catch {
    // ignore chdir errors
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}
try {
  workerSandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-worker-cwd-"));
  process.chdir(workerSandboxDir);
  process.once("exit", cleanupWorkerSandbox);
  process.once("disconnect", cleanupWorkerSandbox);
  process.once("SIGTERM", () => {
    cleanupWorkerSandbox();
    process.exit(0);
  });
  process.once("SIGINT", () => {
    cleanupWorkerSandbox();
    process.exit(0);
  });
} catch {
  // ignore chdir errors
}

const swallowAsyncError = () => {
  // Isolate fire-and-forget async rejections or timer errors spawned by target code.
};
process.on("unhandledRejection", swallowAsyncError);
process.on("uncaughtException", swallowAsyncError);

process.on("message", async (msg) => {
  if (!msg || msg.type !== "profile") return;
  const { id, target, options } = msg;
  const t0 = performance.now();
  try {
    const result = await profileTarget({
      file: target.file,
      exportName: target.exportName,
      repoRoot: options.repoRoot,
      platform: options.platform,
      bundle: options.bundle,
      reuseFileBundle: true,
      fastSweep: options.fastSweep !== false,
      external: options.external,
      smallNs: options.smallNs,
      largeN: options.largeN,
      maxSteps: options.maxSteps,
      calibrationDurationMs: options.calibrationDurationMs,
      checkerInferred: target.checkerInferred ?? null,
      checkerCtorInferred: target.checkerCtorInferred ?? null,
      detectors: Boolean(options.detectors),
    });

    const risk = computeBottleneckRiskScore(result);
    const hotspots = (result.projection?.hotspots ?? []).slice(0, 5);
    const entry = {
      rank: 0,
      file: target.file,
      relPath: target.relPath,
      exportName: target.exportName,
      line: target.line,
      isAsync: target.isAsync,
      complexityScore: target.complexityScore ?? 0,
      riskScore: risk.riskScore,
      riskTier: risk.riskTier,
      isSuperlinear: risk.isSuperlinear,
      isSerialWaterfall: risk.isSerialWaterfall,
      reasons: risk.reasons,
      globalAlpha: Number(result.scaling?.globalAlpha ?? 0),
      globalR2: Number(result.scaling?.globalR2 ?? 0),
      ioPattern: result.ioBreakdown?.ioPattern ?? "none",
      ioAlpha: Number(result.ioBreakdown?.ioAlpha ?? 0),
      serialAwaitDepth: Number(result.ioBreakdown?.serialAwaitDepth ?? 0),
      totalIoOps: Number(result.ioBreakdown?.totalIoOps ?? 0),
      predictedCpuMs: +risk.predictedCpuMs.toFixed(4),
      predictedIoWallMs: +risk.predictedIoWallMs.toFixed(4),
      predictedTotalWallMs: +risk.predictedTotalWallMs.toFixed(4),
      wallAlpha: Number(result.projection?.wallAlpha ?? result.ioBreakdown?.wallAlpha ?? 0),
      calN: result.calibration?.calN ?? options.smallNs[options.smallNs.length - 1],
      largeN: result.projection?.largeN ?? options.largeN,
      topHotspot: hotspots[0] ?? null,
      hotspots,
      pathsExplored: result.concolic?.pathsExplored ?? 0,
      slowPathGain: result.concolic?.slowPathGain ?? 0,
      detectorFindings: result.detectorFindings ?? [],
      durationMs: +(performance.now() - t0).toFixed(1),
    };
    process.send?.({ id, ok: true, entry });
  } catch (err) {
    let errText = "Unknown error";
    try {
      const m = err?.message;
      errText = m != null ? String(m) : String(err);
    } catch {
      try {
        errText = String(err);
      } catch {
        errText = "Unknown error";
      }
    }
    process.send?.({
      id,
      ok: false,
      error: errText,
      durationMs: +(performance.now() - t0).toFixed(1),
    });
  }
});
