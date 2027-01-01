import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
import {
  analyzeClassMapLifecycle,
  classifyLoopInduction,
  collectLoopLocalNames,
  createsStyleTag,
  getFileCallGraph,
  hasAstUnsubscribeOrDispose,
  hasUncaughtAwaitSameFn,
  inspectFileImportsAndClasses,
  isBomStripStatement,
  isBoundedStringProducer,
  isBufferOrTypedArrayType,
  isDynamicImportEvalCall,
  isFullBufferPartitionMapFn,
  isIndexedDbAccessExpr,
  isIndexedDbType,
  isInsideCatchClause,
  isLocalEmptyObjectLiteral,
  isPlainValueOrFallbackExpr,
  isReadBeforeWriteInLoop,
  isRegExpType,
  isRootBoundInLoop,
  isStringType,
  isUninvokedPreparedStmtProp,
  isUsingDisposableBinding,
  isVarint64DecodeLoop,
  postDominatesLoopExit,
  resolveIdentifierOrigin,
  withTypeContext,
} from "../src/index.mjs";

function parse(code, fileName = "sample.ts") {
  return ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function findFirst(root, pred) {
  let hit = null;
  const walk = (n) => {
    if (hit || !n) return;
    if (pred(n)) {
      hit = n;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(root);
  return hit;
}

test("TypeChecker primitives: string vs array, Buffer vs URLSearchParams, RegExp vs plain JSON, IDB", () => {
  const sf = parse(`
    export function check(
      res: { caseInsensitivePart?: string; items: string[] },
      buf: Buffer,
      re: RegExp,
      jsonRe: { source: string; flags: string },
      store: IDBObjectStore,
    ) {
      const searchParams = new URLSearchParams();
      const s = res.caseInsensitivePart?.includes("a");
      const a = res.items.includes("a");
      const b1 = Buffer.from(buf.toString(), "utf8");
      const b2 = Buffer.from(searchParams.toString(), "utf8");
      const r1 = new RegExp(re.source, re.flags);
      const r2 = new RegExp(jsonRe.source, jsonRe.flags);
      const idb = store.get("k");
      return [s, a, b1, b2, r1, r2, idb];
    }
  `);

  withTypeContext(() => {
    const calls = [];
    const walk = (n) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        calls.push(n);
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);

    const includesCalls = calls.filter((c) => c.expression.name.text === "includes");
    assert.equal(isStringType(sf, includesCalls[0].expression.expression), true);
    assert.equal(isStringType(sf, includesCalls[1].expression.expression), false);

    const toStringCalls = calls.filter((c) => c.expression.name.text === "toString");
    assert.equal(isBufferOrTypedArrayType(sf, toStringCalls[0].expression.expression), true);
    assert.equal(isBufferOrTypedArrayType(sf, toStringCalls[1].expression.expression), false);

    const newRegexps = [];
    const walkNew = (n) => {
      if (
        ts.isNewExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === "RegExp"
      ) {
        newRegexps.push(n);
      }
      ts.forEachChild(n, walkNew);
    };
    walkNew(sf);
    assert.equal(isRegExpType(sf, newRegexps[0].arguments[0].expression), true);
    assert.equal(isRegExpType(sf, newRegexps[1].arguments[0].expression), false);

    const getCall = calls.find((c) => c.expression.name.text === "get");
    assert.equal(isIndexedDbType(sf, getCall.expression.expression), true);
  });
});

test("CFG & scope primitives: loop-locals, postDominatesLoopExit, using, induction, read-before-write, catch", () => {
  const sf = parse(`
    export async function f(items: any[], values: number[], source: string) {
      using res = await getRes();
      structuredClone(res);

      for (const part of items) {
        const nested = { body: { parsed: { parts: [part] } } };
        nested.body.parsed.parts.splice(0, 1);
        if (part.done) {
          helper(items);
          break;
        }
      }

      for (let width = 1; width < values.length; ) {
        mergeRuns(values, width);
        width *= 2;
      }

      for (let i = 0; i < source.length; ) {
        const end = Math.max(templateEnd(source, i), quotedString(source, i));
        if (end > i) {
          i = end;
          continue;
        }
        i++;
      }

      let lastType = "";
      let count = 0;
      for (let i = 0; i < source.length; i++) {
        const cur = source[i];
        if (lastType && lastType !== cur) ++count;
        lastType = cur;
      }

      try {
        await runner.close().catch(() => {});
      } catch (e) {
        spawnGit();
      }

      const defaults = {};
      const html = "ok";
      const expr = html || "";
      eval(\`import(\${JSON.stringify(source)})\`);
      return { get: db.stmt("SELECT 1"), defaults, expr, count };
    }
  `);

  const cloneCall = findFirst(
    sf,
    (n) =>
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === "structuredClone",
  );
  assert.equal(isUsingDisposableBinding(cloneCall, "res"), true);

  const forOf = findFirst(sf, ts.isForOfStatement);
  const locals = collectLoopLocalNames(forOf);
  const spliceCall = findFirst(
    forOf,
    (n) =>
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "splice",
  );
  assert.equal(isRootBoundInLoop(spliceCall.expression.expression, [locals]), true);

  const helperCall = findFirst(
    forOf,
    (n) =>
      ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "helper",
  );
  assert.equal(postDominatesLoopExit(helperCall, forOf), true);

  const forLoops = [];
  const collectFors = (n) => {
    if (ts.isForStatement(n)) forLoops.push(n);
    ts.forEachChild(n, collectFors);
  };
  collectFors(sf);

  assert.equal(classifyLoopInduction(forLoops[0]).isLogarithmic, true);
  const templateEndCall = findFirst(
    forLoops[1],
    (n) =>
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === "templateEnd",
  );
  assert.equal(classifyLoopInduction(forLoops[1], templateEndCall).advancesCursorFromCall, true);

  const lastAssign = findFirst(
    forLoops[2],
    (n) =>
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(n.left) &&
      n.left.text === "lastType",
  );
  assert.equal(isReadBeforeWriteInLoop("lastType", lastAssign.pos, forLoops[2]), true);

  const tryStmt = findFirst(sf, ts.isTryStatement);
  assert.equal(hasUncaughtAwaitSameFn(tryStmt.tryBlock), false);

  const spawnCall = findFirst(
    sf,
    (n) =>
      ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "spawnGit",
  );
  assert.equal(isInsideCatchClause(spawnCall), true);

  assert.equal(isLocalEmptyObjectLiteral(spawnCall, "defaults"), true);
  assert.equal(isLocalEmptyObjectLiteral(spawnCall, "items"), false);

  const exprDecl = findFirst(
    sf,
    (n) => ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "expr",
  );
  assert.equal(isPlainValueOrFallbackExpr(exprDecl.initializer), true);

  const evalCall = findFirst(
    sf,
    (n) => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "eval",
  );
  assert.equal(isDynamicImportEvalCall(evalCall), true);

  const stmtCall = findFirst(
    sf,
    (n) =>
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "stmt",
  );
  assert.equal(isUninvokedPreparedStmtProp(stmtCall), true);
});

test("Runtime context & CallGraph primitives: TTL Map lifecycle, local class vs SDK import, call-graph mutation & dispose", () => {
  const sf = parse(`
    import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
    class S3Client { createBucket(b: string) {} }

    let code = 0;
    function consume() { code = code + 1; }
    export function loop(n: number) {
      let s = "";
      while (n-- > 0) {
        consume();
        s += String.fromCharCode(code);
      }
      return s;
    }

    export class Conn {
      _sessions = new Map<string, Session>();
      close() {
        for (const s of [...this._sessions.values()]) s.dispose();
      }
    }
    class Session {
      constructor(private _conn: Conn, private _id: string) {}
      dispose() { this._conn._sessions.delete(this._id); }
    }

    export class Tracker {
      #owners = new Map<string, { expiresAt: number }>();
      #perms = new Map<string, string[]>();
      async run(k: string, fn: () => Promise<void>) {
        this.#owners.set(k, { expiresAt: Date.now() + 100 });
        this.#perms.set(k, ["read"]);
        try { await fn(); } finally { this.#owners.delete(k); }
      }
    }

    export function helper(raw: string, buf: Uint8Array) {
      const ts1 = new Date().toISOString();
      const data = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      const style = document.createElement("style");
      let r = 0n; let shift = 0n;
      for (const b of buf) { r |= BigInt(b & 0x7f) << shift; shift += 7n; }
      return { ts1, data, style, r };
    }

    export function splitBatch(output: Buffer, entries: Array<{ p: string; sz: number }>) {
      const files = new Map<string, Buffer>();
      let offset = 0;
      for (const e of entries) {
        files.set(e.p, output.subarray(offset, offset + e.sz));
        offset += e.sz;
      }
      return files;
    }
  `);

  const info = inspectFileImportsAndClasses(sf);
  assert.equal(info.isRealCloudSdkClass("BedrockRuntimeClient"), true);
  assert.equal(info.isRealCloudSdkClass("S3Client"), false);
  assert.equal(
    resolveIdentifierOrigin(sf, "BedrockRuntimeClient").moduleSpecifier,
    "@aws-sdk/client-bedrock-runtime",
  );
  assert.equal(resolveIdentifierOrigin(sf, "S3Client").isLocalClass, true);

  const cg = getFileCallGraph(sf);
  const whileLoop = findFirst(sf, ts.isWhileStatement);
  assert.equal(cg.doesLoopCallMutateVar(whileLoop, "code"), true);
  assert.equal(cg.doesDisposeMethodDeleteField("_sessions"), true);

  const trackerCls = findFirst(sf, (n) => ts.isClassDeclaration(n) && n.name?.text === "Tracker");
  const ownersLife = analyzeClassMapLifecycle(trackerCls, trackerCls.members[0], "#owners");
  assert.equal(ownersLife.hasTtlValue, true);
  assert.equal(ownersLife.hasDeleteInFinally, true);
  const permsLife = analyzeClassMapLifecycle(trackerCls, trackerCls.members[1], "#perms");
  assert.equal(permsLife.hasTtlValue, false);

  const helperFn = findFirst(sf, (n) => ts.isFunctionDeclaration(n) && n.name?.text === "helper");
  const isoCall = findFirst(
    helperFn,
    (n) =>
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "toISOString",
  );
  assert.equal(isBoundedStringProducer(isoCall), true);
  assert.equal(isBomStripStatement(helperFn.body.statements[1], "raw"), true);
  assert.equal(createsStyleTag(helperFn.body), true);
  assert.equal(isVarint64DecodeLoop(helperFn.body), true);

  const splitFn = findFirst(
    sf,
    (n) => ts.isFunctionDeclaration(n) && n.name?.text === "splitBatch",
  );
  assert.equal(isFullBufferPartitionMapFn(splitFn, "files"), true);

  assert.equal(
    isIndexedDbAccessExpr(parse("db.transaction(db.objectStoreNames).objectStore('a')")),
    true,
  );
  assert.equal(hasAstUnsubscribeOrDispose(parse("() => disposables.forEach(d => d())")), true);
});
