"""Zero-execution CPython bytecode CFG natural-loop analyzer (13 rules).

Compiles `.py` source directly via `compile(..., 'exec')` without executing target code,
recursively walks all nested `types.CodeType` objects (functions, coroutines, methods,
comprehensions), builds a true basic-block Control-Flow Graph (CFG) with iterative
dominators to isolate genuine natural loops (immune to CPython 3.11+/3.12+ out-of-line
zero-cost `except` handler `JUMP_BACKWARD` instructions), and detects allocations,
closures, imports, regexes, blocking coroutine calls, and quadratic shifts directly in
CPython bytecode.
"""

from __future__ import annotations

import dis
import inspect
import os
import types
from concurrent.futures import ProcessPoolExecutor

from .models import Finding, PathFilters
from .rule_catalog import BYTECODE_TOOL
from .suppression import SuppressionMap

_RE_ATTRS = frozenset({"compile", "match", "search", "sub", "subn", "findall", "finditer", "fullmatch"})
_HTTP_ATTRS = frozenset({"get", "post", "put", "delete", "patch", "head", "request"})
_SUBPROC_ATTRS = frozenset({"run", "call", "check_call", "check_output", "Popen"})

_UNCONDITIONAL_JUMPS = frozenset(
    {
        "JUMP_FORWARD",
        "JUMP_BACKWARD",
        "JUMP_BACKWARD_NO_INTERRUPT",
        "JUMP_BACKWARD_QUICK",
        "JUMP_ABSOLUTE",
    }
)
_TERMINATORS = frozenset(
    {
        "RETURN_VALUE",
        "RETURN_CONST",
        "RAISE_VARARGS",
        "RERAISE",
    }
)
_JUMP_OPS = _UNCONDITIONAL_JUMPS | frozenset(
    {
        "POP_JUMP_IF_FALSE",
        "POP_JUMP_IF_TRUE",
        "POP_JUMP_IF_NONE",
        "POP_JUMP_IF_NOT_NONE",
        "POP_JUMP_FORWARD_IF_FALSE",
        "POP_JUMP_FORWARD_IF_TRUE",
        "POP_JUMP_FORWARD_IF_NONE",
        "POP_JUMP_FORWARD_IF_NOT_NONE",
        "POP_JUMP_BACKWARD_IF_FALSE",
        "POP_JUMP_BACKWARD_IF_TRUE",
        "POP_JUMP_BACKWARD_IF_NONE",
        "POP_JUMP_BACKWARD_IF_NOT_NONE",
        "JUMP_IF_FALSE_OR_POP",
        "JUMP_IF_TRUE_OR_POP",
        "FOR_ITER",
        "SEND",
    }
)


def _find_natural_loop_offsets(instructions: list[dis.Instruction]) -> set[int]:
    """Computes instruction offsets belonging to genuine natural loops via CFG dominators.

    Why CFG dominators instead of naive `target <= offset <= jump_offset`:
    In CPython 3.11+ zero-cost exception handling, `except` handler blocks are laid out
    out-of-line at the end of the code object (after `RETURN_CONST None`) and jump back
    to the post-`try` statement using `JUMP_BACKWARD`. Naive range checks falsely classify
    the entire module/function between `try` and the bottom of the code object as a loop.
    With true basic-block CFG + dominators, a jump `u -> h` is a loop back-edge iff `h`
    is reachable from entry AND `h` dominates `u`, and the natural loop body is computed
    by backward DFS from `u` stopping at `h`.
    """
    if not instructions:
        return set()

    offset_to_idx = {ins.offset: i for i, ins in enumerate(instructions)}
    n = len(instructions)

    # 1. Identify basic block leaders
    leaders: set[int] = {0}
    for i, ins in enumerate(instructions):
        if ins.opname in _JUMP_OPS:
            target = ins.argval if isinstance(ins.argval, int) else None
            if target is not None and target in offset_to_idx:
                leaders.add(offset_to_idx[target])
            if i + 1 < n:
                leaders.add(i + 1)
        elif ins.opname in _TERMINATORS and i + 1 < n:
            leaders.add(i + 1)

    sorted_leaders = sorted(leaders)
    leader_to_block = {idx: b for b, idx in enumerate(sorted_leaders)}
    num_blocks = len(sorted_leaders)

    block_ranges: list[tuple[int, int]] = []
    for b, start in enumerate(sorted_leaders):
        end = sorted_leaders[b + 1] if b + 1 < num_blocks else n
        block_ranges.append((start, end))

    # 2. Build normal CFG edges (succs / preds)
    succs: list[list[int]] = [[] for _ in range(num_blocks)]
    preds: list[list[int]] = [[] for _ in range(num_blocks)]

    for b, (start, end) in enumerate(block_ranges):
        last_ins = instructions[end - 1]
        op = last_ins.opname
        if op in _JUMP_OPS:
            target = last_ins.argval if isinstance(last_ins.argval, int) else None
            if target is not None and target in offset_to_idx:
                tb = leader_to_block[offset_to_idx[target]]
                if tb not in succs[b]:
                    succs[b].append(tb)
                    preds[tb].append(b)
            # Conditional jumps & FOR_ITER/SEND also fall through
            if op not in _UNCONDITIONAL_JUMPS and b + 1 < num_blocks:
                if (b + 1) not in succs[b]:
                    succs[b].append(b + 1)
                    preds[b + 1].append(b)
        elif op not in _TERMINATORS and b + 1 < num_blocks:
            succs[b].append(b + 1)
            preds[b + 1].append(b)

    # 3. Reachability from entry block 0 (excludes out-of-line cold `except` blocks!)
    reachable: set[int] = set()
    stack = [0]
    while stack:
        cur = stack.pop()
        if cur in reachable:
            continue
        reachable.add(cur)
        for nxt in succs[cur]:
            if nxt not in reachable:
                stack.append(nxt)

    # 4. Iterative dominators on reachable subgraph
    reach_list = sorted(reachable)
    dom: dict[int, set[int]] = {b: set(reachable) for b in reach_list}
    dom[0] = {0}
    changed = True
    while changed:
        changed = False
        for b in reach_list:
            if b == 0:
                continue
            r_preds = [p for p in preds[b] if p in reachable]
            if not r_preds:
                continue
            new_dom = set(dom[r_preds[0]])
            for p in r_preds[1:]:
                new_dom &= dom[p]
            new_dom.add(b)
            if new_dom != dom[b]:
                dom[b] = new_dom
                changed = True

    # 5. Collect natural loops for every back-edge u -> h where h dominates u
    loop_blocks: set[int] = set()
    for u in reach_list:
        for h in succs[u]:
            if h in reachable and h in dom[u]:
                # Standard natural loop body: backward DFS from u stopping at h
                body = {h, u}
                work = [u] if u != h else []
                while work:
                    node = work.pop()
                    for p in preds[node]:
                        if p in reachable and p not in body:
                            body.add(p)
                            work.append(p)
                loop_blocks |= body

    loop_offsets: set[int] = set()
    for b in loop_blocks:
        start, end = block_ranges[b]
        for i in range(start, end):
            loop_offsets.add(instructions[i].offset)
    return loop_offsets


