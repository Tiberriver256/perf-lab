/**
 * Blink Layout/Style/Paint CDP profiler, static CSS cost analyzer, and
 * network/bundle-loading waterfall model.
 *
 * Closes Blind Spots:
 * - #3:  Real Blink Layout/Style/Paint CDP metrics (`Performance.getMetrics`)
 * - #18: Real network & bundle-loading waterfall model (transfer + V8 parse + RTT)
 * - #20: Real compiled CSS cost (static selector/property analysis + live `addStyleTag`)
 */

// ---------------------------------------------------------------------------
// Constants & Profiles
// ---------------------------------------------------------------------------

export const CORE_BLINK_METRICS = [
  "LayoutCount",
  "LayoutDuration",
  "RecalcStyleCount",
  "RecalcStyleDuration",
  "Nodes",
  "JSHeapUsedSize",
  "TaskDuration",
  "ScriptDuration",
];

export const DEFAULT_BLINK_THRESHOLDS = {
  forcedReflowCount: 5,
  forcedReflowHighCount: 20,
  forcedReflowDurationMs: 16,
  forcedReflowHighDurationMs: 50,
  styleRecalcCount: 5,
  styleRecalcHighCount: 20,
  styleRecalcDurationMs: 16,
  styleRecalcHighDurationMs: 50,
  domBloatTotalNodes: 1500,
  domBloatHighTotalNodes: 5000,
  domBloatDeltaNodes: 500,
  domBloatHighDeltaNodes: 2000,
  longTaskMs: 50,
  heapSpikeBytes: 10 * 1024 * 1024, // 10 MiB
};

export const NETWORK_PROFILES = {
  "desktop-fast": {
    name: "desktop-fast",
    bandwidthMbps: 50,
    rttMs: 20,
    cpuSlowdown: 1,
    parseKbPerMs: 15,
    connectionOverheadRtts: 2,
    maxConcurrentRequests: 6,
  },
  "4g-mobile": {
    name: "4g-mobile",
    bandwidthMbps: 9,
    rttMs: 150,
    cpuSlowdown: 4,
    parseKbPerMs: 15,
    connectionOverheadRtts: 2,
    maxConcurrentRequests: 6,
  },
  "3g-slow": {
    name: "3g-slow",
    bandwidthMbps: 1.6,
    rttMs: 400,
    cpuSlowdown: 4,
    parseKbPerMs: 15,
    connectionOverheadRtts: 3,
    maxConcurrentRequests: 6,
  },
};

const LAYOUT_TRANSITION_PROPERTIES = new Set([
  "all",
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "top",
  "left",
  "right",
  "bottom",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
]);

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// ---------------------------------------------------------------------------
// 1. Blink Layout/Style/Paint CDP Metrics (#3 & #20)
// ---------------------------------------------------------------------------

/**
 * Normalize CDP `Performance.getMetrics` output (either `{ metrics: [...] }`,
 * an array of `{ name, value }`, or a plain `{ MetricName: value }` map).
 */
export function normalizeCdpMetrics(input) {
  const map = {};
  if (!input) return map;

  const list = Array.isArray(input)
    ? input
    : Array.isArray(input.metrics)
      ? input.metrics
      : null;

  if (list) {
    for (const entry of list) {
      if (entry && typeof entry.name === "string" && typeof entry.value === "number") {
        map[entry.name] = entry.value;
      }
    }
    return map;
  }

  if (typeof input === "object") {
    for (const [key, value] of Object.entries(input)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        map[key] = value;
      }
    }
  }
  return map;
}

/**
 * Pure analyzer comparing before/after CDP `Performance.getMetrics` snapshots.
 * Flags forced synchronous reflow storms (`LayoutCount` spikes), style-recalc
 * storms, DOM bloat, long tasks, and JS heap spikes.
 */
