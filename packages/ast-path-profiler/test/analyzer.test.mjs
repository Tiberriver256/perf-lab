import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeRepo } from "../src/index.mjs";

test("detects multi-hop SQLite N+1 and await-in-loop subprocess paths", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ast-path-profiler-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src/db.ts"),
      `export function getProjectHost(db: any, id: string) {
        return db.prepare("SELECT * FROM hosts WHERE id = ?").get(id);
      }\n`,
    );
    fs.writeFileSync(
      path.join(dir, "src/service.ts"),
      `import { getProjectHost } from "./db.js";
      import { execFile } from "node:child_process";
      export async function loadAll(db: any, ids: string[]) {
        const out = [];
        for (const id of ids) {
          out.push(getProjectHost(db, id));
          await execFile("git", ["status"]);
        }
        return out;
      }\n`,
    );

    const res = analyzeRepo({ rootDir: dir, include: ["src"] });
    assert.equal(res.stats.filesParsed, 2);

    const nPlusOne = res.paths.find((p) => p.category === "SQLITE" && p.hopCount === 1);
    assert.ok(nPlusOne, "expected 1-hop SQLite N+1 path");
    assert.equal(nPlusOne.confidence, "exact");

    const subproc = res.paths.find((p) => p.category === "IO_SUBPROCESS" && p.isAwaitInLoop);
    assert.ok(subproc, "expected await-in-loop subprocess path");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("avoids FP depth inflation on for-of headers, small array literals, sibling self-recursion, and state-machine exit calls", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ast-path-fp-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "src/fp.ts"),
      `import { readdir, realpath } from "node:fs/promises";

      async function* scanDirs(dirs: string[]) {
        for (const d of dirs) {
          yield await readdir(d);
        }
      }

      export async function consumeGenerator(dirs: string[]) {
        const out = [];
        for await (const entry of scanDirs(dirs)) {
          out.push(entry);
        }
        return out;
      }

      function sameCase(a: string, b: string) {
        return new RegExp(a, "i").test(b);
      }

      export function checkTinyPair(root: string, workspace: string, target: string) {
        return [root, workspace].some((p) => sameCase(p, target));
      }

      async function resolveTarget(p: string) {
        return await realpath(p);
      }

      export function handleMessage(msg: any, queue: any[]) {
        if (msg.type === "start") {
          void resolveTarget(msg.path);
          return;
        } else if (msg.type === "flush") {
          for (const item of queue) {
            handleMessage(item, []);
          }
          return;
        }
      }

      export function stateMachineLoop(flag: boolean, pathStr: string) {
        for (;;) {
          if (flag) {
            resolveTarget(pathStr);
            return;
          }
          break;
        }
      }
      `,
    );

    const res = analyzeRepo({ rootDir: dir, include: ["src"] });
    assert.equal(
      res.paths.some((p) => p.rootFn === "consumeGenerator"),
      false,
      "for-of iterable expression must run at outer loopDepth",
    );
    assert.equal(
      res.paths.some((p) => p.rootFn === "checkTinyPair"),
      false,
      "small array literal <= 4 elements must not increment loopDepth",
    );
    assert.equal(
      res.paths.some((p) => p.rootFn === "handleMessage"),
      false,
      "self-recursion in a loop must not traverse unrelated sibling branches",
    );
    assert.equal(
      res.paths.some((p) => p.rootFn === "stateMachineLoop"),
      false,
      "call immediately followed by return inside for(;;) must be skipped",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
