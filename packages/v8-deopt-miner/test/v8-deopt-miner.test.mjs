import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mineV8Deopts, parseTraceDeopt, parseV8Log } from "../src/index.mjs";

test("parseV8Log extracts megamorphic ICs, elements-kind downgrades, and code-deopt while filtering internals", () => {
  const logText = [
    "code-creation,JS,10,1000,0x10000,64,readProp /repo/src/hot.mjs:10:1,0xabc,~",
    "code-creation,JS,10,1010,0x20000,64,getElem /repo/src/hot.mjs:25:1,0xabd,~",
    "code-creation,JS,10,1020,0x30000,64,nodeInternal node:internal/fs/utils:50:1,0xabe,~",
    "code-creation,JS,10,1030,0x40000,64,depFn /repo/node_modules/foo/index.js:12:1,0xabf,~",
    "LoadIC,0x10010,1100,11,10,0,1,0x111,x,,",
    "LoadIC,0x10010,1101,11,10,1,P,0x222,x,,",
    "LoadIC,0x10010,1102,11,10,P,N,0x333,x,,",
    "LoadIC,0x10010,1103,11,10,N,N,0x444,x,,",
    "LoadIC,0x30010,1104,51,5,P,N,0x555,path,,",
    "LoadIC,0x40010,1105,13,5,P,G,0x666,bar,,",
    "KeyedLoadIC,0x20010,1200,26,12,1,P,0x777,0,.HOLES,",
    "KeyedLoadIC,0x20010,1201,26,12,P,G,0x888,10000,DICTIONARY,",
    "code-deopt,1300,128,0x10010,-1,20,deopt-eager,</repo/src/hot.mjs:11:10>,wrong map",
    "code-deopt,1305,128,0x30010,-1,20,deopt-eager,<node:internal/fs/utils:51:5>,wrong map",
  ].join("\n");

  const parsed = parseV8Log(logText, { rootDir: "/repo", includeInternals: false });

  // Only user code megamorphic IC should remain
  assert.equal(
    parsed.megamorphicFindings.length,
    2,
    "readProp LoadIC (N) + getElem KeyedLoadIC (G)",
  );
  const readPropMega = parsed.megamorphicFindings.find((f) => f.fn === "readProp");
  assert.ok(readPropMega);
  assert.equal(readPropMega.file, "src/hot.mjs");
  assert.equal(readPropMega.line, 11);
  assert.equal(readPropMega.key, "x");
  assert.equal(readPropMega.hits, 2);
  assert.equal(readPropMega.distinctMaps, 2);

  // Elements-kind downgrade
  assert.equal(parsed.elementsFindings.length, 1);
  assert.equal(parsed.elementsFindings[0].fn, "getElem");
  assert.ok(parsed.elementsFindings[0].modifiers.includes(".HOLES"));
  assert.ok(parsed.elementsFindings[0].modifiers.includes("DICTIONARY"));

  // Code-deopt filtered out node:internal
  assert.equal(parsed.deoptEvents.length, 1);
  assert.equal(parsed.deoptEvents[0].fnName, "readProp");
  assert.equal(parsed.deoptEvents[0].reason, "wrong map");
  assert.equal(parsed.deoptEvents[0].file, "src/hot.mjs");

  // With includeInternals: true, node: and node_modules are included
  const withInternals = parseV8Log(logText, { rootDir: "/repo", includeInternals: true });
  assert.equal(withInternals.megamorphicFindings.length, 4);
  assert.equal(withInternals.deoptEvents.length, 2);
});

test("parseTraceDeopt parses MAGLEV, TURBOFAN, and anonymous bailout lines", () => {
  const traceText = [
    "[bailout (kind: deopt-eager, reason: wrong map): begin. deoptimizing 0x026a0d404771 <JSFunction readX (sfi = 0x29de375fe161)>, 0x3f1dd9b01969 <Code MAGLEV>, opt id 0, bytecode offset 0, deopt exit 0, FP to SP delta 24, caller SP 0x7fff, pc 0x7fd0]",
    "[bailout (kind: deopt-lazy, reason: not a Smi): begin. deoptimizing 0x026a0d404799 <JSFunction compute (sfi = 0x29de375fe199)>, 0x3f1dd9b02000 <Code TURBOFAN>, opt id 3, bytecode offset 18, deopt exit 2]",
    "[bailout (kind: deopt-eager, reason: Insufficient type feedback for compare operation): begin. deoptimizing 0x026a0d4046a1 <JSFunction (sfi = 0x29de375fe059)>, 0x3f1dd9b02351 <Code MAGLEV>, opt id 1, bytecode offset 73]",
  ].join("\n");

  const events = parseTraceDeopt(traceText);
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], {
    kind: "deopt-eager",
    reason: "wrong map",
    fnName: "readX",
    tier: "MAGLEV",
    optId: 0,
    bytecodeOffset: 0,
  });
  assert.equal(events[1].fnName, "compute");
  assert.equal(events[1].tier, "TURBOFAN");
  assert.equal(events[1].reason, "not a Smi");
  assert.equal(events[2].fnName, "<anonymous>");
});

