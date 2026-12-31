import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { discoverExportedFunctions, profileTarget, scanDirectory } from "../src/index.mjs";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-undici-hardening-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

describe("undici hardening (CommonJS discovery, AsyncResource fallback, timer cleanup)", () => {
  it("discovers and profiles all CommonJS export forms without failures", async () => {
    await withTempDir(async (dir) => {
      const objFile = path.join(dir, "obj-exports.js");
      fs.writeFileSync(
        objFile,
        `
function sumLoop(items) {
  let total = 0;
  for (let i = 0; i < (items?.length || 0); i++) total += Number(items[i]) || 0;
  return total;
}
class BufferPool {
  drain(arr) {
    let acc = 0;
    for (const x of arr || []) acc += Number(x) || 0;
    return acc;
  }
}
module.exports = {
  sumLoop,
  aliased: sumLoop,
  BufferPool,
  inlineFn(arr) {
    let n = 0;
    for (let i = 0; i < (arr?.length || 0); i++) n++;
    return n;
  },
};
`,
      );

      const clsFile = path.join(dir, "direct-class.js");
      fs.writeFileSync(
        clsFile,
        `
module.exports = class FixedQueue {
  constructor() {
    this.items = [];
  }
  pushAll(list) {
    for (let i = 0; i < (list?.length || 0); i++) {
      this.items.push(list[i]);
    }
    return this.items.length;
  }
};
`,
      );

      const fnFile = path.join(dir, "direct-fn.js");
      fs.writeFileSync(
        fnFile,
        `
function parseHeaders(lines) {
  const out = {};
  for (let i = 0; i < (lines?.length || 0); i++) {
    out["k" + i] = String(lines[i]);
  }
  return out;
}
module.exports = parseHeaders;
module.exports.namedExtra = function namedExtra(arr) {
  let c = 0;
  for (let i = 0; i < (arr?.length || 0); i++) c += i;
  return c;
};
`,
      );

      const objNames = discoverExportedFunctions(objFile).map((e) => e.exportName);
      assert.ok(objNames.includes("sumLoop"), "shorthand module.exports function discovered");
      assert.ok(objNames.includes("aliased"), "aliased module.exports function discovered");
      assert.ok(objNames.includes("BufferPool.drain"), "module.exports class method discovered");
      assert.ok(objNames.includes("inlineFn"), "inline object method discovered");

      const clsNames = discoverExportedFunctions(clsFile).map((e) => e.exportName);
      assert.ok(clsNames.includes("default.pushAll"), "direct class expression method discovered");

      const fnNames = discoverExportedFunctions(fnFile).map((e) => e.exportName);
      assert.ok(fnNames.includes("default"), "direct function identifier export discovered");
      assert.ok(fnNames.includes("namedExtra"), "module.exports.prop export discovered");

      const sweep = await scanDirectory({
        dir,
        maxTargets: 20,
        perTargetTimeoutMs: 5000,
        fastSweep: true,
      });
      assert.equal(sweep.targetsFailed, 0, "all CommonJS targets profiled with 0 failures");
      assert.ok(sweep.ranked.length >= 6, "profiled discovered CommonJS exports");
    });
  });

  it("guards AsyncResource.runInAsyncScope on fallback instances without corrupting async stack", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "async-handler.js");
      fs.writeFileSync(
        file,
        `
const { AsyncResource } = require("node:async_hooks");
class RequestHandler extends AsyncResource {
  constructor(opts) {
    if (!opts || typeof opts.requiredToken !== "symbol") {
      throw new TypeError("requiredToken symbol is required");
    }
    super("UNDICI_REQ_TEST");
    this.token = opts.requiredToken;
  }
  onResponseStart(headers) {
    return this.runInAsyncScope(() => {
      let count = 0;
      for (let i = 0; i < (headers?.length || 0); i++) {
        count += String(headers[i]).length;
      }
      return count;
    }, this);
  }
}
module.exports = RequestHandler;
`,
      );

      const res = await profileTarget({
        file,
        exportName: "default.onResponseStart",
        fastSweep: true,
      });
      assert.ok(
        res && typeof res.scaling?.globalAlpha === "number",
        "profiled AsyncResource method safely",
      );
    });
  });

  it("clears pending sandbox timers after scanDirectory finishes", async () => {
    await withTempDir(async (dir) => {
      const file = path.join(dir, "leaking-timer.js");
      fs.writeFileSync(
        file,
        `
exports.scheduleWork = function scheduleWork(items) {
  let sum = 0;
  for (let i = 0; i < (items?.length || 0); i++) sum += i;
  setTimeout(() => {
    Promise.reject(new Error("deferred sandbox rejection"));
  }, 50);
  setInterval(() => {}, NaN);
  return sum;
};
`,
      );

      const sweep = await scanDirectory({
        dir,
        maxTargets: 5,
        perTargetTimeoutMs: 5000,
        fastSweep: true,
      });
      assert.equal(sweep.targetsFailed, 0);
      assert.equal(sweep.ranked.length, 1);
      await new Promise((r) => setTimeout(r, 80));
    });
  });
});
