"""Round 3 escalating-ladder generic Rust AST performance rules.

Extracted from Round 3 ("Race Your Ghost") empirical `dmtrKovalenko/fframes` audits:

- `rust-r3-all-pairs-segment-cross-without-sweep`: Nested triangular loop
  `for i in 0..n.len() { for j in i + 1..n.len() { ... } }` testing pairwise
  segment/edge crossings (`crossing_y`, `intersects`, `crosses`) without a
  sweep-line active set or early break.
- `rust-r3-zero-init-overwrite-vec-in-readback`: Full-frame `vec![ZERO; w * h]`
  allocation (causing mmap zero-fill + page-fault storms) paired with
  `par_chunks_mut` + software `f16::from_bits(...).to_f32()` per channel.
- `rust-r3-repeated-window-sum-without-sliding`: Sliding window `.map(|i|
  slice[i..i + k].iter().sum::<...>())` recomputing O(N * k) sums from scratch
  instead of an O(N) sliding-window or prefix-sum accumulator.
- `rust-r3-vec-extend-bytes-in-loop`: `out.extend_from_slice(&val.to_{le,be,ne}_bytes())`
  inside a nested sample/element loop instead of writing directly into a
  pre-sized slice (`chunks_exact_mut` / `bytemuck::cast_slice_mut`).
- `rust-r3-serialize-path-to-svg-per-draw`: Per-shape `draw`/`render` method
  serializing structured vector geometry via `.to_svg()` into SVG DSL strings
  only to be re-parsed back into paths on every frame.
"""

from __future__ import annotations

import re
from typing import Callable

from tree_sitter import Node

from .models import Finding
from .rule_catalog import AST_TOOL

TRIANGULAR_INNER_RE = re.compile(r"^\s*([a-zA-Z_]\w*)\s*\+\s*1\s*\.\.\s*([a-zA-Z_]\w*(?:\.\w+)*(?:\(\))?)\s*$")
CROSSING_CALL_RE = re.compile(r"\b(?:crossing_y|segment_intersect|segments_intersect|crosses|intersects_segment)\s*\(")
WINDOW_SLICE_SUM_RE = re.compile(
    r"\[\s*([a-zA-Z_]\w*)\s*\.\.\s*\1\s*\+\s*[a-zA-Z0-9_]+\s*\]\s*\.iter\s*\(\s*\)\s*\.sum(?:::<[^>]+>)?\s*\(\s*\)"
)
EXTEND_TO_BYTES_RE = re.compile(
    r"\.extend_from_slice\s*\(\s*&[a-zA-Z_]\w*\.to_(?:le|be|ne)_bytes\s*\(\s*\)\s*\)"
)
ZERO_VEC_F16_RE = re.compile(r"vec!\s*\[\s*[^;,\]]*(?:ZERO|0\.0|0u8|0f32)\s*;[^\]]+\]")


def _nt(node: Node, src: bytes) -> str:
    return src[node.start_byte : node.end_byte].decode("utf-8", errors="replace")


def analyze_r3_rules(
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

        # 1) Full-frame zero-init `vec![ZERO; w * h]` immediately overwritten with software `f16::from_bits(...).to_f32()`
        if b"vec![" in braw and b"f16::from_bits" in braw and b".to_f32()" in braw:
            if ZERO_VEC_F16_RE.search(btxt) and (b"par_chunks_mut" in braw or b"chunks_mut" in braw or b"iter_mut" in braw):
                emit(
                    "rust-r3-zero-init-overwrite-vec-in-readback",
                    "critical",
                    94,
                    fn_node,
                    fn_name,
                    f"`{fn_name}` zero-initializes a large `vec![ZERO; ...]` buffer then overwrites every pixel using software `f16::from_bits(...).to_f32()`",
                    "Reuse a persistent frame buffer (avoiding mmap zero-fill page faults) and decode `f16` via a 256 KiB `[f32; 65536]` LUT or F16C SIMD.",
                )

        # 2) Repeated O(N * k) sliding-window slice `.iter().sum()` inside `.map(|i| ...)`
        if b".iter().sum" in braw and b".map(" in braw:
            if WINDOW_SLICE_SUM_RE.search(btxt):
                emit(
                    "rust-r3-repeated-window-sum-without-sliding",
                    "high",
                    88,
                    fn_node,
                    fn_name,
                    f"Sliding window in `{fn_name}` recomputes `slice[i..i + k].iter().sum()` from scratch for every offset (`O(N * k)`)",
                    "Maintain an O(1)-per-step running window sum (`sum += slice[i + k] - slice[i]`) or a prefix-sum array.",
                )

        # 3) Per-shape `draw`/`render` serializing vector geometry into SVG string via `.to_svg()`
        if (
            b".to_svg()" in braw
            and any(tok in fn_name.lower() for tok in ("draw", "render", "paint", "emit"))
            and (b"svgr!" in braw or b"<path" in braw or b"transform" in braw)
        ):
            emit(
                "rust-r3-serialize-path-to-svg-per-draw",
                "critical",
                95,
                fn_node,
                fn_name,
                f"Per-shape `{fn_name}` serializes structured paths via `.to_svg()` into string attributes to be re-parsed on every frame",
                "Emit structured path/transform/paint commands directly to the renderer backend instead of round-tripping through SVG strings.",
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

                # 4) All-pairs segment/edge crossing without sweep-line (`for j in i + 1..edges.len()`)
                if next_depth >= 2 and nt == "for_expression":
                    val = node.child_by_field_name("value")
                    if val is not None:
                        vtxt = _nt(val, source)
                        if TRIANGULAR_INNER_RE.match(vtxt) and "break" not in btxt:
                            if CROSSING_CALL_RE.search(btxt):
                                emit(
                                    "rust-r3-all-pairs-segment-cross-without-sweep",
                                    "critical",
                                    94,
                                    node,
                                    cur_fn,
                                    f"O(E^2) all-pairs segment-crossing loop (`{vtxt.strip()}`) in `{cur_fn}` without sweep-line or spatial pruning",
                                    "Sort edges by Y-min and maintain a sweep-line active set (pruning pairs whose Y/X spans cannot overlap).",
                                )

                # 5) `out.extend_from_slice(&sample.to_{le,be,ne}_bytes())` inside nested sample loop
                if next_depth >= 2 and b".extend_from_slice(" in braw and b"_bytes()" in braw:
                    if EXTEND_TO_BYTES_RE.search(btxt):
                        if ("ext_bytes", cur_fn) not in seen:
                            seen.add(("ext_bytes", cur_fn))
                            emit(
                                "rust-r3-vec-extend-bytes-in-loop",
                                "high",
                                87,
                                node,
                                cur_fn,
                                f"Nested sample loop in `{cur_fn}` calls `.extend_from_slice(&val.to_*_bytes())` per element (per-sample length/capacity checks)",
                                "Pre-allocate exact output length and write directly via `chunks_exact_mut` or `bytemuck::cast_slice_mut`.",
                            )

            for ch in node.children:
                walk(ch, cur_fn, next_depth, in_cold)
            return

        next_cold = in_cold or is_cold_node(node, source)
        for ch in node.children:
            walk(ch, cur_fn, loop_depth, next_cold)

    walk(root, "<module>", 0, False)
    return findings
