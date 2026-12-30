import test from "node:test";
import assert from "node:assert/strict";
import {
  autoSynthesizeForFunction,
  computeBottleneckRiskScore,
  createIoBoundary,
  inferParameterSchemas,
  profileTarget,
} from "../src/index.mjs";

test("TypeQueryNode (typeof fetch) synthesizes callable symbolic fetch on standalone params and async-client props", async () => {
  const sourceText = `
    export interface TransportContext {
      readonly cwd: string;
      readonly fetchImpl?: typeof fetch;
      readonly sleepFn: (ms: number) => Promise<void>;
    }

    export async function fetchGraphql(
      ctx: TransportContext,
      query: string,
      fetchOverride?: typeof fetch,
    ): Promise<Record<string, unknown>> {
      await ctx.sleepFn(10);
      const impl = fetchOverride ?? ctx.fetchImpl;
      if (typeof impl !== "function") {
        throw new TypeError("fetchImpl is not a function");
      }
      const resp = await impl("https://api.example.com/graphql", {
        method: "POST",
        body: JSON.stringify({ query }),
      });
      const buf = Buffer.from(await resp.arrayBuffer());
      const parsed = JSON.parse(buf.toString("utf8"));
      return parsed;
    }
  `;

  const ioBoundary = createIoBoundary();
  const inferred = inferParameterSchemas(sourceText, "transport.ts", "fetchGraphql");
  assert.equal(inferred.found, true);
  assert.equal(inferred.params[0].schema.kind, "async-client");
  assert.equal(inferred.params[0].schema.props.fetchImpl.schema.kind, "function");
  assert.equal(inferred.params[0].schema.props.fetchImpl.schema.isFetch, true);
  assert.equal(inferred.params[2].schema.kind, "function");
  assert.equal(inferred.params[2].schema.isFetch, true);

  const res = await profileTarget({
    sourceText,
    filename: "transport.ts",
    exportName: "fetchGraphql",
    ioBoundary,
    fastSweep: true,
  });
  assert.ok(res.scaling, "profileTarget should succeed without fetchImpl TypeError");
});

test("Cloudflare Workers bindings (R2Bucket, KVNamespace, D1Database, DurableObjectNamespace, Fetcher) bind to ioBoundary client proxies and ReadableStream has .cancel()", async () => {
  const sourceText = `
    export interface R2Bucket {
      get(key: string): Promise<{ body: ReadableStream<Uint8Array>; contentType: string; sizeBytes: number } | null>;
    }
    export interface KVNamespace {
      get(key: string): Promise<string | null>;
    }
    export interface D1Database {
      prepare(sql: string): { bind(...args: unknown[]): { all(): Promise<{ results: unknown[] }> } };
    }
    export interface DurableObjectNamespace {
      idFromName(name: string): string;
      get(id: string): { fetch(req: Request): Promise<Response> };
    }
    export interface Fetcher {
      fetch(input: string): Promise<Response>;
    }

    export async function inspectCloudBindings(
      bucket: R2Bucket,
      kv: KVNamespace,
      d1: D1Database,
      doNs: DurableObjectNamespace,
      fetcher: Fetcher,
      keys: readonly string[],
    ): Promise<number> {
      let ok = 0;
      for (const key of keys) {
        const obj = await bucket.get(key);
        if (obj) {
          await obj.body.cancel();
          ok++;
        }
        await kv.get(key);
        await d1.prepare("SELECT 1").bind(key).all();
        const id = doNs.idFromName(key);
        await doNs.get(id);
        await fetcher.fetch("https://example.com/" + key);
      }
      return ok;
    }
  `;

  const inferred = inferParameterSchemas(sourceText, "worker.ts", "inspectCloudBindings");
  for (let i = 0; i < 5; i++) {
    assert.equal(
      inferred.params[i].schema.kind,
      "async-client",
      `param ${inferred.params[i].name} should promote to async-client`,
    );
  }

  const res = await profileTarget({
    sourceText,
    filename: "worker.ts",
    exportName: "inspectCloudBindings",
    fastSweep: true,
  });
  assert.ok(
    res.scaling,
    "profileTarget should succeed with real ReadableStream.cancel() and binding proxies",
  );
});

