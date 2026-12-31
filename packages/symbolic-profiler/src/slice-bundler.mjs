import crypto from "node:crypto";
import fs from "node:fs";
import { builtinModules, createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import * as swc from "@swc/core";
import esbuild from "esbuild";
import ts from "typescript";
import { isFlowSource, stripFlowToTypeScript } from "./flow-strip.mjs";
import {
  createSandboxContext,
  createSymTracer,
  instrumentSource,
  runPromiseCombinatorPatch,
  trackSandboxInterval,
  trackSandboxTimeout,
} from "./instrument.mjs";
import {
  createJsxRuntimeMock,
  createReactHookDispatcher,
  createReactHookMock,
} from "./react-hook-harness.mjs";

const hostRequire = createRequire(import.meta.url);

const DISK_AST_CACHE_DIR = path.join(os.tmpdir(), "perf-lab-ast-cache-v2");
const DISK_CJS_CACHE_DIR = path.join(os.tmpdir(), "perf-lab-cjs-swc-v4");
let diskAstCacheReady = false;
let diskCjsCacheReady = false;
let diskAstCacheHits = 0;
const importedTypeSourcesCache = new Map();
const MAX_TYPE_SOURCES_CACHE = 128;
const parsedTypeFileCache = new Map();
const MAX_PARSED_TYPE_FILES = 2048;

function escapeRegexLiteral(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceImportMetaExpressions(inputCode, absFile) {
  const sf = ts.createSourceFile(
    absFile,
    inputCode,
    ts.ScriptTarget.ES2022,
    true,
    scriptKindForFilename(absFile),
  );
  const metaUrl = JSON.stringify(pathToFileURL(absFile).href);
  const metaDir = JSON.stringify(path.dirname(absFile));
  const metaFile = JSON.stringify(absFile);
  const metaObj = `({ url: ${metaUrl}, dirname: ${metaDir}, filename: ${metaFile}, env: __SYM_IMPORT_META_ENV__ })`;
  const edits = [];
  const visit = (node) => {
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      const parent = node.parent;
      if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        const prop = parent.name.text;
        if (prop === "url") {
          edits.push({ start: parent.getStart(sf), end: parent.getEnd(), text: metaUrl });
          return;
        }
        if (prop === "dirname") {
          edits.push({ start: parent.getStart(sf), end: parent.getEnd(), text: metaDir });
          return;
        }
        if (prop === "filename") {
          edits.push({ start: parent.getStart(sf), end: parent.getEnd(), text: metaFile });
          return;
        }
        if (prop === "env") {
          edits.push({
            start: parent.getStart(sf),
            end: parent.getEnd(),
            text: "__SYM_IMPORT_META_ENV__",
          });
          return;
        }
      }
      edits.push({ start: node.getStart(sf), end: node.getEnd(), text: metaObj });
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (edits.length === 0) return inputCode;
  edits.sort((a, b) => b.start - a.start);
  let out = inputCode;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

function getParsedTypeFile(absFile) {
  if (parsedTypeFileCache.has(absFile)) {
    return parsedTypeFileCache.get(absFile);
  }
  let text;
  try {
    text = fs.readFileSync(absFile, "utf8");
  } catch {
    return null;
  }
  const hasTypes = /\b(?:interface|type|enum)\s+[A-Za-z_$]/.test(text);
  const sf = ts.createSourceFile(
    absFile,
    text,
    ts.ScriptTarget.ES2022,
    false,
    scriptKindForFilename(absFile),
  );
  const imports = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const names = [];
      const bindings = stmt.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          names.push(el.propertyName?.text ?? el.name.text);
        }
      }
      imports.push({ kind: "import", spec: stmt.moduleSpecifier.text, names });
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const exports = [];
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          exports.push({
            exported: el.name.text,
            local: el.propertyName?.text ?? el.name.text,
          });
        }
      }
      imports.push({ kind: "export", spec: stmt.moduleSpecifier.text, exports });
    }
  }
  const entry = { text, hasTypes, imports };
  if (parsedTypeFileCache.size >= MAX_PARSED_TYPE_FILES) {
    const oldest = parsedTypeFileCache.keys().next().value;
    if (oldest !== undefined) parsedTypeFileCache.delete(oldest);
  }
  parsedTypeFileCache.set(absFile, entry);
  return entry;
}

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith("node:") ? m.slice(5) : `node:${m}`)),
]);

const workspaceCache = new Map();
const tsconfigPathsCache = new Map();
const packageImportsCache = new Map();

