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

function findPythonExecutable(sidecarDir = null) {
  const candidates = [];
  if (sidecarDir) {
    const venvPy =
      process.platform === "win32"
        ? path.join(sidecarDir, ".venv", "Scripts", "python.exe")
        : path.join(sidecarDir, ".venv", "bin", "python");
    if (fs.existsSync(venvPy)) candidates.push(venvPy);
  }
  candidates.push("python3", "python");
  for (const candidate of candidates) {
    if (
      commandExists(candidate, [
        "-c",
        "import sys, tree_sitter, tree_sitter_rust; assert sys.version_info >= (3, 10)",
      ])
    ) {
      return candidate;
    }
  }
  return null;
}

/**
 * Resolves the zero-bloat Rust AST + Z3 symbolic sidecar (`perf-lab-rust`) without bundling
 * sidecar sources or binaries into npm.
 * Resolution order:
 *   1. Explicit `--rust-bin` or `PERF_LAB_RUST_BIN`
 *   2. Local perf-lab checkout under `<perf-lab>/sidecars/rust` via `python3 -m perf_lab_rust`
 *   3. Global `perf-lab-rust` executable on PATH
 *   4. Auto-downloaded stripped standalone binary from GitHub Releases (`perf-lab-rust-<os>-<arch>.tar.gz`, zero Python/pip required)
 *   5. Auto-downloaded portable source fallback from GitHub Releases (`perf-lab-rust.tar.gz`)
 */
export function resolveRustSidecar({ rustBin = null, allowDownload = true } = {}) {
  const explicit = rustBin || process.env.PERF_LAB_RUST_BIN || null;
  if (explicit) {
    const absExplicit = path.resolve(explicit);
    if (!fs.existsSync(absExplicit)) {
      return {
        available: false,
        reason: `Configured Rust sidecar binary does not exist: ${absExplicit}`,
      };
    }
    if (absExplicit.endsWith(".py")) {
      const py = findPythonExecutable();
      if (!py) {
        return {
          available: false,
          reason: "Python 3.10+ with tree-sitter-rust is required to run the Rust sidecar script.",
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

  const sidecarDir = path.join(PERF_LAB_ROOT, "sidecars", "rust");
  const sidecarPkg = path.join(sidecarDir, "perf_lab_rust", "__main__.py");
  if (fs.existsSync(sidecarPkg)) {
    const py = findPythonExecutable(sidecarDir);
    if (py) {
      return {
        available: true,
        cmd: py,
        prefixArgs: ["-m", "perf_lab_rust"],
        env: {
          PYTHONPATH: process.env.PYTHONPATH
            ? `${sidecarDir}${path.delimiter}${process.env.PYTHONPATH}`
            : sidecarDir,
        },
        source: "local-sidecar",
      };
    }
  }

  if (commandExists("perf-lab-rust", ["--help"])) {
    return {
      available: true,
      cmd: "perf-lab-rust",
      prefixArgs: [],
      env: {},
      source: "path",
    };
  }

  // 4. On-demand stripped standalone binary from GitHub Releases (no Python/pip/z3 needed)
  const ext = process.platform === "win32" ? ".exe" : "";
  const nativeAsset = `perf-lab-rust-${process.platform}-${process.arch}.tar.gz`;
  const nativeChecksums = `sidecar-checksums-${process.platform}-${process.arch}.sha256`;
  const nativeDl = ensureSidecarAsset({
    sidecar: "rust",
    cacheKey: `rust-${process.platform}-${process.arch}`,
    assetName: nativeAsset,
    checksumAssetName: nativeChecksums,
    markerRelPath: `perf-lab-rust${ext}`,
    allowDownload,
  });
  if (nativeDl.available) {
    return {
      available: true,
      cmd: nativeDl.entryPath,
      prefixArgs: [],
      env: {},
      source: nativeDl.source === "cache" ? "release-cache" : "release-downloaded",
    };
  }

  // 5. Portable Python source fallback if system Python has tree-sitter-rust installed
  const py = findPythonExecutable();
  if (py) {
    const portableDl = ensureSidecarAsset({
      sidecar: "rust",
      cacheKey: "rust-portable",
      assetName: "perf-lab-rust.tar.gz",
      checksumAssetName: "sidecar-checksums.sha256",
      markerRelPath: path.join("perf_lab_rust", "__main__.py"),
      allowDownload,
    });
    if (portableDl.available) {
      return {
        available: true,
        cmd: py,
        prefixArgs: ["-m", "perf_lab_rust"],
        env: {
          PYTHONPATH: process.env.PYTHONPATH
            ? `${portableDl.dir}${path.delimiter}${process.env.PYTHONPATH}`
            : portableDl.dir,
        },
        source:
          portableDl.source === "cache" ? "release-portable-cache" : "release-portable-downloaded",
      };
    }
  }

  return {
    available: false,
    reason:
      `The Rust sidecar (\`perf-lab-rust\`) could not be resolved or downloaded (${nativeDl.reason || "unavailable"}). ` +
      "Check network access to GitHub Releases, pass `--rust-bin <path>`, or set `PERF_LAB_RUST_BIN`.",
  };
}

/**
 * Invokes the Rust sidecar (`rust-ast` and `rust-symbolic`) and returns parsed runs + findings
 * in the unified perf-lab schema.
 */
export function runRustSidecarScan(options) {
  const resolved = resolveRustSidecar({
    rustBin: options.rustBin ?? null,
    allowDownload: options.allowDownload !== false,
  });

  if (!resolved.available) {
    return {
      available: false,
      reason: resolved.reason,
      runs: [
        {
          id: "rust-ast",
          group: "rust",
          status: "skipped",
          ms: 0,
          count: 0,
          error: resolved.reason,
        },
      ],
      findings: [],
      filesScanned: 0,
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

  const rustOnly = (options.only ?? []).filter((id) => id.startsWith("rust-"));
  if (rustOnly.length > 0) {
    args.push("--only", rustOnly.join(","));
  }

  const rustSkip = (options.skip ?? []).filter((id) => id.startsWith("rust-"));
  if (rustSkip.length > 0) {
    args.push("--skip", rustSkip.join(","));
  }

  if (options.rustSymbolic === false) {
    args.push("--no-symbolic");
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
    filesScanned: parsed.filesScanned ?? 0,
    runs: Array.isArray(parsed.runs) ? parsed.runs : [],
    findings: Array.isArray(parsed.findings) ? parsed.findings : [],
  };
}
