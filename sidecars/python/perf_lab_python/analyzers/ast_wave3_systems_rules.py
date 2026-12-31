"""Wave 3 Python AST rules (15 rules): Systems, memory leaks, ReDoS, concurrency, binary I/O & collections."""

from __future__ import annotations

import ast
import re
import time
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_NESTED_QUANTIFIER_RE = re.compile(
    r"(?<!\\)\([^()]*[+*][^()]*?(?<!\\)\)\s*[+*]|(?<!\\)\([^()]*\{[0-9]+,\}[^()]*?(?<!\\)\)\s*[+*]"
)


def _verify_superlinear_regex(pat: str) -> bool:
    """Empirically verify that a nested-quantifier regex exhibits superlinear backtracking.

    Linear separator-guarded patterns like ``[a-z0-9]+(?:-[a-z0-9]+)*`` finish in
    microseconds at all probe lengths and return ``False``; genuinely catastrophic
    patterns like ``(a+)+$`` grow ~8x per +3 chars and return ``True`` in a few ms.
    """
    try:
        rx = re.compile(pat)
    except re.error:
        return False

    # Extract a short literal prefix before the first '(' if present (e.g. `foo(a+)+$`).
    prefix = ""
    paren_idx = pat.find("(")
    if paren_idx > 0:
        raw_prefix = pat[:paren_idx].lstrip("^")
        if raw_prefix.startswith(r"\A"):
            raw_prefix = raw_prefix[2:]
        if raw_prefix and not any(c in raw_prefix for c in r"[]{}*+?|\\"):
            prefix = raw_prefix[:16]

    suffix = "!" if "!" not in pat else "\x01"
    stems = ["a", "0", " ", "_"]
    for sep in ("-", ".", "/", ":"):
        if sep in pat:
            stems.append(f"a{sep}")

    probe_lengths = (14, 17, 20, 23)
    for stem in stems:
        prev_dt = 0.0
        for n in probe_lengths:
            sample = prefix + (stem * n) + suffix
            t0 = time.perf_counter()
            rx.search(sample)
            dt = time.perf_counter() - t0
            if dt >= 0.025:
                return True
            if prev_dt > 0.0 and dt >= 0.0015 and (dt / prev_dt) >= 2.8:
                return True
            prev_dt = dt
    return False


def _expr_depends_on_loop(node: ast.AST, v: UnifiedPerfAstVisitor) -> bool:
    for sub in ast.walk(node):
        if isinstance(sub, ast.Name):
            if sub.id in v.active_loop_vars:
                return True
            if v.current_scope.var_decl_loop_depth.get(sub.id, -1) >= v.loop_depth:
                return True
    return False
