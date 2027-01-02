import fs from "node:fs";
import path from "node:path";

function isUnboundedExecutionError(msg) {
  return (
    msg.includes("SYM_LOOP_LIMIT") ||
    msg.includes("SYM_UNSETTLED_PROMISE") ||
    msg.includes("Maximum call stack size exceeded")
  );
}

function safeIsThenable(val) {
  if (val == null || (typeof val !== "object" && typeof val !== "function")) return false;
  try {
    return typeof val.then === "function";
  } catch {
    return false;
  }
}

function safeErrorMessage(err) {
  try {
    const msg = err?.message;
    if (msg != null) return String(msg);
  } catch {
    // Custom Error subclasses can define a lazy `get message()` getter that throws.
  }
  try {
    return String(err);
  } catch {
    try {
      return err?.name ? String(err.name) : "Unknown error";
    } catch {
      return "Unknown error";
    }
  }
}
import {
  instrumentSource,
  loadInstrumentedModule,
  loadUninstrumentedModule,
} from "./instrument.mjs";
import { concolicSearch, concolicSearchAsync, makeGenericMutator } from "./concolic.mjs";
import {
  fitPowerLaw,
  measureParametricScaling,
  measureParametricScalingAsync,
  recommendLargeN,
} from "./scaling.mjs";
import {
  captureRealV8Profile,
  extractProfileHotspots,
  projectV8Profile,
  validateCpuProfile,
} from "./v8-projector.mjs";
import {
  autoSynthesizeForFunction,
  createGenericScaler,
  discoverShapeWithProxy,
  hasAsyncClientSchema,
  inferParameterSchemas,
  invokeSynthesized,
  isBatch,
  isMultiArg,
  makeBatch,
  makeMultiArg,
  synthesizeConstructorArgs,
  BATCH_SYMBOL,
  MULTI_ARG_SYMBOL,
} from "./shape-synthesizer.mjs";
import {
  IntervalDomain,
  LinearConstraintSystem,
  StringDomain,
  countBodyRegexMatches,
  enrichInputWithBodyRegexes,
  extractDefUseMap,
  parseRegexLiteral,
  solvePathCondition,
  synthesizeFromRegex,
  synthesizeNonMatchingFromRegex,
} from "./constraint-solver.mjs";
import {
  bundleSlice,
  clearAstCache,
  clearWorkspaceModuleLoaders,
  collectImportedTypeSources,
  createSourceMapMapper,
  createWorkspaceModuleLoader,
  detectRepoRoot,
  discoverWorkspacePackages,
  getAstCacheStats,
  getSharedWorkspaceLoader,
  hasLocalOrWorkspaceImports,
  isMissingBrowserGlobalError,
  resolveWorkspaceSpecifier,
} from "./slice-bundler.mjs";
import {
  IO_PROMISE_META,
  computeIoWallTimeModel,
  createConfigProxy,
  createFluentDbProxy,
  createIoBoundary,
  createLoggerProxy,
  createSymbolicClientProxy,
  detectAsyncOrIoSource,
} from "./io-boundary.mjs";
import { composeProfiles } from "./profile-composer.mjs";
import { bundleReactSlice, createBrowserGlobals, profileReactComponent } from "./react-harness.mjs";
import {
  createJsxRuntimeMock,
  createQueryClientMock,
  createReactHookDispatcher,
  createReactHookMock,
  isReactComponentExport,
  isReactHookName,
} from "./react-hook-harness.mjs";
import {
  bundleBrowserSlice,
  captureChromiumProfile,
  compareProfiles,
  createBrowserPool,
  profileBrowserRoute,
  serializePropsForBrowser,
} from "./browser-bundle-profiler.mjs";
import {
  computeBottleneckRiskScore,
  discoverExportedFunctions,
  discoverSourceFiles,
  scanDirectory,
  scoreExportComplexity,
} from "./directory-scanner.mjs";
import {
  analyzeFunctionNodeRisk,
  buildStaticRiskFunnel,
  discoverTestFileIndex,
} from "./static-risk-funnel.mjs";
import {
  clearWorkspaceTypeCheckerCache,
  getWorkspaceTypeChecker,
  inferParameterSchemasWithChecker,
  tsTypeToSchema,
} from "./ts-type-checker.mjs";
import { captureAndProfileFromTests } from "./test-seed-capture.mjs";
import {
  createElement,
  createHookRuntime,
  createSyntheticItems,
  estimateRetainedSize,
  profileReactInteractions,
  profileStatefulSequence,
  synthesizeStoreState,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "./interaction-driver.mjs";
import {
  PLAN_CLASSIFICATIONS,
  classifyQueryPlan,
  createSqliteBackedDbProxy,
  createSqlitePlanAuditor,
  extractDdlStatements,
  loadMigrationsFromDir,
  recommendIndexesForQuery,
} from "./sqlite-plan-auditor.mjs";
import {
  computePriorWeightedRisk,
  createByteWeightedIoModel,
  inferCardinalityPrior,
  trackPayloadPressure,
} from "./payload-and-cardinality.mjs";
import {
  CORE_BLINK_METRICS,
  DEFAULT_BLINK_THRESHOLDS,
  NETWORK_PROFILES,
  analyzeBlinkMetrics,
  analyzeCssCost,
  captureBlinkMetrics,
  compareNetworkProfiles,
  modelBundleNetworkWaterfall,
  normalizeCdpMetrics,
} from "./blink-css-profiler.mjs";
import {
  createGeneratorTraceCollector,
  createHeterogeneousArray,
  createSymbolicStream,
  createWorkerBoundaryStubs,
  describeArrayPolymorphism,
  detectNativeAndWasmDeps,
  estimateStructuredCloneBytes,
  instrumentGeneratorAware,
  modelNativeScaling,
  profileModuleColdStart,
} from "./runtime-extensions.mjs";
import {
  captureV8HeapProfile,
  extractHeapProfileHotspots,
  projectHeapPressure,
} from "./heap-and-ic-profiler.mjs";
import {
  crc32,
  discoverFactoryRoutes,
  synthesizeFormattedPayload,
  synthesizeFromZodAst,
  synthesizeFromZodSchema,
} from "./zod-and-format-synth.mjs";
import {
  createDeterministicSandbox,
  createMulberry32,
  extractInterproceduralConstraints,
  prioritizeBranches,
  solveBitwiseConstraint,
  solveDateConstraint,
  solveFloatConvergence,
  synthesizeRelationalGraph,
} from "./advanced-solver.mjs";

export {
  instrumentSource,
  loadInstrumentedModule,
  loadUninstrumentedModule,
  concolicSearch,
  concolicSearchAsync,
  makeGenericMutator,
  fitPowerLaw,
  measureParametricScaling,
  measureParametricScalingAsync,
  recommendLargeN,
  captureRealV8Profile,
  extractProfileHotspots,
  projectV8Profile,
  validateCpuProfile,
  autoSynthesizeForFunction,
  createGenericScaler,
  discoverShapeWithProxy,
  hasAsyncClientSchema,
  inferParameterSchemas,
  invokeSynthesized,
  isBatch,
  isMultiArg,
  makeBatch,
  makeMultiArg,
  synthesizeConstructorArgs,
  BATCH_SYMBOL,
  MULTI_ARG_SYMBOL,
  IntervalDomain,
  LinearConstraintSystem,
  StringDomain,
  countBodyRegexMatches,
  enrichInputWithBodyRegexes,
  extractDefUseMap,
  parseRegexLiteral,
  solvePathCondition,
  synthesizeFromRegex,
  synthesizeNonMatchingFromRegex,
  bundleSlice,
  clearAstCache,
  clearWorkspaceModuleLoaders,
  collectImportedTypeSources,
  createSourceMapMapper,
  createWorkspaceModuleLoader,
  detectRepoRoot,
  discoverWorkspacePackages,
  getAstCacheStats,
  getSharedWorkspaceLoader,
  hasLocalOrWorkspaceImports,
  resolveWorkspaceSpecifier,
  IO_PROMISE_META,
  computeIoWallTimeModel,
  createConfigProxy,
  createFluentDbProxy,
  createIoBoundary,
  createLoggerProxy,
  createSymbolicClientProxy,
  detectAsyncOrIoSource,
  composeProfiles,
  bundleReactSlice,
  createBrowserGlobals,
  profileReactComponent,
  createQueryClientMock,
  createReactHookDispatcher,
  createReactHookMock,
  isReactComponentExport,
  isReactHookName,
  bundleBrowserSlice,
  captureChromiumProfile,
  compareProfiles,
  createBrowserPool,
  profileBrowserRoute,
  serializePropsForBrowser,
  computeBottleneckRiskScore,
  discoverExportedFunctions,
  discoverSourceFiles,
  scanDirectory,
  scoreExportComplexity,
  // 3-Stage Architecture: Static Risk Funnel + Cached TS TypeChecker + Test-Seeded Capture
  analyzeFunctionNodeRisk,
  buildStaticRiskFunnel,
  discoverTestFileIndex,
  getWorkspaceTypeChecker,
  inferParameterSchemasWithChecker,
  tsTypeToSchema,
  clearWorkspaceTypeCheckerCache,
  captureAndProfileFromTests,
  // Blind Spots #1 & #19: Post-mount UI interactions, stateful sequences & store synthesis
  createElement,
  createHookRuntime,
  createSyntheticItems,
  estimateRetainedSize,
  profileReactInteractions,
  profileStatefulSequence,
  synthesizeStoreState,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  // Blind Spots #2, #4 & #5: Real SQLite query plans, payload/byte pressure & cardinality priors
  PLAN_CLASSIFICATIONS,
  classifyQueryPlan,
  createSqliteBackedDbProxy,
  createSqlitePlanAuditor,
  extractDdlStatements,
  loadMigrationsFromDir,
  recommendIndexesForQuery,
  computePriorWeightedRisk,
  createByteWeightedIoModel,
  inferCardinalityPrior,
  trackPayloadPressure,
  // Blind Spots #3, #18 & #20: Blink CDP layout/style metrics, network waterfall & CSS cost
  CORE_BLINK_METRICS,
  DEFAULT_BLINK_THRESHOLDS,
  NETWORK_PROFILES,
  analyzeBlinkMetrics,
  analyzeCssCost,
  captureBlinkMetrics,
  compareNetworkProfiles,
  modelBundleNetworkWaterfall,
  normalizeCdpMetrics,
  // Blind Spots #7–#12: Generators/streams, Worker/IPC stubs, V8 HeapProfiler, megamorphism, cold-start & native/WASM
  createGeneratorTraceCollector,
  createHeterogeneousArray,
  createSymbolicStream,
  createWorkerBoundaryStubs,
  describeArrayPolymorphism,
  detectNativeAndWasmDeps,
  estimateStructuredCloneBytes,
  instrumentGeneratorAware,
  modelNativeScaling,
  profileModuleColdStart,
  captureV8HeapProfile,
  extractHeapProfileHotspots,
  projectHeapPressure,
  // Blind Spots #6 & #13–#17: Zod/format synthesis, factory routes, inter-procedural & specialized solvers, relational graphs & deterministic sandbox
  crc32,
  discoverFactoryRoutes,
  synthesizeFormattedPayload,
  synthesizeFromZodAst,
  synthesizeFromZodSchema,
  createDeterministicSandbox,
  createMulberry32,
  extractInterproceduralConstraints,
  prioritizeBranches,
  solveBitwiseConstraint,
  solveDateConstraint,
  solveFloatConvergence,
  synthesizeRelationalGraph,
};

function isIoBoundaryInstance(val) {
  return Boolean(
    val &&
    typeof val === "object" &&
    typeof val.attachClockBridge === "function" &&
    typeof val.getStats === "function",
  );
}

const FILE_BUNDLE_CACHE = new Map();
const MAX_FILE_BUNDLE_CACHE = 24;

const BUILTIN_TYPE_NAMES = new Set([
  "Array",
  "ReadonlyArray",
  "Record",
  "Readonly",
  "Partial",
  "Required",
  "Pick",
  "Omit",
  "Exclude",
  "Extract",
  "NonNullable",
  "ReturnType",
  "Parameters",
  "ConstructorParameters",
  "InstanceType",
  "Awaited",
  "ThisType",
  "Map",
  "ReadonlyMap",
  "WeakMap",
  "Set",
  "ReadonlySet",
  "WeakSet",
  "Promise",
  "PromiseLike",
  "Date",
  "RegExp",
  "Error",
  "TypeError",
  "RangeError",
  "URL",
  "URLSearchParams",
  "Uint8Array",
  "Int8Array",
  "Uint16Array",
  "Int16Array",
  "Uint32Array",
  "Int32Array",
  "Float32Array",
  "Float64Array",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "Buffer",
  "Blob",
  "File",
  "FormData",
  "Headers",
  "Request",
  "Response",
  "ReadableStream",
  "WritableStream",
  "TransformStream",
  "AbortSignal",
  "AbortController",
  "Event",
  "EventTarget",
  "Function",
  "Object",
  "String",
  "Number",
  "Boolean",
  "Symbol",
  "BigInt",
  "Iterable",
  "AsyncIterable",
  "Iterator",
  "AsyncIterator",
  "Generator",
  "AsyncGenerator",
  "PropertyKey",
  "Math",
  "JSON",
  "Intl",
  "Proxy",
  "Reflect",
  "JSX",
  "React",
  "ReactNode",
  "ReactElement",
  "FC",
  "CSSProperties",
  "HTMLElement",
  "SVGElement",
  "Element",
  "Node",
  "Document",
  "Window",
  "NodeJS",
  "Timeout",
]);

const TYPE_FILE_INDEX_CACHE = new Map();
const MAX_TYPE_FILE_INDEX_CACHE = 1024;
const DECL_NAME_RE =
  /\b(?:interface|type|enum|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)|\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*Schema)\b/g;
