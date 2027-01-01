import { extractProfileHotspots, validateCpuProfile } from "./v8-projector.mjs";

const ROOT_NAMES = new Set(["(root)"]);

function frameKey(cf) {
  const fn = cf?.functionName ?? "";
  const url = cf?.url ?? "";
  const line = Number.isInteger(cf?.lineNumber) ? cf.lineNumber : -1;
  const col = Number.isInteger(cf?.columnNumber) ? cf.columnNumber : -1;
  return `${fn}\0${url}\0${line}\0${col}`;
}

function inferProfileMs(entry) {
  if (
    typeof entry.predictedMs === "number" &&
    Number.isFinite(entry.predictedMs) &&
    entry.predictedMs >= 0
  ) {
    return entry.predictedMs;
  }
  if (
    typeof entry.meta?.predictedMs === "number" &&
    Number.isFinite(entry.meta.predictedMs) &&
    entry.meta.predictedMs >= 0
  ) {
    return entry.meta.predictedMs;
  }
  const prof = entry.profile;
  if (!prof) return 0;
  if (Array.isArray(prof.timeDeltas) && prof.timeDeltas.length > 0) {
    let sumUs = 0;
    for (let i = 0; i < prof.timeDeltas.length; i++) {
      const rawDt = prof.timeDeltas[i] ?? 0;
      sumUs += rawDt > 0 && rawDt <= 10_000_000 ? rawDt : 0;
    }
    if (sumUs > 0) return sumUs / 1000;
  }
  if (
    typeof prof.startTime === "number" &&
    typeof prof.endTime === "number" &&
    prof.endTime >= prof.startTime
  ) {
    return (prof.endTime - prof.startTime) / 1000;
  }
  return 0;
}

/**
 * Resample `count` samples evenly from a profile's `(samples, timeDeltas)` array,
 * remapping node IDs via `idMap` and scaling timeDeltas so their sum equals `targetUs`.
 */
function resampleEntry(profile, idMap, count, targetUs) {
  const rawSamples = profile.samples ?? [];
  const rawDeltas = profile.timeDeltas ?? [];
  if (rawSamples.length === 0 || count <= 0) return [];

  const picked = new Array(count);
  let pickedRawSum = 0;
  const stride = rawSamples.length / count;

  for (let i = 0; i < count; i++) {
    const srcIdx = Math.min(rawSamples.length - 1, Math.floor((i + 0.5) * stride));
    const origId = rawSamples[srcIdx];
    const mergedId = idMap.get(origId) ?? 1;
    const rawDelta = Math.max(1, rawDeltas[srcIdx] ?? 50);
    picked[i] = { nodeId: mergedId, rawDelta };
    pickedRawSum += rawDelta;
  }

  // Scale deltas so sum(deltas) === targetUs (while keeping every delta >= 1us when targetUs >= count)
  const scale = pickedRawSum > 0 ? targetUs / pickedRawSum : 1;
  const out = new Array(count);
  let runningSum = 0;

  for (let i = 0; i < count; i++) {
    const scaled = Math.max(1, Math.round(picked[i].rawDelta * scale));
    out[i] = { nodeId: picked[i].nodeId, deltaUs: scaled };
    runningSum += scaled;
  }

  // Distribute rounding residual on the largest-delta sample so sum matches targetUs closely
  const diff = Math.round(targetUs) - runningSum;
  if (diff !== 0 && out.length > 0) {
    let bestIdx = 0;
    for (let i = 1; i < out.length; i++) {
      if (out[i].deltaUs > out[bestIdx].deltaUs) bestIdx = i;
    }
    if (out[bestIdx].deltaUs + diff >= 1) {
      out[bestIdx].deltaUs += diff;
    }
  }

  return out;
}

/**
 * Interleave per-entry sample streams smoothly using deficit round-robin weighted by
 * each stream's length so paths appear mixed across the entire timeline.
 */
function interleaveStreams(streams) {
  const active = streams
    .map((items, idx) => ({
      idx,
      items,
      pos: 0,
      len: items.length,
      deficit: 0,
    }))
    .filter((s) => s.len > 0);

  const total = active.reduce((acc, s) => acc + s.len, 0);
  const samples = new Array(total);
  const timeDeltas = new Array(total);

  let outIdx = 0;
  while (outIdx < total) {
    // Advance deficit proportionally to each stream's total share
    let best = null;
    for (const s of active) {
      if (s.pos >= s.len) continue;
      s.deficit += s.len / total;
      if (!best || s.deficit > best.deficit) {
        best = s;
      }
    }
    if (!best) break;
    const item = best.items[best.pos++];
    best.deficit -= 1;
    samples[outIdx] = item.nodeId;
    timeDeltas[outIdx] = item.deltaUs;
    outIdx++;
  }

  return { samples, timeDeltas };
}

