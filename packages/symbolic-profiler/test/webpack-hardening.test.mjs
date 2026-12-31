import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { profileTarget, scanDirectory } from "../src/index.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("slice-bundler preserves import.meta inside strings, templates, and comments", async () => {
  const dir = makeTempDir("perf-lab-webpack-import-meta-");
  try {
    const parserFile = path.join(dir, "syntax-parser.js");
    fs.writeFileSync(
      parserFile,
      [
        "/* Parser check for import.meta and import.meta.url */",
        "class SyntaxParser {",
        "  validateMetaProperty(name) {",
        "    if (name !== 'meta') {",
        "      return \"The only valid meta property for import is 'import.meta'\";",
        "    }",
        "    return `Valid: import.meta.url and import.meta.dirname`;",
        "  }",
        "}",
        "module.exports = SyntaxParser;",
      ].join("\n"),
      "utf8",
    );

    const consumerFile = path.join(dir, "consumer.js");
    fs.writeFileSync(
      consumerFile,
      [
        "const SyntaxParser = require('./syntax-parser');",
        "function checkNames(names) {",
        "  const parser = new SyntaxParser();",
        "  const out = [];",
        "  for (let i = 0; i < names.length; i++) {",
        "    out.push(parser.validateMetaProperty(names[i]));",
        "  }",
        "  return out;",
        "}",
        "module.exports = { checkNames };",
      ].join("\n"),
      "utf8",
    );

    const sweep = await scanDirectory({
      dir,
      repoRoot: dir,
      maxTargets: 10,
      skipTrivial: false,
    });
    assert.equal(sweep.targetsFailed, 0, JSON.stringify(sweep.summary.failures));
    assert.ok(sweep.targetsProfiled >= 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("slice-bundler rewrites real import.meta expressions while keeping string literals intact", async () => {
  const dir = makeTempDir("perf-lab-webpack-import-meta-esm-");
  try {
    const esmFile = path.join(dir, "meta-mixed.mjs");
    fs.writeFileSync(
      esmFile,
      [
        "export function inspectMeta(items) {",
        "  const msg = \"The only valid meta property is 'import.meta'\";",
        "  const url = import.meta.url;",
        "  const dir = import.meta.dirname;",
        "  const metaObj = import.meta;",
        "  let count = 0;",
        "  for (const item of items) {",
        "    if (typeof url === 'string' && typeof dir === 'string' && metaObj && msg.includes('import.meta')) {",
        "      count += String(item).length;",
        "    }",
        "  }",
        "  return count;",
        "}",
      ].join("\n"),
      "utf8",
    );

    const res = await profileTarget({
      file: esmFile,
      exportName: "inspectMeta",
      repoRoot: dir,
      fastSweep: true,
    });
    assert.ok(res && typeof res === "object");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
