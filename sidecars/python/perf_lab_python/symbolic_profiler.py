"""Isolated-subprocess CPU & tracemalloc allocation scaling profiler (python-symbolic).

Executes pure/testable top-level Python functions across scaled input sizes N in {16, 64, 256, 512},
fitting power-law exponents alpha_cpu (wall-clock via perf_counter_ns) and alpha_alloc
(exact heap bytes via tracemalloc) to surface superlinear O(N^2)+ CPU and memory bugs.
"""

from __future__ import annotations

import ast
import json
import math
import subprocess
import sys
import tempfile
import textwrap
from pathlib import Path

from .models import Finding, SymbolicTargetResult
from .rule_catalog import SYMBOLIC_TOOL

_SCALE_SIZES = (16, 64, 256, 512)
_SIDE_EFFECT_CALLS = frozenset(
    {
        "open",
        "remove",
        "unlink",
        "rmdir",
        "mkdir",
        "makedirs",
        "rename",
        "replace",
        "system",
        "popen",
        "run",
        "Popen",
        "urlopen",
        "get",
        "post",
        "put",
        "delete",
        "connect",
        "execute",
        "commit",
        "sleep",
        "exit",
        "quit",
    }
)


def _discover_safe_targets(source: str) -> list[tuple[str, int, list[tuple[str, str]]]]:
    """Finds top-level pure functions with 1-2 synthesizable parameters."""
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return []

    targets: list[tuple[str, int, list[tuple[str, str]]]] = []
    for node in tree.body:
        if not isinstance(node, ast.FunctionDef):
            continue
        if node.name.startswith("_") or node.decorator_list:
            continue
        args = node.args.args
        if not (1 <= len(args) <= 2) or node.args.vararg or node.args.kwarg:
            continue

        # Reject functions touching I/O, network, subprocesses, or globals
        unsafe = False
        for child in ast.walk(node):
            if isinstance(child, ast.Call):
                if isinstance(child.func, ast.Name) and child.func.id in _SIDE_EFFECT_CALLS:
                    unsafe = True
                    break
                if isinstance(child.func, ast.Attribute) and child.func.attr in _SIDE_EFFECT_CALLS:
                    unsafe = True
                    break
            elif isinstance(child, (ast.Import, ast.ImportFrom, ast.Global, ast.Nonlocal)):
                unsafe = True
                break
        if unsafe:
            continue

        params: list[tuple[str, str]] = []
        for a in args:
            ann = ast.unparse(a.annotation) if a.annotation is not None else ""
            params.append((a.arg, ann))
        targets.append((node.name, node.lineno, params))

    return targets


def _fit_power_law_slope(xs: list[float], ys: list[float]) -> float:
    n = len(xs)
    if n < 2:
        return 0.0
    mean_x = sum(xs) / n
    mean_y = sum(ys) / n
    num = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys))
    den = sum((x - mean_x) ** 2 for x in xs)
    return num / den if den > 1e-12 else 0.0


_WORKER_SCRIPT = textwrap.dedent(
    """
    import importlib.util, json, math, sys, time, tracemalloc

    file_path = sys.argv[1]
    targets = json.loads(sys.argv[2])
    sizes = [16, 64, 256, 512]

    spec = importlib.util.spec_from_file_location("_perflab_target", file_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    def synth_arg(name, ann, n):
        low = (name + " " + ann).lower()
        if "str" in low and "list" not in low and "seq" not in low and "dict" not in low:
            return "a" * n
        if "dict" in low or "map" in low:
            return {f"k{i}": i for i in range(n)}
        if "set" in low:
            return set(range(n))
        if "int" in low and "list" not in low and "seq" not in low and "items" not in low:
            return n
        if "str" in low:
            return [f"item_{i}" for i in range(n)]
        return list(range(n))

    results = []
    for fn_name, lineno, params in targets:
        fn = getattr(mod, fn_name, None)
        if not callable(fn):
            continue
        try:
            # Warmup
            warm_args = [synth_arg(p, a, 8) for p, a in params]
            fn(*warm_args)

            xs, cpu_ys, alloc_ys = [], [], []
            max_ms = 0.0
            max_bytes = 0
            for n in sizes:
                call_args = [synth_arg(p, a, n) for p, a in params]

                # Measure exact tracemalloc allocations
                tracemalloc.start()
                fn(*call_args)
                _, peak = tracemalloc.get_traced_memory()
                tracemalloc.stop()
                peak = max(1, peak)

                # Measure minimum across 3 short bursts to reject OS jitter
                best_ms = float("inf")
                for _ in range(3):
                    t0 = time.perf_counter_ns()
                    iters = 0
                    while (time.perf_counter_ns() - t0) < 6_000_000 and iters < 200:
                        fn(*call_args)
                        iters += 1
                    dt_ms = (time.perf_counter_ns() - t0) / 1e6 / max(1, iters)
                    if dt_ms < best_ms:
                        best_ms = dt_ms

                xs.append(math.log(n))
                cpu_ys.append(math.log(max(1e-6, best_ms)))
                alloc_ys.append(math.log(peak))
                max_ms = best_ms
                max_bytes = peak

            results.append({
                "fn": fn_name,
                "line": lineno,
                "status": "ok",
                "xs": xs,
                "cpu_ys": cpu_ys,
                "alloc_ys": alloc_ys,
                "max_ms": max_ms,
                "max_bytes": max_bytes,
            })
        except Exception as exc:
            results.append({"fn": fn_name, "line": lineno, "status": "error", "error": str(exc)})

    print(json.dumps(results))
    """
)


