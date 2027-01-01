import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSidecarAsset } from "./sidecar-downloader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PERF_LAB_ROOT = path.resolve(__dirname, "../../..");

const DOTNET_ROOT_MARKERS = new Set([
  "Directory.Build.props",
  "Directory.Build.targets",
  "Directory.Packages.props",
  "global.json",
]);

const PYTHON_ROOT_MARKERS = new Set([
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "requirements.txt",
  "Pipfile",
  "poetry.lock",
  "uv.lock",
]);

const CARGO_ROOT_MARKERS = new Set(["Cargo.toml", "Cargo.lock", "rust-toolchain.toml"]);

const SKIP_DIRS = new Set([
  ".git",
  ".vs",
  ".vscode",
  ".venv",
  "venv",
  "__pycache__",
  "node_modules",
  "target",
  "bin",
  "obj",
  "dist",
  "dist-pack",
  "artifacts",
  "TestResults",
  "eng",
  "docs",
  "tools",
]);

/**
 * Fast shallow detection of .NET/C#, Python, Cargo/Rust, and JS/TS ecosystems in `rootDir`.
 * Avoids traversing deep trees so CLI startup stays <10ms even on giant monorepos.
 */
export function detectLanguageEcosystems(rootDir) {
  const absRoot = path.resolve(rootDir);
  let hasDotnet = false;
  let hasPython = false;
  let hasCargo = false;
  let hasJsTs = false;

  const inspectDir = (dir, depth) => {
    if (hasDotnet && hasPython && hasCargo && hasJsTs) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const subdirs = [];
    for (const entry of entries) {
      const name = entry.name;
      if (entry.isDirectory()) {
        if (depth < 2 && !SKIP_DIRS.has(name) && !name.startsWith(".")) {
          subdirs.push(path.join(dir, name));
        }
        continue;
      }

      if (!hasDotnet) {
        if (
          DOTNET_ROOT_MARKERS.has(name) ||
          name.endsWith(".sln") ||
          name.endsWith(".slnx") ||
          name.endsWith(".csproj") ||
          name.endsWith(".cs")
        ) {
          hasDotnet = true;
        }
      }

      if (!hasPython) {
        if (PYTHON_ROOT_MARKERS.has(name) || name.endsWith(".py")) {
          hasPython = true;
        }
      }

      if (!hasCargo) {
        if (CARGO_ROOT_MARKERS.has(name) || name.endsWith(".rs")) {
          hasCargo = true;
        }
      }

      if (!hasJsTs) {
        if (
          name === "package.json" ||
          name === "tsconfig.json" ||
          name.endsWith(".ts") ||
          name.endsWith(".tsx") ||
          name.endsWith(".js") ||
          name.endsWith(".jsx") ||
          name.endsWith(".mjs") ||
          name.endsWith(".cjs")
        ) {
          hasJsTs = true;
        }
      }
    }

    if (hasDotnet && hasPython && hasCargo && hasJsTs) return;
    for (const sub of subdirs) {
      inspectDir(sub, depth + 1);
      if (hasDotnet && hasPython && hasCargo && hasJsTs) return;
    }
  };

  inspectDir(absRoot, 0);
  return { hasDotnet, hasPython, hasCargo, hasJsTs };
}

function commandExists(cmd) {
  const res = spawnSync(cmd, ["--version"], { stdio: "ignore", timeout: 4000 });
  return res.status === 0;
}

