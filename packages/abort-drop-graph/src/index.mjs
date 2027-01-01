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
  "test",
  "tests",
  "bench",
  "evals",
  "vendor",
]);

// Sinks that natively accept AbortSignal in Node.js / Fetch / subprocess / RPC helpers
const CANCELLABLE_SINKS = new Set([
  "fetch",
  "execFile",
  "spawn",
  "runGit",
  "execGit",
  "execa",
  "readFile",
  "writeFile",
]);
const CANCELLABLE_SINK_RE = /^(call\w*Rpc|run\w*Process)$/i;

function collectFiles(dir, ignoreDirs, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoreDirs.has(entry.name)) continue;
      collectFiles(full, ignoreDirs, out);
    } else if (entry.isFile()) {
      if (!/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name)) continue;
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

function extractSignalCarriers(fnNode, sf) {
  const carriers = new Set();
  for (const param of fnNode.parameters) {
    const text = param.getText(sf);
    if (/\bsignal\b|AbortSignal/i.test(text)) {
      if (ts.isIdentifier(param.name)) carriers.add(param.name.text);
      else if (ts.isObjectBindingPattern(param.name)) {
        for (const el of param.name.elements) {
          if (
            ts.isBindingElement(el) &&
            /\bsignal\b/i.test(el.getText(sf)) &&
            ts.isIdentifier(el.name)
          ) {
            carriers.add(el.name.text);
          }
        }
      }
    }
    // Common options/context objects that carry signal (require an explicit type annotation
    // mentioning AbortSignal/RequestInit/Hono Context, not an untyped `context` param name)
    if (
      ts.isIdentifier(param.name) &&
      param.type &&
      /^(opts|options|args|init|ctx|context|c|req|call)$/i.test(param.name.text)
    ) {
      const typeText = param.type.getText(sf);
      if (/\bAbortSignal\b|\bRequestInit\b|\bContext\b/.test(typeText)) {
        carriers.add(param.name.text);
      }
    }
  }
  return carriers;
}

/**
 * Inter-procedural AbortSignal drop-graph analyzer.
 * Hardened against bake-off FP classes:
 *  - Tracks signal carried inside local options/init objects & object spreads ({ ...opts })
 *  - Tracks signal captured inside callback closures passed to the sink
 *  - Ignores intentionally detached cleanup (signal: undefined) & untilAborted() wrappers
 *  - Only flags sinks that genuinely accept AbortSignal (skips standalone fs.stat/lstat/mkdir)
 */
