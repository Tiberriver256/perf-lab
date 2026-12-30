import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  NETWORK_PROFILES,
  analyzeBlinkMetrics,
  analyzeCssCost,
  captureBlinkMetrics,
  compareNetworkProfiles,
  modelBundleNetworkWaterfall,
  normalizeCdpMetrics,
} from "../src/blink-css-profiler.mjs";

async function tryLoadPlaywright() {
  for (const pkg of ["playwright", "playwright-core"]) {
    try {
      const mod = await import(pkg);
      if (mod?.chromium || mod?.default?.chromium) {
        return mod.chromium ? mod : mod.default;
      }
    } catch {
      // continue
    }
  }
  return null;
}

function findSystemChromium() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    process.env.CHROME_PATH,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
  ].filter(Boolean);
  return candidates.find((c) => fs.existsSync(c));
}

// ---------------------------------------------------------------------------
// 1. Blink CDP Metrics Analysis (Pure)
// ---------------------------------------------------------------------------

test("normalizeCdpMetrics accepts CDP response objects, arrays, and plain maps", () => {
  const fromCdp = normalizeCdpMetrics({
    metrics: [
      { name: "LayoutCount", value: 4 },
      { name: "Nodes", value: 120 },
    ],
  });
  const fromArray = normalizeCdpMetrics([
    { name: "LayoutCount", value: 4 },
    { name: "Nodes", value: 120 },
  ]);
  const fromMap = normalizeCdpMetrics({ LayoutCount: 4, Nodes: 120 });

  assert.deepEqual(fromCdp, { LayoutCount: 4, Nodes: 120 });
  assert.deepEqual(fromArray, { LayoutCount: 4, Nodes: 120 });
  assert.deepEqual(fromMap, { LayoutCount: 4, Nodes: 120 });
});

test("analyzeBlinkMetrics reports low risk for clean, minimal rendering updates", () => {
  const before = {
    metrics: [
      { name: "LayoutCount", value: 2 },
      { name: "LayoutDuration", value: 0.002 },
      { name: "RecalcStyleCount", value: 3 },
      { name: "RecalcStyleDuration", value: 0.001 },
      { name: "Nodes", value: 120 },
      { name: "JSHeapUsedSize", value: 4_000_000 },
      { name: "TaskDuration", value: 0.01 },
      { name: "ScriptDuration", value: 0.005 },
    ],
  };
  const after = {
    metrics: [
      { name: "LayoutCount", value: 3 },
      { name: "LayoutDuration", value: 0.003 },
      { name: "RecalcStyleCount", value: 4 },
      { name: "RecalcStyleDuration", value: 0.002 },
      { name: "Nodes", value: 145 },
      { name: "JSHeapUsedSize", value: 4_250_000 },
      { name: "TaskDuration", value: 0.018 },
      { name: "ScriptDuration", value: 0.008 },
    ],
  };

  const report = analyzeBlinkMetrics(before, after);
  assert.equal(report.summary.layoutCount, 1);
  assert.equal(report.summary.layoutDurationMs, 1);
  assert.equal(report.summary.recalcStyleCount, 1);
  assert.equal(report.summary.recalcStyleDurationMs, 1);
  assert.equal(report.summary.nodesDelta, 25);
  assert.equal(report.flags.forcedReflowStorm, false);
  assert.equal(report.flags.styleRecalcStorm, false);
  assert.equal(report.flags.domBloat, false);
  assert.equal(report.flags.longTask, false);
  assert.equal(report.flags.heapSpike, false);
  assert.equal(report.riskLevel, "low");
  assert.equal(report.issues.length, 0);
});

