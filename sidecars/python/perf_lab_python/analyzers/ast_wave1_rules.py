"""Wave 1 Python AST rules (13 rules): mined from Django, Pydantic, SQLAlchemy, FastAPI, Starlette, Uvicorn, AIOHTTP, Celery, Pytest."""

from __future__ import annotations

import ast
import re
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_REGEX_META_CHARS = set(r".^$*+?{}[]\|()")
_ASYNC_IO_METHODS = frozenset(
    {
        "get",
        "post",
        "put",
        "patch",
        "delete",
        "request",
        "fetchrow",
        "fetchval",
        "execute",
        "executemany",
        "query",
        "scalar",
        "scalars",
        "commit",
    }
)
_ASYNC_IO_RECEIVER_HINTS = (
    "client",
    "session",
    "http",
    "conn",
    "connection",
    "db",
    "pool",
    "cursor",
    "redis",
    "cache",
    "api",
    "rpc",
    "sock",
    "socket",
    "transport",
)
_STAT_METHODS = frozenset({"exists", "is_file", "is_dir", "is_symlink", "stat", "lstat"})
_SETDEFAULT_ALLOC_CALLS = frozenset({"list", "dict", "set", "defaultdict", "Counter", "deque"})
_SUBPROC_SHELL_FUNCS = frozenset({"run", "call", "check_call", "check_output", "Popen"})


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


def _is_plain_literal_regex(pattern: str) -> bool:
    if not pattern:
        return False
    return not any(ch in _REGEX_META_CHARS for ch in pattern)


