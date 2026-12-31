import ts from "typescript";
import { isMultiArg, makeMultiArg } from "./shape-synthesizer.mjs";

// ============================================================================
// 1. Regex-to-String Synthesizer (Pure JS Recursive-Descent Parser + Generator)
// ============================================================================

/**
 * Parse a RegExp object, a `/pattern/flags` literal string, or a raw pattern string
 * into `{ source, flags }`.
 */
export function parseRegexLiteral(input, fallbackFlags = "") {
  if (input instanceof RegExp) {
    return { source: input.source, flags: input.flags };
  }
  if (input && typeof input === "object" && typeof input.regex === "string") {
    return parseRegexLiteral(input.regex, fallbackFlags);
  }
  if (input && typeof input === "object" && typeof input.source === "string") {
    return { source: input.source, flags: input.flags ?? fallbackFlags };
  }
  if (typeof input !== "string") {
    return { source: "", flags: "" };
  }
  const trimmed = input.trim();
  if (trimmed.startsWith("/") && trimmed.length >= 2) {
    const lastSlash = trimmed.lastIndexOf("/");
    if (lastSlash > 0) {
      const source = trimmed.slice(1, lastSlash);
      const flags = trimmed.slice(lastSlash + 1);
      if (/^[dgimsuvy]*$/.test(flags)) {
        return { source, flags };
      }
    }
  }
  return { source: trimmed, flags: fallbackFlags };
}

function parseRegexAst(source) {
  let pos = 0;
  const len = source.length;

  function peek() {
    return pos < len ? source[pos] : null;
  }

  function next() {
    return pos < len ? source[pos++] : null;
  }

  function parseAlternation() {
    const branches = [parseSequence()];
    while (peek() === "|") {
      next();
      branches.push(parseSequence());
    }
    return branches.length === 1 ? branches[0] : { type: "alt", branches };
  }

  function parseSequence() {
    const items = [];
    while (pos < len) {
      const ch = peek();
      if (ch === ")" || ch === "|") break;
      const atom = parseAtom();
      if (!atom) break;
      const quantified = parseQuantifier(atom);
      items.push(quantified);
    }
    return items.length === 1 ? items[0] : { type: "seq", items };
  }

  function parseQuantifier(atom) {
    const ch = peek();
    if (ch === "*" || ch === "+" || ch === "?") {
      next();
      const lazy = peek() === "?";
      if (lazy) next();
      const min = ch === "+" ? 1 : 0;
      const max = ch === "?" ? 1 : Infinity;
      return { type: "quant", atom, min, max, lazy };
    }
    if (ch === "{") {
      const save = pos;
      next();
      let minStr = "";
      while (pos < len && /[0-9]/.test(source[pos])) minStr += next();
      if (minStr.length > 0) {
        let min = Number(minStr);
        let max = min;
        if (peek() === ",") {
          next();
          let maxStr = "";
          while (pos < len && /[0-9]/.test(source[pos])) maxStr += next();
          max = maxStr.length > 0 ? Number(maxStr) : Infinity;
        }
        if (peek() === "}") {
          next();
          const lazy = peek() === "?";
          if (lazy) next();
          return { type: "quant", atom, min, max, lazy };
        }
      }
      pos = save;
    }
    return atom;
  }

  function parseEscape(inCharClass = false) {
    const ch = next();
    if (ch === null) return { type: "lit", char: "\\" };
    switch (ch) {
      case "s":
      case "S":
      case "d":
      case "D":
      case "w":
      case "W":
        return { type: "escape", kind: ch };
      case "b":
        return inCharClass ? { type: "lit", char: "\b" } : { type: "anchor", kind: "b" };
      case "B":
        return inCharClass ? { type: "lit", char: "B" } : { type: "anchor", kind: "B" };
      case "n":
        return { type: "lit", char: "\n" };
      case "r":
        return { type: "lit", char: "\r" };
      case "t":
        return { type: "lit", char: "\t" };
      case "f":
        return { type: "lit", char: "\f" };
      case "v":
        return { type: "lit", char: "\v" };
      case "0":
        return { type: "lit", char: "\0" };
      case "x": {
        const hex = source.slice(pos, pos + 2);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          pos += 2;
          return { type: "lit", char: String.fromCharCode(parseInt(hex, 16)) };
        }
        return { type: "lit", char: "x" };
      }
      case "u": {
        if (peek() === "{") {
          const end = source.indexOf("}", pos + 1);
          if (end !== -1) {
            const hex = source.slice(pos + 1, end);
            if (/^[0-9a-fA-F]+$/.test(hex)) {
              pos = end + 1;
              return { type: "lit", char: String.fromCodePoint(parseInt(hex, 16)) };
            }
          }
        }
        const hex = source.slice(pos, pos + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          pos += 4;
          return { type: "lit", char: String.fromCharCode(parseInt(hex, 16)) };
        }
        return { type: "lit", char: "u" };
      }
      default:
        return { type: "lit", char: ch };
    }
  }

  function parseCharClass() {
    next(); // consume '['
    let negated = false;
    if (peek() === "^") {
      negated = true;
      next();
    }
    const items = [];
    let first = true;
    while (pos < len) {
      const ch = peek();
      if (ch === "]" && !first) {
        next();
        break;
      }
      first = false;
      let item;
      if (ch === "\\") {
        next();
        item = parseEscape(true);
      } else {
        item = { type: "lit", char: next() };
      }

      // Check for range a-z
      if (item.type === "lit" && peek() === "-" && pos + 1 < len && source[pos + 1] !== "]") {
        next(); // consume '-'
        let endItem;
        if (peek() === "\\") {
          next();
          endItem = parseEscape(true);
        } else {
          endItem = { type: "lit", char: next() };
        }
        if (endItem.type === "lit") {
          items.push({
            type: "range",
            from: item.char.charCodeAt(0),
            to: endItem.char.charCodeAt(0),
          });
          continue;
        }
        items.push(item, { type: "lit", char: "-" }, endItem);
        continue;
      }

      items.push(item);
    }
    return { type: "charClass", negated, items };
  }

  function parseGroup() {
    next(); // consume '('
    let kind = "capture";
    if (peek() === "?") {
      const rest = source.slice(pos + 1);
      if (rest.startsWith(":")) {
        pos += 2;
        kind = "nonCapture";
      } else if (rest.startsWith("=")) {
        pos += 2;
        kind = "lookahead";
      } else if (rest.startsWith("!")) {
        pos += 2;
        kind = "negLookahead";
      } else if (rest.startsWith("<=")) {
        pos += 3;
        kind = "lookbehind";
      } else if (rest.startsWith("<!")) {
        pos += 3;
        kind = "negLookbehind";
      } else if (rest.startsWith("<")) {
        const gt = source.indexOf(">", pos + 2);
        if (gt !== -1) {
          pos = gt + 1;
          kind = "namedCapture";
        }
      }
    }
    const body = parseAlternation();
    if (peek() === ")") next();
    return { type: "group", kind, body };
  }

  function parseAtom() {
    const ch = peek();
    if (ch === null) return null;
    if (ch === "(") return parseGroup();
    if (ch === "[") return parseCharClass();
    if (ch === "\\") {
      next();
      return parseEscape(false);
    }
    if (ch === ".") {
      next();
      return { type: "dot" };
    }
    if (ch === "^" || ch === "$") {
      next();
      return { type: "anchor", kind: ch };
    }
    next();
    return { type: "lit", char: ch };
  }

  return parseAlternation();
}

const PRINTABLE_CANDIDATES =
  "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_-./:@#!?+*=,()[] ";

function charMatchesClassItem(ch, item) {
  const code = ch.charCodeAt(0);
  if (item.type === "lit") return ch === item.char;
  if (item.type === "range") return code >= item.from && code <= item.to;
  if (item.type === "escape") {
    switch (item.kind) {
      case "s":
        return /\s/.test(ch);
      case "S":
        return /\S/.test(ch);
      case "d":
        return /\d/.test(ch);
      case "D":
        return /\D/.test(ch);
      case "w":
        return /\w/.test(ch);
      case "W":
        return /\W/.test(ch);
      default:
        return false;
    }
  }
  return false;
}

function pickCharFromClass(node) {
  if (!node.negated) {
    // Prefer a clean printable character directly from items
    for (const item of node.items) {
      if (item.type === "lit") return item.char;
      if (item.type === "range") {
        const from = Math.max(32, item.from);
        const to = Math.min(126, item.to);
        if (from <= to) return String.fromCharCode(from);
        return String.fromCharCode(item.from);
      }
      if (item.type === "escape") {
        return pickCharFromEscape(item.kind);
      }
    }
    return "a";
  }
  // Negated character class: pick first clean printable char NOT matching any item
  for (const ch of PRINTABLE_CANDIDATES) {
    const matched = node.items.some((item) => charMatchesClassItem(ch, item));
    if (!matched) return ch;
  }
  return "a";
}

