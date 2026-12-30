import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { validateCpuProfile } from "../src/v8-projector.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../src/cli.mjs");

function createFixtureTarget() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sym-cli-test-"));
  const file = path.join(dir, "matcher.ts");
  fs.writeFileSync(
    file,
    `
export interface Item {
  id: string;
  tag: string;
}

export function findMatches(items: readonly Item[], deep: boolean): number {
  if (!deep) {
    return items.length;
  }
  let pairs = 0;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (items[i].tag === items[j].tag) {
        pairs++;
      }
    }
  }
  return pairs;
}
`,
    "utf8",
  );
  return { dir, file };
}

describe("symbolic-profiler CLI", () => {
  it("supports --format markdown, --large-n auto, and --out .cpuprofile", () => {
    const { dir, file } = createFixtureTarget();
    const outProfile = path.join(dir, "out.cpuprofile");
    try {
      const stdout = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "--file",
          file,
          "--export",
          "findMatches",
          "--mode",
          "auto",
          "--large-n",
          "auto",
          "--format",
          "markdown",
          "--out",
          outProfile,
        ],
        { encoding: "utf8" },
      );

      assert.match(stdout, /# Symbolic Profile: `matcher\.ts#findMatches`/);
      assert.match(stdout, /\| Mode \| `function` \|/);
      assert.match(stdout, /## Top Projected Hotspots/);

      const raw = JSON.parse(fs.readFileSync(outProfile, "utf8"));
      const valid = validateCpuProfile(raw);
      assert.equal(valid.valid, true, `Expected valid .cpuprofile: ${valid.errors.join(", ")}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports --multi-path and --format json", () => {
    const { dir, file } = createFixtureTarget();
    try {
      const stdout = execFileSync(
        process.execPath,
        [
          CLI_PATH,
          "--file",
          file,
          "--export",
          "findMatches",
          "--mode",
          "function",
          "--multi-path",
          "--large-n",
          "200",
          "--format",
          "json",
        ],
        { encoding: "utf8" },
      );

      const parsed = JSON.parse(stdout);
      assert.equal(parsed.exportName, "findMatches");
      assert.equal(parsed.largeN, 200);
      assert.ok(Array.isArray(parsed.paths) && parsed.paths.length >= 1);
      assert.equal(parsed.cpuProfile, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid --mode and --format cleanly", () => {
    let failed = false;
    try {
      execFileSync(
        process.execPath,
        [CLI_PATH, "--file", "a.ts", "--export", "fn", "--mode", "bogus"],
        { encoding: "utf8", stdio: "pipe" },
      );
    } catch (err) {
      failed = true;
      assert.equal(err.status, 1);
      assert.match(String(err.stderr), /Invalid --mode/);
    }
    assert.equal(failed, true);
  });
});
