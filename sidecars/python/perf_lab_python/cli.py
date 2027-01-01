"""CLI entrypoint for perf-lab-python sidecar (`scan` and `--list-rules`)."""

from __future__ import annotations

import argparse
import json
import platform
import sys
import time

from .analyzers.ast_analyzer import analyze_files
from .bytecode_analyzer import analyze_files_bytecode
from .models import Finding, PathFilters, RunSummary, ScanReport
from .rule_catalog import ALL_RULES, AST_TOOL, BYTECODE_TOOL, SYMBOLIC_TOOL
from .symbolic_profiler import profile_files


def _dedupe_findings(findings: list[Finding]) -> list[Finding]:
    """Deduplicates overlapping AST + bytecode findings on the same file:line (or unmapped file:fn) bucket."""
    seen_line: set[tuple[str, int | None, str]] = set()
    seen_ast_fn: set[tuple[str, str, str]] = set()
    out: list[Finding] = []
    # Prefer AST findings (richer context and exact source lines) before bytecode findings on identical bucket
    ordered = sorted(
        findings,
        key=lambda f: (
            0 if f.tool == AST_TOOL else 1,
            -f.score,
            f.file,
            f.line if isinstance(f.line, int) and not isinstance(f.line, bool) else 0,
            f.rule,
        ),
    )
    for f in ordered:
        bucket = _canonical_bucket(f.rule)
        norm_line = f.line if isinstance(f.line, int) and not isinstance(f.line, bool) and f.line > 0 else None
        norm_fn = f.fn.removeprefix("<module>.") if f.fn else "<module>"
        key = (f.file, norm_line, bucket)
        if key in seen_line:
            continue
        if f.tool != AST_TOOL and norm_line is None and (f.file, norm_fn, bucket) in seen_ast_fn:
            continue
        seen_line.add(key)
        if f.tool == AST_TOOL:
            seen_ast_fn.add((f.file, norm_fn, bucket))
        out.append(f)
    return out


def _canonical_bucket(rule: str) -> str:
    if rule in {"py-string-concat-in-loop", "pybc-string-concat-in-loop"}:
        return "string-concat-in-loop"
    if rule in {"py-regex-compile-in-loop", "py-regex-compile-dynamic-in-loop", "py-re-call-in-comprehension", "py-re-fstring-in-loop", "pybc-regex-compile-in-loop"}:
        return "regex-in-loop"
    if rule in {"py-eval-in-loop", "pybc-eval-or-exec-in-loop"}:
        return "eval-in-loop"
    if rule in {"py-nested-def-in-loop", "pybc-closure-or-func-alloc-in-loop"}:
        return "closure-in-loop"
    if rule in {"py-global-import-in-loop", "pybc-import-in-loop"}:
        return "import-in-loop"
    if rule in {"py-deepcopy-in-loop", "pybc-deepcopy-in-loop"}:
        return "deepcopy-in-loop"
    if rule in {"py-list-insert-zero-in-loop", "py-list-pop-zero-in-loop", "pybc-list-insert-zero-in-loop"}:
        return "list-head-shift-in-loop"
    if rule in {"py-pandas-iterrows-in-code", "pybc-pandas-iterrows-in-code"}:
        return "pandas-iterrows"
    if rule in {"py-sync-sleep-in-async", "py-blocking-http-in-async", "py-blocking-subprocess-in-async", "pybc-blocking-call-in-coroutine"}:
        return "blocking-in-async"
    if rule in {"py-list-remove-in-loop", "py-list-index-in-loop", "pybc-list-remove-or-index-in-loop"}:
        return "list-remove-index-in-loop"
    if rule in {"py-dict-setdefault-alloc-in-loop", "pybc-dict-setdefault-alloc-in-loop"}:
        return "dict-setdefault-alloc-in-loop"
    if rule in {"py-datetime-strptime-in-loop", "pybc-strptime-in-loop"}:
        return "strptime-in-loop"
    if rule in {"py-numpy-append-or-concat-in-loop", "pybc-numpy-append-in-loop"}:
        return "numpy-append-in-loop"
    if rule in {"py-torch-cuda-sync-in-loop", "pybc-torch-cuda-sync-in-loop"}:
        return "torch-cuda-sync-in-loop"
    if rule in {"py-struct-pack-unpack-in-loop", "pybc-struct-pack-unpack-in-loop"}:
        return "struct-in-loop"
    if rule in {"py-list-sort-in-loop", "pybc-list-sort-in-loop"}:
        return "list-sort-in-loop"
    if rule in {"py-set-union-in-loop", "py-dict-merge-copy-in-loop", "pybc-set-or-dict-copy-in-loop"}:
        return "set-dict-copy-in-loop"
    if rule in {"py-bytes-concat-in-loop", "pybc-bytes-concat-in-loop"}:
        return "bytes-concat-in-loop"
    if rule in {"py-star-unpack-concat-in-loop", "pybc-star-unpack-in-loop"}:
        return "star-unpack-in-loop"
    return rule


