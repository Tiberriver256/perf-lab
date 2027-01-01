import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadInstrumentedModule, loadUninstrumentedModule } from "./instrument.mjs";
import { concolicSearchAsync, makeGenericMutator } from "./concolic.mjs";
import { fitPowerLaw, measureParametricScalingAsync, recommendLargeN } from "./scaling.mjs";
import {
  captureRealV8Profile,
  extractProfileHotspots,
  projectV8Profile,
  validateCpuProfile,
} from "./v8-projector.mjs";
import {
  autoSynthesizeForFunction,
  invokeSynthesized,
  isBatch,
  isMultiArg,
} from "./shape-synthesizer.mjs";
import { bundleSlice, collectImportedTypeSources, detectRepoRoot } from "./slice-bundler.mjs";
import { createBrowserGlobals, patchReactSsrUseSyncExternalStore } from "./react-harness.mjs";

const DEFAULT_GLOBAL_NAME = "__PERF_LAB_SLICE__";

// ---------------------------------------------------------------------------
// 1. Revivable Props Serialization (Node <-> Chromium Page Boundary)
// ---------------------------------------------------------------------------

/**
 * Serialize arbitrary JS props (including functions, Map, Set, Date, RegExp)
 * into a structured JSON-safe payload that can be revived identically inside Chromium.
 */
export function serializePropsForBrowser(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === "boolean" || t === "string") return value;
  if (t === "number") {
    if (Number.isNaN(value)) return { __perfLabType: "NaN" };
    if (value === Infinity) return { __perfLabType: "Inf" };
    if (value === -Infinity) return { __perfLabType: "-Inf" };
    return value;
  }
  if (t === "bigint") return { __perfLabType: "BigInt", value: value.toString() };
  if (t === "function") return { __perfLabType: "fn" };
  if (t === "symbol") return undefined;

  if (seen.has(value)) return null;
  seen.add(value);

  if (value instanceof Date) {
    return { __perfLabType: "Date", iso: value.toISOString() };
  }
  if (value instanceof RegExp) {
    return { __perfLabType: "RegExp", source: value.source, flags: value.flags };
  }
  if (value instanceof Map) {
    return {
      __perfLabType: "Map",
      entries: [...value.entries()].map(([k, v]) => [
        serializePropsForBrowser(k, seen),
        serializePropsForBrowser(v, seen),
      ]),
    };
  }
  if (value instanceof Set) {
    return {
      __perfLabType: "Set",
      values: [...value.values()].map((v) => serializePropsForBrowser(v, seen)),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializePropsForBrowser(item, seen));
  }

  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = serializePropsForBrowser(value[key], seen);
  }
  return out;
}

function unwrapSingleProps(inp) {
  if (isMultiArg(inp)) {
    return inp.args?.[0] ?? {};
  }
  return inp && typeof inp === "object" ? inp : {};
}

function serializeInvocationForBrowser(inp) {
  if (isBatch(inp)) {
    return {
      __perfLabBatch: true,
      items: (inp.items ?? []).map((item) => serializePropsForBrowser(unwrapSingleProps(item))),
    };
  }
  return {
    __perfLabBatch: false,
    props: serializePropsForBrowser(unwrapSingleProps(inp)),
  };
}

// ---------------------------------------------------------------------------
// 2. Browser-Identical IIFE Slice Bundler
// ---------------------------------------------------------------------------

function isValidReactComponent(comp) {
  if (typeof comp === "function") return true;
  if (comp && typeof comp === "object" && "$$typeof" in comp) return true;
  return false;
}

function buildBrowserVirtualEntry({ targetImportSpec, wrapperCode, includeDomClient = true }) {
  const lines = [
    'import * as __SYM_REACT__ from "react";',
    'import { renderToStaticMarkup as __SYM_RENDER_TO_STATIC_MARKUP__, renderToString as __SYM_RENDER_TO_STRING__ } from "react-dom/server";',
  ];
  if (includeDomClient) {
    lines.push('import * as __SYM_REACT_DOM__ from "react-dom";');
    lines.push('import * as __SYM_REACT_DOM_CLIENT__ from "react-dom/client";');
  }
  lines.push(`import * as __SYM_TARGET__ from ${JSON.stringify(targetImportSpec)};`);
  if (wrapperCode) {
    lines.push(wrapperCode);
  }
  const exportsList = [
    "__SYM_REACT__",
    "__SYM_RENDER_TO_STATIC_MARKUP__",
    "__SYM_RENDER_TO_STRING__",
    "__SYM_TARGET__",
  ];
  if (includeDomClient) {
    exportsList.push("__SYM_REACT_DOM__", "__SYM_REACT_DOM_CLIENT__");
  }
  lines.push(`export { ${exportsList.join(", ")} };`);
  return `${lines.join("\n")}\n`;
}

/**
 * Produce a browser-executable IIFE bundle (`format: "iife"`, `globalName: "__PERF_LAB_SLICE__"`,
 * `platform: "browser"`, `sourcemap: "inline"`) that executes identically in:
 *   (a) Headless Symbolic Profiler (Node VM + `node:inspector`)
 *   (b) Real Headless Chromium (via Playwright `page.addScriptTag` + CDP `Profiler`)
 *
 * Workspace/user source files are selectively instrumented in `instBundle`, while all
 * `node_modules` stay uninstrumented at native V8 speed.
 */
