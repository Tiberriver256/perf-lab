import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeCommitMinedPatterns } from "../src/index.mjs";

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-commit-mined-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("detects all 8 commit-mined anti-patterns accurately", () => {
  withTempRepo(
    {
      "src/bad.ts": `
export function firstHeading(body: string) {
  return body.split("\\n").find((l) => l.trim());
}

export function lastLine(out: string) {
  return out.trimEnd().split("\\n").at(-1);
}

export function cappedRows(val: string) {
  return Math.min(val.split("\\n").length, 8);
}

export function onSseChunk(state: { buffer: string }, chunk: string) {
  state.buffer += chunk;
  const idx = state.buffer.indexOf("\\n\\n");
  return idx;
}

export function sortNames(names: string[]) {
  return names.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

export function formatDates(dates: Date[]) {
  return dates.map((d) => new Intl.DateTimeFormat("en-US").format(d));
}

export function mergeBatches(batches: number[][]) {
  const rows: number[] = [];
  for (const batch of batches) {
    rows.push(...batch);
  }
  return rows;
}

export function trimLog(lines: string[], max: number) {
  while (lines.length > max) {
    lines.shift();
  }
}

export function fetchWithSignal(signal: AbortSignal, cancel: () => void) {
  signal.addEventListener("abort", cancel, { once: true });
}

export function pruneTtl(cache: Map<string, { expiresAt: number }>, now: number) {
  for (const [k, entry] of cache) {
    if (entry.expiresAt <= now) {
      cache.delete(k);
    }
  }
}
`,
      "src/spinner.css": `
.activity-spinner {
  animation: spin 1s linear infinite;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      assert.equal(res.summary.byRule["bounded-string-split"], 3);
      assert.equal(res.summary.byRule["stream-buffer-rescan"], 1);
      assert.equal(res.summary.byRule["intl-hot-alloc"], 2);
      assert.equal(res.summary.byRule["spread-push-in-loop"], 1);
      assert.equal(res.summary.byRule["while-shift-trim"], 1);
      assert.equal(res.summary.byRule["abort-signal-listener-leak"], 1);
      assert.equal(res.summary.byRule["ttl-map-full-scan"], 1);
      assert.equal(res.summary.byRule["infinite-vsync-css-animation"], 1);
    },
  );
});

test("produces zero false positives on the fixed versions of all 8 patterns", () => {
  withTempRepo(
    {
      "src/good.ts": `
const COLLATOR = new Intl.Collator(undefined, { sensitivity: "base" });
const DATE_FMT = new Intl.DateTimeFormat("en-US");

export function lastLineGood(out: string) {
  const trimmed = out.trimEnd();
  return trimmed.slice(trimmed.lastIndexOf("\\n") + 1);
}

export function onSseChunkGood(state: { buffer: string; offset: number }, chunk: string) {
  state.buffer += chunk;
  if (!chunk.includes("\\n")) return -1;
  return state.buffer.indexOf("\\n\\n", state.offset);
}

export function sortNamesGood(names: string[]) {
  return names.sort((a, b) => COLLATOR.compare(a, b));
}

export function formatDatesGood(dates: Date[]) {
  return dates.map((d) => DATE_FMT.format(d));
}

export function mergeBatchesGood(batches: number[][]) {
  const rows: number[] = [];
  for (const batch of batches) {
    for (const row of batch) rows.push(row);
  }
  return rows;
}

export function trimLogGood(lines: string[], max: number) {
  if (lines.length > max) {
    lines.splice(0, lines.length - max);
  }
}

export function fetchWithSignalGood(signal: AbortSignal, cancel: () => void) {
  signal.addEventListener("abort", cancel, { once: true });
  return () => signal.removeEventListener("abort", cancel);
}

export function pruneTtlGood(cache: Map<string, { expiresAt: number }>, now: number) {
  for (const [k, entry] of cache) {
    if (entry.expiresAt <= now) {
      cache.delete(k);
    } else {
      break;
    }
  }
}
`,
      "src/spinner.css": `
.activity-spinner {
  animation: spin 1s steps(8, end) infinite;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      assert.equal(res.findings.length, 0, `Expected 0 findings, got: ${JSON.stringify(res.findings)}`);
    },
  );
});
