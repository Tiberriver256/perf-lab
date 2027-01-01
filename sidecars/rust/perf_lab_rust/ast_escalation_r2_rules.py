"""Round 2 escalating-ladder generic Rust AST performance rules.

Extracted from Round 2 ("Race Your Ghost") empirical `dmtrKovalenko/fframes` audits:

- `rust-r2-par-chunks-per-pixel-transcendental`: `par_chunks_mut(4)` / per-pixel
  Rayon chunking combined with per-channel `.powf()` / `.log2()` / `.round()` on
  `u8` pixel output instead of row-sized chunks + L1-resident LUTs.
- `rust-r2-2d-stencil-bilinear-samples`: >= 4 bilinear `.sample(u ± du, v ± dv)`
  calls on a Cartesian 2D grid inside a pixel loop instead of separable 1D
  horizontal + vertical passes with hoisted 1D tap tables.
- `rust-r2-rem-euclid-or-mod-in-pixel-loop`: `rem_euclid(...)` integer division
  inside a deeply nested 2D/4D image/mip/texture resampling loop where interior
  coordinates never wrap or power-of-two dimensions can use bitmasks.
- `rust-r2-duplicate-resampler-phase-call`: Adjacent stereo resampling calls
  passing the exact same fractional position to the same resampler for `left` and
  `right` channels instead of a fused `sample_stereo` pass.
- `rust-r2-per-block-vec-alloc-in-dsp`: Non-escaping `vec![0.; len]` inside a
  `&mut self` streaming/block audio method (`render`, `process`, `mix`, `decode`)
  OR a window-function loop computing `cos`/`cosf` into a freshly allocated `Vec`.
"""

from __future__ import annotations

import re
from typing import Callable

from tree_sitter import Node

from .models import Finding
from .rule_catalog import AST_TOOL

PAR_CHUNKS_PIXEL_RE = re.compile(r"\.par_chunks(?:_exact)?_mut\s*\(\s*[34]\s*\)")
BILINEAR_STENCIL_RE = re.compile(r"\b([a-zA-Z_]\w*)\.sample\s*\([^)]*[+-]\s*d[uvxy]")
REM_EUCLID_RE = re.compile(r"\.rem_euclid\s*\(")
DUP_STEREO_SAMPLE_RE = re.compile(
    r"\b([a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\s*\(\s*([^,()]+,\s*)?(?:self\.)?left\s*,\s*([a-zA-Z_]\w*)\s*\)"
)
VEC_ZERO_BLOCK_RE = re.compile(r"\blet\s+mut\s+([a-zA-Z_]\w*)\s*=\s*vec!\s*\[\s*0(?:\.0?|\.0?f(?:32|64))?\s*;\s*([a-zA-Z_]\w*)\s*\]")
COS_WINDOW_LOOP_RE = re.compile(r"\bcosf?\s*\([^)]*PI[^)]*\)")
STREAM_METHOD_NAMES = {"render", "process", "mix", "mix_raw", "decode", "apply", "synthesize"}


def _nt(node: Node, src: bytes) -> str:
    return src[node.start_byte : node.end_byte].decode("utf-8", errors="replace")


