import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import zlib from "node:zlib";

import {
  crc32,
  discoverFactoryRoutes,
  synthesizeFormattedPayload,
  synthesizeFromZodAst,
  synthesizeFromZodSchema,
} from "../src/zod-and-format-synth.mjs";

import {
  createDeterministicSandbox,
  createMulberry32,
  extractInterproceduralConstraints,
  prioritizeBranches,
  solveBitwiseConstraint,
  solveDateConstraint,
  solveFloatConvergence,
  synthesizeRelationalGraph,
} from "../src/advanced-solver.mjs";

// ============================================================================
// Blind Spot #6: Zod Schema Synthesis (Live v3/v4 + TypeScript AST)
// ============================================================================

test("synthesizeFromZodSchema handles live Zod v3 (_def) objects, unions, constraints, and optionals", () => {
  const zodV3User = {
    _def: {
      typeName: "ZodObject",
      shape: () => ({
        id: { _def: { typeName: "ZodString", checks: [{ kind: "uuid" }] } },
        email: { _def: { typeName: "ZodString", checks: [{ kind: "email" }] } },
        website: { _def: { typeName: "ZodString", checks: [{ kind: "url" }] } },
        bio: {
          _def: {
            typeName: "ZodString",
            checks: [
              { kind: "min", value: 12 },
              { kind: "max", value: 20 },
            ],
          },
        },
        age: {
          _def: {
            typeName: "ZodNumber",
            checks: [{ kind: "min", value: 18 }, { kind: "max", value: 65 }, { kind: "int" }],
          },
        },
        role: { _def: { typeName: "ZodEnum", values: ["admin", "member", "guest"] } },
        tags: {
          _def: {
            typeName: "ZodArray",
            type: { _def: { typeName: "ZodString", checks: [{ kind: "min", value: 3 }] } },
            minLength: { value: 2 },
          },
        },
        nickname: {
          _def: {
            typeName: "ZodOptional",
            innerType: { _def: { typeName: "ZodString", checks: [] } },
          },
        },
        event: {
          _def: {
            typeName: "ZodDiscriminatedUnion",
            discriminator: "kind",
            options: [
              {
                _def: {
                  typeName: "ZodObject",
                  shape: {
                    kind: { _def: { typeName: "ZodLiteral", value: "click" } },
                    x: { _def: { typeName: "ZodNumber", checks: [{ kind: "int" }] } },
                  },
                },
              },
              {
                _def: {
                  typeName: "ZodObject",
                  shape: {
                    kind: { _def: { typeName: "ZodLiteral", value: "scroll" } },
                    deltaY: { _def: { typeName: "ZodNumber", checks: [] } },
                  },
                },
              },
            ],
          },
        },
      }),
    },
  };

  const val = synthesizeFromZodSchema(zodV3User);
  assert.match(val.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.match(val.email, /^[^@\s]+@[^@\s]+\.[^@\s]+$/);
  assert.match(val.website, /^https?:\/\/.+/);
  assert.ok(val.bio.length >= 12 && val.bio.length <= 20, `bio length=${val.bio.length}`);
  assert.ok(Number.isInteger(val.age) && val.age >= 18 && val.age <= 65, `age=${val.age}`);
  assert.equal(val.role, "admin");
  assert.ok(Array.isArray(val.tags) && val.tags.length === 2);
  assert.ok(val.tags[0].length >= 3);
  assert.equal(typeof val.nickname, "string");
  assert.deepEqual(val.event.kind, "click");
  assert.ok(Number.isInteger(val.event.x));

  // Variant selection & excluding optionals
  const val2 = synthesizeFromZodSchema(zodV3User, { variantIndex: 1, includeOptionals: false });
  assert.equal(val2.role, "member");
  assert.equal(val2.event.kind, "scroll");
  assert.equal("nickname" in val2, false);
});

test("synthesizeFromZodSchema handles live Zod v4 (_zod.def) schemas", () => {
  const zodV4Order = {
    _zod: {
      def: {
        type: "object",
        shape: {
          contactEmail: {
            _zod: {
              def: {
                type: "string",
                checks: [{ _zod: { def: { check: "string_format", format: "email" } } }],
              },
            },
          },
          quantity: {
            _zod: {
              def: {
                type: "number",
                checks: [
                  { _zod: { def: { check: "greater_than", value: 0, inclusive: false } } },
                  { _zod: { def: { check: "less_than", value: 10, inclusive: true } } },
                  { _zod: { def: { check: "number_format", format: "safeint" } } },
                ],
              },
            },
          },
          status: {
            _zod: {
              def: {
                type: "enum",
                entries: { PENDING: "pending", PAID: "paid" },
              },
            },
          },
        },
      },
    },
  };

  const order = synthesizeFromZodSchema(zodV4Order);
  assert.match(order.contactEmail, /^[^@\s]+@[^@\s]+\.[^@\s]+$/);
  assert.ok(Number.isInteger(order.quantity) && order.quantity > 0 && order.quantity <= 10);
  assert.equal(order.status, "pending");
});

test("synthesizeFromZodAst synthesizes complex Zod schemas from TypeScript source via AST", () => {
  const src = `
    import { z } from "zod";

    const AddressSchema = z.object({
      zip: z.string().min(5).max(10),
      url: z.string().url(),
    });

    export const PayloadSchema = z.object({
      requestId: z.string().uuid(),
      email: z.string().email(),
      retries: z.number().min(1).max(5).int(),
      mode: z.enum(["fast", "thorough"]),
      tags: z.array(z.string().min(4)).min(2),
      note: z.string().optional(),
      address: AddressSchema,
      action: z.discriminatedUnion("type", [
        z.object({ type: z.literal("create"), name: z.string().min(3) }),
        z.object({ type: z.literal("delete"), id: z.number().int().min(100) }),
      ]),
      fallback: z.union([z.string().min(2), z.number().int()]),
    });
  `;

  const v0 = synthesizeFromZodAst(src, "PayloadSchema", { variantIndex: 0 });
  assert.match(v0.requestId, /^[0-9a-f-]{36}$/i);
  assert.match(v0.email, /^[^@\s]+@[^@\s]+\.[^@\s]+$/);
  assert.ok(Number.isInteger(v0.retries) && v0.retries >= 1 && v0.retries <= 5);
  assert.equal(v0.mode, "fast");
  assert.equal(v0.tags.length, 2);
  assert.ok(v0.tags.every((t) => t.length >= 4));
  assert.equal(typeof v0.note, "string");
  assert.ok(v0.address.zip.length >= 5 && v0.address.zip.length <= 10);
  assert.match(v0.address.url, /^https?:\/\//);
  assert.equal(v0.action.type, "create");
  assert.ok(v0.action.name.length >= 3);
  assert.equal(typeof v0.fallback, "string");

  const v1 = synthesizeFromZodAst(src, "PayloadSchema", {
    variantIndex: 1,
    includeOptionals: false,
  });
  assert.equal(v1.mode, "thorough");
  assert.equal(v1.action.type, "delete");
  assert.ok(Number.isInteger(v1.action.id) && v1.action.id >= 100);
  assert.equal(typeof v1.fallback, "number");
  assert.equal("note" in v1, false);
});

// ============================================================================
// Blind Spot #6: Factory-Closure Route Discovery
// ============================================================================

test("discoverFactoryRoutes finds Express/Router/MCP/registerRoute handlers inside factory closures", () => {
  const src = `
    export function createApiServer(app, router, mcpServer) {
      app.get("/health", (req, res) => res.json({ ok: true }));
      app.post("/users", authMiddleware, async (req, res) => {
        return res.status(201).json(req.body);
      });
      router.delete("/users/:id", deleteUserHandler);
      router.route("/items").put((req, res) => res.end());
      mcpServer.tool("run_benchmark", { target: "string" }, async (args) => args);
      registerRoute("PATCH", "/settings", updateSettings);
    }
  `;

  const routes = discoverFactoryRoutes(src, "server.ts");
  assert.equal(routes.length, 6);

  const byKey = new Map(routes.map((r) => [`${r.method}:${r.path}`, r]));
  assert.equal(byKey.get("GET:/health").factoryName, "createApiServer");
  assert.equal(byKey.get("GET:/health").isInsideFactory, true);
  assert.deepEqual(byKey.get("GET:/health").handlerParams, ["req", "res"]);

  assert.equal(byKey.get("POST:/users").handlerKind, "arrow");
  assert.equal(byKey.get("DELETE:/users/:id").handlerKind, "identifier");
  assert.equal(byKey.get("DELETE:/users/:id").handlerName, "deleteUserHandler");
  assert.equal(byKey.get("PUT:/items").receiver, "router");
  assert.equal(byKey.get("TOOL:run_benchmark").kind, "tool");
  assert.equal(byKey.get("PATCH:/settings").callee, "registerRoute");
});

// ============================================================================
// Blind Spot #14: Format-Gated Binary / Magic-Byte & Checksum Generators
// ============================================================================

test("synthesizeFormattedPayload generates spec-valid PNG with verified CRC32 and zlib IDAT", () => {
  const png = synthesizeFormattedPayload("png", { width: 4, height: 3 });
  assert.ok(Buffer.isBuffer(png));
  assert.deepEqual(
    png.subarray(0, 8),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );

  // Parse chunks and verify every single chunk's CRC32
  let offset = 8;
  const chunks = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString("ascii");
    const data = png.subarray(offset + 8, offset + 8 + length);
    const storedCrc = png.readUInt32BE(offset + 8 + length);
    const computedCrc = crc32(png.subarray(offset + 4, offset + 8 + length));
    assert.equal(storedCrc, computedCrc, `CRC32 mismatch for PNG chunk ${type}`);
    chunks.push({ type, length, data });
    offset += 12 + length;
  }

  assert.deepEqual(
    chunks.map((c) => c.type),
    ["IHDR", "IDAT", "IEND"],
  );
  assert.equal(chunks[0].data.readUInt32BE(0), 4);
  assert.equal(chunks[0].data.readUInt32BE(4), 3);

  // Decompress IDAT and verify scanline size: height * (1 filter byte + width * 3 RGB bytes)
  const inflated = zlib.inflateSync(chunks[1].data);
  assert.equal(inflated.length, 3 * (1 + 4 * 3));
});

test("synthesizeFormattedPayload generates valid JPEG, PDF, gzip, ZIP, and sha256-matched payloads", () => {
  // JPEG: SOI + APP0 + SOF0 + EOI
  const jpeg = synthesizeFormattedPayload("jpeg", { width: 16, height: 12 });
  assert.equal(jpeg[0], 0xff);
  assert.equal(jpeg[1], 0xd8);
  assert.equal(jpeg[jpeg.length - 2], 0xff);
  assert.equal(jpeg[jpeg.length - 1], 0xd9);
  const sof0Idx = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(sof0Idx > 0, "SOF0 marker present");
  assert.equal(jpeg.readUInt16BE(sof0Idx + 5), 12);
  assert.equal(jpeg.readUInt16BE(sof0Idx + 7), 16);

  // PDF: %PDF-1.4 + valid xref byte offset + %%EOF
  const pdf = synthesizeFormattedPayload("pdf", { text: "Profile Test" });
  const pdfStr = pdf.toString("utf8");
  assert.ok(pdfStr.startsWith("%PDF-1.4\n"));
  assert.ok(pdfStr.includes("%%EOF"));
  const startXrefMatch = pdfStr.match(/startxref\n(\d+)\n%%EOF/);
  assert.ok(startXrefMatch, "startxref present");
  const xrefPos = Number(startXrefMatch[1]);
  assert.equal(pdf.subarray(xrefPos, xrefPos + 4).toString("ascii"), "xref");

  // GZIP: real decompression via zlib.gunzipSync
  const gzip = synthesizeFormattedPayload("gzip", { content: "concolic-gzip-data" });
  assert.equal(gzip[0], 0x1f);
  assert.equal(gzip[1], 0x8b);
  assert.equal(zlib.gunzipSync(gzip).toString("utf8"), "concolic-gzip-data");

  // ZIP: local header + CRC32 + central directory + EOCD
  const zip = synthesizeFormattedPayload("zip", { filename: "data.txt", content: "zip-body" });
  assert.equal(zip.readUInt32LE(0), 0x04034b50); // PK\x03\x04
  assert.equal(zip.readUInt32LE(14), crc32(Buffer.from("zip-body", "utf8")));
  const eocdIdx = zip.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocdIdx > 0, "EOCD signature present");
  const cdOffset = zip.readUInt32LE(eocdIdx + 16);
  assert.equal(zip.readUInt32LE(cdOffset), 0x02014b50); // PK\x01\x02

  // SHA-256 matched pair
  const pair = synthesizeFormattedPayload("sha256-matched", { content: "verify-me" });
  assert.equal(pair.payload, "verify-me");
  const expectedHash = crypto.createHash("sha256").update(pair.payload).digest("hex");
  assert.equal(pair.sha256, expectedHash);
});

