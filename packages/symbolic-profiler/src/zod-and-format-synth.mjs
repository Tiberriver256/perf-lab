import crypto from "node:crypto";
import zlib from "node:zlib";
import ts from "typescript";

// ============================================================================
// 1. CRC32 (IEEE 802.3) — used for valid PNG chunks and ZIP headers
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/**
 * Compute standard IEEE 802.3 CRC32 (unsigned 32-bit integer) over a Buffer or Uint8Array.
 */
export function crc32(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ============================================================================
// 2. Shared String & Number Constraint Synthesizers (used by live + AST Zod)
// ============================================================================

function synthesizeConstrainedString(constraints = {}) {
  const {
    format = null,
    minLength = null,
    maxLength = null,
    exactLength = null,
    startsWith = null,
    endsWith = null,
    includes = null,
    regex = null,
  } = constraints;

  let base = "sample";

  if (format === "uuid") {
    base = "550e8400-e29b-41d4-a716-446655440000";
  } else if (format === "email") {
    base = "user@example.com";
    const targetMin = exactLength ?? minLength ?? 0;
    if (base.length < targetMin) {
      const padLen = targetMin - base.length;
      base = `user${"a".repeat(padLen)}@example.com`;
    }
    if (maxLength !== null && base.length > maxLength) {
      const domain = "@a.co";
      const localLen = Math.max(1, maxLength - domain.length);
      base = `${"a".repeat(localLen)}${domain}`;
    }
    return base;
  } else if (format === "url") {
    base = "https://example.com/resource";
    const targetMin = exactLength ?? minLength ?? 0;
    if (base.length < targetMin) {
      base = `${base}/${"a".repeat(targetMin - base.length - 1)}`;
    }
    if (maxLength !== null && base.length > maxLength) {
      base = "https://a.co".slice(0, Math.max(12, maxLength));
    }
    return base;
  } else if (format === "datetime") {
    return "2025-01-01T00:00:00.000Z";
  } else if (format === "date") {
    return "2025-01-01";
  } else if (format === "ip" || format === "ipv4") {
    return "192.0.2.1";
  } else if (format === "cuid") {
    return "cjld2cjxh0000qzrmn831i7rn";
  } else if (format === "ulid") {
    return "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  } else if (regex) {
    // Simple deterministic fallback for common regex shapes
    const src = regex instanceof RegExp ? regex.source : String(regex);
    if (/^\^?\\d+\$?$/.test(src)) base = "12345";
    else if (/^\^?\[a-z\]+\$?$/i.test(src)) base = "abcde";
    else if (/^\^?\[0-9a-f\]+\$?$/i.test(src)) base = "deadbeef";
  }

  let result = base;
  if (startsWith && !result.startsWith(startsWith)) {
    result = startsWith + result;
  }
  if (includes && !result.includes(includes)) {
    result = result + includes;
  }
  if (endsWith && !result.endsWith(endsWith)) {
    result = result + endsWith;
  }

  const targetExact = exactLength;
  const minL = targetExact ?? minLength ?? 0;
  const maxL = targetExact ?? maxLength ?? Infinity;

  if (result.length < minL) {
    const padCount = minL - result.length;
    if (endsWith && result.endsWith(endsWith)) {
      const prefixPart = result.slice(0, result.length - endsWith.length);
      result = prefixPart + "a".repeat(padCount) + endsWith;
    } else {
      result = result + "a".repeat(padCount);
    }
  }
  if (result.length > maxL) {
    if (startsWith && startsWith.length <= maxL) {
      result = (startsWith + "a".repeat(maxL)).slice(0, maxL);
    } else {
      result = result.slice(0, Math.max(0, maxL));
    }
  }
  return result;
}

function synthesizeConstrainedNumber(constraints = {}) {
  let lo = -Infinity;
  let loInclusive = true;
  let hi = Infinity;
  let hiInclusive = true;
  const isInt = Boolean(constraints.int);
  const multipleOf = constraints.multipleOf ?? null;

  if (constraints.min !== undefined && constraints.min !== null) {
    lo = constraints.min;
    loInclusive = constraints.minInclusive !== false;
  }
  if (constraints.max !== undefined && constraints.max !== null) {
    hi = constraints.max;
    hiInclusive = constraints.maxInclusive !== false;
  }

  const eps = isInt ? 1 : 0.5;
  const effLo = lo === -Infinity ? -Infinity : loInclusive ? lo : lo + eps;
  const effHi = hi === Infinity ? Infinity : hiInclusive ? hi : hi - eps;

  let val;
  if (effLo > -Infinity && effHi < Infinity) {
    if (effLo > effHi) {
      val = isInt ? Math.ceil(lo) : (lo + hi) / 2;
    } else {
      val = (effLo + effHi) / 2;
      if (isInt) {
        val = Math.ceil(effLo);
        if (val > effHi) val = Math.floor(effHi);
      }
    }
  } else if (effLo > -Infinity) {
    val = isInt ? Math.ceil(effLo) : effLo;
  } else if (effHi < Infinity) {
    val = isInt ? Math.floor(effHi) : effHi;
  } else {
    val = isInt ? 42 : 42.5;
  }

  if (multipleOf && multipleOf > 0) {
    const k = Math.ceil((effLo > -Infinity ? effLo : val) / multipleOf);
    const candidate = k * multipleOf;
    if (candidate <= effHi) {
      val = candidate;
    } else {
      val = Math.floor(effHi / multipleOf) * multipleOf;
    }
  }

  if (isInt) {
    val = Math.trunc(val);
    if (!loInclusive && val <= lo) val = Math.floor(lo) + 1;
    if (!hiInclusive && val >= hi) val = Math.ceil(hi) - 1;
  }

  return val;
}

// ============================================================================
// 3. Live Zod v3 / v4 Schema Synthesizer (Blind Spot #6)
// ============================================================================

function getZodDef(schema) {
  if (!schema || typeof schema !== "object") return null;
  if (schema._zod && schema._zod.def) {
    return { version: 4, def: schema._zod.def, schema };
  }
  if (schema.def && typeof schema.def === "object" && typeof schema.def.type === "string") {
    return { version: 4, def: schema.def, schema };
  }
  if (schema._def && typeof schema._def === "object") {
    return { version: 3, def: schema._def, schema };
  }
  return null;
}

function normalizeZodTypeName(info) {
  const { version, def } = info;
  if (version === 4) {
    return String(def.type || "").toLowerCase();
  }
  const raw = String(def.typeName || "");
  return raw.replace(/^Zod/, "").toLowerCase();
}

function extractLiveStringConstraints(info) {
  const { def, schema } = info;
  const out = {};
  if (typeof schema.format === "string") out.format = schema.format;
  if (typeof def.format === "string") out.format = def.format;
  if (typeof schema.minLength === "number") out.minLength = schema.minLength;
  if (typeof schema.maxLength === "number") out.maxLength = schema.maxLength;

  const checks = Array.isArray(def.checks) ? def.checks : [];
  for (const check of checks) {
    // Zod v3 check shape: { kind: "min" | "max" | "email" | "url" | "uuid" | ... }
    if (check && typeof check.kind === "string") {
      switch (check.kind) {
        case "email":
        case "url":
        case "uuid":
        case "datetime":
        case "date":
        case "ip":
        case "cuid":
        case "ulid":
          out.format = check.kind;
          break;
        case "min":
          out.minLength = Math.max(out.minLength ?? 0, check.value);
          break;
        case "max":
          out.maxLength = Math.min(out.maxLength ?? Infinity, check.value);
          break;
        case "length":
          out.exactLength = check.value;
          break;
        case "startsWith":
          out.startsWith = check.value;
          break;
        case "endsWith":
          out.endsWith = check.value;
          break;
        case "includes":
          out.includes = check.value;
          break;
        case "regex":
          out.regex = check.regex;
          break;
        default:
          break;
      }
      continue;
    }

    // Zod v4 check shape: check._zod.def or check.def
    const cdef = check?._zod?.def || check?.def || check;
    if (!cdef || typeof cdef !== "object") continue;
    const ck = cdef.check || cdef.type;
    if (ck === "string_format" && typeof cdef.format === "string") {
      out.format = cdef.format;
      if (cdef.pattern) out.regex = cdef.pattern;
    } else if (ck === "min_length" && typeof cdef.minimum === "number") {
      out.minLength = Math.max(out.minLength ?? 0, cdef.minimum);
    } else if (ck === "max_length" && typeof cdef.maximum === "number") {
      out.maxLength = Math.min(out.maxLength ?? Infinity, cdef.maximum);
    } else if (ck === "length_equals" && typeof cdef.length === "number") {
      out.exactLength = cdef.length;
    } else if (ck === "starts_with" && typeof cdef.prefix === "string") {
      out.startsWith = cdef.prefix;
    } else if (ck === "ends_with" && typeof cdef.suffix === "string") {
      out.endsWith = cdef.suffix;
    } else if (ck === "includes" && typeof cdef.includes === "string") {
      out.includes = cdef.includes;
    }
  }
  return out;
}

function extractLiveNumberConstraints(info) {
  const { def, schema } = info;
  const out = {};
  if (typeof schema.minValue === "number" && Number.isFinite(schema.minValue)) {
    out.min = schema.minValue;
  }
  if (typeof schema.maxValue === "number" && Number.isFinite(schema.maxValue)) {
    out.max = schema.maxValue;
  }
  if (schema.isInt === true || def.format === "safeint" || def.format === "int32") {
    out.int = true;
  }

  const checks = Array.isArray(def.checks) ? def.checks : [];
  for (const check of checks) {
    // Zod v3
    if (check && typeof check.kind === "string") {
      if (check.kind === "min") {
        out.min = out.min === undefined ? check.value : Math.max(out.min, check.value);
        out.minInclusive = check.inclusive !== false;
      } else if (check.kind === "max") {
        out.max = out.max === undefined ? check.value : Math.min(out.max, check.value);
        out.maxInclusive = check.inclusive !== false;
      } else if (check.kind === "int") {
        out.int = true;
      } else if (check.kind === "multipleOf") {
        out.multipleOf = check.value;
      }
      continue;
    }

    // Zod v4
    const cdef = check?._zod?.def || check?.def || check;
    if (!cdef || typeof cdef !== "object") continue;
    const ck = cdef.check || cdef.type;
    if (ck === "greater_than" && typeof cdef.value === "number") {
      out.min = out.min === undefined ? cdef.value : Math.max(out.min, cdef.value);
      out.minInclusive = cdef.inclusive === true;
    } else if (ck === "less_than" && typeof cdef.value === "number") {
      out.max = out.max === undefined ? cdef.value : Math.min(out.max, cdef.value);
      out.maxInclusive = cdef.inclusive === true;
    } else if (ck === "number_format" && String(cdef.format || "").includes("int")) {
      out.int = true;
    } else if (ck === "multiple_of" && typeof cdef.value === "number") {
      out.multipleOf = cdef.value;
    }
  }
  return out;
}

/**
 * Synthesize a concrete JS value conforming to a live Zod v3 (`_def`) or Zod v4 (`_zod.def`) schema.
 */
export function synthesizeFromZodSchema(schema, options = {}, _depth = 0) {
  if (_depth > 12) return null;
  const info = getZodDef(schema);
  if (!info) return null;

  const { variantIndex = 0, includeOptionals = true } = options;
  const { def } = info;
  const kind = normalizeZodTypeName(info);

  switch (kind) {
    case "string":
      return synthesizeConstrainedString(extractLiveStringConstraints(info));

    case "number":
    case "int":
      return synthesizeConstrainedNumber({
        ...extractLiveNumberConstraints(info),
        ...(kind === "int" ? { int: true } : {}),
      });

    case "bigint":
      return 1n;

    case "boolean":
      return true;

    case "date":
      return new Date("2025-01-01T00:00:00.000Z");

    case "null":
      return null;

    case "undefined":
    case "void":
      return undefined;

    case "any":
    case "unknown":
      return "value";

    case "literal":
      if (Array.isArray(def.values) && def.values.length > 0) {
        return def.values[variantIndex % def.values.length];
      }
      return def.value;

    case "enum":
    case "nativeenum": {
      let vals = [];
      if (Array.isArray(def.values)) {
        vals = def.values;
      } else if (def.entries && typeof def.entries === "object") {
        vals = Object.values(def.entries);
      } else if (def.values && typeof def.values === "object") {
        vals = Object.values(def.values);
      }
      if (vals.length === 0) return "";
      return vals[variantIndex % vals.length];
    }

    case "object": {
      const shape = typeof def.shape === "function" ? def.shape() : def.shape || {};
      const obj = {};
      for (const [key, fieldSchema] of Object.entries(shape)) {
        const fieldInfo = getZodDef(fieldSchema);
        const fieldKind = fieldInfo ? normalizeZodTypeName(fieldInfo) : null;
        if (fieldKind === "optional" && !includeOptionals) continue;
        obj[key] = synthesizeFromZodSchema(fieldSchema, options, _depth + 1);
      }
      return obj;
    }

    case "array": {
      const elemSchema = def.element || def.type;
      let count = 1;
      if (def.exactLength && typeof def.exactLength.value === "number") {
        count = def.exactLength.value;
      } else if (def.minLength && typeof def.minLength.value === "number") {
        count = Math.max(1, def.minLength.value);
      } else if (Array.isArray(def.checks)) {
        for (const c of def.checks) {
          const cd = c?._zod?.def || c?.def || c;
          if (cd?.check === "min_length" && typeof cd.minimum === "number") {
            count = Math.max(count, cd.minimum);
          } else if (cd?.check === "length_equals" && typeof cd.length === "number") {
            count = cd.length;
          }
        }
      }
      const items = [];
      for (let i = 0; i < count; i++) {
        items.push(synthesizeFromZodSchema(elemSchema, options, _depth + 1));
      }
      return items;
    }

    case "tuple": {
      const items = Array.isArray(def.items) ? def.items : [];
      return items.map((item) => synthesizeFromZodSchema(item, options, _depth + 1));
    }

    case "record": {
      const valSchema = def.valueType || def.value;
      return { key1: synthesizeFromZodSchema(valSchema, options, _depth + 1) };
    }

    case "union":
    case "discriminatedunion": {
      let opts = def.options;
      if (opts instanceof Map) opts = Array.from(opts.values());
      if (!Array.isArray(opts) || opts.length === 0) return null;
      const chosen = opts[variantIndex % opts.length];
      return synthesizeFromZodSchema(chosen, options, _depth + 1);
    }

    case "intersection": {
      const left = synthesizeFromZodSchema(def.left, options, _depth + 1);
      const right = synthesizeFromZodSchema(def.right, options, _depth + 1);
      if (left && right && typeof left === "object" && typeof right === "object") {
        return { ...left, ...right };
      }
      return left ?? right;
    }

    case "optional": {
      if (!includeOptionals) return undefined;
      return synthesizeFromZodSchema(def.innerType, options, _depth + 1);
    }

    case "nullable":
      return synthesizeFromZodSchema(def.innerType, options, _depth + 1);

    case "default":
    case "prefault": {
      if (typeof def.defaultValue === "function") return def.defaultValue();
      if (def.defaultValue !== undefined) return def.defaultValue;
      return synthesizeFromZodSchema(def.innerType, options, _depth + 1);
    }

    case "effects":
    case "branded":
    case "readonly":
    case "catch": {
      const inner = def.schema || def.innerType || def.type;
      return synthesizeFromZodSchema(inner, options, _depth + 1);
    }

    case "pipe":
    case "pipeline": {
      const inner = def.in || def.schema;
      return synthesizeFromZodSchema(inner, options, _depth + 1);
    }

    case "lazy": {
      const getter = def.getter;
      if (typeof getter === "function") {
        return synthesizeFromZodSchema(getter(), options, _depth + 1);
      }
      return null;
    }

    default:
      return null;
  }
}

// ============================================================================
// 4. AST-Based Zod Schema Synthesizer (Blind Spot #6)
// ============================================================================

function evalSimpleAstLiteral(node) {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isNumericLiteral(node)) {
    return Number(node.text);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    const inner = evalSimpleAstLiteral(node.operand);
    return typeof inner === "number" ? -inner : undefined;
  }
  if (ts.isRegularExpressionLiteral(node)) {
    return node.text;
  }
  if (ts.isParenthesizedExpression(node)) {
    return evalSimpleAstLiteral(node.expression);
  }
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return evalSimpleAstLiteral(node.expression);
  }
  return undefined;
}

