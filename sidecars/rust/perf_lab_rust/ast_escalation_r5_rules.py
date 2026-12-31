"""Round 5 escalating-ladder generic Rust AST performance rules.

Extracted from Round 5 ("Race Your Ghost" Grand Finale) empirical `dmtrKovalenko/fframes` audits:

- `rust-r5-par-collect-then-serial-reduce`: `.par_iter().map(...).collect::<Vec<_>>().into_iter().reduce(...)`
  materializes all parallel outputs in RAM simultaneously and reduces them single-threaded
  instead of parallel streaming `.fold(...).reduce(...)`.
- `rust-r5-rev-linear-find-on-sorted`: `.iter().enumerate().rev().find_map(...)` scanning
  backwards from the end of a sorted slice on every query instead of `partition_point`.
- `rust-r5-char-to-string-in-loop`: `char.to_string()` inside `.chars()` or char-range
  `('0'..='9')` iteration allocating a heap `String` per character instead of stack
  `ch.encode_utf8(&mut [0u8; 4])`.
- `rust-r5-reparse-font-binary-in-resolve`: Calling `Face::parse(...)` inside a per-lookup
  `resolve_font` / `measure` method instead of parsing and caching font metrics once at load.
- `rust-r5-retain-in-bfs-worklist`: `while ... { ... unvisited.retain(|...| { ... region.push(...); ... }) }`
  running an O(K^2) linear `.retain()` scan over unvisited nodes inside a BFS/DFS worklist loop.
"""

from __future__ import annotations

import re
from typing import Callable

from tree_sitter import Node

from .models import Finding
from .rule_catalog import AST_TOOL

PAR_COLLECT_REDUCE_RE = re.compile(
    r"\.(?:par_iter|into_par_iter)\s*\(\s*\)[\s\S]{0,180}?\.collect(?:::<[^()]+>)?\s*\(\s*\)\s*\.into_iter\s*\(\s*\)\s*\.reduce\s*\("
)
REV_FIND_MAP_RE = re.compile(
    r"\.iter\s*\(\s*\)\s*\.enumerate\s*\(\s*\)\s*\.rev\s*\(\s*\)\s*\.find(?:_map)?\s*\("
)
CHAR_RANGE_LITERAL_RE = re.compile(r"'[^'\\]'\s*\.\.=?\s*'[^'\\]'")
ORDERING_CMP_RE = re.compile(r"[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*(?:\(\))?)*\s*(?:<=|>=|<|>)\s*[a-zA-Z_]\w*")
HELPER_CALL_RE = re.compile(r"(?:Self::|self\.)?([a-z_][a-z0-9_]{2,})\s*\(")
FACE_PARSE_RE = re.compile(r"\b(?:ttf_parser::)?Face::parse\s*\(")


def _nt(node: Node, src: bytes) -> str:
    return src[node.start_byte : node.end_byte].decode("utf-8", errors="replace")


def _extract_binding_idents(node: Node, src: bytes) -> list[str]:
    idents: list[str] = []
    stack = [node]
    while stack:
        n = stack.pop()
        if n.type == "identifier":
            nm = _nt(n, src)
            if nm != "_" and not nm[0].isupper():
                idents.append(nm)
        else:
            stack.extend(reversed(n.children))
    return idents


