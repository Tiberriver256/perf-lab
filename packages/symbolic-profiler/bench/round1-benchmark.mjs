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

async function runTargetBenchmark({
  name,
  filename,
  sourceText,
  exportName,
  mocks = {},
  initialInput,
  invoke,
  scaleSymbolicInput,
  smallNs,
  largeN,
  groundTruthInput,
  schemaHint,
}) {
  const res = await profileTarget({
    sourceText,
    filename,
    exportName,
    mocks,
    initialInput,
    invoke,
    scaleSymbolicInput,
    smallNs,
    largeN,
    schemaHint,
    maxSteps: 35,
    calibrationDurationMs: 100,
  });

  const validation = validateCpuProfile(res.cpuProfile);

  // Measure ground truth at largeN (and true alpha across [smallNs[0], smallNs[last], largeN])
  const raw = loadUninstrumentedModule(sourceText, filename, { mocks });
  const rawFn = raw[exportName];
  const gtInput = groundTruthInput(largeN);
  const gtProfile = await captureRealV8Profile(() => invoke(rawFn, gtInput), {
    minDurationMs: 150,
  });

  const gtPoints = [];
  for (const n of [smallNs[0], smallNs[smallNs.length - 1], largeN]) {
    const inp = groundTruthInput(n);
    const t0 = performance.now();
    let reps = 0;
    while (performance.now() - t0 < 25 || reps < 5) {
      invoke(rawFn, inp);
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
    fnAlphas: res.scaling.fnAlphas,
  };
}

async function main() {
  const results = [];

  // Target 1: Kinloom formatPublicCitation
  const publicDisplaySrc = fs.readFileSync(
    "/home/tiberriver256/repos/kinloom/packages/core/src/domain/publicDisplay.ts",
    "utf8",
  );
  results.push(
    await runTargetBenchmark({
      name: "1. kinloom/formatPublicCitation",
      filename: "publicDisplay.ts",
      sourceText: publicDisplaySrc,
      exportName: "formatPublicCitation",
      initialInput: "Plain citation text",
      invoke: (fn, inp) => fn(inp),
      scaleSymbolicInput: (tmpl, n) => Array.from({ length: n }, () => tmpl).join(" "),
      smallNs: [16, 32, 64],
      largeN: 500,
      groundTruthInput: (n) =>
        Array.from(
          { length: n },
          (_, i) => `Census 1920 (sources/s${i}.yaml) , sources/ref${i}`,
        ).join(" "),
    }),
  );

  // Target 2: bb rewriteLocalhostLinkHref
  const rewriteSrc = fs.readFileSync(
    "/home/tiberriver256/repos/bb/packages/client-core/src/localhost-link-rewrite.ts",
    "utf8",
  );
  results.push(
    await runTargetBenchmark({
      name: "2. bb/rewriteLocalhostLinkHref",
      filename: "localhost-link-rewrite.ts",
      sourceText: rewriteSrc,
      exportName: "rewriteLocalhostLinkHref",
      initialInput: { currentHostname: undefined, enabled: false, href: undefined },
      invoke: (fn, inp) => {
        if (Array.isArray(inp)) {
          for (const item of inp) fn(item);
        } else {
          fn(inp);
        }
      },
      scaleSymbolicInput: (tmpl, n) => Array.from({ length: n }, () => tmpl),
      smallNs: [20, 40, 80],
      largeN: 1000,
      groundTruthInput: (n) =>
        Array.from({ length: n }, (_, i) => ({
          currentHostname: "dev.myhost.local",
          enabled: true,
          href: `http://127.0.0.1:3000/thread/${i}?tab=diff`,
        })),
    }),
  );

  // Target 3: bb preserveTimelineRowIdentity
  const timelineMergeSrc =
    fs.readFileSync(
      "/home/tiberriver256/repos/bb/packages/client-core/src/timeline/timeline-merge.ts",
      "utf8",
    ) + "\nexport { preserveTimelineRowIdentity };\n";
  results.push(
    await runTargetBenchmark({
      name: "3. bb/preserveTimelineRowIdentity",
      filename: "timeline-merge.ts",
      sourceText: timelineMergeSrc,
      exportName: "preserveTimelineRowIdentity",
      mocks: {
        "./optimistic-timeline-row.js": {
          isOptimisticTimelineRowId: (id) => String(id).startsWith("opt:"),
        },
      },
      initialInput: { nextRows: [], previousRowsById: new Map() },
      invoke: (fn, inp) => fn(inp),
      schemaHint: {
        scale: true,
        variants: [
          {
            nextRows: [
              { id: "r1", kind: "message", sequence: 1, text: "hello", payload: { a: 1 } },
            ],
            previousRowsById: new Map([
              ["r1", { id: "r1", kind: "message", sequence: 1, text: "hello", payload: { a: 1 } }],
            ]),
          },
          {
            nextRows: [
              { id: "r1", kind: "message", sequence: 1, text: "hello", payload: { a: 1 } },
            ],
            previousRowsById: new Map([
              [
                "r1",
                { id: "r1", kind: "message", sequence: 1, text: "changed", payload: { a: 2 } },
              ],
            ]),
          },
        ],
      },
      scaleSymbolicInput: (tmpl, n) => {
        const sampleNext = tmpl.nextRows[0] ?? {
          id: "r0",
          kind: "message",
          sequence: 0,
          text: "x",
        };
        const samplePrev = [...tmpl.previousRowsById.values()][0] ?? sampleNext;
        const nextRows = [];
        const previousRowsById = new Map();
        for (let i = 0; i < n; i++) {
          const id = `r${i}`;
          nextRows.push({ ...sampleNext, id, sequence: i });
          previousRowsById.set(id, { ...samplePrev, id, sequence: i });
        }
        return { nextRows, previousRowsById };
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

  // Target 4: hidden O(N^2) findConflicts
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
    await runTargetBenchmark({
      name: "4. hidden O(N^2) findConflicts",
      filename: "find-conflicts.ts",
      sourceText: quadraticTargetSrc,
      exportName: "findConflicts",
      initialInput: { enabled: false, command: "cmd0", defaults: [] },
      invoke: (fn, inp) => fn(inp),
      schemaHint: {
        scale: true,
        variants: [
          {
            enabled: true,
            command: "cmd0",
            defaults: [
              { command: "cmd0", shortcut: "Mod+K", scope: "global" },
              { command: "cmd1", shortcut: "Mod+K", scope: "global" },
            ],
          },
        ],
      },
      scaleSymbolicInput: (tmpl, n) => ({
        enabled: tmpl.enabled,
        command: "cmd0",
        defaults: Array.from({ length: n }, (_, i) => ({
          command: `cmd${i}`,
          shortcut: "Mod+K",
          scope: "global",
        })),
      }),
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

  console.log("\n=== ROUND 1: HYBRID V8 FRAME-LEVEL SYMBOLIC PROFILER BENCHMARK ===\n");
  for (const r of results) {
    console.log(`${r.name}  [valid .cpuprofile: ${r.validCpuProfile ? "YES" : "NO"}]`);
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
