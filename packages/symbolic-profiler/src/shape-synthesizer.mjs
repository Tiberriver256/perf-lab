import { types as utilTypes } from "node:util";
import ts from "typescript";
import {
  createConfigProxy,
  createFluentDbProxy,
  createLoggerProxy,
  createSymbolicClientProxy,
} from "./io-boundary.mjs";
import { createQueryClientMock } from "./react-hook-harness.mjs";

export const MULTI_ARG_SYMBOL = Symbol.for("@perf-lab/symbolic-profiler/multi-arg");
export const BATCH_SYMBOL = Symbol.for("@perf-lab/symbolic-profiler/batch");

export function makeMultiArg(args) {
  return { [MULTI_ARG_SYMBOL]: true, args };
}

export function isMultiArg(val) {
  return Boolean(
    val && typeof val === "object" && val[MULTI_ARG_SYMBOL] === true && Array.isArray(val.args),
  );
}

export function makeBatch(items) {
  return { [BATCH_SYMBOL]: true, items };
}

export function isBatch(val) {
  return Boolean(
    val && typeof val === "object" && val[BATCH_SYMBOL] === true && Array.isArray(val.items),
  );
}

/**
 * Generic invoker supporting single-argument, multi-argument, and batched inputs.
 */
export function invokeSynthesized(fn, inp) {
  if (isBatch(inp)) {
    const items = inp.items;
    let last;
    for (let i = 0; i < items.length; i++) {
      last = invokeSynthesized(fn, items[i]);
      if (last && typeof last.then === "function") {
        return (async () => {
          let res = await last;
          for (let j = i + 1; j < items.length; j++) {
            res = await invokeSynthesized(fn, items[j]);
          }
          return res;
        })();
      }
    }
    return last;
  }
  if (isMultiArg(inp)) {
    return fn(...inp.args);
  }
  return fn(inp);
}

// ---------------------------------------------------------------------------
// 1. TypeScript AST / Type Inference
// ---------------------------------------------------------------------------

function collectTypeDeclarations(sf) {
  const interfaces = new Map();
  const typeAliases = new Map();
  const classes = new Map();
  const enums = new Map();
  const zodSchemas = new Map();
  const constStringArrays = new Map();

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt)) {
      const name = stmt.name.text;
      if (!interfaces.has(name)) interfaces.set(name, []);
      interfaces.get(name).push(stmt);
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      if (!classes.has(name)) classes.set(name, stmt);
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      typeAliases.set(stmt.name.text, stmt.type);
    } else if (ts.isEnumDeclaration(stmt)) {
      const vals = [];
      let nextNum = 0;
      for (const m of stmt.members) {
        if (m.initializer) {
          if (ts.isStringLiteral(m.initializer)) {
            vals.push(m.initializer.text);
          } else if (ts.isNumericLiteral(m.initializer)) {
            nextNum = Number(m.initializer.text);
            vals.push(nextNum++);
          } else {
            vals.push(nextNum++);
          }
        } else {
          vals.push(nextNum++);
        }
      }
      enums.set(stmt.name.text, vals);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          const varName = decl.name.text;
          let init = decl.initializer;
          while (
            ts.isAsExpression(init) ||
            ts.isSatisfiesExpression(init) ||
            ts.isParenthesizedExpression(init)
          ) {
            init = init.expression;
          }
          if (ts.isArrayLiteralExpression(init)) {
            const strVals = [];
            let allStr = init.elements.length > 0;
            for (const el of init.elements) {
              if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) {
                strVals.push(el.text);
              } else {
                allStr = false;
                break;
              }
            }
            if (allStr) constStringArrays.set(varName, strVals);
          }
          zodSchemas.set(varName, { init: decl.initializer, sf });
        }
      }
    }
  }

  return { interfaces, typeAliases, classes, enums, zodSchemas, constStringArrays };
}

function unwrapExpr(expr) {
  let cur = expr;
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function extractStringArrayFromExpr(expr, decls) {
  const e = unwrapExpr(expr);
  if (!e) return null;
  if (ts.isArrayLiteralExpression(e)) {
    const vals = [];
    for (const el of e.elements) {
      const u = unwrapExpr(el);
      if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) {
        vals.push(u.text);
      }
    }
    return vals.length > 0 ? vals : null;
  }
  if (ts.isIdentifier(e) && decls.constStringArrays?.has(e.text)) {
    return decls.constStringArrays.get(e.text);
  }
  return null;
}

function extractZodObjectLiteralProps(expr, decls, sf, seen, targetProps) {
  const e = unwrapExpr(expr);
  if (!e) return;
  if (ts.isIdentifier(e)) {
    const entry = decls.zodSchemas?.get(e.text);
    if (entry && !seen.has(`zodobj:${e.text}`)) {
      const nextSeen = new Set(seen);
      nextSeen.add(`zodobj:${e.text}`);
      extractZodObjectLiteralProps(entry.init, decls, entry.sf, nextSeen, targetProps);
    }
    return;
  }
  if (!ts.isObjectLiteralExpression(e)) return;
  for (const prop of e.properties) {
    if (ts.isSpreadAssignment(prop)) {
      extractZodObjectLiteralProps(prop.expression, decls, sf, seen, targetProps);
    } else if (ts.isPropertyAssignment(prop)) {
      const propName = getPropertyNameText(prop.name);
      if (!propName) continue;
      const sub = zodExprToSchema(prop.initializer, decls, sf, seen);
      targetProps[propName] = { schema: sub, optional: Boolean(sub.optional) };
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      const propName = prop.name.text;
      const sub = zodExprToSchema(prop.name, decls, sf, seen);
      targetProps[propName] = { schema: sub, optional: Boolean(sub.optional) };
    }
  }
}

function zodExprToSchema(expr, decls, sf, seen = new Set()) {
  const e = unwrapExpr(expr);
  if (!e) return { kind: "unknown" };

  if (ts.isIdentifier(e)) {
    const name = e.text;
    if (seen.has(`zod:${name}`)) return { kind: "recursive-ref", name };
    const entry = decls.zodSchemas?.get(name);
    if (entry) {
      const nextSeen = new Set(seen);
      nextSeen.add(`zod:${name}`);
      return zodExprToSchema(entry.init, decls, entry.sf, nextSeen);
    }
    return { kind: "unknown" };
  }

  if (ts.isObjectLiteralExpression(e)) {
    const props = {};
    extractZodObjectLiteralProps(e, decls, sf, seen, props);
    return { kind: "object", props };
  }

  if (!ts.isCallExpression(e)) return { kind: "unknown" };

  const callee = e.expression;
  const args = e.arguments ?? [];

  // Direct functional schema combinators (Valibot / TypeBox-like / Chord: obj(), arr(), str(), int(), opt(), lit(), tuple(), union(), oneOf(), ...)
  if (ts.isIdentifier(callee)) {
    const fn = callee.text;
    switch (fn) {
      case "str":
      case "string":
        return { kind: "string" };
      case "int":
      case "num":
      case "number":
      case "integer":
        return { kind: "number" };
      case "bool":
      case "boolean":
        return { kind: "boolean" };
      case "date":
        return { kind: "date" };
      case "nullish":
        return { ...zodExprToSchema(args[0], decls, sf, seen), optional: true, nullable: true };
      case "opt":
      case "optional":
        return { ...zodExprToSchema(args[0], decls, sf, seen), optional: true };
      case "nullable":
        return { ...zodExprToSchema(args[0], decls, sf, seen), nullable: true };
      case "lit":
      case "literal": {
        const a0 = unwrapExpr(args[0]);
        if (a0 && (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0))) {
          return { kind: "literal", value: a0.text, valueType: "string" };
        }
        if (a0 && ts.isNumericLiteral(a0)) {
          return { kind: "literal", value: Number(a0.text), valueType: "number" };
        }
        if (a0 && a0.kind === ts.SyntaxKind.TrueKeyword) {
          return { kind: "literal", value: true, valueType: "boolean" };
        }
        if (a0 && a0.kind === ts.SyntaxKind.FalseKeyword) {
          return { kind: "literal", value: false, valueType: "boolean" };
        }
        return { kind: "unknown" };
      }
      case "oneOf":
      case "picklist": {
        const vals = extractStringArrayFromExpr(args[0], decls);
        if (vals && vals.length > 0) {
          return {
            kind: "union",
            literals: vals,
            members: vals.map((v) => ({ kind: "literal", value: v, valueType: "string" })),
            optional: false,
            nullable: false,
          };
        }
        return { kind: "string" };
      }
      case "arr":
      case "array":
        return { kind: "array", element: zodExprToSchema(args[0], decls, sf, seen) };
      case "tuple": {
        const a0 = unwrapExpr(args[0]);
        if (a0 && ts.isArrayLiteralExpression(a0)) {
          return {
            kind: "tuple",
            elements: a0.elements.map((el) => zodExprToSchema(el, decls, sf, seen)),
          };
        }
        return { kind: "array", element: { kind: "unknown" } };
      }
      case "obj":
      case "object":
      case "strictObject":
      case "looseObject": {
        const props = {};
        extractZodObjectLiteralProps(args[0], decls, sf, seen, props);
        return { kind: "object", props };
      }
      case "union": {
        const a0 = unwrapExpr(args[0]);
        if (a0 && ts.isArrayLiteralExpression(a0)) {
          const members = a0.elements.map((el) => zodExprToSchema(el, decls, sf, seen));
          const literals = members.filter((m) => m.kind === "literal").map((m) => m.value);
          return { kind: "union", members, literals, optional: false, nullable: false };
        }
        return { kind: "unknown" };
      }
      case "rec":
      case "record":
        if (args.length >= 2) {
          return {
            kind: "record",
            key: zodExprToSchema(args[0], decls, sf, seen),
            value: zodExprToSchema(args[1], decls, sf, seen),
          };
        }
        return {
          kind: "record",
          key: { kind: "string" },
          value: zodExprToSchema(args[0], decls, sf, seen),
        };
      case "json":
      case "unknown":
      case "any":
        return { kind: "unknown" };
      default:
        return { kind: "unknown" };
    }
  }

  if (!ts.isPropertyAccessExpression(callee)) return { kind: "unknown" };
  const method = callee.name.text;
  const receiver = unwrapExpr(callee.expression);

  // Direct `z.<method>(...)`, `v.<method>(...)`, or `Type.<Method>(...)` call
  if (
    ts.isIdentifier(receiver) &&
    (receiver.text === "z" ||
      receiver.text === "zod" ||
      receiver.text === "v" ||
      receiver.text === "Type")
  ) {
    const lowerMethod = method.charAt(0).toLowerCase() + method.slice(1);
    switch (lowerMethod) {
      case "string":
        return { kind: "string" };
      case "number":
        return { kind: "number" };
      case "boolean":
        return { kind: "boolean" };
      case "bigint":
        return { kind: "bigint" };
      case "date":
        return { kind: "date" };
      case "null":
        return { kind: "null" };
      case "undefined":
      case "void":
        return { kind: "undefined" };
      case "any":
      case "unknown":
        return { kind: "unknown" };
      case "literal": {
        const a0 = unwrapExpr(args[0]);
        if (a0 && (ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0))) {
          return { kind: "literal", value: a0.text, valueType: "string" };
        }
        if (a0 && ts.isNumericLiteral(a0)) {
          return { kind: "literal", value: Number(a0.text), valueType: "number" };
        }
        if (a0 && a0.kind === ts.SyntaxKind.TrueKeyword) {
          return { kind: "literal", value: true, valueType: "boolean" };
        }
        if (a0 && a0.kind === ts.SyntaxKind.FalseKeyword) {
          return { kind: "literal", value: false, valueType: "boolean" };
        }
        return { kind: "unknown" };
      }
      case "enum": {
        const vals = extractStringArrayFromExpr(args[0], decls);
        if (vals && vals.length > 0) {
          return {
            kind: "union",
            literals: vals,
            members: vals.map((v) => ({ kind: "literal", value: v, valueType: "string" })),
            optional: false,
            nullable: false,
          };
        }
        return { kind: "string" };
      }
      case "nativeEnum": {
        const a0 = unwrapExpr(args[0]);
        if (a0 && ts.isIdentifier(a0) && decls.enums?.has(a0.text)) {
          const vals = decls.enums.get(a0.text);
          return {
            kind: "union",
            literals: vals,
            members: vals.map((v) => ({ kind: "literal", value: v, valueType: typeof v })),
            optional: false,
            nullable: false,
          };
        }
        return { kind: "string" };
      }
      case "array":
        return {
          kind: "array",
          element: zodExprToSchema(args[0], decls, sf, seen),
        };
      case "tuple": {
        const a0 = unwrapExpr(args[0]);
        if (a0 && ts.isArrayLiteralExpression(a0)) {
          return {
            kind: "tuple",
            elements: a0.elements.map((el) => zodExprToSchema(el, decls, sf, seen)),
          };
        }
        return { kind: "array", element: { kind: "unknown" } };
      }
      case "record":
        if (args.length >= 2) {
          return {
            kind: "record",
            key: zodExprToSchema(args[0], decls, sf, seen),
            value: zodExprToSchema(args[1], decls, sf, seen),
          };
        }
        return {
          kind: "record",
          key: { kind: "string" },
          value: zodExprToSchema(args[0], decls, sf, seen),
        };
      case "map":
        return {
          kind: "map",
          key: zodExprToSchema(args[0], decls, sf, seen),
          value: zodExprToSchema(args[1], decls, sf, seen),
        };
      case "set":
        return {
          kind: "set",
          element: zodExprToSchema(args[0], decls, sf, seen),
        };
      case "object":
      case "strictObject":
      case "looseObject": {
        const props = {};
        extractZodObjectLiteralProps(args[0], decls, sf, seen, props);
        return { kind: "object", props };
      }
      case "union": {
        const a0 = unwrapExpr(args[0]);
        if (a0 && ts.isArrayLiteralExpression(a0)) {
          const members = a0.elements.map((el) => zodExprToSchema(el, decls, sf, seen));
          const literals = members.filter((m) => m.kind === "literal").map((m) => m.value);
          return { kind: "union", members, literals, optional: false, nullable: false };
        }
        return { kind: "unknown" };
      }
      case "discriminatedUnion": {
        const a1 = unwrapExpr(args[1]);
        if (a1 && ts.isArrayLiteralExpression(a1)) {
          const members = a1.elements.map((el) => zodExprToSchema(el, decls, sf, seen));
          return { kind: "union", members, literals: [], optional: false, nullable: false };
        }
        return { kind: "unknown" };
      }
      case "intersection": {
        const left = zodExprToSchema(args[0], decls, sf, seen);
        const right = zodExprToSchema(args[1], decls, sf, seen);
        if (left.kind === "object" && right.kind === "object") {
          return { kind: "object", props: { ...left.props, ...right.props } };
        }
        return left.kind !== "unknown" ? left : right;
      }
      case "lazy":
        return { kind: "recursive-ref" };
      case "custom":
      case "instanceof":
        return { kind: "unknown" };
      default:
        return { kind: "unknown" };
    }
  }

  // Chained method call on another Zod expression (e.g. `z.string().min(1).optional()`, `BaseSchema.extend({...})`)
  const base = zodExprToSchema(receiver, decls, sf, seen);
  switch (method) {
    case "optional":
    case "default":
    case "catch":
      return { ...base, optional: true };
    case "nullable":
      return { ...base, nullable: true };
    case "nullish":
      return { ...base, optional: true, nullable: true };
    case "partial":
      if (base.kind === "object") {
        const props = {};
        for (const [k, v] of Object.entries(base.props ?? {})) {
          props[k] = { ...v, optional: true };
        }
        return { ...base, props };
      }
      return base;
    case "required":
      if (base.kind === "object") {
        const props = {};
        for (const [k, v] of Object.entries(base.props ?? {})) {
          props[k] = { ...v, optional: false };
        }
        return { ...base, props };
      }
      return base;
    case "extend": {
      const a0 = unwrapExpr(args[0]);
      if (base.kind === "object" && a0 && ts.isObjectLiteralExpression(a0)) {
        const props = { ...base.props };
        for (const prop of a0.properties) {
          if (ts.isPropertyAssignment(prop)) {
            const propName = getPropertyNameText(prop.name);
            if (!propName) continue;
            const sub = zodExprToSchema(prop.initializer, decls, sf, seen);
            props[propName] = { schema: sub, optional: Boolean(sub.optional) };
          }
        }
        return { ...base, props };
      }
      return base;
    }
    case "merge": {
      const other = zodExprToSchema(args[0], decls, sf, seen);
      if (base.kind === "object" && other.kind === "object") {
        return { ...base, props: { ...base.props, ...other.props } };
      }
      return base;
    }
    case "pick":
    case "omit": {
      const a0 = unwrapExpr(args[0]);
      if (base.kind === "object" && a0 && ts.isObjectLiteralExpression(a0)) {
        const keys = new Set();
        for (const prop of a0.properties) {
          if (ts.isPropertyAssignment(prop)) {
            const k = getPropertyNameText(prop.name);
            if (k && prop.initializer.kind === ts.SyntaxKind.TrueKeyword) keys.add(k);
          }
        }
        const props = {};
        for (const [k, v] of Object.entries(base.props ?? {})) {
          if (method === "pick" ? keys.has(k) : !keys.has(k)) props[k] = v;
        }
        return { ...base, props };
      }
      return base;
    }
    default:
      // Validation/refinement/transform/metadata chains (.min, .max, .int, .refine, .readonly, .describe, etc.)
      return base;
  }
}

function extractReactFcPropsType(typeNode, sf) {
  if (!typeNode) return null;
  let node = typeNode;
  while (ts.isParenthesizedTypeNode(node)) node = node.type;
  if (!ts.isTypeReferenceNode(node)) return null;
  const rawName = ts.isIdentifier(node.typeName) ? node.typeName.text : node.typeName.getText(sf);
  const shortName = rawName.includes(".") ? rawName.split(".").pop() : rawName;
  if (
    shortName === "FC" ||
    shortName === "FunctionComponent" ||
    shortName === "VFC" ||
    shortName === "NamedExoticComponent" ||
    shortName === "ExoticComponent"
  ) {
    return node.typeArguments?.[0] ?? null;
  }
  if (shortName === "ForwardRefExoticComponent" || shortName === "MemoExoticComponent") {
    return node.typeArguments?.[0] ?? null;
  }
  return null;
}

function unwrapReactComponentCall(expr, sf, seenNames = new Set()) {
  if (!expr) return { fnNode: null, propsTypeNode: null, refIdentifier: null };
  if (ts.isParenthesizedExpression(expr)) {
    return unwrapReactComponentCall(expr.expression, sf, seenNames);
  }
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
    return { fnNode: expr, propsTypeNode: null, refIdentifier: null };
  }
  if (ts.isCallExpression(expr)) {
    const callee = expr.expression;
    let calleeName = null;
    if (ts.isIdentifier(callee)) {
      calleeName = callee.text;
    } else if (ts.isPropertyAccessExpression(callee)) {
      calleeName = callee.name.text;
    }
    if (calleeName === "memo" || calleeName === "forwardRef") {
      const inner = expr.arguments?.[0];
      let callPropsType = null;
      if (calleeName === "forwardRef" && expr.typeArguments && expr.typeArguments.length >= 2) {
        callPropsType = expr.typeArguments[1];
      } else if (calleeName === "memo" && expr.typeArguments && expr.typeArguments.length >= 1) {
        callPropsType = expr.typeArguments[0];
      }
      if (inner) {
        if (ts.isIdentifier(inner)) {
          return { fnNode: null, propsTypeNode: callPropsType, refIdentifier: inner.text };
        }
        const sub = unwrapReactComponentCall(inner, sf, seenNames);
        return {
          fnNode: sub.fnNode,
          propsTypeNode: sub.propsTypeNode ?? callPropsType,
          refIdentifier: sub.refIdentifier,
        };
      }
    }
  }
  return { fnNode: null, propsTypeNode: null, refIdentifier: null };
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

function findTargetFunctionInfo(sf, exportName, seenNames = new Set()) {
  if (seenNames.has(exportName)) return { fnNode: null, propsTypeNode: null };
  seenNames.add(exportName);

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
            return { fnNode: findObjectLiteralMember(objLit, memberName), propsTypeNode: null };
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
              return { fnNode: findObjectLiteralMember(objLit, memberName), propsTypeNode: null };
            }
          }
        }
      }
      if (!classNode) continue;
      for (const member of classNode.members) {
        if (memberName === "constructor") {
          if (ts.isConstructorDeclaration(member) && member.body) {
            return { fnNode: member, propsTypeNode: null };
          }
        } else if (
          ts.isMethodDeclaration(member) &&
          member.body &&
          getPropertyNameText(member.name) === memberName
        ) {
          return { fnNode: member, propsTypeNode: null };
        }
      }
      return { fnNode: null, propsTypeNode: null };
    }
    return { fnNode: null, propsTypeNode: null };
  }

  for (const stmt of sf.statements) {
    if (exportName === "default") {
      if (
        ts.isFunctionDeclaration(stmt) &&
        stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
      ) {
        return { fnNode: stmt, propsTypeNode: null };
      }
      if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
        if (ts.isIdentifier(stmt.expression)) {
          return findTargetFunctionInfo(sf, stmt.expression.text, seenNames);
        }
        const unwrapped = unwrapReactComponentCall(stmt.expression, sf, seenNames);
        if (unwrapped.fnNode) {
          return { fnNode: unwrapped.fnNode, propsTypeNode: unwrapped.propsTypeNode };
        }
        if (unwrapped.refIdentifier) {
          const inner = findTargetFunctionInfo(sf, unwrapped.refIdentifier, seenNames);
          return {
            fnNode: inner.fnNode,
            propsTypeNode: unwrapped.propsTypeNode ?? inner.propsTypeNode,
          };
        }
      }
    }

    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === exportName) {
      return { fnNode: stmt, propsTypeNode: null };
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === exportName && decl.initializer) {
          const declPropsType = extractReactFcPropsType(decl.type, sf);
          const unwrapped = unwrapReactComponentCall(decl.initializer, sf, seenNames);
          if (unwrapped.fnNode) {
            return {
              fnNode: unwrapped.fnNode,
              propsTypeNode: declPropsType ?? unwrapped.propsTypeNode,
            };
          }
          if (unwrapped.refIdentifier) {
            const inner = findTargetFunctionInfo(sf, unwrapped.refIdentifier, seenNames);
            return {
              fnNode: inner.fnNode,
              propsTypeNode: declPropsType ?? unwrapped.propsTypeNode ?? inner.propsTypeNode,
            };
          }
        }
      }
    }
  }
  return { fnNode: null, propsTypeNode: null };
}