/**
 * Compose multiple weighted `.cpuprofile` objects into a single valid Chrome DevTools
 * `.cpuprofile` representing a mixed production workload.
 *
 * - Call-tree nodes are merged by `(parentMergedId, functionName, url, lineNumber, columnNumber)`
 *   so identical call stacks across paths share unified nodes while preserving a valid tree.
 * - Samples and `timeDeltas` are weighted and interleaved so each entry contributes
 *   `(w_i * ms_i) / sum(w_j * ms_j)` of total profile time, matching a real mixed-traffic V8 run.
 * - `predictedTotalMs = sum(w_i * ms_i)` where `w_i` are normalized traffic weights.
 *
 * @param {Array<{ label?: string, weight: number, profile: object, predictedMs?: number, meta?: object }>} entries
 * @param {{ targetTotalSamples?: number }} [options]
 */
export function composeProfiles(entries, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("composeProfiles requires a non-empty array of profile entries");
  }

  const validEntries = entries.filter(
    (e) =>
      e && e.profile && typeof e.weight === "number" && Number.isFinite(e.weight) && e.weight > 0,
  );
  if (validEntries.length === 0) {
    throw new Error(
      "composeProfiles requires at least one entry with positive weight and valid profile",
    );
  }

  const weightSum = validEntries.reduce((acc, e) => acc + e.weight, 0);
  const normalized = validEntries.map((e, idx) => {
    const normWeight = e.weight / weightSum;
    const ms = inferProfileMs(e);
    return {
      label: e.label ?? `path_${idx}`,
      rawWeight: e.weight,
      normWeight,
      ms,
      weightedMs: normWeight * ms,
      profile: e.profile,
      meta: e.meta ?? null,
    };
  });

  const predictedTotalMs = normalized.reduce((acc, e) => acc + e.weightedMs, 0);

  // 1. Merge call trees across all profiles into a single canonical tree rooted at id=1
  const mergedNodes = [
    {
      id: 1,
      callFrame: {
        functionName: "(root)",
        scriptId: "0",
        url: "",
        lineNumber: -1,
        columnNumber: -1,
      },
      hitCount: 0,
      children: [],
    },
  ];
  const mergedByKey = new Map();
  const childrenSetByParent = new Map([[1, new Set()]]);

  function getOrCreateMergedNode(parentMergedId, callFrame) {
    const key = `${parentMergedId}|${frameKey(callFrame)}`;
    if (mergedByKey.has(key)) {
      return mergedByKey.get(key);
    }
    const id = mergedNodes.length + 1;
    const node = {
      id,
      callFrame: {
        functionName: callFrame?.functionName ?? "",
        scriptId: String(callFrame?.scriptId ?? "0"),
        url: callFrame?.url ?? "",
        lineNumber: Number.isInteger(callFrame?.lineNumber) ? callFrame.lineNumber : -1,
        columnNumber: Number.isInteger(callFrame?.columnNumber) ? callFrame.columnNumber : -1,
      },
      hitCount: 0,
      children: [],
    };
    mergedNodes.push(node);
    mergedByKey.set(key, id);
    childrenSetByParent.set(id, new Set());

    const parentChildren = childrenSetByParent.get(parentMergedId);
    if (parentChildren && !parentChildren.has(id)) {
      parentChildren.add(id);
      mergedNodes[parentMergedId - 1].children.push(id);
    }
    return id;
  }

  const entryIdMaps = normalized.map((entry) => {
    const nodes = entry.profile.nodes ?? [];
    const nodesById = new Map(nodes.map((n) => [n.id, n]));
    const parentById = new Map();
    for (const n of nodes) {
      if (Array.isArray(n.children)) {
        for (const c of n.children) {
          parentById.set(c, n.id);
        }
      }
    }

    const idMap = new Map();
    const visiting = new Set();

    function mapNode(origId) {
      if (idMap.has(origId)) return idMap.get(origId);
      const orig = nodesById.get(origId);
      if (!orig) return 1;

      const fnName = orig.callFrame?.functionName ?? "";
      const origParent = parentById.get(origId);

      // Canonical (root) maps directly to merged node 1
      if (ROOT_NAMES.has(fnName) && origParent === undefined) {
        idMap.set(origId, 1);
        return 1;
      }

      if (visiting.has(origId)) {
        return 1;
      }
      visiting.add(origId);
      const parentMergedId = origParent !== undefined ? mapNode(origParent) : 1;
      visiting.delete(origId);

      const mergedId = getOrCreateMergedNode(parentMergedId, orig.callFrame);
      idMap.set(origId, mergedId);
      return mergedId;
    }

    for (const n of nodes) {
      mapNode(n.id);
    }
    return idMap;
  });

  // 2. Allocate sample counts and target microsecond budgets per entry
  const sumRawSamples = normalized.reduce((acc, e) => acc + (e.profile.samples?.length ?? 0), 0);
  const targetTotalSamples =
    typeof options.targetTotalSamples === "number" && options.targetTotalSamples > 0
      ? Math.round(options.targetTotalSamples)
      : Math.max(100, Math.min(2000, sumRawSamples || 200));

  // Time share determines each path's fraction of total profile time & samples
  const timeShares = normalized.map((e) =>
    predictedTotalMs > 0 ? e.weightedMs / predictedTotalMs : e.normWeight,
  );

  const sampleCounts = normalized.map((e, i) => {
    const hasSamples = (e.profile.samples?.length ?? 0) > 0;
    if (!hasSamples) return 0;
    return Math.max(1, Math.round(timeShares[i] * targetTotalSamples));
  });

  // Adjust sampleCounts to match targetTotalSamples closely
  const activeCountSum = sampleCounts.reduce((a, b) => a + b, 0);
  if (activeCountSum > 0 && activeCountSum !== targetTotalSamples) {
    let maxIdx = 0;
    for (let i = 1; i < sampleCounts.length; i++) {
      if (sampleCounts[i] > sampleCounts[maxIdx]) maxIdx = i;
    }
    const adjusted = sampleCounts[maxIdx] + (targetTotalSamples - activeCountSum);
    if (adjusted >= 1) sampleCounts[maxIdx] = adjusted;
  }

  // Ensure even very fast (<0.1ms) workloads have >= 50us per sample on average while
  // preserving exact inter-path time ratios!
  const rawTotalUs = predictedTotalMs * 1000;
  const minProfileUs = Math.max(1, sampleCounts.reduce((a, b) => a + b, 0) * 50);
  const durationMultiplier =
    rawTotalUs > 0 && rawTotalUs < minProfileUs ? minProfileUs / rawTotalUs : 1;

  const streams = normalized.map((e, i) => {
    const count = sampleCounts[i];
    if (count <= 0) return [];
    const targetUs =
      rawTotalUs > 0
        ? Math.max(count, Math.round(e.weightedMs * 1000 * durationMultiplier))
        : count * 50;
    return resampleEntry(e.profile, entryIdMaps[i], count, targetUs);
  });

  // 3. Interleave streams smoothly
  const { samples, timeDeltas } = interleaveStreams(streams);

  // Recompute hitCount on merged nodes and strip empty children arrays for cleanliness
  const hitsByNode = new Map();
  for (let i = 0; i < samples.length; i++) {
    hitsByNode.set(samples[i], (hitsByNode.get(samples[i]) ?? 0) + 1);
  }
  const finalNodes = mergedNodes.map((n) => {
    const out = {
      id: n.id,
      callFrame: n.callFrame,
      hitCount: hitsByNode.get(n.id) ?? 0,
    };
    if (n.children.length > 0) {
      out.children = n.children;
    }
    return out;
  });

  let totalTimeUs = 0;
  for (let i = 0; i < timeDeltas.length; i++) totalTimeUs += timeDeltas[i];

  const startTime = 0;
  const endTime = startTime + totalTimeUs;

  const cpuProfile = {
    nodes: finalNodes,
    startTime,
    endTime,
    samples,
    timeDeltas,
  };

  const validation = validateCpuProfile(cpuProfile);
  if (!validation.valid) {
    throw new Error(`Composed .cpuprofile failed validation: ${validation.errors.join("; ")}`);
  }

  const { hotspots, totalHits } = extractProfileHotspots(cpuProfile);

  const breakdown = normalized.map((e, i) => ({
    label: e.label,
    weight: +e.normWeight.toFixed(4),
    predictedMs: +e.ms.toFixed(4),
    weightedMs: +e.weightedMs.toFixed(4),
    timeSharePct: +(timeShares[i] * 100).toFixed(1),
    sampleCount: streams[i].length,
    meta: e.meta,
  }));

  return {
    cpuProfile,
    predictedTotalMs: +predictedTotalMs.toFixed(4),
    totalSamples: samples.length,
    totalHits,
    totalTimeUs,
    mergedNodeCount: finalNodes.length,
    hotspots,
    breakdown,
  };
}