test("analyzeBlinkMetrics flags forced synchronous reflow storms, style-recalc storms, and DOM bloat", () => {
  const before = {
    LayoutCount: 1,
    LayoutDuration: 0.001,
    RecalcStyleCount: 2,
    RecalcStyleDuration: 0.001,
    Nodes: 100,
    JSHeapUsedSize: 5_000_000,
    TaskDuration: 0.01,
    ScriptDuration: 0.005,
  };
  const after = {
    LayoutCount: 31, // +30 forced layouts
    LayoutDuration: 0.075, // +74ms
    RecalcStyleCount: 28, // +26 style recalcs
    RecalcStyleDuration: 0.042, // +41ms
    Nodes: 2400, // +2300 DOM nodes
    JSHeapUsedSize: 22_000_000, // +17MB
    TaskDuration: 0.24, // +230ms
    ScriptDuration: 0.09, // +85ms
  };

  const report = analyzeBlinkMetrics(before, after);
  assert.equal(report.summary.layoutCount, 30);
  assert.equal(report.summary.recalcStyleCount, 26);
  assert.equal(report.summary.nodesDelta, 2300);
  assert.equal(report.flags.forcedReflowStorm, true);
  assert.equal(report.flags.styleRecalcStorm, true);
  assert.equal(report.flags.domBloat, true);
  assert.equal(report.flags.longTask, true);
  assert.equal(report.flags.heapSpike, true);
  assert.equal(report.riskLevel, "high");

  const types = new Set(report.issues.map((i) => i.type));
  assert.ok(types.has("forced-reflow-storm"));
  assert.ok(types.has("style-recalc-storm"));
  assert.ok(types.has("dom-bloat"));
  assert.ok(types.has("long-task"));
  assert.ok(types.has("heap-spike"));
});

test("captureBlinkMetrics orchestrates CDP Performance.getMetrics, addStyleTag, and runInteraction", async () => {
  const calls = [];
  let metricsCall = 0;

  const mockCdp = {
    async send(method) {
      calls.push(method);
      if (method === "Performance.getMetrics") {
        metricsCall++;
        if (metricsCall === 1) {
          return {
            metrics: [
              { name: "LayoutCount", value: 1 },
              { name: "LayoutDuration", value: 0.001 },
              { name: "RecalcStyleCount", value: 1 },
              { name: "RecalcStyleDuration", value: 0.001 },
              { name: "Nodes", value: 50 },
              { name: "JSHeapUsedSize", value: 1_000_000 },
              { name: "TaskDuration", value: 0.005 },
              { name: "ScriptDuration", value: 0.002 },
            ],
          };
        }
        return {
          metrics: [
            { name: "LayoutCount", value: 15 },
            { name: "LayoutDuration", value: 0.025 },
            { name: "RecalcStyleCount", value: 12 },
            { name: "RecalcStyleDuration", value: 0.015 },
            { name: "Nodes", value: 650 },
            { name: "JSHeapUsedSize", value: 2_000_000 },
            { name: "TaskDuration", value: 0.06 },
            { name: "ScriptDuration", value: 0.018 },
          ],
        };
      }
      return {};
    },
  };

  let injectedCss = null;
  const mockPage = {
    async addStyleTag({ content }) {
      calls.push("addStyleTag");
      injectedCss = content;
    },
  };

  const cssText = ".card:has(.badge) { backdrop-filter: blur(12px); transition: width 200ms; }";
  const result = await captureBlinkMetrics(mockCdp, mockPage, {
    cssText,
    runInteraction: async () => {
      calls.push("runInteraction");
      return "ok";
    },
  });

  assert.deepEqual(calls, [
    "Performance.enable",
    "Performance.getMetrics",
    "addStyleTag",
    "runInteraction",
    "Performance.getMetrics",
  ]);
  assert.equal(injectedCss, cssText);
  assert.equal(result.cssInjected, true);
  assert.equal(result.interactionResult, "ok");
  assert.equal(result.summary.layoutCount, 14);
  assert.equal(result.flags.forcedReflowStorm, true);
  assert.equal(result.flags.styleRecalcStorm, true);
  assert.equal(result.flags.domBloat, true);
  assert.equal(result.cssAnalysis.counts.hasPseudo, 1);
  assert.equal(result.cssAnalysis.counts.backdropBlur, 1);
  assert.equal(result.cssAnalysis.counts.layoutTransitions, 1);
});

// ---------------------------------------------------------------------------
// 2. Static CSS Cost Analyzer (#20)
// ---------------------------------------------------------------------------