def _instruction_line(ins: dis.Instruction) -> int | None:
    """Extract a positive source line number across CPython <=3.12 and 3.13+/3.14+.

    In CPython 3.13+, ``dis.Instruction.starts_line`` changed from ``int | None`` to
    ``bool`` while ``dis.Instruction.line_number`` holds ``int | None``. Because
    ``bool`` subclasses ``int`` in Python, explicitly reject booleans.
    """
    line_number = getattr(ins, "line_number", None)
    if isinstance(line_number, int) and not isinstance(line_number, bool) and line_number > 0:
        return line_number
    starts_line = getattr(ins, "starts_line", None)
    if isinstance(starts_line, int) and not isinstance(starts_line, bool) and starts_line > 0:
        return starts_line
    return None


def _walk_code_object(
    code: types.CodeType,
    rel_path: str,
    suppressions: SuppressionMap,
    findings: list[Finding],
    parent_qual: str = "",
) -> None:
    name = code.co_name
    qual = f"{parent_qual}.{name}" if parent_qual and parent_qual != "<module>" and name != "<module>" else name

    instructions = list(dis.get_instructions(code))
    loop_offsets = _find_natural_loop_offsets(instructions)
    is_coroutine = bool(code.co_flags & inspect.CO_COROUTINE)

    reported: set[tuple[str, int | None]] = set()
    first_line = getattr(code, "co_firstlineno", None)
    cur_line: int | None = (
        first_line if isinstance(first_line, int) and not isinstance(first_line, bool) and first_line > 0 else None
    )

    # Track local variables initialized outside loops (strings, bytes, lists, sets/dicts)
    str_locals: set[str] = set()
    bytes_locals: set[str] = set()
    bytearray_promoted: set[str] = set()
    outer_list_locals: set[str] = set()
    outer_set_or_dict_locals: set[str] = set()
    _STR_RETURN_METHODS = frozenset(
        {
            "read_text",
            "decode",
            "strip",
            "lstrip",
            "rstrip",
            "lower",
            "upper",
            "replace",
            "join",
            "format",
        }
    )
    for idx, ins in enumerate(instructions):
        # Detect bytearray promotion anywhere in function (e.g. `ret = bytearray(ret)` in urllib3)
        if ins.opname in {"LOAD_GLOBAL", "LOAD_NAME"} and ins.argval == "bytearray":
            for k in range(idx + 1, min(len(instructions), idx + 6)):
                if instructions[k].opname in {"STORE_FAST", "STORE_NAME"}:
                    bytearray_promoted.add(str(instructions[k].argval))
                    break
        # Detect string-returning method calls anywhere in function (e.g. `source = path.read_text()`)
        if ins.opname in {"LOAD_METHOD", "LOAD_ATTR"} and ins.argval in _STR_RETURN_METHODS:
            for k in range(idx + 1, min(len(instructions), idx + 6)):
                if instructions[k].opname in {"STORE_FAST", "STORE_NAME"}:
                    str_locals.add(str(instructions[k].argval))
                    break
        if ins.offset in loop_offsets or idx + 1 >= len(instructions):
            continue
        nxt = instructions[idx + 1]
        if nxt.opname not in {"STORE_FAST", "STORE_NAME"}:
            continue
        target_name = str(nxt.argval)
        if ins.opname == "LOAD_CONST" and isinstance(ins.argval, str):
            str_locals.add(target_name)
        elif ins.opname == "LOAD_CONST" and isinstance(ins.argval, bytes):
            bytes_locals.add(target_name)
        elif ins.opname in {"BUILD_LIST", "LIST_EXTEND"}:
            outer_list_locals.add(target_name)
        elif ins.opname in {"BUILD_SET", "BUILD_MAP", "SET_UPDATE", "DICT_UPDATE"}:
            outer_set_or_dict_locals.add(target_name)
        elif ins.opname.startswith("CALL") and idx >= 2:
            fn_ins = instructions[idx - 1]
            if fn_ins.opname in {"LOAD_GLOBAL", "LOAD_NAME"} and fn_ins.argval in {"set", "dict"}:
                outer_set_or_dict_locals.add(target_name)
            elif idx >= 3 and instructions[idx - 2].opname in {"LOAD_GLOBAL", "LOAD_NAME"} and instructions[idx - 2].argval in {"set", "dict"}:
                outer_set_or_dict_locals.add(target_name)
    bytes_locals -= bytearray_promoted

    def emit(rule: str, severity: str, score: int, line: int | None, message: str, fix: str) -> None:
        norm_line: int | None = (
            line if isinstance(line, int) and not isinstance(line, bool) and line > 0 else None
        )
        if (rule, norm_line) in reported:
            return
        if norm_line is not None and suppressions.is_suppressed(rule, norm_line):
            return
        reported.add((rule, norm_line))
        findings.append(
            Finding(
                tool=BYTECODE_TOOL,
                rule=rule,
                severity=severity,
                score=score,
                file=rel_path,
                line=norm_line,
                fn=qual,
                message=message,
                fix=fix,
            )
        )

    for idx, ins in enumerate(instructions):
        ins_line = _instruction_line(ins)
        if ins_line is not None:
            cur_line = ins_line

        op = ins.opname
        in_loop = ins.offset in loop_offsets

        # Rule 10 (bytecode): DataFrame.iterrows() anywhere in compiled bytecode
        if op in {"LOAD_ATTR", "LOAD_METHOD"} and ins.argval == "iterrows":
            emit(
                rule="pybc-pandas-iterrows-in-code",
                severity="critical",
                score=92,
                line=cur_line,
                message="Bytecode `LOAD_ATTR iterrows` boxes every DataFrame row into a `pandas.Series`.",
                fix="Vectorize column operations or use `itertuples(index=False)`.",
            )

        # Rule 6 (bytecode): Blocking calls inside compiled CO_COROUTINE bytecode
        if is_coroutine and op in {"LOAD_ATTR", "LOAD_METHOD"}:
            prev_op = instructions[idx - 1] if idx > 0 else None
            if prev_op and prev_op.opname in {"LOAD_GLOBAL", "LOAD_NAME", "LOAD_DEREF"}:
                mod = str(prev_op.argval)
                attr = str(ins.argval)
                if (
                    (mod == "time" and attr == "sleep")
                    or (mod == "requests" and attr in _HTTP_ATTRS)
                    or (mod == "subprocess" and attr in _SUBPROC_ATTRS)
                ):
                    emit(
                        rule="pybc-blocking-call-in-coroutine",
                        severity="critical",
                        score=95,
                        line=cur_line,
                        message=f"Compiled coroutine (`CO_COROUTINE`) calls blocking `{mod}.{attr}(...)`, stalling the event loop.",
                        fix="Use non-blocking async equivalents (`asyncio.sleep`, `httpx.AsyncClient`, `asyncio.create_subprocess_exec`).",
                    )

        # Rule 27 (bytecode, Escalation Round 4): `len("".join(chunks))` / `len(b"".join(chunks))`
        if op.startswith("CALL") and idx >= 4:
            prev_call = instructions[idx - 1]
            if prev_call.opname.startswith("CALL"):
                saw_len = False
                saw_empty_join = False
                for back in range(max(0, idx - 8), idx - 1):
                    bi = instructions[back]
                    if bi.opname in {"LOAD_GLOBAL", "LOAD_NAME"} and bi.argval == "len":
                        saw_len = True
                    elif bi.opname in {"LOAD_ATTR", "LOAD_METHOD"} and bi.argval == "join":
                        if back >= 1 and instructions[back - 1].opname == "LOAD_CONST" and instructions[back - 1].argval in {"", b""}:
                            saw_empty_join = True
                if saw_len and saw_empty_join:
                    emit(
                        rule="pybc-len-of-join",
                        severity="high",
                        score=88,
                        line=cur_line,
                        message="CPython bytecode invokes `len(''.join(...))` / `len(b''.join(...))`, allocating the entire buffer solely to count length.",
                        fix="Use `sum(map(len, chunks))` for zero-allocation O(N) length calculation.",
                    )

        # Rule 28 (bytecode, Escalation Round 4): `frozenset(...)` or `sorted(...)` inside compiled `__hash__`
        if name == "__hash__" and op in {"LOAD_GLOBAL", "LOAD_NAME"} and ins.argval in {"frozenset", "sorted"}:
            has_hash_cache = any(
                i.opname in {"LOAD_ATTR", "STORE_ATTR"} and "hash" in str(i.argval).lower()
                for i in instructions
            )
            if not has_hash_cache:
                emit(
                    rule="pybc-hash-method-alloc-frozenset",
                    severity="high",
                    score=84,
                    line=cur_line,
                    message=f"Compiled `__hash__` bytecode invokes `{ins.argval}(...)` on every dict/set lookup without caching.",
                    fix="Cache the computed hash on `self._hash` or hash pre-normalized immutable tuples directly.",
                )

        # Rule 29 (bytecode, Escalation Round 5): `len(sorted(x))` / `len(x.copy())` / `len(x.take(...))`
        if op.startswith("CALL") and idx >= 4 and instructions[idx - 1].opname.startswith("CALL"):
            saw_len = False
            waste_fn = ""
            for back in range(max(0, idx - 8), idx - 1):
                bi = instructions[back]
                if bi.opname in {"LOAD_GLOBAL", "LOAD_NAME"} and bi.argval == "len":
                    saw_len = True
                elif bi.opname in {"LOAD_GLOBAL", "LOAD_NAME"} and bi.argval == "sorted":
                    waste_fn = "sorted"
                elif bi.opname in {"LOAD_ATTR", "LOAD_METHOD"} and bi.argval in {"copy", "take"}:
                    waste_fn = str(bi.argval)
            if saw_len and waste_fn:
                emit(
                    rule="pybc-len-of-sorted-or-copy",
                    severity="high",
                    score=86,
                    line=cur_line,
                    message=f"CPython bytecode invokes `{waste_fn}(...)` directly inside `len(...)`, materializing a copy/sort solely to count length.",
                    fix="Measure length directly without copying or sorting.",
                )

        # Rule 30 (bytecode, Escalation Round 5): `np.arange(...)[slice]`
        if op in {"BINARY_SLICE", "BINARY_SUBSCR"} and idx >= 4:
            # Check if a CALL preceded by `arange` attribute load feeds this slice
            saw_arange = any(
                instructions[k].opname in {"LOAD_ATTR", "LOAD_METHOD"} and instructions[k].argval == "arange"
                for k in range(max(0, idx - 9), idx)
            )
            is_slice_op = op == "BINARY_SLICE" or (
                idx >= 2 and instructions[idx - 1].opname == "BUILD_SLICE"
            )
            if saw_arange and is_slice_op:
                emit(
                    rule="pybc-np-arange-subscript",
                    severity="high",
                    score=86,
                    line=cur_line,
                    message="CPython bytecode slices `np.arange(...)[slice]`, allocating an 8*N-byte index array solely to take a slice.",
                    fix="Compute slice bounds via `slice.indices(n)` and call `np.arange(start, stop, step)` directly.",
                )

        if not in_loop:
            continue

        # Rule 1 (bytecode): MAKE_FUNCTION inside a natural loop
        if op == "MAKE_FUNCTION":
            prev_const = instructions[idx - 1].argval if idx > 0 else None
            is_comp_code = isinstance(prev_const, types.CodeType) and prev_const.co_name in {
                "<listcomp>",
                "<setcomp>",
                "<dictcomp>",
                "<genexpr>",
            }
            if not is_comp_code and name != "<module>":
                emit(
                    rule="pybc-closure-or-func-alloc-in-loop",
                    severity="high",
                    score=80,
                    line=cur_line,
                    message="CPython `MAKE_FUNCTION` inside a natural loop allocates a new function/closure object on every iteration.",
                    fix="Hoist the nested function/lambda outside the loop (or use `functools.partial` / a bound method).",
                )

        # Rule 2 (bytecode): LOAD_BUILD_CLASS inside a natural loop
        elif op == "LOAD_BUILD_CLASS":
            emit(
                rule="pybc-class-def-in-loop",
                severity="critical",
                score=90,
                line=cur_line,
                message="CPython `LOAD_BUILD_CLASS` inside a natural loop constructs a brand-new `type` class object on every iteration.",
                fix="Define the class once at module/function scope outside the loop.",
            )

        # Rule 3 (bytecode): IMPORT_NAME inside a natural loop
        elif op == "IMPORT_NAME":
            emit(
                rule="pybc-import-in-loop",
                severity="high",
                score=80,
                line=cur_line,
                message=f"CPython `IMPORT_NAME {ins.argval}` inside a natural loop repeats module lookup on every iteration.",
                fix="Hoist the `import` statement outside the loop.",
            )

        # Rule 4 (bytecode): re.compile/match/search/sub inside a natural loop
        elif op in {"LOAD_ATTR", "LOAD_METHOD"} and str(ins.argval) in _RE_ATTRS:
            prev_op = instructions[idx - 1] if idx > 0 else None
            if prev_op and prev_op.opname in {"LOAD_GLOBAL", "LOAD_NAME"} and prev_op.argval == "re":
                emit(
                    rule="pybc-regex-compile-in-loop",
                    severity="high",
                    score=84,
                    line=cur_line,
                    message=f"CPython bytecode invokes `re.{ins.argval}` inside a natural loop.",
                    fix="Pre-compile the pattern outside the loop with `PATTERN = re.compile(...)`.",
                )

        # Rule 5 (bytecode): eval() / exec() / compile() inside a natural loop
        elif op in {"LOAD_GLOBAL", "LOAD_NAME"} and str(ins.argval) in {"eval", "exec", "compile"}:
            if any(
                instructions[k].opname.startswith("CALL")
                for k in range(idx + 1, min(len(instructions), idx + 8))
            ):
                emit(
                    rule="pybc-eval-or-exec-in-loop",
                    severity="critical",
                    score=94,
                    line=cur_line,
                    message=f"CPython bytecode calls `{ins.argval}(...)` inside a natural loop, invoking the Python parser/compiler on every iteration.",
                    fix="Compile once outside the loop or replace dynamic evaluation with direct dispatch/lookup tables.",
                )

        # Rule 7 & Rule 19 (bytecode): String / Bytes += accumulation in a natural loop
        elif (op == "BINARY_OP" and ins.argrepr == "+=") or op == "INPLACE_ADD":
            if idx + 1 < len(instructions) and instructions[idx + 1].opname in {"STORE_FAST", "STORE_NAME"}:
                target_var = str(instructions[idx + 1].argval)
                if target_var in str_locals:
                    emit(
                        rule="pybc-string-concat-in-loop",
                        severity="high",
                        score=84,
                        line=cur_line,
                        message=f"CPython bytecode `BINARY_OP (+=)` accumulates into string local `{target_var}` inside a natural loop.",
                        fix="Collect chunks in a `list` and join once after the loop with `''.join(...)`.",
                    )
                elif target_var in bytes_locals:
                    emit(
                        rule="pybc-bytes-concat-in-loop",
                        severity="high",
                        score=88,
                        line=cur_line,
                        message=f"CPython bytecode `BINARY_OP (+=)` accumulates into `bytes` local `{target_var}` inside a natural loop (O(N^2)).",
                        fix="Use `bytearray()` with `.extend(...)` or `b''.join(chunks)` after the loop.",
                    )

        # Rule 8 (bytecode): deepcopy inside a natural loop
        elif (op in {"LOAD_ATTR", "LOAD_METHOD", "LOAD_GLOBAL", "LOAD_NAME"}) and ins.argval == "deepcopy":
            emit(
                rule="pybc-deepcopy-in-loop",
                severity="high",
                score=84,
                line=cur_line,
                message="CPython bytecode invokes `deepcopy(...)` inside a natural loop.",
                fix="Use shallow copying or construct only the mutated fields per iteration.",
            )

        # Rule 9 (bytecode): list.insert(0, ...) or list.pop(0) inside a natural loop
        elif op in {"LOAD_ATTR", "LOAD_METHOD"} and ins.argval in {"insert", "pop"}:
            if (
                idx + 1 < len(instructions)
                and instructions[idx + 1].opname == "LOAD_CONST"
                and type(instructions[idx + 1].argval) is int
                and instructions[idx + 1].argval == 0
            ):
                emit(
                    rule="pybc-list-insert-zero-in-loop",
                    severity="critical",
                    score=90,
                    line=cur_line,
                    message=f"CPython bytecode calls `.{ins.argval}(0, ...)` inside a natural loop (O(N^2) list shift).",
                    fix="Use `collections.deque` (`appendleft` / `popleft`) for O(1) head operations.",
                )

        # Rule 11 (bytecode, Wave 1): list.remove(...) / list.index(...) inside a natural loop
        elif op in {"LOAD_ATTR", "LOAD_METHOD"} and ins.argval in {"remove", "index"}:
            # Verify there is a CALL shortly after (and not a dict/set/path/os.remove)
            prev_op = instructions[idx - 1] if idx > 0 else None
            prev_name = str(prev_op.argval).lower() if prev_op and prev_op.argval else ""
            if prev_name not in {"os", "path", "shutil", "set", "seen", "visited", "keys", "ids", "re", "str"}:
                if any(
                    instructions[k].opname.startswith("CALL")
                    for k in range(idx + 1, min(len(instructions), idx + 6))
                ):
                    if prev_name.endswith(("list", "items", "rows", "entries", "nodes", "elements", "values", "argv")):
                        emit(
                            rule="pybc-list-remove-or-index-in-loop",
                            severity="high",
                            score=84,
                            line=cur_line,
                            message=f"CPython bytecode calls `.{ins.argval}(...)` on `{prev_name}` inside a natural loop (O(N^2) linear scan).",
                            fix="Use a `set` / index `dict` or build a filtered list comprehension instead.",
                        )

        # Rule 12 (bytecode, Wave 1): dict.setdefault(k, []/{}/set()) inside a natural loop
        elif op in {"LOAD_ATTR", "LOAD_METHOD"} and ins.argval == "setdefault":
            window = instructions[idx + 1 : min(len(instructions), idx + 8)]
            alloc_ops = {"BUILD_LIST", "BUILD_MAP", "BUILD_SET"}
            if any(w.opname in alloc_ops for w in window) and any(w.opname.startswith("CALL") for w in window):
                emit(
                    rule="pybc-dict-setdefault-alloc-in-loop",
                    severity="medium",
                    score=74,
                    line=cur_line,
                    message="CPython bytecode builds a fresh container (`BUILD_LIST`/`BUILD_MAP`/`BUILD_SET`) for `dict.setdefault(...)` on every loop iteration.",
                    fix="Use `collections.defaultdict(...)` or `if key not in d: d[key] = ...`.",
                )

        # Rule 13 (bytecode, Wave 1): datetime.strptime(...) inside a natural loop
        elif op in {"LOAD_ATTR", "LOAD_METHOD"} and ins.argval == "strptime":
            emit(
                rule="pybc-strptime-in-loop",
                severity="high",
                score=82,
                line=cur_line,
                message="CPython bytecode invokes `strptime(...)` inside a natural loop, reparsing the format regex on every iteration.",
                fix="Use `datetime.fromisoformat(...)` (30x+ faster for ISO-8601) or cache/parse outside the hot loop.",
            )

        # Rule 14 (bytecode, Wave 2): np.append(...) inside a natural loop
        elif op in {"LOAD_ATTR", "LOAD_METHOD"} and ins.argval == "append":
            prev_op = instructions[idx - 1] if idx > 0 else None
            if prev_op and prev_op.opname in {"LOAD_GLOBAL", "LOAD_NAME"} and prev_op.argval in {"np", "numpy"}:
                loaded_args: set[str] = set()
                stored_target: str | None = None
                for k in range(idx + 1, min(len(instructions), idx + 12)):
                    ki = instructions[k]
                    if ki.opname in {"LOAD_FAST", "LOAD_NAME", "LOAD_DEREF"} and ki.argval:
                        loaded_args.add(str(ki.argval))
                    elif ki.opname.startswith("CALL"):
                        if k + 1 < len(instructions) and instructions[k + 1].opname in {"STORE_FAST", "STORE_NAME", "STORE_DEREF"}:
                            stored_target = str(instructions[k + 1].argval)
                        break
                is_loop_carried = bool(stored_target and stored_target in loaded_args)
                emit(
                    rule="pybc-numpy-append-in-loop",
                    severity="critical" if is_loop_carried else "low",
                    score=94 if is_loop_carried else 54,
                    line=cur_line,
                    message=(
                        "CPython bytecode invokes `np.append(...)` to re-accumulate into the same array inside a natural loop (O(N^2) contiguous array reallocation)."
                        if is_loop_carried
                        else "CPython bytecode invokes `np.append(...)` inside a natural loop, allocating a fresh temporary array on every iteration."
                    ),
                    fix="Append items to a Python `list` and call `np.concatenate(...)` / `np.asarray(...)` once after the loop.",
                )

        # Rule 15 (bytecode, Wave 2): torch.cuda.synchronize() inside a natural loop
        elif op in {"LOAD_ATTR", "LOAD_METHOD"} and ins.argval == "synchronize":
            prev_op = instructions[idx - 1] if idx > 0 else None
            if prev_op and prev_op.opname in {"LOAD_ATTR", "LOAD_GLOBAL", "LOAD_NAME"} and prev_op.argval == "cuda":
                emit(
                    rule="pybc-torch-cuda-sync-in-loop",
                    severity="high",
                    score=86,
                    line=cur_line,
                    message="CPython bytecode invokes `cuda.synchronize()` inside a natural loop, stalling GPU/CPU overlap every step.",
                    fix="Remove per-iteration synchronization or synchronize only at epoch/profiling boundaries.",
                )

        # Rule 16 (bytecode, Wave 3): struct.pack/unpack inside a natural loop
        elif op in {"LOAD_ATTR", "LOAD_METHOD"} and ins.argval in {"pack", "unpack", "pack_into", "unpack_from"}:
            prev_op = instructions[idx - 1] if idx > 0 else None
            if prev_op and prev_op.opname in {"LOAD_GLOBAL", "LOAD_NAME"} and prev_op.argval == "struct":
                emit(
                    rule="pybc-struct-pack-unpack-in-loop",
                    severity="medium",
                    score=74,
                    line=cur_line,
                    message=f"CPython bytecode invokes `struct.{ins.argval}(...)` inside a natural loop.",
                    fix="Hoist `STRUCT = struct.Struct(fmt)` outside the loop.",
                )

        # Rule 17 (bytecode, Wave 3): outer_list.sort() inside a natural loop
        elif op in {"LOAD_ATTR", "LOAD_METHOD"} and ins.argval == "sort":
            prev_op = instructions[idx - 1] if idx > 0 else None
            if prev_op and prev_op.opname == "LOAD_FAST" and str(prev_op.argval) in outer_list_locals:
                emit(
                    rule="pybc-list-sort-in-loop",
                    severity="high",
                    score=86,
                    line=cur_line,
                    message=f"CPython bytecode calls `{prev_op.argval}.sort()` inside a natural loop (O(N^2 log N)).",
                    fix="Sort once after the loop or maintain order with `heapq` / `bisect`.",
                )

        # Rule 18 (bytecode, Wave 3): x = x | y (non-inplace set/dict copy union) inside a natural loop
        elif op == "BINARY_OP" and ins.argrepr == "|":
            if idx + 1 < len(instructions) and instructions[idx + 1].opname in {"STORE_FAST", "STORE_NAME"}:
                var_name = str(instructions[idx + 1].argval)
                if var_name in outer_set_or_dict_locals and any(
                    instructions[k].opname in {"LOAD_FAST", "LOAD_NAME"} and str(instructions[k].argval) == var_name
                    for k in range(max(0, idx - 6), idx)
                ):
                    emit(
                        rule="pybc-set-or-dict-copy-in-loop",
                        severity="high",
                        score=86,
                        line=cur_line,
                        message=f"CPython bytecode `BINARY_OP (|)` copies `{var_name}` on every loop iteration (O(N^2)).",
                        fix=f"Use in-place `{var_name} |= ...` / `.update(...)`.",
                    )

        # Rule 20 (bytecode, Wave 4): acc = [*acc, x] via LIST_EXTEND inside a natural loop
        elif op == "LIST_EXTEND":
            if idx >= 1 and instructions[idx - 1].opname in {"LOAD_FAST", "LOAD_NAME"}:
                src_var = str(instructions[idx - 1].argval)
                if src_var in outer_list_locals:
                    # Check if stored back into the same variable within the next 6 opcodes
                    if any(
                        instructions[k].opname in {"STORE_FAST", "STORE_NAME"} and str(instructions[k].argval) == src_var
                        for k in range(idx + 1, min(len(instructions), idx + 7))
                    ):
                        emit(
                            rule="pybc-star-unpack-in-loop",
                            severity="high",
                            score=86,
                            line=cur_line,
                            message=f"CPython bytecode `LIST_EXTEND` rebuilds `{src_var} = [*{src_var}, ...]` inside a natural loop (O(N^2)).",
                            fix=f"Mutate in place with `{src_var}.append(...)` or `{src_var}.extend(...)`.",
                        )

        # Rules 21-22 (bytecode, Escalation Round 1): `x in dir(obj)` and `x in set(seq)` inside a natural loop
        elif op == "CONTAINS_OP" and idx >= 2:
            prev_call = instructions[idx - 1]
            if prev_call.opname.startswith("CALL"):
                # Inspect recent global builtin load feeding this CALL (1-arg call: LOAD_GLOBAL, LOAD_*, CALL)
                for back in range(max(0, idx - 5), idx - 1):
                    cand = instructions[back]
                    if cand.opname in {"LOAD_GLOBAL", "LOAD_NAME"} and cand.argval in {"dir", "set", "frozenset"}:
                        if cand.argval == "dir":
                            emit(
                                rule="pybc-dir-membership-in-loop",
                                severity="high",
                                score=86,
                                line=cur_line,
                                message="CPython bytecode invokes `dir(obj)` directly before `CONTAINS_OP` inside a natural loop (O(A log A)).",
                                fix="Use `hasattr(obj, name)` or inspect `__dict__` / MRO `__dict__` directly.",
                            )
                        else:
                            ctor = str(cand.argval)
                            emit(
                                rule="pybc-set-construct-in-loop-membership",
                                severity="high",
                                score=88,
                                line=cur_line,
                                message=f"CPython bytecode constructs `{ctor}(...)` directly before `CONTAINS_OP` inside a natural loop (O(N * M)).",
                                fix=f"Hoist `lookup = {ctor}(...)` before the loop for O(1) membership.",
                            )
                        break

        # Rule 23 (bytecode, Escalation Round 2): `.count(...)` inside a natural loop (O(N^2))
        elif op in {"LOAD_METHOD", "LOAD_ATTR"} and ins.argval == "count":
            if idx >= 1 and instructions[idx - 1].opname in {"LOAD_FAST", "LOAD_NAME"}:
                recv = str(instructions[idx - 1].argval)
                if recv not in str_locals:
                    if any(
                        instructions[k].opname.startswith("CALL")
                        for k in range(idx + 1, min(len(instructions), idx + 5))
                    ):
                        emit(
                            rule="pybc-list-count-in-loop",
                            severity="high",
                            score=86,
                            line=cur_line,
                            message=f"CPython bytecode invokes `{recv}.count(...)` inside a natural loop (O(N^2) linear scan).",
                            fix=f"Precompute `collections.Counter({recv})` or a `set` before the loop.",
                        )

        # Rule 24 (bytecode, Escalation Round 2): `del seq[0]` inside a natural loop (O(N^2) list shift)
        elif op == "DELETE_SUBSCR" and idx >= 2:
            if (
                instructions[idx - 1].opname == "LOAD_CONST"
                and type(instructions[idx - 1].argval) is int
                and instructions[idx - 1].argval == 0
                and instructions[idx - 2].opname in {"LOAD_FAST", "LOAD_NAME"}
                and str(instructions[idx - 2].argval) not in outer_set_or_dict_locals
            ):
                emit(
                    rule="pybc-front-slice-delete-in-loop",
                    severity="critical",
                    score=90,
                    line=cur_line,
                    message=f"CPython bytecode executes `del {instructions[idx - 2].argval}[0]` inside a natural loop (O(N^2) element shift).",
                    fix="Use `collections.deque.popleft()` or an index cursor instead of deleting index 0.",
                )

        # Rule 25 (bytecode, Escalation Round 3): `acc += (x,)` via BUILD_TUPLE + BINARY_OP (+=) inside a natural loop
        elif op == "BUILD_TUPLE" and idx + 1 < len(instructions):
            nxt = instructions[idx + 1]
            if nxt.opname == "BINARY_OP" and str(nxt.argrepr) in {"+=", "+"}:
                emit(
                    rule="pybc-tuple-concat-in-loop",
                    severity="high",
                    score=86,
                    line=cur_line,
                    message="CPython bytecode `BUILD_TUPLE` followed by `BINARY_OP (+=)` inside a natural loop copies tuples on every iteration (O(N^2)).",
                    fix="Accumulate into a `list` and convert with `tuple(...)` once after the loop.",
                )

        # Rule 26 (bytecode, Escalation Round 3): `arr.argsort()[0]` or `[-1]` (O(N log N) sort for single extremum)
        elif op == "BINARY_SUBSCR" and idx >= 3:
            idx_ins = instructions[idx - 1]
            call_ins = instructions[idx - 2]
            if (
                idx_ins.opname == "LOAD_CONST"
                and type(idx_ins.argval) is int
                and idx_ins.argval in {0, -1}
                and call_ins.opname.startswith("CALL")
                and any(
                    instructions[k].opname in {"LOAD_ATTR", "LOAD_METHOD", "LOAD_GLOBAL"}
                    and instructions[k].argval == "argsort"
                    for k in range(max(0, idx - 6), idx - 2)
                )
            ):
                emit(
                    rule="pybc-argsort-index-extremum",
                    severity="high",
                    score=86,
                    line=cur_line,
                    message=f"CPython bytecode invokes `argsort()` followed by `[{idx_ins.argval}]` subscript (O(N log N) sort + O(N) alloc).",
                    fix="Use O(N) `argmin()` / `argmax()` instead of sorting the entire array.",
                )

    # Recursively inspect nested compiled code objects (functions, methods, classes)
    for const in code.co_consts:
        if isinstance(const, types.CodeType):
            _walk_code_object(const, rel_path, suppressions, findings, parent_qual=qual)


