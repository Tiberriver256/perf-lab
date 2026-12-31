"""Positive detection and zero-false-positive unit tests for all 38 initial Python AST rules."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

SIDECAR_ROOT = Path(__file__).resolve().parents[1]
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

from perf_lab_python.analyzers.ast_analyzer import analyze_source


class TestAstRules(unittest.TestCase):
    def test_core_14_rules_detect_and_clean(self) -> None:
        bad = """
import copy
import json
import logging
import re

logger = logging.getLogger(__name__)

def bad_core(items: list[str], mapping: dict[str, int]):
    s = ""
    acc: list[str] = []
    seen = [1, 2, 3]
    for x in items:
        s += x
        re.compile(r"\\d+")
        items.insert(0, x)
        items.pop(0)
        if x in seen:
            pass
        copy.deepcopy(mapping)
        import math
        acc = acc + [x]
        logger.debug(f"val={x}")

    filtered = [x for x in items if x in seen]
    has_any = any([len(x) > 2 for x in items])
    smallest = sorted(items)[0]
    for k in mapping.keys():
        _ = mapping[k]
    cloned = json.loads(json.dumps(mapping))
    return s, acc, filtered, has_any, smallest, cloned
"""
        rules = {f.rule for f in analyze_source(bad, "bad_core.py")}
        expected = {
            "py-string-concat-in-loop",
            "py-regex-compile-in-loop",
            "py-list-insert-zero-in-loop",
            "py-list-pop-zero-in-loop",
            "py-list-membership-in-loop",
            "py-nested-membership-comprehension",
            "py-list-comp-in-any-all-sum",
            "py-sorted-then-index-zero",
            "py-dict-keys-iteration",
            "py-json-deepcopy-roundtrip",
            "py-deepcopy-in-loop",
            "py-logger-eager-fstring",
            "py-global-import-in-loop",
            "py-list-concat-in-loop",
        }
        for rid in expected:
            self.assertIn(rid, rules, f"Missing expected rule: {rid}")

        good = """
import collections
import logging
import math
import re

logger = logging.getLogger(__name__)
DIGITS = re.compile(r"\\d+")

def good_core(items: list[str], mapping: dict[str, int]):
    seen = {1, 2, 3}
    dq = collections.deque(items)
    parts: list[str] = []
    for x in items:
        parts.append(x)
        DIGITS.search(x)
        dq.appendleft(x)
        dq.popleft()
        if x in seen:
            pass
        logger.debug("val=%s", x)

    filtered = [x for x in items if x in seen]
    has_any = any(len(x) > 2 for x in items)
    smallest = min(items)
    joined = "".join([x.upper() for x in items])
    for k, v in mapping.items():
        _ = (k, v)
    return "".join(parts), filtered, has_any, smallest, joined, math.pi
"""
        good_rules = {f.rule for f in analyze_source(good, "good_core.py")}
        self.assertEqual(good_rules & expected, set())

    def test_async_io_8_rules_detect_and_clean(self) -> None:
        bad = """
import asyncio
import httpx
import requests
import subprocess
import time

async def bad_async(urls: list[str], path: str):
    time.sleep(1)
    requests.get(urls[0])
    subprocess.run(["ls"])
    asyncio.create_task(asyncio.sleep(0))

    for u in urls:
        requests.post(u)
        sess = httpx.AsyncClient()
        _ = sess

    fh = open(path)
    for line in fh.readlines():
        _ = line
"""
        rules = {f.rule for f in analyze_source(bad, "bad_async.py")}
        expected = {
            "py-sync-sleep-in-async",
            "py-blocking-http-in-async",
            "py-blocking-subprocess-in-async",
            "py-requests-without-session-in-loop",
            "py-new-http-client-in-loop",
            "py-asyncio-create-task-unreferenced",
            "py-file-readlines-in-loop",
            "py-open-without-context-manager",
        }
        # Note: requests.post inside async loop triggers py-blocking-http-in-async first; test sync loop separately
        bad_sync_loop = """
import requests
def fetch_all(urls):
    for u in urls:
        requests.get(u)
        s = requests.Session()
        _ = s
