import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const MAX_CACHED_PROGRAMS = 6;
const programCache = new Map();

function findNearestTsConfig(filePath, repoRoot) {
  let dir = path.dirname(path.resolve(filePath));
  const stop = repoRoot ? path.resolve(repoRoot) : path.parse(dir).root;
  while (true) {
    const candidate = path.join(dir, "tsconfig.json");
    if (fs.existsSync(candidate)) return candidate;
    if (dir === stop) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Create or retrieve a cached TypeScript `Program` + `TypeChecker` for the workspace
 * containing `filePath`. Paying `createProgram` once per `tsconfig.json` resolves all
 * generics, mapped types, `ReturnType<typeof ...>`, `Static<typeof ...>`, `z.infer`,
 * class inheritance, and `.d.ts` external SDK types natively with zero regex heuristics.
 */
export function getWorkspaceTypeChecker(filePath, repoRoot = null, { rootFiles = null } = {}) {
  const absFile = path.resolve(filePath);
  const tsconfigPath = findNearestTsConfig(absFile, repoRoot);
  const baseKey = tsconfigPath ?? `single:${path.dirname(absFile)}`;

  // Reuse ANY cached program for this tsconfig (including scoped batch programs) that already contains absFile!
  for (const [k, entry] of programCache.entries()) {
    if (
      (k === baseKey || k.startsWith(`${baseKey}:scoped:`)) &&
      entry.program.getSourceFile(absFile)
    ) {
      return entry;
    }
  }

  const scopedKey =
    Array.isArray(rootFiles) && rootFiles.length > 0 ? `:scoped:${rootFiles.length}` : "";
  const cacheKey = baseKey + scopedKey;
  const cached = programCache.get(cacheKey);

  let rootNames =
    Array.isArray(rootFiles) && rootFiles.length > 0
      ? [...new Set([...rootFiles.map((f) => path.resolve(f)), absFile])]
      : [absFile];
  let compilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    checkJs: false,
    jsx: ts.JsxEmit.ReactJSX,
    noEmit: true,
    skipLibCheck: true,
    skipDefaultLibCheck: true,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    esModuleInterop: true,
  };

  if (tsconfigPath) {
    try {
      const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
      if (!configFile.error && configFile.config) {
        const parsed = ts.parseJsonConfigFileContent(
          configFile.config,
          ts.sys,
          path.dirname(tsconfigPath),
        );
        // Only load scoped rootFiles (or absFile) so TypeScript follows ONLY the imports
        // actually needed by the profiled targets instead of typechecking 600+ test files!
        if (!rootFiles || rootFiles.length === 0) {
          rootNames = [absFile];
        }
        compilerOptions = {
          ...parsed.options,
          noEmit: true,
          skipLibCheck: true,
          skipDefaultLibCheck: true,
        };
      }
    } catch {
      // Fall back to default compiler options
    }
  }

  // Reuse old program for incremental speedup if cache entry exists for this tsconfig
  const oldProgram = cached?.program;
  const program = ts.createProgram({
    rootNames,
    options: compilerOptions,
    oldProgram,
  });
  const checker = program.getTypeChecker();

  if (programCache.size >= MAX_CACHED_PROGRAMS && !programCache.has(cacheKey)) {
    const oldestKey = programCache.keys().next().value;
    if (oldestKey !== undefined) programCache.delete(oldestKey);
  }

  const entry = {
    tsconfigPath,
    program,
    checker,
  };
  programCache.set(cacheKey, entry);
  return entry;
}

export function clearWorkspaceTypeCheckerCache() {
  programCache.clear();
}

function getPropertyNameText(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function unwrapObjectLiteralExpr(expr) {
  let cur = expr;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  if (cur && ts.isCallExpression(cur) && cur.arguments.length === 1) {
    const callee = cur.expression;
    const isFreezeWrapper =
      (ts.isIdentifier(callee) && (callee.text === "freeze" || callee.text === "seal")) ||
      (ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === "Object" &&
        (callee.name.text === "freeze" || callee.name.text === "seal"));
    if (isFreezeWrapper) {
      cur = cur.arguments[0];
      while (
        cur &&
        (ts.isParenthesizedExpression(cur) ||
          ts.isAsExpression(cur) ||
          ts.isSatisfiesExpression(cur))
      ) {
        cur = cur.expression;
      }
    }
  }
  return cur && ts.isObjectLiteralExpression(cur) ? cur : null;
}

function findObjectLiteralMember(objLit, memberName) {
  for (const prop of objLit.properties) {
    if (
      ts.isMethodDeclaration(prop) &&
      prop.body &&
      getPropertyNameText(prop.name) === memberName
    ) {
      return prop;
    }
    if (ts.isPropertyAssignment(prop) && getPropertyNameText(prop.name) === memberName) {
      let init = prop.initializer;
      while (
        init &&
        (ts.isParenthesizedExpression(init) ||
          ts.isAsExpression(init) ||
          ts.isSatisfiesExpression(init))
      ) {
        init = init.expression;
      }
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
        return init;
      }
    }
  }
  return null;
}

function findExportNodeInSourceFile(sf, exportName) {
  if (typeof exportName === "string" && exportName.includes(".")) {
    const dotIdx = exportName.indexOf(".");
    const className = exportName.slice(0, dotIdx);
    const memberName = exportName.slice(dotIdx + 1);
    let defaultExportIdent = null;
    if (className === "default") {
      for (const stmt of sf.statements) {
        if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
          if (ts.isIdentifier(stmt.expression)) {
            defaultExportIdent = stmt.expression.text;
            break;
          }
          const objLit = unwrapObjectLiteralExpr(stmt.expression);
          if (objLit) {
            return findObjectLiteralMember(objLit, memberName);
          }
        }
      }
    }
    for (const stmt of sf.statements) {
      let classNode = null;
      const isDefaultClass =
        className === "default" &&
        ts.isClassDeclaration(stmt) &&
        Boolean(stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
      if (
        ts.isClassDeclaration(stmt) &&
        (stmt.name?.text === className ||
          isDefaultClass ||
          (defaultExportIdent && stmt.name?.text === defaultExportIdent))
      ) {
        classNode = stmt;
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            (decl.name.text === className ||
              (defaultExportIdent && decl.name.text === defaultExportIdent)) &&
            decl.initializer
          ) {
            if (ts.isClassExpression(decl.initializer)) {
              classNode = decl.initializer;
              break;
            }
            const objLit = unwrapObjectLiteralExpr(decl.initializer);
            if (objLit) {
              return findObjectLiteralMember(objLit, memberName);
            }
          }
        }
      }
      if (!classNode) continue;
      for (const member of classNode.members) {
        if (memberName === "constructor") {
          if (ts.isConstructorDeclaration(member) && member.body) return member;
        } else if (
          ts.isMethodDeclaration(member) &&
          member.body &&
          getPropertyNameText(member.name) === memberName
        ) {
          return member;
        }
      }
      return null;
    }
    return null;
  }

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.body) {
      if (
        exportName === "default" &&
        stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
      ) {
        return stmt;
      }
      if (stmt.name?.text === exportName) return stmt;
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.name.text !== exportName || !decl.initializer)
          continue;
        let init = decl.initializer;
        while (
          ts.isParenthesizedExpression(init) ||
          ts.isAsExpression(init) ||
          ts.isSatisfiesExpression(init)
        ) {
          init = init.expression;
        }
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) return init;
      }
    }
  }
  return null;
}