const REF_NAME_RE = /\b([A-Z][A-Za-z0-9_$]*|[a-z_$][A-Za-z0-9_$]*Schema)\b/g;

function indexTypeSource(filename, sourceText) {
  const key = `${filename}\0${sourceText.length}`;
  const cached = TYPE_FILE_INDEX_CACHE.get(key);
  if (cached) return cached;

  const declared = new Set();
  const referenced = new Set();
  DECL_NAME_RE.lastIndex = 0;
  let m;
  while ((m = DECL_NAME_RE.exec(sourceText)) !== null) {
    const name = m[1] || m[2];
    if (name) declared.add(name);
  }
  REF_NAME_RE.lastIndex = 0;
  while ((m = REF_NAME_RE.exec(sourceText)) !== null) {
    const name = m[1];
    if (name && !BUILTIN_TYPE_NAMES.has(name)) referenced.add(name);
  }

  const entry = { declared, referenced };
  if (TYPE_FILE_INDEX_CACHE.size >= MAX_TYPE_FILE_INDEX_CACHE) {
    const oldest = TYPE_FILE_INDEX_CACHE.keys().next().value;
    if (oldest !== undefined) TYPE_FILE_INDEX_CACHE.delete(oldest);
  }
  TYPE_FILE_INDEX_CACHE.set(key, entry);
  return entry;
}

