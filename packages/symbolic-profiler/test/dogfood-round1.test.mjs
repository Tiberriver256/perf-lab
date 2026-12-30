import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  autoSynthesizeForFunction,
  createGenericScaler,
  createIoBoundary,
  discoverShapeWithProxy,
  extractProfileHotspots,
  inferParameterSchemas,
  loadInstrumentedModule,
  loadUninstrumentedModule,
  profileTarget,
} from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "../src");

test("Fix 1: .mjs and .mts files with node:* imports load and profile without --bundle", async () => {
  const mjsSource = `
import path from "node:path";
import crypto from "node:crypto";

export function hashPaths(items) {
  let acc = 0;
  for (let i = 0; i < items.length; i++) {
    const base = path.basename(String(items[i]));
    acc += crypto.createHash("sha256").update(base).digest()[0];
  }
  return acc;
}
`;

  const inst = loadInstrumentedModule(mjsSource, "sample-target.mjs");
  const raw = loadUninstrumentedModule(mjsSource, "sample-target.mjs");
  assert.equal(typeof inst.exports.hashPaths, "function");
  assert.equal(typeof raw.hashPaths, "function");
  const expected = raw.hashPaths(["/tmp/a.txt", "/tmp/b.txt"]);
  assert.equal(inst.exports.hashPaths(["/tmp/a.txt", "/tmp/b.txt"]), expected);

  const mtsSource = `
import path from "node:path";

export function joinAll(parts: string[]): string {
  return path.join(...parts);
}
`;
  const rawMts = loadUninstrumentedModule(mtsSource, "sample-target.mts");
  assert.equal(rawMts.joinAll(["a", "b"]), path.join("a", "b"));

  const report = await profileTarget({
    file: path.join(SRC_DIR, "v8-projector.mjs"),
    exportName: "extractProfileHotspots",
    bundle: false,
    smallNs: [16, 32, 64],
    largeN: 500,
    calibrationDurationMs: 40,
  });

  assert.equal(report.bundle.bundled, false);
  assert.ok(
    report.scaling.globalAlpha >= 0.75 && report.scaling.globalAlpha <= 1.25,
    `Expected ~O(N) alpha for extractProfileHotspots, got ${report.scaling.globalAlpha}`,
  );
  assert.equal(report.projection.hotspots[0]?.fn, "extractProfileHotspots");
});

test("Fix 2: external PascalCase SDK params auto-bind recursive symbolic async clients", async () => {
  const sdkServiceSource = `
import type { WebApi } from "azure-devops-node-api";
import type { Octokit } from "@octokit/rest";

export async function fetchBuildSummary(
  connection: WebApi,
  octokit: Octokit,
  options: { projectId: string; signal?: AbortSignal },
) {
  if (options.signal?.aborted) {
    throw new Error("aborted");
  }
  const testApi = await connection.getTestApi();
  const runs = await testApi.getTestRuns(options.projectId);
  const details = await Promise.all(
    runs.map((run) => testApi.getTestResults(options.projectId, run.id)),
  );
  const issues = await octokit.rest.issues.listIssues({ owner: "org", repo: "app" });
  return {
    runCount: runs.length,
    detailCount: details.reduce((n, list) => n + list.length, 0),
    issueCount: issues.length,
  };
}
`;

  const inferred = inferParameterSchemas(sdkServiceSource, "sdk-service.ts", "fetchBuildSummary");
  assert.equal(inferred.params[0].schema.kind, "async-client");
  assert.equal(inferred.params[0].schema.recursive, true);
  assert.equal(inferred.params[1].schema.kind, "async-client");
  assert.equal(inferred.params[1].schema.recursive, true);
  assert.equal(inferred.params[2].schema.props.signal.schema.props.aborted.schema.value, false);

  const ioBoundary = createIoBoundary();
  const raw = loadUninstrumentedModule(sdkServiceSource, "sdk-service.ts", { ioBoundary });
  const syn = autoSynthesizeForFunction({
    sourceText: sdkServiceSource,
    filename: "sdk-service.ts",
    exportName: "fetchBuildSummary",
    rawFn: raw.fetchBuildSummary,
    ioBoundary,
  });

  assert.deepEqual(
    syn.asyncClientParams.map((p) => p.typeName),
    ["WebApi", "Octokit"],
  );

  const res = await syn.invoke(raw.fetchBuildSummary, syn.seedVariants[0]);
  assert.equal(res.runCount, 2);
  assert.equal(res.detailCount, 4);
  assert.equal(res.issueCount, 2);

  const stats = ioBoundary.getStats();
  assert.ok(stats.totalIoOps >= 5, `Expected >=5 recorded SDK I/O ops, got ${stats.totalIoOps}`);

  const report = await profileTarget({
    sourceText: sdkServiceSource,
    filename: "sdk-service.ts",
    exportName: "fetchBuildSummary",
    smallNs: [4, 8, 16],
    largeN: 64,
    calibrationDurationMs: 40,
  });

  assert.ok(report.ioBreakdown.totalIoOps >= 5);
  assert.ok(report.ioBreakdown.parallelBatches >= 1);
});