"""
        rules |= {f.rule for f in analyze_source(bad_sync_loop, "bad_sync_loop.py")}
        for rid in expected:
            self.assertIn(rid, rules, f"Missing expected rule: {rid}")

        good = """
import asyncio
import httpx

bg_tasks: set[asyncio.Task] = set()

async def good_async(urls: list[str], path: str):
    await asyncio.sleep(1)
    t = asyncio.create_task(asyncio.sleep(0))
    bg_tasks.add(t)
    t.add_done_callback(bg_tasks.discard)
    async with httpx.AsyncClient() as client:
        for u in urls:
            await client.get(u)
    with open(path) as fh:
        for line in fh:
            _ = line
"""
        good_rules = {f.rule for f in analyze_source(good, "good_async.py")}
        self.assertEqual(good_rules & expected, set())

    def test_data_science_8_rules_detect_and_clean(self) -> None:
        bad = """
import numpy as np
import pandas as pd
import torch

def evaluate_model(model, batches, df: pd.DataFrame):
    model.eval()
    arr = np.zeros(10)
    total = sum(arr)
    out = pd.DataFrame()
    for _, row in df.iterrows():
        out = pd.concat([out, df])
        arr = np.append(arr, 1)
    res = df.apply(lambda r: r["a"] + 1, axis=1)
    df[df["a"] > 0]["b"] = 1
    for x in batches:
        loss = model(x)
        val = loss.item()
        _ = val
    return total, out, res
"""
        rules = {f.rule for f in analyze_source(bad, "bad_ds.py")}
        expected = {
            "py-pandas-iterrows-in-code",
            "py-pandas-concat-in-loop",
            "py-pandas-apply-axis-one",
            "py-numpy-append-or-concat-in-loop",
            "py-torch-cuda-sync-in-loop",
            "py-torch-missing-no-grad-in-eval",
            "py-pandas-chained-indexing",
            "py-numpy-sum-python-builtin-on-array",
        }
        for rid in expected:
            self.assertIn(rid, rules, f"Missing expected rule: {rid}")

        good = """
import numpy as np
import pandas as pd
import torch

def evaluate_model(model, batches, df: pd.DataFrame):
    model.eval()
    arr = np.zeros(10)
    total = arr.sum()
    frames = []
    chunks = []
    for row in df.itertuples(index=False):
        frames.append(df)
        chunks.append(arr)
    out = pd.concat(frames, ignore_index=True)
    merged = np.concatenate(chunks)
    df.loc[df["a"] > 0, "b"] = 1
    running = 0
    with torch.inference_mode():
        for x in batches:
            running = running + model(x).detach()
    return total, out, merged, running.item()
"""
        good_rules = {f.rule for f in analyze_source(good, "good_ds.py")}
        self.assertEqual(good_rules & expected, set())

    def test_web_orm_7_rules_detect_and_clean(self) -> None:
        bad = """
import django
import sqlalchemy
from pydantic import TypeAdapter

def bad_web(session, ids, User):
    total_users = len(User.objects.filter(active=True))
    has_any = User.objects.filter(active=True).count() > 0
    first_row = session.query(User).all()[0]
    count_rows = len(session.query(User).all())
    session.execute(f"SELECT * FROM users WHERE id = {ids[0]}")
    for uid in ids:
        u = User.objects.get(id=uid)
        u.save()
        User.objects.create(name="x")
        session.commit()
        adapter = TypeAdapter(dict)
        _ = adapter
    return total_users, has_any, first_row, count_rows
"""
        rules = {f.rule for f in analyze_source(bad, "bad_web.py")}
        expected = {
            "py-orm-query-in-loop",
            "py-orm-save-or-create-in-loop",
            "py-django-len-queryset",
            "py-django-count-gt-zero",
            "py-pydantic-typeadapter-in-loop",
            "py-sql-string-format-query",
            "py-sqlalchemy-all-then-len-or-first",
        }
        for rid in expected:
            self.assertIn(rid, rules, f"Missing expected rule: {rid}")

        good = """