// ============================================================================
// Blind Spot #13: Inter-Procedural Constraint Propagation
// ============================================================================

test("extractInterproceduralConstraints propagates callee branch constraints across 1-3 call hops", () => {
  const src = `
    function isAdult(years) {
      if (years >= 18) return true;
      return false;
    }

    function validateProfile(profile) {
      if (profile.active === true) {
        return isAdult(profile.age);
      }
      return false;
    }

    function handleSignup(req) {
      const user = req.body.user;
      if (req.method === "POST") {
        return validateProfile(user);
      }
      return false;
    }
  `;

  const res = extractInterproceduralConstraints(src, "handleSignup", 3);
  assert.equal(res.entryFn, "handleSignup");
  assert.deepEqual(res.entryParams, ["req"]);

  const exprs = res.constraints.map((c) => c.expr);
  assert.ok(exprs.includes('req.method === "POST"'), `direct constraint missing: ${exprs}`);
  assert.ok(exprs.includes("req.body.user.active === true"), `1-hop constraint missing: ${exprs}`);
  assert.ok(exprs.includes("req.body.user.age >= 18"), `2-hop constraint missing: ${exprs}`);

  const twoHop = res.constraints.find((c) => c.expr === "req.body.user.age >= 18");
  assert.equal(twoHop.depth, 2);
  assert.deepEqual(twoHop.callChain, ["handleSignup", "validateProfile", "isAdult"]);
  assert.equal(twoHop.rootParam, "req");

  // Respect maxDepth = 1 (should NOT descend into isAdult at depth 2)
  const shallow = extractInterproceduralConstraints(src, "handleSignup", 1);
  assert.equal(
    shallow.constraints.some((c) => c.callee === "isAdult"),
    false,
  );
});

