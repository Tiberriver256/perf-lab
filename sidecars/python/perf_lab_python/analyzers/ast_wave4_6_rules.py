"""Waves 4-6 Python AST rules (6 rules): CLI startup import bloat, star-unpack O(N^2), regex slicing, lazy iterator materialization."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_HEAVY_CLI_STDLIB = frozenset(
    {
        "inspect",
        "uuid",
        "difflib",
        "tarfile",
        "zipfile",
        "ctypes",
        "platform",
        "doctest",
        "xml",
        "sqlite3",
    }
)
_LAZY_ITER_FUNCS = frozenset({"rglob", "glob", "iterdir", "walk", "scandir", "finditer"})
_LAZY_ITER_BUILTINS = frozenset({"map", "filter", "zip", "enumerate", "reversed"})
_WALK_CALL_NAMES = frozenset({"rglob", "glob", "iterdir", "walk", "scandir"})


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


def check_wave4_6_module(v: UnifiedPerfAstVisitor, tree: ast.Module) -> None:
    """Wave 4 Rule 1: Detect heavy stdlib imports at module top-level used only in 1-2 cold/optional functions."""
    # Check whether `from __future__ import annotations` is active (annotations won't evaluate at import time)
    has_future_ann = any(
        isinstance(stmt, ast.ImportFrom)
        and stmt.module == "__future__"
        and any(a.name == "annotations" for a in stmt.names)
        for stmt in tree.body
    )

    top_heavy: dict[str, tuple[str, ast.AST]] = {}
    for stmt in tree.body:
        if isinstance(stmt, ast.Import):
            for alias in stmt.names:
                root = alias.name.split(".")[0]
                local = alias.asname or root
                if root in _HEAVY_CLI_STDLIB and not local.startswith("_"):
                    top_heavy[local] = (root, stmt)

    if not top_heavy:
        return

    # Count where each imported name is referenced: module/class top-level vs inside specific functions
    used_at_import_time: set[str] = set()
    used_in_funcs: dict[str, set[str]] = {k: set() for k in top_heavy}

    def scan_expr(node: ast.AST, func_id: str | None) -> None:
        for sub in ast.walk(node):
            if isinstance(sub, ast.Name) and sub.id in top_heavy:
                if func_id is None:
                    used_at_import_time.add(sub.id)
                else:
                    used_in_funcs[sub.id].add(func_id)

    def walk_body(stmts: list[ast.stmt], func_id: str | None) -> None:
        for s in stmts:
            if isinstance(s, (ast.Import, ast.ImportFrom)):
                continue
            if isinstance(s, ast.If):
                if (isinstance(s.test, ast.Name) and s.test.id == "TYPE_CHECKING") or (
                    isinstance(s.test, ast.Attribute) and s.test.attr == "TYPE_CHECKING"
                ):
                    continue
                scan_expr(s.test, func_id)
                walk_body(s.body, func_id)
                walk_body(s.orelse, func_id)
            elif isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)):
                # Decorators and default values execute at import time!
                for dec in s.decorator_list:
                    scan_expr(dec, func_id)
                for d in s.args.defaults + [x for x in s.args.kw_defaults if x is not None]:
                    scan_expr(d, func_id)
                if not has_future_ann:
                    for arg in s.args.posonlyargs + s.args.args + s.args.kwonlyargs:
                        if arg.annotation:
                            scan_expr(arg.annotation, func_id)
                    if s.returns:
                        scan_expr(s.returns, func_id)
                fid = f"{s.name}@{s.lineno}"
                walk_body(s.body, fid)
            elif isinstance(s, ast.ClassDef):
                for dec in s.decorator_list:
                    scan_expr(dec, func_id)
                for base in s.bases:
                    scan_expr(base, func_id)
                walk_body(s.body, func_id)
            else:
                scan_expr(s, func_id)

    walk_body(tree.body, None)

    for local, (mod_name, import_node) in top_heavy.items():
        if local in used_at_import_time:
            continue
        fns = used_in_funcs[local]
        # Only flag when used in exactly 1 function (highest precision, zero noise on modules built around that library)
        if len(fns) == 1:
            only_fn = next(iter(fns)).split("@")[0]
            v.add(
                rule="py-eager-heavy-stdlib-import-cold-only",
                severity="medium",
                score=72,
                node=import_node,
                message=f"Top-level `import {mod_name}` adds startup latency to every import of this module even though it is only referenced inside `{only_fn}()`.",
                fix=f"Move `import {mod_name}` inside `{only_fn}()` (lazy import) to speed up CLI/package startup.",
            )


def check_wave4_6_assign(v: UnifiedPerfAstVisitor, node: ast.Assign) -> None:
    if v.is_cold or v.loop_depth == 0:
        return
    if len(node.targets) != 1:
        return
    target = node.targets[0]
    val = node.value

    # Wave 4 Rule 2: `acc = [*acc, x]` or `d[k] = [*d.get(k, []), x]` inside a loop -> O(N^2) list rebuild
    if isinstance(val, ast.List) and any(isinstance(elt, ast.Starred) for elt in val.elts):
        target_name = target.id if isinstance(target, ast.Name) else (
            target.value.id if isinstance(target, ast.Subscript) and isinstance(target.value, ast.Name) else None
        )
        if not target_name:
            return
        if isinstance(target, ast.Name) and v.current_scope.var_decl_loop_depth.get(target_name, -1) >= v.loop_depth:
            return
        for elt in val.elts:
            if isinstance(elt, ast.Starred):
                # Case A: acc = [*acc, ...]
                if isinstance(elt.value, ast.Name) and elt.value.id == target_name:
                    v.add(
                        rule="py-star-unpack-concat-in-loop",
                        severity="high",
                        score=86,
                        node=node,
                        message=f"Star-unpacking `{target_name} = [*{target_name}, ...]` inside a loop copies the entire list on every iteration (O(N^2)).",
                        fix=f"Mutate in place with `{target_name}.append(...)` or `{target_name}.extend(...)`.",
                    )
                    return
                # Case B: d[k] = [*d.get(k, []), ...]
                if (
                    isinstance(target, ast.Subscript)
                    and isinstance(elt.value, ast.Call)
                    and isinstance(elt.value.func, ast.Attribute)
                    and elt.value.func.attr == "get"
                    and isinstance(elt.value.func.value, ast.Name)
                    and elt.value.func.value.id == target_name
                ):
                    v.add(
                        rule="py-star-unpack-concat-in-loop",
                        severity="high",
                        score=86,
                        node=node,
                        message=f"Rebuilding `{target_name}[k] = [*{target_name}.get(k, []), ...]` inside a loop copies the list on every iteration (O(N^2)).",
                        fix=f"Use `defaultdict(list)` or `{target_name}.setdefault(k, []).extend(...)` / `.append(...)`.",
                    )
                    return


def check_wave4_6_for(v: UnifiedPerfAstVisitor, node: ast.For | ast.AsyncFor) -> None:
    if v.is_cold:
        return

    # Wave 6 Rule 4: `for x in list(dir.rglob(...))` / `for x in list(map(...))` -> redundant full materialization
    if (
        isinstance(node.iter, ast.Call)
        and isinstance(node.iter.func, ast.Name)
        and node.iter.func.id == "list"
        and len(node.iter.args) == 1
        and isinstance(node.iter.args[0], ast.Call)
    ):
        inner = node.iter.args[0]
        is_lazy = (
            (isinstance(inner.func, ast.Name) and inner.func.id in _LAZY_ITER_BUILTINS)
            or (isinstance(inner.func, ast.Attribute) and inner.func.attr in _LAZY_ITER_FUNCS)
        )
        if is_lazy:
            v.add(
                rule="py-redundant-list-around-generator-in-for",
                severity="high" if v.loop_depth > 0 else "medium",
                score=80 if v.loop_depth > 0 else 70,
                node=node.iter,
                message="Wrapping a lazy iterator in `list(...)` inside a `for` header materializes all items into memory before iterating.",
                fix="Iterate directly over the generator/iterator without `list(...)`.",
            )

    # Wave 5 Rule 6: `for x in a + b:` inside an outer loop allocates concatenated lists every outer iteration
    if v.loop_depth > 0 and isinstance(node.iter, ast.BinOp) and isinstance(node.iter.op, ast.Add):
        if isinstance(node.iter.left, (ast.Name, ast.Attribute, ast.BinOp)) and isinstance(node.iter.right, (ast.Name, ast.Attribute)):
            # Check at least one operand is known list or not a string/number
            is_str_or_num = (
                (isinstance(node.iter.left, ast.Constant))
                or (isinstance(node.iter.right, ast.Constant))
                or (isinstance(node.iter.left, ast.Name) and v.is_known_str(node.iter.left.id))
            )
            if not is_str_or_num:
                v.add(
                    rule="py-list-concat-in-for-iter",
                    severity="medium",
                    score=74,
                    node=node.iter,
                    message="Concatenating sequences (`a + b`) inside a nested `for` loop header allocates and copies a temporary list on every outer iteration.",
                    fix="Stream both sequences with zero copies using `itertools.chain(a, b)`.",
                )

    # Wave 6 Rule 5: `for p in dir.rglob(...): ... p.resolve()` -> O(depth) lstat syscalls per file
    iter_node = node.iter
    if (
        isinstance(iter_node, ast.Call)
        and isinstance(iter_node.func, ast.Name)
        and iter_node.func.id == "list"
        and len(iter_node.args) == 1
    ):
        iter_node = iter_node.args[0]
    if (
        isinstance(iter_node, ast.Call)
        and isinstance(iter_node.func, ast.Attribute)
        and iter_node.func.attr in _WALK_CALL_NAMES
        and isinstance(node.target, ast.Name)
    ):
        pvar = node.target.id
        for stmt in node.body:
            for child in ast.walk(stmt):
                if (
                    isinstance(child, ast.Call)
                    and isinstance(child.func, ast.Attribute)
                    and child.func.attr == "resolve"
                    and not child.args
                    and isinstance(child.func.value, ast.Name)
                    and child.func.value.id == pvar
                ):
                    v.add(
                        rule="py-path-resolve-in-walk-loop",
                        severity="medium",
                        score=76,
                        node=child,
                        message=f"Calling `{pvar}.resolve()` on every entry inside a directory walk issues O(depth) `lstat(2)` syscalls per file.",
                        fix="Resolve the root directory once before walking and join relative paths (or use `os.scandir()`).",
                    )
                    return


def check_wave4_6_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold or v.loop_depth == 0:
        return

    # Wave 5 Rule 3: `re.match(pat, s[pos:])` / `PAT.match(s[pos:])` / `PAT.search(s[pos:])` inside a loop -> O(N^2) slicing
    if isinstance(node.func, ast.Attribute) and node.func.attr in {"match", "search", "fullmatch"}:
        str_arg: ast.AST | None = None
        is_re_mod = isinstance(node.func.value, ast.Name) and node.func.value.id == "re" and v.has_import("re")
        if is_re_mod and len(node.args) >= 2:
            str_arg = node.args[1]
        elif not is_re_mod and len(node.args) == 1:
            # Compiled Pattern.match(s[pos:]) — verify receiver looks like a regex/pattern or `re` is imported
            recv_name = _dotted(node.func.value).lower()
            if v.has_import("re") and any(h in recv_name for h in ("re", "pat", "regex", "rx", "matcher")):
                str_arg = node.args[0]

        if (
            isinstance(str_arg, ast.Subscript)
            and isinstance(str_arg.slice, ast.Slice)
            and str_arg.slice.lower is not None
            and str_arg.slice.upper is None
            and str_arg.slice.step is None
        ):
            v.add(
                rule="py-regex-match-slice-in-loop",
                severity="high",
                score=88,
                node=node,
                message=f"Passing a suffix slice `s[pos:]` to `.{node.func.attr}()` inside a loop copies the entire remaining string every iteration (O(N^2)).",
                fix=f"Use a compiled regex with zero-copy offset: `PATTERN.{node.func.attr}(s, pos)`.",
            )
