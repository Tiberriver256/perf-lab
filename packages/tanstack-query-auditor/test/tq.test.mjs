import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeTanstackQueries } from "../src/index.mjs";

test("auto-skips without @tanstack/query-core and detects inverted overrides & inline combine when enabled", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tq-audit-"));
  try {
    fs.writeFileSync(
      path.join(dir, "queries.ts"),
      `const TYPEAHEAD_POLICY = { staleTime: 15_000, refetchOnWindowFocus: false };
      export const client = new QueryClient({ defaultOptions: { queries: { staleTime: 2000, refetchOnWindowFocus: () => false } } });
      export function useBad() {
        useQuery({ ...TYPEAHEAD_POLICY, staleTime: 0, refetchOnWindowFocus: true });
        useQuery({ refetchOnMount: "always", queryKey: ["a"] });
        useQuery({ enabled: false, refetchOnMount: "always", queryKey: ["disabled"] }); // OK: disabled
        return useQueries({ queries: [], combine: (rs: any) => rs.map((r: any) => r.data) });
      }\n`,
    );

    const skipped = analyzeTanstackQueries({ rootDir: dir });
    assert.equal(skipped.stats.skipped, true);

    const res = analyzeTanstackQueries({ rootDir: dir, force: true });
    assert.deepEqual(
      res.findings.map((f) => f.kind).sort(),
      [
        "explicit-zero-stale-time",
        "refetch-on-mount-always",
        "refetch-on-window-focus-override",
        "usequeries-inline-combine",
      ],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
