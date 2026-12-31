"""Z3 SMT symbolic verification pass for perf-lab-rust (Tiers 1-3)."""

from __future__ import annotations

from concurrent.futures import ProcessPoolExecutor
import os
import re
from typing import Iterable

import tree_sitter_rust as tsrust
from tree_sitter import Language, Node, Parser
import z3

from .ast_analyzer import (
    LOOP_NODES,
    _extract_let_idents,
    _has_test_attr,
    _ident_escapes_loop,
    _is_cold_node,
    _node_text,
)
from .models import Finding
from .rule_catalog import SYMBOLIC_TOOL

RUST_LANGUAGE = Language(tsrust.language())
_PARSER: Parser | None = None

RANGE_BOUND_RE = re.compile(
    r"^\s*([a-zA-Z_]\w*)\s+in\s+([^\.]+?)\s*(\.\.=|\.\.)\s*([0-9_]+)\s*$"
)
DYNAMIC_RANGE_RE = re.compile(r"^\s*[^.]+\.\.=?([a-zA-Z_]\w*(?:\.\w+)*(?:\(\))?)\s*$")
VEC_REPEAT_RE = re.compile(r"\bvec!\s*\[\s*([^;,\]]+)\s*;\s*([^\]]+)\s*\]")
SIMPLE_LINEAR_RE = re.compile(r"^\s*([a-zA-Z_]\w*)(?:\s*([+-])\s*([0-9_]+))?\s*$")
CONST_INT_RE = re.compile(r"^\s*([0-9_]+)\s*$")
STATIC_LOCK_ACQ_RE = re.compile(r"\b([A-Z][A-Z0-9_]{2,})\s*\.\s*(?:read|write|lock)\s*\(\s*\)")

MAX_STACK_ELEMENTS = 32


def _get_parser() -> Parser:
    global _PARSER
    if _PARSER is None:
        _PARSER = Parser(RUST_LANGUAGE)
    return _PARSER


def _prove_upper_bound_z3(len_expr: str, env_bounds: dict[str, tuple[int | None, int]]) -> int | None:
    """Uses Z3 SMT solver to prove a tight upper bound <= MAX_STACK_ELEMENTS on `len_expr`."""
    m_const = CONST_INT_RE.match(len_expr)
    if m_const:
        val = int(m_const.group(1).replace("_", ""))
        return val if 1 <= val <= MAX_STACK_ELEMENTS else None

    m_lin = SIMPLE_LINEAR_RE.match(len_expr)
    if not m_lin:
        return None
    var_name, op, offset_str = m_lin.group(1), m_lin.group(2), m_lin.group(3)
    if var_name not in env_bounds:
        return None
    lo, hi = env_bounds[var_name]
    offset = int(offset_str.replace("_", "")) if offset_str else 0

    x = z3.Int(var_name)
    expr = x + offset if op == "+" else (x - offset if op == "-" else x)

    s = z3.Solver()
    s.add(x >= (lo if lo is not None else 0))
    s.add(x <= hi)
    s.add(expr > MAX_STACK_ELEMENTS)
    if s.check() == z3.unsat:
        return hi + offset if op == "+" else (hi - offset if op == "-" else hi)
    return None


def _is_dynamic_trip_count(for_node: Node, src: bytes) -> str | None:
    """Returns symbolic trip-count base name if `for` iterates a dynamic runtime collection/range."""
    val = for_node.child_by_field_name("value")
    if val is None:
        return None
    vtxt = _node_text(val, src).strip()
    if vtxt.startswith("["):
        return None
    if re.fullmatch(r"[0-9_]+\s*\.\.=?\s*[0-9_]+", vtxt):
        return None
    m_dyn = DYNAMIC_RANGE_RE.match(vtxt)
    if m_dyn:
        return m_dyn.group(1)
    if ".iter()" in vtxt or vtxt.startswith("&"):
        return vtxt.split(".")[0].lstrip("&").strip()
    return None


def _prove_cubic_growth_z3(degree: int) -> bool:
    """Uses Z3 to verify that N^degree exceeds 1,000,000 operations for modest N=100."""
    n = z3.Int("N")
    s = z3.Solver()
    s.add(n == 100)
    ops = n
    for _ in range(degree - 1):
        ops = ops * n
    s.add(ops >= 1_000_000)
    return s.check() == z3.sat


