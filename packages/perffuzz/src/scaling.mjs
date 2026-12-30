import { performance } from "node:perf_hooks";

function median(values) {
  const sorted = [...values].toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Measure empirical scaling exponent alpha = log(t2/t1) / log(n2/n1) across growing input sizes.
 * Flags targets with alpha >= alphaThreshold (default 1.5, indicating superlinear / O(N^2) blowup).
 *
 * @param {Array<{ name: string, buildInput: (n: number) => any, run: (input: any) => unknown }>} targets
 * @param {object} [options]
 * @param {number[]} [options.sizes=[100, 500, 2000]]
 * @param {number} [options.runs=5]
 * @param {number} [options.warmup=2]
 * @param {number} [options.alphaThreshold=1.5]
 * @param {number} [options.minSlowMs=2]
 */
export function fuzzScaling(targets, options = {}) {
  const sizes = options.sizes ?? [100, 500, 2000];
  const runs = options.runs ?? 5;
  const warmup = options.warmup ?? 2;
  const alphaThreshold = options.alphaThreshold ?? 1.5;
  const minSlowMs = options.minSlowMs ?? 2;

  const results = [];
  for (const target of targets) {
    const measurements = [];
    for (const n of sizes) {
      const input = target.buildInput(n);
      for (let w = 0; w < warmup; w++) target.run(input);
      const samples = [];
      for (let r = 0; r < runs; r++) {
        const t0 = performance.now();
        target.run(input);
        samples.push(performance.now() - t0);
      }
      measurements.push({ n, medianMs: +median(samples).toFixed(3), samples });
    }

    const prev = measurements[measurements.length - 2];
    const last = measurements[measurements.length - 1];
    const ratio = prev && prev.medianMs > 0 ? last.medianMs / prev.medianMs : 0;
    const sizeRatio = prev && prev.n > 0 ? last.n / prev.n : 1;
    const alpha = ratio > 0 && sizeRatio > 1 ? Math.log(ratio) / Math.log(sizeRatio) : 0;
    const superlinear = alpha >= alphaThreshold && last.medianMs >= minSlowMs;

    results.push({
      name: target.name,
      measurements: measurements.map(({ n, medianMs }) => ({ n, medianMs })),
      tailRatio: +ratio.toFixed(2),
      alpha: +alpha.toFixed(2),
      superlinear,
    });
  }

  return results.toSorted((a, b) => b.alpha - a.alpha);
}
