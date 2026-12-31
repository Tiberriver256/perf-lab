"""Escalation Round 4 Python AST rules (10 rules): mined from Django, SQLAlchemy, Mypy, and Pandas."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_ARRAY_MASK_FUNCS = frozenset({"isna", "notna", "isnull", "notnull", "isnan", "isfinite", "isinf"})
_PERM_VAR_NAMES = frozenset({"sorter", "perm", "permutation", "order", "idx_order", "sort_order"})
_SEQ_ABCS = frozenset({"Sequence", "Iterable", "Collection", "MutableSequence"})
_CACHE_ATTRS = frozenset({"cache", "_cache", "memo", "_memo", "seen", "_seen"})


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


def _is_zero_const(node: ast.AST | None) -> bool:
    return isinstance(node, ast.Constant) and type(node.value) is int and node.value == 0


def _is_neg_one_const(node: ast.AST) -> bool:
    return (
        isinstance(node, ast.UnaryOp)
        and isinstance(node.op, ast.USub)
        and isinstance(node.operand, ast.Constant)
        and type(node.operand.value) is int
        and node.operand.value == 1
    )


def _isinstance_checks_type(node: ast.AST, target_names: set[str]) -> bool:
    """True if `node` is `isinstance(x, T)` where T (or tuple element) matches `target_names`."""
    if not (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "isinstance"
        and len(node.args) == 2
    ):
        return False
    t_arg = node.args[1]
    candidates = t_arg.elts if isinstance(t_arg, ast.Tuple) else [t_arg]
    for c in candidates:
        name = c.id if isinstance(c, ast.Name) else (c.attr if isinstance(c, ast.Attribute) else "")
        if name in target_names:
            return True
    return False


def check_r4_func(v: UnifiedPerfAstVisitor, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
    if v.is_cold:
        return

    # Rule 6: `def __hash__(self):` allocating `frozenset(...)` or `sorted(...)` without caching (Mypy UnionType.__hash__ 9.4x & 6.9x less RAM)
    if node.name == "__hash__":
        has_cache_attr = any(
            isinstance(sub, ast.Attribute)
            and isinstance(sub.value, ast.Name)
            and sub.value.id == "self"
            and "hash" in sub.attr.lower()
            for sub in ast.walk(node)
        )
        if not has_cache_attr:
            for sub in ast.walk(node):
                if (
                    isinstance(sub, ast.Call)
                    and isinstance(sub.func, ast.Name)
                    and sub.func.id in {"frozenset", "sorted"}
                ):
                    v.add(
                        rule="py-hash-method-alloc-frozenset",
                        severity="high",
                        score=84,
                        node=sub,
                        message=f"Calling `{sub.func.id}(...)` inside `__hash__` allocates and hashes/sorts a fresh container on every dict/set lookup.",
                        fix="Cache the computed hash on `self._hash` (for immutable objects) or hash pre-normalized immutable tuples directly.",
                    )
                    break

    # Rule 10: Method using `self.cache` / `self._cache` / `self.memo` that constructs a fresh `self.__class__(...)` (SQLAlchemy compare_inner 3,911x)
    uses_self_cache = any(
        isinstance(sub, ast.Attribute)
        and isinstance(sub.value, ast.Name)
        and sub.value.id == "self"
        and sub.attr in _CACHE_ATTRS
        for sub in ast.walk(node)
    )
    if uses_self_cache:
        for sub in ast.walk(node):
            if isinstance(sub, ast.Call) and isinstance(sub.func, ast.Attribute) and sub.func.attr == "__class__":
                if isinstance(sub.func.value, ast.Name) and sub.func.value.id == "self":
                    # Check if cache is forwarded via args/keywords
                    forwards_cache = any(
                        isinstance(inner, ast.Attribute) and inner.attr in _CACHE_ATTRS
                        for arg in list(sub.args) + [kw.value for kw in sub.keywords]
                        for inner in ast.walk(arg)
                    )
                    if not forwards_cache:
                        v.add(
                            rule="py-self-class-drops-cache-in-recursion",
                            severity="critical",
                            score=90,
                            node=sub,
                            message="Instantiating a fresh `self.__class__(...)` inside a memoized method discards `self.cache`/`self.memo`, risking O(2^D) exponential blowup on DAGs.",
                            fix="Pass the existing cache into the helper instance or reuse `self` across recursive calls.",
                        )
                        break


def check_r4_boolop(v: UnifiedPerfAstVisitor, node: ast.BoolOp) -> None:
    if v.is_cold:
        return
    # Rule 3: `isinstance(x, Sequence) and not isinstance(x, str)` missing `bytes`/`bytearray` (SQLAlchemy _deep_is_literal 4,999,216x)
    if isinstance(node.op, ast.And):
        has_seq_check = False
        excludes_str = False
        excludes_bytes = False
        for val in node.values:
            if _isinstance_checks_type(val, set(_SEQ_ABCS)):
                has_seq_check = True
            elif isinstance(val, ast.UnaryOp) and isinstance(val.op, ast.Not):
                if _isinstance_checks_type(val.operand, {"str"}):
                    excludes_str = True
                if _isinstance_checks_type(val.operand, {"bytes", "bytearray", "memoryview"}):
                    excludes_bytes = True
        if has_seq_check and excludes_str and not excludes_bytes:
            v.add(
                rule="py-sequence-isinstance-missing-bytes",
                severity="high",
                score=86,
                node=node,
                message="`isinstance(x, Sequence/Iterable) and not isinstance(x, str)` treats `bytes`/`bytearray` as element-by-element sequences, causing O(N) per-byte traversal on binary blobs.",
                fix="Exclude binary scalar types as well: `not isinstance(x, (str, bytes, bytearray))`.",
            )


def check_r4_delete(v: UnifiedPerfAstVisitor, node: ast.Delete) -> None:
    if v.is_cold or v.loop_depth == 0:
        return
    # Rule 4: `for c in cols: del df[c]` triggering K full BlockManager.idelete() rebuilds (Pandas DataFrame.set_index 1,581.7x)
    for target in node.targets:
        if (
            isinstance(target, ast.Subscript)
            and isinstance(target.value, ast.Name)
            and not isinstance(target.slice, ast.Slice)
        ):
            name = target.value.id
            if v.is_known_df(name) or (v.has_import("pandas") and name in {"df", "frame"}):
                v.add(
                    rule="py-loop-del-subscript-rebuild",
                    severity="high",
                    score=88,
                    node=node,
                    message=f"Deleting DataFrame columns one-by-one (`del {name}[col]`) inside a loop rebuilds BlockManager and copies the column Index per iteration (O(K * M)).",
                    fix=f"Batch column deletion outside the loop with `{name}.drop(columns=cols)` or a single `idelete`.",
                )
                return


def check_r4_subscript(v: UnifiedPerfAstVisitor, node: ast.Subscript) -> None:
    if v.is_cold:
        return
    # Rule 7: `re.split(pat, text)[:k]` / `pattern.split(text)[:k]` without `maxsplit` (Django TruncateWordsHTMLParser 81.9x)
    if (
        isinstance(node.slice, ast.Slice)
        and (node.slice.lower is None or _is_zero_const(node.slice.lower))
        and node.slice.upper is not None
        and node.slice.step is None
        and isinstance(node.value, ast.Call)
    ):
        call = node.value
        dotted = _dotted(call.func)
        is_re_split = dotted == "re.split" and len(call.args) == 2
        if is_re_split and not any(kw.arg == "maxsplit" for kw in call.keywords):
            v.add(
                rule="py-re-split-slice-without-maxsplit",
                severity="high",
                score=84,
                node=node,
                message="`re.split(pat, text)[:k]` without `maxsplit` scans and splits the entire string solely to take the first `k` tokens.",
                fix="Pass `maxsplit=k` to `re.split(pat, text, maxsplit=k)[:k]` (or precompile the pattern and pass `maxsplit=k`).",
            )


def check_r4_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold:
        return

    # Rule 1: `len("".join(chunks))` or `len(b"".join(chunks))` (Django HttpResponse.tell 397.8x & 303.6x less RAM)
    if (
        isinstance(node.func, ast.Name)
        and node.func.id == "len"
        and len(node.args) == 1
        and not node.keywords
        and isinstance(node.args[0], ast.Call)
        and isinstance(node.args[0].func, ast.Attribute)
        and node.args[0].func.attr == "join"
        and len(node.args[0].args) == 1
        and isinstance(node.args[0].func.value, ast.Constant)
        and node.args[0].func.value.value in {"", b""}
    ):
        v.add(
            rule="py-len-of-join",
            severity="high",
            score=88,
            node=node,
            message="`len(''.join(chunks))` / `len(b''.join(chunks))` allocates and copies the entire combined buffer solely to measure its length.",
            fix="Compute length with zero buffer allocation using `sum(map(len, chunks))`.",
        )
        return

    # Rule 2: Python built-in `any(...)`/`all(...)` on vectorized array/mask expressions (Pandas DataFrame.update 209x & read_json 187x)
    if (
        isinstance(node.func, ast.Name)
        and node.func.id in {"any", "all"}
        and len(node.args) == 1
        and not node.keywords
    ):
        arg = node.args[0]
        is_bitwise_mask = (
            (isinstance(arg, ast.BinOp) and isinstance(arg.op, (ast.BitAnd, ast.BitOr)))
            or (isinstance(arg, ast.UnaryOp) and isinstance(arg.op, ast.Invert))
        )
        is_array_pred_call = isinstance(arg, ast.Call) and (
            (isinstance(arg.func, ast.Name) and arg.func.id in _ARRAY_MASK_FUNCS)
            or (isinstance(arg.func, ast.Attribute) and arg.func.attr in _ARRAY_MASK_FUNCS)
        )
        is_array_compare = isinstance(arg, ast.Compare) and (
            (isinstance(arg.left, ast.Name) and (v.is_known_np(arg.left.id) or v.is_known_df(arg.left.id)))
            or any(
                isinstance(c, ast.Name) and (v.is_known_np(c.id) or v.is_known_df(c.id))
                for c in arg.comparators
            )
        )
        if is_bitwise_mask or is_array_pred_call or is_array_compare:
            fn = node.func.id
            v.add(
                rule="py-builtin-any-all-on-array-expr",
                severity="critical",
                score=92,
                node=node,
                message=f"Python built-in `{fn}(...)` on a NumPy/Pandas boolean array expression boxes every element into Python one-by-one (~200x slower than C reduction).",
                fix=f"Call the vectorized `.{fn}()` method (or `np.{fn}(...)`) directly on the boolean array.",
            )
            return

    # Rule 8: `np.argsort(sorter)` / `perm.argsort()` inverting a known permutation in O(N log N) (Pandas GroupBy 5 sites)
    dotted = _dotted(node.func)
    if dotted in {"np.argsort", "numpy.argsort"} and len(node.args) >= 1 and isinstance(node.args[0], ast.Name):
        if node.args[0].id.lower() in _PERM_VAR_NAMES:
            p = node.args[0].id
            v.add(
                rule="py-np-argsort-permutation-invert",
                severity="high",
                score=84,
                node=node,
                message=f"Inverting permutation `{p}` via `np.argsort({p})` runs an O(N log N) sort instead of an O(N) scatter.",
                fix=f"Invert in O(N) with `inv = np.empty_like({p}); inv[{p}] = np.arange(len({p}))`.",
            )
            return
    if (
        isinstance(node.func, ast.Attribute)
        and node.func.attr == "argsort"
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id.lower() in _PERM_VAR_NAMES
    ):
        p = node.func.value.id
        v.add(
            rule="py-np-argsort-permutation-invert",
            severity="high",
            score=84,
            node=node,
            message=f"Inverting permutation `{p}` via `{p}.argsort()` runs an O(N log N) sort instead of an O(N) scatter.",
            fix=f"Invert in O(N) with `inv = np.empty_like({p}); inv[{p}] = np.arange(len({p}))`.",
        )
        return

    # Rule 9: Nested redundant materialization `list(list(...))` / `tuple(list(...))` (SQLAlchemy ARRAY double copy 50.1x)
    if (
        isinstance(node.func, ast.Name)
        and node.func.id in {"list", "tuple"}
        and len(node.args) == 1
        and not node.keywords
        and isinstance(node.args[0], ast.Call)
        and isinstance(node.args[0].func, ast.Name)
        and node.args[0].func.id in {"list", "tuple"}
        and len(node.args[0].args) == 1
        and not node.args[0].keywords
    ):
        outer = node.func.id
        inner = node.args[0].func.id
        v.add(
            rule="py-double-list-copy-in-return",
            severity="medium",
            score=76,
            node=node,
            message=f"Nested `{outer}({inner}(...))` allocates and copies the sequence twice.",
            fix=f"Materialize directly with a single `{outer}(...)` call.",
        )
        return

    # Rule 5: `list_var.pop(mid)` non-end pop inside a loop (Pandas StringFormatter 12,794x on pop loop)
    if (
        v.loop_depth > 0
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "pop"
        and len(node.args) == 1
        and not node.keywords
        and isinstance(node.func.value, ast.Name)
        and v.is_known_list(node.func.value.id)
        and not _is_zero_const(node.args[0])
        and not _is_neg_one_const(node.args[0])
    ):
        v.add(
            rule="py-list-pop-mid-in-loop",
            severity="high",
            score=86,
            node=node,
            message=f"Calling `{node.func.value.id}.pop(idx)` at a non-tail index inside a loop shifts O(N) elements per iteration (O(N^2)).",
            fix="Avoid repeated mid-list pops; track an active range/cursor or filter in a single O(N) pass.",
        )