function loadTsconfigPathsForDir(startDir, repoRoot) {
  const absStart = path.resolve(startDir);
  const absRoot = repoRoot ? path.resolve(repoRoot) : null;
  const cacheKey = `${absStart}\0${absRoot ?? ""}`;
  if (tsconfigPathsCache.has(cacheKey)) {
    return tsconfigPathsCache.get(cacheKey);
  }

  let dir = absStart;
  let result = null;
  while (true) {
    const cfgPath = path.join(dir, "tsconfig.json");
    if (fileExists(cfgPath)) {
      try {
        const parsed = ts.readConfigFile(cfgPath, (p) => fs.readFileSync(p, "utf8"));
        const opts = parsed?.config?.compilerOptions;
        if (opts && opts.paths && typeof opts.paths === "object") {
          const baseDir = opts.baseUrl ? path.resolve(dir, opts.baseUrl) : dir;
          result = { baseDir, paths: opts.paths };
          break;
        }
      } catch {
        // ignore malformed tsconfig
      }
    }
    if (absRoot && dir === absRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  tsconfigPathsCache.set(cacheKey, result);
  return result;
}

function resolveTsconfigPathAlias(specifier, resolveDir, repoRoot) {
  const cfg = loadTsconfigPathsForDir(resolveDir, repoRoot);
  if (!cfg) return null;
  for (const [pattern, targets] of Object.entries(cfg.paths)) {
    if (!Array.isArray(targets) || targets.length === 0) continue;
    if (pattern.includes("*")) {
      const starIdx = pattern.indexOf("*");
      const prefix = pattern.slice(0, starIdx);
      const suffix = pattern.slice(starIdx + 1);
      if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
        const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
        for (const t of targets) {
          const substituted = String(t).replace("*", matched);
          const resolved = resolveFileWithTsExtensions(path.resolve(cfg.baseDir, substituted));
          if (resolved) return resolved;
        }
      }
    } else if (specifier === pattern) {
      for (const t of targets) {
        const resolved = resolveFileWithTsExtensions(path.resolve(cfg.baseDir, String(t)));
        if (resolved) return resolved;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Content-Hashed AST Instrumentation Cache
// ---------------------------------------------------------------------------

const MAX_AST_CACHE_ENTRIES = 2048;
const astInstrumentCache = new Map();
let astCacheTotalHits = 0;
let astCacheTotalMisses = 0;

const SYM_ID_RE = /__SYM__\.(branch|loop|awaitEnter|awaitExit)\((\d+)/g;

function hashSourceContent(relFile, raw) {
  return crypto
    .createHash("sha256")
    .update("v3\0")
    .update(relFile)
    .update("\0")
    .update(raw)
    .digest("hex");
}

function rebaseInstrumentedEntry(entry, idState) {
  const branchOffset = idState.nextBranchId - 1;
  const loopOffset = idState.nextLoopId - 1;
  const awaitOffset = idState.nextAwaitId - 1;

  let code = entry.code;
  if (branchOffset !== 0 || loopOffset !== 0 || awaitOffset !== 0) {
    code = entry.code.replace(SYM_ID_RE, (_match, kind, numStr) => {
      const id = Number(numStr);
      if (kind === "branch") return `__SYM__.branch(${id + branchOffset}`;
      if (kind === "loop") return `__SYM__.loop(${id + loopOffset}`;
      return `__SYM__.${kind}(${id + awaitOffset}`;
    });
  }

  const branchMeta = new Map();
  for (const [k, v] of entry.branchMeta.entries()) {
    branchMeta.set(k + branchOffset, v);
  }

  const awaitMeta = new Map();
  for (const [k, v] of entry.awaitMeta.entries()) {
    const newId = k + awaitOffset;
    awaitMeta.set(newId, { ...v, id: newId });
  }

  idState.nextBranchId += entry.branchCount;
  idState.nextLoopId += entry.loopCount;
  idState.nextAwaitId += entry.awaitCount;

  return {
    code,
    branchMeta,
    awaitMeta,
    fnMeta: entry.fnMeta,
    bodyRegexes: entry.bodyRegexes,
  };
}

function readDiskAstCache(key) {
  try {
    const filePath = path.join(DISK_AST_CACHE_DIR, `${key}.json`);
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!raw || typeof raw.code !== "string") return null;
    return {
      code: raw.code,
      branchMeta: new Map(raw.branchMeta ?? []),
      awaitMeta: new Map(raw.awaitMeta ?? []),
      fnMeta: new Map(raw.fnMeta ?? []),
      bodyRegexes: raw.bodyRegexes ?? [],
      branchCount: raw.branchCount ?? 0,
      loopCount: raw.loopCount ?? 0,
      awaitCount: raw.awaitCount ?? 0,
    };
  } catch {
    return null;
  }
}

function writeDiskAstCache(key, entry) {
  try {
    if (!diskAstCacheReady) {
      fs.mkdirSync(DISK_AST_CACHE_DIR, { recursive: true });
      diskAstCacheReady = true;
    }
    const finalPath = path.join(DISK_AST_CACHE_DIR, `${key}.json`);
    if (fs.existsSync(finalPath)) return;
    const tmpPath = `${finalPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    const payload = JSON.stringify({
      code: entry.code,
      branchMeta: [...entry.branchMeta.entries()],
      awaitMeta: [...entry.awaitMeta.entries()],
      fnMeta: [...entry.fnMeta.entries()],
      bodyRegexes: entry.bodyRegexes,
      branchCount: entry.branchCount,
      loopCount: entry.loopCount,
      awaitCount: entry.awaitCount,
    });
    fs.writeFileSync(tmpPath, payload);
    try {
      fs.renameSync(tmpPath, finalPath);
    } catch {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup race
      }
    }
  } catch {
    // Disk cache is strictly best-effort; never fail bundling on FS errors.
  }
}

function instrumentWithCache(raw, relFile, idState, useAstCache) {
  if (!useAstCache) {
    const res = instrumentSource(raw, relFile, { transpile: false, idState });
    return { instRes: res, cacheHit: false };
  }

  const key = hashSourceContent(relFile, raw);
  let entry = astInstrumentCache.get(key);
  let cacheHit = false;

  if (entry) {
    cacheHit = true;
    astCacheTotalHits++;
  } else {
    const diskEntry = readDiskAstCache(key);
    if (diskEntry) {
      entry = diskEntry;
      cacheHit = true;
      astCacheTotalHits++;
      diskAstCacheHits++;
    } else {
      astCacheTotalMisses++;
      const localIds = { nextBranchId: 1, nextLoopId: 1, nextAwaitId: 1 };
      const fresh = instrumentSource(raw, relFile, { transpile: false, idState: localIds });
      entry = {
        code: fresh.code,
        branchMeta: fresh.branchMeta,
        awaitMeta: fresh.awaitMeta,
        fnMeta: fresh.fnMeta,
        bodyRegexes: fresh.bodyRegexes,
        branchCount: localIds.nextBranchId - 1,
        loopCount: localIds.nextLoopId - 1,
        awaitCount: localIds.nextAwaitId - 1,
      };
      writeDiskAstCache(key, entry);
    }
    if (astInstrumentCache.size >= MAX_AST_CACHE_ENTRIES) {
      const oldestKey = astInstrumentCache.keys().next().value;
      if (oldestKey !== undefined) astInstrumentCache.delete(oldestKey);
    }
    astInstrumentCache.set(key, entry);
  }

  return {
    instRes: rebaseInstrumentedEntry(entry, idState),
    cacheHit,
  };
}

/**
 * Return global AST instrumentation cache statistics.
 */
export function getAstCacheStats() {
  return {
    size: astInstrumentCache.size,
    hits: astCacheTotalHits,
    misses: astCacheTotalMisses,
  };
}

/**
 * Clear the in-memory content-hashed AST instrumentation cache and reset counters.
 */
export function clearAstCache() {
  astInstrumentCache.clear();
  astCacheTotalHits = 0;
  diskAstCacheHits = 0;
  astCacheTotalMisses = 0;
  diskAstCacheReady = false;
  try {
    fs.rmSync(DISK_AST_CACHE_DIR, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
}

function fileExists(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function dirExists(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Auto-detect monorepo / repository root by walking up from `startPath`
 * looking for `pnpm-workspace.yaml`, `.git`, or a `package.json` with `workspaces`.
 */
export function detectRepoRoot(startPath) {
  let dir = path.resolve(startPath);
  if (fileExists(dir)) dir = path.dirname(dir);

  let fallbackGitRoot = null;
  let current = dir;
  while (true) {
    if (fileExists(path.join(current, "pnpm-workspace.yaml"))) {
      return current;
    }
    const pkgPath = path.join(current, "package.json");
    if (fileExists(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (pkg && pkg.workspaces) return current;
      } catch {
        // ignore malformed package.json
      }
    }
    if (
      !fallbackGitRoot &&
      (dirExists(path.join(current, ".git")) || fileExists(path.join(current, ".git")))
    ) {
      fallbackGitRoot = current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return fallbackGitRoot ?? dir;
}

/**
 * Scan monorepo workspace directories (`packages/*`, `apps/*`, `libs/*`, `tooling/*`)
 * under `repoRoot` and index each workspace package's `package.json`.
 */
export function discoverWorkspacePackages(repoRoot) {
  const absRoot = path.resolve(repoRoot);
  if (workspaceCache.has(absRoot)) {
    return workspaceCache.get(absRoot);
  }

  const packages = new Map();
  const candidateRoots = ["packages", "apps", "libs", "tooling"];

  // Also inspect pnpm-workspace.yaml if present for custom top-level globs like "plugins/*"
  const wsYamlPath = path.join(absRoot, "pnpm-workspace.yaml");
  if (fileExists(wsYamlPath)) {
    try {
      const yamlText = fs.readFileSync(wsYamlPath, "utf8");
      const matches = yamlText.matchAll(/["']?([a-zA-Z0-9._/-]+)\/\*["']?/g);
      for (const m of matches) {
        const dirName = m[1].replace(/^\.\//, "");
        if (!candidateRoots.includes(dirName)) candidateRoots.push(dirName);
      }
    } catch {
      // ignore
    }
  }

  // Also inspect package.json `workspaces` (array or `{ packages: [...] }`)
  const rootPkgPath = path.join(absRoot, "package.json");
  if (fileExists(rootPkgPath)) {
    try {
      const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf8"));
      const wsList = Array.isArray(rootPkg?.workspaces)
        ? rootPkg.workspaces
        : Array.isArray(rootPkg?.workspaces?.packages)
          ? rootPkg.workspaces.packages
          : [];
      for (const pattern of wsList) {
        if (typeof pattern !== "string" || pattern.startsWith("!")) continue;
        const clean = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
        const base = clean.split("*")[0].replace(/\/+$/, "");
        if (base && !candidateRoots.includes(base)) candidateRoots.push(base);
      }
    } catch {
      // ignore
    }
  }

  function registerPackageDir(pkgDir) {
    const pkgJsonPath = path.join(pkgDir, "package.json");
    if (!fileExists(pkgJsonPath)) return false;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      if (pkg?.name && typeof pkg.name === "string") {
        packages.set(pkg.name, {
          name: pkg.name,
          dir: pkgDir,
          pkg,
        });
        return true;
      }
    } catch {
      // ignore invalid package.json
    }
    return false;
  }

  for (const relBase of candidateRoots) {
    const baseDir = path.join(absRoot, relBase);
    if (!dirExists(baseDir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(baseDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const pkgDir = path.join(baseDir, entry.name);
      if (registerPackageDir(pkgDir)) continue;
      // Support scoped workspace directories like `packages/@react-aria/*` or `packages/@scope/*`
      if (entry.name.startsWith("@")) {
        let scopedEntries;
        try {
          scopedEntries = fs.readdirSync(pkgDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const scoped of scopedEntries) {
          if (!scoped.isDirectory()) continue;
          registerPackageDir(path.join(pkgDir, scoped.name));
        }
      }
    }
  }

  workspaceCache.set(absRoot, packages);
  return packages;
}

const TS_EXT_CANDIDATES = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/**
 * Resolve a filesystem path (possibly with ESM-style `.js` extension pointing to `.ts`,
 * or extensionless, or pointing to a directory with `index.ts`).
 */
export function resolveFileWithTsExtensions(absPath) {
  // 1. If path has .js/.mjs/.cjs/.jsx, prefer corresponding .ts/.tsx/.mts/.cts if exact file missing
  //    (or even if .ts exists alongside built artifacts, prefer .ts when resolving inside src/)
  const ext = path.extname(absPath);
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs" || ext === ".jsx") {
    const stem = absPath.slice(0, -ext.length);
    const tsCandidates =
      ext === ".mjs"
        ? [".mts", ".ts", ".mjs", ".js"]
        : ext === ".cjs"
          ? [".cts", ".ts", ".cjs", ".js"]
          : ext === ".jsx"
            ? [".tsx", ".ts", ".jsx", ".js"]
            : [".ts", ".tsx", ".mts", ".js", ".mjs"];

    for (const cand of tsCandidates) {
      const full = stem + cand;
      if (fileExists(full)) return full;
    }
  }

  // 2. Exact file match
  if (fileExists(absPath)) return absPath;

  // 3. Extensionless file match
  for (const cand of TS_EXT_CANDIDATES) {
    const full = absPath + cand;
    if (fileExists(full)) return full;
  }

  // 4. Directory index match
  if (dirExists(absPath)) {
    for (const cand of TS_EXT_CANDIDATES) {
      const full = path.join(absPath, `index${cand}`);
      if (fileExists(full)) return full;
    }
  }

  return null;
}

function pickExportTarget(entry, platform = "node") {
  if (!entry) return null;
  if (typeof entry === "string") return entry;
  if (typeof entry === "object") {
    const order =
      platform === "browser"
        ? ["source", "browser", "import", "default", "require", "types"]
        : ["source", "import", "default", "require", "types"];
    for (const cond of order) {
      if (cond in entry) {
        const picked = pickExportTarget(entry[cond], platform);
        if (picked) return picked;
      }
    }
  }
  return null;
}

function resolveDistToSrc(pkgDir, relTarget) {
  const normalized = relTarget.replace(/^\.\//, "");
  // Prefer TypeScript source in src/ when exports points to dist/
  if (normalized.startsWith("dist/")) {
    const withoutDist = normalized.slice("dist/".length);
    const srcRel = "src/" + withoutDist;
    const srcResolved = resolveFileWithTsExtensions(path.join(pkgDir, srcRel));
    if (srcResolved) return srcResolved;
    // Also check root-level source directory (e.g. dist/shared/index.js -> shared/index.ts)
    const rootResolved = resolveFileWithTsExtensions(path.join(pkgDir, withoutDist));
    if (rootResolved) return rootResolved;
  }
  const direct = resolveFileWithTsExtensions(path.join(pkgDir, normalized));
  if (direct) return direct;
  return null;
}

function resolveWorkspacePackageEntry(pkgInfo, subpath, platform = "node") {
  const { dir, pkg } = pkgInfo;
  const exportKey = subpath ? `./${subpath}` : ".";

  if (pkg.exports) {
    if (typeof pkg.exports === "string") {
      if (!subpath) {
        const resolved = resolveDistToSrc(dir, pkg.exports);
        if (resolved) return resolved;
      }
    } else if (typeof pkg.exports === "object") {
      // Exact export key match
      if (exportKey in pkg.exports) {
        const target = pickExportTarget(pkg.exports[exportKey], platform);
        if (target) {
          const resolved = resolveDistToSrc(dir, target);
          if (resolved) return resolved;
        }
      }
      // Wildcard export key match (e.g. "./*": "./src/*.ts")
      for (const [pattern, val] of Object.entries(pkg.exports)) {
        if (!pattern.includes("*")) continue;
        const [prefix, suffix] = pattern.split("*");
        if (exportKey.startsWith(prefix) && exportKey.endsWith(suffix)) {
          const matched = exportKey.slice(prefix.length, exportKey.length - suffix.length);
          const target = pickExportTarget(val, platform);
          if (target) {
            const substituted = target.replace("*", matched);
            const resolved = resolveDistToSrc(dir, substituted);
            if (resolved) return resolved;
          }
        }
      }
    }
  }

  if (subpath) {
    const fromSrc = resolveFileWithTsExtensions(path.join(dir, "src", subpath));
    if (fromSrc) return fromSrc;
    const fromDir = resolveFileWithTsExtensions(path.join(dir, subpath));
    if (fromDir) return fromDir;
    return null;
  }

  // Fallback for root package import
  for (const field of [pkg.source, pkg.module, pkg.main, pkg.types]) {
    if (typeof field === "string") {
      const resolved = resolveDistToSrc(dir, field);
      if (resolved) return resolved;
    }
  }

  for (const fallback of [
    "src/index.ts",
    "src/index.tsx",
    "src/index.js",
    "index.ts",
    "index.js",
  ]) {
    const full = path.join(dir, fallback);
    if (fileExists(full)) return full;
  }
  return null;
}

function findNearestPackageImports(startDir, repoRoot) {
  if (!startDir) return null;
  const absStart = path.resolve(startDir);
  if (packageImportsCache.has(absStart)) {
    return packageImportsCache.get(absStart);
  }
  const stopDir = repoRoot ? path.resolve(repoRoot) : null;
  const visited = [];
  let cur = absStart;
  let found = null;
  while (true) {
    if (packageImportsCache.has(cur)) {
      found = packageImportsCache.get(cur);
      break;
    }
    visited.push(cur);
    const pkgPath = path.join(cur, "package.json");
    if (fileExists(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (pkg && typeof pkg.imports === "object" && pkg.imports !== null) {
          found = { dir: cur, imports: pkg.imports };
        }
      } catch {
        // ignore invalid package.json
      }
      break;
    }
    if (stopDir && cur === stopDir) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const d of visited) {
    packageImportsCache.set(d, found);
  }
  return found;
}

function resolvePackageSubpathImport(specifier, resolveDir, repoRoot, platform = "node") {
  if (!specifier.startsWith("#") || !resolveDir) return null;
  const info = findNearestPackageImports(resolveDir, repoRoot);
  if (!info) return null;
  const { dir, imports } = info;
  if (Object.prototype.hasOwnProperty.call(imports, specifier)) {
    const target = pickExportTarget(imports[specifier], platform);
    if (target && target.startsWith(".")) {
      const resolved = resolveDistToSrc(dir, target);
      if (resolved) return resolved;
    }
  }
  for (const [pattern, val] of Object.entries(imports)) {
    if (!pattern.includes("*")) continue;
    const [prefix, suffix] = pattern.split("*");
    if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
      const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
      const target = pickExportTarget(val, platform);
      if (target && target.startsWith(".")) {
        const substituted = target.replace("*", matched);
        const resolved = resolveDistToSrc(dir, substituted);
        if (resolved) return resolved;
      }
    }
  }
  return null;
}

/**
 * Resolve a module specifier (relative or monorepo workspace package) to an absolute file path.
 * Returns `null` if the specifier is a Node builtin or external npm package.
 */
export function resolveWorkspaceSpecifier(
  specifier,
  resolveDir,
  { repoRoot, workspacePackages, platform = "node" } = {},
) {
  if (!specifier || NODE_BUILTINS.has(specifier) || specifier.startsWith("node:")) {
    return null;
  }

  // Node.js package.json `imports` subpath alias (e.g. `#compiler/builders`)
  if (specifier.startsWith("#") && resolveDir) {
    const subpathResolved = resolvePackageSubpathImport(specifier, resolveDir, repoRoot, platform);
    if (subpathResolved) return subpathResolved;
  }

  // Relative import
  if (
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier === "." ||
    specifier === ".."
  ) {
    return resolveFileWithTsExtensions(path.resolve(resolveDir, specifier));
  }

  // Workspace package import (@scope/pkg or @scope/pkg/subpath or pkg)
  const pkgs = workspacePackages ?? (repoRoot ? discoverWorkspacePackages(repoRoot) : new Map());
  if (pkgs.size > 0) {
    if (pkgs.has(specifier)) {
      return resolveWorkspacePackageEntry(pkgs.get(specifier), "", platform);
    }
    // Check scoped or unscoped subpath imports
    const parts = specifier.split("/");
    const pkgName =
      specifier.startsWith("@") && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
    const subpath = specifier.startsWith("@") ? parts.slice(2).join("/") : parts.slice(1).join("/");
    if (pkgs.has(pkgName)) {
      return resolveWorkspacePackageEntry(pkgs.get(pkgName), subpath, platform);
    }
  }

  // TypeScript tsconfig.json `paths` alias (e.g. `@/*` -> `./src/*`)
  if (resolveDir) {
    const aliasResolved = resolveTsconfigPathAlias(specifier, resolveDir, repoRoot);
    if (aliasResolved) return aliasResolved;
  }

  return null;
}

function scriptKindForFilename(filename) {
  if (filename.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filename.endsWith(".ts") || filename.endsWith(".mts") || filename.endsWith(".cts")) {
    return ts.ScriptKind.TS;
  }
  if (filename.endsWith(".jsx")) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

/**
 * Determine whether a JS/TS source file has any runtime (non-type-only) local or
 * workspace/package imports that would fail in single-file isolated execution.
 */
export function hasLocalOrWorkspaceImports(sourceText, filename = "target.ts") {
  const sf = ts.createSourceFile(
    filename,
    sourceText,
    ts.ScriptTarget.ES2022,
    false,
    scriptKindForFilename(filename),
  );

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text;
      if (NODE_BUILTINS.has(spec) || spec.startsWith("node:")) continue;
      const clause = stmt.importClause;
      if (!clause) return true; // side-effect import
      if (clause.isTypeOnly) continue;
      if (clause.name) return true; // default import
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) return true;
        if (ts.isNamedImports(clause.namedBindings)) {
          const hasRuntimeElement = clause.namedBindings.elements.some((el) => !el.isTypeOnly);
          if (hasRuntimeElement) return true;
        }
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      !stmt.isTypeOnly
    ) {
      const spec = stmt.moduleSpecifier.text;
      if (!NODE_BUILTINS.has(spec) && !spec.startsWith("node:")) {
        return true;
      }
    }
  }

  if (sourceText.includes("require(")) {
    let foundRequire = false;
    const visit = (node) => {
      if (foundRequire) return;
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length >= 1 &&
        (ts.isStringLiteral(node.arguments[0]) ||
          ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))
      ) {
        const spec = node.arguments[0].text;
        if (spec && !NODE_BUILTINS.has(spec) && !spec.startsWith("node:")) {
          foundRequire = true;
          return;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (foundRequire) return true;
  }

  return false;
}

/**
 * Follow `import` / `import type` statements from `entryFile` up to `maxDepth` hops
 * so TypeScript parameter schema inference can see imported interfaces, types, and enums.
 */
export function collectImportedTypeSources(
  entryFile,
  { repoRoot, maxDepth = 3, maxFiles = 128 } = {},
) {
  const absEntry = path.resolve(entryFile);
  const root = repoRoot ? path.resolve(repoRoot) : detectRepoRoot(absEntry);
  const cacheKey = `${absEntry}\0${root}\0${maxDepth}\0${maxFiles}`;
  if (importedTypeSourcesCache.has(cacheKey)) {
    return importedTypeSourcesCache.get(cacheKey);
  }
  const workspacePackages = discoverWorkspacePackages(root);

  const visited = new Set([absEntry]);
  const queue = [{ file: absEntry, depth: 0 }];
  const extraTypeSources = [];
  const wantedNames = new Set();

  while (queue.length > 0 && extraTypeSources.length < maxFiles) {
    const { file, depth } = queue.shift();
    if (depth >= maxDepth) continue;
    const parsed = getParsedTypeFile(file);
    if (!parsed) continue;

    const resolveDir = path.dirname(file);
    const prioritized = [];
    const regular = [];

    for (const item of parsed.imports) {
      let isPriority = false;
      if (item.kind === "import") {
        for (const n of item.names) wantedNames.add(n);
        isPriority = depth === 0;
      } else if (item.kind === "export") {
        for (const ex of item.exports) {
          if (wantedNames.has(ex.exported) || wantedNames.has(ex.local)) {
            isPriority = true;
            wantedNames.add(ex.local);
          }
        }
      }

      const resolved = resolveWorkspaceSpecifier(item.spec, resolveDir, {
        repoRoot: root,
        workspacePackages,
      });
      if (!resolved || visited.has(resolved)) continue;
      if (!/\.(ts|tsx|mts|cts|d\.ts)$/.test(resolved)) continue;

      visited.add(resolved);
      (isPriority ? prioritized : regular).push(resolved);
    }

    for (const resolved of [...prioritized, ...regular]) {
      const depParsed = getParsedTypeFile(resolved);
      if (!depParsed) continue;
      if (depParsed.hasTypes) {
        extraTypeSources.push({
          filename: path.relative(root, resolved).replaceAll("\\", "/"),
          sourceText: depParsed.text,
        });
        if (extraTypeSources.length >= maxFiles) break;
      }
      const nextEntry = { file: resolved, depth: depth + 1 };
      if (prioritized.includes(resolved)) {
        queue.unshift(nextEntry);
      } else {
        queue.push(nextEntry);
      }
    }
  }

  if (importedTypeSourcesCache.size >= MAX_TYPE_SOURCES_CACHE) {
    const oldest = importedTypeSourcesCache.keys().next().value;
    if (oldest !== undefined) importedTypeSourcesCache.delete(oldest);
  }
  importedTypeSourcesCache.set(cacheKey, extraTypeSources);
  return extraTypeSources;
}

// ---------------------------------------------------------------------------
// Source Map v3 VLQ Decoder & Frame Mapper
// ---------------------------------------------------------------------------

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;
}

function decodeMappings(mappingsStr) {
  const lines = [];
  let lineSegments = [];
  let genCol = 0;
  let sourceIdx = 0;
  let origLine = 0;
  let origCol = 0;
  let nameIdx = 0;

  let i = 0;
  const len = mappingsStr.length;

  function decodeVLQ() {
    let result = 0;
    let shift = 0;
    while (i < len) {
      const code = mappingsStr.charCodeAt(i++);
      const digit = code < 128 ? B64_LOOKUP[code] : -1;
      if (digit === -1) break;
      result |= (digit & 31) << shift;
      shift += 5;
      if ((digit & 32) === 0) break;
    }
    const isNeg = (result & 1) === 1;
    const mag = result >>> 1;
    return isNeg ? -mag : mag;
  }

  while (i < len) {
    const ch = mappingsStr.charCodeAt(i);
    if (ch === 59) {
      // ';'
      lines.push(lineSegments);
      lineSegments = [];
      genCol = 0;
      i++;
      continue;
    }
    if (ch === 44) {
      // ','
      i++;
      continue;
    }

    const fields = [];
    while (i < len) {
      const c = mappingsStr.charCodeAt(i);
      if (c === 44 || c === 59) break;
      fields.push(decodeVLQ());
    }
    if (fields.length === 0) continue;

    genCol += fields[0];
    if (fields.length >= 4) {
      sourceIdx += fields[1];
      origLine += fields[2];
      origCol += fields[3];
      if (fields.length >= 5) {
        nameIdx += fields[4];
        lineSegments.push([genCol, sourceIdx, origLine, origCol, nameIdx]);
      } else {
        lineSegments.push([genCol, sourceIdx, origLine, origCol, -1]);
      }
    }
  }
  lines.push(lineSegments);
  return lines;
}

/**
 * Create a Source Map v3 frame mapper that maps bundled JS 0-indexed `(lineNumber, columnNumber)`
 * back to original repo-relative `file:line` coordinates.
 */
export function createSourceMapMapper(sourceMap, { repoRoot, entryFile } = {}) {
  if (!sourceMap || typeof sourceMap.mappings !== "string") {
    return {
      mapPosition: () => null,
      mapCpuProfile: (profile) => profile,
    };
  }

  const decodedLines = decodeMappings(sourceMap.mappings);
  const absRoot = repoRoot ? path.resolve(repoRoot) : null;
  const entryDir = entryFile ? path.dirname(path.resolve(entryFile)) : process.cwd();
  const names = Array.isArray(sourceMap.names) ? sourceMap.names : [];

  const normalizedSources = (sourceMap.sources ?? []).map((src) => {
    const abs = path.isAbsolute(src) ? src : path.resolve(absRoot ?? entryDir, src);
    if (absRoot) {
      const rel = path.relative(absRoot, abs).replaceAll("\\", "/");
      if (!rel.startsWith("..")) return rel;
    }
    return src.replaceAll("\\", "/");
  });

  /**
   * Map 0-indexed generated `(line0, col0)` to original source location.
   */
  function mapPosition(line0, col0 = 0) {
    if (!Number.isInteger(line0) || line0 < 0 || line0 >= decodedLines.length) {
      return null;
    }
    const segs = decodedLines[line0];
    if (!segs || segs.length === 0) return null;

    // Binary search for last segment with seg[0] <= col0
    let lo = 0;
    let hi = segs.length - 1;
    let best = segs[0];
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segs[mid][0] <= col0) {
        best = segs[mid];
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const file = normalizedSources[best[1]] ?? null;
    if (!file) return null;
    const origLine0 = best[2];
    const origCol0 = best[3];
    const origName = best[4] >= 0 ? (names[best[4]] ?? null) : null;

    return {
      file,
      line: origLine0 + 1,
      column: origCol0 + 1,
      lineNumber: origLine0,
      columnNumber: origCol0,
      location: `${file}:${origLine0 + 1}`,
      name: origName,
    };
  }

  /**
   * Rewrite matching bundle frames in a V8 `.cpuprofile` object to original
   * repo-relative `file`, `lineNumber`, and `columnNumber`.
   */
  function mapCpuProfile(profile, bundleUrl) {
    if (!profile || !Array.isArray(profile.nodes)) return profile;
    const mappedNodes = profile.nodes.map((node) => {
      const cf = node.callFrame;
      if (!cf) return node;
      const matchesBundle =
        bundleUrl &&
        (cf.url === bundleUrl ||
          cf.url.endsWith(`/${bundleUrl}`) ||
          cf.url.endsWith(`\\${bundleUrl}`));
      if (!matchesBundle || !Number.isInteger(cf.lineNumber) || cf.lineNumber < 0) {
        return node;
      }
      const mapped = mapPosition(cf.lineNumber, Math.max(0, cf.columnNumber ?? 0));
      if (!mapped) return node;
      return {
        ...node,
        callFrame: {
          ...cf,
          url: mapped.file,
          lineNumber: mapped.lineNumber,
          columnNumber: mapped.columnNumber,
        },
      };
    });
    return {
      ...profile,
      nodes: mappedNodes,
    };
  }

  return { mapPosition, mapCpuProfile, sources: normalizedSources };
}

// ---------------------------------------------------------------------------
// esbuild Multi-File Slice Bundler
// ---------------------------------------------------------------------------

const INLINE_SOURCEMAP_RE =
  /\n\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)\s*$/;
const STYLE_EXT_RE = /\.(?:css|scss|sass|less)$/i;
const ASSET_EXT_RE = /\.(?:md|mdx|svg|png|jpe?g|webp|gif|ico|avif|woff2?|ttf|eot|otf)$/i;
const VITE_ASSET_QUERY_RE = /(?:^|&)(?:raw|url|inline)(?:=|&|$)/i;
const BUILD_MACRO_MODULE_RE = /^(?:fumadocs-mdx(?:\/.*)?|virtual:.*)$/;

const MACRO_STUB_CODE = `
function __makeMacroStub() {
  const fn = function() { return __makeMacroStub(); };
  return new Proxy(fn, {
    get(target, prop) {
      if (prop === "__esModule") return true;
      if (prop === "default") return stub;
      if (prop === "then") return undefined;
      if (prop === Symbol.toPrimitive) return () => "";
      if (prop === Symbol.iterator) return function*() {};
      if (prop === "files" || prop === "docs" || prop === "meta" || prop === "toc") return [];
      if (prop === "toFumadocsSource") return () => ({ files: [] });
      if (prop === "client") {
        return () => ({
          getPage: () => null,
          useLoader: (data) => data,
          preload: async () => {},
        });
      }
      if (prop in target) return target[prop];
      return __makeMacroStub();
    },
    apply() {
      return __makeMacroStub();
    },
  });
}
const stub = __makeMacroStub();
module.exports = stub;
module.exports.default = stub;
module.exports.defineDocs = stub;
module.exports.defineCollections = stub;
module.exports.defineConfig = stub;
module.exports.fumadocsMdx = stub;
`;

const STYLE_STUB_CODE =
  'export default new Proxy({}, { get: (_, k) => (typeof k === "symbol" ? undefined : String(k)) });';
const ASSET_STUB_CODE = 'export default "asset-stub";';
const MDX_STUB_CODE =
  'export default "asset-stub"; export const frontmatter = {}; export const toc = []; export const metadata = {};';

function loaderForExt(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".tsx") return "tsx";
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "ts";
  if (ext === ".jsx") return "jsx";
  return "js";
}

function isNodeModulesPath(filePath) {
  return /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(filePath);
}

const REL_IMPORT_RE = /(?:import|export)\s+[^'"]*?\s+from\s+['"](\.[^'"]+)['"]/g;

function collectDirectRelativeHelpers(
  absEntry,
  sourceText,
  { repoRoot, workspacePackages, platform = "node", maxHelpers = 6 },
) {
  const helpers = [];
  const resolveDir = path.dirname(absEntry);
  REL_IMPORT_RE.lastIndex = 0;
  let m;
  while ((m = REL_IMPORT_RE.exec(sourceText)) !== null && helpers.length < maxHelpers) {
    const dep = resolveWorkspaceSpecifier(m[1], resolveDir, {
      repoRoot,
      workspacePackages,
      platform,
    });
    if (dep && !isNodeModulesPath(dep) && dep !== absEntry) {
      helpers.push(dep);
    }
  }
  return helpers;
}

/**
 * Bundle a multi-file JS/TS/TSX target slice (including relative `.js`->`.ts` imports and
 * monorepo workspace packages) into a self-contained CommonJS bundle with an inline
 * Source Map v3 and metafile.
 *
 * Supports `platform: "node"` and `platform: "browser"` (with automatic JSX transform,
 * browser export conditions, `process.env.NODE_ENV = "production"`, and automatic
 * CSS / CSS Modules / image / font asset stubbing).
 *
 * When `instrumentWorkspace: true`, an esbuild `onLoad` hook runs `instrumentSource`
 * ONLY on workspace/user source files (skipping `node_modules`), leaving third-party
 * dependencies uninstrumented at native V8 speed.
 */
export async function bundleSlice({
  entryFile,
  exportName,
  sourceText,
  repoRoot,
  platform = "node",
  format = "cjs",
  globalName,
  jsx,
  define = {},
  conditions,
  nodePaths = [],
  external = [],
  stubs = {},
  stubAssets = true,
  instrumentWorkspace = false,
  instrumentAllowlist = null,
  instrumentEntry = true,
  useAstCache = true,
  externalizeDynamicImports = platform === "node",
  externalizeNodeModules = false,
}) {
  if (!entryFile) {
    throw new Error("bundleSlice requires `entryFile`");
  }
  const absEntry = path.resolve(entryFile);
  const resolvedRoot = repoRoot ? path.resolve(repoRoot) : detectRepoRoot(absEntry);
  const workspacePackages = discoverWorkspacePackages(resolvedRoot);
  const externalSet = new Set(external);
  const isBrowser = platform === "browser";

  const idState = { nextBranchId: 1, nextLoopId: 1, nextAwaitId: 1 };
  const mergedBranchMeta = new Map();
  const mergedAwaitMeta = new Map();
  const mergedFnMeta = new Map();
  const mergedBodyRegexes = [];
  const seenBodyRegex = new Set();
  const instrumentedFiles = [];
  let skippedNodeModulesCount = 0;
  let stubbedStylesCount = 0;
  let stubbedAssetsCount = 0;
  let instrumentationMs = 0;
  let astCacheHits = 0;
  let astCacheMisses = 0;

  function mergeInstResult(instRes, relFile) {
    for (const [k, v] of instRes.branchMeta.entries()) {
      mergedBranchMeta.set(k, v);
    }
    for (const [k, v] of instRes.awaitMeta.entries()) {
      mergedAwaitMeta.set(k, v);
    }
    for (const [k, v] of instRes.fnMeta.entries()) {
      if (!mergedFnMeta.has(k)) mergedFnMeta.set(k, v);
    }
    for (const r of instRes.bodyRegexes) {
      const key = `${r.fnName ?? ""}::${r.regex}`;
      if (!seenBodyRegex.has(key)) {
        seenBodyRegex.add(key);
        mergedBodyRegexes.push(r);
      }
    }
    instrumentedFiles.push(relFile);
  }

  const hasStubs = Object.keys(stubs).length > 0;
  const resolveCache = new Map();

  const resolverPlugin = {
    name: "symbolic-profiler-workspace-resolver",
    setup(build) {
      if (hasStubs) {
        build.onLoad({ filter: /.*/, namespace: "sym-stub" }, (args) => {
          const val = stubs[args.path];
          const contents =
            typeof val === "string" ? val : `module.exports = ${JSON.stringify(val ?? {})};`;
          return { contents, loader: "js" };
        });
      }

      if (stubAssets) {
        build.onLoad({ filter: /.*/, namespace: "sym-macro-stub" }, () => ({
          contents: MACRO_STUB_CODE,
          loader: "js",
        }));
        build.onLoad({ filter: /.*/, namespace: "sym-style-stub" }, () => ({
          contents: STYLE_STUB_CODE,
          loader: "js",
        }));
        build.onLoad({ filter: /.*/, namespace: "sym-mdx-stub" }, () => ({
          contents: MDX_STUB_CODE,
          loader: "js",
        }));
        build.onLoad({ filter: /.*/, namespace: "sym-asset-stub" }, () => ({
          contents: ASSET_STUB_CODE,
          loader: "js",
        }));
      }

      // Single unified onResolve hook to minimize Go<->Node IPC round-trips
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === "entry-point") return null;

        if (hasStubs && Object.prototype.hasOwnProperty.call(stubs, args.path)) {
          return { path: args.path, namespace: "sym-stub" };
        }

        if (stubAssets) {
          if (BUILD_MACRO_MODULE_RE.test(args.path)) {
            stubbedAssetsCount++;
            return { path: args.path, namespace: "sym-macro-stub" };
          }
          const queryIdx = args.path.indexOf("?");
          const cleanPath = queryIdx >= 0 ? args.path.slice(0, queryIdx) : args.path;
          const query = queryIdx >= 0 ? args.path.slice(queryIdx + 1) : "";
          if (STYLE_EXT_RE.test(cleanPath)) {
            stubbedStylesCount++;
            return { path: args.path, namespace: "sym-style-stub" };
          }
          if (VITE_ASSET_QUERY_RE.test(query) || ASSET_EXT_RE.test(cleanPath)) {
            stubbedAssetsCount++;
            if (/\.mdx$/i.test(cleanPath) && !VITE_ASSET_QUERY_RE.test(query)) {
              return { path: args.path, namespace: "sym-mdx-stub" };
            }
            return { path: args.path, namespace: "sym-asset-stub" };
          }
        }

        // Keep lazy dynamic import() boundaries external in Node mode so unused lazy subgraphs
        // (e.g. CLI/server bootstrap loaders) don't bloat small slices into 1,000+ module monoliths.
        if (externalizeDynamicImports && args.kind === "dynamic-import") {
          return { path: args.path, external: true };
        }

        // Node built-ins stay external
        if (args.path.startsWith("node:") || NODE_BUILTINS.has(args.path)) {
          return { path: args.path, external: true };
        }

        // Caller-specified externals
        if (externalSet.has(args.path) || external.some((ext) => args.path.startsWith(`${ext}/`))) {
          return { path: args.path, external: true };
        }

        const cacheKey = `${args.resolveDir}\0${args.path}`;
        let resolved = resolveCache.get(cacheKey);
        if (resolved === undefined) {
          resolved = resolveWorkspaceSpecifier(args.path, args.resolveDir, {
            repoRoot: resolvedRoot,
            workspacePackages,
            platform,
          });
          resolveCache.set(cacheKey, resolved);
        }
        if (resolved) {
          return { path: resolved };
        }

        // In fast Node sweep mode, keep third-party node_modules bare packages external so
        // esbuild doesn't crawl and emit 2,000+ node_modules files per target.
        if (
          externalizeNodeModules &&
          platform === "node" &&
          !args.path.startsWith(".") &&
          !path.isAbsolute(args.path)
        ) {
          return { path: args.path, external: true };
        }

        return null;
      });

      // Selective workspace-only instrumentation: instrument user/workspace files during
      // onLoad while leaving node_modules (and optional tree-shaken dead files) uninstrumented
      // at native V8 speed! When a small allowlist is provided, narrow the esbuild regex filter
      // so non-allowlisted files never even cross the Go<->Node IPC bridge.
      if (instrumentWorkspace) {
        let onLoadFilter = /\.(?:[cm]?[jt]sx?)$/;
        if (instrumentAllowlist && instrumentAllowlist.size > 0 && instrumentAllowlist.size <= 16) {
          const basenames = [
            ...new Set([...instrumentAllowlist].map((p) => escapeRegexLiteral(path.basename(p)))),
          ];
          onLoadFilter = new RegExp(`(?:^|[\\\\/])(?:${basenames.join("|")})$`);
        }
        build.onLoad({ filter: onLoadFilter, namespace: "file" }, (args) => {
          if (isNodeModulesPath(args.path)) {
            skippedNodeModulesCount++;
            return null;
          }
          const relFile = path.relative(resolvedRoot, args.path).replaceAll("\\", "/");
          if (instrumentAllowlist && !instrumentAllowlist.has(relFile)) {
            return null;
          }
          const raw = fs.readFileSync(args.path, "utf8");
          const t0 = performance.now();
          const { instRes, cacheHit } = instrumentWithCache(raw, relFile, idState, useAstCache);
          instrumentationMs += performance.now() - t0;
          if (cacheHit) astCacheHits++;
          else astCacheMisses++;
          mergeInstResult(instRes, relFile);
          const fileLoader = loaderForExt(args.path);
          const flowFile = isFlowSource(raw, args.path);
          return {
            contents: instRes.code,
            loader:
              flowFile && (fileLoader === "js" || fileLoader === "jsx")
                ? fileLoader === "jsx"
                  ? "tsx"
                  : "ts"
                : fileLoader,
          };
        });
      }
    },
  };

  const loader = loaderForExt(absEntry);
  const resolvedJsx =
    jsx ?? (isBrowser || loader === "tsx" || loader === "jsx" ? "automatic" : undefined);
  const resolvedConditions =
    conditions ?? (isBrowser ? ["browser", "import", "module", "default"] : undefined);
  const resolvedDefine = isBrowser
    ? { "process.env.NODE_ENV": '"production"', ...define }
    : format === "cjs"
      ? { "import.meta.url": "__SYM_IMPORT_META_URL__", ...define }
      : { ...define };

  const resolvedGlobalName = format === "iife" ? (globalName ?? "__PERF_LAB_SLICE__") : globalName;

  const buildOptions = {
    bundle: true,
    write: false,
    format,
    ...(resolvedGlobalName ? { globalName: resolvedGlobalName } : {}),
    sourcemap: instrumentWorkspace ? false : "inline",
    metafile: true,
    platform,
    target: "es2022",
    absWorkingDir: resolvedRoot,
    treeShaking: true,
    tsconfigRaw: {
      compilerOptions: {
        experimentalDecorators: true,
        useDefineForClassFields: false,
      },
    },
    plugins: [resolverPlugin],
    logLevel: "silent",
    ...(resolvedJsx ? { jsx: resolvedJsx } : {}),
    ...(resolvedConditions ? { conditions: resolvedConditions } : {}),
    ...(Object.keys(resolvedDefine).length > 0 ? { define: resolvedDefine } : {}),
    ...(nodePaths.length > 0 ? { nodePaths } : {}),
  };

  if (sourceText !== undefined) {
    const relEntry = path.relative(resolvedRoot, absEntry).replaceAll("\\", "/");
    let entryContents = sourceText;
    if (instrumentWorkspace && instrumentEntry) {
      const t0 = performance.now();
      const { instRes, cacheHit } = instrumentWithCache(sourceText, relEntry, idState, useAstCache);
      instrumentationMs += performance.now() - t0;
      if (cacheHit) astCacheHits++;
      else astCacheMisses++;
      mergeInstResult(instRes, relEntry);
      entryContents = instRes.code;
    }
    buildOptions.stdin = {
      contents: entryContents,
      resolveDir: path.dirname(absEntry),
      sourcefile: relEntry,
      loader,
    };
  } else {
    buildOptions.entryPoints = [absEntry];
  }

  const buildT0 = performance.now();
  const result = await esbuild.build(buildOptions);
  const totalBuildMs = +(performance.now() - buildT0).toFixed(2);
  const outFile = result.outputFiles?.[0];
  if (!outFile) {
    throw new Error(`esbuild produced no output for ${absEntry}`);
  }

  const rawCode = outFile.text;
  let sourceMap = null;
  let bundledCode = rawCode;

  const smMatch = rawCode.match(INLINE_SOURCEMAP_RE);
  if (smMatch) {
    try {
      sourceMap = JSON.parse(Buffer.from(smMatch[1], "base64").toString("utf8"));
      bundledCode = rawCode.slice(0, smMatch.index) + "\n";
    } catch {
      sourceMap = null;
    }
  }

  const inputFiles = Object.keys(result.metafile?.inputs ?? {}).map((f) => f.replaceAll("\\", "/"));
  const metaNodeModulesCount = inputFiles.filter((f) => isNodeModulesPath(f)).length;
  if (metaNodeModulesCount > skippedNodeModulesCount) {
    skippedNodeModulesCount = metaNodeModulesCount;
  }
  const moduleCount = inputFiles.length;
  const bundledLoc = bundledCode.split("\n").length;
  const bundledBytes = Buffer.byteLength(bundledCode, "utf8");
  const bundledKb = +(bundledBytes / 1024).toFixed(1);
  const mapper = createSourceMapMapper(sourceMap, {
    repoRoot: resolvedRoot,
    entryFile: absEntry,
  });

  return {
    bundledCode,
    rawCodeWithSourceMap: rawCode,
    sourceMap,
    mapper,
    metafile: result.metafile,
    moduleCount,
    bundledLoc,
    bundledBytes,
    bundledKb,
    stubbedStylesCount,
    stubbedAssetsCount,
    inputFiles,
    entryFile: absEntry,
    exportName,
    repoRoot: resolvedRoot,
    platform,
    format,
    ...(resolvedGlobalName ? { globalName: resolvedGlobalName } : {}),
    buildMs: totalBuildMs,
    ...(instrumentWorkspace
      ? {
          instrumented: {
            branchMeta: mergedBranchMeta,
            awaitMeta: mergedAwaitMeta,
            fnMeta: mergedFnMeta,
            bodyRegexes: mergedBodyRegexes,
            instrumentedFiles,
            instrumentedFileCount: instrumentedFiles.length,
            skippedNodeModulesCount,
            instrumentationMs: +instrumentationMs.toFixed(2),
            astCacheHits,
            astCacheMisses,
          },
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Zero-Bundler Cached VM Workspace Module Loader (Fast Node Sweeps)
// ---------------------------------------------------------------------------

const UNINSTALLED_TYPE_GUARDS = {
  isPlainObject: (v) =>
    v !== null &&
    typeof v === "object" &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null),
  isArray: (v) => Array.isArray(v),
  isString: (v) => typeof v === "string",
  isNumber: (v) => typeof v === "number" && !Number.isNaN(v),
  isBoolean: (v) => typeof v === "boolean",
  isFunction: (v) => typeof v === "function",
  isNull: (v) => v === null,
  isUndefined: (v) => v === undefined,
  isNil: (v) => v == null,
  isSymbol: (v) => typeof v === "symbol",
  isDate: (v) => v instanceof Date,
  isRegExp: (v) => v instanceof RegExp,
  isMap: (v) => v instanceof Map,
  isSet: (v) => v instanceof Set,
  isError: (v) => v instanceof Error,
  isObject: (v) => v !== null && (typeof v === "object" || typeof v === "function"),
  isObjectLike: (v) => v !== null && typeof v === "object",
  isEmpty: (v) =>
    v == null ||
    (typeof v === "string" || Array.isArray(v)
      ? v.length === 0
      : v instanceof Map || v instanceof Set
        ? v.size === 0
        : typeof v === "object"
          ? Object.keys(v).length === 0
          : true),
  parseToRgb: (color) => {
    const s = typeof color === "string" ? color.trim().replace(/^#/, "") : "";
    if (/^[0-9a-f]{3,4}$/i.test(s)) {
      return {
        red: parseInt(s[0] + s[0], 16),
        green: parseInt(s[1] + s[1], 16),
        blue: parseInt(s[2] + s[2], 16),
      };
    }
    if (/^[0-9a-f]{6,8}$/i.test(s)) {
      return {
        red: parseInt(s.slice(0, 2), 16),
        green: parseInt(s.slice(2, 4), 16),
        blue: parseInt(s.slice(4, 6), 16),
      };
    }
    return { red: 0, green: 0, blue: 0 };
  },
  parseToHsl: () => ({ hue: 0, saturation: 0, lightness: 0 }),
  darken: (_amt, color) => (typeof color === "string" ? color : "#000000"),
  lighten: (_amt, color) => (typeof color === "string" ? color : "#ffffff"),
  tint: (_amt, color) => (typeof color === "string" ? color : "#ffffff"),
  shade: (_amt, color) => (typeof color === "string" ? color : "#000000"),
  mix: (_w, color) => (typeof color === "string" ? color : "#000000"),
  rgba: (color) => (typeof color === "string" ? color : "rgba(0,0,0,1)"),
  transparentize: (_amt, color) => (typeof color === "string" ? color : "rgba(0,0,0,0.5)"),
  opacify: (_amt, color) => (typeof color === "string" ? color : "rgba(0,0,0,1)"),
  getContrast: () => 4.5,
  getLuminance: () => 0.5,
  renderSpec: (doc) => {
    const dom =
      typeof doc?.createElement === "function"
        ? doc.createElement("div")
        : (globalThis.document?.createElement?.("div") ?? {});
    const contentDOM =
      typeof doc?.createElement === "function"
        ? doc.createElement("div")
        : (globalThis.document?.createElement?.("div") ?? {});
    return { dom, contentDOM };
  },
};

function ensureReflectMetadataPolyfill() {
  if (typeof Reflect.getMetadata === "function") return;
  const metaStore = new WeakMap();
  const getMap = (target, propertyKey, create) => {
    let byKey = metaStore.get(target);
    if (!byKey) {
      if (!create) return undefined;
      byKey = new Map();
      metaStore.set(target, byKey);
    }
    let map = byKey.get(propertyKey);
    if (!map) {
      if (!create) return undefined;
      map = new Map();
      byKey.set(propertyKey, map);
    }
    return map;
  };
  Reflect.defineMetadata = (metadataKey, metadataValue, target, propertyKey) => {
    if (target == null || (typeof target !== "object" && typeof target !== "function")) return;
    getMap(target, propertyKey, true).set(metadataKey, metadataValue);
  };
  Reflect.getOwnMetadata = (metadataKey, target, propertyKey) => {
    if (target == null || (typeof target !== "object" && typeof target !== "function")) {
      return undefined;
    }
    return getMap(target, propertyKey, false)?.get(metadataKey);
  };
  Reflect.getMetadata = (metadataKey, target, propertyKey) => {
    let cur = target;
    while (cur != null && (typeof cur === "object" || typeof cur === "function")) {
      const map = getMap(cur, propertyKey, false);
      if (map?.has(metadataKey)) return map.get(metadataKey);
      cur = Object.getPrototypeOf(cur);
    }
    return undefined;
  };
  Reflect.hasOwnMetadata = (metadataKey, target, propertyKey) => {
    if (target == null || (typeof target !== "object" && typeof target !== "function")) {
      return false;
    }
    return Boolean(getMap(target, propertyKey, false)?.has(metadataKey));
  };
  Reflect.hasMetadata = (metadataKey, target, propertyKey) => {
    let cur = target;
    while (cur != null && (typeof cur === "object" || typeof cur === "function")) {
      if (getMap(cur, propertyKey, false)?.has(metadataKey)) return true;
      cur = Object.getPrototypeOf(cur);
    }
    return false;
  };
  Reflect.getOwnMetadataKeys = (target, propertyKey) => {
    if (target == null || (typeof target !== "object" && typeof target !== "function")) return [];
    const map = getMap(target, propertyKey, false);
    return map ? [...map.keys()] : [];
  };
  Reflect.getMetadataKeys = (target, propertyKey) => {
    const keys = new Set();
    let cur = target;
    while (cur != null && (typeof cur === "object" || typeof cur === "function")) {
      const map = getMap(cur, propertyKey, false);
      if (map) {
        for (const k of map.keys()) keys.add(k);
      }
      cur = Object.getPrototypeOf(cur);
    }
    return [...keys];
  };
  Reflect.deleteMetadata = (metadataKey, target, propertyKey) => {
    if (target == null || (typeof target !== "object" && typeof target !== "function")) {
      return false;
    }
    return Boolean(getMap(target, propertyKey, false)?.delete(metadataKey));
  };
  Reflect.metadata = (metadataKey, metadataValue) => (target, propertyKey) => {
    Reflect.defineMetadata(metadataKey, metadataValue, target, propertyKey);
  };
}

const SAFE_UNREF_SET_TIMEOUT = (fn, ms, ...args) => {
  const cappedDelay = Math.min(Math.max(0, Number(ms) || 0), 5);
  return trackSandboxTimeout(fn, cappedDelay, ...args);
};
const SAFE_UNREF_SET_INTERVAL = (fn, ms, ...args) => trackSandboxInterval(fn, ms, ...args);

const SAFE_HOST_PROCESS = new Proxy(globalThis.process, {
  get(target, prop) {
    if (prop === "exit" || prop === "abort" || prop === "kill") {
      return () => {};
    }
    const val = Reflect.get(target, prop);
    return typeof val === "function" ? val.bind(target) : val;
  },
});

const MISSING_BROWSER_GLOBAL_RE =
  /\b(?:window|document|navigator|localStorage|sessionStorage|HTMLElement|SVGElement|Element|Node|CustomEvent|UIEvent|MouseEvent|KeyboardEvent|PointerEvent|FocusEvent|WheelEvent|DragEvent|InputEvent|ClipboardEvent|CompositionEvent|TouchEvent|TransitionEvent|AnimationEvent|HashChangeEvent|PopStateEvent|StorageEvent|EventTarget|customElements|DOMParser|DOMRect|CSSStyleSheet|DocumentFragment|ShadowRoot|Range|MutationObserver|ResizeObserver|IntersectionObserver|HTML(?:Canvas|Input|TextArea|Anchor|Image|Button|Div|Span|IFrame)Element)\b.*is not defined/i;

export function isMissingBrowserGlobalError(err) {
  return Boolean(
    err && err.name === "ReferenceError" && MISSING_BROWSER_GLOBAL_RE.test(err.message),
  );
}

const NON_CALLBACK_STUB_METHODS = new Set([
  "on",
  "once",
  "off",
  "addListener",
  "removeListener",
  "addEventListener",
  "removeEventListener",
  "subscribe",
  "watch",
  "use",
  "map",
  "filter",
  "forEach",
  "reduce",
  "reduceRight",
  "flatMap",
  "some",
  "every",
  "find",
  "findIndex",
  "sort",
  "toSorted",
  "then",
  "catch",
  "finally",
  "register",
  "define",
]);

const FLUENT_COLOR_HELPERS = new Set([
  "darken",
  "lighten",
  "tint",
  "shade",
  "mix",
  "transparentize",
  "opacify",
]);

function parseYamlScalar(raw) {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "[]") return [];
  if (s === "{}") return {};
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    return s.slice(1, -1);
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((part) => parseYamlScalar(part));
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function parseSimpleYaml(text) {
  try {
    const rawLines = String(text ?? "").split(/\r?\n/);
    const lines = [];
    for (const raw of rawLines) {
      const cleaned = stripYamlComment(raw);
      if (!cleaned.trim() || cleaned.trim() === "---" || cleaned.trim() === "...") continue;
      const indent = cleaned.length - cleaned.trimStart().length;
      lines.push({ indent, text: cleaned.trimStart() });
    }
    if (lines.length === 0) return {};

    let idx = 0;
    const parseBlock = (minIndent) => {
      if (idx >= lines.length || lines[idx].indent < minIndent) return {};
      const blockIndent = lines[idx].indent;
      const isSeq = lines[idx].text.startsWith("- ") || lines[idx].text === "-";
      if (isSeq) {
        const arr = [];
        while (idx < lines.length && lines[idx].indent === blockIndent) {
          const t = lines[idx].text;
          if (!t.startsWith("- ") && t !== "-") break;
          const rest = t === "-" ? "" : t.slice(2).trim();
          idx++;
          if (!rest) {
            if (idx < lines.length && lines[idx].indent > blockIndent) {
              arr.push(parseBlock(blockIndent + 1));
            } else {
              arr.push(null);
            }
          } else {
            const colonIdx = rest.indexOf(":");
            const isInlineMap =
              colonIdx > 0 &&
              !rest.startsWith("'") &&
              !rest.startsWith('"') &&
              (colonIdx === rest.length - 1 || rest[colonIdx + 1] === " ");
            if (isInlineMap) {
              const obj = {};
              const k = rest.slice(0, colonIdx).trim();
              const v = rest.slice(colonIdx + 1).trim();
              if (v === "") {
                if (idx < lines.length && lines[idx].indent > blockIndent + 2) {
                  obj[k] = parseBlock(blockIndent + 3);
                } else {
                  obj[k] = null;
                }
              } else {
                obj[k] = parseYamlScalar(v);
              }
              if (idx < lines.length && lines[idx].indent > blockIndent) {
                const subIndent = lines[idx].indent;
                const extra = parseBlock(subIndent);
                if (extra && typeof extra === "object" && !Array.isArray(extra)) {
                  Object.assign(obj, extra);
                }
              }
              arr.push(obj);
            } else {
              arr.push(parseYamlScalar(rest));
            }
          }
        }
        return arr;
      }

      const obj = {};
      while (idx < lines.length && lines[idx].indent === blockIndent) {
        const t = lines[idx].text;
        const colonIdx = t.indexOf(":");
        if (colonIdx <= 0) {
          idx++;
          continue;
        }
        const k = t
          .slice(0, colonIdx)
          .trim()
          .replace(/^['"]|['"]$/g, "");
        const v = t.slice(colonIdx + 1).trim();
        idx++;
        if (v === "" || v === "|" || v === ">" || v === "|-" || v === ">-") {
          if (idx < lines.length && lines[idx].indent > blockIndent) {
            if (v.startsWith("|") || v.startsWith(">")) {
              const parts = [];
              const blockStartIndent = lines[idx].indent;
              while (idx < lines.length && lines[idx].indent >= blockStartIndent) {
                parts.push(lines[idx].text);
                idx++;
              }
              obj[k] = parts.join("\n");
            } else {
              obj[k] = parseBlock(blockIndent + 1);
            }
          } else {
            obj[k] = null;
          }
        } else {
          obj[k] = parseYamlScalar(v);
        }
      }
      return obj;
    };

    return parseBlock(0);
  } catch {
    return {};
  }
}

function createMacroStubObject() {
  const makeStub = (propName = "", depth = 0) => {
    const fn = function () {
      return makeStub("", depth + 1);
    };
    return new Proxy(fn, {
      get(target, prop) {
        if (prop === "__esModule") return true;
        if (
          prop === "then" ||
          prop === "parent" ||
          prop === "parentNode" ||
          prop === "parentElement" ||
          prop === "offsetParent" ||
          prop === "nextSibling" ||
          prop === "previousSibling" ||
          prop === "cause"
        ) {
          return undefined;
        }
        if (prop === Symbol.toPrimitive) return () => "";
        if (prop === Symbol.iterator) return function* () {};
        if (prop === "toString") return () => "";
        if (
          typeof prop === "string" &&
          Object.prototype.hasOwnProperty.call(UNINSTALLED_TYPE_GUARDS, prop)
        ) {
          if (FLUENT_COLOR_HELPERS.has(prop)) {
            const helper = UNINSTALLED_TYPE_GUARDS[prop];
            return (...args) =>
              depth > 0 || args.length < 2 ? makeStub(prop, depth + 1) : helper(...args);
          }
          return UNINSTALLED_TYPE_GUARDS[prop];
        }
        if (prop === "files" || prop === "docs" || prop === "toc") return [];
        if (prop === "flatMap" || prop === "map" || prop === "filter") {
          return () =>
            new Proxy([], {
              get(arrTarget, arrProp, _receiver) {
                if (
                  arrProp in arrTarget ||
                  typeof arrProp === "symbol" ||
                  arrProp === "then" ||
                  arrProp === "__esModule"
                ) {
                  const val = Reflect.get(arrTarget, arrProp, arrTarget);
                  return typeof val === "function" ? val.bind(arrTarget) : val;
                }
                return makeStub(typeof arrProp === "string" ? arrProp : "", depth + 1);
              },
            });
        }
        if (prop === "scan") {
          return (input = "") => ({
            base: String(input || ""),
            glob: String(input || ""),
            prefix: "",
            isGlob: false,
          });
        }
        if (prop === "toFumadocsSource") return () => ({ files: [] });
        if (prop === "client") {
          return () => ({
            getPage: () => null,
            useLoader: (data) => data,
            preload: async () => {},
          });
        }
        if (
          prop !== "length" &&
          prop !== "name" &&
          prop !== "prototype" &&
          (prop === "call" ||
            prop === "apply" ||
            prop === "bind" ||
            Object.prototype.hasOwnProperty.call(target, prop) ||
            prop in Object.prototype)
        ) {
          return target[prop];
        }
        return makeStub(typeof prop === "string" ? prop : "", depth + 1);
      },
      apply(_target, _thisArg, args) {
        if (Array.isArray(args) && args.length > 0 && !NON_CALLBACK_STUB_METHODS.has(propName)) {
          const lastArg = args[args.length - 1];
          if (typeof lastArg === "function" && lastArg.length >= 2) {
            queueMicrotask(() => {
              try {
                lastArg(null, makeStub("", depth + 1));
              } catch {
                // Ignore callback errors if the function was not a Node error-first callback.
              }
            });
          }
        }
        return makeStub("", depth + 1);
      },
      construct(target, _args, newTarget) {
        if (
          newTarget &&
          newTarget !== target &&
          newTarget.prototype &&
          typeof newTarget.prototype === "object"
        ) {
          const instance = Object.create(newTarget.prototype);
          return new Proxy(instance, {
            get(t, prop, receiver) {
              if (prop in t) return Reflect.get(t, prop, receiver);
              if (prop === "then" || typeof prop === "symbol") return undefined;
              return makeStub(typeof prop === "string" ? prop : "", depth + 1);
            },
            set(t, prop, value) {
              t[prop] = value;
              return true;
            },
          });
        }
        return makeStub("", depth + 1);
      },
    });
  };
  const root = makeStub("", 0);
  root.default = root;
  root.defineDocs = root;
  root.defineCollections = root;
  root.defineConfig = root;
  root.fumadocsMdx = root;
  return root;
}

const VM_STYLE_PROXY = new Proxy(
  {},
  {
    get(_t, k) {
      if (typeof k === "symbol") return undefined;
      return String(k);
    },
  },
);
const VM_STYLE_MODULE = Object.freeze({ __esModule: true, default: VM_STYLE_PROXY });
const VM_ASSET_MODULE = Object.freeze({ __esModule: true, default: "asset-stub" });
const VM_MDX_MODULE = Object.freeze({
  __esModule: true,
  default: "asset-stub",
  frontmatter: Object.freeze({}),
  toc: Object.freeze([]),
  metadata: Object.freeze({}),
});

/**
 * Create a zero-bundler cached VM workspace module loader for fast Node sweeps.
 *
 * Instead of running `esbuild.build()` per file, each workspace `.ts`/`.tsx`/`.js`/`.jsx`
 * module is single-file transpiled ONCE via `esbuild.transformSync` (~0.3-0.8ms/file) and
 * compiled ONCE into a reusable `vm.Script`. Transitive workspace imports, relative
 * `.js`->`.ts` imports, and `tsconfig.json` path aliases are resolved via a memoized
 * custom `require` inside the VM sandbox, while `node_modules` and `node:*` built-ins
 * load natively via Node's `createRequire(absFile)` at 100% native V8 speed.
 *
 * Only the entry file (and optionally direct local helpers) is AST-instrumented using
 * monotonically allocated disjoint IDs so cached instrumented `vm.Script`s never collide
 * and never require rebasing or recompilation.
 */
export function createWorkspaceModuleLoader({
  repoRoot,
  platform = "node",
  stubs = {},
  stubAssets = true,
  useAstCache = true,
  includeDirectHelpers = true,
  maxDirectHelpers = 6,
} = {}) {
  const resolvedRoot = repoRoot ? path.resolve(repoRoot) : null;
  let cachedRoot = resolvedRoot;
  let workspacePackages = resolvedRoot ? discoverWorkspacePackages(resolvedRoot) : null;

  function ensureRoot(absFile) {
    if (!cachedRoot) {
      cachedRoot = detectRepoRoot(absFile);
      workspacePackages = discoverWorkspacePackages(cachedRoot);
    }
    return cachedRoot;
  }

  // Persistent per-loader caches (survive across all targets in a worker!)
  const rawScriptCache = new Map(); // absFile -> { script, relFile, usesIoBuiltins, usesReact }
  const instScriptCache = new Map(); // absFile -> { script, relFile, branchMeta, awaitMeta, fnMeta, bodyRegexes }
  const sourceTextCache = new Map(); // absFile -> string
  const jsonCache = new Map(); // absFile -> parsed JSON
  const resolveCache = new Map(); // `${dir}\0${spec}` -> absPath | null
  const dirRequireCache = new Map(); // dir -> createRequire(absFile)
  const directHelpersCache = new Map(); // absFile -> string[]
  const transitiveIoCache = new Map(); // absFile -> boolean
  let fallbackReactMock = null;
  let fallbackJsxRuntimeMock = null;
  const fallbackUninstalledCache = new Map();
  let repoHasNodeModules = null;

  function hasRepoNodeModules(root) {
    if (repoHasNodeModules === null) {
      repoHasNodeModules = Boolean(root && fs.existsSync(path.join(root, "node_modules")));
    }
    return repoHasNodeModules;
  }

  function getFallbackUninstalledModule(spec, err, root) {
    if (
      (err?.code !== "MODULE_NOT_FOUND" && err?.code !== "ERR_MODULE_NOT_FOUND") ||
      !spec ||
      spec.startsWith("/") ||
      spec.startsWith("node:") ||
      hasRepoNodeModules(root)
    ) {
      return null;
    }
    let stub = fallbackUninstalledCache.get(spec);
    if (!stub) {
      stub = createMacroStubObject();
      fallbackUninstalledCache.set(spec, stub);
    }
    return stub;
  }

  function getFallbackReactModule(spec) {
    if (spec === "react") {
      if (!fallbackReactMock) {
        fallbackReactMock = createReactHookMock(createReactHookDispatcher());
      }
      return fallbackReactMock;
    }
    if (spec === "react/jsx-runtime" || spec === "react/jsx-dev-runtime") {
      if (!fallbackJsxRuntimeMock) {
        fallbackJsxRuntimeMock = createJsxRuntimeMock();
      }
      return fallbackJsxRuntimeMock;
    }
    return null;
  }

  function tryResolveGlobImport(spec, dir) {
    if (!spec || !spec.includes("*") || !spec.startsWith(".")) return null;
    const slashIdx = spec.lastIndexOf("/");
    const dirPart = slashIdx >= 0 ? spec.slice(0, slashIdx) : ".";
    const filePattern = slashIdx >= 0 ? spec.slice(slashIdx + 1) : spec;
    const absDir = path.resolve(dir, dirPart);
    const patternRe = new RegExp(
      `^${filePattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
    );
    const map = {};
    if (dirExists(absDir)) {
      let entries;
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const ent of entries) {
        if (!ent.isFile() || !patternRe.test(ent.name)) continue;
        const absFile = path.join(absDir, ent.name);
        const key = ent.name.replace(/\.[^.]+$/, "");
        if (ent.name.endsWith(".json")) {
          let parsed = jsonCache.get(absFile);
          if (parsed === undefined) {
            try {
              parsed = JSON.parse(readSourceCached(absFile));
            } catch {
              parsed = {};
            }
            jsonCache.set(absFile, parsed);
          }
          map[key] = parsed;
        } else {
          map[key] = absFile;
        }
      }
    }
    return { default: map, ...map };
  }

  // Shared uninstrumented VM context + evaluated module cache so pure workspace
  // dependencies (types, schemas, utils, barrels) are evaluated ONCE per worker
  // instead of re-evaluated 10,000+ times across 1,500 targets.
  let sharedRawCtx = null;
  const sharedRawModules = new Map(); // absFile -> { exports }
  const sharedFallbackModules = new Set(); // absFile whose init fell back after uninstalled dep stubbing

  // Monotonic ID allocator so every instrumented file in this loader has disjoint IDs
  const loaderIdState = { nextBranchId: 1, nextLoopId: 1, nextAwaitId: 1 };

  const stats = {
    transpileMs: 0,
    instrumentMs: 0,
    rawScriptHits: 0,
    rawScriptMisses: 0,
    instScriptHits: 0,
    instScriptMisses: 0,
    sharedModuleHits: 0,
    sharedModuleEvals: 0,
    resolveHits: 0,
    resolveMisses: 0,
  };

  function getSharedRawCtx(root) {
    if (!sharedRawCtx) {
      sharedRawCtx = createSandboxContext(
        {},
        {},
        {
          isolatePromise: false,
          filename: path.join(root, "__sym_shared_raw__.js"),
          resolveFrom: path.join(root, "package.json"),
        },
      ).ctx;
    }
    return sharedRawCtx;
  }

  function readSourceCached(absFile) {
    let text = sourceTextCache.get(absFile);
    if (text === undefined) {
      text = fs.readFileSync(absFile, "utf8");
      sourceTextCache.set(absFile, text);
    }
    return text;
  }

  function getDirRequire(absFile) {
    const dir = path.dirname(absFile);
    let req = dirRequireCache.get(dir);
    if (req === undefined) {
      try {
        req = createRequire(absFile);
      } catch {
        req = null;
      }
      dirRequireCache.set(dir, req);
    }
    return req;
  }

  function resolveCached(spec, resolveDir, root) {
    const key = `${resolveDir}\0${spec}`;
    let resolved = resolveCache.get(key);
    if (resolved !== undefined) {
      stats.resolveHits++;
      return resolved;
    }
    stats.resolveMisses++;
    resolved = resolveWorkspaceSpecifier(spec, resolveDir, {
      repoRoot: root,
      workspacePackages,
      platform,
    });
    resolveCache.set(key, resolved);
    return resolved;
  }

  function getDirectHelpers(absEntry, root) {
    let helpers = directHelpersCache.get(absEntry);
    if (helpers !== undefined) return helpers;
    const src = readSourceCached(absEntry);
    helpers = collectDirectRelativeHelpers(absEntry, src, {
      repoRoot: root,
      workspacePackages,
      platform,
      maxHelpers: maxDirectHelpers,
    });
    directHelpersCache.set(absEntry, helpers);
    return helpers;
  }

  function readDiskCjsCache(key) {
    try {
      const filePath = path.join(DISK_CJS_CACHE_DIR, `${key}.cjs`);
      if (!fs.existsSync(filePath)) return null;
      return fs.readFileSync(filePath, "utf8");
    } catch {
      return null;
    }
  }

  function writeDiskCjsCache(key, cjsCode) {
    try {
      if (!diskCjsCacheReady) {
        fs.mkdirSync(DISK_CJS_CACHE_DIR, { recursive: true });
        diskCjsCacheReady = true;
      }
      const finalPath = path.join(DISK_CJS_CACHE_DIR, `${key}.cjs`);
      if (fs.existsSync(finalPath)) return;
      const tmpPath = `${finalPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      fs.writeFileSync(tmpPath, cjsCode);
      try {
        fs.renameSync(tmpPath, finalPath);
      } catch {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
    } catch {
      // best-effort disk cache
    }
  }

  function transpileToCjsScript(code, absFile, { lazy = true } = {}) {
    const t0 = performance.now();
    const cacheKey = useAstCache
      ? hashSourceContent(lazy ? absFile : `${absFile}#eager`, code)
      : null;
    let cjsCode = cacheKey ? readDiskCjsCache(cacheKey) : null;
    if (cjsCode === null) {
      const loader = loaderForExt(absFile);
      const flowFile = !(loader === "ts" || loader === "tsx") && isFlowSource(code, absFile);
      const isTs = loader === "ts" || loader === "tsx" || flowFile;
      const isJsx = loader === "tsx" || loader === "jsx";
      let inputCode = flowFile ? stripFlowToTypeScript(code, absFile) : code;
      if (inputCode.startsWith("#!")) {
        inputCode = inputCode.replace(/^#![^\r\n]*/, "");
      }
      if (inputCode.includes("import.meta")) {
        inputCode = replaceImportMetaExpressions(inputCode, absFile);
      }
      const out = swc.transformSync(inputCode, {
        filename: absFile,
        swcrc: false,
        configFile: false,
        sourceMaps: false,
        jsc: {
          target: "es2022",
          parser: isTs
            ? { syntax: "typescript", tsx: isJsx, decorators: true }
            : { syntax: "ecmascript", jsx: isJsx, decorators: true },
          ...(isJsx
            ? {
                transform: {
                  react: { runtime: "automatic" },
                },
              }
            : {}),
        },
        module: {
          type: "commonjs",
          lazy,
          ignoreDynamic: false,
        },
      });
      cjsCode = out.code;
      // Guard SWC's generated `Object.defineProperty(exports, "...", { get: function() { return X; } })`
      // and es2022 `_export(exports, { get X () { return X; } })` getters against circular-dependency
      // TDZ ReferenceErrors during module evaluation.
      cjsCode = cjsCode.replace(
        /get:\s*function\(\)\s*\{\s*return\s+([A-Za-z0-9_$]+);\s*\}/g,
        "get: function() { try { return $1; } catch { return undefined; } }",
      );
      cjsCode = cjsCode.replace(
        /\bget\s+([A-Za-z0-9_$]+)\s*\(\)\s*\{\s*return\s+([A-Za-z0-9_$]+);\s*\}/g,
        "get $1() { try { return $2; } catch { return undefined; } }",
      );
      // Strip top-level (column-0) `await` statements left in CJS-transpiled ESM files (e.g. `const x = await fn();`)
      cjsCode = cjsCode.replace(
        /^((?:const|let|var)\s+[A-Za-z0-9_${},\s]+\s*=\s*)await\s+/gm,
        "$1",
      );
      // Make SWC's top-level `const _foo = require("...");` re-export bindings lazy via a Proxy
      // so giant barrel files (e.g. `api/v1/index.ts`) don't eagerly trigger circular-dependency
      // TDZ errors or load 150 unused submodules when only one export is accessed.
      if (lazy && cjsCode.includes("_export(exports,")) {
        cjsCode = cjsCode.replace(
          /^const (_[A-Za-z0-9_$]+) = require\(("[^"]+")\);$/gm,
          (_m, id, spec) =>
            `let __lz_${id}; const ${id} = new Proxy({}, { get(_, k) { return (__lz_${id} ??= require(${spec}))[k]; }, has(_, k) { return k in (__lz_${id} ??= require(${spec})); }, ownKeys() { return Reflect.ownKeys(__lz_${id} ??= require(${spec})); }, getOwnPropertyDescriptor(_, k) { return Object.getOwnPropertyDescriptor(__lz_${id} ??= require(${spec}), k); } });`,
        );
      }
      if (cacheKey) writeDiskCjsCache(cacheKey, cjsCode);
    }
    stats.transpileMs += performance.now() - t0;
    const vmScriptOpts = {
      filename: absFile,
      ...(vm.constants?.USE_MAIN_CONTEXT_DEFAULT_LOADER
        ? { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }
        : {}),
    };
    const wrapperParams = [
      "exports",
      "require",
      "module",
      "__filename",
      "__dirname",
      "__SYM_IMPORT_META_ENV__",
      "__SYM__",
      "process",
      "console",
      "fetch",
      "setTimeout",
      "setInterval",
      "setImmediate",
      "queueMicrotask",
      "Promise",
    ];
    const compileWrapped = (body) => {
      const params = [...wrapperParams];
      for (let attempt = 0; attempt < 6; attempt++) {
        const wrapped = `(function(${params.join(", ")}) {\n${body}\n})`;
        try {
          return new vm.Script(wrapped, vmScriptOpts);
        } catch (err) {
          const dupMatch =
            err instanceof SyntaxError
              ? err.message.match(/Identifier '([A-Za-z0-9_$]+)' has already been declared/)
              : null;
          if (dupMatch) {
            const idx = params.indexOf(dupMatch[1]);
            if (idx >= 0 && dupMatch[1] !== "exports") {
              params[idx] = `__sym_shadow_${dupMatch[1]}`;
              continue;
            }
          }
          throw err;
        }
      }
      return new vm.Script(`(function(${params.join(", ")}) {\n${body}\n})`, vmScriptOpts);
    };
    try {
      return compileWrapped(cjsCode);
    } catch (err) {
      // Handle ESM files containing top-level `await` (e.g. `if (import.meta.main) await main()`)
      // cleanly in CJS wrapper without stripping `await` inside `async function` bodies.
      if (err instanceof SyntaxError && /\bawait\b/.test(cjsCode)) {
        const lines = cjsCode.split("\n");
        // Strip `await ` only on lines outside async functions (top-level / main guard lines)
        let braceDepth = 0;
        let asyncFnDepth = -1;
        const fixed = lines.map((line) => {
          if (
            asyncFnDepth === -1 &&
            /\basync\s+(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*\()/.test(line)
          ) {
            asyncFnDepth = braceDepth;
          }
          const outLine =
            asyncFnDepth === -1 ? line.replace(/\bawait\s+/g, "/*top-await*/ ") : line;
          for (const ch of line) {
            if (ch === "{") braceDepth++;
            else if (ch === "}") {
              braceDepth = Math.max(0, braceDepth - 1);
              if (asyncFnDepth !== -1 && braceDepth <= asyncFnDepth) asyncFnDepth = -1;
            }
          }
          return outLine;
        });
        return compileWrapped(fixed.join("\n"));
      }
      throw err;
    }
  }

  const IO_BUILTIN_SOURCE_RE =
    /\b(?:node:)?(?:fs|fs\/promises|http|https|net|dns|child_process)\b|\bfetch\b/;
  const REACT_IMPORT_SOURCE_RE = /['"]react(?:\/jsx-runtime)?['"]/;
  const BUILD_DEFINE_SOURCE_RE = /\b__[A-Z][A-Z0-9_]{2,}__\b/;

  function usesIoBuiltinsTransitive(absFile, root, visiting = new Set()) {
    const cached = transitiveIoCache.get(absFile);
    if (cached !== undefined) return cached;
    if (visiting.has(absFile)) return false;
    visiting.add(absFile);
    const rawEntry = getRawScriptEntry(absFile, root);
    if (rawEntry.usesIoBuiltins) {
      transitiveIoCache.set(absFile, true);
      return true;
    }
    const raw = readSourceCached(absFile);
    const dir = path.dirname(absFile);
    const importRe =
      /(?:(?:import|export)\s+[^'"]*?\s+from\s+|import\s*\(|require\s*\()\s*['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(raw)) !== null) {
      const dep = resolveCached(m[1], dir, root);
      if (
        dep &&
        !dep.endsWith(".json") &&
        !dep.endsWith(".yaml") &&
        !dep.endsWith(".yml") &&
        usesIoBuiltinsTransitive(dep, root, visiting)
      ) {
        transitiveIoCache.set(absFile, true);
        return true;
      }
    }
    transitiveIoCache.set(absFile, false);
    return false;
  }

  function getRawScriptEntry(absFile, root) {
    let entry = rawScriptCache.get(absFile);
    if (entry) {
      stats.rawScriptHits++;
      return entry;
    }
    stats.rawScriptMisses++;
    const raw = readSourceCached(absFile);
    const relFile = path.relative(root, absFile).replaceAll("\\", "/");
    const script = transpileToCjsScript(raw, absFile);
    entry = {
      script,
      relFile,
      usesIoBuiltins: IO_BUILTIN_SOURCE_RE.test(raw),
      usesReact: REACT_IMPORT_SOURCE_RE.test(raw),
      hasBuildDefines: BUILD_DEFINE_SOURCE_RE.test(raw),
    };
    rawScriptCache.set(absFile, entry);
    return entry;
  }

  function getInstScriptEntry(absFile, root) {
    let entry = instScriptCache.get(absFile);
    if (entry) {
      stats.instScriptHits++;
      return entry;
    }
    stats.instScriptMisses++;
    const raw = readSourceCached(absFile);
    const relFile = path.relative(root, absFile).replaceAll("\\", "/");
    const t0 = performance.now();
    const { instRes } = instrumentWithCache(raw, relFile, loaderIdState, useAstCache);
    stats.instrumentMs += performance.now() - t0;
    const script = transpileToCjsScript(instRes.code, absFile);
    entry = {
      script,
      instCode: instRes.code,
      relFile,
      branchMeta: instRes.branchMeta,
      awaitMeta: instRes.awaitMeta,
      fnMeta: instRes.fnMeta,
      bodyRegexes: instRes.bodyRegexes,
    };
    instScriptCache.set(absFile, entry);
    return entry;
  }

  function resolveStubOrAsset(spec, activeStubs) {
    if (activeStubs && Object.prototype.hasOwnProperty.call(activeStubs, spec)) {
      const val = activeStubs[spec];
      if (typeof val === "string") {
        // Evaluate string stub lazily? For plain objects/functions return directly.
        return { hit: true, value: val };
      }
      return { hit: true, value: val };
    }
    if (!stubAssets) return { hit: false, value: undefined };

    if (BUILD_MACRO_MODULE_RE.test(spec)) {
      return { hit: true, value: createMacroStubObject() };
    }
    const queryIdx = spec.indexOf("?");
    const cleanPath = queryIdx >= 0 ? spec.slice(0, queryIdx) : spec;
    const query = queryIdx >= 0 ? spec.slice(queryIdx + 1) : "";
    if (STYLE_EXT_RE.test(cleanPath)) {
      return { hit: true, value: VM_STYLE_MODULE };
    }
    if (VITE_ASSET_QUERY_RE.test(query) || ASSET_EXT_RE.test(cleanPath)) {
      if (/\.mdx$/i.test(cleanPath) && !VITE_ASSET_QUERY_RE.test(query)) {
        return { hit: true, value: VM_MDX_MODULE };
      }
      return { hit: true, value: VM_ASSET_MODULE };
    }
    return { hit: false, value: undefined };
  }

  function tryResolveEsmPackageSubpath(spec, fromFile) {
    if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("node:"))
      return null;
    const parts = spec.split("/");
    const pkgName =
      spec.startsWith("@") && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
    const subPath = spec.startsWith("@") ? parts.slice(2).join("/") : parts.slice(1).join("/");
    if (!subPath) return null;
    let cur = path.dirname(fromFile);
    for (let i = 0; i < 10; i++) {
      const pkgJsonPath = path.join(cur, "node_modules", pkgName, "package.json");
      if (fs.existsSync(pkgJsonPath)) {
        try {
          const pkgDir = path.dirname(pkgJsonPath);
          const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
          const expKey = `./${subPath}`;
          const entry = pkg.exports?.[expKey];
          const target =
            typeof entry === "string"
              ? entry
              : (entry?.import ?? entry?.default ?? entry?.source ?? entry?.node);
          const resolvedRel =
            typeof target === "string" ? target : (target?.default ?? target?.import);
          if (typeof resolvedRel === "string") {
            const full = path.resolve(pkgDir, resolvedRel);
            if (fs.existsSync(full)) return full;
          }
          // Fallback: direct file in pkgDir (e.g. dist/<subPath>.js or src/<subPath>.ts)
          for (const cand of [
            path.join(pkgDir, `${subPath}.js`),
            path.join(pkgDir, "dist", `${subPath}.js`),
            path.join(pkgDir, "src", `${subPath}.ts`),
          ]) {
            if (fs.existsSync(cand)) return cand;
          }
        } catch {
          return null;
        }
        return null;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }

  function createLightweightDocumentStub() {
    const makeEl = (tag = "div") => {
      const attrs = new Map();
      const children = [];
      const el = {
        nodeType: 1,
        tagName: String(tag).toUpperCase(),
        nodeName: String(tag).toUpperCase(),
        style: {},
        classList: {
          add() {},
          remove() {},
          toggle() {
            return false;
          },
          contains() {
            return false;
          },
        },
        children,
        childNodes: children,
        parentNode: null,
        dataset: new Proxy(
          {},
          {
            get(target, key) {
              if (typeof key !== "string") return undefined;
              return Object.prototype.hasOwnProperty.call(target, key) ? target[key] : "";
            },
          },
        ),
        setAttribute(k, v) {
          attrs.set(k, String(v));
        },
        getAttribute(k) {
          return attrs.get(k) ?? null;
        },
        removeAttribute(k) {
          attrs.delete(k);
        },
        hasAttribute(k) {
          return attrs.has(k);
        },
        appendChild(c) {
          if (c && typeof c === "object") c.parentNode = el;
          children.push(c);
          return c;
        },
        insertAdjacentElement(_pos, c) {
          return el.appendChild(c);
        },
        insertAdjacentHTML() {},
        insertAdjacentText() {},
        removeChild(c) {
          const i = children.indexOf(c);
          if (i >= 0) children.splice(i, 1);
          return c;
        },
        remove() {},
        contains() {
          return false;
        },
        querySelector() {
          return null;
        },
        querySelectorAll() {
          return [];
        },
        getElementsByTagName() {
          return [];
        },
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return true;
        },
        getBoundingClientRect: () => ({
          top: 0,
          left: 0,
          bottom: 0,
          right: 0,
          width: 0,
          height: 0,
          x: 0,
          y: 0,
        }),
      };
      if (typeof globalThis.HTMLElement === "function") {
        Object.setPrototypeOf(el, globalThis.HTMLElement.prototype);
      }
      return el;
    };
    const head = makeEl("head");
    const body = makeEl("body");
    const documentElement = makeEl("html");
    return {
      nodeType: 9,
      nodeName: "#document",
      readyState: "complete",
      visibilityState: "visible",
      hidden: false,
      cookie: "",
      title: "",
      head,
      body,
      documentElement,
      createElement: makeEl,
      createElementNS: (_ns, tag) => makeEl(tag),
      createTextNode: (text = "") => ({ nodeType: 3, textContent: String(text) }),
      createDocumentFragment: () => makeEl("#document-fragment"),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementsByTagName: () => [],
      getElementsByClassName: () => [],
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return true;
      },
    };
  }

  const SYNTHETIC_WINDOW = Symbol.for("@perf-lab/symbolic-profiler/synthetic-window");

  function ensureHostBrowserGlobals(absFile, { force = false, allowClear = false } = {}) {
    const isWorker = /[/\\]worker[/\\]|worker\.[cm]?[jt]sx?$/i.test(absFile);
    const isBrowserLike =
      force ||
      /\.[jt]sx$/i.test(absFile) ||
      /[/\\](?:web|browser|ui|client|in-page)[/\\]/i.test(absFile);

    // Server-side modules (e.g. Next.js/Prisma server helpers) often guard with
    // `if (typeof window !== "undefined") throw ...`. Clear our own synthetic window
    // at top-level target entry (never during lazy transitive requires) so earlier TSX
    // targets never leak into server modules while forced browser targets keep window alive.
    if (allowClear && !isBrowserLike && globalThis.window?.[SYNTHETIC_WINDOW]) {
      if (globalThis.self === globalThis.window) delete globalThis.self;
      if (globalThis.document === globalThis.window.document) delete globalThis.document;
      if (globalThis.indexedDB === globalThis.window.indexedDB) delete globalThis.indexedDB;
      if (globalThis.customElements === globalThis.window.customElements) {
        delete globalThis.customElements;
      }
      delete globalThis.window;
    }

    if (typeof globalThis.window === "undefined" && isBrowserLike) {
      const doc =
        typeof globalThis.document !== "undefined"
          ? globalThis.document
          : createLightweightDocumentStub();
      const makeStorage = () => {
        const store = new Map();
        return {
          getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
          setItem: (k, v) => {
            store.set(String(k), String(v));
          },
          removeItem: (k) => {
            store.delete(String(k));
          },
          clear: () => {
            store.clear();
          },
          key: (i) => [...store.keys()][i] ?? null,
          get length() {
            return store.size;
          },
        };
      };
      const localStorageStub = makeStorage();
      const sessionStorageStub = makeStorage();
      globalThis.window = {
        [SYNTHETIC_WINDOW]: true,
        location: {
          href: "http://localhost/",
          origin: "http://localhost",
          pathname: "/",
          search: "",
          hash: "",
        },
        navigator: { userAgent: "symbolic-profiler", language: "en-US", languages: ["en-US"] },
        performance: globalThis.performance,
        document: doc,
        env: {},
        localStorage: localStorageStub,
        sessionStorage: sessionStorageStub,
        history: { pushState() {}, replaceState() {}, back() {}, forward() {}, state: null },
        screen: { width: 1280, height: 800, availWidth: 1280, availHeight: 800 },
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return true;
        },
        matchMedia: () => ({
          matches: false,
          media: "",
          addEventListener() {},
          removeEventListener() {},
          addListener() {},
          removeListener() {},
        }),
        requestAnimationFrame: (cb) => {
          const h = setTimeout(() => cb(Date.now()), 0);
          if (h?.unref) h.unref();
          return h;
        },
        cancelAnimationFrame: (h) => clearTimeout(h),
        getComputedStyle: () => ({ getPropertyValue: () => "" }),
        WebSocket:
          typeof globalThis.WebSocket === "function"
            ? globalThis.WebSocket
            : class MockWebSocket {
                static CONNECTING = 0;
                static OPEN = 1;
                static CLOSING = 2;
                static CLOSED = 3;
                readyState = 1;
                addEventListener() {}
                removeEventListener() {}
                send() {}
                close() {}
              },
        innerWidth: 1280,
        innerHeight: 800,
        devicePixelRatio: 1,
      };
    }

    // Define standard bundler compile-time feature flags when absent (React, Solid, Relay, Angular, Vite, Webpack).
    for (const flag of [
      "__DEV__",
      "__OBSERVE__",
      "__TEST__",
      "__EXPERIMENTAL__",
      "__PROFILE__",
      "__UMD__",
      "__VARIANT__",
      "ngDevMode",
      "ngJitMode",
      "ngI18nClosureMode",
      "ngServerMode",
    ]) {
      if (typeof globalThis[flag] === "undefined") {
        globalThis[flag] = false;
      }
    }

    if (typeof globalThis.requestAnimationFrame === "undefined") {
      globalThis.requestAnimationFrame = (cb) => {
        const h = setTimeout(() => cb(Date.now()), 0);
        if (h?.unref) h.unref();
        return h;
      };
    }
    if (typeof globalThis.cancelAnimationFrame === "undefined") {
      globalThis.cancelAnimationFrame = (h) => clearTimeout(h);
    }

    // Whenever `window` exists (including from a previously loaded browser/TSX module in the
    // same process), ensure `document`, `self`, and observer constructors also exist so
    // `typeof window !== "undefined"` guards never crash on missing DOM globals.
    if (typeof globalThis.window !== "undefined") {
      if (typeof globalThis.window.performance === "undefined") {
        globalThis.window.performance = globalThis.performance;
      }
      if (typeof globalThis.window.indexedDB === "undefined") {
        globalThis.window.indexedDB = {
          databases: async () => [],
          open: () => ({ addEventListener() {}, removeEventListener() {} }),
          deleteDatabase: () => ({ addEventListener() {}, removeEventListener() {} }),
        };
      }
      if (typeof globalThis.indexedDB === "undefined") {
        globalThis.indexedDB = globalThis.window.indexedDB;
      }
      if (typeof globalThis.document === "undefined") {
        const doc = globalThis.window.document ?? createLightweightDocumentStub();
        globalThis.document = doc;
        if (!globalThis.window.document) globalThis.window.document = doc;
      }
      if (typeof globalThis.self === "undefined") {
        globalThis.self = globalThis.window;
      }
      if (typeof globalThis.Node === "undefined") {
        globalThis.Node = class Node {
          static ELEMENT_NODE = 1;
          static TEXT_NODE = 3;
          static DOCUMENT_NODE = 9;
          nodeType = 1;
        };
      }
      if (typeof globalThis.Element === "undefined") {
        globalThis.Element = class Element extends globalThis.Node {};
      }
      if (typeof globalThis.HTMLElement === "undefined") {
        globalThis.HTMLElement = class HTMLElement extends globalThis.Element {};
      }
      if (typeof globalThis.SVGElement === "undefined") {
        globalThis.SVGElement = class SVGElement extends globalThis.Element {};
      }
      if (typeof globalThis.CustomEvent === "undefined") {
        globalThis.CustomEvent = class CustomEvent {
          constructor(type, init = {}) {
            this.type = type;
            this.detail = init?.detail ?? null;
          }
        };
      }
      const BaseDomEvent =
        typeof globalThis.Event === "function"
          ? globalThis.Event
          : class Event {
              constructor(type, init = {}) {
                this.type = type;
                if (init && typeof init === "object") Object.assign(this, init);
              }
              preventDefault() {}
              stopPropagation() {}
            };
      if (typeof globalThis.Event === "undefined") {
        globalThis.Event = BaseDomEvent;
      }
      if (typeof globalThis.UIEvent === "undefined") {
        globalThis.UIEvent = class UIEvent extends BaseDomEvent {
          constructor(type, init = {}) {
            super(type, init);
            this.detail = init?.detail ?? 0;
            this.view = init?.view ?? null;
          }
        };
      }
      if (typeof globalThis.window.UIEvent === "undefined") {
        globalThis.window.UIEvent = globalThis.UIEvent;
      }
      for (const evtName of [
        "MouseEvent",
        "KeyboardEvent",
        "PointerEvent",
        "FocusEvent",
        "WheelEvent",
        "DragEvent",
        "InputEvent",
        "ClipboardEvent",
        "CompositionEvent",
        "TouchEvent",
      ]) {
        if (typeof globalThis[evtName] === "undefined") {
          globalThis[evtName] = class extends globalThis.UIEvent {
            constructor(type, init = {}) {
              super(type, init);
              if (init && typeof init === "object") {
                for (const [k, v] of Object.entries(init)) {
                  if (!(k in this)) this[k] = v;
                }
              }
            }
          };
          Object.defineProperty(globalThis[evtName], "name", { value: evtName });
        }
        if (typeof globalThis.window[evtName] === "undefined") {
          globalThis.window[evtName] = globalThis[evtName];
        }
      }
      for (const evtName of [
        "TransitionEvent",
        "AnimationEvent",
        "HashChangeEvent",
        "PopStateEvent",
        "StorageEvent",
      ]) {
        if (typeof globalThis[evtName] === "undefined") {
          globalThis[evtName] = class extends BaseDomEvent {};
          Object.defineProperty(globalThis[evtName], "name", { value: evtName });
        }
        if (typeof globalThis.window[evtName] === "undefined") {
          globalThis.window[evtName] = globalThis[evtName];
        }
      }
      if (typeof globalThis.customElements === "undefined") {
        const registry = new Map();
        globalThis.customElements = {
          define(name, ctor) {
            registry.set(String(name), ctor);
          },
          get(name) {
            return registry.get(String(name));
          },
          whenDefined(name) {
            return Promise.resolve(registry.get(String(name)));
          },
          upgrade() {},
        };
      }
      if (typeof globalThis.window.customElements === "undefined") {
        globalThis.window.customElements = globalThis.customElements;
      }
      if (typeof globalThis.DOMParser === "undefined") {
        globalThis.DOMParser = class DOMParser {
          parseFromString() {
            return globalThis.document ?? createLightweightDocumentStub();
          }
        };
      }
      if (typeof globalThis.CSSStyleSheet === "undefined") {
        globalThis.CSSStyleSheet = class CSSStyleSheet {
          cssRules = [];
          replaceSync() {}
          replace() {
            return Promise.resolve(this);
          }
          insertRule() {
            return 0;
          }
          deleteRule() {}
        };
      }
      if (typeof globalThis.DocumentFragment === "undefined") {
        globalThis.DocumentFragment = class DocumentFragment extends globalThis.Node {
          nodeType = 11;
        };
      }
      if (typeof globalThis.ShadowRoot === "undefined") {
        globalThis.ShadowRoot = class ShadowRoot extends globalThis.DocumentFragment {};
      }
      if (typeof globalThis.DOMRect === "undefined") {
        globalThis.DOMRect = class DOMRect {
          constructor(x = 0, y = 0, width = 0, height = 0) {
            this.x = x;
            this.y = y;
            this.width = width;
            this.height = height;
            this.top = y;
            this.left = x;
            this.right = x + width;
            this.bottom = y + height;
          }
        };
      }
      if (typeof globalThis.Range === "undefined") {
        globalThis.Range = class Range {
          setStart() {}
          setEnd() {}
          selectNodeContents() {}
          collapse() {}
          getClientRects() {
            return [];
          }
          getBoundingClientRect() {
            return new globalThis.DOMRect();
          }
        };
      }
      for (const elName of [
        "HTMLCanvasElement",
        "HTMLInputElement",
        "HTMLTextAreaElement",
        "HTMLAnchorElement",
        "HTMLImageElement",
        "HTMLButtonElement",
        "HTMLDivElement",
        "HTMLSpanElement",
        "HTMLIFrameElement",
      ]) {
        if (typeof globalThis[elName] === "undefined") {
          globalThis[elName] = class extends globalThis.HTMLElement {};
          Object.defineProperty(globalThis[elName], "name", { value: elName });
        }
      }
      if (typeof globalThis.MutationObserver === "undefined") {
        globalThis.MutationObserver = class MutationObserver {
          observe() {}
          disconnect() {}
          takeRecords() {
            return [];
          }
        };
      }
      if (typeof globalThis.ResizeObserver === "undefined") {
        globalThis.ResizeObserver = class ResizeObserver {
          observe() {}
          unobserve() {}
          disconnect() {}
        };
      }
      if (typeof globalThis.IntersectionObserver === "undefined") {
        globalThis.IntersectionObserver = class IntersectionObserver {
          observe() {}
          unobserve() {}
          disconnect() {}
          takeRecords() {
            return [];
          }
        };
      }
      if (typeof globalThis.customElements === "undefined") {
        const registry = new Map();
        const customElementsStub = {
          define(name, ctor) {
            registry.set(String(name), ctor);
          },
          get(name) {
            return registry.get(String(name));
          },
          getName(ctor) {
            for (const [k, v] of registry.entries()) {
              if (v === ctor) return k;
            }
            return null;
          },
          whenDefined(name) {
            return Promise.resolve(registry.get(String(name)));
          },
          upgrade() {},
        };
        globalThis.customElements = customElementsStub;
        if (!globalThis.window.customElements) {
          globalThis.window.customElements = customElementsStub;
        }
      }
    } else if (typeof globalThis.self === "undefined" && isWorker) {
      globalThis.self = {
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {
          return true;
        },
        postMessage() {},
        close() {},
        location: { href: "http://localhost/", origin: "http://localhost", pathname: "/" },
      };
    }
  }

  function loadSharedRawModule(absFile, root, activeStubs, isDependency = false) {
    const cached = sharedRawModules.get(absFile);
    if (cached) {
      stats.sharedModuleHits++;
      return cached.exports;
    }

    if (absFile.endsWith(".json")) {
      let parsed = jsonCache.get(absFile);
      if (parsed === undefined) {
        parsed = JSON.parse(readSourceCached(absFile));
        jsonCache.set(absFile, parsed);
      }
      sharedRawModules.set(absFile, { exports: parsed });
      return parsed;
    }

    if (absFile.endsWith(".yaml") || absFile.endsWith(".yml")) {
      let parsed = jsonCache.get(absFile);
      if (parsed === undefined) {
        parsed = parseSimpleYaml(readSourceCached(absFile));
        jsonCache.set(absFile, parsed);
      }
      sharedRawModules.set(absFile, { exports: parsed });
      return parsed;
    }

    stats.sharedModuleEvals++;
    const mod = { exports: {} };
    sharedRawModules.set(absFile, mod);

    const entry = getRawScriptEntry(absFile, root);
    const dir = path.dirname(absFile);
    const attachRequireHelpers = (reqFn) => {
      reqFn.resolve = (spec, options) => {
        const resolved = resolveCached(spec, dir, root);
        if (resolved) return resolved;
        const targetReq = getDirRequire(absFile);
        if (targetReq && typeof targetReq.resolve === "function") {
          try {
            return targetReq.resolve(spec, options);
          } catch {
            // Fall through to hostRequire.resolve
          }
        }
        try {
          return hostRequire.resolve(spec, options);
        } catch {
          return spec;
        }
      };
      reqFn.cache = Object.create(null);
      reqFn.extensions = { ".js": () => {}, ".json": () => {}, ".node": () => {} };
      return reqFn;
    };

    let usedUninstalledFallback = false;
    const sharedRequire = attachRequireHelpers((spec) => {
      const stubRes = resolveStubOrAsset(spec, activeStubs);
      if (stubRes.hit) return stubRes.value;

      if (spec === "process" || spec === "node:process") {
        return getSharedRawCtx(root).process;
      }

      if (spec.startsWith("node:") || NODE_BUILTINS.has(spec)) {
        return hostRequire(spec);
      }

      const resolved = resolveCached(spec, dir, root);
      if (resolved) {
        const res = loadSharedRawModule(resolved, root, activeStubs, true);
        if (sharedFallbackModules.has(resolved)) usedUninstalledFallback = true;
        return res;
      }

      // Ambient/build-generated relative modules that only ship a `.d.ts` in source tree.
      if (spec.startsWith(".")) {
        const base = path.resolve(dir, spec);
        if (fs.existsSync(`${base}.d.ts`) || fs.existsSync(path.join(base, "index.d.ts"))) {
          return {};
        }
      }

      const globMod = tryResolveGlobImport(spec, dir);
      if (globMod) return globMod;

      const targetReq = getDirRequire(absFile);
      if (targetReq) {
        try {
          return targetReq(spec);
        } catch (err) {
          if (err?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") {
            const esmSub = tryResolveEsmPackageSubpath(spec, absFile);
            if (esmSub) {
              const res = loadSharedRawModule(esmSub, root, activeStubs, true);
              if (sharedFallbackModules.has(esmSub)) usedUninstalledFallback = true;
              return res;
            }
          }
          try {
            return hostRequire(spec);
          } catch {
            const reactFallback = getFallbackReactModule(spec);
            if (reactFallback) return reactFallback;
            const uninstalledFallback = getFallbackUninstalledModule(spec, err, root);
            if (uninstalledFallback) {
              usedUninstalledFallback = true;
              return uninstalledFallback;
            }
            throw err;
          }
        }
      }
      try {
        return hostRequire(spec);
      } catch (err) {
        const reactFallback = getFallbackReactModule(spec);
        if (reactFallback) return reactFallback;
        const uninstalledFallback = getFallbackUninstalledModule(spec, err, root);
        if (uninstalledFallback) {
          usedUninstalledFallback = true;
          return uninstalledFallback;
        }
        throw err;
      }
    });

    try {
      ensureReflectMetadataPolyfill();
      ensureHostBrowserGlobals(absFile);
      // Run shared uninstrumented workspace modules in the host realm so Object.prototype,
      // Array.prototype, Map, Set, and instanceof match node_modules 1:1 (avoiding cross-realm
      // isPlainObject / Schema failures) while keeping require/exports/module isolated.
      const invokeShared = (scriptToRun = entry.script) => {
        const fn = scriptToRun.runInThisContext();
        return fn.call(
          mod.exports,
          mod.exports,
          sharedRequire,
          mod,
          absFile,
          dir,
          {
            DEV: false,
            PROD: true,
            MODE: "production",
            SSR: true,
          },
          undefined,
          SAFE_HOST_PROCESS,
          globalThis.console,
          globalThis.fetch,
          SAFE_UNREF_SET_TIMEOUT,
          SAFE_UNREF_SET_INTERVAL,
          globalThis.setImmediate,
          globalThis.queueMicrotask,
          globalThis.Promise,
        );
      };
      try {
        invokeShared();
      } catch (modErr) {
        if (isMissingBrowserGlobalError(modErr)) {
          ensureHostBrowserGlobals(absFile, { force: true });
          mod.exports = {};
          invokeShared();
        } else {
          let recovered = false;
          if (!entry.isEager) {
            try {
              const eagerScript = transpileToCjsScript(readSourceCached(absFile), absFile, {
                lazy: false,
              });
              mod.exports = {};
              try {
                invokeShared(eagerScript);
              } catch (eagerErr) {
                if (isMissingBrowserGlobalError(eagerErr)) {
                  ensureHostBrowserGlobals(absFile, { force: true });
                  mod.exports = {};
                  invokeShared(eagerScript);
                } else {
                  throw eagerErr;
                }
              }
              entry.script = eagerScript;
              entry.isEager = true;
              recovered = true;
            } catch {
              // Eager evaluation also failed; fall through to uninstalled fallback or rethrow.
            }
          }
          if (!recovered) {
            if (isDependency && usedUninstalledFallback) {
              const fallback = createMacroStubObject();
              sharedFallbackModules.add(absFile);
              mod.exports = fallback;
              return fallback;
            }
            throw modErr;
          }
        }
      }
      return mod.exports;
    } catch (err) {
      sharedRawModules.delete(absFile);
      throw err;
    }
  }

  function executeInSandbox(
    absEntryFile,
    {
      instrumented = false,
      mocks = {},
      extraGlobals = {},
      maxLoops = 200_000,
      ioBoundary = null,
      includeDirectHelpers: optIncludeHelpers = includeDirectHelpers,
      stubs: optStubs = null,
    } = {},
  ) {
    const absEntry = path.resolve(absEntryFile);
    const root = ensureRoot(absEntry);
    const activeStubs = optStubs ? { ...stubs, ...optStubs } : stubs;
    const hasCustomMocks = mocks && Object.keys(mocks).length > 0;
    const hasCustomExtraGlobals = extraGlobals && Object.keys(extraGlobals).length > 0;
    const hasCustomStubs = Boolean(optStubs && Object.keys(optStubs).length > 0);
    const canSharePureDeps = !hasCustomMocks && !hasCustomExtraGlobals && !hasCustomStubs;

    // Ultra-fast path: uninstrumented pure load with no custom mocks/globals/ioBoundary
    // can run directly out of the persistent sharedRawModules cache (~0.01ms on cache hit!).
    if (!instrumented && canSharePureDeps && !ioBoundary) {
      const exportsVal = loadSharedRawModule(absEntry, root, activeStubs);
      const relEntry = path.relative(root, absEntry).replaceAll("\\", "/");
      return {
        exports: exportsVal,
        loadedFiles: [relEntry],
        repoRoot: root,
      };
    }

    const mergedMocks = ioBoundary ? { ...ioBoundary.mocks, ...mocks } : mocks;

    const instrumentSet = new Set();
    if (instrumented) {
      instrumentSet.add(absEntry);
      if (optIncludeHelpers) {
        for (const h of getDirectHelpers(absEntry, root)) {
          instrumentSet.add(h);
        }
      }
    }

    let tracer = null;
    if (instrumented) {
      tracer = createSymTracer({ maxLoops, ioBoundary });
    }

    const entryRawSource = readSourceCached(absEntry);
    const defineGlobals = {};
    const defineRe = /\b(__[A-Z][A-Z0-9_]{2,}__)\b/g;
    let dm;
    while ((dm = defineRe.exec(entryRawSource)) !== null) {
      const name = dm[1];
      if (name === "__SYM__" || name in defineGlobals || name in globalThis) continue;
      if (/(?:TIMEOUT|PORT|INTERVAL|LIMIT|COUNT|SIZE|MS)__$/.test(name)) {
        defineGlobals[name] = 0;
      } else if (/(?:DEV|DEBUG|PROD|SSR|TEST|ENABLE)__$/.test(name)) {
        defineGlobals[name] = false;
      } else {
        defineGlobals[name] = "";
      }
    }

    const mergedGlobals = ioBoundary
      ? {
          ...defineGlobals,
          ...ioBoundary.globals,
          ...extraGlobals,
          ...(tracer ? { __SYM__: tracer.__SYM__ } : {}),
        }
      : {
          ...defineGlobals,
          ...extraGlobals,
          ...(tracer ? { __SYM__: tracer.__SYM__ } : {}),
        };

    const { ctx } = createSandboxContext(mergedMocks, mergedGlobals, {
      isolatePromise: instrumented,
      filename: absEntry,
      resolveFrom: absEntry,
    });

    if (instrumented) {
      runPromiseCombinatorPatch(ctx);
    }

    // Per-sandbox module cache (handles circular deps & single-eval per sandbox)
    const sandboxModules = new Map();
    const loadedFiles = [];
    const instrumentedFiles = [];
    const mergedBranchMeta = new Map();
    const mergedAwaitMeta = new Map();
    const mergedFnMeta = new Map();
    const mergedBodyRegexes = [];
    const seenBodyRegex = new Set();

    function loadFileInSandbox(absFile) {
      const existing = sandboxModules.get(absFile);
      if (existing) return existing.exports;

      if (absFile.endsWith(".json")) {
        let parsed = jsonCache.get(absFile);
        if (parsed === undefined) {
          parsed = JSON.parse(readSourceCached(absFile));
          jsonCache.set(absFile, parsed);
        }
        sandboxModules.set(absFile, { exports: parsed });
        loadedFiles.push(path.relative(root, absFile).replaceAll("\\", "/"));
        return parsed;
      }

      if (absFile.endsWith(".yaml") || absFile.endsWith(".yml")) {
        let parsed = jsonCache.get(absFile);
        if (parsed === undefined) {
          parsed = parseSimpleYaml(readSourceCached(absFile));
          jsonCache.set(absFile, parsed);
        }
        sandboxModules.set(absFile, { exports: parsed });
        loadedFiles.push(path.relative(root, absFile).replaceAll("\\", "/"));
        return parsed;
      }

      const useInst = instrumentSet.has(absFile);

      // Reuse already-evaluated shared raw workspace modules for uninstrumented pure deps!
      // This avoids re-running 50+ transitive barrel/schema modules on every target load.
      if (!useInst && canSharePureDeps) {
        const rawEntry = getRawScriptEntry(absFile, root);
        if (
          !rawEntry.hasBuildDefines &&
          (!ioBoundary || !usesIoBuiltinsTransitive(absFile, root))
        ) {
          const sharedExports = loadSharedRawModule(
            absFile,
            root,
            activeStubs,
            absFile !== absEntryFile,
          );
          sandboxModules.set(absFile, { exports: sharedExports });
          loadedFiles.push(rawEntry.relFile);
          return sharedExports;
        }
      }

      const mod = { exports: {} };
      sandboxModules.set(absFile, mod);

      const entry = useInst ? getInstScriptEntry(absFile, root) : getRawScriptEntry(absFile, root);
      loadedFiles.push(entry.relFile);

      if (useInst) {
        instrumentedFiles.push(entry.relFile);
        for (const [k, v] of entry.branchMeta.entries()) mergedBranchMeta.set(k, v);
        for (const [k, v] of entry.awaitMeta.entries()) mergedAwaitMeta.set(k, v);
        for (const [k, v] of entry.fnMeta.entries()) {
          if (!mergedFnMeta.has(k)) mergedFnMeta.set(k, v);
        }
        for (const r of entry.bodyRegexes) {
          const key = `${r.fnName ?? ""}::${r.regex}`;
          if (!seenBodyRegex.has(key)) {
            seenBodyRegex.add(key);
            mergedBodyRegexes.push(r);
          }
        }
      }

      const dir = path.dirname(absFile);
      let usedUninstalledFallback = false;
      const childRequire = (spec) => {
        if (mergedMocks && Object.prototype.hasOwnProperty.call(mergedMocks, spec)) {
          return mergedMocks[spec];
        }
        const stubRes = resolveStubOrAsset(spec, activeStubs);
        if (stubRes.hit) return stubRes.value;

        if (spec === "process" || spec === "node:process") {
          return ctx.process;
        }

        if (spec.startsWith("node:") || NODE_BUILTINS.has(spec)) {
          return hostRequire(spec);
        }

        const resolved = resolveCached(spec, dir, root);
        if (resolved) {
          return loadFileInSandbox(resolved);
        }

        // Ambient/build-generated relative modules that only ship a `.d.ts` in source tree.
        if (spec.startsWith(".")) {
          const base = path.resolve(dir, spec);
          if (fs.existsSync(`${base}.d.ts`) || fs.existsSync(path.join(base, "index.d.ts"))) {
            return {};
          }
        }

        const globMod = tryResolveGlobImport(spec, dir);
        if (globMod) return globMod;

        const targetReq = getDirRequire(absFile);
        if (targetReq) {
          try {
            return targetReq(spec);
          } catch (err) {
            if (err?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") {
              const esmSub = tryResolveEsmPackageSubpath(spec, absFile);
              if (esmSub) return loadSharedRawModule(esmSub, root, activeStubs);
            }
            // Fall through to hostRequire for built-ins / profiler-installed deps
            try {
              return hostRequire(spec);
            } catch {
              const reactFallback = getFallbackReactModule(spec);
              if (reactFallback) return reactFallback;
              const uninstalledFallback = getFallbackUninstalledModule(spec, err, root);
              if (uninstalledFallback) {
                usedUninstalledFallback = true;
                return uninstalledFallback;
              }
              throw err;
            }
          }
        }
        try {
          return hostRequire(spec);
        } catch (err) {
          const reactFallback = getFallbackReactModule(spec);
          if (reactFallback) return reactFallback;
          const uninstalledFallback = getFallbackUninstalledModule(spec, err, root);
          if (uninstalledFallback) {
            usedUninstalledFallback = true;
            return uninstalledFallback;
          }
          throw err;
        }
      };
      childRequire.resolve = (spec, options) => {
        const resolved = resolveCached(spec, dir, root);
        if (resolved) return resolved;
        const targetReq = getDirRequire(absFile);
        if (targetReq && typeof targetReq.resolve === "function") {
          try {
            return targetReq.resolve(spec, options);
          } catch {
            // Fall through to hostRequire.resolve
          }
        }
        try {
          return hostRequire.resolve(spec, options);
        } catch {
          return spec;
        }
      };
      childRequire.cache = Object.create(null);
      childRequire.extensions = { ".js": () => {}, ".json": () => {}, ".node": () => {} };

      const useHostRealm =
        Object.keys(extraGlobals).length === 0 && Object.keys(defineGlobals).length === 0;
      if (useHostRealm) {
        ensureReflectMetadataPolyfill();
        ensureHostBrowserGlobals(absFile, { allowClear: absFile === absEntryFile });
        const sandboxPromise =
          instrumented && tracer.__SYM__
            ? new Proxy(Promise, {
                get(target, prop, receiver) {
                  if (prop === "all" && typeof tracer.__SYM__.pAll === "function") {
                    return (iterable) => tracer.__SYM__.pAll(iterable, (x) => target.all(x));
                  }
                  if (prop === "allSettled" && typeof tracer.__SYM__.pAllSettled === "function") {
                    return (iterable) =>
                      tracer.__SYM__.pAllSettled(iterable, (x) => target.allSettled(x));
                  }
                  if (prop === "race" && typeof tracer.__SYM__.pRace === "function") {
                    return (iterable) => tracer.__SYM__.pRace(iterable, (x) => target.race(x));
                  }
                  if (prop === "any" && typeof tracer.__SYM__.pAny === "function") {
                    return (iterable) => tracer.__SYM__.pAny(iterable, (x) => target.any(x));
                  }
                  const val = Reflect.get(target, prop, receiver);
                  return typeof val === "function" ? val.bind(target) : val;
                },
              })
            : Promise;
        const invokeModule = (scriptToRun = entry.script) => {
          const fn = scriptToRun.runInThisContext();
          return fn.call(
            mod.exports,
            mod.exports,
            childRequire,
            mod,
            absFile,
            dir,
            {
              DEV: false,
              PROD: true,
              MODE: "production",
              SSR: true,
            },
            instrumented ? tracer.__SYM__ : undefined,
            SAFE_HOST_PROCESS,
            ctx.console,
            ctx.fetch ?? globalThis.fetch,
            SAFE_UNREF_SET_TIMEOUT,
            SAFE_UNREF_SET_INTERVAL,
            ctx.setImmediate,
            ctx.queueMicrotask,
            sandboxPromise,
          );
        };
        try {
          invokeModule();
        } catch (modErr) {
          if (isMissingBrowserGlobalError(modErr)) {
            ensureHostBrowserGlobals(absFile, { force: true });
            mod.exports = {};
            invokeModule();
          } else {
            let recovered = false;
            if (!entry.isEager) {
              try {
                const sourceForEager = useInst ? entry.instCode : readSourceCached(absFile);
                const eagerScript = transpileToCjsScript(sourceForEager, absFile, {
                  lazy: false,
                });
                mod.exports = {};
                try {
                  invokeModule(eagerScript);
                } catch (eagerErr) {
                  if (isMissingBrowserGlobalError(eagerErr)) {
                    ensureHostBrowserGlobals(absFile, { force: true });
                    mod.exports = {};
                    invokeModule(eagerScript);
                  } else {
                    throw eagerErr;
                  }
                }
                entry.script = eagerScript;
                entry.isEager = true;
                recovered = true;
              } catch {
                // Eager evaluation also failed; fall through to uninstalled fallback or rethrow.
              }
            }
            if (!recovered) {
              if (absFile !== absEntryFile && usedUninstalledFallback) {
                mod.exports = createMacroStubObject();
              } else {
                throw modErr;
              }
            }
          }
        }
      } else {
        const invokeContextModule = (scriptToRun = entry.script) => {
          const fn = scriptToRun.runInContext(ctx);
          return fn.call(
            mod.exports,
            mod.exports,
            childRequire,
            mod,
            absFile,
            dir,
            {
              DEV: false,
              PROD: true,
              MODE: "production",
              SSR: true,
            },
            instrumented ? tracer.__SYM__ : undefined,
            ctx.process,
            ctx.console,
            ctx.fetch ?? globalThis.fetch,
            ctx.setTimeout,
            ctx.setInterval,
            ctx.setImmediate,
            ctx.queueMicrotask,
            ctx.Promise ?? Promise,
          );
        };
        try {
          invokeContextModule();
        } catch (modErr) {
          let recovered = false;
          if (!entry.isEager) {
            try {
              const sourceForEager = useInst ? entry.instCode : readSourceCached(absFile);
              const eagerScript = transpileToCjsScript(sourceForEager, absFile, {
                lazy: false,
              });
              mod.exports = {};
              invokeContextModule(eagerScript);
              entry.script = eagerScript;
              entry.isEager = true;
              recovered = true;
            } catch {
              // Eager evaluation also failed; fall through to uninstalled fallback or rethrow.
            }
          }
          if (!recovered) {
            if (absFile !== absEntryFile && usedUninstalledFallback) {
              mod.exports = createMacroStubObject();
            } else {
              throw modErr;
            }
          }
        }
      }
      return mod.exports;
    }

    const exportsVal = loadFileInSandbox(absEntry);

    if (instrumented) {
      return {
        exports: exportsVal,
        trace: tracer.trace,
        resetTrace: tracer.resetTrace,
        branchMeta: mergedBranchMeta,
        awaitMeta: mergedAwaitMeta,
        fnMeta: mergedFnMeta,
        bodyRegexes: mergedBodyRegexes,
        clockBridge: tracer.clockBridge,
        ioBoundary,
        loadedFiles,
        instrumentedFiles,
        repoRoot: root,
      };
    }

    return {
      exports: exportsVal,
      loadedFiles,
      repoRoot: root,
    };
  }

  return {
    get repoRoot() {
      return cachedRoot;
    },
    loadInstrumented(absEntryFile, options = {}) {
      return executeInSandbox(absEntryFile, { ...options, instrumented: true });
    },
    loadUninstrumented(absEntryFile, options = {}) {
      return executeInSandbox(absEntryFile, { ...options, instrumented: false }).exports;
    },
    loadBoth(
      absEntryFile,
      {
        instMocks = {},
        rawMocks = {},
        extraGlobals = {},
        maxLoops = 200_000,
        instIoBoundary = null,
        rawIoBoundary = null,
        includeDirectHelpers: optIncludeHelpers = includeDirectHelpers,
        stubs: optStubs = null,
      } = {},
    ) {
      const runLoadBoth = (globalsOverride) => {
        const inst = executeInSandbox(absEntryFile, {
          instrumented: true,
          mocks: instMocks,
          extraGlobals: globalsOverride,
          maxLoops,
          ioBoundary: instIoBoundary,
          includeDirectHelpers: optIncludeHelpers,
          stubs: optStubs,
        });
        const rawRes = executeInSandbox(absEntryFile, {
          instrumented: false,
          mocks: rawMocks,
          extraGlobals: globalsOverride,
          ioBoundary: rawIoBoundary,
          stubs: optStubs,
        });
        return {
          inst,
          raw: rawRes.exports,
          loadedFiles: rawRes.loadedFiles,
          instrumentedFiles: inst.instrumentedFiles,
          repoRoot: inst.repoRoot,
        };
      };
      try {
        return runLoadBoth(extraGlobals);
      } catch (err) {
        const msg = err?.message ? String(err.message) : String(err);
        const isTypeErr = err instanceof TypeError || err?.name === "TypeError";
        const canRetryDevObserve =
          isTypeErr &&
          /Cannot (?:read|set) properties of undefined/i.test(msg) &&
          !(extraGlobals && ("__DEV__" in extraGlobals || "__OBSERVE__" in extraGlobals));
        if (!canRetryDevObserve) throw err;
        // Dev-only or observe-only modules (e.g. attribution/diagnostics entrypoints) expect
        // __DEV__/__OBSERVE__ exports from peer modules to be populated during module init.
        // Retrying with explicit extraGlobals isolates execution in a fresh VM sandbox without
        // mutating globalThis or sharedRawModules.
        return runLoadBoth({
          ...extraGlobals,
          __DEV__: true,
          __OBSERVE__: true,
        });
      }
    },
    ensureBrowserGlobals(absFile = "browser.tsx") {
      ensureHostBrowserGlobals(absFile, { force: true });
    },
    getStats() {
      return {
        ...stats,
        transpileMs: +stats.transpileMs.toFixed(2),
        instrumentMs: +stats.instrumentMs.toFixed(2),
        rawScriptCacheSize: rawScriptCache.size,
        instScriptCacheSize: instScriptCache.size,
        resolveCacheSize: resolveCache.size,
      };
    },
    clear() {
      rawScriptCache.clear();
      instScriptCache.clear();
      sourceTextCache.clear();
      jsonCache.clear();
      resolveCache.clear();
      dirRequireCache.clear();
      directHelpersCache.clear();
      stats.transpileMs = 0;
      stats.instrumentMs = 0;
      stats.rawScriptHits = 0;
      stats.rawScriptMisses = 0;
      stats.instScriptHits = 0;
      stats.instScriptMisses = 0;
      stats.sharedModuleHits = 0;
      stats.sharedModuleEvals = 0;
      stats.resolveHits = 0;
      stats.resolveMisses = 0;
      sharedRawModules.clear();
      sharedRawCtx = null;
    },
  };
}

const sharedWorkspaceLoaders = new Map();

/**
 * Get (or lazily create) a process-wide cached `WorkspaceModuleLoader` for `repoRoot`.
 */
export function getSharedWorkspaceLoader(repoRoot, options = {}) {
  const absRoot = path.resolve(repoRoot);
  const key = `${absRoot}\0${options.platform ?? "node"}\0${options.stubAssets !== false}`;
  let loader = sharedWorkspaceLoaders.get(key);
  if (!loader) {
    loader = createWorkspaceModuleLoader({ ...options, repoRoot: absRoot });
    sharedWorkspaceLoaders.set(key, loader);
  }
  return loader;
}

export function clearWorkspaceModuleLoaders() {
  for (const loader of sharedWorkspaceLoaders.values()) {
    loader.clear();
  }
  sharedWorkspaceLoaders.clear();
}