function pickCharFromEscape(kind) {
  switch (kind) {
    case "s":
      return " ";
    case "S":
      return "a";
    case "d":
      return "1";
    case "D":
      return "a";
    case "w":
      return "a";
    case "W":
      return "!";
    default:
      return "a";
  }
}

function generateFromAst(node, opts = {}) {
  if (!node) return "";
  const preferRepeat = opts.preferRepeat ?? 1;

  switch (node.type) {
    case "lit":
      return node.char;
    case "dot":
      return "a";
    case "anchor":
      return "";
    case "escape":
      return pickCharFromEscape(node.kind);
    case "charClass":
      return pickCharFromClass(node);
    case "seq":
      return node.items.map((it) => generateFromAst(it, opts)).join("");
    case "alt": {
      const idx = opts.altIndex ?? 0;
      const branch = node.branches[idx % node.branches.length];
      return generateFromAst(branch, opts);
    }
    case "group": {
      if (node.kind === "negLookahead" || node.kind === "negLookbehind") {
        return "";
      }
      return generateFromAst(node.body, opts);
    }
    case "quant": {
      let count;
      if (node.max === Infinity) {
        if (node.min === 0) {
          count = preferRepeat;
        } else {
          // For `+` (min=1, max=Inf), use Math.max(node.min, preferRepeat)
          count = Math.max(node.min, preferRepeat);
        }
      } else if (node.min === 0 && node.max === 1) {
        count = opts.optionalInclude ? 1 : 0;
      } else {
        count = node.min;
      }
      let out = "";
      for (let i = 0; i < count; i++) {
        out += generateFromAst(node.atom, opts);
      }
      return out;
    }
    default:
      return "";
  }
}

/**
 * Synthesize a concrete string matching the given JS regular expression.
 * Supports literals, escapes (\s/\d/\w/\b/...), character classes ([a-z], [^\s,)]),
 * quantifiers (*, +, ?, {m,n}), groups, alternations, and anchors (^, $).
 */
export function synthesizeFromRegex(regexInput, options = {}) {
  const { source, flags } = parseRegexLiteral(regexInput);
  if (!source) return "";

  const testFlags = flags.replace(/[gy]/g, "");
  let re;
  try {
    re = new RegExp(source, testFlags);
  } catch {
    return null;
  }

  const ast = parseRegexAst(source);
  const attempts = [
    { preferRepeat: options.preferRepeat ?? 2, optionalInclude: true, altIndex: 0 },
    { preferRepeat: 1, optionalInclude: true, altIndex: 0 },
    { preferRepeat: 0, optionalInclude: false, altIndex: 0 },
    { preferRepeat: 1, optionalInclude: false, altIndex: 1 },
    { preferRepeat: 2, optionalInclude: true, altIndex: 1 },
  ];

  for (const opts of attempts) {
    const candidate = generateFromAst(ast, opts);
    if (re.test(candidate)) return candidate;
    // Try padding for word-boundary `\b` patterns
    const padded = ` ${candidate} `;
    if (re.test(padded)) return padded;
  }

  return null;
}

/**
 * Synthesize a concrete string guaranteed NOT to match the given JS regular expression.
 */
export function synthesizeNonMatchingFromRegex(regexInput) {
  const { source, flags } = parseRegexLiteral(regexInput);
  const testFlags = flags.replace(/[gy]/g, "");
  let re;
  try {
    re = new RegExp(source, testFlags);
  } catch {
    return "nonmatch";
  }

  const candidates = [
    "",
    "plain",
    "000",
    "___",
    "   ",
    "!@#",
    "zzzzzz",
    "12345",
    "\n",
    "non_matching_token",
  ];
  for (const c of candidates) {
    if (!re.test(c)) return c;
  }

  // Fallback: mutate a matching string by flipping characters
  const matched = synthesizeFromRegex(regexInput);
  if (matched && matched.length > 0) {
    for (const ch of ["~", "!", "0", "z", " "]) {
      const flipped = ch.repeat(Math.max(1, matched.length));
      if (!re.test(flipped)) return flipped;
    }
  }
  return "";
}

// ============================================================================
// 2. Numeric Interval Domain & Linear Constraint System
// ============================================================================

export class IntervalDomain {
  constructor({
    min = -Infinity,
    max = Infinity,
    minInclusive = true,
    maxInclusive = true,
    isInteger = true,
  } = {}) {
    this.min = min;
    this.max = max;
    this.minInclusive = minInclusive;
    this.maxInclusive = maxInclusive;
    this.isInteger = isInteger;
    this.excluded = new Set();
  }

  clone() {
    const copy = new IntervalDomain({
      min: this.min,
      max: this.max,
      minInclusive: this.minInclusive,
      maxInclusive: this.maxInclusive,
      isInteger: this.isInteger,
    });
    for (const v of this.excluded) copy.excluded.add(v);
    return copy;
  }

  addBound(op, value) {
    if (typeof value !== "number" || Number.isNaN(value)) return this;
    if (!Number.isInteger(value)) this.isInteger = false;

    switch (op) {
      case "===":
      case "==":
        this.addLower(value, true);
        this.addUpper(value, true);
        break;
      case "!==":
      case "!=":
        this.excluded.add(value);
        break;
      case ">":
        this.addLower(value, false);
        break;
      case ">=":
        this.addLower(value, true);
        break;
      case "<":
        this.addUpper(value, false);
        break;
      case "<=":
        this.addUpper(value, true);
        break;
      default:
        break;
    }
    return this;
  }

  addLower(value, inclusive) {
    if (value > this.min) {
      this.min = value;
      this.minInclusive = inclusive;
    } else if (value === this.min && !inclusive) {
      this.minInclusive = false;
    }
  }

  addUpper(value, inclusive) {
    if (value < this.max) {
      this.max = value;
      this.maxInclusive = inclusive;
    } else if (value === this.max && !inclusive) {
      this.maxInclusive = false;
    }
  }

  effectiveBounds() {
    if (this.min > this.max) return { lo: 1, hi: 0, empty: true };
    if (this.min === this.max && (!this.minInclusive || !this.maxInclusive)) {
      return { lo: 1, hi: 0, empty: true };
    }
    if (this.isInteger) {
      const lo = Number.isFinite(this.min)
        ? this.minInclusive
          ? Math.ceil(this.min)
          : Math.floor(this.min) + 1
        : -Infinity;
      const hi = Number.isFinite(this.max)
        ? this.maxInclusive
          ? Math.floor(this.max)
          : Math.ceil(this.max) - 1
        : Infinity;
      if (lo > hi) return { lo, hi, empty: true };
      return { lo, hi, empty: false };
    }
    return { lo: this.min, hi: this.max, empty: false };
  }

  contains(v) {
    if (typeof v !== "number" || Number.isNaN(v)) return false;
    if (this.excluded.has(v)) return false;
    if (v < this.min || (v === this.min && !this.minInclusive)) return false;
    if (v > this.max || (v === this.max && !this.maxInclusive)) return false;
    if (this.isInteger && !Number.isInteger(v)) return false;
    return true;
  }

  isUnsat() {
    const { lo, hi, empty } = this.effectiveBounds();
    if (empty) return true;
    if (lo === hi && this.excluded.has(lo)) return true;
    if (this.isInteger && Number.isFinite(lo) && Number.isFinite(hi) && hi - lo <= 100) {
      for (let v = lo; v <= hi; v++) {
        if (!this.excluded.has(v)) return false;
      }
      return true;
    }
    return false;
  }