def _has_char_to_string_in_body(body_node: Node, src: bytes) -> bool:
    """Strict AST verification: only returns True when `.to_string()` is called on the
    exact `char` loop/closure binding inside `.chars()` or `'a'..='z'` iteration."""
    stack = [body_node]
    while stack:
        n = stack.pop()
        nt = n.type
        if nt == "for_expression":
            pat = n.child_by_field_name("pattern")
            val = n.child_by_field_name("value")
            bd = n.child_by_field_name("body")
            if pat is not None and val is not None and bd is not None:
                vtxt = _nt(val, src).strip()
                if vtxt.endswith(".chars()") or CHAR_RANGE_LITERAL_RE.search(vtxt):
                    btxt = _nt(bd, src)
                    for ident in _extract_binding_idents(pat, src):
                        if re.search(rf"\b{re.escape(ident)}\.to_string\s*\(\s*\)", btxt):
                            return True
        elif nt == "call_expression":
            fn_part = n.child_by_field_name("function")
            args_part = n.child_by_field_name("arguments")
            if fn_part is not None and args_part is not None and fn_part.type == "field_expression":
                field_node = fn_part.child_by_field_name("field")
                recv_node = fn_part.child_by_field_name("value")
                if (
                    field_node is not None
                    and recv_node is not None
                    and _nt(field_node, src) in {"map", "for_each", "filter_map", "flat_map", "try_for_each"}
                ):
                    rtxt = _nt(recv_node, src).strip()
                    if rtxt.endswith(".chars()") or CHAR_RANGE_LITERAL_RE.search(rtxt):
                        for ch in args_part.children:
                            if ch.type == "closure_expression":
                                params = ch.child_by_field_name("parameters")
                                cbody = ch.child_by_field_name("body")
                                if params is not None and cbody is not None:
                                    cbtxt = _nt(cbody, src)
                                    for ident in _extract_binding_idents(params, src):
                                        if re.search(rf"\b{re.escape(ident)}\.to_string\s*\(\s*\)", cbtxt):
                                            return True
        stack.extend(n.children)
    return False


def _has_monotonic_rev_find(body_node: Node, src: bytes, fn_has_ord_cmp: set[str]) -> bool:
    """Only match `.iter().enumerate().rev().find/find_map(...)` when the closure predicate
    (or a directly called same-file helper) performs a monotonic ordering comparison against a
    query key/variable (not unsorted enum/variant/equality or literal threshold checks)."""
    stack = [body_node]
    while stack:
        n = stack.pop()
        if n.type == "call_expression":
            ntxt = _nt(n, src)
            if REV_FIND_MAP_RE.search(ntxt):
                fn_part = n.child_by_field_name("function")
                args_part = n.child_by_field_name("arguments")
                if fn_part is not None and args_part is not None and fn_part.type == "field_expression":
                    field_node = fn_part.child_by_field_name("field")
                    if field_node is not None and _nt(field_node, src) in {"find", "find_map"}:
                        atxt = _nt(args_part, src)
                        if "!=" in atxt or "||" in atxt:
                            continue
                        if ORDERING_CMP_RE.search(atxt):
                            return True
                        for hm in HELPER_CALL_RE.finditer(atxt):
                            if hm.group(1) in fn_has_ord_cmp:
                                return True
        stack.extend(n.children)
    return False


def _has_retain_closure_push(body_node: Node, src: bytes) -> bool:
    """Verify `.push(...)` actually occurs INSIDE the `.retain(...)` closure argument."""
    stack = [body_node]
    while stack:
        n = stack.pop()
        if n.type == "call_expression":
            fn_part = n.child_by_field_name("function")
            args_part = n.child_by_field_name("arguments")
            if fn_part is not None and args_part is not None and fn_part.type == "field_expression":
                field_node = fn_part.child_by_field_name("field")
                if field_node is not None and _nt(field_node, src) == "retain":
                    if b".push(" in src[args_part.start_byte : args_part.end_byte]:
                        return True
        stack.extend(n.children)
    return False