def profile_source(
    source: str,
    rel_path: str,
    max_targets: int = 8,
    timeout_sec: float = 15.0,
) -> tuple[list[Finding], list[SymbolicTargetResult]]:
    """Profiles pure functions in `source` inside an isolated Python subprocess."""
    targets = _discover_safe_targets(source)[:max_targets]
    if not targets:
        return [], []

    with tempfile.TemporaryDirectory(prefix="perflab-py-sym-") as tmpdir:
        target_file = Path(tmpdir) / "target_mod.py"
        target_file.write_text(source, encoding="utf-8")

        try:
            proc = subprocess.run(
                [sys.executable, "-I", "-c", _WORKER_SCRIPT, str(target_file), json.dumps(targets)],
                capture_output=True,
                text=True,
                timeout=timeout_sec,
            )
        except (subprocess.TimeoutExpired, OSError):
            return [], []

        if proc.returncode != 0 or not proc.stdout.strip():
            return [], []

        try:
            raw_results = json.loads(proc.stdout.strip().splitlines()[-1])
        except json.JSONDecodeError:
            return [], []

    findings: list[Finding] = []
    sym_results: list[SymbolicTargetResult] = []

    for item in raw_results:
        fn_name = item["fn"]
        line = int(item.get("line", 1))
        if item.get("status") != "ok":
            sym_results.append(
                SymbolicTargetResult(
                    file=rel_path,
                    fn=fn_name,
                    status="error",
                    error=item.get("error"),
                )
            )
            continue

        cpu_alpha = round(_fit_power_law_slope(item["xs"], item["cpu_ys"]), 2)
        alloc_alpha = round(_fit_power_law_slope(item["xs"], item["alloc_ys"]), 2)
        max_ms = round(float(item["max_ms"]), 3)
        max_bytes = int(item["max_bytes"])

        sym_results.append(
            SymbolicTargetResult(
                file=rel_path,
                fn=fn_name,
                status="ok",
                cpu_alpha=cpu_alpha,
                alloc_alpha=alloc_alpha,
                max_ms=max_ms,
                max_bytes=max_bytes,
            )
        )

        # Require meaningful runtime (>= 0.08ms at N=512) to avoid timer-floor noise
        if cpu_alpha >= 1.75 and max_ms >= 0.08:
            findings.append(
                Finding(
                    tool=SYMBOLIC_TOOL,
                    rule="py-symbolic-superlinear-cpu",
                    severity="critical",
                    score=95,
                    file=rel_path,
                    line=line,
                    fn=fn_name,
                    message=f"Measured superlinear CPU scaling exponent alpha={cpu_alpha:.2f} across N={_SCALE_SIZES} ({max_ms:.3f} ms at N={_SCALE_SIZES[-1]}).",
                    fix="Replace nested O(N^2) loops/scans with hash-indexed `set`/`dict` lookups or O(N log N) sorting.",
                )
            )

        # Require meaningful peak heap (>= 16 KiB at N=512) to avoid fixed interpreter overhead
        if alloc_alpha >= 1.75 and max_bytes >= 16_384:
            findings.append(
                Finding(
                    tool=SYMBOLIC_TOOL,
                    rule="py-symbolic-superlinear-alloc",
                    severity="critical",
                    score=94,
                    file=rel_path,
                    line=line,
                    fn=fn_name,
                    message=f"Measured superlinear heap allocation scaling exponent alpha_alloc={alloc_alpha:.2f} via `tracemalloc` ({max_bytes:,} bytes at N={_SCALE_SIZES[-1]}).",
                    fix="Avoid quadratic intermediate allocations (repeated slicing, `+=` string/list copies, or O(N^2) object graphs).",
                )
            )

    return findings, sym_results


def profile_files(
    files: list[tuple[str, str]],
    max_files: int = 12,
    max_targets_per_file: int = 4,
) -> tuple[list[Finding], list[SymbolicTargetResult]]:
    findings: list[Finding] = []
    targets: list[SymbolicTargetResult] = []
    for abs_path, rel_path in files[:max_files]:
        try:
            source = Path(abs_path).read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        f_list, t_list = profile_source(source, rel_path, max_targets=max_targets_per_file)
        findings.extend(f_list)
        targets.extend(t_list)
    return findings, targets
