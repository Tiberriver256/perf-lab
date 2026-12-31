import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveRustSidecar, runRustSidecarScan } from "../src/rust-bridge.mjs";

test("resolveRustSidecar returns a clean unavailable error when explicit binary is missing", () => {
  const res = resolveRustSidecar({ rustBin: "/nonexistent/perf-lab-rust-bin" });
  assert.equal(res.available, false);
  assert.match(res.reason, /does not exist/i);
});

test("runRustSidecarScan detects Tier 1-5 Rust bugs when sidecar dependencies are installed", (t) => {
  const resolved = resolveRustSidecar();
  if (!resolved.available) {
    t.skip(`Optional perf-lab-rust sidecar unavailable in this environment: ${resolved.reason}`);
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-rust-bridge-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "Cargo.toml"),
      '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, "src", "lib.rs"),
      `
use std::collections::HashSet;
use std::sync::Mutex;

static LEAKED_LOG: Mutex<Vec<String>> = Mutex::new(Vec::new());

pub fn record_event(msg: String) {
    LEAKED_LOG.lock().unwrap().push(msg);
}

pub fn hot_scan(groups: &[Vec<u32>], mut q: Vec<u32>) -> usize {
    let mut n = 0;
    for g in groups {
        let mut seen = HashSet::new();
        for &x in g {
            if seen.insert(x) { n += 1; }
        }
    }
    while !q.is_empty() {
        let v = q.remove(0);
        n += v as usize;
    }
    n
}

pub fn compare_files(a: &std::path::Path, b: &std::path::Path) -> std::io::Result<bool> {
    Ok(std::fs::read(a)? == std::fs::read(b)?)
}
`,
    );

    const scan = runRustSidecarScan({ rootDir: tmpDir });
    assert.equal(scan.available, true, scan.reason);
    assert.equal(scan.filesScanned, 1);

    const rules = new Set(scan.findings.map((f) => f.rule));
    assert.ok(rules.has("rust-loop-local-collection-alloc"), "expected Tier-1 collection rule");
    assert.ok(
      rules.has("rust-quad-vec-remove-or-insert-zero-in-loop"),
      "expected Tier-2 remove(0) rule",
    );
    assert.ok(
      rules.has("rust-t5-unbounded-static-mutex-collection"),
      "expected Tier-5 static leak rule",
    );
    assert.ok(
      rules.has("rust-t5-fs-read-equality-or-zip-buffer"),
      "expected Tier-5 fs::read equality rule",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