  solve(preferred = null) {
    const { lo, hi, empty } = this.effectiveBounds();
    if (empty) return { sat: false, value: null };

    if (preferred !== null && typeof preferred === "number" && this.contains(preferred)) {
      return { sat: true, value: preferred };
    }

    if (Number.isFinite(lo) && Number.isFinite(hi)) {
      if (this.isInteger) {
        const mid = Math.floor((lo + hi) / 2);
        for (let delta = 0; delta <= hi - lo; delta++) {
          if (mid + delta <= hi && !this.excluded.has(mid + delta)) {
            return { sat: true, value: mid + delta };
          }
          if (mid - delta >= lo && !this.excluded.has(mid - delta)) {
            return { sat: true, value: mid - delta };
          }
        }
        return { sat: false, value: null };
      }
      const mid = (lo + hi) / 2;
      if (this.contains(mid)) return { sat: true, value: mid };
      for (const frac of [0.25, 0.75, 0.1, 0.9]) {
        const cand = lo + (hi - lo) * frac;
        if (this.contains(cand)) return { sat: true, value: cand };
      }
      return { sat: false, value: null };
    }

    if (Number.isFinite(lo)) {
      const start = this.isInteger ? lo : this.minInclusive ? lo : lo + 0.5;
      for (let step = 0; step < 1000; step++) {
        const cand = start + step;
        if (this.contains(cand)) return { sat: true, value: cand };
      }
      return { sat: false, value: null };
    }

    if (Number.isFinite(hi)) {
      const start = this.isInteger ? hi : this.maxInclusive ? hi : hi - 0.5;
      for (let step = 0; step < 1000; step++) {
        const cand = start - step;
        if (this.contains(cand)) return { sat: true, value: cand };
      }
      return { sat: false, value: null };
    }

    // Completely unconstrained
    const base = typeof preferred === "number" && Number.isFinite(preferred) ? preferred : 0;
    for (let step = 0; step < 1000; step++) {
      if (this.contains(base + step)) return { sat: true, value: base + step };
      if (this.contains(base - step)) return { sat: true, value: base - step };
    }
    return { sat: false, value: null };
  }
}

/**
 * Relational & linear constraint solver over numeric variables (including `.length` virtual vars).
 * Supports unary bounds + binary linear relations:
 *   c1 * x + c2 * y <op> rhs   (e.g. `a + b === 100`, `idx < arr.length - 1`, `x <= y`).
 */
export class LinearConstraintSystem {
  constructor() {
    this.domains = new Map();
    this.relations = [];
    this.unsat = false;
  }

  getDomain(varName, opts = {}) {
    if (!this.domains.has(varName)) {
      const isLength = varName.endsWith(".length");
      const dom = new IntervalDomain({
        min: isLength ? 0 : -Infinity,
        minInclusive: true,
        isInteger: opts.isInteger ?? true,
      });
      this.domains.set(varName, dom);
    }
    return this.domains.get(varName);
  }

  addBound(varName, op, value) {
    const dom = this.getDomain(varName);
    dom.addBound(op, value);
    if (dom.isUnsat()) this.unsat = true;
    return this;
  }

  /**
   * Add a linear constraint: sum(term.coeff * term.var) <op> rhs
   * where terms has 1 or 2 entries.
   */
  addRelation(op, terms, rhs) {
    // Combine duplicate variable terms
    const merged = new Map();
    for (const t of terms) {
      merged.set(t.var, (merged.get(t.var) ?? 0) + t.coeff);
    }
    const clean = [];
    for (const [v, c] of merged.entries()) {
      if (c !== 0) {
        this.getDomain(v);
        clean.push({ var: v, coeff: c });
      }
    }

    if (clean.length === 0) {
      // Constant comparison: 0 <op> rhs
      if (!evalNumericOp(0, op, rhs)) this.unsat = true;
      return this;
    }

    if (clean.length === 1) {
      const { var: v, coeff } = clean[0];
      const boundVal = rhs / coeff;
      const effectiveOp = coeff < 0 ? flipComparisonOp(op) : op;
      this.addBound(v, effectiveOp, boundVal);
      return this;
    }

    this.relations.push({ op, terms: clean, rhs });
    return this;
  }

  propagate(maxIters = 10) {
    if (this.unsat) return false;
    for (const dom of this.domains.values()) {
      if (dom.isUnsat()) {
        this.unsat = true;
        return false;
      }
    }

    for (let iter = 0; iter < maxIters; iter++) {
      let changed = false;
      for (const rel of this.relations) {
        if (rel.terms.length !== 2) continue;
        const [t0, t1] = rel.terms;
        const d0 = this.domains.get(t0.var);
        const d1 = this.domains.get(t1.var);
        const b0 = d0.effectiveBounds();
        const b1 = d1.effectiveBounds();
        if (b0.empty || b1.empty) {
          this.unsat = true;
          return false;
        }

        // Tighten d0 using d1, and d1 using d0
        if (tightenFromBinaryRel(d0, t0.coeff, b1, t1.coeff, rel.op, rel.rhs)) {
          changed = true;
        }
        if (tightenFromBinaryRel(d1, t1.coeff, b0, t0.coeff, rel.op, rel.rhs)) {
          changed = true;
        }
        if (d0.isUnsat() || d1.isUnsat()) {
          this.unsat = true;
          return false;
        }
      }
      if (!changed) break;
    }
    return !this.unsat;
  }

  solve(preferredValues = new Map()) {
    if (!this.propagate()) {
      return { sat: false, values: new Map() };
    }

    const assigned = new Map();
    const working = new Map();
    for (const [k, d] of this.domains.entries()) {
      working.set(k, d.clone());
    }

    // Order variables: most constrained (smallest finite span) first, then `.length` vars first
    const varOrder = [...working.keys()].toSorted((a, b) => {
      const ba = working.get(a).effectiveBounds();
      const bb = working.get(b).effectiveBounds();
      const spanA = Number.isFinite(ba.hi - ba.lo) ? ba.hi - ba.lo : Infinity;
      const spanB = Number.isFinite(bb.hi - bb.lo) ? bb.hi - bb.lo : Infinity;
      if (spanA !== spanB) return spanA - spanB;
      const lenA = a.endsWith(".length") ? 0 : 1;
      const lenB = b.endsWith(".length") ? 0 : 1;
      return lenA - lenB;
    });

    for (const varName of varOrder) {
      const dom = working.get(varName);
      const pref = preferredValues.has(varName) ? preferredValues.get(varName) : null;
      const res = dom.solve(pref);
      if (!res.sat) {
        return { sat: false, values: new Map() };
      }
      assigned.set(varName, res.value);

      // Substitute concrete assignment into remaining relations to tighten unassigned vars
      for (const rel of this.relations) {
        let sumAssigned = 0;
        const unassigned = [];
        for (const t of rel.terms) {
          if (assigned.has(t.var)) {
            sumAssigned += t.coeff * assigned.get(t.var);
          } else {
            unassigned.push(t);
          }
        }
        if (unassigned.length === 0) {
          if (!evalNumericOp(sumAssigned, rel.op, rel.rhs)) {
            return { sat: false, values: new Map() };
          }
        } else if (unassigned.length === 1) {
          const t = unassigned[0];
          const remRhs = rel.rhs - sumAssigned;
          const boundVal = remRhs / t.coeff;
          const effOp = t.coeff < 0 ? flipComparisonOp(rel.op) : rel.op;
          const targetDom = working.get(t.var);
          targetDom.addBound(effOp, boundVal);
          if (targetDom.isUnsat()) {
            return { sat: false, values: new Map() };
          }
        }
      }
    }

    // Final verification of all relations
    for (const rel of this.relations) {
      let lhsVal = 0;
      for (const t of rel.terms) {
        lhsVal += t.coeff * (assigned.get(t.var) ?? 0);
      }
      if (!evalNumericOp(lhsVal, rel.op, rel.rhs)) {
        return { sat: false, values: new Map() };
      }
    }

    return { sat: true, values: assigned };
  }
}

function tightenFromBinaryRel(targetDom, targetCoeff, otherBounds, otherCoeff, op, rhs) {
  // targetCoeff * x + otherCoeff * y <op> rhs
  // => targetCoeff * x <op> rhs - otherCoeff * y
  const beforeMin = targetDom.min;
  const beforeMax = targetDom.max;
  const beforeMinInc = targetDom.minInclusive;
  const beforeMaxInc = targetDom.maxInclusive;

  // Range of `rhs - otherCoeff * y`
  const termLo =
    otherCoeff > 0 ? rhs - otherCoeff * otherBounds.hi : rhs - otherCoeff * otherBounds.lo;
  const termHi =
    otherCoeff > 0 ? rhs - otherCoeff * otherBounds.lo : rhs - otherCoeff * otherBounds.hi;

  const effOp = targetCoeff < 0 ? flipComparisonOp(op) : op;
  const divLo = targetCoeff > 0 ? termLo / targetCoeff : termHi / targetCoeff;
  const divHi = targetCoeff > 0 ? termHi / targetCoeff : termLo / targetCoeff;

  if (effOp === "===" || effOp === "==") {
    if (Number.isFinite(divLo)) targetDom.addLower(divLo, true);
    if (Number.isFinite(divHi)) targetDom.addUpper(divHi, true);
  } else if (effOp === "<") {
    if (Number.isFinite(divHi)) targetDom.addUpper(divHi, false);
  } else if (effOp === "<=") {
    if (Number.isFinite(divHi)) targetDom.addUpper(divHi, true);
  } else if (effOp === ">") {
    if (Number.isFinite(divLo)) targetDom.addLower(divLo, false);
  } else if (effOp === ">=") {
    if (Number.isFinite(divLo)) targetDom.addLower(divLo, true);
  }

  return (
    targetDom.min !== beforeMin ||
    targetDom.max !== beforeMax ||
    targetDom.minInclusive !== beforeMinInc ||
    targetDom.maxInclusive !== beforeMaxInc
  );
}

