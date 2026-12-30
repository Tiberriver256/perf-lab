import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  autoSynthesizeForFunction,
  discoverShapeWithProxy,
  inferParameterSchemas,
  invokeSynthesized,
  isBatch,
  isMultiArg,
  profileTarget,
  validateCpuProfile,
} from "../src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(__dirname, "../src/cli.mjs");

test("inferParameterSchemas parses interfaces, type aliases, destructured params, collections, unions, and optionals", () => {
  const src = `
    type Mode = "fast" | "slow";
    interface Item {
      id: string;
      count?: number;
    }
    interface Options {
      mode: Mode;
      enabled: boolean;
      items: readonly Item[];
      lookup: ReadonlyMap<string, Item>;
      tags: ReadonlySet<string>;
      note: string | null;
    }
    export function processBatch({ mode, enabled, items, lookup, tags, note }: Options, limit: number): number {
      return items.length + limit;
    }
  `;

  const res = inferParameterSchemas(src, "sample.ts", "processBatch");
  assert.equal(res.found, true);
  assert.equal(res.params.length, 2);

  const p0 = res.params[0].schema;
  assert.equal(p0.kind, "object");
  assert.equal(p0.name, "Options");
  assert.deepEqual(p0.props.mode.schema.literals, ["fast", "slow"]);
  assert.equal(p0.props.enabled.schema.kind, "boolean");
  assert.equal(p0.props.items.schema.kind, "array");
  assert.equal(p0.props.items.schema.element.kind, "object");
  assert.equal(p0.props.items.schema.element.props.id.schema.kind, "string");
  assert.equal(p0.props.items.schema.element.props.count.optional, true);
  assert.equal(p0.props.lookup.schema.kind, "map");
  assert.equal(p0.props.tags.schema.kind, "set");
  assert.equal(p0.props.note.schema.nullable, true);
  assert.equal(res.params[1].schema.kind, "number");
});

test("discoverShapeWithProxy infers nested object, array, and Map shapes for untyped JS and external types", () => {
  // Untyped JS function reading nested properties + Map.get + Array.map
  function untypedMerge(args) {
    return args.rows.map((row) => {
      const prev = args.prevById.get(row.id);
      return `${row.kind}:${row.sequence}:${prev.text}`;
    });
  }

  const baseParams = [
    { name: "args", optional: false, destructuredProps: null, schema: { kind: "unknown" } },
  ];
  const refined = discoverShapeWithProxy(untypedMerge, baseParams);
  const root = refined[0].schema;

  assert.equal(root.kind, "object");
  assert.equal(root.props.rows.schema.kind, "array");
  assert.equal(root.props.rows.schema.element.kind, "object");
  assert.ok("id" in root.props.rows.schema.element.props);
  assert.ok("kind" in root.props.rows.schema.element.props);
  assert.ok("sequence" in root.props.rows.schema.element.props);
  assert.equal(root.props.rows.schema.element.props.sequence.schema.kind, "number");
  assert.equal(root.props.prevById.schema.kind, "map");
  assert.equal(root.props.prevById.schema.value.kind, "object");
  assert.ok("text" in root.props.prevById.schema.value.props);
});

test("autoSynthesizeForFunction generates correlated Array+Map variants and lockstep parametric scaler", () => {
  const src = `
    import type { ExternalRow } from "external-pkg";
    interface Args {
      nextRows: readonly ExternalRow[];
      previousRowsById: ReadonlyMap<string, ExternalRow>;
    }
    export function diffRows({ nextRows, previousRowsById }: Args): number {
      let changed = 0;
      for (const row of nextRows) {
        const prev = previousRowsById.get(row.id);
        if (prev && prev.label !== row.label) changed++;
      }
      return changed;
    }
  `;

  function diffRows({ nextRows, previousRowsById }) {
    let changed = 0;
    for (const row of nextRows) {
      const prev = previousRowsById.get(row.id);
      if (prev && prev.label !== row.label) changed++;
    }
    return changed;
  }

  const synth = autoSynthesizeForFunction({
    sourceText: src,
    filename: "diff.ts",
    exportName: "diffRows",
    rawFn: diffRows,
  });

  // Should have discovered ExternalRow.id and ExternalRow.label via Proxy
  const elemProps = synth.params[0].schema.props.nextRows.schema.element.props;
  assert.ok("id" in elemProps);
  assert.ok("label" in elemProps);

  // At least one correlated variant should trigger `changed > 0`
  const hasDiffVariant = synth.seedVariants.some((v) => diffRows(v) > 0);
  assert.equal(
    hasDiffVariant,
    true,
    "correlated variant should share keys and differ in non-key field",
  );

  // Generic scaler should scale Array and Map in lockstep to size N
  const diffVariant = synth.seedVariants.find((v) => diffRows(v) > 0);
  const scaled = synth.scaleInput(diffVariant, 25);
  assert.equal(scaled.nextRows.length, 25);
  assert.equal(scaled.previousRowsById.size, 25);
  assert.equal(
    diffRows(scaled),
    25,
    "all 25 scaled rows should match Map keys and trigger diff branch",
  );
});

