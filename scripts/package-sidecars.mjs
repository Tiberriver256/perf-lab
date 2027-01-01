#!/usr/bin/env node
/**
 * Builds and packages zero-npm-bloat sidecar release archives into `dist-sidecars/`
 * for attachment to GitHub Releases.
 *
 * Modes:
 *   --mode=portable       Cross-platform archives (perf-lab-python.tar.gz, perf-lab-rust.tar.gz,
 *                         perf-lab-dotnet-portable.tar.gz) + sidecar-checksums.sha256
 *   --mode=native-dotnet  Stripped .NET NativeAOT single-file binary for current OS+arch:
 *                         perf-lab-dotnet-<platform>-<arch>.tar.gz
 *   --mode=native-rust    Stripped standalone single-file binary for current OS+arch (PyInstaller):
 *                         perf-lab-rust-<platform>-<arch>.tar.gz
 *   --mode=native         Both native-dotnet and native-rust (plus optional native perf-lab-cargo)
 *                         and per-platform checksum manifest sidecar-checksums-<platform>-<arch>.sha256
 *   --mode=all            portable + native (default)
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(REPO_ROOT, "dist-sidecars");

function getArgValue(prefix, fallback) {
  for (const a of process.argv.slice(2)) {
    if (a.startsWith(prefix)) return a.slice(prefix.length);
  }
  return fallback;
}

function getDotnetRid(platform, arch) {
  if (platform === "linux" && arch === "x64") return "linux-x64";
  if (platform === "linux" && arch === "arm64") return "linux-arm64";
  if (platform === "linux-musl" && arch === "x64") return "linux-musl-x64";
  if (platform === "linux-musl" && arch === "arm64") return "linux-musl-arm64";
  if (platform === "darwin" && arch === "arm64") return "osx-arm64";
  if (platform === "darwin" && arch === "x64") return "osx-x64";
  if (platform === "win32" && arch === "x64") return "win-x64";
  if (platform === "win32" && arch === "arm64") return "win-arm64";
  return null;
}

/**
 * Creates a deterministic POSIX USTAR .tar.gz archive from `srcDir` with zero external tools.
 */