function findTargetFunctionNode(sf, exportName) {
  return findTargetFunctionInfo(sf, exportName).fnNode;
}

function getPropertyNameText(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode)) return nameNode.text;
  if (ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) return nameNode.text;
  return null;
}

function extractLiteralKeys(typeNode, sf) {
  const keys = new Set();
  if (!typeNode) return keys;
  if (ts.isLiteralTypeNode(typeNode) && ts.isStringLiteral(typeNode.literal)) {
    keys.add(typeNode.literal.text);
  } else if (ts.isUnionTypeNode(typeNode)) {
    for (const t of typeNode.types) {
      for (const k of extractLiteralKeys(t, sf)) keys.add(k);
    }
  }
  return keys;
}

function unwrapPromiseTypeNode(typeNode, sf) {
  if (!typeNode) return { isPromise: false, innerType: null };
  let node = typeNode;
  while (ts.isParenthesizedTypeNode(node)) node = node.type;

  if (ts.isTypeReferenceNode(node)) {
    const typeName = ts.isIdentifier(node.typeName)
      ? node.typeName.text
      : node.typeName.getText(sf);
    if (typeName === "Promise" || typeName === "PromiseLike") {
      return { isPromise: true, innerType: node.typeArguments?.[0] ?? null };
    }
  }
  if (ts.isUnionTypeNode(node)) {
    for (const member of node.types) {
      const unwrapped = unwrapPromiseTypeNode(member, sf);
      if (unwrapped.isPromise) return unwrapped;
    }
  }
  return { isPromise: false, innerType: null };
}

function isNonPublicClassMember(member) {
  if (member.name && ts.isPrivateIdentifier(member.name)) return true;
  const mods = member.modifiers;
  if (!mods) return false;
  return mods.some(
    (m) =>
      m.kind === ts.SyntaxKind.PrivateKeyword ||
      m.kind === ts.SyntaxKind.ProtectedKeyword ||
      m.kind === ts.SyntaxKind.StaticKeyword,
  );
}

function collectMembersIntoSchema(
  members,
  decls,
  sf,
  seen,
  { name = null, props = {}, asyncMethods = [], syncMethods = [] } = {},
) {
  let hasCallSignature = false;
  let callSignatureReturn = null;
  let hasConstructSignature = false;
  let constructSignatureReturn = null;
  for (const member of members) {
    // Constructor parameter properties (`public readonly foo: T`) are public instance fields
    // even when the constructor itself is `private` or `protected` (factory-instantiated classes).
    if (ts.isConstructorDeclaration(member)) {
      for (const param of member.parameters) {
        if (!ts.isIdentifier(param.name)) continue;
        const mods = param.modifiers ?? [];
        const isPublicProp = mods.some(
          (m) => m.kind === ts.SyntaxKind.PublicKeyword || m.kind === ts.SyntaxKind.ReadonlyKeyword,
        );
        const isPrivateOrProtected = mods.some(
          (m) =>
            m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword,
        );
        if (!isPublicProp || isPrivateOrProtected) continue;
        props[param.name.text] = {
          schema: param.type ? typeNodeToSchema(param.type, decls, sf, seen) : { kind: "unknown" },
          optional: Boolean(param.questionToken),
        };
      }
      continue;
    }
    if (isNonPublicClassMember(member)) continue;
    if (ts.isCallSignatureDeclaration(member)) {
      hasCallSignature = true;
      if (!callSignatureReturn) {
        callSignatureReturn = member.type
          ? typeNodeToSchema(member.type, decls, sf, seen)
          : { kind: "undefined" };
      }
      continue;
    }
    if (ts.isConstructSignatureDeclaration(member)) {
      hasConstructSignature = true;
      if (!constructSignatureReturn) {
        constructSignatureReturn = member.type
          ? typeNodeToSchema(member.type, decls, sf, seen)
          : { kind: "object", props: {} };
      }
      continue;
    }
    if (ts.isMethodSignature(member) || ts.isMethodDeclaration(member)) {
      const methodName = getPropertyNameText(member.name);
      if (!methodName) continue;
      const isAsyncMod = Boolean(
        member.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
      );
      const prom = unwrapPromiseTypeNode(member.type, sf);
      if (prom.isPromise || isAsyncMod) {
        asyncMethods.push({
          name: methodName,
          optional: Boolean(member.questionToken),
          returnSchema: prom.innerType
            ? typeNodeToSchema(prom.innerType, decls, sf, seen)
            : member.type && !prom.isPromise
              ? typeNodeToSchema(member.type, decls, sf, seen)
              : { kind: "unknown" },
        });
      } else {
        const retSchema = member.type
          ? typeNodeToSchema(member.type, decls, sf, seen)
          : { kind: "undefined" };
        syncMethods.push({
          name: methodName,
          optional: Boolean(member.questionToken),
          returnSchema: retSchema,
        });
        props[methodName] = {
          schema: { kind: "function", returnSchema: retSchema },
          optional: Boolean(member.questionToken),
        };
      }
      continue;
    }
    if (ts.isGetAccessorDeclaration(member)) {
      const propName = getPropertyNameText(member.name);
      if (!propName) continue;
      props[propName] = {
        schema: member.type ? typeNodeToSchema(member.type, decls, sf, seen) : { kind: "unknown" },
        optional: false,
      };
      continue;
    }
    if (ts.isPropertySignature(member) || ts.isPropertyDeclaration(member)) {
      const propName = getPropertyNameText(member.name);
      if (!propName) continue;
      let propType = member.type;
      while (propType && ts.isParenthesizedTypeNode(propType)) propType = propType.type;
      // Handle `readonly fn?: (...) => Promise<T>` or `fn: ((...) => Promise<T>) | undefined`
      let fnNode = null;
      if (propType && ts.isFunctionTypeNode(propType)) {
        fnNode = propType;
      } else if (propType && ts.isUnionTypeNode(propType)) {
        fnNode = propType.types.find((t) => ts.isFunctionTypeNode(t)) ?? null;
      }
      if (fnNode) {
        const prom = unwrapPromiseTypeNode(fnNode.type, sf);
        if (prom.isPromise) {
          asyncMethods.push({
            name: propName,
            optional: Boolean(member.questionToken),
            returnSchema: prom.innerType
              ? typeNodeToSchema(prom.innerType, decls, sf, seen)
              : { kind: "unknown" },
          });
        } else {
          const retSchema = fnNode.type
            ? typeNodeToSchema(fnNode.type, decls, sf, seen)
            : { kind: "undefined" };
          syncMethods.push({
            name: propName,
            optional: Boolean(member.questionToken),
            returnSchema: retSchema,
          });
          // Preserve sync callback props (e.g. React `onClick: () => void`, `onSelect: (x) => void`)
          props[propName] = {
            schema: { kind: "function", returnSchema: retSchema },
            optional: Boolean(member.questionToken),
          };
        }
        continue;
      }
      props[propName] = {
        schema: typeNodeToSchema(member.type, decls, sf, seen),
        optional: Boolean(member.questionToken),
      };
    }
  }

  if (asyncMethods.length > 0) {
    return {
      kind: "async-client",
      ...(name ? { name } : {}),
      asyncMethods,
      syncMethods,
      props,
    };
  }
  if (hasConstructSignature) {
    return {
      kind: "constructor",
      ...(name ? { name } : {}),
      props,
      instanceSchema: constructSignatureReturn ?? { kind: "object", props: {} },
    };
  }
  if (hasCallSignature && Object.keys(props).length === 0) {
    return {
      kind: "function",
      returnSchema: callSignatureReturn ?? { kind: "undefined" },
    };
  }
  return name ? { kind: "object", name, props } : { kind: "object", props };
}

function safeGetText(node, fallbackSf) {
  if (!node) return "";
  if (ts.isIdentifier(node)) return node.text;
  const nodeSf = typeof node.getSourceFile === "function" ? node.getSourceFile() : null;
  return node.getText(nodeSf ?? fallbackSf);
}

function typeNodeToSchema(typeNode, decls, sf, seen = new Set()) {
  if (!typeNode) return { kind: "unknown" };
  if (seen.size >= 6) return { kind: "unknown" };
  const activeSf =
    (typeof typeNode.getSourceFile === "function" ? typeNode.getSourceFile() : null) ?? sf;

  switch (typeNode.kind) {
    case ts.SyntaxKind.StringKeyword:
      return { kind: "string" };
    case ts.SyntaxKind.NumberKeyword:
      return { kind: "number" };
    case ts.SyntaxKind.BooleanKeyword:
      return { kind: "boolean" };
    case ts.SyntaxKind.BigIntKeyword:
      return { kind: "bigint" };
    case ts.SyntaxKind.UndefinedKeyword:
      return { kind: "undefined" };
    case ts.SyntaxKind.NullKeyword:
      return { kind: "null" };
    case ts.SyntaxKind.VoidKeyword:
      return { kind: "undefined" };
    case ts.SyntaxKind.ObjectKeyword:
      return { kind: "object", props: {}, incomplete: true };
    case ts.SyntaxKind.AnyKeyword:
    case ts.SyntaxKind.UnknownKeyword:
      return { kind: "unknown" };
    default:
      break;
  }

  if (ts.isParenthesizedTypeNode(typeNode)) {
    return typeNodeToSchema(typeNode.type, decls, sf, seen);
  }

  if (ts.isFunctionTypeNode(typeNode)) {
    return {
      kind: "function",
      returnSchema: typeNode.type
        ? typeNodeToSchema(typeNode.type, decls, sf, seen)
        : { kind: "undefined" },
    };
  }

  if (ts.isTypeOperatorNode(typeNode)) {
    // e.g. readonly T[]
    return typeNodeToSchema(typeNode.type, decls, sf, seen);
  }

  if (ts.isTypeQueryNode(typeNode)) {
    const exprName = safeGetText(typeNode.exprName, activeSf);
    const shortName = exprName.includes(".") ? exprName.split(".").pop() : exprName;
    if (shortName === "fetch") {
      return { kind: "function", isFetch: true };
    }
    if (decls.classes?.has(shortName)) {
      return { kind: "constructor" };
    }
    return { kind: "unknown" };
  }

  if (ts.isLiteralTypeNode(typeNode)) {
    const lit = typeNode.literal;
    if (ts.isStringLiteral(lit) || ts.isNoSubstitutionTemplateLiteral(lit)) {
      return { kind: "literal", value: lit.text, valueType: "string" };
    }
    if (ts.isNumericLiteral(lit)) {
      return { kind: "literal", value: Number(lit.text), valueType: "number" };
    }
    if (
      ts.isPrefixUnaryExpression(lit) &&
      lit.operator === ts.SyntaxKind.MinusToken &&
      ts.isNumericLiteral(lit.operand)
    ) {
      return { kind: "literal", value: -Number(lit.operand.text), valueType: "number" };
    }
    if (lit.kind === ts.SyntaxKind.TrueKeyword) {
      return { kind: "literal", value: true, valueType: "boolean" };
    }
    if (lit.kind === ts.SyntaxKind.FalseKeyword) {
      return { kind: "literal", value: false, valueType: "boolean" };
    }
    if (lit.kind === ts.SyntaxKind.NullKeyword) {
      return { kind: "null" };
    }
    return { kind: "unknown" };
  }

  if (ts.isArrayTypeNode(typeNode)) {
    return {
      kind: "array",
      element: typeNodeToSchema(typeNode.elementType, decls, sf, seen),
    };
  }

  if (ts.isConstructorTypeNode(typeNode)) {
    return { kind: "constructor" };
  }

  if (ts.isTupleTypeNode(typeNode)) {
    return {
      kind: "tuple",
      elements: typeNode.elements.map((el) => {
        let inner = el;
        if (ts.isNamedTupleMember(inner)) inner = inner.type;
        if (ts.isOptionalTypeNode(inner)) inner = inner.type;
        if (ts.isRestTypeNode(inner)) inner = inner.type;
        return typeNodeToSchema(inner, decls, sf, seen);
      }),
    };
  }

  if (ts.isTypeLiteralNode(typeNode)) {
    return collectMembersIntoSchema(typeNode.members, decls, sf, seen);
  }

  if (ts.isUnionTypeNode(typeNode)) {
    const members = typeNode.types.map((t) => typeNodeToSchema(t, decls, sf, seen));
    const optional = members.some((m) => m.kind === "undefined");
    const nullable = members.some((m) => m.kind === "null");
    const nonNullish = members.filter((m) => m.kind !== "undefined" && m.kind !== "null");
    const literals = nonNullish.filter((m) => m.kind === "literal").map((m) => m.value);
    if (nonNullish.length === 1 && (optional || nullable)) {
      return {
        ...nonNullish[0],
        optional: optional || nonNullish[0].optional,
        nullable: nullable || nonNullish[0].nullable,
      };
    }
    return { kind: "union", members: nonNullish, literals, optional, nullable };
  }

  if (ts.isIntersectionTypeNode(typeNode)) {
    const mergedProps = {};
    let hasObject = false;
    let incomplete = false;
    let asyncClientMember = null;
    let brandedPrimitive = null;
    for (const t of typeNode.types) {
      const sub = typeNodeToSchema(t, decls, sf, seen);
      if (
        sub.kind === "string" ||
        sub.kind === "number" ||
        sub.kind === "boolean" ||
        sub.kind === "literal"
      ) {
        brandedPrimitive = sub;
      } else if (sub.kind === "async-client") {
        if (!asyncClientMember) {
          asyncClientMember = {
            kind: "async-client",
            name: sub.name,
            asyncMethods: [...(sub.asyncMethods ?? [])],
            syncMethods: [...(sub.syncMethods ?? [])],
            props: { ...sub.props },
          };
        } else {
          asyncClientMember.name = `${asyncClientMember.name}&${sub.name}`;
          asyncClientMember.asyncMethods.push(...(sub.asyncMethods ?? []));
          asyncClientMember.syncMethods.push(...(sub.syncMethods ?? []));
          Object.assign(asyncClientMember.props, sub.props ?? {});
        }
      } else if (sub.kind === "object") {
        hasObject = true;
        if (sub.incomplete) incomplete = true;
        Object.assign(mergedProps, sub.props);
      } else if (sub.kind === "union" && Array.isArray(sub.members)) {
        const firstObj = sub.members.find((m) => m && m.kind === "object" && m.props);
        if (firstObj) {
          hasObject = true;
          if (firstObj.incomplete) incomplete = true;
          Object.assign(mergedProps, firstObj.props);
        }
      } else if (sub.kind === "external" || sub.kind === "unknown") {
        incomplete = true;
      }
    }
    if (brandedPrimitive) {
      return brandedPrimitive;
    }
    if (asyncClientMember) {
      if (hasObject) Object.assign(asyncClientMember.props, mergedProps);
      return asyncClientMember;
    }
    return hasObject
      ? { kind: "object", props: mergedProps, ...(incomplete ? { incomplete: true } : {}) }
      : { kind: "unknown" };
  }

  if (ts.isIndexedAccessTypeNode(typeNode)) {
    const objSchema = typeNodeToSchema(typeNode.objectType, decls, activeSf, seen);
    if (
      objSchema.kind === "object" &&
      ts.isLiteralTypeNode(typeNode.indexType) &&
      ts.isStringLiteral(typeNode.indexType.literal)
    ) {
      const key = typeNode.indexType.literal.text;
      if (objSchema.props[key]) return objSchema.props[key].schema;
    }
    return { kind: "external", name: safeGetText(typeNode, activeSf) };
  }

  if (ts.isTypeReferenceNode(typeNode)) {
    const typeName = safeGetText(typeNode.typeName, activeSf);
    const typeArgs = typeNode.typeArguments ?? [];

    if (
      (typeName === "z.infer" ||
        typeName === "z.output" ||
        typeName === "z.input" ||
        typeName === "Static" ||
        typeName === "Infer" ||
        typeName === "InferOutput" ||
        typeName === "InferInput" ||
        typeName === "v.InferOutput" ||
        typeName === "v.InferInput") &&
      typeArgs[0] &&
      ts.isTypeQueryNode(typeArgs[0])
    ) {
      const varName = safeGetText(typeArgs[0].exprName, activeSf);
      const shortVar = varName.includes(".") ? varName.split(".").pop() : varName;
      if (seen.has(`zod:${shortVar}`)) {
        return { kind: "recursive-ref", name: shortVar };
      }
      const entry = decls.zodSchemas?.get(shortVar);
      if (entry) {
        const nextSeen = new Set(seen);
        nextSeen.add(`zod:${shortVar}`);
        return zodExprToSchema(entry.init, decls, entry.sf, nextSeen);
      }
    }

    if (typeName === "ReturnType" && typeArgs[0] && ts.isTypeQueryNode(typeArgs[0])) {
      const fnName = safeGetText(typeArgs[0].exprName, activeSf);
      const shortFn = fnName.includes(".") ? fnName.split(".").pop() : fnName;
      if (shortFn) {
        return { kind: "external", name: shortFn };
      }
    }

    if (
      typeName === "Array" ||
      typeName === "ReadonlyArray" ||
      typeName === "Iterable" ||
      typeName === "IterableIterator" ||
      typeName === "Generator"
    ) {
      return {
        kind: "array",
        element: typeNodeToSchema(typeArgs[0], decls, sf, seen),
      };
    }
    if (
      typeName === "AsyncIterable" ||
      typeName === "AsyncIterableIterator" ||
      typeName === "AsyncGenerator"
    ) {
      return {
        kind: "async-iterable",
        element: typeNodeToSchema(typeArgs[0], decls, sf, seen),
      };
    }
    const shortTypeName = typeName.includes(".") ? typeName.split(".").pop() : typeName;
    if (
      shortTypeName === "ReactNode" ||
      shortTypeName === "ReactElement" ||
      typeName === "JSX.Element" ||
      typeName === "React.JSX.Element"
    ) {
      return { kind: "react-node" };
    }
    if (shortTypeName === "CSSProperties") {
      return { kind: "object", props: {} };
    }
    if (shortTypeName === "Promise" || shortTypeName === "PromiseLike") {
      return {
        kind: "promise",
        inner: typeNodeToSchema(typeArgs[0], decls, sf, seen),
      };
    }
    if (shortTypeName === "AbortSignal") {
      return { kind: "external", name: "AbortSignal" };
    }
    if (
      shortTypeName === "Ref" ||
      shortTypeName === "RefObject" ||
      shortTypeName === "MutableRefObject"
    ) {
      return {
        kind: "object",
        props: { current: { schema: { kind: "null" }, optional: false } },
      };
    }
    if (typeName === "Map" || typeName === "ReadonlyMap") {
      return {
        kind: "map",
        key: typeNodeToSchema(typeArgs[0], decls, sf, seen),
        value: typeNodeToSchema(typeArgs[1], decls, sf, seen),
      };
    }
    if (typeName === "Set" || typeName === "ReadonlySet") {
      return {
        kind: "set",
        element: typeNodeToSchema(typeArgs[0], decls, sf, seen),
      };
    }
    if (typeName === "Record") {
      return {
        kind: "record",
        key: typeNodeToSchema(typeArgs[0], decls, sf, seen),
        value: typeNodeToSchema(typeArgs[1], decls, sf, seen),
      };
    }
    if (
      typeName === "Readonly" ||
      typeName === "Required" ||
      typeName === "Partial" ||
      typeName === "NonNullable"
    ) {
      const inner = typeNodeToSchema(typeArgs[0], decls, sf, seen);
      if (typeName === "Partial" && inner.kind === "object") {
        const props = {};
        for (const [k, v] of Object.entries(inner.props)) {
          props[k] = { ...v, optional: true };
        }
        return { ...inner, props };
      }
      if (typeName === "NonNullable") {
        if (inner.kind === "union" && Array.isArray(inner.members)) {
          const nonNull = inner.members.filter(
            (m) => m && m.kind !== "null" && m.kind !== "undefined",
          );
          if (nonNull.length === 1) return nonNull[0];
          if (nonNull.length > 1) return { ...inner, members: nonNull, nullable: false };
        }
        return { ...inner, nullable: false, optional: false };
      }
      return inner;
    }
    if (typeName === "Pick" || typeName === "Omit") {
      const inner = typeNodeToSchema(typeArgs[0], decls, sf, seen);
      const keys = extractLiteralKeys(typeArgs[1], sf);
      if (inner.kind === "async-client") {
        const keepKey = (k) => (typeName === "Pick" ? keys.has(k) : !keys.has(k));
        const asyncMethods = (inner.asyncMethods ?? []).filter((m) => keepKey(m.name));
        const syncMethods = (inner.syncMethods ?? []).filter((m) => keepKey(m.name));
        const props = {};
        for (const [k, v] of Object.entries(inner.props ?? {})) {
          if (keepKey(k)) props[k] = v;
        }
        if (asyncMethods.length > 0) {
          return { ...inner, asyncMethods, syncMethods, props };
        }
        return { kind: "object", props };
      }
      if (inner.kind === "object") {
        const props = {};
        for (const [k, v] of Object.entries(inner.props)) {
          const keep = typeName === "Pick" ? keys.has(k) : !keys.has(k);
          if (keep) props[k] = v;
        }
        return { ...inner, props };
      }
      if (typeName === "Pick" && keys.size > 0) {
        const props = {};
        for (const k of keys) {
          props[k] = { schema: { kind: "unknown" }, optional: false };
        }
        return { kind: "object", props };
      }
      return inner;
    }

    if (seen.has(typeName)) {
      return { kind: "recursive-ref", name: typeName };
    }

    if (decls.interfaces.has(typeName)) {
      const nextSeen = new Set(seen);
      nextSeen.add(typeName);
      const props = {};
      const asyncMethods = [];
      const syncMethods = [];
      let callSignatureSchema = null;
      let incomplete = false;
      for (const iface of decls.interfaces.get(typeName)) {
        if (iface.heritageClauses) {
          for (const clause of iface.heritageClauses) {
            for (const expr of clause.types) {
              const parentName = safeGetText(expr.expression, activeSf);
              if (decls.interfaces.has(parentName) && !nextSeen.has(parentName)) {
                const parentRef = ts.factory.createTypeReferenceNode(
                  parentName,
                  expr.typeArguments,
                );
                const parentSchema = typeNodeToSchema(parentRef, decls, sf, nextSeen);
                if (parentSchema.kind === "object") {
                  if (parentSchema.incomplete) incomplete = true;
                  Object.assign(props, parentSchema.props);
                } else if (parentSchema.kind === "async-client") {
                  Object.assign(props, parentSchema.props ?? {});
                  asyncMethods.push(...(parentSchema.asyncMethods ?? []));
                  syncMethods.push(...(parentSchema.syncMethods ?? []));
                } else if (parentSchema.kind === "function" && !callSignatureSchema) {
                  callSignatureSchema = parentSchema;
                }
              } else if (
                (parentName === "Omit" ||
                  parentName === "Pick" ||
                  parentName === "Partial" ||
                  parentName === "Required" ||
                  parentName === "Readonly") &&
                expr.typeArguments?.length
              ) {
                const utilRef = ts.factory.createTypeReferenceNode(parentName, expr.typeArguments);
                const parentSchema = typeNodeToSchema(utilRef, decls, sf, nextSeen);
                if (parentSchema.kind === "object") {
                  if (parentSchema.incomplete) incomplete = true;
                  Object.assign(props, parentSchema.props);
                } else {
                  incomplete = true;
                }
              } else if (!nextSeen.has(parentName)) {
                incomplete = true;
              }
            }
          }
        }
        const memberSchema = collectMembersIntoSchema(iface.members, decls, sf, nextSeen, {
          name: typeName,
          props,
          asyncMethods,
          syncMethods,
        });
        if (memberSchema.kind === "function" && !callSignatureSchema) {
          callSignatureSchema = memberSchema;
        }
      }
      if (asyncMethods.length > 0) {
        return { kind: "async-client", name: typeName, asyncMethods, syncMethods, props };
      }
      if (callSignatureSchema && Object.keys(props).length === 0) {
        return callSignatureSchema;
      }
      return { kind: "object", name: typeName, props, ...(incomplete ? { incomplete: true } : {}) };
    }

    if (decls.classes?.has(typeName)) {
      const nextSeen = new Set(seen);
      nextSeen.add(typeName);
      const cls = decls.classes.get(typeName);
      const props = {};
      const asyncMethods = [];
      const syncMethods = [];
      if (cls.heritageClauses) {
        for (const clause of cls.heritageClauses) {
          for (const expr of clause.types) {
            const parentName = safeGetText(expr.expression, activeSf);
            if (
              (decls.classes.has(parentName) || decls.interfaces.has(parentName)) &&
              !nextSeen.has(parentName)
            ) {
              const parentRef = ts.factory.createTypeReferenceNode(parentName);
              const parentSchema = typeNodeToSchema(parentRef, decls, sf, nextSeen);
              if (parentSchema.kind === "object") {
                Object.assign(props, parentSchema.props);
              } else if (parentSchema.kind === "async-client") {
                Object.assign(props, parentSchema.props ?? {});
                asyncMethods.push(...(parentSchema.asyncMethods ?? []));
                syncMethods.push(...(parentSchema.syncMethods ?? []));
              }
            }
          }
        }
      }
      collectMembersIntoSchema(cls.members, decls, sf, nextSeen, {
        name: typeName,
        props,
        asyncMethods,
        syncMethods,
      });
      if (asyncMethods.length > 0) {
        return { kind: "async-client", name: typeName, asyncMethods, syncMethods, props };
      }
      return { kind: "object", name: typeName, props };
    }

    if (decls.typeAliases.has(typeName)) {
      const nextSeen = new Set(seen);
      nextSeen.add(typeName);
      const aliased = typeNodeToSchema(decls.typeAliases.get(typeName), decls, sf, nextSeen);
      if (aliased.kind === "unknown") {
        return { kind: "external", name: typeName };
      }
      return aliased;
    }

    if (decls.enums.has(typeName)) {
      const vals = decls.enums.get(typeName);
      return {
        kind: "union",
        literals: vals,
        members: vals.map((v) => ({ kind: "literal", value: v, valueType: typeof v })),
        optional: false,
        nullable: false,
      };
    }

    return { kind: "external", name: typeName };
  }

  if (ts.isMappedTypeNode(typeNode)) {
    const constraint = typeNode.typeParameter?.constraint;
    const valSchema = typeNode.type
      ? typeNodeToSchema(typeNode.type, decls, sf, seen)
      : { kind: "unknown" };
    if (
      constraint &&
      ts.isTypeOperatorNode(constraint) &&
      constraint.operator === ts.SyntaxKind.KeyOfKeyword
    ) {
      const target = typeNodeToSchema(constraint.type, decls, sf, seen);
      if (target && (target.kind === "object" || target.kind === "async-client") && target.props) {
        const props = {};
        const isIdentityLookup = Boolean(
          typeNode.type && ts.isIndexedAccessTypeNode(typeNode.type),
        );
        for (const [k, entry] of Object.entries(target.props)) {
          props[k] = {
            schema:
              isIdentityLookup && entry?.schema && entry.schema.kind !== "unknown"
                ? entry.schema
                : valSchema,
            optional: Boolean(typeNode.questionToken) || Boolean(entry?.optional),
          };
        }
        return { kind: "object", props };
      }
    }
    if (constraint) {
      const cSchema = typeNodeToSchema(constraint, decls, sf, seen);
      if (
        cSchema.kind === "union" &&
        Array.isArray(cSchema.literals) &&
        cSchema.literals.length > 0
      ) {
        const props = {};
        for (const lit of cSchema.literals) {
          if (typeof lit === "string") {
            props[lit] = { schema: valSchema, optional: Boolean(typeNode.questionToken) };
          }
        }
        return { kind: "object", props };
      }
    }
    return { kind: "record", key: { kind: "string" }, value: valSchema };
  }

  return { kind: "unknown" };
}

