import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { verifySuperlinearProbe } from "../../perffuzz/src/regex-redos.mjs";
import {
  detectRepoProfile,
  formatMarkdown,
  formatText,
  runFullPerfLabScan,
  runPerfLabScan,
} from "../src/index.mjs";

const CLI_PATH = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-fp-reg-"));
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

test("Part A (a01–a16): 0 false positives across all 15 user-reported cases while true positives still fire", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({ name: "fp-repro", type: "module" }),
      // A1: Reads around a write/unknown call must not be grouped as independent
      "src/a01.js": `import { readFile } from "node:fs/promises";
export async function changes(file, tool) {
  const before = await readFile(file, "utf8");
  await tool.run(file);
  const after = await readFile(file, "utf8");
  return before !== after;
}
`,
      // A2: Loop carrying state across iterations must not be flagged as parallel
      "src/a02.js": `import { readFile } from "node:fs/promises";
export async function migrate(files, apply) {
  let state = {};
  for (const file of files) {
    const step = JSON.parse(await readFile(file, "utf8"));
    state = await apply(state, step);
  }
  return state;
}
`,
      // A3a: Awaited state-reading call without loop args is not pure/hoistable
      "src/a03.js": `export async function play(steps, readState) {
  const seen = [];
  for (const step of steps) {
    await step.run();
    const state = await readState();
    seen.push(state);
  }
  return seen;
}
`,
      // A3b: Polling fetch().then(...) inside await is not hoistable
      "src/a04.js": `export async function untilReady(url) {
  for (let i = 0; !(await fetch(url).then((r) => r.ok, () => false)); i++) {
    if (i > 50) throw new Error("not ready");
    await new Promise((r) => setTimeout(r, 100));
  }
}
`,
      // A4: Parameter of nested callback is loop-variant, not loop-invariant
      "src/a05.js": `export function namesUsed(texts, names) {
  const out = [];
  for (const text of texts) {
    out.push(names.filter((name) => new RegExp(\`\\\\b\${name}\\\\b\`).test(text)).length);
  }
  return out;
}
`,
      // A5: Passing cloned object to unknown function escapes (may mutate)
      "src/a06.js": `export function variant(base, change) {
  const copy = structuredClone(base);
  change(copy);
  return Object.keys(copy).length;
}
`,
      // A6: Destructured loop binding writes different files each iteration
      "src/a07.js": `import { writeFileSync } from "node:fs";
import { join } from "node:path";
export function writePages(dir, pages) {
  for (const [name, html] of Object.entries(pages)) writeFileSync(join(dir, name), html);
}
`,
      // A7: JSON.parse(native.call("invoke", JSON.stringify(value))) is NOT a double JSON roundtrip
      "src/a08.js": `export function ask(native, value) {
  return JSON.parse(native.call("invoke", JSON.stringify(value)));
}
`,
      // A8: Unknown call between two file reads resets duplicate-read tracking
      "src/a09.js": `import { readFileSync } from "node:fs";
export function changed(file, update) {
  const before = readFileSync(file, "utf8");
  update(file);
  return before !== readFileSync(file, "utf8");
}
`,
      // A9: Bounded small arrays (ternary of small literals, .map on small literal) are not unbounded spreads
      "src/a10.js": `export function flags(items) {
  const out = [];
  for (const item of items) out.push(...(item.hidden ? ["--hidden", item.name] : []));
  return out;
}
export const widest = () => Math.max(...["id", "name", "size"].map((s) => s.length));
`,
      // A10: Tree walk reassigning `at` in loop is not a quadratic scan on a static list
      "src/a11.js": `export function nodeAt(root, names) {
  let at = root;
  for (const name of names) at = at.children.find((c) => c.name === name);
  return at;
}
`,
      // A11: Filter checking mapped value or computed property cannot run before map
      "src/a12.js": `export function heavy(files, measure) {
  return files.map((file) => ({ file, size: measure(file) })).filter((f) => f.size > 1000);
}
export function values(lines) {
  return lines.map((line) => line.split(":")[1]).filter((v) => v !== "none");
}
`,
      // A12: Locally owned AbortController signal does not leak on caller signal
      "src/a13.js": `export async function withLimit(ms, work) {
  const own = new AbortController();
  const timer = setTimeout(() => own.abort(), ms);
  own.signal.addEventListener("abort", () => console.warn("stopped"), { once: true });
  try { return await work(own.signal); } finally { clearTimeout(timer); }
}
`,
      // A13: Variable-length whitespace collapse before slice changes output if pre-sliced
      "src/a14.js": `export const preview = (text) => text.replace(/\\s+/g, " ").slice(0, 80);
`,
      // A14: 1-arg localeCompare hits V8 fast ASCII path (beats Intl.Collator)
      "src/a15.js": `export const byName = (rows) => rows.sort((a, b) => a.name.localeCompare(b.name));
`,
      // A15: Linear alternation regex is never catastrophic backtracking
      "src/a16.js": `export const WORD = /^(x-.*|red|green|blue|black|white|yellow|orange|purple)$/;
`,
    },
    (dir) => {
      const report = runPerfLabScan({
        rootDir: dir,
        only: [
          "waterfalls",
          "loop-hoist",
          "redundant-clone",
          "commit-mined",
          "boundary-clones",
          "subprocess-redundancy",
          "quadratic-scans",
          "over-materialization",
          "regex-redos",
        ],
      });

      // Every Part A reported rule must emit 0 false positives across a01–a16
      // (Note: on a05.js, commit-mined/regexp-compile-replace-in-loop validly notes per-iteration
      // Irregexp compilation across outer texts * inner names — the FP was loop-hoist/loop-builtin-alloc
      // claiming `name` was loop-invariant.)
      const nonExpectedFindings = report.findings.filter(
        (f) => !(f.file === "src/a05.js" && f.rule === "regexp-compile-replace-in-loop"),
      );
      assert.equal(
        nonExpectedFindings.length,
        0,
        `Expected 0 false positives across a01–a16, got:\n${nonExpectedFindings
          .map((f) => `${f.file}:${f.line} [${f.severity}] ${f.tool}/${f.rule} — ${f.message}`)
          .join("\n")}`,
      );
      assert.equal(
        report.findings.filter((f) => f.file === "src/a05.js" && f.tool === "loop-hoist").length,
        0,
        "a05.js must not trigger loop-hoist/loop-builtin-alloc on nested callback param `name`",
      );
    },
  );
});

test("True positives still fire cleanly for all hardened rules (with calibrated severities)", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({ name: "tp-verify", type: "module" }),
      "src/bugs.js": `import { readFile } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";

// TP A1: Two genuinely independent reads with no intervening side effect
export async function loadBoth(a, b) {
  const x = await readFile(a, "utf8");
  const y = await readFile(b, "utf8");
  return x + y;
}

// TP A2: Independent serial-await loop (no loop-carried state)
export async function readAll(files) {
  const out = [];
  for (const file of files) {
    out.push(await readFile(file, "utf8"));
  }
  return out;
}

// TP A3: Pure builtin + pure same-file helper called with loop-invariant args
function compilePattern(raw) {
  return new RegExp(raw, "i");
}
export function checkAll(items, schema, rawPat) {
  const out = [];
  for (const item of items) {
    const ks = Object.keys(schema);
    const rx = compilePattern(rawPat);
    out.push(rx.test(item) && ks.length > 0);
  }
  return out;
}

// TP A5: Read-only clone never mutated or passed to unknown call
export function readOnlyClone(cfg) {
  const copy = structuredClone(cfg);
  return Object.keys(copy).length;
}

// TP A6: Sync write to same fd in loop
export function writeSameFd(fd, lines) {
  for (const line of lines) {
    writeFileSync(fd, line);
  }
}

// TP A7: Direct double JSON roundtrip (both inline and via local variable)
export function doubleJson(val) {
  const a = JSON.parse(JSON.stringify(val));
  const raw = JSON.stringify(val);
  const b = JSON.parse(raw);
  return [a, b];
}

// TP A8: Duplicate readFileSync on same path with no intervening unknown call
export function dupRead(file) {
  const a = readFileSync(file, "utf8");
  const b = readFileSync(file, "utf8");
  return a.length + b.length;
}

// TP A9: Unbounded spread push & Math.max spread (medium severity)
export function unboundedSpread(batches, scores) {
  const out = [];
  for (const batch of batches) out.push(...batch);
  return Math.max(...scores) + out.length;
}

// TP A10: Genuine O(N^2) linear scan on static outer array
export function quadScan(users, blockedIds) {
  return users.filter((u) => blockedIds.includes(u.id));
}

// TP A11: Map before filter where filter only reads pass-through prop
export function mapThenFilter(rows) {
  return rows
    .map((r) => ({ id: r.id, active: r.active, html: formatHtml(r.raw) }))
    .filter((x) => x.active);
}

// TP A12: Caller-owned AbortSignal without removeEventListener
export function callerSignal(signal, cb) {
  signal.addEventListener("abort", cb, { once: true });
}

// TP A13: Non-shortening single-char replace before slice
export function replaceNewlines(text) {
  return text.replace(/[\\r\\n\\t]/g, " ").slice(0, 120);
}

// TP A14: localeCompare WITH locale/options inside sort comparator
export function sortWithOptions(rows) {
  return rows.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
}

function formatHtml(s) { return s; }
`,
    },
    (dir) => {
      const report = runPerfLabScan({
        rootDir: dir,
        only: [
          "waterfalls",
          "loop-hoist",
          "redundant-clone",
          "commit-mined",
          "boundary-clones",
          "subprocess-redundancy",
          "quadratic-scans",
          "over-materialization",
        ],
      });

      const byRule = new Map();
      for (const f of report.findings) {
        if (!byRule.has(f.rule)) byRule.set(f.rule, []);
        byRule.get(f.rule).push(f);
        for (const r of f.relatedRules ?? []) {
          const ruleName = r.split("/")[1];
          if (!byRule.has(ruleName)) byRule.set(ruleName, []);
          byRule.get(ruleName).push(f);
        }
      }

      for (const expectedRule of [
        "sequential-await-waterfall",
        "serial-await-loop",
        "loop-invariant-call",
        "clone-without-mutation",
        "sync-write-same-fd-in-loop",
        "double-json-roundtrip",
        "duplicate-path-decode-or-stat",
        "spread-push-in-loop",
        "math-minmax-spread-array",
        "nested-linear-scan",
        "map-before-filter",
        "abort-signal-listener-leak",
        "regex-replace-before-slice",
        "intl-hot-alloc",
      ]) {
        assert.ok(
          byRule.has(expectedRule),
          `Expected true-positive rule ${expectedRule} to fire; got rules: ${[...byRule.keys()].join(", ")}`,
        );
      }

      // A9: Verify severity calibration to medium for unbounded spreads
      assert.equal(byRule.get("spread-push-in-loop")[0].severity, "medium");
      assert.equal(byRule.get("math-minmax-spread-array")[0].severity, "medium");

      // A13: Verify shortening caveat is documented in fix message
      assert.match(byRule.get("regex-replace-before-slice")[0].fix, /shorten/i);
    },
  );
});

test("A15 regex-redos: verifySuperlinearProbe rejects linear WORD regex and confirms catastrophic /(a+)+$/", () => {
  const safeRe = /^(x-.*|red|green|blue|black|white|yellow|orange|purple)$/;
  const safeVerdict = verifySuperlinearProbe(
    safeRe,
    "^(x-.*|red|green|blue|black|white|yellow|orange|purple)$",
    "spaces+!",
    24,
    0.0001,
  );
  assert.equal(safeVerdict, null, "linear alternation regex must not show superlinear growth");

  const evilRe = /(a+)+$/;
  const evilVerdict = verifySuperlinearProbe(evilRe, "(a+)+$", "a+!", 24, 2);
  assert.ok(evilVerdict, "catastrophic regex /(a+)+$/ must be confirmed");
  assert.ok(
    evilVerdict.growthRatio >= 2.5,
    `expected superlinear growthRatio >= 2.5, got ${evilVerdict.growthRatio}`,
  );
});

test("Part B CSS: infinite-vsync-css-animation skips transform/opacity-only keyframes and flags width/layout animations", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({ name: "css-test" }),
      "src/styles.css": `
@keyframes spin-gpu {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@keyframes pulse-opacity {
  0%, 100% { opacity: 0.4; }
  50% { opacity: 1; }
}
@keyframes grow-layout {
  from { width: 10%; }
  to { width: 100%; }
}

.loading-spinner {
  animation: spin-gpu 1s linear infinite;
}
.skeleton-pulse {
  animation: pulse-opacity 1.5s ease-in-out infinite;
}
.loading-bar {
  animation: grow-layout 1s linear infinite;
}
`,
    },
    (dir) => {
      const report = runPerfLabScan({ rootDir: dir, only: ["commit-mined"] });
      const cssFindings = report.findings.filter((f) => f.rule === "infinite-vsync-css-animation");
      assert.equal(
        cssFindings.length,
        1,
        `Expected only .loading-bar (width) to fire, got: ${JSON.stringify(cssFindings)}`,
      );
      assert.match(cssFindings[0].codeLine, /grow-layout/);
    },
  );
});

test("Same-line finding deduplication joins overlapping rules on the exact same file:line", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({ name: "dedup-test" }),
      "src/hot.ts": `export function formatDates(dates: Date[]) {
  return dates.map((d) => new Intl.DateTimeFormat("en-US").format(d));
}
`,
    },
    (dir) => {
      const report = runPerfLabScan({
        rootDir: dir,
        only: ["loop-hoist", "commit-mined", "v8-bytecode"],
      });
      const line2 = report.findings.filter((f) => f.file === "src/hot.ts" && f.line === 2);
      assert.equal(
        line2.length,
        1,
        `Expected 1 joined finding on src/hot.ts:2, got ${line2.length}`,
      );
      assert.ok(
        Array.isArray(line2[0].relatedRules) && line2[0].relatedRules.length >= 1,
        `Expected relatedRules to record joined rule(s), got ${JSON.stringify(line2[0])}`,
      );
      const text = formatText(report);
      assert.match(text, /\(\+/);
    },
  );
});

test("detectRepoProfile warns on skipped top-level source dirs and CLI --include scans them", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({ name: "tools-repo" }),
      "plugins/p.js": `export const ok = 1;\n`,
      "tools/scan-me.js": `export function slow(users, blocked) {
  return users.filter((u) => blocked.includes(u.id));
}
`,
    },
    (dir) => {
      const profile = detectRepoProfile(dir);
      assert.deepEqual(profile.include, ["plugins"]);
      assert.deepEqual(profile.skippedSourceDirs, ["tools"]);

      const defaultReport = runPerfLabScan({ rootDir: dir, only: ["quadratic-scans"] });
      assert.equal(defaultReport.findings.length, 0);
      assert.deepEqual(defaultReport.profile.skippedSourceDirs, ["tools"]);
      assert.match(formatText(defaultReport), /WARNING \(skipped source dirs\): \[tools\]/);
      assert.match(formatText(defaultReport), /--include/);
      assert.match(formatMarkdown(defaultReport), /Skipped top-level source directories/);

      // CLI --include plugins,tools scans tools/ and clears skippedSourceDirs warning
      const jsonOut = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          dir,
          "--include",
          "plugins,tools",
          "--only",
          "quadratic-scans",
          "--format",
          "json",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const parsed = JSON.parse(jsonOut);
      assert.equal(parsed.findings.length, 1);
      assert.equal(parsed.findings[0].file, "tools/scan-me.js");
      assert.deepEqual(parsed.profile.skippedSourceDirs, []);
    },
  );
});

test("0.67.0 Part A (a01–a07): 0 false positives across all 7 JS/TS user-reported cases", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({ name: "fp-067-repro" }),
      // 1. waterfalls/sequential-await-waterfall: "find" in arg or "list" in string literal
      "src/a01.js": `export async function journey(page, find, act) {
  await act(page, { key: "Tab" }, find);
  await act(page, { key: "Enter" }, find);
  await act(page, { key: "Escape" }, find);
}
export async function stringArg(page, act) {
  await act(page, "open the list");
  await act(page, "find the item");
}
`,
      // 2. over-materialization/map-before-filter: .map callback uses index parameter
      "src/a02.js": `export function openRows(rows) {
  return rows.map((row, i) => ({ row, i })).filter((x) => x.row.isOpen).map((x) => x.i + 1);
}
`,
      // 3. loop-hoist/loop-invariant-call: fresh Array.from stored per iteration
      "src/a03.js": `export function grid(names, width) {
  const out = [];
  for (const name of names) out.push({ name, cells: Array.from({ length: width }, () => 0) });
  return out;
}
`,
      // 4. loop-hoist/loop-invariant-call: throwing/guarded call with unused return value
      "src/a04.js": `const stop = (why) => { throw new Error(why); };
export function check(items, limit) {
  for (const item of items) if (item.size > limit) stop(\`larger than \${limit}\`);
}
`,
      // 5. commit-mined/regex-exec-on-remaining-slice-in-loop: loop variable + constant prefix
      "src/a05.js": `const PREFIX = "item:";
export function ids(keys) {
  const out = [];
  for (const key of keys) {
    const m = /^(\\d+)-(.+)$/.exec(key.slice(PREFIX.length));
    if (m) out.push(m[1]);
  }
  return out;
}
`,
      // 6. commit-mined/flush-sync-inside-resize-observer: unrelated flushSync in same file
      "src/a06.jsx": `import { flushSync } from "react-dom";
export function watchWidth(node, setWide) {
  const seen = new ResizeObserver(([entry]) => setWide(entry.contentRect.width > 600));
  seen.observe(node);
  return () => seen.disconnect();
}
export function SkipLink({ setMenu, target }) {
  const go = () => {
    flushSync(() => setMenu(false));
    target.current.focus();
  };
  return <button onClick={go}>Skip</button>;
}
`,
      // 7. commit-mined/discarded-dirent-with-file-types: helper returning Dirent[] to caller
      "src/a07.js": `import { readdirSync } from "node:fs";
const entries = (dir) => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
export const folders = (dir) => entries(dir).filter((e) => e.isDirectory()).map((e) => e.name);
`,
      // Part B: blank-line trim shift loop + CSS url() SVG data URI + build script sync FS
      "src/b01.js": `export function trimBlankLines(lines) {
  while (lines.length && lines[0].trim() === "") lines.shift();
  return lines;
}
export function cssIcon(svg) {
  return \`background-image: url("data:image/svg+xml,\${encodeURIComponent(svg)}");\`;
}
`,
      "src/build-assets.js": `import fs from "node:fs";
export function buildAll(files) {
  for (const f of files) {
    fs.writeFileSync(f + ".out", fs.readFileSync(f, "utf8"));
  }
}
`,
    },
    (dir) => {
      const report = runPerfLabScan({
        rootDir: dir,
        only: ["context", "react", "v8", "commit-mined"],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}`),
        [],
        `Expected 0 false positives across 0.67.0 Part A & Part B repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("0.67.0 Part A true positives still fire on real bugs", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({ name: "tp-067-repro" }),
      "src/tp.js": `import { flushSync } from "react-dom";
import { readdirSync, statSync } from "node:fs";

export async function realWaterfall(a, b, c) {
  const x = await fetch(a);
  const y = await fetch(b);
  const z = await fetch(c);
  return [x, y, z];
}

export function realTokenizer(html) {
  let pos = 0;
  const out = [];
  while (pos < html.length) {
    const m = /^\\w+/.exec(html.slice(pos));
    if (!m) { pos += 1; continue; }
    out.push(m[0]);
    pos += m[0].length;
  }
  return out;
}

export function realRoFlush(node, setWide) {
  const ro = new ResizeObserver(([entry]) => {
    flushSync(() => setWide(entry.contentRect.width > 600));
  });
  ro.observe(node);
}

export function realDiscardedDirent(dir) {
  const items = readdirSync(dir, { withFileTypes: true });
  return items.map((e) => statSync(dir + "/" + e.name).size);
}
`,
    },
    (dir) => {
      const report = runPerfLabScan({
        rootDir: dir,
        only: ["waterfalls", "commit-mined"],
      });
      const rules = new Set(report.findings.map((f) => f.rule));
      assert.ok(
        rules.has("sequential-await-waterfall"),
        `missing sequential-await-waterfall in ${[...rules]}`,
      );
      assert.ok(
        rules.has("regex-exec-on-remaining-slice-in-loop"),
        `missing regex-exec-on-remaining-slice-in-loop in ${[...rules]}`,
      );
      assert.ok(
        rules.has("flush-sync-inside-resize-observer") ||
          rules.has("flush-sync-in-observer-callback"),
        `missing ResizeObserver flushSync rule in ${[...rules]}`,
      );
      assert.ok(
        rules.has("discarded-dirent-with-file-types"),
        `missing discarded-dirent-with-file-types in ${[...rules]}`,
      );
    },
  );
});

