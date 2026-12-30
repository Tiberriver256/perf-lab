import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeLoopbackDetours } from "../src/index.mjs";

test("detects N+1 loopback RPC and skips pagination loops & mutually exclusive if/else branches", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loopback-detour-"));
  try {
    fs.writeFileSync(
      path.join(dir, "service.ts"),
      `export async function loadTasks(ctx: any, ids: string[]) {
        const out = [];
        for (const id of ids) {
          out.push(await ctx.threads.get(id)); // BUG: N+1 loopback RPC
        }
        return out;
      }
      export async function paginateAll(ctx: any) {
        let offset = 0;
        while (true) {
          const page = await ctx.threads.list({ offset, limit: 100 });
          if (page.length === 0) break;
          offset += 100; // OK: pagination loop
        }
      }
      export async function branchy(ctx: any, id: string, flag: boolean) {
        if (flag) {
          return await ctx.threads.get(id);
        } else {
          return await ctx.threads.get(id); // OK: mutually exclusive branch
        }
      }\n`,
    );

    const res = analyzeLoopbackDetours({ rootDir: dir });
    assert.equal(
      res.findings.length,
      1,
      `expected only loadTasks N+1, got ${JSON.stringify(res.findings)}`,
    );
    assert.equal(res.findings[0].kind, "n-plus-1-loopback-rpc");
    assert.equal(res.findings[0].fn, "loadTasks");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
