import { fitPowerLaw } from "./scaling.mjs";

const DEFAULT_OOM_THRESHOLD_BYTES = 256 * 1024 * 1024; // 256 MiB

/**
 * Create a byte-weighted I/O & memory-pressure cost model.
 *
 * Models:
 *   - Subprocess spawn overhead (`spawnCostMs`, default 25 ms)
 *   - Byte-copy throughput (`copyNsPerByte`, default 0.25 ns/byte ≈ 4 GB/s)
 *   - JSON serialize/deserialize throughput (`jsonSerdeNsPerByte`, default 2.0 ns/byte ≈ 500 MB/s)
 *   - OOM memory threshold (`oomThresholdBytes`, default 256 MiB)
 */
export function createByteWeightedIoModel({
  spawnCostMs = 25,
  copyNsPerByte = 0.25,
  jsonSerdeNsPerByte = 2.0,
  oomThresholdBytes = DEFAULT_OOM_THRESHOLD_BYTES,
  diskBaseMs = 0.2,
  diskReadNsPerByte = 0.5,
} = {}) {
  const config = Object.freeze({
    spawnCostMs: Number(spawnCostMs),
    copyNsPerByte: Number(copyNsPerByte),
    jsonSerdeNsPerByte: Number(jsonSerdeNsPerByte),
    oomThresholdBytes: Number(oomThresholdBytes),
    diskBaseMs: Number(diskBaseMs),
    diskReadNsPerByte: Number(diskReadNsPerByte),
  });

  function estimateCopyMs(bytes) {
    const safeBytes = Math.max(0, Number(bytes) || 0);
    return (safeBytes * config.copyNsPerByte) / 1e6;
  }

  function estimateJsonSerdeMs(bytes, { roundTrips = 1 } = {}) {
    const safeBytes = Math.max(0, Number(bytes) || 0);
    const trips = Math.max(0, Number(roundTrips) || 0);
    return (safeBytes * config.jsonSerdeNsPerByte * trips) / 1e6;
  }

  function estimateSpawnMs(spawnCount = 1, { payloadBytes = 0 } = {}) {
    const count = Math.max(0, Number(spawnCount) || 0);
    return count * config.spawnCostMs + estimateCopyMs(payloadBytes);
  }

  function assessPeakMemory(peakLiveBytes) {
    const safePeak = Math.max(0, Number(peakLiveBytes) || 0);
    const oomRatio = config.oomThresholdBytes > 0 ? safePeak / config.oomThresholdBytes : 0;
    const oomRisk = safePeak >= config.oomThresholdBytes;
    const severity =
      oomRatio >= 2.0
        ? "critical"
        : oomRisk
          ? "high"
          : oomRatio >= 0.5
            ? "medium"
            : "low";
    return {
      peakLiveBytes: safePeak,
      oomThresholdBytes: config.oomThresholdBytes,
      oomRatio: +oomRatio.toFixed(4),
      oomRisk,
      severity,
    };
  }

  /**
   * Model repeated `Buffer.concat([acc, chunk])` across `numChunks` chunks of
   * `chunkBytes`: copies `chunkBytes * K * (K + 1) / 2` bytes (O(K^2)).
   */
  function estimateQuadraticConcat({ chunkBytes, numChunks }) {
    const cBytes = Math.max(0, Number(chunkBytes) || 0);
    const k = Math.max(0, Number(numChunks) || 0);
    const finalBytes = cBytes * k;
    const totalCopiedBytes = (cBytes * k * (k + 1)) / 2;
    // During the final concat, both the accumulated buffer and the newly allocated buffer are live.
    const peakLiveBytes = finalBytes * 2;
    const costMs = estimateCopyMs(totalCopiedBytes);
    const mem = assessPeakMemory(peakLiveBytes);
    return {
      finalBytes,
      totalCopiedBytes,
      peakLiveBytes,
      costMs: +costMs.toFixed(4),
      ...mem,
      complexity: "O(K^2 * chunkBytes)",
      recommendation:
        k >= 8
          ? "Collect chunks in an array and call Buffer.concat(chunks) once at the end (O(totalBytes))"
          : null,
    };
  }

  /**
   * Model whole-file buffering (`fs.readFile` / `fs.readFileSync`) at `fileBytes`.
   */
  function estimateReadFile({ fileBytes, encoding = "buffer", parseJson = false } = {}) {
    const bytes = Math.max(0, Number(fileBytes) || 0);
    const isString = encoding !== "buffer" && encoding != null;
    // Buffer (1x) + decoded JS string (~2x) + parsed JSON object graph (~4x)
    const liveMultiplier = parseJson ? 4 : isString ? 2 : 1;
    const peakLiveBytes = bytes * liveMultiplier;
    const readMs = config.diskBaseMs + (bytes * config.diskReadNsPerByte) / 1e6;
    const decodeMs = isString ? estimateCopyMs(bytes) : 0;
    const jsonMs = parseJson ? estimateJsonSerdeMs(bytes) : 0;
    const costMs = readMs + decodeMs + jsonMs;
    const mem = assessPeakMemory(peakLiveBytes);
    return {
      fileBytes: bytes,
      encoding,
      parseJson: Boolean(parseJson),
      costMs: +costMs.toFixed(4),
      breakdown: {
        readMs: +readMs.toFixed(4),
        decodeMs: +decodeMs.toFixed(4),
        jsonMs: +jsonMs.toFixed(4),
      },
      ...mem,
      recommendation: mem.oomRisk
        ? "Stream the file (fs.createReadStream / readline / streaming parser) instead of buffering the entire file in memory"
        : null,
    };
  }

  /**
   * Unified estimator for a single byte-weighted I/O or memory operation.
   */
  function estimateOperation(op = {}) {
    const kind = op.kind ?? "copy";
    if (kind === "spawn") {
      const count = op.count ?? 1;
      const payloadBytes = op.bytes ?? op.payloadBytes ?? 0;
      const costMs = estimateSpawnMs(count, { payloadBytes });
      const mem = assessPeakMemory(payloadBytes);
      return {
        kind,
        costMs: +costMs.toFixed(4),
        ...mem,
        breakdown: {
          spawnMs: +(count * config.spawnCostMs).toFixed(4),
          copyMs: +estimateCopyMs(payloadBytes).toFixed(4),
        },
      };
    }
    if (kind === "concat") {
      return {
        kind,
        ...estimateQuadraticConcat({
          chunkBytes: op.chunkBytes ?? op.bytes ?? 0,
          numChunks: op.numChunks ?? op.chunks ?? op.count ?? 1,
        }),
      };
    }
    if (kind === "readFile") {
      return {
        kind,
        ...estimateReadFile({
          fileBytes: op.fileBytes ?? op.bytes ?? 0,
          encoding: op.encoding ?? "buffer",
          parseJson: Boolean(op.parseJson),
        }),
      };
    }
    if (kind === "json") {
      const bytes = op.bytes ?? 0;
      const roundTrips = op.roundTrips ?? op.count ?? 1;
      const costMs = estimateJsonSerdeMs(bytes, { roundTrips });
      const mem = assessPeakMemory(bytes * 3);
      return {
        kind,
        costMs: +costMs.toFixed(4),
        ...mem,
        breakdown: { jsonMs: +costMs.toFixed(4) },
      };
    }
    // Default: buffer copy
    const bytes = op.bytes ?? 0;
    const costMs = estimateCopyMs(bytes);
    const mem = assessPeakMemory(bytes);
    return {
      kind,
      costMs: +costMs.toFixed(4),
      ...mem,
      breakdown: { copyMs: +costMs.toFixed(4) },
    };
  }

  return {
    config,
    oomThresholdBytes: config.oomThresholdBytes,
    estimateCopyMs,
    estimateJsonSerdeMs,
    estimateSpawnMs,
    estimateQuadraticConcat,
    estimateReadFile,
    estimateOperation,
    assessPeakMemory,
  };
}

