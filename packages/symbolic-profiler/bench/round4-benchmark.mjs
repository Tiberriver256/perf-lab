import path from "node:path";
import {
  bundleSlice,
  captureRealV8Profile,
  extractProfileHotspots,
  fitPowerLaw,
  loadUninstrumentedModule,
  profileTarget,
  validateCpuProfile,
} from "../src/index.mjs";

function topKOverlap(predHotspots, gtHotspots, k) {
  const pred = predHotspots.slice(0, k).map((h) => h.fn);
  const gt = gtHotspots.slice(0, k).map((h) => h.fn);
  let matches = 0;
  for (const p of pred) {
    if (gt.some((g) => g === p || g.includes(p) || p.includes(g))) matches++;
  }
  return { matches, k, pred, gt };
}

async function runMultiFileBenchmark({
  name,
  file,
  exportName,
  smallNs,
  largeN,
  groundTruthInput,
  groundTruthInvoke = (fn, inp) => fn(inp),
}) {
  // ZERO manual mocks, ZERO manual hints — auto-bundled via esbuild!
  const res = await profileTarget({
    file,
    exportName,
    smallNs,
    largeN,
    maxSteps: 40,
    calibrationDurationMs: 100,
  });

  const validation = validateCpuProfile(res.cpuProfile);

  // Run ground truth on the EXACT same esbuild bundle (zero mocks) for 1:1 V8 comparison
  const bundleInfo = await bundleSlice({ entryFile: file, exportName });
  const bundleUrl = `bundle:${path.basename(file)}.cjs`;
  const raw = loadUninstrumentedModule(bundleInfo.bundledCode, bundleUrl, { precompiled: true });
  const rawFn = raw[exportName];

  const gtInput = groundTruthInput(largeN);
  const gtProfileRaw = await captureRealV8Profile(() => groundTruthInvoke(rawFn, gtInput), {
    minDurationMs: 150,
  });
  const mappedGtProfile = bundleInfo.mapper.mapCpuProfile(gtProfileRaw.profile, bundleUrl);
  const { hotspots: gtHotspots } = extractProfileHotspots(mappedGtProfile);

  const gtPoints = [];
  for (const n of [smallNs[0], smallNs[smallNs.length - 1], largeN]) {
    const inp = groundTruthInput(n);
    const t0 = performance.now();
    let reps = 0;
    while (performance.now() - t0 < 25 || reps < 5) {
      groundTruthInvoke(rawFn, inp);
      reps++;
    }
    gtPoints.push({ n, val: (performance.now() - t0) / reps });
  }
  const gtFit = fitPowerLaw(gtPoints);

  const top1 = topKOverlap(res.projection.hotspots, gtHotspots, 1);
  const top3 = topKOverlap(res.projection.hotspots, gtHotspots, 3);
  const ratio =
    gtProfileRaw.perCallMs > 0
      ? +(res.projection.predictedLargeMs / gtProfileRaw.perCallMs).toFixed(2)
      : null;

  return {
    name,
    bundled: res.bundle?.bundled ?? false,
    moduleCount: res.bundle?.moduleCount ?? 1,
    bundledLoc: res.bundle?.bundledLoc ?? 0,
    zeroMocks: true,
    validCpuProfile: validation.valid,
    pathsExplored: res.concolic.pathsExplored,
    slowPathGain: res.concolic.slowPathGain,
    symAlpha: +res.scaling.globalAlpha.toFixed(2),
    trueAlpha: +gtFit.alpha.toFixed(2),
    alphaErr: +Math.abs(res.scaling.globalAlpha - gtFit.alpha).toFixed(2),
    predictedLargeMs: res.projection.predictedLargeMs,
    trueLargeMs: gtProfileRaw.perCallMs,
    predToTrueRatio: ratio,
    top1Match: top1.matches === 1,
    top3Overlap: `${top3.matches}/${Math.min(3, gtHotspots.length)}`,
    predTop3: res.projection.hotspots
      .slice(0, 3)
      .map((h) => `${h.fn}${h.location ? `[${h.location}]` : ""}(${h.pct}%)`)
      .join(", "),
    gtTop3: gtHotspots
      .slice(0, 3)
      .map((h) => `${h.fn}${h.location ? `[${h.location}]` : ""}(${h.pct}%)`)
      .join(", "),
  };
}