test("mineV8Deopts end-to-end catches live megamorphic IC, wrong map deopt, and elements-kind downgrade", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "v8-deopt-e2e-"));
  const scriptPath = path.join(tmpDir, "workload.mjs");

  fs.writeFileSync(
    scriptPath,
    `function readX(o) {
  let acc = 0;
  for (let k = 0; k < 4; k++) {
    acc += o.x;
  }
  // Keep bytecode above V8 Maglev/TurboFan max-inlined-bytecode-size (~460 bytes)
  // so the wrong-map deopt is always attributed to readX instead of <anonymous>.
  if (acc < -1e9) {
    let a = acc + 1, b = acc + 2, c = acc + 3, d = acc + 4;
    a = (a ^ b) + (c * d) - (a | c) + (b & d);
    b = (b ^ c) + (d * a) - (b | d) + (c & a);
    c = (c ^ d) + (a * b) - (c | a) + (d & b);
    d = (d ^ a) + (b * c) - (d | b) + (a & c);
    a = (a ^ b) + (c * d) - (a | c) + (b & d);
    b = (b ^ c) + (d * a) - (b | d) + (c & a);
    c = (c ^ d) + (a * b) - (c | a) + (d & b);
    d = (d ^ a) + (b * c) - (d | b) + (a & c);
    a = (a ^ b) + (c * d) - (a | c) + (b & d);
    b = (b ^ c) + (d * a) - (b | d) + (c & a);
    c = (c ^ d) + (a * b) - (c | a) + (d & b);
    d = (d ^ a) + (b * c) - (d | b) + (a & c);
    acc += a + b + c + d;
  }
  return acc;
}

const shapes = [
  { x: 1 },
  { a: 1, x: 2 },
  { b: 1, x: 3 },
  { c: 1, x: 4 },
  { d: 1, x: 5 },
  { e: 1, x: 6 },
  { f: 1, x: 7 },
];

let sum = 0;
for (let i = 0; i < 50000; i++) sum += readX(shapes[0]);
for (let i = 0; i < 10000; i++) sum += readX(shapes[i % shapes.length]);

function readKeyed(arr, idx) {
  return arr[idx];
}

const packed = [1, 2, 3];
const holey = [1, , 3];
const sparse = [];
sparse[100000] = 5;

for (let i = 0; i < 20000; i++) sum += readKeyed(packed, 0) || 0;
for (let i = 0; i < 20000; i++) {
  sum += (readKeyed(holey, 0) || 0) + (readKeyed(sparse, 100000) || 0) + (readKeyed({ 0: 7 }, 0) || 0);
}
if (sum === -1) console.log(sum);
`,
  );

  try {
    const res = mineV8Deopts({
      command: process.execPath,
      args: [scriptPath],
      cwd: tmpDir,
      rootDir: tmpDir,
      timeoutMs: 30000,
    });

    assert.equal(res.exitCode, 0, "workload should exit cleanly");
    assert.ok(res.rawStats.icEvents > 0, "expected IC events");
    assert.ok(res.rawStats.logDeopts > 0 || res.rawStats.traceDeopts > 0, "expected deopt events");

    const mega = res.findings.find(
      (f) => f.rule === "megamorphic-ic" && f.fn === "readX" && f.key === "x",
    );
    assert.ok(
      mega,
      `expected megamorphic-ic finding on readX.x, got: ${JSON.stringify(res.findings)}`,
    );
    assert.equal(mega.file, "workload.mjs");

    const deopt = res.findings.find(
      (f) => f.rule === "deopt-loop" && f.fn === "readX" && /wrong map/i.test(f.reason),
    );
    assert.ok(
      deopt,
      `expected deopt-loop (wrong map) on readX, got: ${JSON.stringify(res.findings)}`,
    );

    const elem = res.findings.find(
      (f) => f.rule === "elements-kind-downgrade" && f.fn === "readKeyed",
    );
    assert.ok(
      elem,
      `expected elements-kind-downgrade on readKeyed, got: ${JSON.stringify(res.findings)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