function createStepTracker() {
  let allocatedBytes = 0;
  let copiedBytes = 0;
  let liveBytes = 0;
  let peakLiveBytes = 0;
  let spawns = 0;
  let jsonBytes = 0;
  let readBytes = 0;

  return {
    alloc(nBytes) {
      const n = Math.max(0, Number(nBytes) || 0);
      allocatedBytes += n;
      liveBytes += n;
      if (liveBytes > peakLiveBytes) peakLiveBytes = liveBytes;
    },
    free(nBytes) {
      const n = Math.max(0, Number(nBytes) || 0);
      liveBytes = Math.max(0, liveBytes - n);
    },
    recordCopy(nBytes) {
      const n = Math.max(0, Number(nBytes) || 0);
      copiedBytes += n;
      allocatedBytes += n;
      if (n > peakLiveBytes) peakLiveBytes = n;
    },
    recordRead(nBytes) {
      const n = Math.max(0, Number(nBytes) || 0);
      readBytes += n;
      allocatedBytes += n;
      liveBytes += n;
      if (liveBytes > peakLiveBytes) peakLiveBytes = liveBytes;
    },
    recordJson(nBytes) {
      const n = Math.max(0, Number(nBytes) || 0);
      jsonBytes += n;
      if (n * 3 > peakLiveBytes) peakLiveBytes = n * 3;
    },
    recordSpawn(count = 1) {
      spawns += Math.max(0, Number(count) || 0);
    },
    snapshot() {
      return {
        allocatedBytes,
        copiedBytes,
        liveBytes,
        peakLiveBytes,
        spawns,
        jsonBytes,
        readBytes,
      };
    },
  };
}