function unwrapCallChain(node) {
  const calls = [];
  let cur = node;
  while (cur) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur)
    ) {
      cur = cur.expression;
      continue;
    }
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      calls.unshift({
        method: cur.expression.name.text,
        args: Array.from(cur.arguments),
        node: cur,
      });
      cur = cur.expression.expression;
      continue;
    }
    break;
  }
  return { root: cur, calls };
}

function getPropertyKeyName(prop) {
  if (!prop.name) return null;
  if (
    ts.isIdentifier(prop.name) ||
    ts.isStringLiteral(prop.name) ||
    ts.isNumericLiteral(prop.name)
  ) {
    return prop.name.text;
  }
  return null;
}

/**
 * Parse TypeScript/JavaScript source text via the TypeScript AST, find a Zod schema
 * declaration (`schemaName`, or the first `z.*` schema if omitted), and synthesize a
 * concrete JS value conforming to it.
 */
export function synthesizeFromZodAst(sourceText, schemaName = null, options = {}) {
  const sf = ts.createSourceFile(
    "zod-schema.ts",
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const { variantIndex = 0, includeOptionals = true } = options;

  // Index top-level and local variable declarations so schemas can reference other schemas
  const declMap = new Map();
  let firstZodDeclName = null;

  function isZodExpr(node) {
    const { root, calls } = unwrapCallChain(node);
    if (ts.isIdentifier(root) && (root.text === "z" || root.text === "zod")) {
      return calls.length > 0;
    }
    return false;
  }

  function indexDecls(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      declMap.set(node.name.text, node.initializer);
      if (!firstZodDeclName && isZodExpr(node.initializer)) {
        firstZodDeclName = node.name.text;
      }
    }
    ts.forEachChild(node, indexDecls);
  }
  indexDecls(sf);

  const targetName = schemaName || firstZodDeclName;
  if (!targetName || !declMap.has(targetName)) {
    return null;
  }

  function synthNode(node, depth = 0) {
    if (!node || depth > 12) return null;
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node)
    ) {
      return synthNode(node.expression, depth);
    }
    if (ts.isIdentifier(node)) {
      if (declMap.has(node.text)) {
        return synthNode(declMap.get(node.text), depth + 1);
      }
      return null;
    }

    const { root, calls } = unwrapCallChain(node);

    // Handle chained modifiers on an identifier referencing another schema (e.g. AddressSchema.optional())
    if (ts.isIdentifier(root) && root.text !== "z" && root.text !== "zod") {
      if (!declMap.has(root.text)) return null;
      let val = synthNode(declMap.get(root.text), depth + 1);
      for (const call of calls) {
        if (call.method === "optional" && !includeOptionals) return undefined;
        if (call.method === "default" && call.args[0]) {
          const defVal = evalSimpleAstLiteral(call.args[0]);
          if (defVal !== undefined) val = defVal;
        }
        if (
          call.method === "extend" &&
          call.args[0] &&
          ts.isObjectLiteralExpression(call.args[0]) &&
          val &&
          typeof val === "object"
        ) {
          Object.assign(val, synthObjectLiteral(call.args[0], depth + 1));
        }
      }
      return val;
    }

    if (
      !ts.isIdentifier(root) ||
      (root.text !== "z" && root.text !== "zod") ||
      calls.length === 0
    ) {
      return evalSimpleAstLiteral(node) ?? null;
    }

    const baseCall = calls[0];
    const chain = calls.slice(1);

    // Check if `.optional()` with includeOptionals=false or `.default(v)` overrides
    let isOptional = false;
    let defaultOverride;
    for (const c of chain) {
      if (c.method === "optional") isOptional = true;
      if (c.method === "default" && c.args[0]) {
        defaultOverride = evalSimpleAstLiteral(c.args[0]);
      }
    }
    if (isOptional && !includeOptionals) return undefined;
    if (defaultOverride !== undefined) return defaultOverride;

    switch (baseCall.method) {
      case "string": {
        const sc = {};
        for (const c of chain) {
          switch (c.method) {
            case "url":
            case "email":
            case "uuid":
            case "datetime":
            case "date":
            case "ip":
            case "cuid":
            case "ulid":
              sc.format = c.method;
              break;
            case "min": {
              const v = evalSimpleAstLiteral(c.args[0]);
              if (typeof v === "number") sc.minLength = Math.max(sc.minLength ?? 0, v);
              break;
            }
            case "max": {
              const v = evalSimpleAstLiteral(c.args[0]);
              if (typeof v === "number") sc.maxLength = Math.min(sc.maxLength ?? Infinity, v);
              break;
            }
            case "length": {
              const v = evalSimpleAstLiteral(c.args[0]);
              if (typeof v === "number") sc.exactLength = v;
              break;
            }
            case "nonempty":
              sc.minLength = Math.max(sc.minLength ?? 0, 1);
              break;
            case "startsWith": {
              const v = evalSimpleAstLiteral(c.args[0]);
              if (typeof v === "string") sc.startsWith = v;
              break;
            }
            case "endsWith": {
              const v = evalSimpleAstLiteral(c.args[0]);
              if (typeof v === "string") sc.endsWith = v;
              break;
            }
            case "includes": {
              const v = evalSimpleAstLiteral(c.args[0]);
              if (typeof v === "string") sc.includes = v;
              break;
            }
            case "regex": {
              const v = evalSimpleAstLiteral(c.args[0]);
              if (typeof v === "string") sc.regex = v;
              break;
            }
            default:
              break;
          }
        }
        return synthesizeConstrainedString(sc);
      }

      case "number":
      case "int": {
        const nc = baseCall.method === "int" ? { int: true } : {};
        for (const c of chain) {
          const arg0 = evalSimpleAstLiteral(c.args[0]);
          switch (c.method) {
            case "min":
            case "gte":
              if (typeof arg0 === "number") {
                nc.min = nc.min === undefined ? arg0 : Math.max(nc.min, arg0);
                nc.minInclusive = true;
              }
              break;
            case "gt":
              if (typeof arg0 === "number") {
                nc.min = nc.min === undefined ? arg0 : Math.max(nc.min, arg0);
                nc.minInclusive = false;
              }
              break;
            case "max":
            case "lte":
              if (typeof arg0 === "number") {
                nc.max = nc.max === undefined ? arg0 : Math.min(nc.max, arg0);
                nc.maxInclusive = true;
              }
              break;
            case "lt":
              if (typeof arg0 === "number") {
                nc.max = nc.max === undefined ? arg0 : Math.min(nc.max, arg0);
                nc.maxInclusive = false;
              }
              break;
            case "int":
            case "safe":
              nc.int = true;
              break;
            case "positive":
              nc.min = nc.min === undefined ? 0 : Math.max(nc.min, 0);
              nc.minInclusive = false;
              break;
            case "nonnegative":
              nc.min = nc.min === undefined ? 0 : Math.max(nc.min, 0);
              nc.minInclusive = true;
              break;
            case "negative":
              nc.max = nc.max === undefined ? 0 : Math.min(nc.max, 0);
              nc.maxInclusive = false;
              break;
            case "multipleOf":
            case "step":
              if (typeof arg0 === "number") nc.multipleOf = arg0;
              break;
            default:
              break;
          }
        }
        return synthesizeConstrainedNumber(nc);
      }

      case "boolean":
        return true;

      case "bigint":
        return 1n;

      case "date":
        return new Date("2025-01-01T00:00:00.000Z");

      case "null":
        return null;

      case "undefined":
      case "void":
        return undefined;

      case "any":
      case "unknown":
        return "value";

      case "literal":
        return evalSimpleAstLiteral(baseCall.args[0]);

      case "enum": {
        const arg0 = baseCall.args[0];
        if (arg0 && ts.isArrayLiteralExpression(arg0)) {
          const vals = arg0.elements.map(evalSimpleAstLiteral).filter((v) => v !== undefined);
          return vals.length > 0 ? vals[variantIndex % vals.length] : "";
        }
        return "";
      }

      case "object": {
        const arg0 = baseCall.args[0];
        let obj =
          arg0 && ts.isObjectLiteralExpression(arg0) ? synthObjectLiteral(arg0, depth + 1) : {};
        for (const c of chain) {
          if (c.method === "extend" && c.args[0] && ts.isObjectLiteralExpression(c.args[0])) {
            obj = { ...obj, ...synthObjectLiteral(c.args[0], depth + 1) };
          } else if (c.method === "merge" && c.args[0]) {
            const merged = synthNode(c.args[0], depth + 1);
            if (merged && typeof merged === "object") obj = { ...obj, ...merged };
          } else if (c.method === "pick" && c.args[0] && ts.isObjectLiteralExpression(c.args[0])) {
            const keep = new Set();
            for (const p of c.args[0].properties) {
              const k = getPropertyKeyName(p);
              if (k) keep.add(k);
            }
            const next = {};
            for (const [k, v] of Object.entries(obj)) {
              if (keep.has(k)) next[k] = v;
            }
            obj = next;
          } else if (c.method === "omit" && c.args[0] && ts.isObjectLiteralExpression(c.args[0])) {
            for (const p of c.args[0].properties) {
              const k = getPropertyKeyName(p);
              if (k) delete obj[k];
            }
          }
        }
        return obj;
      }

      case "array": {
        const elemNode = baseCall.args[0];
        let count = 1;
        for (const c of chain) {
          const v = evalSimpleAstLiteral(c.args[0]);
          if (c.method === "min" && typeof v === "number") count = Math.max(count, v);
          if (c.method === "length" && typeof v === "number") count = v;
          if (c.method === "nonempty") count = Math.max(count, 1);
        }
        const arr = [];
        for (let i = 0; i < count; i++) {
          arr.push(synthNode(elemNode, depth + 1));
        }
        return arr;
      }

      case "tuple": {
        const arg0 = baseCall.args[0];
        if (arg0 && ts.isArrayLiteralExpression(arg0)) {
          return arg0.elements.map((el) => synthNode(el, depth + 1));
        }
        return [];
      }

      case "record": {
        const valNode = baseCall.args.length >= 2 ? baseCall.args[1] : baseCall.args[0];
        return { key1: synthNode(valNode, depth + 1) };
      }

      case "union": {
        const arg0 = baseCall.args[0];
        if (arg0 && ts.isArrayLiteralExpression(arg0) && arg0.elements.length > 0) {
          const chosen = arg0.elements[variantIndex % arg0.elements.length];
          return synthNode(chosen, depth + 1);
        }
        return null;
      }

      case "discriminatedUnion": {
        const optionsArg = baseCall.args[1];
        if (
          optionsArg &&
          ts.isArrayLiteralExpression(optionsArg) &&
          optionsArg.elements.length > 0
        ) {
          const chosen = optionsArg.elements[variantIndex % optionsArg.elements.length];
          return synthNode(chosen, depth + 1);
        }
        return null;
      }

      case "optional": {
        if (!includeOptionals) return undefined;
        return synthNode(baseCall.args[0], depth + 1);
      }

      case "nullable":
        return synthNode(baseCall.args[0], depth + 1);

      case "intersection": {
        const left = synthNode(baseCall.args[0], depth + 1);
        const right = synthNode(baseCall.args[1], depth + 1);
        if (left && right && typeof left === "object" && typeof right === "object") {
          return { ...left, ...right };
        }
        return left ?? right;
      }

      default:
        return null;
    }
  }

  function synthObjectLiteral(objLit, depth) {
    const out = {};
    for (const prop of objLit.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const key = getPropertyKeyName(prop);
      if (!key) continue;
      const val = synthNode(prop.initializer, depth);
      if (val !== undefined) {
        out[key] = val;
      }
    }
    return out;
  }

  return synthNode(declMap.get(targetName), 0);
}

