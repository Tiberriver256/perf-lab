import { performance } from "node:perf_hooks";

function createPrng(seed = 0x1337c0de) {
  let state = seed >>> 0;
  const next = () => {
    let x = state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    state = x >>> 0;
    return state / 0x100000000;
  };
  return {
    int: (max) => Math.floor(next() * max),
    pick: (arr) => arr[Math.floor(next() * arr.length)],
  };
}

function mutate(input, corpus, dict, maxLen, rng) {
  const op = rng.int(7);
  let out = input;

  if (op === 0 && out.length > 0) {
    const start = rng.int(out.length);
    const len = Math.min(out.length - start, 1 + rng.int(32));
    const slice = out.slice(start, start + len);
    const reps = 2 + rng.int(6);
    const pos = rng.int(out.length + 1);
    out = out.slice(0, pos) + slice.repeat(reps) + out.slice(pos);
  } else if (op === 1) {
    const tok = rng.pick(dict);
    const reps = 1 + rng.int(8);
    const pos = rng.int(out.length + 1);
    out = out.slice(0, pos) + tok.repeat(reps) + out.slice(pos);
  } else if (op === 2 && out.length > 2) {
    const open = rng.pick(dict);
    const close = rng.pick(dict);
    const a = rng.int(out.length);
    const b = Math.min(out.length, a + 1 + rng.int(64));
    out = out.slice(0, a) + open + out.slice(a, b) + close + out.slice(b);
  } else if (op === 3 && corpus.length > 1) {
    const other = rng.pick(corpus);
    const cut1 = rng.int(out.length + 1);
    const cut2 = rng.int(other.length + 1);
    out = out.slice(0, cut1) + other.slice(cut2);
  } else if (op === 4 && out.length > 4) {
    const start = rng.int(out.length);
    const len = 1 + rng.int(Math.min(32, out.length - start));
    out = out.slice(0, start) + out.slice(start + len);
  } else if (op === 5) {
    const tok = rng.pick(dict);
    const tail = rng.pick(dict);
    const count = Math.max(1, Math.floor((maxLen - tail.length) / Math.max(1, tok.length)));
    out = tok.repeat(count) + tail;
  } else {
    const t1 = rng.pick(dict);
    const t2 = rng.pick(dict);
    const count = 4 + rng.int(40);
    const pos = rng.int(out.length + 1);
    out = out.slice(0, pos) + (t1 + t2).repeat(count) + out.slice(pos);
  }

  return out.length > maxLen ? out.slice(0, maxLen) : out;
}

/**
 * Deterministic PerfFuzz-style mutation hill-climber maximizing execution time per byte.
 *
 * @param {object} target
 * @param {string} target.name
 * @param {string[]} target.seeds
 * @param {string[]} target.dictionary
 * @param {number} [target.maxLen=2048]
 * @param {(input: string) => unknown} target.run
 * @param {object} [options]
 * @param {number} [options.iterations=400]
 * @param {number} [options.seed=0x1337c0de]
 * @param {number} [options.maxCorpus=24]
 */
export function fuzzMutate(target, options = {}) {
  const iterations = options.iterations ?? 400;
  const maxCorpus = options.maxCorpus ?? 24;
  const maxLen = target.maxLen ?? 2048;
  const rng = createPrng(options.seed ?? 0x1337c0de);

  const corpus = [...target.seeds];
  let best = { input: corpus[0] ?? "", ms: 0, usPerByte: 0 };

  const evaluate = (input) => {
    const t0 = performance.now();
    try {
      target.run(input);
    } catch {
      return { ms: 0, usPerByte: 0, threw: true };
    }
    const ms = performance.now() - t0;
    const usPerByte = (ms * 1000) / Math.max(1, input.length);
    return { ms, usPerByte, threw: false };
  };

  for (const s of corpus) {
    evaluate(s); // warmup
    const res = evaluate(s);
    if (!res.threw && res.ms > best.ms) {
      best = { input: s, ms: res.ms, usPerByte: res.usPerByte };
    }
  }

  for (let i = 0; i < iterations; i++) {
    const base = rng.pick(corpus);
    const candidate = mutate(base, corpus, target.dictionary, maxLen, rng);
    const res = evaluate(candidate);
    if (res.threw) continue;
    if (res.usPerByte > best.usPerByte * 0.9 || res.ms > best.ms) {
      if (corpus.length < maxCorpus) {
        corpus.push(candidate);
      } else {
        corpus[rng.int(corpus.length)] = candidate;
      }
    }
    if (res.ms > best.ms) {
      best = { input: candidate, ms: res.ms, usPerByte: res.usPerByte };
    }
  }

  return {
    name: target.name,
    bestMs: +best.ms.toFixed(3),
    bestUsPerByte: +best.usPerByte.toFixed(3),
    bestLen: best.input.length,
    bestInputPreview: best.input.slice(0, 120),
    bestInput: best.input,
  };
}
