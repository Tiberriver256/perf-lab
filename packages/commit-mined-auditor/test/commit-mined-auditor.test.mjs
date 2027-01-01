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

test("detects all 29 commit-mined anti-patterns accurately", () => {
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

const sessionStatsBad = new Map<string, number>();
export function recordSessionStatBad(id: string) {
  sessionStatsBad.set(id, 1);
}

export function startFlushBad(db: { exec: (s: string) => void }) {
  setInterval(() => {
    db.exec("BEGIN IMMEDIATE");
    db.exec("DELETE FROM spans WHERE ts < 10");
  }, 1000);
}

export function parseStdinBad(buffer: string) {
  let pos = 0;
  const out = [];
  while (pos < buffer.length) {
    const remaining = buffer.slice(pos);
    out.push(remaining[0]);
    pos++;
  }
  return out;
}

export function attachThrashBad(el: HTMLElement) {
  el.addEventListener("pointermove", (e) => {
    document.elementFromPoint(e.clientX, e.clientY);
  });
}

export async function compactSplitBad(a: () => Promise<string>, b: () => Promise<string>) {
  const summary = await generateSummary(a);
  const prefix = await generatePrefix(b);
  return summary + prefix;
}
declare function generateSummary(fn: () => Promise<string>): Promise<string>;
declare function generatePrefix(fn: () => Promise<string>): Promise<string>;

export function hashThreadPrefixBad(messages: unknown[]) {
  return JSON.stringify(messages, (_k, v) => v);
}

export async function hashFilesBad(files: string[], readFile: (p: string) => Promise<string>) {
  const hashes = [];
  for (const file of files) {
    const content = await readFile(file);
    hashes.push(content.length);
  }
  return hashes;
}

export class SessionTimerBad {
  #closed = false;
  async start(subscribe: () => Promise<void>) {
    await subscribe();
    setInterval(() => {}, 5000);
  }
  close() {
    this.#closed = true;
  }
}

export function scanJsonlBad(lines: string[]) {
  const out = [];
  for (const line of lines) {
    const entry = JSON.parse(line);
    if (entry.type !== "message") continue;
    out.push(entry);
  }
  return out;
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
      assert.equal(res.summary.byRule["idle-interval-write-tx"], 1);
      assert.equal(res.summary.byRule["loop-slice-from-cursor"], 1);
      assert.equal(res.summary.byRule["pointermove-layout-thrash"], 1);
      assert.equal(res.summary.byRule["serial-independent-awaits"], 1);
      assert.equal(res.summary.byRule["hot-history-stringify"], 1);
      assert.equal(res.summary.byRule["serial-fs-loop"], 1);
      assert.equal(res.summary.byRule["async-start-timer-leak"], 1);
      assert.equal(res.summary.byRule["unbounded-session-cache"], 1);
      assert.equal(res.summary.byRule["jsonl-parse-before-filter"], 1);
    },
  );
});

test("produces zero false positives on the fixed versions of all 29 patterns", () => {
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

const sessionStatsGood = new Map<string, number>();
export function recordSessionStatGood(id: string) {
  sessionStatsGood.set(id, 1);
  sessionStatsGood.delete(id);
}

export function startFlushGood(db: { exec: (s: string) => void }, batch: unknown[]) {
  setInterval(() => {
    if (batch.length === 0) return;
    db.exec("BEGIN IMMEDIATE");
    db.exec("DELETE FROM spans WHERE ts < 10");
  }, 1000);
}

export function parseStdinGood(buffer: string) {
  let pos = 0;
  const out = [];
  while (pos < buffer.length) {
    out.push(buffer.charCodeAt(pos));
    pos++;
  }
  return out;
}

export function attachThrashGood(el: HTMLElement) {
  let raf = 0;
  el.addEventListener("pointermove", (e) => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      document.elementFromPoint(e.clientX, e.clientY);
    });
  });
}

export async function compactSplitGood(a: () => Promise<string>, b: () => Promise<string>) {
  const [summary, prefix] = await Promise.all([generateSummaryGood(a), generatePrefixGood(b)]);
  return summary + prefix;
}
declare function generateSummaryGood(fn: () => Promise<string>): Promise<string>;
declare function generatePrefixGood(fn: () => Promise<string>): Promise<string>;

export class SessionTimerGood {
  #closed = false;
  async start(subscribe: () => Promise<void>) {
    await subscribe();
    if (this.#closed) return;
    setInterval(() => {}, 5000);
  }
  close() {
    this.#closed = true;
  }
}

export function scanJsonlGood(lines: string[]) {
  const out = [];
  for (const line of lines) {
    if (!line.includes('"message"')) continue;
    const entry = JSON.parse(line);
    if (entry.type !== "message") continue;
    out.push(entry);
  }
  return out;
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
      assert.equal(
        res.findings.length,
        0,
        `Expected 0 findings, got: ${JSON.stringify(res.findings)}`,
      );
    },
  );
});