// ============================================================================
// 5. Factory-Closure Route & Handler Discovery (Blind Spot #6)
// ============================================================================

const HTTP_ROUTE_METHODS = new Set([
  "get",
  "post",
  "put",
  "delete",
  "patch",
  "options",
  "head",
  "all",
  "use",
]);

const ROUTE_RECEIVER_RE = /(?:app|router|server|fastify|hono|koa|api|express|mcp|routes?)$/i;
const ROUTE_REG_FN_RE =
  /^(?:register|add|define|mount|create|handle)(?:Route|Endpoint|Handler|Tool)s?$/i;

function extractHandlerInfo(node) {
  if (!node) return { handlerKind: "unknown", handlerName: null, handlerParams: [] };
  if (ts.isArrowFunction(node)) {
    return {
      handlerKind: "arrow",
      handlerName: null,
      handlerParams: node.parameters.map((p) => p.name.getText()),
    };
  }
  if (ts.isFunctionExpression(node)) {
    return {
      handlerKind: "function",
      handlerName: node.name ? node.name.text : null,
      handlerParams: node.parameters.map((p) => p.name.getText()),
    };
  }
  if (ts.isIdentifier(node)) {
    return {
      handlerKind: "identifier",
      handlerName: node.text,
      handlerParams: [],
    };
  }
  if (ts.isPropertyAccessExpression(node)) {
    return {
      handlerKind: "method",
      handlerName: node.getText(),
      handlerParams: [],
    };
  }
  return { handlerKind: "unknown", handlerName: null, handlerParams: [] };
}