function createTarGz(srcDir, outFile) {
  const blocks = [];

  function writeOctal(buf, offset, length, value) {
    const str = Math.max(0, Math.floor(value))
      .toString(8)
      .padStart(length - 1, "0");
    buf.write(str.slice(-(length - 1)), offset, length - 1, "ascii");
    buf[offset + length - 1] = 0;
  }

  function makeHeader(relPath, size, mode, isDir) {
    const header = Buffer.alloc(512, 0);
    const posixPath = relPath.split(path.sep).join("/") + (isDir ? "/" : "");
    let name = posixPath;
    let prefix = "";
    if (Buffer.byteLength(posixPath, "utf8") > 100) {
      const idx = posixPath.lastIndexOf("/", 155);
      if (idx <= 0 || Buffer.byteLength(posixPath.slice(idx + 1), "utf8") > 100) {
        throw new Error(`Path too long for USTAR header: ${posixPath}`);
      }
      prefix = posixPath.slice(0, idx);
      name = posixPath.slice(idx + 1);
    }
    header.write(name, 0, 100, "utf8");
    writeOctal(header, 100, 8, mode);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, isDir ? 0 : size);
    writeOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = isDir ? 0x35 : 0x30;
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    if (prefix) {
      header.write(prefix, 345, 155, "utf8");
    }
    let chksum = 0;
    for (let i = 0; i < 512; i++) chksum += header[i];
    const chkStr = chksum.toString(8).padStart(6, "0");
    header.write(chkStr, 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;
    return header;
  }

  function walk(absDir, relBase) {
    const entries = fs
      .readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (
        ent.name === "__pycache__" ||
        ent.name === ".pytest_cache" ||
        ent.name === ".venv" ||
        ent.name === ".DS_Store" ||
        ent.name.endsWith(".pyc") ||
        ent.name.endsWith(".pyo") ||
        ent.name.endsWith(".egg-info")
      ) {
        continue;
      }
      const absPath = path.join(absDir, ent.name);
      const relPath = relBase ? path.join(relBase, ent.name) : ent.name;
      if (ent.isDirectory()) {
        blocks.push(makeHeader(relPath, 0, 0o755, true));
        walk(absPath, relPath);
      } else if (ent.isFile()) {
        const content = fs.readFileSync(absPath);
        const stat = fs.statSync(absPath);
        const isExec =
          (stat.mode & 0o111) !== 0 ||
          ent.name.endsWith(".exe") ||
          ent.name.startsWith("perf-lab-");
        const mode = isExec ? 0o755 : 0o644;
        blocks.push(makeHeader(relPath, content.length, mode, false));
        blocks.push(content);
        const rem = content.length % 512;
        if (rem !== 0) {
          blocks.push(Buffer.alloc(512 - rem, 0));
        }
      }
    }
  }

  walk(srcDir, "");
  blocks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(blocks);
  const gzBuf = zlib.gzipSync(tarBuf, { level: 9 });
  fs.writeFileSync(outFile, gzBuf);
  return gzBuf;
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function copyDirFiltered(src, dest, skipNames = new Set()) {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (
      skipNames.has(ent.name) ||
      ent.name === "__pycache__" ||
      ent.name === ".venv" ||
      ent.name.endsWith(".pyc") ||
      ent.name.endsWith(".egg-info")
    ) {
      continue;
    }
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) {
      copyDirFiltered(s, d, skipNames);
    } else if (ent.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function packagePortable(tmpRoot, checksums) {
  // 1. Python sidecar (pure stdlib, ~90 KiB)
  const pyStage = path.join(tmpRoot, "python");
  copyDirFiltered(
    path.join(REPO_ROOT, "sidecars", "python"),
    pyStage,
    new Set(["tests", "build", "dist"]),
  );
  const pyOut = path.join(OUT_DIR, "perf-lab-python.tar.gz");
  const pyBuf = createTarGz(pyStage, pyOut);
  checksums.push(`${sha256(pyBuf)}  perf-lab-python.tar.gz`);
  console.log(`Packed perf-lab-python.tar.gz (${(pyBuf.length / 1024).toFixed(1)} KiB)`);

  // 2. Rust sidecar portable source fallback (~45 KiB; used on platforms without a prebuilt binary)
  const rustStage = path.join(tmpRoot, "rust-portable");
  copyDirFiltered(
    path.join(REPO_ROOT, "sidecars", "rust"),
    rustStage,
    new Set(["tests", "build", "dist"]),
  );
  const rustOut = path.join(OUT_DIR, "perf-lab-rust.tar.gz");
  const rustBuf = createTarGz(rustStage, rustOut);
  checksums.push(`${sha256(rustBuf)}  perf-lab-rust.tar.gz`);
  console.log(`Packed perf-lab-rust.tar.gz (${(rustBuf.length / 1024).toFixed(1)} KiB)`);

  // 3. .NET portable framework-dependent fallback (runs via `dotnet perf-lab-dotnet.dll` on any OS/arch)
  const dotnetProj = path.join(
    REPO_ROOT,
    "sidecars",
    "dotnet",
    "PerfLab.DotNet",
    "PerfLab.DotNet.csproj",
  );
  const dotnetCheck = spawnSync("dotnet", ["--version"], { encoding: "utf8" });
  if (fs.existsSync(dotnetProj) && dotnetCheck.status === 0) {
    const dotnetStage = path.join(tmpRoot, "dotnet-portable");
    const pub = spawnSync(
      "dotnet",
      ["publish", dotnetProj, "-c", "Release", "-o", dotnetStage, "--nologo", "-v", "minimal"],
      { stdio: "inherit" },
    );
    if (pub.status !== 0) {
      throw new Error(`dotnet portable publish failed with exit code ${pub.status}`);
    }
    for (const f of fs.readdirSync(dotnetStage)) {
      if (f.endsWith(".pdb") || f.endsWith(".xml")) {
        fs.rmSync(path.join(dotnetStage, f), { force: true });
      }
    }
    const dotnetOut = path.join(OUT_DIR, "perf-lab-dotnet-portable.tar.gz");
    const dotnetBuf = createTarGz(dotnetStage, dotnetOut);
    checksums.push(`${sha256(dotnetBuf)}  perf-lab-dotnet-portable.tar.gz`);
    console.log(
      `Packed perf-lab-dotnet-portable.tar.gz (${(dotnetBuf.length / (1024 * 1024)).toFixed(2)} MiB)`,
    );
  } else if (process.env.CI === "true") {
    throw new Error("dotnet SDK is required in CI to package perf-lab-dotnet-portable.tar.gz");
  } else {
    console.warn("Skipping perf-lab-dotnet-portable.tar.gz (dotnet SDK not found)");
  }
}

function packageNativeDotnet(tmpRoot, checksums, platform, arch) {
  const rid = getDotnetRid(platform, arch);
  if (!rid) {
    throw new Error(`Unsupported .NET NativeAOT target: ${platform}-${arch}`);
  }
  const dotnetProj = path.join(
    REPO_ROOT,
    "sidecars",
    "dotnet",
    "PerfLab.DotNet",
    "PerfLab.DotNet.csproj",
  );
  const aotOut = path.join(tmpRoot, `dotnet-aot-${platform}-${arch}`);
  const pub = spawnSync(
    "dotnet",
    [
      "publish",
      dotnetProj,
      "-c",
      "Release",
      "-r",
      rid,
      "-o",
      aotOut,
      "-p:PublishAot=true",
      "-p:StripSymbols=true",
      "-p:CopyOutputSymbolsToPublishDirectory=false",
      "-p:OptimizationPreference=Size",
      "-p:InvariantGlobalization=true",
      "-p:IlcFoldIdenticalMethodBodies=true",
      "-p:DebuggerSupport=false",
      "-p:StackTraceSupport=false",
      "-p:EventSourceSupport=false",
      "-p:HttpActivityPropagationSupport=false",
      "-p:MetadataUpdaterSupport=false",
      "-p:TreatWarningsAsErrors=false",
      "--nologo",
      "-v",
      "minimal",
    ],
    { stdio: "inherit" },
  );
  if (pub.status !== 0) {
    throw new Error(`dotnet NativeAOT publish (${rid}) failed with exit code ${pub.status}`);
  }

  const binName = platform === "win32" ? "perf-lab-dotnet.exe" : "perf-lab-dotnet";
  const builtBin = path.join(aotOut, binName);
  if (!fs.existsSync(builtBin)) {
    throw new Error(`Expected NativeAOT binary not found: ${builtBin}`);
  }

  // Strip any leftover symbol tables on Unix and verify the binary executes cleanly
  if (platform === "linux") {
    spawnSync("strip", ["--strip-all", builtBin], { stdio: "ignore" });
  } else if (platform === "darwin") {
    spawnSync("strip", ["-x", builtBin], { stdio: "ignore" });
  }
  const smoke = spawnSync(builtBin, ["--version"], { encoding: "utf8" });
  if (smoke.status !== 0) {
    throw new Error(`NativeAOT smoke check failed: ${smoke.stderr || smoke.stdout}`);
  }

  const stage = path.join(tmpRoot, `dotnet-stage-${platform}-${arch}`);
  fs.mkdirSync(stage, { recursive: true });
  fs.copyFileSync(builtBin, path.join(stage, binName));
  if (platform !== "win32") fs.chmodSync(path.join(stage, binName), 0o755);

  const assetName = `perf-lab-dotnet-${platform}-${arch}.tar.gz`;
  const tarBuf = createTarGz(stage, path.join(OUT_DIR, assetName));
  checksums.push(`${sha256(tarBuf)}  ${assetName}`);
  const rawMb = (fs.statSync(builtBin).size / (1024 * 1024)).toFixed(2);
  console.log(
    `Packed ${assetName} (${(tarBuf.length / (1024 * 1024)).toFixed(2)} MiB compressed / ${rawMb} MiB raw NativeAOT)`,
  );
}

function packageNativeRust(tmpRoot, checksums, platform, arch) {
  const pyCmd = platform === "win32" ? "python" : "python3";
  const pyiCheck = spawnSync(pyCmd, ["-m", "PyInstaller", "--version"], { encoding: "utf8" });
  if (pyiCheck.status !== 0) {
    if (process.env.CI === "true") {
      throw new Error("PyInstaller is required in CI to build native perf-lab-rust binary");
    }
    console.warn("Skipping native perf-lab-rust binary (PyInstaller not installed locally)");
    return;
  }

  const entryScript = path.join(tmpRoot, "perf_lab_rust_entry.py");
  fs.writeFileSync(entryScript, "from perf_lab_rust.cli import main\nmain()\n", "utf8");

  const distDir = path.join(tmpRoot, `rust-dist-${platform}-${arch}`);
  const buildDir = path.join(tmpRoot, `rust-build-${platform}-${arch}`);
  const pyiArgs = [
    "-m",
    "PyInstaller",
    "--onefile",
    "--clean",
    "--noconfirm",
    "--name",
    "perf-lab-rust",
    "--distpath",
    distDir,
    "--workpath",
    buildDir,
    "--specpath",
    buildDir,
    "--paths",
    path.join(REPO_ROOT, "sidecars", "rust"),
    "--collect-binaries",
    "tree_sitter",
    "--collect-binaries",
    "tree_sitter_rust",
    "--collect-binaries",
    "z3",
    "--collect-data",
    "z3",
    "--exclude-module",
    "tkinter",
    "--exclude-module",
    "unittest",
    "--exclude-module",
    "pydoc",
    "--exclude-module",
    "doctest",
    "--exclude-module",
    "xmlrpc",
    "--exclude-module",
    "http.server",
  ];
  if (platform !== "win32") {
    pyiArgs.push("--strip");
  }
  pyiArgs.push(entryScript);

  const res = spawnSync(pyCmd, pyiArgs, { stdio: "inherit" });
  if (res.status !== 0) {
    throw new Error(`PyInstaller build for perf-lab-rust failed with exit code ${res.status}`);
  }

  const binName = platform === "win32" ? "perf-lab-rust.exe" : "perf-lab-rust";
  const builtBin = path.join(distDir, binName);
  if (!fs.existsSync(builtBin)) {
    throw new Error(`Expected perf-lab-rust binary not found: ${builtBin}`);
  }

  const smoke = spawnSync(builtBin, ["--help"], { encoding: "utf8" });
  if (smoke.status !== 0) {
    throw new Error(`perf-lab-rust smoke check failed: ${smoke.stderr || smoke.stdout}`);
  }

  const stage = path.join(tmpRoot, `rust-stage-${platform}-${arch}`);
  fs.mkdirSync(stage, { recursive: true });
  fs.copyFileSync(builtBin, path.join(stage, binName));
  if (platform !== "win32") fs.chmodSync(path.join(stage, binName), 0o755);

  const assetName = `perf-lab-rust-${platform}-${arch}.tar.gz`;
  const tarBuf = createTarGz(stage, path.join(OUT_DIR, assetName));
  checksums.push(`${sha256(tarBuf)}  ${assetName}`);
  const rawMb = (fs.statSync(builtBin).size / (1024 * 1024)).toFixed(2);
  console.log(
    `Packed ${assetName} (${(tarBuf.length / (1024 * 1024)).toFixed(2)} MiB compressed / ${rawMb} MiB raw standalone)`,
  );
}

function packageNativeCargo(tmpRoot, checksums, platform, arch) {
  const cargoBin = path.join(REPO_ROOT, "sidecars", "cargo", "perf-lab-cargo");
  if (!fs.existsSync(cargoBin)) return;
  const stage = path.join(tmpRoot, `cargo-stage-${platform}-${arch}`);
  fs.mkdirSync(stage, { recursive: true });
  const binName = platform === "win32" ? "perf-lab-cargo.exe" : "perf-lab-cargo";
  fs.copyFileSync(cargoBin, path.join(stage, binName));
  if (platform !== "win32") fs.chmodSync(path.join(stage, binName), 0o755);
  const assetName = `perf-lab-cargo-${platform}-${arch}.tar.gz`;
  const tarBuf = createTarGz(stage, path.join(OUT_DIR, assetName));
  checksums.push(`${sha256(tarBuf)}  ${assetName}`);
  console.log(`Packed ${assetName} (${(tarBuf.length / 1024).toFixed(1)} KiB)`);
}

function main() {
  const mode = getArgValue("--mode=", "all");
  const platform = getArgValue("--platform=", process.platform);
  const arch = getArgValue("--arch=", process.arch);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-sidecars-"));
  const checksums = [];

  try {
    if (mode === "portable" || mode === "all") {
      packagePortable(tmpRoot, checksums);
    }
    if (mode === "native-dotnet" || mode === "native" || mode === "all") {
      packageNativeDotnet(tmpRoot, checksums, platform, arch);
    }
    if (mode === "native-rust" || mode === "native" || mode === "all") {
      packageNativeRust(tmpRoot, checksums, platform, arch);
    }
    if (mode === "native" || mode === "all") {
      packageNativeCargo(tmpRoot, checksums, platform, arch);
    }

    const checksumFile =
      mode === "portable"
        ? "sidecar-checksums.sha256"
        : `sidecar-checksums-${platform}-${arch}.sha256`;
    const checksumPath = path.join(OUT_DIR, checksumFile);
    const merged = new Map();
    if (mode !== "portable" && mode !== "all" && fs.existsSync(checksumPath)) {
      for (const line of fs.readFileSync(checksumPath, "utf8").split(/\r?\n/)) {
        const m = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
        if (m) merged.set(m[2].trim(), `${m[1].toLowerCase()}  ${m[2].trim()}`);
      }
    }
    for (const line of checksums) {
      const m = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
      if (m) merged.set(m[2].trim(), `${m[1].toLowerCase()}  ${m[2].trim()}`);
    }
    const finalEntries = [...merged.values()].sort();
    fs.writeFileSync(checksumPath, `${finalEntries.join("\n")}\n`, "utf8");
    console.log(`Wrote ${checksumPath} (${finalEntries.length} entries)`);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main();