const NON_CLIENT_EXTERNAL_TYPES = new Set([
  "Date",
  "RegExp",
  "URL",
  "URLSearchParams",
  "Error",
  "TypeError",
  "RangeError",
  "AbortSignal",
  "AbortController",
  "Buffer",
  "Uint8Array",
  "Int8Array",
  "Int16Array",
  "Int32Array",
  "Uint16Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "ArrayBuffer",
  "DataView",
  "Promise",
  "PromiseLike",
  "Headers",
  "Request",
  "Response",
  "FormData",
  "Blob",
  "File",
  "ReadableStream",
  "WritableStream",
  "Event",
  "EventTarget",
  "Element",
  "HTMLElement",
  "Node",
  "Window",
  "Document",
]);

const EXTERNAL_SDK_CLIENT_RE =
  /(?:Api|API|Client|Connection|Conn|Pool|Db|DB|Database|Store|Repo|Repository|Service|Sdk|SDK|Session|Driver|Adapter|Octokit|Prisma|Redis|Knex|Mongo|Dynamo|Bucket|Queue|Transport|Channel|Provider|Manager|Namespace|Fetcher|Stub|Binding|Host|Self|Tx|Transaction|Browser|Page|Rules|Context|Registry|Runner|Engine|Runtime|Handle|Control|Controller|Clock|World|Caches|Cache|CacheOf|Table|Source|Ref|Policy|Reads|ReadOf|Writes|WriteOf|StoreOf|Index|Reader|Writer|Watcher|Watchable|Observable|Subject|Subscribable|Emitter|Bus|Router|Server|Worker|Scheduler|Cursor|Stream)$|^(?:cache|create|open)[A-Z]/;
const CLOUD_BINDING_TYPE_RE =
  /^(?:R2Bucket|KVNamespace|D1Database|DurableObjectNamespace|DurableObjectStub|Fetcher|AssetHandler|AnalyticsEngineDataset|Hyperdrive|VectorizeIndex|SendEmail)$/;
const SYNC_DB_TYPE_RE =
  /^(?:DbConnection|DbQueryConnection|Drizzle.*|BetterSQLite.*|SqliteDatabase|Database|Transaction)$/i;
const LOGGER_TYPE_RE = /^(?:Logger|Log|PinoLogger|ConsolaInstance|.*Logger)$/;
const CONFIG_TYPE_RE = /^(?:Config|RootConfigService|ConfigService|ConfigReader|AppConfig)$/;
const DB_PARAM_NAME_RE = /^(?:db|tx|conn|connection|store)$/i;
const LOGGER_PARAM_NAME_RE = /^(?:logger|log)$/i;
const FLUENT_DB_METHOD_RE = /^(?:select|insert|update|delete|transaction)$/;

function rootIdentifierOfExpr(expr) {
  let cur = expr;
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    cur = cur.expression;
  }
  return ts.isIdentifier(cur) ? cur.text : null;
}