export function analyzeBlinkMetrics(beforeMetrics, afterMetrics, options = {}) {
  const thresholds = { ...DEFAULT_BLINK_THRESHOLDS, ...(options.thresholds ?? options) };
  const beforeRaw = normalizeCdpMetrics(beforeMetrics);
  const afterRaw = normalizeCdpMetrics(afterMetrics);

  const before = {};
  const after = {};
  const delta = {};

  for (const name of CORE_BLINK_METRICS) {
    const b = beforeRaw[name] ?? 0;
    const a = afterRaw[name] ?? 0;
    before[name] = b;
    after[name] = a;
    delta[name] = a - b;
  }

  const layoutCount = Math.max(0, Math.round(delta.LayoutCount));
  const layoutDurationMs = round(Math.max(0, delta.LayoutDuration) * 1000);
  const recalcStyleCount = Math.max(0, Math.round(delta.RecalcStyleCount));
  const recalcStyleDurationMs = round(Math.max(0, delta.RecalcStyleDuration) * 1000);
  const renderingDurationMs = round(layoutDurationMs + recalcStyleDurationMs);
  const taskDurationMs = round(Math.max(0, delta.TaskDuration) * 1000);
  const scriptDurationMs = round(Math.max(0, delta.ScriptDuration) * 1000);

  const nodesBefore = Math.round(before.Nodes);
  const nodesAfter = Math.round(after.Nodes);
  const nodesDelta = Math.round(delta.Nodes);

  const jsHeapBeforeBytes = Math.round(before.JSHeapUsedSize);
  const jsHeapAfterBytes = Math.round(after.JSHeapUsedSize);
  const jsHeapDeltaBytes = Math.round(delta.JSHeapUsedSize);

  const avgLayoutMs = layoutCount > 0 ? round(layoutDurationMs / layoutCount) : 0;
  const avgRecalcStyleMs =
    recalcStyleCount > 0 ? round(recalcStyleDurationMs / recalcStyleCount) : 0;
  const renderingShareOfTask =
    taskDurationMs > 0 ? round(Math.min(1, renderingDurationMs / taskDurationMs), 4) : 0;

  const forcedReflowStorm =
    layoutCount >= thresholds.forcedReflowCount ||
    (layoutCount >= 3 && layoutDurationMs >= thresholds.forcedReflowDurationMs);

  const styleRecalcStorm =
    recalcStyleCount >= thresholds.styleRecalcCount ||
    recalcStyleDurationMs >= thresholds.styleRecalcDurationMs;

  const domBloat =
    nodesAfter >= thresholds.domBloatTotalNodes ||
    nodesDelta >= thresholds.domBloatDeltaNodes;

  const longTask = taskDurationMs >= thresholds.longTaskMs;
  const heapSpike = jsHeapDeltaBytes >= thresholds.heapSpikeBytes;

  const issues = [];

  if (forcedReflowStorm) {
    const severity =
      layoutCount >= thresholds.forcedReflowHighCount ||
      layoutDurationMs >= thresholds.forcedReflowHighDurationMs
        ? "high"
        : "medium";
    issues.push({
      type: "forced-reflow-storm",
      severity,
      metric: "LayoutCount",
      value: layoutCount,
      durationMs: layoutDurationMs,
      message: `Forced synchronous reflow storm detected: ${layoutCount} layouts (${layoutDurationMs}ms total, ${avgLayoutMs}ms avg)`,
    });
  }

  if (styleRecalcStorm) {
    const severity =
      recalcStyleCount >= thresholds.styleRecalcHighCount ||
      recalcStyleDurationMs >= thresholds.styleRecalcHighDurationMs
        ? "high"
        : "medium";
    issues.push({
      type: "style-recalc-storm",
      severity,
      metric: "RecalcStyleCount",
      value: recalcStyleCount,
      durationMs: recalcStyleDurationMs,
      message: `Style recalculation storm detected: ${recalcStyleCount} recalcs (${recalcStyleDurationMs}ms total, ${avgRecalcStyleMs}ms avg)`,
    });
  }

  if (domBloat) {
    const severity =
      nodesAfter >= thresholds.domBloatHighTotalNodes ||
      nodesDelta >= thresholds.domBloatHighDeltaNodes
        ? "high"
        : "medium";
    issues.push({
      type: "dom-bloat",
      severity,
      metric: "Nodes",
      value: nodesAfter,
      delta: nodesDelta,
      message: `DOM bloat detected: ${nodesAfter} total nodes (${nodesDelta >= 0 ? "+" : ""}${nodesDelta} delta)`,
    });
  }

  if (longTask) {
    issues.push({
      type: "long-task",
      severity: taskDurationMs >= 200 ? "high" : "medium",
      metric: "TaskDuration",
      value: taskDurationMs,
      message: `Long main-thread task detected: ${taskDurationMs}ms (script ${scriptDurationMs}ms, rendering ${renderingDurationMs}ms)`,
    });
  }

  if (heapSpike) {
    const mb = round(jsHeapDeltaBytes / (1024 * 1024), 2);
    issues.push({
      type: "heap-spike",
      severity: jsHeapDeltaBytes >= thresholds.heapSpikeBytes * 3 ? "high" : "medium",
      metric: "JSHeapUsedSize",
      value: jsHeapDeltaBytes,
      message: `JS heap spike detected: +${mb} MiB during interaction`,
    });
  }

  let riskLevel = "low";
  if (issues.some((i) => i.severity === "high") || issues.length >= 3) {
    riskLevel = "high";
  } else if (issues.length > 0) {
    riskLevel = "medium";
  }

  return {
    before,
    after,
    delta,
    summary: {
      layoutCount,
      layoutDurationMs,
      recalcStyleCount,
      recalcStyleDurationMs,
      renderingDurationMs,
      scriptDurationMs,
      taskDurationMs,
      nodesBefore,
      nodesAfter,
      nodesDelta,
      jsHeapBeforeBytes,
      jsHeapAfterBytes,
      jsHeapDeltaBytes,
      avgLayoutMs,
      avgRecalcStyleMs,
      renderingShareOfTask,
    },
    flags: {
      forcedReflowStorm,
      styleRecalcStorm,
      domBloat,
      longTask,
      heapSpike,
    },
    issues,
    riskLevel,
  };
}