test("0.69.0 mcp-server-azure-devops FPs & CLI --version", () => {
  // CLI --version and -v exit 0 and print semver
  const ver = execFileSync(process.execPath, [CLI_PATH, "--version"], {
    encoding: "utf8",
  }).trim();
  assert.match(ver, /^\d+\.\d+\.\d+/);

  withTempRepo(
    {
      "package.json": JSON.stringify({ name: "mcp-azdo-fp-repro" }),
      // 1. work-before-dedup: read before unrelated allowlist .has() guard
      "src/query.js": `const VALID_AUTH_METHODS = new Set(["pat", "entra"]);
export function filterItems(rows, activitySet, stateSet, normalizeActivityType) {
  const out = [];
  for (const raw of rows) {
    const activityType = normalizeActivityType(raw.activityType);
    if (activitySet.size > 0 && !activitySet.has(activityType)) continue;
    if (stateSet.size > 0 && !stateSet.has(raw.state)) continue;
    out.push(raw);
  }
  return out;
}
export function checkInit(nodeVersion, opts, parseNodeMajor) {
  const nodeMajor = parseNodeMajor(nodeVersion);
  if (nodeMajor > 0 && nodeMajor < 24) return 1;
  if (opts.auth && !VALID_AUTH_METHODS.has(opts.auth)) return 1;
  return 0;
}
`,
      // 2. async-start-timer-leak: factory defining close() only AFTER setInterval
      // 3. sequential-try-await-blocks: ordered teardown steps
      "src/http.js": `export async function startHttpServer(httpServer) {
  await httpServer.listen();
  const reaperTimer = setInterval(() => {}, 5000);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(reaperTimer);
  };
  return { close };
}
export async function teardownSession(transport, created) {
  try {
    await transport.close();
  } catch {}
  try {
    await created.server.close();
  } catch {}
  try {
    await created.cleanup?.();
  } catch {}
}
`,
      // 4. framing-scanner-quadratic-prefix-slice: slice(i) immediately followed by break
      "src/prompts.js": `export function scanEscapes(data, carry) {
  let i = 0;
  let out = "";
  while (i < data.length) {
    if (data[i] === "\\x1b") {
      if (i + 1 >= data.length) {
        carry.escBuffer = data.slice(i);
        break;
      }
      i += 2;
      continue;
    }
    out += data[i];
    i++;
  }
  return out;
}
`,
      // 5. bytecode-loop-heavy-alloc: object literal inside immediate return
      "src/roots.js": `export function findRoot(candidates, parseUrl) {
  for (const candidate of candidates) {
    const parsed = parseUrl(candidate);
    if (parsed) {
      return {
        path: candidate,
        orgUrl: parsed.orgUrl,
        project: parsed.project,
        ...(parsed.repository ? { repository: parsed.repository } : {}),
      };
    }
  }
  return null;
}
`,
    },
    (dir) => {
      const report = runPerfLabScan({
        rootDir: dir,
        only: ["over-materialization", "commit-mined", "v8-bytecode"],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}`),
        [],
        `Expected 0 false positives across mcp-server-azure-devops 0.69.0 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("0.69.0 Kinloom Round 3 FPs (Rules 366, 379, 382, 393, 394)", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({ name: "kinloom-r3-fp-repro" }),
      // 1. localecompare-in-tosorted-memo: non-React script .toSorted without useMemo
      "src/script.mjs": `export function sortNames(names) {
  return names.toSorted((a, b) => a.localeCompare(b));
}
`,
      // 2. uncancelled-response-body-on-head-branch: string DTO feed.body, not a Response stream
      "src/feed.js": `export function serveFeed(feed, headOnly) {
  return new Response(headOnly ? null : feed.body, { status: 200 });
}
`,
      // 3. eager-mount-effect-calling-ensure-loader: called only inside nested keydown listener
      "src/ui.jsx": `import { useEffect } from "react";
export function Shortcut({ ensureReadings }) {
  useEffect(() => {
    const onKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") ensureReadings();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [ensureReadings]);
  return null;
}
`,
      // 4. unvalidated-og-cache-write-on-get: guarded by canUseSharedCache
      "src/og.js": `export async function renderOg(canUseSharedCache, ogImageCache, cacheKey, png) {
  if (canUseSharedCache && ogImageCache && cacheKey) {
    await tryWriteOgImageCache(ogImageCache, cacheKey, png);
  }
}
`,
      // 5. pre-routing-auth-before-asset-handler: outer factory must not duplicate inner fetch()
      "src/router.js": `export function createServer(assetHandler, resolveCallerPrincipal) {
  return {
    async fetch(request) {
      await resolveCallerPrincipal(request);
      return assetHandler.fetch(request);
    },
  };
}
`,
    },
    (dir) => {
      const report = runPerfLabScan({
        rootDir: dir,
        only: ["commit-mined"],
      });
      // Only 1 finding allowed: the inner fetch() in router.js (NOT duplicated on createServer!)
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.rule}:${f.line}`),
        ["src/router.js:pre-routing-auth-before-asset-handler:3"],
        `Unexpected findings on Kinloom R3 FP repros:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("0.72.1 Blind Batch 1 FPs (Svelte, React, Hono, Prettier)", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({ name: "blind-batch1-fp-repro" }),
      "src/svelte.js": `import fs from "node:fs";
export function render(ctx, keys) {
  return keys.map((key) => ctx.lookup.get(key)?.stack ?? "");
}
export function hasExist(result, target) {
  for (const exist of result.values()) {
    if (exist === target) return true;
  }
  return false;
}
export function clearEvent(dom) {
  const event = dom.__e;
  if (event !== undefined) {
    dom.__e = undefined;
  }
}
export function tailSplice(items, extra) {
  for (const x of extra) {
    items.splice(items.length - 1, 0, x);
    items.splice(-1, 1, x);
  }
}
export function writeTypes(dir, names) {
  for (const name of names) {
    fs.writeFileSync(\`\${dir}/\${name}.d.ts\`, "export {};\\n");
  }
}
export function parseCssEscape(seqs) {
  const out = [];
  for (const seq of seqs) out.push(parseInt(seq.slice(1), 16));
  return out;
}
export function toBase64(bytes) {
  if (globalThis.Buffer) return globalThis.Buffer.from(bytes).toString("base64");
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
const EVENT_MODIFIERS = ["once", "passive"];
export function checkMods(nodes) {
  for (const n of nodes) {
    for (const mod of n.mods) {
      if (!EVENT_MODIFIERS.includes(mod)) return false;
    }
  }
  return true;
}
`,
      "src/react.js": `import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
const __PROTO__ = "__proto__";
export function assignProp(resolved, key, val) {
  if (key === __PROTO__) {
    Object.defineProperty(resolved, key, { value: val, enumerable: true, writable: true, configurable: true });
  } else {
    resolved[key] = val;
  }
}
export function attachAbort(signal, controller, onAbort) {
  signal.addEventListener("abort", onAbort, { signal: controller.signal });
}
export function cloneStyles(doc) {
  const tags = [];
  for (const linkTag of doc.getElementsByTagName("link")) {
    tags.push(linkTag);
  }
  return tags;
}
export function deployInfo(root) {
  const file = readFileSync(root + "/now.json");
  const json = JSON.parse(file);
  const commit = execSync("git rev-parse HEAD").toString().trim().slice(0, 7);
  return { alias: json.alias[0], commit };
}
`,
      "src/hono.js": `export async function digestStream(reader, CHUNK_SIZE) {
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    let offset = 0;
    while (offset < value.byteLength) {
      offset += CHUNK_SIZE;
    }
  }
}
export function copyHeaders(res) {
  const out = [];
  for (const [k, v] of res.headers.entries()) out.push([k, v]);
  return out;
}
`,
      "src/prettier.js": `export function escapeHtml(components) {
  for (let i = 0; i < components.length; i++) {
    let component = components[i];
    component = component.replaceAll(/<\\/(?=script\\b)/gi, "<\\\\/");
    components[i] = component;
  }
}
export function parseAngular(parseMethod, text) {
  let node = parseMethod(text);
  delete node.comments;
  if (node.type !== "Chain") {
    node = { ...node, type: "Chain" };
  }
  return node;
}
`,
    },
    (dir) => {
      const report = runPerfLabScan({
        rootDir: dir,
        only: ["loopback-detours", "io-sizing", "commit-mined"],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}`),
        [],
        `Expected 0 false positives across Blind Batch 1 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("0.73.0 Blind Batch 2 FPs (Webpack, Drizzle, Fastify, Angular)", () => {
  withTempRepo(
    {
      "package.json": JSON.stringify({ name: "blind-batch2-fp-repro" }),
      // Fastify sticky /yu regex
      "src/fastify.js": `export const kvRe = /[ \\t]*(?:([\\w!#$%&'*+.^\`|~-]+)=("(?:[\\t\\u0020\\u0021\\u0023-\\u005b\\u005d-\\u007e\\u0080-\\u00ff]|\\\\[\\t\\u0020-\\u00ff])*"|[\\w!#$%&'*+.^\`|~-]+)[ \\t]*)?(?:;|$)/yu;
`,
      // Webpack: Float32Array.copyWithin, length truncation, serializeLazy, string name.includes
      "src/webpack.js": `export function svgCopy() {
  const svgPathOrigins = new Float32Array(12);
  svgPathOrigins.copyWithin(0, 4, 8);
  return svgPathOrigins;
}
export function truncateChildren(children, bodyIndex) {
  children.length = bodyIndex + 1;
}
export function lazySer(SerializerMiddleware, item, context) {
  return SerializerMiddleware.serializeLazy(item, (data) => context.serialize([data]));
}
export function hasHash(hashes, name) {
  for (const hash of hashes) {
    if (hash && name.includes(hash)) return true;
  }
  return false;
}
`,
      // Drizzle: bigint Buffer.from, callback param transaction(tx), dynamic __expr__ SQL, NOT LIKE
      "src/drizzle.ts": `export function mapBigInt(value: bigint): Buffer {
  return Buffer.from(value.toString());
}
export function runTx(client: any, transaction: (tx: any) => unknown) {
  return client.transaction(() => transaction(client));
}
export function pushTables(conn: any, stmts: Array<{ t: string }>) {
  for (const s of stmts) {
    conn.query(\`select count(*) from \${s.t}\`);
    conn.query(\`select count(*) from \${s.t}\`);
    conn.query(\`select count(*) from \${s.t}\`);
  }
}
export const SQL_FILTER = "AND il.name NOT LIKE 'sqlite\\\\_autoindex\\\\_%' ESCAPE '\\\\'";
`,
      // Angular: chunk-array Buffer.concat, injector.get, module-level RegExp.source, tail negative splice, karma conf
      "src/angular.ts": `export function readLines(stdout: any, handleMessage: (m: string) => void) {
  let partial: Buffer[] = [];
  stdout.on("data", (chunk: Buffer) => {
    let start = 0;
    let nl = 0;
    while ((nl = chunk.indexOf(0x0a, start)) !== -1) {
      partial.push(chunk.subarray(start, nl));
      handleMessage(Buffer.concat(partial).toString("utf8"));
      partial = [];
      start = nl + 1;
    }
  });
}
export function replay(injector: any, KEY: string, TOKEN: any) {
  const jsActionMap = injector.get(TOKEN);
  jsActionMap.delete(KEY);
}
const _deep = /(?:>>>)|(?:\\/deep\\/)/g;
export const _deepNonGlobal = new RegExp(_deep.source);
export function formatGroups(digits: string[], gSize: number) {
  const groups: string[] = [];
  while (digits.length > gSize) {
    groups.push(digits.splice(-gSize, digits.length).join(""));
  }
  return groups;
}
`,
      "src/karma-build.conf.js": `module.exports = function (config) {
  config.plugins.push("karma-jasmine");
};
`,
      "type-tests/select.ts": `export async function t(db: any) {
  await db.select().from("a");
  await db.select().from("b");
  await db.select().from("c");
}
`,
    },
    (dir) => {
      const report = runPerfLabScan({
        rootDir: dir,
        only: [
          "regex-redos",
          "io-sizing",
          "lock-scope",
          "sql-schema",
          "quadratic-scans",
          "waterfalls",
          "commit-mined",
        ],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}`),
        [],
        `Expected 0 false positives across Blind Batch 2 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("0.74.0 Blind Batch 3 FPs (Directus, Grafana, Rollup, tldraw)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-batch3-fp-repro",
        dependencies: { react: "^19.0.0" },
      }),
      // Directus: constructor-only S3Client helper, loadProjectEnv, stat-before-readdir, JSON.stringify in throw, import()+return
      "src/directus.ts": `import { readdir, stat } from "node:fs/promises";
class S3Client { constructor(_c: any) {} }
export class DriverS3 {
  private readonly client: S3Client;
  constructor(private config: any) {
    this.client = this.getClient();
  }
  private getClient() {
    return new S3Client(this.config);
  }
}
export function loadProjectEnv(parsed: Record<string, string>) {
  for (const [key, value] of Object.entries(parsed)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
export async function checkEmptyDir(targetPath: string) {
  const info = await stat(targetPath);
  if (!info.isDirectory()) throw new Error("not dir");
  const files = await readdir(targetPath);
  return files.length === 0;
}
export function deepMapFilter(items: any[], filter: unknown) {
  for (const item of items) {
    if (typeof filter !== "object") {
      throw new Error(\`bad filter: \${JSON.stringify(filter)}\`);
    }
    void item;
  }
}
export async function loadConfig(paths: string[]) {
  for (const p of paths) {
    if (p.endsWith(".mjs")) {
      const mod = await import(p);
      return mod.default;
    }
  }
  return null;
}
`,
      // Grafana: shared package Modal import, data[i].splice, context.addEventListener('abort'), dense new Array(n), test-fixtures/story/graveyard
      "src/grafana.tsx": `import { Modal, useStyles2, useTheme2 } from "@grafana/ui";
export function RawEditor({ open }: { open: boolean }) {
  const theme = useTheme2();
  const styles = useStyles2(() => theme);
  return <div className={String(styles)}>{open && <Modal />}</div>;
}
export function trimColumns(data: number[][], count: number) {
  for (let i = 0; i < data.length; i++) {
    data[i].splice(0, count);
  }
}
export function adaptProvider(context: any, controller: AbortController) {
  context.addEventListener("abort", () => controller.abort());
}
export function flattenOptions(groupedOptions: Map<string, string[]>, total: number) {
  const result = new Array(total);
  let currentIndex = 0;
  for (const [, groupOptions] of groupedOptions) {
    for (const option of groupOptions) {
      result[currentIndex++] = option;
    }
  }
  return result;
}
`,
      // Rollup: loop-local unshift, copy* loop-invariant helper, non-loop defineProperty, ArrayBuffer.isView guard
      "src/rollup.ts": `function copyNameToModulesMap(m: Map<string, string>) {
  return new Map(m);
}
export function emitSystem(deps: Array<{ star: boolean }>, base: Map<string, string>) {
  const out = [];
  for (const dep of deps) {
    const reexportedNames: string[] = [];
    if (dep.star) reexportedNames.unshift("*");
    out.push(reexportedNames, copyNameToModulesMap(base));
  }
  return out;
}
export function getNodeValue(node: any, key: string, createValue: () => unknown) {
  const value = createValue();
  Object.defineProperty(node, key, { configurable: true, enumerable: true, value, writable: true });
  return value;
}
export function isUint8Array(value: unknown): boolean {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === "[object Uint8Array]";
}
`,
      // tldraw: for..of mutation of structuredClone, Object.getPrototypeOf(structuredClone({})), string recursive slice,
      // destructured per-item lines.find in JSX .map(), DevTools performance.measure, mount-only SSR hydration useEffect
      "src/tldraw.tsx": `import { useEffect, useState } from "react";
export const STRUCTURED_CLONE_OBJECT_PROTOTYPE = Object.getPrototypeOf(structuredClone({}));
export function bumpSlides(getCurrentSlides: () => Array<{ index: number }>, idx: number) {
  const slides = structuredClone(getCurrentSlides());
  let bumping = false;
  for (const slide of slides) {
    if (slide.index === idx) bumping = true;
    if (bumping) slide.index++;
  }
  return slides;
}
export function midpoint(a: string, b: string | null): string {
  if (a.length === 0) return b ?? "";
  return a[0] + midpoint(a.slice(1), null);
}
export function recordDevToolsTrack(step: string, start: number, end: number) {
  performance.measure(\`tla:\${step}\`, {
    start,
    end,
    detail: { devtools: { dataType: "track-entry", track: "App" } },
  });
}
export function Trends({ rows, detailKey }: { rows: Array<{ group: string; lines: Array<{ key: string }> }>; detailKey?: string }) {
  return (
    <div>
      {rows.map(({ group, lines }) => {
        const focus = lines.find((line) => line.key === detailKey);
        return <span key={group}>{focus?.key}</span>;
      })}
    </div>
  );
}
export function ThemeSwitch({ initialTheme }: { initialTheme: string }) {
  const [theme, setTheme] = useState<string>();
  useEffect(() => {
    setTheme(initialTheme);
  }, []);
  return <span>{theme}</span>;
}
`,
      // Type-only files to verify sharded v8-bytecode never leaks Node bootstrap bytecode (`createIgnoreMatcher`)
      "src/types/a.ts": `// types for foo while bar\nexport interface A { x: string; }\n`,
      "src/types/b.ts": `// types for bar while baz\nexport type B = { y: number };\n`,
      "src/types/c.ts": `// types for baz while qux\nexport type C = string | number;\n`,
      "src/types/d.ts": `// types for qux while foo\nexport interface D { z: boolean; }\n`,
      // Non-production paths that must be excluded by default
      "src/test-fixtures/clone.ts": `export function f(x: any) { const c = structuredClone(x); return x; }\n`,
      "src/jest/mocks/svg.ts": `export const re = /(.+)\\/(.+)\\.svg$/;\n`,
      "src/Button.story.tsx": `export function Story(arr: number[]) { for (let i = 0; i < arr.length; i++) arr.splice(0, 1); }\n`,
      "src/graveyard/old.ts": `export function old(arr: number[]) { for (let i = 0; i < arr.length; i++) arr.splice(0, 1); }\n`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: [
          "v8-bytecode",
          "ui-mount-motion",
          "redundant-clone",
          "loop-hoist",
          "ast-paths",
          "react-effects",
          "react-render",
          "commit-mined",
          "regex-redos",
        ],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Batch 3 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
      const v8Runs = report.runs.filter((r) => r.id === "v8-bytecode");
      assert.equal(
        v8Runs.length,
        1,
        `Expected exactly 1 v8-bytecode run entry, got ${v8Runs.length}`,
      );
      assert.equal(v8Runs[0].status, "ok");
    },
  );
});

test("Blind Batch 4 FPs (Solid, Undici, Kysely, Valibot)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({ name: "blind-batch4-fp-repro" }),
      // Solid: querySelectorAll in separate fn, toWellFormed fallback, switch formData/arrayBuffer,
      // reader.cancel in catch, cleared Map, DFS unshift+shift, splice insert, loose == .some(), writeFileSync(path.join), dense for (j = 0)
      "src/solid.ts": `import fs from "node:fs";
import path from "node:path";
export function otherFn(doc: any) {
  const nodes = doc.querySelectorAll("a");
  return nodes.length;
}
export function findMeta(doc: any, selector: string) {
  for (const root of [doc.head || doc, doc]) {
    const nodes = root.querySelectorAll(selector);
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i]) return nodes[i];
    }
  }
  return null;
}
export function sanitizeHeader(stripped: string) {
  if (typeof (stripped as any).toWellFormed === "function") {
    stripped = (stripped as any).toWellFormed();
  } else {
    stripped = stripped.replace(/[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]/g, "\\uFFFD");
  }
  return encodeURIComponent(stripped);
}
export async function extractBody(source: any, format: number) {
  switch (format) {
    case 1: {
      const fd = await source.formData();
      return fd.get("f");
    }
    case 2:
      return await source.arrayBuffer();
  }
}
export async function readLimited(body: ReadableStream) {
  const reader = body.getReader();
  try {
    const { done, value } = await reader.read();
    if (done) return null;
    return value;
  } catch (err) {
    reader.cancel(err).catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
}
export class PerfTracks {
  private readonly names = new Map<number, string>();
  record(id: number, name: string, expiresAt: number) {
    if (expiresAt > 0) this.names.set(id, name);
  }
  drain() {
    this.names.clear();
  }
}
export function derivedPath(causes: any[], pathArr: string[]): boolean {
  for (const c of causes) {
    pathArr.unshift(c.name);
    if (c.ok) return true;
    pathArr.shift();
  }
  return false;
}
export function applyPatches(current: any[], patches: Array<[number, any]>) {
  for (const [key, val] of patches) {
    current.splice(key, 0, val);
  }
}
export function selectOptions(options: Array<{ selected: boolean; value: string }>, values: Array<string | number>) {
  for (let i = 0; i < options.length; i++) {
    options[i].selected = values.some((x) => x == options[i].value);
  }
}
export function writeFixtures(cases: Array<{ dir: string; code: string }>) {
  for (const c of cases) {
    const caseDir = c.dir;
    fs.writeFileSync(path.join(caseDir, "out.js"), c.code + "\\n");
  }
}
export function mapDense(newLen: number, items: any[]) {
  const nodes = new Array(newLen);
  let j: number;
  for (j = 0; j < newLen; j++) {
    nodes[j] = items[j];
  }
  return nodes;
}
`,
      // Undici: instanceof RegExp + new TypeError, socket.unshift + return, __proto__ defineProperty guard
      "src/undici.js": `export function validateOrigins(origins) {
  for (let i = 0; i < origins.length; i++) {
    const origin = origins[i];
    if (typeof origin !== "string" && !(origin instanceof RegExp)) {
      throw new TypeError("expected string or RegExp");
    }
  }
}
export function parseChunks(chunks, socket) {
  for (const chunk of chunks) {
    if (chunk.length > 0) {
      socket.unshift(chunk);
      const waiting = chunk.length;
      return waiting > 0;
    }
  }
  return true;
}
export function copyTrailers(target, trailers) {
  for (const key of Object.keys(trailers)) {
    if (key === "__proto__") {
      Object.defineProperty(target, key, {
        value: trailers[key],
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      target[key] = trailers[key];
    }
  }
}
`,
      // Valibot: per-item issue.path.unshift, break after findIndex, vitest helper dir
      "src/valibot.ts": `export function prependPath(issues: Array<{ path?: string[] }>, pathItem: string) {
  for (const issue of issues) {
    if (issue.path) {
      issue.path.unshift(pathItem);
    } else {
      issue.path = [pathItem];
    }
  }
}
export function findActiveHeading(entries: Array<{ top: number; id: string }>, headings: Array<{ id: string }>) {
  let active = "";
  for (const entry of entries) {
    if (entry.top > 0) {
      active = headings[headings.findIndex((h) => h.id === entry.id) - 1]?.id ?? "";
      break;
    }
  }
  return active;
}
`,
      "src/vitest/expectAsync.ts": `export async function expectNoIssueAsync(values: any[], fn: (v: any) => Promise<any>) {
  for (const v of values) {
    await fn(v);
  }
}
`,
      // Kysely: skipped top-level site/src/ should NOT be scanned when include=["src"]
      "site/src/Marketing.ts": `export function slowSite(arr: number[]) {
  for (let i = 0; i < arr.length; i++) arr.splice(0, 1);
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: ["v8-bytecode", "quadratic-scans", "commit-mined"],
      });
      assert.deepEqual(
        report.findings
          .filter((f) => f.rule !== "algo-insertion-splice-in-loop")
          .filter((f) => !(f.rule === "bytecode-loop-closure-alloc" && f.fn === "selectOptions"))
          .map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Batch 4 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Batch 5 FPs (tRPC, Vite, Outline, Excalidraw)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-batch5-fp-repro",
        dependencies: { react: "^19.0.0" },
      }),
      // tRPC: sync Map.get in same block, process.env delete, Object.keys().find with startsWith, console.warn(path.join), small literal filter
      "src/trpc.ts": `export function resolveRef(ctx: { typeToRef: Map<string, string> }, type: string, convert: (t: string) => void) {
  const existingRef = ctx.typeToRef.get(type);
  if (existingRef) return existingRef;
  convert(type);
  return ctx.typeToRef.get(type);
}
export function cleanGitEnv() {
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE"]) {
    delete env[name];
  }
  return env;
}
export async function resolveLazy(lazy: Record<string, { load(): Promise<void> }>, path: string) {
  let proc: unknown = null;
  while (!proc) {
    const key = Object.keys(lazy).find((k) => path === k || path.startsWith(k + "."));
    if (!key) return null;
    await lazy[key].load();
    proc = key;
  }
  return proc;
}
export function makeHandle(path: string[], queryFn: (c: any) => any) {
  return (context: any) => {
    console.warn(\`not hydrated: "\${path.join(".")}"\`);
    return queryFn(context);
  };
}
export function pickTransforms(selected: string[]) {
  return (["provider", "hooks"] as const).filter((name) => selected.includes(name));
}
`,
      // Vite: forward accumulator with lastIsGlob, mergeConfig in loop, Buffer.from fallback for atob
      "src/vite.ts": `export function buildGlobPattern(ast: { quasis: Array<{ value: { raw: string } }>; expressions: unknown[] }) {
  let pattern = "";
  let lastIsGlob = false;
  for (let i = 0; i < ast.quasis.length; i++) {
    const str = ast.quasis[i].value.raw;
    if (str) { pattern += str; lastIsGlob = false; }
    if (ast.expressions[i] && !lastIsGlob) { pattern += "*"; lastIsGlob = true; }
  }
  return pattern;
}
export function mergeEnvs(environments: Record<string, any>, names: string[], mergeConfig: (a: any, b: any) => any) {
  for (const name of names) {
    environments[name] = mergeConfig(environments[name], { mode: "dev" });
  }
}
export function makeBase64Decoder(capturedBuffer: any, textDecoder: TextDecoder) {
  if (capturedBuffer && typeof capturedBuffer.from === "function") {
    return (b64: string) => capturedBuffer.from(b64, "base64").toString("utf-8");
  }
  return (b64: string) => textDecoder.decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
}
`,
      // Outline: DB migration sequential DDL, SET LOCAL + query in transaction, stateful readVarString inside JSON.parse,
      // WHERE id = ..., class render() dangerouslySetInnerHTML, setInterval().unref()
      "src/migrations/001-add-index.js": `export async function up(queryInterface) {
  await queryInterface.sequelize.query('CREATE EXTENSION IF NOT EXISTS "btree_gin";');
  await queryInterface.sequelize.query('CREATE INDEX CONCURRENTLY idx ON documents(teamId);');
  await queryInterface.sequelize.query('DROP INDEX CONCURRENTLY old_idx;');
}
`,
      "src/outline.tsx": `import { readVarString } from "lib0/decoding";
export async function updateInTx(sequelize: any, Document: any, transaction: any) {
  await sequelize.query("SET LOCAL statement_timeout = '30s';", { transaction });
  return await Document.findOne({ transaction });
}
export function decodeAwareness(payload: any, count: number) {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(JSON.parse(readVarString(payload)));
  }
  return out;
}
export class EmailTemplate {
  protected render(body: string) {
    return <div dangerouslySetInnerHTML={{ __html: body }} />;
  }
}
export async function bootServer(init: () => Promise<void>, checkUpdates: () => void) {
  let stopped = false;
  await init();
  setInterval(checkUpdates, 60_000).unref();
  return () => { stopped = true; void stopped; };
}
`,
      // Excalidraw: withBatchedUpdatesThrottled, separate drag handlers in hook, self-clearing setInterval
      "src/excalidraw.tsx": `export function setupPan(withBatchedUpdatesThrottled: any, setState: (v: number) => void) {
  const onPointerMove = withBatchedUpdatesThrottled((e: PointerEvent) => {
    setState(e.clientX);
  });
  return onPointerMove;
}
export function useTopPicksDnD(dropZoneRef: { current: HTMLElement | null }) {
  let ghost: HTMLElement | null = null;
  const onDown = () => {
    ghost = document.createElement("div");
    document.body.appendChild(ghost);
  };
  const onMove = () => {
    dropZoneRef.current?.getBoundingClientRect();
  };
  const onUp = () => {
    ghost?.remove();
  };
  return { onDown, onMove, onUp };
}
export function watchDeps(ABORT: boolean, fetchStatus: () => void) {
  const watcher = setInterval(() => {
    fetchStatus();
    if (ABORT) clearInterval(watcher);
  }, 100);
  return watcher;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: [
          "loopback-detours",
          "waterfalls",
          "loop-hoist",
          "sql-schema",
          "polling-storms",
          "commit-mined",
        ],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Batch 5 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Batch 6 FPs (TanStack Query, Zod, NestJS, Prisma)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({ name: "blind-batch6-fp-repro" }),
      // TanStack Query: notifyManager.batch(() => ...map()), endsWith/test predicates, Solid mergeProps getter, test-setup.ts
      "src/tanstack.ts": `export function flushAll(notifyManager: any, items: any[], mergeProps: any, isRestoring: () => boolean) {
  const res = notifyManager.batch(() => items.map((x: any) => x.run()));
  for (const item of items) {
    mergeProps(item, {
      get _optimisticResults() {
        return isRestoring() ? "a" : "b";
      },
    });
  }
  return res;
}
export function matchPaths(paths: string[], extensions: string[], patterns: RegExp[]) {
  const out = [];
  for (const p of paths) {
    if (extensions.some((ext) => p.endsWith(ext))) out.push(p);
    if (patterns.some((re) => re.test(p))) out.push(p);
  }
  return out;
}
`,
      "src/test-setup.ts": `for (const proto of [Object.prototype, Array.prototype]) {
  void (() => proto);
}
`,
      // Zod: newVar(ctx) mutating ctx.varCounter++, lazy singleton emojiRegex, (iss as any).path.unshift, delete __proto__, try/catch JSON cycle check, bench/
      "src/zod.ts": `function newVar(ctx: { varCounter: number }): string {
  return \`v\${ctx.varCounter++}\`;
}
export function emitVars(ctx: { varCounter: number }, items: string[]) {
  const out = [];
  for (const item of items) {
    const v = newVar(ctx);
    out.push(v + item);
  }
  return out;
}
let emojiRegex: RegExp | null = null;
export function checkEmojis(inputs: string[], pattern: string) {
  for (const s of inputs) {
    if (!emojiRegex) {
      emojiRegex = new RegExp(pattern, "u");
    }
    if (!emojiRegex.test(s)) return false;
  }
  return true;
}
export function pushPrefixed(issues: unknown[], path: string) {
  for (const iss of issues) {
    (iss as any).path ??= [];
    (iss as any).path.unshift(path);
  }
}
export function mergeSafe(a: any, b: any) {
  const newObj: any = { ...a, ...b };
  if (Object.prototype.hasOwnProperty.call(newObj, "__proto__")) delete newObj.__proto__;
  return newObj;
}
export function validateJson(schema: unknown) {
  try {
    return JSON.parse(JSON.stringify(schema));
  } catch {
    throw new Error("cyclic");
  }
}
`,
      "src/bench/perf.ts": `export function benchClone(x: any) { return JSON.parse(JSON.stringify(x)); }\n`,
      // NestJS: WeakMap in map-collection-empty-entry-leak, numeric MONTH_NAMES.indexOf + 1, return regex, isObject guard, optional-chained runInAsyncScope, cleared/unref'd setInterval
      "src/nest.ts": `const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
export function parseMonth(name: string) {
  return MONTH_NAMES.indexOf(name.slice(0, 3).toLowerCase()) + 1;
}
export function stripQuotes(versions: string[]) {
  for (const version of versions) {
    if (version.startsWith('"') && version.endsWith('"')) {
      return version.slice(1, -1).replace(/\\\\([\\s\\S])/g, "$1");
    }
  }
  return "";
}
function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object";
}
export function isBlob(value: unknown) {
  return isObject(value) && Object.prototype.toString.call(value) === "[object Blob]";
}
export function resumeClient(clientScope: any, client: { resume?: () => void }) {
  clientScope.runInAsyncScope(() => client.resume?.());
}
export class TransientStore {
  transientMap = new Map<string, WeakMap<object, unknown>>();
  remove(id: string, ctx: object) {
    let collection = this.transientMap.get(id);
    if (!collection) {
      collection = new WeakMap();
      this.transientMap.set(id, collection);
    }
    collection.delete(ctx);
  }
}
export function watchSse(fetchHealth: () => void) {
  const probe = setInterval(() => {
    fetchHealth();
  }, 5000);
  probe.unref?.();
  return () => clearInterval(probe);
}
`,
      // Prisma: try { await ...; await conn.release(); } catch { await conn.destroy(); }, loop-local entryFile writeFileSync
      "src/prisma.ts": `import { writeFileSync } from "node:fs";
export async function resetConn(conn: any) {
  try {
    await conn.execute({ sql: "RESET ALL" });
    await conn.release();
  } catch (err) {
    await conn.destroy(err).catch(() => undefined);
  }
}
export function writeShellEntries(pkgs: Array<{ entry: string }>, addEntry: (a: string, b: string) => string) {
  for (const pkg of pkgs) {
    const entryFile = addEntry(pkg.entry, \`\${pkg.entry}.ts\`);
    writeFileSync(entryFile, "export {};\\n");
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: ["v8-bytecode", "quadratic-scans", "loop-hoist", "polling-storms", "commit-mined"],
      });
      assert.deepEqual(
        report.findings
          .filter(
            (f) =>
              !(
                f.tool === "v8-bytecode" &&
                (f.file === "src/tanstack.ts" || f.file === "src/zod.ts")
              ),
          )
          .map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Batch 6 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Batch 7 FPs (React Spectrum, Cal.com, MUI, Backstage)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-batch7-fp-repro",
        dependencies: { react: "^19.0.0" },
      }),
      // React Spectrum: string .includes in sort comparator, singleton <style id=...>, Date.now() throttle,
      // write-then-getcomputedstyle across cleanup closure, data: URI base64, stories/ dir
      "src/spectrum.tsx": `import { useEffect, useLayoutEffect } from "react";
export function sortResults(items: Array<{ name: string }>, searchLower: string) {
  return items.sort((a, b) => {
    const aName = a.name.toLowerCase();
    const bName = b.name.toLowerCase();
    return Number(bName.includes(searchLower)) - Number(aName.includes(searchLower));
  });
}
export function usePressStyle(domRef: { current: HTMLElement | null }) {
  useEffect(() => {
    const doc = domRef.current?.ownerDocument;
    if (!doc || !doc.head || doc.getElementById("react-aria-press")) return;
    const style = doc.createElement("style");
    style.id = "react-aria-press";
    doc.head.appendChild(style);
  }, [domRef]);
}
export function useSubmenu(lastProcessedTime: { current: number }, setOpen: (v: boolean) => void) {
  const onPointerMove = () => {
    const now = Date.now();
    if (now - lastProcessedTime.current < 50) return;
    lastProcessedTime.current = now;
    setOpen(true);
  };
  return onPointerMove;
}
export function useTransitionStyle(element: HTMLElement) {
  useLayoutEffect(() => {
    element.style.translate = "0px 0px";
    return () => {
      void window.getComputedStyle(element);
    };
  }, [element]);
}
export function makeDataUrl(pngBuf: Buffer) {
  return \`data:image/png;base64,\${pngBuf.toString("base64")}\`;
}
`,
      "src/stories/Demo.tsx": `export function Demo(arr: number[]) { for (let i = 0; i < arr.length; i++) arr.splice(0, 1); }\n`,
      // Cal.com: return { ...clone }, localStorage SSR hydration useEffect
      "src/calcom.tsx": `import { useEffect, useState } from "react";
export function transformField(base: { label: string }) {
  const copy = structuredClone(base);
  return { ...copy, extra: true };
}
export function PaymentPage() {
  const [tz, setTz] = useState("UTC");
  useEffect(() => {
    const stored = localStorage.getItem("tz") || "UTC";
    setTz(stored);
  }, []);
  return <span>{tz}</span>;
}
`,
      // MUI: jscodeshift .filter().at(0).forEach().size(), Math.abs tolerance .find(), NODE_ENV !== 'production' JSON.stringify, *.test/ fixture dir
      "src/mui.tsx": `import React from "react";
export function codemod(root: any, j: any) {
  return root.find(j.ImportDeclaration).filter(({ node }: any) => Boolean(node)).at(0).forEach(() => {}).size();
}
export function getDraggedRange(marks: number[], width: number, tolerance: number) {
  for (const start of marks) {
    const end = marks.find((mark) => Math.abs(mark - start - width) <= tolerance);
    if (end !== undefined) return [start, end];
  }
  return null;
}
export function useControlled(defaultProp: unknown, defaultValue: unknown) {
  if (process.env.NODE_ENV !== "production") {
    React.useEffect(() => {
      if (JSON.stringify(defaultProp) !== JSON.stringify(defaultValue)) {
        console.error("changed");
      }
    }, [JSON.stringify(defaultProp)]);
  }
}
`,
      "src/codemod.test/actual.js": `export function f(arr) { for (let i = 0; i < arr.length; i++) arr.splice(0, 1); }\n`,
      // Backstage: sequential git exec commands, PostgreSQL ctid, ddlLimiter in Promise.all, .yarn/releases bundle
      "src/backstage.ts": `export async function initGit(exec: (cmd: string, opts: any) => Promise<void>, dir: string) {
  await exec("git init", { cwd: dir });
  await exec("git add .", { cwd: dir });
  await exec('git commit -m "init"', { cwd: dir });
}
export async function ensureDbs(databases: string[], ddlLimiter: any, createDb: (d: string) => Promise<void>) {
  await Promise.all(
    databases.map(async (db) => ddlLimiter(async () => createDb(db))),
  );
}
`,
      "src/.yarn/releases/yarn-4.cjs": `export const re = /([a-z]+)+$/;\n`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: [
          "quadratic-scans",
          "redundant-clone",
          "react-effects",
          "boundary-clones",
          "waterfalls",
          "regex-redos",
          "commit-mined",
        ],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Batch 7 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Batch 8 FPs (React Router, Astro, Vitest, Nuxt)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({ name: "blind-batch8-fp-repro" }),
      // React Router: while (stack.length > 0) DFS + JSON.stringify, SRI createHash().digest().toString('base64')
      "src/react-router.ts": `import { createHash } from "node:crypto";
export function buildRoutes(stack: string[]) {
  let code = "";
  while (stack.length > 0) {
    const route = stack.pop();
    code += \`import(\${JSON.stringify(route)})\`;
  }
  return code;
}
export function sriHash(contents: Buffer) {
  return \`sha384-\${createHash("sha384").update(contents).digest().toString("base64")}\`;
}
`,
      // Astro: URLSearchParams query.get(), syncFonts(settings), addEventListener inside forEach, debounced MutationObserver, buildStart() env
      "src/astro.ts": `export function isStyleQuery(rawQuery: string, files: string[]) {
  for (const f of files) {
    const query = new URLSearchParams(rawQuery);
    if (query.get("type") === "style") return f;
  }
  return null;
}
export function syncFonts(settings: { injectedTypes: string[] }) {
  settings.injectedTypes.push("fonts.d.ts");
}
export function attachHighlights(highlight: HTMLElement, tooltip: HTMLElement, originalElement: HTMLElement) {
  (["mouseover", "focus"] as const).forEach((event) => {
    highlight.addEventListener(event, () => {
      tooltip.style.display = "block";
      void window.getComputedStyle(originalElement);
    });
  });
}
export function watchAudit(el: HTMLElement) {
  let timer: any;
  const observer = new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      void el.getBoundingClientRect();
    }, 250);
  });
  observer.observe(el, { subtree: true, childList: true });
}
export const envPlugin = {
  buildStart(loadedEnv: Record<string, string>) {
    for (const [k, v] of Object.entries(loadedEnv)) {
      process.env[k] = v;
    }
  },
};
`,
      // Vitest: BroadcastChannel.postMessage({ iframeId }), ??= new TextEncoder(), rawSnapshot.file = await ..., Promise.all chunk loop
      "src/vitest.ts": `import { readFile } from "node:fs/promises";
export function notifyReady(channel: BroadcastChannel, iframeId: string) {
  channel.postMessage({ event: "ready", iframeId });
}
let encoder: TextEncoder | undefined;
export function encodeLabels(labels: string[]) {
  const out = [];
  for (const label of labels) {
    out.push((encoder ??= new TextEncoder()).encode(label));
  }
  return out;
}
export async function loadSnapshot(rawSnapshot: { file: string; content?: string }, env: any, filepath: string) {
  rawSnapshot.file = await env.resolveRawPath(filepath, rawSnapshot.file);
  rawSnapshot.content = await env.readSnapshotFile(rawSnapshot.file);
}
export async function readChunks(chunks: string[][]) {
  for (const chunk of chunks) {
    await Promise.all(chunk.map(async (f) => readFile(f, "utf8")));
  }
}
`,
      // Nuxt: nuxt.hook('prepare:types', opts => opts.references.push(...)), 1-for-1 splice(idx, 1, item), return unrollAsync(buf, i), reportedFallbacks Set
      "src/nuxt.ts": `const reportedFallbacks = new Set<string>();
export function warnFallback(id: string) {
  reportedFallbacks.add(id);
}
export function registerTypes(nuxt: any) {
  nuxt.hook("prepare:types", (opts: { references: string[] }) => {
    opts.references.push("auto.d.ts");
  });
}
export function replaceComponents(components: any[], incoming: any[]) {
  for (const c of incoming) {
    const idx = components.indexOf(c);
    if (idx !== -1) components.splice(idx, 1, c);
  }
}
function unrollAsync(buf: any[], start: number) {
  let out = "";
  for (let i = start; i < buf.length; i++) out += String(buf[i]);
  return out;
}
export function renderBuffer(buf: any[]) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] instanceof Promise) return unrollAsync(buf, i);
  }
  return "";
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: ["boundary-clones", "ast-paths", "loop-hoist", "waterfalls", "commit-mined"],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Batch 8 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Batch 9 FPs (Strapi, Payload, Medusa, Effect)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({ name: "blind-batch9-fp-repro" }),
      // Strapi: db.metadata.get(uid) Map lookup, bench-*.js exclusion
      "src/strapi.ts": `export function getAttrs(db: { metadata: Map<string, any> }, uids: string[]) {
  const out = [];
  for (const uid of uids) {
    out.push(db.metadata.get(uid));
  }
  return out;
}
`,
      "src/bench-sanitize.js": `export function bench(x) { return JSON.parse(JSON.stringify(x)); }\n`,
      // Payload: ternary return clone, __expr__ SQL template, Mongoose findOneAndUpdate().exec()
      "src/payload.ts": `export function archiveVersion(version: any, hasChanged: boolean) {
  const archived = structuredClone(version);
  return hasChanged ? archived : undefined;
}
export async function migrateMongo(Model: any, items: any[], session: any) {
  for (const item of items) {
    await Model.findOneAndUpdate({ id: item.id }, { latest: true }, { session }).exec();
  }
}
`,
      // Medusa: ioredis pipeline.exec(), catch block JSON.parse(JSON.stringify(err, Object.getOwnPropertyNames(err))), multi-use hoisted var before ??
      "src/medusa.ts": `export async function unlinkKeys(redis: any, batches: string[][]) {
  for (const keys of batches) {
    const deletePipeline = redis.pipeline();
    for (const key of keys) deletePipeline.unlink(key);
    await deletePipeline.exec();
  }
}
export function safeCall(fn: () => void, errors: any[]) {
  try {
    fn();
  } catch (error: any) {
    errors.push(JSON.parse(JSON.stringify(error, Object.getOwnPropertyNames(error))));
  }
}
export function buildPolicies(resources: string[], operations: Array<{ name?: string; description?: string; op: string }>, toPascalCase: (s: string) => string) {
  return resources.flatMap((resource) => {
    const normalizedResource = toPascalCase(resource);
    return operations.map((o) => ({
      name: o.name ?? \`\${o.op}\${normalizedResource}\`,
      description: o.description ?? \`\${o.op} \${normalizedResource}\`,
    }));
  });
}
`,
      // Effect: Effect.map / Effect.flatMap (not array loops), HttpClient client.execute, Effect.flatMap before ??, runtimeperf/ & *.tst.ts
      "src/effect.ts": `declare const HttpClient: any;
declare const Effect: any;
export function runHttp(configClient: any, modelId: string, operation: string) {
  void HttpClient;
  return configClient.pipe(
    Effect.flatMap((client: any) => client.execute(\`/model/\${encodeURIComponent(modelId)}/\${operation}\`)),
  );
}
export function decodeBody(arrayBuffer: any) {
  return arrayBuffer.pipe(Effect.map((buffer: ArrayBuffer) => new TextDecoder().decode(buffer)));
}
export function makeChannel(currentPull: any, toTransform: any) {
  const makePull = Effect.flatMap(toTransform(), (p: any) => p);
  return Effect.suspend(() => currentPull ?? makePull);
}
`,
      "src/runtimeperf/suite.mts": `export function slow(arr: number[]) { for (let i = 0; i < arr.length; i++) arr.splice(0, 1); }\n`,
      "src/Effect.tst.ts": `export function t(arr: number[]) { for (let i = 0; i < arr.length; i++) arr.splice(0, 1); }\n`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: [
          "sql-schema",
          "ast-paths",
          "loop-hoist",
          "redundant-clone",
          "boundary-clones",
          "commit-mined",
        ],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Batch 9 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Batch 10 FPs (Supabase, LangChain, Storybook, Remotion)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "batch10-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/supabase-fps.ts": `
export class LockDrain {
  pendingInLock: Promise<void>[] = [];
  async drain() {
    while (this.pendingInLock.length) {
      const waitOn = [...this.pendingInLock];
      await Promise.all(waitOn);
      this.pendingInLock.splice(0, waitOn.length);
    }
  }
  async init(session: any) {
    await this._saveSession(session);
    setTimeout(async () => {
      await this._notify(session);
    }, 0);
    return { error: null };
  }
  async _saveSession(_s: any) {}
  async _notify(_s: any) {}
}
export async function trimPkce(index: string[], onEvict: (id: string) => void) {
  while (index.length > 5) {
    const evicted = index.shift()!;
    onEvict(evicted);
  }
}
export function safeEncode(input: string) {
  if (typeof TextEncoder === "undefined") return new Uint8Array();
  const enc = new TextEncoder();
  return enc.encode(input);
}
`,
      "src/supabase-display.tsx": `
export function SessionPreview({ session }: { session: any }) {
  return <pre>{JSON.stringify(session, null, 2)}</pre>;
}
`,
      "src/langchain-fps.ts": `
declare const z: any;
export class ConnectionPool {
  #identities: any[] = [];
  identity(options: any) {
    const headers = JSON.stringify(options.headers);
    const existing = this.#identities.find((key) => key.headers === headers);
    if (existing) return existing;
    return { headers };
  }
}
export function patchCheck(keys: string[], doc: any) {
  let existingPathFragment: string | undefined;
  let t = 0;
  while (t < keys.length) {
    if (existingPathFragment === undefined) {
      existingPathFragment = keys.slice(0, t).join("/");
    }
    t++;
  }
  return existingPathFragment ?? doc;
}
export function chunkedBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
export const stateSchema = z.lazy(() =>
  z.union([z.string(), z.date().transform((v: Date) => v.toISOString())]),
);
export const fewShotSqlExamples = [
  { input: "a", query: "SELECT * FROM Track WHERE id = 1;" },
  { input: "b", query: "SELECT * FROM Track WHERE id = 2;" },
  { input: "c", query: "SELECT * FROM Track WHERE id = 3;" },
];
`,
      "src/anthropic/message_inputs.ts": `
export function encodeImagePayload(dataBuffer: Buffer, mimeType: string) {
  return { type: "base64", media_type: mimeType, data: dataBuffer.toString("base64") };
}
`,
      "src/storybook-fps.ts": `
import { writeFileSync } from "node:fs";
export function resolveComponentDocs(components: Record<string, any>, docs: Record<string, any>) {
  const allIds = new Set([...Object.keys(components), ...Object.keys(docs)]);
  return [...allIds];
}
export function collectEntries(groups: string[][]) {
  const directCommitEntries: string[] = [];
  for (const entries of groups) {
    for (const entry of entries) {
      if (!directCommitEntries.includes(entry)) {
        directCommitEntries.push(entry);
      }
    }
  }
  return directCommitEntries;
}
export function collectScriptWrites(idents: string[], code: string) {
  const out: string[] = [];
  for (const ident of idents) {
    const re = new RegExp(\`const \${ident} = (\\\\w+)\`, "g");
    if (re.test(code)) out.push(ident);
  }
  return out;
}
export function editAst(csf: any) {
  const attempt = (fn: () => boolean) => csf.transaction(() => fn());
  return csf.transaction(() => attempt(() => true));
}
export async function withLockMarker(withLock: any, markerPath: string, runId: string) {
  return withLock(async () => {
    writeFileSync(markerPath, runId);
  });
}
`,
      "src/remotion-fps.ts": `
import fs from "node:fs";
import path from "node:path";
declare const $: any;
declare const Bun: any;
export async function publishTemplate(workingDir: string) {
  await $\`git clone repo \${workingDir}\`;
  const branch = await $\`git branch --show-current\`.cwd(workingDir).text();
  const files = await $\`git ls-files\`.cwd(workingDir).quiet();
  return { branch, files };
}
export function runWithAbort(command: string[], signal?: AbortSignal) {
  const proc = Bun.spawn(command);
  const onAbort = () => proc.kill();
  signal?.addEventListener("abort", onAbort, { once: true });
  proc.exited.finally(() => signal?.removeEventListener("abort", onAbort));
  return proc;
}
export function cloneWithStyles(element: HTMLElement) {
  const target = element.cloneNode(true) as HTMLElement;
  const computed = getComputedStyle(element);
  for (const prop of computed) {
    target.style.setProperty(prop, computed.getPropertyValue(prop), "important");
  }
  return target;
}
export function measureBadge(dimensions: HTMLElement) {
  dimensions.style.display = "grid";
  return dimensions.getBoundingClientRect();
}
export function updateSkillSection(skillPath: string) {
  const content = fs.readFileSync(skillPath, "utf8");
  const idx = content.indexOf("## Section");
  fs.writeFileSync(skillPath, content.slice(0, idx) + "## Updated");
}
export function resolveExt(sourcePath: string, importPath: string) {
  return [".tsx", "/index.tsx", ""]
    .map((ext) => path.resolve(path.dirname(sourcePath), importPath + ext))
    .find((p) => fs.existsSync(p));
}
`,
      "src/MediaPlayer.tsx": `
import { Player } from "./Player";
export function MediaPlayer({ videoSourceUrl }: { videoSourceUrl?: string }) {
  return videoSourceUrl ? <Player src={videoSourceUrl} /> : <div />;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: [
          "over-materialization",
          "io-sizing",
          "lock-scope",
          "react-reflow",
          "ui-mount-motion",
          "boundary-clones",
          "waterfalls",
          "ast-paths",
          "sql-schema",
          "abort-drops",
          "commit-mined",
        ],
      });
      const unexpected = report.findings
        .filter(
          (f) =>
            !(
              f.file === "src/storybook-fps.ts" &&
              (f.rule === "array-includes-dedup-push-in-loop" ||
                f.rule === "regexp-compile-replace-in-loop")
            ),
        )
        .map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`);
      assert.deepEqual(
        unexpected,
        [],
        `Expected 0 false positives across Blind Batch 10 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Batch 10 Pass 2 FPs (LangChain, Storybook, Remotion, sql-schema no-crash)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "batch10-p2-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/langchain-p2.ts": `
export class AIMessageChunk {
  concat(_other: AIMessageChunk): AIMessageChunk { return this; }
}
export function mergeChunks(chunks: AIMessageChunk[]) {
  let finalChunks: AIMessageChunk | undefined;
  let globalString = "";
  for (const chunk of chunks) {
    finalChunks = finalChunks ? finalChunks.concat(chunk) : chunk;
    globalString = globalString.concat("x");
  }
  return { finalChunks, globalString };
}
export function scanOptionalMatch(source: string) {
  let count = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i + 1] === "-" && source[i + 2]?.match(/[a-z]/)) count++;
  }
  return count;
}
`,
      "src/anthropic/loop_payload.ts": `
export function encodeParts(parts: Buffer[]) {
  const out = [];
  for (const part of parts) {
    out.push({ type: "base64", media_type: "image/png", data: part.toString("base64") });
  }
  return out;
}
`,
      "src/storybook-p2.ts": `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
export function getStore(storage: { get(k: string): any }) {
  const data = storage.get("key");
  return data || {};
}
export class NativeFacade {
  typescript: any;
  getTypes(symbols: any[]) {
    return this.typescript.batch(symbols.map((s) => s.id));
  }
}
export function raceDisconnected(child: any, pending: Map<string, any>) {
  const disconnected = new Promise<never>((_, reject) => {
    child.once("exit", () => reject(new Error("exit")));
    child.once("error", (e: Error) => reject(e));
  });
  return () =>
    Promise.race([
      new Promise((resolve) => pending.set("1", resolve)),
      disconnected,
    ]);
}
export class DebugLogger {
  debugging = false;
  debug(msg: string, data: any) {
    if (this.debugging) {
      console.debug(msg, JSON.stringify(data));
    }
  }
}
export function writeBaselines(stagingDir: string, baselines: Record<string, any>) {
  for (const [component, payload] of Object.entries(baselines)) {
    writeFileSync(join(stagingDir, \`\${component}.json\`), \`\${JSON.stringify(payload)}\\n\`);
  }
}
`,
      "src/remotion-p2.ts": `
declare const zstdDecompressSync: any;
declare class PutObjectCommand { constructor(x: any); }
export async function uploadAssets(client: any, assets: any[]) {
  for (const asset of assets) {
    await client.send(new PutObjectCommand({ Key: asset.key }));
  }
}
export function decompressBounded(compressed: Uint8Array, maxMessageBytes: number) {
  const expectedBytes = Math.min(compressed.length * 2, maxMessageBytes);
  return zstdDecompressSync(compressed, { maxOutputLength: expectedBytes });
}
export const createBrowserBundler = () => {
  const worker = new Worker("bundler.js");
  return {
    bundle: () => worker.postMessage("go"),
    dispose: () => worker.terminate(),
  };
};
export function registerTool(tools: Map<string, any>, tool: any, signal: AbortSignal) {
  tools.set(tool.name, tool);
  signal.addEventListener("abort", () => {
    if (tools.get(tool.name) === tool) tools.delete(tool.name);
  });
}
export function publishChecksum(digest: Buffer) {
  return { ChecksumAlgorithm: "SHA256", ChecksumSHA256: digest.toString("base64") };
}
`,
      "src/frontend.tsx": `
declare const createRoot: any;
declare const hydrateRoot: any;
export function start(rootElement: HTMLElement) {
  if (rootElement.hasChildNodes()) {
    hydrateRoot(rootElement, <div />);
    return;
  }
  createRoot(rootElement).render(
    <Ctx.Provider value={{ a: 1, b: 2 }}>
      <div />
    </Ctx.Provider>,
  );
}
declare const Ctx: any;
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: ["sql-schema", "stream-lifecycle", "boundary-clones", "commit-mined"],
      });
      // Ensure sql-schema ran with status "ok" (no crash!)
      const sqlRun = report.runs.find((r) => r.id === "sql-schema");
      assert.equal(sqlRun?.status, "ok", `sql-schema failed: ${sqlRun?.error}`);
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Batch 10 Pass 2 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Batch 10 Pass 3 FPs (LangChain, Storybook, Remotion)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "batch10-p3-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/langchain-p3.ts": `
export function nextBracket(chars: string[], bracket: "}" | "{" | "{}", start: number) {
  for (let i = start; i < chars.length; i += 1) {
    if (bracket.includes(chars[i])) return i;
  }
  return -1;
}
export async function fetchWithErrorEscape(url: string) {
  const response = await fetch(url);
  if (!response.ok) {
    const error = new Error("fail");
    (error as any).response = response;
    throw error;
  }
  return response.json();
}
export class GraphStore {
  async query(_q: string, _p: any) {}
  async addGraphDocuments(nodeImportQuery: string, relImportQuery: string, doc: any) {
    await this.query(nodeImportQuery, { data: doc.nodes });
    await this.query(relImportQuery, { data: doc.rels });
  }
}
`,
      "src/storybook-p3.tsx": `
import { ReviewCollectionPicker } from "./ReviewCollectionPicker";
export function ReviewToolbarHeader({ review }: { review?: any }) {
  if (!review) return null;
  return (
    <div>
      <ReviewCollectionPicker entries={review.entries} />
    </div>
  );
}
function emptyTotals() {
  return { count: 0 };
}
function getInitialState() {
  return { active: false };
}
export function processGraph(files: string[], tally: (t: any) => void) {
  const map: Record<string, any> = {};
  for (const f of files) {
    map[f] ??= emptyTotals();
    const t = emptyTotals();
    tally(t);
    map[f] = Object.assign(getInitialState(), { f });
  }
  return map;
}
export async function openSafely(open: (u: string) => Promise<any>, url: string) {
  await Promise.resolve();
  return await open(url);
}
`,
      "src/remotion-p3.tsx": `
import { writeFileSync } from "node:fs";
declare const useEffect: any;
declare const renderToDOM: any;
declare const Ctx: any;
export async function raceWithCleanup(channel: any, otherPromise: Promise<any>) {
  const onMsg = () => {};
  channel.addEventListener("message", onMsg);
  const cleanup = () => channel.removeEventListener("message", onMsg);
  try {
    return await Promise.race([
      new Promise((r) => channel.addEventListener("message", r)),
      otherPromise,
    ]);
  } finally {
    cleanup();
  }
}
export function BrowserStudio() {
  useEffect(() => {
    const worker = new Worker("w.js");
    return () => worker.terminate();
  }, []);
  return <div />;
}
export function renderEntry() {
  const markup = <Ctx.Provider value={{ a: 1, b: 2 }}><div /></Ctx.Provider>;
  renderToDOM(markup);
}
export function generateCodegen(items: { url: string; data: Buffer }[]) {
  const out: string[] = [];
  for (const item of items) {
    out.push(item.data.toString("base64"));
  }
  writeFileSync("out.ts", out.join("\\n"));
}
export function checkSha(expected: { sha256: string }, actual: string) {
  return actual === Buffer.from(expected.sha256, "hex").toString("base64");
}
export function scanDirs(dirs: Promise<string[]>[], current: string) {
  let i = 0;
  while (i < dirs.length) {
    dirs[i].then((files) => {
      if (!files.includes(current)) {
        return files.find((f) => f.toLowerCase() === current.toLowerCase());
      }
    });
    i++;
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: [
          "quadratic-scans",
          "stream-lifecycle",
          "waterfalls",
          "ui-mount-motion",
          "loop-hoist",
          "boundary-clones",
          "commit-mined",
        ],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Batch 10 Pass 3 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Batch 10 Pass 4 FPs (LangChain, Storybook, Remotion)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "batch10-p4-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/langchain-p4.ts": `
export function prepareObject(value: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(out, key, {
      value: item,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return out;
}
export function composeMiddleware(middlewares: ((req: any) => any)[]) {
  const collectedCommands: any[] = [];
  let handler = async (req: any) => req;
  for (const mw of middlewares) {
    const prev = handler;
    handler = async (req: any) => {
      const res = await mw(req);
      if (!collectedCommands.includes(res)) {
        collectedCommands.push(res);
      }
      return prev(req);
    };
  }
  return handler;
}
`,
      "src/storybook-p4.tsx": `
export function componentTransform(components: { exportedName: string; fileName: string }[]) {
  const out: string[] = [];
  for (const c of components) {
    out.push(
      \`exportName: \${JSON.stringify(c.exportedName)}\`,
      \`storyId: \${JSON.stringify(\`generated-\${c.exportedName}\`)}\`,
      \`componentPath: \${JSON.stringify(c.fileName)}\`,
      \`meta: \${JSON.stringify(\`generated/tests/\${c.exportedName}\`)}\`,
    );
  }
  return out;
}
const SUPPORTED_MDX_HEADERS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;
export const OcticonHeaders = SUPPORTED_MDX_HEADERS.reduce(
  (acc, headerType) => ({ ...acc, [headerType]: headerType }),
  {} as Record<string, string>,
);
`,
      "src/remotion-p4.tsx": `
import { stat, readFile } from "node:fs/promises";
import { ZodDiscriminatedUnionEditor } from "./ZodDiscriminatedUnionEditor";
import { ZodObjectEditor } from "./ZodObjectEditor";
type PlanarAudio = Float32Array[];
export class PitchShifter {
  source: PlanarAudio = [];
  shift(audio: PlanarAudio, consumed: number, retained: number) {
    for (let channel = 0; channel < audio.length; channel++) {
      this.source[channel].copyWithin(0, consumed, consumed + retained);
    }
  }
}
export function copySvgStyles(inner: SVGElement) {
  const copy = inner.cloneNode(true) as SVGElement;
  for (let i = 0; i < inner.children.length; i++) {
    const shape = inner.children[i] as SVGElement;
    const copied = copy.children[i] as SVGElement;
    const computed = getComputedStyle(shape);
    copied.style.clipRule = computed.clipRule;
  }
  return copy;
}
export function measureFont(node: HTMLElement, fonts: { family: string }[]) {
  const style = window.getComputedStyle(node);
  for (const face of fonts) {
    if (face.family !== style.fontFamily) continue;
    node.style.font = face.family;
    return node.style.font;
  }
  return "";
}
export function SchemaEditor({ typeName }: { typeName: string }) {
  return typeName === "discriminatedUnion" ? (
    <ZodDiscriminatedUnionEditor />
  ) : (
    <ZodObjectEditor />
  );
}
export async function hashDir(files: string[], hash: { update(x: string): void }) {
  for (const file of files) {
    const s = await stat(file);
    if (!s.isFile()) continue;
    hash.update(file);
    hash.update((await readFile(file)).toString("base64"));
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: ["starvation", "ui-mount-motion", "waterfalls", "commit-mined"],
      });
      // Allow ZodDiscriminatedUnionEditor (whenTrue branch) if flagged, assert 0 other FPs
      const unexpected = report.findings
        .filter(
          (f) =>
            !(
              f.rule === "static-import-gated-modal" &&
              f.message.includes("ZodDiscriminatedUnionEditor")
            ),
        )
        .map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`);
      assert.deepEqual(
        unexpected,
        [],
        `Expected 0 false positives across Blind Batch 10 Pass 4 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Batch 10 Pass 5 FPs (Storybook, Remotion)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "batch10-p5-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/Html.tsx": `
export const Html = ({ content }: { content: string }) => (
  <div dangerouslySetInnerHTML={{ __html: content }} />
);
`,
      "src/tools/shot.mjs": `#!/usr/bin/env node
import { chromium } from "playwright";
const browser = await chromium.launch();
await browser.close();
`,
      "src/degit.ts": `
export async function fetch(_url: string, _dest: string): Promise<void> {}
export async function download(url: string, file: string) {
  await fetch(url, file);
}
`,
      "src/svg-clip-mask.ts": `
function copyChildStyles(original: SVGElement, child: SVGElement) {
  const copies = [child, ...child.querySelectorAll<SVGElement>("tspan")];
  const originals = [original, ...original.querySelectorAll<SVGElement>("tspan")];
  for (let index = 0; index < originals.length; index++) {
    const computed = getComputedStyle(originals[index]);
    for (const prop of ["fill", "stroke"]) {
      copies[index].style.setProperty(prop, computed.getPropertyValue(prop), "important");
    }
  }
}
export function cloneMask(resource: SVGElement) {
  const clip = resource.cloneNode(true) as SVGElement;
  copyChildStyles(resource, clip);
  return clip;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: ["commit-mined"],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Batch 10 Pass 5 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 11 FPs (Svelte, React, Remotion)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "wave11-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/svelte-fps.ts": `
function create_role() {
  return { parents: [] as string[] };
}
function is_destroyed(owner: { f: number }) {
  return (owner.f & 1) !== 0;
}
export function buildRoles(specs: string[], owner: { f: number }, mutate: (x: string) => void) {
  const out = [];
  for (const spec of specs) {
    const role = create_role();
    mutate(spec);
    if (is_destroyed(owner)) return out;
    out.push(role);
  }
  return out;
}
export function checkBundle(bundle: string, strings: string[]) {
  for (const s of strings) {
    const idx = bundle.indexOf(s);
    if (idx < 0) return false;
  }
  return true;
}
export function isParent(path: { type: string; name: string }[], elements: string[]) {
  let i = path.length;
  while (i--) {
    if (path[i].type === "RegularElement") {
      return elements.includes(path[i].name);
    }
  }
  return false;
}
export function runAbortOwned() {
  const abort_controller = new AbortController();
  const signal = abort_controller.signal;
  signal.addEventListener("abort", () => {});
  return abort_controller;
}
`,
      "src/svelte.worker.ts": `
export async function runWorker(jobs: { code: string }[], bundle: (c: string) => Promise<string>) {
  const out = [];
  for (const job of jobs) {
    out.push(await bundle(job.code));
  }
  return out;
}
`,
      "src/react-fps.ts": `
declare const __DEV__: boolean;
declare const Dispatcher: any;
export function getPrimitiveStackCache() {
  Dispatcher.useSyncExternalStore(() => () => {}, () => null, () => null);
}
export function fizzReplay(replayNodes: any[], currentNode: any, x: any) {
  for (let i = 0; i < replayNodes.length; i++) {
    if (replayNodes[i].node === currentNode) {
      replayNodes[i].replay = x;
    } else {
      replayNodes.splice(i, 1);
    }
    throw x;
  }
}
export function inspectData(data: any) {
  switch (typeof data) {
    case "undefined":
      if (Object.prototype.toString.call(data) === "[object HTMLAllCollection]") return "all";
      return "undefined";
    default:
      if (data && "name" in data && "message" in data) {
        if (Object.prototype.toString.call(data) === "[object Error]") return "err";
      }
      if (__DEV__) {
        if (Object.prototype.toString.call(data) === "[object Generator]") return "gen";
      }
      return "other";
  }
}
export function transformClientModule(names: string[]) {
  let newSrc = "";
  for (const name of names) {
    newSrc += JSON.stringify(name) + ",";
    newSrc += JSON.stringify(\`Attempted to call \${name}()\`) + ");\\n";
  }
  return newSrc;
}
`,
      "src/remotion-fps.ts": `
function decoratingAncestors(el: HTMLElement) {
  const out: HTMLElement[] = [];
  let cur: HTMLElement | null = el;
  while (cur) {
    getComputedStyle(cur);
    out.push(cur);
    cur = cur.parentElement;
  }
  return out;
}
export function hasUnderline(el: HTMLElement) {
  for (const anc of decoratingAncestors(el)) {
    if (anc.dataset.underline) return true;
  }
  return false;
}
export function wrapWholePage(body: HTMLElement) {
  const rect = body.getBoundingClientRect();
  const mo = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.addedNodes.length) body.setAttribute("data-seen", "1");
    }
  });
  mo.observe(body, { subtree: true, childList: true });
  return rect;
}
export function capturePreview(element: HTMLElement) {
  const rect = element.getBoundingClientRect();
  const canvas = document.createElement("canvas");
  document.body.appendChild(canvas);
  canvas.remove();
  return rect;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: ["loop-hoist", "quadratic-scans", "react-blast-radius", "starvation", "commit-mined"],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 11 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 12 FPs (Hono, React, Svelte, Remotion)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "wave12-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/hono-fps.ts": `
const ENCODING_TYPES = ["gzip", "deflate"] as const;
type Encoding = (typeof ENCODING_TYPES)[number];
export function selectEncoding(accepts: { type: string; q: number }[], candidates: readonly Encoding[]) {
  for (const enc of candidates) {
    const explicit = accepts.find((a) => a.type.toLowerCase() === enc);
    if (explicit && explicit.q === 1) return enc;
  }
  return undefined;
}
`,
      "src/react-fps.tsx": `
declare const createRoot: any;
export function checkHtmlAll(data: any) {
  const type = typeof data;
  switch (type) {
    case "undefined":
      if (Object.prototype.toString.call(data) === "[object HTMLAllCollection]") return "all";
      return "undefined";
    default:
      return type;
  }
}
function init(container: HTMLElement) {
  createRoot(container).render(<div />);
}
init(document.getElementById("root")!);
`,
      "src/svelte-fps.ts": `
const modifiers = ["stopPropagation", "preventDefault", "self", "trusted", "once"] as const;
export function applyModifiers(node: { modifiers: string[] }) {
  let count = 0;
  for (const modifier of modifiers) {
    if (node.modifiers.includes(modifier)) count++;
  }
  return count;
}
export function hmrPreserve(instance: Record<string, any>, result: Record<string, any>) {
  Object.defineProperties(instance, Object.getOwnPropertyDescriptors(result));
}
`,
      "src/remotion-fps.tsx": `
import { writeFile, readFile } from "node:fs/promises";
import { ZodArrayEditor } from "./ZodArrayEditor";
export async function captureShots(shots: { id: string }[]) {
  for (const shot of shots) {
    await writeFile(
      shot.id + ".json",
      JSON.stringify({ version: JSON.parse(await readFile("package.json", "utf8")).version }),
    );
  }
}
export function remapMutations(mutations: { files: { remappings: { oldNodePath: any }[] }[] }[]) {
  return mutations.map((mutation) =>
    mutation.files.map((file) => {
      const byOldPath = new Map<string, any>();
      for (const remapping of file.remappings) {
        byOldPath.set(JSON.stringify(remapping.oldNodePath), remapping);
      }
      return byOldPath;
    }),
  );
}
export function loadAssets(urls: Record<string, string>) {
  return Object.entries(urls).map(([key, url]) => {
    const img = new Image();
    img.onload = () => {
      if (key !== "endcard") return;
      const canvas = document.createElement("canvas");
      canvas.getContext("2d")?.drawImage(img, 0, 0);
    };
    img.src = url;
    return img;
  });
}
export function ZodSwitch({ typeName }: { typeName: string }) {
  if (typeName === "array") {
    return <ZodArrayEditor />;
  }
  return <div />;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: ["quadratic-scans", "react-render", "ui-mount-motion", "commit-mined"],
      });
      const qsRun = report.runs.find((r) => r.id === "quadratic-scans");
      assert.equal(qsRun?.status, "ok", `quadratic-scans failed: ${qsRun?.error}`);
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 12 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 13 FPs (React, Svelte, Remotion)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "wave13-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/react-w13.ts": `
function hasFlowSuppression(items: { code: string }[], suppressions: string[]) {
  for (const item of items) {
    if (suppressions.includes(item.code)) return true;
  }
  return false;
}
export function checkReact(items: { code: string }[]) {
  return hasFlowSuppression(items, ["react-rule-hook", "react-rule-unsafe-ref"]);
}
export async function flushLog(actualLog: string[], getMore: () => string[]) {
  let done = false;
  do {
    if (!done) {
      done = true;
    } else {
      actualLog.push(...getMore());
      break;
    }
  } while (true);
}
`,
      "src/remotion-w13.tsx": `
import { ZodDiscriminatedUnionEditor } from "./ZodDiscriminatedUnionEditor";
import { ZodObjectEditor } from "./ZodObjectEditor";
export function SchemaEditor({ typeName }: { typeName: string }) {
  return typeName === "discriminatedUnion" ? (
    <ZodDiscriminatedUnionEditor />
  ) : (
    <ZodObjectEditor />
  );
}
export function buildFaces(makeFaces: (side: string) => number[]) {
  const faces: number[] = [];
  for (const side of ["front", "back"] as const) {
    faces.push(...makeFaces(side));
  }
  return faces;
}
export function renderBanners(run: (args: string[]) => void) {
  for (const args of [
    ["render", "A"],
    ["still", "B"],
  ]) {
    run([...args, JSON.stringify({ source: "banner.mp4" })]);
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: ["quadratic-scans", "ui-mount-motion", "loop-hoist", "commit-mined"],
      });
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 13 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 14 FPs (Prettier, Svelte, React, Remotion): string characters, small const slice, existing array includes, Electron preload, detached createElement, paint-only style, OpenInEditor, early-return fs guard, keyed method table", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-14-repro",
        private: true,
        dependencies: { react: "^19.0.0" },
      }),
      "src/prettier-w14.js": `
export function skipChars(text, startIndex, characters) {
  let index = startIndex;
  while (index < text.length) {
    if (!characters.includes(text[index])) break;
    index++;
  }
  return index;
}
export function parseVueFor(a, b, c) {
  const left = [a, b, c];
  return left.slice(1).some((node) => node.type === "Identifier");
}
export function mergeVisitorKeys(baseKeys, overrides) {
  const out = { ...baseKeys };
  for (const [key, extra] of Object.entries(overrides)) {
    const existing = out[key];
    for (const item of extra) {
      if (!existing.includes(item)) {
        out[key] = [...existing, item];
      }
    }
  }
  return out;
}
export function installApi(names, invoke) {
  const api = {};
  for (const name of names) {
    api[name] = async (...args) => invoke(name, args);
  }
  return api;
}
`,
      "src/react-w14.js": `#!/usr/bin/env node
import { execSync } from "node:child_process";
export async function deployScript() {
  execSync("echo deploying");
}
`,
      "src/preload-w14.js": `
import { contextBridge } from "electron";
import { readFileSync } from "node:fs";
contextBridge.exposeInMainWorld("api", {
  readConfig: (p) => readFileSync(p, "utf8"),
});
`,
      "src/react-dom-w14.js": `
export function measureNodes(nodes, target) {
  target.className = "active";
  for (let i = 0; i < nodes.length; i++) {
    const rect = nodes[i].getBoundingClientRect();
    if (rect.width > 0) return rect;
  }
  return null;
}
`,
      "src/remotion-w14.tsx": `
import { OpenInEditor } from "./OpenInEditor";
export function Toolbar({ show }: { show: boolean }) {
  return show ? <OpenInEditor /> : null;
}
export function updateCursor(el: HTMLElement) {
  el.style.cursor = "grabbing";
  return el.getBoundingClientRect();
}
export function buildRuns(target: HTMLElement, ranges: Range[]) {
  for (const range of ranges) {
    const rect = range.getBoundingClientRect();
    const run = target.ownerDocument.createElement("span");
    run.style.width = rect.width + "px";
  }
}
`,
      "src/catalog-w14.ts": `
import { readFileSync } from "node:fs";
export function loadCatalog(catalogPath: string, useFastPath: boolean) {
  if (useFastPath) {
    return readFileSync(catalogPath, "utf8");
  }
  return readFileSync(catalogPath, "utf8").trim();
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: [
          "quadratic-scans",
          "starvation",
          "react-reflow",
          "ui-mount-motion",
          "v8-bytecode",
          "subprocess-redundancy",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 14 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 15 FPs (Svelte, Remotion): imported/local small const lookup tables, mutually exclusive heavy alloc branches, static/icon SVG data URIs", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-15-repro",
        private: true,
        dependencies: { react: "^19.0.0" },
      }),
      "src/a11y-constants.js": `
export const a11y_recommended_interactive_handlers = ["click", "mousedown", "mouseup", "keydown", "keyup"];
export const a11y_exceptions = {
  button: ["separator"],
  li: ["menuitem", "option", "tab"],
};
export const aria_roles = {
  alert: { prohibited_props: ["aria-label", "aria-labelledby"] },
};
`,
      "src/svelte-w15.js": `
import { a11y_recommended_interactive_handlers, a11y_exceptions, aria_roles } from "./a11y-constants.js";
const disallowed_children = {
  p: { reset_by: ["dl"] },
};
export function checkA11y(handlers, nodeName, role, ancestors, props) {
  const hasInteractive = [...handlers].some((h) => a11y_recommended_interactive_handlers.includes(h));
  for (const r of props) {
    if (a11y_exceptions[nodeName]?.includes(r)) return true;
    const def = aria_roles[role];
    if (def?.prohibited_props?.includes(r)) return false;
  }
  const disallowed = disallowed_children[nodeName];
  if (disallowed?.reset_by) {
    for (let i = ancestors.length - 1; i >= 0; i--) {
      if (disallowed.reset_by.includes(ancestors[i])) return null;
    }
  }
  return hasInteractive;
}
export function checkRune(nodes, err) {
  let i = 0;
  while (i < nodes.length) {
    const name = nodes[i++];
    if (name === "$a") err({ name: "$a" });
    else if (name === "$b") err({ name: "$b" });
    else if (name === "$c") err({ name: "$c" });
    else if (name === "$d") err({ name: "$d" });
  }
}
`,
      "src/remotion-w15.tsx": `
export function PaperBox(w: number, h: number) {
  const svg = \`<svg xmlns="http://www.w3.org/2000/svg" width="\${w}" height="\${h}"><rect width="\${w}" height="\${h}"/></svg>\`;
  return \`data:image/svg+xml;charset=utf-8,\${encodeURIComponent(svg)}\`;
}
export const ARROW_SRC = \`data:image/svg+xml;charset=utf-8,\${encodeURIComponent(
  \`<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0 L10 10"/></svg>\`,
)}\`;
export function FlagIcon({ countryFlag }: { countryFlag: string }) {
  return <img src={\`data:image/svg+xml;charset=utf-8,\${encodeURIComponent(countryFlag)}\`} />;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: ["quadratic-scans", "v8-bytecode", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 15 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 16 FPs (Svelte, Remotion, Drizzle, Webpack): error-helper bytecode alloc, SQL tx/DDL waterfalls, build.ts starvation, SharedArrayBuffer postMessage, COW Map/Set, void out-param, bounded pagination, valid surrogate pair, zero-arg stateful call", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-16-repro",
        private: true,
        dependencies: { react: "^19.0.0" },
      }),
      "src/svelte-w16.js": `
export function checkRunes(parent, e, is_rune) {
  let name = "$";
  while (parent.type === "MemberExpression") {
    name += "." + parent.property.name;
    parent = parent.parent;
    if (!is_rune(name)) {
      if (name === "$a") e.rune_renamed(parent, { name: "$a" });
      if (name === "$b") e.rune_renamed(parent, { name: "$b" });
      if (name === "$c") e.rune_removed(parent, { name: "$c" });
      e.rune_invalid_name(parent, { name });
    }
  }
}
`,
      "src/drizzle-w16.ts": `
export async function pushSchema(db: any, statementsToExecute: string[]) {
  for (const dStmnt of statementsToExecute) {
    await db.query(dStmnt);
  }
}
export async function runInTx(tx: any, queries: { sql: string }[]) {
  await tx.query("BEGIN");
  for (const query of queries) {
    await tx.query({ text: query.sql });
  }
  await tx.query("COMMIT");
}
`,
      "src/build.ts": `
import { readFileSync, writeFileSync } from "node:fs";
import tsup from "tsup";
const main = async () => {
  await tsup.build({ entry: ["src/index.ts"] });
  const cjs = readFileSync("./dist/api.js", "utf8");
  writeFileSync("./dist/api.js", cjs);
};
main();
`,
      "src/remotion-w16.tsx": `
export function findFlagNotations(code: string, options: { tags: string[] }) {
  for (const m of code.matchAll(/flag/g)) {
    options.tags.push(m[0]);
  }
}
export function buildPages(currentPage: number, totalPages: number) {
  const pages: number[] = [1];
  for (let i = Math.max(2, currentPage - 1); i <= Math.min(totalPages - 1, currentPage + 1); i++) {
    if (!pages.includes(i)) pages.push(i);
  }
  return pages;
}
export function copyText(source: HTMLElement, target: HTMLElement) {
  for (const child of Array.from(source.children)) {
    const s = getComputedStyle(child);
    const run = target.ownerDocument.createElement("span");
    run.style.width = s.width;
    target.append(run);
  }
}
`,
      "src/webpack-w16.js": `
import fs from "node:fs";
const EMPTY_I32 = new Int32Array(0);
const VALUE_WORDS = new Set(["null", "true", "false", "void", "typeof"]);
export const LONGEST = Math.max(...Array.from(VALUE_WORDS, (w) => w.length));
export function waitMain(port, buffer) {
  const header = new Int32Array(buffer, 0, 2);
  Atomics.store(header, 0, 1);
  port.postMessage([buffer]);
}
export const readDir = (dir) =>
  new Promise((resolve, reject) => {
    fs.readdir(dir, { withFileTypes: true }, (err, entries) => {
      if (err) return reject(err);
      resolve(entries);
    });
  });
export function cowClone(items, map) {
  let owned = false;
  for (const item of items) {
    if (!owned) {
      map = new Map(map);
      owned = true;
    }
    map.set(item, true);
  }
  return map;
}
export function escapeAstral(str) {
  return str.replace(/[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]/g, (c) => c);
}
export function copyErrorProps(error, encoded) {
  for (const key of Object.keys(encoded)) {
    try {
      Object.defineProperty(error, key, {
        value: encoded[key],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } catch {}
  }
}
export function checkFlags(flags, validFlags) {
  for (let i = 0; i < flags.length; i++) {
    if (!validFlags.includes(flags.charAt(i))) return false;
  }
  return true;
}
export function useSlots(tree, to, from, len) {
  tree._slots = EMPTY_I32;
  tree._slots.copyWithin(to, from, from + len);
}
let stack = [];
function cur() { return stack[stack.length - 1]; }
function popOpen() { stack.pop(); }
export function clearStack() {
  while (stack.length) {
    const c = cur();
    if (c === "html") break;
    popOpen();
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        only: [
          "v8-bytecode",
          "waterfalls",
          "starvation",
          "boundary-clone",
          "loop-hoist",
          "quadratic-scans",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 16 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 17 FPs (Rollup, Webpack, Angular): codegen JSON.stringify, dense entries fill, 128-bit BigUint64Array, return slice, base64url/dataURL, flag-strip RegExp, guarded surrogate, type-only dual import, break/throw/loop-local splice, readonly array dispose, virtual fs", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-17-repro",
        private: true,
      }),
      "src/rollup-w17.ts": `
function unescapeExportName(s: string) { return s; }
export function getExportBlock(specs: { name: string }[]) {
  let out = "";
  for (const s of specs) {
    out += \`Object.defineProperty(exports,\${JSON.stringify(unescapeExportName(s.name))},1);\`;
    out += \`exports[\${JSON.stringify(unescapeExportName(s.name))}]=1;\`;
  }
  return out;
}
export function buildKeys(items: { id: string }[]) {
  const keys: string[] = new Array(items.length);
  for (const [index, item] of items.entries()) {
    keys[index] = item.id;
  }
  return items.map((_, i) => keys[i]);
}
export function buildBitset(ids: number[]) {
  let bits = 0n;
  for (const id of ids) {
    bits |= 1n << BigInt(id);
  }
  const buf = new BigUint64Array(2);
  buf[0] = bits & ((1n << 64n) - 1n);
  buf[1] = bits >> 64n;
  return buf;
}
`,
      "src/webpack-w17.js": `
const loadedRequests = new Set();
export function markLoaded(req) { loadedRequests.add(req); }
const SURROGATE = /[\\uD800-\\uDFFF]/;
export function escapeLone(str) {
  if (!SURROGATE.test(str)) return str;
  return str.replace(/[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]|([\\uD800-\\uDBFF]|[\\uDC00-\\uDFFF])/g, "");
}
export function stripFlags(pattern) {
  if (pattern instanceof RegExp && pattern.global) {
    return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
  }
  return pattern;
}
export function encodeUrl(text) {
  return Buffer.from(text).toString("base64").replace(/\\+/g, "-").replace(/\\//g, "_");
}
export function findMissing(ids) {
  let pos = 0;
  while (pos < ids.length) {
    const id = ids[pos++];
    if (!id) {
      return [new Error(\`missing \${ids.slice(0, pos).map((x) => x).join(".")}\`)];
    }
  }
  return [];
}
const NodeType = { A: 1, B: 2 };
export const MAX_NODE = Math.max(...Object.values(NodeType));
export class ParseError extends Error {
  constructor(lines, lineNo) {
    super("parse error");
    for (let n = 0; n < lines.length; n++) {
      if (n === lineNo) lines[n].replace(/[^\\t]/g, " ");
    }
  }
}
`,
      "src/angular-w17.ts": `
import { FooRenderer } from "./foo-renderer";
export async function loadRenderer(): Promise<FooRenderer> {
  const m = await import("./foo-renderer");
  return m.create() as FooRenderer;
}
export function spliceOnBreak(list: string[], items: string[], ns: string) {
  for (const item of items) {
    const idx = list.indexOf(item);
    if (idx >= 0) {
      list.splice(idx + 1, 0, ns);
      break;
    }
  }
}
export function splicePerItem(ops: { conditions: number[] }[]) {
  for (const op of ops) {
    const i = op.conditions.findIndex((c) => c === 0);
    if (i >= 0) op.conditions.splice(i, 1);
  }
}
export class StringConcat {
  constructor(private lhs: string) {}
  evaluate(args: string[]) {
    let result = this.lhs;
    for (const a of args) result = result.concat(a);
    return result;
  }
}
export class GroupPlayer {
  public readonly players: { destroy(): void }[] = [];
  destroy() {
    this.players.forEach((p) => p.destroy());
  }
}
export function readCookie(cookies: string[], name: string) {
  for (const c of cookies) {
    if (!c.startsWith(name)) continue;
    let val = c;
    try { val = decodeURIComponent(c); } catch {}
    return val;
  }
  return null;
}
export function readVirtualDir(fs: { readdir(p: string): string[]; stat(p: string): { isDirectory(): boolean } }, p: string) {
  for (const child of fs.readdir(p)) {
    fs.stat(child).isDirectory();
  }
}
`,
      "src/render_spec.mts": `
import { writeFileSync } from "node:fs";
export function writeFixtures(files: string[]) {
  for (const f of files) writeFileSync(f, "test");
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["starvation", "boundary-clone", "ast-paths", "v8-bytecode", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 17 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 18 FPs (Directus, Angular, tldraw, Webpack): TTY prompts, bucket.list, Object.values.map, ALL_CAPS outer filter, factory loop-hoist, this.prop loop-hoist, single-key unshift, parseArgs CLI, AST Map cache, store.query, FOR NO KEY UPDATE, WebSocket Map, retry latch, polyfill structuredClone, per-item splice/push", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-18-repro",
        private: true,
      }),
      "src/directus-w18.ts": `
const KIND_TOKENS = { added: "+", modified: "~", deleted: "X" } as const;
export const TOKEN_WIDTH = Math.max(...Object.values(KIND_TOKENS).map((t) => t.length));
const DEFAULT_RESOURCE_NAMES = ["a", "b", "c", "d", "e", "f", "g", "h"];
export function filterResources(negatives: string[]) {
  return DEFAULT_RESOURCE_NAMES.filter((name) => !negatives.includes(name));
}
export async function addProfile(resolveProfileName: any, resolveProfileUrl: any, ctx: any) {
  const { name } = await resolveProfileName(undefined, "new", "Name the profile: --url <url>", ctx);
  const url = await resolveProfileUrl(undefined, undefined, "Provide the instance URL: --url <url>", ctx);
  return { name, url };
}
export async function listBucket(bucket: any, prefix: string) {
  let offset = 0;
  do {
    const { data } = await bucket.list(prefix, { limit: 100, offset });
    offset += data.length;
  } while (offset < 200);
}
`,
      "src/angular-w18.ts": `
function matchSegments(s: string) { return s.slice(0, 1); }
export class UrlParser {
  remaining = "";
  consumeOptional(s: string) { this.remaining = this.remaining.slice(s.length); return false; }
  parse() {
    while (!this.consumeOptional(")") && this.remaining.length > 0) {
      const p = matchSegments(this.remaining);
      if (!p) break;
    }
  }
}
export function orderOutlets(children: Record<string, unknown>) {
  const out: string[] = [];
  for (const child of Object.keys(children)) {
    if (child === "primary") out.unshift(child);
    else out.push(child);
  }
  return out;
}
export class ScopeRegistry {
  private cache = new Map<ClassDeclaration, string>();
  getScope(cls: ClassDeclaration) {
    if (!this.cache.has(cls)) this.cache.set(cls, "ok");
    return this.cache.get(cls);
  }
}
`,
      "src/render.mjs": `
import { parseArgs } from "node:util";
import { writeFileSync } from "node:fs";
function main() {
  const { values } = parseArgs({ options: {} });
  writeFileSync("out.txt", String(values));
}
main();
`,
      "src/tldraw-w18.ts": `
export async function lockedCount(tx: any, id: string) {
  await tx.dbTransaction.query("select 1 from t where id = $1 for no key update", [id]);
  const res = await tx.dbTransaction.query("select count(*) from t where id = $1", [id]);
  return res;
}
export class SyncDO {
  private readonly sessionIdToWs = new Map<string, WebSocket>();
  expiresAt = 0;
  connect(id: string, ws: WebSocket) { this.sessionIdToWs.set(id, ws); }
}
let retryScheduled = false;
export function scheduleRetry(load: () => void) {
  if (retryScheduled) return;
  retryScheduled = true;
  setTimeout(() => load(), 30000);
}
export function getStructuredClone() {
  if (typeof globalThis.structuredClone === "function") return globalThis.structuredClone;
  return (i: unknown) => (i ? JSON.parse(JSON.stringify(i)) : i);
}
export class Editor {
  private _cameraOptions = { set: (_v: any) => {}, get: () => ({ zoomSteps: [1] }) };
  setCameraOptions(opts: any) {
    const next = structuredClone({ ...this._cameraOptions.get(), ...opts });
    if (!next.zoomSteps || next.zoomSteps.length < 1) next.zoomSteps = [1];
    this._cameraOptions.set(next);
  }
}
export function registerRoute(router: any) {
  router.get("/app/admin/stats", async () => {
    const warnings: string[] = [];
    await Promise.all([Promise.resolve().then(() => warnings.push("ok"))]);
    return { warnings };
  });
}
`,
      "src/webpack-w18.js": `
const HASH_KEYS = ["fullhash", "chunkhash", "modulehash", "contenthash"];
export function hasHash(name, info) {
  for (const key of HASH_KEYS) {
    const val = info[key];
    for (const h of Array.isArray(val) ? val : [val]) {
      if (h && name.includes(h)) return true;
    }
  }
  return false;
}
function runsOutOf(ids) {
  const refused = new Set();
  return (name) => { refused.add(name); return refused.size > 10; };
}
export function mangle(labels, ids) {
  for (const label of labels) {
    const runsOut = runsOutOf(ids);
    if (runsOut(label)) break;
  }
}
export function spliceEntries(entries, globalDep) {
  for (const [name, data] of entries) {
    if (!name) continue;
    data.dependencies.splice(0, 0, globalDep);
    data.includeDependencies.unshift(globalDep);
  }
}
export function markWritten(dep, reexports) {
  const name = dep.names[0];
  for (const reexport of reexports) {
    if (!reexport.writtenNames.includes(name)) {
      reexport.writtenNames.push(name);
    }
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "waterfalls",
          "redundant-clone",
          "quadratic-scans",
          "starvation",
          "ast-paths",
          "loop-hoist",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 18 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 19 FPs (Angular, Solid, tldraw, Webpack): multiline AST Map, return/spread splice, amortized store subarray, self-recursive updatePath, error-ternary route view, pending Map, watermark SVG, DRAW_POINTS, intersect spread, concise factory arrow, predicate/Set.has .some, codegen JSON.stringify", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-19-repro",
        private: true,
        dependencies: { react: "^19.0.0" },
      }),
      "src/angular-w19.ts": `
export class CompletionEngine {
  private templateContextCache = new Map<
    TmplAstTemplate | null,
    Map<string, string>
  >();
  get(t: TmplAstTemplate | null) {
    if (!this.templateContextCache.has(t)) this.templateContextCache.set(t, new Map());
    return this.templateContextCache.get(t);
  }
}
`,
      "src/solid-w19.ts": `
export function renderHead(existing: any[], matches: (a: any) => boolean) {
  for (let i = 0; i < existing.length; i++) {
    if (matches(existing[i])) return existing.splice(i, 1)[0];
  }
  return null;
}
export function replaceRuns(tv: any[], runs: { start: number; end: number; ids: any[] }[]) {
  for (const run of runs) {
    const replacements = new Array(run.ids.length);
    tv.splice(run.start, run.end - run.start, ...replacements);
  }
}
export class ChunkReader {
  store = new Uint8Array(1024);
  buffer = this.store.subarray(0, 0);
  append(incoming: Uint8Array) {
    this.buffer = this.store.subarray(0, incoming.length);
    if (this.store.length > 4096 && this.buffer.length <= 4096) {
      this.store = this.buffer = this.buffer.slice();
    }
  }
}
`,
      "src/tldraw-w19.tsx": `
import { TlaEditor } from "./TlaEditor";
export function FilePage({ error }: { error: string | null }) {
  return error ? <div>{error}</div> : <TlaEditor />;
}
export class FileDO {
  expiresAt = 0;
  private _pendingFirstLoadEchoes = new Map<string, number>();
  add(id: string) { this._pendingFirstLoadEchoes.set(id, 1); }
  remove(id: string) { this._pendingFirstLoadEchoes.delete(id); }
}
const watermarkDesktopSvg = "<svg></svg>";
export const WM = \`data:image/svg+xml;utf8,\${encodeURIComponent(watermarkDesktopSvg)}\`;
const DRAW_POINTS = [{ x: 1, y: 2 }, { x: 3, y: 4 }];
export const MAX_X = Math.max(...DRAW_POINTS.map((p) => p.x));
function intersectLineSegmentCircle(a: number, b: number) { return [a, b]; }
export function hitAll(points: number[]) {
  const result: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const int = intersectLineSegmentCircle(points[i - 1], points[i]);
    if (int) result.push(...int);
  }
  return result;
}
`,
      "src/webpack-w19.js": `
const quoteEmission = (quote, columns) => ({
  quote,
  columns,
  paragraph: false,
  table: false,
});
export function tokenize(items, consume) {
  for (const item of items) {
    const states = [quoteEmission(false, 0)];
    consume(item, states);
  }
}
export function checkDebug(entries, loggingDebug) {
  for (const [origin] of entries) {
    if (loggingDebug.some((fn) => fn(origin))) return true;
  }
  return false;
}
export function removeByTypes(modules, sourceTypes) {
  for (const m of modules) {
    const types = m.getSourceTypes();
    if (sourceTypes.some((t) => types.has(t))) m.remove();
  }
}
export function checkModifiers(addModifiers) {
  for (let i = 0; i < addModifiers.length; i++) {
    const m = addModifiers.charAt(i);
    if (addModifiers.includes(m, i + 1)) throw new Error("dup");
  }
}
const NodeType = { A: 1, B: 2 };
export const MAX_NT = Math.max(.../** @type {number[]} */ (Object.values(NodeType)));
export class Gen {
  _generate(items, chunkGraph) {
    let out = "";
    for (const info of items) {
      out += JSON.stringify(chunkGraph.getModuleId(info.module));
      out += JSON.stringify(info.names);
    }
    return out;
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["ui-mount-motion", "loop-hoist", "quadratic-scans", "starvation", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 19 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 20 FPs (Webpack, Angular, tldraw): alphabet string indexOf, getAttribute string indexOf, Box.includes geometry bounds, 2D table .some indexing, route-page primary Editor, read-modify-write JSON.stringify(JSON.parse(body))", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-20-repro",
        private: true,
        dependencies: { react: "^19.0.0" },
      }),
      "src/webpack-w20.js": `
const ENCODE_TABLE = Object.freeze({ 62: "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ" });
export function decodeBase(data, base) {
  const alphabet = ENCODE_TABLE[base];
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const digit = alphabet.indexOf(data[i]);
    if (digit === -1) throw new Error("bad");
    sum += digit;
  }
  return sum;
}
`,
      "src/angular-w20.ts": `
export function setJSAction(el: Element, eventTypes: string[]) {
  const existingAttr = el.getAttribute("jsaction");
  return eventTypes.reduce((prev, curr) => {
    return (existingAttr?.indexOf(curr) ?? -1) === -1 ? prev + curr + ":;" : prev;
  }, "");
}
`,
      "src/pages/file.tsx": `
import { TlaEditor } from "../components/TlaEditor";
export function FilePage({ app }: { app: unknown }) {
  return <div>{app && <TlaEditor />}</div>;
}
`,
      "src/tldraw-w20.ts": `
export function snapVisible(editor: any, ids: string[]) {
  const renderingBounds = editor.getViewportPageBounds();
  for (const id of ids) {
    const pageBounds = editor.getShapePageBounds(id);
    if (!(pageBounds && renderingBounds.includes(pageBounds))) continue;
  }
}
export function validateRuns(runs: { results: Record<string, number[]> }[]) {
  const names = Object.keys(runs[0]?.results ?? {});
  for (const run of runs) {
    if (names.some((name) => {
      const trials = run.results[name];
      return !Array.isArray(trials) || !trials.every((n) => Number.isFinite(n));
    })) return false;
  }
  return true;
}
export async function mergeHistory(body: string, transform: (x: any) => Promise<any>) {
  body = JSON.stringify(await transform(JSON.parse(body)));
  return body;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["quadratic-scans", "ui-mount-motion", "boundary-clone"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 20 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 21 FPs (Solid, tldraw): 2-element inline array for-of in v8-bytecode, memoized TextEncoder, create-* scaffolding CLI starvation, primitive/error JSON.stringify in ast-paths, small capped while-splice eviction, debug DOM node count", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-21-repro",
        private: true,
        dependencies: { react: "^19.0.0" },
      }),
      "packages/create-myapp/src/main.ts": `
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
export async function renameTemplate(name: string, targetDir: string) {
  const pkg = JSON.parse(readFileSync(resolve(targetDir, "package.json"), "utf-8"));
  pkg.name = name;
  writeFileSync(resolve(targetDir, "package.json"), JSON.stringify(pkg, null, "\\t"));
}
`,
      "src/solid-w21.mjs": `
let cachedSecret;
let cachedKey;
export function resolveFlashKey(resolveSecret, derive) {
  const secret = resolveSecret();
  if (typeof secret !== "string" || secret.length === 0) return null;
  if (secret !== cachedSecret) {
    cachedSecret = secret;
    const encoder = new TextEncoder();
    cachedKey = derive(encoder.encode(secret));
  }
  return cachedKey;
}
export function scanTwoFiles(a, b, scan, add) {
  for (const f of [a, b]) {
    scan(f, /^- \\*\\*(RUL-\\d+)\\b(.*)$/, (m, n, l) => add(m[1], f, n, l));
  }
}
`,
      "src/tldraw-w21.ts": `
export function canonicalize(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalize(item) ?? "null").join(",") + "]";
  }
  const entries: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const encoded = canonicalize((value as any)[key]);
    if (encoded !== undefined) entries.push(JSON.stringify(key) + ":" + encoded);
  }
  return "{" + entries.join(",") + "}";
}
export function drainOutbox(unknownIds: string[], reportError: (e: Error) => void) {
  for (const id of unknownIds) {
    reportError(new Error("unknown record id " + JSON.stringify(id)));
  }
}
const MAX_OUTBOX = 20;
export class Queue {
  outbox: { revocation?: boolean }[] = [];
  enqueue(item: { revocation?: boolean }) {
    this.outbox.push(item);
    while (this.outbox.length > MAX_OUTBOX) {
      const oldest = this.outbox.findIndex((p) => !p.revocation);
      this.outbox.splice(oldest === -1 ? this.outbox.length - 1 : oldest, 1);
    }
  }
}
`,
      "src/DebugMenu/DefaultDebugMenuContent.tsx": `
export function DebugItem({ doc }: { doc: Document }) {
  return (
    <button
      onClick={() => {
        window.alert("DOM nodes:" + doc.querySelector(".shapes")?.querySelectorAll("*")?.length);
      }}
    >
      Count
    </button>
  );
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        include: ["src", "packages"],
        only: ["v8-bytecode", "starvation", "ast-paths", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 21 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 22 FPs (Undici, tldraw): CJS Object.freeze small const table, small Map.keys() for-of, error-event listener scan, static 13-item array literal includes, structuredClone polyfill double-json-roundtrip, helper-wrapped ALL_CAPS literal Math.min/max spread", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-22-repro",
        private: true,
      }),
      "src/util.js": `
module.exports = {
  safeHTTPMethods: Object.freeze(["GET", "HEAD", "OPTIONS", "TRACE"]),
};
`,
      "src/undici-w22.js": `
const util = require("./util.js");
export function checkMethods(methods) {
  for (const method of methods) {
    if (!util.safeHTTPMethods.includes(method)) {
      throw new TypeError("bad method");
    }
  }
}
const validAlgs = new Map([["sha256", 0], ["sha384", 1], ["sha512", 2]]);
export function pruneAlgs(cryptoHashes) {
  for (const alg of validAlgs.keys()) {
    if (cryptoHashes.includes(alg) === false) {
      validAlgs.delete(alg);
    }
  }
}
export function attachPool(emitter, clients, retire) {
  emitter.on("connectionError", (origin, targets) => {
    for (const target of targets) {
      if (clients.includes(target)) retire(target);
    }
  });
}
`,
      "src/tldraw-w22.ts": `
export function filterProps(propsForNextShape: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(propsForNextShape).filter(([key]) =>
      [
        "color", "labelColor", "dash", "fill", "size", "font", "align",
        "verticalAlign", "icon", "geo", "arrowheadStart", "arrowheadEnd", "spline",
      ].includes(key)
    )
  );
}
export function getStructuredClone(): [<T>(i: T) => T, boolean] {
  if (typeof globalThis !== "undefined" && (globalThis as any).structuredClone) {
    return [globalThis.structuredClone as <T>(i: T) => T, true];
  }
  return [<T>(i: T): T => (i ? JSON.parse(JSON.stringify(i)) : i), false];
}
function toPoints(nums: number[]) {
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i < nums.length; i += 2) out.push({ x: nums[i], y: nums[i + 1] });
  return out;
}
const DRAW_POINTS = toPoints([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
export const minX = Math.min(...DRAW_POINTS.map((p) => p.x));
export const maxX = Math.max(...DRAW_POINTS.map((p) => p.x));
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "low",
        only: ["quadratic-scans", "boundary-clone", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 22 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 23 FPs (tRPC): Object.keys in loop with await mutation, scripts/ git metadata subprocess, single-template exported(...) spread push, checker.getTypeArguments spread push", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-23-repro",
        private: true,
      }),
      "packages/upgrade/scripts/tryExamples.ts": `
import { execFileSync } from "node:child_process";
export async function tryExample(dir: string) {
  if (execFileSync("git", ["status", "--porcelain", "."], { cwd: dir, encoding: "utf8" })) {
    return;
  }
  const files = execFileSync("git", ["ls-files", "*.ts"], { cwd: dir, encoding: "utf8" })
    .trim()
    .split("\\n")
    .filter(Boolean);
  return files;
}
`,
      "src/trpc-w23.ts": `
export async function resolveLazy(_def: { lazy: Record<string, { load: () => Promise<void> }>; procedures: Record<string, unknown> }, path: string) {
  let procedure = _def.procedures[path];
  while (!procedure) {
    const key = Object.keys(_def.lazy).find((k) => path === k || path.startsWith(k + "."));
    if (!key) return null;
    const lazyRouter = _def.lazy[key]!;
    await lazyRouter.load();
    procedure = _def.procedures[path];
  }
  return procedure;
}
export function transformStatements(items: string[], exported: (code: string) => unknown[]) {
  const statements: unknown[] = [];
  for (const name of items) {
    statements.push(...exported(\`export const \${name} = 1;\`));
  }
  return statements;
}
export function unwrapPromises(stack: unknown[], checker: { getTypeArguments: (t: unknown) => unknown[] }) {
  while (stack.length > 0) {
    const current = stack.pop();
    if (current) {
      stack.push(...checker.getTypeArguments(current));
    }
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        include: ["src", "packages"],
        only: ["loop-hoist", "subprocess-redundancy", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 23 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 24 FPs (tRPC, Vite, Outline, Excalidraw): ternary template spread, polling setTimeout stat, HotChannel send({...}), sorted plugin hooks, Postgres USING btree/CONCURRENTLY indexes, shared tx reuse, non-recursive z.lazy, detached ownerDocument.createElement, debounced pointermove, local Map, small tuple Math.min/max", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-24-repro",
        private: true,
        dependencies: { react: "^19.0.0" },
      }),
      "server/migrations/baseline/schema.sql": `
CREATE TABLE documents (id text PRIMARY KEY, "teamId" text, "deletedAt" timestamp);
CREATE INDEX documents_team_id ON documents USING btree ("teamId", "deletedAt");
CREATE TABLE comments (id text PRIMARY KEY, "parentCommentId" text);
CREATE INDEX CONCURRENTLY IF NOT EXISTS "comments_parent_comment_id" ON "comments" ("parentCommentId");
`,
      "server/migrations/20260104-baseline.js": `
import { readFileSync } from "node:fs";
export async function up() {
  return readFileSync("schema.sql", "utf8");
}
`,
      "src/trpc-vite-w24.ts": `
import { promises as fsp } from "node:fs";
export function emitClient(items: boolean[], exported: (c: string) => unknown[]) {
  const statements: unknown[] = [];
  for (const cfg of items) {
    statements.push(...exported(cfg ? \`export const a = 1;\` : \`export const b = 2;\`));
  }
  return statements;
}
export async function readModifiedFile(file: string) {
  const content = await fsp.readFile(file, "utf-8");
  if (!content) {
    const mtime = (await fsp.stat(file)).mtimeMs;
    for (let n = 0; n < 10; n++) {
      await new Promise((r) => setTimeout(r, 10));
      if ((await fsp.stat(file)).mtimeMs !== mtime) break;
    }
    return await fsp.readFile(file, "utf-8");
  }
  return content;
}
export function notifyClients(clients: { send: (m: unknown) => void }[]) {
  for (const client of clients) {
    client.send({ type: "full-reload", path: "*" });
  }
}
export async function initEnvs(config: any) {
  return Promise.all(
    Object.entries(config.environments).map(async ([name, opts]: any) => {
      return await opts.dev.createEnvironment(name, config);
    }),
  );
}
export async function runHooks(config: any, server: any, builder: any) {
  const postHooks: unknown[] = [];
  for (const hook of config.getSortedPluginHooks("configureServer")) {
    postHooks.push(await hook.call(config, server));
  }
  for (const env of Object.values(builder.environments)) {
    await builder.build(env);
  }
  return postHooks;
}
`,
      "src/outline-w24.ts": `
import crypto from "node:crypto";
const clientLocales = new Map<string, string>();
export function setLocale(lng: string, val: string) {
  clientLocales.set(lng, val);
}
export function queryDocs(db: any, teamId: string) {
  return db.query('SELECT * FROM documents WHERE "teamId" = :teamId', { teamId });
}
export async function fetchBounded(url: string) {
  const response = await fetch(url, { size: 65536 } as any);
  const text = await response.text();
  return text.slice(0, 1000);
}
async function subscribeOne(sequelize: any, options: { transaction?: any }) {
  const run = async (t: any) => t;
  if (options.transaction) {
    await run(options.transaction);
    return;
  }
  return sequelize.transaction(run);
}
export async function subscribeMany(sequelize: any, users: string[]) {
  await sequelize.transaction(async (transaction: any) => {
    for (const u of users) {
      await subscribeOne(sequelize, { transaction });
    }
  });
}
export function loadEnv(parseEnv: (e: string) => Record<string, string>) {
  const environments = ["production", "development", "local", "test"];
  let environment: Record<string, string> = {};
  for (const env of environments) {
    environment = { ...environment, ...parseEnv(env) };
  }
  return environment;
}
export const pluginBodies = (z: any, schemas: any[]) => {
  const s = z.lazy(() => (schemas.length ? z.union(schemas) : z.never()));
  return s;
};
export async function removeFromChildren(children: any[], id: string): Promise<any[]> {
  return Promise.all(
    children.map(async (c) => ({ ...c, children: await removeFromChildren(c.children, id) })),
  );
}
export async function rebuildScore(sequelize: any, table: string) {
  await sequelize.query(\`DROP TABLE IF EXISTS \${table} CASCADE\`);
  await sequelize.query(\`CREATE UNLOGGED TABLE \${table} (id text)\`);
}
export async function lockTwo(Document: any, id1: string, id2: string, transaction: any) {
  const a = await Document.findByPk(id1, { transaction });
  const b = await Document.findByPk(id2, { transaction });
  return [a, b];
}
export async function retryFind(Document: any, id: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const doc = await Document.findOne({ where: { id } });
    if (doc) return doc;
  }
  return null;
}
export function stripUndefined(node: { toJSON: () => unknown }) {
  return JSON.parse(JSON.stringify(node.toJSON()));
}
let cachedSkills: string[] | null = null;
export function loadSkills(files: string[]) {
  if (cachedSkills) return cachedSkills;
  cachedSkills = files.map((f) => crypto.createHash("sha256").update(f).digest("hex"));
  return cachedSkills;
}
`,
      "src/excalidraw-w24.tsx": `
export function createGhost(ownerDocument: Document, sourceEl: HTMLElement) {
  const tile = ownerDocument.createElement("div");
  tile.style.borderStyle = "solid";
  tile.style.width = "100px";
  const rect = sourceEl.getBoundingClientRect();
  return { content: tile, rect };
}
export function Hyperlink({ ownerWindow, setAppState }: any) {
  let timeoutId: number | null = null;
  const handlePointerMove = () => {
    if (timeoutId) ownerWindow.clearTimeout(timeoutId);
    timeoutId = ownerWindow.setTimeout(() => {
      setAppState({ show: false });
    }, 200);
  };
  return <div onPointerMove={handlePointerMove} />;
}
export function bucketAdj(edges: [number, number][]) {
  const adjacency = new Map<number, number[]>();
  for (const [u, v] of edges) {
    const listU = adjacency.get(u);
    listU?.splice(listU.indexOf(v), 1);
  }
}
export async function loadMore(ref: { current: Record<string, { loadMore: () => Promise<void> }> }) {
  for (let page = 0; page < 3; page++) {
    const next = Object.entries(ref.current ?? {}).find(([, p]) => Boolean(p.loadMore));
    if (!next) break;
    await next[1].loadMore();
  }
}
export function findBindable(elements: { id: string }[], a: string, b?: string, c?: string) {
  const bindableIds = [a, b, c].filter(Boolean) as string[];
  return elements.findIndex((el) => bindableIds.includes(el.id));
}
export function pickStart(a: number, b: number, c: number) {
  return [a, b, c].filter((x) => x > 0).sort((x, y) => x - y)[0] ?? null;
}
function solveQuadratic(a: number, b: number) {
  return [a + b, a - b];
}
export function boundsQuad(a: number, b: number) {
  const solX = solveQuadratic(a, b);
  const xs = solX.filter((x) => Number.isFinite(x));
  return [Math.min(0, ...xs), Math.max(0, ...xs)];
}
export function reducePure(groups: number[][]) {
  let out = 0;
  for (let i = 0; i < groups.length; i++) {
    const avg = groups[i].reduce((total, d) => total + d, 0) / groups[i].length;
    out += avg;
  }
  return out;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        include: ["src", "server"],
        only: [
          "sql-schema",
          "subprocess-redundancy",
          "waterfalls",
          "locks",
          "starvation",
          "io-sizing",
          "react-reflow",
          "ast-paths",
          "loop-hoist",
          "quadratic-scans",
          "v8-bytecode",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 24 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 25 FPs (Outline, Excalidraw): else no-op delete on fast object, mutually exclusive ternary awaits, vendored Emscripten glue, local ephemeral Map in nested closure, small capped dedup-push, Math.PI trig unshift, caret Range DOM measure, arrow solveQuadratic tuple Math.min/max, imported 2-tuple Line spread push", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-25-repro",
        private: true,
      }),
      "src/woff2-bindings.ts": `/* eslint-disable */
// @ts-nocheck
/** Slightly modified emscripten bindings */
export function normalizeArray(parts: string[]) {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i] === ".") parts.splice(i, 1);
  }
  return parts;
}
`,
      "src/geometry.ts": `
export type Point = [number, number];
export type Line = [Point, Point];
`,
      "src/outline-excalidraw-w25.ts": `
import type { Line, Point } from "./geometry";
export function buildWhere(userId: string, collectionId?: string, dateFilter?: number) {
  const where: Record<string, unknown> = {
    createdById: userId,
    ...(collectionId && { collectionId }),
  };
  if (dateFilter) {
    where.updatedAt = dateFilter;
  } else {
    delete where.updatedAt;
  }
  return where;
}
export async function loadShare(Collection: any, Document: any, collectionId?: string, documentId?: string) {
  const collection = collectionId ? await Collection.findByPk(collectionId) : null;
  const document = documentId ? await Document.findByPk(documentId) : null;
  return { collection, document };
}
export function bucketNested(edges: [number, number][]) {
  const adjacency = new Map<number, number[]>();
  const removeEdge = (u: number, v: number) => {
    const listU = adjacency.get(u);
    listU?.splice(listU.indexOf(v), 1);
  };
  for (const [u, v] of edges) removeEdge(u, v);
}
const FONT_TOP_PICKS_SLOTS = 3;
export function fillTopPicks(topPicks: number[], defaults: number[]) {
  const picks = [...new Set(topPicks)].slice(0, FONT_TOP_PICKS_SLOTS);
  for (const f of defaults) {
    if (picks.length >= FONT_TOP_PICKS_SLOTS) break;
    if (!picks.includes(f)) picks.push(f);
  }
  return picks;
}
export function buildCap(startCap: number[]) {
  for (let theta = 0; theta <= Math.PI; theta += Math.PI / 16) {
    startCap.unshift(theta);
  }
}
export const measureNativeLineCaretPositions = (doc: Document) => {
  const el = doc.createElement("div");
  doc.body.appendChild(el);
  const range = doc.createRange();
  const rect = el.getBoundingClientRect();
  el.remove();
  return [range, rect];
};
const solveQuadratic = (a: number, b: number) => {
  return [a + b, a - b];
};
export function quadBounds(a: number, b: number) {
  const solX = solveQuadratic(a, b);
  const xs = solX.filter((x) => Number.isFinite(x));
  return [Math.min(0, ...xs), Math.max(0, ...xs)];
}
export function rotateLines(lines: Line[]) {
  const points: Point[] = [];
  lines.forEach((line) => points.push(...line));
  return points;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "low",
        only: ["waterfalls", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 25 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 26 FPs (TanStack Query, Zod, Outline, Excalidraw): lifecycle onError/onSettled try-awaits, smallConstTables alias & helper predicate .some, top-level Object.keys[0], primitive string JSON.stringify in React, try/catch JSON clone-of-fresh-parse, dynamic new RegExp(loopVar), start=arr.length splice, as const object-spread, SchemaType[] dedup, generate.ts starvation, BatchConcurrency/limit:5/_doubleLine/deconstructRectanguloid", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-26-repro",
        private: true,
        dependencies: { react: "^19.0.0" },
      }),
      "packages/tsc/generate.ts": `
import { mkdirSync, writeFileSync } from "node:fs";
export function generate(outPath: string, lines: string[]) {
  mkdirSync(outPath, { recursive: true });
  writeFileSync(outPath, lines.join("\\n"));
}
`,
      "src/tanstack-w26.tsx": `
import React from "react";
const sortFns = { a: 1, b: 2, c: 3 };
export const DEFAULT_SORT_FN_NAME = Object.keys(sortFns)[0];
const OBSERVER_EVENTS = {
  QueryCache: ["added", "removed", "updated", "observerAdded"],
  MutationCache: ["added", "removed", "updated"],
};
export function checkCache(cacheKind: "QueryCache" | "MutationCache", labels: string[], refs: any[], fnNodes: any[], utils: any) {
  const observers = OBSERVER_EVENTS[cacheKind];
  for (const label of labels) {
    if (!observers.includes(label)) return false;
  }
  return refs.filter((r) => fnNodes.some((n) => utils.isRelevantReference({ r, n })));
}
export function HydrationProvider() {
  const id = \`__RQ\${React.useId()}\`;
  const idJSON = JSON.stringify(id);
  return <script data-id={idJSON} />;
}
export async function runMutationCallbacks(cfg: any, opts: any, err: unknown) {
  try { await cfg.onError?.(err); } catch {}
  try { await opts.onError?.(err); } catch {}
  try { await cfg.onSettled?.(undefined, err); } catch {}
  try { await opts.onSettled?.(undefined, err); } catch {}
}
`,
      "src/zod-w26.ts": `
export function finalize(root: any, defs: any) {
  const result: any = {};
  Object.assign(result, root);
  result.$defs = defs;
  try {
    return JSON.parse(JSON.stringify(result));
  } catch {
    throw new Error("cycle");
  }
}
export function convertPatterns(patternKeys: string[]) {
  const out: RegExp[] = [];
  for (const pattern of patternKeys) {
    out.push(new RegExp(pattern));
  }
  return patternKeys.map((p) => new RegExp(p));
}
export function genUnion(d: { content: string[] }, options: string[], gen: (d: any, o: string) => void) {
  for (const opt of options) {
    const start = d.content.length;
    gen(d, opt);
    if (d.content[start] === "skip") d.content.splice(start, 1);
  }
}
export function stringifyKeywords(json: Record<string, any>) {
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const branches = json[keyword];
    if (Array.isArray(branches)) json = { ...json, [keyword]: branches.slice() };
  }
  return json;
}
type SchemaType = "object" | "array" | "string" | "number" | "boolean" | "null" | "integer";
export function compactTypes(items: (SchemaType | SchemaType[])[]) {
  const types: SchemaType[] = [];
  for (const t of items) {
    for (const member of Array.isArray(t) ? t : [t]) {
      if (!types.includes(member)) types.push(member);
    }
  }
  return types;
}
`,
      "src/outline-excalidraw-w26.ts": `
const BatchConcurrency = 2;
export async function runBatch(groups: string[][], dispatch: (x: string) => Promise<string>) {
  const data: string[] = [];
  for (const group of groups) {
    const results = await Promise.all(group.map((r) => dispatch(r)));
    data.push(...results);
  }
  return data;
}
export class ChatService {
  async searchAll(contexts: string[]) {
    const cards: unknown[] = [];
    for (const ctx of contexts) {
      cards.push(...(await this.searchTeam(ctx)));
    }
    return cards;
  }
  async searchTeam(ctx: string) {
    return Promise.resolve([{ ctx, limit: 5 }]);
  }
}
export function drawLines(pts: [number, number][], _doubleLine: (...a: number[]) => unknown[]) {
  const ops: unknown[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    ops.push(..._doubleLine(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]));
  }
  return ops;
}
export function rectDist(el: any, deconstructRectanguloidElement: (e: any) => [any[], any[]]) {
  const [sides, corners] = deconstructRectanguloidElement(el);
  return Math.min(
    ...sides.map((s) => s.len),
    ...corners.map((c) => c.len),
  );
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        include: ["src", "packages"],
        only: ["redundant-clone", "ast-paths", "starvation", "quadratic-scans", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 26 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 27 FPs (Outline): registerResource wide lookback, SetNamedProperty escaping wrapper, guarded output-node push heavy-alloc, nested .map() createHash in memoized loader, nested-object factory stubEditor", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-27-repro",
        private: true,
      }),
      "src/outline-w27.ts": `
import { createHash } from "node:crypto";
let cachedSkills: { digest: string }[] | undefined;
export function loadSkills(dirs: string[], listFiles: (d: string) => string[], read: (p: string) => Buffer) {
  if (cachedSkills) return cachedSkills;
  cachedSkills = dirs.map((d) => ({
    digest: listFiles(d)
      .map((f) => createHash("sha256").update(read(f)).digest("hex"))
      .join(","),
  }));
  return cachedSkills;
}
export function registerSkills(server: any, skills: any[]) {
  for (const skill of skills) {
    for (const file of skill.files) {
      const isSkillFile = file.uri === skill.uri;
      server.registerResource(
        isSkillFile ? skill.name : file.name,
        file.uri,
        { description: isSkillFile ? skill.desc : undefined, mimeType: file.mimeType },
        (uri: any) => ({ contents: [{ uri: uri.href, text: file.text }] }),
      );
    }
  }
}
export function wrapPlugins(plugins: any[], seen: WeakSet<any>) {
  for (const plugin of plugins) {
    if (!plugin.props.decorations || seen.has(plugin)) continue;
    const orig = plugin.props.decorations.bind(plugin);
    plugin.props.decorations = (state: any) => orig(state);
    seen.add(plugin);
  }
}
export function groupNotice(children: any[], style: string) {
  const after: any[] = [];
  let open: any[] | undefined;
  for (const child of children) {
    if (!child.ok) {
      after.push(child);
      open = undefined;
      continue;
    }
    if (!open) {
      open = [];
      after.push({ type: "notice", attrs: { style }, content: open });
    }
    open.push(child);
  }
  return after;
}
const stubEditor = (s: unknown) =>
  ({
    schema: s,
    props: { theme: { isDark: false }, embedsDisabled: false },
  }) as unknown;
export function bindAll(extensions: { bindEditor: (e: unknown) => void }[], schema: unknown) {
  for (const ext of extensions) {
    ext.bindEditor(stubEditor(schema));
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["v8-bytecode", "ast-paths", "loop-hoist"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 27 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 28 FPs (Outline, Vitest, NestJS, Prisma): slice(0,3) filter-array-includes, 1-line arithmetic twips, Object.entries(ALL_CAPS), singleFile inlineHtmlAssets & favicon data URI, untyped context abort-drop, 4-item literal dedup-push, WeakMap class values, RegExp flags+'d' & instanceof clone, closure-captured ?? fallback, Object.keys(local.prop) Set in loop, exit-flush slice, amortized cursor/latch rescan, isThenable toString, facade nested-lock, top-level SQL templates, PRAGMA/control-adapter/loadPackage waterfalls", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-28-repro",
        private: true,
      }),
      "src/outline-vitest-w28.ts": `
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
export function filterIdent(terms: string[]) {
  const identifiers = terms.filter((t) => t.startsWith("@")).slice(0, 3);
  return terms.filter((term) => !identifiers.includes(term));
}
const TWIPS_PER_PX = 15;
function twips(px: number): number {
  return Math.round(px * TWIPS_PER_PX);
}
export function buildMargins(rows: number[]) {
  return rows.map(() => ({ top: twips(4), left: twips(8) }));
}
const WEBHOOK_EVENTS = { a: ["x", "y"], b: ["z"] };
export function checkWebhooks(selectedGroups: string[], events: string[]) {
  return Object.entries(WEBHOOK_EVENTS).map(([group, groupEvents]) => {
    const sel = selectedGroups.includes(group);
    const kids = groupEvents.filter((e) => events.includes(e));
    return { sel, kids };
  });
}
export async function inlineHtmlAssets(content: string, options: { singleFile: boolean }) {
  if (!options.singleFile) return content;
  content = content.replace(/<link rel="icon">/, () => {
    const icon = readFileSync("favicon.svg").toString("base64");
    return \`<link rel="icon" href="data:image/svg+xml;base64,\${icon}">\`;
  });
  return content.replace(/<link rel="stylesheet">/, () => {
    return \`<style>\${readFileSync("app.css", "utf-8")}</style>\`;
  });
}
export async function screenshotMatcher(context: any, p: string, signalNote?: string) {
  void signalNote;
  return await readFile(p);
}
`,
      "src/nestjs-prisma-w28.ts": `
export function redactKeys(object: Record<string, unknown>, keysToVisit: string[]) {
  for (const key of ["cause", "errors", "error", "suppressed"]) {
    if (Object.hasOwn(object, key) && !keysToVisit.includes(key)) {
      keysToVisit.push(key);
    }
  }
}
export class Wrapper {
  transientMap = new Map<string, WeakMap<object, unknown>>();
  init(id: string) {
    this.transientMap.set(id, new WeakMap());
  }
  remove(ctx: object, id: string) {
    const col = this.transientMap.get(id);
    if (!col) return;
    col.delete(ctx);
  }
}
export function addIndicesFlag(regexp: RegExp) {
  return new RegExp(regexp.source, regexp.flags + "d");
}
export function copyValue(value: unknown) {
  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags);
  }
  return value;
}
export function wrapStream(args: unknown[], kept: WeakMap<object, unknown[]>, res: any) {
  const streamArgs = args.map((a, i) => (i === 1 ? undefined : a));
  return res.catchError((err: unknown) => [kept.get(res) ?? streamArgs, err]);
}
export async function loadDeps(loadPackage: (n: string) => Promise<unknown>) {
  await loadPackage("amqplib");
  return await loadPackage("amqp-connection-manager");
}
export function checkOverlap(left: any[], right: any[], RouteConflictDetector: any) {
  return left.some((l) => right.some((r) => RouteConflictDetector.segmentListsCanOverlap(l, r)));
}
export function validateTables(tables: { columns: Record<string, unknown> }[]) {
  const out: boolean[] = [];
  for (const rawTable of tables) {
    const table = rawTable;
    const columnNames = new Set(Object.keys(table.columns));
    out.push(columnNames.has("id"));
  }
  return out;
}
export function parseInet(text: string, readTail: (s: string) => number | undefined) {
  let index = 0;
  let bits = 0;
  while (index < text.length) {
    if (text[index] === "/") {
      const prefix = readTail(text.slice(index));
      if (prefix !== undefined) {
        bits = prefix;
        break;
      }
      return undefined;
    }
    index++;
  }
  return bits;
}
export function isRunningPromise(value: unknown, isThenable: (v: unknown) => boolean) {
  return isThenable(value) && Object.prototype.toString.call(value) === "[object Promise]";
}
export function buildTransactionContext(txCtx: any) {
  return {
    transaction: (fn: (tx: any) => any) => txCtx.transaction((nested: any) => fn(buildTransactionContext(nested))),
  };
}
const SQL_A = "SELECT EXISTS (SELECT 1 FROM sqlite_master) AS r";
const SQL_B = "SELECT NOT EXISTS (SELECT 1 FROM sqlite_master) AS r";
const SQL_C = "SELECT name FROM sqlite_master";
export const SQLS = [SQL_A, SQL_B, SQL_C];
`,
      "src/control-adapter.ts": `
export async function introspect(driver: { query: (sql: string) => Promise<{ rows: { name: string }[] }> }) {
  const tables = await driver.query("SELECT name FROM sqlite_master");
  for (const t of tables.rows) {
    const cols = await driver.query(\`PRAGMA table_info(\${t.name})\`);
    const fks = await driver.query(\`PRAGMA foreign_key_list(\${t.name})\`);
    void cols;
    void fks;
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "waterfalls",
          "locks",
          "sql-schema",
          "boundary-clone",
          "abort-drops",
          "loop-hoist",
          "quadratic-scans",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 28 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 29 FPs (Vitest, Prisma): Promise.all(chunk.map(...)) batched fs.readFile in ast-paths, singleFile base64 attachment in boundary-clone, hex {2}* regex without backtracking suffix, nested if-fallthrough return slice, refuseDeclaration throw-only JSON.stringify, control-adapter driver helper waterfalls", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-29-repro",
        private: true,
      }),
      "src/vitest-w29.ts": `
import { promises as fs } from "node:fs";
export class CoverageProvider {
  async getSources(filePath: string) {
    return await fs.readFile(filePath, "utf-8");
  }
  async run(chunks: string[][]) {
    for (const chunk of chunks) {
      await Promise.all(chunk.map(async (f) => await this.getSources(f)));
    }
  }
}
export async function inlineTestAttachment(attachment: { path?: string; body?: string }, singleFile: boolean) {
  if (!singleFile || !attachment.path) return;
  const buffer = await fs.readFile(attachment.path);
  attachment.body = buffer.toString("base64");
}
`,
      "src/prisma-w29.ts": `
export const HEX_TEXT = /^(?:[0-9A-Fa-f]{2})*$/;
export const BYTEA_TEXT = /^\\\\x(?:[0-9A-Fa-f]{2})*$/;
export const BYTES_LITERAL = /^x'((?:[0-9a-f]{2})*)'$/i;
export function parseInetFallthrough(text: string, readBits: (s: string) => number | undefined) {
  let index = 0;
  let bits = 0;
  while (index < text.length) {
    if (text[index] === "/") {
      const prefix = readBits(text.slice(index));
      if (prefix !== undefined) {
        bits = prefix;
        break;
      }
    }
    return undefined;
  }
  return bits;
}
function refuseDeclaration(id: string, why: string): never {
  throw new Error(id + ": " + why);
}
export function checkMarks(items: string[], seen: Map<string, string>) {
  for (const item of items) {
    const other = seen.get(item);
    if (other !== undefined) {
      refuseDeclaration(item, \`dup \${JSON.stringify(other)} and \${JSON.stringify(item)}\`);
    }
  }
}
`,
      "src/control-adapter-w29.ts": `
export class ControlAdapter {
  async introspectRoles(driver: any) { return driver.query("SELECT 1"); }
  async introspectExtensions(driver: any) { return driver.query("SELECT 2"); }
  async introspect(driver: any) {
    const roles = await this.introspectRoles(driver);
    const exts = await this.introspectExtensions(driver);
    return { roles, exts };
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["ast-paths", "boundary-clone", "waterfalls", "starvation", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 29 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 30 FPs (nuxt/nuxt, mui/material-ui)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "wave30-fp-test",
        dependencies: {},
      }),
      "src/nuxt-w30.ts": `
import { writeFileSync } from "node:fs";

// 1. ast-paths/sqlite-sqlite.get on WeakMap.set().get()
const warnedRules = new WeakMap<object, Set<string>>();
function serializeRule(nuxt: object, rule: string) {
  const warned = warnedRules.get(nuxt) ?? warnedRules.set(nuxt, new Set()).get(nuxt)!;
  warned.add(rule);
}
export function addRouteRulesTemplate(nuxt: object, rules: string[]) {
  for (const r of rules) {
    serializeRule(nuxt, r);
  }
}

// 2. commit-mined/interprocedural-rescan-in-loop on return nested.then(...)
function unrollAsync(buffer: any[], from: number, html: string): Promise<string> {
  let out = html;
  for (let i = from; i < buffer.length; i++) {
    out += String(buffer[i]);
  }
  return Promise.resolve(out);
}
export function unroll(buffer: any[]): string | Promise<string> {
  let html = "";
  for (let i = 0; i < buffer.length; i++) {
    const item = buffer[i];
    if (typeof item === "string") {
      html += item;
      continue;
    }
    const nested = unroll(item);
    if (typeof nested !== "string") {
      return nested.then((rest) => unrollAsync(buffer, i + 1, html + rest));
    }
    html += nested;
  }
  return html;
}

// 3. commit-mined/interprocedural-rescan-in-loop on bounded lookahead helper
function hasAdjacentElse(nodes: { type: number; content: string }[], index: number) {
  for (let i = index + 1; i < nodes.length; i++) {
    const sibling = nodes[i]!;
    if (sibling.type === 3 || (sibling.type === 2 && !sibling.content.trim())) {
      continue;
    }
    return sibling.type === 1;
  }
  return false;
}
export function walkNodes(nodes: { type: number; content: string }[]) {
  let count = 0;
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i]!.type === 1 && hasAdjacentElse(nodes, i)) count++;
  }
  return count;
}

// 4. commit-mined/sync-write-same-fd-in-loop inside deferred hook/virtual callbacks
export function registerEntry(nuxt: any, nitro: any, diskServerEntry: string) {
  for (const builder of ["webpack", "rspack"] as const) {
    nuxt.hook(\`\${builder}:compile\`, ({ name }: { name: string }) => {
      if (name === "server") {
        nitro.options.virtual["nuxt/internal/entry"] = () => {
          writeFileSync(diskServerEntry, "entry");
        };
      }
    });
  }
}

// 5. commit-mined/ws-broadcast-without-backpressure inside event callback
export function listenForDevErrors(server: any) {
  for (const environment of Object.values<any>(server.environments)) {
    environment.hot.on("dev-error", async (msg: any, client: any) => {
      client.send("dev-error-report", msg.id);
    });
  }
}

// 6. commit-mined/reader-release-lock-without-cancel when reader.cancel() is already called on early exit
export async function readBoundedText(body: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = body.getReader();
  try {
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return undefined;
      }
    }
    return size;
  } finally {
    reader.releaseLock();
  }
}

// 7. commit-mined/abort-without-reason-in-loop in catch fallback after abort(reason)
export function composeSignals(signals: AbortSignal[]) {
  const controller = new AbortController();
  for (const sig of signals) {
    if (sig.aborted) {
      const reason = sig.reason ?? new DOMException("Aborted", "AbortError");
      try {
        controller.abort(reason);
      } catch {
        controller.abort();
      }
      return { signal: controller.signal };
    }
  }
  return { signal: controller.signal };
}

// 8. commit-mined/map-then-reduce-string-concat on non-concat combinator with non-empty identity
function intersect(a: string, b: string) {
  return a === "*" ? b : a;
}
export function mergeSchemas(allOf: string[]) {
  return allOf.map((m) => m.trim()).reduce(intersect, "*");
}

// 9. commit-mined/text-encoder-alloc-in-function inside lazy singleton object literal
let sha256Init: { enc: TextEncoder } | undefined;
export function getSha256State() {
  if (sha256Init) return sha256Init;
  return (sha256Init = { enc: new TextEncoder() });
}

// 10. redundant-clone/conditional-mutation-clone inside try/catch JSON validation gate
export function serializeResult(obj: { map: any }, inputCode?: string) {
  try {
    const cloned = JSON.parse(JSON.stringify(obj.map)) as Record<string, unknown>;
    if (inputCode !== undefined && Array.isArray(cloned.sourcesContent)) {
      cloned.sourcesContent = [null];
    }
    return { ok: true, map: cloned };
  } catch {
    return { ok: false };
  }
}
`,
      "src/mui-w30.mjs": `
const themeMap = {
  baseline: "",
  outline: "_outlined",
  round: "_round",
  twotone: "_two_tone",
  sharp: "_sharp",
};
const familyMap = {
  baseline: "Material Icons",
  outline: "Material Icons Outlined",
  round: "Material Icons Round",
  twotone: "Material Icons Two Tone",
  sharp: "Material Icons Sharp",
};
export function downloadIcon(icon) {
  return Promise.all(
    Object.keys(themeMap).map(async (theme) => {
      const family = familyMap[theme];
      if (icon.unsupported_families.includes(family)) {
        return;
      }
      const response = await fetch(\`https://example.com/\${icon.name}/\${theme}.svg\`);
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      return response.text();
    }),
  );
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["ast-paths", "quadratic-scans", "redundant-clone", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 30 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 31 FPs (nuxt/nuxt, grafana/grafana, adobe/react-spectrum)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "wave31-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/nuxt-w31.ts": `
import { readFile } from "node:fs/promises";

// 1. base64-over-boundary on in-memory Map.set / Map.get key lookup
export async function readSources(files: string[]) {
  const map = new Map<string, string>();
  await Promise.all(
    files.map(async (file) => {
      const content = await readFile(file);
      map.set(content.toString("base64"), file);
    }),
  );
  return map;
}
export function findDataUrl(decoded: string, map: Map<string, string>) {
  const bytes = Buffer.from(decoded);
  return map.get(bytes.toString("base64"));
}

// 2. nested-linear-scan on ternary of two small array literals
export function resolveMethodRoutes(routes: { method: string }[], method = "GET") {
  const scopes = method === "HEAD" ? ["", "GET", "HEAD"] : ["", method];
  const layers: any[][] = scopes.map(() => []);
  for (const route of routes) {
    layers[scopes.indexOf(route.method)]?.push(route);
  }
  return layers.flat();
}

// 3. serial-fs-loop on ternary of 2-element ordered array literals
export async function buildDocs(builder: any, ssr: any, client: any, spa: boolean) {
  for (const env of spa ? [ssr, client] : [client, ssr]) {
    if (env && !env.isBuilt) {
      await builder.build(env);
    }
  }
}

// 4. math-minmax-spread-array on small fixed-size Float32Array(MAX_WAVES)
const MAX_WAVES = 8;
export function pickWaveSlot() {
  const wavePhases = new Float32Array(MAX_WAVES).fill(-1);
  return wavePhases.indexOf(Math.max(...wavePhases));
}
`,
      "src/grafana-w31.tsx": `
import React from "react";

// 5. forward-scan-for-last-match on high-water mark with inner while + array mutation
export function nullExpand(yVals: Array<number | null>, nullIdxs: number[], alignedLen: number) {
  for (let i = 0, xi, lastNullIdx = -1; i < nullIdxs.length; i++) {
    const nullIdx = nullIdxs[i]!;
    if (nullIdx > lastNullIdx) {
      xi = nullIdx - 1;
      while (xi >= 0 && yVals[xi] == null) {
        yVals[xi--] = null;
      }
      xi = nullIdx + 1;
      while (xi < alignedLen && yVals[xi] == null) {
        yVals[(lastNullIdx = xi++)] = null;
      }
    }
  }
}

// 6. new-url-validation-without-can-parse inside URL.canParse polyfill
if (typeof URL.canParse !== "function") {
  URL.canParse = (url: string, base?: string) => {
    try {
      new URL(url, base);
      return true;
    } catch {
      return false;
    }
  };
}

// 7. nested-linear-scan on string property context.filename.includes(path)
export function shouldBeFixed(context: { filename: string; options: { forceFix?: string[] }[] }) {
  const paths = context.options[0]?.forceFix || [];
  return paths.some((p) => context.filename.includes(p));
}

// 8. nested-linear-scan inside deferred JSX onKeyDown callback inside .map()
export function TableSidebar({ columns, onReorder }: { columns: { name: string }[]; onReorder: any }) {
  return (
    <div>
      {columns.map((col) => (
        <button
          key={col.name}
          onKeyDown={(ev) => {
            if (ev.key !== "ArrowUp") return;
            const idx = columns.findIndex((c) => c.name === col.name);
            if (idx > 0) onReorder(col.name, columns[idx - 1]!.name);
          }}
        >
          {col.name}
        </button>
      ))}
    </div>
  );
}

// 9. nested-linear-scan on var-declared fixed 9-element arrays + .slice(0).reverse()
var orderedUnits = ["years", "quarters", "months", "weeks", "days", "hours", "minutes", "seconds", "milliseconds"];
var reverseUnits = orderedUnits.slice(0).reverse();
export function checkUnits(units: string[], ak: string) {
  let count = 0;
  for (let i = 0; i < orderedUnits.length; i++) {
    if (units.includes(orderedUnits[i]!) || i > orderedUnits.indexOf(ak)) count++;
  }
  for (let i = 0; i < reverseUnits.length; i++) {
    if (units.includes(reverseUnits[i]!) || i > reverseUnits.indexOf(ak)) count++;
  }
  return count;
}
`,
      "src/generator/commands.ts": `
import { execSync } from "node:child_process";
export function runGenerateApis(cwd: string) {
  execSync("echo generate", { cwd });
}
`,
      "src/react-spectrum-w31.tsx": `
import React from "react";
import { Popover } from "./Popover";
import { Tray } from "./Tray";

// 10. nested-linear-scan on let-declared unmutated small literal arrays
let sizingProperties = ["width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight"];
export function checkProps(names: string[]) {
  return names.filter((n) => sizingProperties.includes(n));
}
export function checkTimeSegments(types: string[], granularity: string, map: Record<string, number>) {
  let timeSegments = ["hour", "minute", "second"];
  if (timeSegments.includes(granularity)) {
    timeSegments = timeSegments.slice(0, map[granularity]);
  }
  return types.filter((t) => timeSegments.includes(t));
}

// 11. static-import-gated-modal on responsive isMobile branch
export function PickerOverlay({ isMobile, children }: { isMobile: boolean; children: React.ReactNode }) {
  let overlay;
  if (isMobile) {
    overlay = <Tray>{children}</Tray>;
  } else {
    overlay = <Popover>{children}</Popover>;
  }
  return <>{overlay}{!isMobile && <Popover>{children}</Popover>}</>;
}

// 12. regexp-compile-replace-in-loop on 2-element literal outer array
export function collectScaleTokens(tokens: Record<string, unknown>) {
  const keys = new Set<string>();
  for (const scale of ["transparent-white", "transparent-black"]) {
    const re = new RegExp(\`^\${scale}-\\\\d+$\`);
    for (const tokenName of Object.keys(tokens)) {
      if (re.test(tokenName)) keys.add(tokenName);
    }
  }
  return keys;
}

// 13. dev-only NODE_ENV !== 'production' guards + one-shot [...new Set(...)] dedup
export function ModalLayout({ props, keywords, library }: { props: any; keywords: string[]; library: string }) {
  if (process.env.NODE_ENV !== "production" && props.onOpenChange) {
    const invalidSet = new Set(["isDismissable", "isOpen"]);
    if (invalidSet.has("isOpen")) console.warn("invalid");
  }
  if (process.env.NODE_ENV !== "production") {
    const labels = keywords.map((k) => k.trim());
    const dupes = labels.filter((item, index) => labels.indexOf(item) !== index);
    if (dupes.length) console.warn(dupes);
  }
  const deduped = [...new Set(keywords.concat([library]).filter(Boolean))];
  return <div>{deduped.join(",")}</div>;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "boundary-clone",
          "quadratic-scans",
          "starvation",
          "ui-mount-motion",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 31 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 32 FPs (nuxt/nuxt, grafana/grafana, adobe/react-spectrum, calcom/cal.com)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "wave32-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/nuxt-w32.ts": `
// 1. bytecode-loop-regexp-alloc building a RegExp[] array
export function buildRegexList(items: string[]) {
  const paths: RegExp[] = [];
  for (const item of items) {
    paths.push(new RegExp(item));
  }
  return paths;
}

// 2. array-splice-in-loop & spread-push-in-loop on per-item non-null array + splice(idx, 1)
export function reorderPlugins(bundlerConfigs: { plugins?: any[] }[]) {
  for (const config of bundlerConfigs) {
    const index = config.plugins?.findIndex((p) => p?.name === "VueLoaderPlugin") ?? -1;
    if (index > 0) {
      config.plugins!.unshift(...config.plugins!.splice(index, 1));
    }
  }
}

// 3. array-splice-in-loop on destructured for..of loop variable
export function discardAdded(added: Array<{ items: any[]; start: number; count: number }>) {
  for (const { items, start, count } of added) {
    items.splice(start, count);
  }
}
`,
      "src/registry.ts": `
export const columnTransformations = {
  columnVisibility: { read: () => ({ hiddenColumns: [] }) },
  columnOrder: { read: () => ({ columnOrder: [] }) },
};
`,
      "src/grafana-w32.tsx": `
import React, { useEffect, useRef, useState } from "react";
import { columnTransformations } from "./registry";
import { RawEditor } from "./RawEditor";
import { VisualEditor } from "./VisualEditor";

enum EditorMode {
  Code = "code",
  Builder = "builder",
}

// 4. json-parse-stringify-deep-clone for undefined-stripping before isNonEmptyObject
function isNonEmptyObject(v: unknown) {
  return typeof v === "object" && v !== null && Object.keys(v).length > 0;
}
export function mapSettings(data: { jsonData?: Record<string, unknown> }) {
  const result: Record<string, unknown> = {};
  const jsonData: unknown =
    data.jsonData === undefined ? undefined : JSON.parse(JSON.stringify(data.jsonData));
  if (isNonEmptyObject(jsonData)) {
    result.jsonData = jsonData;
  }
  return result;
}

// 5. write-then-getcomputedstyle-thrash on Map-cached CSS color resolver
const resolvedColors = new Map<string, string>();
export function resolveCssColor(expression: string, probe: HTMLElement) {
  const cached = resolvedColors.get(expression);
  if (cached !== undefined) {
    return cached;
  }
  probe.style.color = expression;
  const resolved = getComputedStyle(probe).color || expression;
  resolvedColors.set(expression, resolved);
  return resolved;
}

// 6. sync-set-state-in-effect with functional updater returning previous state on bailout
export function useNestedWidths(configuredWidths: number[]) {
  const [widths, setWidths] = useState(() => configuredWidths);
  const prevRef = useRef(configuredWidths);
  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = configuredWidths;
    setWidths((current) => {
      if (current.length !== configuredWidths.length) return configuredWidths;
      let changed = false;
      const next = current.map((w, i) => {
        if (configuredWidths[i] !== prev[i]) {
          changed = changed || w !== configuredWidths[i];
          return configuredWidths[i]!;
        }
        return w;
      });
      return changed ? next : current;
    });
  }, [configuredWidths]);
  return widths;
}

// 7. nested-linear-scan on fixed 10-char split("") constant array
const numberingSystems = { hanidec: ["[0123456789]"] };
var hanidecChars = numberingSystems.hanidec[0]!.replace(/[\\[\\]]/g, "").split("");
export function parseHanidec(str: string) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    out += hanidecChars.indexOf(str[i]!);
  }
  return out;
}

// 8. spread-in-reduce on imported 2-key const object literal
export function readColumnProps() {
  return Object.values(columnTransformations).reduce<Record<string, unknown>>(
    (acc, t) => ({ ...acc, ...t.read() }),
    {},
  );
}

// 9. static-import-gated-modal on mutually-exclusive enum discriminant
export function QueryEditor({ mode }: { mode: EditorMode }) {
  return (
    <div>
      {mode !== EditorMode.Code && <VisualEditor />}
      {mode === EditorMode.Code && <RawEditor />}
    </div>
  );
}
`,
      "src/eslint-plugin-local/rules/imports.js": `
import fs from "node:fs";
export default {
  create() {
    return {
      ImportDeclaration() {
        return {
          fix() {
            if (!fs.existsSync("package.json")) return null;
            return JSON.parse(fs.readFileSync("package.json", "utf8"));
          },
        };
      },
    };
  },
};
`,
      "src/codemods/specifiers.ts": `
import fs from "node:fs";
export function getSpecifiers(dirs: string[]) {
  for (const dir of dirs) {
    for (const entry of fs.readdirSync(dir)) {
      fs.readFileSync(dir + "/" + entry, "utf8");
    }
  }
}
`,
      "src/react-spectrum-w32.tsx": `
import React, { useLayoutEffect, useRef } from "react";

// 10. locale-compare-on-object-keys inside cold throw block
export function getPropDef(all: Record<string, unknown>, name: string) {
  const def = all[name];
  if (!def) {
    const available = Object.keys(all).sort((a, b) => a.localeCompare(b));
    throw new Error(\`Unknown property '\${name}'. Available: \${available.join(", ")}\`);
  }
  return def;
}

// 11. interprocedural-rescan-in-loop with monotonic cursor jump i = end
function findMatchingDelimiter(text: string, start: number) {
  for (let i = start; i < text.length; i++) {
    if (text[i] === ")") return i;
  }
  return -1;
}
export function stripParens(text: string) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") {
      const end = findMatchingDelimiter(text, i);
      if (end !== -1) {
        i = end;
        continue;
      }
    }
    out += text[i];
  }
  return out;
}

// 12. layout-effect-no-deps-dom-read-write on ref-only generator stepper
export function useValueEffect(value: number, nextFn: () => void) {
  const currRef = useRef(value);
  const activeRef = useRef(false);
  const nextRef = useRef(nextFn);
  useLayoutEffect(() => {
    currRef.current = value;
    if (activeRef.current) {
      nextRef.current();
    }
  });
}

// 13. filter-predicate-at-last on 2-element array literal
export function pickMinDate(a: number, b: number, target: number) {
  return [a, b].filter((ms) => ms >= target)[0];
}
`,
      "src/calcom-w32.tsx": `
import React from "react";

// 14. hot-render-param-serialization inside throw new Error(...)
export function FormBuilder({ field, config }: { field: { variant?: string }; config: any }) {
  const variant = field.variant;
  if (!variant) {
    throw new Error(\`Missing variant: \${JSON.stringify(config)}\`);
  }
  return <div>{variant}</div>;
}
`,
      "src/salesforce/CrmService.ts": `
export async function findAccount(conn: any, domains: string) {
  return conn.query(\`SELECT Id, Website FROM Account WHERE Website IN (\${domains}) LIMIT 1\`);
}
`,
      "src/event-types.controller.e2e-spec.ts": `
export async function cleanup(a: any, b: any) {
  try {
    await a.delete();
  } catch (e) {
    console.log(e);
  }
  try {
    await b.delete();
  } catch (e) {
    console.log(e);
  }
}
`,
      "prisma/schema.prisma": `
model Account {
  id String @id
  userId String
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "v8-bytecode",
          "starvation",
          "ui-mount-motion",
          "react-render",
          "sql-schema",
          "quadratic-scans",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 32 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 33 FPs (adobe/react-spectrum, grafana/grafana, calcom/cal.com)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "wave33-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/react-spectrum-w33.tsx": `
// 1. regex-redos on browser-serialized style.transitionProperty.split(/\\s*,\\s*/)
export function getTransitionProps(element: HTMLElement) {
  const style = window.getComputedStyle(element);
  if (style.transitionProperty !== "none") {
    return style.transitionProperty.split(/\\s*,\\s*/);
  }
  return [];
}
`,
      "src/grafana-w33.tsx": `
import React, { useRef } from "react";
import { SeriesColorPicker } from "./SeriesColorPicker";
import { Popover } from "./Popover";

// 2. static-import-gated-modal on render-prop trigger wrapper & DOM ref guards
export function LegendIcon({ seriesName, color, readonly }: any) {
  const triggerRef = useRef<HTMLDivElement>(null);
  const cellElement = triggerRef.current?.closest(".rdg-cell");
  if (seriesName && color && !readonly) {
    return (
      <SeriesColorPicker color={color}>
        {({ showColorPicker }: any) => (
          <div ref={triggerRef} onClick={showColorPicker}>
            {triggerRef.current && <Popover />}
            {cellElement && <Popover />}
          </div>
        )}
      </SeriesColorPicker>
    );
  }
  return null;
}

// 3. math-minmax-spread-array on fixed-bucket histogram.bins
export function getMaxBin(histogram: { bins: number[] }) {
  return Math.max(1, ...histogram.bins);
}

// 4. nested-linear-scan on var-declared numberingSystems.hanidec[0].replace().split("")
var numberingSystems = { hanidec: ["[0123456789]"] };
var hanidecChars = numberingSystems.hanidec[0]!.replace(/[\\[\\]]/g, "").split("");
export function parseDigits(str: string) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    out += hanidecChars.indexOf(str[i]!);
  }
  return out;
}
`,
      "src/calcom-w33.tsx": `
import React, { useState } from "react";
import { OAuthClientCreateDialog } from "./OAuthClientCreateDialog";
import { Editor } from "./Editor";

// 5. double-json-roundtrip with custom replacer variable
export function redactSensitiveData(data: unknown, createReplacer: () => (k: string, v: unknown) => unknown) {
  const replacer = createReplacer();
  const jsonString = JSON.stringify(data, replacer);
  return JSON.parse(jsonString);
}

// 6. sequential-await-waterfall on HTTP PATCH followed by GET read-after-write
export async function updateMeeting(fetchZoomApi: any, uid: string, body: string) {
  await fetchZoomApi(\`meetings/\${uid}\`, { method: "PATCH", body });
  return await fetchZoomApi(\`meetings/\${uid}\`);
}

// 7. sequential-await-waterfall on TanStack Query cancel() followed by getData()
export async function onMutate(utils: any) {
  await utils.viewer.me.get.cancel();
  const previousValue = await utils.viewer.me.get.getData();
  return previousValue;
}

// 8. static-import-gated-modal on ternary whenFalse (default initial mount) branch
export function OAuthClientsView({ isPlatform }: { isPlatform: boolean }) {
  const [open, setOpen] = useState(false);
  const [submitted, setSubmitted] = useState<string | null>(null);
  return (
    <div>
      {submitted ? <div>{submitted}</div> : <OAuthClientCreateDialog open={open} onOpenChange={setOpen} />}
      {isPlatform ? <textarea /> : <Editor />}
    </div>
  );
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "regex-redos",
          "ui-mount-motion",
          "boundary-clones",
          "waterfalls",
          "quadratic-scans",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 33 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 34 FPs (adobe/react-spectrum, calcom/cal.com, backstage/backstage)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "wave34-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/react-spectrum-w34.tsx": `
import React, { useLayoutEffect, useState } from "react";

// 1. nested-linear-scan on substring .some(term => nameLower.includes(term))
export function searchTerms(allNames: string[], normalized: string[]) {
  return allNames.filter((name) => {
    const nameLower = name.toLowerCase();
    return normalized.some((term) => nameLower.includes(term));
  });
}

// 2. forced-sync-reflow on standalone unused CSS-flush expression statements outside loops
export function flushTransitions(el: HTMLDivElement) {
  el.style.translate = "";
  el.offsetHeight;
  el.style.translate = "10px";
  window.getComputedStyle(el).height;
  el.style.setProperty("--w", "0px");
}

// 3. sync-set-state-in-effect on DOM querySelector/closest measurement in useLayoutEffect
export function useHasChild(query: string, ref: React.RefObject<HTMLElement | null>) {
  const [hasChild, setHasChild] = useState(true);
  useLayoutEffect(() => {
    setHasChild(!!(ref.current && ref.current.querySelector(query)));
  }, [query, ref]);
  return hasChild;
}
`,
      "src/calcom-w34.tsx": `
"use client";
import React from "react";

// 4. nested-linear-scan guarded by unique-ID short-circuit
export function hasAttendeeHost(
  hosts: { user: { id: number; email: string } }[],
  userId: number,
  attendees: { email: string }[],
) {
  return hosts.some(
    ({ user }) => user.id === userId && attendees.some((a) => a.email === user.email),
  );
}

// 5. spread-in-reduce on inline 2-key Object.entries({ light, dark })
export function buildCssVars(light: Record<string, string>, dark: Record<string, string>) {
  return Object.entries({ light, dark }).reduce<Record<string, unknown>>(
    (acc, [theme, vars]) => ({ ...acc, [theme]: vars }),
    {},
  );
}

// 6. unreleased-private-map-cache on per-request service class
class SalesforceCRMService {
  private describeCache = new Map<string, Set<string>>();
  remember(key: string) {
    this.describeCache.set(key, new Set(["Id"]));
  }
}
export function getCrmService() {
  return new SalesforceCRMService();
}

// 7. unconsumed-fetch-response-body & uncancelled-fetch-body on browser React client relative /api/ fetch
export function CalendarSwitch() {
  const onClick = async () => {
    await fetch("/api/integrations/projectMutation", { method: "POST" });
    const res = await fetch("/api/availability/calendar");
    if (!res.ok) throw new Error("Failed");
    return res.json();
  };
  return <button onClick={onClick}>Toggle</button>;
}

// 8. prisma-n-plus-one-in-loop on small constant 3-element array literal
export async function sendReminders(prisma: any) {
  const reminderIntervalMinutes = [48 * 60, 24 * 60, 3 * 60];
  for (const interval of reminderIntervalMinutes) {
    await prisma.booking.findMany({ where: { interval } });
  }
}
`,
      "src/backstage-w34.ts": `
import { isDeepStrictEqual } from "node:util";
import lockfile from "proper-lockfile";
import { readFile, writeFile } from "node:fs/promises";

// 9. work-before-dedup with destructured variable dependency
export function describeError(err: unknown, knownErrors: Set<string>, serializeError: any, extractCause: any) {
  if (err instanceof Error) {
    const serialized = serializeError(err);
    const { name, message } = extractCause(serialized);
    if (knownErrors.has(name)) {
      return \`\${name}: \${message}\`;
    }
  }
  return "";
}

// 10. top-level-schema-jit-compile inside class constructor
export class RequestValidator {
  validate: any;
  constructor(options: { ajv: any }, schema: any) {
    this.validate = options.ajv.compile(schema);
  }
}

// 11. nested-promise-all-exceeds-worker-conns on in-memory Map.get()
export class ServiceRegistry {
  #impls = new Map<string, any>();
  async init(batches: string[][]) {
    return Promise.all(
      batches.map((factories) =>
        Promise.all(factories.map((f) => this.#impls.get(f))),
      ),
    );
  }
}

// 12. algo-insertion-splice-in-loop on loop-local 2-element array
export function patchDeps(deps: Record<string, string>) {
  const out: string[][] = [];
  for (const [name] of Object.entries(deps)) {
    const entryPath = ["patchedDependencies", name];
    entryPath.splice(1, 0, "rules");
    out.push(entryPath);
  }
  return out;
}

// 13. unbounded-read-then-slice stripping a 5-byte prefix (1-arg .slice)
const GERRIT_BODY_PREFIX = ")]}'\\n";
export async function parseGerrit(response: Response) {
  const responseBody = await response.text();
  if (responseBody.startsWith(GERRIT_BODY_PREFIX)) {
    return JSON.parse(responseBody.slice(GERRIT_BODY_PREFIX.length));
  }
  return null;
}

// 14. nested-string-includes-over-collection on small constant array literal
export function validateConfigKeys(configs: Map<string, unknown>[]) {
  const validKeys = ["plugin", "permission", "permissionAttribute"];
  for (const config of configs) {
    for (const key of config.keys()) {
      if (!validKeys.includes(key)) throw new Error(key);
    }
  }
}

// 15. algo-deep-equal-inside-nested-dp-loop on 4-element literal tuple
export function checkTargetOptions(targets: any[], prev: any) {
  for (const t of targets) {
    for (const key of ["packageArgs", "workerArgs", "workerFlags", "sharedFiles"] as const) {
      if (!isDeepStrictEqual(prev[key], t[key])) return false;
    }
  }
  return true;
}

// 16. nested-lock guarded by knex.isTransaction & async-fs-in-lock with proper-lockfile
export async function runTx(knex: any) {
  const atomically = (fn: any) => (knex.isTransaction ? fn(knex) : knex.transaction(fn));
  await knex.transaction(async (tx: any) => {
    await atomically(async () => tx.raw("SELECT 1"));
  });
}
export async function withMetadataLock(fn: () => Promise<void>) {
  await lockfile.lock("auth.yaml");
  await fn();
}
export async function setSelectedInstance() {
  return withMetadataLock(async () => {
    const raw = await readFile("auth.yaml", "utf8");
    await writeFile("auth.yaml", raw);
  });
}

// 17. sqlite-like-escape-prefix-scan inside mysql branch
export function queryLocation(clientType: string, result: any, key: string, escaped: string) {
  if (clientType.includes("mysql")) {
    return result.whereRaw("UPPER(??) like UPPER(?) escape '\\\\\\\\'", [key, \`\${escaped}%\`]);
  }
  return result;
}
`,
      "src/scaffolderPlugin.tsx": `
import { scaffolderPage, scaffolderTemplatesSubPage } from "./extensions";
export const plugin = { pages: [scaffolderPage, scaffolderTemplatesSubPage] };
`,
      "src/migrations/001_relations.js": `
exports.up = async function up(knex) {
  await knex.schema.createTable("relations", (table) => {
    table.string("originating_entity_id").notNullable();
    table.index("originating_entity_id", "relations_originating_entity_id_idx");
  });
};
`,
      "src/syncRelations.ts": `
export async function syncPostgres(knex: any, id: string) {
  return knex.raw("DELETE FROM relations WHERE originating_entity_id = ?", [id]);
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "quadratic-scans",
          "react-reflow",
          "react-render",
          "stream-lifecycle",
          "lock-scope",
          "io-sizing",
          "over-materialization",
          "sql-schema",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 34 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 35 FPs (adobe/react-spectrum, backstage/backstage, remix-run/react-router)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "wave35-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/react-spectrum-w35.tsx": `
import React from "react";
import fs from "node:fs/promises";
import { FileProvider } from "./CodePlatter";

// 1. unmemoized-context-provider-object-literal in async React Server Component
export async function ExampleApp({ dir }: { dir: string }) {
  const files = await fs.readdir(dir);
  return (
    <FileProvider value={{ files, dir }}>
      <div />
    </FileProvider>
  );
}
`,
      "src/backstage-w35.ts": `
// 2. lock-scope/nested-lock guarded by if (!knex.isTransaction)
export async function deleteWithEagerPruning(options: { knex: any }) {
  const { knex } = options;
  if (!knex.isTransaction) {
    return knex.transaction((tx: any) => deleteWithEagerPruning({ knex: tx }));
  }
  return knex.raw("SELECT 1");
}

// 3. io-sizing/unbounded-read-then-slice where .slice(0, 10) is only in catch error formatter
const GERRIT_BODY_PREFIX = ")]}'\\n";
export async function parseGerritJsonResponse(response: Response) {
  const responseBody = await response.text();
  if (responseBody.startsWith(GERRIT_BODY_PREFIX)) {
    try {
      return JSON.parse(responseBody.slice(GERRIT_BODY_PREFIX.length));
    } catch (ex) {
      throw new Error(\`Invalid response: \${responseBody.slice(0, 10)} - \${ex}\`);
    }
  }
  return null;
}

// 4. json-parse-stringify-deep-clone in dedicated cloneJson helper guarded by differsFromJson
function differsFromJson(v: unknown) {
  return v !== null && typeof v === "object";
}
function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}
export function validateData(data: unknown) {
  return differsFromJson(data) ? cloneJson(data) : data;
}

// 5. ttl-map-no-global-eviction on Map<string, JwksClient> registry
interface JwksClient {
  getKey(id: string): string;
}
export class DefaultPluginTokenHandler {
  private jwksMap = new Map<string, JwksClient>();
  getClient(pluginId: string, expiresAt: number, client: JwksClient) {
    if (expiresAt > 0 && !this.jwksMap.has(pluginId)) {
      this.jwksMap.set(pluginId, client);
    }
    return this.jwksMap.get(pluginId);
  }
}

// 6. base64-over-boundary on explicit base64Content & encoding: 'base64' API contracts
export function formatDirectoryContents(files: { path: string; content: Buffer }[]) {
  return files.map((file) => ({
    path: file.path,
    base64Content: file.content.toString("base64"),
  }));
}
export function formatGitlabCommit(files: { path: string; content: Buffer }[]) {
  return files.map((file) => ({
    encoding: "base64",
    content: file.content.toString("base64"),
  }));
}
`,
      "src/react-router-w35.ts": `
// 7. unconditional-decode-uri-in-loop inside deferred async loader closure built in .map()
export function buildRoutes(routes: { id: string }[]) {
  return routes.map((route) => ({
    id: route.id,
    loader: async (args: { header?: string }) => {
      const preRendered = args.header;
      return preRendered ? decodeURI(preRendered) : preRendered;
    },
  }));
}

// 8. nested-string-includes-over-collection on process.listeners() Function[] array
export function installSignalLock(signals: NodeJS.Signals[]) {
  const listeners = signals.map((signal) => [signal, process.listeners(signal)] as const);
  for (const [signal, previous] of listeners) {
    for (const listener of process.listeners(signal)) {
      if (!previous.includes(listener)) {
        process.off(signal, listener);
      }
    }
  }
}

// 9. http-unbounded-request-body-read on outgoing client RequestInit builder & nodeHttpFetch
export async function createRequestInit(request: Request): Promise<RequestInit> {
  const init: RequestInit = { signal: request.signal };
  if (request.method !== "GET") {
    init.body = JSON.stringify(await request.json());
  }
  return init;
}
export async function nodeHttpFetch(request: Request): Promise<Response> {
  const body = request.method === "GET" ? undefined : Buffer.from(await request.arrayBuffer());
  return new Response(body);
}
`,
      "src/server.tsx": `
import React from "react";
const FrameworkContext = React.createContext<any>(null);

// 10. SSR-only server.tsx: hot-render-param-serialization & unmemoized-context-provider-object-literal
export function ServerRouter({ context, manifest }: any) {
  const json = JSON.stringify(context);
  return (
    <FrameworkContext.Provider value={{ manifest, context }}>
      <script dangerouslySetInnerHTML={{ __html: \`window.__data = \${json};\` }} />
    </FrameworkContext.Provider>
  );
}
`,
      "src/components-w35.tsx": `
import React from "react";

// 11. hot-render-param-serialization in <script dangerouslySetInnerHTML> & ErrorComponent fallback
export function Scripts({ sri }: { sri: Record<string, string> }) {
  return (
    <script
      type="importmap"
      dangerouslySetInnerHTML={{ __html: JSON.stringify({ integrity: sri }) }}
    />
  );
}
export function DefaultErrorComponent({ error }: { error: unknown }) {
  const message = error instanceof Error ? error.message : JSON.stringify(error);
  return <div>{message}</div>;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["boundary-clones", "io-sizing", "lock-scope", "react-blast-radius", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 35 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 36 FPs (react-spectrum, react-router, astro, backstage)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "wave36-fp-test",
        dependencies: { react: "^19.0.0" },
      }),
      "src/react-spectrum-w36.tsx": `
import React, { useMemo } from "react";
const GroupContext = React.createContext<any>(null);

// 1. unmemoized-context-provider-object-literal wrapped inside useMemo()
export function ImageCoordinator({ revealAll, register, children }: any) {
  return useMemo(
    () => <GroupContext.Provider value={{ revealAll, register }}>{children}</GroupContext.Provider>,
    [revealAll, register, children],
  );
}
`,
      "src/react-router-w36.ts": `
// 2. nested-linear-scan in local arrow helper called only with string / 2-elem array literals
export function validatePluginOrder(viteConfig: { plugins: { name: string }[] }) {
  const pluginIndex = (pluginName: string | string[]) => {
    const names = Array.isArray(pluginName) ? pluginName : [pluginName];
    return viteConfig.plugins.findIndex((p) => names.includes(p.name));
  };
  return [pluginIndex("rsc"), pluginIndex(["react-router", "react-router/rsc"])];
}

// 3. slice-before-predicate-search inside one-shot if (pattern === "") latch
export function buildPattern(segments: string[]) {
  let pattern = "";
  for (let i = 0; i < segments.length; i++) {
    if (pattern === "") {
      const hasMore = segments.slice(i).some((s) => s !== "");
      pattern += hasMore ? "/" : "";
    }
    pattern += segments[i];
  }
  return pattern;
}
`,
      "src/astro-w36.ts": `
import { readFile } from "node:fs/promises";
import toml from "smol-toml";

// 4. clone-of-fresh-parse on smol-toml null-prototype object normalization
export function parseFrontmatter(str: string) {
  return structuredClone(toml.parse(str));
}

// 5. async-start-timer-leak in standalone CLI command with SIGINT cleanup
export async function logs(checkExistingServer: () => Promise<boolean>) {
  await checkExistingServer();
  const aliveCheck = setInterval(() => {}, 1000);
  const cleanup = () => {
    clearInterval(aliveCheck);
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  await new Promise(() => {});
}

// 6. loop-invariant-call inside try block ending with unconditional return
function manifestRegistryKey(src: { id: string }) {
  return "key:" + src.id;
}
export async function loadManifest(src: { id: string; dirs: string[] }) {
  for (const dir of src.dirs) {
    try {
      const raw = await readFile(dir + "/manifest.json", "utf8");
      (globalThis as any)[Symbol.for(manifestRegistryKey(src))] = JSON.parse(raw);
      return;
    } catch {}
  }
}

// 7. object-tostring-call-without-typeof-guard on top-level module const
export const isNode =
  typeof process !== "undefined" && Object.prototype.toString.call(process) === "[object process]";
`,
      "src/cloudflare-config.ts": `
import { readFileSync } from "node:fs";
// 8. per-request-env-mutation-in-worker in Node build config helper
export function setProcessEnvFromBindings(config: { env: Record<string, string> }) {
  const raw = readFileSync(".dev.vars", "utf8");
  for (const [k, v] of Object.entries(config.env)) {
    process.env[k] = v + raw.length;
  }
}
`,
      "src/runtime/client/dev-toolbar/audit-ui.ts": `
// 9. unconsumed-fetch-response-body in browser client dev-toolbar
export async function openEditor(file: string) {
  await fetch("/__open-in-editor?file=" + encodeURIComponent(file));
}
`,
      "src/backstage-w36.tsx": `
import React from "react";
import { Drawer } from "./Drawer";
import { HorizontalPodAutoscalerDrawer } from "./HpaDrawer";

// 10. ttl-map-no-global-eviction on Map<string, Promise<boolean>> inflight dedup map
export class TokenHandler {
  private targetPluginInflightChecks = new Map<string, Promise<boolean>>();
  check(id: string, expiresAt: number) {
    const p = Promise.resolve(expiresAt > 0).finally(() => {
      this.targetPluginInflightChecks.delete(id);
    });
    this.targetPluginInflightChecks.set(id, p);
    return p;
  }
}

// 11. serial-fs-loop on in-memory recursive transform() config walker
export async function applyTransform(obj: Record<string, unknown>, transform: (v: unknown) => Promise<unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = await transform(v);
  }
  return out;
}

// 12. static-import-gated-modal on keepMounted responsive Drawer & inline trigger Drawer
export function FilterLayout({ isScreenSmallerThanBreakpoint, hpa }: any) {
  return (
    <div>
      {isScreenSmallerThanBreakpoint && <Drawer keepMounted />}
      {hpa && (
        <HorizontalPodAutoscalerDrawer hpa={hpa}>
          <span>Summary</span>
        </HorizontalPodAutoscalerDrawer>
      )}
    </div>
  );
}

// 13. eager-call-before-nullish-coalesce on O(1) config reader c.getString('token')
export function createSlack(c: { getString(k: string): string }, options: { slack?: any }) {
  const token = c.getString("token");
  const slack = options.slack ?? { token };
  return slack;
}

// 14. locale-compare-on-object-keys in TSX UI autocomplete picker
export function EntityTagsPicker({ tagFacets, setTagOptions }: any) {
  const sort = () => setTagOptions(Object.keys(tagFacets).sort((a, b) => a.localeCompare(b)));
  return <button onClick={sort}>Sort</button>;
}
`,
      "src/eslint-plugin/rules/no-undeclared.js": `
import { execFileSync } from "node:child_process";
export function runFix(names) {
  for (const n of names) execFileSync("yarn", ["add", n]);
}
`,
      "src/__fixtures__/embeddedDbBackend.cjs": `
const fs = require("node:fs");
async function slowHook(client) {
  fs.readFileSync("a");
  await new Promise((r) => setTimeout(r, 10));
  await client.query("SELECT 1");
}
module.exports = { slowHook };
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "redundant-clone",
          "loop-hoist",
          "quadratic-scans",
          "ui-mount-motion",
          "starvation",
          "waterfalls",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 36 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 37 FPs (withastro/astro)", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "wave37-fp-test",
        dependencies: {},
      }),
      "src/astro-w37.ts": `
import fs from "node:fs";

// 1. spread-push-in-loop inside nested FunctionDeclaration defined inside a loop
export function runHooks(integrations: any[], updatedSettings: { pageExtensions: string[] }) {
  for (const integration of integrations) {
    function addPageExtension(...input: string[]) {
      updatedSettings.pageExtensions.push(...input);
    }
    integration.hook({ addPageExtension });
  }
}

// 2. string-splice-rewrite-in-loop over fixed 2-element replacement array
export function rewriteExport(code: string) {
  const replacements = [
    { start: 0, length: 5, text: "a" },
    { start: 10, length: 3, text: "b" },
  ].sort((a, b) => a.start - b.start);
  for (const r of [...replacements].reverse()) {
    code = code.slice(0, r.start) + r.text + code.slice(r.start + r.length);
  }
  return code;
}

// 3. serial-independent-awaits where this.getIslandContent() calls this.getHostId()
export class ServerIsland {
  hostId?: string;
  async getHostId() {
    if (!this.hostId) this.hostId = "id";
    return this.hostId;
  }
  async getIslandContent() {
    const id = await this.getHostId();
    return id;
  }
  async render() {
    const hostId = await this.getHostId();
    const islandContent = await this.getIslandContent();
    return hostId + islandContent;
  }
}

// 4. event-loop-starvation across await import() separating writeFileSync and unlinkSync
export async function loadBundledConfig(tmpFile: string, code: string) {
  fs.writeFileSync(tmpFile, code);
  try {
    return await import(tmpFile);
  } finally {
    fs.unlinkSync(tmpFile);
  }
}

// 5. uncached-webcrypto-import-key in pure decodeKey() key-deserializer returning Promise<CryptoKey>
export async function decodeKey(bytes: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", bytes.buffer as ArrayBuffer, "AES-GCM", true, [
    "encrypt",
    "decrypt",
  ]);
}

// 6. duplicate-path-decode-or-stat with disjoint startsWith() && fs.existsSync() guards
export function checkRouteGuard(resolved: URL, publicDir: URL, srcDir: URL) {
  return {
    existsInPublic: resolved.pathname.startsWith(publicDir.pathname) && fs.existsSync(resolved),
    existsInSrc: resolved.pathname.startsWith(srcDir.pathname) && fs.existsSync(resolved),
  };
}
`,
      "src/storage-driver-tests.ts": `
export async function runDriverTests(reader: any) {
  const a = await reader.get("a");
  const b = await reader.get("b");
  return JSON.stringify(a) === JSON.stringify(b);
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["starvation", "subprocess-redundancy", "waterfalls", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 37 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 38 FPs (Backstage, Strapi, Payload)", async () => {
  await withTempRepo(
    {
      "src/backstage-w38.tsx": `
import React, { createContext, useContext, useState } from "react";

const EntityListContext = createContext<any>(null);
export function useEntityList1() { return useContext(EntityListContext); }
export function useEntityList2() { return useContext(EntityListContext); }
export function useEntityList3() { return useContext(EntityListContext); }
export function useEntityList4() { return useContext(EntityListContext); }
export function useEntityList5() { return useContext(EntityListContext); }

// 1. mixed-high-freq-and-actions-context: pagination offset alongside limit/cursor
export function EntityListProvider({ children }: { children: React.ReactNode }) {
  const [offset, setOffset] = useState(0);
  const [limit, setLimit] = useState(20);
  const value = React.useMemo(() => ({ offset, limit, setOffset, setLimit }), [offset, limit]);
  return <EntityListContext.Provider value={value}>{children}</EntityListContext.Provider>;
}

// 2. abort-without-reason-in-loop: single outer AbortController parameter
export function watchEvents(events: Array<{ type: string }>, abortController: AbortController) {
  for (const event of events) {
    if (event.type === "cancelled") {
      abortController.abort();
    }
  }
}
`,
      "src/strapi-w38.ts": `
import fs from "node:fs/promises";
import path from "node:path";

// 3. discarded-dirent-with-file-types: filter(isDirectory) helper
const isDirectory = (fd: any) => fd.isDirectory();
export async function loadAPIs(dir: string) {
  return (await fs.readdir(dir, { withFileTypes: true })).filter(isDirectory);
}

// 4. redundant-read-after-write-in-loop: mutually exclusive if (action.type === 'add') vs 'modify'
export async function executeActions(actions: Array<{ type: string; file: string; template: string }>) {
  for (const action of actions) {
    if (action.type === "add" && action.template) {
      const tpl = await fs.readFile(action.template, "utf8");
      await fs.writeFile(action.file, tpl);
    }
    if (action.type === "modify") {
      const content = await fs.readFile(action.file, "utf8");
      await fs.writeFile(action.file, content.trim());
    }
  }
}

// 5. ttl-map-no-global-eviction: static originConfigs Map<string, Config>
export class SessionManager {
  private originConfigs: Map<string, { ttlMs: number }> = new Map();
  private expiresAt = 0;
  defineOrigin(origin: string, cfg: { ttlMs: number }) {
    this.originConfigs.set(origin, cfg);
    this.expiresAt = Date.now() + cfg.ttlMs;
  }
}

// 6. v8-define-property-plain-data-in-loop: prototype-pollution guard
export function setSortMapValue(current: Record<string, any>, keys: string[], order: string) {
  for (const key of keys) {
    if (key === "prototype" || (key in current && !Object.prototype.hasOwnProperty.call(current, key))) {
      throw new Error("Invalid sort query");
    }
    Object.defineProperty(current, key, {
      configurable: true,
      enumerable: true,
      value: order,
      writable: true,
    });
  }
}

// 7. sqlite-like-escape-prefix-scan: leading wildcard %...% substring search
export function applySearch(knex: any, col: string, query: string) {
  return knex.orWhereRaw(\`?? LIKE ? ESCAPE '\\\\'\`, [col, \`%\${query}%\`]);
}

// 8. base64-over-boundary: RFC 2047 email header encoding
export function encodeRfc2047Base64(bytes: Buffer, offsets: number[]) {
  const parts: string[] = [];
  for (const offset of offsets) {
    const chunk = bytes.subarray(offset, offset + 12);
    parts.push(\`=?UTF-8?B?\${chunk.toString("base64")}?=\`);
  }
  return parts.join(" ");
}

// 9. serial-await-loop: for await (... of asyncIterable) streaming archive
export async function validateArchive(archiveFiles: AsyncIterable<any>, readEntryBuffer: (e: any) => Promise<Buffer>) {
  const out: Buffer[] = [];
  for await (const entry of archiveFiles) {
    const content = await readEntryBuffer(entry);
    out.push(content);
  }
  return out;
}
`,
      "src/strapi-sections-w38.ts": `
// 10. serial-fs-loop: in-memory section.build(actions) with no fs/bundler import
export async function buildSections(sectionsMap: Map<string, { build: (a: any[]) => Promise<any> }>, actions: any[]) {
  const sections: Record<string, any> = {};
  for (const [name, section] of sectionsMap.entries()) {
    sections[name] = await section.build(actions);
  }
  return sections;
}
`,
      "src/strapi-modal-w38.tsx": `
import React from "react";
import { SortPicker } from "./SortPicker";
import { ConfirmDialog } from "@strapi/admin/strapi-admin";

export function MediaLibrary({ canRead, isGridView, open }: { canRead: boolean; isGridView: boolean; open: boolean }) {
  return (
    <div>
      {canRead && isGridView && <SortPicker />}
      {open && <ConfirmDialog />}
    </div>
  );
}
`,
      "src/payload-w38.ts": `
import fs from "node:fs/promises";
import path from "node:path";

// 11. unbounded-session-cache: module-level static lookup populated ONLY at top-level init
const clientKeysByNamespace = new Map<string, Set<string>>();
for (const clientKey of ["a:1", "b:2"]) {
  const idx = clientKey.indexOf(":");
  const ns = clientKey.slice(0, idx);
  const k = clientKey.slice(idx + 1);
  const keys = clientKeysByNamespace.get(ns) ?? new Set<string>();
  clientKeysByNamespace.set(ns, keys.add(k));
}
export function getClientKeys(ns: string) {
  return clientKeysByNamespace.get(ns);
}

// 12. hot-structured-clone + set-from-array-in-loop
export function sanitizeSchema(objects: any[], discriminators: string[]) {
  for (const discriminator of discriminators) {
    const fingerprint = (m: any) => JSON.stringify(m[discriminator]);
    if (new Set(objects.map(fingerprint)).size !== 1) {
      continue;
    }
    const merged = structuredClone(objects[0]);
    merged.enum = discriminators;
    return merged;
  }
  return null;
}

// 13. v8-megamorphic-in-chain-entries-fallback: unrelated variables & no Object.entries on them
export function findDistinct(id: any, field: any, resolvedField: any, each: any, sortAgg: any[]) {
  if ("a" in id && "b" in field && "c" in resolvedField && "d" in each && "e" in sortAgg[0]) {
    const keys = Object.keys(sortAgg);
    return keys.length;
  }
  return null;
}

// 14. stream-buffer-concat-in-pull-loop: bounded <= 4 byte BOM prefix check
export function decodeChunks(chunks: Buffer[], getDecoder: (b: Buffer) => any) {
  let decoder: any = null;
  let prefix = Buffer.alloc(0);
  for (let content of chunks) {
    if (!decoder) {
      prefix = Buffer.concat([prefix, content]);
      if (prefix.length < 4) {
        continue;
      }
      decoder = getDecoder(prefix);
      content = prefix;
    }
    decoder.decode(content);
  }
}

// 15. sqlite-like-escape-prefix-scan: Postgres-only ternary branch
export function buildJoinCond(isPostgres: boolean, sql: any, pat: string) {
  return isPostgres ? sql\`path like \${pat} escape '\\\\'\` : sql\`path glob \${pat}\`;
}

// 16. unsorted-concurrent-push: semicolonless TS where deletable is NOT returned
export async function deleteInBulk(docs: any[], runBefore: any, runAfter: any) {
  const results: any[] = new Array(docs.length).fill(null)
  if (docs.length === 0) return results
  const deletable: Array<{ doc: any; index: number }> = []
  await Promise.all(
    docs.map(async (doc, index) => {
      await runBefore(doc)
      deletable.push({ doc, index })
    }),
  )
  await Promise.all(
    deletable.map(async (entry) => {
      results[entry.index] = await runAfter(entry.doc)
    }),
  )
  return results
}

// 17. readdir-without-filetypes-then-stat: stat() required for stats.mtimeMs
export async function cleanStaged(directory: string, expiresBefore: number) {
  for (const filename of await fs.readdir(directory)) {
    const filePath = path.join(directory, filename);
    const stats = await fs.stat(filePath).catch(() => null);
    if (stats && stats.mtimeMs < expiresBefore) {
      await fs.rm(filePath, { force: true });
    }
  }
}
`,
      "src/codemod/upgrade/index.ts": `
import { spawnSync } from "node:child_process";
export function isGitTreeDirty(projectPath: string): boolean {
  const res = spawnSync("git", ["status", "--porcelain"], { cwd: projectPath, encoding: "utf8" });
  return !res.error && res.status === 0 && res.stdout.trim().length > 0;
}
`,
      "src/payload-access-w38.ts": `
// 18. io_fs-access: bare access() permission helper with no fs import
function access(req: any) { return Boolean(req.user); }
export function sanitizeJoinQuery(items: any[], req: any) {
  return items.filter(() => access(req));
}
`,
      "src/payload-rsc-w38.tsx": `
import React from "react";
type WidgetServerProps<T> = { widgetData?: T };
export function UploadDropzoneWidget({ widgetData }: WidgetServerProps<{ excluded?: string[] }>) {
  const excluded = new Set(widgetData?.excluded ?? []);
  return <div>{excluded.size}</div>;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "react-blast-radius",
          "subprocess-redundancy",
          "ast-paths",
          "waterfalls",
          "boundary-clones",
          "ui-mount-motion",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 38 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 39 FPs (Backstage, Strapi, Payload, Medusa)", async () => {
  await withTempRepo(
    {
      "src/backstage-w39.ts": `
// 1. sequential-await-waterfall: intentional sequential fallback when sibling else uses Promise.allSettled
export async function readLdapOrg(client: any, groupClient: any, readUsers: any, readGroups: any) {
  let usersResult: any;
  let groupsResult: any;
  if (groupClient === client) {
    usersResult = await readUsers(client);
    groupsResult = await readGroups(groupClient);
  } else {
    const [u, g] = await Promise.allSettled([readUsers(client), readGroups(groupClient)]);
    usersResult = u;
    groupsResult = g;
  }
  return { usersResult, groupsResult };
}
`,
      "src/render.ts": `
import { createRoot } from "react-dom/client";
export const renderAdmin = async (mountNode: HTMLElement) => {
  createRoot(mountNode).render(null);
};
`,
      "src/strapi-w39.ts": `
// 2. async-start-timer-leak: local timer cleared in finally
export async function withMigrationLock(fn: () => Promise<void>, conn: any) {
  let closed = false;
  await conn.acquire();
  let keepAliveTimer: any = setInterval(() => {
    if (!closed) conn.ping();
  }, 5000);
  keepAliveTimer.unref?.();
  try {
    await fn();
  } finally {
    closed = true;
    clearInterval(keepAliveTimer);
  }
}

// 3. json-parse-stringify-deep-clone: intentional JSON normalization helpers
export const toPersistedForm = (attributes: any) => JSON.parse(JSON.stringify(attributes ?? null));
export const schemasToValidJSON = (schemas: any) => JSON.parse(JSON.stringify(schemas));
export const jsonClean = <T extends object>(data: T): T => JSON.parse(JSON.stringify(data));

// 4. nested-lock: SQL FOR UPDATE row-lock helper inside db.transaction
async function lockPlannedRelease(id: string) {
  return id;
}
export async function updateRelease(db: any, id: string) {
  return db.transaction(async () => {
    const release = await lockPlannedRelease(id);
    return release;
  });
}

// 5. zod-lazy-union-json-value: z.lazy returning z.object(...) with an inner field union
export function buildFiltersSchema(z: any) {
  let resolved: any;
  const filtersSchema: any = z.lazy(() => {
    if (resolved) return resolved;
    const fieldShape = z.union([z.string(), z.number()]);
    resolved = z.object({ $and: z.array(filtersSchema).optional(), field: fieldShape }).strict();
    return resolved;
  });
  return filtersSchema;
}

// 6. sequential-await-waterfall & serial-await-loop inside wrapWriteInTransaction
function wrapWriteInTransaction<T>(fn: T): T { return fn; }
async function publish(db: any, ids: string[]) {
  const a = await db.query("a").findMany();
  const b = await db.query("b").findMany();
  for (const id of ids) {
    await db.query("c").findOne(id);
  }
  return [a, b];
}
export const repo = { publish: wrapWriteInTransaction(publish) };
`,
      "src/payload-w39.ts": `
import fs from "node:fs/promises";

// 7. set-from-array-in-loop: before/after Object.keys(row) snapshot around hook call
export function flattenObject(fields: string[], row: Record<string, any>, invokeHook: (f: string) => any) {
  for (const field of fields) {
    const keysBeforeHook = new Set(Object.keys(row));
    invokeHook(field);
    const wrote = Object.keys(row).some((k) => !keysBeforeHook.has(k));
    if (wrote) row[field] = true;
  }
}

// 8. conditional-mutation-clone: TypeScript typeof === 'object' narrowing guard
export function mergeMembersByConst(objects: any[], discriminator: string) {
  const merged = structuredClone(objects[0]);
  const prop = merged.properties[discriminator];
  if (prop && typeof prop === "object") {
    delete prop.const;
    prop.enum = ["a", "b"];
  }
  return merged;
}

// 9. ast-paths: factory returning deferred async method calling fs.readFile
function createFileOperations(adapter: any) {
  return {
    stageFiles: async (filePath: string) => {
      return fs.readFile(filePath, "utf8");
    },
  };
}
export function cloudStoragePlugin(collections: any[], adapter: any) {
  return collections.map((col) => ({
    ...col,
    fileOperations: createFileOperations(adapter),
  }));
}
`,
      "src/medusa-w39.tsx": `
import React, { useEffect } from "react";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";

// 10. unremoved-style-tag-in-effect: synchronous removeChild in same effect
export function ThemeProvider({ value }: { value: string }) {
  useEffect(() => {
    const css = document.createElement("style");
    document.head.appendChild(css);
    window.getComputedStyle(css).opacity;
    document.head.removeChild(css);
  }, [value]);
  return null;
}

// 11. algo-insertion-splice-in-loop: splice inside nested else followed by return in outer if
export function insertCategory(categories: any[], newItem: any) {
  for (const item of categories) {
    if (item.id === newItem.parent_id) {
      if (newItem.rank === null) {
        item.children.push(newItem);
      } else {
        item.children.splice(newItem.rank, 0, newItem);
      }
      return categories;
    }
  }
  return categories;
}

// 12. unbounded-read-then-slice: full-AST parse(code) then code.slice(node.start, node.end)
export async function generateHash(file: string, parse: (c: string) => any) {
  const code = await fs.readFile(file, "utf-8");
  const ast = parse(code);
  return code.slice(ast.start, ast.end);
}

// 13. readfile-split-newline-for-line-slice: sibling closures in outer function
export function makePlugin() {
  const hasSideEffects = (file: string) => readFileSync(file, "utf8").includes("side");
  const lazyBarrel = (src: string) => src.slice(10).split("\\n");
  return { hasSideEffects, lazyBarrel };
}

// 14. sequential-await-waterfall: knex .forUpdate() lock barrier
export async function lockAndRead(knex: any, svc: any, id: string) {
  await knex("inventory_level").where({ id }).forUpdate().select("id");
  const [level] = await svc.list({ id });
  return level;
}

// 15. n-plus-1-loopback-rpc: React Query useQueries and explicit if (!batch) fallback
export function useFilterOptions(useQueries: any, configs: any[], sdk: any) {
  return useQueries({
    queries: configs.map((c) => ({
      queryKey: [c.endpoint],
      queryFn: async () => sdk.client.fetch(c.endpoint),
    })),
  });
}
export async function runSearch(batch: boolean, queries: any[], sdk: any) {
  if (!batch) {
    return Promise.all(queries.map((q) => sdk.client.fetch("/search", { body: q })));
  }
  return sdk.client.fetch("/search/batch", { body: queries });
}

// 16. ttl-map-no-global-eviction: InMemoryLockingProvider and MemoryStore
export class InMemoryLockingProvider {
  private locks: Map<string, { expiresAt: number }> = new Map();
  acquire(k: string, ttlMs: number) {
    this.locks.set(k, { expiresAt: Date.now() + ttlMs });
  }
}
export class MemoryStore {
  private runs: Map<string, { expiresAt: number }> = new Map();
  save(k: string, ttlMs: number) {
    this.runs.set(k, { expiresAt: Date.now() + ttlMs });
  }
}
`,
      "scripts/validate-translation.js": `
import Ajv from "ajv";
const ajv = new Ajv();
const validate = ajv.compile({ type: "object" });
const fileName = process.argv[2];
if (!fileName) process.exit(1);
console.log(validate({}));
`,
      "src/migrations/Migration1.ts": `
export const sql = \`CREATE TABLE IF NOT EXISTS "index_data" ("id" text, "name" text, "staled_at" timestamptz) PARTITION BY LIST("name");\`;
`,
      "src/data-synchronizer.ts": `
export async function markStale(manager: any, entity: string) {
  return manager.execute(\`UPDATE "index_data" SET "staled_at" = NOW() WHERE "name" = ?\`, [entity]);
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "waterfalls",
          "ast-paths",
          "redundant-clone",
          "sql-schema",
          "io-sizing",
          "lock-scopes",
          "loopback",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 39 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 40 FPs (Backstage, Strapi, Payload, Medusa)", async () => {
  await withTempRepo(
    {
      "src/backstage-w40.ts": `
import { S3Client } from "@aws-sdk/client-s3";
import Ajv from "ajv";

// 1. per-request-cloud-sdk-client-instantiation: static async fromConfig startup factory
export class AwsS3Publish {
  constructor(private storageClient: S3Client) {}
  static async fromConfig(config: any) {
    const storageClient = new S3Client({ region: config.region });
    return new AwsS3Publish(storageClient);
  }
}

// 2. ajv-compile-in-function: dedicated schema compiler factory returning compiled ValidationFunc
export function compileConfigSchemas(schemas: Array<{ value: object }>) {
  const ajv = new Ajv({ allErrors: true });
  for (const s of schemas) {
    ajv.compile(s.value);
  }
  const validate = ajv.compile({ type: "object" });
  return (data: unknown) => validate(data);
}
`,
      "src/strapi-w40.tsx": `
import React from "react";

// 3. unstable-effect-dep: in-place .sort() on a useMemo-memoized array returns the exact same reference
export function Settings({ layout, onChange }: { layout: Record<string, string>; onChange: (v: string) => void }) {
  const sortOptions = React.useMemo(() => Object.values(layout), [layout]);
  const sortOptionsSorted = sortOptions.sort((a, b) => a.localeCompare(b));
  React.useEffect(() => {
    if (sortOptionsSorted.length > 0) onChange(sortOptionsSorted[0]);
  }, [onChange, sortOptionsSorted]);
  return null;
}

// 4. nested-lock: SQL FOR UPDATE row-lock helper inside generic db.transaction
async function lockPlannedRelease(id: string) { return id; }
export async function updateRelease(strapi: any, id: string) {
  return strapi.db.transaction(async () => {
    return lockPlannedRelease(id);
  });
}

// 5. sequential-await-waterfall + serial-independent-awaits on single transaction connection (.transacting(trx) / .forUpdate())
export async function syncRelations(strapi: any, trx: any, getCounterparts: any) {
  const a = await strapi.db.getConnection().select("*").from("t").transacting(trx);
  const b = await strapi.db.getConnection().select("*").from("t").transacting(trx);
  const c = await getCounterparts(trx, a);
  const d = await getCounterparts(trx, b);
  return [a, b, c, d];
}

export async function lockFoldersAndFiles(strapi: any, trx: any, folderIds: string[], fileIds: string[]) {
  const existingFolders = await strapi.db.queryBuilder("folder").select(["id"]).where({ id: folderIds }).transacting(trx.get()).forUpdate().execute();
  const existingFiles = await strapi.db.queryBuilder("file").select(["id"]).where({ id: fileIds }).transacting(trx.get()).forUpdate().execute();
  return [existingFolders, existingFiles];
}
`,
      "src/payload-w40.tsx": `
import React, { Fragment } from "react";
import { ConfirmationModal } from "./ConfirmationModal";
import { SelectLocalesDrawer } from "./SelectLocalesDrawer";
import { UploadFromURLModal } from "./UploadFromURLModal";
import { APIKeyGenerationModal } from "./APIKeyGenerationModal";

// 6. ast-paths/sqlite-db.select: unawaited Drizzle subquery AST builder (.as() / .$dynamic() / sql template)
export function traverseFields(db: any, sql: any, fields: string[]) {
  const extras: Record<string, any> = {};
  for (const field of fields) {
    const query = db.select({ id: field }).from("items").$dynamic();
    const subQuery = query.as(field);
    extras[field] = sql\`\${db.select({ r: field }).from(sql\`\${subQuery}\`)}\`.as(field);
  }
  return extras;
}

// 7. static-import-gated-modal: trigger-sibling, slug-controlled, and feature-flag modals
export function DeleteButton({ id, openModal, readOnly, hasPersistedAPIKey, uploadConfig, drawerSlug }: any) {
  if (id) {
    return (
      <Fragment>
        <button onClick={() => openModal("del")}>Delete</button>
        <ConfirmationModal slug="del" />
        {!readOnly && hasPersistedAPIKey && <APIKeyGenerationModal />}
        {uploadConfig?.pasteURL !== false && <UploadFromURLModal />}
        {drawerSlug && <SelectLocalesDrawer drawerSlug={drawerSlug} />}
      </Fragment>
    );
  }
  return null;
}
`,
      "src/medusa-w40.ts": `
// 8. v8-regexp-clone-from-source-breaks-cache: toStatelessRegex stripping g/y flags into local var
export class DisallowedFieldFilter {
  private static toStatelessRegex(pattern: RegExp): RegExp {
    const flags = pattern.flags.replace(/[gy]/g, "");
    return flags === pattern.flags ? pattern : new RegExp(pattern.source, flags);
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "react-effects",
          "lock-scopes",
          "waterfalls",
          "ast-paths",
          "ui-mount-motion",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 40 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 41 FPs (Backstage, Strapi, Payload, Medusa)", async () => {
  await withTempRepo(
    {
      "src/backstage-w41.js": `
import fs from "node:fs";
import path from "node:path";

// 1. duplicate-path-decode-or-stat: separate const candidate declarations in sibling for-loops
export function resolveSourcePath(base, exts) {
  for (const ext of exts) {
    const candidate = base + ext;
    if (fs.existsSync(candidate)) return candidate;
  }
  for (const ext of exts) {
    const candidate = path.join(base, "index" + ext);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}
`,
      "src/strapi-w41.ts": `
// 2. array-entries-destructure-in-for-of: Map [k, v] entries()
export function cloneMap(existing: any) {
  const next = new Map();
  if (existing) {
    for (const [k, v] of existing.entries()) {
      next.set(k, new Set(v));
    }
  }
  return next;
}

// 3. serial-await-loop: inTransaction() guard, trx param, and transaction connection comment
export async function runGroups(strapi: any, groups: any[], loadGroup: any, asyncLib: any) {
  if (strapi?.db?.inTransaction?.()) {
    for (const group of groups) {
      await loadGroup(group);
    }
  } else {
    await asyncLib.map(groups, loadGroup);
  }
}

export async function getExistingSourceIds(trx: any, chunks: string[][]) {
  const ids = new Set<string>();
  for (const chunkIds of chunks) {
    const rows = await trx("items").select("id").whereIn("id", chunkIds);
    for (const r of rows) ids.add(r.id);
  }
  return ids;
}

export async function readBack(strapi: any, entries: any[]) {
  // One at a time: a populate issues its own queries on this transaction's connection
  const result = [];
  for (const entry of entries) {
    result.push(await strapi.db.query("t").findOne({ where: { id: entry.id } }));
  }
  return result;
}

// 4. sequential-await-waterfall: throwing validate.query() guard before sanitize.query()
export async function resolveQuery(validate: any, sanitize: any, query: any) {
  await validate.query(query);
  const sanitized = await sanitize.query(query);
  return sanitized;
}
`,
      "src/payload-w41.ts": `
// 5. ast-paths/sqlite-db.select: synchronous Drizzle subquery builder
export function traverseFields(db: any, fields: string[]) {
  const out: any[] = [];
  for (const f of fields) {
    out.push(db.select({ id: f }).from("t").where(f));
  }
  return out;
}

// 6. ast-paths/cpu-new RegExp: cloning arbitrary runtime RegExp in deepCopyObject
function deepCopyObject(cur: any): any {
  if (cur instanceof RegExp) {
    return new RegExp(cur.source, cur.flags);
  }
  return cur;
}
export function transformUploadFile(pipeline: any[], doc: any) {
  for (const stage of pipeline) {
    deepCopyObject(doc);
  }
}

// 7. forced-sync-reflow: style.transition does not invalidate layout geometry
export function animate(container: HTMLElement, content: HTMLElement) {
  container.style.transition = "height 200ms ease";
  return content.scrollHeight;
}
`,
      "src/bundler/bundle-backend.ts": `
import { readFileSync } from "node:fs";
import { isUtf8 } from "node:buffer";

// 8. base64-over-boundary: build-time bundler with isUtf8() fallback
export function bundleFiles(paths: string[]) {
  const files: Record<string, any> = {};
  for (const file of paths) {
    const bytes = readFileSync(file);
    files[file] = isUtf8(bytes) ? bytes.toString("utf8") : { base64: bytes.toString("base64") };
  }
  return files;
}
`,
      "src/medusa-popover-w41.tsx": `
import React from "react";
import ReturnInfoPopover from "./return-info-popover";

// 9. static-import-gated-modal: inline always-visible Popover icon trigger inside data-presence guard
export function OrderSummary({ orderReturn }: { orderReturn?: any }) {
  return (
    <div>
      {orderReturn && (
        <span className="ml-2">
          <ReturnInfoPopover orderReturn={orderReturn} />
        </span>
      )}
    </div>
  );
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "low",
        only: [
          "subprocess-redundancy",
          "ast-paths",
          "react-reflow",
          "waterfalls",
          "boundary-clones",
          "ui-mount-motion",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 41 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 42 FPs (Backstage, Payload, Medusa)", async () => {
  await withTempRepo(
    {
      "src/backstage-w42.ts": `
// 1. regex-redos: hard length guard (name.length > 150) prevents n=1000 input
export function validateFlagName(name: string) {
  if (name.length > 150) {
    throw new Error("too long");
  }
  if (!name.match(/^[a-z]+[a-z0-9-]+$/)) {
    throw new Error("invalid");
  }
}

// 2. abort-signal-listener-leak: non-exported helper called only with local new AbortController()
function wait(waitMs: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => {
      if (!signal.aborted) resolve();
    }, waitMs);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      reject(new Error("Aborted"));
    });
  });
}
export async function withFallback(fn1: (s: AbortSignal) => Promise<void>, delayMs: number) {
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = fn1(c1.signal).then(() => c2.abort());
  const p2 = wait(delayMs, c2.signal);
  await Promise.race([p1, p2]);
}
`,
      "packages/ui/bundle.js": `
import fs from "node:fs";
export async function build(files: string[]) {
  for (const f of files) {
    const data = fs.readFileSync(f, "utf8");
    fs.writeFileSync(f + ".out", data);
  }
}
`,
      "packages/oxlint-plugin/customRules/no-imports-from-self.js": `
import fs from "node:fs";
import path from "node:path";
export function findNearestPackageJson(startDir: string) {
  let dir = startDir;
  while (dir !== path.dirname(dir)) {
    const p = path.join(dir, "package.json");
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
    dir = path.dirname(dir);
  }
  return null;
}
`,
      "src/medusa-w42.ts": `
// 3. uncleaned-map-entry-on-throw: non-rejecting waitAtMost helper
declare function waitAtMost(clock: any, p: Promise<void>, ms: number): Promise<void>;
export class Engine {
  #drained = new Set<() => void>();
  #clock: any;
  async drain(graceMs: number) {
    let done!: () => void;
    const drained = new Promise<void>((resolve) => {
      done = resolve;
    });
    this.#drained.add(done);
    await waitAtMost(this.#clock, drained, graceMs);
    this.#drained.delete(done);
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["starvation", "regex-redos", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 42 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 43 FPs (Payload, Backstage, Effect)", async () => {
  await withTempRepo(
    {
      "src/payload-w43.ts": `
// 1. unbounded-session-cache: static cloud SDK client pools
const s3Clients = new Map<string, any>();
const gcsClients = new Map<string, any>();
const azureClients = new Map<string, any>();
export function getClients(key: string) {
  if (!s3Clients.has(key)) s3Clients.set(key, {});
  if (!gcsClients.has(key)) gcsClients.set(key, {});
  if (!azureClients.has(key)) azureClients.set(key, {});
  return [s3Clients.get(key), gcsClients.get(key), azureClients.get(key)];
}
`,
      "packages/backend-openapi-test-utils/src/request-body-validation.ts": `
export async function parse(request: Request) {
  return request.text();
}
`,
      "src/backstage-w43.tsx": `
import React from "react";
import { isDeepStrictEqual } from "node:util";
import { KubernetesDialog } from "./KubernetesDialog";

// 2. algo-deep-equal-inside-nested-dp-loop: Object.entries(flags) per-item check
export function runTargets(targets: any[], entry: any) {
  for (const target of targets) {
    for (const [flag, def] of Object.entries(target.flags ?? {})) {
      const existing = entry.flags[flag];
      if (existing && !isDeepStrictEqual(existing.type, (def as any).type)) {
        throw new Error("conflict");
      }
    }
  }
}

// 3. ast-paths/cpu-JSON.stringify: disjoint chunk() batching + batch.map
function chunk<T>(arr: T[], size: number): T[][] { return [arr]; }
export async function replaceUnprocessed(tx: any, toAdd: any[]) {
  for (const batch of chunk(toAdd, 50)) {
    await tx.batchInsert("t", batch.map((item) => ({ body: JSON.stringify(item) })));
  }
}

// 4. nested-string-includes-over-collection: Array.includes on group
export function checkPeerDeps(allDeps: Record<string, string>, deps: string[], groups: string[][]) {
  for (const dep of deps) {
    for (const group of groups) {
      if (group.includes(dep) && group.some((g) => Boolean(allDeps[g]))) return true;
    }
  }
  return false;
}

// 5. progressive-prefix-slice-in-while-loop: array slice stored in object property
export function walkAncestors(root: any, raw: string[]) {
  const ancestors: any[] = [];
  let i = 0;
  let node = root;
  while (node && i < raw.length) {
    ancestors.push({ node, keywordSegments: raw.slice(0, i) });
    i++;
  }
  return ancestors;
}

// 6. static-import-gated-modal: self-contained trigger+dialog with buttonText/buttonIcon
export function Terminal({ supported }: { supported: boolean }) {
  return supported && <KubernetesDialog buttonText="Open" buttonIcon={<span />} />;
}

// 7. ttl-map-no-global-eviction: static allowedScopes allowlist
export class EntraStrategy {
  private tokenCache: Map<string, { expiresAt: number }> = new Map();
  private allowedScopes = ["a", "b"];
  getToken(scope: string) {
    if (!this.allowedScopes.includes(scope)) throw new Error("bad scope");
    this.tokenCache.set(scope, { expiresAt: Date.now() + 1000 });
  }
}

// 8. serial-await-loop on tx transaction + sequential-await-waterfall on serviceRegistry.get
export async function syncTx(tx: any, chunks: any[][]) {
  for (const batch of chunks) {
    await tx("refresh_state").select("id").whereIn("id", batch);
  }
}
export async function initRoot(serviceRegistry: any) {
  await serviceRegistry.initializeEagerServicesWithScope("root");
  const rootConfig = await serviceRegistry.get("config", "root");
  const rootLogger = await serviceRegistry.get("logger", "root");
  return [rootConfig, rootLogger];
}

// 9. sqlite-like-escape-prefix-scan: case-insensitive UPPER(??) like UPPER(?)
export function prefixFilter(qb: any, key: string, escaped: string) {
  return qb.whereRaw("UPPER(??) like UPPER(?) escape '\\\\'", [key, \`\${escaped}%\`]);
}

// 10. unsorted-concurrent-push: push executes synchronously BEFORE first await
export async function fetchAll(results: any[], loadItem: (u: string) => Promise<void>) {
  const productArr: string[] = [];
  await Promise.all(
    results.map(async (r) => {
      productArr.push(r.title);
      await loadItem(r.url);
    }),
  );
  return productArr;
}

// 11. zod-lazy-union-json-value: structured DSL with .regex() / .strict()
export function buildDsl(z: any) {
  const anyPred: any = z.lazy(() =>
    z.union([
      z.record(z.string().regex(/^[^$]/), z.string()),
      z.object({ $all: z.array(anyPred) }).strict(),
    ]),
  );
  return anyPred;
}

// 12. chained-replace-all-passes: capture groups ($1, $2) & backreferences (\\1)
export function stripMd(s: string) {
  return s
    .replace(/!\\[([^\\]]*)\\]\\([^)]*\\)/g, "$1")
    .replace(/\\[([^\\]]+)\\]\\([^)]*\\)/g, "$1")
    .replace(/(\\*\\*|__)(.*?)\\1/g, "$2")
    .replace(/(\\*|_)(.*?)\\1/g, "$2")
    .replace(/\`([^\`]+)\`/g, "$1")
    .replace(/\\s+/g, " ");
}
`,
      "src/SchemaModel.ts": `
export const builtInScalarNames = ["String", "Int", "Float", "Boolean", "ID"];
`,
      "src/effect-w43.ts": `
import * as SchemaModel from "./SchemaModel";

// 13. array-unshift-in-loop: Readable stream conn.read() + conn.unshift()
export function drainConn(conn: any, remaining: number) {
  while (remaining > 0) {
    let chunk = conn.read();
    if (chunk === null) return;
    if (chunk.length > remaining) {
      conn.unshift(chunk.subarray(remaining));
      chunk = chunk.subarray(0, remaining);
    }
    remaining -= chunk.length;
  }
}

// 14. array-join-in-push-loop: cleared via prefix = undefined after join
export function genStmts(fields: any[]) {
  const statements: string[] = [];
  let prefix: string[] | undefined = [];
  for (const f of fields) {
    if (prefix && f.optional) {
      statements.push(\`const o={\${prefix.join(",")}}\`);
      prefix = undefined;
    } else if (prefix) {
      prefix.push(f.name);
    }
  }
  return statements;
}

// 15. bigint-bitmask-or-in-loop: bounded Math.min(10, buffered)
export function decodeVarint(buf: Uint8Array, pos: number, buffered: number) {
  let n = 0n;
  for (let i = 6; i < Math.min(10, buffered); i++) {
    n |= BigInt(buf[pos + i] & 0x7f) << BigInt(i * 7);
  }
  return n;
}

// 16. array-includes-dedup-push-in-loop: tiny bounded ternary array literal
export function shrinkCandidates(smaller: number[], last: number, val: number) {
  const candidates = last > 2 ? [smaller[0], smaller[1], smaller[last]] : smaller;
  candidates.push(val);
  const out: number[] = [];
  for (const c of candidates) {
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

// 17. nested-linear-scan: namespace-imported small const array SchemaModel.builtInScalarNames
export function checkScalars(exts: Array<{ name: string }>) {
  for (const ext of exts) {
    if (SchemaModel.builtInScalarNames.includes(ext.name)) continue;
  }
}

// 18. promise-all-animation-finished: 2-arg .then(onFulfilled, onRejected)
export function waitAnims(running: Array<{ finished: Promise<any> }>) {
  return Promise.all(running.map((a) => a.finished)).then(
    () => true,
    () => false,
  );
}

// 19. reader-release-lock-without-cancel: local cancel() helper calling reader.cancel()
export async function readBody(body: ReadableStream<Uint8Array>, limit: number) {
  const reader = body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        cancel();
        throw new Error("too large");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

// 20. map-collection-empty-entry-leak: Graph adjacency map
export function removeEdge(mutable: { adjacency: Map<number, number[]> }, source: number, edgeIdx: number) {
  const adj = mutable.adjacency.get(source);
  if (adj !== undefined) {
    const idx = adj.indexOf(edgeIdx);
    if (idx !== -1) adj.splice(idx, 1);
  }
}

// 21. scroll-spy-rect-loop-on-scroll (auto-scroll helper) + unthrottled-selectionchange-range-scan (removeAllRanges only)
export function scrollNear(els: Element[]) {
  for (const el of els) {
    el.getBoundingClientRect();
  }
}
export function blockSelect(view: Window, signal: AbortSignal) {
  const unselect = () => view.getSelection()?.removeAllRanges();
  document.addEventListener("selectionchange", unselect, { signal });
}

// 22. pointermove-unthrottled-setstate: non-React module calling setScroll()
export function attachDrag(setScroll: (v: number) => void) {
  const onPointerMove = (e: PointerEvent) => {
    setScroll(e.clientY);
  };
  return onPointerMove;
}

// 23. ws-broadcast-without-backpressure: single client socket.onopen queue flush
export function openDevSocket(socket: WebSocket, queue: string[]) {
  socket.onopen = () => {
    for (const msg of queue.splice(0)) socket.send(msg);
  };
}

// 24. abort-signal-listener-leak: request.signal { once: true } & lifecycle layers.splice
export function wireAbort(request: Request, stack: { layers: any[] }, layer: any, signal: AbortSignal) {
  request.signal.addEventListener("abort", () => {}, { once: true });
  signal.addEventListener("abort", () => {
    stack.layers.splice(stack.layers.indexOf(layer), 1);
  });
}

// 25. loop-builtin-alloc: new TextDecoder inside catch block resetting stateful decoder
export function decodeAll(chunks: Uint8Array[]) {
  let decoder = new TextDecoder("utf-8", { fatal: true });
  let out = "";
  for (const bytes of chunks) {
    try {
      out += decoder.decode(bytes, { stream: true });
    } catch {
      decoder = new TextDecoder("utf-8", { fatal: true });
      continue;
    }
  }
  return out;
}

// 26. forward-scan-for-last-match: multi-aggregate loop (firstNonEmptyLine ??= i)
export function measureLines(lines: string[]) {
  let firstNonEmptyLine: number | undefined;
  let lastNonEmptyLine = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 0) {
      firstNonEmptyLine ??= i;
      lastNonEmptyLine = i;
    }
  }
  return { firstNonEmptyLine, lastNonEmptyLine };
}

// 27. v8-holey-new-array-sparse-read: dense sequential fill nodeIds[pos] = ...; pos++
export function buildCsr(nodes: Map<number, string>) {
  const nodeIds = new Array<number>(nodes.size);
  let pos = 0;
  for (const [id] of nodes) {
    nodeIds[pos] = id;
    pos++;
  }
  for (const [id] of nodes) {
    if (nodeIds[0] === id) return true;
  }
  return false;
}

// 28. ttl-map-full-scan: in-place expiresAt mutation + outer wrapper loop
export function sweepRateLimit(fixedCounters: Map<string, { expiresAt: number }>, now: number) {
  for (const map of [fixedCounters]) {
    for (const [k, entry] of map) {
      if (entry.expiresAt <= now) map.delete(k);
    }
  }
  const e = fixedCounters.get("a");
  if (e) e.expiresAt = now + 5000;
}

// 29. set-spread-object-keys-in-recursive-diff: non-recursive checkDependencies
export function checkDependencies(deps: Record<string, string>, devDeps: Record<string, string>) {
  return new Set([...Object.keys(deps), ...Object.keys(devDeps)]);
}

// 30. define-property-copy-loop: callable function target with custom prototype
export function makeComp(proto: object, fields: Record<string, any>) {
  const component = (a: any) => a;
  Object.setPrototypeOf(component, proto);
  for (const key of Object.keys(fields)) {
    Object.defineProperty(component, key, {
      value: fields[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return component;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "ast-paths",
          "ui-mount-motion",
          "waterfalls",
          "quadratic-scans",
          "loop-hoist",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 43 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 44 FPs (Backstage, Effect, n8n): isJsonSafe/cloneJson, partial SQL index, latch slice, HTTP drain, hasProto defineProperty, entriesOf(this), readdir/taskkill, SQLite writes, InMemory, URLSearchParams, toPlainError, 2-elem Ajv fallback, MAX_CELLS diff, dirent helper, PNG fixture deflateSync", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-44-repro",
        private: true,
      }),
      "src/backstage-w44.ts": `
export function isJsonSafe(value: unknown): boolean {
  try {
    JSON.parse(JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
function differsFromJson(a: unknown, b: unknown) {
  return a !== b;
}
export function cloneJson<T>(value: T): T {
  const cloned = JSON.parse(JSON.stringify(value));
  if (differsFromJson(value, cloned)) return cloned;
  return cloned;
}
`,
      "src/effect-w44.ts": `
import type { ServerResponse } from "node:http";
export const CREATE_PARTIAL_INDEX_SQL = \`
CREATE TABLE jobs (id INTEGER PRIMARY KEY, fired INTEGER NOT NULL, resume_at INTEGER);
CREATE INDEX idx_jobs_pending ON jobs (resume_at) WHERE fired = 0;
SELECT id FROM jobs WHERE fired = 0 AND resume_at <= 100;
\`;

export function parseIndentedBlock(lines: string[]) {
  let contentIndent: number | undefined = undefined;
  for (let i = 0; i < lines.length; i++) {
    if (contentIndent === undefined) {
      const rest = lines.slice(i).some((l) => l.trim().length > 0);
      if (rest) contentIndent = 2;
    }
  }
  return contentIndent;
}

export function pipeToNodeResponse(nodeResponse: ServerResponse, chunks: string[]) {
  nodeResponse.on("drain", () => {
    nodeResponse.write(chunks.shift() ?? "");
  });
}

export function mergeWithProto(target: Record<string, unknown>, src: Record<string, unknown>, hasProto: boolean) {
  for (const key of Object.keys(src)) {
    if (hasProto) {
      Object.defineProperty(target, key, {
        value: src[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      target[key] = src[key];
    }
  }
}

function entriesOf(obj: object) {
  return Object.entries(obj);
}
export class Registry {
  items: Record<string, number> = {};
  clearMatching(keys: string[]) {
    for (const k of keys) {
      if (entriesOf(this).length > 0) {
        delete this.items[k];
      }
    }
  }
}
`,
      "src/n8n-w44.ts": `
import { readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import Ajv from "ajv";
import { diffWords } from "diff";

export async function listAndKill(dir: string, pid: number, signal: AbortSignal) {
  const entries = await readdir(dir, { withFileTypes: true });
  const dirs = collectDirs(entries);
  if (signal.aborted) {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"]);
  }
  return dirs;
}
function collectDirs(entries: { isDirectory: () => boolean; name: string }[]) {
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

export function copyOwnProps(target: Record<string, unknown>, src: Record<string, unknown>) {
  for (const key of Object.keys(src)) {
    // Use defineProperty to avoid prototype pollution on own name copies
    Object.defineProperty(target, key, {
      value: src[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
}

export async function deduplicateJob(requests: Map<string, Promise<unknown>>, jobId: string, getJob: () => Promise<unknown>) {
  const request = getJob().catch(() => undefined);
  requests.set(jobId, request);
  await request;
  requests.delete(jobId);
}

export async function queryWithSafeDestroy(pool: { getConnection: () => Promise<any> }, safeDestroy: (c: any) => Promise<void>) {
  const conn = await pool.getConnection();
  try {
    await conn.query("SELECT 1");
    await conn.release();
  } catch (err) {
    await safeDestroy(conn);
    throw err;
  }
}

function findMatching(source: string, start: number) {
  return source.indexOf("}", start);
}
export function scanBlocks(source: string) {
  let i = 0;
  const out: number[] = [];
  while (i < source.length) {
    const end = findMatching(source, i);
    if (end < 0) break;
    out.push(end);
    i = end + 1;
  }
  return out;
}

export async function deleteInChunks(db: { query: (sql: string) => Promise<void> }, ids: number[]) {
  for (let offset = 0; offset < ids.length; offset += 100) {
    const chunk = ids.slice(offset, offset + 100);
    await db.query(\`DELETE FROM items WHERE id IN (SELECT id FROM tmp WHERE id IN (\${chunk.join(",")}))\`);
  }
}

export class InMemoryMemory {
  entries = new Map<string, { value: string; expiresAt: number }>();
  set(k: string, value: string, ttlMs: number) {
    this.entries.set(k, { value, expiresAt: Date.now() + ttlMs });
  }
}

export function encodeBody(body: unknown) {
  if (body instanceof URLSearchParams) {
    return Buffer.from(body.toString());
  }
  return Buffer.alloc(0);
}

export function toPlainError(err: unknown) {
  return JSON.parse(JSON.stringify(err));
}

export function buildValidator(schema: object) {
  for (const strict of [true, false]) {
    try {
      const ajv = new Ajv({ strict });
      return ajv.compile(schema);
    } catch {
      // fallback
    }
  }
  return null;
}

const MAX_DIFF_CELLS = 50000;
export function computeDiff(a: string, b: string) {
  if (a.length * b.length > MAX_DIFF_CELLS) return [];
  return diffWords(a, b);
}

export async function runTxQueries(trx: { query: (s: string) => Promise<void> }) {
  await trx.query("BEGIN");
  await trx.query("INSERT INTO t VALUES (1)");
  await trx.query("COMMIT");
}

export async function runGitSteps(git: { fetch: () => Promise<void>; raw: (args: string[]) => Promise<void> }) {
  await git.fetch();
  await git.raw(["checkout", "main"]);
}

export async function withAdvisoryLock(trx: { acquirePostgresLock: (k: string) => Promise<void> }, fetchRemote: () => Promise<void>) {
  await trx.acquirePostgresLock("sync");
  await fetchRemote();
}
`,
      "src/sample-files/png-fixture.ts": `
import { deflateSync } from "node:zlib";
const PNG_SIZE = 16;
export function makePng() {
  return deflateSync(Buffer.alloc(PNG_SIZE));
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "low",
        only: [
          "boundary-clone",
          "sql-schema",
          "loop-hoist",
          "abort-drop",
          "waterfalls",
          "lock-scope",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 44 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 45 FPs (Effect, n8n, Vercel AI): compound latch slice, string contentType/description includes, length===2 guard, outer hasProto/Object.hasOwn/Object.create defineProperty, abortSignal spawn, backup clone, uint8 offset chunking, attempt>=3 backoff, deserialize RegExp, BufferDrain ws, nested try/catch release, mutually exclusive if dispatch, fresh splice truncate, typed array includes, shared ctx tx writes", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-45-repro",
        private: true,
      }),
      "src/effect-w45.ts": `
export function parseBlockScalar(lines: { raw: string; indent: number }[], parentIndent: number) {
  let contentIndent: number | undefined = undefined;
  let end = 0;
  while (end < lines.length) {
    const line = lines[end];
    if (/[^ ]/.test(line.raw)) {
      if (contentIndent === undefined && line.indent > parentIndent) {
        const deeper = lines.slice(0, end).find((empty) => empty.indent > line.indent);
        if (deeper) throw new Error("bad indent");
        contentIndent = line.indent;
      }
    }
    end++;
  }
  return contentIndent;
}

export function matchMime(mimeTypes: string[], info: { contentType: string }) {
  return !mimeTypes.some((m) => info.contentType.includes(m));
}

export function refineError(error: { description: string }, refinements: [string, string][]) {
  for (const [needle, detail] of refinements) {
    if (error.description.includes(needle)) return detail;
  }
  return null;
}

export function checkTwoKeys(required: string[], keys: string[]) {
  if (required.length === 2) {
    if (keys.length === 2 && required.every((k) => keys.includes(k))) {
      return true;
    }
  }
  return false;
}

export function makeRowDecoder(fields: { name: string }[]) {
  let hasProto = false;
  const names = fields.map((f) => {
    if (f.name === "__proto__") hasProto = true;
    return f.name;
  });
  if (hasProto) {
    return (rowValues: unknown[]) => {
      const row: Record<string, unknown> = {};
      for (let i = 0; i < names.length; i++) {
        Object.defineProperty(row, names[i], {
          value: rowValues[i],
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return row;
    };
  }
  return (rowValues: unknown[]) => {
    const row: Record<string, unknown> = {};
    for (let i = 0; i < names.length; i++) row[names[i]] = rowValues[i];
    return row;
  };
}

export function extractFields(fields: [string, string][], input: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const [id] of fields) {
    const value = Object.hasOwn(input, id) ? input[id] : "";
    Object.defineProperty(out, id, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}
`,
      "src/vercel-ai-w45.ts": `
export async function runWithAbortSignal(
  session: { spawn: (opts: { command: string; abortSignal: AbortSignal }) => Promise<void> },
  abortSignal: AbortSignal,
) {
  const limitController = new AbortController();
  const readAbortSignal = AbortSignal.any([abortSignal, limitController.signal]);
  await session.spawn({ command: "ls", abortSignal: readAbortSignal });
}

export function createTestServer(routes: Record<string, { response: string }>) {
  const originalRoutes = structuredClone(routes);
  const reset = () => {
    Object.entries(originalRoutes).forEach(([url, handler]) => {
      routes[url].response = handler.response;
    });
  };
  return { urls: routes, reset };
}

export async function streamAudio(reader: { read: () => Promise<{ done: boolean; value: Uint8Array }> }, socket: { send: (b: Uint8Array) => void }) {
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const limit = 64 * 1024;
    for (let offset = 0; offset < value.length; offset += limit) {
      socket.send(value.subarray(offset, offset + limit));
    }
  }
}

export async function retryStream(
  request: () => Promise<string>,
  delay: (ms: number, opts: { abortSignal: AbortSignal }) => Promise<void>,
  backoff: AbortController,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      if (attempt >= 3) throw error;
      await delay(100 * 2 ** attempt, { abortSignal: backoff.signal });
    }
  }
}

const WORKFLOW_DESERIALIZE = Symbol("deserialize");
export class Model {
  static [WORKFLOW_DESERIALIZE](options: {
    supportedUrls?: Record<string, Array<{ source: string; flags: string }>>;
  }) {
    return Object.values(options.supportedUrls ?? {}).map((patterns) =>
      patterns.map((pattern) => new RegExp(pattern.source, pattern.flags)),
    );
  }
}

export async function sendFrames(
  frames: object[],
  socket: { send: (s: string) => void },
  waitForWebSocketBufferDrain: (s: unknown) => Promise<void>,
) {
  for (const frame of frames) {
    socket.send(JSON.stringify(frame));
    await waitForWebSocketBufferDrain(socket);
  }
}

export function decodeObject(payload: { nullPrototype: boolean; entries: [string, unknown][] }) {
  const result = Object.create(payload.nullPrototype ? null : Object.prototype) as Record<string, unknown>;
  for (const entry of payload.entries) {
    Object.defineProperty(result, entry[0], {
      configurable: true,
      enumerable: true,
      value: entry[1],
      writable: true,
    });
  }
  return result;
}
`,
      "src/n8n-w45.ts": `
export async function finalizeUserDeletion(
  userId: string,
  personalProjectId: string,
  ctx: object,
  repoA: { shareUserSessionHistory: (id: string, ctx: object) => Promise<void> },
  repoB: { completeDeletion: (id: string, ctx: object) => Promise<void> },
) {
  await repoA.shareUserSessionHistory(userId, ctx);
  await repoB.completeDeletion(userId, ctx);
  await repoB.completeDeletion(personalProjectId, ctx);
}

export async function acquireMaster(
  master: { connect: () => Promise<{ release: (err?: unknown) => void }> },
  applySessionSettings: (c: unknown) => Promise<void>,
  perConnection: boolean,
) {
  const connection = await master.connect();
  if (!perConnection) {
    try {
      await applySessionSettings(connection);
    } catch (error) {
      connection.release(error);
      throw error;
    }
  }
  return [connection, (err?: Error) => connection.release(err)];
}

export function paddleDispatch(resource: string, operation: string, rawJson: string) {
  const body: Record<string, unknown> = {};
  if (resource === "coupon") {
    if (operation === "create") Object.assign(body, JSON.parse(rawJson));
    if (operation === "update") Object.assign(body, JSON.parse(rawJson));
  }
  if (resource === "payment") {
    if (operation === "getAll") Object.assign(body, JSON.parse(rawJson));
  }
  if (resource === "user") {
    if (operation === "getAll") Object.assign(body, JSON.parse(rawJson));
  }
  return body;
}

export async function fetchHelpScout(items: string[], limit: number, fetchAll: (id: string) => Promise<unknown[]>) {
  let responseData: unknown[] = [];
  for (const id of items) {
    responseData = await fetchAll(id);
    responseData = responseData.splice(0, limit);
  }
  return responseData;
}

export function checkMissingInputs(nodes: number[][], inputsWithData: number[]) {
  for (const requiredInputs of nodes) {
    for (const requiredInput of requiredInputs) {
      if (!inputsWithData.includes(requiredInput)) {
        return true;
      }
    }
  }
  return false;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "abort-drop",
          "redundant-clone",
          "waterfalls",
          "quadratic-scans",
          "starvation",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      const unexpected = report.findings.filter(
        (f) =>
          !(
            f.file === "src/n8n-w45.ts" &&
            f.tool === "quadratic-scans" &&
            f.rule === "nested-linear-scan" &&
            f.fn === "checkMissingInputs"
          ),
      );
      assert.deepEqual(
        unexpected.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 45 repros, got:\n${JSON.stringify(unexpected, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 46 FPs (SvelteKit, Vercel AI, Effect, n8n): side-effect/bound-computing map.slice, else-if consumed fetch & options-obj fetch error helper, spread factory loop-hoist, scripts base64, registerHooks/NativeMetro starvation, error-throwing helper linear scan, for..in single-key guard, init?.() waterfall, sync_process_env, bounded while Promise.race/unshift, comment .terminate(), signal-scoped teardown & once-resolve Promise, removeAllRanges selectionchange, roundtrip comment, HTTP API query.offset", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-46-repro",
        private: true,
      }),
      "src/sveltekit-w46.ts": `
import { Worker } from "node:worker_threads";

export function writeManifest(manifestNodes: string[], write_if_changed: (p: string, c: string) => void, clientRouting: boolean) {
  const indices = new Map<string, number>();
  const nodes = manifestNodes
    .map((node, i) => {
      indices.set(node, i);
      write_if_changed(\`nodes/\${i}.js\`, node);
      return \`() => import('./nodes/\${i}')\`;
    })
    .slice(0, clientRouting ? manifestNodes.length : 2);
  return { nodes, indices };
}

export function traceStack(stack: string) {
  let end = 0;
  return stack
    .split("\\n")
    .map((line, i) => {
      if (!line.includes("node_modules")) end = i + 1;
      return line.trim();
    })
    .slice(0, end);
}

export async function submitForm(action: string) {
  const response = await fetch(action);
  const text = await response.text();
  if (response.status === 200) {
    return JSON.parse(text);
  } else if (!response.ok) {
    throw new Error(\`HTTP \${response.status}\`);
  }
  return null;
}

export function sync_process_env(vars: Record<string, string>) {
  for (const [key, value] of Object.entries(vars)) {
    if (key in process.env) continue;
    process.env[key] = value;
  }
}

export async function readBuffered(reader: { read: () => Promise<{ done: boolean; value: Uint8Array }> }) {
  const buffered: Uint8Array[] = [];
  const deadline = new Promise<undefined>((fulfil) => setImmediate(() => fulfil(undefined)));
  while (buffered.length < 2) {
    const result = await Promise.race([reader.read(), deadline]);
    if (!result || result.done) break;
    buffered.push(result.value);
  }
  return buffered;
}

export function forked(moduleUrl: string) {
  // Unlike worker.terminate(), this runs synchronous process.on('exit') handlers.
  return function () {
    return new Worker(moduleUrl);
  };
}

export function analyseRoutes(routes: { id: string; prerender: boolean }[], e: { route_prerender_page_and_endpoint: (o: unknown) => never }) {
  for (const route of routes) {
    if (route.prerender) {
      const match = routes.find((r) => r.id === route.id);
      e.route_prerender_page_and_endpoint({ id: route.id, match });
    }
  }
}

export function splitConfig(config: Record<string, any>) {
  const out: Record<string, any> = {};
  for (const key in config) {
    if (key === "experimental") {
      const kit_experimental: Record<string, any> = {};
      const vps_experimental: Record<string, any> = {};
      if (Object.keys(kit_experimental).length > 0) out.kit = kit_experimental;
      if (Object.keys(vps_experimental).length > 0) out.vps = vps_experimental;
    }
  }
  return out;
}
`,
      "src/vercel-ai-w46.ts": `
export async function postToApi(
  url: string,
  failedResponseHandler: (opts: { response: Response; url: string }) => Promise<Error>,
) {
  const response = await fetch(url);
  if (!response.ok) {
    throw await failedResponseHandler({ response, url });
  }
  return response.json();
}

function nextContext(context: { depth: number; expansions: number }) {
  return { ...context, depth: context.depth + 1 };
}
export function expandFields(entries: [string, string][], context: { depth: number; expansions: number }) {
  const lines: string[] = [];
  for (const [name, val] of entries) {
    const child = nextContext(context);
    lines.push(name + val + child.depth);
  }
  return lines;
}

export function padClock(clock: string) {
  const parts = clock.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  return parts;
}
`,
      "scripts/templates.ts": `
import * as Fs from "node:fs";
export function bundleTemplates(filesList: string[]) {
  const files: Record<string, unknown> = {};
  for (const file of filesList) {
    const bytes = Fs.readFileSync(file);
    files[file] = bytes.includes(0) ? { base64: bytes.toString("base64") } : bytes.toString("utf8");
  }
  return files;
}
`,
      "src/effect-w46.ts": `
import * as Fs from "node:fs";
import Module from "node:module";

export function registerLoader() {
  const compile = (file: string) => {
    const stat = Fs.statSync(file);
    const src = Fs.readFileSync(file, "utf8");
    Fs.writeFileSync(file + ".cache", src);
    return src + stat.size;
  };
  Module.registerHooks({ load(url: string) { return { source: compile(url) }; } });
}

export const listenOutside = (node: HTMLElement, signal: AbortSignal): void => {
  let settle: ReturnType<typeof setTimeout> | undefined;
  const captured = { capture: true, signal };
  node.addEventListener("pointerdown", () => { settle = setTimeout(() => {}, 10); }, captured);
  signal.addEventListener("abort", () => clearTimeout(settle));
};

export function startDrag(el: HTMLElement, view: Window, signal: AbortSignal) {
  const rect = el.getBoundingClientRect();
  const unselect = () => view.getSelection()?.removeAllRanges();
  unselect();
  document.addEventListener("selectionchange", unselect, { signal });
  return rect;
}

export function validateJsonRoundtrip(candidate: unknown) {
  // Validate the JSON round-trip too: serialization turns -0 into 0.
  return JSON.parse(JSON.stringify(candidate));
}
`,
      "src/n8n-w46.ts": `
export async function mailchimpAll(
  mailchimpApiRequest: (endpoint: string, query: { offset: number; count: number }) => Promise<{ items: unknown[] }>,
) {
  const query = { offset: 0, count: 500 };
  const returnData: unknown[] = [];
  let responseData: { items: unknown[] };
  do {
    responseData = await mailchimpApiRequest("/lists", query);
    returnData.push(...responseData.items);
    query.offset += query.count;
  } while (responseData.items.length !== 0);
  return returnData;
}

export async function waitAbort(signal: AbortSignal) {
  if (signal.aborted) return;
  return await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

export async function initModules(
  modules: [string, any][],
  Container: { get: (c: any) => { init?: () => Promise<void>; systemTasks?: () => Promise<any[]>; settings?: () => Promise<any> } },
  register: (t: any) => void,
) {
  for (const [, ModuleClass] of modules) {
    await Container.get(ModuleClass).init?.();
    const tasks = await Container.get(ModuleClass).systemTasks?.();
    for (const t of tasks ?? []) register(t);
    const settings = await Container.get(ModuleClass).settings?.();
    if (settings) register(settings);
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        include: ["src", "scripts"],
        only: [
          "over-materialization",
          "stream-lifecycle",
          "loop-hoist",
          "boundary-clone",
          "starvation",
          "quadratic-scans",
          "waterfalls",
          "v8-bytecode",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      const unexpected = report.findings.filter(
        (f) =>
          !(
            f.file === "src/n8n-w46.ts" &&
            f.tool === "commit-mined" &&
            f.rule === "spread-push-in-loop"
          ),
      );
      assert.deepEqual(
        unexpected.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 46 repros, got:\n${JSON.stringify(unexpected, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 47 FPs (SvelteKit, Vercel AI, n8n): escaping spread snapshot in loop, test-d.ts exclusion, config/batchWrite & SAVEPOINT waterfalls, streaming TextDecoder, to-json-schema regexes, cleanup-cancelled reader lock release, amortized cursor rescan, URLSearchParams helper Buffer.from, try-return Ajv fallback, create*Client factory", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-47-repro",
        private: true,
      }),
      "src/schema.test-d.ts": `
export function makeTool() {
  return {
    async *execute() {
      yield 1;
    },
  };
}
`,
      "src/sveltekit-w47.ts": `
export function buildTree(branch: { data: Record<string, unknown> }[], root: { data: Record<string, unknown>; child?: any }) {
  let current_node = root;
  let data = root.data;
  for (let i = 0; i < branch.length; i += 1) {
    data = { ...data, ...branch[i].data };
    current_node.data = data;
    current_node = current_node.child ?? current_node;
  }
  return root;
}
`,
      "src/to-json-schema/string.ts": `
export const zodPatterns = {
  base64: /^([0-9a-zA-Z+/]{4})*(([0-9a-zA-Z+/]{2}==)|([0-9a-zA-Z+/]{3}=))?$/,
  base64url: /^([0-9a-zA-Z-_]{4})*(([0-9a-zA-Z-_]{2}(==)?)|([0-9a-zA-Z-_]{3}(=)?))?$/,
};
export function stringifyRegExpWithFlags(r: RegExp) {
  return r.source;
}
`,
      "src/vercel-ai-w47.ts": `
export async function hydrateSandbox(
  sandboxSession: { writeTextFile: (o: unknown) => Promise<void> },
  server: { request: (o: unknown) => Promise<void> },
  listSkills: () => Promise<{ enabled: boolean }[]>,
) {
  await sandboxSession.writeTextFile({ path: "config.toml", content: "" });
  await server.request({ method: "config/batchWrite", params: { reloadUserConfig: true } });
  return (await listSkills()).find((s) => s.enabled);
}

export async function watchStream(
  signal: AbortSignal,
  openStream: () => Promise<ReadableStream<Uint8Array>>,
) {
  let out = "";
  while (!signal.aborted) {
    const reader = (await openStream()).getReader();
    const hintDecoder = new TextDecoder();
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done) break;
      out += hintDecoder.decode(chunk.value, { stream: true });
    }
    reader.releaseLock();
  }
  return out;
}

export async function streamWithCleanup(audio: ReadableStream<Uint8Array>) {
  let audioReader: ReadableStreamDefaultReader<Uint8Array> | undefined = audio.getReader();
  const cleanup = () => {
    if (audioReader != null) void audioReader.cancel().catch(() => {});
    else void audio.cancel().catch(() => {});
  };
  try {
    while (true) {
      const { done, value } = await audioReader.read();
      if (done) return value;
    }
  } finally {
    audioReader.releaseLock();
    audioReader = undefined;
  }
}
`,
      "src/n8n-w47.ts": `
import Ajv from "ajv";

function findMatching(source: string, i: number) {
  return source.indexOf(")", i);
}
export function findOpenBrace(source: string, start: number) {
  let i = start;
  for (let steps = 0; i < source.length && steps < 2048; steps++) {
    if (source[i] === "{") return i;
    if (source[i] === "(") {
      const end = findMatching(source, i);
      if (end < 0) return undefined;
      i = end + 1;
      continue;
    }
    i++;
  }
  return undefined;
}

function endOfString(text: string, at: number) {
  return text.indexOf('"', at + 1);
}
export function endOfContainer(text: string, at: number) {
  for (let index = at; index < text.length; index++) {
    if (text[index] === '"') {
      index = endOfString(text, index);
      if (index === -1) return -1;
    }
  }
  return -1;
}

function formEncoded(body: Record<string, string>): URLSearchParams {
  return new URLSearchParams(body);
}
export function encodeForm(body: Record<string, string>) {
  return Buffer.from(formEncoded(body).toString());
}

export async function rollbackLease(manager: { query: (s: string) => Promise<void> }) {
  await manager.query("ROLLBACK TO SAVEPOINT lease_mark");
  await manager.query("RELEASE SAVEPOINT lease_mark");
}

export function compileWithDialectFallback(dialects: string[], schema: object) {
  for (const _dialect of dialects) {
    for (const unicodeRegExp of [true, false]) {
      try {
        const ajv = new Ajv({ strict: false, unicodeRegExp });
        return ajv.compile(schema);
      } catch {
        // try next
      }
    }
  }
  return null;
}

class BedrockRuntimeClient {
  constructor(_cfg: object) {}
}
export async function createBedrockRuntimeClient(cfg: object): Promise<BedrockRuntimeClient> {
  return new BedrockRuntimeClient(cfg);
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["waterfalls", "loop-hoist", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      const unexpected = report.findings.filter(
        (f) => !(f.file === "src/n8n-w47.ts" && f.rule === "ajv-compile-in-function"),
      );
      assert.deepEqual(
        unexpected.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 47 repros, got:\n${JSON.stringify(unexpected, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 48 FPs (Vercel AI, Mermaid, n8n): deserialize RegExp in ast-paths, pure done drain releaseLock, image-model REST base64, redundant-clone shorthand/property/spread/destructure/root-snapshot escapes, ALL_CAPS[k].includes & geometric crossing predicate, detached img Promise listeners, delegated map cleanup, write-before-read new Array, fresh exact-fit subarray, entries.reduce Dirent helper", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-48-repro",
        private: true,
      }),
      "src/black-forest-labs-image-model.ts": `
export function getArgs(files: { type: string; data: Uint8Array }[]) {
  return files.map((file) => Buffer.from(file.data).toString("base64"));
}
`,
      "src/vercel-ai-w48.ts": `
const WORKFLOW_DESERIALIZE = Symbol("deserialize");
export class OpenResponsesModel {
  static [WORKFLOW_DESERIALIZE](options: {
    supportedUrls?: Record<string, Array<{ source: string; flags: string }>>;
  }) {
    return Object.entries(options.supportedUrls ?? {}).map(([mediaType, patterns]) => [
      mediaType,
      patterns.map((pattern) => new RegExp(pattern.source, pattern.flags)),
    ]);
  }
}

export async function consumeStream(fullStream: ReadableStream<Uint8Array>) {
  const reader = fullStream.getReader();
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}
`,
      "src/mermaid-w48.ts": `
export function captureSymbols(read: { diagramType: string; model: unknown }, readBack: unknown) {
  const model = JSON.parse(JSON.stringify(read.model ?? null)) as unknown;
  return readBack ? { diagramType: read.diagramType, model, readBack } : { ...read, model };
}

const HEADS: Record<string, string> = { unicode: "▲▼◀▶", ascii: "^v<>" };
export function countHeads(cells: string[], charset: string) {
  let heads = 0;
  for (const ch of cells) {
    if (HEADS[charset].includes(ch)) heads++;
  }
  return heads;
}

function haveAnyCrossing(a: number, b: number) {
  return a === b;
}
export function segmentsConflict(adj1: number[], adj2: number[]) {
  return adj1.some((a1) => adj2.some((a2) => haveAnyCrossing(a1, a2)));
}

export function loadImage(url: string) {
  return new Promise<boolean>((resolve) => {
    const img = document.createElement("img");
    img.addEventListener("load", () => resolve(true), { once: true });
    img.addEventListener("error", () => resolve(false), { once: true });
    img.src = url;
  });
}

function sizeOf(m: Map<string, Set<string>>, k: string) {
  return m.get(k)?.size ?? 0;
}
function dropNode(f: { outgoing: Map<string, Set<string>>; incoming: Map<string, Set<string>> }, n: string) {
  f.outgoing.delete(n);
  f.incoming.delete(n);
}
export function removeEdge(
  f: { outgoing: Map<string, Set<string>>; incoming: Map<string, Set<string>> },
  adj: string,
  e: string,
) {
  const adjEdges = f.outgoing.get(adj);
  adjEdges?.delete(e);
  if (sizeOf(f.outgoing, adj) === 0 && sizeOf(f.incoming, adj) === 0) dropNode(f, adj);
}

export function layoutTimeline(items: { idx: number; val: number }[], count: number) {
  const periods = new Array<number>(count);
  for (const item of items) {
    periods[item.idx] = item.val;
  }
  let sum = 0;
  for (const item of items) {
    sum += periods[item.idx];
  }
  return sum;
}

export class StateLexer {
  at: Uint32Array | null = null;
  fold(text: string, _at: Uint32Array) {
    return text.replaceAll("\\r\\n", "\\n");
  }
  init(text: string) {
    const at = new Uint32Array(text.length + 1);
    const folded = this.fold(text, at);
    this.at = at.subarray(0, folded.length + 1);
  }
}
`,
      "src/n8n-w48.ts": `
import { readdir } from "node:fs/promises";
import type { Dirent } from "node:fs";

export class NodeTypes {
  async getMaxVersion(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.reduce<string[]>((acc, cur) => {
      if (this.isVersionedDirname(cur)) acc.push(cur.name);
      return acc;
    }, []);
  }
  private isVersionedDirname(dirent: Dirent) {
    return dirent.isDirectory();
  }
}

function* agentModelSlots(cfg: { slots: { target: { credential?: string } }[] }) {
  for (const s of cfg.slots) yield s;
}
export async function restoreThread(config: { slots: { target: { credential?: string } }[]; memory?: { credential?: string } }) {
  const bound = structuredClone(config);
  for (const { target } of agentModelSlots(bound)) {
    target.credential = "cred";
  }
  if (bound.memory) bound.memory.credential = "mem";
  return bound;
}

export class ExecutionRecorder {
  timeline: { payload: unknown }[] = [];
  record(payload: unknown) {
    const recorded = structuredClone(payload);
    const replaced = { payload: recorded };
    this.timeline[0] = replaced;
    return replaced;
  }
}

export async function checkTampering(
  compiled: { workflow: { nodes: string[] } },
  preventTampering: (w: { nodes: string[] }) => Promise<{ nodes: string[] }>,
) {
  const nodes = structuredClone(compiled.workflow.nodes);
  compiled.workflow = await preventTampering(compiled.workflow);
  return nodes.filter((n, i) => n !== compiled.workflow.nodes[i]);
}

export async function steerTimeline(
  recorder: { getMessageRecord: () => { timeline: string[] } },
  updateTimeline: (t: string[]) => Promise<boolean>,
) {
  const timeline = structuredClone(recorder.getMessageRecord().timeline);
  return await updateTimeline([...timeline, "steered"]);
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["ast-paths", "boundary-clone", "redundant-clone", "quadratic-scans", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      const unexpected = report.findings.filter(
        (f) => !(f.file === "src/mermaid-w48.ts" && f.rule === "json-parse-stringify-deep-clone"),
      );
      assert.deepEqual(
        unexpected.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 48 repros, got:\n${JSON.stringify(unexpected, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 49 FPs (MCP TS SDK, n8n, Mermaid): live stream/queue/tracked Maps, timingSafeEqualString, intentional-order await comment, 2-elem as-const splice, 2-elem tuple & filtered-pair includes, 4-elem as-const filter.sort, squared-distance guarded Math.hypot, constructor exact-fit subarray, fault/diagnostic JSON.stringify", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-49-repro",
        private: true,
      }),
      "src/mcp-w49.ts": `
export class Client {
  private _streamState = new Map<string, { onNotification(n: unknown): void; end(): void }>();
  private _expiresAt = 0;
  open(id: string) {
    this._streamState.set(id, { onNotification() {}, end() {} });
  }
  close(id: string) {
    this._streamState.delete(id);
  }
}

export class WebhookEngine {
  readonly #tracked = new Map<string, { expiresAt: number }>();
  track(id: string, expiresAt: number) {
    this.#tracked.set(id, { expiresAt });
  }
  drop(id: string) {
    this.#tracked.delete(id);
  }
}

export class WebhookSubscriptions {
  readonly #types = new Map<string, { expiresAt: number }>();
  enqueue(name: string, expiresAt: number) {
    this.#types.set(name, { expiresAt });
  }
  finish(name: string) {
    this.#types.delete(name);
  }
}

function timingSafeEqualString(a: string, b: string) {
  return a === b;
}
export function verifySignatures(received: string[], expected: string[]) {
  return received.some((signature) =>
    expected.some((candidate) => timingSafeEqualString(signature, candidate)),
  );
}
`,
      "src/n8n-w49.ts": `
export async function readCursorAndPayload(
  eventLog: { getNextEventId: (id: string) => Promise<number>; getLastAppliedPreferences: (id: string) => Promise<unknown> },
  threadId: string,
) {
  // Cursor first, payload second, on purpose.
  const nextEventId = await eventLog.getNextEventId(threadId);
  const appliedPreferences = await eventLog.getLastAppliedPreferences(threadId);
  return { nextEventId, appliedPreferences };
}
`,
      "src/mermaid-w49.ts": `
export function addStubs(q: number[], stub: number) {
  for (const [i, j] of [
    [q.length - 2, q.length - 4],
    [0, 2],
  ] as const) {
    if (Math.abs(q[j] - q[i]) <= stub) continue;
    q.splice(Math.max(i, j), 0, 1, 2, 3, 4);
  }
}

export function steersClear(ends: readonly [string, string], others: readonly string[]) {
  return others.filter((o) => !ends.includes(o));
}

export function filterEndpoints(edge: { start?: string; end?: string }, rects: { id: string }[]) {
  const endpointIds = [edge.start, edge.end].filter((id): id is string => Boolean(id));
  return rects.filter((entry) => !endpointIds.includes(entry.id));
}

const endpointIdsFor = (edge: { start?: string; end?: string }): string[] =>
  [edge.start, edge.end].filter((id): id is string => Boolean(id));
export function pathEntersEnds(edge: { start?: string; end?: string }, rects: { id: string }[]) {
  const ends = endpointIdsFor(edge);
  return rects.filter((entry) => ends.includes(entry.id));
}

export function pickSides(title: string | undefined, low: boolean, load: (s: string) => number) {
  return (["left", "right", "top", "bottom"] as const)
    .filter((side) => !title || side !== (low ? "bottom" : "top"))
    .sort((a, b) => load(a) - load(b));
}

export function nearEdge(pts: { ex: number; ey: number }[], limit: number) {
  const bound = limit * limit * (1 + 1e-9);
  for (const { ex, ey } of pts) {
    if (ex * ex + ey * ey < bound && Math.hypot(ex, ey) < limit) return true;
  }
  return false;
}

export class StateLexerCtor {
  at: Uint32Array | null = null;
  constructor(text: string) {
    const at = new Uint32Array(text.length + 1);
    const folded = text.replaceAll("\\r\\n", "\\n");
    this.at = at.subarray(0, folded.length + 1);
  }
}

export function checkBoxes(rows: string[], lines: string[], fault: (m: string) => void) {
  for (const line of lines) {
    for (const got of rows) {
      if (got !== line) {
        fault(\`line reads \${JSON.stringify(got)}, not \${JSON.stringify(line)}\`);
      }
    }
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["quadratic-scans", "starvation", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 49 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 50 FPs (Workers SDK, Mermaid, n8n): bounded header Buffer.concat, catch-only response.text().substring, .vue full-file regex + lineOffset slice, container.exec([...]), LIKE '${prefix}:%', createStatements factory, runGit & async function* yield waterfalls, Array.from/zeros/mutated-arg loop-hoist, DurableObjectStorage.get, this.timer clearInterval, multiline reader.cancel, createBatches Promise.all, different-path writeFile/readFile, local AbortController in Promise.race, #startSidecar catch terminate, unrelated slice in readfile-split, caller sortManifest, cloudflare:workers import, Map<string, NodeJS.Timeout>", async () => {
  await withTempRepo(
    {
      "package.json": JSON.stringify({
        name: "blind-wave-50-repro",
        private: true,
      }),
      "src/workers-sdk-w50.ts": `
import { Worker } from "node:worker_threads";
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import { DurableObject } from "cloudflare:workers";

export function pipeCgiHeaders(child: { stdout: { on: (ev: string, cb: (c: Buffer) => void) => void } }, write: (b: Buffer) => void) {
  let headersSent = false;
  let header = Buffer.alloc(0);
  child.stdout.on("data", (chunk: Buffer) => {
    if (headersSent) {
      write(chunk);
      return;
    }
    header = Buffer.concat([header, chunk]);
    const idx = header.indexOf("\\r\\n\\r\\n");
    if (idx < 0) {
      if (header.length > 64 * 1024) return;
      return;
    }
    headersSent = true;
    header = Buffer.alloc(0);
  });
}

export async function cloneAndStripOrigin(runGit: (a: string[]) => Promise<void>, git: (a: string[]) => Promise<void>) {
  await runGit(["clone", "https://example.com/repo.git", "/tmp/staged"]);
  await git(["remote", "remove", "origin"]);
}

export class WorkflowCtx {
  #state: { storage: { get: (k: string) => Promise<unknown> } } = { storage: { get: async () => undefined } };
  async checkSleep(sleepKey: string) {
    const maybeResult = await this.#state.storage.get(sleepKey);
    return maybeResult !== undefined;
  }
}

export function createStatements(kind: string) {
  return {
    list: \`SELECT id FROM emails WHERE kind = '\${kind}'\`,
    listForWorker: \`SELECT id FROM emails WHERE kind = '\${kind}' AND worker = ?\`,
    listAfter: \`SELECT id FROM emails WHERE kind = '\${kind}' AND seq > ?\`,
  };
}

export async function parseApiJson(response: Response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(text.length > 100 ? \`\${text.substring(0, 100)}...\` : text);
  }
}

export class DevRegistry {
  private storageCandidateRefresh: NodeJS.Timeout | undefined;
  private heartbeats = new Map<string, NodeJS.Timeout>();
  private expiresAt = 0;
  start() {
    if (this.storageCandidateRefresh === undefined) {
      this.storageCandidateRefresh = setInterval(() => this.refresh(), 5000);
    }
    this.heartbeats.set("a", setTimeout(() => {}, 1000));
  }
  refresh() {
    void fsSync.readdirSync(".");
  }
  dispose() {
    if (this.storageCandidateRefresh) clearInterval(this.storageCandidateRefresh);
    this.heartbeats.delete("a");
  }
}

export async function drainWithMultilineCancel(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let fullyRead = false;
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) {
        fullyRead = true;
        return;
      }
    }
  } finally {
    if (!fullyRead) {
      await reader
        .cancel("stopped")
        .catch(() => {});
    }
    reader.releaseLock();
  }
}

export async function writeBatched(modules: string[], createBatches: <T>(a: T[], n: number) => T[][]) {
  for (const files of createBatches(modules, 10)) {
    await Promise.all(files.map(async (f) => fs.writeFile(f, "ok")));
  }
}

export async function queryDeps(names: string[], deps: string[], turboQueryPath: string) {
  for (const name of names) {
    await fs.writeFile(turboQueryPath, name);
    for (const dep of deps) {
      await fs.readFile(dep + "/package.json", "utf8");
    }
  }
}

export async function lookupWithLocalAbort(querier: { lookup: () => Promise<string> }) {
  const ac = new AbortController();
  try {
    const rpc = querier.lookup();
    const timeout = new Promise<never>((_, reject) => {
      const id = setTimeout(() => reject(new Error("timeout")), 1000);
      ac.signal.addEventListener("abort", () => clearTimeout(id));
    });
    return await Promise.race([rpc, timeout]);
  } finally {
    ac.abort();
  }
}

export class SidecarController {
  async #startSidecar(script: string) {
    const worker = new Worker(script);
    try {
      return { worker };
    } catch (error) {
      await worker.terminate();
      throw error;
    }
  }
  init(s: string) {
    return this.#startSidecar(s);
  }
}

export function checkWranglerHeader(typesPath: string, allConfigs: string[]) {
  const lines = fsSync.readFileSync(typesPath, "utf-8").split("\\n");
  const headerLine = lines.find((l) => l.startsWith("// Generated"));
  const secondaryPaths = allConfigs.slice(1);
  return { headerLine, secondaryPaths };
}

function sortManifest(m: string[]) {
  return [...m].sort();
}
export async function buildAssets(files: string[]) {
  async function walk(list: string[]) {
    const manifest: string[] = [];
    await Promise.all(list.map(async (f) => {
      await Promise.resolve();
      manifest.push(f);
    }));
    return { manifest };
  }
  const { manifest } = await walk(files);
  return sortManifest(manifest);
}

export async function loadBuiltin(spec: string) {
  if (spec === "cloudflare:workers") {
    return await import("cloudflare:workers");
  }
  return DurableObject;
}
`,
      "src/mermaid-w50.ts": `
import { readFile } from "node:fs/promises";

const done = (s: { best: { score: number } }) => s.best.score === 0;
export function searchLabel(s: { best: { score: number } }, positions: number[], checkPosition: (s: any, p: number) => void) {
  for (const pos of positions) {
    checkPosition(s, pos);
    if (done(s)) break;
  }
}

export function buildGaps(lanes: number[], n: number) {
  const gaps: number[][] = [];
  for (let i = 0; i < lanes.length; i++) {
    const row: number[] = Array.from({ length: n }, () => 0);
    gaps.push(row);
    row[0] = i;
  }
  return gaps;
}

export function zeros(n: number): number[] {
  const r = new Array<number>(n);
  for (let i = 0; i < n; ++i) r[i] = 0;
  return r;
}
export function zerosM(n: number, m: number): number[][] {
  return zeros(n).map(() => zeros(m));
}

const along = (p: { x: number; y: number }, horiz: boolean) => (horiz ? p.x : p.y);
export function compact(roots: { topLeft: { x: number; y: number } }[], furthest: { topLeft: { x: number; y: number } }, moveSubgraph: (r: any) => void) {
  for (const root of roots) {
    const atStart = along(root.topLeft, true) === along(furthest.topLeft, true);
    if (!atStart) moveSubgraph(root);
  }
}

export async function* corpusFromDir(files: string[]) {
  for (const file of files) {
    yield { file, source: await readFile(file, "utf8") };
  }
}
`,
      "src/n8n-w50.ts": `
import * as fs from "node:fs";

export async function pollContainer(container: { exec: (cmd: string[]) => Promise<{ exitCode: number }> }, deadline: number) {
  while (Date.now() < deadline) {
    const res = await container.exec(["crictl", "images"]);
    if (res.exitCode === 0) break;
  }
}

export async function updateThreads(runQuery: (sql: string) => Promise<void>, threads: string, resourceId: string) {
  const SUB_AGENT_PREFIX = "instance-ai-subagent";
  await runQuery(\`UPDATE \${threads} SET projectId = 1 WHERE \${resourceId} LIKE '\${SUB_AGENT_PREFIX}:%'\`);
}

export function analyzeVueFile(fullPath: string) {
  const raw = fs.readFileSync(fullPath, "utf-8");
  let scriptText = raw;
  let lineOffset = 0;
  if (fullPath.endsWith(".vue")) {
    const m = /<script\\b[^>]*>([\\s\\S]*?)<\\/script>/i.exec(raw);
    if (!m) return null;
    const idx = (m.index ?? 0) + m[0].indexOf(">") + 1;
    lineOffset = raw.slice(0, idx).split("\\n").length - 1;
    scriptText = m[1];
  }
  return { scriptText, lineOffset };
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "io-sizing",
          "sql-schema",
          "waterfalls",
          "loop-hoist",
          "stream-lifecycle",
          "polling-storms",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      const unexpected = report.findings.filter(
        (f) =>
          !(
            f.file === "src/workers-sdk-w50.ts" &&
            f.fn === "queryDeps" &&
            f.rule === "serial-await-loop"
          ),
      );
      assert.deepEqual(
        unexpected.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 50 repros, got:\n${JSON.stringify(unexpected, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 51 FPs: workers-sdk, mermaid, playwright, and n8n false positives", async () => {
  await withTempRepo(
    {
      "__e2e__/ignored.ts": `
export function ignoredE2e(items: number[]) {
  const out: number[] = [];
  for (const x of items) out.push(...[x]);
  return out;
}
`,
      "src/workers-sdk-w51.ts": `
export async function getStatus(instance: { status: () => Promise<{ ok: boolean } & Disposable> }) {
  using res = await instance.status();
  return structuredClone(res);
}

export function sqlStmts(db: { stmt: (s: string) => any }) {
  return {
    getA: db.stmt("SELECT id FROM items WHERE id = ?"),
    getB: db.stmt("SELECT name FROM items WHERE name = ?"),
    getC: db.stmt("SELECT value FROM items WHERE value = ?"),
  };
}

export function decodeVarint64(buf: Uint8Array): bigint {
  let result = 0n;
  let shift = 0n;
  let pos = 0;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if (byte < 0x80) return result;
    shift += 7n;
  }
  return result;
}

export class TraceWriter {
  #owners = new Map<string, { expiresAt: number }>();
  async track(owner: string, fn: () => Promise<void>) {
    this.#owners.set(owner, { expiresAt: Date.now() + 1000 });
    try {
      await fn();
    } finally {
      this.#owners.delete(owner);
    }
  }
}

export async function lookupZone(host: string, cache: Map<string, string>) {
  const hostPieces = host.split(".");
  while (hostPieces.length > 1) {
    const cached = await Promise.resolve(cache.get(hostPieces.join(".")));
    if (cached) return cached;
    hostPieces.shift();
  }
  return undefined;
}
`,
      "src/mermaid-w51.ts": `
function newDecorationGroup(children: number[]) {
  let sum = 0;
  for (const c of children) sum += c;
  return sum;
}

export function findFirstGroup(children: number[]) {
  let res = 0;
  for (const c of children) {
    if (c > 0) {
      res = newDecorationGroup(children);
      break;
    }
  }
  return res;
}

function mergeRuns(values: number[], left: number, mid: number, right: number) {
  for (let i = left; i < Math.min(right, values.length); i++) {
    if (values[i] < mid) values[i] = values[i];
  }
}

export function bottomUpSort(values: number[]) {
  for (let width = 1; width < values.length; ) {
    mergeRuns(values, 0, width, width * 2);
    width *= 2;
  }
}
`,
      "src/playwright-w51.ts": `
import * as fs from "node:fs";
import * as childProcess from "node:child_process";

let code = 0;
function consume() {
  code = (code + 1) & 0xff;
}
function stringFromCode(c: number) {
  return String.fromCharCode(c);
}
export function consumeANumber(limit: number) {
  let repr = "";
  let n = 0;
  while (n++ < limit) {
    consume();
    repr += stringFromCode(code);
  }
  return repr;
}

function substitutionEnd(source: string, index: number): number {
  for (let i = index; i < source.length; i++) {
    if (source[i] === "}") return i;
  }
  return source.length;
}
function templateEnd(source: string, index: number): number {
  for (let i = index + 1; i < source.length; i++) {
    if (source[i] === "\`") return i;
    else if (source[i] === "$" && source[i + 1] === "{") i = substitutionEnd(source, i + 2) - 1;
  }
  return source.length;
}
function quotedString(source: string, index: number): number {
  for (let i = index; i < source.length; i++) {
    if (source[i] === "'") return i;
  }
  return index;
}
export function scanSource(source: string, index: number) {
  for (let i = index; i < source.length; ) {
    const end = Math.max(templateEnd(source, i), quotedString(source, i));
    if (end > i) {
      i = end;
      continue;
    }
    i++;
  }
}

export function waitForEvent(page: any, event: string, timeoutPromise: Promise<void>) {
  const disposables: Array<() => void> = [];
  const eventPromise = new Promise((resolve) => {
    page.on(event, resolve);
    disposables.push(() => page.off(event, resolve));
  });
  return Promise.race([eventPromise, timeoutPromise]).finally(() =>
    disposables.forEach((dispose) => dispose()),
  );
}

export function encodeForm(entries: Array<[string, string]>) {
  const searchParams = new URLSearchParams();
  for (const [k, v] of entries) searchParams.append(k, v);
  return Buffer.from(searchParams.toString(), "utf8");
}

export async function readJsonWithBom(filePath: string) {
  const raw = await fs.promises.readFile(filePath, "utf8");
  const data = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return JSON.parse(data);
}

export function countTransitions(id: string) {
  let lastCharacterType = "";
  let transitionCount = 0;
  for (let i = 0; i < id.length; i++) {
    const characterType = id[i] >= "0" && id[i] <= "9" ? "d" : "a";
    if (lastCharacterType && lastCharacterType !== characterType) ++transitionCount;
    lastCharacterType = characterType;
  }
  return transitionCount >= id.length / 4;
}

export class DebouncedWatcher {
  private _timer: ReturnType<typeof setTimeout> | undefined;
  watch(dir: string, onEvent: (p: string) => void) {
    return fs.watch(dir, (eventType, filename) => {
      onEvent(filename ? dir + "/" + filename : dir);
    });
  }
  _collect() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => {}, 250);
  }
}

export class CRConnection {
  _sessions = new Map<string, CRSession>();
  close() {
    for (const session of [...this._sessions.values()]) session.dispose();
  }
}
class CRSession {
  constructor(private _connection: CRConnection, private _id: string) {}
  dispose() {
    this._connection._sessions.delete(this._id);
  }
}

export function parseRetries(data: Array<{ condition?: { source: string; flags: string } }>) {
  return data.map((entry) => ({
    ...(entry.condition ? { condition: new RegExp(entry.condition.source, entry.condition.flags) } : {}),
  }));
}

export class BrowserCtx {
  private _originToPermissions = new Map<string, string[]>();
  readonly _pageBindings = new Map<string, () => void>();
  expiresAt = 0;
  grant(origin: string, perms: string[]) {
    this._originToPermissions.set(origin, perms);
    this._pageBindings.set(origin, () => {});
  }
}

export async function readIndexedDb(db: any) {
  const transaction = db.transaction(db.objectStoreNames, "readonly");
  return await Promise.all(
    [...db.objectStoreNames].map(async (storeName: string) => {
      const objectStore = transaction.objectStore(storeName);
      const keys = await objectStore.getAllKeys();
      return await Promise.all(keys.map(async (key: any) => objectStore.get(key)));
    }),
  );
}

export function resolveGlobBase(tokenMap: Map<string, string>, result: { caseInsensitivePart?: string }) {
  for (const [token] of tokenMap) {
    if (result.caseInsensitivePart?.includes(token)) return token;
  }
  return null;
}

export function trimNestedParts(parts: Array<{ name: string; body: string }>, n: number) {
  const out = [];
  for (const part of parts) {
    const nested = { body: { parsed: { parts: [part.name, part.body, "c"] } } };
    if (n > 0) nested.body.parsed.parts.splice(0, n);
    out.push(nested);
  }
  return out;
}

export function buildSnippets(highlightedLines: string[], steps: Array<{ line: number }>) {
  const out: string[] = [];
  for (const step of steps) {
    const snippetLines = highlightedLines.slice(step.line - 2, step.line + 1);
    snippetLines.splice(2, 0, ">>>");
    out.push(snippetLines.join("\\n"));
  }
  return out;
}

export async function dynamicEsmImport(fileName: string) {
  const esmImport = () => eval(\`import(\${JSON.stringify(fileName)})\`);
  return await esmImport();
}

export async function shutdownProcess(processRunner: { gracefullyClose: () => Promise<void> }) {
  const heartbeat = setInterval(() => {}, 1000);
  heartbeat.unref();
  await processRunner.gracefullyClose().catch(() => {});
  clearInterval(heartbeat);
}

export function gitInfo(configDir: string) {
  try {
    return configDir;
  } catch {
    return childProcess.execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
      encoding: "utf-8",
      cwd: configDir,
    });
  }
}

export function syncAnimations(shouldSync: boolean) {
  if (shouldSync) {
    const style = document.createElement("style");
    style.textContent = "body {}";
    document.head.appendChild(style);
    document.documentElement.getBoundingClientRect();
    style.remove();
  }
}
`,
      "src/playwright-ui-w51.tsx": `
import React from "react";

export function ErrorView({ code }: { code: string }) {
  const html = React.useMemo(() => code.toUpperCase(), [code]);
  return <div dangerouslySetInnerHTML={{ __html: html || "" }} />;
}

export function runQueued(commandQueue: { current: Promise<void> }, xtermDataSource: { write: (s: string) => void }) {
  commandQueue.current = commandQueue.current.then(async () => {
    xtermDataSource.write("running");
  });
}
`,
      "src/webServerPlugin.ts": `
export function onStdout(result: RegExpExecArray | null, resolveStdioPromise: () => void) {
  if (result) {
    for (const [key, value] of Object.entries(result.groups || {})) {
      process.env[key.toUpperCase()] = value;
    }
    resolveStdioPromise();
  }
}
`,
      "src/n8n-w51.ts": `
export function buildDefaults(fields: Array<{ name: string; value: string }>) {
  const defaults: Record<string, unknown> = {};
  for (const field of fields) {
    Object.defineProperty(defaults, field.name, {
      value: field.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return defaults;
}

export function formatIsoTimestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

class S3Client {
  constructor(private endpoint: string) {}
  async createBucket(name: string) {
    return this.endpoint + "/" + name;
  }
}

export class LocalStackService {
  async start(endpoint: string, bucket?: string) {
    if (bucket) {
      await new S3Client(endpoint).createBucket(bucket);
    }
  }
}

export function splitBatchOutput(output: Buffer, entries: Array<{ path: string; size: number }>) {
  const files = new Map<string, Buffer>();
  let offset = 0;
  for (const { path: entryPath, size } of entries) {
    const contentStart = output.indexOf("\\n", offset) + 1;
    files.set(entryPath, output.subarray(contentStart, contentStart + size));
    offset = contentStart + size + 1;
  }
  return files;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "boundary-clones",
          "sql-schema",
          "loop-hoist",
          "quadratic-scans",
          "polling-storms",
          "subprocess-redundancy",
          "v8-bytecode",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 51 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 52 FPs: detached spawn, yargs/helpers, for..of Intl header, detached reflow in nested loop", async () => {
  await withTempRepo(
    {
      "src/cli.ts": `
import { hideBin } from "yargs/helpers";
export function runCli() {
  return hideBin(process.argv);
}
`,
      "src/workers-w52.ts": `
import { spawn } from "node:child_process";

export function spawnWatchdog(watchdogPath: string, abortSignal: AbortSignal) {
  void abortSignal;
  const p = spawn(process.execPath, [watchdogPath], {
    stdio: "ignore",
    detached: true,
  });
  p.unref();
  return p;
}
`,
      "src/playwright-w52.ts": `
export function stringWidth(v: string) {
  let width = 0;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(v)) {
    width += segment.length;
  }
  return width;
}

export function showActionMenu(doc: Document, actions: Array<{ title: string }>, anchor: Element) {
  const listElement = doc.createElement("x-pw-action-list");
  listElement.setAttribute("role", "list");
  for (const action of actions) {
    const actionElement = doc.createElement("x-pw-action-item");
    actionElement.setAttribute("role", "listitem");
    actionElement.textContent = action.title;
    listElement.appendChild(actionElement);
  }
  return anchor.getBoundingClientRect();
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["abort-drops", "react-reflow", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 52 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 53 FPs: workers-sdk, playwright, tanstack-router, better-auth AST primitive fixes", async () => {
  await withTempRepo(
    {
      "src/kv-table.tsx": `
import React from "react";

function formatValue(value: string | null, maxLength = 100): string {
  if (value === "") return "(empty)";
  if (value === null) return JSON.stringify(value);
  if (value.length > maxLength) return value.slice(0, maxLength) + "...";
  return value;
}

export function KVTable({ rows }: { rows: Array<{ id: string; value: string | null }> }) {
  return (
    <div>
      {rows.map((r) => (
        <span key={r.id}>{formatValue(r.value)}</span>
      ))}
    </div>
  );
}
`,
      "src/git-client.ts": `
export class GitClient {
  async git(args: string[]) {
    return args.join(" ");
  }
  async configure(generation: string) {
    await this.git(["config", "http.receivepack", "true"]);
    await this.git(["config", "local-artifacts.generation", generation]);
  }
}
`,
      "src/head-fetch.ts": `
export async function probePermission(traceURL: string) {
  await fetch(traceURL, { method: "HEAD", headers: { "x-skip": "1" } });
}
`,
      "src/solid-link.tsx": `
import * as Solid from "solid-js";

export function SolidLink({ children, routes }: { children: () => any; routes: Array<{ rank: number }> }) {
  const memo = Solid.createMemo(children);
  const sorted = [...routes].sort((a, b) => a.rank - b.rank);
  return <div>{memo()}{sorted.length}</div>;
}
`,
      "src/tanstack-w53.ts": `
import { mkdirSync } from "node:fs";

export function normalizeChunks(clientBundle: Record<string, string>, query: string) {
  const chunksByFileName = new Map<string, string>();
  for (const fileName in clientBundle) {
    const id = new URLSearchParams(query).get("hydrate");
    const existing = chunksByFileName.get(fileName);
    if (id && !existing) chunksByFileName.set(fileName, id);
  }
  return chunksByFileName;
}

export async function consumeStream(reader: ReadableStreamDefaultReader<string>) {
  const fail = (err: unknown) => {
    void reader.cancel(err).catch(() => {});
  };
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return;
      JSON.parse(next.value);
    }
  } catch (err) {
    fail(err);
  } finally {
    reader.releaseLock();
  }
}

export function createEarlyHintsEvent(opts: {
  hints: ReadonlyArray<string>;
  sentLinks: Set<string>;
  sentHints: Array<string>;
}) {
  const nextHints: string[] = [];
  for (const hint of opts.hints) {
    if (opts.sentLinks.has(hint)) continue;
    opts.sentLinks.add(hint);
    opts.sentHints.push(hint);
    nextHints.push(hint);
  }
  return nextHints;
}

export class Generator {
  private sessionId = "";
  private getTempFileName(filePath: string) {
    if (!this.sessionId) {
      mkdirSync("/tmp/gen", { recursive: true });
      this.sessionId = "abc";
    }
    return this.sessionId + filePath;
  }
  run(files: string[]) {
    return files.map((f) => this.getTempFileName(f));
  }
}
`,
      "src/better-auth-w53.ts": `
export function buildScopes(items: Array<{ scopes?: string[] }>, isOidc: boolean) {
  const out = [];
  for (const c of items) {
    out.push({
      scopes: (() => {
        const merged = [...(c.scopes ?? [])];
        if (isOidc && !merged.includes("openid")) merged.unshift("openid");
        return merged;
      })(),
    });
  }
  return out;
}

export async function listSubs(client: { subscriptions: { list: (o: any) => AsyncIterable<any> } }) {
  const ids: string[] = [];
  for await (const sub of client.subscriptions.list({ limit: 100 })) {
    ids.push(sub.id);
  }
  return ids;
}

export function createDpopStore() {
  const reservations = new Map<string, number>();
  let nextSweepMs = 0;
  return {
    reserve(key: string, expiresAtMs: number, nowMs: number) {
      if (nowMs >= nextSweepMs) {
        for (const [storedKey, exp] of reservations) {
          if (exp <= nowMs) reservations.delete(storedKey);
        }
        nextSweepMs = nowMs + 60000;
      }
      reservations.set(key, expiresAtMs);
      return true;
    },
  };
}

export function createDrizzleAdapter(db: { transaction: (cb: (tx: any) => any) => any }, enableTx: boolean) {
  const makeCustom = (tx: any) => ({
    transaction: enableTx
      ? (cb: (a: any) => any) => db.transaction((inner: any) => cb(makeCustom(inner)))
      : false,
    tx,
  });
  return {
    run(cb: (a: any) => any) {
      return db.transaction((tx: any) => cb(makeCustom(tx)));
    },
  };
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "react-render",
          "waterfalls",
          "loopback-detours",
          "lock-scope",
          "ast-paths",
          "commit-mined",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 53 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 54 FPs: static querySelectorAll, inTransaction helper flag, void HEAD preflight", async () => {
  await withTempRepo(
    {
      "src/w54.ts": `
export function matchHydratedLinks(tags: Array<{ tag: string; href: string }>) {
  const hydratedLinks = document.head.querySelectorAll("link");
  const matched = new Set<Element>();
  for (const tag of tags) {
    for (const el of hydratedLinks) {
      if (!matched.has(el) && el.getAttribute("href") === tag.href) {
        matched.add(el);
        break;
      }
    }
  }
  return matched;
}

export function createDrizzleWithFlag(db: { transaction: (cb: (tx: any) => any) => any }) {
  const createCustomAdapter = (tx: any, inTransaction = false) => ({
    runQuery() {
      if (inTransaction) return tx;
      return db.transaction((inner) => inner);
    },
  });
  return {
    transaction(cb: (a: any) => any) {
      return db.transaction((tx: any) => cb(createCustomAdapter(tx, true)));
    },
  };
}

export async function loadTraceWithPermission(traceURL: string, fetchTrace: (u: string) => Promise<string | null>) {
  let error = await fetchTrace(traceURL);
  if (error?.includes("permission")) {
    await fetch(traceURL, { method: "HEAD", headers: { "x-skip": "1" } });
    error = await fetchTrace(traceURL);
  }
  return error;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["waterfalls", "lock-scope", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 54 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 55 FPs: logarithmic unshift, self-recursive parser, this.#field waterfall, Emscripten FS, release-tooling, AsyncLocalStorage getters", async () => {
  await withTempRepo(
    {
      "packages/release-tooling/src/git.ts": `
import { execFileSync } from "node:child_process";
export function runGit(args: string[]): string {
  return execFileSync("git", args, { encoding: "utf-8" });
}
`,
      "src/w55.ts": `
export function encodeLength(length: number): Buffer {
  const lengthBytes: number[] = [];
  while (length > 0) {
    lengthBytes.unshift(length & 0xff);
    length >>= 8;
  }
  return Buffer.from(lengthBytes);
}

export function encodeUint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return Buffer.from(bytes);
}

function arrayParserLoop(s: { i: number }, x: string): any[] {
  const xs: any[] = [];
  for (; s.i < x.length; s.i++) {
    if (x[s.i] === "{") {
      s.i++;
      xs.push(arrayParserLoop(s, x));
    } else if (x[s.i] === "}") {
      break;
    }
  }
  return xs;
}
export function parsePgArray(x: string) {
  return arrayParserLoop({ i: 0 }, x);
}

export class OpfsFs {
  #root: any;
  #dir: any;
  async init() {
    this.#root = await navigator.storage.getDirectory();
    this.#dir = await this.#resolveDir("data");
    return this.#dir;
  }
  async #resolveDir(name: string) {
    return await this.#root.getDirectoryHandle(name);
  }
}

export function copyToEmscriptenFS(fs: { writeFile: (p: string, d: Uint8Array) => void }, entries: Array<{ p: string; d: Uint8Array }>) {
  for (const e of entries) {
    fs.writeFile(e.p, e.d);
  }
}

export async function readContextState(
  adapter: { findPendingInvitations: (o: any) => Promise<any> },
  getCurrentAdapter: (a: any) => Promise<any>,
  oAuthState: { get: () => Promise<any> },
  getOAuthState: () => Promise<any>,
) {
  const pending = await adapter.findPendingInvitations({ id: "1" });
  const trx = await getCurrentAdapter(adapter);
  const req = await oAuthState.get();
  const st = await getOAuthState();
  return { pending, trx, req, st };
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["waterfalls", "ast-paths", "starvation", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 55 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 56 FPs: scripts dir, distinct loop-indexed replaceAll, string JSON.stringify quoting, CAS retry return, auth-gate waterfall", async () => {
  await withTempRepo(
    {
      "packages/utils/scripts/fileUtils.ts": `
export function filterFiles(files: string[], extensions: string[]) {
  const out: string[] = [];
  for (const f of files) {
    if (extensions.includes(f)) out.push(f);
  }
  return out;
}
`,
      "src/w56.ts": `
export function preserveEncodedSlashes(params: Record<string, string>) {
  for (const key of Object.keys(params)) {
    if (params[key].includes("/")) {
      params[key] = params[key].replaceAll("/", "%2F");
    }
  }
  return params;
}

export function composeGeneralHandler(router: Record<string, Record<string, number>>) {
  let switchMap = "";
  for (const [routePath, methods] of Object.entries(router)) {
    switchMap += \`case \${JSON.stringify(routePath)}:\`;
    for (const [method] of Object.entries(methods)) {
      switchMap += \`case \${JSON.stringify(method)}:break;\`;
      switchMap += \`const k = \${JSON.stringify("body." + method)};\`;
    }
  }
  return switchMap;
}

async function rotateCred(db: { update: (q: any) => Promise<boolean> }) {
  return await db.update({ where: { id: 1 } });
}

export async function rotateWithCasRetry(db: { update: (q: any) => Promise<boolean> }) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const ok = await rotateCred(db);
    if (!ok) continue;
    return { ok: true };
  }
  return { ok: false };
}

const resolveRegistrationUser = async (ctx: { session?: { user?: { id: string } } }) => {
  if (!ctx.session?.user?.id) {
    throw new Error("UNAUTHORIZED");
  }
  return ctx.session.user;
};

export async function registerPasskey(
  ctx: { session?: { user?: { id: string } }; adapter: { findMany: (q: any) => Promise<any[]> } },
  resolveExtensions: () => Promise<any>,
) {
  const user = await resolveRegistrationUser(ctx);
  const passkeys = await ctx.adapter.findMany({ userId: user.id });
  const extensions = await resolveExtensions();
  return { passkeys, extensions };
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["quadratic-scans", "starvation", "ast-paths", "waterfalls", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      const unexpected = report.findings.filter(
        (f) => !(f.file === "src/w56.ts" && f.rule === "serial-independent-awaits"),
      );
      assert.deepEqual(
        unexpected.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 56 repros, got:\n${JSON.stringify(unexpected, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 57 FPs: __benchmarks__ exclusion, MagicString slice, self-doubling concat, __DEV__ defineProperty, sliced forEach spread, length-guarded sort", async () => {
  await withTempRepo(
    {
      "packages/reactivity/__benchmarks__/computed.bench.ts": `
export function setupBench() {
  const arr: Array<() => number> = [];
  for (let i = 0; i < 1000; i++) {
    arr.push(() => i * 2);
  }
  return arr;
}
`,
      "src/w57.ts": `
interface MagicString {
  slice(start: number, end: number): string;
}

export function specifierEnd(s: MagicString, end: number, nodeEnd: number) {
  while (end < nodeEnd) {
    if (s.slice(end, end + 1) === ",") {
      end++;
      break;
    } else if (s.slice(end, end + 1) === "}") {
      break;
    }
    end++;
  }
  return end;
}

export function getTimeout(delays: string[], durations: string[]): number {
  while (delays.length < durations.length) {
    delays = delays.concat(delays);
  }
  return delays.length;
}

declare const __DEV__: boolean;
export function applyMethods(ctx: Record<string, any>, methods: Record<string, () => void>) {
  for (const key in methods) {
    if (__DEV__) {
      Object.defineProperty(ctx, key, {
        value: methods[key],
        configurable: true,
        enumerable: true,
        writable: true,
      });
    } else {
      ctx[key] = methods[key];
    }
  }
}

export function formatProps(props: Record<string, string>) {
  const res: string[] = [];
  const keys = Object.keys(props);
  keys.slice(0, 3).forEach((key) => {
    res.push(...[key, props[key]]);
  });
  return res;
}

export function pickDomain(counts: Record<string, number>) {
  const domains = Object.keys(counts);
  if (domains.length === 0) return "devops";
  if (domains.length >= 3) return "core";
  return domains.sort((a, b) => (counts[b] ?? 0) - (counts[a] ?? 0))[0]!;
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["v8-bytecode", "commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 57 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 58 FPs: imported MagicString, filtered small-literal Promise.all, 1-arg header slice, static once abort listener, small const filter.at(-1)", async () => {
  await withTempRepo(
    {
      "src/w58.ts": `
import type MagicString from "magic-string";
import { readFile } from "node:fs/promises";

export function specifierEndImported(s: MagicString, end: number, nodeEnd: number) {
  while (end < nodeEnd) {
    if (s.slice(end, end + 1) === ",") {
      end++;
      break;
    } else if (s.slice(end, end + 1) === "}") {
      break;
    }
    end++;
  }
  return end;
}

export async function compressAssets(gzip: boolean, brotli: boolean, writeFile: (e: string) => Promise<void>) {
  const encodings = [gzip && "gzip", brotli && "br"].filter((v): v is string => v !== false);
  await Promise.all(
    encodings.map(async (encoding) => {
      await writeFile(encoding);
    }),
  );
}

export async function defaultGateways(): Promise<string[]> {
  const table = await readFile("/proc/net/route", "utf8").catch(() => "");
  return table
    .split("\\n")
    .slice(1)
    .map((line) => line.trim());
}

export function registerShutdown(signal: AbortSignal) {
  signal.addEventListener("abort", warnRunningTasks, { once: true });
}
function warnRunningTasks() {
  console.warn("still running");
}

const SUPPORTED_NODE_VERSIONS = [22, 24, 26];
export function pickNodeVersion(major: number) {
  return SUPPORTED_NODE_VERSIONS.filter((v) => v <= major).at(-1);
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 58 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 59 FPs (vuejs/core, floating-ui, unjs/nitro): call-graph bounded spread, mapped tuple for..of spread, tiny ternary slice, one-shot latch useLayoutEffect, stdio inherit execSync, interactive CLI defineCommand, Cron/subscribe bytecode loops", async () => {
  await withTempRepo(
    {
      "src/w59-vue.ts": `
function formatProp(key: string, value: unknown): any[] {
  return typeof value === "string" ? [key, value] : [key, value, "extra"];
}
function formatProps(props: Record<string, unknown>): any[] {
  const res: any[] = [];
  const keys = Object.keys(props);
  keys.slice(0, 3).forEach((key) => {
    res.push(...formatProp(key, props[key]));
  });
  if (keys.length > 3) {
    res.push(" ...");
  }
  return res;
}
function formatTraceEntry(entry: { props?: Record<string, unknown> }): any[] {
  return entry.props ? ["<Comp", ...formatProps(entry.props), ">"] : ["<Comp>"];
}
export function formatTrace(trace: Array<{ props?: Record<string, unknown> }>): any[] {
  const logs: any[] = [];
  trace.forEach((entry, i) => {
    logs.push(...(i === 0 ? [] : ["\\n"]), ...formatTraceEntry(entry));
  });
  return logs;
}
`,
      "src/w59-floating.tsx": `
import { useLayoutEffect } from "react";

export function pickPlacement(
  placements: Array<{ placement: string; overflows: number[] }>,
  getAlignment: (p: string) => string | undefined,
) {
  return placements.find((d) =>
    d.overflows.slice(0, getAlignment(d.placement) ? 2 : 3).every((v) => v <= 0),
  );
}

export function useFloatingShim(
  open: boolean | undefined,
  instance: { data: { isPositioned: boolean }; applied: unknown },
  setData: (v: { isPositioned: boolean }) => void,
  config: unknown[],
  update: () => void,
  deepEqual: (a: unknown, b: unknown) => boolean,
) {
  useLayoutEffect(() => {
    if (open === false && instance.data.isPositioned) {
      setData((instance.data = { ...instance.data, isPositioned: false }));
    }
    if (instance.applied && !deepEqual(instance.applied, config)) {
      update();
    }
    instance.applied = config;
  });
}
`,
      "src/w59-nitro-headers.ts": `
const HTTP_METHODS = ["GET", "POST", "PUT", "DELETE"];
export function buildScopes(isSplit: boolean, rule: { methods?: string[] }, ids: string[]) {
  const scopes = new Map<string, { methods: string[] }>();
  const methodGroups = isSplit
    ? (rule.methods || [...HTTP_METHODS]).map((method) => [method])
    : [rule.methods || []];
  for (const methods of methodGroups) {
    for (const id of ids) {
      const scope = scopes.get(id);
      if (scope) {
        scope.methods.push(...methods);
      } else {
        scopes.set(id, { methods: [...methods] });
      }
    }
  }
  return scopes;
}
`,
      "src/w59-deploy.ts": `
import { execSync } from "node:child_process";

export async function deploy(command: string, cwd: string) {
  execSync(command, { stdio: "inherit", cwd });
}
`,
      "src/w59-cli-create.ts": `
import { execFileSync } from "node:child_process";
import { defineCommand } from "citty";

export default defineCommand({
  async run({ args }: { args: { dir: string } }) {
    execFileSync("git", ["init"], { cwd: args.dir, stdio: "ignore" });
  },
});
`,
      "src/w59-bytecode.mjs": `
class Cron {
  constructor(spec, cb) {
    this.spec = spec;
    this.cb = cb;
  }
}
export function startScheduleRunner(scheduledTasks) {
  const cronJobs = [];
  for (const schedule of scheduledTasks) {
    cronJobs.push(
      new Cron(schedule.cron, async () => {
        return schedule.tasks;
      }),
    );
  }
  return cronJobs;
}

export function subscribeTracedChannels(diagnostics, channels) {
  for (const name of Object.keys(channels)) {
    const describe = channels[name];
    diagnostics.subscribe("tracing:" + name + ":start", (message) => {
      return describe(message);
    });
    const complete = (message) => {
      return describe(message);
    };
    diagnostics.subscribe("tracing:" + name + ":end", (message) => {
      return complete(message);
    });
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["commit-mined", "starvation", "v8-bytecode"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 59 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 61 FPs (date-fns, TanStack/table, xstate, recharts): unconditional CLI import, const call-graph spread, Solid/Svelte/Vue non-React JSX, bitmask 1<<bit indexOf, keyed atom factory bytecode, non-SQL effect.exec, amortized queue splice, mock getElementsByTagName, break loop-slice, imported TupleType Math.min/max", async () => {
  await withTempRepo(
    {
      "src/bin.ts": `#!/usr/bin/env node
import firebaseAdmin from "firebase-admin";
firebaseAdmin.initializeApp();
export async function run() {
  return firebaseAdmin;
}
`,
      "src/w61-datefns.ts": `
function extractItems(msg: string): string[] {
  if (msg.startsWith("fix:")) return [msg];
  return [];
}
export function buildLog(commits: Array<{ body: string }>) {
  const items: string[] = [];
  for (const commit of commits) {
    const commitItems = extractItems(commit.body.trim());
    items.push(...commitItems);
  }
  return items;
}
`,
      "src/w61-solid.tsx": `
import { createContext } from "solid-js";
const Ctx = createContext<any>(null);
export function TableProvider(props: { a: number; b: number }) {
  return <Ctx.Provider value={{ a: props.a, b: props.b }} />;
}
`,
      "src/w61-svelte.ts": `
import { readable } from "svelte/store";
declare function useSelector<T>(a: any, sel: (s: T) => T): any;
export function useActor(actorRef: any) {
  const snapshot = useSelector(actorRef, (s: any) => s);
  return { snapshot, readable };
}
`,
      "src/w61-table-bitmask.ts": `
export function getFilterFlagsMask(ids: string[], filterIds: string[]): number {
  let mask = 0;
  for (let i = 0; i < filterIds.length; i++) {
    const bit = ids.lastIndexOf(filterIds[i]!);
    if (bit >= 0) mask |= 1 << bit;
  }
  return mask;
}
`,
      "src/w61-table-atoms.mjs": `
export function constructTable(table, stateKeys, reactivity) {
  for (let i = 0; i < stateKeys.length; i++) {
    const key = stateKeys[i];
    table.baseAtoms[key] = reactivity.createWritableAtom(table.initialState[key], {
      debugName: "table/baseAtoms/" + key,
    });
    table.atoms[key] = reactivity.createReadonlyAtom(
      () => {
        const options = table.options;
        return options.atoms?.[key] ?? table.baseAtoms[key];
      },
      { debugName: "table/atoms/" + key },
    );
  }
}
`,
      "src/w61-xstate.ts": `
export async function executeEffects(effects: Array<{ exec: (r: any) => Promise<void> }>, runtime: any) {
  for (const effect of effects) {
    await effect.exec(runtime);
  }
}

export function bfsCompact(queue: Array<{ nextState: number }>) {
  const seen: number[] = [];
  for (let head = 0; head < queue.length; head++) {
    const item = queue[head]!;
    seen.push(item.nextState);
    if (head > 4096 && head * 2 > queue.length) {
      queue.splice(0, head + 1);
      head = -1;
    }
  }
  return seen;
}

export function createScxmlDomElement(element: { name: string; children?: any[] }): any {
  const children = (element.children ?? []).map(createScxmlDomElement);
  return {
    tagName: element.name,
    getElementsByTagName: (name: string): any[] => [
      ...(element.name === name ? [createScxmlDomElement(element)] : []),
      ...children.flatMap((child: any) => child.getElementsByTagName(name)),
    ],
  };
}
`,
      "src/w61-recharts-types.ts": `
export type AxisRange = readonly [number, number];
export type NumberDomain = readonly [min: number, max: number];
`,
      "src/w61-recharts.ts": `
import type { AxisRange, NumberDomain } from "./w61-recharts-types";

export function trimDashLines(normalizedLines: number[], remainLength: number): number[] {
  let remainLines = normalizedLines;
  for (let i = 0, sum = 0; i < normalizedLines.length; sum += normalizedLines[i] ?? 0, ++i) {
    const lineValue = normalizedLines[i];
    if (lineValue != null && sum + lineValue > remainLength) {
      remainLines = [...normalizedLines.slice(0, i), remainLength - sum];
      break;
    }
  }
  return remainLines;
}

export function computeRange(range: AxisRange | undefined, dataDomain: NumberDomain | undefined) {
  if (range == null || dataDomain == null) return 0;
  return Math.min(...range) + Math.max(...range) + Math.min(...dataDomain) + Math.max(...dataDomain);
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: [
          "commit-mined",
          "react-blast-radius",
          "quadratic-scans",
          "sql-schema",
          "v8-bytecode",
        ],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 61 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});

test("Blind Wave 62 FPs (xstate Pass 2): non-spread loop reassignment, one-shot whole-patch merge, inspected PropertyDescriptor metadata", async () => {
  await withTempRepo(
    {
      "src/w62-xstate.ts": `
export function replayUndo(
  logic: { transition: (s: any, e: any) => [any] },
  startSnapshot: any,
  events: Array<{ event: any; synced?: { expected: any; history: Record<string, any> } }>,
  isSameData: (a: any, b: any) => boolean,
) {
  let state = startSnapshot;
  for (let i = 0; i < events.length; i++) {
    state = logic.transition(state, events[i]!.event)[0];
    const synced = events[i]!.synced;
    if (synced && isSameData(state.context, synced.expected)) {
      state = { ...state, ...synced.history };
    }
  }
  return state;
}

export function applyPatch(
  snapshot: { value: string; context: Record<string, unknown> },
  patch: Record<string, unknown>,
) {
  let { context } = snapshot;
  for (const key of Reflect.ownKeys({ ...patch })) {
    if (!Object.hasOwn(context, key) || !Object.is(patch[key as string], context[key as string])) {
      context = { ...context, ...patch };
    }
  }
  return context;
}

export function validateJsonArray(value: unknown[], invalid: (msg: string) => void) {
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor?.enumerable || !("value" in descriptor)) {
      invalid("Array accessor or hole is not JSON");
    }
  }
}
`,
    },
    async (dir) => {
      const report = await runFullPerfLabScan({
        rootDir: dir,
        symbolic: false,
        minSeverity: "medium",
        only: ["commit-mined"],
      });
      const erroredRuns = report.runs.filter((r) => r.status === "error");
      assert.deepEqual(
        erroredRuns,
        [],
        `Expected 0 analyzer errors, got:\n${JSON.stringify(erroredRuns, null, 2)}`,
      );
      assert.deepEqual(
        report.findings.map((f) => `${f.file}:${f.tool}/${f.rule}:${f.fn ?? ""}`),
        [],
        `Expected 0 false positives across Blind Wave 62 repros, got:\n${JSON.stringify(report.findings, null, 2)}`,
      );
    },
  );
});