test("Cross-file z.infer<typeof XSchema> resolves Zod object/array/enum schemas accurately", async () => {
  const schemaSource = `
    import { z } from "zod";

    export const ModeSchema = z.enum(["public", "private"]);
    export const ItemSchema = z.object({
      id: z.string(),
      full_name: z.string(),
      is_living: z.boolean(),
      alt_names: z.array(z.string()),
    });
    export const BundleSchema = z.object({
      meta: z.object({
        build_mode: ModeSchema,
        generated_at: z.string(),
      }),
      people: z.array(ItemSchema),
    });

    export type Bundle = z.infer<typeof BundleSchema>;
    export type Item = z.infer<typeof ItemSchema>;
  `;

  const targetSource = `
    import type { Bundle, Item } from "./schemas.js";

    export function summarizePublicBundle(bundle: Bundle, extraPeople: readonly Item[]): number {
      if (bundle.meta.build_mode !== "public") {
        throw new Error("Expected public bundle, got " + bundle.meta.build_mode);
      }
      let total = 0;
      for (const p of bundle.people) {
        total += p.full_name.trim().length;
        for (const alt of p.alt_names) {
          total += alt.trim().length;
        }
      }
      for (const p of extraPeople) {
        total += p.full_name.trim().length;
      }
      return total;
    }
  `;

  const inferred = inferParameterSchemas(targetSource, "digest.ts", "summarizePublicBundle", {
    extraTypeSources: [{ filename: "schemas.ts", sourceText: schemaSource }],
  });

  const bundleSchema = inferred.params[0].schema;
  assert.equal(bundleSchema.kind, "object");
  assert.equal(bundleSchema.props.meta.schema.kind, "object");
  assert.deepEqual(bundleSchema.props.meta.schema.props.build_mode.schema.literals, [
    "public",
    "private",
  ]);
  assert.equal(bundleSchema.props.people.schema.kind, "array");
  assert.equal(bundleSchema.props.people.schema.element.props.full_name.schema.kind, "string");

  const synth = autoSynthesizeForFunction({
    sourceText: targetSource,
    filename: "digest.ts",
    exportName: "summarizePublicBundle",
    extraTypeSources: [{ filename: "schemas.ts", sourceText: schemaSource }],
  });
  const activeBundle = synth.seedVariants[0].args[0];
  assert.equal(activeBundle.meta.build_mode, "public");
  assert.ok(Array.isArray(activeBundle.people) && activeBundle.people.length >= 2);
  assert.equal(typeof activeBundle.people[0].full_name, "string");
});

test("Deeply nested domain graph correlates sibling Maps, wrapper Maps, edge tuples, foreign keys, and nullable focal singletons across scaling", () => {
  const sourceText = `
    export interface NodeItem {
      readonly id: string;
      readonly title: string;
      readonly branchKey: string;
      readonly spouses: readonly string[];
    }
    export interface BranchInfo {
      readonly key: string;
      readonly label: string;
    }
    export interface BandInfo {
      readonly id: string;
      readonly title: string;
    }
    export interface Track {
      readonly person: NodeItem;
      readonly segments: readonly { readonly bandId: string; readonly start: number; readonly end: number }[];
    }
    export interface GraphArchive {
      readonly title: string;
      readonly people: readonly NodeItem[];
      readonly byId: ReadonlyMap<string, NodeItem>;
      readonly branches: readonly BranchInfo[];
      readonly branchByKey: ReadonlyMap<string, BranchInfo>;
      readonly placeBands: readonly BandInfo[];
      readonly trajectories: ReadonlyMap<string, Track>;
      readonly parentChildEdges: readonly (readonly [string, string])[];
      readonly focalPerson: NodeItem | null;
    }

    export function renderGraph(archive: GraphArchive): number {
      if (archive.people.length === 0) return 0;
      if (!archive.focalPerson) throw new Error("missing focalPerson");
      const bandIds = new Set(archive.placeBands.map((b) => b.id));
      let count = 0;
      for (const p of archive.people) {
        if (!archive.byId.get(p.id)) throw new Error("missing byId for " + p.id);
        if (!archive.branchByKey.get(p.branchKey)) throw new Error("missing branch " + p.branchKey);
        const tr = archive.trajectories.get(p.id);
        if (!tr || !Array.isArray(tr.segments)) throw new Error("missing trajectory for " + p.id);
        for (const seg of tr.segments) {
          if (!bandIds.has(seg.bandId)) throw new Error("unknown bandId " + seg.bandId);
          count++;
        }
      }
      for (const [a, b] of archive.parentChildEdges) {
        if (!archive.byId.has(a) || !archive.byId.has(b)) {
          throw new Error("dangling edge " + a + " -> " + b);
        }
        count++;
      }
      return count;
    }
  `;

  function renderGraph(archive) {
    if (archive.people.length === 0) return 0;
    if (!archive.focalPerson) throw new Error("missing focalPerson");
    const bandIds = new Set(archive.placeBands.map((b) => b.id));
    let count = 0;
    for (const p of archive.people) {
      if (!archive.byId.get(p.id)) throw new Error("missing byId for " + p.id);
      if (!archive.branchByKey.get(p.branchKey)) throw new Error("missing branch " + p.branchKey);
      const tr = archive.trajectories.get(p.id);
      if (!tr || !Array.isArray(tr.segments)) throw new Error("missing trajectory for " + p.id);
      for (const seg of tr.segments) {
        if (!bandIds.has(seg.bandId)) throw new Error("unknown bandId " + seg.bandId);
        count++;
      }
    }
    for (const [a, b] of archive.parentChildEdges) {
      if (!archive.byId.has(a) || !archive.byId.has(b)) {
        throw new Error("dangling edge " + a + " -> " + b);
      }
      count++;
    }
    return count;
  }

  const synth = autoSynthesizeForFunction({
    sourceText,
    filename: "graph.ts",
    exportName: "renderGraph",
    rawFn: renderGraph,
  });

  // Active seed must pass all referential invariants
  assert.ok(renderGraph(synth.seedVariants[0]) > 0);

  // Scaling from both minimal seed (empty collections, null focalPerson) and active seed must pass
  const scaledFromMinimal = synth.scaleInput(synth.initialInput, 12);
  assert.equal(scaledFromMinimal.people.length, 12);
  assert.equal(
    new Set(scaledFromMinimal.placeBands.map((b) => b.id)).size,
    12,
    "placeBands must have distinct ids",
  );
  assert.ok(renderGraph(scaledFromMinimal) > 0);

  const scaledFromActive = synth.scaleInput(synth.seedVariants[0], 16);
  assert.equal(scaledFromActive.people.length, 16);
  assert.ok(renderGraph(scaledFromActive) > 0);
});