def analyze_source_bytecode(source: str, rel_path: str) -> list[Finding]:
    if not source or PathFilters.is_generated_source(source):
        return []
    try:
        code = compile(source, rel_path, "exec")
    except (SyntaxError, ValueError, TypeError):
        return []

    suppressions = SuppressionMap.parse(source)
    findings: list[Finding] = []
    _walk_code_object(code, rel_path, suppressions, findings)
    return findings


def analyze_single_file_bytecode(task: tuple[str, str]) -> list[Finding]:
    full_path, rel_path = task
    try:
        with open(full_path, encoding="utf-8", errors="ignore") as f:
            source = f.read()
    except OSError:
        return []
    return analyze_source_bytecode(source, rel_path)


def analyze_files_bytecode(files: list[tuple[str, str]], max_workers: int | None = None) -> list[Finding]:
    if not files:
        return []
    workers = max_workers or min(os.cpu_count() or 2, 8)
    findings: list[Finding] = []
    if len(files) < 16 or workers <= 1:
        for task in files:
            findings.extend(analyze_single_file_bytecode(task))
        return findings

    with ProcessPoolExecutor(max_workers=workers) as pool:
        for file_findings in pool.map(analyze_single_file_bytecode, files, chunksize=8):
            findings.extend(file_findings)
    return findings