function collectBodyHints(sf, fnNode, paramNames) {
  const paramSet = new Set(paramNames);
  const hints = new Map();
  const ensure = (name) => {
    if (!hints.has(name)) {
      hints.set(name, {
        literals: new Set(),
        methods: new Set(),
        props: new Set(),
        regexes: new Set(),
        calledAsFunction: false,
      });
    }
    return hints.get(name);
  };

  function visit(node) {
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      const isEq =
        op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        op === ts.SyntaxKind.EqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsToken;
      if (isEq) {
        if (ts.isIdentifier(node.left) && paramSet.has(node.left.text)) {
          if (ts.isStringLiteral(node.right)) ensure(node.left.text).literals.add(node.right.text);
          if (ts.isNumericLiteral(node.right))
            ensure(node.left.text).literals.add(Number(node.right.text));
        } else if (ts.isIdentifier(node.right) && paramSet.has(node.right.text)) {
          if (ts.isStringLiteral(node.left)) ensure(node.right.text).literals.add(node.left.text);
          if (ts.isNumericLiteral(node.left))
            ensure(node.right.text).literals.add(Number(node.left.text));
        }
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (paramSet.has(node.expression.text)) {
        ensure(node.expression.text).calledAsFunction = true;
      }
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const rootName = rootIdentifierOfExpr(node.expression.expression);
      const method = node.expression.name.text;
      if (rootName && paramSet.has(rootName)) {
        const h = ensure(rootName);
        h.methods.add(method);
        for (const arg of node.arguments) {
          if (ts.isStringLiteral(arg)) h.literals.add(arg.text);
          if (ts.isRegularExpressionLiteral(arg)) h.regexes.add(arg.text);
        }
      }
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
      if (paramSet.has(node.expression.text)) {
        ensure(node.expression.text).props.add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  }

  if (fnNode) visit(fnNode);
  return hints;
}

function scriptKindForFile(filename) {
  if (filename.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filename.endsWith(".ts") || filename.endsWith(".mts") || filename.endsWith(".cts")) {
    return ts.ScriptKind.TS;
  }
  if (filename.endsWith(".jsx")) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

/**
 * Parse a JS/TS/TSX source file and infer parameter schemas for `exportName`.
 */
export function inferParameterSchemas(
  sourceText,
  filename = "target.ts",
  exportName,
  { extraTypeSources = [] } = {},
) {
  const sf = ts.createSourceFile(
    filename,
    sourceText,
    ts.ScriptTarget.ES2022,
    true,
    scriptKindForFile(filename),
  );

  const decls = collectTypeDeclarations(sf);
  for (const extra of extraTypeSources) {
    if (!extra?.sourceText) continue;
    const extraFile = extra.filename ?? "imported.ts";
    const extraSf = ts.createSourceFile(
      extraFile,
      extra.sourceText,
      ts.ScriptTarget.ES2022,
      true,
      scriptKindForFile(extraFile),
    );
    const extraDecls = collectTypeDeclarations(extraSf);
    for (const [k, v] of extraDecls.interfaces.entries()) {
      if (!decls.interfaces.has(k)) decls.interfaces.set(k, v);
    }
    for (const [k, v] of extraDecls.typeAliases.entries()) {
      if (!decls.typeAliases.has(k)) decls.typeAliases.set(k, v);
    }
    for (const [k, v] of extraDecls.classes.entries()) {
      if (!decls.classes.has(k)) decls.classes.set(k, v);
    }
    for (const [k, v] of extraDecls.enums.entries()) {
      if (!decls.enums.has(k)) decls.enums.set(k, v);
    }
    for (const [k, v] of extraDecls.zodSchemas.entries()) {
      if (!decls.zodSchemas.has(k)) decls.zodSchemas.set(k, v);
    }
    for (const [k, v] of extraDecls.constStringArrays.entries()) {
      if (!decls.constStringArrays.has(k)) decls.constStringArrays.set(k, v);
    }
  }
  const { fnNode, propsTypeNode } = findTargetFunctionInfo(sf, exportName);
  if (!fnNode) {
    return { exportName, found: false, params: [], paramNames: [], bodyHints: new Map() };
  }

  // Bind generic type parameter constraints (e.g. `<TPromise extends Promise<unknown>>`)
  // into a local copy of typeAliases so parameter types resolve to concrete constraints
  // instead of opaque `{ kind: "external", name: "TPromise" }`.
  let scopedDecls = decls;
  const typeParamLists = [];
  if (fnNode.parent && "typeParameters" in fnNode.parent && fnNode.parent.typeParameters?.length) {
    typeParamLists.push(fnNode.parent.typeParameters);
  }
  if (fnNode.typeParameters?.length) {
    typeParamLists.push(fnNode.typeParameters);
  }
  if (typeParamLists.length > 0) {
    const scopedAliases = new Map(decls.typeAliases);
    let added = false;
    for (const tpList of typeParamLists) {
      for (const tp of tpList) {
        const tpName = tp.name?.text;
        const bound = tp.constraint ?? tp.default;
        if (tpName && bound) {
          scopedAliases.set(tpName, bound);
          added = true;
        }
      }
    }
    if (added) {
      scopedDecls = { ...decls, typeAliases: scopedAliases };
    }
  }

  const params = [];
  const paramNames = [];
  let hasThisParam = false;

  for (let i = 0; i < fnNode.parameters.length; i++) {
    const p = fnNode.parameters[i];
    // TypeScript explicit `this: Context` parameter is not a positional argument.
    if (i === 0 && ts.isIdentifier(p.name) && p.name.text === "this") {
      hasThisParam = true;
      continue;
    }
    const hasDefault = Boolean(p.initializer);
    const optional = Boolean(p.questionToken || hasDefault);
    const effectiveTypeNode = p.type ?? (i === 0 ? propsTypeNode : null);
    let schema = typeNodeToSchema(effectiveTypeNode, scopedDecls, sf);
    if (schema.kind === "unknown" && p.initializer) {
      if (ts.isStringLiteral(p.initializer) || ts.isNoSubstitutionTemplateLiteral(p.initializer)) {
        schema = { kind: "string" };
      } else if (ts.isNumericLiteral(p.initializer)) {
        schema = { kind: "number" };
      } else if (
        p.initializer.kind === ts.SyntaxKind.TrueKeyword ||
        p.initializer.kind === ts.SyntaxKind.FalseKeyword
      ) {
        schema = { kind: "boolean" };
      } else if (ts.isArrayLiteralExpression(p.initializer)) {
        schema = { kind: "array", element: { kind: "unknown" } };
      }
    }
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
      if (schema.kind === "unknown") {
        const props = {};
        for (const propName of destructuredProps) {
          props[propName] = { schema: { kind: "unknown" }, optional: false };
        }
        schema = { kind: "object", props };
      }
    }

    if (optional && schema.kind !== "undefined") {
      schema = { ...schema, optional: true };
    }

    paramNames.push(name);
    params.push({ name, optional, hasDefault, destructuredProps, schema });
  }

  // If the component takes 0 declared parameters but has a React.FC<Props> annotation,
  // synthesize the single props parameter from propsTypeNode.
  if (params.length === 0 && propsTypeNode) {
    const schema = typeNodeToSchema(propsTypeNode, decls, sf);
    paramNames.push("props");
    params.push({ name: "props", optional: false, destructuredProps: null, schema });
  }

  const allHintNames = [...paramNames];
  for (const p of params) {
    if (p.destructuredProps) allHintNames.push(...p.destructuredProps);
  }
  const bodyHints = collectBodyHints(sf, fnNode, allHintNames);
  const isAsyncFn = Boolean(fnNode.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));

  // Promote unresolved external DB / Logger / Store types (even in synchronous functions!)
  // and PascalCase external SDK client types (e.g. WebApi, Octokit, PrismaClient, S3Client)
  // including inside union types and object parameter properties.
  function promoteExternalSdkClients(schema, hint, depth = 0, paramName = null) {
    if (!schema || depth > 4) return schema;
    if (schema.kind === "external" || schema.kind === "unknown") {
      const rawTypeName = schema.name ?? "";
      const shortName = rawTypeName.includes(".") ? rawTypeName.split(".").pop() : rawTypeName;
      if (shortName && NON_CLIENT_EXTERNAL_TYPES.has(shortName)) {
        return schema;
      }
      if (shortName === "QueryClient" || (paramName && /^queryClient$/i.test(paramName))) {
        return {
          kind: "query-client",
          ...(schema.optional ? { optional: true } : {}),
        };
      }
      if (
        hint?.calledAsFunction ||
        (paramName &&
          /(?:Impl|Fn|Func|Callback|Fetcher|Loader|Resolver|Handler|Predicate|Comparator|Report|Reporter)$|^fetch[A-Z]|^on[A-Z]/.test(
            paramName,
          ))
      ) {
        return {
          kind: "function",
          isFetch: Boolean(paramName && /fetch/i.test(paramName)),
          ...(schema.optional ? { optional: true } : {}),
        };
      }
      if (
        (shortName && LOGGER_TYPE_RE.test(shortName)) ||
        (paramName && LOGGER_PARAM_NAME_RE.test(paramName))
      ) {
        return {
          kind: "logger",
          name: shortName || paramName || "logger",
          ...(schema.optional ? { optional: true } : {}),
        };
      }
      if (shortName && CONFIG_TYPE_RE.test(shortName)) {
        return {
          kind: "config",
          name: shortName || paramName || "config",
          ...(schema.optional ? { optional: true } : {}),
        };
      }
      const hasFluentHint = hint?.methods
        ? [...hint.methods].some((m) => FLUENT_DB_METHOD_RE.test(m))
        : false;
      if (
        (shortName && SYNC_DB_TYPE_RE.test(shortName)) ||
        (paramName && DB_PARAM_NAME_RE.test(paramName) && (!isAsyncFn || hasFluentHint))
      ) {
        return {
          kind: "fluent-db",
          name: shortName || paramName || "db",
          ...(schema.optional ? { optional: true } : {}),
        };
      }
      if (schema.kind === "external" && /^[A-Z][A-Za-z0-9_$]*$/.test(shortName)) {
        const hasMethodCalls = (hint?.methods?.size ?? 0) > 0;
        const looksLikeClient = EXTERNAL_SDK_CLIENT_RE.test(shortName);
        const isCloudBinding = CLOUD_BINDING_TYPE_RE.test(shortName);
        if (isCloudBinding || looksLikeClient || (hasMethodCalls && isAsyncFn)) {
          return {
            kind: "async-client",
            name: shortName,
            recursive: true,
            asyncMethods: [],
            syncMethods: [],
            props: {},
            ...(schema.optional ? { optional: true } : {}),
          };
        }
      }
      return schema;
    }
    if (schema.kind === "async-client" && schema.props) {
      const nextProps = {};
      for (const [k, entry] of Object.entries(schema.props)) {
        nextProps[k] = {
          ...entry,
          schema: promoteExternalSdkClients(entry.schema, null, depth + 1, k),
        };
      }
      return { ...schema, props: nextProps };
    }
    if (schema.kind === "union" && Array.isArray(schema.members)) {
      const promotedMembers = schema.members.map((m) =>
        promoteExternalSdkClients(m, hint, depth + 1, paramName),
      );
      const clientMember = promotedMembers.find(
        (m) =>
          m?.kind === "async-client" ||
          m?.kind === "fluent-db" ||
          m?.kind === "logger" ||
          m?.kind === "config",
      );
      if (clientMember) {
        return {
          ...clientMember,
          ...(schema.optional ? { optional: true } : {}),
          ...(schema.nullable ? { nullable: true } : {}),
        };
      }
      return { ...schema, members: promotedMembers };
    }
    if (schema.kind === "object" && schema.props) {
      if (schema.name && CLOUD_BINDING_TYPE_RE.test(schema.name)) {
        const nextProps = {};
        for (const [k, entry] of Object.entries(schema.props)) {
          nextProps[k] = {
            ...entry,
            schema: promoteExternalSdkClients(entry.schema, null, depth + 1, k),
          };
        }
        return {
          kind: "async-client",
          name: schema.name,
          recursive: true,
          asyncMethods: [],
          syncMethods: [],
          props: nextProps,
          ...(schema.optional ? { optional: true } : {}),
        };
      }
      if (
        Object.keys(schema.props).length === 0 &&
        ((schema.name && LOGGER_TYPE_RE.test(schema.name)) ||
          (paramName && LOGGER_PARAM_NAME_RE.test(paramName)))
      ) {
        return {
          kind: "logger",
          name: schema.name || paramName || "logger",
          ...(schema.optional ? { optional: true } : {}),
        };
      }
      if (
        Object.keys(schema.props).length === 0 &&
        schema.name &&
        CONFIG_TYPE_RE.test(schema.name)
      ) {
        return {
          kind: "config",
          name: schema.name || paramName || "config",
          ...(schema.optional ? { optional: true } : {}),
        };
      }
      const nextProps = {};
      for (const [k, entry] of Object.entries(schema.props)) {
        nextProps[k] = {
          ...entry,
          schema: promoteExternalSdkClients(entry.schema, null, depth + 1, k),
        };
      }
      return { ...schema, props: nextProps };
    }
    return schema;
  }

  for (const p of params) {
    p.schema = promoteExternalSdkClients(p.schema, bodyHints.get(p.name), 0, p.name);
  }

  return {
    exportName,
    found: true,
    isAsync: isAsyncFn,
    hasThisParam,
    params,
    paramNames,
    bodyHints,
  };
}

// ---------------------------------------------------------------------------
// 2. Recursive Proxy Runtime Shape Discovery
// ---------------------------------------------------------------------------

const ARRAY_METHODS = new Set([
  "map",
  "filter",
  "find",
  "findIndex",
  "some",
  "every",
  "forEach",
  "reduce",
  "flatMap",
  "slice",
  "concat",
  "join",
  "includes",
  "indexOf",
  "push",
]);

const MAP_METHODS = new Set(["get", "has", "set", "delete", "entries", "keys", "values", "clear"]);
const SET_METHODS = new Set(["has", "add", "delete", "values", "clear"]);
const STRING_METHODS = new Set([
  "startsWith",
  "endsWith",
  "trim",
  "trimStart",
  "trimEnd",
  "replace",
  "replaceAll",
  "split",
  "charAt",
  "charCodeAt",
  "toLowerCase",
  "toUpperCase",
  "match",
  "matchAll",
  "substring",
  "substr",
  "padStart",
  "padEnd",
]);

const NUMBER_METHODS = new Set(["toFixed", "toPrecision", "toExponential"]);
const DATE_METHODS = new Set([
  "getTime",
  "toISOString",
  "getFullYear",
  "getUTCFullYear",
  "getMonth",
  "getUTCMonth",
  "getDate",
  "getUTCDate",
  "getDay",
  "getHours",
  "getMinutes",
  "getSeconds",
  "getMilliseconds",
  "toDateString",
  "toUTCString",
]);

function createShapeRecord(name = null) {
  return {
    name,
    props: new Map(),
    methods: new Set(),
    isArray: false,
    isMap: false,
    isSet: false,
    isRecord: false,
    isString: false,
    isNumber: false,
    isDate: false,
    isCallable: false,
    returnRecord: null,
    arrayElemRecord: null,
    mapValueRecord: null,
    recordValueRecord: null,
  };
}

function inferPrimitiveKindFromName(propName) {
  if (!propName) return "string";
  if (/^(is|has|can|should|enabled|disabled|active|valid|visible|open|closed)/i.test(propName)) {
    return "boolean";
  }
  if (
    /(count|index|idx|length|size|seq|sequence|timestamp|port|age|width|height|offset|limit|depth|At|Start|End|Ms|Us)$/i.test(
      propName,
    )
  ) {
    return "number";
  }
  return "string";
}

function buildSnapshotFromRecord(record, depth = 0) {
  if (depth > 4) return "sym_0";
  if (record.isArray) {
    return [
      record.arrayElemRecord ? buildSnapshotFromRecord(record.arrayElemRecord, depth + 1) : "sym_0",
    ];
  }
  if (record.isMap) return {};
  if (record.isDate) return new Date(1700000000000).toISOString();
  if (record.isString && record.props.size === 0) return "sym_0";
  if (record.isNumber && record.props.size === 0) return 1;
  if (record.props.size > 0) {
    const obj = {};
    for (const [k, child] of record.props.entries()) {
      obj[k] = buildSnapshotFromRecord(child, depth + 1);
    }
    return obj;
  }
  const guessed = inferPrimitiveKindFromName(record.name);
  if (guessed === "boolean") return true;
  if (guessed === "number") return 1;
  return "sym_0";
}

let activeProbeBudget = null;

function consumeProbeBudget() {
  if (activeProbeBudget && ++activeProbeBudget.ops > activeProbeBudget.maxOps) {
    throw new Error("SYM_PROBE_LIMIT");
  }
}

function createRecordingProxy(record, { depth = 0, fixedKeyValue = "sym_0" } = {}) {
  if (depth > 5) return fixedKeyValue;

  const target = depth > 0 ? function () {} : {};
  if (depth > 0) {
    delete target.length;
    delete target.name;
  }
  const childProxyCache = new Map();
  let returnProxyCache = null;
  let arrayElemProxyCache = null;
  let mapValueProxyCache = null;
  let applyCalls = 0;

  const proxy = new Proxy(target, {
    apply(_t, _thisArg, _args) {
      consumeProbeBudget();
      record.isCallable = true;
      if (!record.returnRecord) record.returnRecord = createShapeRecord(`${record.name ?? "fn"}()`);
      if (++applyCalls > 8) return undefined;
      if (!returnProxyCache) {
        returnProxyCache = createRecordingProxy(record.returnRecord, {
          depth: depth + 1,
          fixedKeyValue,
        });
      }
      return returnProxyCache;
    },
    construct(_t, _args) {
      consumeProbeBudget();
      record.isConstructor = true;
      if (!record.returnRecord)
        record.returnRecord = createShapeRecord(`new ${record.name ?? "Ctor"}()`);
      return createRecordingProxy(record.returnRecord, { depth: depth + 1, fixedKeyValue });
    },
    has(_t, prop) {
      consumeProbeBudget();
      if (typeof prop === "string") {
        record.isObject = true;
      }
      return false;
    },
    get(_t, prop) {
      consumeProbeBudget();
      if (prop === Symbol.toPrimitive) {
        return (hint) => {
          if (hint === "number") {
            record.isNumber = true;
            return 1;
          }
          // Template-literal coercion (`${x}`) hits both strings and numbers;
          // only mark as string if the property name does not indicate a number/boolean.
          const guessed = inferPrimitiveKindFromName(record.name);
          if (guessed === "number") {
            record.isNumber = true;
            return 1;
          }
          record.isString = true;
          return fixedKeyValue;
        };
      }
      if (prop === "toJSON") {
        return () => buildSnapshotFromRecord(record, depth);
      }
      if (prop === Symbol.iterator) {
        record.isArray = true;
        if (!record.arrayElemRecord) record.arrayElemRecord = createShapeRecord("item");
        return function* () {
          if (!arrayElemProxyCache) {
            arrayElemProxyCache = createRecordingProxy(record.arrayElemRecord, {
              depth: depth + 1,
              fixedKeyValue,
            });
          }
          yield arrayElemProxyCache;
        };
      }
      if (
        typeof prop === "symbol" ||
        prop === "then" ||
        prop === "constructor" ||
        prop === "valueOf"
      ) {
        if (prop === "valueOf") return () => fixedKeyValue;
        return undefined;
      }
      if (prop === "toString") {
        record.isString = true;
        return () => fixedKeyValue;
      }

      // Check Number methods
      if (NUMBER_METHODS.has(prop)) {
        record.isNumber = true;
        record.methods.add(prop);
        return (...args) => (1)[prop](...args);
      }

      // Check Date methods
      if (DATE_METHODS.has(prop)) {
        record.isDate = true;
        record.methods.add(prop);
        const sampleDate = new Date(1700000000000);
        return (...args) => sampleDate[prop](...args);
      }

      // Check string methods
      if (STRING_METHODS.has(prop)) {
        record.isString = true;
        record.methods.add(prop);
        return (...args) => fixedKeyValue[prop](...args);
      }
      if (
        record.isString &&
        (prop === "includes" ||
          prop === "indexOf" ||
          prop === "lastIndexOf" ||
          prop === "slice" ||
          prop === "concat")
      ) {
        record.methods.add(prop);
        return (...args) => fixedKeyValue[prop](...args);
      }

      // Check Map methods
      if (MAP_METHODS.has(prop)) {
        record.isMap = true;
        record.methods.add(prop);
        if (!record.mapValueRecord) record.mapValueRecord = createShapeRecord("value");
        if (prop === "get") {
          return () => {
            if (!mapValueProxyCache) {
              mapValueProxyCache = createRecordingProxy(record.mapValueRecord, {
                depth: depth + 1,
                fixedKeyValue,
              });
            }
            return mapValueProxyCache;
          };
        }
        if (prop === "has") return () => true;
        if (prop === "keys") return () => [fixedKeyValue];
        if (prop === "values") {
          return () => {
            if (!mapValueProxyCache) {
              mapValueProxyCache = createRecordingProxy(record.mapValueRecord, {
                depth: depth + 1,
                fixedKeyValue,
              });
            }
            return [mapValueProxyCache];
          };
        }
        if (prop === "entries") {
          return () => [
            [
              fixedKeyValue,
              createRecordingProxy(record.mapValueRecord, { depth: depth + 1, fixedKeyValue }),
            ],
          ];
        }
        return () => proxy;
      }

      // Check Set methods (when not already Map)
      if (SET_METHODS.has(prop) && !record.isMap) {
        record.isSet = true;
        record.methods.add(prop);
        if (prop === "has") return () => true;
        if (prop === "values") return () => [fixedKeyValue];
        return () => proxy;
      }

      // Check Array methods (skip if already known to be a string from string-only methods)
      if (ARRAY_METHODS.has(prop) && !record.isString) {
        record.isArray = true;
        record.methods.add(prop);
        if (!record.arrayElemRecord) record.arrayElemRecord = createShapeRecord("item");
        if (
          prop === "map" ||
          prop === "filter" ||
          prop === "find" ||
          prop === "some" ||
          prop === "every" ||
          prop === "forEach" ||
          prop === "flatMap"
        ) {
          return (cb) => {
            const elemProxy = createRecordingProxy(record.arrayElemRecord, {
              depth: depth + 1,
              fixedKeyValue,
            });
            const arr = [elemProxy];
            return arr[prop](cb);
          };
        }
        if (prop === "reduce") {
          return (cb, init) => {
            const elemProxy = createRecordingProxy(record.arrayElemRecord, {
              depth: depth + 1,
              fixedKeyValue,
            });
            return init !== undefined ? cb(init, elemProxy, 0, [elemProxy]) : elemProxy;
          };
        }
        if (prop === "includes") return () => true;
        if (prop === "indexOf") return () => 0;
        if (prop === "slice" || prop === "concat") {
          return () => [
            createRecordingProxy(record.arrayElemRecord, { depth: depth + 1, fixedKeyValue }),
          ];
        }
        if (prop === "join") return () => fixedKeyValue;
        return () => 1;
      }

      if (prop === "length") {
        record.methods.add("length");
        return record.isArray ? 1 : fixedKeyValue.length;
      }
      if (prop === "size") {
        record.methods.add("size");
        return 1;
      }

      // Numeric index access (e.g. `for (let i = 0; i < arr.length; i++) arr[i]`)
      if (/^\d+$/.test(prop) && !record.isString) {
        record.isArray = true;
        if (!record.arrayElemRecord) record.arrayElemRecord = createShapeRecord("item");
        return createRecordingProxy(record.arrayElemRecord, { depth: depth + 1, fixedKeyValue });
      }

      // Record value access discovered via Object.keys/values/entries
      if (record.isRecord && prop === "k0" && record.recordValueRecord) {
        return createRecordingProxy(record.recordValueRecord, { depth: depth + 1, fixedKeyValue });
      }

      // Nested property access!
      if (!record.props.has(prop)) {
        record.props.set(prop, createShapeRecord(prop));
      }
      const childRecord = record.props.get(prop);

      // For key-like primitive properties (e.g. `id`, `parentId`), return a concrete string so
      // `previousRowsById.get(row.id)` matches the Map key `"sym_0"` and `Set.add(node.parentId)`
      // does not mint unbounded unique Proxy identities.
      if (prop === "id" || prop === "key") {
        childRecord.isString = true;
        return fixedKeyValue;
      }

      if (!childProxyCache.has(prop)) {
        childProxyCache.set(
          prop,
          createRecordingProxy(childRecord, { depth: depth + 1, fixedKeyValue }),
        );
      }
      return childProxyCache.get(prop);
    },
    ownKeys(_t) {
      const extra = depth > 0 ? ["prototype"] : [];
      if (record.props.size > 0) {
        return [...record.props.keys(), ...extra];
      }
      if (
        depth < 4 &&
        !record.isArray &&
        !record.isMap &&
        !record.isSet &&
        !record.isString &&
        !record.isNumber &&
        !record.isDate
      ) {
        record.isRecord = true;
        if (!record.recordValueRecord) record.recordValueRecord = createShapeRecord("entry");
        return ["k0", ...extra];
      }
      return extra;
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (depth > 0 && prop === "prototype") {
        return Reflect.getOwnPropertyDescriptor(_t, prop);
      }
      if (record.props.has(prop)) {
        return { enumerable: true, configurable: true, value: fixedKeyValue };
      }
      if (record.isRecord && prop === "k0") {
        return { enumerable: true, configurable: true, value: fixedKeyValue };
      }
      return undefined;
    },
  });

  return proxy;
}

function recordToSchema(record, propName = null) {
  if (record.isCallable) {
    return {
      kind: "function",
      returnSchema: record.returnRecord
        ? recordToSchema(record.returnRecord, propName)
        : { kind: "unknown" },
    };
  }
  if (record.isArray) {
    return {
      kind: "array",
      element: record.arrayElemRecord ? recordToSchema(record.arrayElemRecord) : { kind: "string" },
    };
  }
  if (record.isMap) {
    return {
      kind: "map",
      key: { kind: "string" },
      value: record.mapValueRecord ? recordToSchema(record.mapValueRecord) : { kind: "string" },
    };
  }
  if (record.isSet) {
    return { kind: "set", element: { kind: "string" } };
  }
  if (record.isRecord && record.props.size === 0) {
    return {
      kind: "record",
      key: { kind: "string" },
      value: record.recordValueRecord
        ? recordToSchema(record.recordValueRecord)
        : { kind: "string" },
    };
  }
  if (record.isConstructor) {
    return { kind: "constructor" };
  }
  if (record.props.size > 0) {
    if (
      (record.props.has("test") || record.props.has("exec")) &&
      [...record.props.entries()].every(
        ([k, v]) =>
          (k === "test" || k === "exec" || k === "source" || k === "flags") &&
          (v.isCallable || k === "source" || k === "flags"),
      )
    ) {
      return { kind: "regexp" };
    }
    const props = {};
    for (const [k, child] of record.props.entries()) {
      props[k] = { schema: recordToSchema(child, k), optional: false };
    }
    return { kind: "object", props };
  }
  if (record.isObject) return { kind: "object", props: {} };
  if (record.isDate) return { kind: "date" };
  if (record.isString) return { kind: "string" };
  if (record.isNumber) return { kind: "number" };
  const label = propName ?? record.name;
  if (label && /(?:ById|ByKey|ByName|BySlug|Lookup|Dict)$/.test(label)) {
    return { kind: "record", key: { kind: "string" }, value: { kind: "unknown" } };
  }
  const guessed = inferPrimitiveKindFromName(label);
  return { kind: guessed };
}

function schemaContainsRecursiveRef(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || depth > 5) return false;
  if (schema.kind === "recursive-ref") return true;
  if (schema.kind === "array" || schema.kind === "set" || schema.kind === "async-iterable") {
    return schemaContainsRecursiveRef(schema.element, depth + 1);
  }
  if (schema.kind === "tuple") {
    return (schema.elements ?? []).some((el) => schemaContainsRecursiveRef(el, depth + 1));
  }
  if (schema.kind === "map" || schema.kind === "record") {
    return schemaContainsRecursiveRef(schema.value, depth + 1);
  }
  if (schema.kind === "union") {
    return (schema.members ?? []).some((m) => schemaContainsRecursiveRef(m, depth + 1));
  }
  if (schema.kind === "object") {
    return Object.values(schema.props ?? {}).some((p) =>
      schemaContainsRecursiveRef(p?.schema, depth + 1),
    );
  }
  return false;
}

