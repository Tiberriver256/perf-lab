"""Core Python AST rules (14 rules): allocations, quadratic algorithms, regex, logging, imports."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_RE_METHODS = frozenset({"compile", "match", "search", "sub", "subn", "findall", "finditer", "split", "fullmatch"})
_GEN_PREF_BUILTINS = frozenset({"any", "all"})
_LOGGER_METHODS = frozenset({"debug", "info", "warning", "warn", "error", "critical", "exception", "log"})


def _dotted_name(node: ast.AST) -> str:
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


def _is_const_zero(node: ast.AST) -> bool:
    return isinstance(node, ast.Constant) and type(node.value) is int and node.value == 0


def _is_const_neg_one(node: ast.AST) -> bool:
    return (
        isinstance(node, ast.UnaryOp)
        and isinstance(node.op, ast.USub)
        and isinstance(node.operand, ast.Constant)
        and type(node.operand.value) is int
        and node.operand.value == 1
    )


def _is_string_expr(node: ast.AST, visitor: UnifiedPerfAstVisitor) -> bool:
    if isinstance(node, ast.JoinedStr):
        return True
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return True
    if isinstance(node, ast.BinOp) and isinstance(node.op, (ast.Add, ast.Mod)):
        return _is_string_expr(node.left, visitor) or _is_string_expr(node.right, visitor)
    if isinstance(node, ast.Call):
        if isinstance(node.func, ast.Name) and node.func.id in {"str", "repr", "chr", "format"}:
            return True
        if isinstance(node.func, ast.Attribute) and node.func.attr in {
            "format",
            "strip",
            "lstrip",
            "rstrip",
            "lower",
            "upper",
            "replace",
            "join",
            "decode",
        }:
            return True
    if isinstance(node, ast.Name):
        return visitor.is_known_str(node.id)
    return False


def _is_list_or_tuple_expr(node: ast.AST, visitor: UnifiedPerfAstVisitor) -> bool:
    if isinstance(node, (ast.List, ast.Tuple, ast.ListComp)):
        return True
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in {"list", "tuple"}:
        return True
    if isinstance(node, ast.Name):
        return visitor.is_known_list(node.id)
    return False


def check_core_aug_assign(v: UnifiedPerfAstVisitor, node: ast.AugAssign) -> None:
    if v.loop_depth == 0 or v.is_cold:
        return
    if not isinstance(node.op, ast.Add) or not isinstance(node.target, ast.Name):
        return

    var = node.target.id
    scope = v.current_scope
    # Skip locals declared inside the exact same loop body (re-initialized each iteration)
    if scope.var_decl_loop_depth.get(var, -1) >= v.loop_depth:
        return
    if var in scope.non_str_vars:
        return

    if (
        (v.is_known_str(var) or _is_string_expr(node.value, v))
        and var not in scope.reported_str_concat_vars
    ):
        scope.reported_str_concat_vars.add(var)
        v.add(
            rule="py-string-concat-in-loop",
            severity="high",
            score=86,
            node=node,
            message=f"String concatenation (`{var} += ...`) across loop iterations can cause O(N^2) allocations and copies.",
            fix="Collect string chunks in a `list` and join once after the loop with `''.join(parts)` (or use `io.StringIO`).",
        )


def check_core_assign(v: UnifiedPerfAstVisitor, node: ast.Assign) -> None:
    if v.loop_depth == 0 or v.is_cold:
        return
    if len(node.targets) != 1 or not isinstance(node.targets[0], ast.Name):
        return
    target_name = node.targets[0].id
    val = node.value
    if not isinstance(val, ast.BinOp) or not isinstance(val.op, ast.Add):
        return
    if not (isinstance(val.left, ast.Name) and val.left.id == target_name):
        return

    scope = v.current_scope
    if scope.var_decl_loop_depth.get(target_name, -1) >= v.loop_depth:
        return

    # Rule 14: acc = acc + [...] / acc = acc + other_list -> O(N^2) full copy
    if _is_list_or_tuple_expr(val.right, v) or v.is_known_list(target_name):
        v.add(
            rule="py-list-concat-in-loop",
            severity="high",
            score=86,
            node=node,
            message=f"Rebinding `{target_name} = {target_name} + ...` inside a loop allocates and copies the entire sequence on every iteration (O(N^2)).",
            fix=f"Mutate in place with `{target_name}.append(...)` or `{target_name}.extend(...)`.",
        )
    elif (v.is_known_str(target_name) or _is_string_expr(val.right, v)) and target_name not in scope.reported_str_concat_vars:
        scope.reported_str_concat_vars.add(target_name)
        v.add(
            rule="py-string-concat-in-loop",
            severity="high",
            score=86,
            node=node,
            message=f"String concatenation (`{target_name} = {target_name} + ...`) inside a loop copies O(N^2) characters.",
            fix="Accumulate fragments in a `list` and call `''.join(parts)` after the loop.",
        )


def check_core_import(v: UnifiedPerfAstVisitor, node: ast.Import | ast.ImportFrom) -> None:
    if v.loop_depth == 0 or v.is_cold:
        return
    v.add(
        rule="py-global-import-in-loop",
        severity="high",
        score=80,
        node=node,
        message="Executing an `import` statement inside a loop acquires the import lock and looks up `sys.modules` on every iteration.",
        fix="Hoist the `import` to module scope (or before the loop if lazy loading is intentional).",
    )


def check_core_for(v: UnifiedPerfAstVisitor, node: ast.For | ast.AsyncFor) -> None:
    if v.is_cold:
        return
    # Rule 9: for k in d.keys(): ... d[k] ...
    if (
        isinstance(node.iter, ast.Call)
        and isinstance(node.iter.func, ast.Attribute)
        and node.iter.func.attr == "keys"
        and not node.iter.args
        and not node.iter.keywords
        and isinstance(node.target, ast.Name)
        and isinstance(node.iter.func.value, ast.Name)
    ):
        dict_name = node.iter.func.value.id
        key_name = node.target.id
        # Check whether body reads dict_name[key_name] without mutating dict_name
        mutates = False
        reads_indexer = False
        for child in ast.walk(ast.Module(body=node.body, type_ignores=[])):
            if isinstance(child, ast.Subscript) and isinstance(child.value, ast.Name) and child.value.id == dict_name:
                if isinstance(child.ctx, (ast.Store, ast.Del)):
                    mutates = True
                elif isinstance(child.slice, ast.Name) and child.slice.id == key_name:
                    reads_indexer = True
            elif isinstance(child, ast.Call) and isinstance(child.func, ast.Attribute):
                if isinstance(child.func.value, ast.Name) and child.func.value.id == dict_name:
                    if child.func.attr in {"pop", "clear", "setdefault", "update", "popitem"}:
                        mutates = True
        if reads_indexer and not mutates:
            v.add(
                rule="py-dict-keys-iteration",
                severity="medium",
                score=72,
                node=node,
                message=f"Iterating `for {key_name} in {dict_name}.keys()` and indexing `{dict_name}[{key_name}]` re-hashes every key on every iteration.",
                fix=f"Iterate `for {key_name}, value in {dict_name}.items():` directly.",
            )


def check_core_compare(v: UnifiedPerfAstVisitor, node: ast.Compare) -> None:
    if v.is_cold or len(node.ops) != 1 or len(node.comparators) != 1:
        return
    if not isinstance(node.ops[0], (ast.In, ast.NotIn)):
        return
    comp = node.comparators[0]

    # Rule 5: x in list_var inside a loop
    if v.loop_depth > 0 and isinstance(comp, ast.Name) and v.is_known_list(comp.id):
        # Skip small inline list literals assigned inside the same loop
        if v.current_scope.var_decl_loop_depth.get(comp.id, -1) < v.loop_depth:
            v.add(
                rule="py-list-membership-in-loop",
                severity="high",
                score=86,
                node=node,
                message=f"Membership test `in {comp.id}` inside a loop scans a `list` linearly (O(N*M)).",
                fix=f"Convert `{comp.id}` to a `set` / `frozenset` before the loop for O(1) membership lookups.",
            )


def check_core_comprehension(v: UnifiedPerfAstVisitor, node: ast.ListComp | ast.SetComp | ast.DictComp | ast.GeneratorExp) -> None:
    if v.is_cold:
        return
    # Rule 6: [x for x in items if x in known_list]
    for gen in node.generators:
        for cond in gen.ifs:
            for sub in ast.walk(cond):
                if (
                    isinstance(sub, ast.Compare)
                    and len(sub.ops) == 1
                    and isinstance(sub.ops[0], (ast.In, ast.NotIn))
                    and len(sub.comparators) == 1
                    and isinstance(sub.comparators[0], ast.Name)
                    and v.is_known_list(sub.comparators[0].id)
                ):
                    target_list = sub.comparators[0].id
                    v.add(
                        rule="py-nested-membership-comprehension",
                        severity="high",
                        score=84,
                        node=sub,
                        message=f"Comprehension filters with `in {target_list}` where `{target_list}` is a `list` (O(N*M) scan).",
                        fix=f"Convert `{target_list}` to a `set` before the comprehension (`{target_list}_set = set({target_list})`).",
                    )


def check_core_subscript(v: UnifiedPerfAstVisitor, node: ast.Subscript) -> None:
    if v.is_cold:
        return
    # Rule 8: sorted(xs)[0] / sorted(xs)[-1] -> min(xs) / max(xs)
    if (
        isinstance(node.value, ast.Call)
        and isinstance(node.value.func, ast.Name)
        and node.value.func.id == "sorted"
        and len(node.value.args) == 1
        and (_is_const_zero(node.slice) or _is_const_neg_one(node.slice))
    ):
        is_rev = any(
            kw.arg == "reverse" and isinstance(kw.value, ast.Constant) and kw.value.value is True
            for kw in node.value.keywords
        )
        want_max = (_is_const_neg_one(node.slice) and not is_rev) or (_is_const_zero(node.slice) and is_rev)
        replacement = "max" if want_max else "min"
        v.add(
            rule="py-sorted-then-index-zero",
            severity="high" if v.loop_depth > 0 else "medium",
            score=82 if v.loop_depth > 0 else 72,
            node=node,
            message="`sorted(iterable)[0/-1]` allocates and sorts the entire sequence in O(N log N) solely to pick one extreme element.",
            fix=f"Use `{replacement}(iterable, key=...)` for O(N) time and O(1) memory.",
        )


def check_core_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold:
        return

    # Rule 7: any([...]) / all([...]) / sum([...]) / min([...]) / max([...])
    if isinstance(node.func, ast.Name) and node.func.id in _GEN_PREF_BUILTINS:
        if len(node.args) == 1 and isinstance(node.args[0], ast.ListComp):
            fn_name = node.func.id
            v.add(
                rule="py-list-comp-in-any-all-sum",
                severity="high" if v.loop_depth > 0 else "medium",
                score=80 if v.loop_depth > 0 else 70,
                node=node,
                message=f"`{fn_name}([...])` eagerly materializes a full intermediate `list` instead of streaming/short-circuiting.",
                fix=f"Replace the brackets with a generator expression: `{fn_name}(... for ... in ...)`.",
            )
            return

    if not isinstance(node.func, ast.Attribute):
        # Direct imported `deepcopy(...)` inside loop
        if (
            v.loop_depth > 0
            and isinstance(node.func, ast.Name)
            and node.func.id == "deepcopy"
            and v.is_imported_from("deepcopy", "copy")
        ):
            v.add(
                rule="py-deepcopy-in-loop",
                severity="high",
                score=84,
                node=node,
                message="`deepcopy(...)` inside a loop recursively traverses and allocates full object graphs on every iteration.",
                fix="Prefer shallow copies (`dict(x)`, `list(x)`, `dataclasses.replace(...)`) or copy only mutated fields.",
            )
        return

    attr = node.func.attr
    recv = node.func.value
    dotted = _dotted_name(node.func)

    # Rule 2: re.compile / re.match / re.search / re.sub / re.findall inside a loop
    if v.loop_depth > 0 and isinstance(recv, ast.Name) and recv.id == "re" and attr in _RE_METHODS and v.has_import("re"):
        if node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
            max_iters = v.max_loop_iterations
            if max_iters == 0:
                return
            if max_iters is not None and max_iters <= 4:
                severity = "low"
                score = 52
                msg = f"`re.{attr}(...)` with a constant pattern inside a fixed {max_iters}-iteration loop repeats regex cache lookup on each iteration (CPython caches compiled patterns in `re._cache`)."
            elif max_iters is not None and max_iters <= 16:
                severity = "medium"
                score = 68
                msg = f"`re.{attr}(...)` with a constant pattern inside a fixed {max_iters}-iteration loop repeats regex cache lookup on every iteration."
            else:
                severity = "high"
                score = 84 if attr == "compile" else 80
                msg = f"`re.{attr}(...)` with a constant pattern inside a loop repeats regex cache lookup/compilation on every iteration."
            v.add(
                rule="py-regex-compile-in-loop",
                severity=severity,
                score=score,
                node=node,
                message=msg,
                fix="Hoist `PATTERN = re.compile(...)` to module scope and call `PATTERN.{method}(...)` inside the loop.".format(
                    method="match" if attr == "compile" else attr
                ),
            )
            return

    # Rule 3: list.insert(0, x) inside a loop
    if v.loop_depth > 0 and attr == "insert" and len(node.args) == 2 and _is_const_zero(node.args[0]):
        if not (isinstance(recv, ast.Name) and v.is_known_non_list(recv.id)):
            v.add(
                rule="py-list-insert-zero-in-loop",
                severity="critical",
                score=92,
                node=node,
                message="`list.insert(0, ...)` inside a loop shifts every existing element right on every iteration (O(N^2)).",
                fix="Use `collections.deque.appendleft(...)` (O(1)) or `list.append(...)` followed by `list.reverse()` after the loop.",
            )
            return

    # Rule 4: list.pop(0) inside a loop
    if v.loop_depth > 0 and attr == "pop" and len(node.args) == 1 and _is_const_zero(node.args[0]):
        if not (isinstance(recv, ast.Name) and (v.is_known_dict(recv.id) or v.is_known_non_list(recv.id))):
            v.add(
                rule="py-list-pop-zero-in-loop",
                severity="critical",
                score=92,
                node=node,
                message="`list.pop(0)` inside a loop shifts all remaining elements left on every iteration (O(N^2)).",
                fix="Use `collections.deque` with `deque.popleft()` for O(1) FIFO pops.",
            )
            return

    # Rule 10: json.loads(json.dumps(obj))
    if (
        dotted == "json.loads"
        and len(node.args) == 1
        and isinstance(node.args[0], ast.Call)
        and _dotted_name(node.args[0].func) == "json.dumps"
    ):
        v.add(
            rule="py-json-deepcopy-roundtrip",
            severity="high",
            score=84,
            node=node,
            message="`json.loads(json.dumps(...))` serializes and re-parses an entire JSON string solely to copy data.",
            fix="Use `copy.deepcopy(...)` or explicit structural/shallow copying instead.",
        )
        return

    # Rule 11: copy.deepcopy(...) inside a loop
    if v.loop_depth > 0 and dotted == "copy.deepcopy":
        v.add(
            rule="py-deepcopy-in-loop",
            severity="high",
            score=84,
            node=node,
            message="`copy.deepcopy(...)` inside a loop recursively clones entire object graphs per iteration.",
            fix="Prefer shallow copies (`dict(x)`, `list(x)`) or copy only mutated sub-objects.",
        )
        return

    # Rule 12: logger.debug(f"...") / logging.info("...".format(...))
    if attr in _LOGGER_METHODS and node.args:
        recv_name = _dotted_name(recv).lower()
        is_logger = (
            recv_name == "logging"
            or recv_name.endswith(("logger", "log", "_log", "_logger"))
            or recv_name in {"log", "logger"}
        )
        if is_logger:
            msg_arg = node.args[1] if attr == "log" and len(node.args) >= 2 else node.args[0]
            # Only flag eager f-string/format on debug/info (hot verbose levels) or inside loops
            is_hot_level = attr in {"debug", "info"} or v.loop_depth > 0
            if is_hot_level and _is_eager_format_expr(msg_arg):
                v.add(
                    rule="py-logger-eager-fstring",
                    severity="high" if v.loop_depth > 0 else "medium",
                    score=76 if v.loop_depth > 0 else 64,
                    node=node,
                    message=f"Eager string formatting inside `{recv_name}.{attr}(...)` allocates formatted strings even when `{attr}` logging is disabled.",
                    fix=f"Pass lazy `%`-style formatting arguments: `{recv_name}.{attr}('msg %s', val)`.",
                )


def _is_eager_format_expr(node: ast.AST) -> bool:
    if isinstance(node, ast.JoinedStr):
        return any(isinstance(part, ast.FormattedValue) for part in node.values)
    if (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "format"
        and isinstance(node.func.value, ast.Constant)
        and isinstance(node.func.value.value, str)
    ):
        return True
    if (
        isinstance(node, ast.BinOp)
        and isinstance(node.op, ast.Mod)
        and isinstance(node.left, ast.Constant)
        and isinstance(node.left.value, str)
    ):
        return True
    return False