function flipComparisonOp(op) {
  switch (op) {
    case "<":
      return ">";
    case "<=":
      return ">=";
    case ">":
      return "<";
    case ">=":
      return "<=";
    default:
      return op;
  }
}

export function negateComparisonOp(op) {
  switch (op) {
    case "===":
      return "!==";
    case "==":
      return "!=";
    case "!==":
      return "===";
    case "!=":
      return "==";
    case "<":
      return ">=";
    case "<=":
      return ">";
    case ">":
      return "<=";
    case ">=":
      return "<";
    default:
      return op;
  }
}

function evalNumericOp(lhs, op, rhs) {
  switch (op) {
    case "===":
    case "==":
      return Math.abs(lhs - rhs) < 1e-9;
    case "!==":
    case "!=":
      return Math.abs(lhs - rhs) >= 1e-9;
    case "<":
      return lhs < rhs;
    case "<=":
      return lhs <= rhs;
    case ">":
      return lhs > rhs;
    case ">=":
      return lhs >= rhs;
    default:
      return true;
  }
}

// ============================================================================
// 3. String Constraint Accumulator (StringDomain)
// ============================================================================

export class StringDomain {
  constructor() {
    this.eq = null;
    this.neq = new Set();
    this.startsWith = [];
    this.endsWith = [];
    this.includes = [];
    this.notIncludes = [];
    this.matchesRegex = [];
    this.notMatchesRegex = [];
    this.minLen = 0;
    this.maxLen = Infinity;
    this.trimmedNonEmpty = false;
    this.unsat = false;
  }

  clone() {
    const copy = new StringDomain();
    copy.eq = this.eq;
    copy.neq = new Set(this.neq);
    copy.startsWith = [...this.startsWith];
    copy.endsWith = [...this.endsWith];
    copy.includes = [...this.includes];
    copy.notIncludes = [...this.notIncludes];
    copy.matchesRegex = [...this.matchesRegex];
    copy.notMatchesRegex = [...this.notMatchesRegex];
    copy.minLen = this.minLen;
    copy.maxLen = this.maxLen;
    copy.trimmedNonEmpty = this.trimmedNonEmpty;
    copy.unsat = this.unsat;
    return copy;
  }

  addEq(str) {
    if (this.eq !== null && this.eq !== str) {
      this.unsat = true;
    } else {
      this.eq = str;
    }
    return this;
  }

  addNeq(str) {
    this.neq.add(str);
    return this;
  }

  addStartsWith(prefix) {
    if (prefix && !this.startsWith.includes(prefix)) {
      this.startsWith.push(prefix);
    }
    return this;
  }

  addEndsWith(suffix) {
    if (suffix && !this.endsWith.includes(suffix)) {
      this.endsWith.push(suffix);
    }
    return this;
  }

  addIncludes(sub) {
    if (sub && !this.includes.includes(sub)) {
      this.includes.push(sub);
    }
    return this;
  }

  addNotIncludes(sub) {
    if (sub && !this.notIncludes.includes(sub)) {
      this.notIncludes.push(sub);
    }
    return this;
  }

  addMatchesRegex(regexInput) {
    const parsed = parseRegexLiteral(regexInput);
    if (parsed.source) {
      this.matchesRegex.push(parsed);
    }
    return this;
  }

  addNotMatchesRegex(regexInput) {
    const parsed = parseRegexLiteral(regexInput);
    if (parsed.source) {
      this.notMatchesRegex.push(parsed);
    }
    return this;
  }

  addMinLen(n) {
    if (n > this.minLen) this.minLen = n;
    if (this.minLen > this.maxLen) this.unsat = true;
    return this;
  }

  addMaxLen(n) {
    if (n < this.maxLen) this.maxLen = n;
    if (this.minLen > this.maxLen) this.unsat = true;
    return this;
  }

  addNonEmpty() {
    return this.addMinLen(1);
  }

  addTrimmedNonEmpty() {
    this.trimmedNonEmpty = true;
    return this.addMinLen(1);
  }

  verify(str) {
    if (typeof str !== "string") return false;
    if (this.eq !== null && str !== this.eq) return false;
    if (this.neq.has(str)) return false;
    if (str.length < this.minLen || str.length > this.maxLen) return false;
    if (this.trimmedNonEmpty && str.trim().length === 0) return false;
    for (const p of this.startsWith) {
      if (!str.startsWith(p)) return false;
    }
    for (const s of this.endsWith) {
      if (!str.endsWith(s)) return false;
    }
    for (const inc of this.includes) {
      if (!str.includes(inc)) return false;
    }
    for (const ni of this.notIncludes) {
      if (str.includes(ni)) return false;
    }
    for (const r of this.matchesRegex) {
      try {
        const re = new RegExp(r.source, r.flags.replace(/[gy]/g, ""));
        if (!re.test(str)) return false;
      } catch {
        // ignore invalid regex
      }
    }
    for (const r of this.notMatchesRegex) {
      try {
        const re = new RegExp(r.source, r.flags.replace(/[gy]/g, ""));
        if (re.test(str)) return false;
      } catch {
        // ignore invalid regex
      }
    }
    return true;
  }

  _resolvePrefix() {
    if (this.startsWith.length === 0) return { ok: true, value: "" };
    const sorted = [...this.startsWith].toSorted((a, b) => b.length - a.length);
    const longest = sorted[0];
    for (const p of sorted) {
      if (!longest.startsWith(p)) return { ok: false, value: "" };
    }
    return { ok: true, value: longest };
  }

  _resolveSuffix() {
    if (this.endsWith.length === 0) return { ok: true, value: "" };
    const sorted = [...this.endsWith].toSorted((a, b) => b.length - a.length);
    const longest = sorted[0];
    for (const s of sorted) {
      if (!longest.endsWith(s)) return { ok: false, value: "" };
    }
    return { ok: true, value: longest };
  }

  isUnsat() {
    if (this.unsat) return true;
    if (this.minLen > this.maxLen) return true;
    if (!this._resolvePrefix().ok) return true;
    if (!this._resolveSuffix().ok) return true;
    if (this.eq !== null && !this.verify(this.eq)) return true;
    for (const inc of this.includes) {
      for (const ni of this.notIncludes) {
        if (inc.includes(ni)) return true;
      }
    }
    return false;
  }

