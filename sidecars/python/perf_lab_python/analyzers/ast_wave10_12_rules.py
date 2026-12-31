"""Waves 10-12 Python AST rules (6 rules): mined from Pandas, Polars, NumPy, SciPy, Dask, Celery."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_RE_DYNAMIC_METHODS = frozenset({"match", "search", "sub", "subn", "findall", "finditer", "split", "fullmatch"})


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


def check_wave10_12_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold or v.loop_depth == 0:
        return

    # Wave 11 Rule 2: `eval(...)` or `exec(...)` inside a loop
    if isinstance(node.func, ast.Name) and node.func.id in {"eval", "exec"}:
        v.add(
            rule="py-eval-in-loop",
            severity="critical",
            score=94,
            node=node,
            message=f"Calling `{node.func.id}(...)` inside a loop invokes the Python parser and compiler on every iteration.",
            fix="Replace dynamic evaluation with direct dict lookup, `ast.literal_eval`, or compile once outside the loop.",
        )
        return

    if not isinstance(node.func, ast.Attribute):
        return

    dotted = _dotted(node.func)

    # Wave 11 Rule 5: `np.isin(a, b)` inside a loop (sorts/hashes `b` on every iteration)
    if v.has_import("numpy") and dotted in {"np.isin", "numpy.isin", "np.in1d", "numpy.in1d"}:
        v.add(
            rule="py-np-isin-in-loop",
            severity="high",
            score=84,
            node=node,
            message=f"Calling `{dotted}(...)` inside a loop sorts or hashes the lookup array on every iteration.",
            fix="Maintain a boolean mask array (`mask[idx] = True`) or Python `set` outside the loop for O(1) lookups.",
        )
        return

    # Wave 10 Rule 6: `re.search(f"...", text)` (f-string / dynamic pattern) inside a loop
    if (
        v.has_import("re")
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "re"
        and node.func.attr in _RE_DYNAMIC_METHODS
        and node.args
        and isinstance(node.args[0], ast.JoinedStr)
    ):
        v.add(
            rule="py-re-fstring-in-loop",
            severity="high",
            score=84,
            node=node,
            message=f"`re.{node.func.attr}(f'...', ...)` inside a loop compiles a fresh dynamic regex on every iteration and thrashes `re._cache`.",
            fix="Combine patterns into one pre-compiled regex (`'|'.join(...)`) or hoist/cache compiled patterns outside the loop.",
        )
        return


def check_wave10_12_subscript(v: UnifiedPerfAstVisitor, node: ast.Subscript) -> None:
    if v.is_cold or v.loop_depth == 0:
        return

    # Wave 10 Rule 3: `df.iloc[i]` inside a `for i in range(...)` loop -> boxes every row into a pandas Series
    if (
        v.has_import("pandas")
        and isinstance(node.value, ast.Attribute)
        and node.value.attr == "iloc"
        and isinstance(node.value.value, ast.Name)
        and (v.is_known_df(node.value.value.id) or node.value.value.id in {"df", "frame"})
        and isinstance(node.slice, ast.Name)
        and node.slice.id in v.active_range_loop_vars
    ):
        v.add(
            rule="py-pandas-iloc-loop-access",
            severity="critical",
            score=90,
            node=node,
            message=f"`{node.value.value.id}.iloc[{node.slice.id}]` inside a `range()` loop boxes every row into a new `pandas.Series` (100x-1000x slower than vectorization).",
            fix="Vectorize column operations or extract underlying NumPy arrays (`.to_numpy()`) / `itertuples(index=False)`.",
        )
        return


def check_wave10_12_if(v: UnifiedPerfAstVisitor, node: ast.If) -> None:
    if v.is_cold or v.loop_depth == 0:
        return

    # Wave 10 Rule 4: `if x in lst: ... lst.index(x)` inside a loop -> double O(N) linear scan
    if (
        isinstance(node.test, ast.Compare)
        and len(node.test.ops) == 1
        and isinstance(node.test.ops[0], ast.In)
        and len(node.test.comparators) == 1
        and isinstance(node.test.comparators[0], ast.Name)
    ):
        seq_name = node.test.comparators[0].id
        if not v.is_known_non_list(seq_name):
            for stmt in node.body:
                for sub in ast.walk(stmt):
                    if (
                        isinstance(sub, ast.Call)
                        and isinstance(sub.func, ast.Attribute)
                        and sub.func.attr == "index"
                        and isinstance(sub.func.value, ast.Name)
                        and sub.func.value.id == seq_name
                    ):
                        v.add(
                            rule="py-list-in-then-index",
                            severity="high",
                            score=86,
                            node=sub,
                            message=f"Checking `in {seq_name}` then calling `{seq_name}.index(...)` inside a loop performs two O(N) linear scans per hit.",
                            fix=f"Build an index dict `pos = {{val: i for i, val in enumerate({seq_name})}}` once before the loop and use `pos.get(...)`.",
                        )
                        return


def check_wave10_12_assign(v: UnifiedPerfAstVisitor, node: ast.Assign) -> None:
    if v.is_cold or v.loop_depth == 0:
        return

    # Wave 11 Rule 1: Eager dispatch dict literal containing 2+ function/method calls built inside a loop
    # e.g. `handlers = {'a': compute_a(), 'b': compute_b()}` -> evaluates every branch on every iteration!
    if isinstance(node.value, ast.Dict) and len(node.value.values) >= 3:
        call_values = [
            val for val in node.value.values
            if isinstance(val, ast.Call) and not (isinstance(val.func, ast.Name) and val.func.id in {"int", "str", "float", "bool", "list", "dict", "set", "tuple"})
        ]
        # Require at least 2 non-trivial calls AND at least one nested call or attribute call (like xp.asarray(...))
        has_heavy_call = any(
            isinstance(c.func, ast.Attribute) and any(isinstance(a, ast.Call) for a in c.args)
            or (isinstance(c.func, ast.Attribute) and c.func.attr in {"asarray", "array", "zeros", "ones", "compile", "deepcopy", "loads", "dumps", "read_text", "read_bytes"})
            for c in call_values
        )
        if len(call_values) >= 2 and has_heavy_call:
            v.add(
                rule="py-dict-dispatch-with-eager-calls-in-loop",
                severity="high",
                score=82,
                node=node,
                message="Building a dispatch `dict` with eager function-call values inside a loop executes every branch's call even for unselected keys.",
                fix="Use `if`/`elif` or map keys to callables/lambdas so only the selected branch executes.",
            )
