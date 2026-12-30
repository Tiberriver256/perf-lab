import fs from "node:fs";
import {
  captureRealV8Profile,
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

async function runZeroHintBenchmark({
  name,
  file,
  sourceText,
  filename,
  exportName,
  mocks = {},
  smallNs,
  largeN,
  groundTruthInput,
  groundTruthInvoke = (fn, inp) => fn(inp),
}) {
  // ZERO manual initialInput, ZERO schemaHint, ZERO scaleSymbolicInput, ZERO invoke!
  const res = await profileTarget({
    file,
    sourceText,
    filename,
    exportName,
    mocks,
    smallNs,
    largeN,
    maxSteps: 40,
    calibrationDurationMs: 100,
  });

  const validation = validateCpuProfile(res.cpuProfile);

  const resolvedSource = sourceText ?? fs.readFileSync(file, "utf8");
  const resolvedFilename = filename ?? file.split("/").pop();
  const raw = loadUninstrumentedModule(resolvedSource, resolvedFilename, { mocks });
  const rawFn = raw[exportName];

  const gtInput = groundTruthInput(largeN);
  const gtProfile = await captureRealV8Profile(() => groundTruthInvoke(rawFn, gtInput), {
    minDurationMs: 150,
  });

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

  const top1 = topKOverlap(res.projection.hotspots, gtProfile.hotspots, 1);
  const top3 = topKOverlap(res.projection.hotspots, gtProfile.hotspots, 3);
  const ratio =
    gtProfile.perCallMs > 0
      ? +(res.projection.predictedLargeMs / gtProfile.perCallMs).toFixed(2)
      : null;

  return {
    name,
    autoSynthesized: res.synthesis?.autoSynthesized ?? false,
    paramCount: res.synthesis?.paramCount ?? 0,
    seedVariantsCount: res.synthesis?.seedVariantsCount ?? 0,
    validCpuProfile: validation.valid,
    pathsExplored: res.concolic.pathsExplored,
    slowPathGain: res.concolic.slowPathGain,
    symAlpha: +res.scaling.globalAlpha.toFixed(2),
    trueAlpha: +gtFit.alpha.toFixed(2),
    alphaErr: +Math.abs(res.scaling.globalAlpha - gtFit.alpha).toFixed(2),
    calPerCallMs: res.calibration.calPerCallMs,
    predictedLargeMs: res.projection.predictedLargeMs,
    trueLargeMs: gtProfile.perCallMs,
    predToTrueRatio: ratio,
    top1Match: top1.matches === 1,
    top3Overlap: `${top3.matches}/${Math.min(3, gtProfile.hotspots.length)}`,
    predTop3: res.projection.hotspots
      .slice(0, 3)
      .map((h) => `${h.fn}(${h.pct}%)`)
      .join(", "),
    gtTop3: gtProfile.hotspots
      .slice(0, 3)
      .map((h) => `${h.fn}(${h.pct}%)`)
      .join(", "),
  };
}

async function main() {
  const results = [];

  // Target 1: Kinloom formatPublicCitation — ZERO hints, passed by `file` path!
  results.push(
    await runZeroHintBenchmark({
      name: "1. kinloom/formatPublicCitation",
      file: "/home/tiberriver256/repos/kinloom/packages/core/src/domain/publicDisplay.ts",
      exportName: "formatPublicCitation",
      smallNs: [16, 32, 64],
      largeN: 500,
      groundTruthInput: (n) =>
        Array.from(
          { length: n },
          (_, i) => `Census 1920 (sources/s${i}.yaml) , sources/ref${i}`,
        ).join(" "),
    }),
  );

  // Target 2: bb rewriteLocalhostLinkHref — ZERO hints, passed by `file` path!
  results.push(
    await runZeroHintBenchmark({
      name: "2. bb/rewriteLocalhostLinkHref",
      file: "/home/tiberriver256/repos/bb/packages/client-core/src/localhost-link-rewrite.ts",
      exportName: "rewriteLocalhostLinkHref",
      smallNs: [20, 40, 80],
      largeN: 1000,
      groundTruthInput: (n) =>
        Array.from({ length: n }, (_, i) => ({
          currentHostname: "dev.myhost.local",
          enabled: true,
          href: `http://127.0.0.1:3000/thread/${i}?tab=diff`,
        })),
      groundTruthInvoke: (fn, batch) => {
        for (const item of batch) fn(item);
      },
    }),
  );

  // Target 3: bb preserveTimelineRowIdentity — ZERO hints (external TimelineRow discovered via Proxy!)
  const timelineMergeSrc =
    fs.readFileSync(
      "/home/tiberriver256/repos/bb/packages/client-core/src/timeline/timeline-merge.ts",
      "utf8",
    ) + "\nexport { preserveTimelineRowIdentity };\n";
  results.push(
    await runZeroHintBenchmark({
      name: "3. bb/preserveTimelineRowIdentity",
      filename: "timeline-merge.ts",
      sourceText: timelineMergeSrc,
      exportName: "preserveTimelineRowIdentity",
      mocks: {
        "./optimistic-timeline-row.js": {
          isOptimisticTimelineRowId: (id) => String(id).startsWith("opt:"),
        },
      },
      smallNs: [16, 32, 64],
      largeN: 500,
      groundTruthInput: (n) => {
        const nextRows = [];
        const previousRowsById = new Map();
        for (let i = 0; i < n; i++) {
          const id = `row_${i}`;
          nextRows.push({
            id,
            kind: "message",
            sequence: i,
            text: "a".repeat(80),
            meta: { turn: i },
          });
          previousRowsById.set(id, {
            id,
            kind: "message",
            sequence: i,
            text: "b".repeat(80),
            meta: { turn: i },
          });
        }
        return { nextRows, previousRowsById };
      },
    }),
  );

  // Target 4: hidden O(N^2) findConflicts — ZERO hints!
  const quadraticTargetSrc = `
    function shortcutsConflict(a: string, b: string): boolean {
      return a === b;
    }
    function canFireTogether(a: { scope: string }, b: { scope: string }): boolean {
      return a.scope === b.scope || a.scope === "global" || b.scope === "global";
    }
    export function findConflicts(args: {
      enabled: boolean;
      command: string;
      defaults: Array<{ command: string; shortcut: string; scope: string }>;
    }): string[] {
      if (!args.enabled || args.defaults.length === 0) return [];
      const target = args.defaults.find((d) => d.command === args.command);
      if (!target) return [];
      const cmdBindings = args.defaults.filter((d) => d.command === args.command);
      const uniqueCmds = [...new Set(args.defaults.map((d) => d.command))];
      return uniqueCmds.filter((cand) => {
        if (cand === args.command) return false;
        const candRow = args.defaults.find((d) => d.command === cand);
        if (!candRow || !shortcutsConflict(target.shortcut, candRow.shortcut)) return false;
        return args.defaults.some(
          (cb) => cb.command === cand && cmdBindings.some((b) => canFireTogether(b, cb)),
        );
      });
    }
  `;
  results.push(
    await runZeroHintBenchmark({
      name: "4. hidden O(N^2) findConflicts",
      filename: "find-conflicts.ts",
      sourceText: quadraticTargetSrc,
      exportName: "findConflicts",
      smallNs: [12, 24, 48],
      largeN: 300,
      groundTruthInput: (n) => ({
        enabled: true,
        command: "cmd0",
        defaults: Array.from({ length: n }, (_, i) => ({
          command: `cmd${i}`,
          shortcut: "Mod+K",
          scope: "global",
        })),
      }),
    }),
  );

  // Target 5 (Net-New): bb computeMutedPrefixLength — multi-parameter typed target with ZERO hints!
  results.push(
    await runZeroHintBenchmark({
      name: "5. bb/computeMutedPrefixLength (2-param)",
      file: "/home/tiberriver256/repos/bb/packages/client-core/src/timeline/compute-muted-prefix-length.ts",
      exportName: "computeMutedPrefixLength",
      smallNs: [32, 64, 128],
      largeN: 2000,
      groundTruthInput: (n) => ["agent", "[bb:tool] " + " ".repeat(n) + "body"],
      groundTruthInvoke: (fn, args) => fn(...args),
    }),
  );

  console.log("\n=== ROUND 2: ZERO-HINT TYPE-DRIVEN & PROXY SHAPE SYNTHESIS BENCHMARK ===\n");
  for (const r of results) {
    console.log(
      `${r.name}  [zero-hint: ${r.autoSynthesized ? "YES" : "NO"} | params=${r.paramCount} | variants=${r.seedVariantsCount} | valid .cpuprofile: ${r.validCpuProfile ? "YES" : "NO"}]`,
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