def check_wave1_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold:
        return

    # Wave 1 Rule 1: set([...]) / dict([(k, v) for ...]) / frozenset([...])
    if isinstance(node.func, ast.Name) and node.func.id in {"set", "frozenset", "dict"}:
        if len(node.args) == 1 and not node.keywords and isinstance(node.args[0], ast.ListComp):
            fn = node.func.id
            if fn == "set":
                fix = "Use a set comprehension directly: `{expr for x in iterable}`."
            elif fn == "dict":
                fix = "Use a dict comprehension directly: `{k: v for ... in iterable}`."
            else:
                fix = "Pass a generator expression directly: `frozenset(expr for x in iterable)`."
            v.add(
                rule="py-redundant-list-around-comp-for-set-dict",
                severity="high" if v.loop_depth > 0 else "medium",
                score=78 if v.loop_depth > 0 else 68,
                node=node,
                message=f"`{fn}([...])` materializes a throwaway intermediate `list` before building the `{fn}`.",
                fix=fix,
            )
            return

    # Wave 1 Rule 2: sum(lists, []) / sum(tuples, ()) / sum(strings, "") -> O(N^2) quadratic flattening
    if isinstance(node.func, ast.Name) and node.func.id == "sum":
        start_node: ast.AST | None = None
        if len(node.args) == 2:
            start_node = node.args[1]
        else:
            for kw in node.keywords:
                if kw.arg == "start":
                    start_node = kw.value
        if start_node is not None and (
            isinstance(start_node, (ast.List, ast.Tuple))
            or (isinstance(start_node, ast.Constant) and isinstance(start_node.value, (str, bytes)))
        ):
            v.add(
                rule="py-sum-of-lists-quadratic",
                severity="critical",
                score=94,
                node=node,
                message="`sum(iterable, []/()/...)` concatenates sequences in O(N^2) time and memory by copying the accumulator on every step.",
                fix="Flatten in O(N) with `[item for sub in iterable for item in sub]` or `list(itertools.chain.from_iterable(iterable))` (or `''.join(...)` for strings).",
            )
            return

    # Wave 1 Rule 3: list(map(lambda ...)) / list(filter(lambda ...))
    if (
        isinstance(node.func, ast.Name)
        and node.func.id in {"list", "set", "tuple"}
        and len(node.args) == 1
        and isinstance(node.args[0], ast.Call)
        and isinstance(node.args[0].func, ast.Name)
        and node.args[0].func.id in {"map", "filter"}
        and node.args[0].args
        and isinstance(node.args[0].args[0], ast.Lambda)
    ):
        outer = node.func.id
        inner = node.args[0].func.id
        v.add(
            rule="py-map-filter-lambda",
            severity="high" if v.loop_depth > 0 else "medium",
            score=76 if v.loop_depth > 0 else 66,
            node=node,
            message=f"`{outer}({inner}(lambda ...))` allocates a Python lambda frame per element instead of using an inlined comprehension.",
            fix="Replace with a list/set comprehension (`[expr for x in iterable]` / `[x for x in iterable if cond]`), ~2x faster in CPython 3.12+.",
        )
        return

    # Wave 1 Rule 4: re.sub(plain_literal, repl, s) -> s.replace(plain_literal, repl)
    if isinstance(node.func, ast.Attribute) and node.func.attr == "sub":
        if (
            isinstance(node.func.value, ast.Name)
            and node.func.value.id == "re"
            and v.has_import("re")
            and len(node.args) >= 3
            and not node.keywords
            and len(node.args) == 3
            and isinstance(node.args[0], ast.Constant)
            and isinstance(node.args[0].value, str)
            and isinstance(node.args[1], ast.Constant)
            and isinstance(node.args[1].value, str)
            and "\\" not in node.args[1].value
            and _is_plain_literal_regex(node.args[0].value)
        ):
            v.add(
                rule="py-re-sub-plain-literal",
                severity="high" if v.loop_depth > 0 else "medium",
                score=82 if v.loop_depth > 0 else 70,
                node=node,
                message=f"`re.sub({node.args[0].value!r}, ...)` uses the regex engine for a plain literal string without metacharacters or flags.",
                fix=f"Use `str.replace({node.args[0].value!r}, {node.args[1].value!r})` (~5-20x faster in CPython).",
            )
            return

    # Loop-scoped Wave 1 rules below
    if v.loop_depth == 0:
        return

    dotted = _dotted(node.func)

    # Wave 1 Rule 5: datetime.strptime(...) inside a loop
    if (
        isinstance(node.func, ast.Attribute)
        and node.func.attr == "strptime"
        and (dotted.endswith("datetime.strptime") or dotted == "time.strptime")
    ):
        v.add(
            rule="py-datetime-strptime-in-loop",
            severity="high",
            score=84,
            node=node,
            message=f"`{dotted}(...)` inside a loop compiles/matches format regexes on every iteration.",
            fix="Use `datetime.fromisoformat(...)` (~30x faster for ISO-8601) or cache/vectorize timestamp parsing.",
        )
        return

    # Wave 1 Rule 6: yaml.safe_load / yaml.load(..., Loader=SafeLoader) inside a loop
    if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name) and node.func.value.id == "yaml":
        if node.func.attr == "safe_load" or (
            node.func.attr == "load"
            and any(
                kw.arg == "Loader" and "CLoader" not in _dotted(kw.value) and "CSafeLoader" not in _dotted(kw.value)
                for kw in node.keywords
            )
        ):
            v.add(
                rule="py-yaml-load-without-cloader",
                severity="high",
                score=84,
                node=node,
                message=f"`yaml.{node.func.attr}(...)` inside a loop uses the pure-Python YAML parser instead of libyaml `CSafeLoader`.",
                fix="Use `yaml.load(stream, Loader=yaml.CSafeLoader)` (with `SafeLoader` fallback) for 10-30x faster YAML parsing.",
            )
            return

    # Wave 1 Rule 7: subprocess.*(..., shell=True) or os.system(...) inside a loop
    if dotted == "os.system" or (
        isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "subprocess"
        and node.func.attr in _SUBPROC_SHELL_FUNCS
        and any(kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True for kw in node.keywords)
    ):
        v.add(
            rule="py-subprocess-shell-true-in-loop",
            severity="critical",
            score=90,
            node=node,
            message=f"`{dotted}(..., shell=True)` inside a loop forks a separate `/bin/sh` process on every iteration.",
            fix="Pass an argument list with `shell=False` and batch work into a single subprocess or native Python API.",
        )
        return

    # Wave 1 Rule 8: typing.get_type_hints(...) or inspect.signature(...) inside a loop
    if dotted in {"typing.get_type_hints", "get_type_hints", "inspect.signature"} and (
        dotted.startswith(("typing.", "inspect.")) or v.is_imported_from("get_type_hints", "typing")
    ):
        v.add(
            rule="py-typing-get-type-hints-in-loop",
            severity="high",
            score=82,
            node=node,
            message=f"`{dotted}(...)` inside a loop repeats expensive runtime type-annotation / signature introspection on every iteration.",
            fix="Hoist outside the loop or memoize with `@functools.lru_cache`.",
        )
        return

    if not isinstance(node.func, ast.Attribute):
        return

    attr = node.func.attr
    recv = node.func.value

    # Wave 1 Rule 9: known_list.remove(x) inside a loop -> O(N^2)
    if attr == "remove" and len(node.args) == 1 and isinstance(recv, ast.Name) and v.is_known_list(recv.id):
        if v.current_scope.var_decl_loop_depth.get(recv.id, -1) < v.loop_depth:
            v.add(
                rule="py-list-remove-in-loop",
                severity="high",
                score=86,
                node=node,
                message=f"`{recv.id}.remove(...)` inside a loop linearly scans and shifts the list on every iteration (O(N^2)).",
                fix="Use a `set` for O(1) removals or rebuild the filtered list in one pass with a list comprehension.",
            )
            return

    # Wave 1 Rule 10: known_list.index(x) inside a loop -> O(N^2)
    if attr == "index" and len(node.args) >= 1 and isinstance(recv, ast.Name) and v.is_known_list(recv.id):
        if v.current_scope.var_decl_loop_depth.get(recv.id, -1) < v.loop_depth:
            v.add(
                rule="py-list-index-in-loop",
                severity="high",
                score=86,
                node=node,
                message=f"`{recv.id}.index(...)` inside a loop performs an O(N) linear scan on every iteration (O(N^2)).",
                fix=f"Build a lookup dict `index_map = {{v: i for i, v in enumerate({recv.id})}}` once before the loop.",
            )
            return

    # Wave 1 Rule 11: d.setdefault(k, []) / d.setdefault(k, {}) / d.setdefault(k, set()) inside a loop
    if attr == "setdefault" and len(node.args) == 2:
        default_arg = node.args[1]
        is_eager_alloc = (
            isinstance(default_arg, (ast.List, ast.Dict, ast.Set, ast.ListComp, ast.DictComp, ast.SetComp))
            or (
                isinstance(default_arg, ast.Call)
                and isinstance(default_arg.func, ast.Name)
                and default_arg.func.id in _SETDEFAULT_ALLOC_CALLS
            )
        )
        if is_eager_alloc:
            v.add(
                rule="py-dict-setdefault-alloc-in-loop",
                severity="medium",
                score=74,
                node=node,
                message="`dict.setdefault(k, <fresh container>)` inside a loop allocates and discards a new container on every cache hit.",
                fix="Use `collections.defaultdict(...)` or `if k not in d: d[k] = ...` to allocate only on misses.",
            )
            return