function getEnclosingFunctionName(node) {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isMethodDeclaration(node) && node.name) return node.name.getText();
  if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
    if (node.name) return node.name.text;
    const parent = node.parent;
    if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      return parent.name.text;
    }
    if (parent && ts.isPropertyAssignment(parent) && parent.name) {
      return parent.name.getText();
    }
  }
  return null;
}

/**
 * Discover routes, endpoints, and MCP tools registered inside factory closures
 * (e.g. `app.get(...)`, `router.post(...)`, `server.tool(...)`, `registerRoute(...)`)
 * that top-level export scanning misses.
 */
export function discoverFactoryRoutes(sourceText, filename = "source.ts") {
  const sf = ts.createSourceFile(
    filename,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const routes = [];
  const fnStack = [];

  function pushLocation(node) {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return { line: pos.line + 1, column: pos.character + 1 };
  }

  function visit(node) {
    const isFn =
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node);

    let pushedName = false;
    if (isFn) {
      const fnName = getEnclosingFunctionName(node);
      fnStack.push(fnName || "<anonymous>");
      pushedName = true;
    }

    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const args = Array.from(node.arguments);
      const factoryName = fnStack.length > 0 ? fnStack[fnStack.length - 1] : null;
      const isInsideFactory = fnStack.length > 0;

      // Case 1: Method call — app.get(...), router.post(...), server.tool(...), router.route("/x").get(...)
      if (ts.isPropertyAccessExpression(expr)) {
        const methodName = expr.name.text;
        const receiverExpr = expr.expression;
        let receiverText = receiverExpr.getText(sf);
        let chainedRoutePath = null;

        // Handle router.route("/users").get(handler)
        if (
          ts.isCallExpression(receiverExpr) &&
          ts.isPropertyAccessExpression(receiverExpr.expression) &&
          receiverExpr.expression.name.text === "route"
        ) {
          chainedRoutePath = evalSimpleAstLiteral(receiverExpr.arguments[0]);
          receiverText = receiverExpr.expression.expression.getText(sf);
        }

        const receiverLeaf = receiverText.split(".").pop() || receiverText;
        const isRouteReceiver = ROUTE_RECEIVER_RE.test(receiverLeaf) || chainedRoutePath !== null;

        if (HTTP_ROUTE_METHODS.has(methodName) && isRouteReceiver && args.length >= 1) {
          const firstLit = evalSimpleAstLiteral(args[0]);
          const routePath =
            typeof firstLit === "string"
              ? firstLit
              : typeof chainedRoutePath === "string"
                ? chainedRoutePath
                : null;
          // In Express/Fastify/Hono, handler is typically the last argument (after path & middlewares)
          const handlerArg = args[args.length - 1];
          // Avoid false positives like `map.get("key")` when there's only 1 literal arg and no handler
          const hasHandler =
            args.length >= 2 ||
            chainedRoutePath !== null ||
            ts.isArrowFunction(handlerArg) ||
            ts.isFunctionExpression(handlerArg);

          if (hasHandler) {
            const loc = pushLocation(node);
            routes.push({
              kind: "http",
              method: methodName.toUpperCase(),
              path: routePath,
              receiver: receiverText,
              callee: `${receiverText}.${methodName}`,
              factoryName,
              isInsideFactory,
              ...extractHandlerInfo(handlerArg),
              ...loc,
              filename,
            });
          }
        } else if ((methodName === "tool" || methodName === "registerTool") && args.length >= 2) {
          const toolName = evalSimpleAstLiteral(args[0]);
          const handlerArg = args[args.length - 1];
          const loc = pushLocation(node);
          routes.push({
            kind: "tool",
            method: "TOOL",
            path: typeof toolName === "string" ? toolName : null,
            receiver: receiverText,
            callee: `${receiverText}.${methodName}`,
            factoryName,
            isInsideFactory,
            ...extractHandlerInfo(handlerArg),
            ...loc,
            filename,
          });
        } else if (
          methodName === "route" &&
          args.length === 1 &&
          ts.isObjectLiteralExpression(args[0])
        ) {
          // Fastify-style: fastify.route({ method: "POST", url: "/items", handler })
          let method = "ROUTE";
          let routePath = null;
          let handlerNode = null;
          for (const prop of args[0].properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            const k = getPropertyKeyName(prop);
            if (k === "method") {
              const v = evalSimpleAstLiteral(prop.initializer);
              if (typeof v === "string") method = v.toUpperCase();
            } else if (k === "url" || k === "path") {
              const v = evalSimpleAstLiteral(prop.initializer);
              if (typeof v === "string") routePath = v;
            } else if (k === "handler") {
              handlerNode = prop.initializer;
            }
          }
          const loc = pushLocation(node);
          routes.push({
            kind: "http",
            method,
            path: routePath,
            receiver: receiverText,
            callee: `${receiverText}.route`,
            factoryName,
            isInsideFactory,
            ...extractHandlerInfo(handlerNode),
            ...loc,
            filename,
          });
        }
      }

      // Case 2: Direct call — registerRoute("/x", handler) or registerRoute({ method, path, handler })
      if (ts.isIdentifier(expr) && ROUTE_REG_FN_RE.test(expr.text) && args.length >= 1) {
        let method = "ROUTE";
        let routePath = null;
        let handlerNode = args[args.length - 1];

        if (ts.isObjectLiteralExpression(args[0])) {
          for (const prop of args[0].properties) {
            if (!ts.isPropertyAssignment(prop)) continue;
            const k = getPropertyKeyName(prop);
            if (k === "method") {
              const v = evalSimpleAstLiteral(prop.initializer);
              if (typeof v === "string") method = v.toUpperCase();
            } else if (k === "path" || k === "url" || k === "name") {
              const v = evalSimpleAstLiteral(prop.initializer);
              if (typeof v === "string") routePath = v;
            } else if (k === "handler" || k === "fn") {
              handlerNode = prop.initializer;
            }
          }
        } else {
          const a0 = evalSimpleAstLiteral(args[0]);
          const a1 = args.length >= 2 ? evalSimpleAstLiteral(args[1]) : undefined;
          if (typeof a0 === "string" && typeof a1 === "string") {
            method = a0.toUpperCase();
            routePath = a1;
          } else if (typeof a0 === "string") {
            routePath = a0;
          }
        }

        const loc = pushLocation(node);
        routes.push({
          kind: "route",
          method,
          path: routePath,
          receiver: null,
          callee: expr.text,
          factoryName,
          isInsideFactory,
          ...extractHandlerInfo(handlerNode),
          ...loc,
          filename,
        });
      }
    }

    ts.forEachChild(node, visit);
    if (pushedName) fnStack.pop();
  }

  visit(sf);
  return routes;
}