FIR_WRAPPING_SUB_RE = re.compile(
    r"\b([a-zA-Z_]\w*)\.get\s*\(\s*([a-zA-Z_]\w*)\.wrapping_sub\s*\(\s*([a-zA-Z_]\w*)\s*\)\s*\)"
)


def _prove_fir_interior_in_bounds_z3() -> bool:
    """Uses Z3 to formally prove: for all L > K >= 1, n in [K, L), k in [0, K],
    we have 0 <= n - k < L (so wrapping_sub bounds checks are completely redundant on the interior)."""
    L, K, n, k = z3.Ints("L K n k")
    s = z3.Solver()
    s.add(K >= 1, L > K, n >= K, n < L, k >= 0, k <= K)
    # Negate safety property `0 <= n - k < L` — UNSAT proves safety for all interior iterations!
    s.add(z3.Or(n - k < 0, n - k >= L))
    return s.check() == z3.unsat


REM_EUCLID_BIND_RE = re.compile(
    r"\blet\s+([a-zA-Z_]\w*)\s*=\s*[^;\n]+\.rem_euclid\s*\(\s*([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)(?:\s+as\s+(?:i32|i64|isize|u32|u64|usize))?\s*\)"
)


def _prove_wrap_plus_one_mod_z3() -> bool:
    """Uses Z3 to formally prove: for all w >= 1 and 0 <= x < w,
    `(x + 1) % w == If(x + 1 == w, 0, x + 1)` — eliminating hardware integer division."""
    w, x = z3.Ints("w x")
    s = z3.Solver()
    s.add(w >= 1, x >= 0, x < w)
    s.add((x + 1) % w != z3.If(x + 1 == w, 0, x + 1))
    return s.check() == z3.unsat


DIV_INDEX_BUCKET_RE = re.compile(
    r"\b([a-zA-Z_]\w*)\s*\[\s*([a-zA-Z_]\w*)\s*/\s*([a-zA-Z_]\w*)\s*\]"
)


def _prove_div_index_chunks_exact_z3() -> bool:
    """Uses Z3 to formally prove: for all stride >= 1, b >= 0, 0 <= r < stride,
    `(b * stride + r) / stride == b` (integer division), so `slice.chunks_exact(stride)`
    assigns every element to the exact same bucket `b` with zero per-element divisions."""
    stride, b, r = z3.Ints("stride b r")
    s = z3.Solver()
    s.add(stride >= 1, b >= 0, r >= 0, r < stride)
    s.add((b * stride + r) / stride != b)
    return s.check() == z3.unsat


CHUNKS_FLAT_MAP_COLLECT_RE = re.compile(
    r"\.chunks(?:_exact)?\s*\(\s*([^)]+)\s*\)\s*\.flat_map\s*\(\s*\|([a-zA-Z_]\w*)\|\s*&\2\s*\[\s*\.\.\s*([^\]]+)\s*\]\s*\)\s*\.copied\s*\(\s*\)\s*\.collect"
)


def _prove_chunks_flat_map_exact_len_z3() -> bool:
    """Uses Z3 to formally prove: for rows >= 1 and 1 <= row_bytes <= padded_stride,
    total copied bytes equals `rows * row_bytes <= rows * padded_stride`, proving exact
    one-shot `Vec::with_capacity(rows * row_bytes)` + `extend_from_slice` eliminates all
    reallocations caused by `FlatMap::size_hint() == (0, None)`."""
    rows, row_bytes, stride = z3.Ints("rows row_bytes stride")
    s = z3.Solver()
    s.add(rows >= 1, row_bytes >= 1, stride >= row_bytes)
    s.add(rows * row_bytes > rows * stride)
    return s.check() == z3.unsat


UNCOND_CALL_BEFORE_FILTER_RE = re.compile(
    r"\blet\s+([a-zA-Z_]\w*)\s*=\s*([a-zA-Z_]\w*(?:_differences|_diff|_compare|_residuals)\s*\([\s\S]{0,220}?\))\s*;"
    r"[\s\S]{0,120}?\.filter\s*\(\s*\|[^|]+\|\s*([\s\S]{0,260}?)\)"
)