test("Synthesized URL strings use https://example.com/... and stay valid URLs when scaled", () => {
  const sourceText = `
    export function parseEndpoint(targetUrl: string): string {
      const parsed = new URL(targetUrl);
      if (parsed.protocol !== "https:" || parsed.hostname === "127.0.0.1") {
        throw new Error("Invalid URL: " + targetUrl);
      }
      return parsed.href;
    }
  `;

  const synth = autoSynthesizeForFunction({
    sourceText,
    filename: "url.ts",
    exportName: "parseEndpoint",
  });

  const activeUrl = synth.seedVariants[0];
  assert.match(activeUrl, /^https:\/\/example\.com\//);
  assert.doesNotMatch(activeUrl, /127\.0\.0\.1/);

  const scaledUrl = synth.scaleInput(activeUrl, 24);
  const parsed = new URL(scaledUrl);
  assert.equal(parsed.protocol, "https:");
  assert.equal(parsed.hostname, "example.com");
  assert.doesNotMatch(scaledUrl, /\s/);
});

test("Precision refinements: O(N log N) sort is not superlinear at small N, headers stay fixed vs rows, and concurrency/batchSize use realistic defaults", () => {
  // 1. O(N log N) alpha ~1.47 on smallNs=[6, 12, 24] must not be flagged as superlinear
  const nLogNRisk = computeBottleneckRiskScore({
    scaling: { globalAlpha: 1.48, globalR2: 1.0, smallNs: [6, 12, 24] },
    ioBreakdown: { ioPattern: "none", ioAlpha: 0, serialAwaitDepth: 0 },
    projection: { predictedCpuMs: 2, predictedTotalWallMs: 2 },
  });
  assert.equal(nLogNRisk.isSuperlinear, false);

  // 2. Realistic concurrency & batchSize defaults prevent bounded-concurrency helpers from looking serial
  const batchSource = `
    export function runBatched(items: number[], options: { concurrency: number; batchSize: number }) {
      return options.concurrency * options.batchSize + items.length;
    }
  `;
  const batchSynth = autoSynthesizeForFunction({
    sourceText: batchSource,
    filename: "batch.ts",
    exportName: "runBatched",
  });
  const activeOpts = batchSynth.seedVariants[0].args[1];
  assert.equal(activeOpts.concurrency, 4);
  assert.equal(activeOpts.batchSize, 10);

  // 3. Column/header metadata arrays stay fixed when sibling rows array scales to N
  const tableSource = `
    export function renderTable(table: { headers: string[]; rows: Array<{ id: string; a: string }> }) {
      return table.rows.length * table.headers.length;
    }
  `;
  const tableSynth = autoSynthesizeForFunction({
    sourceText: tableSource,
    filename: "table.ts",
    exportName: "renderTable",
  });
  const scaledTable = tableSynth.scaleInput(tableSynth.seedVariants[0], 24);
  assert.equal(scaledTable.rows.length, 24);
  assert.ok(
    scaledTable.headers.length <= 4,
    `Expected headers to stay fixed, got ${scaledTable.headers.length}`,
  );
});
