"""Inline and range suppression map for perf-lab-python comments."""

from __future__ import annotations

import re

_IGNORE_RE = re.compile(r"#\s*perf-lab-ignore(?:\s+([a-z0-9_,\-\s*]+))?", re.IGNORECASE)
_DISABLE_NEXT_RE = re.compile(
    r"#\s*perf-lab-disable-next-line(?:\s+([a-z0-9_,\-\s*]+))?", re.IGNORECASE
)
_DISABLE_RE = re.compile(r"#\s*perf-lab-disable(?:\s+([a-z0-9_,\-\s*]+))?$", re.IGNORECASE)
_ENABLE_RE = re.compile(r"#\s*perf-lab-enable(?:\s+([a-z0-9_,\-\s*]+))?$", re.IGNORECASE)
_NOQA_RE = re.compile(r"#\s*noqa(?::\s*([a-z0-9_,\-\s]+))?", re.IGNORECASE)


def _parse_ids(raw: str | None) -> set[str]:
    if not raw or not raw.strip():
        return {"*"}
    tokens = [tok.strip().lower() for tok in re.split(r"[,\s]+", raw.strip()) if tok.strip()]
    return set(tokens) if tokens else {"*"}


class SuppressionMap:
    """Fast line-indexed suppression lookup parsed once per source file."""

    __slots__ = ("_line_rules", "_ranges")

    def __init__(
        self,
        line_rules: dict[int, set[str]],
        ranges: list[tuple[int, int, set[str]]],
    ) -> None:
        self._line_rules = line_rules
        self._ranges = ranges

    @classmethod
    def parse(cls, source: str) -> SuppressionMap:
        if "perf-lab-" not in source and "noqa" not in source:
            return cls({}, [])

        line_rules: dict[int, set[str]] = {}
        ranges: list[tuple[int, int, set[str]]] = []
        open_ranges: dict[str, int] = {}

        lines = source.splitlines()
        total_lines = len(lines)

        for lineno, line in enumerate(lines, start=1):
            if "#" not in line:
                continue

            if m := _DISABLE_NEXT_RE.search(line):
                ids = _parse_ids(m.group(1))
                line_rules.setdefault(lineno + 1, set()).update(ids)
                continue

            if m := _IGNORE_RE.search(line):
                ids = _parse_ids(m.group(1))
                line_rules.setdefault(lineno, set()).update(ids)
                continue

            if m := _DISABLE_RE.search(line):
                for rid in _parse_ids(m.group(1)):
                    open_ranges.setdefault(rid, lineno)
                continue

            if m := _ENABLE_RE.search(line):
                ids = _parse_ids(m.group(1))
                if "*" in ids:
                    for rid, start_ln in open_ranges.items():
                        ranges.append((start_ln, lineno, {rid}))
                    open_ranges.clear()
                else:
                    for rid in ids:
                        if rid in open_ranges:
                            ranges.append((open_ranges.pop(rid), lineno, {rid}))
                continue

            if m := _NOQA_RE.search(line):
                raw_codes = m.group(1)
                if raw_codes:
                    ids = _parse_ids(raw_codes)
                    perf_ids = {i for i in ids if i.startswith(("py-", "pybc-", "plpy"))}
                    if "b019" in ids:
                        perf_ids.add("py-lru-cache-on-method")
                    if "ruf006" in ids:
                        perf_ids.add("py-asyncio-create-task-unreferenced")
                    if "s307" in ids:
                        perf_ids.update({"py-eval-in-loop", "pybc-eval-or-exec-in-loop"})
                    if "s608" in ids:
                        perf_ids.add("py-sql-string-format-query")
                    if perf_ids:
                        line_rules.setdefault(lineno, set()).update(perf_ids)

        for rid, start_ln in open_ranges.items():
            ranges.append((start_ln, total_lines + 1, {rid}))

        return cls(line_rules, ranges)

    def is_suppressed(self, rule: str, line: int) -> bool:
        rlow = rule.lower()
        exact = self._line_rules.get(line)
        if exact and ("*" in exact or rlow in exact):
            return True
        for start_ln, end_ln, ids in self._ranges:
            if start_ln <= line <= end_ln and ("*" in ids or rlow in ids):
                return True
        return False
