"""Waves 7-9 Python AST rules (6 rules): mined from httpx, aiohttp, FastAPI, Pydantic, SQLAlchemy, Django."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_RE_COMP_METHODS = frozenset({"compile", "match", "search", "sub", "subn", "findall", "finditer", "split", "fullmatch"})
_CASE_METHODS = frozenset({"lower", "upper", "casefold", "strip"})


def check_wave7_9_compare(v: UnifiedPerfAstVisitor, node: ast.Compare) -> None:
    if v.is_cold or len(node.ops) != 1 or len(node.comparators) != 1:
        return

    op = node.ops[0]
    comp = node.comparators[0]

    # Wave 7 Rule 1: `x in [expr for ...]` / `x not in [expr for ...]` -> defeats short-circuiting & allocates throwaway list
    if isinstance(op, (ast.In, ast.NotIn)) and isinstance(comp, ast.ListComp):
        neg = isinstance(op, ast.NotIn)
        fix = (
            "Use `all(expr != x for ...)` (or `not any(expr == x for ...)`) to short-circuit without allocating a list."
            if neg
            else "Use `any(expr == x for ...)` to short-circuit without allocating a throwaway list."
        )
        v.add(
            rule="py-membership-on-listcomp",
            severity="high" if v.loop_depth > 0 else "medium",
            score=84 if v.loop_depth > 0 else 76,
            node=node,
            message="Membership test `in [...]` over a list comprehension allocates the entire list and cannot short-circuit on the first match.",
            fix=fix,
        )
        return

    # Wave 7 Rule 5: Loop-invariant `.lower()`/`.upper()`/`.casefold()` on an outer string variable inside a loop comparison
    if v.loop_depth > 0 and isinstance(op, (ast.Eq, ast.NotEq)):
        for side in (node.left, comp):
            if (
                isinstance(side, ast.Call)
                and isinstance(side.func, ast.Attribute)
                and side.func.attr in _CASE_METHODS
                and not side.args
                and not side.keywords
                and isinstance(side.func.value, ast.Name)
            ):
                var = side.func.value.id
                if (
                    var not in v.active_loop_vars
                    and var in v.current_scope.var_decl_loop_depth
                    and v.current_scope.var_decl_loop_depth[var] < v.loop_depth
                    and v.is_known_str(var)
                ):
                    v.add(
                        rule="py-loop-invariant-str-case-in-compare",
                        severity="medium",
                        score=72,
                        node=side,
                        message=f"Calling `{var}.{side.func.attr}()` inside a loop comparison allocates a new string on every iteration for a loop-invariant string.",
                        fix=f"Hoist `{var}_{side.func.attr} = {var}.{side.func.attr}()` before the loop.",
                    )
                    return


def check_wave7_9_comprehension(
    v: UnifiedPerfAstVisitor, node: ast.ListComp | ast.SetComp | ast.DictComp | ast.GeneratorExp
) -> None:
    if v.is_cold or not v.has_import("re"):
        return
    # Wave 8 Rule 3: Uncompiled `re.sub/match/search/findall(const_pat, ...)` inside a comprehension
    elt_nodes: list[ast.AST] = []
    if isinstance(node, ast.DictComp):
        elt_nodes.extend([node.key, node.value])
    else:
        elt_nodes.append(node.elt)
    for gen in node.generators:
        elt_nodes.extend(gen.ifs)

    for root in elt_nodes:
        for sub in ast.walk(root):
            if (
                isinstance(sub, ast.Call)
                and isinstance(sub.func, ast.Attribute)
                and isinstance(sub.func.value, ast.Name)
                and sub.func.value.id == "re"
                and sub.func.attr in _RE_COMP_METHODS
                and sub.args
                and isinstance(sub.args[0], ast.Constant)
                and isinstance(sub.args[0].value, str)
            ):
                v.add(
                    rule="py-re-call-in-comprehension",
                    severity="high",
                    score=84,
                    node=sub,
                    message=f"Uncompiled `re.{sub.func.attr}(...)` inside a comprehension repeats regex cache lookup on every element.",
                    fix=f"Pre-compile `PATTERN = re.compile(...)` outside the comprehension and call `PATTERN.{sub.func.attr}(...)` (or use `str` methods like `.rsplit()` when possible).",
                )
                return


def check_wave7_9_loop_body(v: UnifiedPerfAstVisitor, node: ast.For | ast.AsyncFor | ast.While) -> None:
    if v.is_cold:
        return

    # Wave 7 Rule 2: Nested `def helper(...):` declared directly inside a loop body
    for stmt in node.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            # Skip decorated registration callbacks (e.g. `@app.route`, `@hook`)
            if not stmt.decorator_list:
                v.add(
                    rule="py-nested-def-in-loop",
                    severity="high",
                    score=80,
                    node=stmt,
                    message=f"Defining nested function `def {stmt.name}(...)` inside a loop allocates a fresh function/closure object on every iteration.",
                    fix=f"Hoist `{stmt.name}` outside the loop (passing loop variables as parameters) or inline single-use helpers.",
                )

    # Wave 8 Rule 4: Classic O(N^2) BFS/DFS `visited` list pattern (`if k in visited: ... visited.append(k)`)
    checked_in_vars: set[str] = set()
    appended_vars: dict[str, ast.Call] = {}
    for stmt in node.body:
        for sub in ast.walk(stmt):
            if (
                isinstance(sub, ast.Compare)
                and len(sub.ops) == 1
                and isinstance(sub.ops[0], (ast.In, ast.NotIn))
                and len(sub.comparators) == 1
                and isinstance(sub.comparators[0], ast.Name)
            ):
                checked_in_vars.add(sub.comparators[0].id)
            elif (
                isinstance(sub, ast.Call)
                and isinstance(sub.func, ast.Attribute)
                and sub.func.attr == "append"
                and len(sub.args) == 1
                and isinstance(sub.func.value, ast.Name)
            ):
                appended_vars[sub.func.value.id] = sub

    for var in checked_in_vars & appended_vars.keys():
        if v.is_known_list(var) and v.current_scope.var_decl_loop_depth.get(var, -1) <= v.loop_depth:
            low = var.lower()
            if any(h in low for h in ("visit", "seen", "done", "processed", "explored", "checked")):
                v.add(
                    rule="py-bfs-visited-list-append",
                    severity="critical",
                    score=90,
                    node=appended_vars[var],
                    message=f"Graph/BFS tracker `{var}` is a `list` checked with `in {var}` and grown via `.append()`, causing O(N^2) traversal.",
                    fix=f"Declare `{var}: set[...] = set()` and use `{var}.add(...)` for O(1) membership checks.",
                )


def check_wave7_9_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold or v.loop_depth == 0:
        return
    # Wave 9 Rule 6: `re.compile(...)` with dynamic/non-constant pattern inside a loop
    if (
        isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "re"
        and node.func.attr == "compile"
        and v.has_import("re")
        and node.args
        and not (isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str))
    ):
        v.add(
            rule="py-regex-compile-dynamic-in-loop",
            severity="high",
            score=82,
            node=node,
            message="`re.compile(<dynamic pattern>)` inside a loop repeatedly parses and compiles regexes per iteration.",
            fix="Pre-compile patterns into a dict/tuple before the loop or memoize via `@functools.lru_cache`.",
        )