  solve(baseValue = null) {
    if (this.isUnsat()) return { sat: false, value: null };

    // Exact equality constraint
    if (this.eq !== null) {
      return this.verify(this.eq) ? { sat: true, value: this.eq } : { sat: false, value: null };
    }

    // If baseValue already satisfies everything, keep it!
    if (typeof baseValue === "string" && this.verify(baseValue)) {
      return { sat: true, value: baseValue };
    }

    const prefRes = this._resolvePrefix();
    const suffRes = this._resolveSuffix();
    if (!prefRes.ok || !suffRes.ok) return { sat: false, value: null };

    const prefix = prefRes.value;
    const suffix = suffRes.value;

    // Choose a safe separator that doesn't violate notIncludes or notMatchesRegex
    const safeSep = this._pickSafeSeparator();

    // Collect middle chunks: required includes + synthesized regex matches
    const chunks = [];
    const currentSoFar = () => prefix + chunks.join(safeSep) + suffix;

    for (const inc of this.includes) {
      if (!currentSoFar().includes(inc)) {
        chunks.push(inc);
      }
    }

    for (const r of this.matchesRegex) {
      let alreadyMatches = false;
      try {
        const re = new RegExp(r.source, r.flags.replace(/[gy]/g, ""));
        alreadyMatches = re.test(currentSoFar());
      } catch {
        alreadyMatches = true;
      }
      if (!alreadyMatches) {
        const syn = synthesizeFromRegex(r);
        if (syn === null) return { sat: false, value: null };
        chunks.push(syn);
      }
    }

    let middle = chunks.join(safeSep);
    if (
      prefix.length > 0 &&
      middle.length > 0 &&
      safeSep &&
      !prefix.endsWith(safeSep) &&
      !middle.startsWith(safeSep)
    ) {
      // Try without extra separator first (keeps "[bb" + "]" -> "[bb]"), then with separator (helps \b)
      const withoutSep = prefix + middle + suffix;
      const withSep = prefix + safeSep + middle + (suffix ? safeSep + suffix : "");
      if (this.verify(withoutSep)) return { sat: true, value: withoutSep };
      if (this.verify(withSep)) return { sat: true, value: withSep };
    }

    let candidate = prefix + middle + suffix;

    // Handle tight maxLen overlap between prefix and suffix when middle is empty
    if (
      candidate.length > this.maxLen &&
      middle.length === 0 &&
      prefix.length > 0 &&
      suffix.length > 0
    ) {
      const maxOverlap = Math.min(prefix.length, suffix.length);
      for (let ov = maxOverlap; ov >= 1; ov--) {
        if (prefix.endsWith(suffix.slice(0, ov))) {
          const merged = prefix + suffix.slice(ov);
          if (merged.length <= this.maxLen) {
            candidate = merged;
            break;
          }
        }
      }
    }

    // Enforce trimmedNonEmpty and minLen
    if (this.trimmedNonEmpty && candidate.trim().length === 0) {
      const padChar = this._pickSafePadChar();
      middle = middle + padChar;
      candidate = prefix + middle + suffix;
    }

    if (candidate.length < this.minLen) {
      const padChar = this._pickSafePadChar();
      const needed = this.minLen - candidate.length;
      middle = middle + padChar.repeat(needed);
      candidate = prefix + middle + suffix;
    }

    // If candidate is in neq, perturb middle safely
    if (this.neq.has(candidate)) {
      const padChar = this._pickSafePadChar();
      for (const tweak of [padChar, "x", "1", "_alt"]) {
        const nextCand = prefix + middle + tweak + suffix;
        if (this.verify(nextCand)) return { sat: true, value: nextCand };
      }
      if (prefix === "" && suffix === "" && this.minLen === 0 && this.verify("")) {
        return { sat: true, value: "" };
      }
    }

    // If candidate violates notMatchesRegex and has no positive requirements, try synthesizeNonMatchingFromRegex
    if (!this.verify(candidate) && this.notMatchesRegex.length > 0) {
      for (const r of this.notMatchesRegex) {
        const nm = synthesizeNonMatchingFromRegex(r);
        if (this.verify(nm)) return { sat: true, value: nm };
      }
    }

    if (this.verify(candidate)) {
      return { sat: true, value: candidate };
    }

    // Try with space separator around regex chunks (helps `\b` word boundaries)
    if (chunks.length > 0) {
      const spaced = [prefix, ...chunks, suffix].filter(Boolean).join(" ");
      if (this.verify(spaced)) return { sat: true, value: spaced };
    }

    return { sat: false, value: null };
  }

  _pickSafeSeparator() {
    for (const sep of [" ", "", "_"]) {
      if (sep && this.notIncludes.some((ni) => sep.includes(ni))) continue;
      let badRegex = false;
      for (const r of this.notMatchesRegex) {
        try {
          const re = new RegExp(r.source, r.flags.replace(/[gy]/g, ""));
          if (sep && re.test(sep)) {
            badRegex = true;
            break;
          }
        } catch {
          // ignore
        }
      }
      if (!badRegex) return sep;
    }
    return "";
  }

  _pickSafePadChar() {
    for (const ch of ["a", "x", "0", "_", "z"]) {
      if (this.notIncludes.some((ni) => ni === ch)) continue;
      let bad = false;
      for (const r of this.notMatchesRegex) {
        try {
          const re = new RegExp(r.source, r.flags.replace(/[gy]/g, ""));
          if (re.test(ch)) {
            bad = true;
            break;
          }
        } catch {
          // ignore
        }
      }
      if (!bad) return ch;
    }
    return "a";
  }
}

// ============================================================================
// 4. Static Def-Use Expression Resolver (TypeScript AST)
// ============================================================================

function unwrapParens(node) {
  while (
    node &&
    (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))
  ) {
    node = node.expression;
  }
  return node;
}

/**
 * Convert a TypeScript AST expression into a normalized symbolic AST node,
 * substituting any local variables found in `defUseEnv`.
 */
export function extractSymbolicExpr(rawNode, sf, defUseEnv = new Map(), depth = 0) {
  if (!rawNode || depth > 12) return null;
  const node = unwrapParens(rawNode);

  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return { kind: "lit", value: node.text, valueType: "string" };
  }
  if (ts.isNumericLiteral(node)) {
    return { kind: "lit", value: Number(node.text), valueType: "number" };
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) {
    return { kind: "lit", value: true, valueType: "boolean" };
  }
  if (node.kind === ts.SyntaxKind.FalseKeyword) {
    return { kind: "lit", value: false, valueType: "boolean" };
  }
  if (node.kind === ts.SyntaxKind.NullKeyword) {
    return { kind: "lit", value: null, valueType: "null" };
  }
  if (ts.isRegularExpressionLiteral(node)) {
    return { kind: "regexLit", regex: node.text };
  }

  if (ts.isIdentifier(node)) {
    const name = node.text;
    if (name === "undefined") return { kind: "lit", value: undefined, valueType: "undefined" };
    if (defUseEnv.has(name)) {
      return defUseEnv.get(name);
    }
    return { kind: "var", name };
  }

  if (ts.isPrefixUnaryExpression(node)) {
    const inner = extractSymbolicExpr(node.operand, sf, defUseEnv, depth + 1);
    if (!inner) return null;
    if (node.operator === ts.SyntaxKind.ExclamationToken) {
      return { kind: "not", expr: inner };
    }
    if (
      node.operator === ts.SyntaxKind.MinusToken &&
      inner.kind === "lit" &&
      inner.valueType === "number"
    ) {
      return { kind: "lit", value: -inner.value, valueType: "number" };
    }
    if (node.operator === ts.SyntaxKind.MinusToken) {
      return { kind: "neg", expr: inner };
    }
    return inner;
  }

  if (ts.isPropertyAccessExpression(node)) {
    const target = extractSymbolicExpr(node.expression, sf, defUseEnv, depth + 1);
    if (!target) return null;
    return { kind: "prop", target, prop: node.name.text };
  }

  if (ts.isCallExpression(node)) {
    if (ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const target = extractSymbolicExpr(node.expression.expression, sf, defUseEnv, depth + 1);
      const args = node.arguments.map((a) => extractSymbolicExpr(a, sf, defUseEnv, depth + 1));

      // `/re/.test(x)` -> regexTest
      if (method === "test" && target?.kind === "regexLit" && args[0]) {
        return { kind: "regexTest", regex: target.regex, target: args[0] };
      }

      if (target) {
        return { kind: "methodCall", method, target, args };
      }
    }
    return null;
  }

  if (ts.isBinaryExpression(node)) {
    const opKind = node.operatorToken.kind;

    // Nullish coalescing `a ?? ""` or `a ?? 0` -> unwrap to lhs when rhs is a fallback literal
    if (opKind === ts.SyntaxKind.QuestionQuestionToken) {
      const lhs = extractSymbolicExpr(node.left, sf, defUseEnv, depth + 1);
      if (lhs) return lhs;
      return extractSymbolicExpr(node.right, sf, defUseEnv, depth + 1);
    }

    const opMap = {
      [ts.SyntaxKind.EqualsEqualsEqualsToken]: "===",
      [ts.SyntaxKind.EqualsEqualsToken]: "==",
      [ts.SyntaxKind.ExclamationEqualsEqualsToken]: "!==",
      [ts.SyntaxKind.ExclamationEqualsToken]: "!=",
      [ts.SyntaxKind.LessThanToken]: "<",
      [ts.SyntaxKind.LessThanEqualsToken]: "<=",
      [ts.SyntaxKind.GreaterThanToken]: ">",
      [ts.SyntaxKind.GreaterThanEqualsToken]: ">=",
    };
    if (opMap[opKind]) {
      const lhs = extractSymbolicExpr(node.left, sf, defUseEnv, depth + 1);
      const rhs = extractSymbolicExpr(node.right, sf, defUseEnv, depth + 1);
      if (lhs && rhs) {
        return { kind: "cmp", op: opMap[opKind], lhs, rhs };
      }
      return null;
    }

    if (opKind === ts.SyntaxKind.PlusToken || opKind === ts.SyntaxKind.MinusToken) {
      const lhs = extractSymbolicExpr(node.left, sf, defUseEnv, depth + 1);
      const rhs = extractSymbolicExpr(node.right, sf, defUseEnv, depth + 1);
      if (lhs && rhs) {
        return {
          kind: "arith",
          op: opKind === ts.SyntaxKind.PlusToken ? "+" : "-",
          lhs,
          rhs,
        };
      }
      return null;
    }
  }

  return null;
}

