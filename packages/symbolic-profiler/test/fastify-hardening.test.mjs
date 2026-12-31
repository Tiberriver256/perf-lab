import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  discoverExportedFunctions,
  hasLocalOrWorkspaceImports,
  profileTarget,
  scanDirectory,
} from "../src/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("discoverExportedFunctions discovers CommonJS function, prototype, class, and object exports", () => {
  const protoSrc = [
    "module.exports = Reply;",
    "module.exports.buildReply = buildReply;",
    "function Reply(res) { this.res = res; }",
    "Reply.prototype.header = function (key, val) { return key + ':' + val; };",
    "Reply.prototype.send = function (payload) { return payload; };",
    "function buildReply(R) { return function SubReply(res) { return new R(res); }; }",
  ].join("\n");

  const protoNames = discoverExportedFunctions("reply.js", protoSrc).map((e) => e.exportName);
  assert.deepEqual(protoNames, ["default.header", "default.send", "buildReply"]);

  const objSrc = [
    "function buildRouting(opts) { return opts; }",
    "class Router { match(url) { return url; } }",
    "module.exports = { buildRouting, Router, inline(x) { return x + 1; } };",
    "exports.extraHelper = (n) => n * 2;",
  ].join("\n");

  const objNames = discoverExportedFunctions("route.js", objSrc).map((e) => e.exportName);
  assert.deepEqual(objNames, ["buildRouting", "Router.match", "inline", "extraHelper"]);

  const hoistedSrc = [
    "module.exports = validate;",
    "module.exports.default = validate;",
    "function validate(data) { return Boolean(data); }",
  ].join("\n");

  const hoistedNames = discoverExportedFunctions("validator.js", hoistedSrc).map(
    (e) => e.exportName,
  );
  assert.deepEqual(hoistedNames, ["default"]);
});

test("hasLocalOrWorkspaceImports detects CommonJS require() calls while ignoring Node built-ins", () => {
  assert.equal(hasLocalOrWorkspaceImports("const http = require('node:http');", "a.js"), false);
  assert.equal(hasLocalOrWorkspaceImports("const fs = require('fs');", "a.js"), false);
  assert.equal(hasLocalOrWorkspaceImports("const hooks = require('./hooks');", "a.js"), true);
  assert.equal(hasLocalOrWorkspaceImports("const rfdc = require('rfdc');", "a.js"), true);
});

test("profileTarget and scanDirectory profile CommonJS modules with prototype and default exports", async () => {
  const dir = makeTempDir("perf-lab-fastify-cjs-");
  try {
    const helperFile = path.join(dir, "helper.js");
    fs.writeFileSync(
      helperFile,
      [
        "function normalize(items) {",
        "  let total = 0;",
        "  for (let i = 0; i < items.length; i++) total += i;",
        "  return total;",
        "}",
        "module.exports = normalize;",
      ].join("\n"),
      "utf8",
    );

    const replyFile = path.join(dir, "reply.js");
    fs.writeFileSync(
      replyFile,
      [
        "const normalize = require('./helper');",
        "function Reply() { this.headers = {}; }",
        "Reply.prototype.setHeaders = function (entries) {",
        "  const list = Array.isArray(entries) ? entries : [];",
        "  let count = normalize(list);",
        "  for (let i = 0; i < list.length; i++) count += 1;",
        "  return count;",
        "};",
        "module.exports = Reply;",
      ].join("\n"),
      "utf8",
    );

    const res = await profileTarget({
      file: replyFile,
      exportName: "default.setHeaders",
      repoRoot: dir,
      fastSweep: true,
      allowConstructorFallback: true,
    });
    assert.ok(res && typeof res === "object");

    const sweep = await scanDirectory({ dir, maxTargets: 10, skipTrivial: false });
    assert.equal(sweep.targetsFailed, 0, JSON.stringify(sweep.summary.failures));
    assert.equal(sweep.targetsProfiled, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
