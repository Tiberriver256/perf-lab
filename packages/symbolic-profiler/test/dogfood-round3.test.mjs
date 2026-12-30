import assert from "node:assert/strict";
import test from "node:test";
import {
  autoSynthesizeForFunction,
  createGenericScaler,
  inferParameterSchemas,
  isBatch,
  loadInstrumentedModule,
  profileTarget,
} from "../src/index.mjs";

test("Round 3 Fix 1: VM sandbox exposes Web Crypto (globalThis.crypto) for async hashing", async () => {
  const src = `
    export async function hashItems(items: string[]): Promise<string> {
      const payload = new TextEncoder().encode(items.join("|"));
      const digest = await crypto.subtle.digest("SHA-256", payload);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
  `;
  const inst = loadInstrumentedModule(src, "hash-target.ts");
  const digest = await inst.exports.hashItems(["a", "b"]);
  assert.equal(typeof digest, "string");
  assert.equal(digest.length, 64);

  const prof = await profileTarget({
    sourceText: src,
    filename: "hash-target.ts",
    exportName: "hashItems",
    smallNs: [8, 16, 32],
    largeN: 64,
    calibrationDurationMs: 25,
  });
  assert.ok(prof.projection.predictedLargeMs >= 0);
});

test("Round 3 Fix 2: createGenericScaler does not stretch string-literal union parameters", async () => {
  const src = `
    export type SheetSize = "18x24" | "24x36" | "36x24";
    const SIZES: Record<SheetSize, { id: SheetSize; w: number }> = {
      "18x24": { id: "18x24", w: 1800 },
      "24x36": { id: "24x36", w: 2400 },
      "36x24": { id: "36x24", w: 3600 },
    };
    export function resolveSize(requested: SheetSize | undefined, fallback: SheetSize): string {
      const spec = SIZES[requested ?? fallback];
      return spec.id;
    }
  `;

  const synth = autoSynthesizeForFunction({
    sourceText: src,
    filename: "sizes.ts",
    exportName: "resolveSize",
    rawFn: (req, fb) => req ?? fb,
  });
  const scaled = synth.scaleInput(synth.initialInput, 16);
  assert.equal(isBatch(scaled), true);
  assert.equal(scaled.items.length, 16);
  assert.equal(scaled.items[0].args[1], "18x24");

  const prof = await profileTarget({
    sourceText: src,
    filename: "sizes.ts",
    exportName: "resolveSize",
    smallNs: [8, 16, 32],
    largeN: 64,
    calibrationDurationMs: 25,
  });
  assert.ok(prof.projection.predictedLargeMs >= 0);
});

test("Round 3 Fix 3: scaleObjectWithCollections preserves tuples, empty arrays, and correlated Maps", () => {
  const scaler = createGenericScaler();
  const template = {
    people: [{ id: "p_0", fullName: "Ada", isFocal: true }],
    byId: new Map([["p_0", { id: "p_0", fullName: "Ada", isFocal: true }]]),
    branches: [{ key: "b_0", label: "North" }],
    branchByKey: new Map([["b_0", { key: "b_0", label: "North" }]]),
    spousePairs: [["p_0", "p_1"]],
    emptyLinks: [],
  };

  const scaled = scaler(template, 12);
  assert.equal(scaled.people.length, 12);
  assert.equal(scaled.byId.size, 12);
  for (const person of scaled.people) {
    const lookedUp = scaled.byId.get(person.id);
    assert.equal(lookedUp, person);
    assert.equal(lookedUp.isFocal, true);
  }
  assert.equal(scaled.branchByKey.size, 12);
  for (const branch of scaled.branches) {
    assert.equal(scaled.branchByKey.get(branch.key), branch);
  }
  assert.equal(scaled.spousePairs.length, 12);
  for (const pair of scaled.spousePairs) {
    assert.equal(Array.isArray(pair), true);
    assert.equal(pair.length, 2);
  }
  assert.deepEqual(scaled.emptyLinks, []);
});

test("Round 3 Fix 4: intersection of async-client interfaces preserves async-client schema", () => {
  const src = `
    export interface ReadStore {
      getById(id: string): Promise<string | null>;
    }
    export interface LogStore {
      getRevisionsByBatch(batchId: string): Promise<string[]>;
    }
    export async function runWithRepo(
      deps: { readonly repository: ReadStore & LogStore },
      batchId: string,
    ): Promise<number> {
      const revs = await deps.repository.getRevisionsByBatch(batchId);
      return Array.isArray(revs) ? revs.length : 0;
    }
  `;

  const inferred = inferParameterSchemas(src, "repo-intersection.ts", "runWithRepo");
  const repoSchema = inferred.params[0].schema.props.repository.schema;
  assert.equal(repoSchema.kind, "async-client");
  const methodNames = repoSchema.asyncMethods.map((m) => m.name);
  assert.ok(methodNames.includes("getById"));
  assert.ok(methodNames.includes("getRevisionsByBatch"));

  const synth = autoSynthesizeForFunction({
    sourceText: src,
    filename: "repo-intersection.ts",
    exportName: "runWithRepo",
    rawFn: async () => 0,
  });
  const depsArg = synth.initialInput.args[0];
  assert.equal(typeof depsArg.repository.getRevisionsByBatch, "function");
});
