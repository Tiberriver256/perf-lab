import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { formatMarkdown, formatSarif, runPerfLabScan } from "../src/index.mjs";

test("unified perf-lab scan auto-detects React + context bugs, exports valid SARIF 2.1.0 & Markdown, and supports baselines", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-cli-"));
  try {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { react: "^19.0.0" } }));
    fs.writeFileSync(
      path.join(dir, "src/app.tsx"),
      `import { useEffect } from "react";
      export function Feed({ items }: any) {
        const active = items.filter((x: any) => x.ok);
        useEffect(() => { console.log(active.length); }, [active]);
        return <div>{items.map((x: any) => sessionStorage.getItem(x.id))}</div>;
      }
      export async function loadAll(id: string) {
        const a = await fetchUser(id);
        const b = await readPrefs(id);
        return { a, b };
      }\n`,
    );

    const report = runPerfLabScan({ rootDir: dir });
    assert.equal(report.profile.hasReact, true);
    assert.ok(report.hotspots.length >= 1);
    assert.ok(report.findings.every((f) => typeof f.fix === "string" && f.fix.length > 10));
    assert.ok(report.findings.some((f) => typeof f.codeLine === "string" && f.codeLine.length > 0));
    assert.ok(report.findings.some((f) => f.tool === "react-effects" && f.rule === "unstable-effect-dep"));
    assert.ok(report.findings.some((f) => f.tool === "react-render" && f.rule === "map-sync-storage"));
    assert.ok(report.findings.some((f) => f.tool === "waterfalls"));

    const sarif = formatSarif(report);
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs[0].results.length, report.findings.length);
    assert.ok(sarif.runs[0].tool.driver.rules.every((r) => r.help?.text));

    const md = formatMarkdown(report);
    assert.match(md, /# perf-lab Audit Report/);
    assert.match(md, /## Top Hotspot Files/);
    assert.match(md, /\*Fix:\*/);

    // Baseline suppresses all previously recorded findings
    const baselined = runPerfLabScan({
      rootDir: dir,
      baselineFingerprints: report.findings.map((f) => f.fingerprint),
    });
    assert.equal(baselined.findings.length, 0);
    assert.equal(baselined.summary.baselinedCount, report.findings.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
