import fs from "node:fs";
import path from "node:path";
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
  collectImportedTypeSources,
  createSourceMapMapper,
  detectRepoRoot,
  discoverWorkspacePackages,
  getAstCacheStats,
  hasLocalOrWorkspaceImports,
  resolveWorkspaceSpecifier,
} from "./slice-bundler.mjs";
import {
  IO_PROMISE_META,
  computeIoWallTimeModel,
  createFluentDbProxy,
  createIoBoundary,
  createLoggerProxy,
  createSymbolicClientProxy,
  detectAsyncOrIoSource,
} from "./io-boundary.mjs";
import { composeProfiles } from "./profile-composer.mjs";
import {
  bundleReactSlice,
  createBrowserGlobals,
  profileReactComponent,
} from "./react-harness.mjs";
import {
  createReactHookDispatcher,
  createReactHookMock,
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
  collectImportedTypeSources,
  createSourceMapMapper,
  detectRepoRoot,
  discoverWorkspacePackages,
  getAstCacheStats,
  hasLocalOrWorkspaceImports,
  resolveWorkspaceSpecifier,
  IO_PROMISE_META,
  computeIoWallTimeModel,
  createFluentDbProxy,
  createIoBoundary,
  createLoggerProxy,
  createSymbolicClientProxy,
  detectAsyncOrIoSource,
  composeProfiles,
  bundleReactSlice,
  createBrowserGlobals,
  profileReactComponent,
  createReactHookDispatcher,
  createReactHookMock,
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

async function prepareAndSearchTarget({
  file,
  sourceText,
  filename,
  exportName,
  mocks = {},
  extraGlobals = {},
  ioBoundary = "auto",
  bundle = "auto",
  instrumentWorkspace = true,
  reuseFileBundle = false,
  fastSweep = false,
  repoRoot,
  platform = "node",
  external = [],
  stubs = {},
  initialInput,
  invoke,
  scaleSymbolicInput,
  schemaHint,
  maxSteps = 40,
}) {
  const resolvedSource =
    sourceText !== undefined ? sourceText : file ? fs.readFileSync(file, "utf8") : undefined;
  if (typeof resolvedSource !== "string") {
    throw new Error("profileTarget requires either `sourceText` or `file`");
  }
  const resolvedFilename = filename ?? (file ? path.basename(file) : "target.ts");

  const hasMocks = mocks && Object.keys(mocks).length > 0;
  const isHookTarget = isReactHookName(exportName) && !(mocks && "react" in mocks);
  const instHookDispatcher = isHookTarget ? createReactHookDispatcher() : null;
  const rawHookDispatcher = isHookTarget ? createReactHookDispatcher() : null;
  const effectiveExternal = isHookTarget
    ? [...new Set([...external, "react"])]
    : external;
  const shouldBundle =
    bundle === true ||
    (bundle === "auto" &&
      Boolean(file) &&
      !hasMocks &&
      hasLocalOrWorkspaceImports(resolvedSource, resolvedFilename));

  let bundleInfo = null;
  let instBundleInfo = null;
  let execSource = resolvedSource;
  let instSource = resolvedSource;
  let execFilename = resolvedFilename;
  let precompiled = false;
  let preInstrumented = null;
  let extraTypeSources = [];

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
            const relEntry = path.relative(bundleInfo.repoRoot, path.resolve(file)).replaceAll("\\", "/");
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
  } else if (ioBoundary === "auto" && detectAsyncOrIoSource(resolvedSource)) {
    instIoBoundary = createIoBoundary();
    rawIoBoundary = createIoBoundary();
  }

  const instMocks = isHookTarget
    ? { ...mocks, react: createReactHookMock(instHookDispatcher, file) }
    : mocks;
  const rawMocks = isHookTarget
    ? { ...mocks, react: createReactHookMock(rawHookDispatcher, file) }
    : mocks;

  const inst = loadInstrumentedModule(instSource, execFilename, {
    mocks: instMocks,
    extraGlobals,
    ioBoundary: instIoBoundary,
    preInstrumented,
    resolveFrom: file ?? null,
  });
  const raw = loadUninstrumentedModule(execSource, execFilename, {
    mocks: rawMocks,
    extraGlobals,
    precompiled,
    ioBoundary: rawIoBoundary,
    resolveFrom: file ?? null,
  });

  let instFn;
  let rawFn;
  if (exportName.includes(".")) {
    const dotIdx = exportName.indexOf(".");
    const className = exportName.slice(0, dotIdx);
    const methodName = exportName.slice(dotIdx + 1);
    const InstClass = inst.exports[className];
    const RawClass = raw[className];
    if (typeof InstClass !== "function" || typeof RawClass !== "function") {
      throw new Error(`Exported class "${className}" not found in ${resolvedFilename}`);
    }
    if (typeof InstClass[methodName] === "function" && typeof RawClass[methodName] === "function") {
      instFn = InstClass[methodName].bind(InstClass);
      rawFn = RawClass[methodName].bind(RawClass);
    } else {
      const instCtorArgs = synthesizeConstructorArgs({
        sourceText: resolvedSource,
        filename: resolvedFilename,
        className,
        extraTypeSources,
        ioBoundary: instIoBoundary,
      });
      const rawCtorArgs = synthesizeConstructorArgs({
        sourceText: resolvedSource,
        filename: resolvedFilename,
        className,
        extraTypeSources,
        ioBoundary: rawIoBoundary,
      });
      const instInstance = new InstClass(...instCtorArgs);
      const rawInstance = new RawClass(...rawCtorArgs);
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
    instFn = inst.exports[exportName];
    rawFn = raw[exportName];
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
  if (
    initialInput === undefined ||
    scaleSymbolicInput === undefined ||
    invoke === undefined
  ) {
    synthesis = autoSynthesizeForFunction({
      sourceText: resolvedSource,
      filename: resolvedFilename,
      exportName,
      rawFn,
      inst,
      instFn,
      extraTypeSources,
      ioBoundary: instIoBoundary,
    });
  }

  const resolvedInitialInput =
    initialInput !== undefined ? initialInput : synthesis.initialInput;
  const resolvedInvoke = invoke ?? synthesis.invoke;
  const resolvedScale = scaleSymbolicInput ?? synthesis.scaleInput;
  const resolvedVariants = schemaHint?.variants ?? synthesis?.seedVariants ?? [];
  const resolvedSchemaHint = {
    ...(schemaHint ?? {}),
    variants: resolvedVariants,
    paramNames: schemaHint?.paramNames ?? synthesis?.paramNames ?? [],
    bodyHints: schemaHint?.bodyHints ?? synthesis?.bodyHints ?? null,
  };

  // Filter bodyRegexes to those belonging to exportName or module helpers (exclude unrelated exports)
  const targetFnShortName = exportName.includes(".") ? exportName.split(".").pop() : exportName;
  const relevantBodyRegexes = (inst.bodyRegexes ?? []).filter(
    (r) =>
      !r.fnName ||
      r.fnName === exportName ||
      r.fnName === targetFnShortName ||
      !(r.fnName in raw),
  );

  // 1. Concolic search (async-aware) from trivial seed (plus any synthesized or explicit variants)
  const search = await concolicSearchAsync(
    async (inp) => {
      inst.resetTrace();
      const t0 = performance.now();
      let ok = true;
      let error = null;
      try {
        const ret = resolvedInvoke(instFn, inp);
        if (ret && typeof ret.then === "function") {
          await ret;
        }
      } catch (e) {
        ok = false;
        error = String(e?.message ?? e);
      }
      return { trace: inst.trace, ok, error, durationMs: performance.now() - t0 };
    },
    {
      initialInput: resolvedInitialInput,
      seedVariants: resolvedVariants,
      mutateFromBranch: makeGenericMutator(inst.branchMeta, resolvedSchemaHint),
      branchMeta: inst.branchMeta,
      bodyRegexes: relevantBodyRegexes,
      schemaHint: resolvedSchemaHint,
      maxSteps,
    },
  );

  const bundleSummary = bundleInfo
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
    resolvedInitialInput,
    resolvedInvoke,
    resolvedScale,
    search,
  };
}

async function quickMeasurePerCallMs(fn, minDurationMs = 5) {
  // Single warmup call
  const warm = fn();
  if (warm && typeof warm.then === "function") await warm;
  let iters = 0;
  const start = performance.now();
  let elapsed = 0;
  while (elapsed < minDurationMs && iters < 2000) {
    const ret = fn();
    if (ret && typeof ret.then === "function") await ret;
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
}) {
  const {
    inst,
    instFn,
    rawFn,
    instHookDispatcher,
    rawHookDispatcher,
    instIoBoundary,
    resolvedInvoke,
    resolvedScale,
    bundleInfo,
    execFilename,
  } = prepared;

  // 2. Parametric scaling at small N -> per-function alpha_f + global alpha + I/O wall-time scaling
  const scaling = await measureParametricScalingAsync({
    inst,
    instFn,
    invoke: resolvedInvoke,
    templateInput,
    scaleSymbolicInput: resolvedScale,
    smallNs,
  });

  // 3. Calibration at calN on the uninstrumented target
  if (instIoBoundary) {
    instIoBoundary.attachClockBridge(null);
  }
  const calN = smallNs[smallNs.length - 1];
  const calInput = resolvedScale(templateInput, calN);

  if (fastSweep) {
    // Stage 1: cheap ~5ms wall-clock probe without node:inspector overhead.
    // Only escalate to full V8 CPU profiling if the target is superlinear, a serial waterfall, or slow.
    const quick = await quickMeasurePerCallMs(() => resolvedInvoke(rawFn, calInput), 5);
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
    const needsFullV8 =
      scaling.globalAlpha >= 1.25 ||
      quickIo.ioPattern === "serial-waterfall" ||
      estCpuMs >= 10 ||
      quickIo.predictedTotalWallMs >= 10;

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

  const calProfile = await captureRealV8Profile(() => resolvedInvoke(rawFn, calInput), {
    minDurationMs: calibrationDurationMs,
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
  exportName,
  mocks = {},
  extraGlobals = {},
  ioBoundary = "auto",
  bundle = "auto",
  instrumentWorkspace = true,
  reuseFileBundle = false,
  fastSweep = false,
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
    reuseFileBundle,
    fastSweep,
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

  const { search, resolvedInitialInput, resolvedFilename, bundleSummary, synthesisSummary } = prepared;
  const bestInput = search.best ? search.best.input : resolvedInitialInput;

  const { scaling, calN, calProfile, projection, ioBreakdown, effectiveLargeN, largeNRec } =
    await projectSinglePath({
      prepared,
      templateInput: bestInput,
      smallNs,
      largeN,
      calibrationDurationMs,
      samplingIntervalUs,
      fastSweep,
    });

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
  exportName,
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
      ? [...scaledPoolBySig.values()].sort((a, b) => a.refCost - b.refCost)
      : [...pool].sort((a, b) => a.cost - b.cost).map((r) => ({ ...r, refCost: r.cost, refSig: r.pathSig }));

  function pickRecordForClass(cls) {
    if (sorted.length === 0) {
      return { input: resolvedInitialInput, cost: 0, refCost: 0, pathSig: "seed", refSig: "seed", ok: true };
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
