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

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (!/\.(ts|tsx|mts|cts|js|jsx|mjs)$/.test(entry.name)) continue;
      if (/\.(test|spec|d|stories)\./.test(entry.name)) continue;
      if (/smoke|fixture|fake-|mock/i.test(entry.name)) continue;
      out.push(full);
    }
  }
  return out;
}

function getLine(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function findTanstackQueryCore(rootDir) {
  let cur = rootDir;
  for (let i = 0; i < 6; i++) {
    const pkgPath = path.join(cur, "node_modules", "@tanstack", "query-core", "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        return JSON.parse(fs.readFileSync(pkgPath, "utf8")).version ?? "installed";
      } catch {
        return "installed";
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function extractObjProps(objLit, sf) {
  const props = {};
  for (const p of objLit.properties) {
    if (ts.isPropertyAssignment(p)) {
      props[p.name.getText(sf)] = p.initializer.getText(sf);
    } else if (ts.isSpreadAssignment(p)) {
      props["__spreads"] = [...(props["__spreads"] ?? []), p.expression.getText(sf)];
    }
  }
  return props;
}

/**
 * Auto-gated TanStack Query static permutation auditor.
 * Automatically skips repos without @tanstack/query-core (unless options.force === true).
 * Resolves QueryClient defaultOptions + policy constant spreads + call-site options to flag:
 *  - refetchOnWindowFocus: true overriding a guarded/disabled QueryClient default
 *  - refetchOnMount: "always" (ignores staleTime completely)
 *  - explicit staleTime: 0 overriding a non-zero policy or QueryClient default
 *  - useQueries with inline unmemoized `combine` arrow functions
 */
export function analyzeTanstackQueries(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);
  const queryCoreVersion = findTanstackQueryCore(rootDir);

  if (!queryCoreVersion && !options.force) {
    return {
      stats: {
        skipped: true,
        reason: "@tanstack/query-core not installed",
        filesScanned: 0,
        queriesIndexed: 0,
        totalFindings: 0,
      },
      findings: [],
    };
  }

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const policies = new Map(); // CONST_NAME -> { staleTime, refetchOnMount, refetchOnWindowFocus }
  let clientDefaultHasGuardedFocus = false;
  let clientDefaultStaleTime = 0;
  const parsed = [];

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (
      !/(useQuery|useQueries|useInfiniteQuery|queryOptions|QueryClient|QUERY_POLICY|refetchOnMount|refetchOnWindowFocus)/.test(
        text,
      )
    )
      continue;
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") || file.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    parsed.push({ relFile: path.relative(rootDir, file), sf, text });

    // Pass 1: index QueryClient defaults & policy constants
    function indexPolicies(node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        let init = node.initializer;
        if (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) init = init.expression;
        if (ts.isObjectLiteralExpression(init) && /POLICY|OPTIONS|DEFAULT/i.test(node.name.text)) {
          policies.set(node.name.text, extractObjProps(init, sf));
        }
      }
      if (
        ts.isNewExpression(node) &&
        node.expression.getText(sf).endsWith("QueryClient") &&
        node.arguments?.[0]
      ) {
        const argText = node.arguments[0].getText(sf);
        if (/refetchOnWindowFocus\s*:\s*(\(|false)/.test(argText))
          clientDefaultHasGuardedFocus = true;
        const m = argText.match(/staleTime\s*:\s*(\d[\d_]*)/);
        if (m) clientDefaultStaleTime = Number(m[1].replace(/_/g, ""));
      }
      ts.forEachChild(node, (c) => {
        indexPolicies(c);
      });
    }
    indexPolicies(sf);
  }

  const findings = [];
  let queriesIndexed = 0;

  for (const { relFile, sf } of parsed) {
    function walk(node, fnName) {
      let currentFn = fnName;
      if (ts.isFunctionDeclaration(node) && node.name) currentFn = node.name.text;
      else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isFunctionLike(node.initializer)
      ) {
        currentFn = node.name.text;
      }

      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(sf);
        const arg0 = node.arguments[0];

        if (
          /^(useQuery|useInfiniteQuery|useSuspenseQuery|queryOptions)$/.test(callee) &&
          arg0 &&
          ts.isObjectLiteralExpression(arg0)
        ) {
          queriesIndexed++;
          const raw = extractObjProps(arg0, sf);
          const merged = {};
          for (const sp of raw.__spreads ?? []) {
            if (policies.has(sp)) Object.assign(merged, policies.get(sp));
          }
          Object.assign(merged, raw);

          if (merged.enabled === "false") {
            ts.forEachChild(node, (c) => {
              walk(c, currentFn);
            });
            return;
          }

          // 1. refetchOnMount: "always"
          if (merged.refetchOnMount === '"always"' || merged.refetchOnMount === "'always'") {
            findings.push({
              kind: "refetch-on-mount-always",
              severity: "high",
              score: 90,
              file: relFile,
              fn: currentFn,
              line: getLine(sf, node),
              detail:
                '`refetchOnMount: "always"` ignores `staleTime` and refetches on every remount',
            });
          }

          // 2. refetchOnWindowFocus: true overriding guarded/disabled QueryClient default
          if (clientDefaultHasGuardedFocus && merged.refetchOnWindowFocus === "true") {
            findings.push({
              kind: "refetch-on-window-focus-override",
              severity: "high",
              score: 92,
              file: relFile,
              fn: currentFn,
              line: getLine(sf, node),
              detail:
                "`refetchOnWindowFocus: true` bypasses QueryClient's guarded/disabled focus default",
            });
          }

          // 3. Explicit staleTime: 0 overriding non-zero QueryClient default or spread policy
          if (
            raw.staleTime === "0" &&
            (clientDefaultStaleTime > 0 ||
              (raw.__spreads ?? []).some((s) => policies.get(s)?.staleTime))
          ) {
            findings.push({
              kind: "explicit-zero-stale-time",
              severity: "high",
              score: 88,
              file: relFile,
              fn: currentFn,
              line: getLine(sf, node),
              detail: "`staleTime: 0` explicitly overrides a non-zero policy/QueryClient staleTime",
            });
          }
        }

        // 4. useQueries with inline unmemoized `combine` arrow fn
        if (callee === "useQueries" && arg0 && ts.isObjectLiteralExpression(arg0)) {
          queriesIndexed++;
          const combineProp = arg0.properties.find(
            (p) => ts.isPropertyAssignment(p) && p.name.getText(sf) === "combine",
          );
          if (
            combineProp &&
            (ts.isArrowFunction(combineProp.initializer) ||
              ts.isFunctionExpression(combineProp.initializer))
          ) {
            findings.push({
              kind: "usequeries-inline-combine",
              severity: "medium",
              score: 82,
              file: relFile,
              fn: currentFn,
              line: getLine(sf, combineProp),
              detail:
                "Inline `combine` function changes identity every render, forcing TanStack QueriesObserver to re-run combine on every parent render",
            });
          }
        }
      }

      ts.forEachChild(node, (c) => {
        walk(c, currentFn);
      });
    }
    walk(sf, "<top-level>");
  }

  findings.sort((a, b) => b.score - a.score);
  return {
    stats: {
      skipped: false,
      queryCoreVersion: queryCoreVersion ?? "forced",
      filesScanned: files.length,
      queriesIndexed,
      totalFindings: findings.length,
    },
    findings,
  };
}
