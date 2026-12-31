"""Escalation Round 5 (Grand Finale) Python AST rules (12 rules): mined from Django, SQLAlchemy, Mypy, and Pandas."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_VISITED_PARAM_NAMES = frozenset({"seen", "_seen", "visited", "_visited", "explored"})
_CONST_GROUPBY_ATTRS = frozenset({"dtype", "ndim", "name"})
_EVICT_METHOD_KEYWORDS = ("evict", "prune", "manage_size", "trim", "shrink", "expire")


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


def check_r5_func(v: UnifiedPerfAstVisitor, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
    if v.is_cold:
        return

    fn_name = node.name
    all_params = {
        a.arg for a in list(node.args.posonlyargs) + list(node.args.args) + list(node.args.kwonlyargs)
    }

    # Rule 1: Recursive function passing `seen | {x}` or `seen.union(...)` (SQLAlchemy ClauseAdapter 84,214x, O(K!))
    visited_params = all_params & _VISITED_PARAM_NAMES
    if visited_params:
        for sub in ast.walk(node):
            if not isinstance(sub, ast.Call):
                continue
            callee = (
                sub.func.id
                if isinstance(sub.func, ast.Name)
                else (sub.func.attr if isinstance(sub.func, ast.Attribute) else "")
            )
            if callee != fn_name:
                continue
            all_args = list(sub.args) + [kw.value for kw in sub.keywords]
            for arg in all_args:
                is_set_union_copy = False
                if isinstance(arg, ast.BinOp) and isinstance(arg.op, ast.BitOr):
                    if (isinstance(arg.left, ast.Name) and arg.left.id in visited_params) or (
                        isinstance(arg.right, ast.Name) and arg.right.id in visited_params
                    ):
                        is_set_union_copy = True
                elif (
                    isinstance(arg, ast.Call)
                    and isinstance(arg.func, ast.Attribute)
                    and arg.func.attr == "union"
                    and isinstance(arg.func.value, ast.Name)
                    and arg.func.value.id in visited_params
                ):
                    is_set_union_copy = True
                if is_set_union_copy:
                    v.add(
                        rule="py-branch-local-visited-union-recursion",
                        severity="critical",
                        score=94,
                        node=sub,
                        message=f"Recursive call to `{fn_name}` copies the visited set via `.union()`/`|`, turning O(V + E) graph traversal into O(K!) factorial simple-path enumeration.",
                        fix="Pass a single shared mutable `set` and mutate it in-place with `.add(node)`.",
                    )
                    break

    # Rule 9: Computed `val = fn(arg)` then accidentally re-calling `fn(arg)` in `return` (SQLAlchemy _straight_evaluate 48,029x)
    assigned_calls: dict[str, tuple[str, set[str]]] = {}
    for stmt in node.body:
        if (
            isinstance(stmt, ast.Assign)
            and len(stmt.targets) == 1
            and isinstance(stmt.targets[0], ast.Name)
            and isinstance(stmt.value, ast.Call)
            and isinstance(stmt.value.func, ast.Name)
            and len(stmt.value.args) == 1
            and isinstance(stmt.value.args[0], ast.Name)
            and not stmt.value.keywords
        ):
            call_key = f"{stmt.value.func.id}({stmt.value.args[0].id})"
            assigned_calls[call_key] = (stmt.targets[0].id, {stmt.value.args[0].id})
        elif isinstance(stmt, ast.Return) and stmt.value is not None and assigned_calls:
            for sub in ast.walk(stmt.value):
                if (
                    isinstance(sub, ast.Call)
                    and isinstance(sub.func, ast.Name)
                    and len(sub.args) == 1
                    and isinstance(sub.args[0], ast.Name)
                    and not sub.keywords
                ):
                    call_key = f"{sub.func.id}({sub.args[0].id})"
                    if call_key in assigned_calls:
                        cached_var, _ = assigned_calls[call_key]
                        v.add(
                            rule="py-duplicate-evaluated-call-in-return",
                            severity="critical",
                            score=92,
                            node=sub,
                            message=f"`{call_key}` was already evaluated into `{cached_var}` above, but is re-invoked in `return` (risking O(2^D) tree re-evaluation).",
                            fix=f"Reuse the already-computed local variable `{cached_var}` instead of calling `{call_key}` twice.",
                        )
                        break

    # Rule 10: Cache eviction method calling `sorted(self.items(), ...)` (SQLAlchemy LRUCache._manage_size 2.16x & 51.8% RAM)
    fn_lower = fn_name.lower()
    if any(kw in fn_lower for kw in _EVICT_METHOD_KEYWORDS):
        for sub in ast.walk(node):
            if (
                isinstance(sub, ast.Call)
                and isinstance(sub.func, ast.Name)
                and sub.func.id == "sorted"
                and len(sub.args) >= 1
                and isinstance(sub.args[0], ast.Call)
                and isinstance(sub.args[0].func, ast.Attribute)
                and sub.args[0].func.attr in {"items", "values", "keys"}
            ):
                v.add(
                    rule="py-lru-evict-via-sorted",
                    severity="high",
                    score=84,
                    node=sub,
                    message=f"Cache eviction in `{fn_name}` sorts all entries with `sorted(...)` in O(C log C) time.",
                    fix="Use CPython dict insertion order (pop + reinsert on access, evict `next(iter(d))`) or `collections.OrderedDict.move_to_end()` for O(1) LRU eviction.",
                )
                break


def check_r5_subscript(v: UnifiedPerfAstVisitor, node: ast.Subscript) -> None:
    if v.is_cold:
        return

    # Rule 5a: `np.arange(len(x))[slice]` materializing full range solely to slice (Pandas SparseArray 4,269x & 961x less RAM)
    if (
        isinstance(node.value, ast.Call)
        and _dotted(node.value.func) in {"np.arange", "numpy.arange"}
        and isinstance(node.slice, ast.Slice)
    ):
        v.add(
            rule="py-np-arange-slice-or-setdiff",
            severity="high",
            score=86,
            node=node,
            message="`np.arange(...)[slice]` allocates the entire 8*N-byte int64 index array solely to slice a subset.",
            fix="Compute the slice bounds directly with `slice.indices(n)` and call `np.arange(start, stop, step)`.",
        )
        return

    # Rule 12: `df.iloc[:, [i]]` or `self.iloc[:, [i]]` inside a loop (Pandas DataFrame.isin(dict) 16.4x)
    if (
        v.loop_depth > 0
        and isinstance(node.value, ast.Attribute)
        and node.value.attr == "iloc"
        and isinstance(node.slice, ast.Tuple)
        and len(node.slice.elts) == 2
        and isinstance(node.slice.elts[0], ast.Slice)
        and node.slice.elts[0].lower is None
        and node.slice.elts[0].upper is None
        and isinstance(node.slice.elts[1], ast.List)
        and len(node.slice.elts[1].elts) == 1
    ):
        v.add(
            rule="py-pandas-iloc-col-slice-in-loop",
            severity="high",
            score=84,
            node=node,
            message="Slicing a 1-column DataFrame via `.iloc[:, [i]]` inside a loop allocates a fresh DataFrame + BlockManager per column.",
            fix="Operate on underlying column arrays directly (`df._ixs(i, axis=1)` / `df[col]._values`) and assemble the result once.",
        )


def check_r5_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold:
        return

    dotted = _dotted(node.func)

    # Rule 2: `len(x.take(...))` / `len(x.copy())` / `len(sorted(x))` (Pandas Index._reindex_non_unique)
    if (
        isinstance(node.func, ast.Name)
        and node.func.id == "len"
        and len(node.args) == 1
        and not node.keywords
        and isinstance(node.args[0], ast.Call)
    ):
        inner = node.args[0]
        if isinstance(inner.func, ast.Name) and inner.func.id == "sorted":
            v.add(
                rule="py-len-of-take-or-copy",
                severity="high",
                score=86,
                node=node,
                message="`len(sorted(x))` sorts and allocates a full list in O(N log N) solely to count its length.",
                fix="Call `len(x)` directly (or `sum(1 for _ in x)` for iterators).",
            )
            return
        if isinstance(inner.func, ast.Attribute) and inner.func.attr in {"copy", "take"}:
            v.add(
                rule="py-len-of-take-or-copy",
                severity="high",
                score=86,
                node=node,
                message=f"`len(x.{inner.func.attr}(...))` materializes a full copied/reindexed object solely to measure its length.",
                fix="Read the length directly from the source or indexer (`len(x)` / `len(indexer)`).",
            )
            return

    # Rule 3: `.apply(lambda s: s.dtype)` splitting into G Series for constant metadata (Pandas SeriesGroupBy.dtype 979x)
    if (
        isinstance(node.func, ast.Attribute)
        and node.func.attr == "apply"
        and len(node.args) >= 1
        and isinstance(node.args[0], ast.Lambda)
        and len(node.args[0].args.args) == 1
    ):
        lam = node.args[0]
        param = lam.args.args[0].arg
        if (
            isinstance(lam.body, ast.Attribute)
            and isinstance(lam.body.value, ast.Name)
            and lam.body.value.id == param
            and lam.body.attr in _CONST_GROUPBY_ATTRS
        ):
            v.add(
                rule="py-groupby-apply-constant-attr",
                severity="high",
                score=86,
                node=node,
                message=f"`.apply(lambda {param}: {param}.{lam.body.attr})` splits data into per-group Series solely to return a constant attribute.",
                fix=f"Construct the output directly from the parent `.{lam.body.attr}` in O(G) without splitting groups.",
            )
            return

    # Rule 5b: `np.setdiff1d(np.arange(n), ...)` (Pandas Index.symmetric_difference 2.1x & 7.5x less RAM)
    if (
        dotted in {"np.setdiff1d", "numpy.setdiff1d"}
        and len(node.args) >= 2
        and isinstance(node.args[0], ast.Call)
        and _dotted(node.args[0].func) in {"np.arange", "numpy.arange"}
    ):
        v.add(
            rule="py-np-arange-slice-or-setdiff",
            severity="high",
            score=84,
            node=node,
            message="`np.setdiff1d(np.arange(n), excluded)` runs an O(N log N) sort over a contiguous index range.",
            fix="Use an O(N) boolean mask (`mask = np.ones(n, dtype=bool); mask[excluded] = False; np.flatnonzero(mask)`).",
        )
        return

    if v.loop_depth == 0:
        return

    # Rule 4: `result.insert(0, label, val)` 3-arg DataFrame front column insert in loop (Pandas DataFrame.shift 208x)
    if (
        isinstance(node.func, ast.Attribute)
        and node.func.attr == "insert"
        and len(node.args) >= 3
        and _is_zero_const(node.args[0])
    ):
        v.add(
            rule="py-df-insert-zero-in-loop",
            severity="critical",
            score=90,
            node=node,
            message="Calling 3-arg `df.insert(0, label, value)` inside a loop fragments BlockManager and shifts placements O(K^2).",
            fix="Collect new columns in a dict/list and combine once with `pd.concat(..., axis=1)`.",
        )
        return

    # Rule 6: `unicodedata.normalize("NFC"/"NFD", s)` inside a loop without `isascii()` check (Django Truncator.chars 457x)
    if (
        dotted == "unicodedata.normalize"
        and len(node.args) == 2
        and isinstance(node.args[0], ast.Constant)
        and node.args[0].value in {"NFC", "NFD"}
    ):
        fn_node = v.current_scope.fn_node
        has_isascii = fn_node is not None and any(
            isinstance(sub, ast.Attribute) and sub.attr == "isascii" for sub in ast.walk(fn_node)
        )
        if not has_isascii:
            v.add(
                rule="py-unicodedata-normalize-unguarded-ascii",
                severity="medium",
                score=76,
                node=node,
                message=f"Calling `unicodedata.normalize({node.args[0].value!r}, s)` inside a loop without an `s.isascii()` guard normalizes pure-ASCII text unnecessarily.",
                fix=f"Fast-path ASCII inputs (`s if s.isascii() else unicodedata.normalize({node.args[0].value!r}, s)`).",
            )
            return

    # Rule 7: `pickle.loads(zlib.decompress(...))` or `zlib.compress(pickle.dumps(...))` in a loop (Django FileBasedCache.touch 147x)
    if (
        dotted == "pickle.loads"
        and len(node.args) >= 1
        and isinstance(node.args[0], ast.Call)
        and _dotted(node.args[0].func) == "zlib.decompress"
    ) or (
        dotted == "zlib.compress"
        and len(node.args) >= 1
        and isinstance(node.args[0], ast.Call)
        and _dotted(node.args[0].func) == "pickle.dumps"
    ):
        v.add(
            rule="py-pickle-zlib-roundtrip-in-loop",
            severity="high",
            score=84,
            node=node,
            message="Running `zlib` + `pickle` (de)compression/(de)serialization inside a loop burns CPU & peak heap per entry.",
            fix="Avoid decoding/re-encoding the full payload when only metadata/headers change, or batch records before compressing.",
        )
        return

    # Rule 8: Instantiating `email.message.Message()` inside a loop (Django parse_header_parameters 5.6x)
    if dotted in {"email.message.Message", "Message"} and v.has_import("email"):
        v.add(
            rule="py-email-message-in-loop",
            severity="high",
            score=82,
            node=node,
            message="Instantiating `email.message.Message()` inside a loop pays heavy MIME parser object overhead per header.",
            fix="Use a lightweight header/parameter parser for simple `;`-delimited tokens and fall back to `email.message.Message` only for RFC-2231 edge cases.",
        )
        return

    # Rule 11: `CONST_ALPHABET.index(ch)` inside a loop (Django CSRF _unmask_cipher_token 3.1x)
    if (
        isinstance(node.func, ast.Attribute)
        and node.func.attr == "index"
        and len(node.args) == 1
        and not node.keywords
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id.isupper()
        and len(node.func.value.id) >= 4
    ):
        const_name = node.func.value.id
        v.add(
            rule="py-str-index-in-loop-charset",
            severity="high",
            score=82,
            node=node,
            message=f"Calling `{const_name}.index(...)` inside a loop linearly scans the constant table on every element.",
            fix=f"Precompute a lookup table `{const_name}_INDEX = {{c: i for i, c in enumerate({const_name})}}` (or byte LUT) at module level for O(1) lookup.",
        )