/**
 * Collect local variable def-use aliases inside a function body block,
 * skipping variables that are reassigned inside loops to stay sound.
 */
export function collectFunctionDefUse(fnNode, sf) {
  const mutatedVars = new Set();
  const body = fnNode.body;
  if (!body) return new Map();

  function findMutations(n) {
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      n.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      ts.isIdentifier(n.left)
    ) {
      mutatedVars.add(n.left.text);
    } else if (
      (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
      (n.operator === ts.SyntaxKind.PlusPlusToken ||
        n.operator === ts.SyntaxKind.MinusMinusToken) &&
      ts.isIdentifier(n.operand)
    ) {
      mutatedVars.add(n.operand.text);
    }
    ts.forEachChild(n, findMutations);
  }
  findMutations(body);

  const env = new Map();
  function walkDecls(n) {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const name = n.name.text;
      if (!mutatedVars.has(name)) {
        const expr = extractSymbolicExpr(n.initializer, sf, env);
        if (expr) env.set(name, expr);
      }
    }
    // Don't descend into nested functions (they have their own scope)
    if (
      n !== fnNode &&
      (ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n))
    ) {
      return;
    }
    ts.forEachChild(n, walkDecls);
  }
  walkDecls(body);
  return env;
}

/**
 * Standalone helper: parse sourceText and return a Map<fnName, Map<localVar, SymbolicExpr>>.
 */
export function extractDefUseMap(sourceText, filename = "target.ts") {
  const sf = ts.createSourceFile(
    filename,
    sourceText,
    ts.ScriptTarget.ES2022,
    true,
    filename.endsWith(".ts") || filename.endsWith(".tsx") ? ts.ScriptKind.TS : ts.ScriptKind.JS,
  );
  const result = new Map();
  function visit(n) {
    if (ts.isFunctionDeclaration(n) && n.name && n.body) {
      result.set(n.name.text, collectFunctionDefUse(n, sf));
    } else if (
      (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
      n.body &&
      ts.isVariableDeclaration(n.parent) &&
      ts.isIdentifier(n.parent.name)
    ) {
      result.set(n.parent.name.text, collectFunctionDefUse(n, sf));
    }
    ts.forEachChild(n, visit);
  }
  visit(sf);
  return result;
}

// ============================================================================
// 5. Path-Condition Solver (Conjunctive Multi-Domain Solver)
// ============================================================================

/**
 * Convert a symbolic expression representing a variable/property path
 * (possibly wrapped in string transforms like `.trim()`, `.trimEnd()`, `.toLowerCase()`)
 * into `{ path: string, transforms: string[] }` or `null`.
 */
function resolvePathInfo(expr) {
  if (!expr) return null;
  if (expr.kind === "var") {
    return { path: expr.name, transforms: [] };
  }
  if (expr.kind === "prop") {
    const base = resolvePathInfo(expr.target);
    if (!base) return null;
    return { path: `${base.path}.${expr.prop}`, transforms: base.transforms };
  }
  if (
    expr.kind === "methodCall" &&
    ["trim", "trimEnd", "trimStart", "toLowerCase", "toUpperCase", "charAt"].includes(expr.method)
  ) {
    const base = resolvePathInfo(expr.target);
    if (!base) return null;
    return { path: base.path, transforms: [...base.transforms, expr.method] };
  }
  return null;
}

/**
 * Flatten an arithmetic expression into linear terms + constant offset:
 * `expr === sum(coeff * varPath) + constant`
 */
function extractLinearForm(expr, sign = 1) {
  if (!expr) return null;
  if (expr.kind === "lit" && expr.valueType === "number") {
    return { terms: [], constant: sign * expr.value };
  }
  if (expr.kind === "neg") {
    return extractLinearForm(expr.expr, -sign);
  }
  if (expr.kind === "var" || expr.kind === "prop") {
    const info = resolvePathInfo(expr);
    if (!info) return null;
    return { terms: [{ var: info.path, coeff: sign }], constant: 0 };
  }
  if (expr.kind === "arith") {
    const left = extractLinearForm(expr.lhs, sign);
    const right = extractLinearForm(expr.rhs, expr.op === "+" ? sign : -sign);
    if (!left || !right) return null;
    return {
      terms: [...left.terms, ...right.terms],
      constant: left.constant + right.constant,
    };
  }
  return null;
}

/**
 * Look up the current concrete value of a dotted path (`"x"`, `"args.diff"`, `"arr.length"`)
 * in `currentInput` (handling both single-arg and MultiArg inputs).
 */
function lookupPathValue(path, currentInput, paramNames = []) {
  const parts = path.split(".");
  const rootName = parts[0];

  let cur;
  if (isMultiArg(currentInput)) {
    const idx = paramNames.indexOf(rootName);
    if (idx === -1) return { found: false, value: undefined };
    cur = currentInput.args[idx];
  } else if (paramNames.length === 1 && rootName === paramNames[0]) {
    cur = currentInput;
  } else if (
    currentInput &&
    typeof currentInput === "object" &&
    !Array.isArray(currentInput) &&
    rootName in currentInput
  ) {
    // Destructured parameter: `({ enabled, diff })` -> rootName is a key on currentInput
    cur = currentInput[rootName];
  } else if (paramNames.length === 0 && parts.length === 1 && typeof currentInput !== "object") {
    // Single unnamed primitive input
    cur = currentInput;
  } else if (parts.length === 1 && typeof currentInput === "string") {
    // Helper function param like `input` inside `stripSourcesParentheticals(input)`
    cur = currentInput;
  } else {
    return { found: false, value: undefined };
  }

  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    if (cur === null || cur === undefined) return { found: false, value: undefined };
    if (p === "length" && (typeof cur === "string" || Array.isArray(cur))) {
      cur = cur.length;
    } else if (typeof cur === "object" && p in cur) {
      cur = cur[p];
    } else {
      return { found: false, value: undefined };
    }
  }
  return { found: true, value: cur };
}

/**
 * Apply a concrete value at a dotted path onto a cloned copy of `currentInput`.
 */
function setPathValue(path, value, rootInput, paramNames = []) {
  const parts = path.split(".");
  const rootName = parts[0];

  if (isMultiArg(rootInput)) {
    const idx = paramNames.indexOf(rootName);
    if (idx === -1) return { ok: false, input: rootInput };
    const nextArgs = rootInput.args.slice();
    if (parts.length === 1) {
      nextArgs[idx] = value;
      return { ok: true, input: makeMultiArg(nextArgs) };
    }
    const updated = setNestedProp(nextArgs[idx], parts.slice(1), value);
    if (!updated.ok) return { ok: false, input: rootInput };
    nextArgs[idx] = updated.value;
    return { ok: true, input: makeMultiArg(nextArgs) };
  }

  if (paramNames.length === 1 && rootName === paramNames[0]) {
    if (parts.length === 1) {
      return { ok: true, input: value };
    }
    const updated = setNestedProp(rootInput, parts.slice(1), value);
    return updated.ok ? { ok: true, input: updated.value } : { ok: false, input: rootInput };
  }

  if (
    rootInput &&
    typeof rootInput === "object" &&
    !Array.isArray(rootInput) &&
    rootName in rootInput
  ) {
    const updated = setNestedProp(rootInput, parts, value);
    return updated.ok ? { ok: true, input: updated.value } : { ok: false, input: rootInput };
  }

  // Fallback for single primitive input (e.g. helper parameter alias like `input` for `citation`)
  if (parts.length === 1 && typeof rootInput === typeof value) {
    return { ok: true, input: value };
  }

  return { ok: false, input: rootInput };
}