/**
 * Capture real Blink layout/style/paint CDP metrics before & after render or
 * interaction, optionally injecting real CSS via `page.addStyleTag({ content })`.
 */
export async function captureBlinkMetrics(cdpSession, page, options = {}) {
  if (!cdpSession || typeof cdpSession.send !== "function") {
    throw new TypeError("captureBlinkMetrics requires a valid CDP session with .send()");
  }

  const {
    runInteraction = null,
    cssText = null,
    injectCssBeforeBaseline = false,
    settleFrame = true,
    thresholds = undefined,
  } = options;

  const flushFrame = async () => {
    if (!settleFrame || !page || typeof page.evaluate !== "function") return;
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          } else {
            resolve();
          }
        }),
    );
  };

  await cdpSession.send("Performance.enable");

  let cssInjected = false;
  if (cssText && injectCssBeforeBaseline) {
    if (!page || typeof page.addStyleTag !== "function") {
      throw new TypeError("page.addStyleTag is required when cssText is provided");
    }
    await page.addStyleTag({ content: cssText });
    cssInjected = true;
    await flushFrame();
  }

  const beforeRes = await cdpSession.send("Performance.getMetrics");
  const startNs = process.hrtime.bigint();

  if (cssText && !injectCssBeforeBaseline) {
    if (!page || typeof page.addStyleTag !== "function") {
      throw new TypeError("page.addStyleTag is required when cssText is provided");
    }
    await page.addStyleTag({ content: cssText });
    cssInjected = true;
  }

  let interactionResult;
  if (typeof runInteraction === "function") {
    interactionResult = await runInteraction(page, cdpSession);
  }

  await flushFrame();

  const wallTimeMs = round(Number(process.hrtime.bigint() - startNs) / 1e6);
  const afterRes = await cdpSession.send("Performance.getMetrics");

  const analysis = analyzeBlinkMetrics(beforeRes, afterRes, thresholds);
  const cssAnalysis = cssText ? analyzeCssCost(cssText) : null;

  return {
    ...analysis,
    wallTimeMs,
    cssInjected,
    cssAnalysis,
    interactionResult,
  };
}

// ---------------------------------------------------------------------------
// 2. Static CSS Cost Analyzer (#20)
// ---------------------------------------------------------------------------

