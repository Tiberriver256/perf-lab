import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeStreamLifecycle } from "../src/index.mjs";

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stream-lifecycle-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("r2-get-for-metadata: flags metadata/existence-only get and skips body reads or non-storage maps", () => {
  withTempRepo(
    {
      "src/storage.ts": `
export async function checkExists(bucket: any, key: string) {
  const obj = await bucket.get(key);
  return Boolean(obj);
}

export async function getMeta(r2: any, key: string) {
  const item = await r2.get(key);
  if (!item) return null;
  return { size: item.size, etag: item.httpEtag, uploaded: item.uploaded };
}

export async function s3Meta(s3: any, params: any) {
  const res = await s3.getObject(params);
  return res.ContentLength;
}

export async function readBodyOk(bucket: any, key: string) {
  const obj = await bucket.get(key);
  if (!obj) return null;
  return await obj.text();
}

export async function streamBodyOk(storage: any, key: string) {
  const obj = await storage.get(key);
  if (!obj) return new Response("Not found", { status: 404 });
  return new Response(obj.body);
}

export async function returnObjOk(bucket: any, key: string) {
  const obj = await bucket.get(key);
  return obj;
}

export function mapLookupOk(cache: Map<string, any>, headers: Headers, key: string) {
  const a = cache.get(key);
  const b = headers.get(key);
  return Boolean(a) && Boolean(b);
}
`,
    },
    (dir) => {
      const res = analyzeStreamLifecycle({ rootDir: dir });
      const r2Findings = res.findings.filter((f) => f.rule === "r2-get-for-metadata");
      assert.equal(r2Findings.length, 3);
      assert.deepEqual(r2Findings.map((f) => f.fn).toSorted(), [
        "checkExists",
        "getMeta",
        "s3Meta",
      ]);
      assert.equal(res.summary.byRule["r2-get-for-metadata"], 3);
    },
  );
});

test("uncancelled-fetch-body & unbounded-error-body-read: flags leaks and unbounded error text while respecting guards", () => {
  withTempRepo(
    {
      "src/http.ts": `
export async function leakOnNotOk(url: string) {
  const res = await fetch(url);
  if (!res.ok) {
    return null;
  }
  return await res.json();
}

export async function leakOnStatus404(url: string) {
  const res = await fetch(url);
  if (res.status === 404) {
    throw new Error("missing");
  }
  return await res.arrayBuffer();
}

export async function unboundedErrText(url: string) {
  const res = await fetch(url);
  if (!res.ok) {
    const body = (await res.text()).slice(0, 200);
    throw new Error(body);
  }
  return await res.json();
}

export async function properlyCancelled(url: string) {
  const res = await fetch(url);
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  return await res.json();
}

export async function cancelledInFinally(url: string) {
  const res = await fetch(url);
  try {
    if (!res.ok) return null;
    return await res.json();
  } finally {
    await res.body?.cancel();
  }
}

export async function headRequestOk(url: string) {
  const res = await fetch(url, { method: "HEAD" });
  if (!res.ok) return false;
  return true;
}

export async function status204Ok(url: string) {
  const res = await fetch(url);
  if (res.status === 204) return null;
  return await res.json();
}

export async function passthroughResponseOk(url: string) {
  const res = await fetch(url);
  if (!res.ok) return res;
  return res;
}

export async function boundedErrReadOk(url: string) {
  const res = await fetch(url);
  if (!res.ok) {
    const len = Number(res.headers.get("content-length") ?? "0");
    if (len < 4096) {
      throw new Error(await res.text());
    }
    await res.body?.cancel();
    throw new Error("too large");
  }
  return await res.text();
}
`,
    },
    (dir) => {
      const res = analyzeStreamLifecycle({ rootDir: dir });
      const uncancelled = res.findings.filter((f) => f.rule === "uncancelled-fetch-body");
      const unbounded = res.findings.filter((f) => f.rule === "unbounded-error-body-read");

      assert.deepEqual(uncancelled.map((f) => f.fn).toSorted(), ["leakOnNotOk", "leakOnStatus404"]);
      assert.deepEqual(
        unbounded.map((f) => f.fn),
        ["unboundedErrText"],
      );
    },
  );
});

test("full-read-for-header: flags full reads sliced to small prefixes or passed to header helpers, skips full uses & large slices", () => {
  withTempRepo(
    {
      "src/files.ts": `
import fs from "node:fs";
import fsp from "node:fs/promises";

export function readMagicChained(p: string) {
  return fs.readFileSync(p).subarray(0, 16);
}

export async function readPrefixVar(p: string) {
  const buf = await fsp.readFile(p);
  return buf.slice(0, 4 * 1024);
}

export async function readForDimensions(p: string) {
  const data = await fs.promises.readFile(p);
  return getImageDimensions(data);
}

export function readLargeSliceOk(p: string) {
  const buf = fs.readFileSync(p);
  return buf.subarray(0, 1024 * 1024);
}

export async function readFullAndHeaderOk(p: string) {
  const buf = await fsp.readFile(p);
  const magic = buf.subarray(0, 8);
  await uploadWholeBuffer(buf);
  return magic;
}

export function readProcOk() {
  return fs.readFileSync("/proc/self/stat").slice(0, 64);
}

declare function getImageDimensions(b: Buffer): { w: number; h: number };
declare function uploadWholeBuffer(b: Buffer): Promise<void>;
`,
    },
    (dir) => {
      const res = analyzeStreamLifecycle({ rootDir: dir });
      const headerFindings = res.findings.filter((f) => f.rule === "full-read-for-header");
      assert.deepEqual(headerFindings.map((f) => f.fn).toSorted(), [
        "readForDimensions",
        "readMagicChained",
        "readPrefixVar",
      ]);
    },
  );
});

test("respects ignoreDirs, skips test/spec/d.ts files, sorts by score desc, and CLI --json works", () => {
  withTempRepo(
    {
      "src/app.ts": `
export async function f(bucket: any, url: string) {
  const obj = await bucket.get("k");
  if (!obj) return false;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(await res.text());
  }
  return Boolean(obj.size);
}
`,
      "src/app.test.ts": `
export async function ignoredTest(bucket: any) {
  const obj = await bucket.get("k");
  return Boolean(obj);
}
`,
      "test/helper.ts": `
export async function ignoredDir(bucket: any) {
  const obj = await bucket.get("k");
  return Boolean(obj);
}
`,
      "src/types.d.ts": `export declare const x: number;`,
    },
    (dir) => {
      const res = analyzeStreamLifecycle({ rootDir: dir });
      assert.equal(res.filesScanned, 1);
      assert.equal(res.findings.length, 2);
      assert.ok(res.findings[0].score >= res.findings[1].score);
      assert.equal(res.findings[0].rule, "r2-get-for-metadata");
      assert.equal(res.findings[1].rule, "unbounded-error-body-read");

      const cliPath = path.resolve(import.meta.dirname, "../src/cli.mjs");
      const out = execFileSync(process.execPath, [cliPath, dir, "--json", "--top", "1"], {
        encoding: "utf8",
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.filesScanned, 1);
      assert.equal(parsed.summary.total, 2);
    },
  );
});
