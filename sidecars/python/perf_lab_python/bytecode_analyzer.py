"""Zero-execution CPython bytecode CFG natural-loop analyzer (10 rules).

Compiles `.py` source directly via `compile(..., 'exec')` without executing target code,
recursively walks all nested `types.CodeType` objects (functions, coroutines, methods,
comprehensions), identifies real bytecode back-edge loop spans, and detects allocations,
closures, imports, regexes, blocking coroutine calls, and quadratic shifts directly in CPython bytecode.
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
_BACKWARD_JUMP_OPS = frozenset(
    {
        "JUMP_BACKWARD",
        "JUMP_BACKWARD_NO_INTERRUPT",
        "JUMP_BACKWARD_QUICK",
    }
)


def _find_natural_loop_offsets(instructions: list[dis.Instruction]) -> set[int]:
    """Computes instruction offsets belonging to natural bytecode loops via backward jump edges."""
    loop_offsets: set[int] = set()
    offsets = [ins.offset for ins in instructions]

    for ins in instructions:
        target = ins.argval if isinstance(ins.argval, int) else None
        is_back_edge = False
        if ins.opname in _BACKWARD_JUMP_OPS and target is not None and target <= ins.offset:
            is_back_edge = True
        elif ins.opname == "JUMP_ABSOLUTE" and target is not None and target <= ins.offset:
            is_back_edge = True

        if is_back_edge and target is not None:
            for off in offsets:
                if target <= off <= ins.offset:
                    loop_offsets.add(off)

    return loop_offsets


def _walk_code_object(
    code: types.CodeType,
    rel_path: str,
    suppressions: SuppressionMap,
    findings: list[Finding],
    parent_qual: str = "",
) -> None:
    name = code.co_name
    qual = f"{parent_qual}.{name}" if parent_qual and name != "<module>" else name

    # Skip comprehensions/genexprs as separate loop owners (their parent/own loop already runs)
    instructions = list(dis.get_instructions(code))
    loop_offsets = _find_natural_loop_offsets(instructions)
    is_coroutine = bool(code.co_flags & inspect.CO_COROUTINE)

    reported: set[tuple[str, int]] = set()
    cur_line = code.co_firstlineno or 1

    # Track which local names are initialized as strings (for accurate pybc-string-concat-in-loop)
    str_locals: set[str] = set()
    for idx, ins in enumerate(instructions):
        if (
            ins.opname == "LOAD_CONST"
            and isinstance(ins.argval, str)
            and idx + 1 < len(instructions)
            and instructions[idx + 1].opname in {"STORE_FAST", "STORE_NAME"}
        ):
            str_locals.add(str(instructions[idx + 1].argval))

    def emit(rule: str, severity: str, score: int, line: int, message: str, fix: str) -> None:
        if (rule, line) in reported:
            return
        if suppressions.is_suppressed(rule, line):
            return
        reported.add((rule, line))
        findings.append(
            Finding(
                tool=BYTECODE_TOOL,
                rule=rule,
                severity=severity,
                score=score,
                file=rel_path,
                line=line,
                fn=qual,
                message=message,
                fix=fix,
            )
        )

    for idx, ins in enumerate(instructions):
        if ins.starts_line is not None:
            cur_line = ins.starts_line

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

        if not in_loop:
            continue

        # Rule 1 (bytecode): MAKE_FUNCTION inside a natural loop
        if op == "MAKE_FUNCTION":
            # Exclude comprehension/genexpr code objects (in Python <3.12 they used MAKE_FUNCTION)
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
            # Ensure it is followed by a CALL instruction within a few opcodes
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

        # Rule 7 (bytecode): String += accumulation in a natural loop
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
                    score=92,
                    line=cur_line,
                    message=f"CPython bytecode calls `.{ins.argval}(0, ...)` inside a natural loop, shifting elements O(N^2).",
                    fix="Use `collections.deque` (`appendleft` / `popleft`) for O(1) head operations.",
                )

    # Recursively inspect nested function/class/coroutine code objects
    for const in code.co_consts:
        if isinstance(const, types.CodeType):
            if const.co_name in {"<listcomp>", "<setcomp>", "<dictcomp>", "<genexpr>"}:
                continue
            _walk_code_object(const, rel_path, suppressions, findings, parent_qual=qual if name != "<module>" else "")


def analyze_source_bytecode(source: str, rel_path: str) -> list[Finding]:
    """Compiles source to CPython bytecode (zero execution) and inspects CFG loops."""
    if not source or PathFilters.is_generated_source(source):
        return []
    try:
        code_obj = compile(source, rel_path, "exec")
    except (SyntaxError, ValueError):
        return []

    suppressions = SuppressionMap.parse(source)
    findings: list[Finding] = []
    _walk_code_object(code_obj, rel_path, suppressions, findings)
    return findings


def _analyze_bytecode_worker(item: tuple[str, str]) -> list[Finding]:
    abs_path, rel_path = item
    try:
        with open(abs_path, "r", encoding="utf-8", errors="replace") as fh:
            source = fh.read()
    except OSError:
        return []
    return analyze_source_bytecode(source, rel_path)


def analyze_files_bytecode(files: list[tuple[str, str]]) -> list[Finding]:
    """Analyzes CPython bytecode across all files in parallel."""
    if not files:
        return []
    if len(files) < 64:
        findings: list[Finding] = []
        for item in files:
            findings.extend(_analyze_bytecode_worker(item))
        return findings

    workers = min(os.cpu_count() or 2, 8)
    findings = []
    with ProcessPoolExecutor(max_workers=workers) as pool:
        for batch in pool.map(_analyze_bytecode_worker, files, chunksize=16):
            findings.extend(batch)
    return findings