// ============================================================================
// 6. Format-Gated Binary / Magic-Byte & Checksum Generators (Blind Spot #14)
// ============================================================================

function makePngChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcInput = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

function buildMinimalPng({ width = 1, height = 1 } = {}) {
  const w = Math.max(1, Math.trunc(width));
  const h = Math.max(1, Math.trunc(height));
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // IHDR: width(4) height(4) bitDepth(1)=8 colorType(1)=2(RGB) comp(1)=0 filter(1)=0 interlace(1)=0
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(w, 0);
  ihdrData.writeUInt32BE(h, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 2;
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;
  const ihdr = makePngChunk("IHDR", ihdrData);

  // Raw scanlines: each row starts with filter byte 0x00 followed by w * 3 RGB bytes
  const rowSize = 1 + w * 3;
  const raw = Buffer.alloc(rowSize * h, 0);
  for (let y = 0; y < h; y++) {
    raw[y * rowSize] = 0x00;
    for (let x = 0; x < w; x++) {
      const off = y * rowSize + 1 + x * 3;
      raw[off] = 0x80;
      raw[off + 1] = 0x40;
      raw[off + 2] = 0xc0;
    }
  }
  const compressed = zlib.deflateSync(raw);
  const idat = makePngChunk("IDAT", compressed);
  const iend = makePngChunk("IEND", Buffer.alloc(0));

  return Buffer.concat([signature, ihdr, idat, iend]);
}

function buildMinimalJpeg({ width = 1, height = 1 } = {}) {
  const w = Math.max(1, Math.min(65535, Math.trunc(width)));
  const h = Math.max(1, Math.min(65535, Math.trunc(height)));

  const soi = Buffer.from([0xff, 0xd8]);
  // APP0 JFIF header
  const app0 = Buffer.from([
    0xff,
    0xe0,
    0x00,
    0x10,
    0x4a,
    0x46,
    0x49,
    0x46,
    0x00, // "JFIF\0"
    0x01,
    0x01,
    0x00,
    0x00,
    0x01,
    0x00,
    0x01,
    0x00,
    0x00,
  ]);
  // SOF0 (Baseline DCT): marker FF C0, length 11 (0x000B), precision 8, height, width, 1 component
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(11, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(h, 5);
  sof0.writeUInt16BE(w, 7);
  sof0[9] = 1; // 1 component (Y)
  sof0[10] = 1; // component id
  sof0[11] = 0x11; // sampling factors
  sof0[12] = 0; // quantization table id

  // SOS (Start of Scan) + 1 byte minimal scan data
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00]);
  const eoi = Buffer.from([0xff, 0xd9]);

  return Buffer.concat([soi, app0, sof0, sos, eoi]);
}

