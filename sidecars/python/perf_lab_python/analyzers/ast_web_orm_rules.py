"""Web, ORM, and serialization AST rules (8 rules): Django, SQLAlchemy, Pydantic, SQL, list.extend."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_DJANGO_QUERY_METHODS = frozenset({"get", "filter", "exclude", "all", "first", "last", "count", "exists", "values", "values_list", "aggregate"})
_ORM_SESSION_NAMES = frozenset({"session", "db", "db_session", "conn", "connection", "cursor", "cur"})
_SQL_KEYWORDS = ("SELECT ", "INSERT ", "UPDATE ", "DELETE ", "WITH ")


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


def _is_django_queryset_expr(node: ast.AST) -> bool:
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        if node.func.attr in _DJANGO_QUERY_METHODS:
            dotted = _dotted(node.func)
            if ".objects." in dotted or dotted.endswith((".filter", ".exclude", ".all")):
                return True
            if isinstance(node.func.value, ast.Call):
                return _is_django_queryset_expr(node.func.value)
    return False


def _is_sqlalchemy_all_call(node: ast.AST) -> bool:
    if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "all" and not node.args):
        return False
    inner = node.func.value
    # Walk chain back to session.query(...) or session.execute(...).scalars()
    cur: ast.AST = inner
    for _ in range(6):
        if isinstance(cur, ast.Call) and isinstance(cur.func, ast.Attribute):
            if cur.func.attr in {"query", "scalars", "execute"}:
                base = _dotted(cur.func.value).lower()
                if base.split(".")[-1] in _ORM_SESSION_NAMES or "session" in base:
                    return True
            cur = cur.func.value
        else:
            break
    return False


def check_web_orm_compare(v: UnifiedPerfAstVisitor, node: ast.Compare) -> None:
    if v.is_cold or len(node.ops) != 1 or len(node.comparators) != 1:
        return
    # Rule 34: qs.count() > 0 / qs.count() == 0 / qs.count() >= 1 / qs.count() != 0 -> qs.exists()
    left = node.left
    right = node.comparators[0]
    op = node.ops[0]
    if not (
        isinstance(left, ast.Call)
        and isinstance(left.func, ast.Attribute)
        and left.func.attr == "count"
        and not left.args
        and isinstance(right, ast.Constant)
        and type(right.value) is int
    ):
        return

    is_emptiness_cmp = (
        (isinstance(op, (ast.Gt, ast.Eq, ast.NotEq)) and right.value == 0)
        or (isinstance(op, ast.GtE) and right.value == 1)
    )
    if not is_emptiness_cmp:
        return

    recv_text = _dotted(left.func.value).lower()
    if (
        _is_django_queryset_expr(left.func.value)
        or ".objects" in recv_text
        or recv_text.endswith(("qs", "queryset", "query"))
        or (v.has_import("django") and recv_text in {"qs", "queryset"})
    ):
        v.add(
            rule="py-django-count-gt-zero",
            severity="high",
            score=84,
            node=node,
            message="Checking QuerySet emptiness with `.count() > 0` / `== 0` scans and counts all matching rows in SQL.",
            fix="Use `.exists()` (`SELECT 1 ... LIMIT 1`) to short-circuit on the first matching row.",
        )


def check_web_orm_subscript(v: UnifiedPerfAstVisitor, node: ast.Subscript) -> None:
    if v.is_cold:
        return
    # Rule 37a: session.query(...).all()[0]
    if (
        isinstance(node.slice, ast.Constant)
        and type(node.slice.value) is int
        and node.slice.value == 0
        and _is_sqlalchemy_all_call(node.value)
    ):
        v.add(
            rule="py-sqlalchemy-all-then-len-or-first",
            severity="high",
            score=88,
            node=node,
            message="`session.query(...).all()[0]` fetches and hydrates every matching row from the database solely to take the first one.",
            fix="Use `.first()` (or `.limit(1)` / `.scalar()`).",
        )


def check_web_orm_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold:
        return

    # Rule 33: len(Model.objects.filter(...)) & Rule 37b: len(session.query(...).all())
    if isinstance(node.func, ast.Name) and node.func.id == "len" and len(node.args) == 1:
        arg = node.args[0]
        if _is_sqlalchemy_all_call(arg):
            v.add(
                rule="py-sqlalchemy-all-then-len-or-first",
                severity="high",
                score=88,
                node=node,
                message="`len(session.query(...).all())` fetches and instantiates every ORM row in Python solely to count them.",
                fix="Use `.count()` or `select(func.count())` to compute the count in SQL.",
            )
            return
        if _is_django_queryset_expr(arg) and (v.has_import("django") or ".objects." in _dotted(arg.func)):
            v.add(
                rule="py-django-len-queryset",
                severity="high",
                score=86,
                node=node,
                message="`len(QuerySet)` fetches and instantiates every model row from the database solely to count them.",
                fix="Use `qs.count()` to run `SELECT COUNT(*)` in SQL.",
            )
            return

    # Rule 35: Pydantic TypeAdapter(...) inside a loop
    if v.loop_depth > 0:
        dotted = _dotted(node.func)
        if (
            dotted in {"pydantic.TypeAdapter", "TypeAdapter"}
            and (v.has_import("pydantic") or dotted == "pydantic.TypeAdapter")
        ):
            v.add(
                rule="py-pydantic-typeadapter-in-loop",
                severity="high",
                score=86,
                node=node,
                message="`TypeAdapter(...)` inside a loop compiles a fresh Pydantic core validation schema on every iteration.",
                fix="Hoist `ADAPTER = TypeAdapter(...)` to module or class scope and reuse it across iterations.",
            )
            return

    if not isinstance(node.func, ast.Attribute):
        return

    attr = node.func.attr
    recv = node.func.value
    dotted = _dotted(node.func)

    # Rule 38: list.extend([...]) / set.update([...])
    if attr in {"extend", "update"} and len(node.args) == 1 and isinstance(node.args[0], ast.ListComp):
        v.add(
            rule="py-list-extend-listcomp",
            severity="high" if v.loop_depth > 0 else "medium",
            score=78 if v.loop_depth > 0 else 66,
            node=node,
            message=f"Calling `.{attr}([...])` allocates a throwaway intermediate `list` before copying elements.",
            fix=f"Pass a generator expression directly: `.{attr}(... for ... in ...)`.",
        )
        return

    # Rule 36: SQL string formatting inside .execute(f"SELECT ...") or .execute("SELECT ...".format(...))
    if attr in {"execute", "executemany"} and node.args:
        sql_arg = node.args[0]
        if _is_formatted_sql_query(sql_arg):
            v.add(
                rule="py-sql-string-format-query",
                severity="high",
                score=88,
                node=node,
                message="Formatting SQL strings with f-strings / `.format()` inside `execute(...)` defeats prepared-statement plan caching and risks SQL injection.",
                fix="Use parameterized SQL placeholders (`?`, `%s`, or `:param`) and pass values as the second argument to `execute()`.",
            )
            return

    # Rule 31 & Rule 32: ORM query / save / create / commit inside a loop (N+1)
    if v.loop_depth > 0:
        recv_leaf = _dotted(recv).lower().split(".")[-1]
        if ".objects." in dotted:
            if attr in {"create", "get_or_create", "update_or_create"}:
                v.add(
                    rule="py-orm-save-or-create-in-loop",
                    severity="high",
                    score=88,
                    node=node,
                    message=f"`{dotted}(...)` inside a loop issues N separate INSERT/UPSERT database round-trips.",
                    fix="Collect model instances in a list and call `Model.objects.bulk_create(objs)` after the loop.",
                )
                return
            if attr in _DJANGO_QUERY_METHODS:
                v.add(
                    rule="py-orm-query-in-loop",
                    severity="critical",
                    score=92,
                    node=node,
                    message=f"`{dotted}(...)` inside a loop triggers N+1 database queries.",
                    fix="Fetch all needed rows in one batched query before the loop (`__in=...`, `select_related`, or `prefetch_related`).",
                )
                return

        if recv_leaf in _ORM_SESSION_NAMES or recv_leaf.endswith("session"):
            if attr == "commit" and not node.args:
                v.add(
                    rule="py-orm-save-or-create-in-loop",
                    severity="high",
                    score=88,
                    node=node,
                    message=f"`{dotted}()` inside a loop flushes and commits a separate database transaction on every iteration.",
                    fix="Accumulate changes and call `commit()` once after the loop (or in periodic batches).",
                )
                return
            if attr in {"query", "execute", "scalar", "scalars", "get"} and (
                v.has_import("sqlalchemy") or v.has_import("sqlite3") or v.has_import("psycopg") or v.has_import("psycopg2") or v.has_import("asyncpg")
            ):
                v.add(
                    rule="py-orm-query-in-loop",
                    severity="critical",
                    score=90,
                    node=node,
                    message=f"`{dotted}(...)` inside a loop executes N database round-trips (N+1 query pattern).",
                    fix="Batch queries outside the loop using `WHERE id IN (...)` / `executemany()` / eager loading.",
                )
                return

        if attr == "save" and not node.args and v.has_import("django"):
            if recv_leaf not in {"fig", "figure", "img", "image", "plot", "plt", "workbook", "wb", "doc", "pdf", "form"}:
                v.add(
                    rule="py-orm-save-or-create-in-loop",
                    severity="high",
                    score=86,
                    node=node,
                    message=f"`{dotted}()` inside a loop issues N individual SQL `UPDATE`/`INSERT` queries.",
                    fix="Collect modified objects and call `Model.objects.bulk_update(objs, fields=[...])` after the loop.",
                )


def _is_formatted_sql_query(node: ast.AST) -> bool:
    if isinstance(node, ast.JoinedStr):
        text = "".join(p.value for p in node.values if isinstance(p, ast.Constant) and isinstance(p.value, str))
        has_expr = any(isinstance(p, ast.FormattedValue) for p in node.values)
        return has_expr and any(kw in text.upper() for kw in _SQL_KEYWORDS)
    if (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "format"
        and isinstance(node.func.value, ast.Constant)
        and isinstance(node.func.value.value, str)
    ):
        return any(kw in node.func.value.value.upper() for kw in _SQL_KEYWORDS)
    if (
        isinstance(node, ast.BinOp)
        and isinstance(node.op, ast.Mod)
        and isinstance(node.left, ast.Constant)
        and isinstance(node.left.value, str)
    ):
        return any(kw in node.left.value.upper() for kw in _SQL_KEYWORDS)
    return False