_STRUCT_FUNCS = frozenset({"pack", "unpack", "pack_into", "unpack_from", "calcsize", "iter_unpack"})
_LOCK_NAME_HINTS = ("lock", "mutex", "rlock", "semaphore", "sem")
_BLOCKING_IN_LOCK_CALLS = frozenset(
    {
        "time.sleep",
        "requests.get",
        "requests.post",
        "requests.put",
        "requests.delete",
        "requests.patch",
        "requests.request",
        "subprocess.run",
        "subprocess.call",
        "subprocess.check_output",
        "subprocess.check_call",
        "subprocess.Popen",
        "os.system",
        "urllib.request.urlopen",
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


def _is_bytes_expr(node: ast.AST, v: UnifiedPerfAstVisitor) -> bool:
    if isinstance(node, ast.Constant) and isinstance(node.value, (bytes, bytearray)):
        return True
    if isinstance(node, ast.Call):
        if isinstance(node.func, ast.Name) and node.func.id == "bytes":
            return True
        if isinstance(node.func, ast.Attribute) and node.func.attr == "encode":
            return True
    if isinstance(node, ast.Name):
        return v.is_known_bytes(node.id)
    return False


def _expr_references_any(node: ast.AST, names: set[str]) -> bool:
    if not names:
        return False
    for sub in ast.walk(node):
        if isinstance(sub, ast.Name) and sub.id in names:
            return True
    return False


def check_wave3_func(v: UnifiedPerfAstVisitor, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
    if not v.class_stack:
        return
    # Wave 3 Rule 6: @lru_cache / @cache on an instance method leaks `self` references in global cache
    args = node.args.args
    if not args or args[0].arg != "self":
        return
    # Skip if @staticmethod or @classmethod is also present
    dec_names = []
    for dec in node.decorator_list:
        dn = _dotted(dec.func if isinstance(dec, ast.Call) else dec)
        dec_names.append(dn)
    if any(dn in {"staticmethod", "classmethod"} for dn in dec_names):
        return
    for dec, dn in zip(node.decorator_list, dec_names):
        if dn in {"lru_cache", "functools.lru_cache", "cache", "functools.cache"}:
            v.add(
                rule="py-lru-cache-on-method",
                severity="high",
                score=86,
                node=dec,
                message=f"`@{dn}` on instance method `{node.name}(self, ...)` strongly retains `self` in the function cache, preventing garbage collection (memory leak).",
                fix="Use `@functools.cached_property` (for 0-arg methods), a per-instance cache in `__init__`, or a module-level function taking hashable arguments.",
            )
            return


def check_wave3_aug_assign(v: UnifiedPerfAstVisitor, node: ast.AugAssign) -> None:
    if v.is_cold or v.loop_depth == 0:
        return
    if not isinstance(node.op, ast.Add) or not isinstance(node.target, ast.Name):
        return
    var = node.target.id
    scope = v.current_scope
    if scope.var_decl_loop_depth.get(var, -1) >= v.loop_depth:
        return
    # Wave 3 Rule 1: bytes += chunk inside a loop -> O(N^2) copies (exclude bytearray which is O(1) amortized!)
    if v.is_known_bytes(var) and not v.is_known_bytearray(var) and var not in scope.reported_bytes_concat_vars:
        scope.reported_bytes_concat_vars.add(var)
        v.add(
            rule="py-bytes-concat-in-loop",
            severity="high",
            score=88,
            node=node,
            message=f"Bytes concatenation (`{var} += ...`) across loop iterations allocates and copies O(N^2) bytes.",
            fix="Use `bytearray()` with `.extend(...)` (O(1) amortized) or collect chunks in a `list` and call `b''.join(chunks)` after the loop.",
        )


def check_wave3_assign(v: UnifiedPerfAstVisitor, node: ast.Assign) -> None:
    if v.is_cold or v.loop_depth == 0:
        return
    if len(node.targets) != 1 or not isinstance(node.targets[0], ast.Name):
        return
    var = node.targets[0].id
    scope = v.current_scope
    if scope.var_decl_loop_depth.get(var, -1) >= v.loop_depth:
        return
    val = node.value

    # Wave 3 Rule 1b: buf = buf + chunk for bytes
    if (
        isinstance(val, ast.BinOp)
        and isinstance(val.op, ast.Add)
        and isinstance(val.left, ast.Name)
        and val.left.id == var
        and (v.is_known_bytes(var) or _is_bytes_expr(val.right, v))
        and not v.is_known_bytearray(var)
        and var not in scope.reported_bytes_concat_vars
    ):
        scope.reported_bytes_concat_vars.add(var)
        v.add(
            rule="py-bytes-concat-in-loop",
            severity="high",
            score=88,
            node=node,
            message=f"Rebinding `{var} = {var} + ...` on `bytes` inside a loop copies O(N^2) bytes.",
            fix="Use `bytearray()` with `.extend(...)` or `b''.join(chunks)` after the loop.",
        )
        return

    # Wave 3 Rule 2: s = s | other / s = s.union(other) inside a loop -> O(N^2) set copy
    if isinstance(val, ast.BinOp) and isinstance(val.op, ast.BitOr):
        if isinstance(val.left, ast.Name) and val.left.id == var:
            if v.is_known_set(var):
                v.add(
                    rule="py-set-union-in-loop",
                    severity="high",
                    score=86,
                    node=node,
                    message=f"Rebinding `{var} = {var} | ...` inside a loop copies the entire `set` on every iteration (O(N^2)).",
                    fix=f"Mutate in place with `{var} |= ...` or `{var}.update(...)` (O(N) total).",
                )
                return
            if v.is_known_dict(var):
                v.add(
                    rule="py-dict-merge-copy-in-loop",
                    severity="high",
                    score=86,
                    node=node,
                    message=f"Rebinding `{var} = {var} | ...` inside a loop copies the entire `dict` on every iteration (O(N^2)).",
                    fix=f"Mutate in place with `{var} |= ...` or `{var}.update(...)` (O(N) total).",
                )
                return

    if (
        isinstance(val, ast.Call)
        and isinstance(val.func, ast.Attribute)
        and val.func.attr == "union"
        and isinstance(val.func.value, ast.Name)
        and val.func.value.id == var
        and v.is_known_set(var)
    ):
        v.add(
            rule="py-set-union-in-loop",
            severity="high",
            score=86,
            node=node,
            message=f"Rebinding `{var} = {var}.union(...)` inside a loop copies the entire `set` on every iteration (O(N^2)).",
            fix=f"Mutate in place with `{var}.update(...)`.",
        )
        return

    # Wave 3 Rule 3: d = {**d, **other} inside a loop -> O(N^2) dict copy
    if isinstance(val, ast.Dict):
        for k, dv in zip(val.keys, val.values):
            if k is None and isinstance(dv, ast.Name) and dv.id == var:
                v.add(
                    rule="py-dict-merge-copy-in-loop",
                    severity="high",
                    score=86,
                    node=node,
                    message=f"Unpacking `{var} = {{**{var}, ...}}` inside a loop allocates and copies the entire `dict` on every iteration (O(N^2)).",
                    fix=f"Update in place with `{var}.update(...)` or `{var}[k] = v`.",
                )
                return


def check_wave3_compare(v: UnifiedPerfAstVisitor, node: ast.Compare) -> None:
    if v.is_cold or v.loop_depth == 0 or len(node.ops) != 1 or len(node.comparators) != 1:
        return
    if not isinstance(node.ops[0], (ast.In, ast.NotIn)):
        return
    comp = node.comparators[0]
    # Wave 3 Rule 4: `x in (SET_A | SET_B)` inside a loop allocates a fresh union set every iteration
    if isinstance(comp, ast.BinOp) and isinstance(comp.op, ast.BitOr):
        if isinstance(comp.left, (ast.Set, ast.Name)) and isinstance(comp.right, (ast.Set, ast.Name)):
            if isinstance(comp.left, ast.Set) or isinstance(comp.right, ast.Set) or (
                isinstance(comp.left, ast.Name) and v.is_known_set(comp.left.id)
            ):
                v.add(
                    rule="py-set-literal-union-in-loop",
                    severity="high",
                    score=80,
                    node=comp,
                    message="Computing a set union (`A | B`) inside a loop membership test allocates and merges a fresh `set` on every iteration.",
                    fix="Hoist `COMBINED = frozenset(A | B)` outside the loop (or module scope) and test `x in COMBINED`.",
                )


def check_wave3_boolop(v: UnifiedPerfAstVisitor, node: ast.BoolOp) -> None:
    if v.is_cold or not isinstance(node.op, ast.Or) or len(node.values) < 3:
        return
    # Wave 3 Rule 9: s.startswith("a") or s.startswith("b") or s.startswith("c") -> s.startswith(("a", "b", "c"))
    for method in ("startswith", "endswith"):
        target_counts: dict[str, int] = {}
        for val in node.values:
            if (
                isinstance(val, ast.Call)
                and isinstance(val.func, ast.Attribute)
                and val.func.attr == method
                and len(val.args) == 1
                and not val.keywords
                and isinstance(val.args[0], ast.Constant)
                and isinstance(val.args[0].value, (str, bytes))
            ):
                recv_str = _dotted(val.func.value)
                if recv_str:
                    target_counts[recv_str] = target_counts.get(recv_str, 0) + 1
        for recv_str, cnt in target_counts.items():
            if cnt >= 3:
                v.add(
                    rule="py-chained-startswith-endswith",
                    severity="high" if v.loop_depth > 0 else "medium",
                    score=76 if v.loop_depth > 0 else 66,
                    node=node,
                    message=f"Chaining {cnt} `{recv_str}.{method}(...)` calls performs repeated attribute lookups and calls.",
                    fix=f"Pass a single tuple: `{recv_str}.{method}(('a', 'b', ...))` (~3x faster in CPython).",
                )
                return


def check_wave3_subscript(v: UnifiedPerfAstVisitor, node: ast.Subscript) -> None:
    if v.is_cold:
        return
    # Wave 3 Rule 14: [expr for x in xs if cond][0] -> next(expr for x in xs if cond)
    if (
        isinstance(node.value, ast.ListComp)
        and isinstance(node.slice, ast.Constant)
        and type(node.slice.value) is int
        and node.slice.value == 0
    ):
        v.add(
            rule="py-listcomp-index-zero",
            severity="high" if v.loop_depth > 0 else "medium",
            score=84 if v.loop_depth > 0 else 74,
            node=node,
            message="`[expr for ...][0]` eagerly evaluates and allocates the entire list solely to grab the first element.",
            fix="Use `next(expr for ...)` (short-circuits on the first element — up to 370x faster).",
        )


def check_wave3_for(v: UnifiedPerfAstVisitor, node: ast.For | ast.AsyncFor) -> None:
    if v.is_cold:
        return
    # Wave 3 Rule 13: `for x in items[:]:` when `items` is never mutated inside the loop body
    if (
        isinstance(node.iter, ast.Subscript)
        and isinstance(node.iter.value, ast.Name)
        and isinstance(node.iter.slice, ast.Slice)
        and node.iter.slice.lower is None
        and node.iter.slice.upper is None
        and node.iter.slice.step is None
    ):
        seq_name = node.iter.value.id
        mutates = False
        for child in ast.walk(ast.Module(body=node.body, type_ignores=[])):
            if isinstance(child, ast.Call) and isinstance(child.func, ast.Attribute):
                if isinstance(child.func.value, ast.Name) and child.func.value.id == seq_name:
                    if child.func.attr in {"append", "extend", "insert", "pop", "remove", "clear", "sort", "reverse"}:
                        mutates = True
                        break
            elif isinstance(child, (ast.Delete, ast.Assign, ast.AugAssign)):
                for sub in ast.walk(child):
                    if isinstance(sub, ast.Subscript) and isinstance(sub.value, ast.Name) and sub.value.id == seq_name:
                        mutates = True
                        break
                    if isinstance(sub, ast.Name) and sub.id == seq_name and isinstance(sub.ctx, ast.Store):
                        mutates = True
                        break
        if not mutates:
            v.add(
                rule="py-redundant-slice-copy-in-loop",
                severity="medium",
                score=72,
                node=node.iter,
                message=f"`for ... in {seq_name}[:]:` allocates a full shallow copy of `{seq_name}` even though the loop never mutates it.",
                fix=f"Iterate directly over `{seq_name}` without slicing.",
            )


def check_wave3_with(v: UnifiedPerfAstVisitor, node: ast.With) -> None:
    if v.is_cold:
        return
    # Wave 3 Rule 12: Blocking sleep / network / subprocess call held inside `with lock:`
    holds_lock = False
    for item in node.items:
        ctx_name = _dotted(item.context_expr).lower()
        if any(h in ctx_name for h in _LOCK_NAME_HINTS):
            holds_lock = True
            break
    if not holds_lock:
        return
    for stmt in node.body:
        for child in ast.walk(stmt):
            if isinstance(child, ast.Call):
                d = _dotted(child.func)
                if d in _BLOCKING_IN_LOCK_CALLS:
                    v.add(
                        rule="py-blocking-io-under-lock",
                        severity="critical",
                        score=90,
                        node=child,
                        message=f"Calling blocking `{d}(...)` while holding a thread lock stalls all contending threads across I/O or sleep latency.",
                        fix="Release the lock before sleeping or performing network/subprocess I/O.",
                    )
                    return


def check_wave3_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold:
        return

    dotted = _dotted(node.func)

    # Wave 3 Rule 7: Catastrophic nested quantifiers in regex literal (ReDoS)
    if (
        isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "re"
        and node.func.attr in {"compile", "match", "search", "sub", "findall", "fullmatch"}
        and v.has_import("re")
        and node.args
        and isinstance(node.args[0], ast.Constant)
        and isinstance(node.args[0].value, str)
    ):
        pat = node.args[0].value
        if _NESTED_QUANTIFIER_RE.search(pat) and _verify_superlinear_regex(pat):
            v.add(
                rule="py-re-catastrophic-backtracking",
                severity="critical",
                score=92,
                node=node,
                message="Regex contains nested quantifiers (e.g. `(...+)+`) with verified exponential catastrophic backtracking (ReDoS).",
                fix="Rewrite without nested quantifiers or use Python 3.11+ possessive quantifiers (`++`, `*+`) / atomic groups `(?>...)`.",
            )
            return

    if v.loop_depth == 0:
        return

    # Wave 3 Rule 5: struct.pack/unpack with constant format string inside a loop
    if (
        isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "struct"
        and node.func.attr in _STRUCT_FUNCS
        and v.has_import("struct")
        and node.args
        and isinstance(node.args[0], ast.Constant)
        and isinstance(node.args[0].value, (str, bytes))
    ):
        v.add(
            rule="py-struct-pack-unpack-in-loop",
            severity="medium",
            score=74,
            node=node,
            message=f"`struct.{node.func.attr}({node.args[0].value!r}, ...)` inside a loop repeats format lookup on every iteration.",
            fix=f"Hoist `STRUCT = struct.Struct({node.args[0].value!r})` outside the loop and call `STRUCT.{node.func.attr}(...)`.",
        )
        return

    # Wave 3 Rule 8: json.dumps(..., indent=...) inside a loop
    if dotted == "json.dumps":
        has_pretty = any(
            kw.arg == "indent" and not (isinstance(kw.value, ast.Constant) and kw.value.value is None)
            for kw in node.keywords
        )
        if has_pretty:
            v.add(
                rule="py-json-dumps-indent-in-loop",
                severity="medium",
                score=72,
                node=node,
                message="`json.dumps(..., indent=...)` inside a loop pays pretty-printing indentation overhead on every record.",
                fix="Omit `indent=` for machine-readable/NDJSON loops (or format once after batching).",
            )
            return

    # Wave 3 Rule 10: Loop-invariant Path(const).read_text()/read_bytes() or open(const) inside a loop
    if (
        isinstance(node.func, ast.Attribute)
        and node.func.attr in {"read_text", "read_bytes"}
        and not node.args
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id not in v.active_loop_vars
        and v.current_scope.var_decl_loop_depth.get(node.func.value.id, -1) < v.loop_depth
        and node.func.value.id not in {"self", "cls"}
    ):
        # Only flag if the variable is an outer-scope variable not updated in the loop
        if node.func.value.id in v.current_scope.var_decl_loop_depth:
            v.add(
                rule="py-loop-invariant-file-read",
                severity="high",
                score=86,
                node=node,
                message=f"`{node.func.value.id}.{node.func.attr}()` inside a loop re-opens and re-reads the exact same file from disk on every iteration.",
                fix=f"Read `{node.func.value.id}.{node.func.attr}()` once before the loop and reuse the cached contents.",
            )
            return

    # Wave 3 Rule 11: os.walk / glob.glob / Path.rglob inside a loop
    # Skip when the walk root depends on the loop variable (each iteration walks a different directory).
    if dotted in {"os.walk", "glob.glob", "glob.iglob"} or (
        isinstance(node.func, ast.Attribute) and node.func.attr == "rglob"
    ):
        root_varies = False
        if isinstance(node.func, ast.Attribute) and node.func.attr == "rglob":
            root_varies = _expr_depends_on_loop(node.func.value, v)
        elif node.args:
            root_varies = _expr_depends_on_loop(node.args[0], v)
        if not root_varies:
            for kw in node.keywords:
                if kw.arg in {"top", "root_dir", "pathname"} and _expr_depends_on_loop(kw.value, v):
                    root_varies = True
                    break
        if not root_varies:
            v.add(
                rule="py-filesystem-walk-in-loop",
                severity="high",
                score=84,
                node=node,
                message=f"`{dotted or 'Path.rglob'}(...)` inside a loop recursively traverses the same filesystem tree on every iteration (O(N * files) syscalls).",
                fix="Scan the directory tree once before the loop and index matching files in memory.",
            )
            return

    # Wave 3 Rule 15: outer_list.sort() inside a loop -> O(N^2 log N)
    if (
        isinstance(node.func, ast.Attribute)
        and node.func.attr == "sort"
        and not node.args
        and isinstance(node.func.value, ast.Name)
        and v.is_known_list(node.func.value.id)
        and v.current_scope.var_decl_loop_depth.get(node.func.value.id, -1) < v.loop_depth
    ):
        v.add(
            rule="py-list-sort-in-loop",
            severity="high",
            score=86,
            node=node,
            message=f"Calling `{node.func.value.id}.sort()` inside a loop re-sorts the outer list on every iteration (O(N^2 log N)).",
            fix=f"Sort `{node.func.value.id}` once after the loop, or maintain order incrementally with `heapq` / `bisect.insort`.",
        )
        return
