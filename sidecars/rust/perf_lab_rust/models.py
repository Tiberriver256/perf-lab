"""Data models and path filtering for perf-lab-rust."""

from __future__ import annotations

from dataclasses import dataclass, field
import os
from pathlib import Path

IGNORED_DIRS = {
    ".git",
    "target",
    "node_modules",
    "dist",
    "build",
    ".cargo",
    ".cache",
    "__pycache__",
}

TEST_DIR_NAMES = {"tests", "benches", "bench", "benchmarks", "examples", "fixtures", "testdata", "e2e"}


def _is_non_prod_dir(dirname: str) -> bool:
    if dirname in TEST_DIR_NAMES:
        return True
    low = dirname.lower()
    return (
        low.endswith("-bench")
        or low.endswith("_bench")
        or low.endswith("-test-utils")
        or low.endswith("_test_utils")
        or low.endswith("-test-client")
        or low.endswith("_test_client")
        or low.endswith("-test-support")
        or low.endswith("_test_support")
        or low.endswith("-testing")
    )


@dataclass
class Finding:
    tool: str
    rule: str
    severity: str
    score: int
    file: str
    line: int
    fn: str
    message: str
    fix: str

    def to_dict(self) -> dict[str, object]:
        return {
            "tool": self.tool,
            "rule": self.rule,
            "severity": self.severity,
            "score": self.score,
            "file": self.file,
            "line": self.line,
            "fn": self.fn,
            "message": self.message,
            "fix": self.fix,
        }


@dataclass
class RunSummary:
    id: str
    group: str
    status: str
    ms: int
    count: int
    error: str | None = None

    def to_dict(self) -> dict[str, object]:
        d: dict[str, object] = {
            "id": self.id,
            "group": self.group,
            "status": self.status,
            "ms": self.ms,
            "count": self.count,
        }
        if self.error:
            d["error"] = self.error
        return d


@dataclass
class ScanReport:
    root_dir: str
    files_scanned: int
    runs: list[RunSummary] = field(default_factory=list)
    findings: list[Finding] = field(default_factory=list)

    def to_dict(self) -> dict[str, object]:
        return {
            "rootDir": self.root_dir,
            "filesScanned": self.files_scanned,
            "runs": [r.to_dict() for r in self.runs],
            "findings": [f.to_dict() for f in self.findings],
        }


class PathFilters:
    @staticmethod
    def is_test_path(rel_path: str) -> bool:
        parts = Path(rel_path).parts
        if any(_is_non_prod_dir(p) for p in parts[:-1]):
            return True
        name = parts[-1] if parts else ""
        return (
            name.endswith("_test.rs")
            or name.endswith("_tests.rs")
            or name.startswith("test_")
            or name in {"tests.rs", "test_support.rs", "test_utils.rs", "test_helpers.rs"}
        )

    @staticmethod
    def collect_rust_files(
        root_dir: str,
        *,
        include: list[str] | None = None,
        include_tests: bool = False,
        tests_only: bool = False,
    ) -> list[tuple[str, str]]:
        root = Path(root_dir).resolve()
        roots: list[Path] = []
        if include:
            for sub in include:
                cand = (root / sub).resolve()
                if cand.exists():
                    roots.append(cand)
        else:
            roots.append(root)

        out: list[tuple[str, str]] = []
        seen: set[str] = set()
        for base in roots:
            if base.is_file() and base.suffix == ".rs":
                rel = os.path.relpath(base, root).replace("\\", "/")
                is_t = PathFilters.is_test_path(rel)
                if tests_only and not is_t:
                    continue
                if not include_tests and not tests_only and is_t:
                    continue
                if rel not in seen:
                    seen.add(rel)
                    out.append((str(base), rel))
                continue

            for dirpath, dirnames, filenames in os.walk(base):
                dirnames[:] = [
                    d
                    for d in sorted(dirnames)
                    if d not in IGNORED_DIRS and (include_tests or tests_only or not _is_non_prod_dir(d))
                ]
                for fname in sorted(filenames):
                    if not fname.endswith(".rs"):
                        continue
                    abs_path = os.path.join(dirpath, fname)
                    rel = os.path.relpath(abs_path, root).replace("\\", "/")
                    is_t = PathFilters.is_test_path(rel)
                    if tests_only and not is_t:
                        continue
                    if not include_tests and not tests_only and is_t:
                        continue
                    if rel not in seen:
                        seen.add(rel)
                        out.append((abs_path, rel))
        return out