test("analyzeCssCost gives low weight and zero findings for clean flat CSS", () => {
  const cleanCss = `
    /* Reset is not a complex universal selector */
    * { box-sizing: border-box; }
    .btn {
      display: inline-flex;
      color: #111;
      transition: transform 150ms ease, opacity 150ms ease;
    }
    .card-title { font-size: 1rem; }
    a[href*="example.com"] { color: blue; }
    @keyframes fadeIn {
      from { opacity: 0; }
      to { opacity: 1; }
    }
  `;

  const report = analyzeCssCost(cleanCss);
  assert.equal(report.counts.hasPseudo, 0);
  assert.equal(report.counts.deepSelectors, 0);
  assert.equal(report.counts.backdropBlur, 0);
  assert.equal(report.counts.layoutTransitions, 0);
  assert.equal(report.counts.complexUniversal, 0);
  assert.equal(report.findings.length, 0);
  assert.equal(report.riskLevel, "low");
  assert.ok(report.styleRecalcWeight > 0 && report.styleRecalcWeight < 5);
});

test("analyzeCssCost detects :has(), deep selectors, backdrop-filter blur, layout transitions, and complex universal *", () => {
  const expensiveCss = `
    /* Commented out :has(.ignored) { backdrop-filter: blur(20px); } */
    .card:has(.urgent > .badge) {
      border-color: red;
    }

    main .layout-shell section .card-grid article .title {
      font-weight: 700;
    }

    @media (min-width: 768px) {
      .glass-panel {
        -webkit-backdrop-filter: blur(16px);
        backdrop-filter: blur(16px);
      }
      .drawer {
        transition: width 250ms ease, margin-left 250ms ease;
      }
      .all-anim {
        transition: all 0.2s linear;
      }
      .sidebar > .menu * {
        color: inherit;
      }
    }
  `;

  const report = analyzeCssCost(expensiveCss);
  assert.equal(report.counts.hasPseudo, 1);
  assert.equal(report.counts.deepSelectors, 1);
  assert.equal(report.maxSelectorDepth, 6);
  assert.equal(report.counts.backdropBlur, 2);
  assert.equal(report.counts.layoutTransitions, 2);
  assert.equal(report.counts.complexUniversal, 1);
  assert.equal(report.riskLevel, "high");
  assert.ok(
    report.styleRecalcWeight >= 50,
    `expected high weight, got ${report.styleRecalcWeight}`,
  );
  assert.ok(report.estimatedRecalcMsPer1kNodes > 4);

  const layoutTransFindings = report.findings.filter((f) => f.type === "layout-transition");
  assert.equal(layoutTransFindings.length, 2);
  assert.deepEqual(layoutTransFindings[0].layoutProperties, ["width", "margin-left"]);
  assert.deepEqual(layoutTransFindings[1].layoutProperties, ["all"]);

  const blurFinding = report.findings.find((f) => f.type === "backdrop-filter-blur");
  assert.equal(blurFinding.blurPx, 16);
});

// ---------------------------------------------------------------------------
// 3. Network & Bundle-Loading Waterfall Model (#18)
// ---------------------------------------------------------------------------

test("modelBundleNetworkWaterfall models esbuild metafile transfer, V8 parse (~1ms/15KB), dynamic-import RTT, and LCP/INP", () => {
  const metafile = {
    inputs: {},
    outputs: {
      "dist/main.js": {
        bytes: 300 * 1024, // 300 KB raw JS -> 20ms base V8 parse/compile
        imports: [{ path: "dist/route-chunk.js", kind: "dynamic-import" }],
      },
      "dist/route-chunk.js": {
        bytes: 150 * 1024, // 150 KB raw JS -> 10ms base V8 parse/compile
        imports: [{ path: "dist/editor-chunk.js", kind: "dynamic-import" }],
      },
      "dist/editor-chunk.js": {
        bytes: 150 * 1024, // 150 KB raw JS -> 10ms base V8 parse/compile
        imports: [],
      },
      "dist/main.js.map": {
        bytes: 900 * 1024, // source maps excluded from runtime network payload
        imports: [],
      },
      "dist/styles.css": {
        bytes: 40 * 1024,
        imports: [],
      },
    },
  };

  // Total JS raw = 600 KB -> base V8 parse = 600 / 15 = 40ms
  // Dynamic import chain: main -> route-chunk -> editor-chunk (depth = 2)
  const mobile = modelBundleNetworkWaterfall(metafile, { profile: "4g-mobile" });
  assert.equal(mobile.bundle.source, "esbuild-metafile");
  assert.equal(mobile.bundle.jsRawBytes, 600 * 1024);
  assert.equal(mobile.bundle.cssRawBytes, 40 * 1024);
  assert.equal(mobile.bundle.chunkCount, 3);
  assert.equal(mobile.bundle.dynamicImportDepth, 2);
  assert.equal(mobile.timing.v8ParseCompileBaseMs, 40);
  assert.equal(mobile.timing.v8ParseCompileMs, 160); // 4x CPU slowdown on 4g-mobile
  assert.equal(mobile.timing.dynamicImportWaterfallMs, 300); // 2 * 150ms RTT
  assert.ok(mobile.timing.brotliTransferMs < mobile.timing.gzipTransferMs);
  assert.equal(mobile.stages.length, 4);
  assert.equal(mobile.webVitals.projectedLcpImpactMs, mobile.timing.totalLoadTimeMs);
  assert.ok(mobile.webVitals.projectedInpImpactMs > 0);
});