function stripCssComments(cssText) {
  return cssText.replace(/\/\*[\s\S]*?\*\//g, "");
}

/**
 * Split a string by a delimiter character while respecting (), [], "", and ''.
 */
function splitTopLevel(str, delimiter) {
  const parts = [];
  let current = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && i + 1 < str.length) {
        current += str[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;

    if (ch === delimiter && parenDepth === 0 && bracketDepth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/**
 * Parse a CSS stylesheet into flat `{ selectors: string[], declarations: { property, value }[] }` rules,
 * descending into conditional at-rules (`@media`, `@supports`, `@layer`, `@container`, `@scope`)
 * and skipping non-style at-rules (`@keyframes`, `@font-face`, `@page`, `@property`).
 */
function parseCssRules(cssText) {
  const clean = stripCssComments(cssText);
  const rules = [];
  const SKIP_AT_RULES = new Set([
    "keyframes",
    "-webkit-keyframes",
    "-moz-keyframes",
    "font-face",
    "page",
    "property",
    "counter-style",
  ]);
  const NESTED_AT_RULES = new Set([
    "media",
    "supports",
    "layer",
    "container",
    "scope",
    "document",
    "starting-style",
  ]);

  function walkBlock(text) {
    let i = 0;
    const len = text.length;

    while (i < len) {
      // Skip whitespace
      while (i < len && /\s/.test(text[i])) i++;
      if (i >= len) break;

      // Read prelude up to `{` or `;`
      let prelude = "";
      let quote = null;
      let parenDepth = 0;
      let bracketDepth = 0;
      while (i < len) {
        const ch = text[i];
        if (quote) {
          prelude += ch;
          if (ch === "\\" && i + 1 < len) prelude += text[++i];
          else if (ch === quote) quote = null;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          prelude += ch;
          i++;
          continue;
        }
        if (ch === "(") parenDepth++;
        else if (ch === ")" && parenDepth > 0) parenDepth--;
        else if (ch === "[") bracketDepth++;
        else if (ch === "]" && bracketDepth > 0) bracketDepth--;

        if (parenDepth === 0 && bracketDepth === 0 && (ch === "{" || ch === ";")) {
          break;
        }
        prelude += ch;
        i++;
      }

      const trimmedPrelude = prelude.trim();
      if (i >= len) break;

      if (text[i] === ";") {
        // Statement at-rule like @import / @charset / @layer foo;
        i++;
        continue;
      }

      // Now text[i] === "{": find matching "}"
      i++; // skip "{"
      const bodyStart = i;
      let braceDepth = 1;
      quote = null;
      while (i < len && braceDepth > 0) {
        const ch = text[i];
        if (quote) {
          if (ch === "\\" && i + 1 < len) i++;
          else if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "{") {
          braceDepth++;
        } else if (ch === "}") {
          braceDepth--;
        }
        i++;
      }
      const body = text.slice(bodyStart, Math.max(bodyStart, i - 1));

      if (!trimmedPrelude) continue;

      if (trimmedPrelude.startsWith("@")) {
        const atMatch = trimmedPrelude.match(/^@([a-zA-Z-]+)/);
        const atName = atMatch ? atMatch[1].toLowerCase() : "";
        if (SKIP_AT_RULES.has(atName)) {
          continue;
        }
        if (NESTED_AT_RULES.has(atName)) {
          walkBlock(body);
        }
        continue;
      }

      const selectors = splitTopLevel(trimmedPrelude, ",")
        .map((s) => s.trim())
        .filter(Boolean);

      const declarations = [];
      for (const rawDecl of splitTopLevel(body, ";")) {
        const colonIdx = rawDecl.indexOf(":");
        if (colonIdx <= 0) continue;
        const property = rawDecl.slice(0, colonIdx).trim().toLowerCase();
        const value = rawDecl.slice(colonIdx + 1).trim();
        if (property && value) {
          declarations.push({ property, value });
        }
      }

      if (selectors.length > 0) {
        rules.push({ selectors, declarations });
      }
    }
  }

  walkBlock(clean);
  return rules;
}

/**
 * Split a single selector into compound-selector segments separated by
 * combinators (whitespace, `>`, `+`, `~`) at top-level (outside `()` and `[]`).
 */
function splitSelectorSegments(selector) {
  const segments = [];
  let current = "";
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;

  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && i + 1 < selector.length) current += selector[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;

    if (parenDepth === 0 && bracketDepth === 0) {
      if (ch === ">" || ch === "+" || ch === "~" || /\s/.test(ch)) {
        if (current.trim()) {
          segments.push(current.trim());
          current = "";
        }
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) {
    segments.push(current.trim());
  }
  return segments;
}

/**
 * Detect whether a compound selector segment contains a universal `*` selector
 * (excluding `*=` attribute substring matchers).
 */
function segmentHasUniversal(segment) {
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === "\\" && i + 1 < segment.length) i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "*" && bracketDepth === 0 && parenDepth === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Extract layout-triggering properties from a `transition` or `transition-property` value.
 */
function extractLayoutTransitionProperties(property, value) {
  const matched = new Set();
  const items = splitTopLevel(value, ",");

  for (const rawItem of items) {
    const item = rawItem.replace(/!important/gi, "").trim();
    if (!item || item.toLowerCase() === "none") continue;

    if (property === "transition-property") {
      const propName = item.toLowerCase();
      if (LAYOUT_TRANSITION_PROPERTIES.has(propName)) {
        matched.add(propName);
      }
    } else {
      // Shorthand `transition`: property name is an identifier token that is not a time/timing-function
      const tokens = item.split(/\s+/);
      for (const tok of tokens) {
        const lower = tok.toLowerCase();
        if (LAYOUT_TRANSITION_PROPERTIES.has(lower)) {
          matched.add(lower);
        }
      }
    }
  }

  return [...matched];
}

/**
 * Statically analyze real CSS for expensive Blink style/layout/paint patterns:
 * - `:has(...)` relational pseudo-class
 * - Deep descendant/combinator selectors (depth >= 4)
 * - `backdrop-filter: blur(...)` / `-webkit-backdrop-filter: blur(...)`
 * - Layout-triggering `transition` properties (`width|height|top|left|margin|padding|all`, etc.)
 * - Universal `*` rules inside complex selectors
 */
export function analyzeCssCost(cssText, options = {}) {
  if (typeof cssText !== "string") {
    throw new TypeError("analyzeCssCost requires a CSS string");
  }

  const deepSelectorMinDepth = options.deepSelectorMinDepth ?? 4;
  const rules = parseCssRules(cssText);

  const findings = [];
  const counts = {
    hasPseudo: 0,
    deepSelectors: 0,
    backdropBlur: 0,
    layoutTransitions: 0,
    complexUniversal: 0,
  };

  let selectorCount = 0;
  let maxSelectorDepth = 0;
  let patternWeight = 0;

  for (const rule of rules) {
    const selectorSummary = rule.selectors.join(", ");

    for (const selector of rule.selectors) {
      selectorCount++;
      const segments = splitSelectorSegments(selector);
      const depth = segments.length;
      if (depth > maxSelectorDepth) maxSelectorDepth = depth;

      // 1. `:has(...)` relational selector
      const hasMatches = selector.match(/:has\s*\(/gi);
      if (hasMatches) {
        counts.hasPseudo += hasMatches.length;
        const weight = 12 * hasMatches.length;
        patternWeight += weight;
        findings.push({
          type: "has-pseudo",
          severity: "high",
          selector,
          count: hasMatches.length,
          weight,
          message: `Expensive :has(...) selector triggers ancestor/sibling style invalidation: "${selector}"`,
        });
      }

      // 2. Deep descendant/combinator selector (depth >= 4)
      if (depth >= deepSelectorMinDepth) {
        counts.deepSelectors++;
        const weight = 4 + (depth - deepSelectorMinDepth) * 2;
        patternWeight += weight;
        findings.push({
          type: "deep-selector",
          severity: depth >= 6 ? "high" : "medium",
          selector,
          depth,
          weight,
          message: `Deep selector (depth ${depth} >= ${deepSelectorMinDepth}) increases right-to-left style matching cost: "${selector}"`,
        });
      }

      // 3. Universal `*` inside complex selectors (depth >= 2 or pseudo-class/attribute compound with `*`)
      const hasUniversal = segments.some((seg) => segmentHasUniversal(seg));
      const isComplexUniversal =
        hasUniversal &&
        (depth >= 2 || /:(?:not|is|where|has|nth-child|hover|focus)/i.test(selector));
      if (isComplexUniversal) {
        counts.complexUniversal++;
        const weight = depth >= 3 ? 9 : 6;
        patternWeight += weight;
        findings.push({
          type: "complex-universal",
          severity: depth >= 3 ? "high" : "medium",
          selector,
          depth,
          weight,
          message: `Universal "*" inside complex selector matches every candidate node during style recalc: "${selector}"`,
        });
      }
    }

    // Declaration-level expensive patterns
    for (const decl of rule.declarations) {
      // 4. `backdrop-filter: blur(...)`
      if (
        (decl.property === "backdrop-filter" || decl.property === "-webkit-backdrop-filter") &&
        /\bblur\s*\(/i.test(decl.value)
      ) {
        counts.backdropBlur++;
        const pxMatch = decl.value.match(/blur\s*\(\s*([\d.]+)\s*px/i);
        const blurPx = pxMatch ? Number(pxMatch[1]) : null;
        const weight = blurPx && blurPx >= 12 ? 14 : 10;
        patternWeight += weight;
        findings.push({
          type: "backdrop-filter-blur",
          severity: blurPx && blurPx >= 12 ? "high" : "medium",
          selector: selectorSummary,
          property: decl.property,
          value: decl.value,
          blurPx,
          weight,
          message: `Expensive ${decl.property}: ${decl.value} forces offscreen compositing & blur pass on "${selectorSummary}"`,
        });
      }

      // 5. Layout-triggering transitions (`width|height|top|left|margin|padding|all`, etc.)
      if (decl.property === "transition" || decl.property === "transition-property") {
        const layoutProps = extractLayoutTransitionProperties(decl.property, decl.value);
        if (layoutProps.length > 0) {
          counts.layoutTransitions++;
          const hasAll = layoutProps.includes("all");
          const weight = hasAll ? 10 : 6 + layoutProps.length * 2;
          patternWeight += weight;
          findings.push({
            type: "layout-transition",
            severity: hasAll || layoutProps.length >= 2 ? "high" : "medium",
            selector: selectorSummary,
            property: decl.property,
            value: decl.value,
            layoutProperties: layoutProps,
            weight,
            message: `Layout-triggering transition (${layoutProps.join(", ")}) causes per-frame reflow instead of GPU compositing on "${selectorSummary}"`,
          });
        }
      }
    }
  }

  const baseSelectorWeight = round(selectorCount * 0.25, 2);
  const styleRecalcWeight = round(baseSelectorWeight + patternWeight, 2);
  const estimatedRecalcMsPer1kNodes = round(0.15 + styleRecalcWeight * 0.08, 3);

  let riskLevel = "low";
  if (styleRecalcWeight >= 40 || findings.some((f) => f.severity === "high" && f.weight >= 12)) {
    riskLevel = "high";
  } else if (styleRecalcWeight >= 12 || findings.length > 0) {
    riskLevel = "medium";
  }

  return {
    ruleCount: rules.length,
    selectorCount,
    maxSelectorDepth,
    counts,
    styleRecalcWeight,
    estimatedRecalcMsPer1kNodes,
    riskLevel,
    findings,
  };
}

// ---------------------------------------------------------------------------
// 3. Network & Bundle-Loading Waterfall Model (#18)
// ---------------------------------------------------------------------------

/**
 * Compute maximum dynamic-import chain depth from an esbuild `metafile.outputs` graph.
 */
function computeMetafileDynamicImportDepth(outputs) {
  if (!outputs || typeof outputs !== "object") return 0;

  // Build adjacency list of dynamic-import edges between output chunks
  const dynamicAdj = new Map();
  let hasAnyDynamicImport = false;

  for (const [outPath, meta] of Object.entries(outputs)) {
    const targets = [];
    if (Array.isArray(meta?.imports)) {
      for (const imp of meta.imports) {
        if (imp?.kind === "dynamic-import" && typeof imp.path === "string") {
          hasAnyDynamicImport = true;
          targets.push(imp.path);
        }
      }
    }
    dynamicAdj.set(outPath, targets);
  }

  if (!hasAnyDynamicImport) return 0;

  const memo = new Map();
  const visiting = new Set();

  function dfs(node) {
    if (memo.has(node)) return memo.get(node);
    if (visiting.has(node)) return 0; // guard against cycles
    visiting.add(node);

    let maxChild = 0;
    const targets = dynamicAdj.get(node) ?? [];
    for (const target of targets) {
      const depth = 1 + dfs(target);
      if (depth > maxChild) maxChild = depth;
    }

    visiting.delete(node);
    memo.set(node, maxChild);
    return maxChild;
  }

  let maxDepth = 0;
  for (const outPath of Object.keys(outputs)) {
    const d = dfs(outPath);
    if (d > maxDepth) maxDepth = d;
  }
  return maxDepth;
}

/**
 * Extract bundle sizing and chunk metadata from either an esbuild `metafile`
 * or a plain `{ rawBytes, gzipBytes?, brotliBytes?, chunkCount?, dynamicImportDepth? }` object.
 */
function normalizeBundleInput(metafileOrStats, options = {}) {
  if (!metafileOrStats || typeof metafileOrStats !== "object") {
    throw new TypeError("modelBundleNetworkWaterfall requires an esbuild metafile or stats object");
  }

  // Case 1: esbuild metafile (`{ outputs: { ... } }`)
  if (metafileOrStats.outputs && typeof metafileOrStats.outputs === "object") {
    let jsRawBytes = 0;
    let cssRawBytes = 0;
    let chunkCount = 0;

    for (const [outPath, meta] of Object.entries(metafileOrStats.outputs)) {
      const bytes = typeof meta?.bytes === "number" ? meta.bytes : 0;
      if (/\.map$/i.test(outPath)) continue;
      if (/\.css$/i.test(outPath)) {
        cssRawBytes += bytes;
      } else {
        jsRawBytes += bytes;
        chunkCount++;
      }
    }

    const totalRawBytes = jsRawBytes + cssRawBytes;
    const gzipBytes =
      typeof options.gzipBytes === "number"
        ? options.gzipBytes
        : Math.round(totalRawBytes * 0.3);
    const brotliBytes =
      typeof options.brotliBytes === "number"
        ? options.brotliBytes
        : Math.round(totalRawBytes * 0.24);

    const detectedDepth = computeMetafileDynamicImportDepth(metafileOrStats.outputs);
    const dynamicImportDepth =
      options.dynamicImportDepth !== undefined
        ? options.dynamicImportDepth
        : detectedDepth > 0
          ? detectedDepth
          : 1;

    return {
      source: "esbuild-metafile",
      rawBytes: totalRawBytes,
      jsRawBytes,
      cssRawBytes,
      gzipBytes,
      brotliBytes,
      chunkCount: Math.max(1, chunkCount),
      dynamicImportDepth: Math.max(0, dynamicImportDepth),
    };
  }

  // Case 2: direct stats object
  const rawBytes = Math.max(0, Number(metafileOrStats.rawBytes ?? 0));
  const cssRawBytes = Math.max(0, Number(metafileOrStats.cssRawBytes ?? 0));
  const jsRawBytes = Math.max(0, rawBytes - cssRawBytes);
  const gzipBytes =
    typeof metafileOrStats.gzipBytes === "number"
      ? metafileOrStats.gzipBytes
      : Math.round(rawBytes * 0.3);
  const brotliBytes =
    typeof metafileOrStats.brotliBytes === "number"
      ? metafileOrStats.brotliBytes
      : Math.round(rawBytes * 0.24);
  const chunkCount = Math.max(1, Number(metafileOrStats.chunkCount ?? 1));
  const dynamicImportDepth = Math.max(
    0,
    Number(
      options.dynamicImportDepth !== undefined
        ? options.dynamicImportDepth
        : (metafileOrStats.dynamicImportDepth ?? 1),
    ),
  );

  return {
    source: "stats",
    rawBytes,
    jsRawBytes,
    cssRawBytes,
    gzipBytes,
    brotliBytes,
    chunkCount,
    dynamicImportDepth,
  };
}

function rateLcp(ms) {
  if (ms <= 2500) return "good";
  if (ms <= 4000) return "needs-improvement";
  return "poor";
}

function rateInp(ms) {
  if (ms <= 200) return "good";
  if (ms <= 500) return "needs-improvement";
  return "poor";
}

/**
 * Model real network transfer, V8 parse/compile time (~1ms per 15KB raw JS),
 * dynamic-import RTT waterfall, and projected LCP/INP impact for a bundle
 * under `desktop-fast`, `4g-mobile`, or `3g-slow` profiles.
 */
export function modelBundleNetworkWaterfall(metafileOrStats, options = {}) {
  const { profile = "4g-mobile", encoding = "gzip" } = options;

  const profileSpec =
    typeof profile === "string" ? NETWORK_PROFILES[profile] : profile;
  if (!profileSpec) {
    const valid = Object.keys(NETWORK_PROFILES).join(", ");
    throw new Error(`Unknown network profile "${profile}". Expected one of: ${valid}`);
  }

  const bundle = normalizeBundleInput(metafileOrStats, options);
  const bytesPerSec = (profileSpec.bandwidthMbps * 1_000_000) / 8;

  const connectionOverheadMs = round(profileSpec.connectionOverheadRtts * profileSpec.rttMs);
  const gzipTransferMs = round((bundle.gzipBytes / bytesPerSec) * 1000);
  const brotliTransferMs = round((bundle.brotliBytes / bytesPerSec) * 1000);
  const selectedTransferMs = encoding === "brotli" ? brotliTransferMs : gzipTransferMs;

  // Dynamic import waterfall: each sequential dynamic import hop incurs 1 RTT,
  // plus request queueing overhead when chunkCount exceeds concurrent connections.
  const queueBatches = Math.max(
    0,
    Math.ceil(bundle.chunkCount / profileSpec.maxConcurrentRequests) - 1,
  );
  const dynamicImportWaterfallMs = round(
    (bundle.dynamicImportDepth + queueBatches) * profileSpec.rttMs,
  );

  // V8 parse & compile time: ~1ms per 15KB raw JS on baseline desktop, scaled by CPU slowdown
  const parseKbPerMs = profileSpec.parseKbPerMs ?? 15;
  const v8ParseCompileBaseMs = round(bundle.jsRawBytes / (parseKbPerMs * 1024));
  const v8ParseCompileMs = round(v8ParseCompileBaseMs * profileSpec.cpuSlowdown);

  const totalLoadTimeGzipMs = round(
    connectionOverheadMs + gzipTransferMs + dynamicImportWaterfallMs + v8ParseCompileMs,
  );
  const totalLoadTimeBrotliMs = round(
    connectionOverheadMs + brotliTransferMs + dynamicImportWaterfallMs + v8ParseCompileMs,
  );
  const totalLoadTimeMs =
    encoding === "brotli" ? totalLoadTimeBrotliMs : totalLoadTimeGzipMs;

  // Projected Web Vitals impact:
  // - LCP is directly gated by connection + transfer + waterfall + JS parse/compile
  // - INP is impacted by main-thread JS parse/compile contention + hydration/dynamic chunk eval
  const projectedLcpImpactMs = totalLoadTimeMs;
  const projectedInpImpactMs = round(
    v8ParseCompileMs * 0.65 +
      bundle.dynamicImportDepth * 10 * profileSpec.cpuSlowdown,
  );

  const stages = [
    {
      stage: "connection-overhead",
      startMs: 0,
      durationMs: connectionOverheadMs,
      endMs: connectionOverheadMs,
    },
    {
      stage: `${encoding}-transfer`,
      startMs: connectionOverheadMs,
      durationMs: selectedTransferMs,
      endMs: round(connectionOverheadMs + selectedTransferMs),
    },
    {
      stage: "dynamic-import-waterfall",
      startMs: round(connectionOverheadMs + selectedTransferMs),
      durationMs: dynamicImportWaterfallMs,
      endMs: round(connectionOverheadMs + selectedTransferMs + dynamicImportWaterfallMs),
    },
    {
      stage: "v8-parse-compile",
      startMs: round(connectionOverheadMs + selectedTransferMs + dynamicImportWaterfallMs),
      durationMs: v8ParseCompileMs,
      endMs: totalLoadTimeMs,
    },
  ];

  return {
    profile: profileSpec.name,
    encoding,
    network: {
      bandwidthMbps: profileSpec.bandwidthMbps,
      rttMs: profileSpec.rttMs,
      cpuSlowdown: profileSpec.cpuSlowdown,
    },
    bundle,
    timing: {
      connectionOverheadMs,
      gzipTransferMs,
      brotliTransferMs,
      selectedTransferMs,
      dynamicImportWaterfallMs,
      v8ParseCompileBaseMs,
      v8ParseCompileMs,
      totalLoadTimeGzipMs,
      totalLoadTimeBrotliMs,
      totalLoadTimeMs,
    },
    webVitals: {
      projectedLcpImpactMs,
      lcpRating: rateLcp(projectedLcpImpactMs),
      projectedInpImpactMs,
      inpRating: rateInp(projectedInpImpactMs),
    },
    stages,
  };
}

/**
 * Convenience helper comparing a bundle across all built-in network profiles
 * (`desktop-fast`, `4g-mobile`, `3g-slow`).
 */
export function compareNetworkProfiles(metafileOrStats, options = {}) {
  const results = {};
  for (const profileName of Object.keys(NETWORK_PROFILES)) {
    results[profileName] = modelBundleNetworkWaterfall(metafileOrStats, {
      ...options,
      profile: profileName,
    });
  }
  return results;
}