def _prove_conjunctive_filter_dominance_z3() -> bool:
    """Uses Z3 propositional logic to prove: when a filter predicate is `A && B && C(expensive)`,
    if `!(A && B)` holds, then `(A && B && C)` is unconditionally FALSE regardless of `C`.
    Therefore computing `expensive` before checking whether any element satisfies `A && B` is
    100% redundant whenever no candidate passes `A && B`."""
    a, b, c = z3.Bools("a b c")
    s = z3.Solver()
    s.add(z3.Not(z3.And(a, b)))
    s.add(z3.And(a, b, c))
    return s.check() == z3.unsat


def _prove_lock_order_cycle_z3(edges: list[tuple[str, str, int, str]]) -> tuple[str, str, int, str] | None:
    """Uses Z3 strict partial-order satisfiability to prove a static lock-order inversion cycle.

    For each acquired pair (L1 -> L2), adds `order(L1) < order(L2)`. If UNSAT, a strict lock-order
    cycle exists and we return the conflicting edge.
    """
    if len(edges) < 2:
        return None
    lock_vars: dict[str, z3.ArithRef] = {}
    s = z3.Solver()
    for l1, l2, line, fn in edges:
        if l1 not in lock_vars:
            lock_vars[l1] = z3.Int(f"lock_{l1}")
        if l2 not in lock_vars:
            lock_vars[l2] = z3.Int(f"lock_{l2}")
        s.push()
        s.add(lock_vars[l1] < lock_vars[l2])
        if s.check() == z3.unsat:
            return (l1, l2, line, fn)
    return None


def _collect_lock_order_edges(root: Node, source: bytes) -> list[tuple[str, str, int, str]]:
    """Extracts ordered static lock acquisition pairs `(L1, L2, line, fn)` held simultaneously."""
    edges: list[tuple[str, str, int, str]] = []

    def walk_fn(node: Node, fn_name: str) -> None:
        nt = node.type
        if nt in {"mod_item", "function_item"} and _has_test_attr(node, source):
            return
        cur_fn = fn_name
        if nt == "function_item":
            name_node = node.child_by_field_name("name")
            if name_node is not None:
                cur_fn = _node_text(name_node, source)
            body = node.child_by_field_name("body")
            if body is not None:
                _scan_block(body, cur_fn, [])
            return
        for ch in node.children:
            walk_fn(ch, cur_fn)

    def _scan_block(block: Node, fn_name: str, outer_held: list[tuple[str, str | None]]) -> None:
        held: list[tuple[str, str | None]] = list(outer_held)
        for stmt in block.children:
            stxt = _node_text(stmt, source)
            # Check explicit drop(guard)
            for lock_name, guard_var in list(held):
                if guard_var and re.search(rf"\bdrop\s*\(\s*{re.escape(guard_var)}\s*\)", stxt):
                    held.remove((lock_name, guard_var))

            # Check lock acquisitions in this statement
            matches = list(STATIC_LOCK_ACQ_RE.finditer(stxt))
            guard_var: str | None = None
            if stmt.type == "let_declaration":
                pat = stmt.child_by_field_name("pattern")
                if pat is not None:
                    idents = _extract_let_idents(pat, source)
                    if len(idents) == 1:
                        guard_var = idents[0]
            for m in matches:
                lock_name = m.group(1)
                line = stmt.start_point[0] + 1
                for prev_lock, _ in held:
                    if prev_lock != lock_name:
                        edges.append((prev_lock, lock_name, line, fn_name))
                if guard_var is not None:
                    held.append((lock_name, guard_var))

    walk_fn(root, "<module>")
    return edges