function extractBalancedParenSlice(text, openParenIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openParenIdx; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return text.slice(openParenIdx, i + 1);
    }
  }
  return null;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractExportParamSignature(sourceText, exportName) {
  if (!sourceText || !exportName) return null;
  const parts = [];
  if (exportName.includes(".")) {
    const [className, methodName] = exportName.split(".");
    const clsRe = new RegExp(`\\bclass\\s+${escapeRe(className)}\\b`);
    const clsMatch = clsRe.exec(sourceText);
    if (clsMatch) {
      const sub = sourceText.slice(clsMatch.index);
      for (const target of ["constructor", methodName]) {
        const mRe = new RegExp(`\\b${escapeRe(target)}\\s*(?:<[^>]*>\\s*)?\\(`);
        const mMatch = mRe.exec(sub);
        if (mMatch) {
          const parenIdx = mMatch.index + mMatch[0].length - 1;
          const slice = extractBalancedParenSlice(sub, parenIdx);
          if (slice) parts.push(slice);
        }
      }
      return parts.length > 0 ? parts.join(" ") : null;
    }
    const objRe = new RegExp(`\\b(?:const|let|var)\\s+${escapeRe(className)}\\b`);
    const objMatch = objRe.exec(sourceText);
    if (!objMatch) return null;
    const sub = sourceText.slice(objMatch.index);
    const mRe = new RegExp(
      `\\b${escapeRe(methodName)}\\s*(?::\\s*(?:async\\s+)?(?:function\\s*)?)?(?:<[^>]*>\\s*)?\\(`,
    );
    const mMatch = mRe.exec(sub);
    if (mMatch) {
      const parenIdx = mMatch.index + mMatch[0].length - 1;
      const slice = extractBalancedParenSlice(sub, parenIdx);
      if (slice) parts.push(slice);
    }
    return parts.length > 0 ? parts.join(" ") : null;
  }

  const esc = escapeRe(exportName);
  const patterns =
    exportName === "default"
      ? [
          /\bexport\s+default\s+(?:async\s+)?function(?:\s+[A-Za-z0-9_$]+)?\s*(?:<[^>]*>\s*)?\(/,
          /\bexport\s+default\s+(?:async\s+)?(?:<[^>]*>\s*)?\(/,
        ]
      : [
          new RegExp(`\\bfunction\\s+${esc}\\s*(?:<[^>]*>\\s*)?\\(`),
          new RegExp(
            `\\b(?:const|let|var)\\s+${esc}\\s*(?::[^=]+)?=\\s*(?:async\\s+)?(?:function\\s*)?(?:<[^>]*>\\s*)?\\(`,
          ),
        ];
  for (const re of patterns) {
    const m = re.exec(sourceText);
    if (m) {
      const parenIdx = m.index + m[0].length - 1;
      const slice = extractBalancedParenSlice(sourceText, parenIdx);
      if (slice) return slice;
    }
  }
  return null;
}

function collectRelevantTypeSourcesFast(file, resolvedSource, exportName, repoRoot) {
  const sig = extractExportParamSignature(resolvedSource, exportName);
  if (sig !== null) {
    const wanted = new Set();
    REF_NAME_RE.lastIndex = 0;
    let m;
    while ((m = REF_NAME_RE.exec(sig)) !== null) {
      const name = m[1];
      if (name && !BUILTIN_TYPE_NAMES.has(name)) wanted.add(name);
    }
    if (wanted.size === 0) {
      return [];
    }
    // Check if any wanted names are declared locally in resolvedSource; if so, also pull
    // any referenced custom names from resolvedSource so transitive imported types are found.
    const localIdx = indexTypeSource(file, resolvedSource);
    let needsExternal = false;
    for (const name of wanted) {
      if (!localIdx.declared.has(name)) {
        needsExternal = true;
        break;
      }
    }
    if (!needsExternal) {
      // Local declarations might reference imported types; include localIdx.referenced
      // only if resolvedSource actually has import statements.
      if (!/\bimport\b/.test(resolvedSource)) return [];
      for (const r of localIdx.referenced) {
        if (!localIdx.declared.has(r)) {
          wanted.add(r);
          needsExternal = true;
        }
      }
      if (!needsExternal) return [];
    } else {
      for (const r of localIdx.referenced) {
        if (localIdx.declared.has(r)) continue;
        // Include locally referenced external names only if local decls exist
      }
    }

    const allTypes = collectImportedTypeSources(file, {
      repoRoot,
      maxDepth: 4,
      maxFiles: 96,
    });
    if (allTypes.length <= 4) return allTypes;

    // Expand wanted with any external type names referenced in local declarations
    for (const name of Array.from(wanted)) {
      if (localIdx.declared.has(name)) {
        for (const r of localIdx.referenced) wanted.add(r);
        break;
      }
    }

    const selected = [];
    const selectedSet = new Set();
    const frontier = new Set(wanted);
    for (let hop = 0; hop < 4 && selected.length < 64; hop++) {
      const nextFrontier = new Set();
      for (const tsFile of allTypes) {
        if (selectedSet.has(tsFile.filename)) continue;
        const idx = indexTypeSource(tsFile.filename, tsFile.sourceText);
        let matches = false;
        for (const w of frontier) {
          if (idx.declared.has(w)) {
            matches = true;
            break;
          }
        }
        if (matches) {
          selectedSet.add(tsFile.filename);
          selected.push(tsFile);
          for (const r of idx.referenced) {
            if (!wanted.has(r)) {
              wanted.add(r);
              nextFrontier.add(r);
            }
          }
          if (selected.length >= 64) break;
        }
      }
      if (nextFrontier.size === 0) break;
      frontier.clear();
      for (const n of nextFrontier) frontier.add(n);
    }
    return selected;
  }

  return collectImportedTypeSources(file, {
    repoRoot,
    maxDepth: 4,
    maxFiles: 32,
  });
}

async function prepareAndSearchTarget({
  file,
  sourceText,
  filename,
  exportName = "default",
  mocks = {},
  extraGlobals = {},
  ioBoundary = "auto",
  bundle = "auto",
  instrumentWorkspace = true,
  reuseFileBundle = false,
  fastSweep = false,
  allowConstructorFallback = true,
  repoRoot,
  platform = "node",
  external = [],
  stubs = {},
  initialInput,
  invoke,
  scaleSymbolicInput,
  schemaHint,
  maxSteps = 40,
  checkerInferred = null,
  checkerCtorInferred = null,
  useTypeChecker = false,
  detectors = false,
}) {
  const resolvedSource =
    sourceText !== undefined ? sourceText : file ? fs.readFileSync(file, "utf8") : undefined;
  if (typeof resolvedSource !== "string") {
    throw new Error("profileTarget requires either `sourceText` or `file`");
  }
  const resolvedFilename = filename ?? (file ? path.basename(file) : "target.ts");

  const hasMocks = mocks && Object.keys(mocks).length > 0;
  const isHookTarget =
    (isReactHookName(exportName, resolvedFilename, resolvedSource) ||
      isReactComponentExport(exportName, resolvedFilename, resolvedSource)) &&
    !(mocks && "react" in mocks);
  const instHookDispatcher = isHookTarget
    ? createReactHookDispatcher({ resolveFrom: file ?? null })
    : null;
  const rawHookDispatcher = isHookTarget
    ? createReactHookDispatcher({ resolveFrom: file ?? null })
    : null;
  const effectiveExternal = isHookTarget ? [...new Set([...external, "react"])] : external;
  const useWorkspaceVmLoader =
    fastSweep &&
    (platform === "node" || platform === "browser") &&
    Boolean(file) &&
    sourceText === undefined &&
    bundle !== false &&
    external.length === 0;

  const shouldBundle =
    !useWorkspaceVmLoader &&
    (bundle === true ||
      (bundle === "auto" &&
        Boolean(file) &&
        !hasMocks &&
        hasLocalOrWorkspaceImports(resolvedSource, resolvedFilename)));

  let bundleInfo = null;
  let instBundleInfo = null;
  let vmLoadInfo = null;
  let execSource = resolvedSource;
  let instSource = resolvedSource;
  let execFilename = resolvedFilename;
  let precompiled = false;
  let preInstrumented = null;
  let extraTypeSources = [];

  // Set up deterministic symbolic I/O boundary when requested or auto-detected
  let instIoBoundary = null;
  let rawIoBoundary = null;

  if (isIoBoundaryInstance(ioBoundary)) {
    instIoBoundary = ioBoundary;
    rawIoBoundary = ioBoundary;
  } else if (ioBoundary === true || (ioBoundary && typeof ioBoundary === "object")) {
    const cfg = typeof ioBoundary === "object" ? ioBoundary : {};
    instIoBoundary = createIoBoundary(cfg);
    rawIoBoundary = createIoBoundary(cfg);
  } else if (ioBoundary === "auto" && (fastSweep || detectAsyncOrIoSource(resolvedSource))) {
    instIoBoundary = createIoBoundary();
    rawIoBoundary = createIoBoundary();
  }

  const jsxRuntimeMock = isHookTarget ? createJsxRuntimeMock() : null;
  const instMocks = isHookTarget
    ? {
        ...mocks,
        react: createReactHookMock(instHookDispatcher, file),
        "react/jsx-runtime": jsxRuntimeMock,
        "react/jsx-dev-runtime": jsxRuntimeMock,
      }
    : mocks;
  const rawMocks = isHookTarget
    ? {
        ...mocks,
        react: createReactHookMock(rawHookDispatcher, file),
        "react/jsx-runtime": jsxRuntimeMock,
        "react/jsx-dev-runtime": jsxRuntimeMock,
      }
    : mocks;

  let inst;
  let raw;

  if (useWorkspaceVmLoader) {
    const resolvedRoot = repoRoot ? path.resolve(repoRoot) : detectRepoRoot(file);
    // Use "node" loader platform even for .tsx/.jsx in fastSweep so JSX transforms + asset/MDX
    // stubs work while sharing one warm workspace module cache across all files.
    const loader = getSharedWorkspaceLoader(resolvedRoot, {
      platform: "node",
      stubAssets: true,
      includeDirectHelpers: instrumentWorkspace,
    });
    const loaded = loader.loadBoth(file, {
      instMocks,
      rawMocks,
      extraGlobals,
      maxLoops: 15_000,
      instIoBoundary,
      rawIoBoundary,
      includeDirectHelpers: instrumentWorkspace,
      stubs,
    });
    inst = loaded.inst;
    raw = loaded.raw;
    vmLoadInfo = loaded;
    execFilename = path.resolve(file);
    extraTypeSources = collectRelevantTypeSourcesFast(
      file,
      resolvedSource,
      exportName,
      loaded.repoRoot,
    );
  } else {
    if (shouldBundle) {
      if (!file) {
        throw new Error("profileTarget with `bundle: true` requires `file`");
      }
      const canReuseBundle =
        reuseFileBundle &&
        sourceText === undefined &&
        !hasMocks &&
        external.length === 0 &&
        Object.keys(stubs ?? {}).length === 0;
      const bundleCacheKey = canReuseBundle
        ? `${path.resolve(file)}\0${platform}\0${instrumentWorkspace ? 1 : 0}\0${fastSweep ? 1 : 0}\0${repoRoot ?? ""}`
        : null;
      const cachedBundle = bundleCacheKey ? FILE_BUNDLE_CACHE.get(bundleCacheKey) : null;

      if (cachedBundle) {
        bundleInfo = cachedBundle.bundleInfo;
        instBundleInfo = cachedBundle.instBundleInfo;
        instSource = cachedBundle.instSource;
        preInstrumented = cachedBundle.preInstrumented;
        execSource = cachedBundle.execSource;
        execFilename = cachedBundle.execFilename;
        precompiled = true;
        extraTypeSources = cachedBundle.extraTypeSources;
      } else {
        const commonBundleOpts = {
          entryFile: file,
          // Preserve all exports when caching the bundle across multiple exports in the same file.
          exportName: canReuseBundle ? undefined : exportName,
          sourceText,
          repoRoot,
          platform,
          external: effectiveExternal,
          stubs,
          externalizeNodeModules: fastSweep && platform === "node",
        };
        if (instrumentWorkspace) {
          if (fastSweep) {
            // Fast sweep mode: instrument the entry file + its direct relative local helpers
            // (depth 1, max 6 files) so Go<->Node IPC stays tiny while still catching superlinear
            // loops inside sibling helpers.
            const resolvedRoot = repoRoot ? path.resolve(repoRoot) : detectRepoRoot(file);
            const absEntry = path.resolve(file);
            const relEntry = path.relative(resolvedRoot, absEntry).replaceAll("\\", "/");
            const entryAllowlist = new Set([relEntry]);
            const resolveDir = path.dirname(absEntry);
            const wsPkgs = discoverWorkspacePackages(resolvedRoot);
            const relImportRe = /(?:import|export)\s+[^'"]*?\s+from\s+['"](\.[^'"]+)['"]/g;
            let m;
            while ((m = relImportRe.exec(resolvedSource)) !== null && entryAllowlist.size < 7) {
              const dep = resolveWorkspaceSpecifier(m[1], resolveDir, {
                repoRoot: resolvedRoot,
                workspacePackages: wsPkgs,
                platform,
              });
              if (dep && !/(?:^|[\\/])node_modules(?:[\\/]|$)/.test(dep)) {
                entryAllowlist.add(path.relative(resolvedRoot, dep).replaceAll("\\", "/"));
              }
            }
            [bundleInfo, instBundleInfo] = await Promise.all([
              bundleSlice({ ...commonBundleOpts, instrumentWorkspace: false }),
              bundleSlice({
                ...commonBundleOpts,
                instrumentWorkspace: true,
                instrumentAllowlist: entryAllowlist,
              }),
            ]);
            instSource = instBundleInfo.bundledCode;
            preInstrumented = instBundleInfo.instrumented;
          } else {
            bundleInfo = await bundleSlice({ ...commonBundleOpts, instrumentWorkspace: false });
            // Extract only the workspace files that actually survived tree-shaking so dead barrel
            // re-exports are never AST-instrumented.
            let allowlist = null;
            const outKeys = Object.keys(bundleInfo.metafile?.outputs ?? {});
            if (outKeys.length > 0) {
              const outInputs = bundleInfo.metafile.outputs[outKeys[0]]?.inputs ?? {};
              const usedWs = new Set();
              for (const [relPath, info] of Object.entries(outInputs)) {
                const norm = relPath.replaceAll("\\", "/");
                if (info?.bytesInOutput > 0 && !/(?:^|\/)node_modules(?:\/|$)/.test(norm)) {
                  usedWs.add(norm);
                }
              }
              // Always include the entry file itself
              const relEntry = path
                .relative(bundleInfo.repoRoot, path.resolve(file))
                .replaceAll("\\", "/");
              usedWs.add(relEntry);
              if (usedWs.size > 0) allowlist = usedWs;
            }
            instBundleInfo = await bundleSlice({
              ...commonBundleOpts,
              instrumentWorkspace: true,
              instrumentAllowlist: allowlist,
            });
            instSource = instBundleInfo.bundledCode;
            preInstrumented = instBundleInfo.instrumented;
          }
        } else {
          bundleInfo = await bundleSlice({ ...commonBundleOpts, instrumentWorkspace: false });
          instSource = bundleInfo.bundledCode;
        }
        execSource = bundleInfo.bundledCode;
        execFilename = `bundle:${path.basename(file)}.cjs`;
        precompiled = true;
        extraTypeSources = collectImportedTypeSources(file, {
          repoRoot: bundleInfo.repoRoot,
          ...(fastSweep ? { maxDepth: 3, maxFiles: 64 } : {}),
        });

        if (bundleCacheKey) {
          if (FILE_BUNDLE_CACHE.size >= MAX_FILE_BUNDLE_CACHE) {
            const oldest = FILE_BUNDLE_CACHE.keys().next().value;
            if (oldest !== undefined) FILE_BUNDLE_CACHE.delete(oldest);
          }
          FILE_BUNDLE_CACHE.set(bundleCacheKey, {
            bundleInfo,
            instBundleInfo,
            instSource,
            preInstrumented,
            execSource,
            execFilename,
            extraTypeSources,
          });
        }
      }
    }

    inst = loadInstrumentedModule(instSource, execFilename, {
      mocks: instMocks,
      extraGlobals,
      ioBoundary: instIoBoundary,
      preInstrumented,
      resolveFrom: file ?? null,
    });
    raw = loadUninstrumentedModule(execSource, execFilename, {
      mocks: rawMocks,
      extraGlobals,
      precompiled,
      ioBoundary: rawIoBoundary,
      resolveFrom: file ?? null,
    });
  }

  const resolvedCheckerInferred =
    checkerInferred ??
    (useTypeChecker && file
      ? inferParameterSchemasWithChecker(file, exportName, { repoRoot })
      : null);
  const resolvedCheckerCtorInferred =
    checkerCtorInferred ??
    (useTypeChecker && file && exportName.includes(".")
      ? inferParameterSchemasWithChecker(file, `${exportName.split(".")[0]}.constructor`, {
          repoRoot,
        })
      : null);

  const resolveExportBinding = (modExports, name) => {
    if (modExports == null) return undefined;
    if (name === "default") {
      if (typeof modExports === "function") {
        return typeof modExports.default === "function" ? modExports.default : modExports;
      }
      return modExports.default;
    }
    return modExports[name];
  };

  exportName = typeof exportName === "string" && exportName.length > 0 ? exportName : "default";
  let instFn;
  let rawFn;
  if (exportName.includes(".")) {
    const dotIdx = exportName.indexOf(".");
    const className = exportName.slice(0, dotIdx);
    const methodName = exportName.slice(dotIdx + 1);
    const InstClass = resolveExportBinding(inst.exports, className);
    const RawClass = resolveExportBinding(raw, className);
    if (
      InstClass &&
      RawClass &&
      typeof InstClass === "object" &&
      typeof RawClass === "object" &&
      typeof InstClass[methodName] === "function" &&
      typeof RawClass[methodName] === "function"
    ) {
      instFn = InstClass[methodName].bind(InstClass);
      rawFn = RawClass[methodName].bind(RawClass);
    } else if (typeof InstClass !== "function" || typeof RawClass !== "function") {
      throw new Error(`Exported class "${className}" not found in ${resolvedFilename}`);
    } else if (
      Object.prototype.hasOwnProperty.call(InstClass, methodName) &&
      Object.prototype.hasOwnProperty.call(RawClass, methodName) &&
      typeof InstClass[methodName] === "function" &&
      typeof RawClass[methodName] === "function"
    ) {
      instFn = InstClass[methodName].bind(InstClass);
      rawFn = RawClass[methodName].bind(RawClass);
    } else {
      const constructWithBrowserFallback = () => {
        const makeArgs = (Ctor, ioBoundary) =>
          synthesizeConstructorArgs({
            sourceText: resolvedSource,
            filename: resolvedFilename,
            className,
            extraTypeSources,
            ioBoundary,
            Ctor,
            checkerInferred: resolvedCheckerCtorInferred,
          });
        try {
          const instCtorArgs = makeArgs(InstClass, instIoBoundary);
          const rawCtorArgs = makeArgs(RawClass, rawIoBoundary);
          return [new InstClass(...instCtorArgs), new RawClass(...rawCtorArgs)];
        } catch (ctorErr) {
          if (isMissingBrowserGlobalError(ctorErr)) {
            getSharedWorkspaceLoader(repoRoot ?? process.cwd()).ensureBrowserGlobals(
              resolvedFilename,
            );
            const instCtorArgs = makeArgs(InstClass, instIoBoundary);
            const rawCtorArgs = makeArgs(RawClass, rawIoBoundary);
            return [new InstClass(...instCtorArgs), new RawClass(...rawCtorArgs)];
          }
          // If direct construction fails (e.g. constructor validates an enum/store key or is
          // intended to be invoked via a static factory), try standard static factories.
          for (const factoryName of ["fromConfig", "create", "createDefault", "default", "from"]) {
            if (
              typeof InstClass[factoryName] === "function" &&
              typeof RawClass[factoryName] === "function"
            ) {
              const candidateArgs =
                factoryName === "fromConfig"
                  ? [[createConfigProxy(), {}], [createConfigProxy()]]
                  : [
                      [],
                      [createConfigProxy()],
                      [{ config: createConfigProxy(), logger: createLoggerProxy() }],
                    ];
              for (const args of candidateArgs) {
                try {
                  const instObj = InstClass[factoryName](...args);
                  const rawObj = RawClass[factoryName](...args);
                  if (
                    instObj &&
                    rawObj &&
                    typeof instObj.then !== "function" &&
                    typeof instObj[methodName] === "function" &&
                    typeof rawObj[methodName] === "function"
                  ) {
                    return [instObj, rawObj];
                  }
                } catch {
                  // Try next candidate factory / argument shape.
                }
              }
            }
          }
          if (allowConstructorFallback) {
            // Last-resort fallback: construct a prototype-backed instance with safe symbolic
            // defaults when the constructor validates external config/DB clients (e.g. OAuth
            // providers, Knex services) so we can still profile the target method body.
            const makeFallbackInstance = (Ctor, ioBoundary) => {
              const base = Object.create(Ctor.prototype);
              // Node's AsyncResource.prototype.runInAsyncScope reads internal async-id symbols
              // set only by `super()`. Calling it on an Object.create() fallback pushes NaN onto
              // the native async hook stack and aborts Node with FailWithCorruptedAsyncStack.
              if (typeof base.runInAsyncScope === "function") {
                base.runInAsyncScope = (fn, thisArg, ...args) => fn.apply(thisArg, args);
                base.asyncId = () => 1;
                base.triggerAsyncId = () => 1;
                base.emitDestroy = () => base;
              }
              const fallbackProps = {
                knex: ioBoundary?.createFluentDbProxy?.() ?? createConfigProxy(),
                schema: { collections: {}, relations: [] },
                accountability: null,
                config: createConfigProxy(),
                logger: createLoggerProxy(),
                collection: "items",
              };
              return new Proxy(base, {
                get(target, prop, receiver) {
                  if (prop in target) return Reflect.get(target, prop, receiver);
                  if (
                    typeof prop === "string" &&
                    Object.prototype.hasOwnProperty.call(fallbackProps, prop)
                  ) {
                    return fallbackProps[prop];
                  }
                  if (typeof prop === "symbol" || prop === "then") return undefined;
                  return createConfigProxy();
                },
                set(target, prop, value) {
                  target[prop] = value;
                  return true;
                },
              });
            };
            const instFallback = makeFallbackInstance(InstClass, instIoBoundary);
            const rawFallback = makeFallbackInstance(RawClass, rawIoBoundary);
            if (
              typeof instFallback[methodName] === "function" &&
              typeof rawFallback[methodName] === "function"
            ) {
              return [instFallback, rawFallback];
            }
          }
          throw ctorErr;
        }
      };
      const [instInstance, rawInstance] = constructWithBrowserFallback();
      if (
        methodName !== "init" &&
        typeof instInstance?.init === "function" &&
        typeof rawInstance?.init === "function"
      ) {
        const tryAutoInit = async (obj) => {
          let t;
          try {
            const r = obj.init();
            if (r && typeof r.then === "function") {
              r.catch(() => {});
              await Promise.race([
                r,
                new Promise((resolve) => {
                  t = setTimeout(resolve, 400);
                }),
              ]);
            }
          } catch {
            // Best-effort two-phase class initialization; ignore if init requires extra args.
          } finally {
            if (t) clearTimeout(t);
          }
        };
        await tryAutoInit(instInstance);
        await tryAutoInit(rawInstance);
      }
      if (
        typeof instInstance?.[methodName] !== "function" ||
        typeof rawInstance?.[methodName] !== "function"
      ) {
        throw new Error(
          `Method "${methodName}" not found on class "${className}" in ${resolvedFilename}`,
        );
      }
      instFn = instInstance[methodName].bind(instInstance);
      rawFn = rawInstance[methodName].bind(rawInstance);
    }
  } else {
    instFn = resolveExportBinding(inst.exports, exportName);
    rawFn = resolveExportBinding(raw, exportName);
  }
  if (typeof instFn !== "function" || typeof rawFn !== "function") {
    throw new Error(`Export "${exportName}" not found or not a function in ${resolvedFilename}`);
  }

  // For React Hooks (`useXxx`), wrap both instrumented and raw functions in a full
  // multi-render lifecycle (mount -> layout/passive effects + synchronous cascades -> re-render -> cleanup)
  // so hooks execute legitimately with real memo/effect/store semantics instead of throwing on null dispatcher.
  if (isHookTarget && instHookDispatcher && rawHookDispatcher) {
    const bareInstFn = instFn;
    const bareRawFn = rawFn;
    instFn = (...args) => instHookDispatcher.runLifecycle(bareInstFn, args, { rerenders: 1 });
    rawFn = (...args) => rawHookDispatcher.runLifecycle(bareRawFn, args, { rerenders: 1 });
  }

  // 0. Zero-hint automatic shape synthesis from ORIGINAL TypeScript source + imported type defs
  let synthesis = null;
  if (initialInput === undefined || scaleSymbolicInput === undefined || invoke === undefined) {
    synthesis = autoSynthesizeForFunction({
      sourceText: resolvedSource,
      filename: resolvedFilename,
      exportName,
      rawFn,
      inst,
      instFn,
      extraTypeSources,
      ioBoundary: instIoBoundary,
      checkerInferred: resolvedCheckerInferred,
    });
  }

  const resolvedInitialInput = initialInput !== undefined ? initialInput : synthesis.initialInput;
  const resolvedInvoke = invoke ?? synthesis.invoke;
  const resolvedScale = scaleSymbolicInput ?? synthesis.scaleInput;
  const resolvedVariants = schemaHint?.variants ?? synthesis?.seedVariants ?? [];
  const resolvedSchemaHint = {
    ...schemaHint,
    variants: resolvedVariants,
    paramNames: schemaHint?.paramNames ?? synthesis?.paramNames ?? [],
    bodyHints: schemaHint?.bodyHints ?? synthesis?.bodyHints ?? null,
  };

  // Filter bodyRegexes to those belonging to exportName or module helpers (exclude unrelated exports)
  const targetFnShortName = exportName.includes(".") ? exportName.split(".").pop() : exportName;
  const relevantBodyRegexes = (inst.bodyRegexes ?? []).filter(
    (r) =>
      !r.fnName || r.fnName === exportName || r.fnName === targetFnShortName || !(r.fnName in raw),
  );

  // 1. Concolic search (async-aware) from trivial seed (plus any synthesized or explicit variants)
  // In fastSweep mode, keep maxSteps (e.g. 20) intact for targets that keep discovering new
  // branches or higher cost, but early-stop after 4 consecutive candidate evaluations with
  // zero new branch outcomes and zero cost gain.
  const EMPTY_STALL_TRACE = {
    branches: [],
    totalLoops: 0,
    totalCalls: 0,
    totalAwaits: 0,
    totalIoOps: 0,
    maxClockMs: 0,
    maxSerialDepth: 0,
    parallelBatches: 0,
    fnSelfUnits: new Map(),
    fnCalls: new Map(),
  };
  const baseMutator = makeGenericMutator(inst.branchMeta, resolvedSchemaHint);
  let earlyStopped = false;
  let stallEvalCalls = 0;
  let stallPairHadProgress = false;
  let consecutiveNoGainEvals = 0;
  let maxSeenTraceCost = -1;
  let hasSeenOkEval = false;
  const seenBranchOutcomes = new Set();
  const concolicStartMs = performance.now();
  const FAST_SWEEP_CONCOLIC_BUDGET_MS = 200;

  const guardedMutator = fastSweep
    ? (input, branchId, wantTaken) => (earlyStopped ? [] : baseMutator(input, branchId, wantTaken))
    : baseMutator;

  const search = await concolicSearchAsync(
    async (inp) => {
      if (fastSweep && earlyStopped) {
        return { trace: EMPTY_STALL_TRACE, ok: false, error: null, durationMs: 0 };
      }
      inst.resetTrace();
      const t0 = performance.now();
      let ok = true;
      let error = null;
      try {
        const ret = resolvedInvoke(instFn, inp);
        if (safeIsThenable(ret)) {
          if (fastSweep) {
            let evalTimer;
            const evalCap = new Promise((_, reject) => {
              evalTimer = setTimeout(
                () => reject(new Error("SYM_UNSETTLED_PROMISE: target awaits external event")),
                500,
              );
            });
            try {
              await Promise.race([ret, evalCap]);
            } finally {
              clearTimeout(evalTimer);
            }
          } else {
            await ret;
          }
        }
      } catch (e) {
        ok = false;
        error = safeErrorMessage(e);
      }
      if (fastSweep) {
        if (ok) hasSeenOkEval = true;
        if (error && isUnboundedExecutionError(error)) {
          earlyStopped = true;
        }
        const tr = inst.trace;
        const cost =
          tr.totalLoops * 10 +
          tr.totalCalls * 2 +
          tr.branches.length +
          (tr.totalIoOps ?? 0) * 20 +
          Math.round(tr.maxClockMs ?? 0);
        if (cost > maxSeenTraceCost) {
          maxSeenTraceCost = cost;
          stallPairHadProgress = true;
        }
        for (let i = 0; i < tr.branches.length; i++) {
          const b = tr.branches[i];
          const key = `${b.id}:${b.taken ? 1 : 0}`;
          if (!seenBranchOutcomes.has(key)) {
            seenBranchOutcomes.add(key);
            stallPairHadProgress = true;
          }
        }
        stallEvalCalls++;
        // concolicSearchAsync evaluates each candidate twice (1st call + steady-state 2nd call).
        if (stallEvalCalls % 2 === 0) {
          if (stallPairHadProgress) {
            consecutiveNoGainEvals = 0;
          } else {
            consecutiveNoGainEvals++;
            if (hasSeenOkEval && consecutiveNoGainEvals >= 4) {
              earlyStopped = true;
            }
          }
          if (
            !earlyStopped &&
            hasSeenOkEval &&
            performance.now() - concolicStartMs >= FAST_SWEEP_CONCOLIC_BUDGET_MS
          ) {
            earlyStopped = true;
          }
          stallPairHadProgress = false;
        }
      }
      return { trace: inst.trace, ok, error, durationMs: performance.now() - t0 };
    },
    {
      initialInput: resolvedInitialInput,
      seedVariants: resolvedVariants,
      mutateFromBranch: guardedMutator,
      branchMeta: inst.branchMeta,
      bodyRegexes: relevantBodyRegexes,
      schemaHint: resolvedSchemaHint,
      maxSteps,
    },
  );

  const bundleSummary = vmLoadInfo
    ? {
        bundled: false,
        vmLoader: true,
        moduleCount: vmLoadInfo.loadedFiles?.length ?? 1,
        repoRoot: vmLoadInfo.repoRoot,
        selectiveInstrumentation: true,
        instrumentedFileCount: vmLoadInfo.instrumentedFiles?.length ?? 1,
      }
    : bundleInfo
      ? {
          bundled: true,
          moduleCount: bundleInfo.moduleCount,
          bundledLoc: bundleInfo.bundledLoc,
          inputFiles: bundleInfo.inputFiles,
          repoRoot: bundleInfo.repoRoot,
          selectiveInstrumentation: Boolean(instBundleInfo?.instrumented),
          ...(instBundleInfo?.instrumented
            ? {
                instrumentedFileCount: instBundleInfo.instrumented.instrumentedFileCount,
                skippedNodeModulesCount: instBundleInfo.instrumented.skippedNodeModulesCount,
                instrumentationMs: instBundleInfo.instrumented.instrumentationMs,
              }
            : {}),
        }
      : {
          bundled: false,
          moduleCount: 1,
        };

  const synthesisSummary = synthesis
    ? {
        autoSynthesized: true,
        paramCount: synthesis.paramCount,
        paramNames: synthesis.paramNames,
        seedVariantsCount: synthesis.seedVariants.length,
        asyncClientParams: synthesis.asyncClientParams ?? [],
      }
    : { autoSynthesized: false };

  return {
    resolvedFilename,
    execFilename,
    bundleInfo,
    bundleSummary,
    synthesisSummary,
    inst,
    instFn,
    rawFn,
    instHookDispatcher,
    rawHookDispatcher,
    instIoBoundary,
    rawIoBoundary,
    resolvedInitialInput,
    resolvedInvoke,
    resolvedScale,
    search,
  };
}

async function quickMeasurePerCallMs(fn, minDurationMs = 5, { allowThrow = false } = {}) {
  const runOnce = async (capMsg) => {
    let ret;
    try {
      ret = fn();
    } catch (err) {
      const msg = safeErrorMessage(err);
      if (allowThrow || !isUnboundedExecutionError(msg)) {
        return;
      }
      throw err;
    }
    if (safeIsThenable(ret)) {
      let timer;
      const cap = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(capMsg)), 800);
      });
      try {
        await Promise.race([ret, cap]);
      } catch (err) {
        const msg = safeErrorMessage(err);
        if (msg.includes("SYM_UNSETTLED_PROMISE")) return "unsettled";
        if (allowThrow || !msg.includes("SYM_LOOP_LIMIT")) return;
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
  };
  const warmupStatus = await runOnce("SYM_UNSETTLED_PROMISE: warmup call awaited external event");
  if (warmupStatus === "unsettled") return { perCallMs: 0, iters: 0 };
  let iters = 0;
  const start = performance.now();
  let elapsed = 0;
  while (elapsed < minDurationMs && iters < 2000) {
    const stepStatus = await runOnce(
      "SYM_UNSETTLED_PROMISE: calibration call awaited external event",
    );
    if (stepStatus === "unsettled") break;
    iters++;
    elapsed = performance.now() - start;
  }
  return { perCallMs: iters > 0 ? elapsed / iters : 0, iters };
}