def analyze_r5_rules(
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

    # Pre-index same-file helpers that contain ordering comparisons (`<=`/`>=`/`<`/`>`)
    fn_has_ord_cmp: set[str] = set()

    def index_ord_helpers(n: Node) -> None:
        if n.type in {"mod_item", "function_item"} and has_test_attr(n, source):
            return
        if n.type == "function_item":
            nm = n.child_by_field_name("name")
            bd = n.child_by_field_name("body")
            if nm is not None and bd is not None:
                btxt = _nt(bd, source)
                if ORDERING_CMP_RE.search(btxt):
                    fn_has_ord_cmp.add(_nt(nm, source))
        for ch in n.children:
            index_ord_helpers(ch)

    index_ord_helpers(root)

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

    def check_function(fn_node: Node, body: Node, fn_name: str) -> None:
        braw = source[body.start_byte : body.end_byte]
        btxt = braw.decode("utf-8", errors="replace")

        # 1) `.par_iter().map(...).collect::<Vec<_>>().into_iter().reduce(...)`
        if b"par_iter" in braw and b".collect" in braw and b".reduce(" in braw:
            if PAR_COLLECT_REDUCE_RE.search(btxt):
                emit(
                    "rust-r5-par-collect-then-serial-reduce",
                    "critical",
                    95,
                    fn_node,
                    fn_name,
                    f"`{fn_name}` materializes all parallel outputs via `.collect::<Vec<_>>()` before running a single-threaded `.into_iter().reduce(...)`",
                    "Use Rayon `.fold(|| init, ...).reduce(|| init, ...)` (or per-thread accumulator) to cut peak RAM from O(M) to O(threads) and parallelize reduction.",
                )

        # 2) `.iter().enumerate().rev().find_map(...)` linear backwards scan on monotonic/sorted slice
        if b".rev()" in braw and (b".find_map(" in braw or b".find(" in braw):
            if REV_FIND_MAP_RE.search(btxt) and _has_monotonic_rev_find(body, source, fn_has_ord_cmp):
                emit(
                    "rust-r5-rev-linear-find-on-sorted",
                    "critical",
                    93,
                    fn_node,
                    fn_name,
                    f"`{fn_name}` runs `.iter().enumerate().rev().find/find_map(...)` linearly from the end on a monotonic/sorted slice",
                    "Use `slice.partition_point(...)` for O(log N) lookup on monotonic/sorted timestamp or key slices.",
                )

        # 3) Per-character `ch.to_string()` inside `.chars()` or char-range iteration
        if b".to_string()" in braw and (b".chars()" in braw or b"..=" in braw or b".." in braw):
            if _has_char_to_string_in_body(body, source):
                emit(
                    "rust-r5-char-to-string-in-loop",
                    "high",
                    91,
                    fn_node,
                    fn_name,
                    f"`{fn_name}` allocates a heap `String` via `.to_string()` for every character inside `.chars()` / char-range iteration",
                    "Encode each `char` onto a 4-byte stack buffer (`let mut buf = [0u8; 4]; let s = ch.encode_utf8(&mut buf);`) with zero heap allocations.",
                )

        # 4) `Face::parse(...)` inside per-lookup `resolve_font` / `measure` method
        if (
            b"Face::parse" in braw
            and any(k in fn_name.lower() for k in ("resolve", "measure", "glyph", "advance", "char_width"))
            and FACE_PARSE_RE.search(btxt)
        ):
            emit(
                "rust-r5-reparse-font-binary-in-resolve",
                "critical",
                94,
                fn_node,
                fn_name,
                f"`{fn_name}` re-parses the full font binary via `Face::parse(...)` on every lookup instead of caching parsed tables",
                "Parse font metrics/tables once when loading the font binary (e.g., cache ASCII advance table + parsed metrics per FontId).",
            )

    def walk(node: Node, fn_name: str, loop_depth: int, in_cold: bool, in_while: bool) -> None:
        nt = node.type
        if nt in {"mod_item", "function_item"} and has_test_attr(node, source):
            return

        cur_fn = fn_name
        if nt == "function_item":
            nm = node.child_by_field_name("name")
            if nm is not None:
                cur_fn = _nt(nm, source)
            bd = node.child_by_field_name("body")
            if bd is not None and not in_cold:
                check_function(node, bd, cur_fn)

        if nt in loop_nodes:
            next_depth = loop_depth + 1
            next_while = in_while or nt == "while_expression"
            bd = node.child_by_field_name("body")
            if bd is not None and not in_cold and next_depth >= 2 and nt == "while_expression" and in_while:
                braw = source[bd.start_byte : bd.end_byte]
                if b".retain(" in braw and b".push(" in braw and _has_retain_closure_push(bd, source):
                    if ("retain_bfs", cur_fn) not in seen:
                        seen.add(("retain_bfs", cur_fn))
                        emit(
                            "rust-r5-retain-in-bfs-worklist",
                            "critical",
                            93,
                            node,
                            cur_fn,
                            f"Nested `while` worklist loop (depth {next_depth}) in `{cur_fn}` runs `.retain(...)` pushing neighbors per popped node (O(K^2))",
                            "Index nodes in a flat grid/adjacency structure or visited bitmap so neighbor expansion is O(1) instead of scanning all remaining nodes.",
                        )
            for ch in node.children:
                walk(ch, cur_fn, next_depth, in_cold, next_while)
            return

        next_cold = in_cold or is_cold_node(node, source)
        for ch in node.children:
            walk(ch, cur_fn, loop_depth, next_cold, in_while)

    walk(root, "<module>", 0, False, False)
    return findings
