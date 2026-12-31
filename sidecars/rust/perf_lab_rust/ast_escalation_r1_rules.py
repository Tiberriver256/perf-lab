"""Round 1 escalating-ladder generic Rust AST performance rules.

Extracted from empirical `dmtrKovalenko/fframes` audits and generalized for
cross-codebase Rust scanning with high precision:

- `rust-r1-alloc-in-par-for-each`: Per-item heap `Vec` allocation inside Rayon
  `par_iter`/`into_par_iter`/`par_chunks*` `.for_each(...)` (direct or via
  same-file helper) instead of `.for_each_init(|| Scratch::new(), ...)`.
- `rust-r1-to-vec-into-copy-from-slice`: Throwaway `.to_{ne,le,be}_bytes().to_vec()`
  or `.flat_map(...to_*_bytes()).collect()` inside a loop solely fed into
  `copy_from_slice` / `extend_from_slice`.
- `rust-r1-redundant-map-double-probe`: Redundant sequential hash probes on the
  same map + key (`contains_key(&k)` + `get`/`remove`/`insert`) where `.entry(k)`
  avoids extra probes on `Copy`/owned keys.
- `rust-r1-powf-base10-in-loop`: Base-10 `10f32.powf(...)` / `10f64.powf(...)`
  inside a loop (or helper called inside a loop) where `(x * LN_10).exp()` is ~2x
  faster and flat-region guards skip transcendentals completely.
- `rust-r1-hashmap-vec-adjacency`: Local `HashMap<_, Vec<usize|u32>>` populated
  via `.entry(...).or_default().push(...)` in a loop and dropped at function exit
  instead of a flat CSR (Compressed Sparse Row) adjacency array.
"""

from __future__ import annotations

import re
from typing import Callable

from tree_sitter import Node

from .models import Finding
from .rule_catalog import AST_TOOL

PAR_FOR_EACH_RE = re.compile(
    r"\.(?:into_par_iter|par_iter|par_iter_mut|par_chunks|par_chunks_mut|par_chunks_exact_mut)\s*\([^)]*\)"
    r"[\s\S]{0,160}?\.for_each\s*\("
)
VEC_ALLOC_IN_BODY_RE = re.compile(
    r"\blet\s+(?:mut\s+)?([a-zA-Z_]\w*)\s*(?::[^=]+)?=\s*(?:vec!\s*\[|Vec::with_capacity\s*\()"
)
TO_BYTES_TO_VEC_RE = re.compile(r"\.to_(?:ne|le|be)_bytes\s*\(\s*\)\s*\.to_vec\s*\(\s*\)")
FLAT_MAP_BYTES_COLLECT_RE = re.compile(
    r"\.flat_map\s*\([^)]*\.to_(?:ne|le|be)_bytes\s*\(\s*\)[^)]*\)\s*\.collect(?:::<[^>]+>)?\s*\(\s*\)"
)
POWF_BASE10_RE = re.compile(r"\b10(?:\.0)?(?:_?f32|_?f64)?\.powf\s*\(")
MAP_PROBE_RE = re.compile(
    r"(?<![.\w])((?:self\.)?[a-zA-Z_]\w*)\s*\.\s*(contains_key|get|get_mut|remove|insert)\s*\(\s*(&?\s*[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\s*[,)]"
)
HASHMAP_VEC_DECL_RE = re.compile(
    r"\blet\s+mut\s+([a-zA-Z_]\w*)\s*:\s*(?:[a-zA-Z0-9_:]+::)?(?:HashMap|AHashMap|FxHashMap|BTreeMap)\s*<[^,>]+,\s*Vec\s*<\s*(?:usize|u32|i32)\s*>\s*>"
)
DIRECT_CALL_NAME_RE = re.compile(r"\b([a-z_][a-z0-9_]{2,})\s*\(")


def _nt(node: Node, src: bytes) -> str:
    return src[node.start_byte : node.end_byte].decode("utf-8", errors="replace")


def _is_small_const_array_loop(loop_node: Node, src: bytes) -> bool:
    if loop_node.type != "for_expression":
        return False
    val = loop_node.child_by_field_name("value")
    if val is None:
        return False
    vtxt = _nt(val, src).strip()
    return vtxt.startswith("[") and vtxt.endswith("]")


