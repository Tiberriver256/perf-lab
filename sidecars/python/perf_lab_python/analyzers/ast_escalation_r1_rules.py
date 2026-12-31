"""Escalation Round 1 Python AST rules (11 rules): mined from Django, SQLAlchemy, Mypy, and Pandas."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_HASHLIB_ALGS = frozenset(
    {
        "md5",
        "sha1",
        "sha224",
        "sha256",
        "sha384",
        "sha512",
        "sha3_224",
        "sha3_256",
        "sha3_384",
        "sha3_512",
        "blake2b",
        "blake2s",
        "shake_128",
        "shake_256",
        "new",
    }
)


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


def _collect_target_names(node: ast.AST) -> set[str]:
    names: set[str] = set()
    for sub in ast.walk(node):
        if isinstance(sub, ast.Name):
            names.add(sub.id)
    return names


def _uses_any_name(node: ast.AST, names: set[str]) -> bool:
    if not names:
        return False
    for sub in ast.walk(node):
        if isinstance(sub, ast.Name) and sub.id in names:
            return True
    return False


def _has_direct_early_exit(stmts: list[ast.stmt]) -> bool:
    """True if any statement in `stmts` contains a Break/Return without entering a nested def/class/loop."""
    stack: list[ast.AST] = list(stmts)
    while stack:
        cur = stack.pop()
        if isinstance(cur, (ast.Break, ast.Return)):
            return True
        if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.For, ast.AsyncFor, ast.While)):
            continue
        for child in ast.iter_child_nodes(cur):
            stack.append(child)
    return False


def _extract_bool_cond_exprs(test: ast.expr) -> list[ast.expr]:
    """Flatten top-level boolean test expressions (`not x`, `a and b`, `a or b`) into leaf test expressions."""
    out: list[ast.expr] = []
    stack: list[ast.expr] = [test]
    while stack:
        cur = stack.pop()
        if isinstance(cur, ast.UnaryOp) and isinstance(cur.op, ast.Not):
            stack.append(cur.operand)
        elif isinstance(cur, ast.BoolOp):
            stack.extend(cur.values)
        else:
            out.append(cur)
    return out


def _check_bool_expr(v: UnifiedPerfAstVisitor, expr: ast.expr) -> None:
    """Check a single expression used directly in a boolean context."""
    # Rule 8: `a.difference(b)` or `a.intersection(b)` used solely for truthiness inside a loop
    if (
        v.loop_depth > 0
        and isinstance(expr, ast.Call)
        and isinstance(expr.func, ast.Attribute)
        and expr.func.attr in {"difference", "intersection"}
        and len(expr.args) == 1
        and not expr.keywords
    ):
        method = expr.func.attr
        alt = "not a.issubset(b)" if method == "difference" else "not a.isdisjoint(b)"
        v.add(
            rule="py-set-diff-bool-in-loop",
            severity="medium",
            score=76,
            node=expr,
            message=f"Calling `.{method}(...)` inside a loop solely as a boolean test allocates a throwaway set on every iteration.",
            fix=f"Use short-circuiting zero-allocation `{alt}` instead.",
        )
        return

    # Rule 10: `[x for x in seq if ...]` used directly as a boolean condition
    if isinstance(expr, ast.ListComp):
        has_filter = any(g.ifs for g in expr.generators)
        has_walrus = any(isinstance(sub, ast.NamedExpr) for sub in ast.walk(expr))
        if not has_walrus and (has_filter or v.loop_depth > 0):
            v.add(
                rule="py-truthy-listcomp-in-cond",
                severity="high" if v.loop_depth > 0 else "medium",
                score=84 if v.loop_depth > 0 else 72,
                node=expr,
                message="Using a list comprehension directly as a boolean condition materializes all matching elements instead of short-circuiting.",
                fix="Replace with `any(...)` to stop on the first match with zero list allocation.",
            )


def check_r1_if(v: UnifiedPerfAstVisitor, node: ast.If) -> None:
    if v.is_cold:
        return
    for expr in _extract_bool_cond_exprs(node.test):
        _check_bool_expr(v, expr)


def check_r1_for(v: UnifiedPerfAstVisitor, node: ast.For | ast.AsyncFor) -> None:
    if v.is_cold:
        return
    # Rule 3: `for x in [... for ...]:` with `break` or `return` inside loop body (Pandas StylerRenderer 28,274x)
    if isinstance(node.iter, ast.ListComp) and _has_direct_early_exit(node.body):
        v.add(
            rule="py-eager-listcomp-for-with-break",
            severity="high",
            score=88,
            node=node.iter,
            message="Loop with early `break`/`return` iterates over an eager list comprehension, materializing every element before exiting early.",
            fix="Use a lazy generator expression or iterate the base iterable directly with an inline `if ...: continue`.",
        )

    # Rule 11: Name deduplication counter reset inside an outer loop (Mypy generate_names_for_ir 126x)
    _check_name_dedup_in_block(v, node.body)


def _check_name_dedup_in_block(v: UnifiedPerfAstVisitor, stmts: list[ast.stmt]) -> None:
    """Detect `n = 1/2` immediately followed by `while ...:` incrementing `n += 1` and probing `in used`."""
    for i in range(len(stmts)):
        stmt = stmts[i]
        # Also recurse into top-level `if` blocks directly inside the loop (common: `if name in used: n = 2; while ...`)
        if isinstance(stmt, ast.If):
            _check_name_dedup_in_block(v, stmt.body)
            _check_name_dedup_in_block(v, stmt.orelse)
            continue
        if (
            i + 1 < len(stmts)
            and isinstance(stmt, ast.Assign)
            and len(stmt.targets) == 1
            and isinstance(stmt.targets[0], ast.Name)
            and isinstance(stmt.value, ast.Constant)
            and type(stmt.value.value) is int
            and stmt.value.value in {0, 1, 2}
            and isinstance(stmts[i + 1], ast.While)
        ):
            counter = stmt.targets[0].id
            while_node = stmts[i + 1]
            has_inc = False
            has_membership = False
            for sub in ast.walk(while_node):
                if (
                    isinstance(sub, ast.AugAssign)
                    and isinstance(sub.target, ast.Name)
                    and sub.target.id == counter
                    and isinstance(sub.op, ast.Add)
                ):
                    has_inc = True
                elif isinstance(sub, ast.Compare) and any(isinstance(op, (ast.In, ast.NotIn)) for op in sub.ops):
                    has_membership = True
            if has_inc and has_membership:
                # Confirm the counter is used in string formatting / f-string / str() inside the while loop
                uses_str_format = any(
                    isinstance(sub, (ast.JoinedStr, ast.BinOp))
                    and (
                        isinstance(sub, ast.JoinedStr)
                        or (isinstance(sub, ast.BinOp) and isinstance(sub.op, ast.Mod))
                    )
                    and _uses_any_name(sub, {counter})
                    for sub in ast.walk(while_node)
                )
                if uses_str_format:
                    v.add(
                        rule="py-name-dedup-restart-counter",
                        severity="high",
                        score=86,
                        node=while_node,
                        message=f"Resetting counter `{counter} = {stmt.value.value}` before a membership-probing `while` loop inside an outer loop causes O(K^2) linear probing on collisions.",
                        fix=f"Cache the next available suffix per base name in a `dict[str, int]` (e.g., `next_suffix[base] = {counter} + 1`) for amortized O(K) disambiguation.",
                    )


def check_r1_while(v: UnifiedPerfAstVisitor, node: ast.While) -> None:
    if v.is_cold:
        return
    for expr in _extract_bool_cond_exprs(node.test):
        _check_bool_expr(v, expr)

    # Rule 5: `while seq: ... seq = seq[k:]` quadratic tail re-slicing (SQLAlchemy _SelectInLoader 48.7x)
    seq_name: str | None = None
    if isinstance(node.test, ast.Name):
        seq_name = node.test.id
    elif (
        isinstance(node.test, ast.Compare)
        and isinstance(node.test.left, ast.Call)
        and isinstance(node.test.left.func, ast.Name)
        and node.test.left.func.id == "len"
        and len(node.test.left.args) == 1
        and isinstance(node.test.left.args[0], ast.Name)
    ):
        seq_name = node.test.left.args[0].id

    if seq_name:
        for stmt in node.body:
            if (
                isinstance(stmt, ast.Assign)
                and len(stmt.targets) == 1
                and isinstance(stmt.targets[0], ast.Name)
                and stmt.targets[0].id == seq_name
                and isinstance(stmt.value, ast.Subscript)
                and isinstance(stmt.value.value, ast.Name)
                and stmt.value.value.id == seq_name
                and isinstance(stmt.value.slice, ast.Slice)
                and stmt.value.slice.lower is not None
                and stmt.value.slice.upper is None
                and stmt.value.slice.step is None
                and not (isinstance(stmt.value.slice.lower, ast.Constant) and stmt.value.slice.lower.value == 0)
            ):
                v.add(
                    rule="py-while-tail-reslice-chunking",
                    severity="high",
                    score=86,
                    node=stmt,
                    message=f"Re-slicing `{seq_name} = {seq_name}[k:]` inside a `while` loop copies the entire remaining tail on every batch (O(N^2 / k)).",
                    fix=f"Iterate offsets with `for i in range(0, len({seq_name}), k): chunk = {seq_name}[i : i + k]` or `itertools.batched({seq_name}, k)`.",
                )
                break


def check_r1_compare(v: UnifiedPerfAstVisitor, node: ast.Compare) -> None:
    if v.is_cold:
        return
    for op, comparator in zip(node.ops, node.comparators):
        if not isinstance(op, (ast.In, ast.NotIn)):
            continue

        # Rule 4: `name in dir(obj)` (Django Variable._resolve_lookup 16.9x)
        if (
            isinstance(comparator, ast.Call)
            and isinstance(comparator.func, ast.Name)
            and comparator.func.id == "dir"
            and len(comparator.args) == 1
            and not comparator.keywords
        ):
            v.add(
                rule="py-attr-in-dir-check",
                severity="high",
                score=86 if v.loop_depth > 0 else 78,
                node=comparator,
                message="Testing membership with `in dir(obj)` traverses the entire MRO, merges dicts, and sorts all attribute names (O(A log A)).",
                fix="Use `hasattr(obj, name)` or inspect `obj.__dict__` and `type(obj).__mro__` directly (or `inspect.getattr_static`).",
            )
            continue

        if v.loop_depth == 0:
            continue

        # Rule 2a: `x in set(seq)` / `x not in frozenset(seq)` inside a loop
        if (
            isinstance(comparator, ast.Call)
            and isinstance(comparator.func, ast.Name)
            and comparator.func.id in {"set", "frozenset"}
            and len(comparator.args) == 1
            and not comparator.keywords
            and not _uses_any_name(comparator.args[0], v.active_loop_vars)
        ):
            ctor = comparator.func.id
            v.add(
                rule="py-set-construct-in-loop-membership",
                severity="high",
                score=88,
                node=comparator,
                message=f"Constructing `{ctor}(...)` inside a loop membership test hashes and allocates the entire set on every iteration (O(N * M)).",
                fix=f"Hoist `lookup = {ctor}(...)` once before the loop for O(1) membership checks.",
            )
            continue

        # Rule 6: `x in (a + b)` / `x not in (a + b)` inside a loop (Mypy solve_constraints 18x)
        if isinstance(comparator, ast.BinOp) and isinstance(comparator.op, ast.Add):
            if not (isinstance(comparator.left, ast.Constant) and isinstance(comparator.right, ast.Constant)):
                v.add(
                    rule="py-in-list-concat-in-loop",
                    severity="high",
                    score=84,
                    node=comparator,
                    message="Membership test `in (a + b)` inside a loop concatenates and copies a new sequence on every iteration before linearly scanning it.",
                    fix="Precompute a combined `set` before the loop or check `x in a or x in b`.",
                )


def check_r1_comprehension(
    v: UnifiedPerfAstVisitor, node: ast.ListComp | ast.SetComp | ast.DictComp | ast.GeneratorExp
) -> None:
    if v.is_cold:
        return
    bound_vars: set[str] = set()
    for gen in node.generators:
        bound_vars |= _collect_target_names(gen.target)

    # Check every `if` filter clause across generators
    for gen in node.generators:
        for cond in gen.ifs:
            # Rule 7: Loop-invariant `if <cond>` filter inside a comprehension (SQLAlchemy SQLCompiler 1,038x)
            if (
                not _uses_any_name(cond, bound_vars)
                and not any(isinstance(sub, (ast.Call, ast.NamedExpr, ast.Await, ast.Yield)) for sub in ast.walk(cond))
                and any(isinstance(sub, ast.Name) for sub in ast.walk(cond))
            ):
                v.add(
                    rule="py-loop-invariant-filter-in-comp",
                    severity="high",
                    score=86,
                    node=cond,
                    message="Comprehension `if` filter does not reference any loop variable; it iterates all elements even when the condition is False.",
                    fix="Hoist the invariant `if` check outside the comprehension (e.g., `if cond: ...`) so the false path runs in O(1).",
                )

            # Check `in set(seq)` / `in (a + b)` directly inside comprehension `if` filters (since comps don't bump loop_depth)
            for sub in ast.walk(cond):
                if isinstance(sub, ast.Compare):
                    for op, comp in zip(sub.ops, sub.comparators):
                        if not isinstance(op, (ast.In, ast.NotIn)):
                            continue
                        if (
                            isinstance(comp, ast.Call)
                            and isinstance(comp.func, ast.Name)
                            and comp.func.id in {"set", "frozenset"}
                            and len(comp.args) == 1
                            and not comp.keywords
                            and not _uses_any_name(comp.args[0], bound_vars)
                            and v.loop_depth == 0
                        ):
                            ctor = comp.func.id
                            v.add(
                                rule="py-set-construct-in-loop-membership",
                                severity="high",
                                score=88,
                                node=comp,
                                message=f"Constructing `{ctor}(...)` inside a comprehension filter rebuilds the entire set for every element (O(N * M)).",
                                fix=f"Hoist `lookup = {ctor}(...)` before the comprehension for O(1) membership checks.",
                            )
                        elif (
                            isinstance(comp, ast.BinOp)
                            and isinstance(comp.op, ast.Add)
                            and not (isinstance(comp.left, ast.Constant) and isinstance(comp.right, ast.Constant))
                            and v.loop_depth == 0
                        ):
                            v.add(
                                rule="py-in-list-concat-in-loop",
                                severity="high",
                                score=84,
                                node=comp,
                                message="Membership test `in (a + b)` inside a comprehension copies a concatenated sequence for every element.",
                                fix="Precompute a combined `set` before the comprehension or test `x in a or x in b`.",
                            )


def check_r1_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold:
        return

    # Rule 1: `any([expr for ...] for ...)` or `all([expr for ...] for ...)` always-truthy nested listcomp bug (Pandas json_normalize 8.7x & 3,733x mem)
    if (
        isinstance(node.func, ast.Name)
        and node.func.id in {"any", "all"}
        and len(node.args) == 1
        and isinstance(node.args[0], ast.GeneratorExp)
        and isinstance(node.args[0].elt, (ast.ListComp, ast.SetComp, ast.DictComp))
    ):
        fn_name = node.func.id
        v.add(
            rule="py-any-all-nested-listcomp-bug",
            severity="critical",
            score=95,
            node=node,
            message=f"`{fn_name}([... for ...] for ...)` checks the truthiness of each non-empty inner comprehension container (always True!) instead of its boolean elements.",
            fix=f"Flatten to a single generator (`{fn_name}(pred(x) for y in data for x in y)`) or wrap the inner comprehension in `{fn_name}(...)`.",
        )
        return

    # Rule 8/10 in explicit `bool(...)` calls
    if isinstance(node.func, ast.Name) and node.func.id == "bool" and len(node.args) == 1 and not node.keywords:
        _check_bool_expr(v, node.args[0])

    # Rule 9: `hashlib.sha1(a + b)` / `h.update(a + b)` concatenating large byte buffers solely to hash (Mypy write_cache 49,346x less temp mem)
    dotted = _dotted(node.func)
    is_hash_call = False
    data_arg: ast.expr | None = None
    if v.has_import("hashlib") and dotted.startswith("hashlib."):
        alg = dotted.split(".", 1)[1]
        if alg == "new" and len(node.args) >= 2:
            is_hash_call = True
            data_arg = node.args[1]
        elif alg in _HASHLIB_ALGS and len(node.args) >= 1:
            is_hash_call = True
            data_arg = node.args[0]
    elif (
        isinstance(node.func, ast.Name)
        and node.func.id in _HASHLIB_ALGS
        and v.is_imported_from(node.func.id, "hashlib")
        and len(node.args) >= 1
    ):
        is_hash_call = True
        data_arg = node.args[0]

    if is_hash_call and data_arg is not None:
        if isinstance(data_arg, ast.BinOp) and isinstance(data_arg.op, ast.Add):
            if not (isinstance(data_arg.left, ast.Constant) and isinstance(data_arg.right, ast.Constant)):
                v.add(
                    rule="py-hashlib-concat-bytes",
                    severity="high",
                    score=82,
                    node=node,
                    message="Concatenating byte buffers (`a + b`) inside a `hashlib` call copies the entire combined payload solely to hash it once.",
                    fix="Stream chunks incrementally with `h = hashlib.<alg>(a); h.update(b); h.digest()` to eliminate 2x peak memory copies.",
                )
                return

    # Rule 2b: `set(outer_seq).difference(...)` / `set(outer_seq).intersection(...)` inside a loop (SQLAlchemy traversals.py 24.3x & persistence.py 2.27x)
    if (
        v.loop_depth > 0
        and isinstance(node.func, ast.Attribute)
        and node.func.attr in {"difference", "intersection"}
        and isinstance(node.func.value, ast.Call)
        and isinstance(node.func.value.func, ast.Name)
        and node.func.value.func.id in {"set", "frozenset"}
        and len(node.func.value.args) == 1
        and not node.func.value.keywords
        and not _uses_any_name(node.func.value.args[0], v.active_loop_vars)
    ):
        ctor = node.func.value.func.id
        method = node.func.attr
        v.add(
            rule="py-set-construct-in-loop-membership",
            severity="high",
            score=86,
            node=node,
            message=f"Calling `{ctor}(outer_seq).{method}(...)` inside a loop rebuilds and hashes the entire invariant set on every iteration.",
            fix=f"Hoist `base = {ctor}(outer_seq)` outside the loop (or iterate the smaller dict directly with `.get()`).",
        )