function makeBuiltinExternalValue(typeName, index = 0, ioBoundary = null) {
  if (!typeName) return undefined;
  const short = typeName.includes(".") ? typeName.split(".").pop() : typeName;
  switch (short) {
    case "HTMLElement":
    case "Element":
    case "SVGElement":
    case "HTMLDivElement":
    case "HTMLCanvasElement":
    case "HTMLInputElement":
    case "HTMLTextAreaElement":
    case "Node": {
      return {
        tagName: "DIV",
        nodeName: "DIV",
        children: [],
        childNodes: [],
        style: {
          setProperty() {},
          removeProperty() {},
          getPropertyValue: () => "",
        },
        dataset: new Proxy(
          {},
          {
            get(target, key) {
              if (typeof key !== "string") return undefined;
              return Object.prototype.hasOwnProperty.call(target, key) ? target[key] : "";
            },
          },
        ),
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        textContent: "",
        innerHTML: "",
        scrollWidth: 100,
        scrollHeight: 20,
        offsetWidth: 100,
        offsetHeight: 20,
        clientWidth: 100,
        clientHeight: 20,
        setAttribute() {},
        getAttribute: () => null,
        removeAttribute() {},
        appendChild(child) {
          this.children.push(child);
          this.childNodes.push(child);
          return child;
        },
        removeChild(child) {
          return child;
        },
        remove() {},
        focus() {},
        blur() {},
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent: () => true,
        querySelector: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({
          top: 0,
          left: 0,
          right: 100,
          bottom: 20,
          width: 100,
          height: 20,
          x: 0,
          y: 0,
        }),
        getContext: () => null,
      };
    }
    case "Document":
    case "HTMLDocument":
    case "ShadowRoot": {
      const makeEl = (tag = "div") => {
        const el = {
          tagName: String(tag).toUpperCase(),
          nodeName: String(tag).toUpperCase(),
          children: [],
          childNodes: [],
          style: {
            setProperty() {},
            removeProperty() {},
            getPropertyValue: () => "",
          },
          dataset: new Proxy(
            {},
            {
              get(target, key) {
                if (typeof key !== "string") return undefined;
                return Object.prototype.hasOwnProperty.call(target, key) ? target[key] : "";
              },
            },
          ),
          classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
          textContent: "",
          innerHTML: "",
          scrollWidth: 100,
          scrollHeight: 20,
          offsetWidth: 100,
          offsetHeight: 20,
          clientWidth: 100,
          clientHeight: 20,
          setAttribute() {},
          getAttribute: () => null,
          removeAttribute() {},
          appendChild(child) {
            this.children.push(child);
            this.childNodes.push(child);
            return child;
          },
          removeChild(child) {
            return child;
          },
          remove() {},
          addEventListener() {},
          removeEventListener() {},
          querySelector: () => null,
          querySelectorAll: () => [],
          getBoundingClientRect: () => ({
            top: 0,
            left: 0,
            right: 100,
            bottom: 20,
            width: 100,
            height: 20,
            x: 0,
            y: 0,
          }),
          getContext: () => null,
        };
        return el;
      };
      const body = makeEl("body");
      const head = makeEl("head");
      const documentElement = makeEl("html");
      return {
        nodeName: "#document",
        body,
        head,
        documentElement,
        createElement: (tag) => makeEl(tag),
        createElementNS: (_ns, tag) => makeEl(tag),
        createTextNode: (text) => ({ nodeType: 3, textContent: String(text ?? "") }),
        createDocumentFragment: () => makeEl("#document-fragment"),
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
      };
    }
    case "ReadableStream": {
      const chunk = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      if (typeof ReadableStream === "function") {
        return new ReadableStream({
          start(controller) {
            controller.enqueue(chunk);
            controller.close();
          },
        });
      }
      return {
        locked: false,
        async cancel() {},
        getReader() {
          let done = false;
          return {
            async read() {
              if (done) return { done: true, value: undefined };
              done = true;
              return { done: false, value: chunk };
            },
            async cancel() {
              done = true;
            },
            releaseLock() {},
          };
        },
      };
    }
    case "ReadableStreamDefaultReader": {
      const chunk = new Uint8Array([0x7b, 0x7d, 0x0a]); // "{}\n"
      if (typeof ReadableStream === "function") {
        return new ReadableStream({
          start(controller) {
            controller.enqueue(chunk);
            controller.close();
          },
        }).getReader();
      }
      let done = false;
      return {
        closed: Promise.resolve(undefined),
        async read() {
          if (done) return { done: true, value: undefined };
          done = true;
          return { done: false, value: chunk };
        },
        async cancel() {
          done = true;
        },
        releaseLock() {},
      };
    }
    case "WritableStream":
      if (typeof WritableStream === "function") {
        return new WritableStream({ write() {}, close() {} });
      }
      return {
        locked: false,
        async close() {},
        async abort() {},
        getWriter: () => ({ write: async () => {}, close: async () => {}, releaseLock() {} }),
      };
    case "Uint8Array":
      return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "Int8Array":
      return new Int8Array(4);
    case "Uint16Array":
      return new Uint16Array(4);
    case "Int16Array":
      return new Int16Array(4);
    case "Uint32Array":
      return new Uint32Array(4);
    case "Int32Array":
      return new Int32Array(4);
    case "Float32Array":
      return new Float32Array(4);
    case "Float64Array":
      return new Float64Array(4);
    case "Buffer":
      return typeof Buffer !== "undefined" ? Buffer.alloc(8) : new Uint8Array(8);
    case "ArrayBuffer":
      return new ArrayBuffer(8);
    case "DataView":
      return new DataView(new ArrayBuffer(8));
    case "Date":
      return new Date(1700000000000 + index * 1000);
    case "RegExp":
      return /sample/;
    case "URL":
      return new URL(`https://example.com/item/${index}`);
    case "URLSearchParams":
      return new URLSearchParams();
    case "Headers":
      return new Headers({ "content-type": "application/json" });
    case "Response":
      return new Response('{"ok":true,"data":{}}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    case "Request":
      return new Request(`https://example.com/item/${index}`);
    case "Blob":
      return new Blob(["sample"], { type: "application/octet-stream" });
    case "AbortController": {
      const ac = new AbortController();
      ioBoundary?.trackAbortController?.(ac);
      return ac;
    }
    case "AbortSignal":
      if (typeof AbortController === "function") {
        const ac = new AbortController();
        ioBoundary?.trackAbortController?.(ac);
        return ac.signal;
      }
      return {
        aborted: false,
        throwIfAborted() {},
        addEventListener() {},
        removeEventListener() {},
      };
    case "Error":
    case "TypeError":
    case "RangeError":
      return new Error("sample");
    default:
      return undefined;
  }
}

function schemaNeedsDiscovery(schema) {
  if (!schema) return true;
  if (
    schema.kind === "async-client" ||
    schema.kind === "fluent-db" ||
    schema.kind === "logger" ||
    schema.kind === "config" ||
    schema.kind === "query-client" ||
    schema.kind === "function" ||
    schema.kind === "react-node" ||
    schema.kind === "recursive-ref"
  ) {
    return false;
  }
  if (schema.kind === "external") {
    const shortName = schema.name?.includes(".") ? schema.name.split(".").pop() : schema.name;
    // Names like Node / Document / Element / Event collide with non-DOM libraries
    // (ProseMirror Node, TypeScript Node, GraphQL Document), so allow proxy discovery.
    if (
      shortName &&
      NON_CLIENT_EXTERNAL_TYPES.has(shortName) &&
      shortName !== "Node" &&
      shortName !== "Document" &&
      shortName !== "Element" &&
      shortName !== "Event"
    ) {
      return false;
    }
    return true;
  }
  if (schema.kind === "unknown") return true;
  if (schema.kind === "array" || schema.kind === "set") return schemaNeedsDiscovery(schema.element);
  if (schema.kind === "map" || schema.kind === "record") {
    return schemaNeedsDiscovery(schema.key) || schemaNeedsDiscovery(schema.value);
  }
  if (schema.kind === "object") {
    if (schema.incomplete) return true;
    return Object.values(schema.props ?? {}).some((p) => schemaNeedsDiscovery(p.schema));
  }
  if (schema.kind === "union") {
    return (schema.members ?? []).some((m) => schemaNeedsDiscovery(m));
  }
  return false;
}

function makeObservableSubscribeFn() {
  return (observer) => {
    let unsubscribed = false;
    queueMicrotask(() => {
      if (unsubscribed) return;
      try {
        if (typeof observer === "function") {
          observer("sym_0");
        } else if (observer && typeof observer === "object") {
          if (typeof observer.next === "function") observer.next("sym_0");
          if (!unsubscribed && typeof observer.complete === "function") observer.complete();
        }
      } catch {
        // Ignore observer callback errors during symbolic synthesis
      }
    });
    return {
      unsubscribe() {
        unsubscribed = true;
      },
    };
  };
}

function buildAsyncClientProxyFromSchema(
  schema,
  { propName = null, ioBoundary = null, mode = "active", depth = 0 } = {},
) {
  const clientName = schema.name ?? propName ?? "client";
  const methods = {};
  const syncMethodHandlers = {};

  if (depth <= 8) {
    for (const m of schema.asyncMethods ?? []) {
      const retSchema = m.returnSchema;
      methods[m.name] = () => {
        if (!retSchema || retSchema.kind === "unknown" || retSchema.kind === "external") {
          return new Proxy(
            { ok: true, id: "sym_0", key: "sym_0", name: "sym_0" },
            {
              get(target, prop) {
                if (prop in target) return target[prop];
                if (typeof prop === "symbol" || prop === "then") return undefined;
                return "sym_0";
              },
            },
          );
        }
        return generateValueFromSchema(retSchema, {
          mode,
          propName: m.name,
          ioBoundary,
          depth: depth + 1,
        });
      };
    }

    for (const m of schema.syncMethods ?? []) {
      const retSchema = m.returnSchema;
      syncMethodHandlers[m.name] = () =>
        generateValueFromSchema(retSchema, {
          mode,
          propName: m.name,
          ioBoundary,
          depth: depth + 1,
        });
    }

    for (const [k, propInfo] of Object.entries(schema.props ?? {})) {
      if (k in syncMethodHandlers || k in methods) continue;
      // Leave unknown/external props to the recursive Proxy so method calls like `source.watch()` never collide with `"sample"`.
      if (propInfo.schema?.kind === "unknown" || propInfo.schema?.kind === "external") continue;
      if (propInfo.schema?.kind === "function" && !propInfo.schema.isAsync) {
        syncMethodHandlers[k] = generateValueFromSchema(propInfo.schema, {
          mode,
          propName: k,
          ioBoundary,
          depth: depth + 1,
        });
      } else {
        methods[k] = generateValueFromSchema(propInfo.schema, {
          mode,
          propName: k,
          ioBoundary,
          depth: depth + 1,
        });
      }
    }
  }

  if (
    /observable/i.test(clientName) &&
    !("subscribe" in syncMethodHandlers) &&
    !("subscribe" in methods)
  ) {
    syncMethodHandlers.subscribe = makeObservableSubscribeFn();
  }

  const proxyOpts = {
    methods,
    syncMethods: syncMethodHandlers,
    recursive: true,
  };
  if (ioBoundary && typeof ioBoundary.createClientProxy === "function") {
    return ioBoundary.createClientProxy(clientName, proxyOpts);
  }
  return createSymbolicClientProxy(clientName, proxyOpts);
}

export function hasAsyncClientSchema(schema) {
  if (!schema || typeof schema !== "object") return false;
  if (schema.kind === "async-client") return true;
  if (schema.kind === "object") {
    return Object.values(schema.props ?? {}).some((p) => hasAsyncClientSchema(p.schema));
  }
  if (schema.kind === "union") {
    return (schema.members ?? []).some((m) => hasAsyncClientSchema(m));
  }
  return false;
}

function buildFluentDbProxyFromSchema(schema, { propName = null, ioBoundary = null } = {}) {
  const clientName = schema.name ?? propName ?? "db";
  if (ioBoundary && typeof ioBoundary.createFluentDbProxy === "function") {
    return ioBoundary.createFluentDbProxy(clientName);
  }
  return createFluentDbProxy(clientName);
}

function buildProbeValue(
  schema,
  recordsByTag,
  tagPrefix,
  ioBoundary = null,
  depth = 0,
  { omitOptional = false } = {},
) {
  if (depth > 8) return undefined;
  if (schema?.kind === "async-client") {
    return buildAsyncClientProxyFromSchema(schema, { propName: tagPrefix, ioBoundary });
  }
  if (schema?.kind === "fluent-db") {
    return buildFluentDbProxyFromSchema(schema, { propName: tagPrefix, ioBoundary });
  }
  if (schema?.kind === "logger") {
    return createLoggerProxy();
  }
  if (schema?.kind === "config") {
    return createConfigProxy();
  }
  if (schema?.kind === "query-client") {
    return createQueryClientMock();
  }
  if (schema?.kind === "external") {
    const builtin = makeBuiltinExternalValue(schema.name, 0, ioBoundary);
    if (builtin !== undefined) {
      if (
        builtin &&
        typeof builtin === "object" &&
        Object.getPrototypeOf(builtin) === Object.prototype
      ) {
        const tag = tagPrefix;
        if (!recordsByTag.has(tag)) recordsByTag.set(tag, createShapeRecord(schema.name ?? tag));
        const fallbackProxy = createRecordingProxy(recordsByTag.get(tag), {
          fixedKeyValue: "sym_0",
        });
        return new Proxy(builtin, {
          get(target, prop, receiver) {
            if (prop in target) return Reflect.get(target, prop, receiver);
            return fallbackProxy[prop];
          },
        });
      }
      return builtin;
    }
  }
  if (!schema || schema.kind === "unknown" || schema.kind === "external") {
    const tag = tagPrefix;
    if (!recordsByTag.has(tag)) recordsByTag.set(tag, createShapeRecord(schema?.name ?? tagPrefix));
    return createRecordingProxy(recordsByTag.get(tag), { fixedKeyValue: "sym_0" });
  }
  if (schema.kind === "date") return new Date(1700000000000);
  if (schema.kind === "string") return "sym_0";
  if (schema.kind === "number") return 1;
  if (schema.kind === "boolean") return true;
  if (schema.kind === "literal") return schema.value;
  if (schema.kind === "null") return null;
  if (schema.kind === "undefined" || schema.kind === "recursive-ref") return undefined;
  if (schema.kind === "function") {
    if (schema.isFetch) {
      return generateValueFromSchema(schema, { mode: "active", propName: tagPrefix, ioBoundary });
    }
    if (
      tagPrefix.endsWith(".subscribe") &&
      (schema.returnSchema?.props?.unsubscribe || /observable/i.test(tagPrefix))
    ) {
      return makeObservableSubscribeFn();
    }
    const ret = schema.returnSchema;
    if (ret && ret.kind !== "undefined" && ret.kind !== "null") {
      let calls = 0;
      return () => {
        if (++calls > 8) {
          if (ret.kind === "array") return [];
          if (ret.kind === "map") return new Map();
          if (ret.kind === "set") return new Set();
          return undefined;
        }
        return buildProbeValue(ret, recordsByTag, `${tagPrefix}()`, ioBoundary, depth + 1);
      };
    }
    return () => {};
  }
  if (schema.kind === "constructor") {
    const instSchema = schema.instanceSchema;
    const ctorFn = function ProbeCtor() {
      return instSchema
        ? buildProbeValue(instSchema, recordsByTag, `new ${tagPrefix}()`, ioBoundary, depth + 1, {
            omitOptional,
          })
        : {};
    };
    for (const [k, propInfo] of Object.entries(schema.props ?? {})) {
      if (k === "prototype" || k === "length" || k === "name") continue;
      if (omitOptional && propInfo.optional) continue;
      ctorFn[k] = buildProbeValue(
        propInfo.schema,
        recordsByTag,
        `${tagPrefix}.${k}`,
        ioBoundary,
        depth + 1,
        { omitOptional },
      );
    }
    return ctorFn;
  }
  if (schema.kind === "react-node") return "sym_node";
  if (schema.kind === "array") {
    if (schemaContainsRecursiveRef(schema.element)) return [];
    return [buildProbeValue(schema.element, recordsByTag, `${tagPrefix}[]`, ioBoundary, depth + 1)];
  }
  if (schema.kind === "map") {
    const key = schema.key?.kind === "number" ? 0 : "sym_0";
    const val = buildProbeValue(
      schema.value,
      recordsByTag,
      `${tagPrefix}.val`,
      ioBoundary,
      depth + 1,
    );
    return new Map([[key, val]]);
  }
  if (schema.kind === "record") {
    const val = buildProbeValue(
      schema.value,
      recordsByTag,
      `${tagPrefix}.val`,
      ioBoundary,
      depth + 1,
    );
    return { sym_0: val };
  }
  if (schema.kind === "set") {
    return new Set([
      buildProbeValue(schema.element, recordsByTag, `${tagPrefix}.el`, ioBoundary, depth + 1),
    ]);
  }
  if (schema.kind === "object") {
    const obj = {};
    for (const [k, propInfo] of Object.entries(schema.props ?? {})) {
      if (omitOptional && propInfo.optional) continue;
      obj[k] = buildProbeValue(
        propInfo.schema,
        recordsByTag,
        `${tagPrefix}.${k}`,
        ioBoundary,
        depth + 1,
        { omitOptional },
      );
    }
    if (schema.incomplete) {
      const tag = `inc:${tagPrefix}`;
      if (!recordsByTag.has(tag))
        recordsByTag.set(tag, createShapeRecord(schema.name ?? tagPrefix));
      const fallbackProxy = createRecordingProxy(recordsByTag.get(tag), { fixedKeyValue: "sym_0" });
      return new Proxy(obj, {
        get(target, prop, receiver) {
          if (prop in target) return Reflect.get(target, prop, receiver);
          return fallbackProxy[prop];
        },
      });
    }
    return obj;
  }
  if (schema.kind === "promise") {
    return Promise.resolve(
      buildProbeValue(schema.inner, recordsByTag, `${tagPrefix}.then`, ioBoundary, depth + 1),
    );
  }
  if (schema.kind === "union" && schema.members?.length > 0) {
    const preferred = pickPreferredUnionMember(schema.members);
    return buildProbeValue(preferred, recordsByTag, tagPrefix, ioBoundary, depth + 1);
  }
  return "sym_0";
}

function pickPreferredUnionMember(members) {
  // Prefer pull-based Web ReadableStream(-esque) over push-based NodeJS `{ on }`
  // streams so stream consumers settle cleanly without external event emitters.
  const webStream = members.find(
    (m) =>
      (m?.kind === "external" && m.name === "ReadableStream") ||
      (m?.kind === "object" && Boolean(m.props?.getReader)),
  );
  if (webStream) return webStream;
  return members[0];
}

function mergeDiscoveredIntoSchema(schema, recordsByTag, tagPrefix) {
  if (!schema || schema.kind === "unknown" || schema.kind === "external") {
    const rec = recordsByTag.get(tagPrefix);
    if (
      rec &&
      (rec.props.size > 0 ||
        rec.isCallable ||
        rec.isConstructor ||
        rec.isObject ||
        rec.isArray ||
        rec.isMap ||
        rec.isSet ||
        rec.isRecord ||
        rec.isString ||
        rec.isNumber ||
        rec.isDate)
    ) {
      return recordToSchema(rec, schema?.name);
    }
    return schema ?? { kind: "unknown" };
  }
  if (schema.kind === "function" && schema.returnSchema) {
    return {
      ...schema,
      returnSchema: mergeDiscoveredIntoSchema(schema.returnSchema, recordsByTag, `${tagPrefix}()`),
    };
  }
  if (schema.kind === "array") {
    return {
      ...schema,
      element: mergeDiscoveredIntoSchema(schema.element, recordsByTag, `${tagPrefix}[]`),
    };
  }
  if (schema.kind === "map") {
    return {
      ...schema,
      key: mergeDiscoveredIntoSchema(schema.key, recordsByTag, `${tagPrefix}.key`),
      value: mergeDiscoveredIntoSchema(schema.value, recordsByTag, `${tagPrefix}.val`),
    };
  }
  if (schema.kind === "record") {
    return {
      ...schema,
      value: mergeDiscoveredIntoSchema(schema.value, recordsByTag, `${tagPrefix}.val`),
    };
  }
  if (schema.kind === "set") {
    return {
      ...schema,
      element: mergeDiscoveredIntoSchema(schema.element, recordsByTag, `${tagPrefix}.el`),
    };
  }
  if (schema.kind === "union" && schema.members?.length > 0) {
    return {
      ...schema,
      members: [
        mergeDiscoveredIntoSchema(schema.members[0], recordsByTag, tagPrefix),
        ...schema.members.slice(1),
      ],
    };
  }
  if (schema.kind === "object") {
    const props = {};
    for (const [k, propInfo] of Object.entries(schema.props ?? {})) {
      props[k] = {
        ...propInfo,
        schema: mergeDiscoveredIntoSchema(propInfo.schema, recordsByTag, `${tagPrefix}.${k}`),
      };
    }
    if (schema.incomplete) {
      const rec = recordsByTag.get(`inc:${tagPrefix}`);
      if (rec && rec.props.size > 0) {
        for (const [k, child] of rec.props.entries()) {
          if (!(k in props)) {
            props[k] = { schema: recordToSchema(child, k), optional: false };
          }
        }
      }
    }
    return { ...schema, props };
  }
  return schema;
}

/**
 * Run `rawFn` once with recording Proxy values for any `unknown` or `external`
 * schema nodes, returning refined parameter schemas with discovered nested shapes.
 */
export function discoverShapeWithProxy(rawFn, params, { omitOptional = false } = {}) {
  const needs = params.some((p) => schemaNeedsDiscovery(p.schema));
  if (!needs || typeof rawFn !== "function") return params;

  const recordsByTag = new Map();
  const probeArgs = params.map((p, i) =>
    buildProbeValue(p.schema, recordsByTag, `p${i}`, null, 0, { omitOptional }),
  );

  const prevBudget = activeProbeBudget;
  activeProbeBudget = { ops: 0, maxOps: 1500 };
  try {
    const ret = rawFn(...probeArgs);
    if (ret && typeof ret.catch === "function") ret.catch(() => {});
  } catch {
    // Expected if proxy hits an unsupported operation or probe budget; recorded accesses remain valid.
  } finally {
    activeProbeBudget = prevBudget;
  }

  return params.map((p, i) => ({
    ...p,
    schema: mergeDiscoveredIntoSchema(p.schema, recordsByTag, `p${i}`),
  }));
}

// ---------------------------------------------------------------------------
// 3. Seed Synthesis & Correlated Variant Generation
// ---------------------------------------------------------------------------

function makeSampleString(propName, index = 0) {
  if (propName && /pkgPath|packagePath|jsonPath|manifestPath/i.test(propName)) {
    return `/tmp/pkg_${index}/package.json`;
  }
  if (propName && /^(?:code|source|sourceCode|jsCode|tsCode|script)$/i.test(propName)) {
    return `const x${index} = ${index};\n`;
  }
  if (propName && /className/i.test(propName)) {
    return "sym-class";
  }
  if (propName && /^(to|route|pathname)$/i.test(propName)) {
    return `/item/${index}`;
  }
  if (propName && /href|url/i.test(propName)) {
    return `https://example.com/item/${index}`;
  }
  if (propName && /host/i.test(propName)) {
    return "remote.example.com";
  }
  if (propName && /^(id|key)$/i.test(propName)) {
    return `r${index}`;
  }
  if (propName && /command|cmd/i.test(propName)) {
    return `cmd_${index}`;
  }
  if (propName && /shortcut/i.test(propName)) {
    return "Mod+K";
  }
  if (propName && /scope/i.test(propName)) {
    return "global";
  }
  if (propName && /kind|type/i.test(propName)) {
    return index === 0 ? "item" : `item_${index}`;
  }
  return index === 0 ? "sample" : `sample_${index}`;
}

const sharedSynthCallBudget = new Map();

function generateValueFromSchema(
  schema,
  {
    mode = "minimal",
    propName = null,
    index = 0,
    hint = null,
    ioBoundary = null,
    depth = 0,
    ancestors = null,
    currentObjectName = null,
    inFnReturn = false,
    plainData = false,
  } = {},
) {
  if (!schema) return mode === "minimal" ? "" : "sample";
  if (depth > 12) return mode === "minimal" ? null : {};

  if (schema.kind === "async-client") {
    if (plainData) {
      const out = {};
      for (const [k, propInfo] of Object.entries(schema.props ?? {})) {
        if (!propInfo?.optional) {
          out[k] = generateValueFromSchema(propInfo?.schema, {
            mode,
            propName: k,
            index,
            depth: depth + 1,
            plainData: true,
          });
        }
      }
      return out;
    }
    return buildAsyncClientProxyFromSchema(schema, {
      propName,
      ioBoundary,
      mode: "active",
      depth: depth + 1,
    });
  }
  if (schema.kind === "fluent-db") {
    if (plainData) return {};
    return buildFluentDbProxyFromSchema(schema, { propName, ioBoundary });
  }
  if (schema.kind === "logger") {
    if (plainData) return {};
    return createLoggerProxy();
  }
  if (schema.kind === "config") {
    if (plainData) return {};
    return createConfigProxy();
  }
  if (
    !plainData &&
    propName &&
    /^(?:log|logger)$/i.test(propName) &&
    (schema.kind === "object" || schema.kind === "unknown")
  ) {
    return createLoggerProxy();
  }
  if (
    !plainData &&
    propName &&
    /(?:Repository|Repo)$/.test(propName) &&
    (schema.kind === "object" || schema.kind === "unknown")
  ) {
    return createSymbolicClientProxy(propName, { ioBoundary });
  }
  if (schema.kind === "query-client") {
    return createQueryClientMock();
  }

  if (mode === "minimal") {
    if (schema.optional) return undefined;
    if (schema.nullable) return null;
  }

  switch (schema.kind) {
    case "string":
      if (mode === "minimal") {
        if (hint?.literals?.size > 0) {
          const firstStr = [...hint.literals].find((l) => typeof l === "string");
          if (firstStr !== undefined) return firstStr;
        }
        return "";
      }
      return makeSampleString(propName, index);
    case "number": {
      if (mode === "minimal") return 0;
      if (propName && /(?:concurren|parallel|worker|pool)/i.test(propName)) return 4;
      if (propName && /(?:batchSize|chunkSize|pageSize|perPage)/i.test(propName)) return 10;
      return index + 1;
    }
    case "boolean":
      if (
        propName &&
        /^_?(?:closing|closed|isClosed|aborted|isAborted|destroyed|isDestroyed|disposed|isDisposed|stopped|isStopped|cancell?ed|isCancell?ed|disabled|isDisabled|ignore|ignored|isIgnored|skip|skipped|hidden|isHidden)$/i.test(
          propName,
        )
      ) {
        return false;
      }
      return mode === "minimal" ? false : true;
    case "regexp":
      return /sample/;
    case "date":
      return new Date(1700000000000 + index * 1000);
    case "promise":
      return Promise.resolve(
        generateValueFromSchema(schema.inner, {
          mode,
          propName,
          index,
          ioBoundary,
          depth: depth + 1,
        }),
      );
    case "bigint":
      return mode === "minimal" ? 0n : BigInt(index + 1);
    case "undefined":
      return undefined;
    case "null":
      return null;
    case "function": {
      if (
        propName === "subscribe" &&
        (schema.returnSchema?.props?.unsubscribe || /observable/i.test(currentObjectName ?? ""))
      ) {
        return makeObservableSubscribeFn();
      }
      if (schema.isFetch || (propName && /fetch/i.test(propName))) {
        if (ioBoundary?.globals?.fetch) return ioBoundary.globals.fetch;
        const jsonText = '{"ok":true,"data":{}}';
        const rawBytes = new TextEncoder().encode(jsonText);
        return async () => ({
          ok: true,
          status: 200,
          statusText: "OK",
          headers: new Headers({ "content-type": "application/json" }),
          async json() {
            return { ok: true, data: {} };
          },
          async text() {
            return jsonText;
          },
          async arrayBuffer() {
            return rawBytes.buffer.slice(
              rawBytes.byteOffset,
              rawBytes.byteOffset + rawBytes.byteLength,
            );
          },
          async bytes() {
            return new Uint8Array(rawBytes);
          },
          body: { async cancel() {} },
        });
      }
      const retSchema = schema.returnSchema;
      if (!retSchema || retSchema.kind === "undefined" || retSchema.kind === "null") {
        return schema.isAsync ? async () => undefined : () => {};
      }
      if (schema.isAsync) {
        return async () =>
          generateValueFromSchema(retSchema, {
            mode,
            propName,
            index,
            ioBoundary,
            ancestors,
            currentObjectName,
            inFnReturn: true,
          });
      }
      if (
        retSchema.kind === "boolean" &&
        propName &&
        /^(?:step|hasNext|moveNext|advance|read|more)$/i.test(propName)
      ) {
        let stepCalls = 0;
        return () => ++stepCalls <= 2;
      }
      // Guard against infinite tree/parent-walk loops (`while (node.parent) node = store.get(node.parent)`)
      // and infinite recursive tree traversals (`visit(child)` over `values()`/`children()`), using a
      // shared per-method budget so freshly-minted chained closures (`index().get().values()`) are bounded too.
      if (
        (propName &&
          /(?:get|find|lookup|parent|resolve)/i.test(propName) &&
          (retSchema.optional || retSchema.nullable || retSchema.kind === "object")) ||
        retSchema.kind === "array" ||
        retSchema.kind === "map" ||
        retSchema.kind === "set" ||
        retSchema.iterable
      ) {
        const budgetKey = `${propName ?? "fn"}:${retSchema.kind}`;
        return () => {
          const now = Date.now();
          let entry = sharedSynthCallBudget.get(budgetKey);
          if (!entry || now - entry.ts > 50) {
            entry = { count: 0, ts: now };
            sharedSynthCallBudget.set(budgetKey, entry);
          }
          entry.ts = now;
          const isCollection =
            retSchema.kind === "array" ||
            retSchema.kind === "map" ||
            retSchema.kind === "set" ||
            retSchema.iterable;
          const limit = isCollection ? 8 : retSchema.optional || retSchema.nullable ? 128 : 8;
          if (++entry.count > limit) {
            if (retSchema.kind === "array") return [];
            if (retSchema.kind === "map") return new Map();
            if (retSchema.kind === "set") return new Set();
            if (retSchema.iterable) return { *[Symbol.iterator]() {} };
            if (
              retSchema.optional ||
              retSchema.nullable ||
              (propName && /(?:parent|ancestor)/i.test(propName))
            ) {
              return undefined;
            }
            const val = generateValueFromSchema(retSchema, {
              mode,
              propName,
              index,
              ioBoundary,
              depth: depth + 1,
              ancestors,
              currentObjectName,
              inFnReturn: true,
            });
            if (val && typeof val === "object") {
              if ("parentId" in val) val.parentId = undefined;
              const parentProp = retSchema.props?.parent;
              const parentHasRequiredObject =
                parentProp &&
                !parentProp.optional &&
                parentProp.schema?.kind === "object" &&
                Object.keys(parentProp.schema.props ?? {}).length > 0;
              if ("parent" in val && !parentHasRequiredObject) val.parent = undefined;
            }
            return val;
          }
          return generateValueFromSchema(retSchema, {
            mode,
            propName,
            index,
            ioBoundary,
            depth: depth + 1,
            ancestors,
            currentObjectName,
            inFnReturn: true,
          });
        };
      }
      return () =>
        generateValueFromSchema(retSchema, {
          mode,
          propName,
          index,
          ioBoundary,
          depth: depth + 1,
          ancestors,
          currentObjectName,
          inFnReturn: true,
        });
    }
    case "react-node":
      return mode === "minimal" ? null : `node_${index}`;
    case "literal":
      return schema.value;
    case "union": {
      if (schema.members?.length > 0) {
        return generateValueFromSchema(pickPreferredUnionMember(schema.members), {
          mode,
          propName,
          index,
          hint,
          ioBoundary,
          depth: depth + 1,
        });
      }
      return mode === "minimal" ? "" : "sample";
    }
    case "recursive-ref":
      if (
        inFnReturn &&
        schema.name &&
        schema.name !== currentObjectName &&
        !/^parent$/i.test(propName ?? "") &&
        ancestors?.has(schema.name)
      ) {
        return ancestors.get(schema.name);
      }
      return null;
    case "array": {
      if (mode === "minimal") {
        // Promise.race([]) / Promise.any([]) never settle; seed a single resolved Promise.
        if (schema.element?.kind === "promise") {
          return [
            generateValueFromSchema(schema.element, {
              mode: "active",
              propName,
              index: 0,
              ioBoundary,
              depth: depth + 1,
            }),
          ];
        }
        return [];
      }
      if (schemaContainsRecursiveRef(schema.element)) return [];
      const el0 = generateValueFromSchema(schema.element, {
        mode: "active",
        propName,
        index: 0,
        ioBoundary,
        depth: depth + 1,
      });
      const el1 = generateValueFromSchema(schema.element, {
        mode: "active",
        propName,
        index: 1,
        ioBoundary,
        depth: depth + 1,
      });
      if (
        (el0 === undefined && el1 === undefined) ||
        (el0 === null && el1 === null && schema.element?.kind !== "null")
      ) {
        return [];
      }
      return [el0, el1];
    }
    case "async-iterable": {
      const el = schema.element;
      const isEmptyOrUnknownEl =
        !el ||
        el.kind === "unknown" ||
        el.kind === "external" ||
        el.kind === "recursive-ref" ||
        (el.kind === "object" && Object.keys(el.props ?? {}).length === 0);
      const items =
        mode === "minimal" || isEmptyOrUnknownEl
          ? []
          : [
              generateValueFromSchema(el, {
                mode: "active",
                propName,
                index: 0,
                ioBoundary,
                depth: depth + 1,
              }),
              generateValueFromSchema(el, {
                mode: "active",
                propName,
                index: 1,
                ioBoundary,
                depth: depth + 1,
              }),
            ];
      return {
        async *[Symbol.asyncIterator]() {
          for (const item of items) yield item;
        },
        *[Symbol.iterator]() {
          for (const item of items) yield item;
        },
      };
    }
    case "constructor": {
      const instSchema = schema.instanceSchema;
      const ctorFn = function MockCtor() {
        if (instSchema && depth < 10) {
          return generateValueFromSchema(instSchema, {
            mode,
            propName,
            index,
            ioBoundary,
            depth: depth + 1,
            ancestors,
            currentObjectName,
            inFnReturn: true,
          });
        }
        return {};
      };
      for (const [k, propInfo] of Object.entries(schema.props ?? {})) {
        if (k === "prototype" || k === "length" || k === "name") continue;
        const subSchema = propInfo.optional
          ? { ...propInfo.schema, optional: true }
          : propInfo.schema;
        ctorFn[k] = generateValueFromSchema(subSchema, {
          mode,
          propName: k,
          index,
          ioBoundary,
          depth: depth + 1,
          ancestors,
          currentObjectName: schema.name ?? currentObjectName,
          inFnReturn,
        });
      }
      return ctorFn;
    }
    case "map": {
      if (mode === "minimal" || schemaContainsRecursiveRef(schema.value) || depth >= 4) {
        return new Map();
      }
      const k0 = schema.key?.kind === "number" ? 0 : makeSampleString("id", 0);
      const v0 = generateValueFromSchema(schema.value, {
        mode: "active",
        propName,
        index: 0,
        ioBoundary,
        depth: depth + 1,
      });
      return new Map([[k0, v0]]);
    }
    case "set": {
      if (mode === "minimal" || schemaContainsRecursiveRef(schema.element) || depth >= 4) {
        return new Set();
      }
      const e0 = generateValueFromSchema(schema.element, {
        mode: "active",
        propName,
        index: 0,
        ioBoundary,
        depth: depth + 1,
      });
      if (e0 === undefined || (e0 === null && schema.element?.kind !== "null")) {
        return new Set();
      }
      return new Set([e0]);
    }
    case "record": {
      if (mode === "minimal" || depth >= 5) {
        return {};
      }
      const v0 = generateValueFromSchema(schema.value, {
        mode: "active",
        propName,
        index: 0,
        ioBoundary,
        depth: depth + 1,
      });
      if (v0 === undefined || (v0 === null && schema.value?.kind !== "null")) {
        return {};
      }
      const base = { k0: v0, sample: v0 };
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (
            typeof prop === "symbol" ||
            prop in target ||
            prop in Object.prototype ||
            prop === "then" ||
            prop === "toJSON" ||
            prop === "__proto__"
          ) {
            return Reflect.get(target, prop, receiver);
          }
          return v0;
        },
      });
    }
    case "tuple": {
      return (schema.elements ?? []).map((el, i) =>
        generateValueFromSchema(el, { mode, propName, index: i, ioBoundary, depth: depth + 1 }),
      );
    }
    case "object": {
      const obj = {};
      const nextAncestors = new Map(ancestors ?? []);
      if (schema.name) nextAncestors.set(schema.name, obj);
      for (const [k, propInfo] of Object.entries(schema.props ?? {})) {
        const subSchema = propInfo.optional
          ? { ...propInfo.schema, optional: true }
          : propInfo.schema;
        obj[k] = generateValueFromSchema(subSchema, {
          mode,
          propName: k,
          index,
          ioBoundary,
          depth: depth + 1,
          ancestors: nextAncestors,
          currentObjectName: schema.name ?? currentObjectName,
          inFnReturn,
        });
      }
      if (mode === "active" && depth <= 2) {
        correlateObjectGraph(obj, schema, ioBoundary, depth);
      }
      if (schema.iterable) {
        obj[Symbol.iterator] = function* () {
          yield { id: "item_0", key: "item_0", name: "item_0", value: "sym_0" };
          yield { id: "item_1", key: "item_1", name: "item_1", value: "sym_1" };
        };
      }
      if (schema.asyncIterable) {
        obj[Symbol.asyncIterator] = async function* () {
          yield { id: "item_0", key: "item_0", name: "item_0", value: "sym_0" };
          yield { id: "item_1", key: "item_1", name: "item_1", value: "sym_1" };
        };
      }
      return obj;
    }
    case "external": {
      const builtin = makeBuiltinExternalValue(schema.name, index, ioBoundary);
      if (builtin !== undefined) return builtin;
      if (hint?.literals?.size > 0) {
        const first = [...hint.literals][0];
        return mode === "minimal" ? first : `${first}_alt`;
      }
      return mode === "minimal" ? "" : makeSampleString(propName, index);
    }
    case "unknown":
    default: {
      if (hint?.literals?.size > 0) {
        const first = [...hint.literals][0];
        return mode === "minimal" ? first : `${first}_alt`;
      }
      return mode === "minimal" ? "" : makeSampleString(propName, index);
    }
  }
}