async function projectSinglePath({
  prepared,
  templateInput,
  smallNs,
  largeN,
  calibrationDurationMs,
  samplingIntervalUs,
  fastSweep = false,
  allowConstructorFallback = true,
}) {
  const {
    inst,
    instFn,
    rawFn,
    instHookDispatcher,
    rawHookDispatcher,
    instIoBoundary,
    rawIoBoundary,
    resolvedInvoke,
    resolvedScale,
    bundleInfo,
    execFilename,
  } = prepared;

  // 2. Parametric scaling at small N -> per-function alpha_f + global alpha + I/O wall-time scaling
  const allPathsThrew = Boolean(prepared.search?.best && prepared.search.best.ok === false);
  const scaling = await measureParametricScalingAsync({
    inst,
    instFn,
    invoke: resolvedInvoke,
    templateInput,
    scaleSymbolicInput: resolvedScale,
    smallNs,
    allowThrow: allPathsThrew,
  });

  const hasConsumableStream = (val, depth = 0) => {
    if (!val || typeof val !== "object" || depth > 4) return false;
    if (
      (typeof ReadableStream === "function" && val instanceof ReadableStream) ||
      (typeof Response === "function" && val instanceof Response) ||
      (typeof Request === "function" && val instanceof Request)
    ) {
      return true;
    }
    if (Array.isArray(val)) {
      return val.some((item) => hasConsumableStream(item, depth + 1));
    }
    if (Array.isArray(val.args)) {
      return val.args.some((item) => hasConsumableStream(item, depth + 1));
    }
    if (Array.isArray(val.items)) {
      return val.items.some((item) => hasConsumableStream(item, depth + 1));
    }
    return false;
  };

  // 3. Calibration at calN on the uninstrumented target
  if (instIoBoundary) {
    instIoBoundary.attachClockBridge(null);
  }
  const templateHitLoopLimit = Boolean(
    prepared.search?.best?.error && isUnboundedExecutionError(String(prepared.search.best.error)),
  );
  const calN = scaling.hitLoopLimit
    ? (scaling.lastSafeN ?? smallNs[0])
    : smallNs[smallNs.length - 1];
  const useTemplateForCal = Boolean(
    scaling.fallbackToBatch || (scaling.hitLoopLimit && scaling.lastSafeN == null),
  );
  if (templateHitLoopLimit || (scaling.hitLoopLimit && scaling.lastSafeN == null)) {
    const defaultLargeN = typeof largeN === "number" ? largeN : 500;
    const quickIo = computeIoWallTimeModel({
      ioPoints: scaling.ioPoints,
      calN,
      largeN: defaultLargeN,
      calCpuMs: 0,
      predictedCpuMs: 0,
    });
    if (instIoBoundary) {
      instIoBoundary.attachClockBridge(inst.clockBridge);
    }
    return {
      scaling,
      calN,
      calProfile: {
        perCallMs: 0,
        iters: 0,
        totalHits: 0,
        hotspots: [],
        profile: null,
      },
      projection: {
        predictedLargeMs: 0,
        effectiveScale: 1,
        hotspots: [],
        frameScales: {},
        cpuProfile: null,
      },
      ioBreakdown: quickIo,
      effectiveLargeN: defaultLargeN,
      largeNRec: null,
    };
  }
  const calInput = useTemplateForCal ? templateInput : resolvedScale(templateInput, calN);
  const rawInvokeCal = hasConsumableStream(calInput)
    ? () =>
        resolvedInvoke(
          rawFn,
          useTemplateForCal ? templateInput : resolvedScale(templateInput, calN),
        )
    : () => resolvedInvoke(rawFn, calInput);
  const invokeCal = allPathsThrew
    ? () => {
        try {
          const r = rawInvokeCal();
          if (safeIsThenable(r)) {
            return r.catch(() => undefined);
          }
          return r;
        } catch {
          return undefined;
        }
      }
    : rawInvokeCal;

  if (fastSweep) {
    // Stage 1: cheap ~3ms wall-clock probe without node:inspector overhead.
    // Only escalate to full V8 CPU profiling if the target is superlinear, a serial waterfall, or slow.
    const quick = await quickMeasurePerCallMs(invokeCal, 3, { allowThrow: allPathsThrew });
    const defaultLargeN = typeof largeN === "number" ? largeN : 500;
    const scaleFactor =
      calN > 0 ? Math.pow(defaultLargeN / calN, Math.max(0, scaling.globalAlpha)) : 1;
    const estCpuMs = quick.perCallMs * scaleFactor;
    const quickIo = computeIoWallTimeModel({
      ioPoints: scaling.ioPoints,
      calN,
      largeN: defaultLargeN,
      calCpuMs: quick.perCallMs,
      predictedCpuMs: estCpuMs,
    });
    const isRealWaterfall =
      quickIo.ioPattern === "serial-waterfall" &&
      Number(quickIo.ioAlpha ?? 0) >= 0.8 &&
      Number(quickIo.serialAwaitDepth ?? 0) >= 4;
    const needsFullV8 =
      !allPathsThrew && (scaling.globalAlpha >= 1.3 || isRealWaterfall || estCpuMs >= 35);

    if (!needsFullV8) {
      if (instIoBoundary) {
        instIoBoundary.attachClockBridge(inst.clockBridge);
      }
      return {
        scaling,
        calN,
        calProfile: {
          perCallMs: quick.perCallMs,
          iters: quick.iters,
          totalHits: 0,
          hotspots: [],
          profile: null,
        },
        projection: {
          predictedLargeMs: estCpuMs,
          effectiveScale: scaleFactor,
          hotspots: [],
          frameScales: {},
          cpuProfile: null,
        },
        ioBreakdown: quickIo,
        effectiveLargeN: defaultLargeN,
        largeNRec: null,
      };
    }
  }

  const calProfile = await captureRealV8Profile(invokeCal, {
    minDurationMs: fastSweep ? Math.min(calibrationDurationMs, 25) : calibrationDurationMs,
    samplingIntervalUs,
  });
  if (instIoBoundary) {
    instIoBoundary.attachClockBridge(inst.clockBridge);
  }

  // 4. Adaptive largeN crossover recommendation + frame-level V8 projection
  const largeNRec = recommendLargeN({
    globalAlpha: scaling.globalAlpha,
    calN,
    defaultLargeN: typeof largeN === "number" ? largeN : 500,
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
    sourceMapMapper: bundleInfo?.mapper ?? null,
    bundleUrl: bundleInfo ? execFilename : null,
  });

  // 5. Combined CPU + I/O Wall-Time Model
  const ioBreakdown = computeIoWallTimeModel({
    ioPoints: scaling.ioPoints,
    calN,
    largeN: effectiveLargeN,
    calCpuMs: calProfile.perCallMs,
    predictedCpuMs: projection.predictedLargeMs,
  });

  return { scaling, calN, calProfile, projection, ioBreakdown, effectiveLargeN, largeNRec };
}