function setNestedProp(obj, parts, value) {
  if (parts.length === 0) return { ok: true, value };
  const [head, ...rest] = parts;
  if (head === "length" && rest.length === 0) {
    if (Array.isArray(obj) && typeof value === "number" && value >= 0) {
      const targetLen = Math.max(0, Math.min(64, Math.floor(value)));
      const nextArr = obj.slice(0, targetLen);
      const tmpl = obj[0] !== undefined ? obj[0] : 0;
      while (nextArr.length < targetLen) {
        nextArr.push(typeof tmpl === "object" && tmpl !== null ? { ...tmpl } : tmpl);
      }
      return { ok: true, value: nextArr };
    }
    if (typeof obj === "string" && typeof value === "number" && value >= 0) {
      const targetLen = Math.max(0, Math.min(256, Math.floor(value)));
      if (obj.length < targetLen) {
        return { ok: true, value: obj + " ".repeat(targetLen - obj.length) };
      }
      if (obj.length > targetLen) {
        return { ok: true, value: obj.slice(0, targetLen) };
      }
      return { ok: true, value: obj };
    }
    return { ok: false, value: obj };
  }
  if (
    !obj ||
    typeof obj !== "object" ||
    Array.isArray(obj) ||
    (typeof AbortSignal === "function" && obj instanceof AbortSignal) ||
    (typeof AbortController === "function" && obj instanceof AbortController)
  ) {
    return { ok: false, value: obj };
  }
  const clone = { ...obj };
  if (rest.length === 0) {
    clone[head] = value;
    return { ok: true, value: clone };
  }
  const sub = setNestedProp(clone[head] ?? {}, rest, value);
  if (!sub.ok) return { ok: false, value: obj };
  clone[head] = sub.value;
  return { ok: true, value: clone };
}

/**
 * Solve a conjunctive path condition `[{ id, taken }, ...]` against `branchMeta`
 * and `currentInput` using numeric intervals, linear relations, string domains,
 * regex synthesis, and boolean constraints.
 *
 * Returns:
 *   - `{ sat: false, unsat: true, recognized: number, input: null }` when proven UNSAT
 *   - `{ sat: true, unsat: false, recognized: number, changed: boolean, input }` when SAT
 */
export function solvePathCondition(pathConstraints, branchMeta, currentInput, schemaHint = {}) {
  const paramNames = schemaHint?.paramNames ?? [];
  const linear = new LinearConstraintSystem();
  const strings = new Map();
  const booleans = new Map();
  let unsat = false;
  let recognized = 0;

  function getStringDomain(path) {
    if (!strings.has(path)) strings.set(path, new StringDomain());
    return strings.get(path);
  }

  function addBoolConstraint(path, val) {
    if (booleans.has(path) && booleans.get(path) !== val) {
      unsat = true;
    } else {
      booleans.set(path, val);
    }
  }

  function applyConstraint(expr, wantTrue) {
    if (!expr || unsat) return;

    // Unwrap logical negation `!e`
    if (expr.kind === "not") {
      applyConstraint(expr.expr, !wantTrue);
      return;
    }

    // Regex test: `/re/.test(target)`
    if (expr.kind === "regexTest") {
      const info = resolvePathInfo(expr.target);
      if (!info) return;
      recognized++;
      const sd = getStringDomain(info.path);
      if (wantTrue) {
        sd.addMatchesRegex(expr.regex);
      } else {
        sd.addNotMatchesRegex(expr.regex);
      }
      return;
    }

    // String methods: startsWith, endsWith, includes
    if (
      expr.kind === "methodCall" &&
      (expr.method === "startsWith" || expr.method === "endsWith" || expr.method === "includes")
    ) {
      const info = resolvePathInfo(expr.target);
      if (!info) return;
      const arg0 = expr.args[0];

      if (arg0) {
        let needle = null;
        if (arg0.kind === "lit" && arg0.valueType === "string") {
          needle = arg0.value;
        } else {
          const argInfo = resolvePathInfo(arg0);
          if (argInfo) {
            const lv = lookupPathValue(argInfo.path, currentInput, paramNames);
            if (lv.found && typeof lv.value === "string" && lv.value.length > 0) {
              needle = lv.value;
            }
          }
        }
        if (needle !== null) {
          recognized++;
          const sd = getStringDomain(info.path);
          if (expr.method === "startsWith") {
            if (wantTrue) sd.addStartsWith(needle);
            else sd.addNotIncludes(needle); // conservative avoidance when negating
          } else if (expr.method === "endsWith") {
            if (wantTrue) sd.addEndsWith(needle);
            else sd.addNotIncludes(needle);
          } else if (expr.method === "includes") {
            if (wantTrue) sd.addIncludes(needle);
            else sd.addNotIncludes(needle);
          }
          return;
        }
      }
      return;
    }

    // Comparisons: `lhs <op> rhs`
    if (expr.kind === "cmp") {
      const op = wantTrue ? expr.op : negateComparisonOp(expr.op);
      const { lhs, rhs } = expr;

      // Pattern 1: `s.indexOf(needle) === -1` / `!== -1` / `>= 0` / `> -1` / `< 0`
      if (
        lhs.kind === "methodCall" &&
        (lhs.method === "indexOf" || lhs.method === "lastIndexOf") &&
        rhs.kind === "lit" &&
        rhs.valueType === "number"
      ) {
        const info = resolvePathInfo(lhs.target);
        const arg0 = lhs.args[0];
        let needle = null;
        if (arg0?.kind === "lit" && arg0.valueType === "string") {
          needle = arg0.value;
        } else if (arg0) {
          const argInfo = resolvePathInfo(arg0);
          if (argInfo) {
            const lv = lookupPathValue(argInfo.path, currentInput, paramNames);
            if (lv.found && typeof lv.value === "string" && lv.value.length > 0) {
              needle = lv.value;
            }
          }
        }
        if (info && needle !== null) {
          const wantsFound =
            ((op === "!==" || op === "!=" || op === ">") && rhs.value === -1) ||
            ((op === ">=" || op === ">") && rhs.value >= 0);
          const wantsNotFound =
            ((op === "===" || op === "==") && rhs.value === -1) || (op === "<" && rhs.value === 0);
          if (wantsFound) {
            recognized++;
            getStringDomain(info.path).addIncludes(needle);
            return;
          }
          if (wantsNotFound) {
            recognized++;
            getStringDomain(info.path).addNotIncludes(needle);
            return;
          }
        }
      }

      // Pattern 2: String equality / inequality (`s === "foo"`, `s !== "bar"`)
      if (
        (op === "===" || op === "==" || op === "!==" || op === "!=") &&
        ((rhs.kind === "lit" && rhs.valueType === "string") ||
          (lhs.kind === "lit" && lhs.valueType === "string"))
      ) {
        const litVal = rhs.kind === "lit" ? rhs.value : lhs.value;
        const targetExpr = rhs.kind === "lit" ? lhs : rhs;
        const info = resolvePathInfo(targetExpr);
        if (info) {
          recognized++;
          const sd = getStringDomain(info.path);
          if (op === "===" || op === "==") sd.addEq(litVal);
          else sd.addNeq(litVal);
          return;
        }
      }

      // Pattern 3: Boolean equality (`flag === true`, `flag === false`)
      if (
        (op === "===" || op === "==" || op === "!==" || op === "!=") &&
        ((rhs.kind === "lit" && rhs.valueType === "boolean") ||
          (lhs.kind === "lit" && lhs.valueType === "boolean"))
      ) {
        const litVal = rhs.kind === "lit" ? rhs.value : lhs.value;
        const targetExpr = rhs.kind === "lit" ? lhs : rhs;
        const info = resolvePathInfo(targetExpr);
        if (info) {
          recognized++;
          const expected = op === "===" || op === "==" ? litVal : !litVal;
          addBoolConstraint(info.path, expected);
          return;
        }
      }

      // Pattern 4: String `.length` comparisons (e.g. `s.trim().length > 0`, `s.length > 5`)
      if (
        lhs.kind === "prop" &&
        lhs.prop === "length" &&
        rhs.kind === "lit" &&
        rhs.valueType === "number"
      ) {
        const targetInfo = resolvePathInfo(lhs.target);
        if (targetInfo) {
          const lv = lookupPathValue(targetInfo.path, currentInput, paramNames);
          const hasStringTransform = targetInfo.transforms.some((t) =>
            ["trim", "trimEnd", "trimStart", "toLowerCase", "toUpperCase"].includes(t),
          );
          if ((lv.found && typeof lv.value === "string") || hasStringTransform) {
            recognized++;
            const sd = getStringDomain(targetInfo.path);
            const hasTrim = targetInfo.transforms.some((t) => t.startsWith("trim"));
            if (op === ">" && rhs.value >= 0) {
              sd.addMinLen(rhs.value + 1);
              if (hasTrim) sd.addTrimmedNonEmpty();
            } else if (op === ">=" && rhs.value > 0) {
              sd.addMinLen(rhs.value);
              if (hasTrim) sd.addTrimmedNonEmpty();
            } else if (op === "===" || op === "==") {
              sd.addMinLen(rhs.value);
              sd.addMaxLen(rhs.value);
            } else if (op === "<") {
              sd.addMaxLen(Math.max(0, rhs.value - 1));
            } else if (op === "<=") {
              sd.addMaxLen(Math.max(0, rhs.value));
            }
            return;
          }
        }
      }

      // Pattern 5: Numeric / linear comparison (`x > 10`, `a + b === 100`, `idx < arr.length - 1`)
      const lForm = extractLinearForm(lhs, 1);
      const rForm = extractLinearForm(rhs, -1);
      if (lForm && rForm) {
        const combinedTerms = [...lForm.terms, ...rForm.terms];
        const combinedConst = lForm.constant + rForm.constant;
        if (combinedTerms.length > 0 && combinedTerms.length <= 2) {
          recognized++;
          // sum(terms) + combinedConst <op> 0  =>  sum(terms) <op> -combinedConst
          linear.addRelation(op, combinedTerms, -combinedConst);
          return;
        }
      }
      return;
    }

    // Bare truthy/falsy check on a variable or property (`if (enabled)`, `if (!trimmed)`, `if (patch)`)
    const info = resolvePathInfo(expr);
    if (info) {
      const lv = lookupPathValue(info.path, currentInput, paramNames);
      if (lv.found) {
        if (typeof lv.value === "boolean") {
          recognized++;
          addBoolConstraint(info.path, wantTrue);
        } else if (typeof lv.value === "string") {
          recognized++;
          const sd = getStringDomain(info.path);
          const hasTrim = info.transforms.some((t) => t.startsWith("trim"));
          if (wantTrue) {
            if (hasTrim) sd.addTrimmedNonEmpty();
            else sd.addNonEmpty();
          } else {
            sd.addEq("");
          }
        } else if (typeof lv.value === "number") {
          recognized++;
          if (wantTrue) linear.addBound(info.path, "!==", 0);
          else linear.addBound(info.path, "===", 0);
        }
      }
    }
  }

  for (const c of pathConstraints) {
    const meta = branchMeta.get(c.id);
    if (!meta?.expr) continue;
    applyConstraint(meta.expr, c.taken);
    if (unsat) {
      return { sat: false, unsat: true, recognized, changed: false, input: null };
    }
  }

  if (recognized === 0) {
    return { sat: true, unsat: false, recognized: 0, changed: false, input: currentInput };
  }

  // Solve numeric / linear system
  const preferredNums = new Map();
  for (const varPath of linear.domains.keys()) {
    const lv = lookupPathValue(varPath, currentInput, paramNames);
    if (lv.found && typeof lv.value === "number") {
      preferredNums.set(varPath, lv.value);
    }
  }
  const linearRes = linear.solve(preferredNums);
  if (!linearRes.sat) {
    return { sat: false, unsat: true, recognized, changed: false, input: null };
  }

  // Solve all string domains
  const solvedStrings = new Map();
  for (const [varPath, sd] of strings.entries()) {
    const lv = lookupPathValue(varPath, currentInput, paramNames);
    const baseVal = lv.found && typeof lv.value === "string" ? lv.value : null;
    const res = sd.solve(baseVal);
    if (!res.sat) {
      return { sat: false, unsat: true, recognized, changed: false, input: null };
    }
    solvedStrings.set(varPath, res.value);
  }

  // Apply all solved assignments onto a copy of currentInput
  let nextInput = currentInput;
  let changed = false;

  for (const [varPath, val] of booleans.entries()) {
    const prev = lookupPathValue(varPath, nextInput, paramNames);
    if (!prev.found || prev.value !== val) {
      const res = setPathValue(varPath, val, nextInput, paramNames);
      if (res.ok) {
        nextInput = res.input;
        changed = true;
      }
    }
  }

  // Apply `.length` assignments before numeric element/index assignments
  const linearEntries = [...linearRes.values.entries()].toSorted(([a], [b]) => {
    const la = a.endsWith(".length") ? 0 : 1;
    const lb = b.endsWith(".length") ? 0 : 1;
    return la - lb;
  });
  for (const [varPath, val] of linearEntries) {
    const prev = lookupPathValue(varPath, nextInput, paramNames);
    if (!prev.found || prev.value !== val) {
      const res = setPathValue(varPath, val, nextInput, paramNames);
      if (res.ok) {
        nextInput = res.input;
        changed = true;
      }
    }
  }

  for (const [varPath, val] of solvedStrings.entries()) {
    const prev = lookupPathValue(varPath, nextInput, paramNames);
    if (!prev.found || prev.value !== val) {
      const res = setPathValue(varPath, val, nextInput, paramNames);
      if (res.ok) {
        nextInput = res.input;
        changed = true;
      }
    }
  }

  return { sat: true, unsat: false, recognized, changed, input: nextInput };
}

