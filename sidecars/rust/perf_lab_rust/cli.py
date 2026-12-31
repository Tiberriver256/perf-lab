"""CLI entrypoint for perf-lab-rust sidecar (`scan` and `--list-rules`)."""

from __future__ import annotations

import argparse
import json
import time

from .ast_analyzer import analyze_files
from .models import Finding, PathFilters, RunSummary, ScanReport
from .rule_catalog import ALL_RULES, AST_TOOL, SYMBOLIC_TOOL
from .symbolic_analyzer import analyze_files_symbolic


def _dedupe(findings: list[Finding]) -> list[Finding]:
    seen: set[tuple[str, int, str]] = set()
    out: list[Finding] = []
    ordered = sorted(findings, key=lambda f: (-f.score, f.file, f.line, f.rule))
    for f in ordered:
        key = (f.file, f.line, f.rule)
        if key in seen:
            continue
        seen.add(key)
        out.append(f)
    return out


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
    want_sym = want(SYMBOLIC_TOOL, default=not args.no_symbolic)

    files = PathFilters.collect_rust_files(
        args.root,
        include=include,
        include_tests=bool(args.include_tests),
        tests_only=bool(args.tests_only),
    )

    report = ScanReport(root_dir=args.root, files_scanned=len(files))
    all_findings: list[Finding] = []

    if want_ast:
        t0 = time.perf_counter_ns()
        ast_findings = analyze_files(files)
        dt_ms = int((time.perf_counter_ns() - t0) / 1e6)
        all_findings.extend(ast_findings)
        report.runs.append(RunSummary(id=AST_TOOL, group="rust", status="ok", ms=dt_ms, count=len(ast_findings)))
    else:
        report.runs.append(RunSummary(id=AST_TOOL, group="rust", status="skipped", ms=0, count=0))

    if want_sym:
        t0 = time.perf_counter_ns()
        sym_findings = analyze_files_symbolic(files)
        dt_ms = int((time.perf_counter_ns() - t0) / 1e6)
        all_findings.extend(sym_findings)
        report.runs.append(RunSummary(id=SYMBOLIC_TOOL, group="rust", status="ok", ms=dt_ms, count=len(sym_findings)))
    else:
        report.runs.append(RunSummary(id=SYMBOLIC_TOOL, group="rust", status="skipped", ms=0, count=0))

    report.findings = _dedupe(all_findings)
    print(json.dumps(report.to_dict()))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="perf-lab-rust", description="Tree-sitter Rust AST + Z3 symbolic perf sidecar")
    parser.add_argument("--list-rules", action="store_true", help="Emit registered rule catalog as JSON")
    sub = parser.add_subparsers(dest="command")

    scan_p = sub.add_parser("scan", help="Scan a Rust repository")
    scan_p.add_argument("--root", required=True, help="Repository root directory")
    scan_p.add_argument("--include", default="", help="Comma-separated relative subpaths to include")
    scan_p.add_argument("--only", default="", help="Comma-separated tools to run (rust-ast,rust-symbolic)")
    scan_p.add_argument("--skip", default="", help="Comma-separated tools to skip")
    scan_p.add_argument("--no-symbolic", action="store_true", help="Disable Z3 symbolic verification pass")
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
