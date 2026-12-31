"""Escalation Round 2 Python AST rules (10 rules): mined from Django, SQLAlchemy, Mypy, and Pandas."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_VISITED_NAMES = frozenset({"seen", "visited", "explored", "processed", "checked"})
_CHEAP_ZERO_ARG_CTORS = frozenset({"list", "dict", "set", "tuple", "frozenset", "int", "float", "str", "bytes", "bool"})
_LAZY_ITER_CALLS = frozenset({"enumerate", "zip", "map", "filter", "reversed"})
_LAZY_ITER_METHODS = frozenset({"items", "values", "keys"})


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


def check_r2_func(v: UnifiedPerfAstVisitor, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
    if v.is_cold:
        return
    # Rule 6: Write-only BFS/DFS `seen` / `visited` set (Mypy is_transitive_scc_dep 62.8x)
    # Find local vars initialized to set()/{...} with a visited/seen name
    init_nodes: dict[str, ast.AST] = {}
    mutated_in_loop: set[str] = set()
    read_vars: set[str] = set()

    def scan_body(stmts: list[ast.stmt], in_loop: bool) -> None:
        for stmt in stmts:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                continue
            if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
                tname = stmt.targets[0].id
                if tname in _VISITED_NAMES:
                    if isinstance(stmt.value, ast.Set) or (
                        isinstance(stmt.value, ast.Call)
                        and isinstance(stmt.value.func, ast.Name)
                        and stmt.value.func.id == "set"
                    ):
                        init_nodes[tname] = stmt
            elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.value is not None:
                tname = stmt.target.id
                if tname in _VISITED_NAMES:
                    if isinstance(stmt.value, ast.Set) or (
                        isinstance(stmt.value, ast.Call)
                        and isinstance(stmt.value.func, ast.Name)
                        and stmt.value.func.id == "set"
                    ):
                        init_nodes[tname] = stmt

            if isinstance(stmt, (ast.For, ast.AsyncFor, ast.While)):
                # Walk test/iter for reads
                if isinstance(stmt, ast.While):
                    _collect_reads(stmt.test)
                else:
                    _collect_reads(stmt.iter)
                scan_body(stmt.body, True)
                scan_body(stmt.orelse, in_loop)
                continue

            if isinstance(stmt, ast.If):
                _collect_reads(stmt.test)
                scan_body(stmt.body, in_loop)
                scan_body(stmt.orelse, in_loop)
                continue

            if isinstance(stmt, ast.Try):
                scan_body(stmt.body, in_loop)
                for h in stmt.handlers:
                    scan_body(h.body, in_loop)
                scan_body(stmt.orelse, in_loop)
                scan_body(stmt.finalbody, in_loop)
                continue

            if isinstance(stmt, (ast.With, ast.AsyncWith)):
                for item in stmt.items:
                    _collect_reads(item.context_expr)
                scan_body(stmt.body, in_loop)
                continue

            # Check if statement is purely `seen.add(...)` or `seen.update(...)`
            if (
                isinstance(stmt, ast.Expr)
                and isinstance(stmt.value, ast.Call)
                and isinstance(stmt.value.func, ast.Attribute)
                and isinstance(stmt.value.func.value, ast.Name)
                and stmt.value.func.value.id in _VISITED_NAMES
                and stmt.value.func.attr in {"add", "update"}
            ):
                if in_loop:
                    mutated_in_loop.add(stmt.value.func.value.id)
                for a in stmt.value.args:
                    _collect_reads(a)
                for kw in stmt.value.keywords:
                    _collect_reads(kw.value)
                continue

            _collect_reads(stmt)

    def _collect_reads(expr: ast.AST) -> None:
        for sub in ast.walk(expr):
            if isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Load):
                if sub.id in _VISITED_NAMES:
                    read_vars.add(sub.id)

    scan_body(node.body, False)
    for var_name, init_node in init_nodes.items():
        if var_name in mutated_in_loop and var_name not in read_vars:
            v.add(
                rule="py-write-only-visited-set",
                severity="critical",
                score=94,
                node=init_node,
                message=f"Set `{var_name}` is populated inside a loop via `.add()`/`.update()` but never read or checked for membership, causing redundant graph/BFS re-expansion.",
                fix=f"Check `if item in {var_name}: continue` (or subtract `{var_name}` from the frontier) before expanding neighbors.",
            )


def check_r2_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold:
        return

    dotted = _dotted(node.func)

    # Rule 1: `functools.reduce(lambda x, y: x and y, ...)` / `or` (Pandas ExcelFormatter 10,282x)
    if (dotted == "functools.reduce" or (isinstance(node.func, ast.Name) and node.func.id == "reduce" and v.is_imported_from("reduce", "functools"))) and len(node.args) >= 2:
        fn_arg = node.args[0]
        if isinstance(fn_arg, ast.Lambda) and len(fn_arg.args.args) == 2 and isinstance(fn_arg.body, ast.BoolOp):
            if isinstance(fn_arg.body.op, (ast.And, ast.Or)):
                builtin_alt = "all(...)" if isinstance(fn_arg.body.op, ast.And) else "any(...)"
                v.add(
                    rule="py-reduce-logical-and-or",
                    severity="high",
                    score=86,
                    node=node,
                    message="Using `functools.reduce(lambda a, b: a and/or b, ...)` never short-circuits and incurs a Python lambda call per element.",
                    fix=f"Replace with short-circuiting C-level `{builtin_alt}`.",
                )
                return

    if v.loop_depth == 0:
        return

    # Rule 2: `seq.count(x)` inside a loop (Pandas melt 1,409x, _make_unique_kwarg_list 266x, StataWriter 55x)
    if (
        isinstance(node.func, ast.Attribute)
        and node.func.attr == "count"
        and len(node.args) == 1
        and not node.keywords
        and isinstance(node.func.value, ast.Name)
        and not v.is_known_str(node.func.value.id)
        and node.func.value.id not in v.active_loop_vars
    ):
        v.add(
            rule="py-list-count-in-loop",
            severity="high",
            score=88,
            node=node,
            message=f"Calling `{node.func.value.id}.count(...)` inside a loop performs an O(N) linear scan on every iteration (O(N^2)).",
            fix=f"Precompute `collections.Counter({node.func.value.id})` or a `set` before the loop for O(1) lookups.",
        )
        return

    # Rule 5: `d.get(k, expensive_call(...))` inside a loop (Django Serializer.handle_m2m_field 16.8x)
    if (
        isinstance(node.func, ast.Attribute)
        and node.func.attr == "get"
        and len(node.args) == 2
        and not node.keywords
        and isinstance(node.args[1], ast.Call)
    ):
        default_call = node.args[1]
        is_cheap_zero_arg = (
            isinstance(default_call.func, ast.Name)
            and default_call.func.id in _CHEAP_ZERO_ARG_CTORS
            and not default_call.args
            and not default_call.keywords
        )
        if not is_cheap_zero_arg:
            v.add(
                rule="py-dict-get-eager-call-default",
                severity="high",
                score=84,
                node=node,
                message="Passing a function/method call as the default argument to `dict.get(key, call(...))` inside a loop evaluates `call(...)` eagerly on every cache hit.",
                fix="Check `if key in d: val = d[key]` (or `try: val = d[key] except KeyError:`) so the fallback only runs on misses.",
            )


def check_r2_comprehension(
    v: UnifiedPerfAstVisitor, node: ast.ListComp | ast.SetComp | ast.DictComp | ast.GeneratorExp
) -> None:
    if v.is_cold:
        return
    # Rule 2 inside comprehensions: `[x for x in seq if seq.count(x) > 1]` (Pandas melt 1,409x)
    bound_vars: set[str] = set()
    for gen in node.generators:
        for sub in ast.walk(gen.target):
            if isinstance(sub, ast.Name):
                bound_vars.add(sub.id)
    roots: list[ast.AST] = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
    for gen in node.generators:
        roots.extend(gen.ifs)
    for root in roots:
        for sub in ast.walk(root):
            if (
                isinstance(sub, ast.Call)
                and isinstance(sub.func, ast.Attribute)
                and sub.func.attr == "count"
                and len(sub.args) == 1
                and not sub.keywords
                and isinstance(sub.func.value, ast.Name)
                and sub.func.value.id not in bound_vars
                and not v.is_known_str(sub.func.value.id)
                and v.loop_depth == 0
            ):
                v.add(
                    rule="py-list-count-in-loop",
                    severity="high",
                    score=88,
                    node=sub,
                    message=f"Calling `{sub.func.value.id}.count(...)` inside a comprehension performs an O(N) linear scan per element (O(N^2)).",
                    fix=f"Precompute `collections.Counter({sub.func.value.id})` before the comprehension for O(1) lookups.",
                )
                return


def check_r2_subscript(v: UnifiedPerfAstVisitor, node: ast.Subscript) -> None:
    if v.is_cold:
        return
    if not isinstance(node.slice, ast.Slice):
        return
    if node.slice.upper is None or node.slice.step is not None:
        return
    if node.slice.lower is not None and not _is_zero_const(node.slice.lower):
        return

    # Rule 3: `list(seq.items())[:k]` / `tuple(enumerate(...))[:k]` (Pandas _pprint_dict 697x & 3,801x less mem)
    if (
        isinstance(node.value, ast.Call)
        and isinstance(node.value.func, ast.Name)
        and node.value.func.id in {"list", "tuple"}
        and len(node.value.args) == 1
        and not node.value.keywords
    ):
        inner = node.value.args[0]
        is_lazy = isinstance(inner, ast.GeneratorExp) or (
            isinstance(inner, ast.Call)
            and (
                (isinstance(inner.func, ast.Name) and inner.func.id in _LAZY_ITER_CALLS)
                or (isinstance(inner.func, ast.Attribute) and inner.func.attr in _LAZY_ITER_METHODS)
            )
        )
        if is_lazy:
            ctor = node.value.func.id
            v.add(
                rule="py-list-materialize-before-slice",
                severity="high",
                score=86,
                node=node,
                message=f"`{ctor}(...)[:k]` eagerly materializes the entire iterable into memory solely to keep a bounded prefix slice.",
                fix=f"Use `{ctor}(itertools.islice(..., k))` to consume only the first `k` items in O(k) time and memory.",
            )
            return

    # Rule 4: `s.split()[:k]` / `s.split(sep)[:k]` without `maxsplit` (Django Truncator._text_words 44.7x & 6.1x less RAM)
    if (
        isinstance(node.value, ast.Call)
        and isinstance(node.value.func, ast.Attribute)
        and node.value.func.attr == "split"
        and len(node.value.args) <= 1
        and not any(kw.arg == "maxsplit" for kw in node.value.keywords)
    ):
        v.add(
            rule="py-str-split-slice-without-maxsplit",
            severity="high" if v.loop_depth > 0 else "medium",
            score=82 if v.loop_depth > 0 else 74,
            node=node,
            message="`.split()[:k]` without `maxsplit` tokenizes the entire string into every substring solely to slice the first `k` tokens.",
            fix="Pass `maxsplit=k` (e.g., `s.split(None, k)[:k]` or `s.split(sep, k)[:k]`) to stop scanning after `k` tokens.",
        )


def check_r2_delete(v: UnifiedPerfAstVisitor, node: ast.Delete) -> None:
    if v.is_cold or v.loop_depth == 0:
        return
    for target in node.targets:
        if not isinstance(target, ast.Subscript):
            continue
        # Rule 7a: `del seq[0]` or `del seq[:k]` / `del seq[0:k]` inside a loop (Mypy mro.py 61.6x)
        if _is_zero_const(target.slice) or (
            isinstance(target.slice, ast.Slice)
            and (target.slice.lower is None or _is_zero_const(target.slice.lower))
            and target.slice.upper is not None
            and target.slice.step is None
        ):
            if isinstance(target.value, ast.Name) and not v.is_known_dict(target.value.id):
                v.add(
                    rule="py-front-slice-delete-in-loop",
                    severity="critical",
                    score=90,
                    node=node,
                    message=f"Deleting from the front of `{target.value.id}` (`del {target.value.id}[0]` / `del {target.value.id}[:k]`) inside a loop shifts all remaining elements per step (O(N^2)).",
                    fix="Use `collections.deque.popleft()` or an integer offset cursor (`range(0, len(seq), k)`).",
                )
                return

        # Rule 8: `del list_var[idx]` inside nested loops (Mypy mypyc/sametype.py 948.6x)
        if (
            v.loop_depth >= 2
            and isinstance(target.value, ast.Name)
            and v.is_known_list(target.value.id)
            and not isinstance(target.slice, ast.Slice)
        ):
            v.add(
                rule="py-nested-loop-del-by-index",
                severity="high",
                score=86,
                node=node,
                message=f"`del {target.value.id}[idx]` inside nested loops shifts tail elements O(N) on every match (O(N^2)-O(N^3)).",
                fix="Use a `set`/`Counter` for O(1) unordered matching or mark slots / swap-with-last before popping.",
            )
            return


def check_r2_assign(v: UnifiedPerfAstVisitor, node: ast.Assign) -> None:
    if v.is_cold or v.loop_depth == 0:
        return
    # Rule 7b: `batches[0:batch_size] = []` / `seq[:k] = []` inside a loop (SQLAlchemy _deliver_insertmanyvalues_batches 5.77x)
    if isinstance(node.value, ast.List) and len(node.value.elts) == 0:
        for target in node.targets:
            if (
                isinstance(target, ast.Subscript)
                and isinstance(target.value, ast.Name)
                and isinstance(target.slice, ast.Slice)
                and (target.slice.lower is None or _is_zero_const(target.slice.lower))
                and target.slice.upper is not None
                and target.slice.step is None
            ):
                v.add(
                    rule="py-front-slice-delete-in-loop",
                    severity="critical",
                    score=90,
                    node=node,
                    message=f"Front-slice deletion `{target.value.id}[:k] = []` inside a loop shifts all remaining elements left per batch (O(N^2 / k)).",
                    fix=f"Iterate offsets with `for i in range(0, len({target.value.id}), k):` instead of mutating the front of the list.",
                )
                return


def check_r2_expr(v: UnifiedPerfAstVisitor, node: ast.Expr) -> None:
    if v.is_cold:
        return
    # Rule 9: Discarded `re.sub(...)` / `pattern.sub(...)` called solely for callback side effects (SQLAlchemy TextClause.__init__ 42.2x)
    if isinstance(node.value, ast.Call):
        call = node.value
        dotted = _dotted(call.func)
        if (dotted == "re.sub" and len(call.args) >= 3) or (
            isinstance(call.func, ast.Attribute)
            and call.func.attr == "sub"
            and len(call.args) >= 2
            and v.has_import("re")
        ):
            v.add(
                rule="py-noop-regex-sub-identity",
                severity="high",
                score=84,
                node=call,
                message="Calling regex `.sub(...)` as a standalone statement (discarding its returned string) builds and copies the entire substituted string needlessly.",
                fix="Iterate matches with `for m in pattern.finditer(text):` to run side effects with zero output string allocation.",
            )


def check_r2_loop_body(v: UnifiedPerfAstVisitor, node: ast.For | ast.AsyncFor | ast.While) -> None:
    if v.is_cold:
        return
    # Rule 10: `outer_container.clear()` + full repopulation loop inside a loop (SQLAlchemy DedupeColumnCollection 89x, Mypy cleanup_cfg 35x)
    cleared_vars: dict[str, ast.AST] = {}
    for stmt in node.body:
        if (
            isinstance(stmt, ast.Expr)
            and isinstance(stmt.value, ast.Call)
            and isinstance(stmt.value.func, ast.Attribute)
            and stmt.value.func.attr == "clear"
            and not stmt.value.args
            and isinstance(stmt.value.func.value, ast.Name)
        ):
            name = stmt.value.func.value.id
            if (
                name in v.current_scope.var_decl_loop_depth
                and v.current_scope.var_decl_loop_depth[name] <= v.loop_depth
            ):
                cleared_vars[name] = stmt.value
        elif cleared_vars and isinstance(stmt, ast.For):
            # Check if this inner `for` loop repopulates one of the cleared containers
            for sub in ast.walk(stmt):
                target_name: str | None = None
                if (
                    isinstance(sub, ast.Call)
                    and isinstance(sub.func, ast.Attribute)
                    and sub.func.attr in {"append", "add", "update", "extend"}
                    and isinstance(sub.func.value, ast.Name)
                ):
                    target_name = sub.func.value.id
                elif (
                    isinstance(sub, ast.Assign)
                    and len(sub.targets) == 1
                    and isinstance(sub.targets[0], ast.Subscript)
                    and isinstance(sub.targets[0].value, ast.Name)
                ):
                    target_name = sub.targets[0].value.id
                if target_name and target_name in cleared_vars:
                    clear_node = cleared_vars.pop(target_name)
                    v.add(
                        rule="py-loop-invariant-collection-clear-rebuild",
                        severity="high",
                        score=84,
                        node=clear_node,
                        message=f"Calling `{target_name}.clear()` followed by a full repopulation loop inside an outer loop rebuilds the entire container on every iteration (O(N^2)).",
                        fix=f"Update `{target_name}` incrementally in place instead of clearing and rebuilding from scratch each iteration.",
                    )
                    if not cleared_vars:
                        break