// ============================================================================
// 6. Body Regex Coverage & Enrichment
// ============================================================================

/**
 * Count how many body regexes are matched by string fields/arguments in `input`.
 */
export function countBodyRegexMatches(input, bodyRegexes = []) {
  if (!bodyRegexes || bodyRegexes.length === 0) return 0;
  const strings = collectInputStrings(input);
  if (strings.length === 0) return 0;

  let hits = 0;
  for (const entry of bodyRegexes) {
    const { source, flags } = parseRegexLiteral(entry.regex);
    if (!source) continue;
    try {
      const re = new RegExp(source, flags.replace(/[gy]/g, ""));
      if (strings.some((s) => re.test(s))) hits++;
    } catch {
      // ignore
    }
  }
  return hits;
}

function collectInputStrings(val, out = [], depth = 0) {
  if (depth > 4 || val === null || val === undefined) return out;
  if (typeof val === "string") {
    out.push(val);
    return out;
  }
  if (isMultiArg(val)) {
    for (const a of val.args) collectInputStrings(a, out, depth + 1);
    return out;
  }
  if (Array.isArray(val)) {
    for (const item of val.slice(0, 4)) collectInputStrings(item, out, depth + 1);
    return out;
  }
  if (typeof val === "object" && !(val instanceof Map) && !(val instanceof Set)) {
    let keys;
    try {
      keys = Object.keys(val);
    } catch {
      return out;
    }
    for (const k of keys) {
      let v;
      try {
        v = val[k];
      } catch {
        continue;
      }
      collectInputStrings(v, out, depth + 1);
    }
  }
  return out;
}

/**
 * Enrich string inputs so they also exercise body-level regex operations
 * (e.g., `citation.replaceAll(/,\s*sources\/[^\s,)]+/g, '')`) without clobbering
 * already-discovered substrings.
 */
export function enrichInputWithBodyRegexes(input, bodyRegexes = [], schemaHint = {}) {
  if (!bodyRegexes || bodyRegexes.length === 0) return [];
  const paramNames = schemaHint?.paramNames ?? [];
  const candidates = [];

  function enrichString(str, regexList) {
    let cur = str;
    let addedAny = false;
    for (const entry of regexList) {
      const { source, flags } = parseRegexLiteral(entry.regex);
      if (!source) continue;
      let re;
      try {
        re = new RegExp(source, flags.replace(/[gy]/g, ""));
      } catch {
        continue;
      }
      if (!re.test(cur)) {
        const syn = synthesizeFromRegex(entry.regex);
        if (syn) {
          cur = cur ? `${cur} ${syn}` : syn;
          addedAny = true;
        }
      }
    }
    return addedAny ? cur : null;
  }

  if (typeof input === "string") {
    const enriched = enrichString(input, bodyRegexes);
    if (enriched) candidates.push(enriched);
    return candidates;
  }

  if (isMultiArg(input)) {
    for (let i = 0; i < input.args.length; i++) {
      if (typeof input.args[i] !== "string") continue;
      const pName = paramNames[i];
      const relevant = bodyRegexes.filter(
        (r) =>
          !r.targetPath || !pName || r.targetPath === pName || r.targetPath.startsWith(`${pName}.`),
      );
      const enriched = enrichString(input.args[i], relevant.length > 0 ? relevant : bodyRegexes);
      if (enriched) {
        const nextArgs = input.args.slice();
        nextArgs[i] = enriched;
        candidates.push(makeMultiArg(nextArgs));
      }
    }
    return candidates;
  }

  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const [key, val] of Object.entries(input)) {
      if (typeof val !== "string") continue;
      const relevant = bodyRegexes.filter(
        (r) => r.targetPath === key || r.targetPath?.endsWith(`.${key}`),
      );
      if (relevant.length === 0) continue;
      const enriched = enrichString(val, relevant);
      if (enriched) {
        candidates.push({ ...input, [key]: enriched });
      }
    }
  }

  return candidates;
}