test("autoSynthesizeForFunction handles scalar-object batching and multi-parameter functions", () => {
  const scalarSrc = `
    export function checkFlag(opts: { enabled: boolean; href?: string }): boolean {
      return Boolean(opts.enabled && opts.href);
    }
  `;
  const scalarSynth = autoSynthesizeForFunction({
    sourceText: scalarSrc,
    filename: "scalar.ts",
    exportName: "checkFlag",
    rawFn: (o) => Boolean(o.enabled && o.href),
  });
  const batched = scalarSynth.scaleInput({ enabled: true, href: "http://127.0.0.1:3000" }, 10);
  assert.equal(isBatch(batched), true);
  assert.equal(batched.items.length, 10);

  const multiSrc = `
    export function prefixLen(tag: string, body: string): number {
      if (tag === "skip") return 0;
      return body.length;
    }
  `;
  const multiSynth = autoSynthesizeForFunction({
    sourceText: multiSrc,
    filename: "multi.ts",
    exportName: "prefixLen",
    rawFn: (tag, body) => (tag === "skip" ? 0 : body.length),
  });
  assert.equal(multiSynth.paramCount, 2);
  assert.equal(isMultiArg(multiSynth.initialInput), true);
  let calledWith = null;
  invokeSynthesized((a, b) => {
    calledWith = [a, b];
  }, multiSynth.initialInput);
  assert.equal(calledWith.length, 2);
});

test("profileTarget works with ZERO initialInput, ZERO schemaHint, and ZERO scaleSymbolicInput", async () => {
  const src = `
    export function countPairs(args: {
      enabled: boolean;
      key: string;
      rows: Array<{ key: string; tag: string }>;
    }): number {
      if (!args.enabled || args.rows.length === 0) return 0;
      const target = args.rows.find((r) => r.key === args.key);
      if (!target) return 0;
      let count = 0;
      for (let i = 0; i < args.rows.length; i++) {
        for (let j = 0; j < args.rows.length; j++) {
          if (args.rows[i].tag === args.rows[j].tag) count++;
        }
      }
      return count;
    }
  `;

  const res = await profileTarget({
    sourceText: src,
    filename: "pairs.ts",
    exportName: "countPairs",
    smallNs: [10, 20, 40],
    largeN: 200,
    calibrationDurationMs: 50,
  });

  assert.equal(res.synthesis.autoSynthesized, true);
  assert.equal(validateCpuProfile(res.cpuProfile).valid, true);
  assert.ok(res.concolic.bestCost > res.concolic.seedCost);
  assert.ok(
    Math.abs(res.scaling.globalAlpha - 2.0) < 0.2,
    `expected O(N^2) alpha ~2.0, got ${res.scaling.globalAlpha}`,
  );
});

test("CLI runs in zero-hint mode without --seed on real TypeScript file", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-cli-ts-"));
  try {
    const tsFile = path.join(tmpDir, "compute-muted-prefix-length.ts");
    fs.writeFileSync(
      tsFile,
      `
export interface TimelineItem {
  id: string;
  muted: boolean;
}
export function computeMutedPrefixLength(items: TimelineItem[]): number {
  let count = 0;
  for (let i = 0; i < items.length; i++) {
    if (!items[i].muted) break;
    count++;
  }
  return count;
}
`,
    );
    const out = execFileSync(
      process.execPath,
      [
        cliPath,
        "--file",
        tsFile,
        "--export",
        "computeMutedPrefixLength",
        "--small-ns",
        "16,32,64",
        "--large-n",
        "500",
      ],
      { encoding: "utf8" },
    );
    assert.match(out, /Target: compute-muted-prefix-length\.ts#computeMutedPrefixLength/);
    assert.match(out, /Global symbolic alpha:/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("inferParameterSchemas synthesizes callable TypeScript interfaces (e.g. Event<T>) as functions", () => {
  const source = `
export interface IDisposable {
  dispose(): void;
}
export interface Event<T> {
  (listener: (e: T) => unknown): IDisposable;
}
export interface IOptions {
  onDidChange: Event<void>;
  enabled(): boolean;
}
export class Watcher {
  constructor(private readonly opts: IOptions) {
    this.opts.onDidChange(() => {});
  }
  isOn() {
    return this.opts.enabled();
  }
}
`;
  const inferred = inferParameterSchemas(source, "watcher.ts", "Watcher.constructor");
  assert.equal(inferred.found, true);
  assert.equal(inferred.params.length, 1);
  assert.equal(inferred.params[0].schema.props.onDidChange.schema.kind, "function");
});
