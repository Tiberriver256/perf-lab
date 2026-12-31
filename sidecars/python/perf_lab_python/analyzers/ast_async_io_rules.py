"""AsyncIO, HTTP networking, subprocess, and file I/O AST rules (8 rules)."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_HTTP_VERBS = frozenset({"get", "post", "put", "delete", "patch", "head", "options", "request"})
_SUBPROCESS_BLOCKING = frozenset({"run", "call", "check_call", "check_output", "Popen", "getoutput", "getstatusoutput"})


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


def check_async_io_expr(v: UnifiedPerfAstVisitor, node: ast.Expr) -> None:
    if v.is_cold:
        return
    # Rule 20: Bare asyncio.create_task(...) with discarded return value (GC pitfall!)
    if isinstance(node.value, ast.Call):
        dotted = _dotted(node.value.func)
        if dotted in {"asyncio.create_task", "loop.create_task"} or (
            isinstance(node.value.func, ast.Name)
            and node.value.func.id == "create_task"
            and v.is_imported_from("create_task", "asyncio")
        ):
            v.add(
                rule="py-asyncio-create-task-unreferenced",
                severity="high",
                score=84,
                node=node,
                message="`asyncio.create_task(...)` result is discarded; CPython holds only a weak reference so the task may be garbage-collected mid-execution.",
                fix="Save a strong reference in a set (`task = asyncio.create_task(...); background_tasks.add(task); task.add_done_callback(background_tasks.discard)`).",
            )


def check_async_io_for(v: UnifiedPerfAstVisitor, node: ast.For | ast.AsyncFor) -> None:
    if v.is_cold:
        return
    # Rule 21: for line in f.readlines():
    if (
        isinstance(node.iter, ast.Call)
        and isinstance(node.iter.func, ast.Attribute)
        and node.iter.func.attr == "readlines"
        and not node.iter.args
    ):
        v.add(
            rule="py-file-readlines-in-loop",
            severity="medium",
            score=74,
            node=node.iter,
            message="Iterating over `.readlines()` buffers the entire file into a `list[str]` in memory before starting the loop.",
            fix="Iterate the file object directly (`for line in f:`) to stream lines in O(1) memory.",
        )


def check_async_io_assign(v: UnifiedPerfAstVisitor, node: ast.Assign) -> None:
    if v.is_cold:
        return
    # Rule 22: f = open(...) outside a `with` statement and without a matching `.close()` in the same function
    if (
        len(node.targets) == 1
        and isinstance(node.targets[0], ast.Name)
        and isinstance(node.value, ast.Call)
        and isinstance(node.value.func, ast.Name)
        and node.value.func.id == "open"
    ):
        var_name = node.targets[0].id
        scope = v.current_scope
        if scope.fn_node is not None and not _var_closed_or_returned(scope.fn_node, var_name):
            v.add(
                rule="py-open-without-context-manager",
                severity="high",
                score=82,
                node=node,
                message=f"`{var_name} = open(...)` without a `with` context manager risks leaking OS file descriptors on exceptions or non-refcounted runtimes.",
                fix=f"Use `with open(...) as {var_name}:` (or `contextlib.ExitStack`) to guarantee deterministic closing.",
            )


def _var_closed_or_returned(fn_node: ast.AST, var_name: str) -> bool:
    for child in ast.walk(fn_node):
        if isinstance(child, ast.Return) and child.value is not None:
            for sub in ast.walk(child.value):
                if isinstance(sub, ast.Name) and sub.id == var_name:
                    return True
        if isinstance(child, ast.Call) and isinstance(child.func, ast.Attribute):
            if (
                child.func.attr in {"close", "enter_context"}
                and isinstance(child.func.value, ast.Name)
                and child.func.value.id == var_name
            ):
                return True
            if child.func.attr == "enter_context" and any(
                isinstance(a, ast.Name) and a.id == var_name for a in child.args
            ):
                return True
        if isinstance(child, (ast.With, ast.AsyncWith)):
            for item in child.items:
                if isinstance(item.context_expr, ast.Name) and item.context_expr.id == var_name:
                    return True
        # Assigned onto self/attribute (managed by class lifetime)
        if isinstance(child, ast.Assign):
            for t in child.targets:
                if isinstance(t, ast.Attribute) and isinstance(child.value, ast.Name) and child.value.id == var_name:
                    return True
    return False


def check_async_io_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold:
        return
    dotted = _dotted(node.func)
    in_async = v.async_fn_depth > 0

    # Rule 15: time.sleep(...) inside async def
    if in_async:
        if dotted == "time.sleep" or (
            isinstance(node.func, ast.Name)
            and node.func.id == "sleep"
            and v.is_imported_from("sleep", "time")
        ):
            v.add(
                rule="py-sync-sleep-in-async",
                severity="critical",
                score=96,
                node=node,
                message="`time.sleep(...)` inside `async def` blocks the entire asyncio event loop thread.",
                fix="Replace with `await asyncio.sleep(...)` (or `await anyio.sleep(...)`).",
            )
            return

        # Rule 16: Blocking requests.* / urllib.request.urlopen / sync httpx.get() inside async def
        if (
            (dotted.startswith("requests.") and dotted.split(".")[1] in _HTTP_VERBS and v.has_import("requests"))
            or (dotted.startswith("httpx.") and dotted.split(".")[1] in _HTTP_VERBS and v.has_import("httpx"))
            or dotted in {"urllib.request.urlopen", "urlopen"} and v.has_import("urllib")
        ):
            v.add(
                rule="py-blocking-http-in-async",
                severity="critical",
                score=95,
                node=node,
                message=f"Synchronous `{dotted}(...)` inside `async def` stalls the entire asyncio event loop during network I/O.",
                fix="Use an async HTTP client (`httpx.AsyncClient` or `aiohttp.ClientSession`) with `await`.",
            )
            return

        # Rule 17: Blocking subprocess.run / call / check_output / Popen / os.system inside async def
        if (
            (dotted.startswith("subprocess.") and dotted.split(".")[1] in _SUBPROCESS_BLOCKING and v.has_import("subprocess"))
            or (dotted == "os.system" and v.has_import("os"))
        ):
            v.add(
                rule="py-blocking-subprocess-in-async",
                severity="critical",
                score=94,
                node=node,
                message=f"Synchronous `{dotted}(...)` inside `async def` blocks the asyncio event loop until the child process exits.",
                fix="Use `await asyncio.create_subprocess_exec(...)` (or offload with `await asyncio.to_thread(...)`).",
            )
            return

    # Rule 18: Top-level requests.get/post(...) or httpx.get/post(...) inside a loop (no Session pooling)
    if v.loop_depth > 0:
        if (
            (dotted.startswith("requests.") and dotted.split(".")[1] in _HTTP_VERBS and v.has_import("requests"))
            or (dotted.startswith("httpx.") and dotted.split(".")[1] in _HTTP_VERBS and v.has_import("httpx"))
        ):
            pkg = dotted.split(".")[0]
            client_hint = "requests.Session()" if pkg == "requests" else "httpx.Client()"
            v.add(
                rule="py-requests-without-session-in-loop",
                severity="high",
                score=86,
                node=node,
                message=f"Calling `{dotted}(...)` inside a loop opens and tears down a new TCP/TLS connection on every iteration.",
                fix=f"Create a single `{client_hint}` outside the loop (`with {client_hint} as client:`) to reuse keep-alive connections.",
            )
            return

        # Rule 19: Instantiating requests.Session / httpx.Client / httpx.AsyncClient / aiohttp.ClientSession inside a loop
        if dotted in {
            "requests.Session",
            "httpx.Client",
            "httpx.AsyncClient",
            "aiohttp.ClientSession",
        } or (
            isinstance(node.func, ast.Name)
            and node.func.id in {"Session", "Client", "AsyncClient", "ClientSession"}
            and (
                v.is_imported_from("Session", "requests")
                or v.is_imported_from("Client", "httpx")
                or v.is_imported_from("AsyncClient", "httpx")
                or v.is_imported_from("ClientSession", "aiohttp")
            )
        ):
            v.add(
                rule="py-new-http-client-in-loop",
                severity="high",
                score=88,
                node=node,
                message=f"Constructing `{dotted or node.func.id}(...)` inside a loop defeats HTTP connection pooling and leaks sockets.",
                fix="Hoist the session/client outside the loop and share it across requests.",
            )