def check_wave1_compare(v: UnifiedPerfAstVisitor, node: ast.Compare) -> None:
    if v.is_cold or v.loop_depth == 0 or len(node.ops) != 1 or len(node.comparators) != 1:
        return
    if not isinstance(node.ops[0], (ast.In, ast.NotIn)):
        return
    comp = node.comparators[0]

    # Wave 1 Rule 12: x in list(d) / x in tuple(s) / x in d.keys() inside a loop
    if isinstance(comp, ast.Call):
        if isinstance(comp.func, ast.Name) and comp.func.id in {"list", "tuple"} and len(comp.args) == 1:
            v.add(
                rule="py-membership-on-dict-keys-or-list",
                severity="high",
                score=86,
                node=node,
                message=f"Membership test `in {comp.func.id}(...)` inside a loop copies the entire collection into a `{comp.func.id}` and scans linearly (O(N^2)).",
                fix="Test membership directly against the `dict`/`set`, or convert to a `set` once before the loop.",
            )
        elif (
            isinstance(comp.func, ast.Attribute)
            and comp.func.attr == "keys"
            and not comp.args
            and not comp.keywords
            and isinstance(comp.func.value, ast.Name)
            and v.is_known_dict(comp.func.value.id)
        ):
            v.add(
                rule="py-membership-on-dict-keys-or-list",
                severity="medium",
                score=70,
                node=node,
                message=f"Membership test `in {comp.func.value.id}.keys()` inside a loop allocates a `dict_keys` view on every iteration.",
                fix=f"Test `in {comp.func.value.id}` directly (avoids attribute lookup and view allocation).",
            )


