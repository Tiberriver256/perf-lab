import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function normalizeSql(sql) {
  return String(sql).replace(/\s+/g, " ").trim().slice(0, 160);
}

/**
 * Coz-style async critical-path and causal elasticity profiler for Node.js.
 *
 * Tracks named async spans via AsyncLocalStorage, attributes synchronous SQLite
 * queries to the active span, and supports empirical elasticity measurement
 * (E = deltaTotal / deltaSpan) via controlled delay injection.
 */
export class CausalProfiler {
  constructor() {
    this.als = new AsyncLocalStorage();
    this.spans = [];
    this.sqlRecords = [];
    this.recording = true;
    this.delayMap = new Map();
  }

  reset() {
    this.spans.length = 0;
    this.sqlRecords.length = 0;
  }

  get currentSpan() {
    return this.als.getStore() ?? "root";
  }

  /**
   * Run an async or sync function inside a named span.
   * If a delay is registered for `name` (during elasticity probing), it is injected
   * on the span's completion so any parallel overlap is preserved accurately.
   */
  async span(name, fn) {
    const startMs = performance.now();
    const result = await this.als.run(name, fn);
    const delayMs = this.delayMap.get(name) ?? 0;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    const endMs = performance.now();
    if (this.recording) {
      this.spans.push({ name, startMs, endMs, durationMs: +(endMs - startMs).toFixed(3) });
    }
    return result;
  }

  recordSql(sql, method, durationMs, rows) {
    if (!this.recording) return;
    this.sqlRecords.push({
      span: this.currentSpan,
      sql: normalizeSql(sql),
      method,
      durationMs,
      rows,
    });
  }

  /**
   * Summarize SQLite time attributed to a span (sync better-sqlite3 => elasticity = 1.0).
   */
  summarizeSql(spanName, totalWallMs) {
    const recs = spanName
      ? this.sqlRecords.filter((r) => r.span === spanName)
      : this.sqlRecords;
    const bySql = new Map();
    let totalSqlMs = 0;
    for (const r of recs) {
      totalSqlMs += r.durationMs;
      const prev = bySql.get(r.sql) ?? { count: 0, totalMs: 0, maxMs: 0, totalRows: 0 };
      prev.count++;
      prev.totalMs += r.durationMs;
      prev.maxMs = Math.max(prev.maxMs, r.durationMs);
      prev.totalRows += r.rows;
      bySql.set(r.sql, prev);
    }
    const topQueries = [...bySql.entries()]
      .sort((a, b) => b[1].totalMs - a[1].totalMs)
      .slice(0, 10)
      .map(([sql, s]) => ({
        sql,
        count: s.count,
        totalMs: +s.totalMs.toFixed(2),
        maxMs: +s.maxMs.toFixed(2),
        totalRows: s.totalRows,
        pctOfWall: totalWallMs > 0 ? +((s.totalMs / totalWallMs) * 100).toFixed(1) : 0,
        elasticity: 1.0,
      }));
    return {
      queryCount: recs.length,
      totalSqlMs: +totalSqlMs.toFixed(2),
      sqlPctOfWall: totalWallMs > 0 ? +((totalSqlMs / totalWallMs) * 100).toFixed(1) : 0,
      topQueries,
    };
  }

  /**
   * Measure causal elasticity E = (T_delayed - T_baseline) / delayMs for a target span.
   * E ≈ 1.0 means the span is strictly on the critical path; E ≈ 0.0 means it is hidden behind parallel work.
   */
  async measureElasticity(workflowFn, targetSpan, options = {}) {
    const delayMs = options.delayMs ?? 25;
    const runs = options.runs ?? 3;

    const baselineTimes = [];
    this.delayMap.clear();
    for (let i = 0; i < runs; i++) {
      this.reset();
      const t0 = performance.now();
      await workflowFn();
      baselineTimes.push(performance.now() - t0);
    }

    const delayedTimes = [];
    this.delayMap.set(targetSpan, delayMs);
    try {
      for (let i = 0; i < runs; i++) {
        this.reset();
        const t0 = performance.now();
        await workflowFn();
        delayedTimes.push(performance.now() - t0);
      }
    } finally {
      this.delayMap.delete(targetSpan);
    }

    const baseMed = median(baselineTimes);
    const delayMed = median(delayedTimes);
    const deltaMs = delayMed - baseMed;
    const elasticity = Math.max(0, Math.min(1.5, deltaMs / delayMs));

    return {
      targetSpan,
      delayMs,
      baselineMs: +baseMed.toFixed(2),
      delayedMs: +delayMed.toFixed(2),
      deltaMs: +deltaMs.toFixed(2),
      elasticity: +elasticity.toFixed(2),
      onCriticalPath: elasticity >= 0.7,
    };
  }
}

/**
 * Monkey-patch a better-sqlite3 Database instance to attribute sync SQL calls to the active CausalProfiler span.
 */
export function instrumentSqlite(client, profiler) {
  const origPrepare = client.prepare.bind(client);
  client.prepare = function (sql, ...args) {
    const stmt = origPrepare(sql, ...args);
    for (const method of ["all", "get", "run"]) {
      if (typeof stmt[method] === "function") {
        const orig = stmt[method].bind(stmt);
        stmt[method] = function (...mArgs) {
          const t0 = performance.now();
          const res = orig(...mArgs);
          const dt = performance.now() - t0;
          const rows = Array.isArray(res) ? res.length : res ? 1 : 0;
          profiler.recordSql(sql, method, dt, rows);
          return res;
        };
      }
    }
    return stmt;
  };
  return client;
}

/**
 * Counterfactual parallel-pool simulator (greedy LPT / FIFO worker pool).
 * Given per-item durations from a serial async loop, estimates wall-clock time at each concurrency C.
 *
 * @param {number[]} durationsMs
 * @param {number[]} [concurrencies=[1, 2, 4, 8]]
 */
export function simulateParallelSpeedup(durationsMs, concurrencies = [1, 2, 4, 8]) {
  const serialMs = durationsMs.reduce((a, b) => a + b, 0);
  return concurrencies.map((c) => {
    const workers = new Array(Math.max(1, c)).fill(0);
    for (const d of durationsMs) {
      let minIdx = 0;
      for (let i = 1; i < workers.length; i++) {
        if (workers[i] < workers[minIdx]) minIdx = i;
      }
      workers[minIdx] += d;
    }
    const wallMs = Math.max(0, ...workers);
    const savedMs = serialMs - wallMs;
    const savedPct = serialMs > 0 ? (savedMs / serialMs) * 100 : 0;
    return {
      concurrency: c,
      wallMs: +wallMs.toFixed(2),
      savedMs: +savedMs.toFixed(2),
      savedPct: +savedPct.toFixed(1),
    };
  });
}