function isPromiseType(checker, type) {
  const symName = type.getSymbol()?.getName();
  if (symName === "Promise" || symName === "PromiseLike") return true;
  const thenProp = type.getProperty("then");
  return Boolean(thenProp && type.getCallSignatures().length === 0 && !type.isPrimitive?.());
}

function unwrapPromiseType(checker, type) {
  if (!type) return { isPromise: false, inner: null };
  if (isPromiseType(checker, type)) {
    const awaited =
      typeof checker.getAwaitedType === "function" ? checker.getAwaitedType(type) : null;
    if (awaited && awaited !== type) {
      return { isPromise: true, inner: awaited };
    }
    const typeArgs = checker.getTypeArguments?.(type) ?? [];
    return { isPromise: true, inner: typeArgs[0] ?? null };
  }
  return { isPromise: false, inner: null };
}

const MAX_SCHEMA_NODES = 400;
const MAX_OBJECT_PROPS = 48;
const MAX_SCHEMA_DEPTH = 6;
const OPAQUE_BUILTIN_TYPES = new Set([
  "CanvasRenderingContext2D",
  "OffscreenCanvasRenderingContext2D",
  "CanvasGradient",
  "CanvasPattern",
  "OffscreenCanvas",
  "Document",
  "Window",
  "Node",
  "Element",
  "EventTarget",
  "Event",
  "UIEvent",
  "PointerEvent",
  "MouseEvent",
  "KeyboardEvent",
  "TouchEvent",
  "WheelEvent",
  "FocusEvent",
  "ClipboardEvent",
  "DragEvent",
  "DOMRect",
  "DOMRectReadOnly",
  "DOMMatrix",
  "DOMMatrixReadOnly",
  "DOMPoint",
  "Path2D",
  "ImageData",
  "ImageBitmap",
  "TextMetrics",
  "Blob",
  "File",
  "FileList",
  "Worker",
  "MessagePort",
  "ShadowRoot",
  "Range",
  "Selection",
  "Storage",
  "Location",
  "History",
  "Navigator",
  "MutationObserver",
  "ResizeObserver",
  "IntersectionObserver",
  "AbortController",
  "ReadableStream",
  "WritableStream",
  "TransformStream",
  "Headers",
  "Request",
  "Response",
  "FormData",
  "URL",
  "URLSearchParams",
]);
const OPAQUE_WEBIDL_PREFIX_RE =
  /^(?:HTML|SVG|CSS|WebGL|RTC|MIDI|Audio|Media|Performance|IDB|Gamepad|XR|GPU)[A-Z]\w+$/;