import django
import sqlalchemy
from pydantic import TypeAdapter

DICT_ADAPTER = TypeAdapter(dict)

def good_web(session, ids, User):
    total_users = User.objects.filter(active=True).count()
    has_any = User.objects.filter(active=True).exists()
    first_row = session.query(User).first()
    count_rows = session.query(User).count()
    session.execute("SELECT * FROM users WHERE id = :id", {"id": ids[0]})
    out = []
    # CPython 3.12 PEP 709: list.extend([listcomp]) & sum([listcomp]) are faster than genexpr
    out.extend([i * 2 for i in ids])
    total = sum([i * 2 for i in ids])
    objs = [User(name=str(uid)) for uid in ids]
    User.objects.bulk_create(objs)
    session.commit()
    return total_users, has_any, first_row, count_rows, out, total, DICT_ADAPTER
"""
        good_rules = {f.rule for f in analyze_source(good, "good_web.py")}
        self.assertEqual(good_rules & (expected | {"py-list-comp-in-any-all-sum"}), set())

    def test_wave1_14_rules_detect_and_clean(self) -> None:
        bad = """
import inspect
import os
import re
import subprocess
import typing
import yaml
from datetime import datetime
from pathlib import Path

async def bad_wave1(items: list[str], nested: list[list[int]], mapping: dict[str, list[str]], paths: list[Path], http_client):
    flat = sum(nested, [])
    uniq = set([x.lower() for x in items])
    mapped = list(map(lambda x: x.strip(), items))
    cleaned = re.sub("foo", "bar", "hello foo")
    for x in items:
        dt = datetime.strptime(x, "%Y-%m-%d")
        cfg = yaml.safe_load(x)
        subprocess.run(f"echo {x}", shell=True)
        hints = typing.get_type_hints(bad_wave1)
        items.remove(x)
        idx = items.index(x)
        mapping.setdefault(x, []).append(x)
        if x in list(mapping):
            pass
        await http_client.get(x)
        _ = (dt, cfg, hints, idx)
    for p in paths:
        if p.exists() and p.is_file():
            pass
    return flat, uniq, mapped, cleaned
"""
        rules = {f.rule for f in analyze_source(bad, "bad_wave1.py")}
        expected = {
            "py-sum-of-lists-quadratic",
            "py-redundant-list-around-comp-for-set-dict",
            "py-map-filter-lambda",
            "py-re-sub-plain-literal",
            "py-datetime-strptime-in-loop",
            "py-yaml-load-without-cloader",
            "py-subprocess-shell-true-in-loop",
            "py-typing-get-type-hints-in-loop",
            "py-list-remove-in-loop",
            "py-list-index-in-loop",
            "py-dict-setdefault-alloc-in-loop",
            "py-membership-on-dict-keys-or-list",
            "py-sequential-await-in-loop",
            "py-pathlib-stat-calls-repeated-in-loop",
        }
        for rid in expected:
            self.assertIn(rid, rules, f"Missing expected Wave 1 rule: {rid}")

        good = """
import asyncio
import os
import re
from collections import defaultdict
from datetime import datetime

async def good_wave1(items: list[str], nested: list[list[int]], http_client, root_dir: str):
    flat = [v for sub in nested for v in sub]
    uniq = {x.lower() for x in items}
    mapped = [x.strip() for x in items]
    cleaned = "hello foo".replace("foo", "bar")
    pattern_sub = re.sub(r"\\s+", " ", "a   b")
    grouped: dict[str, list[str]] = defaultdict(list)
    for x in items:
        dt = datetime.fromisoformat(x)
        grouped[x].append(x)
        _ = dt
    await asyncio.gather(*(http_client.get(x) for x in items))
    for entry in os.scandir(root_dir):
        if entry.is_file() or entry.is_dir():
            pass
    return flat, uniq, mapped, cleaned, pattern_sub, grouped
"""
        good_rules = {f.rule for f in analyze_source(good, "good_wave1.py")}
        self.assertEqual(good_rules & expected, set())


if __name__ == "__main__":
    unittest.main()