function measureResultBytes(ret) {
  if (ret == null) return 0;
  if (Buffer.isBuffer(ret) || ArrayBuffer.isView(ret)) return ret.byteLength;
  if (ret instanceof ArrayBuffer) return ret.byteLength;
  if (typeof ret === "string") return Buffer.byteLength(ret, "utf8");
  if (typeof ret === "object") {
    return Math.max(
      0,
      Number(ret.peakLiveBytes ?? ret.resultBytes ?? ret.byteLength ?? 0) || 0,
    );
  }
  return 0;
}

function buildStepSample(bytes, elapsedMs, memBefore, memAfter, trackerSnap, ret, ioModel) {
  const retObj = ret && typeof ret === "object" && !ArrayBuffer.isView(ret) && !(ret instanceof ArrayBuffer) ? ret : null;
  const heapDeltaBytes = Math.max(0, memAfter.heapUsed - memBefore.heapUsed);
  const externalDeltaBytes = Math.max(0, memAfter.external - memBefore.external);
  const arrayBuffersDeltaBytes = Math.max(0, memAfter.arrayBuffers - memBefore.arrayBuffers);

  const copiedBytes = Math.max(trackerSnap.copiedBytes, Number(retObj?.copiedBytes ?? 0) || 0);
  const allocatedBytes = Math.max(
    trackerSnap.allocatedBytes,
    Number(retObj?.allocatedBytes ?? 0) || 0,
    copiedBytes,
  );
  const spawns = Math.max(trackerSnap.spawns, Number(retObj?.spawns ?? 0) || 0);
  const jsonBytes = Math.max(trackerSnap.jsonBytes, Number(retObj?.jsonBytes ?? 0) || 0);
  const readBytes = Math.max(trackerSnap.readBytes, Number(retObj?.readBytes ?? 0) || 0);

  const explicitPeakBytes = Math.max(
    trackerSnap.peakLiveBytes,
    Number(retObj?.peakLiveBytes ?? 0) || 0,
    measureResultBytes(ret),
  );
  const peakLiveBytes =
    explicitPeakBytes > 0
      ? explicitPeakBytes
      : Math.max(arrayBuffersDeltaBytes, heapDeltaBytes);

  const modelCostMs =
    ioModel.estimateCopyMs(copiedBytes) +
    ioModel.estimateJsonSerdeMs(jsonBytes) +
    ioModel.estimateSpawnMs(spawns) +
    (readBytes > 0 ? ioModel.estimateReadFile({ fileBytes: readBytes }).costMs : 0);

  const memAssess = ioModel.assessPeakMemory(peakLiveBytes);

  return {
    bytes,
    durationMs: +elapsedMs.toFixed(4),
    allocatedBytes,
    copiedBytes,
    peakLiveBytes,
    heapDeltaBytes,
    externalDeltaBytes,
    arrayBuffersDeltaBytes,
    spawns,
    jsonBytes,
    readBytes,
    modelCostMs: +modelCostMs.toFixed(4),
    oomRisk: memAssess.oomRisk,
    oomRatio: memAssess.oomRatio,
  };
}