export function analyzeAbortDrops(options) {
  const rootDir = path.resolve(options.rootDir);
  const include = options.include && options.include.length > 0 ? options.include : ["."];
  const ignoreDirs = new Set([...DEFAULT_IGNORE_DIRS, ...(options.ignoreDirs ?? [])]);
  const extraSinks = new Set(options.extraSinks ?? []);

  const files = [];
  for (const relDir of include) collectFiles(path.join(rootDir, relDir), ignoreDirs, files);

  const findings = [];

  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!/(AbortSignal|\bsignal\b|req\.raw\.signal)/.test(text)) continue;
    const sf = getCachedSourceFile(
      file,
      text,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const relFile = path.relative(rootDir, file);

    function visitFn(fnNode, fnName) {
      if (!fnNode.body) return;
      const carriers = extractSignalCarriers(fnNode, sf);

      // Also treat Hono route handlers using c.req / context.req as signal-capable
      const bodyText = fnNode.body.getText(sf);
      if (
        /\b(c|ctx|context)\.req\b/.test(bodyText) &&
        fnNode.parameters.length > 0 &&
        ts.isIdentifier(fnNode.parameters[0].name)
      ) {
        carriers.add(fnNode.parameters[0].name.text);
      }

      if (carriers.size === 0) return;

      // Track local variables that embed a signal carrier (e.g., const gitOpts = { cwd, signal })
      const derivedCarriers = new Set(carriers);
      function collectDerived(n) {
        if (n !== fnNode.body && ts.isFunctionLike(n)) return;
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
          const initText = n.initializer.getText(sf);
          for (const c of derivedCarriers) {
            if (new RegExp(`\\b${c}\\b`).test(initText)) {
              derivedCarriers.add(n.name.text);
              break;
            }
          }
        }
        ts.forEachChild(n, collectDerived);
      }
      collectDerived(fnNode.body);

      function checkSinks(n) {
        if (n !== fnNode.body && ts.isFunctionLike(n)) return;

        // Ignore intentionally detached timeout/abort race wrappers
        if (
          ts.isCallExpression(n) &&
          /\b(untilAborted|raceWithAbort|withAbort)\b/i.test(n.expression.getText(sf))
        )
          return;

        if (ts.isCallExpression(n)) {
          const prop = ts.isPropertyAccessExpression(n.expression)
            ? n.expression.name.text
            : ts.isIdentifier(n.expression)
              ? n.expression.text
              : "";

          if (
            CANCELLABLE_SINKS.has(prop) ||
            CANCELLABLE_SINK_RE.test(prop) ||
            extraSinks.has(prop)
          ) {
            const argsText = n.arguments.map((a) => a.getText(sf)).join(" ");
            // Explicitly detached cleanup (signal: undefined), detached watchdog (`{ detached: true }`),
            // or kill-tree helper (taskkill) is intentional.
            if (/\bsignal\s*:\s*undefined\b/.test(argsText)) return;
            if (prop === "spawn" && /['"]taskkill['"]/i.test(argsText)) return;
            const hasDetachedTrue = n.arguments.some(
              (arg) =>
                ts.isObjectLiteralExpression(arg) &&
                arg.properties.some(
                  (p) =>
                    ts.isPropertyAssignment(p) &&
                    ts.isIdentifier(p.name) &&
                    p.name.text === "detached" &&
                    p.initializer.kind === ts.SyntaxKind.TrueKeyword,
                ),
            );
            if (hasDetachedTrue) return;

            const forwardsSignal =
              /\b(?:signal|abortSignal)\b/.test(argsText) ||
              [...derivedCarriers].some((c) => new RegExp(`\\b${c}\\b`).test(argsText)) ||
              // Subprocess manually wired to AbortSignal via `signal.addEventListener("abort", ...)` in the same function
              (/\b(?:spawn|execFile|exec|fork)\b/.test(prop) &&
                /\baddEventListener\s*\(\s*["']abort["']/.test(bodyText));

            if (!forwardsSignal) {
              const category =
                prop === "fetch"
                  ? "network"
                  : /Rpc/i.test(prop)
                    ? "rpc"
                    : /readFile|writeFile|readdir/.test(prop)
                      ? "disk"
                      : "subprocess";
              findings.push({
                score:
                  category === "subprocess" || category === "network"
                    ? 90
                    : category === "rpc"
                      ? 85
                      : 70,
                category,
                sink: n.expression.getText(sf).slice(0, 60),
                file: relFile,
                fn: fnName,
                line: getLine(sf, n),
                availableCarriers: [...carriers],
                snippet: n.getText(sf).slice(0, 110),
              });
            }
          }
        }
        ts.forEachChild(n, checkSinks);
      }

      checkSinks(fnNode.body);
    }

    function walk(node) {
      if (ts.isFunctionDeclaration(node) && node.name) visitFn(node, node.name.text);
      else if (ts.isMethodDeclaration(node) && node.name) visitFn(node, node.name.getText(sf));
      else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        const name =
          ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
            ? node.parent.name.text
            : "<anonymous>";
        visitFn(node, name);
      }
      ts.forEachChild(node, walk);
    }

    walk(sf);
  }

  findings.sort((a, b) => b.score - a.score);
  return {
    stats: { filesScanned: files.length, totalFindings: findings.length },
    findings,
  };
}