async function main() {
  const results = [];

  // Slice 1: bb/timeline-merge.ts -> mergeLoadedTimelineWithLatest (relative .js->.ts import, 0 mocks)
  results.push(
    await runMultiFileBenchmark({
      name: "1. bb/timeline-merge#mergeLoadedTimelineWithLatest",
      file: "/home/tiberriver256/repos/bb/packages/client-core/src/timeline/timeline-merge.ts",
      exportName: "mergeLoadedTimelineWithLatest",
      smallNs: [16, 32, 64],
      largeN: 500,
      groundTruthInput: (n) => {
        const makeRow = (i, text) => ({
          id: `row_${i}`,
          kind: "message",
          sequence: i + 1,
          text,
          turnId: `turn_${i}`,
        });
        return {
          current: {
            historySnapshot: "snap_1",
            latestWindowEndSequence: n,
            olderCursor: null,
            rows: Array.from({ length: n }, (_, i) => makeRow(i, `old_${i}`)),
            scrollbackRowIds: new Set(),
            surfaceKey: "thread:1",
          },
          latestTimeline: {
            maxSeq: n,
            timelinePage: {
              historySnapshot: "snap_1",
              olderCursor: null,
              hasOlderRows: false,
            },
            rows: Array.from({ length: n }, (_, i) => makeRow(i, `new_${i}`)),
            completedTurnDisplay: "all",
            contextBoundarySeq: null,
          },
          surfaceKey: "thread:1",
        };
      },
    }),
  );

  // Slice 2: bb/renderable-patch.ts -> getRenderablePatchText (@bb/text-utils workspace import, 0 mocks)
  results.push(
    await runMultiFileBenchmark({
      name: "2. bb/renderable-patch#getRenderablePatchText",
      file: "/home/tiberriver256/repos/bb/packages/client-core/src/diff/renderable-patch.ts",
      exportName: "getRenderablePatchText",
      smallNs: [20, 40, 80],
      largeN: 500,
      groundTruthInput: (n) =>
        Array.from({ length: n }, (_, i) => ({
          path: `src/file_${i}.ts`,
          diff: `--- a/src/file_${i}.ts\n+++ b/src/file_${i}.ts\n@@ -1,2 +1,2 @@\n-old_${i}\n+new_${i}\n`,
        })),
      groundTruthInvoke: (fn, batch) => {
        for (const item of batch) fn(item);
      },
    }),
  );

  // Slice 3: kinloom/epistemicTiers.ts -> resolveEpistemicTier (multi-file closure, 0 mocks)
  results.push(
    await runMultiFileBenchmark({
      name: "3. kinloom/epistemicTiers#resolveEpistemicTier",
      file: "/home/tiberriver256/repos/kinloom/packages/core/src/domain/epistemicTiers.ts",
      exportName: "resolveEpistemicTier",
      smallNs: [20, 40, 80],
      largeN: 1000,
      groundTruthInput: (n) => {
        const sourcesById = new Map();
        const sources = [];
        for (let i = 0; i < 4; i++) {
          const id = `src_${i}`;
          sourcesById.set(id, {
            id,
            title: `1920 U.S. Federal Census #${i}`,
            source_type: "census",
            repository: "National Archives",
          });
          sources.push({ source_id: id });
        }
        return Array.from({ length: n }, () => ({
          kind: "event",
          sources,
          sourcesById,
          alternateDatesCount: 0,
          alternatePlacesCount: 0,
          factConflictsCount: 0,
        }));
      },
      groundTruthInvoke: (fn, batch) => {
        for (const item of batch) fn(item);
      },
    }),
  );

  // Slice 4: kinloom/timeSnapshot.ts -> computeTimeSnapshot (10-module transitive closure, 0 mocks)
  results.push(
    await runMultiFileBenchmark({
      name: "4. kinloom/timeSnapshot#computeTimeSnapshot (10-mod)",
      file: "/home/tiberriver256/repos/kinloom/packages/core/src/domain/timeSnapshot.ts",
      exportName: "computeTimeSnapshot",
      smallNs: [16, 32, 64],
      largeN: 500,
      groundTruthInput: (n) => {
        const people = [];
        const places = [
          {
            id: "place_1",
            name: "Boston",
            full_name: "Boston, Suffolk, Massachusetts, USA",
            place_type: "city",
            parent_id: null,
            lat: 42.36,
            lng: -71.06,
          },
        ];
        const events = [];
        for (let i = 0; i < n; i++) {
          const pid = `person_${i}`;
          people.push({
            id: pid,
            full_name: `Person ${i}`,
            given_name: `Given${i}`,
            surname: `Surname${i}`,
            birth_year: 1880 + (i % 20),
            death_year: 1960 + (i % 20),
            is_living: false,
          });
          events.push({
            id: `evt_${i}`,
            event_type: "residence",
            title: `Census ${i}`,
            year: 1920,
            date_start: 1920 * 365,
            date_end: 1920 * 365,
            place_id: "place_1",
            participants: [{ person_id: pid, role: "principal" }],
            confidence: "Confirmed",
          });
        }
        return [
          {
            people,
            places,
            events,
            residence_spans: [],
            sources: [],
            kinship: [],
            place_ancestors: {},
          },
          1920,
        ];
      },
      groundTruthInvoke: (fn, args) => fn(...args),
    }),
  );

  console.log(
    "\n=== ROUND 4: MULTI-FILE ESBUILD SLICE BUNDLER BENCHMARK (ZERO MANUAL MOCKS!) ===\n",
  );
  for (const r of results) {
    console.log(
      `${r.name}  [modules=${r.moduleCount} | LOC=${r.bundledLoc} | mocks=0 | valid .cpuprofile=${r.validCpuProfile ? "YES" : "NO"}]`,
    );
    console.log(`  Concolic       : ${r.pathsExplored} paths | slow-path gain=${r.slowPathGain}x`);
    console.log(`  Scaling α      : sym=${r.symAlpha} vs true=${r.trueAlpha}  [err=${r.alphaErr}]`);
    console.log(
      `  Large-N latency: pred=${r.predictedLargeMs}ms vs true=${r.trueLargeMs}ms  [ratio=${r.predToTrueRatio}x]`,
    );
    console.log(`  Projected Top3 : ${r.predTop3}`);
    console.log(`  Real V8 Top3   : ${r.gtTop3}`);
    console.log(
      `  Hotspot Match  : Top-1=${r.top1Match ? "YES" : "NO"} | Top-3=${r.top3Overlap}\n`,
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