function finalizePayloadPressure(samples, ioModel, targetBytes) {
  const timeScaling = fitPowerLaw(
    samples.map((s) => ({ n: s.bytes, val: Math.max(1e-4, s.durationMs) })),
  );
  const allocPoints = samples
    .map((s) => ({ n: s.bytes, val: s.copiedBytes || s.allocatedBytes }))
    .filter((p) => p.val > 0);
  const allocScaling =
    allocPoints.length >= 2 ? fitPowerLaw(allocPoints) : { alpha: 0, c: 0, r2: 0 };
  const peakMemoryScaling = fitPowerLaw(
    samples.map((s) => ({ n: s.bytes, val: Math.max(1, s.peakLiveBytes) })),
  );

  const byteAlpha =
    allocPoints.length >= 2
      ? Math.max(allocScaling.alpha, timeScaling.alpha)
      : timeScaling.alpha;
  const isQuadraticCopy = allocScaling.alpha >= 1.7 || timeScaling.alpha >= 1.7;
  const maxPeakLiveBytes = samples.reduce((m, s) => Math.max(m, s.peakLiveBytes), 0);
  const maxSpawns = samples.reduce((m, s) => Math.max(m, s.spawns), 0);

  let projectedAtTarget = null;
  if (typeof targetBytes === "number" && targetBytes > 0 && samples.length > 0) {
    const last = samples[samples.length - 1];
    const ratio = targetBytes / Math.max(1, last.bytes);
    const projectedDurationMs =
      last.durationMs * Math.pow(ratio, Math.max(0, timeScaling.alpha));
    const projectedPeakLiveBytes = Math.round(
      last.peakLiveBytes * Math.pow(ratio, Math.max(0, peakMemoryScaling.alpha)),
    );
    const projectedAllocatedBytes =
      allocPoints.length >= 2
        ? Math.round(
            (last.copiedBytes || last.allocatedBytes) *
              Math.pow(ratio, Math.max(0, allocScaling.alpha)),
          )
        : projectedPeakLiveBytes;
    const targetMem = ioModel.assessPeakMemory(projectedPeakLiveBytes);
    projectedAtTarget = {
      targetBytes,
      projectedDurationMs: +projectedDurationMs.toFixed(4),
      projectedPeakLiveBytes,
      projectedAllocatedBytes,
      oomRisk: targetMem.oomRisk,
      oomRatio: targetMem.oomRatio,
    };
  }

  const oomRisk =
    maxPeakLiveBytes >= ioModel.oomThresholdBytes || Boolean(projectedAtTarget?.oomRisk);

  const findings = [];
  if (isQuadraticCopy) {
    findings.push({
      code: "QUADRATIC_BUFFER_COPY",
      severity: "critical",
      message: `Payload byte-scaling is superlinear (allocAlpha=${allocScaling.alpha}, timeAlpha=${timeScaling.alpha}), consistent with quadratic Buffer.concat / repeated copying.`,
    });
  }
  if (oomRisk) {
    findings.push({
      code: "OOM_RISK",
      severity: "critical",
      message: `Peak live buffer bytes (${projectedAtTarget?.oomRisk ? projectedAtTarget.projectedPeakLiveBytes : maxPeakLiveBytes}) exceeds OOM threshold (${ioModel.oomThresholdBytes}).`,
    });
  }
  if (maxSpawns > 0) {
    findings.push({
      code: "SUBPROCESS_SPAWN_OVERHEAD",
      severity: maxSpawns >= 4 ? "high" : "medium",
      message: `Workload spawned ${maxSpawns} subprocess(es) (estimated ${ioModel.estimateSpawnMs(maxSpawns)} ms spawn overhead).`,
    });
  }

  return {
    samples,
    timeScaling,
    allocScaling,
    peakMemoryScaling,
    byteAlpha: +byteAlpha.toFixed(3),
    isQuadraticCopy,
    maxPeakLiveBytes,
    oomThresholdBytes: ioModel.oomThresholdBytes,
    oomRisk,
    projectedAtTarget,
    findings,
  };
}

/**
 * Measure byte-size scaling & memory pressure across `byteSizes` by invoking
 * `runAtBytes(bytes, tracker)` at each size.
 *
 * Returns synchronously when `runAtBytes` is synchronous, or a Promise when
 * `runAtBytes` returns a Promise.
 */