function objectKeyJaccard(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return 0;
  if (Array.isArray(a) || Array.isArray(b)) return 0;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length === 0 || keysB.length === 0) return 0;
  const setB = new Set(keysB);
  let overlap = 0;
  for (const k of keysA) {
    if (setB.has(k)) overlap++;
  }
  const union = keysA.length + keysB.length - overlap;
  return union > 0 ? overlap / union : 0;
}

function normalizePoolStem(name) {
  let s = name.toLowerCase();
  s = s.replace(/(?:byid|bykey|byslug|map|index|lookup|list|items|array)$/, "");
  if (s.endsWith("ies") && s.length > 4) s = s.slice(0, -3) + "y";
  else if (s.endsWith("ches") || s.endsWith("shes") || s.endsWith("xes") || s.endsWith("zes"))
    s = s.slice(0, -2);
  else if (s.endsWith("s") && s.length > 2) s = s.slice(0, -1);
  return s;
}

function correlateObjectGraph(obj, objSchema = null, ioBoundary = null, depth = 0) {
  if (depth > 2 || !isPlainScalableObject(obj)) return;

  let resolvedObjSchema = objSchema;
  if (resolvedObjSchema?.kind === "union" && Array.isArray(resolvedObjSchema.members)) {
    const objMembers = resolvedObjSchema.members.filter((m) => m?.kind === "object" && m.props);
    const discKey = ["kind", "type", "format", "tag", "mode"].find(
      (k) => typeof obj[k] === "string",
    );
    resolvedObjSchema =
      (discKey
        ? objMembers.find(
            (m) =>
              m.props[discKey]?.schema?.kind === "literal" &&
              m.props[discKey].schema.value === obj[discKey],
          )
        : null) ??
      objMembers[0] ??
      resolvedObjSchema;
  }
  const schemaProps = resolvedObjSchema?.kind === "object" ? (resolvedObjSchema.props ?? {}) : null;

  // 1. Collect entity pools from arrays of objects with string `id`/`key` fields
  const pools = [];
  for (const [propName, val] of Object.entries(obj)) {
    if (Array.isArray(val) && val.length > 0 && isPlainScalableObject(val[0])) {
      const keyField =
        typeof val[0].id === "string"
          ? "id"
          : typeof val[0].key === "string"
            ? "key"
            : typeof val[0].slug === "string"
              ? "slug"
              : null;
      if (!keyField) continue;
      const ids = [];
      for (let i = 0; i < val.length; i++) {
        if (!val[i] || typeof val[i] !== "object") continue;
        if (typeof val[i][keyField] !== "string" || val[i][keyField].length === 0) {
          val[i][keyField] = `r_${i}`;
        }
        ids.push(val[i][keyField]);
      }
      if (ids.length > 0) {
        pools.push({
          propName,
          stem: normalizePoolStem(propName),
          keyField,
          items: val,
          ids,
          sample: val[0],
          fromArray: true,
        });
      }
    }
  }

  // Also collect pools from Maps of objects (when no array pool with the same stem exists)
  for (const [propName, val] of Object.entries(obj)) {
    if (val instanceof Map && val.size > 0) {
      const firstEntry = [...val.entries()][0];
      if (!firstEntry || typeof firstEntry[0] !== "string") continue;
      const stem = normalizePoolStem(propName);
      if (pools.some((p) => p.stem === stem)) continue;
      const ids = [...val.keys()].filter((k) => typeof k === "string");
      const items = [...val.values()];
      if (ids.length > 0) {
        pools.push({
          propName,
          stem,
          keyField:
            isPlainScalableObject(items[0]) && typeof items[0].id === "string" ? "id" : "key",
          items,
          ids,
          sample: isPlainScalableObject(items[0]) ? items[0] : null,
          fromArray: false,
        });
      }
    }
  }

  if (pools.length === 0) return;

  const primaryPool =
    pools.find((p) =>
      /^(?:people|persons|nodes|items|entities|records|rows|users|vertices)$/.test(
        p.propName.toLowerCase(),
      ),
    ) ??
    pools.find((p) => p.fromArray && p.keyField === "id") ??
    pools.find((p) => p.fromArray) ??
    pools[0];

  // 2. Synchronize sibling Map<string, V> properties with entity pools
  for (const [mapKey, mapVal] of Object.entries(obj)) {
    if (!(mapVal instanceof Map)) continue;
    const mapPropSchema = schemaProps?.[mapKey]?.schema;
    const mapValSchema = mapPropSchema?.kind === "map" ? mapPropSchema.value : null;
    const sampleVal = [...mapVal.values()][0];
    const mapStem = normalizePoolStem(mapKey);

    // 2a. Direct entity map (e.g. `byId` -> `people`, `branchByKey` -> `branches`)
    let directPool = null;
    let bestScore = 0;
    for (const pool of pools) {
      if (!pool.fromArray || !pool.sample) continue;
      const score = isPlainScalableObject(sampleVal) ? objectKeyJaccard(sampleVal, pool.sample) : 0;
      const nameMatch =
        (mapKey.toLowerCase() === "byid" && pool === primaryPool) ||
        (mapStem.length >= 3 &&
          (pool.stem === mapStem || pool.propName.toLowerCase().includes(mapStem)));
      const combined = score + (nameMatch ? 0.35 : 0);
      if ((score >= 0.5 || nameMatch) && combined > bestScore) {
        bestScore = combined;
        directPool = pool;
      }
    }
    if (
      directPool &&
      (!isPlainScalableObject(sampleVal) || objectKeyJaccard(sampleVal, directPool.sample) >= 0.5)
    ) {
      const synced = new Map();
      for (const item of directPool.items) {
        const id = item[directPool.keyField];
        if (mapVal.has(id)) {
          synced.set(id, mapVal.get(id));
        } else {
          synced.set(id, item);
        }
      }
      obj[mapKey] = synced;
      continue;
    }

    // 2b. Derived per-entity map whose value wraps a pool entity (e.g. `trajectories: Map<string, { person: PrintPerson, ... }>`)
    if (isPlainScalableObject(sampleVal) && primaryPool?.fromArray) {
      let wrappedProp = null;
      let wrappedPool = null;
      for (const [vk, vv] of Object.entries(sampleVal)) {
        if (!isPlainScalableObject(vv)) continue;
        for (const pool of pools) {
          if (!pool.fromArray || !pool.sample) continue;
          if (objectKeyJaccard(vv, pool.sample) >= 0.6) {
            wrappedProp = vk;
            wrappedPool = pool;
            break;
          }
        }
        if (wrappedPool) break;
      }
      if (wrappedPool) {
        const synced = new Map();
        for (let i = 0; i < wrappedPool.items.length; i++) {
          const entity = wrappedPool.items[i];
          const entityId = entity[wrappedPool.keyField];
          let valCopy;
          if (mapVal.has(entityId) && isPlainScalableObject(mapVal.get(entityId))) {
            valCopy = { ...mapVal.get(entityId), [wrappedProp]: entity };
          } else if (mapValSchema) {
            valCopy = generateValueFromSchema(mapValSchema, {
              mode: "active",
              propName: mapKey,
              index: i,
              ioBoundary,
              depth: depth + 1,
            });
            if (isPlainScalableObject(valCopy)) valCopy[wrappedProp] = entity;
          } else {
            valCopy = cloneElementWithIndex(sampleVal, i, null);
            if (isPlainScalableObject(valCopy)) valCopy[wrappedProp] = entity;
          }
          synced.set(entityId, valCopy);
        }
        obj[mapKey] = synced;
      }
    }
  }

  // 3. Bind entity-shaped singleton fields (e.g. `focalPerson`, `focalSpouse`, `root`) to real pool items
  let singletonMatchCount = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (!primaryPool?.fromArray || !primaryPool.sample) continue;
    if (isPlainScalableObject(v) && objectKeyJaccard(v, primaryPool.sample) >= 0.7) {
      obj[k] = primaryPool.items[singletonMatchCount % primaryPool.items.length];
      singletonMatchCount++;
      continue;
    }
    if (v === null && schemaProps?.[k]?.schema?.kind === "object") {
      const propKeys = Object.keys(schemaProps[k].schema.props ?? {});
      const sampleKeys = new Set(Object.keys(primaryPool.sample));
      let overlap = 0;
      for (const pk of propKeys) if (sampleKeys.has(pk)) overlap++;
      const union = propKeys.length + sampleKeys.size - overlap;
      if (union > 0 && overlap / union >= 0.7) {
        obj[k] = primaryPool.items[singletonMatchCount % primaryPool.items.length];
        singletonMatchCount++;
      }
    }
  }

  // 4. Resolve foreign-key fields & edge tuples recursively
  function resolvePoolForField(fieldName) {
    const lower = fieldName.toLowerCase();
    // Self-referential graph relation arrays
    if (/^(?:parents|children|spouses|siblings|neighbors|members|participants)$/.test(lower)) {
      return { pool: primaryPool, avoidSelf: true };
    }
    const fkMatch = fieldName.match(/^(.+?)(?:_?Ids?|_?Keys?|_?Slugs?)$/);
    if (!fkMatch) return null;
    const rawStem = fkMatch[1].toLowerCase().replace(/_$/, "");
    if (!rawStem) return null;
    const normStem = normalizePoolStem(rawStem);

    // Direct or suffix match against discovered pools (e.g. `band` -> `placeBands`, `branch` -> `branches`)
    for (const pool of pools) {
      if (
        pool.stem === normStem ||
        pool.stem === rawStem ||
        pool.propName.toLowerCase() === rawStem ||
        pool.propName.toLowerCase().endsWith(rawStem + "s") ||
        pool.stem.endsWith(normStem)
      ) {
        return { pool, avoidSelf: false };
      }
    }
    if (
      /^(?:person|parent|child|spouse|focalperson|from|to|node|entity|item|author|owner|user)$/.test(
        rawStem,
      )
    ) {
      return { pool: primaryPool, avoidSelf: /^(?:parent|child|spouse)$/.test(rawStem) };
    }
    return null;
  }

  const visited = new WeakSet();

  function correlateNode(node, idx = 0, selfId = null, depth = 0) {
    if (!node || typeof node !== "object" || depth > 5) return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      // Array of 2-element string tuples: `[string, string][]` (e.g. `parentChildEdges`, `spousePairs`)
      if (
        primaryPool &&
        node.length > 0 &&
        Array.isArray(node[0]) &&
        node[0].length === 2 &&
        typeof node[0][0] === "string" &&
        typeof node[0][1] === "string"
      ) {
        const ids = primaryPool.ids;
        for (let i = 0; i < node.length; i++) {
          if (Array.isArray(node[i]) && node[i].length === 2) {
            node[i] = [ids[i % ids.length], ids[(i + 1) % ids.length]];
          }
        }
        return;
      }
      for (let i = 0; i < node.length; i++) {
        const el = node[i];
        const elId = isPlainScalableObject(el) && typeof el.id === "string" ? el.id : null;
        correlateNode(el, depth === 0 ? i : idx + i, elId ?? selfId, depth + 1);
      }
      return;
    }

    if (node instanceof Map) {
      let i = 0;
      for (const [mk, mv] of node.entries()) {
        correlateNode(mv, i++, typeof mk === "string" ? mk : null, depth + 1);
      }
      return;
    }

    if (!isPlainScalableObject(node)) return;

    for (const [k, v] of Object.entries(node)) {
      // 2-element string tuple property (e.g. `pair: [string, string]`)
      if (
        primaryPool &&
        Array.isArray(v) &&
        v.length === 2 &&
        typeof v[0] === "string" &&
        typeof v[1] === "string" &&
        /(?:pair|edge|link|tuple)/i.test(k)
      ) {
        const ids = primaryPool.ids;
        node[k] = [ids[idx % ids.length], ids[(idx + 1) % ids.length]];
        continue;
      }

      const fk = resolvePoolForField(k);
      if (fk && fk.pool && fk.pool.ids.length > 0) {
        const ids = fk.pool.ids;
        if (typeof v === "string") {
          let targetIdx = idx % ids.length;
          if (fk.avoidSelf && selfId && ids.length >= 2 && ids[targetIdx] === selfId) {
            targetIdx = (targetIdx + 1) % ids.length;
          }
          node[k] = ids[targetIdx];
          continue;
        }
        if (Array.isArray(v) && (v.length === 0 || typeof v[0] === "string")) {
          if (fk.avoidSelf && selfId && ids.length >= 2) {
            const other = ids.find((id) => id !== selfId) ?? ids[0];
            node[k] = [other];
          } else {
            node[k] = [ids[idx % ids.length]];
          }
          continue;
        }
        if (v instanceof Set) {
          node[k] = new Set(ids);
          continue;
        }
      }

      if (v && typeof v === "object") {
        correlateNode(v, idx, selfId, depth + 1);
      }
    }
  }

  correlateNode(obj, 0, null, 0);
}

