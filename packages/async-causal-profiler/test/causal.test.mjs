import assert from "node:assert/strict";
import test from "node:test";
import { CausalProfiler, instrumentSqlite, simulateParallelSpeedup } from "../src/index.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("measureElasticity distinguishes critical-path vs hidden parallel span", async () => {
  const profiler = new CausalProfiler();
  const workflow = async () => {
    await Promise.all([
      profiler.span("slow-branch", () => sleep(60)),
      profiler.span("fast-branch", () => sleep(10)),
    ]);
  };

  const slow = await profiler.measureElasticity(workflow, "slow-branch", { delayMs: 25, runs: 2 });
  const fast = await profiler.measureElasticity(workflow, "fast-branch", { delayMs: 25, runs: 2 });

  assert.equal(
    slow.onCriticalPath,
    true,
    `expected slow-branch on critical path, got E=${slow.elasticity}`,
  );
  assert.equal(
    fast.onCriticalPath,
    false,
    `expected fast-branch off critical path, got E=${fast.elasticity}`,
  );
});

test("simulateParallelSpeedup computes counterfactual pool savings", () => {
  const sim = simulateParallelSpeedup([100, 100, 100, 100], [1, 2, 4]);
  assert.equal(sim[0].wallMs, 400);
  assert.equal(sim[1].wallMs, 200);
  assert.equal(sim[2].wallMs, 100);
  assert.equal(sim[2].savedPct, 75);
});

test("instrumentSqlite attributes queries to active AsyncLocalStorage span", async () => {
  const profiler = new CausalProfiler();
  const mockDb = {
    prepare(sql) {
      return {
        all() {
          return [{ id: 1 }, { id: 2 }];
        },
      };
    },
  };
  instrumentSqlite(mockDb, profiler);

  await profiler.span("load-items", async () => {
    mockDb.prepare("SELECT * FROM items").all();
    mockDb.prepare("SELECT * FROM items").all();
  });

  const summary = profiler.summarizeSql("load-items", 10);
  assert.equal(summary.queryCount, 2);
  assert.equal(summary.topQueries[0].totalRows, 4);
  assert.equal(summary.topQueries[0].elasticity, 1.0);
});
