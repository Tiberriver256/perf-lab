"""Waves 16-18 Python AST rules (6 rules): mined from Home Assistant, Tornado, Scrapy, Urllib3, Rich, Jinja."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_REGEX_META = set(r".^$*+?{}[]\|()")


def _dotted(node: ast.AST) -> str:
    parts: list[str] = []
    cur = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
        parts.reverse()
        return ".".join(parts)
    return ""


def check_wave16_18_subscript(v: UnifiedPerfAstVisitor, node: ast.Subscript) -> None:
    if v.is_cold:
        return
    # Wave 18 Rule 1: `s.split(sep)[0]` / `s.split(sep)[1]` without `maxsplit` -> ~33-39x slower than partition/split(sep, 1)
    if (
        isinstance(node.slice, ast.Constant)
        and type(node.slice.value) is int
        and node.slice.value in {0, 1}
        and isinstance(node.value, ast.Call)
        and isinstance(node.value.func, ast.Attribute)
        and node.value.func.attr in {"split", "rsplit"}
        and len(node.value.args) == 1
        and not any(kw.arg == "maxsplit" for kw in node.value.keywords)
    ):
        method = node.value.func.attr
        idx = node.slice.value
        v.add(
            rule="py-str-split-without-maxsplit",
            severity="high" if v.loop_depth > 0 else "medium",
            score=80 if v.loop_depth > 0 else 68,
            node=node,
            message=f"`.{method}(sep)[{idx}]` splits the entire string into all substrings solely to read index `{idx}`.",
            fix=f"Pass `maxsplit={idx + 1}` (`.{method}(sep, {idx + 1})[{idx}]`) or use `.partition(sep)[0]` (~33-39x faster on long strings).",
        )


def check_wave16_18_comprehension(
    v: UnifiedPerfAstVisitor, node: ast.ListComp | ast.SetComp | ast.DictComp | ast.GeneratorExp
) -> None:
    if v.is_cold:
        return
    # Wave 18 Rule 5: `[copy.deepcopy(x) for x in items]` inside a comprehension
    elt_nodes = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
    for root in elt_nodes:
        for sub in ast.walk(root):
            if isinstance(sub, ast.Call):
                d = _dotted(sub.func)
                if d == "copy.deepcopy" or (
                    isinstance(sub.func, ast.Name)
                    and sub.func.id == "deepcopy"
                    and v.is_imported_from("deepcopy", "copy")
                ):
                    v.add(
                        rule="py-deepcopy-in-comprehension",
                        severity="high",
                        score=84,
                        node=sub,
                        message="Calling `deepcopy(...)` inside a comprehension recursively clones every item's entire object graph.",
                        fix="Use shallow copies (`dict(x)`, `list(x)`, `dataclasses.replace(...)`) or copy only mutated fields.",
                    )
                    return


def check_wave16_18_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold:
        return

    dotted = _dotted(node.func)

    # Wave 17 Rule 4: `dict.fromkeys(keys, [])` / `{}` / `set()` -> shared mutable default bug & subtle perf trap
    if dotted == "dict.fromkeys" and len(node.args) == 2:
        default_val = node.args[1]
        if isinstance(default_val, (ast.List, ast.Dict, ast.Set)) or (
            isinstance(default_val, ast.Call)
            and isinstance(default_val.func, ast.Name)
            and default_val.func.id in {"list", "dict", "set"}
        ):
            v.add(
                rule="py-dict-fromkeys-mutable-default",
                severity="high",
                score=86,
                node=node,
                message="`dict.fromkeys(keys, []/{}/set())` binds every key to the exact same shared mutable container instance.",
                fix="Use a dict comprehension (`{k: [] for k in keys}`) or `collections.defaultdict(...)`.",
            )
            return

    if v.loop_depth == 0:
        return

    # Wave 18 Rule 2: `re.split(",", s)` plain literal regex split inside a loop
    if (
        v.has_import("re")
        and isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "re"
        and node.func.attr == "split"
        and len(node.args) == 2
        and not node.keywords
        and isinstance(node.args[0], ast.Constant)
        and isinstance(node.args[0].value, str)
        and node.args[0].value
        and not any(ch in _REGEX_META for ch in node.args[0].value)
    ):
        v.add(
            rule="py-re-split-plain-literal-in-loop",
            severity="high",
            score=82,
            node=node,
            message=f"`re.split({node.args[0].value!r}, ...)` inside a loop invokes the regex engine for a plain literal delimiter.",
            fix=f"Use `str.split({node.args[0].value!r})` (10-20x faster in CPython).",
        )
        return

    # Wave 17 Rule 3: `x.decode(...).encode(...)` or `x.encode(...).decode(...)` inside a loop
    if isinstance(node.func, ast.Attribute) and node.func.attr in {"encode", "decode"}:
        inner = node.func.value
        if (
            isinstance(inner, ast.Call)
            and isinstance(inner.func, ast.Attribute)
            and inner.func.attr in {"encode", "decode"}
            and inner.func.attr != node.func.attr
            and not node.args
            and not inner.args
            and not node.keywords
            and not inner.keywords
        ):
            v.add(
                rule="py-redundant-encode-decode-roundtrip",
                severity="high",
                score=80,
                node=node,
                message=f"Chained `.{inner.func.attr}().{node.func.attr}()` inside a loop performs two full UTF-8 codec passes per iteration.",
                fix="Operate directly on the original `str` or `bytes` without round-tripping encodings.",
            )
            return

    # Wave 16 Rule 6: Loop-invariant `sorted(outer_collection)` inside a loop (O(N * M log M))
    if (
        isinstance(node.func, ast.Name)
        and node.func.id == "sorted"
        and len(node.args) == 1
        and isinstance(node.args[0], ast.Name)
    ):
        arg_name = node.args[0].id
        if (
            arg_name not in v.active_loop_vars
            and arg_name in v.current_scope.var_decl_loop_depth
            and v.current_scope.var_decl_loop_depth[arg_name] < v.loop_depth
        ):
            # Ensure keyword args (like key=) don't reference loop variables
            kw_uses_loop = any(
                isinstance(sub, ast.Name) and sub.id in v.active_loop_vars
                for kw in node.keywords
                for sub in ast.walk(kw.value)
            )
            if not kw_uses_loop:
                v.add(
                    rule="py-loop-invariant-sorted",
                    severity="high",
                    score=84,
                    node=node,
                    message=f"Calling `sorted({arg_name})` inside a loop re-sorts the exact same outer collection on every iteration (O(N * M log M)).",
                    fix=f"Hoist `sorted_{arg_name} = sorted({arg_name})` before the loop.",
                )