export function trackPayloadPressure({
  byteSizes = [1024, 4096, 16384, 65536],
  runAtBytes,
  ioModel = createByteWeightedIoModel(),
  targetBytes = null,
} = {}) {
  if (typeof runAtBytes !== "function") {
    throw new TypeError("trackPayloadPressure requires a runAtBytes(bytes, tracker) function");
  }

  const samples = [];

  for (let i = 0; i < byteSizes.length; i++) {
    const bytes = byteSizes[i];
    const tracker = createStepTracker();
    const memBefore = process.memoryUsage();
    const t0 = process.hrtime.bigint();
    const ret = runAtBytes(bytes, tracker);

    if (ret && typeof ret.then === "function") {
      return (async () => {
        const resolved = await ret;
        const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
        const memAfter = process.memoryUsage();
        samples.push(
          buildStepSample(bytes, elapsedMs, memBefore, memAfter, tracker.snapshot(), resolved, ioModel),
        );

        for (let j = i + 1; j < byteSizes.length; j++) {
          const bj = byteSizes[j];
          const tj = createStepTracker();
          const mb = process.memoryUsage();
          const s0 = process.hrtime.bigint();
          const rj = await runAtBytes(bj, tj);
          const ems = Number(process.hrtime.bigint() - s0) / 1e6;
          const ma = process.memoryUsage();
          samples.push(
            buildStepSample(bj, ems, mb, ma, tj.snapshot(), rj, ioModel),
          );
        }

        return finalizePayloadPressure(samples, ioModel, targetBytes);
      })();
    }

    const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
    const memAfter = process.memoryUsage();
    samples.push(
      buildStepSample(bytes, elapsedMs, memBefore, memAfter, tracker.snapshot(), ret, ioModel),
    );
  }

  return finalizePayloadPressure(samples, ioModel, targetBytes);
}

// ---------------------------------------------------------------------------
// Blind Spot #5: Domain Cardinality Priors
// ---------------------------------------------------------------------------

const CARDINALITY_BUCKETS = [
  {
    priorN: 10000,
    tier: "very-high",
    keywords: [
      "events", "event",
      "rows", "row",
      "messages", "message",
      "files", "file",
      "logs", "log",
      "segments", "segment",
    ],
  },
  {
    priorN: 1000,
    tier: "high",
    keywords: [
      "users", "user",
      "items", "item",
      "records", "record",
      "threads", "thread",
    ],
  },
  {
    priorN: 20,
    tier: "low",
    keywords: [
      "plugins", "plugin",
      "tabs", "tab",
      "hosts", "host",
      "branches", "branch",
    ],
  },
  {
    priorN: 4,
    tier: "tiny",
    keywords: [
      "platforms", "platform",
      "themes", "theme",
      "locales", "locale",
      "modes", "mode",
    ],
  },
];

const DEFAULT_PRIOR_N = 200;

const KEYWORD_MAP = new Map();
for (const bucket of CARDINALITY_BUCKETS) {
  for (const kw of bucket.keywords) {
    KEYWORD_MAP.set(kw, { priorN: bucket.priorN, tier: bucket.tier, keyword: kw });
  }
}

function tokenizeIdentifier(input) {
  if (typeof input !== "string" || !input.trim()) return [];
  return input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function matchDomainTokens(tokens) {
  // Search right-to-left so the head noun wins (e.g. `userEvents` -> `events` = 10000,
  // `pluginThemes` -> `themes` = 4).
  for (let i = tokens.length - 1; i >= 0; i--) {
    const hit = KEYWORD_MAP.get(tokens[i]);
    if (hit) return hit;
  }
  return null;
}

function tierForPriorN(priorN) {
  if (priorN >= 5000) return "very-high";
  if (priorN >= 500) return "high";
  if (priorN >= 50) return "medium";
  if (priorN >= 10) return "low";
  return "tiny";
}

/**
 * Infer a realistic production cardinality prior `priorN` from a domain
 * variable/parameter/collection name and optional JSON/TypeScript-style schema.
 *
 * Domain buckets:
 *   - `events` / `rows` / `messages` / `files` / `logs` / `segments` -> 10000
 *   - `users` / `items` / `records` / `threads` -> 1000
 *   - `plugins` / `tabs` / `hosts` / `branches` -> 20
 *   - `platforms` / `themes` / `locales` / `modes` -> 4
 *   - default -> 200
 */
export function inferCardinalityPrior(name, schema = null) {
  if (schema && typeof schema === "object") {
    const explicit = schema.priorN ?? schema.cardinality;
    if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
      return {
        priorN: explicit,
        tier: tierForPriorN(explicit),
        matchedKeyword: null,
        source: "schema-explicit",
        confidence: "high",
      };
    }

    const enumList =
      Array.isArray(schema.enum)
        ? schema.enum
        : Array.isArray(schema.items?.enum)
          ? schema.items.enum
          : null;
    if (enumList && enumList.length > 0) {
      return {
        priorN: enumList.length,
        tier: tierForPriorN(enumList.length),
        matchedKeyword: null,
        source: "schema-enum",
        confidence: "high",
      };
    }

    if (typeof schema.maxItems === "number" && Number.isFinite(schema.maxItems) && schema.maxItems > 0) {
      return {
        priorN: schema.maxItems,
        tier: tierForPriorN(schema.maxItems),
        matchedKeyword: null,
        source: "schema-maxItems",
        confidence: "high",
      };
    }
  }

  const nameHit = matchDomainTokens(tokenizeIdentifier(name));
  if (nameHit) {
    return {
      priorN: nameHit.priorN,
      tier: nameHit.tier,
      matchedKeyword: nameHit.keyword,
      source: "name-domain",
      confidence: "medium",
    };
  }

  if (schema && typeof schema === "object") {
    const schemaHints = [
      schema.name,
      schema.title,
      schema.items?.title,
      schema.items?.name,
      schema.description,
    ].filter((s) => typeof s === "string");
    for (const hint of schemaHints) {
      const schemaHit = matchDomainTokens(tokenizeIdentifier(hint));
      if (schemaHit) {
        return {
          priorN: schemaHit.priorN,
          tier: schemaHit.tier,
          matchedKeyword: schemaHit.keyword,
          source: "schema-domain",
          confidence: "medium",
        };
      }
    }
  }

  return {
    priorN: DEFAULT_PRIOR_N,
    tier: "medium",
    matchedKeyword: null,
    source: "default",
    confidence: "low",
  };
}

