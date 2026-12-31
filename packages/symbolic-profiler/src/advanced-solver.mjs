import ts from "typescript";

// ============================================================================
// 1. Inter-Procedural Constraint Propagation (Blind Spot #13)
// ============================================================================

function getFnName(node) {
  if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
  if (ts.isMethodDeclaration(node) && node.name) return node.name.getText();
  if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
    if (node.name) return node.name.text;
    const p = node.parent;
    if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
    if (p && ts.isPropertyAssignment(p) && p.name) return p.name.getText();
  }
  return null;
}

function getParamNames(fnNode) {
  return fnNode.parameters.map((p) => {
    if (ts.isIdentifier(p.name)) return p.name.text;
    return p.name.getText();
  });
}

/**
 * Substitute parameter/local identifiers in an expression string using a mapping,
 * without touching property names after `.` or substrings of longer identifiers.
 */
function substituteIdentifiers(exprText, substMap) {
  if (!substMap || substMap.size === 0) return exprText;
  let out = "";
  let i = 0;
  const len = exprText.length;
  let inQuote = null;

  while (i < len) {
    const ch = exprText[i];
    if (inQuote) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += exprText[++i];
      } else if (ch === inQuote) {
        inQuote = null;
      }
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      inQuote = ch;
      out += ch;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < len && /[A-Za-z0-9_$]/.test(exprText[i])) i++;
      const ident = exprText.slice(start, i);
      // Check if preceded by `.` (property access)
      let prevIdx = start - 1;
      while (prevIdx >= 0 && /\s/.test(exprText[prevIdx])) prevIdx--;
      const isPropAccess = prevIdx >= 0 && exprText[prevIdx] === ".";
      if (!isPropAccess && substMap.has(ident)) {
        const replacement = substMap.get(ident);
        // Wrap complex binary expressions in parens if adjacent to operators
        const needsParens = /[+\-*/%&|^<>!?: ]/.test(replacement) && !/^\(.*\)$/.test(replacement);
        out += needsParens ? `(${replacement})` : replacement;
      } else {
        out += ident;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function findRootParam(exprText, entryParams) {
  const paramSet = new Set(entryParams);
  const tokens = exprText.match(/\b[A-Za-z_$][A-Za-z0-9_$]*\b/g) || [];
  for (const tok of tokens) {
    if (paramSet.has(tok)) return tok;
  }
  return null;
}

/**
 * Extract branch constraints from `entryFn` and propagate callee parameter branch
 * constraints back to `entryFn`'s input parameters across 1..`maxDepth` call hops.
 */
export function extractInterproceduralConstraints(sourceText, entryFn, maxDepth = 3) {
  const sf = ts.createSourceFile(
    "interproc.ts",
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const functions = new Map();

  function indexFunctions(node) {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const name = getFnName(node);
      if (name && node.body) {
        functions.set(name, {
          name,
          node,
          params: getParamNames(node),
          body: node.body,
        });
      }
    }
    ts.forEachChild(node, indexFunctions);
  }
  indexFunctions(sf);

  const entryInfo = functions.get(entryFn);
  if (!entryInfo) {
    return {
      entryFn,
      entryParams: [],
      maxDepth,
      constraints: [],
      callGraph: {},
    };
  }

  const callGraph = {};
  const constraints = [];
  const seenKeys = new Set();

  function analyzeFunction(fnName, argSubstMap, callChain, depth, activeStack) {
    const info = functions.get(fnName);
    if (!info) return;
    if (!callGraph[fnName]) callGraph[fnName] = [];

    // Collect local variable aliases inside this function (e.g. `const age = user.age;`)
    const localAliases = new Map(argSubstMap);

    function recordConstraint(rawExpr, negated = false) {
      const rewritten = substituteIdentifiers(rawExpr.trim(), localAliases);
      const key = `${callChain.join(">")}|${rewritten}|${negated}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      constraints.push({
        expr: rewritten,
        originalExpr: rawExpr.trim(),
        callee: fnName,
        callChain: [...callChain],
        depth,
        rootParam: findRootParam(rewritten, entryInfo.params),
        negated,
      });
    }

    function walkBody(node) {
      // Do not descend into nested named function declarations
      if (
        node !== info.body &&
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node))
      ) {
        return;
      }

      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const rhsText = node.initializer.getText(sf).trim();
        // Avoid aliasing call expressions as pure expressions, but still walk their arguments
        if (!ts.isCallExpression(node.initializer)) {
          localAliases.set(node.name.text, substituteIdentifiers(rhsText, localAliases));
        }
      }

      if (ts.isIfStatement(node)) {
        const condText = node.expression.getText(sf);
        recordConstraint(condText, false);
      } else if (ts.isConditionalExpression(node)) {
        recordConstraint(node.condition.getText(sf), false);
      } else if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
        recordConstraint(node.expression.getText(sf), false);
      } else if (ts.isSwitchStatement(node)) {
        const discText = node.expression.getText(sf);
        for (const clause of node.caseBlock.clauses) {
          if (ts.isCaseClause(clause)) {
            recordConstraint(`${discText} === ${clause.expression.getText(sf)}`, false);
          }
        }
      }

      if (ts.isCallExpression(node)) {
        let calleeName = null;
        if (ts.isIdentifier(node.expression)) {
          calleeName = node.expression.text;
        } else if (ts.isPropertyAccessExpression(node.expression)) {
          calleeName = node.expression.name.text;
        }

        if (calleeName && functions.has(calleeName)) {
          if (!callGraph[fnName].includes(calleeName)) {
            callGraph[fnName].push(calleeName);
          }
          if (depth < maxDepth && !activeStack.has(calleeName)) {
            const calleeInfo = functions.get(calleeName);
            const nextSubst = new Map();
            for (let idx = 0; idx < calleeInfo.params.length; idx++) {
              const pName = calleeInfo.params[idx];
              const argNode = node.arguments[idx];
              if (argNode) {
                const argText = substituteIdentifiers(argNode.getText(sf).trim(), localAliases);
                nextSubst.set(pName, argText);
              }
            }
            const nextStack = new Set(activeStack);
            nextStack.add(calleeName);
            analyzeFunction(
              calleeName,
              nextSubst,
              [...callChain, calleeName],
              depth + 1,
              nextStack,
            );
          }
        }
      }

      ts.forEachChild(node, walkBody);
    }

    walkBody(info.body);
  }

  analyzeFunction(entryFn, new Map(), [entryFn], 0, new Set([entryFn]));

  return {
    entryFn,
    entryParams: entryInfo.params,
    maxDepth,
    constraints,
    callGraph,
  };
}

// ============================================================================
// 2. Specialized Solvers: Bitwise, Date/Clock, & Float Convergence (Blind Spot #15)
// ============================================================================

function parseNumericToken(tok) {
  const s = String(tok).trim().replace(/_/g, "");
  if (/^0x[0-9a-f]+$/i.test(s)) return Number.parseInt(s, 16);
  if (/^0b[01]+$/i.test(s)) return Number.parseInt(s.slice(2), 2);
  if (/^0o[0-7]+$/i.test(s)) return Number.parseInt(s.slice(2), 8);
  const n = Number(s);
  return Number.isNaN(n) ? null : n;
}

/**
 * Solve bitwise constraints such as `(x & 0x04) !== 0`, `(x & 0x0f) === 0x05`,
 * `(x | 0x02) === 0x06`, `(x ^ 0xff) === 0x0f`, including `&&`-conjunctions.
 */
export function solveBitwiseConstraint(expr) {
  const raw = String(expr || "").trim();
  const clauses = raw.split(/\s*&&\s*/).filter(Boolean);

  let variable = null;
  let mustBeOne = 0;
  let mustBeZero = 0;
  const nonZeroMasks = [];
  const notEqualConstraints = [];
  const exactXorConstraints = [];

  const numPat = "(?:0x[0-9a-fA-F_]+|0b[01_]+|0o[0-7_]+|-?\\d+(?:_\\d+)*)";
  const identPat = "([A-Za-z_$][A-Za-z0-9_$.]*)";

  for (const clause of clauses) {
    const trimmed = clause.trim();

    // Pattern A: (x & mask) op val   or   (mask & x) op val
    let m =
      trimmed.match(
        new RegExp(
          `^\\(?\\s*${identPat}\\s*([&|^])\\s*(${numPat})\\s*\\)?\\s*(===|==|!==|!=)\\s*(${numPat})$`,
        ),
      ) ||
      trimmed.match(
        new RegExp(
          `^\\(?\\s*(${numPat})\\s*([&|^])\\s*${identPat}\\s*\\)?\\s*(===|==|!==|!=)\\s*(${numPat})$`,
        ),
      );

    let vName, op, mask, cmp, rhs;
    if (m) {
      if (parseNumericToken(m[1]) !== null && !/^[A-Za-z_$]/.test(m[1])) {
        mask = parseNumericToken(m[1]);
        op = m[2];
        vName = m[3];
        cmp = m[4];
        rhs = parseNumericToken(m[5]);
      } else {
        vName = m[1];
        op = m[2];
        mask = parseNumericToken(m[3]);
        cmp = m[4];
        rhs = parseNumericToken(m[5]);
      }
    } else {
      // Pattern B: bare truthy `(x & mask)` or `(x | mask)`
      const bare = trimmed.match(
        new RegExp(`^\\(?\\s*${identPat}\\s*([&|])\\s*(${numPat})\\s*\\)?$`),
      );
      if (!bare) {
        return { sat: false, variable, reason: `Unsupported bitwise expression: ${trimmed}` };
      }
      vName = bare[1];
      op = bare[2];
      mask = parseNumericToken(bare[3]);
      cmp = "!==";
      rhs = 0;
    }

    if (variable === null) variable = vName;
    const isEq = cmp === "===" || cmp === "==";

    if (op === "&") {
      if (isEq) {
        if ((rhs & ~mask) !== 0) {
          return {
            sat: false,
            variable,
            reason: `Impossible mask equality: (${vName} & ${mask}) === ${rhs}`,
          };
        }
        mustBeOne |= rhs;
        mustBeZero |= mask & ~rhs;
      } else {
        if (mask === 0 && rhs === 0) {
          return { sat: false, variable, reason: `(${vName} & 0) !== 0 is UNSAT` };
        }
        if (rhs === 0) {
          nonZeroMasks.push(mask);
        } else {
          notEqualConstraints.push({ op: "&", mask, rhs });
        }
      }
    } else if (op === "|") {
      if (isEq) {
        if ((mask & ~rhs) !== 0) {
          return {
            sat: false,
            variable,
            reason: `Impossible OR equality: (${vName} | ${mask}) === ${rhs}`,
          };
        }
        // Bits that are 1 in rhs and 0 in mask MUST be 1 in x
        mustBeOne |= rhs & ~mask;
        // Bits that are 0 in rhs MUST be 0 in x
        mustBeZero |= ~rhs;
      } else {
        if (rhs === 0) {
          if (mask === 0) nonZeroMasks.push(1);
          // else any x satisfies (x | mask) !== 0
        } else {
          notEqualConstraints.push({ op: "|", mask, rhs });
        }
      }
    } else if (op === "^") {
      if (isEq) {
        exactXorConstraints.push((rhs ^ mask) >>> 0);
      } else {
        notEqualConstraints.push({ op: "^", mask, rhs });
      }
    }
  }

  if ((mustBeOne & mustBeZero) !== 0) {
    return { sat: false, variable, reason: "Conflicting bitwise constraints on overlapping bits" };
  }

  let value = mustBeOne >>> 0;

  if (exactXorConstraints.length > 0) {
    const first = exactXorConstraints[0];
    if (exactXorConstraints.some((v) => v !== first)) {
      return { sat: false, variable, reason: "Conflicting XOR equalities" };
    }
    if ((first & mustBeOne) !== mustBeOne || (first & mustBeZero) !== 0) {
      return { sat: false, variable, reason: "XOR value conflicts with bitmask bounds" };
    }
    value = first;
  }

  for (const nzMask of nonZeroMasks) {
    const available = nzMask & ~mustBeZero;
    if (available === 0) {
      return { sat: false, variable, reason: `Cannot satisfy (${variable} & ${nzMask}) !== 0` };
    }
    if ((value & nzMask) === 0) {
      // Pick the lowest available bit in nzMask
      const lowestBit = available & -available;
      value = (value | lowestBit) >>> 0;
    }
  }

  for (const neq of notEqualConstraints) {
    const holds = (candidate) => {
      if (neq.op === "&") return (candidate & neq.mask) !== neq.rhs;
      if (neq.op === "|") return (candidate | neq.mask) !== neq.rhs;
      if (neq.op === "^") return (candidate ^ neq.mask) !== neq.rhs;
      return true;
    };
    if (!holds(value)) {
      // Try flipping one unconstrained bit in mask (or bit 0..30)
      let fixed = false;
      for (let bit = 0; bit < 31; bit++) {
        const b = 1 << bit;
        if (mustBeOne & b || mustBeZero & b) continue;
        const cand = (value ^ b) >>> 0;
        if (holds(cand) && nonZeroMasks.every((m) => (cand & m) !== 0)) {
          value = cand;
          fixed = true;
          break;
        }
      }
      if (!fixed) {
        return { sat: false, variable, reason: `Cannot satisfy inequality for ${variable}` };
      }
    }
  }

  return {
    sat: true,
    variable,
    value,
    values: variable ? { [variable]: value } : {},
  };
}

function evalTimeExpression(expr, frozenNowMs) {
  let s = String(expr).trim();
  s = s.replace(/Date\.now\s*\(\s*\)/g, String(frozenNowMs));
  s = s.replace(/new\s+Date\s*\(\s*\)\s*\.getTime\s*\(\s*\)/g, String(frozenNowMs));
  s = s.replace(/\+\s*new\s+Date\s*\(\s*\)/g, String(frozenNowMs));
  s = s.replace(/performance\.now\s*\(\s*\)/g, String(frozenNowMs));
  s = s.replace(/_/g, "");

  // Allow only numbers, whitespace, parentheses, and + - * /
  if (!/^[0-9eE.+\-*/()\s]+$/.test(s)) return null;
  try {
    const val = Function(`"use strict"; return (${s});`)();
    return typeof val === "number" && Number.isFinite(val) ? val : null;
  } catch {
    return null;
  }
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

/**
 * Solve Date/clock constraints relative to `frozenNowMs` (e.g. `expiresAt < Date.now()`,
 * `createdAt > Date.now() - 3600000`, `Date.now() - lastSeen > 5000`).
 */
export function solveDateConstraint(expr, frozenNowMs = Date.now()) {
  const raw = String(expr || "").trim();
  const clauses = raw.split(/\s*&&\s*/).filter(Boolean);

  let variable = null;
  let lo = -Infinity;
  let loInc = true;
  let hi = Infinity;
  let hiInc = true;
  const excluded = new Set();

  const DATE_OPS = ["<=", ">=", "===", "!==", "==", "!=", "<", ">"];
  for (const clause of clauses) {
    const trimmed = clause.trim();
    let op = null;
    let opIdx = -1;
    for (const candidate of DATE_OPS) {
      const idx = trimmed.indexOf(candidate);
      if (idx > 0 && idx + candidate.length < trimmed.length) {
        op = candidate;
        opIdx = idx;
        break;
      }
    }
    if (!op) {
      return {
        sat: false,
        variable,
        frozenNowMs,
        reason: `Unsupported date expression: ${clause}`,
      };
    }
    const lhs = trimmed.slice(0, opIdx).trim();
    const rhs = trimmed.slice(opIdx + op.length).trim();

    let vName = null;
    let effOp = op;
    let boundVal = null;

    // Case 1: `Date.now() - x <op> delta`  ==>  `x <flippedOp> Date.now() - delta`
    const diffMatch = lhs.match(
      /^(Date\.now\s*\(\s*\)|new\s+Date\s*\(\s*\)\.getTime\s*\(\s*\))\s*-\s*([A-Za-z_$][A-Za-z0-9_$.]*)$/,
    );
    if (diffMatch) {
      const delta = evalTimeExpression(rhs, frozenNowMs);
      if (delta === null) {
        return { sat: false, variable, frozenNowMs, reason: `Could not evaluate RHS: ${rhs}` };
      }
      vName = diffMatch[2];
      effOp = flipComparisonOp(op);
      boundVal = frozenNowMs - delta;
    } else {
      const lhsNum = evalTimeExpression(lhs, frozenNowMs);
      const rhsNum = evalTimeExpression(rhs, frozenNowMs);
      if (lhsNum === null && rhsNum !== null && /^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(lhs)) {
        vName = lhs;
        effOp = op;
        boundVal = rhsNum;
      } else if (rhsNum === null && lhsNum !== null && /^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(rhs)) {
        vName = rhs;
        effOp = flipComparisonOp(op);
        boundVal = lhsNum;
      } else {
        return {
          sat: false,
          variable,
          frozenNowMs,
          reason: `Could not isolate variable in: ${clause}`,
        };
      }
    }

    if (variable === null) variable = vName;

    switch (effOp) {
      case "<":
        if (boundVal < hi || (boundVal === hi && hiInc)) {
          hi = boundVal;
          hiInc = false;
        }
        break;
      case "<=":
        if (boundVal < hi) {
          hi = boundVal;
          hiInc = true;
        }
        break;
      case ">":
        if (boundVal > lo || (boundVal === lo && loInc)) {
          lo = boundVal;
          loInc = false;
        }
        break;
      case ">=":
        if (boundVal > lo) {
          lo = boundVal;
          loInc = true;
        }
        break;
      case "===":
      case "==":
        lo = Math.max(lo, boundVal);
        hi = Math.min(hi, boundVal);
        break;
      case "!==":
      case "!=":
        excluded.add(boundVal);
        break;
      default:
        break;
    }
  }

  // Check satisfiability (millisecond integer domain)
  const effLo = lo === -Infinity ? -Infinity : loInc ? Math.ceil(lo) : Math.floor(lo) + 1;
  const effHi = hi === Infinity ? Infinity : hiInc ? Math.floor(hi) : Math.ceil(hi) - 1;

  if (effLo > effHi) {
    return { sat: false, variable, frozenNowMs, reason: "Empty date interval" };
  }

  let value;
  const ONE_HOUR = 3_600_000;
  if (effLo > -Infinity && effHi < Infinity) {
    value = Math.trunc((effLo + effHi) / 2);
  } else if (effLo > -Infinity) {
    value = effLo + (loInc ? 0 : ONE_HOUR - 1);
  } else if (effHi < Infinity) {
    value = effHi - (hiInc ? 0 : ONE_HOUR - 1);
  } else {
    value = frozenNowMs;
  }

  if (excluded.has(value)) {
    if (value + 1 <= effHi && !excluded.has(value + 1)) value += 1;
    else if (value - 1 >= effLo && !excluded.has(value - 1)) value -= 1;
    else return { sat: false, variable, frozenNowMs, reason: "All candidate timestamps excluded" };
  }

  return {
    sat: true,
    variable,
    value,
    isoString: new Date(value).toISOString(),
    frozenNowMs,
    values: variable ? { [variable]: value } : {},
  };
}

/**
 * Solve floating-point convergence / tolerance constraints such as
 * `Math.abs(a - b) < 1e-6`, `Math.abs(x - 3.14) <= 0.001`, or `Math.abs(a - b) > 1e-4`.
 */
export function solveFloatConvergence(expr, options = {}) {
  const raw = String(expr || "").trim();
  const baseValue = options.baseValue ?? 1.0;

  // Match either `Math.abs(inner) <op> eps` or `eps <op> Math.abs(inner)`
  let inner = null;
  let op = null;
  let epsRaw = null;

  let m = raw.match(/^Math\.abs\s*\((.+)\)\s*(<=|>=|<|>|===|==)\s*([0-9eE.+-]+)$/);
  if (m) {
    inner = m[1].trim();
    op = m[2];
    epsRaw = Number(m[3]);
  } else {
    m = raw.match(/^([0-9eE.+-]+)\s*(<=|>=|<|>|===|==)\s*Math\.abs\s*\((.+)\)$/);
    if (m) {
      epsRaw = Number(m[1]);
      op = flipComparisonOp(m[2]);
      inner = m[3].trim();
    }
  }

  if (!inner || !Number.isFinite(epsRaw)) {
    return { sat: false, reason: `Unsupported float convergence expression: ${raw}` };
  }

  // UNSAT checks for Math.abs(...)
  if (
    (op === "<" && epsRaw <= 0) ||
    (op === "<=" && epsRaw < 0) ||
    ((op === "===" || op === "==") && epsRaw < 0)
  ) {
    return { sat: false, epsilon: epsRaw, reason: `Math.abs(...) ${op} ${epsRaw} is UNSAT` };
  }

  const diffTarget =
    op === "<"
      ? epsRaw * 0.5
      : op === "<="
        ? epsRaw * 0.5
        : op === "===" || op === "=="
          ? epsRaw
          : op === ">"
            ? epsRaw <= 0
              ? 1.0
              : epsRaw * 2
            : /* >= */ epsRaw <= 0
              ? 0.0
              : epsRaw * 2;

  // Parse `a - b` or single variable `x`
  const subMatch = inner.match(/^([A-Za-z0-9_$.+-]+)\s*-\s*([A-Za-z0-9_$.+-]+)$/);
  const values = {};

  if (subMatch) {
    const left = subMatch[1].trim();
    const right = subMatch[2].trim();
    const leftNum = Number(left);
    const rightNum = Number(right);
    const leftIsNum = !Number.isNaN(leftNum) && !/^[A-Za-z_$]/.test(left);
    const rightIsNum = !Number.isNaN(rightNum) && !/^[A-Za-z_$]/.test(right);

    if (!leftIsNum && !rightIsNum) {
      values[left] = baseValue;
      values[right] = baseValue + diffTarget;
    } else if (!leftIsNum && rightIsNum) {
      values[left] = rightNum + diffTarget;
    } else if (leftIsNum && !rightIsNum) {
      values[right] = leftNum + diffTarget;
    } else {
      const actual = Math.abs(leftNum - rightNum);
      const ok =
        op === "<"
          ? actual < epsRaw
          : op === "<="
            ? actual <= epsRaw
            : op === ">"
              ? actual > epsRaw
              : op === ">="
                ? actual >= epsRaw
                : actual === epsRaw;
      return { sat: ok, values: {}, epsilon: epsRaw, satisfied: ok };
    }
  } else if (/^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(inner)) {
    values[inner] = diffTarget;
  } else {
    return { sat: false, reason: `Could not parse Math.abs argument: ${inner}` };
  }

  return {
    sat: true,
    values,
    epsilon: epsRaw,
    satisfied: true,
  };
}

// ============================================================================
// 3. Deterministic PRNG & Sandbox Harness (Blind Spot #17)
// ============================================================================

/**
 * Create a deterministic Mulberry32 PRNG returning floats in [0, 1).
 */
export function createMulberry32(seed = 42) {
  let state = seed >>> 0;
  return function mulberry32() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Create a deterministic execution sandbox that:
 * - seeds `Math.random()` with Mulberry32
 * - freezes `Date.now()` and `performance.now()`
 * - snapshots `process.env` and applies deterministic `env` overrides
 * - provides `reset()` between calibration runs and `restore()` for cleanup.
 */
export function createDeterministicSandbox({ seed = 42, nowMs = 1700000000000, env = {} } = {}) {
  const origRandom = Math.random;
  const origDateNow = Date.now;
  const origPerfNow = performance.now.bind(performance);
  const origEnvSnapshot = { ...process.env };

  let currentSeed = seed;
  let baseNowMs = nowMs;
  let currentNowMs = nowMs;
  let prng = createMulberry32(currentSeed);
  let installed = false;

  function applyEnv(baseSnapshot, overrides) {
    for (const key of Object.keys(process.env)) {
      if (!(key in baseSnapshot)) {
        delete process.env[key];
      }
    }
    for (const [k, v] of Object.entries(baseSnapshot)) {
      process.env[k] = v;
    }
    for (const [k, v] of Object.entries(overrides || {})) {
      if (v === undefined || v === null) {
        delete process.env[k];
      } else {
        process.env[k] = String(v);
      }
    }
  }

  function install() {
    prng = createMulberry32(currentSeed);
    currentNowMs = baseNowMs;
    Math.random = () => prng();
    Date.now = () => currentNowMs;
    performance.now = () => currentNowMs - baseNowMs;
    applyEnv(origEnvSnapshot, env);
    installed = true;
    return sandbox;
  }

  function reset(nextOpts = {}) {
    if (nextOpts.seed !== undefined) currentSeed = nextOpts.seed;
    if (nextOpts.nowMs !== undefined) baseNowMs = nextOpts.nowMs;
    const nextEnv = nextOpts.env !== undefined ? nextOpts.env : env;
    prng = createMulberry32(currentSeed);
    currentNowMs = baseNowMs;
    applyEnv(origEnvSnapshot, nextEnv);
    if (!installed) {
      Math.random = () => prng();
      Date.now = () => currentNowMs;
      performance.now = () => currentNowMs - baseNowMs;
      installed = true;
    }
    return sandbox;
  }

  function advanceTime(deltaMs) {
    currentNowMs += Number(deltaMs) || 0;
    return currentNowMs;
  }

  function restore() {
    Math.random = origRandom;
    Date.now = origDateNow;
    performance.now = origPerfNow;
    applyEnv(origEnvSnapshot, {});
    installed = false;
  }

  function run(fn) {
    reset();
    return fn();
  }

  const sandbox = {
    install,
    reset,
    restore,
    advanceTime,
    run,
    get nowMs() {
      return currentNowMs;
    },
    get seed() {
      return currentSeed;
    },
    get isInstalled() {
      return installed;
    },
  };

  install();
  return sandbox;
}

// ============================================================================
// 4. Relational Multi-Collection Graph Synthesis & Budget Prioritization (#16)
// ============================================================================

/**
 * Synthesize coupled multi-collection graphs (`nodes`, `edges`, `parentById`,
 * `childrenByParent`, `nodeById`) with guaranteed foreign-key and tree invariants.
 */
export function synthesizeRelationalGraph({
  nodeCount = 10,
  edgeRatio = 1.5,
  fanout = 3,
  seed = 42,
} = {}) {
  const n = Math.max(0, Math.trunc(nodeCount));
  const maxFanout = Math.max(1, Math.trunc(fanout));
  const rand = createMulberry32(seed);

  const nodes = [];
  const nodeById = {};
  const parentById = {};
  const childrenByParent = {};
  const edges = [];
  const edgeKeys = new Set();

  if (n === 0) {
    return {
      nodes,
      edges,
      parentById,
      childrenByParent,
      nodeById,
      invariants: {
        nodeCount: 0,
        edgeCount: 0,
        validForeignKeys: true,
        treeConsistent: true,
        maxObservedFanout: 0,
      },
    };
  }

  // Create root + tree nodes respecting fanout
  const depthById = {};
  const availableParents = [];

  for (let i = 0; i < n; i++) {
    const id = `node-${i}`;
    let parentId = null;
    let depth = 0;

    if (i > 0) {
      // Pick first parent in BFS order with fewer than `maxFanout` children
      while (
        availableParents.length > 0 &&
        childrenByParent[availableParents[0]].length >= maxFanout
      ) {
        availableParents.shift();
      }
      parentId = availableParents[0] ?? "node-0";
      depth = depthById[parentId] + 1;
      childrenByParent[parentId].push(id);
    }

    const node = {
      id,
      parentId,
      depth,
      weight: Math.round((1 + rand() * 99) * 100) / 100,
      label: `Node ${i}`,
    };

    nodes.push(node);
    nodeById[id] = node;
    parentById[id] = parentId;
    childrenByParent[id] = [];
    depthById[id] = depth;
    availableParents.push(id);

    if (parentId !== null) {
      const ek = `${parentId}->${id}`;
      edgeKeys.add(ek);
      edges.push({
        id: `edge-${edges.length}`,
        from: parentId,
        to: id,
        weight: Math.round((1 + rand() * 9) * 100) / 100,
        kind: "parent-child",
      });
    }
  }

  // Add cross-edges up to target edge count (bounded by n*(n-1))
  const maxPossibleEdges = n > 1 ? n * (n - 1) : 0;
  const targetEdgeCount = Math.min(
    maxPossibleEdges,
    Math.max(edges.length, Math.round(n * edgeRatio)),
  );
  let attempts = 0;
  const maxAttempts = targetEdgeCount * 10 + 20;

  while (edges.length < targetEdgeCount && attempts < maxAttempts) {
    attempts++;
    const fromIdx = Math.floor(rand() * n);
    let toIdx = Math.floor(rand() * n);
    if (toIdx === fromIdx) toIdx = (toIdx + 1) % n;
    const from = nodes[fromIdx].id;
    const to = nodes[toIdx].id;
    const ek = `${from}->${to}`;
    if (edgeKeys.has(ek)) continue;
    edgeKeys.add(ek);
    edges.push({
      id: `edge-${edges.length}`,
      from,
      to,
      weight: Math.round((1 + rand() * 9) * 100) / 100,
      kind: "cross",
    });
  }

  const maxObservedFanout = Object.values(childrenByParent).reduce(
    (acc, list) => Math.max(acc, list.length),
    0,
  );

  return {
    nodes,
    edges,
    parentById,
    childrenByParent,
    nodeById,
    invariants: {
      nodeCount: nodes.length,
      edgeCount: edges.length,
      validForeignKeys: true,
      treeConsistent: true,
      maxObservedFanout,
    },
  };
}

/**
 * Prioritize candidate branches by combining branch novelty (unvisited / rarely visited)
 * and cost gradient (CPU/work delta), optionally selecting within a budget.
 */
export function prioritizeBranches(candidates, options = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const noveltyWeight = options.noveltyWeight ?? 0.5;
  const costWeight = options.costWeight ?? 0.5;
  const budget = options.budget ?? Infinity;

  const rawCosts = candidates.map((c) => {
    const raw = c.costGradient ?? c.costDelta ?? c.estimatedCost ?? 0;
    return Math.log1p(Math.max(0, Number(raw) || 0));
  });
  const maxLogCost = Math.max(...rawCosts, 0);

  const scored = candidates.map((candidate, idx) => {
    const noveltyScore =
      typeof candidate.novelty === "number"
        ? Math.max(0, Math.min(1, candidate.novelty))
        : 1 / (1 + Math.max(0, Number(candidate.visitCount) || 0));
    const costScore = maxLogCost > 0 ? rawCosts[idx] / maxLogCost : 0;
    const score = noveltyWeight * noveltyScore + costWeight * costScore;

    return {
      ...candidate,
      noveltyScore,
      costScore,
      score,
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(a.id ?? "").localeCompare(String(b.id ?? ""));
  });

  if (!Number.isFinite(budget)) return scored;

  const selected = [];
  let spent = 0;
  for (const item of scored) {
    const itemCost = Math.max(0, Number(item.budgetCost ?? 1));
    if (spent + itemCost <= budget) {
      selected.push(item);
      spent += itemCost;
    }
  }
  return selected;
}
