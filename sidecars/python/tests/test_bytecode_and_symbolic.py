"""Unit tests for all 10 CPython bytecode CFG rules and both symbolic scaling rules."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

SIDECAR_ROOT = Path(__file__).resolve().parents[1]
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

from perf_lab_python.bytecode_analyzer import analyze_source_bytecode
from perf_lab_python.symbolic_profiler import profile_source


class TestBytecodeAndSymbolic(unittest.TestCase):
    def test_all_20_bytecode_rules_detect_real_issues(self) -> None:
        bad = """
import copy
import numpy as np
import re
import struct
import time
import torch
from datetime import datetime

async def blocking_coro():
    time.sleep(0.1)

def bad_loops(items, df):
    s = ""
    buf = b""
    groups = {}
    arr = np.zeros(1)
    out_list = [3, 1, 2]
    acc_list = []
    acc_set = set()
    for x in items:
        def helper(v):
            return v + 1
        class DynBox:
            pass
        import math
        re.search(r"\\d+", str(x))
        eval("1 + 1")
        s += str(x)
        buf += b"a"
        copy.deepcopy(x)
        items.insert(0, x)
        items.remove(x)
        groups.setdefault(x, []).append(x)
        datetime.strptime(str(x), "%Y-%m-%d")
        arr = np.append(arr, 1)
        torch.cuda.synchronize()
        packed = struct.pack("<I", 1)
        out_list.sort()
        acc_set = acc_set | {x}
        acc_list = [*acc_list, x]
        _ = (helper, DynBox, math, arr, packed)
    for _, row in df.iterrows():
        _ = row
    return s, buf, out_list, acc_list, acc_set
"""
        findings = analyze_source_bytecode(bad, "bad_bc.py")
        rules = {f.rule for f in findings}
        expected = {
            "pybc-closure-or-func-alloc-in-loop",
            "pybc-class-def-in-loop",
            "pybc-import-in-loop",
            "pybc-regex-compile-in-loop",
            "pybc-eval-or-exec-in-loop",
            "pybc-blocking-call-in-coroutine",
            "pybc-string-concat-in-loop",
            "pybc-deepcopy-in-loop",
            "pybc-list-insert-zero-in-loop",
            "pybc-pandas-iterrows-in-code",
            "pybc-list-remove-or-index-in-loop",
            "pybc-dict-setdefault-alloc-in-loop",
            "pybc-strptime-in-loop",
            "pybc-numpy-append-in-loop",
            "pybc-torch-cuda-sync-in-loop",
            "pybc-struct-pack-unpack-in-loop",
            "pybc-list-sort-in-loop",
            "pybc-set-or-dict-copy-in-loop",
            "pybc-bytes-concat-in-loop",
            "pybc-star-unpack-in-loop",
        }
        for rid in expected:
            self.assertIn(rid, rules, f"Missing bytecode rule: {rid}")

    def test_bytecode_zero_false_positives_on_clean_code_and_python312_try_except(self) -> None:
        good = """
import asyncio
import re

try:
    import ssl
except ImportError:
    ssl = None

PAT = re.compile(r"\\d+")

class TopLevelError(Exception):
    pass

async def clean_coro():
    await asyncio.sleep(0)

def clean_loop(items):
    parts = []
    for x in items:
        if PAT.search(str(x)):
            parts.append(str(x))
    return "".join(parts)

def clean_bytearray_promotion(chunks):
    ret = b""
    for c in chunks:
        if not ret:
            ret = c
        else:
            if isinstance(ret, bytes):
                ret = bytearray(ret)
            ret += c
    return bytes(ret)
"""
        findings = analyze_source_bytecode(good, "clean_bc.py")
        self.assertEqual(findings, [])

    def test_symbolic_profiler_detects_quadratic_cpu_and_alloc_not_linear(self) -> None:
        code = """
def quadratic_pairs(items: list[int]) -> list[tuple[int, int]]:
    out = []
    for i in range(len(items)):
        for j in range(len(items)):
            out.append((items[i], items[j]))
    return out

def linear_sum(items: list[int]) -> int:
    total = 0
    for x in items:
        total += x
    return total
"""
        findings, targets = profile_source(code, "scaling.py")
        self.assertTrue(any(t.fn == "quadratic_pairs" and t.status == "ok" for t in targets))
        self.assertTrue(any(t.fn == "linear_sum" and t.status == "ok" for t in targets))

        quad_rules = {f.rule for f in findings if f.fn == "quadratic_pairs"}
        lin_rules = {f.rule for f in findings if f.fn == "linear_sum"}
        self.assertIn("py-symbolic-superlinear-cpu", quad_rules)
        self.assertIn("py-symbolic-superlinear-alloc", quad_rules)
        self.assertEqual(lin_rules, set())


if __name__ == "__main__":
    unittest.main()