// ============================================================================
// Blind Spot #15: Bitwise, Date/Clock, & Floating-Point Convergence Solvers
// ============================================================================

test("solveBitwiseConstraint solves mask tests, equalities, OR, conjunctions, and detects UNSAT", () => {
  const r1 = solveBitwiseConstraint("(flags & 0x04) !== 0");
  assert.equal(r1.sat, true);
  assert.equal((r1.value & 0x04) !== 0, true);

  const r2 = solveBitwiseConstraint("(flags & 0x0f) === 0x05");
  assert.equal(r2.sat, true);
  assert.equal(r2.value & 0x0f, 0x05);

  const r3 = solveBitwiseConstraint("(mode | 0x02) === 0x06");
  assert.equal(r3.sat, true);
  assert.equal(r3.value | 0x02, 0x06);

  const r4 = solveBitwiseConstraint(
    "(flags & 0x04) !== 0 && (flags & 0x01) === 0 && (flags & 0x08) === 0x08",
  );
  assert.equal(r4.sat, true);
  assert.equal((r4.value & 0x04) !== 0, true);
  assert.equal(r4.value & 0x01, 0);
  assert.equal(r4.value & 0x08, 0x08);

  // UNSAT cases
  assert.equal(solveBitwiseConstraint("(x & 0x01) === 0x02").sat, false);
  assert.equal(solveBitwiseConstraint("(x & 0x04) === 0x04 && (x & 0x04) === 0").sat, false);
});

