import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { profileTarget } from "../src/index.mjs";

test("uninstalled fluent color chains (.lighten/.darken/.toHexString) stay chainable while 2-arg functional helpers keep string return", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perf-lab-grafana-color-"));
  try {
    const file = path.join(dir, "themeColors.ts");
    fs.writeFileSync(
      file,
      `import tinycolor from "uninstalled-tinycolor2-pkg";
import { lighten, darken } from "uninstalled-polished-pkg";

const blendedDark = tinycolor("#ff9900").darken(37).toHexString();
const blendedLight = tinycolor("#ff9900").lighten(25).toHexString();
const functionalLight = lighten(0.2, "#112233");
const functionalDark = darken(0.2, "#112233");

export function resolveRowColors(values: string[]): string[] {
  const base = functionalLight.startsWith("#") && functionalDark.startsWith("#")
    ? String(blendedDark) + String(blendedLight)
    : "";
  return values.map((v) => v + base);
}
`,
      "utf8",
    );

    const res = await profileTarget({
      file,
      exportName: "resolveRowColors",
      repoRoot: dir,
      fastSweep: true,
    });

    assert.ok(res && res.scaling, "expected clean profile for fluent + functional color module");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
