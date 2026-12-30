import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOOK_PATH = fileURLToPath(new URL("./seed-capture-hook.mjs", import.meta.url));

function detectNodeTestConditions(startDir) {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 6; i++) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const raw = fs.readFileSync(pkgPath, "utf8");
        if (/"source"\s*:\s*"\.\/src\//.test(raw) || /--conditions[=\s]+source/.test(raw)) {
          return ["--conditions=source"];
        }
      } catch {
        // ignore
      }
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [];
}

/**
 * Stage 2b: Test-Seeded Capture-and-Scale Runner.
 *
 * Runs an existing test file (or test command) with a lightweight Node module hook
 * (`seed-capture-hook.mjs`) that intercepts real calls to target exports / class methods
 * inside the live test process — capturing genuine, domain-valid `(thisArg, args)`
 * (including WeakSet-branded contracts, private `#field` instances, and bootstrapped
 * DI/World graphs) and measuring real parametric scaling right on those live instances.
 *
 * Zero modifications to the target repository.
 */
export async function captureAndProfileFromTests({
  testFile,
  targets,
  cwd = null,
  timeoutMs = 20000,
  largeN = 200,
  smallNs = [8, 16, 32, 64],
  nodeArgs = [],
} = {}) {
  if (!testFile || !Array.isArray(targets) || targets.length === 0) {
    return { ok: false, captured: [], error: "testFile and non-empty targets are required" };
  }
  const absTestFile = path.resolve(testFile);
  const workDir = cwd ? path.resolve(cwd) : path.dirname(absTestFile);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-seed-"));
  const outFile = path.join(tmpDir, "captured.json");
  const specFile = path.join(tmpDir, "targets.json");

  const normalizedTargets = targets.map((t) => ({
    file: path.resolve(t.file),
    exportName: t.exportName,
    relPath: t.relPath ?? path.basename(t.file),
  }));
  fs.writeFileSync(
    specFile,
    JSON.stringify({
      targets: normalizedTargets,
      largeN,
      smallNs,
    }),
    "utf8",
  );

  const autoConditions = nodeArgs.some((a) => a.includes("--conditions"))
    ? []
    : detectNodeTestConditions(workDir);
  const args = [
    "--import",
    HOOK_PATH,
    ...autoConditions,
    ...nodeArgs,
    "--test",
    absTestFile,
  ];

  const env = {
    ...process.env,
    PERF_LAB_SEED_SPEC: specFile,
    PERF_LAB_SEED_OUT: outFile,
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_TAP;

  const t0 = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    let stderrBuf = "";
    const child = spawn(process.execPath, args, {
      cwd: workDir,
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr?.on("data", (chunk) => {
      if (stderrBuf.length < 4000) stderrBuf += String(chunk);
    });

    const finish = (timedOut, exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let captured = [];
      try {
        if (fs.existsSync(outFile)) {
          const parsed = JSON.parse(fs.readFileSync(outFile, "utf8"));
          if (Array.isArray(parsed)) captured = parsed;
        }
      } catch {
        // ignore partial write
      }
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
      resolve({
        ok: captured.length > 0,
        timedOut,
        exitCode,
        captured,
        durationMs: +(performance.now() - t0).toFixed(1),
        ...(captured.length === 0 && stderrBuf ? { stderr: stderrBuf.slice(0, 600) } : {}),
      });
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(true, null);
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    child.on("error", () => finish(false, -1));
    child.on("exit", (code) => finish(false, code));
  });
}
