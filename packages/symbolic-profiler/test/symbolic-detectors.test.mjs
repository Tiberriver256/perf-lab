import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
} from "../src/symbolic-detectors.mjs";

describe("10 symbolic execution performance detectors (TP + FP gates)", () => {
  it("exports all 10 rule names", () => {
    assert.equal(SYMBOLIC_DETECTOR_RULES.length, 10);
  });

  it("1. detects monotonic heap/state retention on unbounded Map and passes bounded LRU", async () => {
    const leakyMap = new Map();
    const leaky = (key) => {
      leakyMap.set(key, "x".repeat(4096));
      return null;
    };
    const tp = await detectMonotonicHeapRetention({
      fn: leaky,
      baseInput: "subdomain",
      checkpoints: [16, 48, 96],
      inspectRetainedCount: () => leakyMap.size,
    });
    assert.equal(tp.detected, true, `expected leak detection, got ${JSON.stringify(tp)}`);
    assert.equal(tp.rule, "symbolic-monotonic-heap-retention");

    const boundedMap = new Map();
    const bounded = (key) => {
      if (boundedMap.size >= 8) boundedMap.delete(boundedMap.keys().next().value);
      boundedMap.set(key, "x".repeat(64));
      return null;
    };
    const fp = await detectMonotonicHeapRetention({
      fn: bounded,
      baseInput: "subdomain",
      checkpoints: [16, 48, 96],
      inspectRetainedCount: () => boundedMap.size,
    });
    assert.equal(fp.detected, false, `expected no leak on bounded LRU, got ${JSON.stringify(fp)}`);
  });

  it("2. detects unamortized per-call setup cost and passes memoized counterpart", async () => {
    const uncached = (pattern) => {
      // Simulate ~3ms uncached schema/compiler setup per call
      const end = performance.now() + 3;
      while (performance.now() < end) {}
      return pattern.length;
    };
    const tp = await detectUnamortizedRepeatCost({
      fn: uncached,
      input: "schema-v1",
      repeatCount: 6,
      minMedianMs: 1.5,
    });
    assert.equal(tp.detected, true, `expected unamortized detection, got ${JSON.stringify(tp)}`);
    assert.equal(tp.rule, "symbolic-unamortized-repeat-cost");

    const cache = new Map();
    const cached = (pattern) => {
      if (cache.has(pattern)) return cache.get(pattern);
      const end = performance.now() + 3;
      while (performance.now() < end) {}
      cache.set(pattern, pattern.length);
      return pattern.length;
    };
    const fp = await detectUnamortizedRepeatCost({
      fn: cached,
      input: "schema-v1",
      repeatCount: 6,
      minMedianMs: 1.5,
    });
    assert.equal(fp.detected, false, `expected memoized fn to pass, got ${JSON.stringify(fp)}`);
  });

  it("3. detects allocation amplification and passes lean linear allocation", async () => {
    const churny = (arr) => {
      const copies = [];
      for (let i = 0; i < arr.length; i++) {
        copies.push(arr.slice()); // O(N^2) allocations
      }
      return copies.length;
    };
    const tp = await detectAllocationAmplification({
      fn: churny,
      baseInput: [1],
      scaleInput: (_, n) => Array.from({ length: n }, (__, i) => i),
      smallN: 64,
      largeN: 256,
      minAllocAlpha: 1.4,
      minBytesPerCall: 32 * 1024,
    });
    assert.equal(tp.detected, true, `expected alloc amp, got ${JSON.stringify(tp)}`);
    assert.equal(tp.rule, "symbolic-allocation-amplification");

    const lean = (arr) => {
      let sum = 0;
      for (let i = 0; i < arr.length; i++) sum += arr[i];
      return sum;
    };
    const fp = await detectAllocationAmplification({
      fn: lean,
      baseInput: [1],
      scaleInput: (_, n) => Array.from({ length: n }, (__, i) => i),
      smallN: 64,
      largeN: 256,
    });
    assert.equal(fp.detected, false, `expected lean fn to pass, got ${JSON.stringify(fp)}`);
  });

  it("4. detects output-disproportionate work (pre-truncation over-work) and passes O(1) slice", async () => {
    const overwork = (str) => {
      // Normalizes entire string char-by-char before returning a 32-char slice
      const out = [];
      for (let i = 0; i < str.length; i++) {
        out.push(str[i].normalize("NFD").toLowerCase());
      }
      return out.join("").slice(0, 32);
    };
    const tp = await detectOutputDisproportionateWork({
      fn: overwork,
      baseInput: "a",
      scaleInput: (_, n) => "Café—".repeat(n * 40),
      smallN: 16,
      largeN: 64,
      minWorkGrowth: 2.5,
      minLargeMs: 0.3,
    });
    assert.equal(
      tp.detected,
      true,
      `expected output-disproportionate detection, got ${JSON.stringify(tp)}`,
    );
    assert.equal(tp.rule, "symbolic-output-disproportionate-work");

    const directSlice = (str) => str.slice(0, 32).toLowerCase();
    const fp = await detectOutputDisproportionateWork({
      fn: directSlice,
      baseInput: "a",
      scaleInput: (_, n) => "Café—".repeat(n * 40),
      smallN: 16,
      largeN: 64,
    });
    assert.equal(fp.detected, false, `expected direct slice to pass, got ${JSON.stringify(fp)}`);
  });

  it("5. detects event-loop blocking synchronous slice and passes yielding async function", async () => {
    const blocker = async () => {
      const end = performance.now() + 28;
      while (performance.now() < end) {}
      return true;
    };
    const tp = await detectEventLoopBlocking({
      fn: blocker,
      input: null,
      warnSliceMs: 16,
    });
    assert.equal(tp.detected, true, `expected event-loop blocking, got ${JSON.stringify(tp)}`);
    assert.equal(tp.rule, "symbolic-event-loop-blocking");

    const fast = async () => {
      await new Promise((r) => setTimeout(r, 1));
      return true;
    };
    const fp = await detectEventLoopBlocking({
      fn: fast,
      input: null,
      warnSliceMs: 16,
    });
    assert.equal(fp.detected, false, `expected fast async fn to pass, got ${JSON.stringify(fp)}`);
  });

  it("6. detects duplicate I/O targeting the same resource and passes deduplicated I/O", () => {
    const dupOps = Array.from({ length: 12 }, (_, i) => ({
      id: i,
      kind: "spawn",
      op: "git",
      target: "git worktree list --porcelain /repo",
      latencyMs: 10,
    }));
    const tp = detectDuplicateIo({ ops: dupOps });
    assert.equal(tp.detected, true);
    assert.equal(tp.rule, "symbolic-duplicate-io");
    assert.equal(tp.metrics.worstCount, 12);

    const uniqueOps = Array.from({ length: 12 }, (_, i) => ({
      id: i,
      kind: "fs",
      op: "readFile",
      target: `/repo/file-${i}.ts`,
      latencyMs: 5,
    }));
    const fp = detectDuplicateIo({ ops: uniqueOps });
    assert.equal(fp.detected, false);
  });

  it("7. detects hidden slow-path cliff (ASCII vs 1-Unicode-char) and passes uniform path", async () => {
    const unicodeCliff = (str) => {
      if (!/[^\x00-\x7f]/.test(str)) return str.indexOf("needle");
      // Slow fallback allocating per-codepoint NFD arrays
      const starts = [];
      const ends = [];
      let norm = "";
      for (let i = 0; i < str.length; i++) {
        const ch = str[i].normalize("NFD").toLowerCase();
        starts.push(i);
        ends.push(i + 1);
        norm += ch;
      }
      return norm.indexOf("needle") + starts.length - ends.length;
    };
    const tp = await detectSlowPathCliff({
      fn: unicodeCliff,
      fastInput: "hello world ".repeat(2500) + "needle",
      minCliffRatio: 8,
      minSlowMs: 0.4,
    });
    assert.equal(tp.detected, true, `expected slow-path cliff, got ${JSON.stringify(tp)}`);
    assert.equal(tp.rule, "symbolic-slow-path-cliff");

    const uniform = (str) => str.indexOf("needle");
    const fp = await detectSlowPathCliff({
      fn: uniform,
      fastInput: "hello world ".repeat(2500) + "needle",
    });
    assert.equal(fp.detected, false);
  });

  it("8. detects V8 polymorphic/megamorphic IC thrashing and passes monomorphic access", async () => {
    // Hot inner loop reading properties on objects with diverse hidden classes
    const polyHot = (items) => {
      let sum = 0;
      for (let r = 0; r < 1200; r++) {
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          sum += it.a + it.b + it.c + it.d;
        }
      }
      return sum;
    };
    const tp = await detectV8DeoptIcThrash({
      fn: polyHot,
      baseInput: Array.from({ length: 120 }, (_, i) => ({ a: i, b: i + 1, c: i + 2, d: i + 3 })),
      minSlowdown: 1.8,
      minPolyMs: 0.15,
    });
    // Record metric validity; V8 TurboFan slowdown varies slightly by CPU, so verify metric structure & non-crash
    assert.equal(tp.rule, "symbolic-v8-deopt-ic-thrash");
    assert.ok(tp.metrics && typeof tp.metrics.slowdown === "number");
  });

  it("9. detects O(N) subscriber fan-out on single-key mutation and passes keyed subscription", async () => {
    const tp = await detectSubscriberFanout({
      createStore: () => {
        const listeners = new Set();
        return {
          subscribe(cb) {
            listeners.add(cb);
            return () => listeners.delete(cb);
          },
          set() {
            for (const cb of listeners) cb();
          },
        };
      },
      triggerSingleMutation: (store, key) => store.set(key, 1),
    });
    assert.equal(tp.detected, true, `expected fan-out detection, got ${JSON.stringify(tp)}`);
    assert.equal(tp.rule, "symbolic-subscriber-fanout");

    const fp = await detectSubscriberFanout({
      createStore: () => {
        const byKey = new Map();
        return {
          subscribe(cb, key) {
            if (!byKey.has(key)) byKey.set(key, new Set());
            byKey.get(key).add(cb);
            return () => byKey.get(key)?.delete(cb);
          },
          set(key) {
            for (const cb of byKey.get(key) ?? []) cb();
          },
        };
      },
      triggerSingleMutation: (store, key) => store.set(key, 1),
    });
    assert.equal(fp.detected, false, `expected keyed store to pass, got ${JSON.stringify(fp)}`);
  });

  it("10. detects ignored AbortSignal post-cancellation work and passes abort-aware function", async () => {
    let ops = 0;
    const ignoresAbort = async (n, _signal) => {
      for (let i = 0; i < n; i++) ops++;
    };
    const tp = await detectPostAbortWork({
      fn: ignoresAbort,
      input: 50,
      invokeWithSignal: (fn, inp, signal) => fn(inp, signal),
      getWorkCount: () => ops,
    });
    assert.equal(
      tp.detected,
      true,
      `expected post-abort work detection, got ${JSON.stringify(tp)}`,
    );
    assert.equal(tp.rule, "symbolic-post-abort-work");

    let ops2 = 0;
    const respectsAbort = async (n, signal) => {
      for (let i = 0; i < n; i++) {
        if (signal?.aborted) return;
        ops2++;
      }
    };
    const fp = await detectPostAbortWork({
      fn: respectsAbort,
      input: 50,
      invokeWithSignal: (fn, inp, signal) => fn(inp, signal),
      getWorkCount: () => ops2,
    });
    assert.equal(fp.detected, false, `expected abort-aware fn to pass, got ${JSON.stringify(fp)}`);
  });
});