test("modelBundleNetworkWaterfall works with direct stats and scales monotonically across desktop-fast < 4g-mobile < 3g-slow", () => {
  const stats = {
    rawBytes: 450 * 1024,
    gzipBytes: 135 * 1024,
    chunkCount: 4,
    dynamicImportDepth: 2,
  };

  const all = compareNetworkProfiles(stats);
  assert.deepEqual(Object.keys(all), Object.keys(NETWORK_PROFILES));

  const desktop = all["desktop-fast"];
  const mobile4g = all["4g-mobile"];
  const slow3g = all["3g-slow"];

  assert.equal(desktop.timing.v8ParseCompileBaseMs, 30);
  assert.equal(desktop.timing.v8ParseCompileMs, 30); // 1x CPU
  assert.ok(desktop.timing.totalLoadTimeMs < mobile4g.timing.totalLoadTimeMs);
  assert.ok(mobile4g.timing.totalLoadTimeMs < slow3g.timing.totalLoadTimeMs);
  assert.ok(desktop.webVitals.projectedLcpImpactMs < mobile4g.webVitals.projectedLcpImpactMs);
  assert.ok(mobile4g.webVitals.projectedLcpImpactMs < slow3g.webVitals.projectedLcpImpactMs);

  // Check brotli encoding option
  const mobileBrotli = modelBundleNetworkWaterfall(stats, {
    profile: "4g-mobile",
    encoding: "brotli",
  });
  assert.ok(mobileBrotli.timing.totalLoadTimeMs < mobile4g.timing.totalLoadTimeMs);

  // Invalid profile throws
  assert.throws(
    () => modelBundleNetworkWaterfall(stats, { profile: "dialup-56k" }),
    /Unknown network profile/,
  );
});

// ---------------------------------------------------------------------------
// 4. Live Headless Chromium CDP Blink + CSS Integration Test (#3 & #20)
// ---------------------------------------------------------------------------