def run_scan(args: argparse.Namespace) -> int:
    only_set = {x.strip() for x in (args.only or "").split(",") if x.strip()}
    skip_set = {x.strip() for x in (args.skip or "").split(",") if x.strip()}
    include = [x.strip() for x in (args.include or "").split(",") if x.strip()] or None

    def want(tool_id: str, default: bool = True) -> bool:
        if tool_id in skip_set:
            return False
        if only_set:
            return tool_id in only_set
        return default

    want_ast = want(AST_TOOL, default=True)
    want_bc = want(BYTECODE_TOOL, default=not args.no_bytecode)
    want_sym = want(SYMBOLIC_TOOL, default=bool(args.symbolic))

    files = PathFilters.collect_python_files(
        args.root,
        include=include,
        include_tests=bool(args.include_tests),
        tests_only=bool(args.tests_only),
    )

    report = ScanReport(
        python_version=platform.python_version(),
        root_dir=args.root,
        files_scanned=len(files),
    )
    all_findings: list[Finding] = []

    if want_ast:
        t0 = time.perf_counter_ns()
        ast_findings = analyze_files(files)
        dt_ms = int((time.perf_counter_ns() - t0) / 1e6)
        all_findings.extend(ast_findings)
        report.runs.append(RunSummary(id=AST_TOOL, group="python", status="ok", ms=dt_ms, count=len(ast_findings)))
    else:
        report.runs.append(RunSummary(id=AST_TOOL, group="python", status="skipped", ms=0, count=0))

    if want_bc:
        t0 = time.perf_counter_ns()
        bc_findings = analyze_files_bytecode(files)
        dt_ms = int((time.perf_counter_ns() - t0) / 1e6)
        all_findings.extend(bc_findings)
        report.runs.append(RunSummary(id=BYTECODE_TOOL, group="python", status="ok", ms=dt_ms, count=len(bc_findings)))
    else:
        report.runs.append(RunSummary(id=BYTECODE_TOOL, group="python", status="skipped", ms=0, count=0))

    if want_sym:
        t0 = time.perf_counter_ns()
        sym_findings, sym_targets = profile_files(files)
        dt_ms = int((time.perf_counter_ns() - t0) / 1e6)
        all_findings.extend(sym_findings)
        report.symbolic_targets.extend(sym_targets)
        report.runs.append(RunSummary(id=SYMBOLIC_TOOL, group="python", status="ok", ms=dt_ms, count=len(sym_findings)))
    else:
        report.runs.append(RunSummary(id=SYMBOLIC_TOOL, group="python", status="skipped", ms=0, count=0))

    report.findings = _dedupe_findings(all_findings)
    print(json.dumps(report.to_dict()))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="perf-lab-python", description="Zero-dependency Python performance analyzer sidecar")
    parser.add_argument("--list-rules", action="store_true", help="Emit registered rule catalog as JSON")
    sub = parser.add_subparsers(dest="command")

    scan_p = sub.add_parser("scan", help="Scan a Python repository")
    scan_p.add_argument("--root", required=True, help="Repository root directory")
    scan_p.add_argument("--include", default="", help="Comma-separated relative subpaths to include")
    scan_p.add_argument("--only", default="", help="Comma-separated tools to run (python-ast,python-bytecode,python-symbolic)")
    scan_p.add_argument("--skip", default="", help="Comma-separated tools to skip")
    scan_p.add_argument("--no-bytecode", action="store_true", help="Disable CPython bytecode CFG pass")
    scan_p.add_argument("--symbolic", action="store_true", help="Enable isolated subprocess CPU/tracemalloc scaling profiler")
    scan_p.add_argument("--include-tests", action="store_true", help="Include test files")
    scan_p.add_argument("--tests-only", action="store_true", help="Scan only test files")

    args = parser.parse_args(argv)
    if args.list_rules:
        print(json.dumps([r.to_dict() for r in ALL_RULES], indent=2))
        return 0
    if args.command == "scan":
        return run_scan(args)

    parser.print_help()
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
