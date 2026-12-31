import ts from "typescript";

const CACHE_KEY = "__perfLabSourceFileCache";

/**
 * Create (or return a scan-scoped cached) TypeScript SourceFile.
 * When `withSourceFileCache(fn)` is active (e.g. during `runPerfLabScan`),
 * all static analyzers share a single parsed AST per `(filePath, scriptKind, text)`
 * instead of re-parsing every file 18+ times.
 */
export function getCachedSourceFile(filePath, text, scriptKind, setParentNodes = true) {
  const cache = globalThis[CACHE_KEY];
  if (cache && setParentNodes) {
    const key = `${filePath}\0${scriptKind}\0${text.length}`;
    const hit = cache.get(key);
    if (hit && hit.text === text) return hit;
    const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKind);
    cache.set(key, sf);
    return sf;
  }
  return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, setParentNodes, scriptKind);
}

/**
 * Execute `fn` with a fresh scan-scoped SourceFile cache, clearing it on exit
 * so AST memory is immediately released after the scan finishes.
 */
export function withSourceFileCache(fn) {
  const prev = globalThis[CACHE_KEY];
  const cache = prev ?? new Map();
  globalThis[CACHE_KEY] = cache;
  try {
    return fn();
  } finally {
    if (!prev) {
      cache.clear();
      delete globalThis[CACHE_KEY];
    }
  }
}
