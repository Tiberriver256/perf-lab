import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { getCachedSourceFile } from "../../cli/src/source-cache.mjs";

const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".turbo",
  ".next",
  "__tests__",
  "__mocks__",
  "generated",
  "coverage",
  ".git",
  "fixtures",
  "testing",
  "scripts",
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

const CORE_RUNTIME_ALLOWLIST = new Set([
  "react",
  "react-dom",
  "scheduler",
  "react-router",
  "react-router-dom",
  "@tanstack/react-query",
  "@tanstack/query-core",
  "tslib",
]);

// Overlapping library groups (companion packages like xstate + @xstate/react are NOT duplicates)
const OVERLAP_GROUPS = [
  { group: "yaml", pkgs: ["yaml", "js-yaml"] },
  { group: "date", pkgs: ["moment", "dayjs", "date-fns", "luxon"] },
  { group: "markdown", pkgs: ["marked", "markdown-it", "remark", "micromark"] },
  { group: "schema", pkgs: ["zod", "valibot", "yup", "joi", "ajv"] },
  { group: "highlight", pkgs: ["shiki", "highlight.js", "prismjs"] },
];

function resolveFile(base) {
  const stripped = base.replace(/\.(js|mjs|cjs|jsx)$/, "");
  for (const c of [
    base,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.js`,
    `${stripped}.mjs`,
    `${stripped}.cjs`,
    path.join(stripped, "index.ts"),
    path.join(stripped, "index.tsx"),
    path.join(stripped, "index.js"),
    path.join(stripped, "index.mjs"),
  ]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

function findPackageDir(fromDir, pkgName) {
  let cur = fromDir;
  for (let i = 0; i < 12; i++) {
    const candidate = path.join(cur, "node_modules", pkgName);
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolvePackageEntry(pkgDir, subpath = ".") {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    let target = null;
    if (pkg.exports && typeof pkg.exports === "object") {
      const exp = pkg.exports[subpath] ?? (subpath === "." ? pkg.exports : null);
      if (typeof exp === "string") target = exp;
      else if (exp && typeof exp === "object") {
        target =
          exp.import ??
          exp.browser ??
          exp.module ??
          exp.default ??
          (typeof exp.import === "object" ? exp.import.default : null);
        if (target && typeof target === "object") target = target.default ?? target.import ?? null;
      }
    }
    if (!target && subpath === ".") {
      target = pkg.module ?? pkg.browser ?? pkg.main ?? "index.js";
    }
    const entry = typeof target === "string" ? resolveFile(path.join(pkgDir, target)) : null;
    return { entry, pkg };
  } catch {
    return { entry: null, pkg: null };
  }
}

function parseModuleEdges(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  const size = Buffer.byteLength(text, "utf8");
  if (filePath.endsWith(".css")) {
    return { size, staticImports: [], dynamicImports: [], hasRuntimeCode: true, isCss: true };
  }
  const kind =
    filePath.endsWith(".tsx") || filePath.endsWith(".jsx")
      ? ts.ScriptKind.TSX
      : filePath.endsWith(".ts")
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;
  const sf = getCachedSourceFile(filePath, text, kind);

  const staticImports = [];
  const dynamicImports = [];
  let hasRuntimeCode = false;

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.importClause?.isTypeOnly) continue;
      // Check if all named imports are `type`
      const nb = stmt.importClause?.namedBindings;
      if (
        nb &&
        ts.isNamedImports(nb) &&
        nb.elements.length > 0 &&
        nb.elements.every((e) => e.isTypeOnly) &&
        !stmt.importClause.name
      ) {
        continue;
      }
      staticImports.push({
        spec: stmt.moduleSpecifier.text,
        line: sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1,
      });
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      if (stmt.isTypeOnly) continue;
      staticImports.push({
        spec: stmt.moduleSpecifier.text,
        line: sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1,
      });
      hasRuntimeCode = true;
    } else if (!ts.isInterfaceDeclaration(stmt) && !ts.isTypeAliasDeclaration(stmt)) {
      hasRuntimeCode = true;
    }
  }

  function findDynamic(n) {
    if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] &&
      ts.isStringLiteral(n.arguments[0])
    ) {
      dynamicImports.push({
        spec: n.arguments[0].text,
        line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
      });
    }
    ts.forEachChild(n, (c) => {
      findDynamic(c);
    });
  }
  findDynamic(sf);

  return {
    size: hasRuntimeCode ? size : 0,
    staticImports,
    dynamicImports,
    hasRuntimeCode,
    isCss: false,
  };
}

/**
 * Pure-static ES module graph + node_modules byte-weight & lazy-boundary leak analyzer.
 * Hardened from Idea 9:
 *  - Counts pure-type `.ts` files (0 runtime statements) as 0 bytes
 *  - Detects broken lazy boundaries (module is both dynamically imported AND statically reachable from entrypoint)
 *  - Detects overlapping libraries (with companion-package awareness)
 *  - Flags heavy non-core node_modules packages (>minKb) pulled into the eager graph & packages omitting `sideEffects: false`
 */
export function analyzeBundleLeaks(options) {
  const rootDir = path.resolve(options.rootDir);
  const entryPath = path.resolve(rootDir, options.entry);
  const minKb = options.minKb ?? 100;
  if (!fs.existsSync(entryPath)) {
    throw new Error(`Entrypoint not found: ${entryPath}`);
  }

  const visited = new Map(); // absPath -> { size, staticImports, dynamicImports, pkgName, sideEffects }
  const dynamicTargets = new Map(); // absPath -> Array<{ from, line }>
  const staticImporters = new Map(); // absPath -> Array<{ from, line }>
  const pkgBytes = new Map(); // pkgName -> { bytes, sideEffects, firstImport }

  function resolveSpec(fromFile, spec) {
    if (spec.startsWith(".") || spec.startsWith("/")) {
      return {
        absPath: resolveFile(path.resolve(path.dirname(fromFile), spec)),
        pkgName: null,
        sideEffects: null,
      };
    }
    if (spec.startsWith("node:")) return { absPath: null, pkgName: null, sideEffects: null };
    const parts = spec.split("/");
    const pkgName = spec.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
    const subpath = spec.startsWith("@")
      ? parts.length > 2
        ? `./${parts.slice(2).join("/")}`
        : "."
      : parts.length > 1
        ? `./${parts.slice(1).join("/")}`
        : ".";
    const pkgDir = findPackageDir(path.dirname(fromFile), pkgName);
    if (!pkgDir) return { absPath: null, pkgName, sideEffects: null };
    const { entry, pkg } = resolvePackageEntry(pkgDir, subpath);
    return { absPath: entry, pkgName, sideEffects: pkg?.sideEffects ?? "omitted" };
  }

  const queue = [{ absPath: entryPath, pkgName: null, sideEffects: null }];
  while (queue.length > 0) {
    const { absPath, pkgName, sideEffects } = queue.shift();
    if (!absPath || visited.has(absPath)) continue;
    let info;
    try {
      info = parseModuleEdges(absPath);
    } catch {
      continue;
    }
    visited.set(absPath, { ...info, pkgName, sideEffects });

    if (pkgName) {
      const prev = pkgBytes.get(pkgName) ?? {
        bytes: 0,
        sideEffects,
        firstImport: staticImporters.get(absPath)?.[0] ?? null,
      };
      prev.bytes += info.size;
      pkgBytes.set(pkgName, prev);
    }

    for (const imp of info.staticImports) {
      const res = resolveSpec(absPath, imp.spec);
      if (res.absPath) {
        if (!staticImporters.has(res.absPath)) staticImporters.set(res.absPath, []);
        staticImporters
          .get(res.absPath)
          .push({ from: path.relative(rootDir, absPath), line: imp.line });
        if (!visited.has(res.absPath)) {
          queue.push({
            absPath: res.absPath,
            pkgName: res.pkgName ?? pkgName,
            sideEffects: res.sideEffects ?? sideEffects,
          });
        }
      }
    }

    for (const dyn of info.dynamicImports) {
      const res = resolveSpec(absPath, dyn.spec);
      if (res.absPath) {
        if (!dynamicTargets.has(res.absPath)) dynamicTargets.set(res.absPath, []);
        dynamicTargets
          .get(res.absPath)
          .push({ from: path.relative(rootDir, absPath), line: dyn.line });
      }
    }
  }

  const findings = [];

  // 1. Broken lazy boundaries (module is BOTH dynamically imported AND eagerly statically imported!)
  for (const [targetPath, dynSources] of dynamicTargets) {
    if (visited.has(targetPath)) {
      const staticSrcs = staticImporters.get(targetPath) ?? [];
      findings.push({
        kind: "broken-lazy-boundary",
        severity: "high",
        score: 96,
        file: path.relative(rootDir, targetPath),
        line: staticSrcs[0]?.line ?? 1,
        detail: `Dynamically imported at ${dynSources[0].from}:${dynSources[0].line}, but statically pulled into eager boot by ${staticSrcs[0]?.from ?? "entrypoint"}:${staticSrcs[0]?.line ?? 1}`,
      });
    }
  }

  // 2. Heavy non-core node_modules packages on eager boot path (skip tree-shakeable sideEffects:false barrels)
  for (const [pkgName, info] of pkgBytes) {
    if (CORE_RUNTIME_ALLOWLIST.has(pkgName)) continue;
    if (info.sideEffects === false) continue;
    const kb = +(info.bytes / 1024).toFixed(1);
    if (kb >= minKb) {
      findings.push({
        kind: "heavy-eager-package",
        severity: info.sideEffects === "omitted" ? "high" : "medium",
        score: Math.min(95, 65 + Math.round(kb / 20)),
        file: info.firstImport?.from ?? path.relative(rootDir, entryPath),
        line: info.firstImport?.line ?? 1,
        detail: `Eagerly pulls \`${pkgName}\` (${kb} KB raw, sideEffects=${JSON.stringify(info.sideEffects)}) into initial bundle`,
      });
    }
  }

  // 3. Overlapping libraries on eager boot path
  for (const { group, pkgs } of OVERLAP_GROUPS) {
    const present = pkgs.filter((p) => pkgBytes.has(p));
    if (present.length >= 2) {
      const totalKb = +(present.reduce((sum, p) => sum + pkgBytes.get(p).bytes, 0) / 1024).toFixed(
        1,
      );
      findings.push({
        kind: "overlapping-libraries",
        severity: "high",
        score: 90,
        file: path.relative(rootDir, entryPath),
        line: 1,
        detail: `Eager graph pulls ${present.length} overlapping ${group} libraries: [${present.join(", ")}] (${totalKb} KB raw)`,
      });
    }
  }

  findings.sort((a, b) => b.score - a.score);
  const totalBytes = [...visited.values()].reduce((s, v) => s + v.size, 0);
  return {
    stats: {
      modulesWalked: visited.size,
      packagesWalked: pkgBytes.size,
      eagerGraphKb: +(totalBytes / 1024).toFixed(1),
      totalFindings: findings.length,
    },
    findings,
  };
}
