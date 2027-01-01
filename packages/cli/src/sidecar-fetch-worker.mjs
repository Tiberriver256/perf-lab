import crypto from "node:crypto";
import fs from "node:fs";

const [assetUrl, destFile, checksumUrl = "", assetName = ""] = process.argv.slice(2);

if (!assetUrl || !destFile) {
  console.error("Usage: sidecar-fetch-worker.mjs <assetUrl> <destFile> [checksumUrl] [assetName]");
  process.exit(2);
}

const headers = {
  "User-Agent": "@tiberriver256/perf-lab",
  Accept: "application/octet-stream",
};
const token = process.env.PERF_LAB_GITHUB_TOKEN || process.env.GITHUB_TOKEN || "";
if (token && assetUrl.startsWith("https://github.com/")) {
  headers.Authorization = `Bearer ${token}`;
}

const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), 90_000);

try {
  const res = await fetch(assetUrl, { headers, redirect: "follow", signal: controller.signal });
  if (!res.ok) {
    console.error(`HTTP ${res.status} fetching ${assetUrl}`);
    process.exit(res.status === 404 ? 44 : 1);
  }
  const buf = Buffer.from(await res.arrayBuffer());

  if (checksumUrl && assetName) {
    try {
      const cRes = await fetch(checksumUrl, {
        headers: { ...headers, Accept: "text/plain" },
        redirect: "follow",
        signal: controller.signal,
      });
      if (cRes.ok) {
        const manifest = await cRes.text();
        for (const rawLine of manifest.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
          if (m && m[2].trim() === assetName) {
            const actual = crypto.createHash("sha256").update(buf).digest("hex");
            if (actual !== m[1].toLowerCase()) {
              console.error(
                `SHA-256 mismatch for ${assetName}: expected ${m[1].toLowerCase()}, got ${actual}`,
              );
              process.exit(3);
            }
            break;
          }
        }
      }
    } catch {
      // Checksum manifest is optional if not yet published for a mirror/tag.
    }
  }

  fs.writeFileSync(destFile, buf);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
} finally {
  clearTimeout(timer);
}