function findObjectKeyField(objSchema) {
  if (!objSchema || objSchema.kind !== "object") return null;
  const keys = Object.keys(objSchema.props ?? {});
  for (const preferred of ["id", "key", "command", "name"]) {
    if (keys.includes(preferred)) return preferred;
  }
  for (const k of keys) {
    if (objSchema.props[k]?.schema?.kind === "string") return k;
  }
  return keys[0] ?? null;
}

function mutateNonKeyField(obj, keyField) {
  const copy = { ...obj };
  let mutated = false;
  for (const [k, v] of Object.entries(copy)) {
    if (k === keyField) continue;
    if (typeof v === "string") {
      copy[k] = `${v}_changed`;
      mutated = true;
      break;
    }
    if (typeof v === "number") {
      copy[k] = v + 99;
      mutated = true;
      break;
    }
    if (typeof v === "boolean") {
      copy[k] = !v;
      mutated = true;
      break;
    }
  }
  if (!mutated) copy.__diff = "changed";
  return copy;
}

function generateObjectCorrelatedVariants(objSchema) {
  const variants = [];
  if (!objSchema || objSchema.kind !== "object") return variants;

  const props = objSchema.props ?? {};
  const arrayProps = [];
  const mapProps = [];
  const setProps = [];
  const scalarProps = [];

  for (const [k, info] of Object.entries(props)) {
    const s = info.schema;
    if (s.kind === "array") arrayProps.push([k, s]);
    else if (s.kind === "map") mapProps.push([k, s]);
    else if (s.kind === "set") setProps.push([k, s]);
    else if (s.kind === "string" || s.kind === "number") scalarProps.push([k, s]);
  }

  // Correlated Pattern A: Array<Object> + Map<K, Object>
  if (arrayProps.length > 0 && mapProps.length > 0) {
    for (const [arrKey, arrSchema] of arrayProps) {
      if (arrSchema.element?.kind !== "object") continue;
      const keyField = findObjectKeyField(arrSchema.element);
      if (!keyField) continue;

      const arrElemKeys = new Set(Object.keys(arrSchema.element.props ?? {}));
      const matchingMaps = mapProps.filter(([, mapSchema]) => {
        if (
          !mapSchema.value ||
          mapSchema.value.kind === "unknown" ||
          mapSchema.value.kind === "external"
        ) {
          return true;
        }
        if (mapSchema.value.kind !== "object") return false;
        const valKeys = Object.keys(mapSchema.value.props ?? {});
        if (valKeys.length === 0 || arrElemKeys.size === 0) return false;
        let overlap = 0;
        for (const k of valKeys) if (arrElemKeys.has(k)) overlap++;
        const union = valKeys.length + arrElemKeys.size - overlap;
        return union > 0 && overlap / union >= 0.5;
      });
      if (matchingMaps.length === 0) continue;

      const base = generateValueFromSchema(objSchema, { mode: "active", index: 0 });
      const item0 = generateValueFromSchema(arrSchema.element, { mode: "active", index: 0 });
      const id0 = item0[keyField] ?? "r0";
      item0[keyField] = id0;

      // Variant 1: Correlated identical copy (same key, equal fields)
      const equalVariant = { ...base, [arrKey]: [item0] };
      for (const [mapKey] of matchingMaps) {
        equalVariant[mapKey] = new Map([[id0, { ...item0 }]]);
      }
      correlateObjectGraph(equalVariant, objSchema);
      variants.push(equalVariant);

      // Variant 2: Correlated modified non-key field (triggers diff / cache-miss branch)
      const diffFieldVariant = { ...base, [arrKey]: [{ ...item0 }] };
      for (const [mapKey] of matchingMaps) {
        diffFieldVariant[mapKey] = new Map([[id0, mutateNonKeyField(item0, keyField)]]);
      }
      correlateObjectGraph(diffFieldVariant, objSchema);
      variants.push(diffFieldVariant);

      // Variant 3: Correlated same-signature + different extra payload (triggers deep-diff / JSON.stringify)
      const deepDiffVariant = { ...base, [arrKey]: [{ ...item0, payload: "a" }] };
      for (const [mapKey] of matchingMaps) {
        deepDiffVariant[mapKey] = new Map([[id0, { ...item0, payload: "b" }]]);
      }
      correlateObjectGraph(deepDiffVariant, objSchema);
      variants.push(deepDiffVariant);
    }
  }

  // Correlated Pattern B: Scalar field K + Array<Object> containing field K (e.g. `command` + `defaults: Array<{ command, ... }>`)
  if (arrayProps.length > 0 && scalarProps.length > 0) {
    for (const [arrKey, arrSchema] of arrayProps) {
      if (arrSchema.element?.kind !== "object") continue;
      const elemProps = arrSchema.element.props ?? {};
      for (const [scalarKey] of scalarProps) {
        if (!elemProps[scalarKey]) continue;
        const base = generateValueFromSchema(objSchema, { mode: "active", index: 0 });
        const item0 = generateValueFromSchema(arrSchema.element, { mode: "active", index: 0 });
        const item1 = generateValueFromSchema(arrSchema.element, { mode: "active", index: 0 });
        const sharedVal = base[scalarKey];
        item0[scalarKey] = sharedVal;
        item1[scalarKey] = typeof sharedVal === "string" ? `${sharedVal}_1` : Number(sharedVal) + 1;
        variants.push({
          ...base,
          [arrKey]: [item0, item1],
        });
      }
    }
  }

  // Correlated Pattern C: Array<Object> + Set<K>
  if (arrayProps.length > 0 && setProps.length > 0) {
    for (const [arrKey, arrSchema] of arrayProps) {
      if (arrSchema.element?.kind !== "object") continue;
      const keyField = findObjectKeyField(arrSchema.element);
      if (!keyField) continue;
      const base = generateValueFromSchema(objSchema, { mode: "active", index: 0 });
      const item0 = generateValueFromSchema(arrSchema.element, { mode: "active", index: 0 });
      const setVariant = { ...base, [arrKey]: [item0] };
      for (const [setKey] of setProps) {
        setVariant[setKey] = new Set([item0[keyField]]);
      }
      variants.push(setVariant);
    }
  }

  return variants;
}

function generateParamVariants(param, hint, { ioBoundary = null } = {}) {
  const variants = [];
  const schema = param.schema;

  // Always include an active/populated variant
  variants.push(
    generateValueFromSchema(schema, { mode: "active", propName: param.name, hint, ioBoundary }),
  );

  // Union members (discriminated unions or literal unions)
  if (schema.kind === "union" && schema.members?.length > 1) {
    for (const member of schema.members) {
      variants.push(
        generateValueFromSchema(member, { mode: "active", propName: param.name, hint, ioBoundary }),
      );
    }
  }

  // Correlated object variants
  if (schema.kind === "object") {
    variants.push(...generateObjectCorrelatedVariants(schema));
  }

  // Body literal variants (e.g. `initiator === "user"` -> also try non-matching `"other"`)
  if (hint?.literals?.size > 0) {
    for (const lit of hint.literals) {
      variants.push(lit);
      if (typeof lit === "string") variants.push(`${lit}_other`);
    }
  }

  return variants;
}

// ---------------------------------------------------------------------------
// 4. Generic Parametric Scaler
// ---------------------------------------------------------------------------

const NON_KEY_COUNT_FIELD_RE =
  /(?:count|size|length|len|repeat|times|steps|iterations|samples|frames|limit|capacity|width|height|depth|span)$/i;

function detectVaryingKeyField(arr, parentObj = null) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const first = arr[0];
  if (!first || typeof first !== "object") return null;

  // Prefer explicit primary key fields (`id`, `key`) before falling back to parent-shared fields like `title`.
  if (typeof first.id === "string" || typeof first.id === "number") return "id";
  if (typeof first.key === "string" || typeof first.key === "number") return "key";

  // If a parent object has a scalar field matching a field on the element, that's the key!
  if (parentObj && typeof parentObj === "object") {
    for (const [k, v] of Object.entries(parentObj)) {
      if (
        (typeof v === "string" || (typeof v === "number" && !NON_KEY_COUNT_FIELD_RE.test(k))) &&
        k in first
      ) {
        return k;
      }
    }
  }

  // If arr has >=2 elements, find a field that differs between element 0 and element 1
  if (arr.length >= 2 && arr[1] && typeof arr[1] === "object") {
    for (const k of Object.keys(first)) {
      if (
        first[k] !== arr[1][k] &&
        (typeof first[k] === "string" ||
          (typeof first[k] === "number" && !NON_KEY_COUNT_FIELD_RE.test(k)))
      ) {
        return k;
      }
    }
  }

  for (const preferred of ["id", "key", "path", "childId", "gen", "command", "name", "label"]) {
    if (preferred in first) return preferred;
  }
  return null;
}

function cloneElementWithIndex(
  sample,
  index,
  keyField,
  preserveFirstKeyValue = null,
  elemSchema = null,
  depth = 0,
) {
  if (!sample || typeof sample !== "object") {
    return typeof sample === "string" ? `${sample}_${index}` : sample;
  }
  if (utilTypes.isProxy(sample)) {
    return sample;
  }
  if (sample instanceof Promise || typeof sample.then === "function") {
    return Promise.resolve(`r_${index}`);
  }
  if (Array.isArray(sample)) {
    // For numeric 2-tuples `[start, end]` (e.g. frame/byte ranges), shift both endpoints
    // together so the span `end - start` stays constant O(1) instead of growing as O(N^2).
    if (sample.length === 2 && typeof sample[0] === "number" && typeof sample[1] === "number") {
      const span = Math.abs(sample[1] - sample[0]) + 1;
      const offset = index * span;
      return [sample[0] + offset, sample[1] + offset];
    }
    // Preserve index 0 of tuples (often a numeric or string discriminant tag like `[0, ...]`)
    return sample.map((el, elIdx) =>
      typeof el === "string"
        ? index === 0 || elIdx === 0
          ? el
          : `r_${index}`
        : typeof el === "number"
          ? elIdx === 0
            ? el
            : el + index
          : el,
    );
  }
  const clone = { ...sample };
  const schemaProps = elemSchema?.kind === "object" ? (elemSchema.props ?? {}) : null;

  for (const [k, v] of Object.entries(clone)) {
    if (k === keyField) {
      if (index === 0 && preserveFirstKeyValue !== null) {
        clone[k] = preserveFirstKeyValue;
      } else if (typeof v === "string") {
        clone[k] = `r_${index}`;
      } else if (typeof v === "number" && !NON_KEY_COUNT_FIELD_RE.test(k)) {
        clone[k] = index;
      }
    } else if (typeof v === "number" && /(seq|sequence|index|idx|At|Start|End)$/i.test(k)) {
      clone[k] = v + index;
    } else if (Array.isArray(v) && depth < 3) {
      const innerSchema = schemaProps?.[k]?.schema;
      const innerElemSchema = innerSchema?.kind === "array" ? innerSchema.element : null;
      if (v.length === 0 && innerElemSchema && !schemaContainsRecursiveRef(innerElemSchema)) {
        clone[k] = [
          generateValueFromSchema(innerElemSchema, {
            mode: "active",
            propName: k,
            index: index * 2,
          }),
          generateValueFromSchema(innerElemSchema, {
            mode: "active",
            propName: k,
            index: index * 2 + 1,
          }),
        ];
      } else if (v.length > 0) {
        const innerKeyField = detectVaryingKeyField(v, clone);
        clone[k] = v.map((innerEl, j) =>
          cloneElementWithIndex(
            innerEl,
            index * v.length + j,
            innerKeyField,
            null,
            innerElemSchema,
            depth + 1,
          ),
        );
      }
    } else if (isPlainScalableObject(v) && depth < 3) {
      const innerSchema = schemaProps?.[k]?.schema ?? null;
      if (objectHasCollection(v, depth + 1)) {
        clone[k] = cloneElementWithIndex(
          v,
          index,
          detectVaryingKeyField([v], clone),
          null,
          innerSchema,
          depth + 1,
        );
      }
    }
  }

  if (schemaProps && depth < 3) {
    for (const [k, propInfo] of Object.entries(schemaProps)) {
      if (
        clone[k] === undefined &&
        !propInfo.optional &&
        propInfo.schema?.kind === "array" &&
        !schemaContainsRecursiveRef(propInfo.schema.element)
      ) {
        const innerElemSchema = propInfo.schema.element;
        clone[k] = [
          generateValueFromSchema(innerElemSchema, {
            mode: "active",
            propName: k,
            index: index * 2,
          }),
          generateValueFromSchema(innerElemSchema, {
            mode: "active",
            propName: k,
            index: index * 2 + 1,
          }),
        ];
      }
    }
  }

  return clone;
}

function isPlainScalableObject(v) {
  return (
    Boolean(v) &&
    typeof v === "object" &&
    !utilTypes.isProxy(v) &&
    !Array.isArray(v) &&
    !(v instanceof Map) &&
    !(v instanceof Set) &&
    !(v instanceof Date) &&
    !(v instanceof RegExp) &&
    !(typeof AbortSignal === "function" && v instanceof AbortSignal) &&
    !(typeof AbortController === "function" && v instanceof AbortController)
  );
}

function isCapLimitField(propName) {
  return (
    /^(?:max|limit|top|cap|requestedMax)/i.test(propName) ||
    /(?:Limit|Max|Cap|Top|MaxResults|PerKind)$/.test(propName)
  );
}

function safeObjectEntries(obj) {
  let keys;
  try {
    keys = Object.keys(obj);
  } catch {
    return [];
  }
  const entries = [];
  for (const k of keys) {
    try {
      entries.push([k, obj[k]]);
    } catch {
      // Skip properties with throwing getters (e.g. target-mutated reactive getters).
    }
  }
  return entries;
}

function objectHasCollection(obj, depth = 0) {
  if (!isPlainScalableObject(obj) || depth > 3) return false;
  return safeObjectEntries(obj).some(
    ([, v]) =>
      Array.isArray(v) ||
      v instanceof Map ||
      v instanceof Set ||
      (depth < 3 && isPlainScalableObject(v) && objectHasCollection(v, depth + 1)),
  );
}