def check_wave1_await(v: UnifiedPerfAstVisitor, node: ast.Await) -> None:
    if v.is_cold or v.loop_depth == 0 or v.async_fn_depth == 0:
        return
    # Wave 1 Rule 13a: Serial `await client.get(...)` / `await session.execute(...)` inside a loop
    call = node.value
    if not (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)):
        return
    attr = call.func.attr
    if attr not in _ASYNC_IO_METHODS:
        return
    recv_lower = _dotted(call.func.value).lower()
    if any(hint in recv_lower for hint in _ASYNC_IO_RECEIVER_HINTS):
        v.add(
            rule="py-sequential-await-in-loop",
            severity="high",
            score=84,
            node=node,
            message=f"Sequential `await {recv_lower}.{attr}(...)` inside a loop serializes I/O round-trips (N * RTT latency).",
            fix="Batch requests concurrently with `asyncio.gather(...)` / `asyncio.TaskGroup` (with a `Semaphore` bound) or a bulk query.",
        )


def check_wave1_loop_body(v: UnifiedPerfAstVisitor, node: ast.For | ast.AsyncFor | ast.While) -> None:
    """Checks loop-body-level patterns: repeated stat() syscalls on the same Path variable."""
    if v.is_cold:
        return
    # os.scandir() yields DirEntry objects which already cache stat/d_type metadata
    if isinstance(node, ast.For) and isinstance(node.iter, ast.Call):
        iter_dotted = _dotted(node.iter.func).lower()
        if "scandir" in iter_dotted:
            return

    # Wave 1 Rule 13b: Multiple stat-issuing Path calls (e.g. p.exists() and p.is_file()) in same loop body
    path_stat_calls: dict[str, list[tuple[str, ast.Call]]] = {}
    for stmt in node.body:
        # Walk direct statements without descending into nested loops/defs
        stack: list[ast.AST] = [stmt]
        while stack:
            cur = stack.pop()
            if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.For, ast.AsyncFor, ast.While)):
                continue
            if (
                isinstance(cur, ast.Call)
                and isinstance(cur.func, ast.Attribute)
                and cur.func.attr in _STAT_METHODS
                and not cur.args
                and isinstance(cur.func.value, ast.Name)
            ):
                var = cur.func.value.id
                if var not in {"os", "self", "cls"} and "direntry" not in var.lower() and "dir_entry" not in var.lower():
                    path_stat_calls.setdefault(var, []).append((cur.func.attr, cur))
            stack.extend(ast.iter_child_nodes(cur))

    for var, calls in path_stat_calls.items():
        distinct_methods = {m for m, _ in calls}
        if len(distinct_methods) >= 2:
            # Avoid false positives on non-Path objects unless 'exists' or 'stat'/'is_file'/'is_dir' combo
            if distinct_methods & {"is_file", "is_dir", "stat", "lstat"}:
                first_call = calls[0][1]
                methods_str = ", ".join(sorted(distinct_methods))
                v.add(
                    rule="py-pathlib-stat-calls-repeated-in-loop",
                    severity="medium",
                    score=76,
                    node=first_call,
                    message=f"Calling multiple stat-based checks ({methods_str}) on `{var}` in the same loop issues redundant kernel `stat(2)` syscalls per entry.",
                    fix=f"Call `st = {var}.stat()` once (with `stat.S_ISREG`/`S_ISDIR`) or iterate with `os.scandir()` which caches `DirEntry` stat info.",
                )