function getCacheBinaryPath() {
  const ext = process.platform === "win32" ? ".exe" : "";
  const cacheRoot =
    process.env.XDG_CACHE_HOME ||
    path.join(os.homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache");
  return path.join(cacheRoot, "perf-lab", "dotnet", `perf-lab-dotnet${ext}`);
}

/**
 * Resolves the zero-bloat .NET sidecar binary without bundling .NET assemblies into npm.
 * Resolution order:
 *   1. Explicit `--dotnet-bin` or `PERF_LAB_DOTNET_BIN`
 *   2. Local source checkout under `<perf-lab>/sidecars/dotnet/PerfLab.DotNet` (auto-built once)
 *   3. Global `perf-lab-dotnet` executable on PATH (or legacy cache binary)
 *   4. Auto-downloaded stripped NativeAOT binary from GitHub Releases (`perf-lab-dotnet-<os>-<arch>.tar.gz`, zero .NET SDK required)
 *   5. Auto-downloaded portable `net8.0` fallback from GitHub Releases (`perf-lab-dotnet-portable.tar.gz`, requires `dotnet`)
 */
export function resolveDotnetSidecar({
  dotnetBin = null,
  allowBuild = true,
  allowDownload = true,
} = {}) {
  const explicit = dotnetBin || process.env.PERF_LAB_DOTNET_BIN || null;
  if (explicit) {
    const absExplicit = path.resolve(explicit);
    if (!fs.existsSync(absExplicit)) {
      return {
        available: false,
        reason: `Configured .NET sidecar binary does not exist: ${absExplicit}`,
      };
    }
    if (absExplicit.endsWith(".dll")) {
      return { available: true, cmd: "dotnet", prefixArgs: [absExplicit], source: "explicit-dll" };
    }
    return { available: true, cmd: absExplicit, prefixArgs: [], source: "explicit-bin" };
  }

  // 2. Local perf-lab checkout sidecar (excluded from npm tarball via package.json "files")
  const sidecarProj = path.join(
    PERF_LAB_ROOT,
    "sidecars",
    "dotnet",
    "PerfLab.DotNet",
    "PerfLab.DotNet.csproj",
  );
  const builtDll = path.join(
    PERF_LAB_ROOT,
    "sidecars",
    "dotnet",
    "PerfLab.DotNet",
    "bin",
    "Release",
    "net8.0",
    "perf-lab-dotnet.dll",
  );

  if (fs.existsSync(builtDll) && commandExists("dotnet")) {
    return { available: true, cmd: "dotnet", prefixArgs: [builtDll], source: "local-sidecar-dll" };
  }

  if (allowBuild && fs.existsSync(sidecarProj) && commandExists("dotnet")) {
    const build = spawnSync(
      "dotnet",
      ["build", sidecarProj, "-c", "Release", "--nologo", "-v", "quiet"],
      { encoding: "utf8", timeout: 120_000 },
    );
    if (build.status === 0 && fs.existsSync(builtDll)) {
      return {
        available: true,
        cmd: "dotnet",
        prefixArgs: [builtDll],
        source: "local-sidecar-built",
      };
    }
  }

  // 3. Legacy cached binary or globally installed `perf-lab-dotnet` on PATH
  const cachedBin = getCacheBinaryPath();
  if (fs.existsSync(cachedBin)) {
    return { available: true, cmd: cachedBin, prefixArgs: [], source: "cache" };
  }

  if (commandExists("perf-lab-dotnet")) {
    return { available: true, cmd: "perf-lab-dotnet", prefixArgs: [], source: "path" };
  }

  // 4. On-demand stripped NativeAOT binary from GitHub Releases (no .NET runtime needed)
  const ext = process.platform === "win32" ? ".exe" : "";
  const isMusl =
    process.platform === "linux" &&
    (fs.existsSync("/etc/alpine-release") ||
      (typeof process.report?.getReport === "function" &&
        !process.report.getReport()?.header?.glibcVersionRuntime));
  const nativePlatform = isMusl ? "linux-musl" : process.platform;
  const nativeAsset = `perf-lab-dotnet-${nativePlatform}-${process.arch}.tar.gz`;
  const nativeChecksums = `sidecar-checksums-${nativePlatform}-${process.arch}.sha256`;
  const nativeDl = ensureSidecarAsset({
    sidecar: "dotnet",
    cacheKey: `dotnet-${nativePlatform}-${process.arch}`,
    assetName: nativeAsset,
    checksumAssetName: nativeChecksums,
    markerRelPath: `perf-lab-dotnet${ext}`,
    allowDownload,
  });
  if (nativeDl.available) {
    return {
      available: true,
      cmd: nativeDl.entryPath,
      prefixArgs: [],
      source: nativeDl.source === "cache" ? "release-cache" : "release-downloaded",
    };
  }

  // 5. Cross-platform portable fallback from GitHub Releases (runs via `dotnet perf-lab-dotnet.dll`)
  if (commandExists("dotnet")) {
    const portableDl = ensureSidecarAsset({
      sidecar: "dotnet",
      cacheKey: "dotnet-portable",
      assetName: "perf-lab-dotnet-portable.tar.gz",
      checksumAssetName: "sidecar-checksums.sha256",
      markerRelPath: "perf-lab-dotnet.dll",
      allowDownload,
    });
    if (portableDl.available) {
      return {
        available: true,
        cmd: "dotnet",
        prefixArgs: [portableDl.entryPath],
        source:
          portableDl.source === "cache" ? "release-portable-cache" : "release-portable-downloaded",
      };
    }
  }

  return {
    available: false,
    reason:
      `The .NET sidecar (\`perf-lab-dotnet\`) could not be resolved or downloaded (${nativeDl.reason || "unavailable"}). ` +
      "Check network access to GitHub Releases, set `PERF_LAB_DOTNET_BIN`, or pass `--dotnet-bin <path>`.",
  };
}

/**
 * Invokes the .NET sidecar (`dotnet-roslyn`, `dotnet-il`, and optionally `dotnet-symbolic`)
 * and returns parsed runs + findings in the unified perf-lab schema.
 */
export function runDotnetSidecarScan(options) {
  const resolved = resolveDotnetSidecar({
    dotnetBin: options.dotnetBin ?? null,
    allowBuild: options.allowBuild !== false,
    allowDownload: options.allowDownload !== false,
  });

  if (!resolved.available) {
    return {
      available: false,
      reason: resolved.reason,
      runs: [
        {
          id: "dotnet-roslyn",
          group: "dotnet",
          status: "skipped",
          ms: 0,
          count: 0,
          error: resolved.reason,
        },
      ],
      findings: [],
      filesScanned: 0,
      assembliesScanned: 0,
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

  const dotnetOnly = (options.only ?? []).filter((id) => id.startsWith("dotnet-"));
  if (dotnetOnly.length > 0) {
    args.push("--only", dotnetOnly.join(","));
  }

  const dotnetSkip = (options.skip ?? []).filter((id) => id.startsWith("dotnet-"));
  if (dotnetSkip.length > 0) {
    args.push("--skip", dotnetSkip.join(","));
  }

  if (options.dotnetIl === false) {
    args.push("--no-il");
  }

  if (options.dotnetAssemblies && options.dotnetAssemblies.length > 0) {
    for (const asm of options.dotnetAssemblies) {
      args.push("--assembly", asm);
    }
  }

  if (options.dotnetSymbolic) {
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
    stdio: ["ignore", "pipe", "pipe"],
  });

  const parsed = JSON.parse(stdout.trim());
  return {
    available: true,
    source: resolved.source,
    dotnetVersion: parsed.dotnetVersion ?? null,
    filesScanned: parsed.filesScanned ?? 0,
    assembliesScanned: parsed.assembliesScanned ?? 0,
    runs: Array.isArray(parsed.runs) ? parsed.runs : [],
    findings: Array.isArray(parsed.findings) ? parsed.findings : [],
    symbolicTargets: Array.isArray(parsed.symbolicTargets) ? parsed.symbolicTargets : [],
  };
}
