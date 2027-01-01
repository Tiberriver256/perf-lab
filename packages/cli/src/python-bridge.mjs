import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSidecarAsset } from "./sidecar-downloader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PERF_LAB_ROOT = path.resolve(__dirname, "../../..");

function commandExists(cmd, args = ["--version"]) {
  const res = spawnSync(cmd, args, { stdio: "ignore", timeout: 4000 });
  return res.status === 0;
}

function findPythonExecutable() {
  for (const candidate of ["python3", "python"]) {
    if (commandExists(candidate, ["-c", "import sys; assert sys.version_info >= (3, 10)"])) {
      return candidate;
    }
  }
  return null;
}

/**
 * Resolves the zero-bloat Python sidecar without bundling Python sources into npm.
 * Resolution order:
 *   1. Explicit `--python-bin` or `PERF_LAB_PYTHON_BIN`
 *   2. Local perf-lab checkout under `<perf-lab>/sidecars/python` via `python3 -m perf_lab_python`
 *   3. Global `perf-lab-python` executable on PATH (e.g. `pipx install` / `uv tool install`)
 *   4. Auto-downloaded pure-stdlib archive from GitHub Releases (`perf-lab-python.tar.gz`, ~90 KiB)
 */
export function resolvePythonSidecar({ pythonBin = null, allowDownload = true } = {}) {
  const explicit = pythonBin || process.env.PERF_LAB_PYTHON_BIN || null;
  if (explicit) {
    const absExplicit = path.resolve(explicit);
    if (!fs.existsSync(absExplicit)) {
      return {
        available: false,
        reason: `Configured Python sidecar binary does not exist: ${absExplicit}`,
      };
    }
    if (absExplicit.endsWith(".py")) {
      const py = findPythonExecutable();
      if (!py) {
        return {
          available: false,
          reason: "Python 3.10+ is required to run the Python sidecar script.",
        };
      }
      return {
        available: true,
        cmd: py,
        prefixArgs: [absExplicit],
        env: {},
        source: "explicit-script",
      };
    }
    return {
      available: true,
      cmd: absExplicit,
      prefixArgs: [],
      env: {},
      source: "explicit-bin",
    };
  }

  // 2. Local perf-lab checkout sidecar (excluded from npm tarball via package.json "files")
  const sidecarDir = path.join(PERF_LAB_ROOT, "sidecars", "python");
  const sidecarPkg = path.join(sidecarDir, "perf_lab_python", "__main__.py");
  if (fs.existsSync(sidecarPkg)) {
    const py = findPythonExecutable();
    if (py) {
      return {
        available: true,
        cmd: py,
        prefixArgs: ["-m", "perf_lab_python"],
        env: {
          PYTHONPATH: process.env.PYTHONPATH
            ? `${sidecarDir}${path.delimiter}${process.env.PYTHONPATH}`
            : sidecarDir,
        },
        source: "local-sidecar",
      };
    }
  }

  // 3. Globally installed `perf-lab-python` on PATH
  if (commandExists("perf-lab-python", ["--help"])) {
    return {
      available: true,
      cmd: "perf-lab-python",
      prefixArgs: [],
      env: {},
      source: "path",
    };
  }

  // 4. On-demand pure-stdlib archive from GitHub Releases (~90 KiB, zero pip deps)
  const py = findPythonExecutable();
  if (py) {
    const dl = ensureSidecarAsset({
      sidecar: "python",
      cacheKey: "python",
      assetName: "perf-lab-python.tar.gz",
      checksumAssetName: "sidecar-checksums.sha256",
      markerRelPath: path.join("perf_lab_python", "__main__.py"),
      allowDownload,
    });
    if (dl.available) {
      return {
        available: true,
        cmd: py,
        prefixArgs: ["-m", "perf_lab_python"],
        env: {
          PYTHONPATH: process.env.PYTHONPATH
            ? `${dl.dir}${path.delimiter}${process.env.PYTHONPATH}`
            : dl.dir,
        },
        source: dl.source === "cache" ? "release-cache" : "release-downloaded",
      };
    }
    return {
      available: false,
      reason:
        `The Python sidecar (\`perf-lab-python\`) could not be resolved or downloaded (${dl.reason || "unavailable"}). ` +
        "Check network access to GitHub Releases or set `PERF_LAB_PYTHON_BIN`.",
    };
  }

  return {
    available: false,
    reason:
      "Python 3.10+ is required to run the Python sidecar (`perf-lab-python`). " +
      "Install Python 3.10+ or set `PERF_LAB_PYTHON_BIN`.",
  };
}

/**
 * Invokes the Python sidecar (`python-ast`, `python-bytecode`, and optionally `python-symbolic`)
 * and returns parsed runs + findings in the unified perf-lab schema.
 */
export function runPythonSidecarScan(options) {
  const resolved = resolvePythonSidecar({
    pythonBin: options.pythonBin ?? null,
    allowDownload: options.allowDownload !== false,
  });

  if (!resolved.available) {
    return {
      available: false,
      reason: resolved.reason,
      runs: [
        {
          id: "python-ast",
          group: "python",
          status: "skipped",
          ms: 0,
          count: 0,
          error: resolved.reason,
        },
      ],
      findings: [],
      filesScanned: 0,
      symbolicTargets: [],
    };
  }

  const args = [...resolved.prefixArgs, "scan", "--root", path.resolve(options.rootDir)];

  if (
    options.include &&
    options.include.length > 0 &&
    !(options.include.length === 1 && options.include[0] === ".")
  ) {
    args.push("--include", options.include.join(","));
  }

  const pyOnly = (options.only ?? []).filter((id) => id.startsWith("python-"));
  if (pyOnly.length > 0) {
    args.push("--only", pyOnly.join(","));
  }

  const pySkip = (options.skip ?? []).filter((id) => id.startsWith("python-"));
  if (pySkip.length > 0) {
    args.push("--skip", pySkip.join(","));
  }

  if (options.pythonBytecode === false) {
    args.push("--no-bytecode");
  }

  if (options.pythonSymbolic) {
    args.push("--symbolic");
  }

  if (options.includeTests) {
    args.push("--include-tests");
  }
  if (options.testsOnly) {
    args.push("--tests-only");
  }

  const stdout = execFileSync(resolved.cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs ?? 180_000,
    env: { ...process.env, ...resolved.env },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const parsed = JSON.parse(stdout.trim());
  return {
    available: true,
    source: resolved.source,
    pythonVersion: parsed.pythonVersion ?? null,
    filesScanned: parsed.filesScanned ?? 0,
    runs: Array.isArray(parsed.runs) ? parsed.runs : [],
    findings: Array.isArray(parsed.findings) ? parsed.findings : [],
    symbolicTargets: Array.isArray(parsed.symbolicTargets) ? parsed.symbolicTargets : [],
  };
}