def _is_numeric_range_loop(loop_node: Node) -> bool:
    if loop_node.type != "for_expression":
        return False
    val = loop_node.child_by_field_name("value")
    return val is not None and val.type == "range_expression"


def _has_inner_loop(body: Node, loop_nodes: set[str], src: bytes) -> bool:
    braw = src[body.start_byte : body.end_byte]
    if b"for " not in braw and b"while " not in braw and b".for_each(" not in braw:
        return False
    stack = list(body.children)
    while stack:
        n = stack.pop()
        if n.type in loop_nodes:
            return True
        if n.type == "call_expression":
            fn = n.child_by_field_name("function")
            if fn is not None and _nt(fn, src).endswith(".for_each"):
                return True
        stack.extend(n.children)
    return False


def analyze_r1_rules(
    rel_path: str,
    source: bytes,
    root: Node,
    has_test_attr: Callable[[Node, bytes], bool],
    is_cold_node: Callable[[Node, bytes], bool],
    ident_escapes_loop: Callable[[str, Node, Node, bytes], bool],
    loop_nodes: set[str],
) -> list[Finding]:
    findings: list[Finding] = []
    seen: set[tuple[str, int]] = set()

    def emit(rule: str, severity: str, score: int, node: Node, fn_name: str, msg: str, fix: str) -> None:
        line = node.start_point[0] + 1
        key = (rule, line)
        if key in seen:
            return
        seen.add(key)
        findings.append(
            Finding(
                tool=AST_TOOL,
                rule=rule,
                severity=severity,
                score=score,
                file=rel_path,
                line=line,
                fn=fn_name,
                message=msg,
                fix=fix,
            )
        )

    # Pre-index same-file non-test functions so we can detect helpers allocating non-escaping Vecs
    # or running base-10 powf when called directly (or 2-hop transitively) from hot loops.
    fn_nodes: dict[str, tuple[Node, Node]] = {}
    fn_vec_allocs: dict[str, list[str]] = {}
    fn_has_powf10: set[str] = set()
    fn_has_flat_bytes_vec: set[str] = set()

    def index_fns(n: Node) -> None:
        nt = n.type
        if nt in {"mod_item", "function_item"} and has_test_attr(n, source):
            return
        if nt == "function_item":
            nm = n.child_by_field_name("name")
            bd = n.child_by_field_name("body")
            if nm is not None and bd is not None:
                fname = _nt(nm, source)
                fn_nodes[fname] = (n, bd)
                braw = source[bd.start_byte : bd.end_byte]
                if b"vec![" in braw or b"Vec::with_capacity" in braw:
                    non_esc: list[str] = []
                    for st in bd.children:
                        if st.type != "let_declaration":
                            continue
                        stxt = _nt(st, source)
                        m = VEC_ALLOC_IN_BODY_RE.search(stxt)
                        if m and not ident_escapes_loop(m.group(1), bd, st, source):
                            non_esc.append(m.group(1))
                    if non_esc:
                        fn_vec_allocs[fname] = non_esc
                if b".powf(" in braw and POWF_BASE10_RE.search(braw.decode("utf-8", errors="replace")):
                    fn_has_powf10.add(fname)
                if b".to_" in braw and b".collect" in braw:
                    if FLAT_MAP_BYTES_COLLECT_RE.search(braw.decode("utf-8", errors="replace")):
                        fn_has_flat_bytes_vec.add(fname)
        for ch in n.children:
            index_fns(ch)

    index_fns(root)

    # 2-hop transitive propagation for `fn_has_powf10` (e.g. `mix_raw` -> `envelope` -> `db_to_gain`)
    if fn_has_powf10:
        direct_powf = set(fn_has_powf10)
        for fname, (_, bd) in fn_nodes.items():
            if fname in fn_has_powf10 or fname == "new" or fname.startswith("new_"):
                continue
            btxt = _nt(bd, source)
            if _has_inner_loop(bd, loop_nodes, source):
                continue
            for cm in DIRECT_CALL_NAME_RE.finditer(btxt):
                if cm.group(1) in direct_powf:
                    fn_has_powf10.add(fname)
                    break

    def check_function(fn_node: Node, body: Node, fn_name: str) -> None:
        braw = source[body.start_byte : body.end_byte]
        btxt = braw.decode("utf-8", errors="replace")

        # 1) Redundant map double-probe (`contains_key` + `get`/`remove`/`insert` on same map & key)
        # Evaluated per AST block/loop (never aggregating across sibling match arms, if/else branches,
        # separate loops, or `.await`/`tokio::spawn` boundaries).
        if b".contains_key(" in braw and (
            b".get(" in braw or b".get_mut(" in braw or b".remove(" in braw or b".insert(" in braw
        ) and b".entry(" not in braw:
            emitted_probe = False

            def check_probe_block(blk: Node, in_loop: bool) -> None:
                nonlocal emitted_probe
                if emitted_probe:
                    return
                # Collect probe matches only from statements in this block (and `if` conditions +
                # consequences that don't have an `else` splitting the probe across mutually exclusive branches),
                # while recursing independently into nested loops, match arms, and else blocks.
                segs: list[tuple[int, int, str]] = []
                nested_blocks: list[tuple[Node, bool]] = []

                def collect_same_path(n: Node) -> None:
                    nt = n.type
                    if nt in loop_nodes:
                        bd_l = n.child_by_field_name("body")
                        if bd_l is not None:
                            nested_blocks.append((bd_l, True))
                        return
                    if nt == "match_expression":
                        mb = n.child_by_field_name("body")
                        if mb is not None:
                            for arm in mb.children:
                                if arm.type == "match_arm":
                                    av = arm.child_by_field_name("value")
                                    if av is not None:
                                        nested_blocks.append((av, in_loop))
                        return
                    if nt == "closure_expression":
                        cb = n.child_by_field_name("body")
                        if cb is not None:
                            nested_blocks.append((cb, in_loop))
                        return
                    if nt == "if_expression":
                        cond = n.child_by_field_name("condition")
                        cons = n.child_by_field_name("consequence")
                        alt = n.child_by_field_name("alternative")
                        if cond is not None:
                            collect_same_path(cond)
                        if alt is None:
                            if cons is not None:
                                collect_same_path(cons)
                        else:
                            # Mutually exclusive branches: evaluate each branch independently
                            if cons is not None:
                                nested_blocks.append((cons, in_loop))
                            nested_blocks.append((alt, in_loop))
                        return
                    if nt == "call_expression":
                        ctxt = _nt(n, source)
                        if ".contains_key(" in ctxt or ".get(" in ctxt or ".get_mut(" in ctxt or ".remove(" in ctxt or ".insert(" in ctxt:
                            segs.append((n.start_byte, n.end_byte, ctxt))
                        return
                    for ch in n.children:
                        collect_same_path(ch)

                for ch in blk.children:
                    collect_same_path(ch)

                if segs:
                    # Deduplicate nested call spans by keeping outermost or exact probe matches
                    path_txt = "\n".join(s[2] for s in segs)
                    probes: dict[tuple[str, str], set[str]] = {}
                    probe_counts: dict[tuple[str, str], int] = {}
                    probe_offsets: dict[tuple[str, str], list[tuple[int, int]]] = {}
                    has_owned_insert: set[tuple[str, str]] = set()
                    seen_span: set[tuple[int, int]] = set()
                    for sb, eb, stxt in segs:
                        for m in MAP_PROBE_RE.finditer(stxt):
                            abs_s = sb + m.start()
                            abs_e = sb + m.end()
                            if (abs_s, abs_e) in seen_span:
                                continue
                            seen_span.add((abs_s, abs_e))
                            recv, method, raw_key = m.group(1), m.group(2), m.group(3).strip()
                            norm_key = raw_key.lstrip("&").strip()
                            if ".as_str" in norm_key or raw_key.startswith('"'):
                                continue
                            k = (recv, norm_key)
                            probes.setdefault(k, set()).add(method)
                            probe_counts[k] = probe_counts.get(k, 0) + 1
                            probe_offsets.setdefault(k, []).append((abs_s, abs_e))
                            if method == "insert" and not raw_key.startswith("&") and ".clone" not in raw_key:
                                has_owned_insert.add(k)
                    for (recv, norm_key), methods in probes.items():
                        if (
                            "contains_key" in methods
                            and len(methods) >= 2
                            and probe_counts[(recv, norm_key)] >= 3
                            and (recv, norm_key) in has_owned_insert
                        ):
                            offs = probe_offsets[(recv, norm_key)]
                            span_raw = source[min(a for a, _ in offs) : max(b for _, b in offs)]
                            # Cannot hold an Entry across `.await`, spawned tasks, or heavy OS/IO syscalls
                            if (
                                b".await" in span_raw
                                or b"tokio::spawn" in span_raw
                                or b"std::fs::" in span_raw
                                or b"open_process" in span_raw
                                or b"bind(" in span_raw
                            ):
                                continue
                            is_hot = in_loop or any(
                                tok in fn_name.lower() for tok in ("get", "insert", "lookup", "cache", "fetch")
                            )
                            emit(
                                "rust-r1-redundant-map-double-probe",
                                "high" if is_hot else "medium",
                                86 if is_hot else 76,
                                fn_node if not in_loop else blk,
                                fn_name,
                                f"Map `{recv}` is probed {probe_counts[(recv, norm_key)]} times for key `{norm_key}` ({', '.join(sorted(methods))})",
                                f"Collapse repeated `{recv}` probes into a single `{recv}.entry({norm_key})` lookup.",
                            )
                            emitted_probe = True
                            return

                for nb, nl in nested_blocks:
                    check_probe_block(nb, nl)

            check_probe_block(body, False)

        # 2) Local `HashMap<_, Vec<usize|u32>>` adjacency built via `.entry(...).or_default().push(...)`
        if b".or_default()" in braw and b".push(" in braw and b"Vec<" in braw:
            m_adj = HASHMAP_VEC_DECL_RE.search(btxt)
            if m_adj:
                map_var = m_adj.group(1)
                if (
                    re.search(
                        rf"\b{re.escape(map_var)}\s*\.entry\s*\([\s\S]{{0,180}}?\.or_default\s*\(\s*\)\s*\.push\s*\(",
                        btxt,
                    )
                    and not re.search(rf"\breturn\s+{re.escape(map_var)}\b", btxt)
                    and not btxt.rstrip().rstrip("}").rstrip().endswith(map_var)
                ):
                    emit(
                        "rust-r1-hashmap-vec-adjacency",
                        "high",
                        87,
                        fn_node,
                        fn_name,
                        f"Local adjacency map `{map_var}: HashMap<_, Vec<_>>` allocates O(V) separate heap `Vec`s in `{fn_name}`",
                        "Replace `HashMap<K, Vec<usize>>` with a flat CSR (Compressed Sparse Row) offsets+indices buffer to reduce O(V) heap allocations to O(1).",
                    )

    def walk(node: Node, fn_name: str, loop_depth: int, in_cold: bool) -> None:
        nt = node.type
        if nt in {"mod_item", "function_item"} and has_test_attr(node, source):
            return

        cur_fn = fn_name
        if nt == "function_item":
            nm = node.child_by_field_name("name")
            if nm is not None:
                cur_fn = _nt(nm, source)
            bd = node.child_by_field_name("body")
            if bd is not None:
                check_function(node, bd, cur_fn)

        if nt in loop_nodes:
            next_depth = loop_depth + 1
            bd = node.child_by_field_name("body")
            if bd is not None and not in_cold:
                braw = source[bd.start_byte : bd.end_byte]
                btxt = braw.decode("utf-8", errors="replace")

                # 3) Throwaway `.to_*_bytes().to_vec()` or helper returning `Vec<u8>` copied via `copy_from_slice`
                if (b".copy_from_slice(" in braw or b".extend_from_slice(" in braw) and (
                    b".to_ne_bytes().to_vec()" in braw
                    or b".to_le_bytes().to_vec()" in braw
                    or b".to_be_bytes().to_vec()" in braw
                    or any(h.encode("utf-8") in braw for h in fn_has_flat_bytes_vec)
                ):
                    if TO_BYTES_TO_VEC_RE.search(btxt) or any(
                        f"{h}(" in btxt for h in fn_has_flat_bytes_vec
                    ):
                        emit(
                            "rust-r1-to-vec-into-copy-from-slice",
                            "high",
                            90,
                            node,
                            cur_fn,
                            "Per-iteration `.to_*_bytes().to_vec()` allocates throwaway heap `Vec<u8>` solely to copy into a destination slice",
                            "Write `&val.to_ne_bytes()` directly into `&mut dst[offset..offset + N]` (or reuse a stack array) with zero heap allocations.",
                        )

                # 4) Base-10 `10.0.powf(...)` inside hot loop (skip constructors, small const arrays `[a, b]`, and outer dispatch loops)
                is_ctor_or_setup = cur_fn == "new" or cur_fn.startswith("new_") or cur_fn.startswith("build_")
                is_outer_dispatch = _has_inner_loop(bd, loop_nodes, source) and not _is_numeric_range_loop(node)
                if (
                    not is_ctor_or_setup
                    and not _is_small_const_array_loop(node, source)
                    and not is_outer_dispatch
                ):
                    if b".powf(" in braw and POWF_BASE10_RE.search(btxt):
                        emit(
                            "rust-r1-powf-base10-in-loop",
                            "high",
                            88,
                            node,
                            cur_fn,
                            f"Base-10 `10.powf(...)` transcendental evaluated inside loop (depth {next_depth})",
                            "Replace `10.0.powf(x / c)` with `(x * (LN_10 / c)).exp()` (~2x faster) and guard constant/zero plateau inputs.",
                        )
                    elif fn_has_powf10:
                        for cm in DIRECT_CALL_NAME_RE.finditer(btxt):
                            callee = cm.group(1)
                            if callee in fn_has_powf10 and callee != cur_fn:
                                emit(
                                    "rust-r1-powf-base10-in-loop",
                                    "high",
                                    88,
                                    node,
                                    cur_fn,
                                    f"Loop calls `{callee}(...)` which evaluates base-10 `10.powf(...)` on every iteration (depth {next_depth})",
                                    f"Replace `10.powf(x / c)` in `{callee}` with `(x * (LN_10 / c)).exp()` and fast-path zero/constant input plateaus.",
                                )
                                break

            for ch in node.children:
                walk(ch, cur_fn, next_depth, in_cold)
            return

        next_cold = in_cold or is_cold_node(node, source)

        # 5) Rayon `.par_iter*().for_each(|...| ...)` with per-item non-escaping `vec![...]` / `Vec::with_capacity`
        if not next_cold and nt == "call_expression":
            fn_part = node.child_by_field_name("function")
            if fn_part is not None and fn_part.type == "field_expression":
                field_node = fn_part.child_by_field_name("field")
                recv_node = fn_part.child_by_field_name("value")
                if (
                    field_node is not None
                    and recv_node is not None
                    and source[field_node.start_byte : field_node.end_byte] == b"for_each"
                    and b"par_" in source[recv_node.start_byte : recv_node.end_byte]
                ):
                    args = node.child_by_field_name("arguments")
                    closure = None
                    if args is not None:
                        for ch in args.children:
                            if ch.type == "closure_expression":
                                closure = ch
                                break
                    if closure is not None:
                        cbody = closure.child_by_field_name("body")
                        if cbody is not None:
                            cbraw = source[cbody.start_byte : cbody.end_byte]
                            cbtxt = cbraw.decode("utf-8", errors="replace")
                            flagged_allocs: list[str] = []
                            if b"vec![" in cbraw or b"Vec::with_capacity" in cbraw:
                                for st in cbody.children:
                                    if st.type != "let_declaration":
                                        continue
                                    m = VEC_ALLOC_IN_BODY_RE.search(_nt(st, source))
                                    if m and not ident_escapes_loop(m.group(1), cbody, st, source):
                                        flagged_allocs.append(m.group(1))
                            if not flagged_allocs and fn_vec_allocs:
                                for cm in DIRECT_CALL_NAME_RE.finditer(cbtxt):
                                    callee = cm.group(1)
                                    if callee in fn_vec_allocs:
                                        flagged_allocs = [f"{callee}::{v}" for v in fn_vec_allocs[callee][:3]]
                                        break
                            if flagged_allocs:
                                emit(
                                    "rust-r1-alloc-in-par-for-each",
                                    "critical",
                                    93,
                                    node,
                                    cur_fn,
                                    f"Rayon `.for_each(...)` allocates non-escaping heap `Vec` ({', '.join(flagged_allocs[:3])}) on every parallel work item",
                                    "Switch to `.for_each_init(|| Scratch::new(), |scratch, item| ...)` so each Rayon worker thread reuses one scratch buffer.",
                                )

        for ch in node.children:
            walk(ch, cur_fn, loop_depth, next_cold)

    walk(root, "<module>", 0, False)
    return findings