function buildMinimalPdf({ text = "Hello PDF" } = {}) {
  const header = "%PDF-1.4\n";
  const escapedText = String(text).replace(/([()\\])/g, "\\$1");
  const streamContent = `BT /F1 12 Tf 72 720 Td (${escapedText}) Tj ET`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, "utf8")} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
  ];

  const offsets = [];
  let body = header;
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += obj;
  }

  const xrefOffset = Buffer.byteLength(body, "utf8");
  let xref = `xref\n0 ${objects.length + 1}\n`;
  xref += "0000000000 65535 f \n";
  for (const off of offsets) {
    xref += `${String(off).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(body + xref + trailer, "utf8");
}

function buildMinimalZip({ filename = "hello.txt", content = "hello zip\n" } = {}) {
  const nameBuf = Buffer.from(String(filename), "utf8");
  const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
  const fileCrc = crc32(dataBuf);

  // Local file header (30 bytes + name)
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
  localHeader.writeUInt16LE(20, 4); // version needed
  localHeader.writeUInt16LE(0, 6); // flags
  localHeader.writeUInt16LE(0, 8); // compression method: 0 = STORE
  localHeader.writeUInt16LE(0, 10); // mod time
  localHeader.writeUInt16LE(0, 12); // mod date
  localHeader.writeUInt32LE(fileCrc, 14);
  localHeader.writeUInt32LE(dataBuf.length, 18); // compressed size
  localHeader.writeUInt32LE(dataBuf.length, 22); // uncompressed size
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28); // extra len

  const localEntry = Buffer.concat([localHeader, nameBuf, dataBuf]);
  const cdOffset = localEntry.length;

  // Central directory file header (46 bytes + name)
  const cdHeader = Buffer.alloc(46);
  cdHeader.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
  cdHeader.writeUInt16LE(20, 4); // version made by
  cdHeader.writeUInt16LE(20, 6); // version needed
  cdHeader.writeUInt16LE(0, 8); // flags
  cdHeader.writeUInt16LE(0, 10); // method STORE
  cdHeader.writeUInt16LE(0, 12); // mod time
  cdHeader.writeUInt16LE(0, 14); // mod date
  cdHeader.writeUInt32LE(fileCrc, 16);
  cdHeader.writeUInt32LE(dataBuf.length, 20);
  cdHeader.writeUInt32LE(dataBuf.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt16LE(0, 30); // extra len
  cdHeader.writeUInt16LE(0, 32); // comment len
  cdHeader.writeUInt16LE(0, 34); // disk number start
  cdHeader.writeUInt16LE(0, 36); // internal attrs
  cdHeader.writeUInt32LE(0, 38); // external attrs
  cdHeader.writeUInt32LE(0, 42); // relative offset of local header

  const centralDir = Buffer.concat([cdHeader, nameBuf]);

  // End of Central Directory (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // cd start disk
  eocd.writeUInt16LE(1, 8); // entries on this disk
  eocd.writeUInt16LE(1, 10); // total entries
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([localEntry, centralDir, eocd]);
}

/**
 * Synthesize real, spec-valid minimal binary/format payloads to get past magic-byte,
 * header, checksum, and decompression gates.
 *
 * Supported formats: `"png"`, `"jpeg"`, `"pdf"`, `"gzip"`, `"zip"`, `"sha256-matched"`.
 */
export function synthesizeFormattedPayload(format, options = {}) {
  const fmt = String(format || "")
    .toLowerCase()
    .trim();
  switch (fmt) {
    case "png":
      return buildMinimalPng(options);
    case "jpeg":
    case "jpg":
      return buildMinimalJpeg(options);
    case "pdf":
      return buildMinimalPdf(options);
    case "gzip":
    case "gz": {
      const content = options.content ?? "hello gzip\n";
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
      return zlib.gzipSync(buf);
    }
    case "zip":
      return buildMinimalZip(options);
    case "sha256-matched":
    case "sha256": {
      const payload = options.content ?? "symbolic-profiler-payload";
      const sha256 = crypto
        .createHash("sha256")
        .update(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8"))
        .digest("hex");
      return { payload, sha256 };
    }
    default:
      throw new Error(`Unsupported payload format: ${format}`);
  }
}