/**
 * Convert a resolved `ts.Type` from TypeScript's `TypeChecker` into `@perf-lab/symbolic-profiler`'s
 * schema IR. Handles primitives, literals, discriminated unions, arrays, tuples, Map, Set, Date,
 * RegExp, Iterable, AsyncIterable, functions, classes, mapped types, `ReturnType<typeof ...>`,
 * `Static<typeof ...>`, `z.infer<typeof ...>`, and async/sync client interfaces natively.
 */
export function tsTypeToSchema(
  checker,
  type,
  location,
  seen = new Set(),
  depth = 0,
  budget = { nodes: 0, maxNodes: MAX_SCHEMA_NODES },
) {
  if (!type || depth > MAX_SCHEMA_DEPTH || seen.size >= 6) return { kind: "unknown" };
  if (budget.nodes >= budget.maxNodes) return { kind: "unknown" };
  budget.nodes += 1;

  const flags = type.flags;
  if (flags & ts.TypeFlags.TypeParameter) {
    const constraint = checker.getBaseConstraintOfType(type);
    if (constraint && constraint !== type) {
      return tsTypeToSchema(checker, constraint, location, seen, depth + 1, budget);
    }
    return { kind: "unknown" };
  }
  if (flags & ts.TypeFlags.StringLiteral) {
    return { kind: "literal", value: type.value, valueType: "string" };
  }
  if (flags & ts.TypeFlags.NumberLiteral) {
    return { kind: "literal", value: type.value, valueType: "number" };
  }
  if (flags & ts.TypeFlags.BooleanLiteral) {
    const text = checker.typeToString(type);
    return { kind: "literal", value: text === "true", valueType: "boolean" };
  }
  if (flags & ts.TypeFlags.String) return { kind: "string" };
  if (flags & ts.TypeFlags.Number) return { kind: "number" };
  if (flags & ts.TypeFlags.Boolean) return { kind: "boolean" };
  if (flags & ts.TypeFlags.BigInt || flags & ts.TypeFlags.BigIntLiteral) return { kind: "bigint" };
  if (flags & ts.TypeFlags.Null) return { kind: "null" };
  if (flags & ts.TypeFlags.Undefined || flags & ts.TypeFlags.Void) return { kind: "undefined" };
  if (flags & ts.TypeFlags.NonPrimitive) {
    return { kind: "object", props: {}, incomplete: true };
  }
  if (flags & ts.TypeFlags.Any || flags & ts.TypeFlags.Unknown || flags & ts.TypeFlags.Never) {
    return { kind: "unknown" };
  }

  // Branded primitive intersections (e.g. `string & { readonly [brand]: "PersonId" }`, `number & { readonly __brand: "EpochMs" }`)
  if (type.isIntersection()) {
    for (const member of type.types) {
      if (member.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral)) {
        return { kind: "string" };
      }
      if (member.flags & (ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral)) {
        return { kind: "number" };
      }
      if (member.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) {
        return { kind: "boolean" };
      }
      if (member.flags & (ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral)) {
        return { kind: "bigint" };
      }
    }
  }

  // Union types (including optional `T | undefined`, nullable `T | null`, literal enums, discriminated unions)
  if (type.isUnion()) {
    const rawMembers = type.types;
    let optional = false;
    let nullable = false;
    const nonNullish = [];
    for (const m of rawMembers) {
      if (m.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)) {
        optional = true;
      } else if (m.flags & ts.TypeFlags.Null) {
        nullable = true;
      } else {
        nonNullish.push(m);
      }
    }
    if (nonNullish.length === 0) {
      return nullable ? { kind: "null" } : { kind: "undefined" };
    }
    if (nonNullish.length === 1) {
      const inner = tsTypeToSchema(checker, nonNullish[0], location, seen, depth + 1, budget);
      return {
        ...inner,
        ...(optional ? { optional: true } : {}),
        ...(nullable ? { nullable: true } : {}),
      };
    }
    // Collapse `true | false` back to boolean
    if (
      nonNullish.length === 2 &&
      nonNullish.every((m) => (m.flags & ts.TypeFlags.BooleanLiteral) !== 0)
    ) {
      return {
        kind: "boolean",
        ...(optional ? { optional: true } : {}),
        ...(nullable ? { nullable: true } : {}),
      };
    }
    const members = nonNullish
      .slice(0, 12)
      .map((m) => tsTypeToSchema(checker, m, location, seen, depth + 1, budget));
    const literals = members.filter((m) => m.kind === "literal").map((m) => m.value);
    return { kind: "union", members, literals, optional, nullable };
  }

  const sym = type.getSymbol() ?? type.aliasSymbol;
  const symName = sym?.getName() ?? "";

  if (symName === "Date") return { kind: "date" };
  if (symName === "RegExp") return { kind: "regexp" };
  if (symName === "Promise" || symName === "PromiseLike") {
    const prom = unwrapPromiseType(checker, type);
    return {
      kind: "promise",
      inner: prom.inner
        ? tsTypeToSchema(checker, prom.inner, location, seen, depth + 1, budget)
        : { kind: "undefined" },
    };
  }
  if (symName === "ReactNode" || symName === "ReactElement" || symName === "Element") {
    return { kind: "react-node" };
  }
  if (symName && (OPAQUE_BUILTIN_TYPES.has(symName) || OPAQUE_WEBIDL_PREFIX_RE.test(symName))) {
    return { kind: "object", name: symName, props: {}, incomplete: true };
  }
  if (symName === "AbortSignal") {
    return {
      kind: "object",
      name: "AbortSignal",
      props: {
        aborted: {
          schema: { kind: "literal", value: false, valueType: "boolean" },
          optional: false,
        },
        throwIfAborted: {
          schema: { kind: "function", returnSchema: { kind: "undefined" } },
          optional: false,
        },
        addEventListener: {
          schema: { kind: "function", returnSchema: { kind: "undefined" } },
          optional: false,
        },
        removeEventListener: {
          schema: { kind: "function", returnSchema: { kind: "undefined" } },
          optional: false,
        },
      },
    };
  }
  if (symName === "QueryClient") {
    return { kind: "query-client" };
  }

  // Tuples & Arrays
  if (checker.isTupleType(type)) {
    const typeArgs = checker.getTypeArguments(type);
    return {
      kind: "tuple",
      elements: typeArgs.map((t) => tsTypeToSchema(checker, t, location, seen, depth + 1, budget)),
    };
  }
  if (checker.isArrayType(type) || symName === "ReadonlyArray") {
    const typeArgs = checker.getTypeArguments?.(type) ?? [];
    const elemType = typeArgs[0] ?? checker.getIndexTypeOfType(type, ts.IndexKind.Number);
    return {
      kind: "array",
      element: elemType
        ? tsTypeToSchema(checker, elemType, location, seen, depth + 1, budget)
        : { kind: "unknown" },
    };
  }
  if (symName === "Map" || symName === "ReadonlyMap") {
    const typeArgs = checker.getTypeArguments?.(type) ?? [];
    return {
      kind: "map",
      key: tsTypeToSchema(checker, typeArgs[0], location, seen, depth + 1, budget),
      value: tsTypeToSchema(checker, typeArgs[1], location, seen, depth + 1, budget),
    };
  }
  if (symName === "Set" || symName === "ReadonlySet") {
    const typeArgs = checker.getTypeArguments?.(type) ?? [];
    return {
      kind: "set",
      element: tsTypeToSchema(checker, typeArgs[0], location, seen, depth + 1, budget),
    };
  }
  if (
    symName === "Iterable" ||
    symName === "IterableIterator" ||
    symName === "Generator" ||
    symName === "MapIterator" ||
    symName === "SetIterator" ||
    symName === "ArrayIterator"
  ) {
    const typeArgs = checker.getTypeArguments?.(type) ?? [];
    return {
      kind: "array",
      element: tsTypeToSchema(checker, typeArgs[0], location, seen, depth + 1, budget),
    };
  }
  if (
    symName === "AsyncIterable" ||
    symName === "AsyncIterableIterator" ||
    symName === "AsyncGenerator"
  ) {
    const typeArgs = checker.getTypeArguments?.(type) ?? [];
    return {
      kind: "async-iterable",
      element: tsTypeToSchema(checker, typeArgs[0], location, seen, depth + 1, budget),
    };
  }

  // Callable / constructible types (with no significant own properties)
  const callSigs = type.getCallSignatures();
  const constructSigs = type.getConstructSignatures();
  const typeProps = checker.getPropertiesOfType(type);
  if (constructSigs.length > 0 && typeProps.length === 0) {
    const retType = constructSigs[0].getReturnType();
    return {
      kind: "constructor",
      instanceSchema: tsTypeToSchema(checker, retType, location, seen, depth + 1, budget),
    };
  }
  if (callSigs.length > 0 && typeProps.length === 0) {
    const retType = callSigs[0].getReturnType();
    const prom = unwrapPromiseType(checker, retType);
    const retSchema = prom.isPromise
      ? tsTypeToSchema(checker, prom.inner, location, seen, depth + 1, budget)
      : tsTypeToSchema(checker, retType, location, seen, depth + 1, budget);
    return { kind: "function", isAsync: prom.isPromise, returnSchema: retSchema };
  }

  // Cycle detection for recursive object / class types
  if (seen.has(type)) {
    return { kind: "recursive-ref", name: symName || "recursive" };
  }
  const nextSeen = new Set(seen);
  nextSeen.add(type);

  // Pure string-index Record<string, V>
  const stringIndexType = checker.getIndexTypeOfType(type, ts.IndexKind.String);
  if (stringIndexType && typeProps.length === 0) {
    return {
      kind: "record",
      key: { kind: "string" },
      value: tsTypeToSchema(checker, stringIndexType, location, nextSeen, depth + 1, budget),
    };
  }

  // Object / Interface / Class / Mapped Type with properties & methods
  if (typeProps.length > 0) {
    const props = {};
    const asyncMethods = [];
    const syncMethods = [];
    let hasAsyncIterator = false;
    let hasSyncIterator = false;
    let truncatedProps = false;
    let propCount = 0;

    for (const propSym of typeProps) {
      if (budget.nodes >= budget.maxNodes || propCount >= MAX_OBJECT_PROPS) {
        truncatedProps = true;
        break;
      }
      const propName = propSym.getName();
      if (propName === "__@asyncIterator" || propName.includes("asyncIterator")) {
        hasAsyncIterator = true;
        continue;
      }
      if (propName === "__@iterator" || propName.includes("iterator")) {
        hasSyncIterator = true;
        continue;
      }
      // Skip private/internal/symbol properties
      if (propName.startsWith("__@") || propName.startsWith("#")) continue;
      const decl = propSym.valueDeclaration ?? propSym.declarations?.[0];
      if (
        decl?.modifiers?.some(
          (m) =>
            m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword,
        )
      ) {
        continue;
      }

      const optional = Boolean(propSym.flags & ts.SymbolFlags.Optional);
      let propType;
      try {
        propType = checker.getTypeOfSymbolAtLocation(propSym, location);
      } catch {
        continue;
      }

      propCount += 1;
      const propCallSigs = propType.getCallSignatures();
      if (propCallSigs.length > 0) {
        const retType = propCallSigs[0].getReturnType();
        const prom = unwrapPromiseType(checker, retType);
        if (prom.isPromise) {
          asyncMethods.push({
            name: propName,
            optional,
            returnSchema: tsTypeToSchema(
              checker,
              prom.inner,
              location,
              nextSeen,
              depth + 1,
              budget,
            ),
          });
        } else {
          const retSchema = tsTypeToSchema(checker, retType, location, nextSeen, depth + 1, budget);
          syncMethods.push({ name: propName, optional, returnSchema: retSchema });
          props[propName] = {
            schema: { kind: "function", returnSchema: retSchema },
            optional,
          };
        }
      } else {
        props[propName] = {
          schema: tsTypeToSchema(checker, propType, location, nextSeen, depth + 1, budget),
          optional,
        };
      }
    }

    if (asyncMethods.length > 0) {
      return {
        kind: "async-client",
        ...(symName && symName !== "__type" ? { name: symName } : {}),
        asyncMethods,
        syncMethods,
        props,
        ...(hasAsyncIterator ? { asyncIterable: true } : {}),
        ...(hasSyncIterator ? { iterable: true } : {}),
      };
    }

    const hasUninstantiatedMember =
      truncatedProps ||
      (type.isIntersection() &&
        type.types.some(
          (m) =>
            (m.flags &
              (ts.TypeFlags.Conditional |
                ts.TypeFlags.IndexedAccess |
                ts.TypeFlags.TypeParameter |
                ts.TypeFlags.Substitution |
                ts.TypeFlags.Any |
                ts.TypeFlags.Unknown)) !==
            0,
        ));

    if (constructSigs.length > 0) {
      const retType = constructSigs[0].getReturnType();
      return {
        kind: "constructor",
        ...(symName && symName !== "__type" ? { name: symName } : {}),
        props,
        instanceSchema: tsTypeToSchema(checker, retType, location, nextSeen, depth + 1, budget),
      };
    }

    return {
      kind: "object",
      ...(symName && symName !== "__type" ? { name: symName } : {}),
      props,
      ...(hasUninstantiatedMember ? { incomplete: true } : {}),
      ...(hasAsyncIterator ? { asyncIterable: true } : {}),
      ...(hasSyncIterator ? { iterable: true } : {}),
    };
  }

  if (symName && symName !== "__type") {
    return { kind: "external", name: symName };
  }
  return { kind: "unknown" };
}