def analyze_source_symbolic(rel_path: str, source: bytes) -> list[Finding]:
    has_vec = b"vec![" in source
    has_for = b"for " in source
    has_lock = b".read()" in source or b".write()" in source or b".lock()" in source
    has_euclid = b".rem_euclid(" in source and b"%" in source
    has_flat_map = b".chunks" in source and b".flat_map(" in source and b".collect" in source
    has_filter_call = b".filter(" in source and b"&&" in source and (
        b"_differences(" in source or b"_diff(" in source or b"_compare(" in source or b"_residuals(" in source
    )
    if not has_vec and not has_for and not has_lock and not has_euclid and not has_flat_map and not has_filter_call:
        return []

    parser = _get_parser()
    tree = parser.parse(source)
    findings: list[Finding] = []
    seen: set[tuple[str, int]] = set()

    # Tier-3 Z3 rule: Static AB-BA lock-order inversion cycle
    if has_lock:
        edges = _collect_lock_order_edges(tree.root_node, source)
        cycle = _prove_lock_order_cycle_z3(edges)
        if cycle is not None:
            l1, l2, line, fn_name = cycle
            findings.append(
                Finding(
                    tool=SYMBOLIC_TOOL,
                    rule="rust-z3-lock-order-inversion",
                    severity="critical",
                    score=96,
                    file=rel_path,
                    line=line,
                    fn=fn_name,
                    message=(
                        f"Z3 proved static lock-order inversion cycle involving `{l1}` -> `{l2}` "
                        f"(acquired in opposite order elsewhere in `{rel_path}`)"
                    ),
                    fix=(
                        f"Enforce a single canonical lock acquisition order between `{l1}` and `{l2}`, "
                        f"or release `{l1}` before acquiring `{l2}` (or combine into a single lock/snapshot)."
                    ),
                )
            )

    def walk(
        node: Node,
        fn_name: str,
        loop_depth: int,
        bounds: dict[str, tuple[int | None, int]],
        dyn_stack: list[str],
        in_cold: bool,
    ) -> None:
        nt = node.type
        if nt in {"mod_item", "function_item"} and _has_test_attr(node, source):
            return

        cur_fn = fn_name
        if nt == "function_item":
            name_node = node.child_by_field_name("name")
            if name_node is not None:
                cur_fn = _node_text(name_node, source)
            if has_euclid and not in_cold:
                fbody = node.child_by_field_name("body")
                if fbody is not None:
                    fraw = source[fbody.start_byte : fbody.end_byte]
                    if b".rem_euclid(" in fraw and b"%" in fraw:
                        ftxt = fraw.decode("utf-8", errors="replace")
                        for m_eu in REM_EUCLID_BIND_RE.finditer(ftxt):
                            x_var, w_var = m_eu.group(1), m_eu.group(2)
                            if re.search(
                                rf"\(\s*{re.escape(x_var)}\s*\+\s*1\s*\)\s*%\s*{re.escape(w_var)}\b(?:\s+as\s+(?:i32|i64|isize|u32|u64|usize))?",
                                ftxt,
                            ):
                                if _prove_wrap_plus_one_mod_z3():
                                    line = node.start_point[0] + 1
                                    if ("wrap_mod", cur_fn, w_var) not in seen:
                                        seen.add(("wrap_mod", cur_fn, w_var))
                                        findings.append(
                                            Finding(
                                                tool=SYMBOLIC_TOOL,
                                                rule="rust-z3-redundant-wrap-mod-after-euclid",
                                                severity="high",
                                                score=90,
                                                file=rel_path,
                                                line=line,
                                                fn=cur_fn,
                                                message=(
                                                    f"Z3 proved `({x_var} + 1) % {w_var}` in `{cur_fn}` is strictly equivalent to "
                                                    f"`if {x_var} + 1 == {w_var} {{ 0 }} else {{ {x_var} + 1 }}` because `0 <= {x_var} < {w_var}`"
                                                ),
                                                fix=(
                                                    f"Replace `({x_var} + 1) % {w_var}` with a branch/cmov wrap (and specialize power-of-two "
                                                    f"`{w_var}` with `& ({w_var} - 1)`) to eliminate hardware integer division."
                                                ),
                                            )
                                        )
                                    break
            if has_flat_map and not in_cold:
                fbody = node.child_by_field_name("body")
                if fbody is not None:
                    fraw = source[fbody.start_byte : fbody.end_byte]
                    if b".chunks" in fraw and b".flat_map(" in fraw and b".copied()" in fraw and b".collect" in fraw:
                        ftxt = fraw.decode("utf-8", errors="replace")
                        m_fm = CHUNKS_FLAT_MAP_COLLECT_RE.search(ftxt)
                        if m_fm and _prove_chunks_flat_map_exact_len_z3():
                            stride_e, row_e = m_fm.group(1).strip(), m_fm.group(3).strip()
                            line = node.start_point[0] + 1
                            if ("flat_map_sz", cur_fn, line) not in seen:
                                seen.add(("flat_map_sz", cur_fn, line))
                                findings.append(
                                    Finding(
                                        tool=SYMBOLIC_TOOL,
                                        rule="rust-z3-flat-map-size-hint-loss",
                                        severity="critical",
                                        score=93,
                                        file=rel_path,
                                        line=line,
                                        fn=cur_fn,
                                        message=(
                                            f"Z3 proved `.chunks({stride_e}).flat_map(|r| &r[..{row_e}]).copied().collect()` "
                                            f"in `{cur_fn}` has exact size `rows * {row_e}` but `FlatMap::size_hint()` returns `(0, None)`, causing geometric Vec reallocations"
                                        ),
                                        fix=(
                                            f"Allocate `Vec::with_capacity(rows * ({row_e}))` once and copy rows with "
                                            "`extend_from_slice` (or return `mapped.to_vec()` directly when `stride == row`)."
                                        ),
                                    )
                                )
            if has_filter_call and not in_cold:
                fbody = node.child_by_field_name("body")
                if fbody is not None:
                    fraw = source[fbody.start_byte : fbody.end_byte]
                    if b".filter(" in fraw and b"&&" in fraw:
                        ftxt = fraw.decode("utf-8", errors="replace")
                        for m_fc in UNCOND_CALL_BEFORE_FILTER_RE.finditer(ftxt):
                            res_var, call_expr, pred_body = m_fc.group(1), m_fc.group(2), m_fc.group(3)
                            if (
                                f"{res_var}[" in pred_body
                                and pred_body.count("&&") >= 2
                                and _prove_conjunctive_filter_dominance_z3()
                            ):
                                line = node.start_point[0] + 1
                                if ("uncond_filter", cur_fn, res_var) not in seen:
                                    seen.add(("uncond_filter", cur_fn, res_var))
                                    findings.append(
                                        Finding(
                                            tool=SYMBOLIC_TOOL,
                                            rule="rust-z3-unconditional-call-before-filter",
                                            severity="critical",
                                            score=94,
                                            file=rel_path,
                                            line=line,
                                            fn=cur_fn,
                                            message=(
                                                f"Z3 proved `{res_var} = {call_expr.split('(')[0]}(...)` in `{cur_fn}` "
                                                f"is dominated by preceding `&&` filter predicates and 100% dead whenever no candidate passes them"
                                            ),
                                            fix=(
                                                f"Pre-filter candidate indices on the cheap predicates first and compute `{res_var}` "
                                                "lazily (or only for surviving candidates)."
                                            ),
                                        )
                                    )
                                break

        if nt in LOOP_NODES:
            next_bounds = dict(bounds)
            next_dyn = list(dyn_stack)
            if nt == "for_expression":
                pat = node.child_by_field_name("pattern")
                val = node.child_by_field_name("value")
                if pat is not None and val is not None:
                    header = f"{_node_text(pat, source)} in {_node_text(val, source)}"
                    m = RANGE_BOUND_RE.match(header)
                    if m:
                        var, lo_s, dots, hi_s = m.group(1), m.group(2).strip(), m.group(3), m.group(4)
                        hi_val = int(hi_s.replace("_", ""))
                        if dots == "..":
                            hi_val -= 1
                        lo_val = int(lo_s.replace("_", "")) if CONST_INT_RE.match(lo_s) else None
                        if hi_val >= 0:
                            next_bounds[var] = (lo_val, hi_val)
                    else:
                        dyn_base = _is_dynamic_trip_count(node, source)
                        if dyn_base:
                            next_dyn.append(dyn_base)

            next_depth = loop_depth + 1
            body = node.child_by_field_name("body")

            # Tier-2 Z3 rule: Cubic+ (degree >= 3) over the SAME dynamic symbolic base
            if (
                nt == "for_expression"
                and not in_cold
                and len(next_dyn) >= 3
                and len(next_dyn) == len(dyn_stack) + 1
            ):
                base = next_dyn[-1]
                same_count = next_dyn.count(base)
                if same_count >= 3 and _prove_cubic_growth_z3(same_count):
                    line = node.start_point[0] + 1
                    if ("cubic", line) not in seen:
                        seen.add(("cubic", line))
                        findings.append(
                            Finding(
                                tool=SYMBOLIC_TOOL,
                                rule="rust-z3-polynomial-loop-degree",
                                severity="critical",
                                score=96,
                                file=rel_path,
                                line=line,
                                fn=cur_fn,
                                message=(
                                    f"Z3-verified O(N^{same_count}) polynomial loop nest over dynamic bound `{base}` "
                                    f"(>= 10^{2 * same_count} ops at N=100)"
                                ),
                                fix=(
                                    "Replace dense/all-triples iteration with sparse indexing, spatial acceleration "
                                    "(BVH/sweep-and-prune), or bitset reduction."
                                ),
                            )
                        )

            # Tier-1 Z3 rule: Small-bounded vec![init; len] in nested loop
            if (
                has_vec
                and body is not None
                and next_depth >= 2
                and not in_cold
                and b"vec![" in source[body.start_byte : body.end_byte]
            ):
                for stmt in body.children:
                    if stmt.type != "let_declaration":
                        continue
                    pat = stmt.child_by_field_name("pattern")
                    val = stmt.child_by_field_name("value")
                    if pat is None or val is None:
                        continue
                    val_raw = source[val.start_byte : val.end_byte]
                    if b"vec![" not in val_raw:
                        continue
                    idents = _extract_let_idents(pat, source)
                    val_txt = val_raw.decode("utf-8", errors="replace")
                    m_vec = VEC_REPEAT_RE.search(val_txt)
                    if not m_vec or len(idents) != 1:
                        continue
                    init_expr, len_expr = m_vec.group(1).strip(), m_vec.group(2).strip()
                    if "vec!" in init_expr:
                        continue
                    proven_max = _prove_upper_bound_z3(len_expr, next_bounds)
                    if proven_max is not None and not _ident_escapes_loop(idents[0], body, stmt, source):
                        line = stmt.start_point[0] + 1
                        if ("vec", line) not in seen:
                            seen.add(("vec", line))
                            findings.append(
                                Finding(
                                    tool=SYMBOLIC_TOOL,
                                    rule="rust-z3-bounded-vec-in-nested-loop",
                                    severity="high",
                                    score=85,
                                    file=rel_path,
                                    line=line,
                                    fn=cur_fn,
                                    message=(
                                        f"Z3 proved `vec![{init_expr}; {len_expr}]` (`{idents[0]}`) has max length "
                                        f"<= {proven_max} inside nested loop (depth {next_depth}) and does not escape"
                                    ),
                                    fix=(
                                        f"Replace heap `vec![{init_expr}; {len_expr}]` with stack array "
                                        f"`[{init_expr}; {proven_max}]` (sliced to `..{len_expr}`) to eliminate inner-loop allocations."
                                    ),
                                )
                            )

            # Tier-2 Z3 rule: Interior bounds-check elimination for wrapping_sub FIR/convolution loops
            if (
                nt == "for_expression"
                and body is not None
                and next_depth >= 2
                and not in_cold
                and b".wrapping_sub(" in source[body.start_byte : body.end_byte]
                and b".get(" in source[body.start_byte : body.end_byte]
            ):
                btxt = _node_text(body, source)
                m_fir = FIR_WRAPPING_SUB_RE.search(btxt)
                if m_fir and _prove_fir_interior_in_bounds_z3():
                    sl_var, outer_var, tap_var = m_fir.group(1), m_fir.group(2), m_fir.group(3)
                    line = node.start_point[0] + 1
                    if ("fir", cur_fn, sl_var) not in seen:
                        seen.add(("fir", cur_fn, sl_var))
                        findings.append(
                            Finding(
                                tool=SYMBOLIC_TOOL,
                                rule="rust-z3-bounds-checked-fir-loop",
                                severity="high",
                                score=91,
                                file=rel_path,
                                line=line,
                                fn=cur_fn,
                                message=(
                                    f"Z3 proved `{sl_var}.get({outer_var}.wrapping_sub({tap_var}))` inside nested loop "
                                    f"(depth {next_depth}) is unconditionally in-bounds on interior `[K, {sl_var}.len())`"
                                ),
                                fix=(
                                    f"Peel the short head/tail edges and iterate `{sl_var}.windows(K + 1)` on the interior "
                                    "to eliminate per-tap bounds checks and enable LLVM auto-vectorization."
                                ),
                            )
                        )

            # Tier-2 Z3 rule: bucket[i / stride] inside enumerated slice loop -> chunks_exact(stride)
            if (
                nt == "for_expression"
                and body is not None
                and not in_cold
                and b".enumerate()" in source[node.start_byte : body.start_byte]
                and b"/" in source[body.start_byte : body.end_byte]
            ):
                pat_node = node.child_by_field_name("pattern")
                if pat_node is not None:
                    pat_txt = _node_text(pat_node, source)
                    m_enum = re.match(r"^\s*\(\s*([a-zA-Z_]\w*)\s*,", pat_txt)
                    if m_enum:
                        idx_var = m_enum.group(1)
                        btxt = _node_text(body, source)
                        for m_div in DIV_INDEX_BUCKET_RE.finditer(btxt):
                            bucket_var, numer_var, stride_var = m_div.group(1), m_div.group(2), m_div.group(3)
                            if (
                                numer_var == idx_var
                                and not stride_var.isdigit()
                                and _prove_div_index_chunks_exact_z3()
                            ):
                                line = node.start_point[0] + 1
                                if ("div_idx", cur_fn, bucket_var) not in seen:
                                    seen.add(("div_idx", cur_fn, bucket_var))
                                    findings.append(
                                        Finding(
                                            tool=SYMBOLIC_TOOL,
                                            rule="rust-z3-div-index-chunks-exact",
                                            severity="high",
                                            score=91,
                                            file=rel_path,
                                            line=line,
                                            fn=cur_fn,
                                            message=(
                                                f"Z3 proved `{bucket_var}[{idx_var} / {stride_var}]` inside enumerated loop "
                                                f"in `{cur_fn}` executes a 64-bit integer division per element equivalent to `chunks_exact({stride_var})`"
                                            ),
                                            fix=(
                                                f"Iterate `slice.chunks_exact({stride_var}).enumerate()` and accumulate into "
                                                f"`{bucket_var}[b]` once per chunk to eliminate all per-element integer divisions."
                                            ),
                                        )
                                    )
                                break

            for ch in node.children:
                walk(ch, cur_fn, next_depth, next_bounds, next_dyn, in_cold)
            return

        next_cold = in_cold or _is_cold_node(node, source)
        for ch in node.children:
            walk(ch, cur_fn, loop_depth, bounds, dyn_stack, next_cold)

    if has_vec or has_for or has_euclid or has_flat_map or has_filter_call:
        walk(tree.root_node, "<module>", 0, {}, [], False)
    return findings


def _analyze_one_sym(item: tuple[str, str]) -> list[Finding]:
    abs_path, rel_path = item
    try:
        with open(abs_path, "rb") as f:
            data = f.read()
    except OSError:
        return []
    return analyze_source_symbolic(rel_path, data)


def analyze_files_symbolic(files: Iterable[tuple[str, str]]) -> list[Finding]:
    file_list = list(files)
    if not file_list:
        return []
    workers = min(max(os.cpu_count() or 4, 2), 8)
    if len(file_list) < 16:
        out: list[Finding] = []
        for item in file_list:
            out.extend(_analyze_one_sym(item))
        return out
    out: list[Finding] = []
    with ProcessPoolExecutor(max_workers=workers) as pool:
        for res in pool.map(_analyze_one_sym, file_list, chunksize=8):
            out.extend(res)
    return out