test("Fix 3: deep nested array/Map/Record discovery, depth-3 correlated scaling, and harness frame filtering", () => {
  // 3a. Recording proxy discovers indexed for-loops, Number methods, Date methods, and Object.values records
  const probeTarget = (input) => {
    let total = 0;
    for (let i = 0; i < input.bundle.places.length; i++) {
      const p = input.bundle.places[i];
      total += Number(p.lat.toFixed(2));
    }
    for (const doc of Object.values(input.readings.documents)) {
      total += doc.title.length;
    }
    total += input.updatedAt.getTime();
    return total;
  };

  const discovered = discoverShapeWithProxy(probeTarget, [
    { name: "input", optional: false, destructuredProps: null, schema: { kind: "unknown" } },
  ]);
  const rootProps = discovered[0].schema.props;
  assert.equal(rootProps.bundle.schema.props.places.schema.kind, "array");
  assert.equal(rootProps.bundle.schema.props.places.schema.element.props.lat.schema.kind, "number");
  assert.equal(rootProps.readings.schema.props.documents.schema.kind, "record");
  assert.equal(rootProps.updatedAt.schema.kind, "date");

  // 3b. Depth-3 nested object scaling with key correlation and cap/limit scaling
  const scaler = createGenericScaler();
  const template = {
    outer: {
      middle: {
        inner: {
          items: [{ id: "id_0", label: "alpha" }],
        },
      },
    },
    itemsById: new Map([["id_0", { id: "id_0", label: "alpha" }]]),
    requestedMaxResults: 1,
    limitPerKind: 2,
  };

  const scaled = scaler(template, 32);
  assert.equal(scaled.outer.middle.inner.items.length, 32);
  assert.equal(scaled.itemsById.size, 32);
  for (const item of scaled.outer.middle.inner.items) {
    assert.ok(
      scaled.itemsById.has(item.id),
      `Expected itemsById to contain correlated key ${item.id}`,
    );
  }
  assert.ok(
    scaled.requestedMaxResults >= 32,
    `Expected requestedMaxResults >= 32, got ${scaled.requestedMaxResults}`,
  );
  assert.ok(scaled.limitPerKind >= 32, `Expected limitPerKind >= 32, got ${scaled.limitPerKind}`);

  // 3c. extractProfileHotspots filters internal & harness frames
  const syntheticProfile = {
    nodes: [
      { id: 1, callFrame: { functionName: "targetHotFn", url: "target.ts", lineNumber: 10 } },
      {
        id: 2,
        callFrame: {
          functionName: "processTicksAndRejections",
          url: "node:internal/process/task_queues",
          lineNumber: 72,
        },
      },
      {
        id: 3,
        callFrame: {
          functionName: "validateString",
          url: "node:internal/validators",
          lineNumber: 120,
        },
      },
      {
        id: 4,
        callFrame: { functionName: "NodeError", url: "node:internal/errors", lineNumber: 40 },
      },
      {
        id: 5,
        callFrame: {
          functionName: "captureRealV8Profile.minDurationMs",
          url: "file:///repo/packages/symbolic-profiler/src/index.mjs",
          lineNumber: 431,
        },
      },
      {
        id: 6,
        callFrame: {
          functionName: "captureRealV8Profile",
          url: "file:///repo/packages/symbolic-profiler/src/v8-projector.mjs",
          lineNumber: 90,
        },
      },
    ],
    samples: [1, 2, 3, 4, 5, 6],
    timeDeltas: [100, 200, 200, 200, 200, 200],
  };

  const { hotspots } = extractProfileHotspots(syntheticProfile);
  assert.deepEqual(
    hotspots.map((h) => h.fn),
    ["targetHotFn"],
  );
  assert.equal(hotspots[0].pct, 100);
});