/**
 * Compute prior-weighted production latency & risk score from calibrated
 * scaling measurements (`alpha`, `calMs`, `calN`) and a domain cardinality
 * prior (`priorN`, or inferred from `name`/`schema`).
 *
 * Projected latency at production cardinality:
 *   `projectedMs = calMs * (priorN / calN)^alpha`
 */
export function computePriorWeightedRisk({
  alpha = 1,
  calMs = 0,
  calN = 1,
  priorN = null,
  name = null,
  schema = null,
  budgetMs = 100,
} = {}) {
  const safeAlpha = Number.isFinite(Number(alpha)) ? Number(alpha) : 1;
  const safeCalMs = Math.max(0, Number(calMs) || 0);
  const safeCalN = Math.max(1, Number(calN) || 1);
  const inferred =
    typeof priorN === "number" && Number.isFinite(priorN) && priorN > 0
      ? { priorN, tier: tierForPriorN(priorN), source: "explicit" }
      : inferCardinalityPrior(name, schema);
  const effectivePriorN = inferred.priorN;

  const scaleFactor = Math.pow(effectivePriorN / safeCalN, safeAlpha);
  const projectedMs = safeCalMs * scaleFactor;
  const safeBudget = Math.max(1e-6, Number(budgetMs) || 100);
  const budgetRatio = projectedMs / safeBudget;

  // Risk score on a 0..100+ scale driven primarily by projected latency at priorN,
  // with a superlinear bonus only when projected latency is non-trivial (>= 1 ms).
  const latencyScore = projectedMs > 0 ? Math.min(85, Math.log10(1 + projectedMs) * 25) : 0;
  const superlinearBonus =
    safeAlpha >= 1.4 && projectedMs >= 1
      ? Math.min(25, (safeAlpha - 1.3) * 20 * Math.min(1, projectedMs / 16))
      : 0;
  const riskScore = +(latencyScore + superlinearBonus).toFixed(2);

  let riskTier = "low";
  if (projectedMs >= 1000 || (safeAlpha >= 1.4 && projectedMs >= 250)) {
    riskTier = "critical";
  } else if (projectedMs >= safeBudget) {
    riskTier = "high";
  } else if (projectedMs >= 16) {
    riskTier = "medium";
  }

  return {
    alpha: +safeAlpha.toFixed(3),
    calMs: safeCalMs,
    calN: safeCalN,
    priorN: effectivePriorN,
    priorTier: inferred.tier,
    scaleFactor: +scaleFactor.toFixed(4),
    projectedMs: +projectedMs.toFixed(4),
    budgetMs: safeBudget,
    budgetRatio: +budgetRatio.toFixed(4),
    riskScore,
    riskTier,
    isActionable: riskTier !== "low",
  };
}