test("detects MUI-mined perf anti-patterns (Rules 30–33) with zero false positives on fixed code", () => {
  withTempRepo(
    {
      "src/mui-bad.ts": `
export function filterOptionsBad(options: string[], filterSelected: boolean, isSelected: (o: string) => boolean) {
  return options.filter((opt) => {
    if (filterSelected && isSelected(opt)) {
      return false;
    }
    return true;
  });
}

export function filterOptionsConciseBad(options: string[], category: string | null) {
  return options.filter((opt) => !category || opt.startsWith(category));
}

export function layoutMasonryBad(children: HTMLElement[]) {
  children.forEach((child, i) => {
    const h = window.getComputedStyle(child).height;
    if (h !== "0px") {
      child.style.order = String(i + 1);
    }
  });
}

export function buildBreakpointMapBad(entries: Array<{ key: string; val: number }>) {
  return entries.reduce<Record<string, number>>((acc, obj) => {
    return { ...acc, [obj.key]: obj.val };
  }, {});
}

export function pruneEmptyBucketsBad(buckets: Record<string, unknown>[]) {
  const out = [];
  for (const b of buckets) {
    if (Object.keys(b).length === 0) continue;
    out.push(b);
  }
  return out;
}

export function useInjectStyleBad(cssText: string) {
  useEffect(() => {
    const head = document.querySelector("head");
    if (!head) return;
    const style = document.createElement("style");
    style.textContent = cssText;
    head.prepend(style);
  }, [cssText]);
}
declare function useEffect(fn: () => void | (() => void), deps?: unknown[]): void;
`,
      "src/mui-good.ts": `
function isObjectEmpty(obj: Record<string, unknown>) {
  for (const _ in obj) return false;
  return true;
}

export function filterOptionsGood(options: string[], filterSelected: boolean, isSelected: (o: string) => boolean) {
  return filterSelected ? options.filter((opt) => !isSelected(opt)) : options.slice();
}

export function layoutMasonryGood(children: HTMLElement[]) {
  const heights = children.map((child) => window.getComputedStyle(child).height);
  children.forEach((child, i) => {
    if (heights[i] !== "0px") {
      child.style.order = String(i + 1);
    }
  });
}

export function paintOpacityOnlyGood(children: HTMLElement[]) {
  children.forEach((child) => {
    const cs = window.getComputedStyle(child);
    child.style.opacity = cs.opacity;
  });
}

export function buildBreakpointMapGood(entries: Array<{ key: string; val: number }>) {
  return entries.reduce<Record<string, number>>((acc, obj) => {
    acc[obj.key] = obj.val;
    return acc;
  }, {});
}

export function pruneEmptyBucketsGood(buckets: Record<string, unknown>[]) {
  const out = [];
  for (const b of buckets) {
    if (isObjectEmpty(b)) continue;
    out.push(b);
  }
  return out;
}

export function useInjectStyleGood(cssText: string) {
  useEffect(() => {
    const head = document.querySelector("head");
    if (!head) return;
    const style = document.createElement("style");
    style.textContent = cssText;
    head.prepend(style);
    return () => {
      style.remove();
    };
  }, [cssText]);
}
declare function useEffect(fn: () => void | (() => void), deps?: unknown[]): void;
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("mui-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("mui-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("filter-with-invariant-flag"), true);
      assert.equal(rules.has("dom-read-write-in-loop"), true);
      assert.equal(rules.has("spread-in-reduce"), true);
      assert.equal(rules.has("object-keys-length-in-loop"), true);
      assert.equal(rules.has("unremoved-style-tag-in-effect"), true);
      assert.equal(badFindings.filter((f) => f.rule === "filter-with-invariant-flag").length, 2);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("React Spectrum mined rules (35-39) detect real perf/leak patterns and produce zero FPs on fixed code", () => {
  withTempRepo(
    {
      "rs-bad.tsx": `
declare function useMemo<T>(fn: () => T, deps: unknown[]): T;
declare function useEffect(fn: () => void | (() => void), deps?: unknown[]): void;
declare function flushSync(fn: () => void): void;

export function useListFormatterBad(options: Intl.ListFormatOptions = {}) {
  return useMemo(() => options.type ?? "conjunction", [options]);
}

const registry = new FinalizationRegistry<string>(() => {});
export function registerWithLeak(target: object, id: string) {
  registry.register(target, id);
  return () => registry.unregister(target);
}

export function observeResizeBad(el: HTMLElement, setSize: (w: number) => void) {
  const ro = new ResizeObserver((entries) => {
    flushSync(() => setSize(entries[0]?.contentRect.width ?? 0));
  });
  ro.observe(el);
  return () => ro.disconnect();
}

export function waitExitBad(el: HTMLElement, onEnd: () => void) {
  const animations = el.getAnimations();
  Promise.all(animations.map((a) => a.finished)).then(() => onEnd());
}

export function useUnclosedObserverBad(el: HTMLElement | null) {
  useEffect(() => {
    if (!el) return;
    const observer = new ResizeObserver(() => {});
    observer.observe(el);
  }, [el]);
}
`,
      "rs-good.tsx": `
declare function useMemo<T>(fn: () => T, deps: unknown[]): T;
declare function useEffect(fn: () => void | (() => void), deps?: unknown[]): void;
declare function flushSync(fn: () => void): void;

const EMPTY_OPTIONS: Intl.ListFormatOptions = {};
export function useListFormatterGood(options: Intl.ListFormatOptions = EMPTY_OPTIONS) {
  return useMemo(() => options.type ?? "conjunction", [options]);
}

const registry = new FinalizationRegistry<string>(() => {});
export function registerClean(target: object, id: string) {
  registry.register(target, id, target);
  return () => registry.unregister(target);
}

export function observeResizeGood(el: HTMLElement, setSize: (w: number) => void) {
  const ro = new ResizeObserver((entries) => {
    setSize(entries[0]?.contentRect.width ?? 0);
  });
  ro.observe(el);
  return () => ro.disconnect();
}

export function waitExitGood(el: HTMLElement, onEnd: () => void) {
  const animations = el.getAnimations();
  Promise.allSettled(animations.map((a) => a.finished)).then(() => onEnd());
}

export function waitExitPerItemCatchGood(el: HTMLElement, onEnd: () => void) {
  const animations = el.getAnimations();
  Promise.all(animations.map((a) => a.finished.catch(() => undefined))).then(() => onEnd());
}

export function useClosedObserverGood(el: HTMLElement | null) {
  useEffect(() => {
    if (!el) return;
    const observer = new ResizeObserver(() => {});
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("rs-bad.tsx"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("rs-good.tsx"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("default-object-in-hook-deps"), true);
      assert.equal(rules.has("finalization-registry-missing-unregister-token"), true);
      assert.equal(rules.has("flush-sync-in-observer-callback"), true);
      assert.equal(rules.has("promise-all-animation-finished"), true);
      assert.equal(rules.has("uncleaned-observer-in-effect"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("VS Code-mined rules detect unregistered emitters, uncleaned async maps, subarray retention, and post-await setTimeout(0) with zero FPs on fixed code", () => {
  withTempRepo(
    {
      "vscode-bad.ts": `
class Disposable {
  _register<T>(d: T): T { return d; }
  dispose(): void {}
}
class Emitter<T> { dispose(): void {} }
class MutableDisposable<T> { dispose(): void {} }

export class LeakingWidget extends Disposable {
  private readonly _onDidChange = new Emitter<void>();
  private readonly _queryCts = new MutableDisposable<unknown>();
  private readonly _inFlight = new Map<string, Promise<void>>();
  private _buffer = new Uint8Array(0);

  async fetchItem(key: string, work: () => Promise<void>) {
    const p = work();
    this._inFlight.set(key, p);
    await p;
    this._inFlight.delete(key);
  }

  onChunk(chunk: Uint8Array, newline: number) {
    this._buffer = chunk.subarray(newline + 1);
  }

  async resumeAfterDecoder(createDecoder: () => Promise<void>, resume: () => void) {
    await createDecoder();
    setTimeout(() => resume());
  }

  logPayload(logService: { trace(msg: string): void }, payload: unknown) {
    logService.trace(\`Received: \${JSON.stringify(payload)}\`);
  }
}
`,
      "vscode-good.ts": `
class Disposable {
  _register<T>(d: T): T { return d; }
  dispose(): void {}
}
class Emitter<T> { dispose(): void {} }
class MutableDisposable<T> { dispose(): void {} }

export class CleanWidget extends Disposable {
  private readonly _onDidChange = this._register(new Emitter<void>());
  private readonly _queryCts = this._register(new MutableDisposable<unknown>());
  private readonly _inFlight = new Map<string, Promise<void>>();
  private _buffer = new Uint8Array(0);

  async fetchItem(key: string, work: () => Promise<void>) {
    const p = work();
    this._inFlight.set(key, p);
    try {
      await p;
    } finally {
      this._inFlight.delete(key);
    }
  }

  async fetchItemSwallowed(key: string, work: () => Promise<void>) {
    this._inFlight.set(key, Promise.resolve());
    try {
      await work();
    } catch {
      // swallowed without throw/return
    }
    this._inFlight.delete(key);
  }

  onChunk(chunk: Uint8Array, newline: number) {
    this._buffer = chunk.slice(newline + 1);
  }

  async resumeAfterDecoder(createDecoder: () => Promise<void>, resume: () => void) {
    await createDecoder();
    resume();
  }

  logPayloadGuarded(logService: { getLevel(): number; trace(msg: string): void }, payload: unknown) {
    if (logService.getLevel() <= 1) {
      logService.trace(\`Received: \${JSON.stringify(payload)}\`);
    }
  }
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("vscode-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("vscode-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("unregistered-emitter-in-disposable"), true);
      assert.equal(rules.has("uncleaned-map-entry-on-throw"), true);
      assert.equal(rules.has("typed-array-subarray-retention"), true);
      assert.equal(rules.has("post-await-settimeout-zero"), true);
      assert.equal(rules.has("eager-stringify-in-trace-log"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("detects TanStack/table-mined Map double-lookup, heavy sort comparator, loop concat, and loop splice with zero FP", () => {
  withTempRepo(
    {
      "table-bad.ts": `
export function countFacets(values: string[]) {
  const counts = new Map<string, number>();
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (counts.has(v)) {
      counts.set(v, (counts.get(v) ?? 0) + 1);
    } else {
      counts.set(v, 1);
    }
  }
  return counts;
}

export function sortByTimestamp(rows: Array<{ createdAt: string }>) {
  return rows.slice().sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
}

export function flattenChunks(chunks: number[][]) {
  let out: number[] = [];
  for (const chunk of chunks) {
    out = out.concat(chunk);
  }
  return out;
}

export function pruneNegative(items: number[]) {
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]! < 0) {
      items.splice(i, 1);
    }
  }
  return items;
}
`,
      "table-good.ts": `
export function countFacetsFast(values: string[]) {
  const counts = new Map<string, number>();
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    const prev = counts.get(v);
    counts.set(v, prev === undefined ? 1 : prev + 1);
  }
  return counts;
}

export function sortByTimestampFast(rows: Array<{ createdAt: string }>) {
  const keyed = rows.map((r) => ({ r, ts: Date.parse(r.createdAt) }));
  keyed.sort((a, b) => a.ts - b.ts);
  return keyed.map((k) => k.r);
}

export function flattenChunksFast(chunks: number[][]) {
  const out: number[] = [];
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) out.push(chunk[i]!);
  }
  return out;
}

export function removeFirstMatch(items: number[], target: number) {
  for (let i = 0; i < items.length; i++) {
    if (items[i] === target) {
      items.splice(i, 1);
      break;
    }
  }
  return items;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("table-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("table-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("map-has-get-set-double-lookup"), true);
      assert.equal(rules.has("sort-comparator-heavy-alloc"), true);
      assert.equal(rules.has("array-concat-in-loop"), true);
      assert.equal(rules.has("array-splice-in-loop"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("detects Next.js-mined structuredClone, Buffer.alloc, decodeURI, flushHeaders, and TextEncoder rules with zero FP", () => {
  withTempRepo(
    {
      "nextjs-bad.ts": `
export function handleRewrites(parsedUrl: { pathname: string }, rewrites: string[]) {
  const cloned = structuredClone(parsedUrl);
  if (rewrites.length === 0) {
    return parsedUrl;
  }
  cloned.pathname = rewrites[0]!;
  return cloned;
}

export function concatChunks(chunks: Uint8Array[], totalBytes: number) {
  const out = Buffer.alloc(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i]!, offset);
    offset += chunks[i]!.byteLength;
  }
  return out;
}

export function decodeSegments(segments: string[]) {
  return segments.map((seg) => decodeURIComponent(seg));
}

export function sendChunk(res: { flushHeaders(): void; write(c: string): void }, chunk: string) {
  res.flushHeaders();
  res.write(chunk);
}

export function encodeLine(text: string) {
  return new TextEncoder().encode(text);
}
`,
      "nextjs-good.ts": `
const sharedEncoder = new TextEncoder();

export function handleRewritesFast(parsedUrl: { pathname: string }, rewrites: string[]) {
  if (rewrites.length === 0) {
    return parsedUrl;
  }
  const cloned = structuredClone(parsedUrl);
  cloned.pathname = rewrites[0]!;
  return cloned;
}

export function concatChunksFast(chunks: Uint8Array[], totalBytes: number) {
  if (chunks.length === 1) return chunks[0]!;
  const out = Buffer.allocUnsafe(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i]!, offset);
    offset += chunks[i]!.byteLength;
  }
  return out;
}

export function decodeSegmentsFast(segments: string[]) {
  return segments.map((seg) => (seg.includes("%") ? decodeURIComponent(seg) : seg));
}

export async function sendSse(
  res: { flushHeaders(): void; write(c: string): void },
  nextEvent: () => Promise<string>,
) {
  res.flushHeaders();
  const data = await nextEvent();
  res.write(data);
}

export function encodeLineFast(text: string) {
  return sharedEncoder.encode(text);
}

let lazyEncoder: TextEncoder | undefined;
export function encodeLazyFast(text: string) {
  return (lazyEncoder ??= new TextEncoder()).encode(text);
}

export function drawCircleBitmap() {
  const bitmap = Buffer.alloc(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      if ((x - 7.5) ** 2 + (y - 7.5) ** 2 > 56) continue;
      bitmap.set([60, 70, 230, 255], (y * 16 + x) * 4);
    }
  }
  return bitmap;
}

export function findCookie(cookies: string[], name: string) {
  for (const c of cookies) {
    if (c.startsWith(name + "=")) {
      return decodeURIComponent(c.slice(name.length + 1));
    }
  }
  return undefined;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("nextjs-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("nextjs-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("unconditional-structured-clone-before-guard"), true);
      assert.equal(rules.has("buffer-alloc-zero-fill-before-overwrite"), true);
      assert.equal(rules.has("unconditional-decode-uri-in-loop"), true);
      assert.equal(rules.has("flush-headers-before-write"), true);
      assert.equal(rules.has("text-encoder-alloc-in-function"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Vite-mined rules (54-57): Object.values.find in loop, Promise listener leak, live HTMLCollection scan, descriptor roundtrip", () => {
  withTempRepo(
    {
      "vite-bad.ts": `
export function findEntryChunks(htmlIds: string[], bundle: Record<string, { type: string; facadeModuleId?: string }>) {
  const out = [];
  for (const id of htmlIds) {
    const chunk = Object.values(bundle).find((c) => c.type === "chunk" && c.facadeModuleId === id);
    if (chunk) out.push(chunk);
  }
  return out;
}

export function preloadCss(link: HTMLLinkElement, dep: string) {
  return new Promise((res, rej) => {
    link.addEventListener("load", res);
    link.addEventListener("error", () => rej(new Error("failed " + dep)));
  });
}

export function preloadDeps(deps: Array<{ href: string }>) {
  const links = document.getElementsByTagName("link");
  return deps.map((dep) => {
    for (let i = links.length - 1; i >= 0; i--) {
      if (links[i].href === dep.href) return true;
    }
    return false;
  });
}

export function injectSsrFlag(options: Record<string, any> | undefined, ssr: boolean) {
  return Object.defineProperties(
    {},
    {
      ...(options ? Object.getOwnPropertyDescriptors(options) : {}),
      ssr: { value: ssr, writable: true, enumerable: true, configurable: true },
    },
  );
}
`,
      "vite-good.ts": `
export function findEntryChunksFast(htmlIds: string[], bundle: Record<string, { type: string; facadeModuleId?: string }>) {
  const index = new Map<string, { type: string; facadeModuleId?: string }>();
  for (const c of Object.values(bundle)) {
    if (c.type === "chunk" && c.facadeModuleId) index.set(c.facadeModuleId, c);
  }
  const out = [];
  for (const id of htmlIds) {
    const chunk = index.get(id);
    if (chunk) out.push(chunk);
  }
  return out;
}

export function findPerItemLocal(records: Array<Record<string, number>>) {
  return records.map((rec) => Object.values(rec).find((v) => v > 0));
}

export function preloadCssClean(link: HTMLLinkElement, dep: string) {
  return new Promise((res, rej) => {
    const onSettle = (e: Event) => {
      link.removeEventListener("load", onSettle);
      link.removeEventListener("error", onSettle);
      if (e.type === "error") rej(new Error("failed " + dep));
      else res(e);
    };
    link.addEventListener("load", onSettle);
    link.addEventListener("error", onSettle);
  });
}

export function preloadCssWithSignal(link: HTMLLinkElement, dep: string) {
  return new Promise((res, rej) => {
    const ac = new AbortController();
    link.addEventListener("load", (e) => { ac.abort(); res(e); }, { signal: ac.signal });
    link.addEventListener("error", () => { ac.abort(); rej(new Error(dep)); }, { signal: ac.signal });
  });
}

export function preloadDepsFast(deps: Array<{ href: string }>) {
  const links = document.getElementsByTagName("link");
  const seen = new Set<string>();
  for (let i = links.length - 1; i >= 0; i--) {
    seen.add(links[i].href);
  }
  return deps.map((dep) => seen.has(dep.href));
}

export function clearShadowRoots(roots: ParentNode[]) {
  for (const root of roots) {
    const lines = root.querySelectorAll("[data-line]");
    for (const line of lines) {
      line.removeAttribute("data-selected");
    }
  }
}

export function connectSocketPersistentClose(socket: WebSocket, onDisconnect: () => void) {
  let opened = false;
  return new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => { opened = true; resolve(); }, { once: true });
    socket.addEventListener("close", () => {
      if (!opened) reject(new Error("closed"));
      else onDisconnect();
    });
  });
}

export function injectSsrFlagFast(options: Record<string, any> | undefined, ssr: boolean) {
  const out: Record<string, any> = {};
  if (options) {
    for (const key of Reflect.ownKeys(options)) {
      const desc = Reflect.getOwnPropertyDescriptor(options, key)!;
      if (desc.writable && desc.enumerable && desc.configurable && key !== "__proto__") {
        out[key as any] = desc.value;
      } else {
        Object.defineProperty(out, key, desc);
      }
    }
  }
  out.ssr = ssr;
  return out;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("vite-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("vite-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("object-values-find-in-loop"), true);
      assert.equal(rules.has("promise-listener-leak-on-settle"), true);
      assert.equal(rules.has("live-html-collection-scan-in-loop"), true);
      assert.equal(rules.has("descriptor-roundtrip-clone"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Excalidraw-mined rules (Rules 58-61): Set-in-loop, object-spread-in-loop, wasm-delete, canvas-in-loop", () => {
  withTempRepo(
    {
      "excalidraw-bad.ts": `
// Rule 58: set-from-array-in-loop (Excalidraw #12180 / #12183)
export function updateBound(changed: { id: string }[], all: { id: string }[]) {
  const hits: string[] = [];
  for (const el of all) {
    const ids = new Set(changed.map((c) => c.id));
    if (ids.has(el.id)) {
      hits.push(el.id);
    }
  }
  return hits;
}

export function checkInlineSet(changed: string[], all: string[]) {
  return all.filter((id) => new Set(changed).has(id));
}

// Rule 59: object-spread-accumulate-in-loop (Excalidraw #12692)
export function selectGroups(elements: { groupId?: string }[], state: Record<string, any>) {
  let nextState = state;
  for (const el of elements) {
    if (el.groupId) {
      nextState = { ...nextState, [el.groupId]: true };
    }
  }
  return nextState;
}

export function mergeGroupState(items: Record<string, any>[], init: Record<string, any>) {
  let acc = init;
  for (const item of items) {
    acc = { ...acc, ...item };
  }
  return acc;
}

// Rule 60: wasm-delete-without-finally (Excalidraw #12755)
// woff2 wasm vector conversion
export function convertWasmVector(vector: { size(): number; get(i: number): number; delete(): void }) {
  const arr: number[] = [];
  for (let i = 0; i < vector.size(); i++) {
    arr.push(vector.get(i));
  }
  vector.delete();
  return new Uint8Array(arr);
}

// Rule 61: canvas-create-in-loop (Excalidraw #8267 / #13106)
export function renderLabels(ctx: CanvasRenderingContext2D, labels: string[]) {
  for (const label of labels) {
    const tempCanvas = document.createElement("canvas");
    tempCanvas.width = 200;
    tempCanvas.height = 40;
    const tempCtx = tempCanvas.getContext("2d")!;
    tempCtx.fillText(label, 0, 20);
    ctx.drawImage(tempCanvas, 0, 0);
  }
}
`,
      "excalidraw-good.ts": `
// Rule 58 fixed: hoisted Set + mutated/escaping Set are allowed
export function updateBoundFast(changed: { id: string }[], all: { id: string }[]) {
  const ids = new Set(changed.map((c) => c.id));
  const hits: string[] = [];
  for (const el of all) {
    if (ids.has(el.id)) hits.push(el.id);
  }
  return hits;
}

export function clonePerIterationSet(base: string[], items: string[]) {
  const results: Set<string>[] = [];
  for (const item of items) {
    const copy = new Set(base);
    copy.add(item);
    results.push(copy);
  }
  return results;
}

// Rule 59 fixed: fixed-field struct update & mutated local clone
export function sumTotals(items: { count: number }[]) {
  let totals = { count: 0, seen: 0 };
  for (const item of items) {
    totals = { ...totals, count: totals.count + item.count, seen: totals.seen + 1 };
  }
  return totals;
}

export function selectGroupsFast(elements: { groupId?: string }[], state: Record<string, any>) {
  const nextState = { ...state };
  for (const el of elements) {
    if (el.groupId) nextState[el.groupId] = true;
  }
  return nextState;
}

// Rule 60 fixed: wrapped in try/finally + non-WASM cursor.delete()
// woff2 wasm vector conversion
export function convertWasmVectorSafe(vector: { size(): number; get(i: number): number; delete(): void }) {
  try {
    const arr: number[] = [];
    for (let i = 0; i < vector.size(); i++) {
      arr.push(vector.get(i));
    }
    return new Uint8Array(arr);
  } finally {
    vector.delete();
  }
}

export function deleteIdbRow(cursor: { delete(): void }) {
  const ok = Boolean(cursor);
  if (ok) cursor.delete();
}

// Rule 61 fixed: hoisted scratch canvas & escaping cached canvases
export function renderLabelsFast(ctx: CanvasRenderingContext2D, labels: string[]) {
  const tempCanvas = document.createElement("canvas");
  tempCanvas.width = 200;
  tempCanvas.height = 40;
  const tempCtx = tempCanvas.getContext("2d")!;
  for (const label of labels) {
    tempCtx.clearRect(0, 0, 200, 40);
    tempCtx.fillText(label, 0, 20);
    ctx.drawImage(tempCanvas, 0, 0);
  }
}

export function buildTileCache(tiles: number[]) {
  const cache = new Map<number, HTMLCanvasElement>();
  for (const tile of tiles) {
    const c = document.createElement("canvas");
    cache.set(tile, c);
  }
  return cache;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("excalidraw-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("excalidraw-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("set-from-array-in-loop"), true);
      assert.equal(rules.has("object-spread-accumulate-in-loop"), true);
      assert.equal(rules.has("wasm-delete-without-finally"), true);
      assert.equal(rules.has("canvas-create-in-loop"), true);
      assert.equal(
        badFindings.filter((f) => f.rule === "set-from-array-in-loop").length,
        2,
        "should detect both local read-only Set and inline Set in loop",
      );
      assert.equal(
        badFindings.filter((f) => f.rule === "object-spread-accumulate-in-loop").length,
        2,
        "should detect both computed-key and dynamic-spread accumulation in loop",
      );
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("tldraw-mined rules (Rules 62-66): positive detections and zero false positives on fixed code", () => {
  withTempRepo(
    {
      "tldraw-bad.tsx": `
import React, { memo, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

// Rule 62: dangerously-set-inner-html-inline-object
export function RichLabelBad({ html, sanitize }: { html: string; sanitize: (s: string) => string }) {
  return <div dangerouslySetInnerHTML={{ __html: sanitize(html) }} />;
}

// Rule 63: math-sqrt-in-distance-compare
export function findNearbyBad(points: Array<{ x: number; y: number }>, cx: number, cy: number, r: number) {
  const hits = [];
  for (const p of points) {
    if (Math.hypot(p.x - cx, p.y - cy) < r) {
      hits.push(p);
    }
  }
  return hits;
}

export function findNearestBad(points: Array<{ x: number; y: number }>, cx: number, cy: number) {
  let best = Infinity;
  for (const p of points) {
    const dx = p.x - cx;
    const dy = p.y - cy;
    if (Math.sqrt(dx * dx + dy * dy) < best) {
      best = Math.sqrt(dx * dx + dy * dy);
    }
  }
  return best;
}

// Rule 64: inline-callback-prop-in-memo-map
const PaletteRow = memo(function PaletteRow({ label, onHover }: { label: string; onHover: () => void }) {
  return <div onPointerMove={onHover}>{label}</div>;
});

export function PaletteListBad({ items, onHover }: { items: string[]; onHover: (i: number) => void }) {
  return (
    <div>
      {items.map((label, i) => (
        <PaletteRow key={label} label={label} onHover={() => onHover(i)} />
      ))}
    </div>
  );
}

// Rule 65: effect-only-resets-ref
export function ToolbarBad({ camera }: { camera: { x: number; y: number } }) {
  const boundsCacheRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    boundsCacheRef.current = undefined;
  }, [camera]);
  return <div>{boundsCacheRef.current ?? 0}</div>;
}

// Rule 66: use-sync-external-store-unstable-snapshot
export function useBadStore(store: { subscribe: (cb: () => void) => () => void; items: string[] }) {
  return useSyncExternalStore(
    store.subscribe,
    () => ({ count: store.items.length }),
  );
}
`,
      "tldraw-good.tsx": `
import React, { memo, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

// Rule 62 fixed: memoized { __html } wrapper, static literal, script tag, or SVG foreignObject export
export function RichLabelGood({ html }: { html: string }) {
  const markup = useMemo(() => ({ __html: html }), [html]);
  return (
    <div>
      <div dangerouslySetInnerHTML={markup} />
      <div dangerouslySetInnerHTML={{ __html: "<b>static</b>" }} />
      <script dangerouslySetInnerHTML={{ __html: html }} />
      <svg>
        <foreignObject>
          <div dangerouslySetInnerHTML={{ __html: html }} />
        </foreignObject>
      </svg>
    </div>
  );
}

// Rule 63 fixed: compare squared distances in loop, or non-sum Math.sqrt(n) prime bound
export function findNearbyGood(points: Array<{ x: number; y: number }>, cx: number, cy: number, r: number) {
  const r2 = r * r;
  const hits = [];
  for (const p of points) {
    const dx = p.x - cx;
    const dy = p.y - cy;
    if (dx * dx + dy * dy < r2) {
      hits.push(p);
    }
  }
  return hits;
}

export function isPrime(n: number) {
  for (let i = 2; i <= Math.sqrt(n); i++) {
    if (n % i === 0) return false;
  }
  return true;
}

// Rule 64 fixed: pass primitive index + stable handler to memoized row
const PaletteRowGood = memo(function PaletteRowGood({
  label,
  index,
  onHover,
}: {
  label: string;
  index: number;
  onHover: (i: number) => void;
}) {
  return <div onPointerMove={() => onHover(index)}>{label}</div>;
});

export function PaletteListGood({ items, onHover }: { items: string[]; onHover: (i: number) => void }) {
  return (
    <div>
      {items.map((label, i) => (
        <PaletteRowGood key={label} label={label} index={i} onHover={onHover} />
      ))}
    </div>
  );
}

// Rule 65 fixed: latest-callback ref sync (assigns dep, not reset literal)
export function LatestCallbackGood({ onEvent }: { onEvent: () => void }) {
  const latestRef = useRef(onEvent);
  useEffect(() => {
    latestRef.current = onEvent;
  }, [onEvent]);
  return <div />;
}

// Rule 66 fixed: stable cached snapshot reference
export function useGoodStore(store: { subscribe: (cb: () => void) => () => void; getSnapshot: () => unknown }) {
  return useSyncExternalStore(store.subscribe, () => store.getSnapshot());
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("tldraw-bad.tsx"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("tldraw-good.tsx"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("dangerously-set-inner-html-inline-object"), true);
      assert.equal(rules.has("math-sqrt-in-distance-compare"), true);
      assert.equal(rules.has("inline-callback-prop-in-memo-map"), true);
      assert.equal(rules.has("effect-only-resets-ref"), true);
      assert.equal(rules.has("use-sync-external-store-unstable-snapshot"), true);
      assert.equal(
        badFindings.filter((f) => f.rule === "math-sqrt-in-distance-compare").length,
        2,
        "should detect both Math.hypot and Math.sqrt(dx*dx + dy*dy) comparisons in loops",
      );
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 67-70: cal.com-mined Prisma N+1, findMany-for-count, Promise.all DB map, and non-short-circuit reduce", () => {
  withTempRepo(
    {
      "calcom-bad.ts": `
export async function syncHostGroups(tx: any, groups: { id: string; name: string }[]) {
  for (const group of groups) {
    await tx.hostGroup.update({
      where: { id: group.id },
      data: { name: group.name },
    });
  }
}

export async function hasActiveBookings(prisma: any, userId: number) {
  const rows = await prisma.booking.findMany({
    where: { userId, status: "ACCEPTED" },
  });
  return rows.length > 0;
}

export async function enrichReschedulers(prisma: any, bookings: { fromReschedule?: string }[]) {
  return await Promise.all(
    bookings.map(async (booking) => {
      if (!booking.fromReschedule) return null;
      return await prisma.booking.findUnique({
        where: { uid: booking.fromReschedule },
        select: { rescheduledBy: true },
      });
    }),
  );
}

export function findOptionSlow(attrs: { options: { id: string }[] }[], targetId: string) {
  return attrs.reduce<{ id: string } | null>((found, attr) => {
    if (found) return found;
    return attr.options.find((o) => o.id === targetId) || null;
  }, null);
}
`,
      "calcom-good.ts": `
export async function fetchBatchedChunks(prisma: any, chunks: number[][]) {
  const out = [];
  for (const chunk of chunks) {
    const rows = await prisma.booking.findMany({
      where: { userId: { in: chunk } },
    });
    for (const r of rows) out.push(r);
  }
  return out;
}

export async function paginateBookings(prisma: any) {
  const all = [];
  for (let skip = 0; skip < 1000; skip += 100) {
    const page = await prisma.booking.findMany({ take: 100, skip });
    for (const p of page) all.push(p);
  }
  return all;
}

export async function countActiveBookings(prisma: any, userId: number) {
  const total = await prisma.booking.count({
    where: { userId, status: "ACCEPTED" },
  });
  return total > 0;
}

export async function fetchChunksInParallel(prisma: any, chunks: number[][]) {
  return await Promise.all(
    chunks.map((chunk) =>
      prisma.booking.findMany({
        where: { userId: { in: chunk } },
      }),
    ),
  );
}

export function findOptionFast(attrs: { options: { id: string }[] }[], targetId: string) {
  for (const attr of attrs) {
    const match = attr.options.find((o) => o.id === targetId);
    if (match) return match;
  }
  return null;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("calcom-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("calcom-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("prisma-n-plus-one-in-loop"), true);
      assert.equal(rules.has("prisma-findmany-for-count"), true);
      assert.equal(rules.has("promise-all-db-query-in-map"), true);
      assert.equal(rules.has("reduce-early-match-no-short-circuit"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 71-75: outline-mined sync KDF, Sequelize N+1 in loop, Promise.all ORM map, ProseMirror descendants, unmounted createRoot", () => {
  withTempRepo(
    {
      "outline-bad.ts": `
import crypto from "node:crypto";
import { createRoot } from "react-dom/client";
import { Plugin } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";

export function mountWidget() {
  const btn = document.createElement("button");
  createRoot(btn).render(null);
  return btn;
}

export function hashSession(secret: string, salt: string) {
  return crypto.scryptSync(secret, salt, 64).toString("hex");
}

export async function removeGroupMembers(groupUsers: { userId: string }[], User: any) {
  const users = [];
  for (const gu of groupUsers) {
    const user = await User.findByPk(gu.userId);
    if (user) users.push(user);
  }
  return users;
}

export async function loadCollections(ids: string[], Collection: any) {
  return await Promise.all(
    ids.map((id) => Collection.findByPk(id)),
  );
}

export function createPlaceholderPlugin() {
  return new Plugin({
    props: {
      decorations(state: any) {
        const decos: any[] = [];
        state.doc.descendants((node: any, pos: number) => {
          if (node.isTextblock) decos.push(Decoration.node(pos, pos + node.nodeSize, {}));
        });
        return DecorationSet.create(state.doc, decos);
      },
    },
  });
}

export function createUnguardedApplyPlugin() {
  return new Plugin({
    state: {
      init: () => DecorationSet.empty,
      apply(_tr: any, _prev: any, _old: any, newState: any) {
        const decos: any[] = [];
        newState.doc.descendants((node: any, pos: number) => {
          decos.push(Decoration.node(pos, pos + node.nodeSize, {}));
        });
        return DecorationSet.create(newState.doc, decos);
      },
    },
  });
}
`,
      "outline-good.ts": `
import crypto from "node:crypto";
import { createRoot } from "react-dom/client";
import { Op } from "sequelize";
import { Plugin } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";

export function mountWidgetClean() {
  const btn = document.createElement("button");
  const root = createRoot(btn);
  root.render(null);
  return () => root.unmount();
}

export function hashSessionFast(secret: string, salt: string) {
  return crypto.createHmac("sha256", secret).update(salt).digest("hex");
}

export async function removeGroupMembersBatched(
  groupUsers: { userId: string }[],
  User: any,
) {
  const ids = groupUsers.map((gu) => gu.userId);
  return await User.findAll({ where: { id: { [Op.in]: ids } } });
}

export async function loadCollectionsInChunks(chunks: string[][], Collection: any) {
  return await Promise.all(
    chunks.map((chunk) => Collection.findAll({ where: { id: { [Op.in]: chunk } } })),
  );
}

export function createCachedPlugin() {
  return new Plugin({
    state: {
      init: () => DecorationSet.empty,
      apply(tr: any, prev: any, _old: any, newState: any) {
        if (!tr.docChanged) return prev.map(tr.mapping, tr.doc);
        const decos: any[] = [];
        newState.doc.descendants((node: any, pos: number) => {
          decos.push(Decoration.node(pos, pos + node.nodeSize, {}));
        });
        return DecorationSet.create(newState.doc, decos);
      },
    },
    props: {
      decorations(state: any) {
        return this.getState(state);
      },
    },
  });
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("outline-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("outline-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("sync-kdf-in-runtime"), true);
      assert.equal(rules.has("sequelize-n-plus-one-in-loop"), true);
      assert.equal(rules.has("promise-all-orm-query-in-map"), true);
      assert.equal(rules.has("prosemirror-doc-descendants-on-every-tx"), true);
      assert.equal(rules.has("unmounted-react-create-root"), true);
      assert.equal(
        badFindings.filter((f) => f.rule === "prosemirror-doc-descendants-on-every-tx").length,
        2,
      );
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 76-80: backstage-mined interval leaks, Knex N+1, single-read tx, and late SSE close listener", () => {
  withTempRepo(
    {
      "backstage-bad.ts": `
export async function buildDocsBad(runBuild: () => Promise<boolean>, log: (msg: string) => void) {
  const interval = setInterval(() => {
    log("still building...");
  }, 10000);
  const updated = await runBuild();
  clearInterval(interval);
  return updated;
}

export function waitForBad(fn: () => boolean, maxTicks: number) {
  return new Promise<void>((resolve, reject) => {
    let count = 0;
    const handle = setInterval(() => {
      if (count++ > maxTicks) {
        reject(new Error("Timed out"));
        return;
      }
      if (fn()) {
        clearInterval(handle);
        resolve();
      }
    }, 100);
  });
}

export async function updateChildrenBad(tx: any, items: { ref: string; hash: string }[]) {
  for (const item of items) {
    await tx("refresh_state")
      .where("entity_ref", item.ref)
      .update({ unprocessed_hash: item.hash });
  }
}

export async function listParentsBad(db: any, refs: string[]) {
  return await db.transaction(async (tx: any) => {
    return tx("refresh_state_references")
      .whereIn("target_entity_ref", refs)
      .select();
  });
}

export function registerEventsRouteBad(router: any, authorize: (req: any) => Promise<void>, observe: () => { unsubscribe(): void }) {
  router.get("/events", async (req: any, res: any) => {
    await authorize(req);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const sub = observe();
    req.on("close", () => {
      sub.unsubscribe();
    });
  });
}
`,
      "backstage-good.ts": `
export async function buildDocsGood(runBuild: () => Promise<boolean>, log: (msg: string) => void) {
  const interval = setInterval(() => {
    log("still building...");
  }, 10000);
  try {
    return await runBuild();
  } finally {
    clearInterval(interval);
  }
}

export function waitForGood(fn: () => boolean, maxTicks: number) {
  return new Promise<void>((resolve, reject) => {
    let count = 0;
    const handle = setInterval(() => {
      if (count++ > maxTicks) {
        clearInterval(handle);
        reject(new Error("Timed out"));
        return;
      }
      if (fn()) {
        clearInterval(handle);
        resolve();
      }
    }, 100);
  });
}

export function waitForGoodHelper(popup: { closed: boolean }) {
  return new Promise<void>((_resolve, reject) => {
    const intervalId = setInterval(() => {
      if (popup.closed) {
        reject(new Error("Popup closed"));
        done();
      }
    }, 100);
    function done() {
      clearInterval(intervalId);
    }
  });
}

export async function startDiagnosticsGood(startWorker: () => Promise<void>) {
  const summaryTimer = setInterval(() => {}, 5000);
  await startWorker();
  return {
    stop() {
      clearInterval(summaryTimer);
    },
  };
}

export async function updateChildrenGood(tx: any, chunks: string[][]) {
  for (const chunk of chunks) {
    await tx("refresh_state").whereIn("entity_ref", chunk).select();
  }
}

export async function listParentsGood(db: any, refs: string[]) {
  return await db("refresh_state_references")
    .whereIn("target_entity_ref", refs)
    .select();
}

export async function lockAndReadGood(db: any, refs: string[]) {
  return await db.transaction(async (tx: any) => {
    return tx("refresh_state_references")
      .whereIn("target_entity_ref", refs)
      .select()
      .forUpdate();
  });
}

export function registerEventsRouteGood(router: any, authorize: (req: any) => Promise<void>, observe: () => { unsubscribe(): void }) {
  router.get("/events", async (req: any, res: any) => {
    let closed = false;
    req.on("close", () => {
      closed = true;
    });
    await authorize(req);
    if (closed || req.destroyed || res.writableEnded) return;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const sub = observe();
    req.on("close", () => {
      sub.unsubscribe();
    });
  });
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("backstage-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("backstage-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("setinterval-cleared-outside-finally"), true);
      assert.equal(rules.has("promise-interval-leak-on-settle"), true);
      assert.equal(rules.has("knex-n-plus-one-in-loop"), true);
      assert.equal(rules.has("knex-single-read-transaction"), true);
      assert.equal(rules.has("sse-close-listener-after-await"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 81-84: prisma-mined V8 hidden-class and WeakMap GC retention rules detect anti-patterns with 0 FPs on fixed code", () => {
  withTempRepo(
    {
      "prisma-bad.ts": `
const txCache = new WeakMap<object, { tx: object; startedAt: number }>();

export function runQueryBad(cursor: AsyncIterable<unknown>) {
  async function* read() {
    yield* cursor;
  }
  return read();
}

export function trackTransactionBad(driverTx: object) {
  txCache.set(driverTx, { tx: driverTx, startedAt: Date.now() });
}

export function buildRowResultsBad(batches: Array<{ rows: unknown[] }>) {
  const out = [];
  for (const batch of batches) {
    out.push({
      get rowCount() {
        return batch.rows.length;
      },
    });
  }
  return out;
}

export function extendContextBad(base: Record<string, unknown>, txId: string) {
  const proto = { txId, active: true };
  return Object.create(proto);
}
`,
      "prisma-good.ts": `
const txMetaCache = new WeakMap<object, { startedAt: number }>();
const scopedTxCache = new WeakMap<object, { tx: object; startedAt: number }>();

async function* readHoisted(cursor: AsyncIterable<unknown>) {
  yield* cursor;
}

export function runQueryGood(cursor: AsyncIterable<unknown>) {
  return readHoisted(cursor);
}

export function runEffectGood(Effect: { gen: (fn: () => Generator) => unknown }) {
  return Effect.gen(function* () {
    return 42;
  });
}

export function trackTransactionGood(driverTx: object) {
  txMetaCache.set(driverTx, { startedAt: Date.now() });
}

export async function runWithScopedTxGood(driverTx: object, work: () => Promise<void>) {
  scopedTxCache.set(driverTx, { tx: driverTx, startedAt: Date.now() });
  try {
    await work();
  } finally {
    scopedTxCache.delete(driverTx);
  }
}

class RowResult {
  constructor(private readonly rows: unknown[]) {}
  get rowCount() {
    return this.rows.length;
  }
}

export function buildRowResultsGood(batches: Array<{ rows: unknown[] }>) {
  const out = [];
  for (const batch of batches) {
    out.push(new RowResult(batch.rows));
  }
  return out;
}

const SHARED_PROTO = { active: true };
export function extendContextGood(base: Record<string, unknown>, txId: string) {
  return { ...base, txId, active: true };
}
export function createFromSharedProtoGood() {
  return Object.create(SHARED_PROTO);
}
export function createNullProtoGood() {
  return Object.create(null);
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("prisma-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("prisma-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("per-call-generator-in-function"), true);
      assert.equal(rules.has("weakmap-value-retains-key"), true);
      assert.equal(rules.has("per-call-getter-in-object-literal"), true);
      assert.equal(rules.has("per-call-object-create-prototype"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 85-88 (tRPC-mined): iterator short-circuit, Promise.race outer promise in loop, post-await abort listener, discarded .map, and lineAggregate rescan", () => {
  withTempRepo(
    {
      "trpc-bad.ts": `
export function isAllClosedBad(controllers: Map<number, { closed: boolean }>): boolean {
  return Array.from(controllers.values()).every((c) => c.closed);
}

export function hasActiveKeyBad(items: Map<string, number>): boolean {
  return [...items.keys()].some((k) => k.startsWith("active:"));
}

export async function consumeStreamBad(
  iterator: AsyncIterator<string>,
  signal: AbortSignal,
): Promise<string[]> {
  const out: string[] = [];
  const signalPromise = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  while (true) {
    const res = await Promise.race([iterator.next(), signalPromise]);
    if (res.done) break;
    out.push(res.value);
  }
  return out;
}

export async function connectSseBad(
  getUrl: () => Promise<string>,
  signal: AbortSignal,
  close: () => void,
) {
  const url = await getUrl();
  signal.addEventListener("abort", () => close(), { once: true });
  return url;
}

export function dispatchMessagesBad(msgs: string[], handle: (m: string, i: number) => void) {
  msgs.map((msg, idx) => handle(msg, idx));
}

export function createLineParserBad() {
  let lineAggregate = "";
  return function onChunk(chunk: string): string[] {
    lineAggregate += chunk;
    const parts = lineAggregate.split("\\n");
    lineAggregate = parts.pop() ?? "";
    return parts;
  };
}
`,
      "trpc-good.ts": `
export function isAllClosedGood(controllers: Map<number, { closed: boolean }>): boolean {
  for (const c of controllers.values()) {
    if (!c.closed) return false;
  }
  return true;
}

export function deleteMatchingSnapshotGood(items: Map<string, number>): boolean {
  return [...items.keys()].some((k) => {
    if (k.startsWith("dead:")) {
      items.delete(k);
      return true;
    }
    return false;
  });
}

export async function consumeStreamGood(
  iterator: AsyncIterator<string>,
  raceUnsubscribable: <T>(ps: Promise<T>[]) => Promise<T>,
  signalPromise: Promise<never>,
): Promise<string[]> {
  const out: string[] = [];
  while (true) {
    const res = await raceUnsubscribable([iterator.next(), signalPromise]);
    if (res.done) break;
    out.push(res.value);
  }
  return out;
}

export async function connectSseGood(
  getUrl: () => Promise<string>,
  signal: AbortSignal,
  close: () => void,
) {
  if (signal.aborted) {
    close();
    return null;
  }
  const onAbort = () => close();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const url = await getUrl();
    if (signal.aborted) return null;
    return url;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export async function connectWithHelperGuardGood(
  getUrl: () => Promise<string>,
  signal: AbortSignal,
  stoppedByAbort: () => boolean,
  close: () => void,
) {
  const url = await getUrl();
  if (stoppedByAbort()) return null;
  const onAbort = () => close();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return url;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function dispatchMessagesGood(msgs: string[], handle: (m: string, i: number) => void) {
  for (let i = 0; i < msgs.length; i++) {
    handle(msgs[i], i);
  }
}

export function mapResultsGood(msgs: string[]): number[] {
  return msgs.map((m) => m.length);
}

export function createLineParserGood() {
  let lineAggregate = "";
  return function onChunk(chunk: string): string[] {
    const parts = chunk.split("\\n");
    const rest = parts.pop() ?? "";
    const out: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      out.push(i === 0 ? lineAggregate + parts[i] : parts[i]);
    }
    lineAggregate = parts.length === 0 ? lineAggregate + rest : rest;
    return out;
  };
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("trpc-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("trpc-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("array-from-iterator-short-circuit"), true);
      assert.equal(rules.has("promise-race-outer-promise-in-loop"), true);
      assert.equal(rules.has("abort-listener-after-await"), true);
      assert.equal(rules.has("discarded-array-map"), true);
      assert.equal(rules.has("stream-buffer-rescan"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("grafana-mined rules (Rules 89-92): uncleared-performance-measure, hoc-call-in-react-render, rhf-watch-from-form-context, sort-comparator-linear-scan", () => {
  withTempRepo(
    {
      "grafana-bad.tsx": `
import React from "react";
import { useFormContext } from "react-hook-form";
import { withErrorBoundary } from "@grafana/ui";

export function recordDashboardLoad(startMark: string) {
  const m = performance.measure("dashboard_load", startMark);
  return m.duration;
}

export function ExtensionSlot({ Inner, ...props }: { Inner: React.ComponentType<any> }) {
  const Wrapped = withErrorBoundary(Inner, { title: "Error" });
  return <Wrapped {...props} />;
}

export function AnnotationsStep() {
  const { watch } = useFormContext();
  const annotations = watch("annotations");
  return <div>{String(annotations)}</div>;
}

export function sortDataSources(
  items: Array<{ uid: string; name: string }>,
  favoriteUids: string[],
) {
  return [...items].sort((a, b) => {
    const aFav = favoriteUids.includes(a.uid) ? 0 : 1;
    const bFav = favoriteUids.includes(b.uid) ? 0 : 1;
    return aFav - bFav;
  });
}
`,
      "grafana-good.tsx": `
import React from "react";
import { useFormContext, useWatch } from "react-hook-form";
import { withErrorBoundary } from "@grafana/ui";

export function recordDashboardLoadGood(startMark: string) {
  const m = performance.measure("dashboard_load", startMark);
  performance.clearMeasures("dashboard_load");
  return m.duration;
}

const BaseInner = (props: { label: string }) => <span>{props.label}</span>;
const WrappedInner = withErrorBoundary(BaseInner, { title: "Error" });

export function ExtensionSlotGood(props: { label: string }) {
  return <WrappedInner {...props} />;
}

export function MemoizedWrapperGood(props: { label: string }) {
  const Wrapper = React.useMemo(
    () => React.memo(({ text }: { text: string }) => <div>{text}</div>),
    [],
  );
  return <Wrapper text={props.label} />;
}

const STAGE_ORDER = ["init", "run", "done"] as const;

export function sortByStageGood(items: Array<{ stage: string }>) {
  return [...items].sort(
    (a, b) => STAGE_ORDER.indexOf(a.stage as any) - STAGE_ORDER.indexOf(b.stage as any),
  );
}

export function AnnotationsStepGood() {
  const { control } = useFormContext();
  const annotations = useWatch({ control, name: "annotations" });
  return <div>{String(annotations)}</div>;
}

export function sortDataSourcesGood(
  items: Array<{ uid: string; name: string }>,
  favoriteUids: string[],
) {
  const favSet = new Set(favoriteUids);
  return [...items].sort((a, b) => {
    const aFav = favSet.has(a.uid) ? 0 : 1;
    const bFav = favSet.has(b.uid) ? 0 : 1;
    return aFav - bFav;
  });
}

export function sortByStaticOrderGood(items: Array<{ kind: string }>) {
  return [...items].sort(
    (a, b) => ["error", "warn", "info"].indexOf(a.kind) - ["error", "warn", "info"].indexOf(b.kind),
  );
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("grafana-bad.tsx"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("grafana-good.tsx"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("uncleared-performance-measure"), true);
      assert.equal(rules.has("hoc-call-in-react-render"), true);
      assert.equal(rules.has("rhf-watch-from-form-context"), true);
      assert.equal(rules.has("sort-comparator-linear-scan"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Directus-mined Rules 93-97: promise-race-timeout-leak, promise-race-subscribe-leak, timeout-missing-listener-cleanup, sequential-await-before-queue-add, redis-keys-blocking-scan", () => {
  withTempRepo(
    {
      "src/directus-bad.ts": `
export async function getSchemaBad(bus: any, key: string, ms: number) {
  const timeout = new Promise((_, reject) => setTimeout(reject, ms));
  const subscription = new Promise((resolve, reject) => {
    function listener(msg: any) {
      bus.unsubscribe(key, listener);
      resolve(msg);
    }
    bus.subscribe(key, listener).catch(reject);
  });
  return Promise.race([timeout, subscription]);
}

export function pingClientsBad(emitter: any, clients: Set<any>, freq: number) {
  const pending = new Set(clients);
  const timeout = setTimeout(() => {
    for (const c of pending) c.close();
  }, freq);
  const watcher = (ev: any) => {
    pending.delete(ev.client);
    if (pending.size === 0) {
      clearTimeout(timeout);
      emitter.offAction("ws.message", watcher);
    }
  };
  emitter.onAction("ws.message", watcher);
}

export async function syncExtensionsBad(disk: any, files: string[], queue: any) {
  for (const filepath of files) {
    const unchanged = await disk.stat(filepath);
    if (unchanged) continue;
    const stream = await disk.read(filepath);
    queue.add(() => stream.pipe());
  }
  await queue.onIdle();
}

export async function clearCacheBad(redisClient: any, ns: string) {
  const keys = await redisClient.keys(\`\${ns}:*\`);
  if (keys.length > 0) await redisClient.del(...keys);
}
`,
      "src/directus-good.ts": `
export async function getSchemaGood(bus: any, key: string, ms: number) {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let listener: ((msg: any) => void) | undefined;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(reject, ms);
  });
  const subscription = new Promise((resolve, reject) => {
    listener = (msg: any) => resolve(msg);
    bus.subscribe(key, listener).catch(reject);
  });
  try {
    return await Promise.race([timeout, subscription]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (listener) await bus.unsubscribe(key, listener);
  }
}

export function pingClientsGood(emitter: any, clients: Set<any>, freq: number) {
  const pending = new Set(clients);
  const timeout = setTimeout(() => {
    for (const c of pending) c.close();
    emitter.offAction("ws.message", watcher);
  }, freq);
  const watcher = (ev: any) => {
    pending.delete(ev.client);
    if (pending.size === 0) {
      clearTimeout(timeout);
      emitter.offAction("ws.message", watcher);
    }
  };
  emitter.onAction("ws.message", watcher);
}

export async function syncExtensionsGood(disk: any, files: string[], queue: any, tracker: any) {
  for (const filepath of files) {
    await tracker.passedFile(filepath);
    queue.add(async () => {
      const unchanged = await disk.stat(filepath);
      if (unchanged) return;
      const stream = await disk.read(filepath);
      await stream.pipe();
    });
  }
  await queue.onIdle();
}

export async function clearCacheGood(redisClient: any, ns: string) {
  await redisClient.unlink(ns);
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("directus-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("directus-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("promise-race-timeout-leak"), true);
      assert.equal(rules.has("promise-race-subscribe-leak"), true);
      assert.equal(rules.has("timeout-missing-listener-cleanup"), true);
      assert.equal(rules.has("sequential-await-before-queue-add"), true);
      assert.equal(rules.has("redis-keys-blocking-scan"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("React-mined Rules 93-96 detect abort-listener-self-removing-only, write-only-collection, event-listener-capture-mismatch, and for-in-typed-array with 0 FP on fixed code", () => {
  withTempRepo(
    {
      "react-bad.ts": `
export function renderWithSignalBad(signal: AbortSignal, request: { abort: () => void }) {
  function onAbort() {
    signal.removeEventListener("abort", onAbort);
    request.abort();
  }
  signal.addEventListener("abort", onAbort);
  return request;
}

export function runCompilerPassBad(blocks: Array<{ id: number; preds: number[] }>) {
  const terminalPreds = new Set<number>();
  const placeScopes = new Map<number, number>();
  let total = 0;
  for (const b of blocks) {
    terminalPreds.add(b.id);
    placeScopes.set(b.id, b.preds.length);
    total += b.preds.length;
  }
  return total;
}

export function attachCaptureMismatchBad(el: HTMLElement, onClick: EventListener) {
  el.addEventListener("click", onClick, true);
  return () => {
    el.removeEventListener("click", onClick);
  };
}

export function enumerateBytesBad(bytes: Uint8Array) {
  let count = 0;
  for (const key in bytes) {
    if (key.length > 0) count++;
  }
  return count;
}
`,
      "react-good.ts": `
export function renderWithSignalGood(signal: AbortSignal, request: { abort: () => void }) {
  const lifetime = new AbortController();
  function onAbort() {
    request.abort();
  }
  signal.addEventListener("abort", onAbort, { signal: lifetime.signal });
  return { request, dispose: () => lifetime.abort("done") };
}

export function renderWithFinallyGood(signal: AbortSignal, work: () => void) {
  function onAbort() {
    signal.removeEventListener("abort", onAbort);
  }
  signal.addEventListener("abort", onAbort);
  try {
    work();
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function runCompilerPassGood(blocks: Array<{ id: number; preds: number[] }>) {
  const seen = new Set<number>();
  for (const b of blocks) {
    seen.add(b.id);
  }
  return seen.size;
}

export function attachCaptureMatchGood(el: HTMLElement, onClick: EventListener) {
  el.addEventListener("click", onClick, { capture: true });
  return () => {
    el.removeEventListener("click", onClick, true);
  };
}

export function enumerateBytesGood(bytes: Uint8Array) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) {
    sum += bytes[i];
  }
  return sum;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("react-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("react-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("abort-listener-self-removing-only"), true);
      assert.equal(rules.has("write-only-collection"), true);
      assert.equal(rules.has("event-listener-capture-mismatch"), true);
      assert.equal(rules.has("for-in-typed-array"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Svelte-mined rules (Rules 98-102): spread-map-key-find, regex-exec-on-sliced-input, recursive-array-slice-shift, const-array-linear-includes, define-property-getter-retains-closure", () => {
  withTempRepo(
    {
      "src/svelte-bad.ts": `
const TAG_NAMES = [
  "a", "b", "c", "d", "e", "f",
  "g", "h", "i", "j", "k", "l",
];

export function isKnownTag(tag: string) {
  return TAG_NAMES.includes(tag);
}

export function findStatementBad(statements: Map<object, string>, target: object) {
  const entry = [...statements].find(([n]) => n === target);
  const hasKey = [...statements.keys()].includes(target);
  return hasKey ? entry?.[1] : undefined;
}

export function readRegexBad(pattern: RegExp, source: string, index: number) {
  return pattern.exec(source.slice(index));
}

export function applySelectorBad(selectors: string[], node: unknown): boolean {
  if (selectors.length === 0) return false;
  const rest = selectors.slice();
  const current = rest.shift();
  if (!current || !node) return false;
  return applySelectorBad(rest, node);
}

export function dispatchEventBad(event: Record<string, unknown>, path: unknown[], doc: unknown) {
  let currentTarget: unknown = path[0];
  const ownerDocument = doc;
  Object.defineProperty(event, "currentTarget", {
    configurable: true,
    get() {
      return currentTarget || ownerDocument;
    },
  });
  try {
    for (let i = 0; i < path.length; i++) {
      currentTarget = path[i];
    }
  } finally {
    delete event.currentTarget;
  }
}
`,
      "src/svelte-good.ts": `
const TAG_NAMES = new Set([
  "a", "b", "c", "d", "e", "f",
  "g", "h", "i", "j", "k", "l",
]);

export function isKnownTagGood(tag: string) {
  return TAG_NAMES.has(tag);
}

export function findStatementGood(statements: Map<object, string>, target: object) {
  return statements.has(target) ? statements.get(target) : undefined;
}

export function readRegexGood(pattern: RegExp, source: string, index: number) {
  pattern.lastIndex = index;
  return pattern.exec(source);
}

export function applySelectorGood(
  selectors: string[],
  node: unknown,
  from = 0,
): boolean {
  if (from >= selectors.length) return false;
  const current = selectors[from];
  if (!current || !node) return false;
  return applySelectorGood(selectors, node, from + 1);
}

export function dispatchCommandGood(cmd: string, args: string[]): string {
  if (cmd === "records" && args[0]) {
    return dispatchCommandGood(args[0], args.slice(1));
  }
  return cmd;
}

export function dispatchEventGood(event: Record<string, unknown>, path: unknown[], doc: unknown) {
  let currentTarget: unknown = path[0];
  const ownerDocument = doc;
  Object.defineProperty(event, "currentTarget", {
    configurable: true,
    get() {
      return currentTarget || ownerDocument;
    },
  });
  try {
    for (let i = 0; i < path.length; i++) {
      currentTarget = path[i];
    }
  } finally {
    currentTarget = null;
    delete event.currentTarget;
  }
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("svelte-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("svelte-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("spread-map-key-find"), true);
      assert.equal(rules.has("regex-exec-on-sliced-input"), true);
      assert.equal(rules.has("recursive-array-slice-shift"), true);
      assert.equal(rules.has("const-array-linear-includes"), true);
      assert.equal(rules.has("define-property-getter-retains-closure"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Angular-mined Rules 102-106 detect unrevoked-object-url, map-set-clone-in-loop, abort-without-reason-in-loop, unbounded-array-for-count-and-last, and signal-write-in-loop with 0 FP on fixed code", () => {
  withTempRepo(
    {
      "angular-bad.ts": `
export function downloadZipBad(blob: Blob) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "project.zip";
  anchor.click();
  anchor.remove();
}

export function filterForestBad(items: string[], matchedNodes: { update: (fn: (m: Map<number, string>) => Map<number, string>) => void }) {
  for (let i = 0; i < items.length; i++) {
    matchedNodes.update((matched) => {
      const map = new Map(matched);
      map.set(i, items[i]);
      return map;
    });
  }
}

export function teardownControllersBad(controllers: AbortController[]) {
  for (const ctrl of controllers) {
    ctrl.abort();
  }
}

export class CdAnalyzerBad {
  private durations: number[] = [];

  record(ms: number) {
    this.durations.push(ms);
  }

  getSummary() {
    return {
      count: this.durations.length,
      last: this.durations[this.durations.length - 1] ?? 0,
    };
  }
}

declare function signal<T>(init: T): { set(v: T): void; update(fn: (v: T) => T): void };

export class CounterComponentBad {
  total = signal(0);

  addAll(nums: number[]) {
    for (const n of nums) {
      this.total.update((cur) => cur + n);
    }
  }
}
`,
      "angular-good.ts": `
export function downloadZipGood(blob: Blob) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "project.zip";
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function createPreviewUrlGood(blob: Blob): string {
  const url = URL.createObjectURL(blob);
  return url;
}

export function filterForestGood(items: string[], matchedNodes: { set: (m: Map<number, string>) => void }) {
  const matched = new Map<number, string>();
  for (let i = 0; i < items.length; i++) {
    matched.set(i, items[i]);
  }
  matchedNodes.set(matched);
}

export function teardownControllersGood(controllers: AbortController[]) {
  const reason = new DOMException("Aborted", "AbortError");
  for (const ctrl of controllers) {
    ctrl.abort(reason);
  }
}

export class CdAnalyzerGood {
  private count = 0;
  private lastDuration = 0;

  record(ms: number) {
    this.count++;
    this.lastDuration = ms;
  }

  getSummary() {
    return { count: this.count, last: this.lastDuration };
  }
}

export class HistoryTrackerGood {
  private durations: number[] = [];

  record(ms: number) {
    this.durations.push(ms);
  }

  getAll() {
    return this.durations.slice();
  }
}

declare function signal<T>(init: T): { set(v: T): void; update(fn: (v: T) => T): void };

export class CounterComponentGood {
  total = signal(0);

  addAll(nums: number[]) {
    let sum = 0;
    for (const n of nums) {
      sum += n;
    }
    this.total.set(sum);
  }
}

export function buildHandlersGood(keys: string[], setState: (fn: (m: Map<string, number>) => Map<string, number>) => void) {
  const handlers = new Map<string, (v: number) => void>();
  for (const k of keys) {
    handlers.set(k, (v) => setState((prev) => new Map(prev).set(k, v)));
  }
  return handlers;
}

export async function retryFetchGood(urls: string[], fetchFn: (u: string, s: AbortSignal) => Promise<void>) {
  for (const url of urls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      await fetchFn(url, controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("angular-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("angular-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("unrevoked-object-url"), true);
      assert.equal(rules.has("map-set-clone-in-loop"), true);
      assert.equal(rules.has("abort-without-reason-in-loop"), true);
      assert.equal(rules.has("unbounded-array-for-count-and-last"), true);
      assert.equal(rules.has("signal-write-in-loop"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("detects Solid-mined patterns (Rules 107-111) with zero false positives on fixed code", () => {
  withTempRepo(
    {
      "solid-bad.ts": `
export function applyClassBad(node: any, value: unknown, prev: unknown) {
  if (typeof value === "string") {
    node._$classes = undefined;
    if (value !== prev) node.setAttribute("class", value);
    return;
  }
}

export function createRootBad<T>(init: (dispose: () => void) => T) {
  const owner = { dispose() {} };
  const runWithOwner = (_o: any, fn: () => T) => fn();
  return runWithOwner(owner, () => init(() => owner.dispose()));
}

export function randomTraceId(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  let out = "";
  for (let i = 0; i < buffer.length; i++) {
    out += buffer[i].toString(16);
  }
  return out;
}

export function updateTextBad(prev: any, item: string) {
  if (prev && prev.nodeType === 3) {
    if (prev.data !== "" + item) prev.data = item;
  }
}

export function keepPendingBad(value: any[], current: any[]) {
  const items = [].concat(value ?? []);
  let kept: any[] | undefined;
  current.forEach((n, k) => {
    const at = k;
    if (n.pinned) {
      items.splice(at, 0, n);
      kept = items;
    }
  });
  return kept || value;
}
`,
      "solid-good.ts": `
export function applyClassGood(node: any, value: unknown, prev: unknown) {
  if (typeof value === "string") {
    if (node._$classes !== undefined) node._$classes = undefined;
    if (value !== prev) node.setAttribute("class", value);
    return;
  }
}

function disposeOwner(this: { dispose(): void }) {
  this.dispose();
}

export function createRootGood<T>(init: (dispose: () => void) => T) {
  const owner = { dispose() {} };
  const runWithOwner = (_o: any, fn: () => T) => fn();
  return runWithOwner(owner, () => init(disposeOwner.bind(owner)));
}

export function randomTraceIdGood(bytes: number): string {
  let out = "";
  for (let i = 0; i < bytes; i += 4) {
    out += ((Math.random() * 0x100000000) >>> 0).toString(16).padStart(8, "0");
  }
  return out.slice(0, bytes * 2);
}

export function generateSessionToken(bytes: number): Uint8Array {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return buffer;
}

export function updateTextGood(prev: any, item: string) {
  if (prev && prev.nodeType === 3) {
    const last = prev._$d;
    if (last !== item && (last !== undefined || prev.data !== "" + item)) {
      prev.data = prev._$d = item;
    }
  }
}

export function keepPendingGood(value: any[], current: any[]) {
  let items: any[] | undefined;
  current.forEach((n, k) => {
    if (!n.pinned) return;
    if (!items) items = [].concat(value ?? []);
    items.splice(k, 0, n);
  });
  return items || value;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("solid-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("solid-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("unconditional-dom-expando-undefined-clear"), true);
      assert.equal(rules.has("sibling-closure-retains-init-callback"), true);
      assert.equal(rules.has("crypto-random-in-trace-id-generator"), true);
      assert.equal(rules.has("dom-text-data-read-before-write"), true);
      assert.equal(rules.has("unconditional-array-copy-before-conditional-mutate"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Hono-mined rules detect object-keys-index-zero, mutate-options-array-param, static-array-join-in-handler, single-char-regex-test, and request-reuse-in-loop with 0 FPs on fixed code", () => {
  withTempRepo(
    {
      "hono-bad.ts": `
export function probeFirstCacheKey(bodyCache: Record<string, Promise<string>>) {
  const first = Object.keys(bodyCache)[0];
  return first ? bodyCache[first] : null;
}

export function probeFirstValue(map: Record<string, number>) {
  return Object.values(map).at(0);
}

export async function verifyWithJwksBad(
  options: { keys?: string[]; jwks_uri?: string },
  fetchedKeys: string[],
) {
  if (options.keys) {
    options.keys.push(...fetchedKeys);
  }
  return options.keys;
}

export function corsMiddlewareBad(options?: { allowHeaders?: string[] }) {
  const opts = { allowHeaders: ["X-Custom"], ...options };
  return async (headers: Headers) => {
    if (opts.allowHeaders.length) {
      headers.set("Access-Control-Allow-Headers", opts.allowHeaders.join(","));
    }
  };
}

export function hasPercentEncoded(param: string): boolean {
  return /%/.test(param);
}

export function hasColonSegment(segment: string): boolean {
  return /\\:/.test(segment);
}

export async function fetchAllRoutesBad(
  routes: string[],
  fetchFn: (url: string, init: RequestInit) => Promise<Response>,
) {
  const baseReq = new Request("http://localhost/", { headers: { "x-ssg": "1" } });
  const results = [];
  for (const r of routes) {
    results.push(await fetchFn(r, baseReq));
  }
  return results;
}

export async function cloneRequestInLoopBad(
  urls: string[],
  send: (req: Request) => Promise<Response>,
) {
  const templateReq = new Request("http://localhost/base");
  for (const _u of urls) {
    await send(templateReq.clone());
  }
}
`,
      "hono-good.ts": `
export function probeFirstCacheKeyGood(bodyCache: Record<string, Promise<string>>) {
  for (const key in bodyCache) {
    return bodyCache[key];
  }
  return null;
}

export async function verifyWithJwksGood(
  options: { keys?: string[]; jwks_uri?: string },
  fetchedKeys: string[],
) {
  const verifyKeys = options.keys ? [...options.keys] : [];
  verifyKeys.push(...fetchedKeys);
  return verifyKeys;
}

export function addOptionKey(options: { keys: string[] }, key: string) {
  options.keys.push(key);
}

export function corsMiddlewareGood(options?: { allowHeaders?: string[] }) {
  const opts = { allowHeaders: ["X-Custom"], ...options };
  const allowHeadersStr = opts.allowHeaders.join(",");
  return async (headers: Headers) => {
    if (allowHeadersStr) {
      headers.set("Access-Control-Allow-Headers", allowHeadersStr);
    }
  };
}

export function dynamicJoinInHandlerGood() {
  const items: string[] = [];
  return (x: string) => {
    items.push(x);
    return items.join(",");
  };
}

export function hasPercentEncodedGood(param: string): boolean {
  return param.indexOf("%") !== -1;
}

export function regexWithClassOrFlagsGood(param: string): boolean {
  return /\\d/.test(param) || /a/i.test(param) || /ab/.test(param);
}

export async function fetchAllRoutesGood(
  routes: string[],
  fetchFn: (url: string, init: RequestInit) => Promise<Response>,
) {
  const baseReq = new Request("http://localhost/", { headers: { "x-ssg": "1" } });
  const requestInit = { method: baseReq.method, headers: baseReq.headers };
  const results = [];
  for (const r of routes) {
    results.push(await fetchFn(r, requestInit));
  }
  return results;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("hono-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("hono-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("object-keys-index-zero"), true);
      assert.equal(rules.has("mutate-options-array-param"), true);
      assert.equal(rules.has("static-array-join-in-handler"), true);
      assert.equal(rules.has("single-char-regex-test"), true);
      assert.equal(rules.has("request-reuse-in-loop"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("detects undici-mined rules (Rules 117-121) with 0 false positives on fixed code", () => {
  withTempRepo(
    {
      "src/undici-bad.ts": `
export function cleanupOriginBad(clients: Map<string, unknown>, origin: string): boolean {
  let hasOrigin = false;
  for (const k of clients.keys()) {
    if (k === origin || k === origin + "#http1-only") {
      hasOrigin = true;
      break;
    }
  }
  return hasOrigin;
}

const decoderIgnoreBOM = new TextDecoder("utf-8", { ignoreBOM: true });
export function decodeMultipartFieldBad(body: Uint8Array): string {
  return decoderIgnoreBOM.decode(Buffer.from(body));
}

export function allPoolsBusyBad(clients: Array<{ needDrain: boolean }>): boolean {
  return clients.map((pool) => pool.needDrain).reduce((a, b) => a && b, true);
}

export function anyPoolReadyBad(clients: Array<{ ready: boolean }>): boolean {
  return clients.map((pool) => pool.ready).reduce((a, b) => a || b, false);
}

export function attachStreamBad(
  res: { on(ev: string, fn: () => void): void },
  controller: { resume(): void },
) {
  res.on("drain", () => controller.resume());
}

export class RequestHandlerBad {
  res = { push(_chunk: Uint8Array) { return true; } };
  runInAsyncScope(fn: (...args: unknown[]) => unknown, _thisArg?: unknown, ..._args: unknown[]) {
    return fn();
  }
  onResponseData(chunk: Uint8Array) {
    return this.runInAsyncScope(() => this.res.push(chunk));
  }
}
`,
      "src/undici-good.ts": `
export function cleanupOriginGood(clients: Map<string, unknown>, origin: string): boolean {
  return clients.has(origin) || clients.has(origin + "#http1-only");
}

export function scanObjectKeysGood(obj: Record<string, unknown>, target: string): boolean {
  let found = false;
  for (const k of Object.keys(obj)) {
    if (k === target) {
      found = true;
      break;
    }
  }
  return found;
}

const decoderIgnoreBOM = new TextDecoder("utf-8", { ignoreBOM: true });
export function decodeMultipartFieldGood(body: Uint8Array): string {
  return decoderIgnoreBOM.decode(body);
}

export function decodeBase64Good(b64: string): string {
  return decoderIgnoreBOM.decode(Buffer.from(b64, "base64"));
}

export function allPoolsBusyGood(clients: Array<{ needDrain: boolean }>): boolean {
  return clients.every((pool) => pool.needDrain);
}

export function anyPoolReadyGood(clients: Array<{ ready: boolean }>): boolean {
  return clients.some((pool) => pool.ready);
}

export function attachStreamGood(
  res: { on(ev: string, fn: () => void): void; removeListener(ev: string, fn: () => void): void },
  controller: { resume(): void },
) {
  const onDrain = () => controller.resume();
  res.on("drain", onDrain);
  return () => res.removeListener("drain", onDrain);
}

export function attachOnceDrainGood(
  res: { once(ev: string, fn: () => void): void },
  controller: { resume(): void },
) {
  res.once("drain", () => controller.resume());
}

export function attachLocalCreatedStreamGood(
  store: { createWriteStream(): { on(ev: string, fn: () => void): void } },
  controller: { resume(): void },
) {
  const ws = store.createWriteStream();
  ws.on("drain", () => controller.resume());
}

export class RequestHandlerGood {
  res = { push(_chunk: Uint8Array) { return true; } };
  runInAsyncScope(fn: (...args: unknown[]) => unknown, thisArg?: unknown, ...args: unknown[]) {
    return fn.apply(thisArg, args);
  }
  onResponseData(chunk: Uint8Array) {
    const res = this.res;
    return this.runInAsyncScope(res.push, res, chunk);
  }
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("undici-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("undici-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("map-keys-linear-scan"), true);
      assert.equal(rules.has("buffer-from-copy-for-text-decode"), true);
      assert.equal(rules.has("map-reduce-boolean-scan"), true);
      assert.equal(rules.has("unremoved-stream-drain-listener"), true);
      assert.equal(rules.has("run-in-async-scope-closure-alloc"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("detects Fastify-mined performance and leak anti-patterns (Rules 122-126) with zero FPs on fixed code", () => {
  withTempRepo(
    {
      "fastify-bad.ts": `
import { AsyncResource } from "node:async_hooks";

const STATUS_CODE_RE = /^[1-5][0-9]{2}$|^[1-5]xx$/;

export function validateStatusCodeBad(code: string): boolean {
  if (!STATUS_CODE_RE.exec(code)) {
    return false;
  }
  return Boolean(/^\\d+$/.exec(code));
}

export function readBodyBad(stream: any, limit: number, done: (err: Error | null, body?: string) => void) {
  let body = "";
  let received = 0;
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    received += Buffer.byteLength(chunk);
    if (received > limit) {
      done(new Error("too large"));
      return;
    }
    body += chunk;
  });
  stream.on("end", () => done(null, body));
}

export function listenRaceBad(server: any, opts: any) {
  const errEvent = new Promise((_resolve, reject) => {
    server.once("error", (err: Error) => reject(err));
  });
  const listeningEvent = new Promise((resolve) => {
    server.once("listening", () => resolve("ok"));
  });
  server.listen(opts);
  return Promise.race([errEvent, listeningEvent]);
}

const toString = Object.prototype.toString;

export function discardPayloadBad(payload: unknown) {
  if (toString.call(payload) === "[object Response]") {
    return (payload as any).body;
  }
  return payload;
}

export function runParserBad(fn: () => void) {
  const resource = new AsyncResource("content-type-parser:run");
  resource.runInAsyncScope(fn);
}
`,
      "fastify-good.ts": `
import { AsyncResource } from "node:async_hooks";

const STATUS_CODE_RE = /^[1-5][0-9]{2}$|^[1-5]xx$/;

export function validateStatusCodeGood(code: string): string | null {
  if (!STATUS_CODE_RE.test(code)) {
    return null;
  }
  const match = /^(\\d+)$/.exec(code);
  return match ? match[1] : null;
}

export function readBodyGood(stream: any, limit: number, done: (err: Error | null, body?: string) => void) {
  const chunks: Buffer[] = [];
  let received = 0;
  stream.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > limit) {
      done(new Error("too large"));
      return;
    }
    chunks.push(chunk);
  });
  stream.on("end", () => {
    const body = chunks.length === 1 ? chunks[0].toString("utf8") : Buffer.concat(chunks).toString("utf8");
    done(null, body);
  });
}

export function listenRaceGood(server: any, opts: any) {
  let onErr: (err: Error) => void;
  let onListen: () => void;
  const cleanup = () => {
    server.removeListener("error", onErr);
    server.removeListener("listening", onListen);
  };
  const errEvent = new Promise((_resolve, reject) => {
    onErr = (err: Error) => {
      cleanup();
      reject(err);
    };
    server.once("error", onErr);
  });
  const listeningEvent = new Promise((resolve) => {
    onListen = () => {
      cleanup();
      resolve("ok");
    };
    server.once("listening", onListen);
  });
  server.listen(opts);
  return Promise.race([errEvent, listeningEvent]);
}

const toString = Object.prototype.toString;

export function discardPayloadGood(payload: unknown) {
  if (payload != null && typeof payload === "object" && toString.call(payload) === "[object Response]") {
    return (payload as any).body;
  }
  if (Object.prototype.toString.call(payload) === "[object Object]") {
    return payload;
  }
  return payload;
}

export const isArrayBufferPredicate = (value: unknown) =>
  Object.prototype.toString.call(value) === "[object ArrayBuffer]";

export function runParserGood(fn: () => void) {
  const resource = new AsyncResource("content-type-parser:run");
  try {
    resource.runInAsyncScope(fn);
  } finally {
    resource.emitDestroy();
  }
}

export function bindParserGood(fn: () => void) {
  const resource = new AsyncResource("content-type-parser:bind");
  return resource.bind(fn);
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("fastify-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("fastify-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("regexp-exec-boolean-context"), true);
      assert.equal(rules.has("stream-set-encoding-with-byte-length"), true);
      assert.equal(rules.has("promise-race-once-listener-leak"), true);
      assert.equal(rules.has("object-tostring-call-without-typeof-guard"), true);
      assert.equal(rules.has("async-resource-without-emit-destroy"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("detects Drizzle-mined anti-patterns (Rules 127-131) with zero FPs on fixed code", () => {
  withTempRepo(
    {
      "src/drizzle-bad.ts": `
export function mapRowBad(path: string[], row: unknown[], nullifyMap: Record<string, string>) {
  for (const [pathIndex, chunk] of path.entries()) {
    void pathIndex;
    void chunk;
  }
  if (Object.keys(nullifyMap).length > 0) {
    for (const [k, v] of Object.entries(nullifyMap)) {
      void k;
      void v;
    }
  }
  return row;
}

export function mapUpdateSetBad(values: Record<string, unknown>) {
  const entries = Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, value]);
  return Object.fromEntries(entries);
}

export function buildUpdateSetBad(
  col: { onUpdateFn?: () => unknown },
  set: Record<string, unknown>,
  colName: string,
) {
  const onUpdateFnResult = col.onUpdateFn?.();
  const value = set[colName] ?? onUpdateFnResult;
  return value;
}

export function hashQueryBad(hashBuffer: ArrayBuffer) {
  const hashArray = [...new Uint8Array(hashBuffer)];
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}
`,
      "src/drizzle-good.ts": `
export function mapRowGood(path: string[], row: unknown[], nullifyMap: Record<string, string>, map: Map<string, number>) {
  for (let i = 0; i < path.length; i++) {
    void path[i];
  }
  for (const [k, v] of map.entries()) {
    void k;
    void v;
  }
  for (const k in nullifyMap) {
    void nullifyMap[k];
  }
  return row;
}

export function mapUpdateSetGood(values: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const key in values) {
    if (values[key] !== undefined) out[key] = values[key];
  }
  return out;
}

export function buildUpdateSetGood(
  col: { onUpdateFn?: () => unknown },
  set: Record<string, unknown>,
  colName: string,
) {
  const value = set[colName] ?? col.onUpdateFn?.();
  return value;
}

export function reactHookFallbackGood(propValue: string | undefined, useDefaultValue: () => string) {
  const fallback = useDefaultValue();
  const value = propValue ?? fallback;
  return value;
}

export function hashQueryGood(hashBuffer: ArrayBuffer) {
  const bytes = new Uint8Array(hashBuffer);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("drizzle-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("drizzle-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("array-entries-destructure-in-for-of"), true);
      assert.equal(rules.has("object-keys-length-before-entries"), true);
      assert.equal(rules.has("filter-map-object-from-entries"), true);
      assert.equal(rules.has("eager-call-before-nullish-coalesce"), true);
      assert.equal(rules.has("spread-typed-array-to-hex"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 132-136 (Kysely-mined): reduce-accumulator-linear-find, unreleased-connection-on-throw, pool-acquire-missing-destroy-check, unconditional-await-cached-init, promise-zero-delay-setinterval-poll", () => {
  withTempRepo(
    {
      "kysely-bad.ts": `
export function parseTableMetadataBad(columns: Array<{ schema: string; table: string; name: string }>) {
  return columns.reduce<Array<{ schema: string; name: string; columns: string[] }>>((tables, it) => {
    let table = tables.find((t) => t.name === it.table && t.schema === it.schema);
    if (!table) {
      table = { schema: it.schema, name: it.table, columns: [] };
      tables.push(table);
    }
    table.columns.push(it.name);
    return tables;
  }, []);
}

export async function beginTxBad(executor: any, driver: any) {
  const connection = await executor.provideControlledConnection();
  await driver.beginTransaction(connection);
  return connection;
}

export async function rollbackTxBad(driver: any, connection: any) {
  await driver.rollbackTransaction(connection);
  connection.release();
}

export class PoolDriverBad {
  #pool?: { connect(): Promise<{ release(): void }>; end(): Promise<void> };
  async acquireConnection() {
    const client = await this.#pool!.connect();
    return client;
  }
  async destroy() {
    await this.#pool?.end();
    this.#pool = undefined;
  }
}

export class RuntimeDriverBad {
  #initPromise?: Promise<void>;
  async init() {
    if (!this.#initPromise) {
      this.#initPromise = Promise.resolve();
    }
    await this.#initPromise;
  }
  async acquireConnection() {
    await this.init();
    return {};
  }
}

export function readChunkBad(state: { done: boolean; rows: unknown[] }, chunkSize: number) {
  return new Promise((resolve) => {
    const interval = setInterval(() => {
      if (state.done || state.rows.length >= chunkSize) {
        clearInterval(interval);
        resolve(state.rows.splice(0, chunkSize));
      }
    }, 0);
  });
}
`,
      "kysely-good.ts": `
export function parseTableMetadataGood(columns: Array<{ schema: string; table: string; name: string }>) {
  const tables: Array<{ schema: string; name: string; columns: string[] }> = [];
  const schemas = new Map<string, Map<string, { schema: string; name: string; columns: string[] }>>();
  for (const col of columns) {
    let schema = schemas.get(col.schema);
    if (!schema) {
      schema = new Map();
      schemas.set(col.schema, schema);
    }
    let table = schema.get(col.table);
    if (!table) {
      table = { schema: col.schema, name: col.table, columns: [] };
      schema.set(col.table, table);
      tables.push(table);
    }
    table.columns.push(col.name);
  }
  return tables;
}

export async function beginTxGood(executor: any, driver: any) {
  const connection = await executor.provideControlledConnection();
  try {
    await driver.beginTransaction(connection);
  } catch (err) {
    connection.release();
    throw err;
  }
  return connection;
}

export async function rollbackTxGood(driver: any, connection: any) {
  try {
    await driver.rollbackTransaction(connection);
  } finally {
    connection.release();
  }
}

export class PoolDriverGood {
  #pool?: { connect(): Promise<{ release(): void }>; end(): Promise<void> };
  async acquireConnection() {
    const client = await this.#pool!.connect();
    if (!this.#pool) {
      client.release();
      throw new Error("driver destroyed");
    }
    return client;
  }
  async destroy() {
    const pool = this.#pool;
    this.#pool = undefined;
    await pool?.end();
  }
}

export class RuntimeDriverGood {
  #initPromise?: Promise<void>;
  #initDone = false;
  async init() {
    if (!this.#initPromise) {
      this.#initPromise = Promise.resolve().then(() => {
        this.#initDone = true;
      });
    }
    await this.#initPromise;
  }
  async acquireConnection() {
    if (!this.#initDone) {
      await this.init();
    }
    return {};
  }
}

export function readChunkGood(emitter: { once: (ev: string, fn: (rows: unknown[]) => void) => void }) {
  return new Promise((resolve) => {
    emitter.once("chunkReady", resolve);
  });
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("kysely-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("kysely-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("reduce-accumulator-linear-find"), true);
      assert.equal(rules.has("unreleased-connection-on-throw"), true);
      assert.equal(rules.has("pool-acquire-missing-destroy-check"), true);
      assert.equal(rules.has("unconditional-await-cached-init"), true);
      assert.equal(rules.has("promise-zero-delay-setinterval-poll"), true);
      assert.equal(
        badFindings.filter((f) => f.rule === "unreleased-connection-on-throw").length,
        2,
      );
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("detects Valibot-mined anti-patterns (Rules 137-141) with zero FPs on fixed code", () => {
  withTempRepo(
    {
      "src/valibot-bad.ts": `
export function isValidUrlBad(input: string): boolean {
  try {
    new URL(input);
    return true;
  } catch {
    return false;
  }
}

export function isIsbn13Bad(input: string): boolean {
  const digits = input.split('').map((c) => parseInt(c));
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += digits[i] * (i % 2 === 0 ? 1 : 3);
  return sum % 10 === 0;
}

export function countCharsBad(input: string): number {
  let count = 0;
  input.split('').forEach(() => {
    count++;
  });
  return count;
}

export const BASE64_BAD_REGEX = /^(?:[\\da-zA-Z+/]{4})*(?:[\\da-zA-Z+/]{2}==|[\\da-zA-Z+/]{3}=)?$/u;

const segmenterCache = new Map<Intl.LocalesArgument, Intl.Segmenter>();
export function getWordCountBad(input: string, locales?: Intl.LocalesArgument): number {
  if (!segmenterCache.get(locales)) {
    segmenterCache.set(locales, new Intl.Segmenter(locales, { granularity: 'word' }));
  }
  return input.length;
}

export function parseObjectBad(entries: Record<string, { default?: unknown }>, input: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const key in entries) {
    if (key in input || entries[key].default !== undefined) {
      out[key] = key in input ? input[key] : entries[key].default;
    }
  }
  return out;
}
`,
      "src/valibot-good.ts": `
export function isValidUrlGood(input: string): boolean {
  try {
    if (URL.canParse) {
      return URL.canParse(input);
    }
    new URL(input);
    return true;
  } catch {
    return false;
  }
}

export function parseUrlHostnameGood(input: string): string | null {
  try {
    const parsed = new URL(input);
    return parsed.hostname;
  } catch {
    return null;
  }
}

export function isIsbn13Good(input: string): boolean {
  let sum = 0;
  for (let i = 0; i < 13; i++) {
    const code = input.charCodeAt(i);
    if (code < 48 || code > 57) return false;
    sum += (code - 48) * (i % 2 === 0 ? 1 : 3);
  }
  return sum % 10 === 0;
}

export function reverseStrGood(input: string): string {
  return input.split('').reverse().join('');
}

export const BASE64_GOOD_REGEX =
  /^(?:[\\da-zA-Z+/][\\da-zA-Z+/][\\da-zA-Z+/][\\da-zA-Z+/])*(?:[\\da-zA-Z+/]{2}==|[\\da-zA-Z+/]{3}=)?$/u;

export function formatThousandsGood(n: number): string {
  return n.toString().replace(/\\B(?=(\\d{3})+(?!\\d))/g, ',');
}

const segmenterCacheGood = new Map<string, Intl.Segmenter>();
export function getWordCountGood(input: string, locales?: Intl.LocalesArgument): number {
  const key = String(locales);
  let segmenter = segmenterCacheGood.get(key);
  if (!segmenter) {
    segmenter = new Intl.Segmenter(locales, { granularity: 'word' });
    segmenterCacheGood.set(key, segmenter);
  }
  return input.length;
}

const numberFmtCache = new Map<string, Intl.NumberFormat>();
export function getNumberFmtGood(locale: string): Intl.NumberFormat {
  let fmt = numberFmtCache.get(locale);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale);
    numberFmtCache.set(locale, fmt);
  }
  return fmt;
}

export function parseObjectGood(entries: Record<string, { default?: unknown }>, input: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const key in entries) {
    const isKeyPresent = key in input;
    if (isKeyPresent || entries[key].default !== undefined) {
      out[key] = isKeyPresent ? input[key] : entries[key].default;
    }
  }
  return out;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("valibot-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("valibot-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("new-url-validation-without-can-parse"), true);
      assert.equal(rules.has("split-empty-map-char-loop"), true);
      assert.equal(rules.has("regex-quantified-fixed-repeat-in-loop"), true);
      assert.equal(rules.has("intl-cache-raw-locales-key"), true);
      assert.equal(rules.has("duplicate-in-operator-in-loop"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 142-146: Webpack-mined rules detect real anti-patterns with zero false positives", () => {
  withTempRepo(
    {
      "webpack-bad.js": `
const crypto = require("node:crypto");
const vm = require("node:vm");

// Rule 142: bigint-bitmask-or-in-loop
function buildModuleMaskBad(ordinals) {
  let mask = 0n;
  for (const ord of ordinals) {
    mask |= 1n << BigInt(ord);
  }
  return mask;
}

// Rule 143: require-in-loop
function printNodesBad(nodes) {
  const out = [];
  for (const n of nodes) {
    const { hardline } = require("./printDoc");
    out.push(hardline(n));
  }
  return out;
}

// Rule 144: vm-create-context-in-loop-or-constructor
class MagicParserBad {
  constructor() {
    this.ctx = vm.createContext(undefined, { name: "Magic" });
  }
}

// Rule 145: buffer-hash-for-equality
function sameBufferBad(a, b) {
  const h1 = crypto.createHash("sha256").update(a).digest("hex");
  const h2 = crypto.createHash("sha256").update(b).digest("hex");
  return h1 === h2;
}

// Rule 146: set-from-sliced-prefix-in-loop
function checkStarExportsBad(names, deps) {
  const hits = [];
  for (let i = 0; i < deps.length; i++) {
    const earlier = new Set(names.slice(0, deps[i].offset));
    if (earlier.has(deps[i].name)) hits.push(deps[i].name);
  }
  return hits;
}

module.exports = {
  buildModuleMaskBad,
  printNodesBad,
  MagicParserBad,
  sameBufferBad,
  checkStarExportsBad,
};
`,
      "webpack-good.js": `
const crypto = require("node:crypto");
const vm = require("node:vm");
const { hardline } = require("./printDoc");

// Rule 142 fixed: Uint32Array word bitset
function buildModuleMaskGood(ordinals) {
  if (ordinals.length === 0) return 0n;
  let max = 0;
  for (const ord of ordinals) if (ord > max) max = ord;
  const words = new Uint32Array((max >>> 5) + 1);
  for (const ord of ordinals) words[ord >>> 5] |= 1 << (ord & 31);
  let hex = "0x";
  for (let i = words.length - 1; i >= 0; i--) {
    hex += words[i].toString(16).padStart(8, "0");
  }
  return BigInt(hex);
}

// Rule 143 fixed: hoisted require, lazy memoized require, and cold error-class require
let cachedLayout;
function printNodesGood(nodes, errors) {
  const out = [];
  for (const n of nodes) {
    if (cachedLayout === undefined) cachedLayout = require("./layout");
    if (!n) {
      const BadNodeError = require("./errors/BadNodeError");
      errors.push(new BadNodeError("missing"));
      continue;
    }
    out.push(hardline(n), cachedLayout.render(n));
  }
  return out;
}

// Rule 144 fixed: lazy vm.createContext guarded by vm.isContext
class MagicParserGood {
  constructor() {
    this.ctx = {};
  }
  run(code) {
    const ctx = vm.isContext(this.ctx) ? this.ctx : vm.createContext(this.ctx);
    return vm.runInContext(code, ctx);
  }
}

// Rule 145 fixed: Buffer.equals + stored hash map
function sameBufferGood(a, b, cache) {
  if (a.equals(b)) return true;
  const h1 = crypto.createHash("sha256").update(a).digest("hex");
  const h2 = crypto.createHash("sha256").update(b).digest("hex");
  cache.set("a", h1);
  cache.set("b", h2);
  return h1 === h2;
}

// Rule 146 fixed: position Map before loop + constant small slice + disjoint chunks + loop-local array
function checkStarExportsGood(names, deps, candidates, leading) {
  const positions = new Map();
  for (let i = 0; i < names.length; i++) positions.set(names[i], i);
  const hits = [];
  for (let i = 0; i < deps.length; i++) {
    const pos = positions.get(deps[i].name);
    if (pos !== undefined && pos < deps[i].offset) hits.push(deps[i].name);
    const fixedSmall = new Set(names.slice(0, 3));
    if (fixedSmall.size === 0) break;
  }
  const chunks = [];
  for (let at = 0; at < names.length; at += 100) {
    chunks.push(new Set(names.slice(at, at + 100)));
  }
  for (const [, cols] of candidates) {
    const head = new Set(cols.slice(0, leading.length));
    if (head.size === 0) continue;
  }
  return { hits, chunks };
}

module.exports = {
  buildModuleMaskGood,
  printNodesGood,
  MagicParserGood,
  sameBufferGood,
  checkStarExportsGood,
};
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("webpack-bad.js"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("webpack-good.js"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("bigint-bitmask-or-in-loop"), true);
      assert.equal(rules.has("require-in-loop"), true);
      assert.equal(rules.has("vm-create-context-in-loop-or-constructor"), true);
      assert.equal(rules.has("buffer-hash-for-equality"), true);
      assert.equal(rules.has("set-from-sliced-prefix-in-loop"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 147-151: Rollup-mined zero-FP performance & leak rules", () => {
  withTempRepo(
    {
      "src/rollup-bad.ts": `
import process from 'node:process';

export function renderDepsBad(
  deps: { reexports: { reexported: string }[] }[],
  renderedExports: { exported: string }[]
) {
  for (const dep of deps) {
    dep.reexports = dep.reexports.filter(
      ({ reexported }) => !renderedExports.find(({ exported }) => exported === reexported)
    );
  }
}

export function readNativeReportBad() {
  return process.report.getReport().header;
}

export class EntityPathTrackerBad {
  private readonly entityPaths = Object.create(null, {
    entities: { value: new Set<unknown>() }
  });
  get() {
    return this.entityPaths;
  }
}

const HOOKS = ['buildStart', 'transform', 'load'] as const;
function wrapHook(fn: unknown, label: string) {
  return (...args: unknown[]) => (fn as Function)(...args);
}
export function instrumentPluginBad(plugin: Record<string, unknown>, idx: number) {
  for (const hook of HOOKS) {
    if (hook in plugin) {
      plugin[hook] = wrapHook(plugin[hook], \`plugin \${idx} \${hook}\`);
    }
  }
  return plugin;
}

export function assignExportsToNamesBad(
  exports: Set<{ name: string }>,
  exportsByName: Map<string, { name: string }>
) {
  for (const variable of exports) {
    let nameIndex = 0;
    let exportName = variable.name;
    while (exportsByName.has(exportName)) {
      exportName = variable.name + '$' + ++nameIndex;
    }
    exportsByName.set(exportName, variable);
  }
}

export function filterLoopLocalOptionsGood(
  questions: { id: string; options: { value: string }[] }[],
  selectedByQuestion: Record<string, string[]>
) {
  const out: Record<string, string[]> = {};
  for (const question of questions) {
    out[question.id] = (selectedByQuestion[question.id] ?? []).filter((sel) =>
      question.options.some((opt) => opt.value === sel)
    );
  }
  return out;
}

export function paintScreenRowsGood(screen: string[], rows: number) {
  for (let row = 0; row < rows; row++) {
    screen[row] = (screen[row] ?? '').trim();
  }
}
`,
      "src/rollup-good.ts": `
import process from 'node:process';

export function renderDepsGood(
  deps: { reexports: { reexported: string }[] }[],
  renderedExports: { exported: string }[]
) {
  const renderedExportNames = new Set(renderedExports.map(({ exported }) => exported));
  for (const dep of deps) {
    dep.reexports = dep.reexports.filter(({ reexported }) => !renderedExportNames.has(reexported));
  }
}

export function readNativeReportGood() {
  const report = process.report;
  const prev = report.excludeNetwork;
  report.excludeNetwork = true;
  const header = report.getReport().header;
  report.excludeNetwork = prev;
  return header;
}

export class EntityPathTrackerGood {
  private entityPaths: Record<string, unknown> | null = null;
  get() {
    return (this.entityPaths ||= Object.create(null, {
      entities: { value: new Set<unknown>() }
    }));
  }
}

const HOOKS = ['buildStart', 'transform', 'load'] as const;
function wrapHook(fn: unknown, label: string) {
  return (...args: unknown[]) => (fn as Function)(...args);
}
export function instrumentPluginGood(plugin: Record<string, unknown>, idx: number) {
  if (plugin._hasTimer) return plugin;
  plugin._hasTimer = true;
  for (const hook of HOOKS) {
    if (hook in plugin) {
      plugin[hook] = wrapHook(plugin[hook], \`plugin \${idx} \${hook}\`);
    }
  }
  return plugin;
}

export function assignExportsToNamesGood(
  exports: Set<{ name: string }>,
  exportsByName: Map<string, { name: string }>
) {
  const nextIndexByName = new Map<string, number>();
  for (const variable of exports) {
    let exportName = variable.name;
    if (exportsByName.has(exportName)) {
      let nameIndex = nextIndexByName.get(variable.name) ?? 0;
      do {
        exportName = variable.name + '$' + ++nameIndex;
      } while (exportsByName.has(exportName));
      nextIndexByName.set(variable.name, nameIndex);
    }
    exportsByName.set(exportName, variable);
  }
}

export function filterLoopLocalOptionsGood(
  questions: { id: string; options: { value: string }[] }[],
  selectedByQuestion: Record<string, string[]>
) {
  const out: Record<string, string[]> = {};
  for (const question of questions) {
    out[question.id] = (selectedByQuestion[question.id] ?? []).filter((sel) =>
      question.options.some((opt) => opt.value === sel)
    );
  }
  return out;
}

export function paintScreenRowsGood(screen: string[], rows: number) {
  for (let row = 0; row < rows; row++) {
    screen[row] = (screen[row] ?? '').trim();
  }
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("rollup-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("rollup-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("filter-nested-array-find"), true);
      assert.equal(rules.has("process-report-getreport-without-exclude-network"), true);
      assert.equal(rules.has("eager-object-create-collection-field"), true);
      assert.equal(rules.has("repeated-wrapper-mutation-without-guard"), true);
      assert.equal(rules.has("linear-collision-probe-in-loop"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("detects Prettier-mined rules (Rules 152-156) with zero false positives on fixed code", () => {
  withTempRepo(
    {
      "src/prettier-bad.js": `
// Rule 152: string-splice-rewrite-in-loop (Prettier #20322)
function stripCommentsBad(text, comments) {
  for (const comment of comments) {
    text = text.slice(0, comment.start) + " ".repeat(comment.end - comment.start) + text.slice(comment.end);
  }
  return text;
}

// Rule 153: array-join-in-push-loop (Prettier #18342)
function printDocBad(commands) {
  let out = [];
  const cursors = [];
  for (const cmd of commands) {
    if (cmd.type === "cursor") {
      const text = out.join("");
      out = [text];
      cursors.push(text.length);
    } else {
      out.push(cmd.value);
    }
  }
  return { formatted: out.join(""), cursors };
}

// Rule 154: slice-trim-ends-starts-check (Prettier #18774)
function isBetweenParensBad(text, comment) {
  return (
    text.slice(0, comment.start).trimEnd().endsWith("(") &&
    text.slice(comment.end).trimStart().startsWith(")")
  );
}

// Rule 155: map-then-reduce-string-concat (Prettier #17972)
function buildCssTemplateBad(quasis) {
  return quasis
    .map((q) => q.value.raw)
    .reduce((prev, curr, idx) => (idx === 0 ? curr : prev + "@placeholder-" + idx + curr), "");
}

// Rule 156: split-length-presence-check
function hasMultipleLinesBad(text) {
  return text.split("\\n").length > 1;
}

module.exports = {
  stripCommentsBad,
  printDocBad,
  isBetweenParensBad,
  buildCssTemplateBad,
  hasMultipleLinesBad,
};
`,
      "src/prettier-good.js": `
// Rule 152 fixed: moving-cursor chunk accumulation
function stripCommentsGood(text, comments) {
  if (comments.length === 0) return text;
  let result = "";
  let prevEnd = 0;
  for (const comment of comments) {
    result += text.slice(prevEnd, comment.start) + " ".repeat(comment.end - comment.start);
    prevEnd = comment.end;
  }
  return result + text.slice(prevEnd);
}

// Rule 153 fixed: direct string accumulation + chunk-flush reset (arr = [] / arr.length = 0)
function printDocGood(commands, rows) {
  let output = "";
  const cursors = [];
  for (const cmd of commands) {
    if (cmd.type === "cursor") {
      cursors.push(output.length);
    } else {
      output += cmd.value;
    }
  }
  const batches = [];
  let lines = [];
  for (const row of rows) {
    if (lines.length >= 50) {
      batches.push(lines.join("\\n"));
      lines = [];
    }
    lines.push(row);
  }
  return { output, cursors, batches };
}

// Rule 154 fixed: charCodeAt scan + tiny fixed-width slice
function isBetweenParensGood(text, comment) {
  let i = comment.start - 1;
  while (i >= 0 && text.charCodeAt(i) === 32) i--;
  let j = comment.end;
  while (j < text.length && text.charCodeAt(j) === 32) j++;
  const fixedCheck = text.slice(0, 4).trimEnd().endsWith("(");
  return text.charCodeAt(i) === 40 && text.charCodeAt(j) === 41 && !fixedCheck;
}

// Rule 155 fixed: single for loop
function buildCssTemplateGood(quasis) {
  let text = "";
  for (let i = 0; i < quasis.length; i++) {
    if (i > 0) text += "@placeholder-" + i;
    text += quasis[i].value.raw;
  }
  return text;
}

// Rule 156 fixed: includes() and non-presence count (> 3)
function hasMultipleLinesGood(text) {
  return text.includes("\\n") && text.split("\\n").length > 3;
}

module.exports = {
  stripCommentsGood,
  printDocGood,
  isBetweenParensGood,
  buildCssTemplateGood,
  hasMultipleLinesGood,
};
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("prettier-bad.js"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("prettier-good.js"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("string-splice-rewrite-in-loop"), true);
      assert.equal(rules.has("array-join-in-push-loop"), true);
      assert.equal(rules.has("slice-trim-ends-starts-check"), true);
      assert.equal(rules.has("map-then-reduce-string-concat"), true);
      assert.equal(rules.has("split-length-presence-check"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("detects VS Code notebook/scm-mined rules (Rules 157-161) with zero false positives", () => {
  withTempRepo(
    {
      "src/vscode-bad.ts": `
// Rule 157: wildcard-regex-uncollapsed-star (VS Code #353915)
export function wildcardToRegexBad(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^$()|[\\]\\\\]/g, "\\\\$&").replace(/\\*/g, ".*");
  return new RegExp(escaped);
}

// Rule 158: object-keys-sort-equality (VS Code #354610)
export function objectsEqualBad(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    if (aKeys[i] !== bKeys[i] || a[aKeys[i]] !== b[bKeys[i]]) return false;
  }
  return true;
}

// Rule 159: string-concat-scan-in-loop (VS Code #353673)
export function appendChunksBad(chunks: string[]): { text: string; hasNewline: boolean } {
  let text = "";
  let hasNewline = false;
  for (const chunk of chunks) {
    text += chunk;
    if (text.endsWith("\\n")) {
      hasNewline = true;
    }
  }
  return { text, hasNewline };
}

// Rule 160: derived-observable-event-subscription (VS Code #354007)
declare function derived<T>(fn: (reader: unknown) => T): unknown;
declare function observableFromEvent<T>(event: unknown, get: () => T): { read(r: unknown): T };
export function makeDerivedBad(onDidChange: unknown, getVal: () => number) {
  return derived((reader) => {
    const obs = observableFromEvent(onDidChange, getVal);
    return obs.read(reader);
  });
}

// Rule 161: unreleased-private-map-cache (VS Code #352273)
declare class ResourceMap<V> {
  get(key: unknown): V | undefined;
  set(key: unknown, val: V): void;
  delete(key: unknown): boolean;
  clear(): void;
}
export class CellLanguageDetectionProvider {
  private readonly cache = new ResourceMap<string>();
  detect(uri: unknown, lang: string): string {
    const cached = this.cache.get(uri);
    if (cached) return cached;
    this.cache.set(uri, lang);
    return lang;
  }
}
`,
      "src/vscode-good.ts": `
// Rule 157 fixed: collapse consecutive asterisks with /\\*+/g
export function wildcardToRegexGood(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^$()|[\\]\\\\]/g, "\\\\$&").replace(/\\*+/g, ".*");
  return new RegExp(escaped);
}

// Rule 158 fixed: O(k) membership check without sorting, plus deterministic serializer allowed
export function objectsEqualGood(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) return false;
  }
  return true;
}

export function canonicalizeObject(a: Record<string, unknown>, b: Record<string, unknown>): string {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  return JSON.stringify([aKeys, bKeys]);
}

// Rule 159 fixed: inspect appended chunk directly, plus chunked line-splitter that slices buffer
export function appendChunksGood(chunks: string[]): { text: string; hasNewline: boolean } {
  let text = "";
  let hasNewline = false;
  for (const chunk of chunks) {
    text += chunk;
    if (chunk.endsWith("\\n")) {
      hasNewline = true;
    }
  }
  return { text, hasNewline };
}

export function splitLinesStreamingGood(chunks: string[]): string[] {
  let buf = "";
  const lines: string[] = [];
  for (const chunk of chunks) {
    buf += chunk;
    if (!chunk.includes("\\n")) continue;
    let idx = buf.indexOf("\\n");
    while (idx !== -1) {
      lines.push(buf.slice(0, idx));
      buf = buf.slice(idx + 1);
      idx = buf.indexOf("\\n");
    }
  }
  return lines;
}

// Rule 160 fixed: hoist observableFromEvent outside derived
declare function derived<T>(fn: (reader: unknown) => T): unknown;
declare function observableFromEvent<T>(event: unknown, get: () => T): { read(r: unknown): T };
export function makeDerivedGood(onDidChange: unknown, getVal: () => number) {
  const obs = observableFromEvent(onDidChange, getVal);
  return derived((reader) => obs.read(reader));
}

// Rule 161 fixed: evict on close/dispose
declare class ResourceMap<V> {
  get(key: unknown): V | undefined;
  set(key: unknown, val: V): void;
  delete(key: unknown): boolean;
  clear(): void;
}
export class CellLanguageDetectionProviderGood {
  private readonly cache = new ResourceMap<string>();
  detect(uri: unknown, lang: string): string {
    const cached = this.cache.get(uri);
    if (cached) return cached;
    this.cache.set(uri, lang);
    return lang;
  }
  evict(uri: unknown): void {
    this.cache.delete(uri);
  }
  dispose(): void {
    this.cache.clear();
  }
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("vscode-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("vscode-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("wildcard-regex-uncollapsed-star"), true);
      assert.equal(rules.has("object-keys-sort-equality"), true);
      assert.equal(rules.has("string-concat-scan-in-loop"), true);
      assert.equal(rules.has("derived-observable-event-subscription"), true);
      assert.equal(rules.has("unreleased-private-map-cache"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("detects VS Code chat/terminal-mined rules (Rules 162-166) and produces 0 FPs on fixed code", () => {
  withTempRepo(
    {
      "vscode-chat-bad.ts": `
// Rule 162: filter-predicate-at-last
function getLastMarkdownPart(parts: Array<{ kind: string }>) {
  return parts.filter((p) => p.kind === "markdownContent").at(-1);
}

// Rule 163: slice-before-predicate-search (full copy + inside loop)
function hasFollowingContent(parts: Array<{ kind: string }>) {
  const copy = parts.slice().find((p) => p.kind === "tool");
  let count = 0;
  for (let i = 0; i < parts.length; i++) {
    if (parts.slice(i + 1).some((p) => p.kind !== "progressMessage")) {
      count++;
    }
  }
  return copy ? count : 0;
}

// Rule 164: map-collection-empty-entry-leak
class MenuRegistry {
  private readonly _items = new Map<object, string[]>();
  remove(key: object, id: string) {
    const list = this._items.get(key);
    if (list) {
      const idx = list.indexOf(id);
      if (idx !== -1) {
        list.splice(idx, 1);
      }
    }
  }
}

// Rule 165: forced-reflow-after-class-write
function animateLabels(elements: HTMLElement[]) {
  for (const el of elements) {
    el.classList.add("wipe");
    void el.offsetWidth;
  }
}
function animateOne(el: HTMLElement) {
  el.classList.add("wipe");
  const running = el.getAnimations();
  return running.length;
}

export { getLastMarkdownPart, hasFollowingContent, MenuRegistry, animateLabels, animateOne };
`,
      "vscode-chat-bad.css": `
.interactive-item-container:not(:has(.chat-extensions-content-part)) .header {
  display: flex;
}
`,
      "vscode-chat-good.ts": `
// Rule 162 fixed: findLast + path.split().filter(Boolean).at(-1) excluded
function getLastMarkdownPartGood(parts: Array<{ kind: string }>, p: string) {
  const base = p.split("/").filter(Boolean).at(-1);
  return parts.findLast((item) => item.kind === "markdownContent") ?? base;
}

// Rule 163 fixed: direct find + indexed loop
function hasFollowingContentGood(parts: Array<{ kind: string }>) {
  const match = parts.find((p) => p.kind === "tool");
  let count = 0;
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      if (parts[j].kind !== "progressMessage") {
        count++;
        break;
      }
    }
  }
  return match ? count : 0;
}

// Rule 164 fixed: delete empty map entry + WeakMap + LRU refresh
const weakCache = new WeakMap<object, Set<string>>();
class MenuRegistryGood {
  private readonly _items = new Map<object, string[]>();
  private readonly _lru = new Map<string, Map<string, number>>();
  remove(key: object, id: string) {
    const list = this._items.get(key);
    if (list) {
      const idx = list.indexOf(id);
      if (idx !== -1) list.splice(idx, 1);
      if (list.length === 0) this._items.delete(key);
    }
    const w = weakCache.get(key);
    w?.delete(id);
  }
  touch(bucket: string, key: string) {
    const m = this._lru.get(bucket);
    const v = m?.get(key);
    if (m && v !== undefined) {
      m.delete(key);
      m.set(key, v);
    }
  }
}

// Rule 165 fixed: batched animation read in rAF
function animateOneGood(el: HTMLElement) {
  el.classList.add("wipe");
  requestAnimationFrame(() => el.getAnimations());
}

export { getLastMarkdownPartGood, hasFollowingContentGood, MenuRegistryGood, animateOneGood };
`,
      "vscode-chat-good.css": `
/* .interactive-item-container:not(:has(.chat-extensions-content-part)) .header */
.interactive-item-container:not(.has-chat-extensions) .header {
  display: flex;
}
.row:hover:not(:has(:focus-visible)) .actions {
  opacity: 0;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.includes("vscode-chat-bad."));
      const goodFindings = res.findings.filter((f) => f.file.includes("vscode-chat-good."));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("filter-predicate-at-last"), true);
      assert.equal(rules.has("slice-before-predicate-search"), true);
      assert.equal(rules.has("map-collection-empty-entry-leak"), true);
      assert.equal(rules.has("forced-reflow-after-class-write"), true);
      assert.equal(rules.has("css-negated-has-descendant-selector"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("VS Code search/debug-mined zero-FP rules (Rules 167-171)", () => {
  withTempRepo(
    {
      "vscode-w3-bad.ts": `
// Rule 167: disposed-collection-not-cleared (VS Code #354299)
interface DisposableItem { dispose(): void; }
export class SearchFolderBad {
  private _fileMatches = new Map<string, DisposableItem>();
  private _unDisposedFileMatches = new Map<string, DisposableItem>();
  disposeMatches(): void {
    [...this._fileMatches.values()].forEach((m) => m.dispose());
    [...this._unDisposedFileMatches.values()].forEach((m) => m.dispose());
    this._fileMatches.clear();
  }
}

// Rule 168: glob-match-in-loop (VS Code #352206)
declare const glob: { match(pattern: string, path: string, opts?: unknown): boolean };
export function filterMatchingPathsBad(paths: string[], pattern: string): string[] {
  const out: string[] = [];
  for (const p of paths) {
    if (glob.match(pattern, p, { ignoreCase: true })) {
      out.push(p);
    }
  }
  return out;
}

// Rule 169: filter-array-includes (VS Code #354108)
export function filterActiveBreakpointsBad(all: string[], removed: string[]): string[] {
  return all.filter((bp) => !removed.includes(bp));
}

// Rule 170: string-match-in-boolean-context (VS Code debugANSIHandling.ts)
export function countEscapeEndCharsBad(chars: string[]): number {
  let count = 0;
  for (const ch of chars) {
    if (ch.match(/^[ABCDHIJKfhmpsu]$/)) {
      count++;
    }
  }
  return count;
}

// Rule 171: invariant-url-parse-in-callback (VS Code #352206)
declare const URI: { file(path: string): { path: string } };
export function matchesAnyFolderBad(folders: string[], filePath: string): boolean {
  return folders.some((folder) => {
    const uri = URI.file(filePath);
    return uri.path.startsWith(folder);
  });
}
`,
      "vscode-w3-good.ts": `
// Rule 167 fixed: clear both collections after disposing
interface DisposableItem { dispose(): void; }
export class SearchFolderGood {
  private _fileMatches = new Map<string, DisposableItem>();
  private _unDisposedFileMatches = new Map<string, DisposableItem>();
  disposeMatches(): void {
    [...this._fileMatches.values()].forEach((m) => m.dispose());
    [...this._unDisposedFileMatches.values()].forEach((m) => m.dispose());
    this._fileMatches.clear();
    this._unDisposedFileMatches.clear();
  }
  dispose(): void {
    for (const m of this._fileMatches.values()) {
      m.dispose();
    }
  }
}

// Rule 168 fixed: precompile glob matcher before loop
declare const glob: { parse(pattern: string, opts?: unknown): (path: string) => boolean };
export function filterMatchingPathsGood(paths: string[], pattern: string): string[] {
  const matcher = glob.parse(pattern, { ignoreCase: true });
  const out: string[] = [];
  for (const p of paths) {
    if (matcher(p)) {
      out.push(p);
    }
  }
  return out;
}

// Rule 169 fixed: Set lookup, plus small ALL_CAPS enum list and index-using indexOf
const ALLOWED_MODES = ["a", "b", "c"] as const;
export function filterActiveBreakpointsGood(all: string[], removed: string[]): string[] {
  const removedSet = new Set(removed);
  return all.filter((bp) => !removedSet.has(bp));
}
export function filterModesGood(selected: string[]): string[] {
  return ALLOWED_MODES.filter((m) => selected.includes(m));
}
export function consumeOnceGood(rows: string[], arrived: string[]): string[] {
  return rows.filter((row) => {
    const idx = arrived.indexOf(row);
    if (idx === -1) return true;
    arrived.splice(idx, 1);
    return false;
  });
}

// Rule 170 fixed: use RegExp.prototype.test in loop boolean condition
const ESCAPE_END_RE = /^[ABCDHIJKfhmpsu]$/;
export function countEscapeEndCharsGood(chars: string[]): number {
  let count = 0;
  for (const ch of chars) {
    if (ESCAPE_END_RE.test(ch)) {
      count++;
    }
  }
  return count;
}

// Rule 171 fixed: hoist URI.file outside callback, plus mutated new URL inside callback
declare const URI: { file(path: string): { path: string } };
export function matchesAnyFolderGood(folders: string[], filePath: string): boolean {
  const uri = URI.file(filePath);
  return folders.some((folder) => uri.path.startsWith(folder));
}
export function buildUrlsGood(paths: string[], base: string): string[] {
  return paths.map((p) => {
    const u = new URL(base);
    u.pathname = p;
    return u.toString();
  });
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.endsWith("vscode-w3-bad.ts"));
      const goodFindings = res.findings.filter((f) => f.file.endsWith("vscode-w3-good.ts"));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("disposed-collection-not-cleared"), true);
      assert.equal(rules.has("glob-match-in-loop"), true);
      assert.equal(rules.has("filter-array-includes"), true);
      assert.equal(rules.has("string-match-in-boolean-context"), true);
      assert.equal(rules.has("invariant-url-parse-in-callback"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("detects VS Code extensions/files/editor-mined patterns (Rules 172-176) with zero false positives on fixed code", () => {
  withTempRepo(
    {
      "vscode-ext-files-bad.ts": `
import { ExtensionAction } from "./extensionsActions.js";

// Rule 172: dynamic-import-already-static (VS Code #354652)
async function promptInstallFailureBad() {
  const { PromptExtensionInstallFailureAction } = await import("./extensionsActions.js");
  return [ExtensionAction, PromptExtensionInstallFailureAction];
}

// Rule 173 & 174: spread-collections-in-for-of & eager-snapshot-before-debounced-trigger (VS Code #352153)
class BaseWatcherBad {
  private readonly nonCorrelated = new Map<number, string>();
  private readonly correlated = new Map<number, string>();
  private readonly suspended = new Set<number>();
  private readonly updateWatchersDelayer = { trigger: (fn: () => void, _ms: number) => fn() };

  updateWatchers(delayed: boolean) {
    const active: string[] = [];
    for (const [id, req] of [...this.nonCorrelated, ...this.correlated]) {
      if (!this.suspended.has(id)) {
        active.push(req);
      }
    }
    return this.updateWatchersDelayer.trigger(() => this.doWatch(active), delayed ? 100 : 0);
  }

  doWatch(_reqs: string[]) {}
}

// Rule 175: config-inspect-in-render-or-loop (VS Code #352186)
class EditorScreenReaderBad {
  constructor(private readonly configurationService: { inspect(k: string): unknown; getValue(k: string): unknown }) {}

  renderElement(items: string[]) {
    const cfg = this.configurationService.inspect("editor.accessibilitySupport");
    for (let i = 0; i < items.length; i++) {
      const enabled = this.configurationService.getValue("editor.wordWrap");
      if (enabled && cfg) items[i] = items[i];
    }
  }
}

// Rule 176: inflight-map-entry-missing-finally-delete (VS Code #353803 / #354025)
class TreeViewFetcherBad {
  private readonly _childrenFetchTokens = new Map<string, number>();
  private _counter = 0;

  async getChildren(fetchKey: string, load: () => Promise<string[]>) {
    const cts = { dispose() {} };
    const reqId = ++this._counter;
    this._childrenFetchTokens.set(fetchKey, reqId);
    try {
      return await load();
    } finally {
      cts.dispose();
    }
  }
}

export { promptInstallFailureBad, BaseWatcherBad, EditorScreenReaderBad, TreeViewFetcherBad };
`,
      "vscode-ext-files-good.ts": `
import { ExtensionAction, PromptExtensionInstallFailureAction } from "./extensionsActions.js";
import type { LazyOnlyType } from "./lazyOnly.js";
import { readFile } from "node:fs/promises";

// Rule 172 fixed: static import reused; type-only import + dynamic import allowed; node:* builtin allowed
async function promptInstallFailureGood(): Promise<unknown[]> {
  const lazyMod = await import("./lazyOnly.js");
  const { stat } = await import("node:fs/promises");
  const _t: LazyOnlyType | null = null;
  return [ExtensionAction, PromptExtensionInstallFailureAction, lazyMod, readFile, stat, _t];
}

// Rule 173 & 174 fixed: iterate collections sequentially inside delayed callback; mutating snapshot allowed
class BaseWatcherGood {
  private readonly nonCorrelated = new Map<number, string>();
  private readonly correlated = new Map<number, string>();
  private readonly suspended = new Set<number>();
  private readonly updateWatchersDelayer = { trigger: (fn: () => void, _ms: number) => fn() };

  updateWatchers(delayed: boolean) {
    return this.updateWatchersDelayer.trigger(() => this.doWatch(this.getActive()), delayed ? 100 : 0);
  }

  private getActive(): string[] {
    const active: string[] = [];
    for (const map of [this.nonCorrelated, this.correlated]) {
      for (const [id, req] of map) {
        if (!this.suspended.has(id)) {
          active.push(req);
        }
      }
    }
    return active;
  }

  clearAll() {
    for (const [id] of [...this.nonCorrelated, ...this.correlated]) {
      this.nonCorrelated.delete(id);
      this.correlated.delete(id);
    }
  }

  doWatch(_reqs: string[]) {}
}

// Rule 175 fixed: read config outside render/loop, or pass dynamic scope resource
class EditorScreenReaderGood {
  private cachedSupport: unknown;
  constructor(private readonly configurationService: { inspect(k: string): unknown; getValue(k: string, scope?: unknown): unknown }) {
    this.cachedSupport = this.configurationService.inspect("editor.accessibilitySupport");
  }

  renderElement(items: Array<{ uri: string }>) {
    const wrap = this.cachedSupport;
    for (let i = 0; i < items.length; i++) {
      const scoped = this.configurationService.getValue("editor.wordWrap", items[i].uri);
      if (wrap && scoped) items[i] = items[i];
    }
  }
}

// Rule 176 fixed: delete entry in finally with request identity check
class TreeViewFetcherGood {
  private readonly _childrenFetchTokens = new Map<string, number>();
  private _counter = 0;

  async getChildren(fetchKey: string, load: () => Promise<string[]>) {
    const cts = { dispose() {} };
    const reqId = ++this._counter;
    this._childrenFetchTokens.set(fetchKey, reqId);
    try {
      return await load();
    } finally {
      if (this._childrenFetchTokens.get(fetchKey) === reqId) {
        this._childrenFetchTokens.delete(fetchKey);
      }
      cts.dispose();
    }
  }
}

export { promptInstallFailureGood, BaseWatcherGood, EditorScreenReaderGood, TreeViewFetcherGood };
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.includes("vscode-ext-files-bad."));
      const goodFindings = res.findings.filter((f) => f.file.includes("vscode-ext-files-good."));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("dynamic-import-already-static"), true);
      assert.equal(rules.has("spread-collections-in-for-of"), true);
      assert.equal(rules.has("eager-snapshot-before-debounced-trigger"), true);
      assert.equal(rules.has("config-inspect-in-render-or-loop"), true);
      assert.equal(rules.has("inflight-map-entry-missing-finally-delete"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 177-179: CLI/MCP cold-start rules detect blocking startup I/O, heavy eager SDK imports, and unbounded DefaultAzureCredential with 0 FPs", () => {
  withTempRepo(
    {
      "cli-startup-bad.ts": `#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebApi } from "azure-devops-node-api";
import { DefaultAzureCredential } from "@azure/identity";

export function makeCred() {
  return new DefaultAzureCredential();
}

export async function main(server: any, orgName: string, getOrgTenant: (o: string) => Promise<string>) {
  const tenantId = await getOrgTenant(orgName);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return { tenantId, WebApi };
}
`,
      "cli-startup-good.ts": `#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { WebApi } from "azure-devops-node-api";

export async function makeCred() {
  const { AzureCliCredential } = await import("@azure/identity");
  return new AzureCliCredential();
}

export async function main(server: any, orgName: string, getOrgTenant: (o: string) => Promise<string>) {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const lazyTenant = () => getOrgTenant(orgName);
  return { lazyTenant } as unknown as WebApi;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badFindings = res.findings.filter((f) => f.file.includes("cli-startup-bad."));
      const goodFindings = res.findings.filter((f) => f.file.includes("cli-startup-good."));
      const rules = new Set(badFindings.map((f) => f.rule));
      assert.equal(rules.has("startup-io-before-server-ready"), true);
      assert.equal(rules.has("cli-eager-heavy-sdk-import"), true);
      assert.equal(rules.has("default-azure-credential-unbounded-chain"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 180-182: CLI heavy startup utilities, unbundled tsc bin, and eager gated tool imports detect issues with 0 FPs", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify(
        {
          name: "slow-mcp-cli",
          bin: { "slow-mcp": "dist/index.js" },
          scripts: { build: "tsc" },
          dependencies: {
            a: "1.0.0",
            b: "1.0.0",
            c: "1.0.0",
            d: "1.0.0",
            e: "1.0.0",
          },
        },
        null,
        2,
      ),
      "src/cli.ts": `#!/usr/bin/env node
import yargs from "yargs";
import winston from "winston";
export const args = yargs(process.argv.slice(2)).parseSync();
export const log = winston.createLogger();
`,
      "src/tools-bad.ts": `
import { configureCore } from "./tools/core.js";
import { configureWork } from "./tools/work.js";
import { configureRepos } from "./tools/repos.js";
import { configureBuilds } from "./tools/builds.js";

export function configureAllTools(server: any, enabledDomains: Set<string>) {
  if (enabledDomains.has("core")) configureCore(server);
  if (enabledDomains.has("work")) configureWork(server);
  if (enabledDomains.has("repos")) configureRepos(server);
  if (enabledDomains.has("builds")) configureBuilds(server);
}
`,
      "src/tools-good.ts": `
export async function configureAllTools(server: any, enabledDomains: Set<string>) {
  if (enabledDomains.has("core")) (await import("./tools/core.js")).configureCore(server);
  if (enabledDomains.has("work")) (await import("./tools/work.js")).configureWork(server);
  if (enabledDomains.has("repos")) (await import("./tools/repos.js")).configureRepos(server);
  if (enabledDomains.has("builds")) (await import("./tools/builds.js")).configureBuilds(server);
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const rules = new Set(res.findings.map((f) => f.rule));
      assert.equal(rules.has("cli-heavy-startup-utility-import"), true);
      assert.equal(rules.has("cli-unbundled-tsc-bin"), true);
      assert.equal(rules.has("mcp-eager-gated-tool-imports"), true);
      const goodFindings = res.findings.filter((f) => f.file.includes("tools-good."));
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed tools-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );

  // Negative test: bundled CLI with parseArgs produces 0 findings
  withTempRepo(
    {
      "package.json": JSON.stringify(
        {
          name: "fast-mcp-cli",
          bin: { "fast-mcp": "dist/index.js" },
          scripts: {
            build: "esbuild src/index.ts --bundle --platform=node --outfile=dist/index.js",
          },
          dependencies: { a: "1.0.0", b: "1.0.0", c: "1.0.0", d: "1.0.0", e: "1.0.0" },
        },
        null,
        2,
      ),
      "src/cli.ts": `#!/usr/bin/env node
import { parseArgs } from "node:util";
export const args = parseArgs({ args: process.argv.slice(2) });
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      assert.equal(
        res.findings.length,
        0,
        `Expected 0 findings on bundled CLI with parseArgs, got: ${JSON.stringify(res.findings)}`,
      );
    },
  );
});

test("Rules 183-184: MCP eager SDK/Zod before initialize and runtime zodToJsonSchema detect issues with 0 FPs", () => {
  withTempRepo(
    {
      "src/server-bad.ts": `#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

export async function main() {
  const server = new McpServer({ name: "demo", version: "1.0.0" });
  server.registerTool("ping", { inputSchema: z.object({ msg: z.string() }) }, async () => ({ content: [] }));
  const schema = z.toJSONSchema(z.object({ msg: z.string() }));
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return schema;
}
`,
      "scripts/generate-tools-manifest.mjs": `
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
export function buildManifest() {
  void McpServer;
  return JSON.stringify(z.toJSONSchema(z.object({ ok: z.boolean() })));
}
`,
      "src/server-good.ts": `#!/usr/bin/env node
import { createStdioFastPath } from "./stdio-fast-path.js";

export async function main() {
  const fastPath = createStdioFastPath({ manifestPath: "./dist/tools-manifest.json" });
  await fastPath.start(async () => {
    const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
    return new StdioServerTransport();
  });
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("server-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter(
        (f) => f.file.includes("server-good.") || f.file.includes("generate-tools-manifest."),
      );
      assert.equal(badRules.has("mcp-eager-sdk-zod-before-initialize"), true);
      assert.equal(badRules.has("mcp-runtime-zod-to-json-schema"), true);
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fast-path & build-script code, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 185-194: BB-mined perf rules (Math.max spread, esbuild onLoad, JSON.stringify eq, WAL PASSIVE, Electron clearCache, Zod union/lazy, replace-before-slice, chained replaceAll, querySelectorAll(*)) with 0 FPs", () => {
  withTempRepo(
    {
      "bb-mined-bad.ts": `
import { z } from "zod";

export function maxUpdated(rows: Array<{ updatedAt: number }>) {
  return Math.max(...rows.map((r) => r.updatedAt));
}

export function esbuildPlugin(build: any) {
  build.onLoad({ filter: /\\.[cm]?[jt]sx?$/, namespace: "file" }, async (args: any) => {
    if (args.path.includes("node_modules")) return undefined;
    return { contents: "" };
  });
}

export function sameTarget(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function checkpoint(db: any) {
  return db.pragma("wal_checkpoint(PASSIVE)");
}

export async function runDesktopApp(session: any) {
  await session.defaultSession.clearCache();
}

export const cmdSchema = z.union([
  z.object({ type: z.literal("a") }),
  z.object({ type: z.literal("b") }),
  z.object({ type: z.literal("c") }),
  z.object({ type: z.literal("d") }),
]);

export const jsonValueSchema: any = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(jsonValueSchema)]),
);

export function toPreview(text: string) {
  return text.replace(/[\\r\\n\\t]/g, " ").slice(0, 200);
}

export function cleanTerminal(s: string) {
  return s.replaceAll("a", "1").replaceAll("b", "2").replaceAll("c", "3").replaceAll("d", "4").replaceAll("e", "5");
}

export function captureScroll(pane: Element) {
  return pane.querySelectorAll("*");
}
`,
      "bb-mined-good.ts": `
import { z } from "zod";

export function maxUpdated(rows: Array<{ updatedAt: number }>) {
  let max = -Infinity;
  for (const r of rows) if (r.updatedAt > max) max = r.updatedAt;
  return max;
}

export function smallLiteralMax() {
  return Math.max(...[1, 2, 3]);
}

export function esbuildVirtualPlugin(build: any) {
  build.onLoad({ filter: /.*/, namespace: "virtual-ns" }, () => ({ contents: "" }));
}

export function checkpointWithTruncate(db: any) {
  db.pragma("wal_checkpoint(PASSIVE)");
  db.pragma("wal_checkpoint(TRUNCATE)");
}

export async function clearUserCache(session: any) {
  await session.defaultSession.clearCache();
}

export const cmdSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("a") }),
  z.object({ type: z.literal("b") }),
  z.object({ type: z.literal("c") }),
  z.object({ type: z.literal("d") }),
]);

export function toPreview(text: string) {
  return text.slice(0, 400).replace(/[\\r\\n\\t]/g, " ").slice(0, 200);
}

export function collapseRunsPreview(text: string) {
  return text.replace(/\\s+/g, " ").slice(0, 80);
}

export function captureScroll(pane: Element) {
  return pane.querySelectorAll("[data-scroll-container]");
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("bb-mined-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("bb-mined-good."));
      for (const expected of [
        "math-minmax-spread-array",
        "esbuild-broad-file-onload-filter",
        "json-stringify-equality-compare",
        "sqlite-wal-checkpoint-passive-only",
        "electron-startup-clear-cache",
        "zod-nested-union-backtracking",
        "zod-lazy-union-json-value",
        "regex-replace-before-slice",
        "chained-replace-all-passes",
        "dom-universal-query-selector-all",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed bb-mined-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 195-204: Round 1 manual hunt rules across bb/kinloom/pi detect all 10 patterns with 0 FPs", () => {
  withTempRepo(
    {
      "r1-bad.ts": `
import { writeFileSync } from "node:fs";

export function backwardUnshift(lines: string[]) {
  const out: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    out.unshift(lines[i]);
  }
  return out;
}

export function bfsShift(adj: Map<string, string[]>, start: string) {
  const q = [start];
  const seen = new Set<string>([start]);
  while (q.length > 0) {
    const cur = q.shift()!;
    for (const nxt of adj.get(cur) ?? []) {
      if (!seen.has(nxt)) {
        seen.add(nxt);
        q.push(nxt);
      }
    }
  }
  return seen;
}

export function sortAndShift(queue: number[]) {
  const out: number[] = [];
  while (queue.length > 0) {
    queue.sort((a, b) => a - b);
    out.push(queue.shift()!);
  }
  return out;
}

export function groupSpread(items: Array<{ k: string; v: number }>) {
  const m = new Map<string, number[]>();
  for (const it of items) {
    m.set(it.k, [...(m.get(it.k) ?? []), it.v]);
  }
  return m;
}

export function dedupIncludes(ids: string[]) {
  const out: string[] = [];
  for (const id of ids) {
    if (!out.includes(id)) {
      out.push(id);
    }
  }
  return out;
}

export function privacyScan(surfaces: string[], needles: Set<string>) {
  for (const s of surfaces) {
    for (const n of needles) {
      if (s.includes(n)) return false;
    }
  }
  return true;
}

export function writeLines(fd: number, entries: unknown[]) {
  for (const e of entries) {
    writeFileSync(fd, JSON.stringify(e) + "\\n");
  }
}

export function expandPastes(text: string, pastes: Map<number, string>) {
  let result = text;
  for (const [id, content] of pastes) {
    const re = new RegExp("paste-" + id, "g");
    result = result.replace(re, content);
  }
  return result;
}

function isCandidate(contributions: string[], idx: number) {
  for (let j = idx; j < contributions.length; j++) {
    if (contributions[j] === "stop") return false;
  }
  return true;
}

export function selectCut(contributions: string[]) {
  const out: number[] = [];
  for (let i = 0; i < contributions.length; i++) {
    if (isCandidate(contributions, i)) out.push(i);
  }
  return out;
}

export function filterMedia(media: Array<{ ids: string[] }>, personId: string) {
  return media.filter((m) => new Set(m.ids).has(personId));
}
`,
      "r1-good.ts": `
import { writeFileSync } from "node:fs";

export function backwardPushReverse(lines: string[]) {
  const out: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    out.push(lines[i]);
  }
  return out.reverse();
}

export function bfsCursor(adj: Map<string, string[]>, start: string) {
  const q = [start];
  const seen = new Set<string>([start]);
  let head = 0;
  while (head < q.length) {
    const cur = q[head++];
    for (const nxt of adj.get(cur) ?? []) {
      if (!seen.has(nxt)) {
        seen.add(nxt);
        q.push(nxt);
      }
    }
  }
  return seen;
}

export function groupMutate(items: Array<{ k: string; v: number }>) {
  const m = new Map<string, number[]>();
  for (const it of items) {
    let list = m.get(it.k);
    if (!list) {
      list = [];
      m.set(it.k, list);
    }
    list.push(it.v);
  }
  return m;
}

export function dedupSet(ids: string[]) {
  return [...new Set(ids)];
}

export function writeBatch(fd: number, entries: unknown[]) {
  writeFileSync(fd, entries.map((e) => JSON.stringify(e)).join("\\n") + "\\n");
}

export function filterMediaGood(media: Array<{ ids: string[] }>, personId: string) {
  return media.filter((m) => m.ids.includes(personId));
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("r1-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("r1-good."));
      for (const expected of [
        "array-unshift-in-loop",
        "fifo-shift-drain-loop",
        "sort-and-shift-in-while-loop",
        "map-bucket-spread-in-loop",
        "array-includes-dedup-push-in-loop",
        "nested-string-includes-over-collection",
        "sync-write-same-fd-in-loop",
        "regexp-compile-replace-in-loop",
        "interprocedural-rescan-in-loop",
        "ephemeral-set-single-lookup-in-loop",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed r1-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 205-214: Round 2 manual hunt rules (busy-wait spin, unbounded poll, fetch under guard, keyed-lock loop, try-await blocks, batch downgrade, serial SQL chunk, unbounded Promise.all, lock network I/O, read-after-write) with 0 FPs", () => {
  withTempRepo(
    {
      "r2-bad.ts": `
export function spinWait(delayMs: number) {
  const start = Date.now();
  while (Date.now() - start < delayMs) {
    // busy wait
  }
}

export async function pollForever(list: () => Promise<any[]>, sleep: (ms: number) => Promise<void>) {
  while (true) {
    const items = await list();
    if (items.length === 0) return;
    await sleep(100);
  }
}

export async function pollDevice(session: { polling: boolean }) {
  session.polling = true;
  try {
    return await fetch("https://example.com/token", { method: "POST", body: "{}" });
  } finally {
    session.polling = false;
  }
}

export async function loadAllPlugins(ids: string[], withLifecycleLock: any, loadOne: any) {
  for (const id of ids) {
    await withLifecycleLock(id, async () => {
      await loadOne(id);
    });
  }
}

export async function scheduledBackfills(a: any, b: any, c: any) {
  try { await a(); } catch {}
  try { await b(); } catch {}
  try { await c(); } catch {}
}

export function runTools(calls: any[], runSequential: any, runParallel: any) {
  if (calls.some((c) => c.mode === "sequential")) {
    return runSequential(calls);
  }
  return runParallel(calls);
}

export async function readChunks(db: any, emails: string[]) {
  const out: any[] = [];
  for (let offset = 0; offset < emails.length; offset += 80) {
    const slice = emails.slice(offset, offset + 80);
    const rows = await db.query("SELECT email FROM subs WHERE email IN (?)", slice);
    out.push(...rows);
  }
  return out;
}

export async function loadStories(entries: Array<{ slug: string }>) {
  return Promise.all(
    entries.map(async (e) => {
      const res = await fetch("/stories/" + e.slug);
      return res.json();
    }),
  );
}

export async function refreshUnderLock(storage: any, oauth: any) {
  return storage.withLockAsync(async () => {
    return await oauth.refresh();
  });
}

export async function syncWrites(writes: Array<{ path: string; content: string }>, writeFile: any, readFile: any) {
  const out = [];
  for (const w of writes) {
    await writeFile(w.path, w.content);
    const refreshed = await readFile(w.path);
    out.push(refreshed);
  }
  return out;
}
`,
      "r2-good.ts": `
export async function pollWithDeadline(list: () => Promise<any[]>, sleep: (ms: number) => Promise<void>) {
  const deadline = Date.now() + 10000;
  while (true) {
    if (Date.now() > deadline) throw new Error("timeout");
    const items = await list();
    if (items.length === 0) return;
    await sleep(100);
  }
}

export async function pollDeviceWithTimeout(session: { polling: boolean }) {
  session.polling = true;
  try {
    return await fetch("https://example.com/token", {
      method: "POST",
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
  } finally {
    session.polling = false;
  }
}

export async function scheduledParallel(a: any, b: any, c: any) {
  await Promise.allSettled([a(), b(), c()]);
}

export async function loadStoriesChunked(entries: Array<{ slug: string }>) {
  const out = [];
  for (let i = 0; i < entries.length; i += 4) {
    const batch = await Promise.all(
      entries.slice(i, i + 4).map(async (e) => {
        const res = await fetch("/stories/" + e.slug, { signal: AbortSignal.timeout(5000) });
        return res.json();
      }),
    );
    for (const item of batch) out.push(item);
  }
  return out;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("r2-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("r2-good."));
      for (const expected of [
        "sync-busy-wait-spin-loop",
        "unbounded-async-poll-without-deadline",
        "unbounded-fetch-under-inflight-guard",
        "serial-loop-independent-keyed-lock",
        "sequential-try-await-blocks",
        "all-or-nothing-sequential-downgrade",
        "serial-sql-in-chunk-loop",
        "unbounded-promise-all-fetch-or-mutation",
        "global-promise-mutex-holds-network-io",
        "redundant-read-after-write-in-loop",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed r2-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 215-224: Round 3 memory-leak & OOM rules across bb/kinloom/pi detect all 10 patterns with 0 FPs", () => {
  withTempRepo(
    {
      "r3-bad.ts": `
let trimScheduled = false;
function trimOldest() {
  // forgot trimScheduled = false
}
export function scheduleTrim() {
  if (trimScheduled) return;
  trimScheduled = true;
  requestIdleCallback(trimOldest);
}

export class LeakyRateLimiter {
  private readonly buckets = new Map<string, { expires: number; count: number }>();
  check(key: string, now: number) {
    const entry = this.buckets.get(key);
    if (entry && entry.expires <= now) this.buckets.delete(key);
    this.buckets.set(key, { expires: now + 60000, count: 1 });
  }
}

export function byteLoopBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function uncancelledStream(runWork: () => Promise<string>) {
  return new ReadableStream({
    async start(controller) {
      const data = await runWork();
      controller.enqueue(data);
      controller.close();
    },
  });
}

export function clonedResponse(pdfBytes: Uint8Array) {
  return new Response(new Uint8Array(pdfBytes), { status: 200 });
}

const recentlyClosedTabs = new Map<string, string[]>();
export function rememberClosed(ctxKey: string, tab: string) {
  const stack = recentlyClosedTabs.get(ctxKey) ?? [];
  stack.push(tab);
  if (stack.length > 25) stack.splice(0, stack.length - 25);
  recentlyClosedTabs.set(ctxKey, stack);
}

export async function* readSseLeaky(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

export class LeakyRpcClient {
  private stderr = "";
  attach(child: any) {
    child.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString();
    });
  }
}

export function leakySleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    });
  });
}

export function exportCanvas(img: any, w: number, h: number) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.getContext("2d")?.drawImage(img, 0, 0, w, h);
  canvas.toBlob((blob) => {
    void blob;
  }, "image/png");
}
`,
      "r3-good.ts": `
let flushScheduled = false;
function runFlush() {
  try {
    // flush
  } finally {
    flushScheduled = false;
  }
}
export function scheduleFlush() {
  if (flushScheduled) return;
  flushScheduled = true;
  requestIdleCallback(runFlush);
}

export class BoundedRateLimiter {
  private readonly buckets = new Map<string, { expires: number; count: number }>();
  check(key: string, now: number) {
    if (this.buckets.size >= 1000) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    this.buckets.set(key, { expires: now + 60000, count: 1 });
  }
}

export function cancellableStream(runWork: (sig: AbortSignal) => Promise<string>) {
  const ac = new AbortController();
  return new ReadableStream({
    async start(controller) {
      const data = await runWork(ac.signal);
      controller.enqueue(data);
      controller.close();
    },
    cancel() {
      ac.abort();
    },
  });
}

export async function* readSseClean(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  let finished = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      yield value;
    }
  } finally {
    if (!finished) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function cleanSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function exportCanvasClean(img: any, w: number, h: number) {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.getContext("2d")?.drawImage(img, 0, 0, w, h);
  canvas.toBlob((blob) => {
    canvas.width = 0;
    canvas.height = 0;
    void blob;
  }, "image/png");
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("r3-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("r3-good."));
      for (const expected of [
        "oneshot-schedule-flag-never-reset",
        "ttl-map-no-global-eviction",
        "byte-loop-charcode-base64",
        "readablestream-async-start-no-cancel",
        "redundant-response-uint8array-clone",
        "bounded-inner-unbounded-outer-map",
        "reader-release-lock-without-cancel",
        "unbounded-stderr-data-concat",
        "inline-abort-listener-in-promise",
        "offscreen-canvas-toblob-no-release",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed r3-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Rules 225-234: Round 4 DB & persistence rules across bb/kinloom/pi detect all 10 patterns with 0 FPs", () => {
  withTempRepo(
    {
      "r4-bad.ts": `
export function openPluginDb(Database: any, p: string) {
  const db = new Database(p);
  db.pragma("journal_mode = WAL");
  return db;
}

export const aiRequestLog = pgTable(
  "ai_request_log",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id").references(() => server.id, { onDelete: "set null" }),
  },
  (table: any) => [index("created_idx").on(table.createdAt)],
);

export function findTraces(tx: any, limit: number) {
  return tx.all(
    "WITH heads AS (SELECT trace_id, min(started_us) started_us FROM telemetry_spans GROUP BY trace_id) SELECT * FROM heads ORDER BY started_us DESC LIMIT ?",
    limit,
  );
}

export function getBySlugOrId(db: any, v: string) {
  return db.first(
    "SELECT id, title FROM recipes WHERE deleted_at IS NULL AND (id = ? OR slug = ?) ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END ASC LIMIT 1",
    [v, v, v],
  );
}

export async function drainOffset(repo: any) {
  const out: any[] = [];
  let offset = 0;
  while (out.length < 500) {
    const page = await repo.list({ limit: 100, offset });
    if (page.length === 0) break;
    out.push(...page);
    offset += page.length;
  }
  return out;
}

export function searchRecipes(db: any, q: string) {
  return db.query("SELECT id FROM recipes WHERE LOWER(title) LIKE ?", [q]);
}

export async function writeStream(fs: any, tmp: string, body: AsyncIterable<Uint8Array>) {
  for await (const chunk of body) {
    await fs.appendFile(tmp, chunk);
  }
}

export function makeCache(pruneExcess: (k: string) => void) {
  for (let i = 0; i < window.localStorage.length; i++) void window.localStorage.key(i);
  return {
    read: (key: string) => {
      pruneExcess(key);
      return window.localStorage.getItem(key);
    },
  };
}

export async function hydrateKey(store: any, keys: any, key: string) {
  return (await keys(store)).filter((k: any) => Array.isArray(k) && k[0] === key);
}

export async function importRows(step: any, rows: any[]) {
  const exists = "SELECT 1 FROM items WHERE id = ?";
  for (const row of rows) {
    if ((await step.get(exists, row.id)) !== undefined) throw new Error("dup");
    await step.run("INSERT INTO items VALUES (?)", row.id);
  }
}
`,
      "r4-good.ts": `
export function openPluginDbGood(Database: any, p: string) {
  const db = new Database(p);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  return db;
}

export const aiRequestLogGood = pgTable(
  "ai_request_log",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id").references(() => server.id, { onDelete: "set null" }),
  },
  (table: any) => [index("server_idx").on(table.serverId)],
);

export function findTracesGood(tx: any, since: number, limit: number) {
  return tx.all(
    "WITH heads AS (SELECT trace_id, min(started_us) started_us FROM telemetry_spans WHERE started_us >= ? GROUP BY trace_id) SELECT * FROM heads ORDER BY started_us DESC LIMIT ?",
    since,
    limit,
  );
}

export async function writeStreamGood(fh: any, body: AsyncIterable<Uint8Array>) {
  for await (const chunk of body) {
    await fh.write(chunk);
  }
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("r4-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("r4-good."));
      for (const expected of [
        "sqlite-wal-missing-synchronous-normal",
        "drizzle-pg-unindexed-cascade-fk",
        "sql-unbounded-cte-groupby-before-limit",
        "sql-or-equality-disables-index-seek",
        "sql-offset-pagination-loop",
        "sql-non-sargable-lower-like",
        "fs-path-append-in-for-await-stream",
        "localstorage-keyscan-in-read",
        "idb-full-keys-scan-prefix-filter",
        "sqlite-select-one-before-insert-in-loop",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed r4-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Round 5 rules (235-244): startup, cold-boot, and bundle bottlenecks", () => {
  const hexBlob = "00010000".repeat(520);
  withTempRepo(
    {
      "r5-bad.ts": `
import { BOOK_PUBLISH_HELP } from "./bookPublish.js";
import * as esbuild from "esbuild";
import { spawnSync, execFile } from "node:child_process";

export const compiledTheme = TypeCompiler.Compile(ThemeJsonSchema);

export async function runBook() {
  const mod = await import("./bookPublish.js");
  return [BOOK_PUBLISH_HELP, mod];
}

export async function ensureTool(name: string) {
  const res = spawnSync("which", [name]);
  return res.status === 0;
}

export async function inspectExports(entry: string) {
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    metafile: true,
    write: false,
  });
  return Object.values(result.metafile.outputs)[0].exports;
}

export function loadExt(createJiti: any, url: string) {
  return createJiti(url, { moduleCache: false });
}

export function scheduleHighlight() {
  setImmediate(() => {
    void import("highlight.js/lib/index.js");
  });
}

export async function bootstrap(ReactDOM: any, rootEl: any, App: any) {
  const env = await fetch("/api/bootstrap");
  const plugins = await import("./plugins.js");
  ReactDOM.createRoot(rootEl).render(App(env, plugins));
}

export function inlineCss(html: string, bundle: Record<string, any>) {
  return html.replace(/<link\\s+rel="stylesheet"[^>]*href="([^"]+\\.css)"[^>]*>/g, (_t, href) => {
    const asset = bundle[href];
    return \`<style>\${asset.source}</style>\`;
  });
}

export function probeShell(shell: string) {
  return execFile(shell, ["-ilc", "env"]);
}
`,
      "r5-blob.ts": [
        "// Pad lines so average line length stays below minified-file threshold",
        ...Array.from({ length: 20 }, (_, i) => `export const pad_${i} = ${i};`),
        `export const FONT_HEX = "${hexBlob}";`,
      ].join("\n"),
      "r5-good.ts": `
import type { BookOptions } from "./bookPublish.js";
import { execFile } from "node:child_process";

let cachedTheme: any;
export function getCompiledTheme(TypeCompiler: any, ThemeJsonSchema: any) {
  return (cachedTheme ??= TypeCompiler.Compile(ThemeJsonSchema));
}

export async function runBookGood(_opts: BookOptions) {
  return await import("./bookPublish.js");
}

export function loadExtGood(createJiti: any, url: string) {
  return createJiti(url, { moduleCache: true });
}

export async function bootstrapGood(ReactDOM: any, rootEl: any, App: any) {
  const root = ReactDOM.createRoot(rootEl);
  root.render(App());
  const env = await fetch("/api/bootstrap");
  const plugins = await import("./plugins.js");
  return [root, env, plugins];
}

export function inlineCriticalCssGood(html: string, bundle: Record<string, any>) {
  return html.replace(/<link\\s+rel="stylesheet"[^>]*href="([^"]+\\.css)"[^>]*>/g, (tag, href) => {
    const asset = bundle[href];
    if (asset && asset.source.length <= 16384) {
      return \`<style>\${asset.source}</style>\`;
    }
    return tag;
  });
}

export const SHA512_HEX = "a".repeat(128);

export function probeDirectGood(bin: string) {
  return execFile(bin, ["--version"]);
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings
          .filter((f) => f.file.includes("r5-bad.") || f.file.includes("r5-blob."))
          .map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("r5-good."));
      for (const expected of [
        "top-level-schema-jit-compile",
        "dual-static-and-dynamic-import",
        "sync-subprocess-in-async-prelude",
        "runtime-esbuild-for-exports-introspection",
        "uncached-jiti-in-loader",
        "unconditional-post-boot-full-pack-import",
        "pre-mount-async-waterfall",
        "unbounded-inline-stylesheet-in-html-transform",
        "hex-encoded-binary-blob-in-js",
        "blocking-login-shell-probe",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed r5-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Round 6 rules (245-254): streaming, real-time, WebSocket, PTY, and media storms", () => {
  withTempRepo(
    {
      "r6-bad.tsx": `
export function forwardChunk(entry: any, chunk: Uint8Array) {
  entry.writeChain = entry.writeChain.then(() => entry.writer.write(chunk)).catch(() => {});
}

export function broadcast(sockets: Set<any>, payload: string) {
  for (const socket of sockets) {
    socket.send(payload);
  }
}

export function relayFrame(data: Buffer) {
  return Buffer.from(data.toString());
}

export function pipeChild(stdout: any, fileStream: any) {
  stdout.on("data", (chunk: Buffer) => {
    fileStream.write(chunk);
  });
}

export function extractSeqs(buffer: string) {
  const out: string[] = [];
  let pos = 0;
  while (pos < buffer.length) {
    const remaining = buffer.slice(pos);
    out.push(remaining[0]);
    pos++;
  }
  return out;
}

export function renderBlocks(state: any) {
  const blocks = new Map();
  blocks.set("a", 1);
  state.blocks = new WeakRef(blocks);
}

export async function handleUpload(req: any) {
  const fd = await req.formData();
  const file = fd.get("file");
  const ab = await file.arrayBuffer();
  return ab.byteLength;
}

export function buildPdfResponse(emitPdfBytes: () => Uint8Array) {
  const bytes = emitPdfBytes();
  return new Response(new Uint8Array(bytes));
}

export function DragOverlay({ elRef }: any) {
  return (
    <div
      onPointerMove={(e: any) => {
        const rect = elRef.current.getBoundingClientRect();
        void (e.clientX - rect.left);
      }}
    />
  );
}

export function useTrackSession(useEffect: any, mediaSession: any, duration: number, position: number) {
  useEffect(() => {
    mediaSession.setPositionState({ duration, position });
  }, [duration, position]);
}
`,
      "r6-good.tsx": `
export function forwardChunkGood(entry: any, chunk: Uint8Array) {
  if (entry.writer.desiredSize !== null && entry.writer.desiredSize <= 0) return;
  entry.writeChain = entry.writeChain.then(() => entry.writer.write(chunk)).catch(() => {});
}

export function broadcastGood(sockets: Set<any>, payload: string) {
  for (const socket of sockets) {
    if (socket.bufferedAmount > 1024 * 1024) continue;
    try {
      socket.send(payload);
    } catch {}
  }
}

export function relayFrameGood(data: Buffer) {
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

export function pipeChildGood(stdout: any, fileStream: any) {
  stdout.on("data", (chunk: Buffer) => {
    if (!fileStream.write(chunk)) {
      stdout.pause();
      fileStream.once("drain", () => stdout.resume());
    }
  });
}

export function extractSeqsGood(buffer: string) {
  const out: string[] = [];
  let pos = 0;
  while (pos < buffer.length) {
    const nl = buffer.indexOf("\\n", pos);
    if (nl < 0) break;
    out.push(buffer.slice(pos, nl));
    pos = nl + 1;
  }
  return out;
}

export function renderBlocksGood(state: any) {
  const blocks = new Map();
  blocks.set("a", 1);
  state.strongBlocks = blocks;
  state.blocks = new WeakRef(blocks);
}

export async function handleUploadGood(req: any) {
  const fd = await req.formData();
  const file = fd.get("file");
  if (file.size > 10 * 1024 * 1024) throw new Error("too big");
  return await file.arrayBuffer();
}

export function buildPdfResponseGood(emitPdfBytes: () => Uint8Array) {
  const bytes = emitPdfBytes();
  return new Response(bytes);
}

export function DragOverlayGood({ rectRef }: any) {
  return (
    <div
      onPointerMove={(e: any) => {
        const rect = rectRef.current;
        if (rect) void (e.clientX - rect.left);
      }}
    />
  );
}

export function useTrackSessionGood(useEffect: any, mediaSession: any, duration: number, playbackRate: number) {
  useEffect(() => {
    mediaSession.setPositionState({ duration, playbackRate });
  }, [duration, playbackRate]);
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("r6-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("r6-good."));
      for (const expected of [
        "unbounded-push-stream-no-backpressure",
        "ws-fanout-unguarded-send",
        "ws-relay-redundant-buffer-transcode",
        "ignored-writestream-backpressure-on-data",
        "framing-scanner-quadratic-prefix-slice",
        "unanchored-weakref-local-cache",
        "multipart-upload-full-arraybuffer-copy",
        "response-redundant-uint8array-clone",
        "unthrottled-pointermove-layout-reflow",
        "timeupdate-mediasession-position-churn",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed r6-good.tsx, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Round 7 rules (255-264): rendering, layout thrashing, and React reconciliation", () => {
  withTempRepo(
    {
      "r7-bad.tsx": `
export function repositionAll(annotations: any[]) {
  for (const a of annotations) {
    const rect = a.element.getBoundingClientRect();
    a.pin.style.left = rect.left + "px";
    a.pin.style.top = rect.top + "px";
  }
}

export function readColors(names: string[]) {
  const probe = document.createElement("span");
  document.body.appendChild(probe);
  const resolved = getComputedStyle(probe);
  return names.map((name) => {
    probe.style.color = name;
    return [name, resolved.color];
  });
}

export function mountObserver(observeSharedResize: any, el: HTMLElement, spacer: HTMLElement) {
  const measure = () => {
    spacer.style.height = el.offsetHeight + "px";
  };
  return observeSharedResize([el], { read: () => undefined, write: measure });
}

export function resolveActiveSectionOnScroll(targets: any[]) {
  let active = null;
  for (const t of targets) {
    if (t.el.getBoundingClientRect().top <= 80) active = t.id;
  }
  return active;
}

export function measureCell(el: HTMLElement) {
  const probe = document.createElement("span");
  el.append(probe);
  const box = probe.getBoundingClientRect();
  probe.remove();
  return box.width;
}

export function useFoldTitle(useLayoutEffect: any, layRef: any) {
  useLayoutEffect(() => layRef.current());
}

export function watchDom(onChange: () => void) {
  const mo = new MutationObserver(onChange);
  mo.observe(document.body, { childList: true, subtree: true });
  return mo;
}

export function useMigrationMap(useEffect: any, MapLibreMap: any, host: HTMLElement, defaultBounds: any) {
  useEffect(() => {
    const map = new MapLibreMap({ container: host, bounds: defaultBounds });
    return () => map.remove();
  }, [host, defaultBounds]);
}

export function Sidebar({ SidebarHeaderActionsProvider, onNew, pending, children }: any) {
  return (
    <SidebarHeaderActionsProvider value={{ onNew, pending }}>
      <div className="[:not(:has([data-info-section]))>&]:border-b">{children}</div>
    </SidebarHeaderActionsProvider>
  );
}
`,
      "r7-good.tsx": `
export function repositionAllGood(annotations: any[]) {
  const rects = annotations.map((a) => a.element.getBoundingClientRect());
  for (let i = 0; i < annotations.length; i++) {
    annotations[i].pin.style.transform = \`translate3d(\${rects[i].left}px, \${rects[i].top}px, 0)\`;
  }
}

export function mountObserverGood(observeSharedResize: any, el: HTMLElement, spacer: HTMLElement) {
  return observeSharedResize([el], {
    read: () => el.offsetHeight,
    write: (h: number) => {
      spacer.style.height = h + "px";
    },
  });
}

export function useRefMirrorGood(useLayoutEffect: any, ref: any, val: any) {
  useLayoutEffect(() => {
    ref.current = val;
  });
}

export function watchLocalContainerGood(container: HTMLElement, onChange: () => void) {
  const mo = new MutationObserver(onChange);
  mo.observe(container, { childList: true, subtree: true });
  return mo;
}

export function useMigrationMapGood(useEffect: any, MapLibreMap: any, host: HTMLElement, boundsRef: any) {
  useEffect(() => {
    const map = new MapLibreMap({ container: host, bounds: boundsRef.current });
    return () => map.remove();
  }, [host]);
}

export function SidebarGood({ SidebarHeaderActionsProvider, value, children }: any) {
  return (
    <SidebarHeaderActionsProvider value={value}>
      <div className="info-card">{children}</div>
    </SidebarHeaderActionsProvider>
  );
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("r7-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("r7-good."));
      for (const expected of [
        "raf-interleaved-layout-thrash",
        "loop-style-write-getcomputedstyle-thrash",
        "phased-observer-read-in-write",
        "scroll-spy-rect-loop-on-scroll",
        "resize-observer-dom-probe-thrash",
        "layout-effect-no-deps-dom-read-write",
        "global-body-subtree-mutation-observer",
        "imperative-webgl-map-effect-volatile-dep",
        "unmemoized-context-provider-object-literal",
        "unanchored-universal-css-has",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed r7-good.tsx, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Round 8 rules (265-274): serialization, schema validation, parsing, and IPC overhead", () => {
  withTempRepo(
    {
      "r8-bad.ts": `
export function cloneTool(tool: any) {
  return JSON.parse(JSON.stringify(tool));
}

export function canonicalKeys(record: Record<string, unknown>) {
  return Object.keys(record).toSorted((a, b) => a.localeCompare(b));
}

export function decodeFileBytes(bytes: Buffer) {
  const view = Uint8Array.from(bytes);
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
}

export async function parseRpcOutput(res: Response, jsonValueSchema: any) {
  const raw = await res.json();
  return jsonValueSchema.safeParse(raw);
}

export async function emitContext(messages: any[], snapshotEventHandlers: any) {
  const cloned = structuredClone(messages);
  for (const h of snapshotEventHandlers("context")) {
    await h(cloned);
  }
  return cloned;
}

export function hashThreadPrefix(messages: any[]) {
  return JSON.stringify(messages, (k, v) => (k === "cache_control" ? undefined : v));
}

export function assertDense(arr: unknown[]) {
  for (let i = 0; i < arr.length; i++) {
    const d = Object.getOwnPropertyDescriptor(arr, String(i));
    if (!d) throw new Error("sparse");
  }
}

export function trimDigest(items: string[], maxBytes: number, renderEmailHtml: any) {
  let html = renderEmailHtml(items);
  let htmlBytes = html.length;
  while (htmlBytes >= maxBytes) {
    items.pop();
    html = renderEmailHtml(items);
    htmlBytes = html.length;
  }
  return html;
}

export function computeEditDiff(Diff: any, path: string, oldText: string, newText: string) {
  const parts = Diff.diffLines(oldText, newText);
  const patch = Diff.createTwoFilesPatch(path, path, oldText, newText);
  return { parts, patch };
}

export function parseBlocks(DOMParser: any, schema: any, blocks: HTMLElement[]) {
  return blocks.map((el) => DOMParser.fromSchema(schema).parse(el));
}
`,
      "r8-good.ts": `
export function cloneToolGood(tool: any) {
  return structuredClone(tool);
}

export function canonicalKeysGood(record: Record<string, unknown>) {
  return Object.keys(record).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function decodeFileBytesGood(bytes: Buffer) {
  return Uint8Array.from(bytes).buffer;
}

export async function parseRpcOutputGood(res: Response, userSchema: any) {
  const raw = await res.json();
  return userSchema.safeParse(raw);
}

export async function emitContextGood(messages: any[], snapshotEventHandlers: any) {
  const handlers = snapshotEventHandlers("context");
  if (handlers.length === 0) return messages;
  const cloned = structuredClone(messages);
  for (const h of handlers) {
    await h(cloned);
  }
  return cloned;
}

export function assertDenseGood(arr: unknown[]) {
  for (let i = 0; i < arr.length; i++) {
    if (!Object.hasOwn(arr, i)) throw new Error("sparse");
  }
}

export function computeEditDiffGood(Diff: any, path: string, oldText: string, newText: string) {
  return Diff.structuredPatch(path, path, oldText, newText);
}

export function parseBlocksGood(DOMParser: any, schema: any, blocks: HTMLElement[]) {
  const parser = DOMParser.fromSchema(schema);
  return blocks.map((el) => parser.parse(el));
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("r8-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("r8-good."));
      for (const expected of [
        "json-parse-stringify-deep-clone",
        "locale-compare-on-object-keys",
        "redundant-uint8array-from-buffer-slice",
        "redundant-json-value-schema-after-json-parse",
        "structured-clone-before-empty-listener-check",
        "json-stringify-replacer-for-hash",
        "descriptor-allocation-in-array-index-loop",
        "full-reserialize-in-trim-while-loop",
        "duplicate-diff-pass-same-operands",
        "parser-from-schema-in-loop",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed r8-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Round 9 rules (275-284): cross-module architectural and multi-hop systemic bottlenecks", () => {
  withTempRepo(
    {
      "r9-bad.ts": `
export const wsHandlers = {
  handleConnected: (event: { reconnected: boolean }, queryClient: any, applySystemChanges: any) => {
    applySystemChanges(["plugins-changed"]);
    if (event.reconnected) {
      queryClient.invalidateQueries();
      return;
    }
    queryClient.invalidateQueries();
  },
};

export function acquireEnvironment(env: Record<string, string>) {
  for (const [k, v] of Object.entries(env)) {
    process.env[k] = v;
  }
}

export function listPaths(cachedListings: Map<string, any>, key: string, startedAt: number, paths: string[]) {
  const completedAt = Date.now();
  if (completedAt - startedAt >= 500) {
    cachedListings.set(key, paths);
  } else {
    cachedListings.delete(key);
  }
}

export async function handleWorkerApi(env: any, openGateDb: any) {
  const { db } = openGateDb(env);
  return db.query("SELECT 1");
}

export async function sweepCandidates(ctx: any, candidates: any[], readThreads: any) {
  for (const candidate of candidates) {
    const threads = await readThreads(ctx);
    const fresh = threads.find((t: any) => t.id === candidate.id);
    if (fresh) await ctx.archive(fresh.id);
  }
}

export const worker = {
  async fetch(request: Request, env: any) {
    const server = createKinloomServer({ env });
    return server.handle(request);
  },
};

export const statsPlugin = {
  async onResponse(event: any) {
    await event.store.incrementVisit({ path: event.path });
  },
};

export async function runSandboxScript(Worker: any, url: string) {
  const worker = new Worker(url);
  try {
    return await worker.run();
  } finally {
    await worker.terminate();
  }
}

export function findMatchingSessions(db: any, match: string) {
  return db.prepare("SELECT DISTINCT session FROM messages WHERE body MATCH ?").all(match);
}

export class FileIndex {
  #current: { folder: string; close: () => void } | undefined;
  close() {
    this.#current?.close();
    this.#current = undefined;
  }
  search(folder: string, start: (f: string) => any) {
    let walk = this.#current;
    if (walk === undefined || walk.folder !== folder) {
      this.close();
      walk = start(folder);
      this.#current = walk;
    }
    return walk;
  }
}
`,
      "r9-good.ts": `
export const wsHandlersGood = {
  handleConnected: (event: { reconnected: boolean }, queryClient: any) => {
    if (event.reconnected) {
      queryClient.invalidateQueries();
    }
  },
};

export function initEnvironmentGood(env: Record<string, string>) {
  for (const [k, v] of Object.entries(env)) {
    process.env[k] = v;
  }
}

export async function handleWorkerApiGood(env: any, openGateDb: any) {
  const { db, close } = openGateDb(env);
  try {
    return await db.query("SELECT 1");
  } finally {
    await close();
  }
}

let cachedServer: any;
export const workerGood = {
  async fetch(request: Request, env: any) {
    cachedServer ??= createKinloomServer({ env });
    return cachedServer.handle(request);
  },
};

export const statsPluginGood = {
  async onResponse(event: any) {
    event.waitUntil(event.store.incrementVisit({ path: event.path }));
  },
};

export function findMatchingSessionsGood(db: any, match: string) {
  return db.prepare("SELECT DISTINCT session FROM messages WHERE body MATCH ? LIMIT 50").all(match);
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("r9-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("r9-good."));
      for (const expected of [
        "ws-initial-connect-full-cache-invalidation",
        "per-request-env-mutation-in-worker",
        "duration-gated-cache-refusal",
        "unclosed-db-client-destructure",
        "full-collection-rescan-in-candidate-loop",
        "ephemeral-server-in-worker-fetch",
        "blocking-db-write-in-onresponse-hook",
        "cold-worker-spawn-terminate-per-call",
        "unbounded-select-distinct-prepare-all",
        "single-slot-cache-evict-on-key-mismatch",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed r9-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Round 10 rules (285-294): V8 deopts, megamorphic hot loops, GC storms, and algorithmic cliffs", () => {
  withTempRepo(
    {
      "r10-bad.ts": `
export function removeKey(node: Record<string, unknown>, key: string) {
  const copy = { ...node };
  delete copy[key];
  return copy;
}

export function growArray(target: unknown[], delta: number) {
  const oldLength = target.length;
  target.length = oldLength + delta;
  return target;
}

export function definePlain(copy: Record<string, unknown>, entries: Array<[string, unknown]>) {
  for (const [key, value] of entries) {
    Object.defineProperty(copy, key, {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    });
  }
}

export function scrubWithClone(rawPattern: RegExp, text: string) {
  const ci = new RegExp(rawPattern.source, "giu");
  return text.replace(ci, "[redacted]");
}

export function wrapLine(graphemeSegmenter: Intl.Segmenter, line: string) {
  const segments = [...graphemeSegmenter.segment(line)];
  return segments.length;
}

export function evalWhere(node: any) {
  if ("and" in node) return 1;
  if ("or" in node) return 2;
  if ("not" in node) return 3;
  if ("isNull" in node) return 4;
  const [op] = Object.entries(node)[0];
  return op;
}

export function aggregatePlaces(numPeople: number, events: Array<{ pIdx: number; place: string }>) {
  const firstPlace = new Array<string | undefined>(numPeople);
  for (const ev of events) {
    if (!firstPlace[ev.pIdx]) firstPlace[ev.pIdx] = ev.place;
  }
  return firstPlace;
}

export function lcsDiff(a: unknown[], b: unknown[], equalJson: (x: unknown, y: unknown) => boolean) {
  let hits = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      if (equalJson(a[i], b[j])) hits++;
    }
  }
  return hits;
}

export function grepLines(options: { grep: string }, lines: string[]) {
  const matcher = new RegExp(options.grep, "u");
  const matches: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (matcher.test(lines[i])) matches.push(lines[i]);
  }
  return matches;
}

export function mergeInserts(rows: string[], inserts: Array<{ at: number; val: string }>) {
  for (const ins of inserts) {
    rows.splice(ins.at, 0, ins.val);
  }
  return rows;
}
`,
      "r10-good.ts": `
export function removeKeyGood(node: Record<string, unknown>, omitKey: string) {
  const copy: Record<string, unknown> = {};
  for (const k of Object.keys(node)) {
    if (k !== omitKey) copy[k] = node[k];
  }
  return copy;
}

export function shrinkArrayGood(target: unknown[], n: number) {
  target.length = target.length - n;
  return target;
}

export function defineSafeGood(copy: Record<string, unknown>, key: string, value: unknown) {
  if (key === "__proto__") {
    Object.defineProperty(copy, key, { configurable: true, enumerable: true, value, writable: true });
    return;
  }
  copy[key] = value;
}

const derivedCache = new WeakMap<RegExp, RegExp>();
export function scrubWithMemoGood(rawPattern: RegExp, text: string) {
  let ci = derivedCache.get(rawPattern);
  if (!ci) {
    ci = new RegExp(rawPattern.source, "giu");
    derivedCache.set(rawPattern, ci);
  }
  return text.replace(ci, "[redacted]");
}

export function wrapLineGood(graphemeSegmenter: Intl.Segmenter, line: string) {
  let ascii = true;
  for (let i = 0; i < line.length; i++) {
    if (line.charCodeAt(i) >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii) return line.length;
  return [...graphemeSegmenter.segment(line)].length;
}

export function aggregatePlacesGood(numPeople: number, events: Array<{ pIdx: number; place: string }>) {
  const firstPlace = new Array<string | undefined>(numPeople).fill(undefined);
  for (const ev of events) {
    if (!firstPlace[ev.pIdx]) firstPlace[ev.pIdx] = ev.place;
  }
  return firstPlace;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("r10-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("r10-good."));
      for (const expected of [
        "v8-delete-on-cloned-object-dict-mode",
        "v8-array-length-grow-holey-elements",
        "v8-define-property-plain-data-in-loop",
        "v8-regexp-clone-from-source-breaks-cache",
        "v8-unconditional-intl-segmenter-spread",
        "v8-megamorphic-in-chain-entries-fallback",
        "v8-holey-new-array-sparse-read",
        "algo-deep-equal-inside-nested-dp-loop",
        "untrusted-dynamic-regexp-in-line-loop",
        "algo-insertion-splice-in-loop",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed r10-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Unscoped Wave 1 rules (295-304): full-codebase high-impact cliffs", () => {
  withTempRepo(
    {
      "w1-bad.ts": `
export async function streamVertex(GoogleGenAI: any, project: string) {
  const client = new GoogleGenAI({ vertexai: true, project });
  return client.generate();
}

export class UndoStack {
  stack: unknown[] = [];
  push(state: unknown) {
    this.stack.push(structuredClone(state));
  }
}

export function cleanPaste(text: string) {
  return text.split("").filter((c) => c === "\\n" || c.charCodeAt(0) >= 32).join("");
}

export function attachStdio(stdout: any, maxBytes: number) {
  let pending = "";
  stdout.on("data", (chunk: string) => {
    const text = pending + chunk;
    if (Buffer.byteLength(text) > maxBytes) pending = "";
    else pending = text;
  });
}

export function watchTimeline(content: HTMLElement) {
  const mo = new MutationObserver(() => {
    void content.getBoundingClientRect().height;
  });
  mo.observe(content, { subtree: true, childList: true });
  return mo;
}

export function renderSvgImg(svg: string) {
  return \`data:image/svg+xml;charset=utf-8,\${encodeURIComponent(svg)}\`;
}

export function checkReadingsCache(cached: any) {
  const hasValidator = cached.etag !== null;
  if (!hasValidator && cached.expiresAtMs !== null && Date.now() < cached.expiresAtMs) {
    return cached.data;
  }
  return null;
}

export async function insertDeliveries(db: any, runStmt: any, recipients: string[]) {
  const statements = [runStmt, ...recipients.map((email) => ({ sql: "INSERT INTO d VALUES (?)", params: [email] }))];
  await db.batch(statements);
}

export function loadLegacyRevisions(db: any) {
  return db.prepare("SELECT before_json, after_json FROM revisions WHERE entity_type = 'media'").all();
}

export function supportsStrict(tool: any, makeStrictJsonSchema: any) {
  try {
    makeStrictJsonSchema(tool.parameters);
    return true;
  } catch {
    return false;
  }
}
`,
      "w1-good.ts": `
const clientCache = new Map<string, any>();
export async function streamVertexGood(GoogleGenAI: any, project: string) {
  let client = clientCache.get(project);
  if (!client) {
    if (clientCache.size >= 16) clientCache.clear();
    client = new GoogleGenAI({ vertexai: true, project });
    clientCache.set(project, client);
  }
  return client.generate();
}

export function cleanPasteGood(text: string) {
  return text.replace(/[\\x00-\\x09\\x0b-\\x1f]/g, "");
}

export function renderSvgImgGood(svg: string) {
  return URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
}

export async function insertDeliveriesGood(db: any, recipients: string[]) {
  for (let i = 0; i < recipients.length; i += 50) {
    const chunk = recipients.slice(i, i + 50);
    await db.batch(chunk.map((email) => ({ sql: "INSERT INTO d VALUES (?)", params: [email] })));
  }
}

export function loadLegacyRevisionsGood(db: any, cursor: number) {
  return db.prepare("SELECT before_json, after_json FROM revisions WHERE revision_id > ? LIMIT 100").all(cursor);
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("w1-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("w1-good."));
      for (const expected of [
        "per-request-cloud-sdk-client-instantiation",
        "undo-stack-structured-clone-on-push",
        "split-empty-filter-join-char-strip",
        "stream-data-quadratic-buffer-bytelength",
        "mutation-observer-subtree-sync-layout-read",
        "svg-data-uri-encodeuricomponent-on-image",
        "inverted-etag-disables-ttl-cache",
        "unchunked-d1-batch-from-array-map",
        "unbounded-history-table-json-blob-scan",
        "compute-and-discard-strict-schema-clone",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed w1-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Unscoped Wave 2 rules (305-314): escalating systemic cliffs", () => {
  withTempRepo(
    {
      "w2-bad.ts": `
export function searchNotes(db: any, q: string) {
  return db.prepare("SELECT id, snippet(notes_fts, 1, '<b>', '</b>', '...', 24) FROM notes_fts WHERE notes_fts MATCH ? ORDER BY bm25(notes_fts) LIMIT 20").all(q);
}

export function getPngDimensions(base64Data: string) {
  const buf = Buffer.from(base64Data, "base64");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

export async function pullTar(reader: any) {
  let buf = Buffer.alloc(0);
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    buf = Buffer.concat([buf, next.value]);
  }
  return buf;
}

export function pruneSeenProofs(seenProofs: Map<string, number>, now: number) {
  for (const [k, expiresAt] of seenProofs) {
    if (expiresAt <= now) {
      seenProofs.delete(k);
    }
  }
}

export async function warmUpFrames(contents: any, deadline: number) {
  while (Date.now() < deadline) {
    await contents.capturePage();
    await new Promise((r) => setTimeout(r, 16));
  }
}

export function scheduleDrain(queue: string[], handle: (s: string) => void) {
  setImmediate(() => {
    const line = queue.shift();
    if (line) handle(line);
  });
}

export function computeWordDiff(Diff: any, a: string, b: string) {
  return Diff.diffWords(a, b);
}

export async function loadPlugins(entries: any[], options: any) {
  const results = [];
  for (const entry of entries) {
    results.push(await options.fetchScript(entry));
  }
  return results;
}

export function sequenceChapters(groups: any[][], collectGraphReach: any) {
  for (const g of groups) {
    for (const node of g) {
      collectGraphReach(node);
    }
  }
}

export class IdbStore {
  db: any;
  async mintId() {
    const tx = this.db.transaction("meta", "readwrite");
    return tx.objectStore("meta").get("seq");
  }
}
`,
      "w2-good.ts": `
export function searchNotesGood(db: any, q: string) {
  return db.prepare("WITH hits AS (SELECT rowid FROM notes_fts WHERE notes_fts MATCH ? ORDER BY bm25(notes_fts) LIMIT 20) SELECT n.id, snippet(notes_fts, 1, '<b>', '</b>', '...', 24) FROM hits JOIN notes_fts n ON n.rowid = hits.rowid").all(q);
}

export function getPngDimensionsGood(base64Data: string) {
  const buf = Buffer.from(base64Data.slice(0, 64), "base64");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

export async function pullTarGood(reader: any) {
  const chunks: Uint8Array[] = [];
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(next.value);
  }
  return Buffer.concat(chunks);
}

export function pruneSeenProofsGood(seenProofs: Map<string, number>, now: number) {
  for (const [k, expiresAt] of seenProofs) {
    if (expiresAt <= now) {
      seenProofs.delete(k);
    } else {
      break;
    }
  }
}

export function computeWordDiffGood(Diff: any, a: string, b: string) {
  if (a.length + b.length > 2000) return [];
  return Diff.diffWords(a, b);
}

export async function loadPluginsGood(entries: any[], options: any) {
  return Promise.all(entries.map((entry) => options.fetchScript(entry)));
}

export class IdbStoreGood {
  nextSeq = 0;
  mintId() {
    return ++this.nextSeq;
  }
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("w2-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("w2-good."));
      for (const expected of [
        "sqlite-fts5-snippet-before-limit",
        "base64-full-decode-for-small-header",
        "stream-buffer-concat-in-pull-loop",
        "ttl-map-full-sweep-missing-break",
        "discarded-capture-page-in-tight-poll",
        "setimmediate-shift-one-per-tick",
        "unbounded-diff-words-no-length-cap",
        "serial-await-script-fetch-loop",
        "nested-unconstrained-graph-reach-bfs",
        "idb-readwrite-tx-per-mint-id",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed w2-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Unscoped Wave 3 rules (315-324): systemic OOM, backpressure, and hot-path cliffs", () => {
  withTempRepo(
    {
      "w3-bad.ts": `
export async function emitContext(messages: any[], snapshotEventHandlers: any) {
  let current = structuredClone(messages);
  for (const { handlers } of snapshotEventHandlers("context")) {
    for (const h of handlers) current = await h(current);
  }
  return current;
}

export function onBodyChunk(entry: any, copy: Uint8Array) {
  entry.writeChain = entry.writeChain.then(() => entry.writer!.write(copy));
}

export async function readFrame(zstdDecompress: any, compressed: Buffer, entry: { rawBytes: number }) {
  return zstdDecompress(compressed, { maxOutputLength: Math.max(1, entry.rawBytes) });
}

export function handleWorkerReq(openConnectDb: any, openGateDb: any, env: any) {
  const db1 = openConnectDb(env).db;
  const { db } = openGateDb(env);
  return [db1, db];
}

export async function handleTelemetry(request: Request, MAX_BODY_BYTES: number) {
  const body = await request.text();
  if (body.length > MAX_BODY_BYTES) return new Response("too large", { status: 413 });
  return new Response(body);
}

export function broadcast(sockets: Iterable<any>, payload: string) {
  for (const socket of sockets) {
    socket.send(payload);
  }
}

export function pauseHidden(frames: any[]) {
  for (const frame of frames) {
    frame.executeJavaScript(\`document.querySelectorAll("*").forEach(() => {})\`);
  }
}

export function returnPdf(pdfResult: { bytes: Uint8Array }) {
  return new Response(new Uint8Array(pdfResult.bytes), { status: 200 });
}

export class MarkdownView {
  text = "";
  clearRenderCache() {}
  setText(text: string) {
    this.text = text;
    this.clearRenderCache();
  }
}

export function hashThread(messages: any[]) {
  return JSON.stringify(messages, (key, value) => (key === "cache_control" ? undefined : value));
}
`,
      "w3-good.ts": `
export async function emitContextGood(messages: any[], snapshotEventHandlers: any) {
  const entries = snapshotEventHandlers("context");
  if (entries.length === 0) return messages;
  let current = structuredClone(messages);
  for (const { handlers } of entries) {
    for (const h of handlers) current = await h(current);
  }
  return current;
}

const MAX_FRAME_RAW_BYTES = 16 * 1024 * 1024;
export async function readFrameGood(zstdDecompress: any, compressed: Buffer, entry: { rawBytes: number }) {
  return zstdDecompress(compressed, { maxOutputLength: Math.min(entry.rawBytes, MAX_FRAME_RAW_BYTES) });
}

export async function handleWorkerReqGood(openConnectDb: any, env: any) {
  const { db, close } = openConnectDb(env);
  try {
    return db;
  } finally {
    await close();
  }
}

export function broadcastGood(sockets: Iterable<any>, payload: string) {
  for (const socket of sockets) {
    if (socket.bufferedAmount > 2 * 1024 * 1024) continue;
    socket.send(payload);
  }
}

export function returnPdfGood(pdfResult: { bytes: Uint8Array }) {
  return new Response(pdfResult.bytes, { status: 200 });
}

export class MarkdownViewGood {
  text = "";
  clearRenderCache() {}
  setText(text: string) {
    if (text === this.text) return;
    this.text = text;
    this.clearRenderCache();
  }
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("w3-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("w3-good."));
      for (const expected of [
        "unconditional-clone-before-handler-loop",
        "unbounded-ws-to-stream-enqueue",
        "unbounded-zstd-decompress-length",
        "discarded-db-close-handle",
        "unbounded-request-text-before-length-check",
        "ws-broadcast-without-backpressure",
        "execute-js-star-selector-in-loop",
        "redundant-uint8array-copy-in-response",
        "unconditional-cache-clear-in-setter",
        "json-stringify-replacer-on-messages",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed w3-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Unscoped Wave 4 rules (325-334): WAL fsync, OOM reads, backpressure, and quadratic cliffs", () => {
  withTempRepo(
    {
      "w4-bad.ts": `
export function openPluginDb(Database: any, p: string) {
  const db = new Database(p);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  return db;
}

export async function readSlice(readFile: any, p: string, offset: number) {
  const whole = await readFile(p, "utf8");
  return whole.slice(offset, offset + 200000);
}

export function bodyOf(incoming: any) {
  return new ReadableStream({
    start(controller) {
      incoming.on("data", (chunk: Buffer) => {
        controller.enqueue(new Uint8Array(chunk));
      });
    },
  });
}

export async function computePatchIds(run: any) {
  const patch = await run(["log", "-p"]);
  return await run(["patch-id", "--stable"], { input: patch.stdout });
}

export async function listChildDirs(fs: any, dir: string) {
  const names = await fs.readdir(dir);
  const dirs = [];
  for (const n of names) {
    if ((await fs.stat(n)).isDirectory()) dirs.push(n);
  }
  return dirs;
}

export function declarationsEqual(left: any, right: any, toToolDeclaration: any) {
  return JSON.stringify(toToolDeclaration(left)) === JSON.stringify(toToolDeclaration(right));
}

export function pruneUndo(done: any[], bytesOf: any) {
  while (done.length > 1 && bytesOf(done) > 512000) {
    done.shift();
  }
  return done;
}

export function extractEsc(remaining: string, isComplete: (s: string) => string) {
  let seqEnd = 1;
  while (seqEnd <= remaining.length) {
    const candidate = remaining.slice(0, seqEnd);
    if (isComplete(candidate) === "complete") return candidate;
    seqEnd++;
  }
  return "";
}

export function previewText(Text: any, text: string, width: number, maxLines: number) {
  const tempText = new Text(text, 0, 0);
  const allVisualLines = tempText.render(width);
  return allVisualLines.slice(-maxLines);
}

export function inspectPdf(decoder: TextDecoder, bytes: Uint8Array) {
  const raw = decoder.decode(bytes);
  const ok = raw.startsWith("%PDF-");
  const pages = raw.match(/\\/Type\\s*\\/Page\\b/g);
  return { ok, pages: pages?.length ?? 0 };
}
`,
      "w4-good.ts": `
export function openPluginDbGood(Database: any, p: string) {
  const db = new Database(p);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  return db;
}

export async function readSliceGood(stat: any, readFile: any, p: string, offset: number) {
  const info = await stat(p);
  if (info.size > 1024 * 1024) throw new Error("too large");
  const whole = await readFile(p, "utf8");
  return whole.slice(offset, offset + 200000);
}

export function bodyOfGood(incoming: any) {
  return new ReadableStream({
    start(controller) {
      incoming.on("data", (chunk: Buffer) => {
        controller.enqueue(new Uint8Array(chunk));
        if ((controller.desiredSize ?? 0) <= 0) incoming.pause();
      });
    },
    pull() {
      incoming.resume();
    },
  });
}

export async function listChildDirsGood(fs: any, dir: string) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return entries.filter((e: any) => e.isDirectory()).map((e: any) => e.name);
}

export function inspectPdfGood(decoder: TextDecoder, bytes: Uint8Array) {
  const head = decoder.decode(bytes.subarray(0, 16));
  return head.startsWith("%PDF-");
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("w4-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("w4-good."));
      for (const expected of [
        "sqlite-wal-missing-synchronous-normal",
        "unbounded-readfile-before-slice",
        "readable-stream-on-data-without-backpressure",
        "buffered-subprocess-stdout-to-stdin",
        "readdir-without-filetypes-then-stat",
        "double-serialize-equality-wrapper",
        "json-stringify-in-shift-eviction-loop",
        "progressive-prefix-slice-in-while-loop",
        "full-wrap-render-then-small-slice",
        "full-binary-decode-for-pdf-regex",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed w4-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Unscoped Wave 5 rules (335-344): base64, surrogates, DOM observers, R2 HEAD, and hot loops", () => {
  withTempRepo(
    {
      "w5-bad.ts": `
export function decodeImg(b64: string) {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function sanitizeSurrogates(text: string) {
  return text.replace(/[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]/g, "");
}

export function watchPluginScopes() {
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      for (const node of r.addedNodes) {
        if (node instanceof Element) node.querySelectorAll("[data-plugin]");
      }
    }
  });
  observer.observe(document, { subtree: true, childList: true });
}

export async function serveObject(args: any, key: string) {
  const object = await args.bucket.get(key);
  if (!object) return new Response("not found", { status: 404 });
  if (args.request.method === "HEAD") {
    return new Response(null, { status: 200 });
  }
  return new Response(object.body, { status: 200 });
}

export function readHeaderLine(fs: any, sessionFile: string) {
  const contents = fs.readFileSync(sessionFile, "utf8");
  const newline = contents.indexOf("\\n");
  return JSON.parse(newline < 0 ? contents : contents.slice(0, newline));
}

export function resolveColor(probe: HTMLElement, raw: string) {
  probe.style.color = raw;
  return getComputedStyle(probe).color;
}

export function formatToolCall(name: string, args: unknown) {
  const argsStr = JSON.stringify(args).slice(0, 40);
  return \`[\${name}: \${argsStr}\${JSON.stringify(args).length > 40 ? "..." : ""}]\`;
}

export function renderFence(hljs: any, code: string) {
  return hljs.highlightAuto(code).value;
}

export function dpPaginate(rows: number[], k: number) {
  let best = Infinity;
  for (let p = 1; p <= k; p++) {
    for (let i = p; i < rows.length; i++) {
      best = Math.min(best, Number((rows[i] + p * 0.5).toFixed(2)));
    }
  }
  return best;
}

export function hexToBytes(hex: string) {
  const out = new Uint8Array(hex.length >>> 1);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
`,
      "w5-good.ts": `
export function decodeImgGood(b64: string) {
  return Buffer.from(b64, "base64");
}

export function sanitizeSurrogatesGood(text: string) {
  if (text.isWellFormed()) return text;
  return text.replace(/[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]/g, "");
}

export async function serveObjectGood(args: any, key: string) {
  if (args.request.method === "HEAD") {
    const meta = await args.bucket.head(key);
    return meta ? new Response(null, { status: 200 }) : new Response("not found", { status: 404 });
  }
  const object = await args.bucket.get(key);
  return object ? new Response(object.body, { status: 200 }) : new Response("not found", { status: 404 });
}

export function formatToolCallGood(name: string, args: unknown) {
  const full = JSON.stringify(args);
  return \`[\${name}: \${full.slice(0, 40)}\${full.length > 40 ? "..." : ""}]\`;
}

export function renderFenceGood(hljs: any, code: string) {
  if (code.length > 2048) return code;
  return hljs.highlightAuto(code, ["typescript", "json"]).value;
}

export function hexToBytesGood(hex: string) {
  return Buffer.from(hex, "hex");
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("w5-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("w5-good."));
      for (const expected of [
        "uint8array-from-atob-charcode",
        "surrogate-regex-without-is-well-formed",
        "document-mutation-observer-queryselectorall",
        "r2-get-body-dropped-on-head",
        "readfilesync-full-file-for-first-line",
        "write-then-getcomputedstyle-thrash",
        "double-json-stringify-for-short-slice",
        "unbounded-hljs-highlight-auto",
        "number-to-fixed-in-nested-loop",
        "hex-slice-parseint-in-loop",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed w5-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Unscoped Wave 6 rules (345-354): Worker body leaks, char slices, LIKE ESCAPE, and hot loops", () => {
  withTempRepo(
    {
      "w6-bad.ts": `
export async function trackClick(url: string, payload: unknown) {
  await fetch(url, { method: "POST", body: JSON.stringify(payload) }).catch(() => {});
}

export function scanLinks(value: string) {
  let hits = 0;
  for (let i = 0; i < value.length; i++) {
    if (value.slice(i, i + 2) === "](") hits++;
  }
  return hits;
}

export function listByPrefix(db: any, prefix: string) {
  return db.prepare("SELECT key FROM plugin_kv WHERE key LIKE ? ESCAPE '\\\\'").all(prefix + "%");
}

export async function getOwned(kv: any, active: Map<string, any>, id: string) {
  const record = await kv.get(id);
  return active.get(id) ?? record;
}

export function parseBlocks(DOMParser: any, schema: any, blocks: HTMLElement[]) {
  return blocks.map((b) => DOMParser.fromSchema(schema).parse(b));
}

export function groupNodes(nodes: Array<{ k: string; v: number }>) {
  const reusable = new Map<string, number[]>();
  nodes.forEach((n) => {
    reusable.set(n.k, [...(reusable.get(n.k) ?? []), n.v]);
  });
  return reusable;
}

export function joinRecords(records: Buffer[]) {
  const out: Buffer[] = [];
  for (const r of records) {
    out.push(r, Buffer.from([0]));
  }
  return out;
}

export function scanRawTags(html: string, tags: Array<{ el: string; end: number }>) {
  const ends: number[] = [];
  for (const t of tags) {
    const close = new RegExp(\`</\${t.el}\\\\s*>\`, "i").exec(html.slice(t.end));
    ends.push(close ? t.end + close.index : html.length);
  }
  return ends;
}

export function getPrepared(cache: Map<string, any>, db: any, sql: string) {
  let stmt = cache.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    if (cache.size < 64) {
      cache.set(sql, stmt);
    }
  }
  return stmt;
}

export function previewArgs(entries: Array<[string, unknown]>) {
  const pairs = entries.map(([k, v]) => \`\${k}=\${JSON.stringify(v)}\`).join(" ");
  return pairs.length > 100 ? pairs.slice(0, 97) + "..." : pairs;
}
`,
      "w6-good.ts": `
export async function trackClickGood(url: string, payload: unknown) {
  const res = await fetch(url, { method: "POST", body: JSON.stringify(payload) });
  await res.body?.cancel();
}

export function scanLinksGood(value: string) {
  let hits = 0;
  for (let i = 0; i < value.length; i++) {
    if (value.startsWith("](", i)) hits++;
  }
  return hits;
}

export async function getOwnedGood(kv: any, active: Map<string, any>, id: string) {
  const cached = active.get(id);
  if (cached) return cached;
  return await kv.get(id);
}

export function parseBlocksGood(DOMParser: any, schema: any, blocks: HTMLElement[]) {
  const parser = DOMParser.fromSchema(schema);
  return blocks.map((b) => parser.parse(b));
}

export function groupNodesGood(nodes: Array<{ k: string; v: number }>) {
  const reusable = new Map<string, number[]>();
  nodes.forEach((n) => {
    let list = reusable.get(n.k);
    if (!list) {
      list = [];
      reusable.set(n.k, list);
    }
    list.push(n.v);
  });
  return reusable;
}

const NUL_BYTE = Buffer.from([0]);
export function joinRecordsGood(records: Buffer[]) {
  const out: Buffer[] = [];
  for (const r of records) {
    out.push(r, NUL_BYTE);
  }
  return out;
}

export function getPreparedGood(cache: Map<string, any>, db: any, sql: string) {
  let stmt = cache.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    if (cache.size >= 64) {
      cache.delete(cache.keys().next().value);
    }
    cache.set(sql, stmt);
  }
  return stmt;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("w6-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("w6-good."));
      for (const expected of [
        "unconsumed-fetch-response-body",
        "char-loop-slice-prefix-check",
        "sqlite-like-escape-prefix-scan",
        "db-read-before-memory-cache-fallback",
        "dom-parser-from-schema-in-loop",
        "map-spread-push-in-loop",
        "buffer-from-literal-in-loop",
        "regex-exec-on-remaining-slice-in-loop",
        "fixed-cap-map-without-eviction",
        "map-json-stringify-join-slice-short",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed w6-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Unscoped Wave 7 rules (355-364): segmenter spread, flushSync RO, start-pump, and hot loops", () => {
  withTempRepo(
    {
      "w7-bad.ts": `
export function lastGrapheme(segmenter: Intl.Segmenter, before: string) {
  const graphemes = [...segmenter.segment(before)];
  return graphemes[graphemes.length - 1];
}

export function observeResize(el: HTMLElement, flushSync: any, update: () => void) {
  const ro = new ResizeObserver(() => {
    flushSync(() => update());
  });
  ro.observe(el);
}

export function diffObjects(a: Record<string, any>, b: Record<string, any>) {
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[key] !== b[key]) return key;
  }
  return null;
}

export function relayStream(response: Response) {
  return new ReadableStream({
    start(controller) {
      const reader = response.body!.getReader();
      (async () => {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          controller.enqueue(chunk.value);
        }
      })();
    },
  });
}

export function rewriteColors(html: string, indexes: number[]) {
  let out = html;
  for (const idx of indexes) {
    out = out.replaceAll(\`var(--ansi-\${idx})\`, \`var(--fg-\${idx})\`);
  }
  return out;
}

export class LineReader {
  stderrBuffer = Buffer.alloc(0);
  readStderr(chunk: Uint8Array, maxBytes: number) {
    this.stderrBuffer = Buffer.concat([this.stderrBuffer, chunk]);
    if (this.stderrBuffer.length > maxBytes) {
      this.stderrBuffer = this.stderrBuffer.subarray(-maxBytes);
    }
  }
}

export function commandExists(spawnSync: any, cmd: string) {
  const res = spawnSync(cmd, ["--version"], { stdio: "pipe" });
  return res.error == null;
}

export function sortNames(entries: string[]) {
  return entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
}

export function watchSelection(doc: Document, setRange: (s: string) => void) {
  const onChange = () => {
    const sel = doc.getSelection();
    if (sel) setRange(sel.toString());
  };
  doc.addEventListener("selectionchange", onChange);
}

export function listSourceFiles(readdirSync: any, dir: string, recurse: (p: string) => string[]) {
  const entries = readdirSync(dir, { withFileTypes: true });
  return entries.flatMap((e: any) => recurse(dir + "/" + e.name));
}
`,
      "w7-good.ts": `
export function lastGraphemeGood(segmenter: Intl.Segmenter, before: string) {
  let last = "";
  for (const seg of segmenter.segment(before.slice(-32))) {
    last = seg.segment;
  }
  return last;
}

export function relayStreamGood(response: Response) {
  const reader = response.body!.getReader();
  return new ReadableStream({
    async pull(controller) {
      const chunk = await reader.read();
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
  });
}

const collator = new Intl.Collator(undefined, { sensitivity: "base" });
export function sortNamesGood(entries: string[]) {
  return entries.sort(collator.compare);
}

export function watchSelectionGood(doc: Document, setRange: (s: string) => void) {
  let raf = 0;
  const onChange = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const sel = doc.getSelection();
      if (sel) setRange(sel.toString());
    });
  };
  doc.addEventListener("selectionchange", onChange);
}

export function listSourceFilesGood(readdirSync: any, dir: string) {
  const entries = readdirSync(dir, { withFileTypes: true });
  return entries.filter((e: any) => e.isFile()).map((e: any) => e.name);
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("w7-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("w7-good."));
      for (const expected of [
        "spread-segmenter-for-edge-element",
        "flush-sync-inside-resize-observer",
        "set-spread-object-keys-in-recursive-diff",
        "readable-stream-start-read-enqueue-loop",
        "chained-replaceall-in-loop",
        "buffer-concat-rolling-tail-in-handler",
        "uncached-spawnsync-version-probe",
        "sort-tolowercase-localecompare",
        "unthrottled-selectionchange-range-scan",
        "discarded-dirent-with-file-types",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed w7-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Kinloom Recall Backfill Batch 1 (Rules 365-376): Worker/D1/R2/HTTP patterns", () => {
  withTempRepo(
    {
      "kb1-bad.ts": `
export async function readJsonBody(request: Request) {
  const text = await request.text();
  return JSON.parse(text);
}

export function normalizeAsset(response: Response, headOnly: boolean) {
  return new Response(headOnly ? null : response.body, { status: response.status });
}

export async function importHmacKey(secret: string) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export const obsPlugin = {
  async onResponse(event: any) {
    await hydrateSettings(event.ports?.pluginSettingsStore);
  },
};

export const runtime = {
  cachedSettings: {},
  async resolveRuntimeSettings(ports: any) {
    if (!ports.pluginSettingsStore) return runtime.cachedSettings;
    const stored = await ports.pluginSettingsStore.getSettings("recipes");
    return stored ?? runtime.cachedSettings;
  },
};

export async function compressEntry(uncompressed: Uint8Array, writer: any) {
  const copy = new Uint8Array(uncompressed.byteLength);
  copy.set(uncompressed);
  await writer.write(copy);
}

export async function validateEntries(entries: any[], decompressWithWebStream: any) {
  const out = [];
  for (const entry of entries) {
    out.push(await decompressWithWebStream(entry.rawData));
  }
  return out;
}

export function rasterize(Resvg: any, svg: string, fonts: Uint8Array[]) {
  const resvg = new Resvg(svg, { font: { fontBuffers: [...fonts] } });
  return resvg.render().asPng();
}

export async function resolveCap(mcpPlugin: any, ports: any) {
  const status = await mcpPlugin.getStatus();
  const stored = await ports.pluginSettingsStore.getSettings("mcp");
  return { status, stored };
}

export async function probeVignettes(batches: string[][], mediaStore: any) {
  return Promise.all(batches.map((keys) => Promise.all(keys.map((k) => mediaStore.get(k)))));
}

export function makeCloner(build: () => any) {
  let template: any;
  return () => {
    if (template === undefined) template = build();
    return structuredClone(template);
  };
}

export async function refreshCache(repo: any, cache: any) {
  const snapshot = await repo.loadActiveSnapshot();
  return cache.rebuildAndStore(snapshot);
}
`,
      "kb1-good.ts": `
export async function readJsonBodyGood(request: Request, maxBytes: number) {
  const len = Number(request.headers.get("content-length") ?? "0");
  if (len > maxBytes) throw new Error("too large");
  const text = await request.text();
  return JSON.parse(text);
}

export async function normalizeAssetGood(response: Response, headOnly: boolean) {
  if (headOnly) {
    await response.body?.cancel();
    return new Response(null, { status: response.status });
  }
  return new Response(response.body, { status: response.status });
}

const keyEncoder = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();
export function importHmacKeyGood(secret: string) {
  let p = keyCache.get(secret);
  if (!p) {
    p = crypto.subtle.importKey("raw", keyEncoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    keyCache.set(secret, p);
  }
  return p;
}

export function rasterizeGood(Resvg: any, svg: string, fonts: Uint8Array[]) {
  const needsFonts = svg.includes("<text") || svg.includes("<tspan");
  const resvg = new Resvg(svg, needsFonts ? { font: { fontBuffers: [...fonts] } } : {});
  return resvg.render().asPng();
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => f.file.includes("kb1-bad.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("kb1-good."));
      for (const expected of [
        "http-unbounded-request-body-read",
        "uncancelled-response-body-on-head-branch",
        "uncached-webcrypto-import-key",
        "await-db-or-settings-in-on-response",
        "dead-cache-field-bypassed-by-store-read",
        "redundant-uint8array-copy-before-stream-write",
        "serial-decompress-in-entry-loop",
        "unconditional-font-buffers-in-svg-rasterizer",
        "sequential-duplicate-settings-store-read",
        "nested-promise-all-exceeds-worker-conns",
        "per-call-structured-clone-of-template",
        "full-snapshot-load-in-write-or-export",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed kb1-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Kinloom Recall Backfill Batches 2-3 (Rules 377-394): UI, layout, cache, and bundle patterns", () => {
  withTempRepo(
    {
      "kb2-bad.tsx": `
import { useCallback, useEffect, useMemo, useState } from "react";

export function Modal({ zoom }: { zoom: number }) {
  const [, setPan] = useState({ x: 0, y: 0 });
  const handlePointerMove = useCallback((e: any) => {
    setPan({ x: e.clientX * zoom, y: e.clientY * zoom });
  }, [zoom]);
  return <div onPointerMove={handlePointerMove} />;
}

export function Popover({ reposition }: { reposition: () => void }) {
  useEffect(() => {
    const handleScroll = () => { reposition(); };
    window.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    return () => window.removeEventListener("scroll", handleScroll, true);
  }, [reposition]);
  return null;
}

export function Perspective({ bundle }: { bundle: any }) {
  const sorted = useMemo(() => bundle.people.toSorted((a: any, b: any) => a.full_name.localeCompare(b.full_name)), [bundle]);
  return <div>{sorted.length}</div>;
}

export function Wedge({ ids, onHover }: { ids: string[]; onHover: (s: Set<string>) => void }) {
  return <g onMouseEnter={() => onHover(new Set(ids))} />;
}

const DEFAULT_IDB_READ_TIMEOUT_MS = 150;
export function getIdbTimeout() { return DEFAULT_IDB_READ_TIMEOUT_MS; }

export function Resources({ ensureReadings }: { ensureReadings: () => void }) {
  useEffect(() => { ensureReadings(); }, [ensureReadings]);
  return null;
}

export function buildBundleIndexes(bundle: any) {
  const a = new Map();
  const b = new Map();
  const c = new Map();
  return { a, b, c, bundle };
}

export async function loadStatus(client: any) {
  const [prebuiltResult, memberResult] = await Promise.allSettled([
    client.getPrebuiltManifest(),
    client.getMemberStatus(),
  ]);
  if (prebuiltResult.status === "fulfilled" && prebuiltResult.value) {
    return prebuiltResult.value;
  }
  return memberResult;
}

export function Radar({ events, computeCoPresenceForEvent }: any) {
  const map = useMemo(() => {
    const m = new Map();
    for (const ev of events) m.set(ev.id, computeCoPresenceForEvent(ev));
    return m;
  }, [events, computeCoPresenceForEvent]);
  return <div>{map.size}</div>;
}
`,
      "recipesPlugin.tsx": `
import { RecipeCatalogPage } from "./recipes/RecipeCatalogPage.js";
export function createRecipesPlugin() { return { Page: RecipeCatalogPage }; }
`,
      "kb3-bad.ts": `
import { createHttpAdminDataSource } from "./httpWiki/adminClient.js";
export async function loadLazy() { return import("@kinloom/core/schemas/bundle-lazy"); }
export const refAdmin = createHttpAdminDataSource;

export function inlineCss(html: string, asset: { source: string }) {
  return html.replace(/<link rel="stylesheet" href="x">/, () => \`<style>\${asset.source}</style>\`);
}

export function getLogs(getBuiltinModuleChangelogs: any, AdminChangelogsResponseSchema: any) {
  return AdminChangelogsResponseSchema.parse(getBuiltinModuleChangelogs());
}

export function tryValidatePerson(v: Record<string, unknown>) {
  if (v["extensions"] !== undefined) {
    return false;
  }
  return true;
}

const repoCaches = new WeakMap<object, any>();
export function getLiving(repository: object) {
  return repoCaches.get(repository);
}

export async function handleOg(tryWriteOgImageCache: any, key: string, bytes: Uint8Array) {
  await tryWriteOgImageCache(key, bytes);
}

export async function routeReq(request: Request, resolveCallerPrincipal: any, assetHandler: any) {
  const auth = await resolveCallerPrincipal(request);
  if (!auth) return assetHandler.fetch(request);
  return new Response("ok");
}
`,
      "serverPlugin.ts": `
import { createBookPublishingHttpRoutes } from "./httpRoutes.js";
export function createPlugin() { return createBookPublishingHttpRoutes; }
`,
      "kb2-good.tsx": `
import { useCallback, useEffect, useMemo, useRef } from "react";

export function ModalGood() {
  const rafRef = useRef(0);
  const handlePointerMove = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => { rafRef.current = 0; });
  }, []);
  return <div onPointerMove={handlePointerMove} />;
}

const collator = new Intl.Collator();
export function PerspectiveGood({ bundle }: { bundle: any }) {
  const sorted = useMemo(() => bundle.people.toSorted((a: any, b: any) => collator.compare(a.full_name, b.full_name)), [bundle]);
  return <div>{sorted.length}</div>;
}

const DEFAULT_IDB_READ_TIMEOUT_MS = 1500;
export function getIdbTimeoutGood() { return DEFAULT_IDB_READ_TIMEOUT_MS; }

const indexCache = new WeakMap<object, any>();
export function buildBundleIndexesGood(bundle: any) {
  let cached = indexCache.get(bundle);
  if (!cached) {
    cached = { a: new Map(), b: new Map(), c: new Map() };
    indexCache.set(bundle, cached);
  }
  return cached;
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => !f.file.includes("kb2-good.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("kb2-good."));
      for (const expected of [
        "pointermove-unthrottled-setstate",
        "unthrottled-scroll-reposition-listener",
        "localecompare-in-tosorted-memo",
        "svg-hover-allocates-new-set-state",
        "short-idb-read-timeout-constant",
        "eager-mount-effect-calling-ensure-loader",
        "unmemoized-multi-map-index-builder",
        "allsettled-fallback-discards-expensive-second",
        "eager-per-event-compute-in-usememo",
        "eager-plugin-page-or-admin-import",
        "static-zod-schema-alongside-lazy-import",
        "oversized-inline-css-vite-plugin",
        "zod-parse-on-static-constant-getter",
        "fast-validator-bailout-on-optional-field",
        "static-compiler-route-import-in-server-plugin",
        "weakmap-keyed-on-ephemeral-repo-without-identity",
        "unvalidated-og-cache-write-on-get",
        "pre-routing-auth-before-asset-handler",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed kb2-good.tsx, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Unscoped Wave 8 rules (395-409): 15 cross-repo rules across bb, kinloom, and pi", () => {
  withTempRepo(
    {
      "w8-bad.ts": `
export function startCost() {
  return { cpu: process.threadCpuUsage(), usage: process.resourceUsage() };
}

export async function unpackCatalog(bytes: Uint8Array, boundedBytes: any, unpackTar: any) {
  const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream("gzip"));
  const tar = await boundedBytes(new Response(stream), 24 * 1024 * 1024);
  return unpackTar(tar);
}

export async function readSliceLines(fs: any, p: string, start: number, end: number) {
  const content = await fs.readFile(p, "utf8");
  return content.split("\\n").slice(start, end).join("\\n");
}

export function scanTermLine(line: any) {
  let s = "";
  for (let col = 0; col < line.length; col++) {
    const cell = line.getCell(col);
    if (cell) s += cell.getChars();
  }
  return s;
}

export function repositionAnnotations(annotations: any[]) {
  const tick = () => {
    for (const a of annotations) {
      const rect = a.el.getBoundingClientRect();
      a.pin.style.left = rect.left + "px";
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

export function pickFeatured(people: Array<{ score: number }>) {
  return people.toSorted((a, b) => b.score - a.score)[0] ?? null;
}

export function useMediaPos(useEffect: any, mediaSession: any, position: number) {
  useEffect(() => {
    mediaSession.setPositionState({ duration: 100, playbackRate: 1, position });
  }, [position]);
}

export async function findInvites(repo: any, creator: string) {
  const allInvites = await repo.listInvites();
  return allInvites.filter((inv: any) => inv.created_by === creator);
}

export function spinWait(delayMs: number) {
  const start = Date.now();
  while (Date.now() - start < delayMs) {
    // busy wait
  }
}

export function rewriteSession(fs: any, fd: number, entries: unknown[]) {
  for (const entry of entries) {
    fs.writeFileSync(fd, \`\${JSON.stringify(entry)}\\n\`);
  }
}

export function compressPart(zlib: any, bytes: Uint8Array) {
  return zlib.deflateRawSync(bytes, { level: 1 });
}

export function watchPane(pane: HTMLElement, setSelectable: (b: boolean) => void) {
  const check = () => setSelectable(pane.querySelector("[data-selectable]") !== null);
  const observer = new MutationObserver(check);
  observer.observe(pane, { childList: true, subtree: true });
}

export function markScroll(list: HTMLElement) {
  const mark = () => {
    list.toggleAttribute("data-fade-start", list.scrollLeft > 1);
    list.toggleAttribute("data-fade-end", list.scrollLeft + list.clientWidth < list.scrollWidth - 1);
  };
  list.addEventListener("scroll", mark);
}
`,
      "ogHeadRewrite.ts": `
export function findHead(html: string) {
  const lower = html.toLowerCase();
  return lower.indexOf("<head");
}
`,
      "AppRouter.tsx": `
import { IndexPage } from "./pages/IndexPage.js";
const A = lazy(() => import("./pages/A.js"));
const B = lazy(() => import("./pages/B.js"));
const C = lazy(() => import("./pages/C.js"));
const D = lazy(() => import("./pages/D.js"));
const E = lazy(() => import("./pages/E.js"));
export const routes = [IndexPage, A, B, C, D, E];
`,
      "w8-good.ts": `
export function scanTermLineGood(buffer: any, line: any) {
  const reusable = buffer.getNullCell();
  let s = "";
  for (let col = 0; col < line.length; col++) {
    const cell = line.getCell(col, reusable);
    if (cell) s += cell.getChars();
  }
  return s;
}

export function pickFeaturedGood(people: Array<{ score: number }>) {
  let best = people[0] ?? null;
  for (const p of people) {
    if (best && p.score > best.score) best = p;
  }
  return best;
}

export function rewriteSessionGood(fs: any, fd: number, entries: unknown[]) {
  const payload = entries.map((e) => JSON.stringify(e)).join("\\n") + "\\n";
  fs.writeFileSync(fd, payload);
}

export function markScrollGood(list: HTMLElement) {
  const mark = () => {
    const left = list.scrollLeft;
    const cw = list.clientWidth;
    const sw = list.scrollWidth;
    list.toggleAttribute("data-fade-start", left > 1);
    list.toggleAttribute("data-fade-end", left + cw < sw - 1);
  };
  list.addEventListener("scroll", mark);
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const badRules = new Set(
        res.findings.filter((f) => !f.file.includes("w8-good.")).map((f) => f.rule),
      );
      const goodFindings = res.findings.filter((f) => f.file.includes("w8-good."));
      for (const expected of [
        "unconditional-rusage-in-fast-wrapper",
        "buffered-gunzip-before-tar-unpack",
        "readfile-split-newline-for-line-slice",
        "xterm-getcell-without-reusable-cell",
        "infinite-raf-interleaved-layout-read-write",
        "sort-to-pick-first-element",
        "media-session-position-state-in-timeupdate-effect",
        "unfiltered-list-all-then-js-filter",
        "static-route-import-in-lazy-router",
        "full-doc-lowercase-in-html-rewriter",
        "sync-busy-wait-date-now-spinlock",
        "write-syscall-per-line-in-loop",
        "sync-zlib-raw-in-transport",
        "queryselector-in-subtree-mutation-observer",
        "interleaved-toggle-attr-and-layout-read",
      ]) {
        assert.equal(badRules.has(expected), true, `Expected rule ${expected} to fire`);
      }
      assert.equal(
        goodFindings.length,
        0,
        `Expected 0 findings on fixed w8-good.ts, got: ${JSON.stringify(goodFindings)}`,
      );
    },
  );
});

test("Codex audit FP guards and severity calibrations", () => {
  withTempRepo(
    {
      "src/codex-fp-safe.ts": `
export function firstHeaderBounded(text: string) {
  return text.split("\\n", 1)[0];
}

export async function outerOwnAbortController() {
  const controller = new AbortController();
  const cancelled = new Promise<boolean>((resolve) =>
    controller.signal.addEventListener("abort", () => resolve(false), { once: true }),
  );
  return cancelled;
}

export function scrubEnv(launch: { env: Record<string, string | undefined> }) {
  const env = { ...launch.env };
  for (const name of Object.keys(env)) {
    if (name === "SECRET") delete env[name];
  }
  return env;
}

export class EventBuilder {
  private smallEvents(x: string) {
    if (!x) return [];
    return [{ type: "ok", x }];
  }
  collect(items: string[]) {
    const out: unknown[] = [];
    for (const item of items) {
      out.push(...this.smallEvents(item));
    }
    return out;
  }
}

export async function asyncEntriesLoop(paths: string[], check: (p: string) => Promise<boolean>) {
  for (const [i, p] of paths.entries()) {
    if (!(await check(p))) return i;
  }
  return -1;
}
`,
      "src/codex-severity.ts": `
export function deleteOutsideLoop(src: { a?: number; b: number }) {
  const copy = { ...src };
  delete copy.a;
  return copy;
}

export function deleteInsideLoop(items: Array<{ a?: number; b: number }>) {
  return items.map((src) => {
    const copy = { ...src };
    delete copy.a;
    return copy;
  });
}

export function syncEntriesLoop(left: string[], right: string[]) {
  for (const [i, a] of left.entries()) {
    if (a !== right[i]) return i;
  }
  return -1;
}

export function singleFilterIncludes(a: string[], b: string[]) {
  return a.filter((x) => b.includes(x));
}

export function singleObjFindInLoop(keys: string[], headers: Record<string, string>) {
  for (const k of keys) {
    Object.keys(headers).find((h) => h.toLowerCase() === k.toLowerCase());
  }
}

export function singleStringSpliceInLoop(raw: string, edits: Array<[number, number, string]>) {
  let out = raw;
  for (const [s, e, rep] of edits) {
    out = out.slice(0, s) + rep + out.slice(e);
  }
  return out;
}

export function shadowedAbortParam(signal: AbortSignal) {
  const controller = new AbortController();
  const run = (controller: AbortController) => {
    controller.signal.addEventListener("abort", () => {});
  };
  return [controller, run, signal];
}
`,
    },
    (dir) => {
      const res = analyzeCommitMinedPatterns({ rootDir: dir });
      const safeFindings = res.findings.filter((f) => f.file.endsWith("codex-fp-safe.ts"));
      assert.equal(
        safeFindings.length,
        0,
        `Expected 0 FPs on codex-fp-safe.ts, got: ${JSON.stringify(safeFindings)}`,
      );

      const sevFindings = res.findings.filter((f) => f.file.endsWith("codex-severity.ts"));
      const byRule = (rule) => sevFindings.filter((f) => f.rule === rule);

      const delFindings = byRule("v8-delete-on-cloned-object-dict-mode");
      assert.equal(delFindings.length, 2);
      assert.deepEqual(delFindings.map((f) => f.severity).toSorted(), ["low", "medium"]);

      const entriesFindings = byRule("array-entries-destructure-in-for-of");
      assert.equal(entriesFindings.length, 1);
      assert.equal(entriesFindings[0].severity, "low");

      assert.equal(byRule("filter-array-includes")[0]?.severity, "medium");
      assert.equal(byRule("object-values-find-in-loop")[0]?.severity, "medium");
      assert.equal(byRule("string-splice-rewrite-in-loop")[0]?.severity, "medium");
      assert.equal(byRule("abort-signal-listener-leak").length, 1);
    },
  );
});