test("solveDateConstraint solves relative clock comparisons and intervals against frozenNowMs", () => {
  const now = 1_700_000_000_000;

  const r1 = solveDateConstraint("expiresAt < Date.now()", now);
  assert.equal(r1.sat, true);
  assert.equal(r1.variable, "expiresAt");
  assert.ok(r1.value < now);

  const r2 = solveDateConstraint(
    "createdAt > Date.now() - 3600000 && createdAt <= Date.now()",
    now,
  );
  assert.equal(r2.sat, true);
  assert.ok(r2.value > now - 3_600_000 && r2.value <= now);

  const r3 = solveDateConstraint("Date.now() - lastSeen > 5000", now);
  assert.equal(r3.sat, true);
  assert.equal(r3.variable, "lastSeen");
  assert.ok(now - r3.value > 5000);

  // UNSAT interval
  const r4 = solveDateConstraint("ts > Date.now() && ts < Date.now() - 1000", now);
  assert.equal(r4.sat, false);
});

test("solveFloatConvergence solves epsilon convergence and divergence constraints", () => {
  const r1 = solveFloatConvergence("Math.abs(a - b) < 1e-6");
  assert.equal(r1.sat, true);
  assert.ok(Math.abs(r1.values.a - r1.values.b) < 1e-6);

  const r2 = solveFloatConvergence("Math.abs(x - 3.14159) <= 0.001");
  assert.equal(r2.sat, true);
  assert.ok(Math.abs(r2.values.x - Math.PI) <= 0.001);

  const r3 = solveFloatConvergence("Math.abs(prev - next) > 1e-3");
  assert.equal(r3.sat, true);
  assert.ok(Math.abs(r3.values.prev - r3.values.next) > 1e-3);

  const r4 = solveFloatConvergence("Math.abs(a - b) < 0");
  assert.equal(r4.sat, false);
});