export async function bundleBrowserSlice({
  file,
  exportName,
  repoRoot,
  globalName = DEFAULT_GLOBAL_NAME,
  nodePaths = [],
  define = {},
  stubs = {},
  external = [],
  wrapperCode = null,
  includeDomClient = true,
  instrumentWorkspace = true,
  useAstCache = true,
}) {
  if (!file) {
    throw new Error("bundleBrowserSlice requires `file`");
  }
  const absTarget = path.resolve(file);
  const resolvedRoot = repoRoot ? path.resolve(repoRoot) : detectRepoRoot(absTarget);
  const entryDir = path.dirname(absTarget);
  const virtualEntryPath = path.join(entryDir, "__sym_browser_entry__.tsx");
  const targetImportSpec = `./${path.basename(absTarget)}`;
  const virtualEntrySource = buildBrowserVirtualEntry({
    targetImportSpec,
    wrapperCode,
    includeDomClient,
  });

  const commonOpts = {
    entryFile: virtualEntryPath,
    exportName,
    sourceText: virtualEntrySource,
    repoRoot: resolvedRoot,
    platform: "browser",
    format: "iife",
    globalName,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', ...define },
    conditions: ["browser", "import", "module", "default"],
    nodePaths,
    stubs,
    external,
    stubAssets: true,
    instrumentEntry: false,
  };

  const rawBundle = await bundleSlice({
    ...commonOpts,
    instrumentWorkspace: false,
  });

  let instBundle = null;
  if (instrumentWorkspace) {
    let allowlist = null;
    const outKeys = Object.keys(rawBundle.metafile?.outputs ?? {});
    if (outKeys.length > 0) {
      const outInputs = rawBundle.metafile.outputs[outKeys[0]]?.inputs ?? {};
      const usedWs = new Set();
      for (const [relPath, info] of Object.entries(outInputs)) {
        const norm = relPath.replaceAll("\\", "/");
        if (
          info?.bytesInOutput > 0 &&
          !norm.includes(":") &&
          !/(?:^|\/)node_modules(?:\/|$)/.test(norm)
        ) {
          usedWs.add(norm);
        }
      }
      const relTarget = path.relative(rawBundle.repoRoot, absTarget).replaceAll("\\", "/");
      usedWs.add(relTarget);
      if (usedWs.size > 0) allowlist = usedWs;
    }

    instBundle = await bundleSlice({
      ...commonOpts,
      instrumentWorkspace: true,
      instrumentAllowlist: allowlist,
      useAstCache,
    });
  }

  const bundleUrl = `http://perf-lab.local/${path.basename(absTarget)}.iife.js`;

  return {
    rawBundle,
    instBundle,
    absTarget,
    repoRoot: rawBundle.repoRoot,
    globalName,
    bundleUrl,
  };
}

// ---------------------------------------------------------------------------
// 3. Real Headless Chromium CDP Profiler (Playwright Auto-Discovery)
// ---------------------------------------------------------------------------

let cachedPlaywrightPromise = null;

async function resolvePlaywright(explicitPath = null, extraSearchRoots = []) {
  if (explicitPath) {
    const mod = await import(
      path.isAbsolute(explicitPath) ? pathToFileURL(explicitPath).href : explicitPath
    );
    return mod.chromium ? mod : (mod.default ?? mod);
  }

  if (cachedPlaywrightPromise) {
    return cachedPlaywrightPromise;
  }

  cachedPlaywrightPromise = (async () => {
    // 1. Try standard ESM resolution first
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

    // 2. Search known workspace node_modules locations
    const searchRoots = [
      ...extraSearchRoots,
      process.cwd(),
      "/home/tiberriver256/repos/kinloom",
      "/home/tiberriver256/repos/bb",
    ].filter(Boolean);

    const relCandidates = [
      "node_modules/playwright/index.mjs",
      "node_modules/playwright/index.js",
      "node_modules/playwright-core/index.mjs",
      "node_modules/playwright-core/index.js",
    ];

    for (const root of searchRoots) {
      for (const rel of relCandidates) {
        const candidate = path.join(root, rel);
        if (fs.existsSync(candidate)) {
          try {
            const mod = await import(pathToFileURL(candidate).href);
            if (mod?.chromium || mod?.default?.chromium) {
              return mod.chromium ? mod : mod.default;
            }
          } catch {
            // continue
          }
        }
      }
    }

    return null;
  })();

  return cachedPlaywrightPromise;
}

function findSystemChromiumExecutable() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    process.env.CHROME_PATH,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

async function launchChromiumBrowser(pw) {
  try {
    return await pw.chromium.launch({ headless: true });
  } catch (err) {
    const executablePath = findSystemChromiumExecutable();
    if (executablePath) {
      return await pw.chromium.launch({ headless: true, executablePath });
    }
    throw err;
  }
}

/**
 * Create a reusable Playwright Chromium browser pool so multiple `profileBrowserRoute`
 * and `captureChromiumProfile` calls share one Chromium browser process (with isolated
 * `BrowserContext` + `Page` per target).
 *
 * Registers a `process.once("beforeExit")` safety cleanup and supports idempotent `close()`
 * so Node processes never hang on exit.
 */
export function createBrowserPool({ playwrightPath = null, searchRoots = [] } = {}) {
  let browser = null;
  let launchPromise = null;
  let closed = false;
  let acquireCount = 0;
  let launchCount = 0;
  let launchMs = 0;

  async function close() {
    if (closed) return;
    closed = true;
    process.removeListener("beforeExit", onBeforeExit);
    const pending = launchPromise;
    launchPromise = null;
    if (pending) {
      try {
        const b = await pending;
        if (b) await b.close().catch(() => {});
      } catch {
        // ignore failed launch during close
      }
    }
    if (browser) {
      const b = browser;
      browser = null;
      await b.close().catch(() => {});
    }
  }

  function onBeforeExit() {
    void close();
  }
  process.once("beforeExit", onBeforeExit);

  async function acquire(extraRoots = []) {
    if (closed) {
      throw new Error("BrowserPool has already been closed");
    }
    acquireCount++;
    if (browser && browser.isConnected()) {
      return browser;
    }
    if (!launchPromise) {
      launchPromise = (async () => {
        const pw = await resolvePlaywright(playwrightPath, [...searchRoots, ...extraRoots]);
        if (!pw?.chromium) {
          return null;
        }
        const t0 = performance.now();
        const launched = await launchChromiumBrowser(pw);
        launchMs = +(performance.now() - t0).toFixed(2);
        launchCount++;
        if (closed) {
          await launched.close().catch(() => {});
          return null;
        }
        browser = launched;
        return launched;
      })().finally(() => {
        launchPromise = null;
      });
    }
    return await launchPromise;
  }

  return {
    acquire,
    close,
    isOpen: () => !closed && Boolean(browser?.isConnected()),
    stats: () => ({
      launched: launchCount > 0,
      launchCount,
      launchMs,
      acquireCount,
      closed,
    }),
  };
}

/**
 * Execute an IIFE browser bundle inside a real Headless Chromium page via Playwright
 * and capture Chromium's real V8 `.cpuprofile` using CDP `Profiler.start` / `Profiler.stop`.
 *
 * Supports:
 *   - `browserRenderMode: "dom"` — mounts into a real DOM `#root` via `ReactDOM.createRoot`
 *     + `ReactDOM.flushSync` (full browser React Fiber reconciler + real DOM operations)
 *   - `browserRenderMode: "staticMarkup"` — runs `renderToStaticMarkup` inside Chromium's V8
 *     (isomorphic 1:1 comparison with Node V8)
 *
 * If `scalingPayloads` (`Array<{ n, props }>`) is provided, also measures per-call Chromium
 * latency across each `n` in the same browser page to compute `alphaBrowser`!
 */