function scaleObjectWithCollections(
  tmpl,
  n,
  depth = 0,
  keyCtx = { primaryKeys: null, primaryKeyField: null },
  objSchema = null,
) {
  const entries = safeObjectEntries(tmpl);
  const result = Object.fromEntries(entries);
  const arrayEntries = entries.filter(([, v]) => Array.isArray(v));
  const mapEntries = entries.filter(([, v]) => v instanceof Map);
  const setEntries = entries.filter(([, v]) => v instanceof Set);
  const nestedObjEntries =
    depth < 3
      ? entries.filter(([, v]) => isPlainScalableObject(v) && objectHasCollection(v, depth + 1))
      : [];

  // Raise positive cap/limit fields (e.g. requestedMaxResults, limitPerKind, topRuns)
  // so scaled collections are not truncated at N=1.
  for (const [k, v] of entries) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0 && v < n && isCapLimitField(k)) {
      result[k] = Math.max(v, n * 4);
    }
  }

  // Build scaled arrays and record generated keys for lockstep Map/Set scaling
  let localPrimaryKeys = null;
  let localPrimaryKeyField = null;
  const scaledArrays = [];
  const hasAnyNonEmptyArray = arrayEntries.some(([, v]) => v.length > 0);
  const hasAnyNonEmptyCollection =
    hasAnyNonEmptyArray ||
    mapEntries.some(([, v]) => v.size > 0) ||
    setEntries.some(([, v]) => v.size > 0);
  let resolvedObjSchema = objSchema;
  if (resolvedObjSchema?.kind === "union" && Array.isArray(resolvedObjSchema.members)) {
    const objMembers = resolvedObjSchema.members.filter((m) => m?.kind === "object" && m.props);
    const discKey = ["kind", "type", "format", "tag", "mode"].find(
      (k) => typeof tmpl[k] === "string",
    );
    resolvedObjSchema =
      (discKey
        ? objMembers.find(
            (m) =>
              m.props[discKey]?.schema?.kind === "literal" &&
              m.props[discKey].schema.value === tmpl[discKey],
          )
        : null) ??
      objMembers[0] ??
      resolvedObjSchema;
  }
  const schemaProps = resolvedObjSchema?.kind === "object" ? (resolvedObjSchema.props ?? {}) : null;

  const hasDataArraySibling = arrayEntries.some(([k]) =>
    /(?:^|_)(?:rows|items|records|entries|results|people|events|nodes|files|targets)$/i.test(k),
  );

  for (const [arrKey, arrVal] of arrayEntries) {
    if (arrVal.length === 0 && hasAnyNonEmptyArray) {
      result[arrKey] = [];
      continue;
    }
    // Keep column/header metadata arrays at fixed small size when a sibling data array is scaled
    // so table formatting (rows x headers) doesn't falsely scale as O(N^2).
    if (
      hasDataArraySibling &&
      /(?:^|_)(?:headers|columns|fields)$/i.test(arrKey) &&
      arrVal.length > 0
    ) {
      result[arrKey] = arrVal.slice();
      continue;
    }
    const arrPropSchema = schemaProps?.[arrKey]?.schema;
    const elemSchema = arrPropSchema?.kind === "array" ? arrPropSchema.element : null;
    if (arrVal.length === 0 && elemSchema && schemaContainsRecursiveRef(elemSchema)) {
      result[arrKey] = [];
      continue;
    }
    const sample =
      arrVal[0] ??
      (elemSchema
        ? generateValueFromSchema(elemSchema, { mode: "active", propName: arrKey, index: 0 })
        : { id: "r_0" });
    if (sample === null && arrVal.length === 0 && elemSchema?.kind !== "null") {
      result[arrKey] = [];
      continue;
    }
    const keyField = detectVaryingKeyField(arrVal.length > 0 ? arrVal : [sample], tmpl);
    const parentMatchVal =
      keyField && (typeof tmpl[keyField] === "string" || typeof tmpl[keyField] === "number")
        ? tmpl[keyField]
        : null;

    const scaledArr = [];
    const keys = [];
    for (let i = 0; i < n; i++) {
      const item = cloneElementWithIndex(sample, i, keyField, parentMatchVal, elemSchema);
      scaledArr.push(item);
      if (keyField && item && typeof item === "object" && !Array.isArray(item)) {
        keys.push(item[keyField]);
      } else {
        keys.push(`r_${i}`);
      }
    }
    result[arrKey] = scaledArr;
    scaledArrays.push({ arrKey, items: scaledArr, keys, keyField, sample });
    if (!localPrimaryKeys) {
      localPrimaryKeys = keys;
      localPrimaryKeyField = keyField;
    }
    if (!keyCtx.primaryKeys) {
      keyCtx.primaryKeys = keys;
      keyCtx.primaryKeyField = keyField;
    }
  }

  for (const [nestedKey, nestedVal] of nestedObjEntries) {
    const nestedSchema = schemaProps?.[nestedKey]?.schema ?? null;
    result[nestedKey] = scaleObjectWithCollections(nestedVal, n, depth + 1, keyCtx, nestedSchema);
  }

  const effectiveKeys = localPrimaryKeys ?? keyCtx.primaryKeys;
  const effectiveKeyField = localPrimaryKeyField ?? keyCtx.primaryKeyField ?? "id";

  function findMatchingArrayForMap(mapKey, sampleVal) {
    if (scaledArrays.length === 0) return null;
    if (sampleVal && typeof sampleVal === "object" && !Array.isArray(sampleVal)) {
      const valKeys = new Set(Object.keys(sampleVal));
      let best = null;
      let bestScore = 0;
      for (const sa of scaledArrays) {
        if (!sa.sample || typeof sa.sample !== "object" || Array.isArray(sa.sample)) continue;
        let overlap = 0;
        for (const k of Object.keys(sa.sample)) {
          if (valKeys.has(k)) overlap++;
        }
        const union = valKeys.size + Object.keys(sa.sample).length - overlap;
        const jaccard = union > 0 ? overlap / union : 0;
        if (jaccard >= 0.5 && jaccard > bestScore) {
          bestScore = jaccard;
          best = sa;
        }
      }
      if (best) return best;
    }
    const lowerMap = mapKey.toLowerCase();
    for (const sa of scaledArrays) {
      const lowerArr = sa.arrKey.toLowerCase();
      const singular = lowerArr.endsWith("ies")
        ? lowerArr.slice(0, -3) + "y"
        : lowerArr.endsWith("es")
          ? lowerArr.slice(0, -2)
          : lowerArr.endsWith("s")
            ? lowerArr.slice(0, -1)
            : lowerArr;
      if (
        lowerMap === "byid" &&
        (lowerArr === "people" ||
          lowerArr === "items" ||
          lowerArr === "nodes" ||
          lowerArr === "records")
      ) {
        return sa;
      }
      if (lowerMap.includes(lowerArr) || (singular.length >= 3 && lowerMap.includes(singular))) {
        return sa;
      }
    }
    return null;
  }

  function shallowObjectsMatch(a, b) {
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (a[k] !== b[k]) return false;
    }
    return true;
  }

  for (const [mapKey, mapVal] of mapEntries) {
    const sampleVal = [...mapVal.values()][0];
    const matchedArr = findMatchingArrayForMap(mapKey, sampleVal);
    if (
      matchedArr &&
      (sampleVal === undefined || shallowObjectsMatch(sampleVal, matchedArr.sample))
    ) {
      const scaledMap = new Map();
      for (let i = 0; i < matchedArr.items.length; i++) {
        scaledMap.set(matchedArr.keys[i], matchedArr.items[i]);
      }
      result[mapKey] = scaledMap;
      continue;
    }
    if (mapVal.size === 0 && hasAnyNonEmptyCollection) {
      result[mapKey] = new Map();
      continue;
    }
    const mapPropSchema = schemaProps?.[mapKey]?.schema;
    const mapValSchema = mapPropSchema?.kind === "map" ? mapPropSchema.value : null;
    const fallbackSample =
      sampleVal ??
      (mapValSchema
        ? generateValueFromSchema(mapValSchema, { mode: "active", propName: mapKey, index: 0 })
        : { id: "r_0" });
    const mapKeys = matchedArr ? matchedArr.keys : effectiveKeys;
    const mapKeyField = matchedArr?.keyField ?? effectiveKeyField;
    const scaledMap = new Map();
    for (let i = 0; i < n; i++) {
      const key = mapKeys ? mapKeys[i] : `r_${i}`;
      const val =
        fallbackSample && typeof fallbackSample === "object"
          ? cloneElementWithIndex(
              fallbackSample,
              i,
              mapKeyField,
              i === 0 ? key : null,
              mapValSchema,
            )
          : fallbackSample;
      if (val && typeof val === "object" && !Array.isArray(val) && mapKeyField in val) {
        val[mapKeyField] = key;
      }
      scaledMap.set(key, val);
    }
    result[mapKey] = scaledMap;
  }

  for (const [setKey, setVal] of setEntries) {
    const scaledSet = new Set();
    for (let i = 0; i < n; i++) {
      scaledSet.add(effectiveKeys ? effectiveKeys[i] : `r_${i}`);
    }
    result[setKey] = scaledSet;
  }

  if (depth === 0) {
    correlateObjectGraph(result, objSchema);
  }

  return result;
}

function makeStringScaler(strategy) {
  if (strategy === "extend_whitespace") {
    return (tmpl, n) => {
      const base = typeof tmpl === "string" && tmpl.length > 0 ? tmpl : "sample ";
      return base + " ".repeat(n);
    };
  }
  return (tmpl, n) => {
    const base = typeof tmpl === "string" && tmpl.length > 0 ? tmpl : "sample";
    if (/^https?:\/\/\S+$/i.test(base)) {
      const sep = base.includes("?") ? "&" : "?";
      return `${base}${sep}n=${n}&pad=${"a".repeat(Math.min(n, 256))}`;
    }
    return Array.from({ length: n }, () => base).join(" ");
  };
}

function chooseBestStringStrategy(tmpl, inst, instFn, wrapArg) {
  if (!inst || !instFn) return "repeat_tokens";

  const strategies = ["repeat_tokens"];
  if (typeof tmpl === "string" && /\s$/.test(tmpl)) {
    strategies.push("extend_whitespace");
  }
  if (strategies.length === 1) return strategies[0];

  let bestStrategy = strategies[0];
  let bestGrowth = -1;

  for (const strat of strategies) {
    const scaler = makeStringScaler(strat);
    const measure = (n) => {
      inst.resetTrace();
      try {
        const ret = invokeSynthesized(instFn, wrapArg(scaler(tmpl, n)));
        if (ret && typeof ret.catch === "function") ret.catch(() => {});
      } catch {
        return 0;
      }
      let units = 0;
      for (const u of inst.trace.fnSelfUnits.values()) units += u;
      return units;
    };
    const u16 = measure(16);
    const u32 = measure(32);
    const growth = u16 > 0 ? u32 / u16 : 0;
    if (growth > bestGrowth) {
      bestGrowth = growth;
      bestStrategy = strat;
    }
  }
  return bestStrategy;
}

function isLiteralStringSchema(schema) {
  if (!schema) return false;
  if (schema.kind === "literal" && typeof schema.value === "string") return true;
  if (
    schema.kind === "union" &&
    Array.isArray(schema.literals) &&
    schema.literals.length > 0 &&
    Array.isArray(schema.members) &&
    schema.members.length > 0 &&
    schema.members.every((m) => m.kind === "literal")
  ) {
    return true;
  }
  return false;
}

/**
 * Create a generic parametric scaler `scaleInput(template, n)` for any synthesized input.
 */
export function createGenericScaler({ inst = null, instFn = null, paramSchemas = null } = {}) {
  const stringStrategyCache = new WeakMap();
  let cachedTopStringStrategy = null;

  function makeScaledReadableStream(chunkCount) {
    const count = Math.max(1, Math.min(chunkCount, 2048));
    const chunk = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    return new ReadableStream({
      start(controller) {
        for (let i = 0; i < count; i++) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
  }

  function refreshConsumableValue(val, n = 1) {
    if (typeof ReadableStream === "function" && val instanceof ReadableStream) {
      return makeScaledReadableStream(n);
    }
    if (typeof Response === "function" && val instanceof Response) {
      return new Response('{"ok":true,"data":{}}', {
        status: val.status || 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (typeof Request === "function" && val instanceof Request) {
      return new Request(val.url || "https://example.com/item/0");
    }
    return val;
  }

  function isConsumableStreamValue(val) {
    return (
      (typeof ReadableStream === "function" && val instanceof ReadableStream) ||
      (typeof Response === "function" && val instanceof Response) ||
      (typeof Request === "function" && val instanceof Request)
    );
  }

  function scaleValue(tmpl, n, valueSchema = null) {
    // Multi-parameter tuple
    if (isMultiArg(tmpl)) {
      const args = tmpl.args;
      // 0. If any argument is a ReadableStream, scale its chunk count with n and refresh other consumables.
      const streamIdx = args.findIndex(
        (a) => typeof ReadableStream === "function" && a instanceof ReadableStream,
      );
      if (streamIdx !== -1) {
        const nextArgs = args.map((a, idx) =>
          idx === streamIdx ? makeScaledReadableStream(n) : refreshConsumableValue(a, 1),
        );
        return makeMultiArg(nextArgs);
      }

      // 1. Look for a collection or object-with-collection arg (skip fixed-arity tuples!)
      const colIdx = args.findIndex(
        (a, idx) =>
          paramSchemas?.[idx]?.kind !== "tuple" &&
          (Array.isArray(a) || a instanceof Map || a instanceof Set || objectHasCollection(a)),
      );
      if (colIdx !== -1) {
        const nextArgs = args.map((a, idx) =>
          idx === colIdx
            ? scaleValue(a, n, paramSchemas?.[idx] ?? null)
            : refreshConsumableValue(a, 1),
        );
        return makeMultiArg(nextArgs);
      }

      // 2. Look for a non-literal-union string arg (prefer the longest string arg)
      let strIdx = -1;
      let maxLen = -1;
      for (let i = 0; i < args.length; i++) {
        if (paramSchemas && isLiteralStringSchema(paramSchemas[i])) continue;
        if (typeof args[i] === "string" && args[i].length > maxLen) {
          maxLen = args[i].length;
          strIdx = i;
        }
      }
      if (strIdx !== -1) {
        let strat = stringStrategyCache.get(tmpl);
        if (!strat) {
          strat = chooseBestStringStrategy(args[strIdx], inst, instFn, (s) => {
            const copy = args.map((a) => refreshConsumableValue(a, 1));
            copy[strIdx] = s;
            return makeMultiArg(copy);
          });
          stringStrategyCache.set(tmpl, strat);
        }
        const nextArgs = args.map((a) => refreshConsumableValue(a, 1));
        nextArgs[strIdx] = makeStringScaler(strat)(args[strIdx], n);
        return makeMultiArg(nextArgs);
      }

      // 3. Fallback: batch multi-arg calls (refreshing consumable streams/Request/Response per item)
      if (args.some(isConsumableStreamValue)) {
        return makeBatch(
          Array.from({ length: n }, () =>
            makeMultiArg(args.map((a) => refreshConsumableValue(a, 1))),
          ),
        );
      }
      return makeBatch(Array.from({ length: n }, () => tmpl));
    }

    // ReadableStream -> scale number of enqueued chunks with n
    if (typeof ReadableStream === "function" && tmpl instanceof ReadableStream) {
      return makeScaledReadableStream(n);
    }

    // Response / Request -> batch fresh instances so body streams are never locked across calls
    if (isConsumableStreamValue(tmpl)) {
      return makeBatch(Array.from({ length: n }, () => refreshConsumableValue(tmpl, 1)));
    }

    // String
    if (typeof tmpl === "string") {
      if (isLiteralStringSchema(valueSchema)) {
        return makeBatch(Array.from({ length: n }, () => tmpl));
      }
      if (!cachedTopStringStrategy) {
        cachedTopStringStrategy = chooseBestStringStrategy(tmpl, inst, instFn, (s) => s);
      }
      return makeStringScaler(cachedTopStringStrategy)(tmpl, n);
    }

    // Array (preserve fixed-arity TypeScript tuples instead of replicating element 0!)
    if (Array.isArray(tmpl)) {
      if (valueSchema?.kind === "tuple") {
        return makeBatch(Array.from({ length: n }, () => tmpl));
      }
      const elemSchema = valueSchema?.kind === "array" ? valueSchema.element : null;
      const sample =
        tmpl[0] ??
        (elemSchema ? generateValueFromSchema(elemSchema, { mode: "active", index: 0 }) : "item");
      const keyField = detectVaryingKeyField(tmpl.length > 0 ? tmpl : [sample]);
      return Array.from({ length: n }, (_, i) =>
        cloneElementWithIndex(sample, i, keyField, null, elemSchema),
      );
    }

    // Map
    if (tmpl instanceof Map) {
      const sampleVal = [...tmpl.values()][0] ?? "val";
      const out = new Map();
      for (let i = 0; i < n; i++) out.set(`r_${i}`, sampleVal);
      return out;
    }

    // Set
    if (tmpl instanceof Set) {
      return new Set(Array.from({ length: n }, (_, i) => `r_${i}`));
    }

    // Plain object with collections -> scale collections in lockstep
    if (objectHasCollection(tmpl)) {
      return scaleObjectWithCollections(
        tmpl,
        n,
        0,
        { primaryKeys: null, primaryKeyField: null },
        valueSchema,
      );
    }

    // Non-collection scalar object or primitive -> batch N invocations
    return makeBatch(Array.from({ length: n }, () => tmpl));
  }

  return function scaleInput(tmpl, n) {
    return scaleValue(tmpl, n, paramSchemas?.[0] ?? null);
  };
}

// ---------------------------------------------------------------------------
// 5. End-to-end Zero-Hint Synthesizer Entry Point
// ---------------------------------------------------------------------------

/**
 * Synthesize constructor arguments for an exported class using TypeScript AST
 * parameter inference plus automatic SDK / DB / Logger proxying.
 */
export function synthesizeConstructorArgs({
  sourceText,
  filename = "target.ts",
  className,
  extraTypeSources = [],
  ioBoundary = null,
  Ctor = null,
  checkerInferred = null,
}) {
  const astInferred = inferParameterSchemas(sourceText, filename, `${className}.constructor`, {
    extraTypeSources,
  });
  const inferred =
    checkerInferred?.found && checkerInferred.params?.length > 0
      ? {
          ...astInferred,
          found: true,
          params: checkerInferred.params,
          paramNames: checkerInferred.paramNames ?? astInferred.paramNames,
        }
      : astInferred;
  if (!inferred.found || inferred.params.length === 0) {
    return [];
  }
  const buildArgs = (params, mode = "active", boundIo = ioBoundary, plainData = false) =>
    params.map((p) =>
      p.hasDefault &&
      p.schema &&
      p.schema.kind !== "array" &&
      p.schema.kind !== "string" &&
      p.schema.kind !== "number"
        ? undefined
        : generateValueFromSchema(p.schema, {
            mode,
            propName: p.name,
            hint: inferred.bodyHints.get(p.name) ?? null,
            ioBoundary: boundIo,
            plainData,
          }),
    );
  const initialArgs = buildArgs(inferred.params, "active");
  if (typeof Ctor === "function") {
    try {
      new Ctor(...initialArgs);
      return initialArgs;
    } catch {
      const minimalArgs = buildArgs(inferred.params, "minimal");
      try {
        new Ctor(...minimalArgs);
        return minimalArgs;
      } catch {
        const refinedMinProbe = discoverShapeWithProxy(
          (...args) => new Ctor(...args),
          inferred.params,
          { omitOptional: true },
        );
        const refinedMinArgs = buildArgs(refinedMinProbe, "minimal");
        try {
          new Ctor(...refinedMinArgs);
          return refinedMinArgs;
        } catch {
          const refined = discoverShapeWithProxy((...args) => new Ctor(...args), inferred.params);
          const refinedMinimal = buildArgs(refined, "minimal");
          try {
            new Ctor(...refinedMinimal);
            return refinedMinimal;
          } catch {
            // Data-object constructors that call structuredClone / Object.freeze reject
            // non-cloneable I/O Proxy stubs; retry with plain cloneable objects (plainData: true).
            for (const candidate of [
              buildArgs(refinedMinProbe, "minimal", null, true),
              buildArgs(refined, "minimal", null, true),
              buildArgs(inferred.params, "minimal", null, true),
            ]) {
              try {
                new Ctor(...candidate);
                return candidate;
              } catch {
                // try next candidate
              }
            }
            return buildArgs(refined, "active");
          }
        }
      }
    }
  }
  return initialArgs;
}

/**
 * Automatically infer parameter shapes (via TypeScript AST + recursive Proxy probing),
 * synthesize initial seed + correlated seed variants, and build a generic parametric
 * scaler + invoker for any exported function — with ZERO manual hints.
 */
export function autoSynthesizeForFunction({
  sourceText,
  filename = "target.ts",
  exportName,
  rawFn,
  inst = null,
  instFn = null,
  extraTypeSources = [],
  ioBoundary = null,
  checkerInferred = null,
}) {
  const astInferred = inferParameterSchemas(sourceText, filename, exportName, { extraTypeSources });
  const inferred =
    checkerInferred?.found && checkerInferred.params?.length > 0
      ? {
          ...astInferred,
          found: true,
          isAsync: checkerInferred.isAsync ?? astInferred.isAsync,
          params: checkerInferred.params,
          paramNames: checkerInferred.paramNames ?? astInferred.paramNames,
        }
      : astInferred;
  const refinedParams = discoverShapeWithProxy(rawFn, inferred.params);

  const paramCount = refinedParams.length;
  const asyncClientParams = refinedParams
    .filter((p) => hasAsyncClientSchema(p.schema))
    .map((p) => ({ name: p.name, typeName: p.schema.name ?? p.name }));
  let initialInput;
  const seedVariants = [];

  const shouldUseDefault = (p) =>
    Boolean(
      p.hasDefault &&
      p.schema &&
      p.schema.kind !== "array" &&
      p.schema.kind !== "string" &&
      p.schema.kind !== "number" &&
      p.schema.kind !== "boolean",
    );

  if (paramCount === 0) {
    initialInput = undefined;
  } else if (paramCount === 1) {
    const p = refinedParams[0];
    const hint = inferred.bodyHints.get(p.name) ?? null;
    initialInput = shouldUseDefault(p)
      ? undefined
      : generateValueFromSchema(p.schema, { mode: "minimal", propName: p.name, hint, ioBoundary });
    seedVariants.push(...generateParamVariants(p, hint, { ioBoundary }));
  } else {
    const minArgs = refinedParams.map((p) =>
      shouldUseDefault(p)
        ? undefined
        : generateValueFromSchema(p.schema, {
            mode: "minimal",
            propName: p.name,
            hint: inferred.bodyHints.get(p.name) ?? null,
            ioBoundary,
          }),
    );
    initialInput = makeMultiArg(minArgs);

    const activeArgs = refinedParams.map((p) =>
      shouldUseDefault(p)
        ? undefined
        : generateValueFromSchema(p.schema, {
            mode: "active",
            propName: p.name,
            hint: inferred.bodyHints.get(p.name) ?? null,
            ioBoundary,
          }),
    );
    seedVariants.push(makeMultiArg(activeArgs));

    // Per-parameter variant combinations
    for (let i = 0; i < refinedParams.length; i++) {
      const p = refinedParams[i];
      const pVariants = generateParamVariants(p, inferred.bodyHints.get(p.name) ?? null, {
        ioBoundary,
      });
      for (const pv of pVariants) {
        const combo = activeArgs.slice();
        combo[i] = pv;
        seedVariants.push(makeMultiArg(combo));
      }
    }
  }

  const scaleInput = createGenericScaler({
    inst,
    instFn,
    paramSchemas: refinedParams.map((p) => p.schema),
  });

  let invoke = invokeSynthesized;
  if (inferred.hasThisParam) {
    const makeThisStub = (depth = 0) => {
      if (depth > 3) return {};
      const target = function () {};
      return new Proxy(target, {
        get(_t, prop) {
          if (prop === "then" || typeof prop === "symbol") return undefined;
          if (prop === "async") return () => () => {};
          if (prop === "getOptions") return () => ({});
          if (prop === "callback") return () => {};
          return makeThisStub(depth + 1);
        },
        apply() {
          return makeThisStub(depth + 1);
        },
      });
    };
    const thisArg = makeThisStub(0);
    invoke = (fn, inp) => invokeSynthesized(fn.bind(thisArg), inp);
  }

  return {
    exportName,
    paramCount,
    paramNames: inferred.paramNames,
    params: refinedParams,
    asyncClientParams,
    bodyHints: inferred.bodyHints,
    initialInput,
    seedVariants,
    invoke,
    scaleInput,
  };
}