def analyze_r2_rules(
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
        fraw = source[fn_node.start_byte : fn_node.end_byte]
        braw = source[body.start_byte : body.end_byte]
        btxt = braw.decode("utf-8", errors="replace")

        # 1) Per-pixel `par_chunks_mut(4)` with transcendentals/rounding onto `u8` pixels
        if b"par_chunks" in braw and PAR_CHUNKS_PIXEL_RE.search(btxt):
            if b"as u8" in braw and (
                b".round()" in braw or b".powf(" in braw or b".log2()" in braw or b"linear_to_srgb" in braw
            ):
                emit(
                    "rust-r2-par-chunks-per-pixel-transcendental",
                    "high",
                    91,
                    fn_node,
                    fn_name,
                    f"Per-pixel `par_chunks_mut(4)` in `{fn_name}` schedules millions of 4-byte Rayon items and invokes per-channel transcendentals/rounding",
                    "Parallelize over row-sized chunks (`width * 4`), replace `powf`/`log2` with L1-resident LUTs, and use `(v + 0.5) as u8` rounding.",
                )

        # 2) Duplicate stereo resampling call passing identical position to `left` and `right`
        fn_sig = fraw[:260].decode("utf-8", errors="replace")
        is_comparator_fn = (
            "-> Ordering" in fn_sig
            or "-> std::cmp::Ordering" in fn_sig
            or "-> cmp::Ordering" in fn_sig
            or fn_name.startswith("compare_")
            or fn_name.startswith("cmp_")
        )
        is_audio_resampler_ctx = any(
            tok in (fn_name + " " + btxt).lower()
            for tok in ("resample", "sample", "interp", "fir", "sinc", "stereo", "phase", "audio", "pcm")
        )
        if not is_comparator_fn and is_audio_resampler_ctx and b"left" in braw and b"right" in braw:
            for m in DUP_STEREO_SAMPLE_RE.finditer(btxt):
                callee, prefix, pos_var = m.group(1), m.group(2) or "", m.group(3)
                if any(tok in callee.lower() for tok in ("name", "label", "cmp", "compare", "sort", "key")):
                    continue
                right_pat = (
                    rf"\b{re.escape(callee)}\s*\(\s*{re.escape(prefix)}(?:self\.)?right\s*,\s*{re.escape(pos_var)}\s*\)"
                )
                if re.search(right_pat, btxt):
                    emit(
                        "rust-r2-duplicate-resampler-phase-call",
                        "high",
                        88,
                        fn_node,
                        fn_name,
                        f"`{callee}(..., {pos_var})` is called separately for `left` and `right` with identical phase `{pos_var}`",
                        f"Fuse into a stereo helper (`{callee}_stereo`) so phase calculation, floor/fraction, and FIR coefficient lookups run once for both channels.",
                    )
                    break

        # 3) Non-escaping `vec![0.; len]` inside a `&mut self` streaming/block audio method
        if (
            fn_name.lower() in STREAM_METHOD_NAMES
            and b"&mut self" in fraw[:220]
            and b"vec![" in braw
        ):
            allocs: list[str] = []
            stack = [body]
            while stack:
                cur_n = stack.pop()
                if cur_n.type == "let_declaration":
                    stxt = _nt(cur_n, source)
                    m = VEC_ZERO_BLOCK_RE.search(stxt)
                    if m and not ident_escapes_loop(m.group(1), body, cur_n, source):
                        allocs.append(m.group(1))
                    continue
                if cur_n.type not in {"closure_expression", "function_item"}:
                    stack.extend(cur_n.children)
            if len(allocs) >= 2:
                emit(
                    "rust-r2-per-block-vec-alloc-in-dsp",
                    "critical",
                    92,
                    fn_node,
                    fn_name,
                    f"Streaming `&mut self` method `{fn_name}` allocates {len(allocs)} throwaway scratch `Vec`s (`{', '.join(allocs[:3])}`) on every block call",
                    "Store reusable scratch `Vec` fields on `self` (resize on demand) to eliminate all per-block real-time heap allocations.",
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

                # 4) >= 4 Cartesian bilinear `.sample(u ± du, v ± dv)` calls inside pixel loop
                if b".sample(" in braw:
                    stencil_hits = BILINEAR_STENCIL_RE.findall(btxt)
                    if len(stencil_hits) >= 4:
                        emit(
                            "rust-r2-2d-stencil-bilinear-samples",
                            "critical",
                            93,
                            node,
                            cur_fn,
                            f"Pixel loop in `{cur_fn}` issues {len(stencil_hits)} offset bilinear `.sample()` calls per pixel on a regular 2D stencil",
                            "Factor the rank-1 2D stencil into separable 1D horizontal + vertical passes with precomputed 1D tap tables.",
                        )

                # 5) `rem_euclid(...)` inside nested >= 3-deep image/mip resampling loop
                if next_depth >= 3 and b".rem_euclid(" in braw and REM_EUCLID_RE.search(btxt):
                    if ("rem_euclid_fn", cur_fn) not in seen:
                        seen.add(("rem_euclid_fn", cur_fn))
                        emit(
                            "rust-r2-rem-euclid-or-mod-in-pixel-loop",
                            "high",
                            90,
                            node,
                            cur_fn,
                            f"Signed integer division `.rem_euclid(...)` executes inside depth-{next_depth} spatial resampling loop in `{cur_fn}`",
                            "Peel border pixels or use separable 1D passes (and power-of-two bitmasks `& (w - 1)`) to eliminate per-tap integer divisions.",
                        )

                # 6) Window-function loop computing `cos`/`cosf(2*PI*i/len)` and pushing into a fresh `Vec`
                if (
                    b"PI" in braw
                    and (b"cosf(" in braw or b".cos()" in braw)
                    and b".push(" in braw
                    and COS_WINDOW_LOOP_RE.search(btxt)
                    and "window" in cur_fn.lower()
                ):
                    emit(
                        "rust-r2-per-block-vec-alloc-in-dsp",
                        "high",
                        90,
                        node,
                        cur_fn,
                        f"Window function `{cur_fn}` recomputes `cos(2*PI*i/N)` and allocates a fresh `Vec` on every FFT/frame call",
                        "Precompute static/const window LUTs for fixed FFT sizes and multiply in-place without allocating.",
                    )

            for ch in node.children:
                walk(ch, cur_fn, next_depth, in_cold)
            return

        next_cold = in_cold or is_cold_node(node, source)
        for ch in node.children:
            walk(ch, cur_fn, loop_depth, next_cold)

    walk(root, "<module>", 0, False)
    return findings
