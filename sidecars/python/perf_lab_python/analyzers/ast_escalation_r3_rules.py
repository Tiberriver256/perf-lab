"""Escalation Round 3 Python AST rules (10 rules): mined from Django, SQLAlchemy, Mypy, and Pandas."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_WORKLIST_NAMES = frozenset({"stack", "queue", "todo", "frontier", "worklist", "pending"})
_EMPTY_CONTAINER_CTORS = frozenset({"set", "list", "dict"})
_MUTATING_CONTAINER_METHODS = frozenset(
    {
        "add",
        "update",
        "append",
        "extend",
        "insert",
        "pop",
        "popitem",
        "remove",
        "clear",
        "setdefault",
        "discard",
        "difference_update",
        "intersection_update",
        "symmetric_difference_update",
        "sort",
        "reverse",
    }
)
_REGEX_META = set(r".^$*+?{}[]\|()")


def _collect_mutated_vars_in_fn(fn_node: ast.FunctionDef | ast.AsyncFunctionDef) -> set[str]:
    mutated: set[str] = set()

    def walk(n: ast.AST) -> None:
        if n is not fn_node and isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            return
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr in _MUTATING_CONTAINER_METHODS:
            if isinstance(n.func.value, ast.Name):
                mutated.add(n.func.value.id)
        elif isinstance(n, ast.Assign):
            for t in n.targets:
                if isinstance(t, ast.Subscript) and isinstance(t.value, ast.Name):
                    mutated.add(t.value.id)
        elif isinstance(n, ast.AnnAssign):
            if isinstance(n.target, ast.Subscript) and isinstance(n.target.value, ast.Name):
                mutated.add(n.target.value.id)
        elif isinstance(n, ast.AugAssign):
            if isinstance(n.target, ast.Name):
                mutated.add(n.target.id)
            elif isinstance(n.target, ast.Subscript) and isinstance(n.target.value, ast.Name):
                mutated.add(n.target.value.id)
        elif isinstance(n, ast.Delete):
            for t in n.targets:
                if isinstance(t, ast.Subscript) and isinstance(t.value, ast.Name):
                    mutated.add(t.value.id)
        for child in ast.iter_child_nodes(n):
            walk(child)

    walk(fn_node)
    return mutated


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


def _is_empty_mutable_ctor(node: ast.AST) -> bool:
    if isinstance(node, (ast.List, ast.Dict)) and (
        (isinstance(node, ast.List) and len(node.elts) == 0)
        or (isinstance(node, ast.Dict) and len(node.keys) == 0)
    ):
        return True
    if (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id in _EMPTY_CONTAINER_CTORS
        and not node.args
        and not node.keywords
    ):
        return True
    return False


def check_r3_func(v: UnifiedPerfAstVisitor, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
    if v.is_cold:
        return

    # Rule 4: `def __del__(self): self.<attr>.clear()` without checking `self.__dict__` (Django ModelState.__del__ 7.37x teardown)
    if node.name == "__del__":
        has_dict_guard = any(
            isinstance(sub, ast.Attribute) and sub.attr == "__dict__"
            for sub in ast.walk(node)
        )
        if not has_dict_guard:
            for sub in ast.walk(node):
                if (
                    isinstance(sub, ast.Call)
                    and isinstance(sub.func, ast.Attribute)
                    and sub.func.attr == "clear"
                    and not sub.args
                    and isinstance(sub.func.value, ast.Attribute)
                    and isinstance(sub.func.value.value, ast.Name)
                    and sub.func.value.value.id == "self"
                ):
                    attr = sub.func.value.attr
                    v.add(
                        rule="py-del-method-lazy-attr-clear",
                        severity="high",
                        score=84,
                        node=sub,
                        message=f"Calling `self.{attr}.clear()` unconditionally inside `__del__` can trigger lazy descriptors/properties to allocate a new container during GC teardown.",
                        fix=f"Guard with `if {attr!r} in self.__dict__: self.__dict__[{attr!r}].clear()` (or remove `__del__` if unnecessary).",
                    )
                    break

    # Track deque variables in this function for Rule 5 (`py-membership-on-deque-in-loop`)
    deque_vars: set[str] = set()
    has_set_guard_in_fn = False
    for sub in ast.walk(node):
        if isinstance(sub, ast.Assign) and len(sub.targets) == 1 and isinstance(sub.targets[0], ast.Name):
            if isinstance(sub.value, ast.Call):
                d = _dotted(sub.value.func)
                if d in {"deque", "collections.deque"}:
                    deque_vars.add(sub.targets[0].id)
        elif isinstance(sub, ast.Call) and isinstance(sub.func, ast.Attribute) and sub.func.attr == "add":
            has_set_guard_in_fn = True
        elif isinstance(sub, ast.Compare) and any(isinstance(op, (ast.In, ast.NotIn)) for op in sub.ops):
            has_set_guard_in_fn = True

    # Rule 5: `x in deque_var` / `x not in deque_var` inside a loop (SQLAlchemy _ClsLevelDispatch 305.6x)
    if deque_vars:
        for sub in ast.walk(node):
            if isinstance(sub, (ast.For, ast.AsyncFor, ast.While)):
                for inner in ast.walk(sub):
                    if isinstance(inner, ast.Compare):
                        for op, comp in zip(inner.ops, inner.comparators):
                            if isinstance(op, (ast.In, ast.NotIn)) and isinstance(comp, ast.Name) and comp.id in deque_vars:
                                v.add(
                                    rule="py-membership-on-deque-in-loop",
                                    severity="high",
                                    score=86,
                                    node=inner,
                                    message=f"Membership test against `collections.deque` `{comp.id}` inside a loop performs O(N) linear scans (O(N^2)).",
                                    fix=f"Maintain a companion `set` alongside `{comp.id}` for O(1) membership checks.",
                                )
                                break

    # Rule 9: `while stack/queue:` DAG expansion with `.pop()` + `.extend()` and NO visited/seen set (SQLAlchemy sql/visitors.py:iterate 6,422x)
    if not has_set_guard_in_fn:
        for stmt in node.body:
            if isinstance(stmt, ast.While) and isinstance(stmt.test, ast.Name) and stmt.test.id in _WORKLIST_NAMES:
                wl = stmt.test.id
                has_pop = False
                has_extend = False
                for sub in ast.walk(stmt):
                    if (
                        isinstance(sub, ast.Call)
                        and isinstance(sub.func, ast.Attribute)
                        and isinstance(sub.func.value, ast.Name)
                        and sub.func.value.id == wl
                    ):
                        if sub.func.attr in {"pop", "popleft"}:
                            has_pop = True
                        elif sub.func.attr in {"extend", "extendleft"}:
                            has_extend = True
                if has_pop and has_extend:
                    v.add(
                        rule="py-bfs-while-without-visited",
                        severity="critical",
                        score=92,
                        node=stmt,
                        message=f"Worklist traversal `while {wl}:` expands children via `.extend()` without a `seen`/`visited` set, causing O(2^D) exponential blowup on DAGs with shared nodes.",
                        fix="Track visited nodes in a `seen: set[int]` (by `id(node)` or node identity) before expanding children.",
                    )

    # Rule 1: `seen = seen_aliases or set()` / `memo = memo or {}` / `out = out or []`
    # Only report when the bound container is actually mutated later in the function (or passed as a call arg).
    mutated_vars = _collect_mutated_vars_in_fn(node)

    def walk_falsy_or(n: ast.AST) -> None:
        if n is not node and isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            return
        if (
            isinstance(n, ast.Assign)
            and len(n.targets) == 1
            and isinstance(n.targets[0], ast.Name)
            and isinstance(n.value, ast.BoolOp)
            and isinstance(n.value.op, ast.Or)
            and len(n.value.values) == 2
        ):
            lhs, rhs = n.value.values
            target_name = n.targets[0].id
            if isinstance(lhs, ast.Name) and _is_empty_mutable_ctor(rhs) and target_name in mutated_vars:
                v.add(
                    rule="py-falsy-mutable-default-or",
                    severity="medium",
                    score=74,
                    node=n.value,
                    message=f"`{lhs.id} or <empty container>` treats an empty caller-provided container as falsy and replaces it with a disconnected copy before mutating `{target_name}`.",
                    fix=f"Use an explicit `None` check: `{lhs.id} if {lhs.id} is not None else ...` so empty shared sets/dicts/lists are preserved.",
                )
        elif (
            isinstance(n, ast.AnnAssign)
            and isinstance(n.target, ast.Name)
            and isinstance(n.value, ast.BoolOp)
            and isinstance(n.value.op, ast.Or)
            and len(n.value.values) == 2
        ):
            lhs, rhs = n.value.values
            target_name = n.target.id
            if isinstance(lhs, ast.Name) and _is_empty_mutable_ctor(rhs) and target_name in mutated_vars:
                v.add(
                    rule="py-falsy-mutable-default-or",
                    severity="medium",
                    score=74,
                    node=n.value,
                    message=f"`{lhs.id} or <empty container>` treats an empty caller-provided container as falsy and replaces it with a disconnected copy before mutating `{target_name}`.",
                    fix=f"Use an explicit `None` check: `{lhs.id} if {lhs.id} is not None else ...` so empty shared sets/dicts/lists are preserved.",
                )
        for child in ast.iter_child_nodes(n):
            walk_falsy_or(child)

    walk_falsy_or(node)


def check_r3_boolop(v: UnifiedPerfAstVisitor, node: ast.BoolOp) -> None:
    # Handled with function-level mutation analysis in check_r3_func.
    return


def check_r3_aug_assign(v: UnifiedPerfAstVisitor, node: ast.AugAssign) -> None:
    if v.is_cold or v.loop_depth == 0:
        return
    # Rule 2: `acc += (x,)` or `self._criteria += (crit,)` tuple concat in loop (SQLAlchemy Select.where 12.1x)
    if isinstance(node.op, ast.Add):
        is_tuple_rhs = isinstance(node.value, ast.Tuple) or (
            isinstance(node.value, ast.Call)
            and isinstance(node.value.func, ast.Name)
            and node.value.func.id == "tuple"
        )
        if is_tuple_rhs:
            v.add(
                rule="py-tuple-concat-in-loop",
                severity="high",
                score=86,
                node=node,
                message="Tuple `+= (...)` concatenation inside a loop copies the entire immutable tuple on every iteration (O(N^2)).",
                fix="Accumulate items in a `list` during the loop and convert once with `tuple(...)` (or `target += tuple(new_items)`) after the loop.",
            )


def check_r3_subscript(v: UnifiedPerfAstVisitor, node: ast.Subscript) -> None:
    if v.is_cold:
        return
    # Rule 3: `arr.argsort()[0]` / `arr.argsort()[-1]` / `np.argsort(arr)[0]` (Pandas IntervalArray.min/max 30x & 38,680x less RAM)
    is_extremum_idx = (
        isinstance(node.slice, ast.Constant)
        and type(node.slice.value) is int
        and node.slice.value == 0
    ) or (
        isinstance(node.slice, ast.UnaryOp)
        and isinstance(node.slice.op, ast.USub)
        and isinstance(node.slice.operand, ast.Constant)
        and type(node.slice.operand.value) is int
        and node.slice.operand.value == 1
    )
    if is_extremum_idx and isinstance(node.value, ast.Call):
        d = _dotted(node.value.func)
        if d.endswith(".argsort") or d == "argsort":
            v.add(
                rule="py-argsort-index-extremum",
                severity="high",
                score=86,
                node=node,
                message="Indexing `.argsort()[0]` / `[-1]` runs a full O(N log N) sort and allocates an O(N) int64 index array solely to find a single extremum.",
                fix="Use O(N) zero-allocation `argmin()` / `argmax()` (or single-pass extremum scan).",
            )
            return

    # Rule 7a: `obj.dtypes[col]` inside a loop (Pandas DataFrame.combine_first 60.6x)
    if (
        v.loop_depth > 0
        and isinstance(node.value, ast.Attribute)
        and node.value.attr == "dtypes"
        and isinstance(node.value.value, ast.Name)
        and node.value.value.id not in v.active_loop_vars
    ):
        v.add(
            rule="py-repeated-property-in-comp",
            severity="high",
            score=84,
            node=node.value,
            message=f"Accessing `{node.value.value.id}.dtypes[...]` inside a loop reconstructs a new `Series` of dtypes on every iteration (O(M^2)).",
            fix=f"Hoist `dtypes = {node.value.value.id}.dtypes` (or `dict(zip(df.columns, ...))`) outside the loop.",
        )


def check_r3_comprehension(
    v: UnifiedPerfAstVisitor, node: ast.ListComp | ast.SetComp | ast.DictComp | ast.GeneratorExp
) -> None:
    if v.is_cold or v.loop_depth > 0:
        return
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
                isinstance(sub, ast.Subscript)
                and isinstance(sub.value, ast.Attribute)
                and sub.value.attr == "dtypes"
                and isinstance(sub.value.value, ast.Name)
                and sub.value.value.id not in bound_vars
            ):
                v.add(
                    rule="py-repeated-property-in-comp",
                    severity="high",
                    score=84,
                    node=sub.value,
                    message=f"Accessing `{sub.value.value.id}.dtypes[...]` inside a comprehension reconstructs the `.dtypes` Series on every element (O(M^2)).",
                    fix=f"Bind `dtypes = {sub.value.value.id}.dtypes` once before the comprehension.",
                )
                return


def check_r3_assign(v: UnifiedPerfAstVisitor, node: ast.Assign) -> None:
    if v.is_cold or v.loop_depth == 0:
        return
    # Rule 6: `acc = acc.union(other)` on non-plain-set immutable collections (Pandas union_indexes 49x, SQLAlchemy immutabledict.union 465x)
    if (
        len(node.targets) == 1
        and isinstance(node.targets[0], ast.Name)
        and isinstance(node.value, ast.Call)
        and isinstance(node.value.func, ast.Attribute)
        and node.value.func.attr == "union"
        and isinstance(node.value.func.value, ast.Name)
        and node.value.func.value.id == node.targets[0].id
        and not v.is_known_set(node.targets[0].id)
    ):
        name = node.targets[0].id
        v.add(
            rule="py-immutable-union-rebind-in-loop",
            severity="high",
            score=84,
            node=node,
            message=f"Left-folding `{name} = {name}.union(...)` inside a loop reallocates and copies the growing collection every iteration (O(K^2 * N)).",
            fix="Collect operands into a mutable `dict`/`set`/`list` or perform pairwise/tree reduction (`O(K * N log K)`).",
        )


def check_r3_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold or v.loop_depth == 0:
        return

    # Rule 7b: `idx.get_level_values(...)` inside a loop on outer MultiIndex (Pandas create_iter_data_given_by 634.7x)
    if (
        isinstance(node.func, ast.Attribute)
        and node.func.attr == "get_level_values"
        and len(node.args) == 1
        and not any(
            isinstance(sub, ast.Name) and sub.id in v.active_loop_vars
            for sub in ast.walk(node.func.value)
        )
        and not any(
            isinstance(sub, ast.Name) and sub.id in v.active_loop_vars
            for sub in ast.walk(node.args[0])
        )
    ):
        v.add(
            rule="py-repeated-property-in-comp",
            severity="high",
            score=86,
            node=node,
            message="Calling loop-invariant `.get_level_values(...)` inside a loop materializes the full MultiIndex level on every iteration.",
            fix="Hoist `level_vals = idx.get_level_values(...)` outside the loop (or group indices in one O(N) pass).",
        )
        return

    # Rule 8: Uncompiled `re.split`/`re.findall`/`re.finditer` with regex pattern string inside a loop (Django dateformat 6.74x)
    if (
        v.has_import("re")
        and isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "re"
        and node.func.attr in {"split", "findall", "finditer"}
        and len(node.args) >= 2
        and isinstance(node.args[0], ast.Constant)
        and isinstance(node.args[0].value, str)
        and node.args[0].value
    ):
        pat = node.args[0].value
        # Avoid overlapping with py-re-split-plain-literal-in-loop on plain-literal re.split
        if not (node.func.attr == "split" and not any(ch in _REGEX_META for ch in pat)):
            v.add(
                rule="py-re-split-uncompiled-in-loop",
                severity="high",
                score=82,
                node=node,
                message=f"Calling uncompiled `re.{node.func.attr}(...)` inside a loop repeats regex cache lookup and dispatch on every iteration.",
                fix=f"Hoist `PATTERN = re.compile(...)` outside the loop and call `PATTERN.{node.func.attr}(...)`.",
            )
            return

    # Rule 10: `queryset.filter(...)` inside a loop (Django ModelMultipleChoiceField._check_values 38x)
    if (
        isinstance(node.func, ast.Attribute)
        and node.func.attr == "filter"
        and isinstance(node.func.value, (ast.Name, ast.Attribute))
        and (v.has_import("django") or (isinstance(node.func.value, ast.Name) and node.func.value.id in {"qs", "queryset"}))
    ):
        recv_name = node.func.value.id if isinstance(node.func.value, ast.Name) else node.func.value.attr
        if "queryset" in recv_name.lower() or recv_name.lower() in {"qs", "objects"}:
            v.add(
                rule="py-queryset-filter-in-loop",
                severity="high",
                score=86,
                node=node,
                message=f"Calling `{recv_name}.filter(...)` inside a loop clones the Query/WhereNode tree (and risks N+1 queries) on every iteration.",
                fix="Batch lookups into a single `.filter(field__in=values)` query outside the loop.",
            )