export async function captureChromiumProfile({
  bundledCode,
  bundleUrl = "http://perf-lab.local/slice.iife.js",
  globalName = DEFAULT_GLOBAL_NAME,
  exportName,
  props = {},
  browserRenderMode = "dom",
  minDurationMs = 100,
  minIters = 3,
  samplingIntervalUs = 50,
  sourceMapMapper = null,
  scalingPayloads = null,
  playwrightPath = null,
  searchRoots = [],
  browser: externalBrowser = null,
  browserPool = null,
}) {
  let browser = externalBrowser;
  let ownsBrowser = false;
  let context = null;

  try {
    if (!browser && browserPool) {
      browser = await browserPool.acquire(searchRoots);
      if (!browser) {
        return {
          available: false,
          reason: "Playwright/Chromium not found in node_modules",
        };
      }
    } else if (!browser) {
      const pw = await resolvePlaywright(playwrightPath, searchRoots);
      if (!pw?.chromium) {
        return {
          available: false,
          reason: "Playwright/Chromium not found in node_modules",
        };
      }
      browser = await launchChromiumBrowser(pw);
      ownsBrowser = true;
    }

    context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.setContent('<!doctype html><html><body><div id="root"></div></body></html>');

    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(String(err?.message ?? err)));

    await page.addScriptTag({
      content: `${bundledCode}\n//# sourceURL=${bundleUrl}`,
    });

    const serializedProps = serializeInvocationForBrowser(props);

    // Helper script installed once on window to revive serialized props & render cleanly
    await page.evaluate(
      ({ gName, expName }) => {
        function revive(val) {
          if (val === null || val === undefined || typeof val !== "object") return val;
          if (Array.isArray(val)) return val.map(revive);
          if ("__perfLabType" in val) {
            switch (val.__perfLabType) {
              case "fn":
                return () => {};
              case "NaN":
                return Number.NaN;
              case "Inf":
                return Number.POSITIVE_INFINITY;
              case "-Inf":
                return Number.NEGATIVE_INFINITY;
              case "BigInt":
                return BigInt(val.value);
              case "Date":
                return new Date(val.iso);
              case "RegExp":
                return new RegExp(val.source, val.flags);
              case "Map":
                return new Map(val.entries.map(([k, v]) => [revive(k), revive(v)]));
              case "Set":
                return new Set(val.values.map(revive));
              default:
                return val;
            }
          }
          const out = {};
          for (const k of Object.keys(val)) {
            out[k] = revive(val[k]);
          }
          return out;
        }

        const slice = window[gName];
        if (!slice) {
          throw new Error(`Global "${gName}" not found after injecting browser bundle`);
        }
        const ReactMod = slice.__SYM_REACT__;
        const Comp = slice.__SYM_TARGET__?.[expName];
        const Wrapper = slice.Wrapper ?? null;
        if (!Comp) {
          throw new Error(`Export "${expName}" not found in browser bundle`);
        }

        function makeEl(revivedProps) {
          let el = ReactMod.createElement(Comp, revivedProps);
          if (Wrapper) {
            el = ReactMod.createElement(Wrapper, null, el);
          }
          return el;
        }

        window.__PERF_LAB_RUNNER__ = {
          revive,
          runBatch(payload, mode, durationMs, minIterations, useWindowMedian = false) {
            const isBatchPayload = Boolean(payload?.__perfLabBatch);
            const items = isBatchPayload
              ? payload.items.map((item) => revive(item))
              : [revive(payload?.props ?? payload)];

            function measureLoop(stepFn) {
              if (!useWindowMedian) {
                const t0 = performance.now();
                let iters = 0;
                while (performance.now() - t0 < durationMs || iters < minIterations) {
                  stepFn();
                  iters++;
                }
                const totalMs = performance.now() - t0;
                return { iters, totalMs, perCallMs: totalMs / Math.max(1, iters) };
              }
              const windows = 5;
              const perWindowMs = Math.max(12, durationMs / windows);
              const minPerWindow = Math.max(1, Math.ceil(minIterations / windows));
              const rates = [];
              let totalIters = 0;
              let totalMs = 0;
              for (let w = 0; w < windows; w++) {
                const wt0 = performance.now();
                let wIters = 0;
                while (performance.now() - wt0 < perWindowMs || wIters < minPerWindow) {
                  stepFn();
                  wIters++;
                }
                const wMs = performance.now() - wt0;
                totalIters += wIters;
                totalMs += wMs;
                rates.push(wMs / Math.max(1, wIters));
              }
              rates.sort((a, b) => a - b);
              const medianPerCallMs = rates[Math.floor(rates.length / 2)];
              return { iters: totalIters, totalMs, perCallMs: medianPerCallMs };
            }

            if (mode === "staticMarkup") {
              const ReactMod = slice.__SYM_REACT__;
              const wrapDisp = (d) => {
                if (
                  d &&
                  typeof d === "object" &&
                  typeof d.useSyncExternalStore === "function" &&
                  !d.useSyncExternalStore.__symSsrFallback
                ) {
                  const orig = d.useSyncExternalStore;
                  const fn = function useSyncExternalStore(sub, snap, serverSnap) {
                    return orig.call(this, sub, snap, serverSnap ?? snap);
                  };
                  fn.__symSsrFallback = true;
                  try {
                    d.useSyncExternalStore = fn;
                  } catch {}
                }
                return d;
              };
              const r19 = ReactMod?.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
              if (r19 && typeof r19 === "object" && !r19.__symHookedH) {
                let cur = wrapDisp(r19.H);
                try {
                  Object.defineProperty(r19, "H", {
                    configurable: true,
                    enumerable: true,
                    get() {
                      return cur;
                    },
                    set(v) {
                      cur = wrapDisp(v);
                    },
                  });
                  r19.__symHookedH = true;
                } catch {}
              }
              const r18 =
                ReactMod?.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED
                  ?.ReactCurrentDispatcher;
              if (r18 && typeof r18 === "object" && !r18.__symHookedCurrent) {
                let cur = wrapDisp(r18.current);
                try {
                  Object.defineProperty(r18, "current", {
                    configurable: true,
                    enumerable: true,
                    get() {
                      return cur;
                    },
                    set(v) {
                      cur = wrapDisp(v);
                    },
                  });
                  r18.__symHookedCurrent = true;
                } catch {}
              }
              const renderFn = slice.__SYM_RENDER_TO_STATIC_MARKUP__;
              const invokeOnce = () => {
                let last = "";
                for (let i = 0; i < items.length; i++) {
                  last = String(renderFn(makeEl(items[i])) ?? "");
                }
                return last;
              };
              // Warmup
              const firstHtml = invokeOnce();
              const stats = measureLoop(invokeOnce);
              return {
                iters: stats.iters,
                totalMs: stats.totalMs,
                perCallMs: stats.perCallMs,
                outputBytes: firstHtml.length,
                domNodes: 0,
              };
            }

            // Real DOM mount mode: createRoot + flushSync
            const ReactDOM = slice.__SYM_REACT_DOM__;
            const ReactDOMClient = slice.__SYM_REACT_DOM_CLIENT__;
            const flushSync =
              typeof ReactDOM?.flushSync === "function" ? ReactDOM.flushSync : (fn) => fn();
            const container = document.getElementById("root") ?? document.body;
            container.innerHTML = "";
            const root = ReactDOMClient.createRoot(container);

            const mountOnce = () => {
              for (let i = 0; i < items.length; i++) {
                flushSync(() => {
                  root.render(null);
                });
                flushSync(() => {
                  root.render(makeEl(items[i]));
                });
              }
            };

            // Warmup mount
            flushSync(() => {
              root.render(makeEl(items[0]));
            });
            const outputBytes = container.innerHTML.length;
            const domNodes = container.querySelectorAll("*").length;

            // Measure unmount + mount cycles (fresh render per iteration)
            const stats = measureLoop(mountOnce);
            flushSync(() => {
              root.unmount();
            });
            return {
              iters: stats.iters,
              totalMs: stats.totalMs,
              perCallMs: stats.perCallMs,
              outputBytes,
              domNodes,
            };
          },
        };
      },
      { gName: globalName, expName: exportName },
    );

    // Warm up Chromium's V8 JIT (Ignition -> Sparkplug -> TurboFan) before measuring
    // scaling points or capturing CDP samples so the smallest N is not distorted by cold compilation.
    const warmupPayload =
      Array.isArray(scalingPayloads) && scalingPayloads.length > 0
        ? serializeInvocationForBrowser(scalingPayloads[0].props)
        : serializedProps;
    await page.evaluate(({ s, mode }) => window.__PERF_LAB_RUNNER__.runBatch(s, mode, 80, 4), {
      s: warmupPayload,
      mode: browserRenderMode,
    });

    // Optional multi-N scaling curve in Chromium (measured before main CDP capture)
    let browserScaling = null;
    if (Array.isArray(scalingPayloads) && scalingPayloads.length >= 2) {
      const points = [];
      for (const item of scalingPayloads) {
        const ser = serializeInvocationForBrowser(item.props);
        const res = await page.evaluate(
          ({ s, mode }) => window.__PERF_LAB_RUNNER__.runBatch(s, mode, 75, 5, true),
          { s: ser, mode: browserRenderMode },
        );
        points.push({ n: item.n, val: +res.perCallMs.toFixed(4) });
      }
      const fit = fitPowerLaw(points);
      browserScaling = {
        alpha: fit.alpha,
        r2: fit.r2,
        points,
      };
    }

    // Start real Chromium CDP CPU Profiler
    const cdp = await context.newCDPSession(page);
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: samplingIntervalUs });
    await cdp.send("Profiler.start");

    const timing = await page.evaluate(
      ({ s, mode, dur, mins }) => window.__PERF_LAB_RUNNER__.runBatch(s, mode, dur, mins),
      {
        s: serializedProps,
        mode: browserRenderMode,
        dur: minDurationMs,
        mins: minIters,
      },
    );

    const { profile: rawProfile } = await cdp.send("Profiler.stop");
    await cdp.send("Profiler.disable");

    const mappedProfile = sourceMapMapper
      ? sourceMapMapper.mapCpuProfile(rawProfile, bundleUrl)
      : rawProfile;

    const { hotspots, totalHits, totalTimeUs } = extractProfileHotspots(mappedProfile);

    return {
      available: true,
      engine: "chromium-cdp",
      browserRenderMode,
      perCallMs: +timing.perCallMs.toFixed(4),
      totalMs: +timing.totalMs.toFixed(2),
      iters: timing.iters,
      outputBytes: timing.outputBytes,
      domNodes: timing.domNodes,
      totalHits,
      totalTimeUs,
      hotspots,
      scaling: browserScaling,
      pageErrors,
      profile: mappedProfile,
      valid: validateCpuProfile(mappedProfile).valid,
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    if (ownsBrowser && browser) {
      await browser.close().catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Symbolic vs Browser Profile Fidelity Metrics (`compareProfiles`)
// ---------------------------------------------------------------------------

function computeRanks(values) {
  const indexed = values.map((v, i) => ({ v, i })).toSorted((a, b) => a.v - b.v);
  const ranks = new Array(values.length);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (j + 1 < indexed.length && indexed[j + 1].v === indexed[i].v) {
      j++;
    }
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) {
      ranks[indexed[k].i] = avgRank;
    }
    i = j + 1;
  }
  return ranks;
}