// ============================================================================
// Blind Spot #16: Relational Graph Invariants & Budget Prioritization
// ============================================================================

test("synthesizeRelationalGraph maintains valid foreign keys, parent/child inverses, and fanout", () => {
  const g1 = synthesizeRelationalGraph({ nodeCount: 15, edgeRatio: 2.0, fanout: 3, seed: 99 });
  const g2 = synthesizeRelationalGraph({ nodeCount: 15, edgeRatio: 2.0, fanout: 3, seed: 99 });

  assert.deepEqual(g1, g2); // deterministic
  assert.equal(g1.nodes.length, 15);
  assert.equal(g1.edges.length, 30);
  assert.ok(g1.invariants.maxObservedFanout <= 3);

  const idSet = new Set(g1.nodes.map((n) => n.id));
  for (const edge of g1.edges) {
    assert.ok(idSet.has(edge.from), `missing edge.from ${edge.from}`);
    assert.ok(idSet.has(edge.to), `missing edge.to ${edge.to}`);
    assert.notEqual(edge.from, edge.to);
  }

  // Exact inverse check between parentById and childrenByParent
  for (const node of g1.nodes) {
    const p = g1.parentById[node.id];
    assert.equal(p, node.parentId);
    if (p !== null) {
      assert.ok(idSet.has(p));
      assert.ok(g1.childrenByParent[p].includes(node.id));
    }
  }
  for (const [parentId, children] of Object.entries(g1.childrenByParent)) {
    for (const childId of children) {
      assert.equal(g1.parentById[childId], parentId);
    }
  }
});

test("prioritizeBranches ranks by novelty + cost gradient and enforces budget", () => {
  const candidates = [
    { id: "hot-visited", visitCount: 50, costGradient: 10, budgetCost: 2 },
    { id: "novel-heavy", visitCount: 0, costGradient: 1000, budgetCost: 3 },
    { id: "novel-light", visitCount: 0, costGradient: 5, budgetCost: 1 },
    { id: "semi-novel-heavy", visitCount: 1, costGradient: 500, budgetCost: 2 },
  ];

  const ranked = prioritizeBranches(candidates);
  assert.equal(ranked[0].id, "novel-heavy");
  assert.equal(ranked[ranked.length - 1].id, "hot-visited");
  assert.ok(ranked[0].score > ranked[1].score);

  const budgeted = prioritizeBranches(candidates, { budget: 4 });
  assert.deepEqual(
    budgeted.map((c) => c.id),
    ["novel-heavy", "novel-light"],
  );
});

// ============================================================================
// Blind Spot #17: Deterministic Environment & State-Reset Harness
// ============================================================================

test("createDeterministicSandbox seeds Mulberry32, freezes clocks, resets env, and restores globals", () => {
  const origRandom = Math.random;
  const origDateNow = Date.now;
  const envKey = "__SYMBOLIC_PROFILER_TEST_SANDBOX_KEY__";
  const leakedKey = "__SYMBOLIC_PROFILER_TEST_LEAKED_KEY__";
  delete process.env[envKey];
  delete process.env[leakedKey];

  const sandbox = createDeterministicSandbox({
    seed: 1337,
    nowMs: 1700000000000,
    env: { [envKey]: "deterministic" },
  });

  try {
    assert.equal(Date.now(), 1700000000000);
    assert.equal(performance.now(), 0);
    assert.equal(process.env[envKey], "deterministic");

    const seq1 = [Math.random(), Math.random(), Math.random()];
    const directPrng = createMulberry32(1337);
    assert.deepEqual(seq1, [directPrng(), directPrng(), directPrng()]);

    sandbox.advanceTime(2500);
    assert.equal(Date.now(), 1700000002500);
    assert.equal(performance.now(), 2500);

    process.env[envKey] = "mutated";
    process.env[leakedKey] = "leak";

    // Reset must restore PRNG sequence, frozen clock, and env snapshot
    sandbox.reset();
    const seq2 = [Math.random(), Math.random(), Math.random()];
    assert.deepEqual(seq2, seq1);
    assert.equal(Date.now(), 1700000000000);
    assert.equal(performance.now(), 0);
    assert.equal(process.env[envKey], "deterministic");
    assert.equal(process.env[leakedKey], undefined);
  } finally {
    sandbox.restore();
  }

  assert.equal(Math.random, origRandom);
  assert.equal(Date.now, origDateNow);
  assert.equal(process.env[envKey], undefined);
  assert.equal(process.env[leakedKey], undefined);
});