/**
 * Full hybrid symbolic + V8 frame-level profiling pipeline (sync + async + I/O boundaries):
 * 0. (Zero-hint) If `initialInput`, `scaleSymbolicInput`, or `invoke` are omitted,
 *    automatically infer parameter schemas via TypeScript AST + recursive Proxy probing
 *    (including auto-binding symbolic I/O proxies for async client interfaces)
 *    and synthesize initial seeds, correlated variants, and a generic parametric scaler.
 * 1. Concolic search (with &&/|| branch decomposition, async/await tracking, & steady-state cost)
 *    to discover the worst-case feasible path and its symbolic input template.
 * 2. Parametric scaling at `smallNs` on the instrumented module to fit global and per-function
 *    CPU scaling exponents (alpha_f) AND I/O wall-time scaling (serial waterfall vs Promise.all).
 * 3. Single tiny real `node:inspector` V8 CPU profile at `calN = smallNs[smallNs.length - 1]`
 *    on the uninstrumented target function using the concolically synthesized input.
 * 4. Per-frame projection of every V8 profile frame (including native/builtin frames) to `largeN`,
 *    plus combined CPU + I/O wall-time projection (`ioBreakdown`), emitting a Chrome DevTools
 *    `.cpuprofile` JSON object + structured report.
 */