function pearsonCorrelation(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  if (denX <= 1e-12 || denY <= 1e-12) return null;
  return +(num / Math.sqrt(denX * denY)).toFixed(4);
}

function cosineSimilarityFromMaps(mapA, mapB, keys) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const k of keys) {
    const a = mapA.get(k) ?? 0;
    const b = mapB.get(k) ?? 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA <= 1e-12 || normB <= 1e-12) return 0;
  return +(dot / Math.sqrt(normA * normB)).toFixed(4);
}

function overlapAtK(listA, listB, k) {
  const topA = listA.slice(0, k);
  const topB = listB.slice(0, k);
  const denom = Math.min(k, topA.length, topB.length);
  if (denom === 0) return 0;
  const setB = new Set(topB);
  let hits = 0;
  for (const item of topA) {
    if (setB.has(item)) hits++;
  }
  return +(hits / denom).toFixed(4);
}

const COMPARE_IGNORED_FRAMES = new Set(["(idle)", "(root)", "(program)", "(garbage collector)"]);

function isIgnoredCompareNode(node) {
  if (!node?.callFrame) return true;
  const fn = node.callFrame.functionName || "(anonymous)";
  if (COMPARE_IGNORED_FRAMES.has(fn)) return true;
  const url = node.callFrame.url || "";
  if (
    url.startsWith("node:inspector") ||
    url.startsWith("node:internal/perf/") ||
    url.endsWith("/v8-projector.mjs") ||
    url.endsWith("\\v8-projector.mjs") ||
    url.endsWith("/shape-synthesizer.mjs") ||
    url.endsWith("\\shape-synthesizer.mjs") ||
    url.endsWith("/io-boundary.mjs") ||
    url.endsWith("\\io-boundary.mjs")
  ) {
    return true;
  }
  return false;
}

