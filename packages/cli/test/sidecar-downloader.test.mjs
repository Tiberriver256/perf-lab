import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { ensureSidecarAsset, extractTarGz } from "../src/sidecar-downloader.mjs";

function makeTarGzBuffer(entries) {
  const blocks = [];
  const writeOctal = (buf, offset, length, value) => {
    const str = Math.max(0, Math.floor(value))
      .toString(8)
      .padStart(length - 1, "0");
    buf.write(str.slice(-(length - 1)), offset, length - 1, "ascii");
    buf[offset + length - 1] = 0;
  };
  for (const { name, content, mode = 0o644 } of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, "utf8");
    writeOctal(header, 100, 8, mode);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, data.length);
    writeOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let chksum = 0;
    for (let i = 0; i < 512; i++) chksum += header[i];
    header.write(chksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;
    blocks.push(header, data);
    const rem = data.length % 512;
    if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

test("extractTarGz extracts files, restores executable bits, and blocks path traversal", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-tar-"));
  try {
    const goodTar = makeTarGzBuffer([
      { name: "perf-lab-demo", content: "#!/bin/sh\necho ok\n", mode: 0o755 },
      { name: "nested/hello.txt", content: "hello world", mode: 0o644 },
    ]);
    extractTarGz(goodTar, dir);
    assert.equal(fs.readFileSync(path.join(dir, "nested/hello.txt"), "utf8"), "hello world");
    if (process.platform !== "win32") {
      const mode = fs.statSync(path.join(dir, "perf-lab-demo")).mode & 0o111;
      assert.ok(mode !== 0, "executable bit should be preserved");
    }

    const evilTar = makeTarGzBuffer([{ name: "../escape.txt", content: "pwned" }]);
    assert.throws(() => extractTarGz(evilTar, dir), /outside destination/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureSidecarAsset downloads from release server, verifies SHA-256, caches, and respects offline mode", async () => {
  const { spawn } = await import("node:child_process");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-cache-"));
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-srv-"));
  const archiveBuf = makeTarGzBuffer([
    { name: "perf-lab-dotnet", content: "#!/bin/sh\necho 0.2.0\n", mode: 0o755 },
  ]);
  const goodSha = crypto.createHash("sha256").update(archiveBuf).digest("hex");
  const archiveFile = path.join(fixtureDir, "perf-lab-dotnet-test.tar.gz");
  fs.writeFileSync(archiveFile, archiveBuf);
  const reqLogFile = path.join(fixtureDir, "requests.log");

  const serverScript = `
    import fs from "node:fs";
    import http from "node:http";
    const archive = fs.readFileSync(${JSON.stringify(archiveFile)});
    const goodSha = ${JSON.stringify(goodSha)};
    const reqLog = ${JSON.stringify(reqLogFile)};
    const server = http.createServer((req, res) => {
      fs.appendFileSync(reqLog, req.url + "\\n");
      if (req.url === "/perf-lab-dotnet-test.tar.gz") {
        res.writeHead(200, { "Content-Type": "application/gzip" });
        res.end(archive);
        return;
      }
      if (req.url === "/good.sha256") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(goodSha + "  perf-lab-dotnet-test.tar.gz\\n");
        return;
      }
      if (req.url === "/bad.sha256") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("0".repeat(64) + "  perf-lab-dotnet-test.tar.gz\\n");
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    server.listen(0, "127.0.0.1", () => {
      console.log(String(server.address().port));
    });
  `;
  const serverPath = path.join(fixtureDir, "server.mjs");
  fs.writeFileSync(serverPath, serverScript, "utf8");

  const srvProc = spawn(process.execPath, [serverPath], { stdio: ["ignore", "pipe", "pipe"] });
  const port = await new Promise((resolve, reject) => {
    let out = "";
    srvProc.stdout.on("data", (d) => {
      out += d.toString("utf8");
      const ln = out.trim();
      if (/^\d+$/.test(ln)) resolve(Number(ln));
    });
    srvProc.on("error", reject);
    srvProc.on("exit", (code) => reject(new Error(`Mock server exited early (${code})`)));
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const getRequestCount = () =>
    fs.existsSync(reqLogFile)
      ? fs.readFileSync(reqLogFile, "utf8").split("\n").filter(Boolean).length
      : 0;

  const prevCache = process.env.PERF_LAB_CACHE_DIR;
  const prevBase = process.env.PERF_LAB_RELEASE_BASE_URL;
  process.env.PERF_LAB_CACHE_DIR = cacheDir;
  process.env.PERF_LAB_RELEASE_BASE_URL = baseUrl;

  try {
    // 1. Offline mode blocks download before cache is populated
    const offlineRes = ensureSidecarAsset({
      sidecar: "dotnet",
      cacheKey: "dotnet-test",
      assetName: "perf-lab-dotnet-test.tar.gz",
      checksumAssetName: "good.sha256",
      markerRelPath: "perf-lab-dotnet",
      allowDownload: false,
      version: "9.9.9-test",
    });
    assert.equal(offlineRes.available, false);
    assert.equal(offlineRes.offline, true);
    assert.equal(getRequestCount(), 0);

    // 2. Corrupted checksum is rejected
    const badRes = ensureSidecarAsset({
      sidecar: "dotnet",
      cacheKey: "dotnet-bad",
      assetName: "perf-lab-dotnet-test.tar.gz",
      checksumAssetName: "bad.sha256",
      markerRelPath: "perf-lab-dotnet",
      allowDownload: true,
      version: "9.9.9-test",
    });
    assert.equal(badRes.available, false);
    assert.match(badRes.reason, /SHA-256 mismatch/i);

    // 3. Valid download succeeds and verifies checksum
    const okRes = ensureSidecarAsset({
      sidecar: "dotnet",
      cacheKey: "dotnet-test",
      assetName: "perf-lab-dotnet-test.tar.gz",
      checksumAssetName: "good.sha256",
      markerRelPath: "perf-lab-dotnet",
      allowDownload: true,
      version: "9.9.9-test",
    });
    assert.equal(okRes.available, true);
    assert.equal(okRes.source, "downloaded");
    assert.ok(fs.existsSync(okRes.entryPath));

    // 4. Subsequent call hits local cache with zero HTTP requests
    const reqsBeforeCache = getRequestCount();
    const cachedRes = ensureSidecarAsset({
      sidecar: "dotnet",
      cacheKey: "dotnet-test",
      assetName: "perf-lab-dotnet-test.tar.gz",
      checksumAssetName: "good.sha256",
      markerRelPath: "perf-lab-dotnet",
      allowDownload: false,
      version: "9.9.9-test",
    });
    assert.equal(cachedRes.available, true);
    assert.equal(cachedRes.source, "cache");
    assert.equal(getRequestCount(), reqsBeforeCache);
  } finally {
    srvProc.kill();
    if (prevCache === undefined) delete process.env.PERF_LAB_CACHE_DIR;
    else process.env.PERF_LAB_CACHE_DIR = prevCache;
    if (prevBase === undefined) delete process.env.PERF_LAB_RELEASE_BASE_URL;
    else process.env.PERF_LAB_RELEASE_BASE_URL = prevBase;
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
});
