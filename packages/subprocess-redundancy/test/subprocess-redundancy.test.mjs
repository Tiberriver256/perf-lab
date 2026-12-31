import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeSubprocessRedundancy } from "../src/index.mjs";

function withTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subprocess-redundancy-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const full = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("metadata-subprocess-spawn: flags git metadata & shell util spawns in loops/handlers/hot paths, skips init, mutating git, and RegExp.exec", () => {
  withTempDir(
    {
      "src/server.ts": `
        import { execSync, spawnSync, execFile } from "node:child_process";

        // Safe: one-time top-level init
        const BOOT_SHA = execSync("git rev-parse HEAD", { encoding: "utf8" });

        // Safe: cold setup function (not in a loop)
        export function initRepo() {
          return execSync("git branch --show-current", { encoding: "utf8" });
        }

        // Safe: mutating git command & non-metadata tool
        export function handleDeploy(req: any, res: any) {
          spawnSync("git", ["push", "origin", "main"]);
          const re = /git status/;
          re.exec(req.body);
          res.end("ok");
        }

        // BUG 1: loop spawning wc
        export function countLines(files: string[]) {
          return files.map((f) => execSync("wc -l " + f, { encoding: "utf8" }));
        }

        // BUG 2: request handler spawning git status & git branch --show-current
        export function setupRoutes(app: any) {
          app.get("/status", (req: any, res: any) => {
            const st = spawnSync("git", ["-C", req.dir, "status", "--porcelain"]);
            execFile("git", ["branch", "--show-current"], (_err, out) => res.json({ st, out }));
          });
        }

        // BUG 3: sync stat/identify subprocess in hot path
        export function inspectAsset(filePath: string) {
          return spawnSync("identify", [filePath]);
        }
      `,
    },
    (dir) => {
      const res = analyzeSubprocessRedundancy({ rootDir: dir });
      const hits = res.findings.filter((f) => f.rule === "metadata-subprocess-spawn");
      assert.equal(hits.length, 4);
      const msgs = hits.map((h) => h.message).join("\n");
      assert.match(msgs, /wc/);
      assert.match(msgs, /git status/);
      assert.match(msgs, /git branch --show-current/);
      assert.match(msgs, /identify/);
      assert.doesNotMatch(msgs, /git push|git rev-parse/);
      // Loop finding should rank highest
      assert.ok(hits[0].score >= hits[hits.length - 1].score);
    },
  );
});

test("duplicate-path-decode-or-stat: flags duplicate sharp/stat/readFile/existsSync+stat+readFile, skips different paths, if/else branches, sharp.clone(), and post-mutation re-reads", () => {
  withTempDir(
    {
      "src/media.ts": `
        import fs from "node:fs";
        import sharp from "sharp";

        // BUG 1: sharp(file) called twice on same path
        export async function processImage(file: string) {
          const meta = await sharp(file).metadata();
          const buf = await sharp(file).resize(200).toBuffer();
          return { meta, buf };
        }

        // BUG 2: existsSync + statSync + readFileSync on same path
        export function loadConfig(p: string) {
          if (fs.existsSync(p)) {
            const st = fs.statSync(p);
            if (st.size > 0) {
              return fs.readFileSync(p, "utf8");
            }
          }
          return null;
        }

        // BUG 3: probeImage called twice on same path
        export async function checkImage(imgPath: string) {
          const a = await probeImage(imgPath);
          const b = await probeImage(imgPath);
          return [a, b];
        }

        // SAFE 1: single sharp(file) reused via .clone()
        export async function processImageFast(file: string) {
          const img = sharp(file);
          const meta = await img.metadata();
          const buf = await img.clone().resize(200).toBuffer();
          return { meta, buf };
        }

        // SAFE 2: mutually exclusive if/else branches
        export async function branchResize(file: string, small: boolean) {
          if (small) {
            return sharp(file).resize(100).toBuffer();
          } else {
            return sharp(file).resize(800).toBuffer();
          }
        }

        // SAFE 3: different path variables
        export function compareFiles(src: string, dst: string) {
          return fs.statSync(src).size - fs.statSync(dst).size;
        }

        // SAFE 4: write between two reads
        export function updateAndReload(p: string) {
          const before = fs.readFileSync(p, "utf8");
          fs.writeFileSync(p, before + "\\n");
          return fs.readFileSync(p, "utf8");
        }
      `,
    },
    (dir) => {
      const res = analyzeSubprocessRedundancy({ rootDir: dir });
      const hits = res.findings.filter((f) => f.rule === "duplicate-path-decode-or-stat");
      assert.equal(hits.length, 3);
      assert.deepEqual(hits.map((h) => h.fn).toSorted(), [
        "checkImage",
        "loadConfig",
        "processImage",
      ]);
      assert.equal(res.summary.total, 3);
      assert.equal(res.summary.byRule["duplicate-path-decode-or-stat"], 3);
    },
  );
});

test("skips ignored directories and test/spec/d.ts files", () => {
  withTempDir(
    {
      "src/a.test.ts": `import fs from "node:fs"; export function f(p: string) { fs.existsSync(p); fs.readFileSync(p); }`,
      "src/b.spec.ts": `import fs from "node:fs"; export function f(p: string) { fs.statSync(p); fs.statSync(p); }`,
      "src/c.d.ts": `export declare function f(p: string): void;`,
      "tests/helper.ts": `import { execSync } from "node:child_process"; export function run(xs: string[]) { xs.map(x => execSync("wc -l " + x)); }`,
    },
    (dir) => {
      const res = analyzeSubprocessRedundancy({ rootDir: dir });
      assert.equal(res.filesScanned, 0);
      assert.equal(res.findings.length, 0);
    },
  );
});

test("duplicate-path-decode-or-stat: skips access/accessSync W_OK and X_OK permission checks while flagging F_OK or 1-arg access", () => {
  withTempDir(
    {
      "src/perms.ts": `
        import fs, { constants } from "node:fs";
        import { readFile, access } from "node:fs/promises";

        // SAFE: W_OK / X_OK check writability/executability, not mere existence
        export async function readAndCheckWritable(file: string) {
          const text = await readFile(file, "utf8");
          await access(file, constants.W_OK);
          return text;
        }

        export function readAndCheckExec(file: string) {
          const text = fs.readFileSync(file, "utf8");
          fs.accessSync(file, fs.constants.X_OK);
          return text;
        }

        // BUG: 1-arg access and F_OK are existence checks redundant with readFile
        export async function readAfterExistsCheck(file: string) {
          await access(file, constants.F_OK);
          return await readFile(file, "utf8");
        }
      `,
    },
    (dir) => {
      const res = analyzeSubprocessRedundancy({ rootDir: dir });
      const hits = res.findings.filter((f) => f.rule === "duplicate-path-decode-or-stat");
      assert.equal(hits.length, 1);
      assert.equal(hits[0].fn, "readAfterExistsCheck");
    },
  );
});