function normalizeFileKey(url) {
  if (!url || typeof url !== "string") return "(native)";
  const clean = url.split("?")[0].split("#")[0].replaceAll("\\", "/").replace(/^\.\//, "");
  if (!clean || clean.startsWith("node:")) return "(native)";
  return clean;
}

function extractFileShares(profile) {
  const nodesById = new Map((profile?.nodes ?? []).map((n) => [n.id, n]));
  const samples = profile?.samples ?? [];
  const timeDeltas = profile?.timeDeltas ?? [];
  const useTime = timeDeltas.length === samples.length && timeDeltas.length > 0;

  const byFile = new Map();
  let total = 0;

  for (let i = 0; i < samples.length; i++) {
    const node = nodesById.get(samples[i]);
    if (!node || isIgnoredCompareNode(node)) continue;
    const rawDt = timeDeltas[i] ?? 0;
    const dt = useTime ? (rawDt > 0 && rawDt <= 10_000_000 ? rawDt : 0) : 1;
    const fileKey = normalizeFileKey(node.callFrame?.url);
    byFile.set(fileKey, (byFile.get(fileKey) ?? 0) + dt);
    total += dt;
  }

  const shares = new Map();
  const ranked = [...byFile.entries()]
    .map(([file, timeUs]) => {
      const share = total > 0 ? timeUs / total : 0;
      shares.set(file, share);
      return { file, pct: +(share * 100).toFixed(1) };
    })
    .toSorted((a, b) => b.pct - a.pct);

  return { shares, ranked };
}

/**
 * Roll unshared child functions up to their nearest shared ancestor in the V8 call tree.
 * Models V8 TurboFan inlining (e.g. `computeRelatedCount` inlined into `RecordCard`)
 * without merging genuinely unrelated hotspots.
 */
function extractRolledUpShares(profile, sharedFnSet) {
  const nodes = profile?.nodes ?? [];
  const nodesById = new Map(nodes.map((n) => [n.id, n]));
  const parentById = new Map();
  for (const node of nodes) {
    if (Array.isArray(node.children)) {
      for (const childId of node.children) {
        parentById.set(childId, node.id);
      }
    }
  }

  const samples = profile?.samples ?? [];
  const timeDeltas = profile?.timeDeltas ?? [];
  const useTime = timeDeltas.length === samples.length && timeDeltas.length > 0;

  const byFn = new Map();
  let total = 0;

  for (let i = 0; i < samples.length; i++) {
    const node = nodesById.get(samples[i]);
    if (!node || isIgnoredCompareNode(node)) continue;
    const rawDt = timeDeltas[i] ?? 0;
    const dt = useTime ? (rawDt > 0 && rawDt <= 10_000_000 ? rawDt : 0) : 1;
    let targetFn = node.callFrame?.functionName || "(anonymous)";

    if (!sharedFnSet.has(targetFn)) {
      let cursor = parentById.get(node.id);
      let depth = 0;
      while (cursor !== undefined && depth < 16) {
        const anc = nodesById.get(cursor);
        if (!anc || isIgnoredCompareNode(anc)) break;
        const ancFn = anc.callFrame?.functionName || "(anonymous)";
        if (sharedFnSet.has(ancFn)) {
          targetFn = ancFn;
          break;
        }
        cursor = parentById.get(cursor);
        depth++;
      }
    }

    byFn.set(targetFn, (byFn.get(targetFn) ?? 0) + dt);
    total += dt;
  }

  const shares = new Map();
  const ranked = [...byFn.entries()]
    .map(([fn, timeUs]) => {
      const share = total > 0 ? timeUs / total : 0;
      shares.set(fn, share);
      return { fn, pct: +(share * 100).toFixed(1) };
    })
    .toSorted((a, b) => b.pct - a.pct);

  return { shares, ranked };
}

/**
 * Compare a projected Symbolic `.cpuprofile` against a real Browser (Chromium CDP) `.cpuprofile`.
 *
 * Computes:
 *   - Top-1 exact match & Top-1-in-Top-3 match
 *   - Top-3 and Top-5 hotspot overlap (`[0..1]`)
 *   - Cosine similarity of self-time share vectors (all active functions + named user functions)
 *   - Spearman rank correlation (`[-1..1]`) over shared functions
 *   - Latency prediction ratio (`predMs / browserMs`)
 *   - Scaling exponent error (`|alphaHat - alphaBrowser|`)
 */
export function compareProfiles(
  symbolicProfile,
  browserProfile,
  { predMs = null, browserMs = null, alphaHat = null, alphaBrowser = null } = {},
) {
  const symExtracted = extractProfileHotspots(symbolicProfile ?? {});
  const brExtracted = extractProfileHotspots(browserProfile ?? {});

  const symHotspots = symExtracted.hotspots;
  const brHotspots = brExtracted.hotspots;

  const symShares = new Map();
  const brShares = new Map();
  for (const h of symHotspots) {
    symShares.set(h.fn, h.pct / 100);
  }
  for (const h of brHotspots) {
    brShares.set(h.fn, h.pct / 100);
  }

  const allKeys = [...new Set([...symShares.keys(), ...brShares.keys()])];
  const sharedKeys = [...symShares.keys()].filter((k) => brShares.has(k));

  const symNames = symHotspots.map((h) => h.fn);
  const brNames = brHotspots.map((h) => h.fn);

  const symNamed = symNames.filter((n) => n !== "(anonymous)");
  const brNamed = brNames.filter((n) => n !== "(anonymous)");
  const namedKeys = [...new Set([...symNamed, ...brNamed])];
  const sharedNamedKeys = symNamed.filter((k) => brShares.has(k));

  const top1Sym = symNames[0] ?? null;
  const top1Browser = brNames[0] ?? null;
  const top1Match = Boolean(top1Sym && top1Browser && top1Sym === top1Browser);
  const top1InTop3 = Boolean(
    (top1Browser && symNames.slice(0, 3).includes(top1Browser)) ||
    (top1Sym && brNames.slice(0, 3).includes(top1Sym)),
  );

  const top3Overlap = overlapAtK(symNames, brNames, 3);
  const top5Overlap = overlapAtK(symNames, brNames, 5);
  const namedTop3Overlap = overlapAtK(symNamed, brNamed, 3);

  const cosineSimilarity = cosineSimilarityFromMaps(symShares, brShares, allKeys);
  const namedCosineSimilarity = cosineSimilarityFromMaps(symShares, brShares, namedKeys);
  const sharedCosineSimilarity = cosineSimilarityFromMaps(symShares, brShares, sharedKeys);

  let spearmanCorrelation = null;
  if (sharedKeys.length >= 2) {
    const symVec = sharedKeys.map((k) => symShares.get(k) ?? 0);
    const brVec = sharedKeys.map((k) => brShares.get(k) ?? 0);
    spearmanCorrelation = pearsonCorrelation(computeRanks(symVec), computeRanks(brVec));
  } else if (sharedKeys.length === 1) {
    spearmanCorrelation = 1;
  }

  let namedSpearmanCorrelation = null;
  if (sharedNamedKeys.length >= 2) {
    const symVec = sharedNamedKeys.map((k) => symShares.get(k) ?? 0);
    const brVec = sharedNamedKeys.map((k) => brShares.get(k) ?? 0);
    namedSpearmanCorrelation = pearsonCorrelation(computeRanks(symVec), computeRanks(brVec));
  } else if (sharedNamedKeys.length === 1) {
    namedSpearmanCorrelation = 1;
  }

  const latencyRatio =
    typeof predMs === "number" &&
    typeof browserMs === "number" &&
    Number.isFinite(predMs) &&
    Number.isFinite(browserMs) &&
    browserMs > 0
      ? +(predMs / browserMs).toFixed(3)
      : null;

  const alphaError =
    typeof alphaHat === "number" &&
    typeof alphaBrowser === "number" &&
    Number.isFinite(alphaHat) &&
    Number.isFinite(alphaBrowser)
      ? +Math.abs(alphaHat - alphaBrowser).toFixed(3)
      : null;

  const sharedFunctions = sharedKeys
    .map((fn) => ({
      fn,
      symbolicPct: +((symShares.get(fn) ?? 0) * 100).toFixed(1),
      browserPct: +((brShares.get(fn) ?? 0) * 100).toFixed(1),
    }))
    .toSorted((a, b) => b.symbolicPct + b.browserPct - (a.symbolicPct + a.browserPct));

  // File-level similarity (aggregates self-time by source-mapped file)
  const symFiles = extractFileShares(symbolicProfile);
  const brFiles = extractFileShares(browserProfile);
  const allFileKeys = [...new Set([...symFiles.shares.keys(), ...brFiles.shares.keys()])];
  const fileCosine = cosineSimilarityFromMaps(symFiles.shares, brFiles.shares, allFileKeys);
  const fileTop1Sym = symFiles.ranked[0]?.file ?? null;
  const fileTop1Browser = brFiles.ranked[0]?.file ?? null;
  const fileTop1Match = Boolean(fileTop1Sym && fileTop1Browser && fileTop1Sym === fileTop1Browser);

  // Inlined-callee parent-rollup similarity (rolls unshared leaves up to nearest shared caller)
  const sharedFnSet = new Set(sharedKeys);
  const symRolled = extractRolledUpShares(symbolicProfile, sharedFnSet);
  const brRolled = extractRolledUpShares(browserProfile, sharedFnSet);
  const allRolledKeys = [...new Set([...symRolled.shares.keys(), ...brRolled.shares.keys()])];
  const rolledUpCosine = cosineSimilarityFromMaps(symRolled.shares, brRolled.shares, allRolledKeys);
  const rolledUpTop1Sym = symRolled.ranked[0]?.fn ?? null;
  const rolledUpTop1Browser = brRolled.ranked[0]?.fn ?? null;
  const rolledUpTop1Match = Boolean(
    rolledUpTop1Sym && rolledUpTop1Browser && rolledUpTop1Sym === rolledUpTop1Browser,
  );
  const rolledUpTop3Overlap = overlapAtK(
    symRolled.ranked.map((r) => r.fn),
    brRolled.ranked.map((r) => r.fn),
    3,
  );

  return {
    top1Sym,
    top1Browser,
    top1Match,
    top1InTop3,
    top3Overlap,
    top5Overlap,
    namedTop3Overlap,
    cosineSimilarity,
    namedCosineSimilarity,
    sharedCosineSimilarity,
    fileCosine,
    fileTop1Sym,
    fileTop1Browser,
    fileTop1Match,
    rolledUpCosine,
    rolledUpTop1Sym,
    rolledUpTop1Browser,
    rolledUpTop1Match,
    rolledUpTop3Overlap,
    spearmanCorrelation,
    namedSpearmanCorrelation,
    sharedCount: sharedKeys.length,
    totalUnionCount: allKeys.length,
    latencyRatio,
    alphaError,
    symbolicTop5: symHotspots.slice(0, 5),
    browserTop5: brHotspots.slice(0, 5),
    sharedFunctions: sharedFunctions.slice(0, 15),
  };
}

// ---------------------------------------------------------------------------
// 5. End-to-End Browser-Identical Route/Page Profiler (`profileBrowserRoute`)
// ---------------------------------------------------------------------------

/**
 * Profile a React route/page or component using a **single browser-executable IIFE bundle**
 * executed in BOTH:
 *   (a) Headless Symbolic Profiler (Node VM + `node:inspector`) — zero-browser branch
 *       discovery + parametric scaling (`alphaHat`) + frame-level `.cpuprofile` projection
 *   (b) Real Headless Chromium via Playwright CDP (when `captureBrowser` is true/"auto" and
 *       Chromium is available) — executing the EXACT same IIFE bundle and comparing profiles
 *       via `compareProfiles(symbolicProfile, browserProfile)`.
 */
export async function profileBrowserRoute({
  file,
  exportName,
  repoRoot,
  globalName = DEFAULT_GLOBAL_NAME,
  nodePaths = [],
  define = {},
  stubs = {},
  external = [],
  extraGlobals = {},
  wrapper = null,
  wrapperCode = null,
  initialProps,
  scaleProps,
  schemaHint,
  smallNs = [16, 32, 64],
  largeN = 300,
  maxSteps = 40,
  calibrationDurationMs = 70,
  samplingIntervalUs = 50,
  instrumentWorkspace = true,
  useAstCache = true,
  renderMode = "staticMarkup",
  captureBrowser = "auto",
  browserRenderMode = "staticMarkup",
  browserDurationMs = 100,
  browserScalingNs = null,
  playwrightPath = null,
  browser = null,
  browserPool = null,
}) {
  if (!file) {
    throw new Error("profileBrowserRoute requires `file`");
  }
  if (!exportName) {
    throw new Error("profileBrowserRoute requires `exportName`");
  }

  const absTarget = path.resolve(file);
  const originalSource = fs.readFileSync(absTarget, "utf8");
  const resolvedFilename = path.basename(absTarget);

  const includeDomClient = browserRenderMode === "dom" || captureBrowser !== false;
  const { rawBundle, instBundle, bundleUrl } = await bundleBrowserSlice({
    file: absTarget,
    exportName,
    repoRoot,
    globalName,
    nodePaths,
    define,
    stubs,
    external,
    wrapperCode,
    includeDomClient,
    instrumentWorkspace,
    useAstCache,
  });

  // Load the EXACT browser IIFE bundle into Node VM (both instrumented & raw)
  const inst = loadInstrumentedModule(
    instBundle ? instBundle.bundledCode : rawBundle.bundledCode,
    bundleUrl,
    {
      extraGlobals: createBrowserGlobals(extraGlobals),
      preInstrumented: instBundle?.instrumented ?? null,
      globalName,
    },
  );
  const raw = loadUninstrumentedModule(rawBundle.bundledCode, bundleUrl, {
    extraGlobals: createBrowserGlobals(extraGlobals),
    precompiled: true,
    globalName,
  });

  const instComp = inst.exports?.__SYM_TARGET__?.[exportName];
  const rawComp = raw?.__SYM_TARGET__?.[exportName];

  if (!isValidReactComponent(instComp) || !isValidReactComponent(rawComp)) {
    throw new Error(`Export "${exportName}" in ${resolvedFilename} is not a valid React component`);
  }

  const instReact = inst.exports.__SYM_REACT__;
  const rawReact = raw.__SYM_REACT__;
  patchReactSsrUseSyncExternalStore(instReact);
  patchReactSsrUseSyncExternalStore(rawReact);
  const instRenderFn =
    renderMode === "string"
      ? inst.exports.__SYM_RENDER_TO_STRING__
      : inst.exports.__SYM_RENDER_TO_STATIC_MARKUP__;
  const rawRenderFn =
    renderMode === "string" ? raw.__SYM_RENDER_TO_STRING__ : raw.__SYM_RENDER_TO_STATIC_MARKUP__;

  const instBundledWrapper = inst.exports.Wrapper ?? null;
  const rawBundledWrapper = raw.Wrapper ?? null;

  function makeElement(ReactMod, Comp, BundledWrapper, props) {
    const safeProps = props && typeof props === "object" ? props : {};
    let el = ReactMod.createElement(Comp, safeProps);
    if (BundledWrapper && isValidReactComponent(BundledWrapper)) {
      el = ReactMod.createElement(BundledWrapper, null, el);
    }
    if (typeof wrapper === "function") {
      el = wrapper(ReactMod, el, safeProps);
    }
    return el;
  }

  const renderInst = (props) =>
    instRenderFn(makeElement(instReact, instComp, instBundledWrapper, props));
  const renderRaw = (props) =>
    rawRenderFn(makeElement(rawReact, rawComp, rawBundledWrapper, props));

  // Zero-hint prop synthesis if omitted
  let synthesis = null;
  if (initialProps === undefined || scaleProps === undefined) {
    const extraTypeSources = collectImportedTypeSources(absTarget, {
      repoRoot: rawBundle.repoRoot,
    });
    synthesis = autoSynthesizeForFunction({
      sourceText: originalSource,
      filename: resolvedFilename,
      exportName,
      rawFn: (props) => renderRaw(props),
      inst,
      instFn: renderInst,
      extraTypeSources,
    });
  }

  const resolvedInitialProps =
    initialProps !== undefined
      ? initialProps
      : synthesis?.initialInput !== undefined
        ? synthesis.initialInput
        : {};
  const resolvedScale = scaleProps ?? synthesis.scaleInput;
  const resolvedVariants = schemaHint?.variants ?? synthesis?.seedVariants ?? [];
  const resolvedSchemaHint = {
    ...schemaHint,
    variants: resolvedVariants,
    paramNames: schemaHint?.paramNames ?? synthesis?.paramNames ?? ["props"],
    bodyHints: schemaHint?.bodyHints ?? synthesis?.bodyHints ?? null,
  };

  const invokeRender = (fn, inp) => invokeSynthesized(fn, inp);

  // 1. Concolic search on instrumented browser IIFE bundle
  const search = await concolicSearchAsync(
    async (props) => {
      inst.resetTrace();
      const t0 = performance.now();
      let ok = true;
      let error = null;
      try {
        invokeRender(renderInst, props);
      } catch (e) {
        ok = false;
        error = String(e?.message ?? e);
      }
      return { trace: inst.trace, ok, error, durationMs: performance.now() - t0 };
    },
    {
      initialInput: resolvedInitialProps,
      seedVariants: resolvedVariants,
      mutateFromBranch: makeGenericMutator(inst.branchMeta, resolvedSchemaHint),
      branchMeta: inst.branchMeta,
      bodyRegexes: inst.bodyRegexes ?? [],
      schemaHint: resolvedSchemaHint,
      maxSteps,
    },
  );

  const bestProps = search.best ? search.best.input : resolvedInitialProps;

  let sampleHtml = "";
  try {
    sampleHtml = String(invokeRender(renderRaw, bestProps) ?? "");
  } catch {
    sampleHtml = "";
  }

  // 2. Parametric scaling at smallNs
  const scaling = await measureParametricScalingAsync({
    inst,
    instFn: renderInst,
    invoke: invokeRender,
    templateInput: bestProps,
    scaleSymbolicInput: resolvedScale,
    smallNs,
  });

  // 3. Single tiny real V8 CPU profile at calN on the EXACT uninstrumented browser IIFE
  const calN = smallNs[smallNs.length - 1];
  const calProps = resolvedScale(bestProps, calN);
  // Brief steady-state warmup so Node V8 and Chromium V8 sample at comparable JIT tiers
  for (let w = 0; w < 3; w++) {
    invokeRender(renderRaw, calProps);
  }
  const calProfile = await captureRealV8Profile(() => invokeRender(renderRaw, calProps), {
    minDurationMs: calibrationDurationMs,
    samplingIntervalUs,
  });

  // 4. Adaptive largeN crossover recommendation + frame-level projection
  const largeNRec = recommendLargeN({
    globalAlpha: scaling.globalAlpha,
    calN,
    defaultLargeN: typeof largeN === "number" ? largeN : 300,
    fnAlphas: scaling.fnAlphas,
    calHotspots: calProfile.hotspots,
  });
  const effectiveLargeN = largeN === "auto" ? largeNRec.recommendedLargeN : largeN;

  const projection = projectV8Profile({
    rawProfile: calProfile.profile,
    calN,
    largeN: effectiveLargeN,
    calPerCallMs: calProfile.perCallMs,
    fnAlphas: scaling.fnAlphas,
    globalAlpha: scaling.globalAlpha,
    sourceMapMapper: rawBundle.mapper ?? null,
    bundleUrl,
  });

  // 5. Optional real Headless Chromium CDP validation on the EXACT same IIFE bundle
  let chromium = null;
  let comparison = null;
  const shouldCaptureBrowser = captureBrowser === true || captureBrowser === "auto";

  if (shouldCaptureBrowser) {
    const largeProps = resolvedScale(bestProps, effectiveLargeN);
    const scalingPayloads = Array.isArray(browserScalingNs)
      ? browserScalingNs.map((n) => ({ n, props: resolvedScale(bestProps, n) }))
      : null;

    chromium = await captureChromiumProfile({
      bundledCode: rawBundle.bundledCode,
      bundleUrl,
      globalName,
      exportName,
      props: largeProps,
      browserRenderMode,
      minDurationMs: browserDurationMs,
      samplingIntervalUs,
      sourceMapMapper: rawBundle.mapper ?? null,
      scalingPayloads,
      playwrightPath,
      searchRoots: [rawBundle.repoRoot],
      browser,
      browserPool,
    });

    if (chromium.available) {
      comparison = compareProfiles(projection.cpuProfile, chromium.profile, {
        predMs: projection.predictedLargeMs,
        browserMs: chromium.perCallMs,
        alphaHat: scaling.globalAlpha,
        alphaBrowser: chromium.scaling?.alpha ?? null,
      });
    } else if (captureBrowser === true) {
      // Explicit fallback to uninstrumented Node V8 when Chromium is unavailable
      const fallbackProf = await captureRealV8Profile(() => invokeRender(renderRaw, largeProps), {
        minDurationMs: browserDurationMs,
        samplingIntervalUs,
      });
      const mappedFallback = rawBundle.mapper
        ? rawBundle.mapper.mapCpuProfile(fallbackProf.profile, bundleUrl)
        : fallbackProf.profile;
      chromium = {
        available: false,
        engine: "node-v8-fallback",
        reason: chromium.reason,
        perCallMs: fallbackProf.perCallMs,
        hotspots: extractProfileHotspots(mappedFallback).hotspots,
        profile: mappedFallback,
        valid: validateCpuProfile(mappedFallback).valid,
      };
      comparison = compareProfiles(projection.cpuProfile, mappedFallback, {
        predMs: projection.predictedLargeMs,
        browserMs: fallbackProf.perCallMs,
        alphaHat: scaling.globalAlpha,
      });
    }
  }

  const seedCost = search.discovered[0]?.cost ?? 0;
  const bestCost = search.best?.cost ?? 0;

  return {
    filename: resolvedFilename,
    exportName,
    bundleUrl,
    bundle: {
      bundled: true,
      platform: "browser",
      format: "iife",
      globalName,
      moduleCount: rawBundle.moduleCount,
      bundledLoc: rawBundle.bundledLoc,
      bundledBytes: rawBundle.bundledBytes,
      bundledKb: rawBundle.bundledKb,
      bundledMb: +(rawBundle.bundledBytes / (1024 * 1024)).toFixed(2),
      stubbedStylesCount: rawBundle.stubbedStylesCount,
      stubbedAssetsCount: rawBundle.stubbedAssetsCount,
      inputFiles: rawBundle.inputFiles,
      repoRoot: rawBundle.repoRoot,
      selectiveInstrumentation: Boolean(instBundle?.instrumented),
      ...(instBundle?.instrumented
        ? {
            instrumentedFileCount: instBundle.instrumented.instrumentedFileCount,
            skippedNodeModulesCount: instBundle.instrumented.skippedNodeModulesCount,
            instrumentationMs: instBundle.instrumented.instrumentationMs,
            astCacheHits: instBundle.instrumented.astCacheHits,
            astCacheMisses: instBundle.instrumented.astCacheMisses,
          }
        : {}),
    },
    react: {
      componentName: exportName,
      renderMode,
      browserRenderMode,
      sampleHtmlBytes: Buffer.byteLength(sampleHtml, "utf8"),
    },
    synthesis: synthesis
      ? {
          autoSynthesized: true,
          paramCount: synthesis.paramCount,
          paramNames: synthesis.paramNames,
          seedVariantsCount: synthesis.seedVariants.length,
        }
      : { autoSynthesized: false },
    concolic: {
      pathsExplored: search.discovered.length,
      solverSolved: search.solverSolved ?? 0,
      unsatPruned: search.unsatPruned ?? 0,
      seedCost,
      bestCost,
      slowPathGain: seedCost > 0 ? +(bestCost / seedCost).toFixed(1) : 0,
      bestProps,
      scaleProps: resolvedScale,
    },
    scaling: {
      smallNs,
      globalAlpha: scaling.globalAlpha,
      globalR2: scaling.globalFit.r2,
      recommendedLargeN: largeNRec,
      symPoints: scaling.symPoints,
      fnAlphas: Object.fromEntries(
        [...scaling.fnAlphas.entries()].map(([fn, info]) => [
          fn,
          {
            alpha: info.alpha,
            callAlpha: info.callAlpha,
            r2: info.r2,
            isOpaqueWrapper: info.isOpaqueWrapper,
          },
        ]),
      ),
    },
    calibration: {
      calN,
      calPerCallMs: calProfile.perCallMs,
      iters: calProfile.iters,
      totalHits: calProfile.totalHits,
      rawHotspots: calProfile.hotspots,
    },
    projection: {
      largeN: effectiveLargeN,
      predictedLargeMs: projection.predictedLargeMs,
      effectiveScale: projection.effectiveScale,
      hotspots: projection.hotspots,
      frameScales: projection.frameScales,
    },
    cpuProfile: projection.cpuProfile,
    chromium,
    comparison,
  };
}