export async function profileTarget({
  file,
  sourceText,
  filename,
  exportName = "default",
  mocks = {},
  extraGlobals = {},
  ioBoundary = "auto",
  bundle = "auto",
  instrumentWorkspace = true,
  reuseFileBundle = false,
  fastSweep = false,
  allowConstructorFallback = true,
  repoRoot,
  platform = "node",
  external = [],
  stubs = {},
  initialInput,
  invoke,
  scaleSymbolicInput,
  smallNs = [16, 32, 64],
  largeN = 500,
  schemaHint,
  maxSteps = 40,
  calibrationDurationMs = 80,
  samplingIntervalUs = 50,
  checkerInferred = null,
  checkerCtorInferred = null,
  useTypeChecker = false,
  detectors = false,
}) {
  const prepared = await prepareAndSearchTarget({
    file,
    sourceText,
    filename,
    exportName,
    mocks,
    checkerInferred,
    checkerCtorInferred,
    useTypeChecker,
    extraGlobals,
    ioBoundary,
    bundle,
    instrumentWorkspace,
    reuseFileBundle,
    fastSweep,
    allowConstructorFallback,
    repoRoot,
    platform,
    external,
    stubs,
    initialInput,
    invoke,
    scaleSymbolicInput,
    schemaHint,
    maxSteps,
  });

  const { search, resolvedInitialInput, resolvedFilename, bundleSummary, synthesisSummary } =
    prepared;
  const bestInput = search.best ? search.best.input : resolvedInitialInput;

  try {
    const { scaling, calN, calProfile, projection, ioBreakdown, effectiveLargeN, largeNRec } =
      await (async () => {
        try {
          return await projectSinglePath({
            prepared,
            templateInput: bestInput,
            smallNs,
            largeN,
            calibrationDurationMs,
            samplingIntervalUs,
            fastSweep,
          });
        } catch (err) {
          if (isMissingBrowserGlobalError(err)) {
            getSharedWorkspaceLoader(repoRoot ?? process.cwd()).ensureBrowserGlobals(
              resolvedFilename,
            );
            return await projectSinglePath({
              prepared,
              templateInput: bestInput,
              smallNs,
              largeN,
              calibrationDurationMs,
              samplingIntervalUs,
              fastSweep,
            });
          }
          throw err;
        }
      })();

    const seedCost = search.discovered[0]?.cost ?? 0;
    const bestCost = search.best?.cost ?? 0;
    let singleCallIoOps = [];
    if (detectors && prepared.instFn && prepared.instIoBoundary?.getStats) {
      const beforeOps = prepared.instIoBoundary.getStats().ops.length;
      try {
        const ret = prepared.resolvedInvoke(prepared.instFn, bestInput);
        if (ret && typeof ret.then === "function") await ret;
        singleCallIoOps = prepared.instIoBoundary.getStats().ops.slice(beforeOps);
      } catch {
        singleCallIoOps = [];
      }
    }
    const detectorFindings = detectors
      ? await runSymbolicDetectors({
          rawFn: prepared.rawFn,
          invoke: prepared.resolvedInvoke,
          scaleInput: prepared.resolvedScale,
          bestInput,
          ioOps: singleCallIoOps,
        })
      : [];

    return {
      filename: resolvedFilename,
      exportName,
      bundle: bundleSummary,
      synthesis: synthesisSummary,
      ...(detectorFindings.length > 0 ? { detectorFindings } : {}),
      concolic: {
        pathsExplored: search.discovered.length,
        solverSolved: search.solverSolved ?? 0,
        unsatPruned: search.unsatPruned ?? 0,
        seedCost,
        bestCost,
        slowPathGain: seedCost > 0 ? +(bestCost / seedCost).toFixed(1) : 0,
        bestInput,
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
        predictedCpuMs: ioBreakdown.predictedCpuMs,
        predictedIoWallMs: ioBreakdown.predictedIoWallMs,
        predictedTotalWallMs: ioBreakdown.predictedTotalWallMs,
        wallAlpha: ioBreakdown.wallAlpha,
        effectiveScale: projection.effectiveScale,
        hotspots: projection.hotspots,
        frameScales: projection.frameScales,
      },
      ioBreakdown,
      ...(prepared.instHookDispatcher
        ? { hookDiagnostics: prepared.instHookDispatcher.getStats() }
        : {}),
      cpuProfile: projection.cpuProfile,
    };
  } finally {
    prepared.instIoBoundary?.abortAll?.();
    prepared.rawIoBoundary?.abortAll?.();
  }
}

