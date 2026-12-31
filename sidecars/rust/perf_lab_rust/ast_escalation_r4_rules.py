"""Round 4 escalating-ladder generic Rust AST performance rules.

Extracted from Round 4 ("Race Your Ghost") empirical `dmtrKovalenko/fframes` audits:

- `rust-r4-array-concat-try-into`: `[...].map(...).concat().try_into()` or
  `.concat().try_into()` flattening a compile-time fixed array into another
  fixed array via a temporary heap `Vec` allocation on every call/instance.
- `rust-r4-vec-extend-flat-map-to-bits`: `vec.extend(slice.iter().flat_map(|c|
  ...to_array().map(f32::to_bits)))` pushing element-by-element through a
  `size_hint == (0, None)` `flat_map` instead of `bytemuck::cast_slice` + `extend_from_slice`.
- `rust-r4-bruteforce-rational-denom-scan`: Brute-force linear range scan over
  hundreds of integer denominators (`1..=120`, `121..=999`, etc.) calling
  `Ratio::new` on every animation keyframe instead of O(log D) continued fractions.
- `rust-r4-loop-calling-full-graph-traversal`: `.fold(...)` / loop over
  scene/graph root nodes invoking `.bounds(id)` (or `.subtree_*(id)`) on each
  root when that method recomputes whole-graph matrices/visibilities per call.
- `rust-r4-unreserved-stream-vec-in-decode-loop`: `vec![Vec::new(); channels]`
  grown inside a `while av_read_frame(...)` / media stream decode loop with zero
  `.reserve(...)` / `with_capacity(...)`, triggering geometric reallocations and
  hundreds of MiB of peak RAM churn.
"""

from __future__ import annotations

import re
from typing import Callable

from tree_sitter import Node

from .models import Finding
from .rule_catalog import AST_TOOL

ARRAY_CONCAT_TRY_INTO_RE = re.compile(
    r"\.concat\s*\(\s*\)\s*\.try_into\s*\(\s*\)"
)
EXTEND_FLAT_MAP_TO_BITS_RE = re.compile(
    r"\.extend\s*\([\s\S]{0,180}?\.flat_map\s*\([\s\S]{0,120}?(?:to_bits|to_ne_bytes|to_le_bytes|to_be_bytes)"
)
RATIONAL_RANGE_SCAN_RE = re.compile(r"\b(?:1\.\.=120|121\.\.=999|1\.\.=1000)\b")
ROOT_FOLD_BOUNDS_RE = re.compile(
    r"\.nodes\s*\(\s*\)[\s\S]{0,120}?\.filter\s*\([\s\S]{0,100}?parent\(\)\.is_none\(\)[\s\S]{0,120}?\.fold\s*\([\s\S]{0,120}?\.bounds\s*\("
)
UNRESERVED_DECODE_VEC_RE = re.compile(
    r"\blet\s+mut\s+([a-zA-Z_]\w*)\s*=\s*vec!\s*\[\s*Vec::new\s*\(\s*\)\s*;"
)


def _nt(node: Node, src: bytes) -> str:
    return src[node.start_byte : node.end_byte].decode("utf-8", errors="replace")


def analyze_r4_rules(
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

    def check_function(fn_node: Node, body: Node, fn_name: str) -> None:
        braw = source[body.start_byte : body.end_byte]
        btxt = braw.decode("utf-8", errors="replace")

        # 1) `.concat().try_into()` flattening a fixed array through a heap `Vec`
        if b".concat()" in braw and b".try_into()" in braw:
            if ARRAY_CONCAT_TRY_INTO_RE.search(btxt):
                emit(
                    "rust-r4-array-concat-try-into",
                    "critical",
                    94,
                    fn_node,
                    fn_name,
                    f"`{fn_name}` calls `.concat().try_into()` to flatten a fixed-size array via a temporary heap `Vec` allocation",
                    "Flatten directly on the stack via explicit array indexing or `bytemuck::cast` with zero heap allocations.",
                )

        # 2) `vec.extend(slice.iter().flat_map(|c| ...to_bits))` scalar packing instead of bulk `bytemuck::cast_slice`
        if b".extend(" in braw and b".flat_map(" in braw and (
            b"to_bits" in braw or b"to_le_bytes" in braw or b"to_ne_bytes" in braw
        ):
            if EXTEND_FLAT_MAP_TO_BITS_RE.search(btxt):
                emit(
                    "rust-r4-vec-extend-flat-map-to-bits",
                    "high",
                    91,
                    fn_node,
                    fn_name,
                    f"`{fn_name}` packs POD numeric data via `.extend(...flat_map(...to_bits))` (loses `size_hint`, scalar element pushes)",
                    "Use `extend_from_slice(bytemuck::cast_slice(...))` (or pre-sized `chunks_exact_mut`) for bulk `memcpy` throughput.",
                )

        # 3) Brute-force linear scan across hundreds of rational denominators (`Ratio::new`)
        if b"Ratio::new" in braw and b".." in braw:
            if RATIONAL_RANGE_SCAN_RE.search(btxt):
                emit(
                    "rust-r4-bruteforce-rational-denom-scan",
                    "critical",
                    93,
                    fn_node,
                    fn_name,
                    f"`{fn_name}` brute-force scans hundreds of denominators calling `Ratio::new` on every call",
                    "Use Stern-Brocot / continued-fraction best rational approximation in O(log D) (or cache/fast-path common video rates).",
                )

        # 4) `.nodes().filter(|_| parent().is_none()).fold(..., |a, (id, _)| a.union(scene.bounds(id)))`
        if b".nodes()" in braw and b"parent().is_none()" in braw and b".bounds(" in braw:
            if ROOT_FOLD_BOUNDS_RE.search(btxt):
                emit(
                    "rust-r4-loop-calling-full-graph-traversal",
                    "critical",
                    95,
                    fn_node,
                    fn_name,
                    f"`{fn_name}` calls `.bounds(id)` per root node inside `.fold(...)`, repeating full scene-graph traversal on every root",
                    "Compute world matrices and visibilities once in a single pass over the scene graph instead of per root node.",
                )

        # 5) Unreserved `vec![Vec::new(); channels]` grown inside a stream/FFmpeg `while` decode loop
        if b"Vec::new()" in braw and b"while " in braw and (
            b"av_read_frame" in braw or b"decode_packet" in braw or b"read_packet" in braw
        ):
            m_dec = UNRESERVED_DECODE_VEC_RE.search(btxt)
            if m_dec and b"with_capacity" not in braw and b".reserve(" not in braw:
                buf_var = m_dec.group(1)
                emit(
                    "rust-r4-unreserved-stream-vec-in-decode-loop",
                    "high",
                    90,
                    fn_node,
                    fn_name,
                    f"`{fn_name}` initializes `{buf_var} = vec![Vec::new(); ...]` with zero capacity reservation before streaming decode loop",
                    "Estimate total sample/frame count from stream duration metadata and pre-allocate via `Vec::with_capacity(...)` (plus reuse per-packet scratch buffers).",
                )

    def walk(node: Node, fn_name: str, in_cold: bool) -> None:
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

        next_cold = in_cold or is_cold_node(node, source)
        for ch in node.children:
            walk(ch, cur_fn, next_cold)

    walk(root, "<module>", False)
    return findings
