"""Waves 13-15 Python AST rules (6 rules): mined from HF Datasets, TorchVision, LangChain, Gradio, Streamlit, Prefect."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_LOCK_HINTS = ("lock", "mutex", "semaphore", "sem")
_ASYNC_LOCK_IO_METHODS = frozenset({"sleep", "get", "post", "put", "patch", "delete", "request", "execute", "fetch"})
_SUBPROC_IN_LOOP = frozenset({"subprocess.run", "subprocess.call", "subprocess.check_output", "subprocess.check_call", "subprocess.Popen"})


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


def check_wave13_15_for(v: UnifiedPerfAstVisitor, node: ast.For | ast.AsyncFor) -> None:
    if v.is_cold:
        return
    # Wave 13 Rule 1: `for k in list(d.keys()):` / `list(d.values())` / `list(d.items())` when `d` is never mutated
    if (
        isinstance(node.iter, ast.Call)
        and isinstance(node.iter.func, ast.Name)
        and node.iter.func.id == "list"
        and len(node.iter.args) == 1
        and isinstance(node.iter.args[0], ast.Call)
        and isinstance(node.iter.args[0].func, ast.Attribute)
        and node.iter.args[0].func.attr in {"keys", "values", "items"}
        and not node.iter.args[0].args
        and isinstance(node.iter.args[0].func.value, ast.Name)
    ):
        dname = node.iter.args[0].func.value.id
        view_method = node.iter.args[0].func.attr
        mutates = False
        for stmt in node.body:
            for sub in ast.walk(stmt):
                if isinstance(sub, ast.Call) and isinstance(sub.func, ast.Attribute):
                    if isinstance(sub.func.value, ast.Name) and sub.func.value.id == dname:
                        if sub.func.attr in {"pop", "popitem", "clear", "update", "setdefault"}:
                            mutates = True
                            break
                elif isinstance(sub, (ast.Delete, ast.Assign, ast.AugAssign)):
                    for s2 in ast.walk(sub):
                        if isinstance(s2, ast.Subscript) and isinstance(s2.value, ast.Name) and s2.value.id == dname:
                            mutates = True
                            break
        if not mutates:
            v.add(
                rule="py-redundant-list-dict-view-in-for",
                severity="medium",
                score=72,
                node=node.iter,
                message=f"`for ... in list({dname}.{view_method}()):` copies the entire dict view into a `list` even though `{dname}` is never mutated.",
                fix=f"Iterate `{dname}` (or `{dname}.{view_method}()`) directly without `list(...)`.",
            )


def check_wave13_15_async_with(v: UnifiedPerfAstVisitor, node: ast.AsyncWith) -> None:
    if v.is_cold:
        return
    # Wave 14 Rule 3: `async with lock: ... await asyncio.sleep(...) / await client.get(...)`
    holds_lock = any(any(h in _dotted(item.context_expr).lower() for h in _LOCK_HINTS) for item in node.items)
    if not holds_lock:
        return
    for stmt in node.body:
        for sub in ast.walk(stmt):
            if isinstance(sub, ast.Await) and isinstance(sub.value, ast.Call):
                d = _dotted(sub.value.func)
                if d == "asyncio.sleep" or (
                    isinstance(sub.value.func, ast.Attribute)
                    and sub.value.func.attr in _ASYNC_LOCK_IO_METHODS
                    and any(h in d.lower() for h in ("client", "session", "http", "asyncio"))
                ):
                    v.add(
                        rule="py-async-io-or-sleep-under-lock",
                        severity="critical",
                        score=90,
                        node=sub,
                        message=f"Awaiting `{d}(...)` while holding an `asyncio.Lock` serializes all contending coroutines across I/O or sleep latency.",
                        fix="Release the `async with` lock before sleeping or awaiting network/database I/O.",
                    )
                    return


def check_wave13_15_await(v: UnifiedPerfAstVisitor, node: ast.Await) -> None:
    if v.is_cold or v.loop_depth == 0 or v.async_fn_depth == 0:
        return
    # Wave 15 Rule 2: `await session.commit()` / `await session.flush()` inside a loop
    if isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Attribute):
        attr = node.value.func.attr
        if attr in {"commit", "flush"} and not node.value.args:
            recv_low = _dotted(node.value.func.value).lower()
            if any(h in recv_low for h in ("session", "db", "conn", "tx", "transaction")):
                v.add(
                    rule="py-async-orm-commit-in-loop",
                    severity="high",
                    score=88,
                    node=node,
                    message=f"`await {recv_low}.{attr}()` inside a loop flushes/commits a separate async DB transaction on every iteration.",
                    fix=f"Batch writes across the loop and call `await {recv_low}.{attr}()` once after the loop (or in chunks).",
                )


def check_wave13_15_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold or v.loop_depth == 0:
        return

    # Wave 14 Rule 4: `"".join(expr for x in items)` inside a loop -> listcomp is 1.3-1.4x faster on CPython 3.12!
    if (
        isinstance(node.func, ast.Attribute)
        and node.func.attr == "join"
        and len(node.args) == 1
        and isinstance(node.args[0], ast.GeneratorExp)
        and isinstance(node.func.value, ast.Constant)
        and isinstance(node.func.value.value, (str, bytes))
    ):
        v.add(
            rule="py-str-join-genexpr-in-loop",
            severity="medium",
            score=70,
            node=node,
            message="`str.join(genexpr)` inside a loop is 1.3-1.4x slower than `str.join([listcomp])` in CPython because `join()` materializes a sequence via `PySequence_Fast` anyway.",
            fix="Use a list comprehension inside `.join([...])` to leverage PEP 709 inlined comprehensions and skip generator frame overhead.",
        )
        return

    dotted = _dotted(node.func)

    # Wave 15 Rule 5: Loop-invariant `json.loads(outer_str)` inside a loop
    if (
        dotted == "json.loads"
        and len(node.args) == 1
        and isinstance(node.args[0], ast.Name)
        and node.args[0].id not in v.active_loop_vars
        and node.args[0].id in v.current_scope.var_decl_loop_depth
        and v.current_scope.var_decl_loop_depth[node.args[0].id] < v.loop_depth
        and not v.is_known_bytearray_or_mutated(node.args[0].id)
    ):
        v.add(
            rule="py-loop-invariant-json-loads",
            severity="high",
            score=84,
            node=node,
            message=f"`json.loads({node.args[0].id})` inside a loop re-parses the exact same JSON string on every iteration.",
            fix=f"Parse `data = json.loads({node.args[0].id})` once before the loop.",
        )
        return

    # Wave 13 Rule 6: `subprocess.run(...)` / `check_output(...)` inside a loop (even shell=False) spawns N OS processes
    if dotted in _SUBPROC_IN_LOOP:
        has_shell_true = any(
            kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True
            for kw in node.keywords
        )
        is_small_const_loop = v.max_loop_iterations is not None and v.max_loop_iterations <= 8
        if not has_shell_true and not is_small_const_loop:
            v.add(
                rule="py-subprocess-spawn-in-loop",
                severity="high",
                score=82,
                node=node,
                message=f"Spawning `{dotted}(...)` inside a loop forks a brand-new OS process on every iteration (~5-50ms overhead each).",
                fix="Pass all target arguments to a single batched subprocess invocation or replace with an in-process Python library.",
            )