/**
 * Multi-path mixed-workload profiling pipeline:
 * 1. Runs concolic search once to discover distinct feasible path classes (e.g. `fast`, `typical`, `worst`).
 * 2. Projects each selected path class independently to `largeN` via parametric scaling + V8 calibration.
 * 3. Composes all projected per-path `.cpuprofile`s into a single Chrome DevTools `.cpuprofile`
 *    weighted by `pathWeights` (default `{ fast: 0.6, typical: 0.3, worst: 0.1 }`).
 */
export async function profileMultiPath({
  file,
  sourceText,
  filename,
  exportName = "default",
  mocks = {},
  extraGlobals = {},
  ioBoundary = "auto",
  bundle = "auto",
  instrumentWorkspace = true,
  repoRoot,
  platform = "node",
  external = [],
  stubs = {},
  initialInput,
  invoke,
  scaleSymbolicInput,
  smallNs = [16, 32, 64],
  largeN = 500,
  schemaHint,
  maxSteps = 40,
  calibrationDurationMs = 60,
  samplingIntervalUs = 50,
  pathWeights = { fast: 0.6, typical: 0.3, worst: 0.1 },
  targetTotalSamples,
}) {
  const prepared = await prepareAndSearchTarget({
    file,
    sourceText,
    filename,
    exportName,
    mocks,
    extraGlobals,
    ioBoundary,
    bundle,
    instrumentWorkspace,
    repoRoot,
    platform,
    external,
    stubs,
    initialInput,
    invoke,
    scaleSymbolicInput,
    schemaHint,
    maxSteps,
  });

  const {
    search,
    resolvedInitialInput,
    resolvedFilename,
    bundleSummary,
    synthesisSummary,
    inst,
    instFn,
    resolvedInvoke,
    resolvedScale,
  } = prepared;
  const okPaths = search.discovered.filter((r) => r.ok);
  const errorPaths = search.discovered.filter((r) => !r.ok);
  const pool = okPaths.length > 0 ? okPaths : search.discovered;

  // Evaluate every discovered path at a common non-trivial reference size `refN = smallNs[0]`
  // so degenerate empty-collection inputs (e.g. slow path with `items = []`) are accurately
  // ranked and deduplicated by their true scaled behavior rather than N=0 cost!
  const refN = smallNs[0] ?? 16;
  const scaledPoolBySig = new Map();
  for (const rec of pool) {
    let refCost = rec.cost;
    let refSig = rec.pathSig ?? "seed";
    let refOk = rec.ok;
    try {
      const scaledInp = resolvedScale(rec.input, refN);
      inst.resetTrace();
      const ret = resolvedInvoke(instFn, scaledInp);
      if (ret && typeof ret.then === "function") {
        await ret;
      }
      const tr = inst.trace;
      refCost =
        tr.totalLoops * 10 +
        tr.totalCalls * 2 +
        tr.branches.length +
        (tr.totalIoOps ?? 0) * 20 +
        Math.round(tr.maxClockMs ?? 0);
      refSig = tr.branches.map((b) => `${b.id}:${b.taken ? 1 : 0}`).join(",") || refSig;
    } catch {
      refOk = false;
    }
    if (!refOk) continue;
    const prev = scaledPoolBySig.get(refSig);
    if (!prev || refCost > prev.refCost) {
      scaledPoolBySig.set(refSig, { ...rec, refCost, refSig });
    }
  }

  const sorted =
    scaledPoolBySig.size > 0
      ? [...scaledPoolBySig.values()].toSorted((a, b) => a.refCost - b.refCost)
      : [...pool]
          .toSorted((a, b) => a.cost - b.cost)
          .map((r) =>
            Object.assign(r, {
              refCost: r.cost,
              refSig: r.pathSig,
            }),
          );

  function pickRecordForClass(cls) {
    if (sorted.length === 0) {
      return {
        input: resolvedInitialInput,
        cost: 0,
        refCost: 0,
        pathSig: "seed",
        refSig: "seed",
        ok: true,
      };
    }
    if (cls === "fast" || cls === "best" || cls === "min") {
      return sorted[0];
    }
    if (cls === "worst" || cls === "slow" || cls === "max") {
      return sorted[sorted.length - 1];
    }
    if (cls === "typical" || cls === "median") {
      return sorted[Math.floor((sorted.length - 1) / 2)];
    }
    if (cls === "error") {
      return errorPaths[0] ?? sorted[0];
    }
    return sorted[sorted.length - 1];
  }

  // Deduplicate selected paths by refSig, merging weights if multiple classes map to the same path
  const selectedBySig = new Map();
  for (const [cls, weight] of Object.entries(pathWeights ?? {})) {
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0) continue;
    const rec = pickRecordForClass(cls);
    const sig = rec.refSig ?? rec.pathSig ?? cls;
    if (selectedBySig.has(sig)) {
      const existing = selectedBySig.get(sig);
      existing.weight += weight;
      existing.labels.push(cls);
    } else {
      selectedBySig.set(sig, {
        label: cls,
        labels: [cls],
        weight,
        record: rec,
      });
    }
  }

  const selectedList = [...selectedBySig.values()];
  const totalW = selectedList.reduce((acc, s) => acc + s.weight, 0) || 1;

  const projectedPaths = [];
  const composeEntries = [];
  let predictedTotalWallMs = 0;

  let resolvedLargeN = typeof largeN === "number" ? largeN : 500;
  for (const sel of selectedList) {
    const normW = sel.weight / totalW;
    const { scaling, calN, calProfile, projection, ioBreakdown, effectiveLargeN } =
      await projectSinglePath({
        prepared,
        templateInput: sel.record.input,
        smallNs,
        largeN,
        calibrationDurationMs,
        samplingIntervalUs,
      });
    resolvedLargeN = Math.max(resolvedLargeN, effectiveLargeN);

    const label = sel.labels.join("+");
    predictedTotalWallMs += normW * ioBreakdown.predictedTotalWallMs;

    projectedPaths.push({
      label,
      weight: +normW.toFixed(4),
      symbolicCost: sel.record.cost,
      pathSig: sel.record.pathSig,
      globalAlpha: scaling.globalAlpha,
      calN,
      calPerCallMs: calProfile.perCallMs,
      predictedLargeMs: projection.predictedLargeMs,
      predictedTotalWallMs: ioBreakdown.predictedTotalWallMs,
      hotspots: projection.hotspots,
      ioBreakdown,
      cpuProfile: projection.cpuProfile,
    });

    composeEntries.push({
      label,
      weight: normW,
      profile: projection.cpuProfile,
      predictedMs: projection.predictedLargeMs,
      meta: {
        symbolicCost: sel.record.cost,
        globalAlpha: scaling.globalAlpha,
        predictedTotalWallMs: ioBreakdown.predictedTotalWallMs,
      },
    });
  }

  const composed = composeProfiles(composeEntries, { targetTotalSamples });
  const seedCost = search.discovered[0]?.cost ?? 0;
  const bestCost = search.best?.cost ?? 0;

  return {
    filename: resolvedFilename,
    exportName,
    bundle: bundleSummary,
    synthesis: synthesisSummary,
    concolic: {
      pathsExplored: search.discovered.length,
      solverSolved: search.solverSolved ?? 0,
      unsatPruned: search.unsatPruned ?? 0,
      seedCost,
      bestCost,
      slowPathGain: seedCost > 0 ? +(bestCost / seedCost).toFixed(1) : 0,
    },
    largeN: resolvedLargeN,
    predictedTotalMs: composed.predictedTotalMs,
    predictedTotalWallMs: +predictedTotalWallMs.toFixed(4),
    hotspots: composed.hotspots,
    paths: projectedPaths,
    composed,
    cpuProfile: composed.cpuProfile,
  };
}

import {
  SYMBOLIC_DETECTOR_RULES,
  detectAllocationAmplification,
  detectDuplicateIo,
  detectEventLoopBlocking,
  detectMonotonicHeapRetention,
  detectOutputDisproportionateWork,
  detectPostAbortWork,
  detectSlowPathCliff,
  detectSubscriberFanout,
  detectUnamortizedRepeatCost,
  detectV8DeoptIcThrash,
  runSymbolicDetectors,
} from "./symbolic-detectors.mjs";

export {
  SYMBOLIC_DETECTOR_RULES,
  detectAllocationAmplification,
  detectDuplicateIo,
  detectEventLoopBlocking,
  detectMonotonicHeapRetention,
  detectOutputDisproportionateWork,
  detectPostAbortWork,
  detectSlowPathCliff,
  detectSubscriberFanout,
  detectUnamortizedRepeatCost,
  detectV8DeoptIcThrash,
  runSymbolicDetectors,
};