/**
 * Infer exact parameter schemas for `exportName` in `filePath` using the cached workspace
 * TypeScript `TypeChecker`. Returns `null` if the file or export cannot be resolved so the
 * caller can fall back cleanly to the AST-only synthesizer.
 */
export function inferParameterSchemasWithChecker(filePath, exportName, { repoRoot = null } = {}) {
  try {
    const absFile = path.resolve(filePath);
    const { program, checker } = getWorkspaceTypeChecker(absFile, repoRoot);
    const sf = program.getSourceFile(absFile);
    if (!sf) return null;

    const fnNode = findExportNodeInSourceFile(sf, exportName);
    if (!fnNode || !fnNode.parameters) return null;

    const params = [];
    const paramNames = [];
    const budget = { nodes: 0, maxNodes: MAX_SCHEMA_NODES };

    for (let i = 0; i < fnNode.parameters.length; i++) {
      const p = fnNode.parameters[i];
      const hasDefault = Boolean(p.initializer);
      const optional = Boolean(p.questionToken || hasDefault);
      let name = `arg${i}`;
      let destructuredProps = null;

      if (ts.isIdentifier(p.name)) {
        name = p.name.text;
      } else if (ts.isObjectBindingPattern(p.name)) {
        destructuredProps = [];
        for (const el of p.name.elements) {
          const propName = el.propertyName
            ? getPropertyNameText(el.propertyName)
            : getPropertyNameText(el.name);
          if (propName) destructuredProps.push(propName);
        }
      }

      const paramType = checker.getTypeAtLocation(p);
      let schema = tsTypeToSchema(checker, paramType, p, new Set(), 0, budget);
      if (optional && schema.kind !== "undefined") {
        schema = { ...schema, optional: true };
      }

      paramNames.push(name);
      params.push({ name, optional, hasDefault, destructuredProps, schema });
    }

    const isAsync = Boolean(fnNode.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
    return { exportName, found: true, isAsync, params, paramNames, checkerUsed: true };
  } catch {
    return null;
  }
}
