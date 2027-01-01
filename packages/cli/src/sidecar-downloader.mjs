import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(__dirname, "sidecar-fetch-worker.mjs");
const ROOT_PKG_PATH = path.resolve(__dirname, "../../../package.json");
const DEFAULT_REPO = "Tiberriver256/perf-lab";

let cachedCliVersion = null;

export function getCliVersion() {
  if (cachedCliVersion !== null) return cachedCliVersion;
  try {
    const pkg = JSON.parse(fs.readFileSync(ROOT_PKG_PATH, "utf8"));
    cachedCliVersion = String(pkg.version || "0.0.0");
  } catch {
    cachedCliVersion = "0.0.0";
  }
  return cachedCliVersion;
}

export function getSidecarCacheRoot(version = getCliVersion()) {
  if (process.env.PERF_LAB_CACHE_DIR) {
    return path.join(path.resolve(process.env.PERF_LAB_CACHE_DIR), "sidecars", version);
  }
  const base =
    process.env.XDG_CACHE_HOME ||
    (process.platform === "win32"
      ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
      : process.platform === "darwin"
        ? path.join(os.homedir(), "Library", "Caches")
        : path.join(os.homedir(), ".cache"));
  return path.join(base, "perf-lab", "sidecars", version);
}

export function isSidecarDownloadAllowed(allowDownload = true) {
  if (allowDownload === false) return false;
  const offline = String(process.env.PERF_LAB_OFFLINE || "").toLowerCase();
  if (offline === "1" || offline === "true" || offline === "yes") return false;
  const noDl = String(process.env.PERF_LAB_NO_DOWNLOAD || "").toLowerCase();
  if (noDl === "1" || noDl === "true" || noDl === "yes") return false;
  return true;
}

function readTarString(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const zero = slice.indexOf(0);
  return (zero === -1 ? slice : slice.subarray(0, zero)).toString("utf8");
}

function readTarOctal(buf, start, len) {
  const raw = readTarString(buf, start, len).trim();
  if (!raw) return 0;
  return Number.parseInt(raw, 8) || 0;
}

/**
 * Pure Node.js POSIX USTAR .tar.gz extractor with path-traversal protection and
 * executable bit restoration (works identically on Linux, macOS, and Windows).
 */
export function extractTarGz(gzBuffer, destDir) {
  const tar = zlib.gunzipSync(gzBuffer);
  const absDest = path.resolve(destDir);
  fs.mkdirSync(absDest, { recursive: true });

  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end of archive
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const name = readTarString(header, 0, 100);
    const mode = readTarOctal(header, 100, 8);
    const size = readTarOctal(header, 124, 12);
    const typeFlag = header[156];
    const prefix = readTarString(header, 345, 155);
    const relRaw = prefix ? `${prefix}/${name}` : name;
    offset += 512;

    const content = tar.subarray(offset, offset + size);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset += paddedSize;

    const cleanRel = relRaw.replace(/^\/+/, "");
    if (!cleanRel || cleanRel === "." || cleanRel === "./") continue;

    const outPath = path.resolve(absDest, cleanRel);
    const destPrefix = absDest.endsWith(path.sep) ? absDest : `${absDest}${path.sep}`;
    if (outPath !== absDest && !outPath.startsWith(destPrefix)) {
      throw new Error(`Refusing tar entry outside destination: ${relRaw}`);
    }

    if (typeFlag === 0x35 || cleanRel.endsWith("/")) {
      fs.mkdirSync(outPath, { recursive: true });
    } else if (typeFlag === 0x30 || typeFlag === 0) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, content);
      if (process.platform !== "win32" && (mode & 0o111) !== 0) {
        fs.chmodSync(outPath, 0o755);
      }
    }
  }
}

function getReleaseBaseUrls(version = getCliVersion()) {
  if (process.env.PERF_LAB_RELEASE_BASE_URL) {
    return [process.env.PERF_LAB_RELEASE_BASE_URL.replace(/\/+$/, "")];
  }
  const repo = process.env.PERF_LAB_RELEASE_REPO || DEFAULT_REPO;
  const urls = [];
  if (version && version !== "0.0.0") {
    urls.push(`https://github.com/${repo}/releases/download/v${version}`);
  }
  urls.push(`https://github.com/${repo}/releases/latest/download`);
  return urls;
}

/**
 * Ensures a sidecar archive from GitHub Releases is downloaded and extracted into
 * the local version-scoped cache directory.
 *
 * Returns `{ available: true, dir, entryPath, source }` on success, or
 * `{ available: false, reason, notFound }` on failure.
 */
export function ensureSidecarAsset({
  sidecar,
  cacheKey = sidecar,
  assetName,
  checksumAssetName = "sidecar-checksums.sha256",
  markerRelPath,
  allowDownload = true,
  version = getCliVersion(),
}) {
  const cacheDir = path.join(getSidecarCacheRoot(version), cacheKey);
  const markerPath = path.join(cacheDir, markerRelPath);
  if (fs.existsSync(markerPath)) {
    return { available: true, dir: cacheDir, entryPath: markerPath, source: "cache" };
  }

  if (!isSidecarDownloadAllowed(allowDownload)) {
    return {
      available: false,
      offline: true,
      notFound: false,
      reason: `Auto-download disabled (PERF_LAB_OFFLINE / --no-download) for ${assetName}.`,
    };
  }

  const baseUrls = getReleaseBaseUrls(version);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `perf-lab-dl-${sidecar}-`));
  const archivePath = path.join(tmpRoot, assetName);
  let lastErr = "";
  let all404 = true;

  try {
    let downloaded = false;
    for (const baseUrl of baseUrls) {
      const assetUrl = `${baseUrl}/${assetName}`;
      const checksumUrl = checksumAssetName ? `${baseUrl}/${checksumAssetName}` : "";
      const res = spawnSync(
        process.execPath,
        [WORKER_PATH, assetUrl, archivePath, checksumUrl, assetName],
        { encoding: "utf8", timeout: 95_000 },
      );
      if (res.status === 0 && fs.existsSync(archivePath)) {
        downloaded = true;
        break;
      }
      if (res.status !== 44) {
        all404 = false;
      }
      lastErr = (res.stderr || res.stdout || `exit ${res.status}`).trim();
    }

    if (!downloaded) {
      return {
        available: false,
        notFound: all404,
        reason: `Failed to download ${assetName} from GitHub Releases (${lastErr || "unknown error"}).`,
      };
    }

    const stageDir = path.join(
      path.dirname(cacheDir),
      `.${path.basename(cacheDir)}.tmp-${process.pid}-${Date.now()}`,
    );
    fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
    try {
      const gzBuf = fs.readFileSync(archivePath);
      extractTarGz(gzBuf, stageDir);
      const stagedMarker = path.join(stageDir, markerRelPath);
      if (!fs.existsSync(stagedMarker)) {
        throw new Error(`Downloaded ${assetName} did not contain expected ${markerRelPath}`);
      }
      // Atomic commit into cache directory (tolerate concurrent processes)
      if (!fs.existsSync(markerPath)) {
        fs.rmSync(cacheDir, { recursive: true, force: true });
        fs.renameSync(stageDir, cacheDir);
      } else {
        fs.rmSync(stageDir, { recursive: true, force: true });
      }
    } catch (extractErr) {
      fs.rmSync(stageDir, { recursive: true, force: true });
      throw extractErr;
    }

    return { available: true, dir: cacheDir, entryPath: markerPath, source: "downloaded" };
  } catch (err) {
    return {
      available: false,
      notFound: false,
      reason: `Failed to install ${assetName}: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
