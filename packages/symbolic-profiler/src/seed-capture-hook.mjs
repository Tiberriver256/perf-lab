import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fitPowerLaw } from "./scaling.mjs";
import { createGenericScaler, makeMultiArg } from "./shape-synthesizer.mjs";

const specPath = process.env.PERF_LAB_SEED_SPEC;
const outPath = process.env.PERF_LAB_SEED_OUT;

if (specPath && outPath && fs.existsSync(specPath)) {
  const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
  const targetsByFile = new Map();
  for (const t of spec.targets ?? []) {
    const abs = path.resolve(t.file);
    if (!targetsByFile.has(abs)) targetsByFile.set(abs, []);
    targetsByFile.get(abs).push(t);
  }
  const smallNs = Array.isArray(spec.smallNs) ? spec.smallNs : [8, 16, 32, 64];
  const largeN = typeof spec.largeN === "number" ? spec.largeN : 200;

  const capturedResults = new Map();
  const inFlight = new Set();

  function measureLiveScaling(fn, thisArg, args, targetKey, targetMeta) {
    if (capturedResults.has(targetKey) || inFlight.has(targetKey)) return;
    inFlight.add(targetKey);
    try {
      const scaler = createGenericScaler({});
      const baseInput = args.length === 1 ? args[0] : makeMultiArg(args);

      // Quick synchronous scaling probe on the genuine live (thisArg, args)
      const xs = [];
      const ys = [];
      let isAsync = false;

      // Quick JIT warmup on the first scaled size so cold Ignition doesn't skew N[0] vs TurboFan N[3]
      try {
        const warmScaled = scaler(baseInput, smallNs[0]);
        const warmArgs =
          warmScaled && typeof warmScaled === "object" && Array.isArray(warmScaled.args)
            ? warmScaled.args
            : [warmScaled];
        const w0 = performance.now();
        for (let w = 0; w < 200 && performance.now() - w0 < 12; w++) {
          const wr = fn.apply(thisArg, warmArgs);
          if (wr && typeof wr.then === "function") {
            wr.catch(() => {});
            break;
          }
        }
      } catch {
        // ignore warmup error
      }

      for (const n of smallNs) {
        let scaled;
        try {
          scaled = scaler(baseInput, n);
        } catch {
          break;
        }
        const callArgs =
          scaled && typeof scaled === "object" && Array.isArray(scaled.args)
            ? scaled.args
            : [scaled];

        // Warm up briefly then time for at least 6ms so sub-microsecond functions measure accurately
        const firstRet = fn.apply(thisArg, callArgs);
        if (firstRet && typeof firstRet.then === "function") {
          isAsync = true;
          firstRet.catch(() => {});
          break;
        }
        let iters = 0;
        const t0 = performance.now();
        while (performance.now() - t0 < 6 && iters < 20000) {
          fn.apply(thisArg, callArgs);
          iters++;
        }
        const elapsed = performance.now() - t0;
        const avgMs = Math.max(1e-6, elapsed / Math.max(1, iters));
        xs.push(n);
        ys.push(avgMs);
      }

      if (!isAsync && xs.length >= 3) {
        const fit = fitPowerLaw(xs.map((n, i) => ({ n, val: ys[i] })));
        const alphaHat = Number.isFinite(fit.alpha) ? +fit.alpha.toFixed(3) : 1;
        const r2 = Number.isFinite(fit.r2) ? +fit.r2.toFixed(4) : 0;
        const lastN = xs[xs.length - 1];
        const lastMs = ys[ys.length - 1];
        const predictedMs = +(lastMs * Math.pow(largeN / lastN, Math.max(0, alphaHat))).toFixed(4);
        capturedResults.set(targetKey, {
          file: targetMeta.file,
          relPath: targetMeta.relPath,
          exportName: targetMeta.exportName,
          source: "test-seeded",
          isAsync: false,
          globalAlpha: alphaHat,
          r2,
          largeN,
          predictedMs,
          samples: xs.map((n, i) => ({ n, ms: +ys[i].toFixed(4) })),
        });
      } else {
        // Still record that we captured a genuine live invocation (even if async)
        const t0 = performance.now();
        try {
          const ret = fn.apply(thisArg, args);
          if (ret && typeof ret.then === "function") {
            ret.catch(() => {});
            isAsync = true;
          }
        } catch {
          // ignore
        }
        const singleMs = +(performance.now() - t0).toFixed(4);
        capturedResults.set(targetKey, {
          file: targetMeta.file,
          relPath: targetMeta.relPath,
          exportName: targetMeta.exportName,
          source: "test-seeded",
          isAsync,
          globalAlpha: 1,
          r2: 0,
          largeN,
          predictedMs: singleMs,
          samples: [{ n: 1, ms: singleMs }],
        });
      }
    } catch {
      // Never interfere with the host test run
    } finally {
      inFlight.delete(targetKey);
    }
  }

  function flushResults() {
    try {
      fs.writeFileSync(outPath, JSON.stringify([...capturedResults.values()]), "utf8");
    } catch {
      // ignore
    }
  }

  process.on("exit", flushResults);

  // Register a lightweight wrapper via Node's module.registerHooks (Node 22.15+/24/26)
  // that wraps only the specific target files we want to capture seeds from.
  if (typeof module.registerHooks === "function") {
    globalThis.__PERF_LAB_CAPTURE__ = (file, exportName, fn, thisArg, args) => {
      const targetKey = `${file}#${exportName}`;
      const list = targetsByFile.get(file);
      const meta = list?.find((t) => t.exportName === exportName) ?? {
        file,
        relPath: path.basename(file),
        exportName,
      };
      measureLiveScaling(fn, thisArg, args, targetKey, meta);
    };

    module.registerHooks({
      load(url, context, nextLoad) {
        const res = nextLoad(url, context);
        if (!url.startsWith("file://")) return res;
        let absPath;
        try {
          absPath = path.resolve(fileURLToPath(url));
        } catch {
          return res;
        }
        const fileTargets = targetsByFile.get(absPath);
        if (!fileTargets || !res.source) return res;

        let src =
          typeof res.source === "string" ? res.source : Buffer.from(res.source).toString("utf8");
        const hookLines = [];
        for (const t of fileTargets) {
          if (t.exportName.includes(".")) {
            const [cls, meth] = t.exportName.split(".");
            hookLines.push(`
if (typeof ${cls} === "function" && ${cls}.prototype && typeof ${cls}.prototype[${JSON.stringify(meth)}] === "function") {
  const __orig_${cls}_${meth} = ${cls}.prototype[${JSON.stringify(meth)}];
  ${cls}.prototype[${JSON.stringify(meth)}] = function(...__a) {
    globalThis.__PERF_LAB_CAPTURE__?.(${JSON.stringify(absPath)}, ${JSON.stringify(t.exportName)}, __orig_${cls}_${meth}, this, __a);
    return __orig_${cls}_${meth}.apply(this, __a);
  };
}`);
          } else {
            const fnRe = new RegExp(`export\\s+(async\\s+)?function\\s+${t.exportName}\\b`);
            if (fnRe.test(src)) {
              src = src.replace(
                fnRe,
                (_m, asyncKw) => `${asyncKw ?? ""}function __orig_${t.exportName}`,
              );
              hookLines.push(`
export function ${t.exportName}(...__a) {
  globalThis.__PERF_LAB_CAPTURE__?.(${JSON.stringify(absPath)}, ${JSON.stringify(t.exportName)}, __orig_${t.exportName}, this, __a);
  return __orig_${t.exportName}.apply(this, __a);
}`);
            }
          }
        }
        if (hookLines.length > 0) {
          src = `${src}\n;\n${hookLines.join("\n")}\n`;
          return { ...res, source: src };
        }
        return res;
      },
    });
  }
}