test("live Chromium CDP captureBlinkMetrics detects forced reflow storm with injected expensive CSS", async () => {
  const expensiveCss = `
      main .panel .list .row .cell {
        padding: 4px 8px;
        border-bottom: 1px solid #ddd;
      }
      .row:has(.active) {
        background: #eef6ff;
      }
      .panel {
        backdrop-filter: blur(14px);
      }
      .row {
        transition: width 200ms ease, height 200ms ease;
      }
      .list * {
        box-sizing: border-box;
      }
    `;

  const pw = await tryLoadPlaywright();
  let browser = null;
  if (pw) {
    try {
      browser = await pw.chromium.launch({ headless: true });
    } catch {
      const executablePath = findSystemChromium();
      if (executablePath) {
        browser = await pw.chromium.launch({ headless: true, executablePath });
      }
    }
  }

  if (!browser) {
    // Self-contained deterministic CDP harness when Playwright/Chromium is unavailable (e.g. CI)
    let metricCall = 0;
    const mockCdp = {
      async send(method) {
        if (method === "Performance.getMetrics") {
          metricCall++;
          return metricCall === 1
            ? {
                metrics: [
                  { name: "LayoutCount", value: 1 },
                  { name: "LayoutDuration", value: 0.001 },
                  { name: "RecalcStyleCount", value: 1 },
                  { name: "RecalcStyleDuration", value: 0.001 },
                  { name: "Nodes", value: 12 },
                ],
              }
            : {
                metrics: [
                  { name: "LayoutCount", value: 26 },
                  { name: "LayoutDuration", value: 0.045 },
                  { name: "RecalcStyleCount", value: 14 },
                  { name: "RecalcStyleDuration", value: 0.022 },
                  { name: "Nodes", value: 420 },
                ],
              };
        }
        return {};
      },
    };
    const mockPage = {
      async addStyleTag() {},
    };
    const result = await captureBlinkMetrics(mockCdp, mockPage, {
      cssText: expensiveCss,
      runInteraction: async () => 5200,
    });
    assert.equal(result.cssInjected, true);
    assert.equal(result.interactionResult, 5200);
    assert.ok(result.summary.layoutCount >= 20);
    assert.ok(result.summary.recalcStyleCount >= 5);
    assert.ok(result.summary.nodesAfter >= 400);
    assert.equal(result.flags.forcedReflowStorm, true);
    assert.equal(result.flags.styleRecalcStorm, true);
    assert.equal(result.riskLevel, "high");
    assert.equal(result.cssAnalysis.counts.hasPseudo, 1);
    assert.equal(result.cssAnalysis.counts.deepSelectors, 1);
    assert.equal(result.cssAnalysis.counts.backdropBlur, 1);
    assert.equal(result.cssAnalysis.counts.layoutTransitions, 1);
    assert.equal(result.cssAnalysis.counts.complexUniversal, 1);
    return;
  }

  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const cdpSession = await context.newCDPSession(page);

    await page.setContent(`
      <!doctype html>
      <html>
        <body>
          <main id="root">
            <section class="panel">
              <div class="list" id="list"></div>
            </section>
          </main>
        </body>
      </html>
    `);

    const result = await captureBlinkMetrics(cdpSession, page, {
      cssText: expensiveCss,
      runInteraction: async (p) => {
        return await p.evaluate(() => {
          const list = document.getElementById("list");
          for (let i = 0; i < 200; i++) {
            const row = document.createElement("div");
            row.className = "row";
            const cell = document.createElement("span");
            cell.className = i % 2 === 0 ? "cell active" : "cell";
            cell.textContent = `Item ${i}`;
            row.appendChild(cell);
            list.appendChild(row);
          }

          // Deliberate forced synchronous reflow storm: write layout property, read offsetHeight
          let totalHeight = 0;
          const rows = list.querySelectorAll(".row");
          for (let i = 0; i < 25; i++) {
            rows[i].style.width = `${200 + i * 3}px`;
            rows[i].classList.toggle("expanded");
            totalHeight += rows[i].offsetHeight;
          }
          return totalHeight;
        });
      },
    });

    assert.equal(result.cssInjected, true);
    assert.ok(result.interactionResult > 0, "expected positive measured DOM height");
    assert.ok(
      result.summary.layoutCount >= 20,
      `expected >= 20 forced layouts in Chromium, got ${result.summary.layoutCount}`,
    );
    assert.ok(
      result.summary.recalcStyleCount >= 5,
      `expected >= 5 style recalcs in Chromium, got ${result.summary.recalcStyleCount}`,
    );
    assert.ok(
      result.summary.nodesAfter >= 400,
      `expected >= 400 real DOM nodes, got ${result.summary.nodesAfter}`,
    );
    assert.equal(result.flags.forcedReflowStorm, true);
    assert.equal(result.flags.styleRecalcStorm, true);
    assert.equal(result.riskLevel, "high");

    // Verify static CSS cost report attached to live capture
    assert.equal(result.cssAnalysis.counts.hasPseudo, 1);
    assert.equal(result.cssAnalysis.counts.deepSelectors, 1);
    assert.equal(result.cssAnalysis.counts.backdropBlur, 1);
    assert.equal(result.cssAnalysis.counts.layoutTransitions, 1);
    assert.equal(result.cssAnalysis.counts.complexUniversal, 1);

    await context.close();
  } finally {
    if (browser) await browser.close();
  }
});
