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

test("detects all 20 commit-mined anti-patterns accurately", () => {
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

export function readHeadBad(chunks: string[], maxBytes: number) {
  let text = "";
  for (const chunk of chunks) {
    text += chunk;
    if (Buffer.byteLength(text) > maxBytes) return text;
  }
  return text;
}

export function validateConfigBad(Ajv: any, schema: object, data: unknown) {
  const ajv = new Ajv();
  const validate = ajv.compile(schema);
  return validate(data);
}

export function shallowCopyBad(value: Record<string, unknown>) {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(result, key, {
      value: value[key],
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return result;
}

export function spliceLoopBad(n: number) {
  let i = 0;
  let at = 0;
  while (i < n) {
    [i, at] = [i + 1, at + 1];
  }
  return at;
}

export async function findLinksBad(roots: string[], walk: (r: string) => Promise<string[]>) {
  const linked: string[] = [];
  await Promise.all(
    roots.map(async (r) => {
      for (const item of await walk(r)) linked.push(item);
    }),
  );
  return { linked };
}

export function reorderRowsBad(rows: object[], from: number, to: number) {
  rows.copyWithin(from, from + 1, to + 1);
}

export function attachDragBad(el: HTMLElement, host: { onChange: (x: number) => void }) {
  el.addEventListener("pointermove", (e) => {
    host.onChange(e.clientX);
  });
}

export async function readKeysBad(db: { get: (sql: string, id: string) => Promise<unknown> }, ids: string[]) {
  const out = [];
  for (const id of ids) {
    out.push(await db.get("SELECT * FROM items WHERE id = ?", id));
  }
  return out;
}

export function findLastAssistantBad(messages: { role: string }[]) {
  let lastAssistant = null;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "assistant") {
      lastAssistant = messages[i];
    }
  }
  return lastAssistant;
}
`,
      "src/List.tsx": `
export function useQueryKeyBad(params: Record<string, unknown>) {
  return JSON.stringify(params);
}

export function MoveLevel({ items, entries }: { items: string[]; entries: [string, number][] }) {
  const rows = [...items].sort();
  const byId = new Map(entries);
  return <ul>{rows.map((r) => <li key={r}>{byId.get(r)}</li>)}</ul>;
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
      assert.equal(res.summary.byRule["cumulative-byte-length-in-loop"], 1);
      assert.equal(res.summary.byRule["ajv-compile-in-function"], 2);
      assert.equal(res.summary.byRule["define-property-copy-loop"], 1);
      assert.equal(res.summary.byRule["array-destructure-assign-in-loop"], 1);
      assert.equal(res.summary.byRule["unsorted-concurrent-push"], 1);
      assert.equal(res.summary.byRule["unmemoized-sort-in-render"], 1);
      assert.equal(res.summary.byRule["array-copy-within-hot-path"], 1);
      assert.equal(res.summary.byRule["drag-move-host-persist"], 1);
      assert.equal(res.summary.byRule["unbatched-db-read-in-loop"], 1);
      assert.equal(res.summary.byRule["unmemoized-map-index-in-render"], 1);
      assert.equal(res.summary.byRule["hot-render-param-serialization"], 1);
      assert.equal(res.summary.byRule["forward-scan-for-last-match"], 1);
    },
  );
});

test("produces zero false positives on the fixed versions of all 20 patterns", () => {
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

export function readHeadGood(chunks: string[], maxBytes: number) {
  let text = "";
  let size = 0;
  for (const chunk of chunks) {
    text += chunk;
    size += Buffer.byteLength(chunk);
    if (size > maxBytes) return text;
  }
  return text;
}

export function shallowCopyGood(value: Record<string, unknown>) {
  return { ...value };
}

export function spliceLoopGood(n: number) {
  let i = 0;
  let at = 0;
  while (i < n) {
    i++;
    at++;
  }
  return at;
}

export async function findLinksGood(roots: string[], walk: (r: string) => Promise<string[]>) {
  const linked: string[] = [];
  await Promise.all(
    roots.map(async (r) => {
      for (const item of await walk(r)) linked.push(item);
    }),
  );
  linked.sort();
  return { linked };
}

export function reorderRowsGood(rows: object[], from: number, to: number) {
  for (let at = from; at < to; at++) rows[at] = rows[at + 1]!;
}

export function copyTypedBytesGood(bytes: Uint8Array) {
  bytes.copyWithin(0, 4, 8);
}

export function attachDragGood(el: HTMLElement, setPreview: (x: number) => void) {
  el.addEventListener("pointermove", (e) => {
    setPreview(e.clientX);
  });
}

export function findLastAssistantGood(messages: { role: string }[]) {
  let lastAssistant = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      lastAssistant = messages[i];
      break;
    }
  }
  return lastAssistant;
}
`,
      "src/List.tsx": `
import { useMemo } from "react";
export function useQueryKeyGood(params: Record<string, unknown>) {
  return useMemo(() => JSON.stringify(params), [params]);
}
export function MoveLevelGood({ items, entries }: { items: string[]; entries: [string, number][] }) {
  const rows = useMemo(() => [...items].sort(), [items]);
  const byId = useMemo(() => new Map(entries), [entries]);
  return <ul>{rows.map((r) => <li key={r}>{byId.get(r)}</li>)}</ul>;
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
