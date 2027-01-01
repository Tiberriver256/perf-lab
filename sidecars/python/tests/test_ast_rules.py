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

    def test_wave2_ds_16_rules_detect_and_clean(self) -> None:
        bad = """
import numpy as np
import pandas as pd
import pickle
import polars as pl
import scipy.sparse as sp
import torch
from torch.utils.data import DataLoader

def bad_wave2(A, b, df: pd.DataFrame, lf, expr, ds, optimizer, device, blocks, items):
    t = torch.tensor([np.array(x) for x in items])
    loader = DataLoader(ds, batch_size=32, num_workers=0)
    optimizer.zero_grad(set_to_none=False)
    top = df.sort_values("score", ascending=False).head(5)
    mapped = expr.map_elements(lambda x: x + 1)
    sol = np.linalg.inv(A) @ b
    filled = np.ones((100, 100)) * 5.0
    cloned = pickle.loads(pickle.dumps(items))
    arr = np.zeros(10)
    for i in range(len(items)):
        gpu_z = torch.zeros(10).to(device)
        sub_df = pd.DataFrame({"a": [i]})
        df.loc[len(df)] = {"a": i}
        merged = df.merge(sub_df, on="a")
        collected = lf.collect()
        arr[i] = i * 2
        stacked = sp.vstack(blocks)
        best = max(items, key=lambda kv: kv[1])
        _ = (gpu_z, merged, collected, stacked, best)
    return t, loader, top, mapped, sol, filled, cloned, arr
"""
        rules = {f.rule for f in analyze_source(bad, "bad_wave2.py")}
        expected = {
            "py-torch-tensor-from-list-of-arrays",
            "py-torch-dataloader-num-workers-zero",
            "py-torch-zero-grad-set-to-none-false",
            "py-torch-cpu-alloc-then-to-device",
            "py-pandas-dataframe-construct-in-loop",
            "py-pandas-df-loc-append-in-loop",
            "py-pandas-merge-in-loop",
            "py-pandas-sort-values-then-head",
            "py-polars-collect-in-loop",
            "py-polars-map-elements-udf",
            "py-numpy-linalg-inv-matmul",
            "py-numpy-python-loop-elementwise-index",
            "py-numpy-zeros-then-fill-or-add",
            "py-scipy-sparse-stack-in-loop",
            "py-pickle-loads-dumps-roundtrip",
            "py-lambda-key-itemgetter-in-loop",
        }
        for rid in expected:
            self.assertIn(rid, rules, f"Missing expected Wave 2 rule: {rid}")

        good = """
import operator
import numpy as np
import pandas as pd
import polars as pl
import scipy.sparse as sp
import torch
from torch.utils.data import DataLoader

def good_wave2(A, b, df: pd.DataFrame, lfs, ds, optimizer, device, blocks, items):
    t = torch.as_tensor([len(x) for x in items])
    loader = DataLoader(ds, batch_size=32, num_workers=4, pin_memory=True)
    optimizer.zero_grad(set_to_none=True)
    top = df.nlargest(5, "score")
    sol = np.linalg.solve(A, b)
    filled = np.full((100, 100), 5.0)
    obj_arr = np.empty(10, dtype=object)
    for i in range(10):
        obj_arr[i] = ("k", i)
        gpu_z = torch.zeros(10, device=device)
        best = max(items, key=operator.itemgetter(1))
        _ = (gpu_z, best)
    stacked = sp.vstack(blocks)
    all_collected = pl.collect_all(lfs)
    return t, loader, top, sol, filled, obj_arr, stacked, all_collected
"""
        good_rules = {f.rule for f in analyze_source(good, "good_wave2.py")}
        self.assertEqual(good_rules & expected, set())

    def test_wave3_systems_15_rules_detect_and_clean(self) -> None:
        bad = """
import functools
import glob
import json
import os
import re
import struct
import threading
import time
from pathlib import Path

EVIL_RE = re.compile(r"(a+)+$")

class LeakyService:
    @functools.lru_cache(maxsize=128)
    def compute(self, x: int) -> int:
        return x * 2

def bad_wave3(chunks: list[bytes], sets: list[set[int]], dicts: list[dict], items: list[int], cfg_path: Path, lock: threading.Lock, s: str):
    buf = b""
    acc_set = set()
    acc_dict = {}
    out_list = [3, 1, 2]
    set_a = {1, 2}
    set_b = {3, 4}
    first_match = [x for x in items if x > 5][0]
    has_prefix = s.startswith("http:") or s.startswith("https:") or s.startswith("/")
    with lock:
        time.sleep(0.05)
    for x in items[:]:
        _ = x
    for i, c in enumerate(chunks):
        buf += c
        acc_set = acc_set | sets[i]
        acc_dict = {**acc_dict, **dicts[i]}
        if i in (set_a | set_b):
            pass
        packed = struct.pack("<I", i)
        pretty = json.dumps({"i": i}, indent=2)
        text = cfg_path.read_text()
        found = glob.glob("*.py")
        out_list.sort()
        _ = (packed, pretty, text, found)
    return buf, acc_set, acc_dict, out_list, first_match, has_prefix
"""
        rules = {f.rule for f in analyze_source(bad, "bad_wave3.py")}
        expected = {
            "py-bytes-concat-in-loop",
            "py-set-union-in-loop",
            "py-dict-merge-copy-in-loop",
            "py-set-literal-union-in-loop",
            "py-struct-pack-unpack-in-loop",
            "py-lru-cache-on-method",
            "py-re-catastrophic-backtracking",
            "py-json-dumps-indent-in-loop",
            "py-chained-startswith-endswith",
            "py-loop-invariant-file-read",
            "py-filesystem-walk-in-loop",
            "py-blocking-io-under-lock",
            "py-redundant-slice-copy-in-loop",
            "py-listcomp-index-zero",
            "py-list-sort-in-loop",
        }
        for rid in expected:
            self.assertIn(rid, rules, f"Missing expected Wave 3 rule: {rid}")

        good = """
import functools
import json
import re
import struct
import threading
import time
from pathlib import Path

SAFE_RE = re.compile(r"[a-z]+$")
PACK_UINT = struct.Struct("<I")
COMBINED_SET = frozenset({1, 2, 3, 4})

class CleanService:
    @functools.cached_property
    def expensive(self) -> int:
        return 42

    @staticmethod
    @functools.lru_cache(maxsize=128)
    def helper(x: int) -> int:
        return x * 2

def good_wave3(chunks: list[bytes], sets: list[set[int]], dicts: list[dict], items: list[int], cfg_path: Path, lock: threading.Lock, s: str):
    buf = bytearray()
    acc_set = set()
    acc_dict = {}
    out_list = [3, 1, 2]
    text = cfg_path.read_text()
    first_match = next((x for x in items if x > 5), None)
    has_prefix = s.startswith(("http:", "https:", "/"))
    with lock:
        val = 1
    time.sleep(0.05)
    for x in items[:]:
        items.remove(x)
    for i, c in enumerate(chunks):
        buf.extend(c)
        acc_set |= sets[i]
        acc_dict.update(dicts[i])
        if i in COMBINED_SET:
            pass
        packed = PACK_UINT.pack(i)
        raw = json.dumps({"i": i})
        _ = (packed, raw, val)
    out_list.sort()
    return bytes(buf), acc_set, acc_dict, out_list, first_match, has_prefix, text
"""
        good_rules = {f.rule for f in analyze_source(good, "good_wave3.py")}
        self.assertEqual(good_rules & expected, set())

    def test_waves4_6_rules_detect_and_clean(self) -> None:
        bad = """
from __future__ import annotations
import re
import uuid
from pathlib import Path

def rare_uuid_helper(s: str) -> str:
    return str(uuid.UUID(s))

def bad_waves4_6(text: str, reload_dir: Path, a: list[int], b: list[int]):
    acc: list[int] = []
    pos = 0
    while pos < len(text):
        m = re.match(r"\\w+", text[pos:])
        acc = [*acc, pos]
        for x in a + b:
            _ = x
        pos += 1 if not m else len(m.group(0))
    for p in list(reload_dir.rglob("*.py")):
        _ = p.resolve()
    return acc
"""
        rules = {f.rule for f in analyze_source(bad, "bad_w46.py")}
        expected = {
            "py-eager-heavy-stdlib-import-cold-only",
            "py-star-unpack-concat-in-loop",
            "py-regex-match-slice-in-loop",
            "py-redundant-list-around-generator-in-for",
            "py-path-resolve-in-walk-loop",
            "py-list-concat-in-for-iter",
        }
        for rid in expected:
            self.assertIn(rid, rules, f"Missing Waves 4-6 rule: {rid}")

        good = """
from __future__ import annotations
import itertools
import re
from pathlib import Path

WORD_RE = re.compile(r"\\w+")
SAFE_PR_RE = re.compile(r" *\\(#[0-9]+\\) *$")

def rare_uuid_helper(s: str) -> str:
    import uuid
    return str(uuid.UUID(s))

def good_waves4_6(text: str, reload_dir: Path, a: list[int], b: list[int]):
    acc: list[int] = []
    pos = 0
    while pos < len(text):
        m = WORD_RE.match(text, pos)
        acc.append(pos)
        for x in itertools.chain(a, b):
            _ = x
        pos += 1 if not m else (m.end() - pos)
    root = reload_dir.resolve()
    for p in root.rglob("*.py"):
        _ = p
    return acc, SAFE_PR_RE
"""
        good_rules = {f.rule for f in analyze_source(good, "good_w46.py")}
        self.assertEqual(good_rules & (expected | {"py-re-catastrophic-backtracking"}), set())

    def test_waves7_9_rules_detect_and_clean(self) -> None:
        bad = """
import re

def bad_waves7_9(items: list[tuple[str, str]], patterns: list[str], target: str):
    has_key = target in [k for k, _ in items]
    cleaned = [re.sub(r"\\d+", "", k) for k, _ in items]
    visited: list[str] = []
    for k, v in items:
        def helper():
            return len(v)
        if k in visited:
            continue
        visited.append(k)
        if k == target.lower():
            _ = helper()
    for pat in patterns:
        _ = re.compile(pat)
    return has_key, cleaned
"""
        rules = {f.rule for f in analyze_source(bad, "bad_w79.py")}
        expected = {
            "py-membership-on-listcomp",
            "py-nested-def-in-loop",
            "py-re-call-in-comprehension",
            "py-bfs-visited-list-append",
            "py-loop-invariant-str-case-in-compare",
            "py-regex-compile-dynamic-in-loop",
        }
        for rid in expected:
            self.assertIn(rid, rules, f"Missing Waves 7-9 rule: {rid}")

        good = """
import re

DIGITS_RE = re.compile(r"\\d+")

def _helper(v: str) -> int:
    return len(v)

def good_waves7_9(items: list[tuple[str, str]], target: str):
    has_key = any(k == target for k, _ in items)
    cleaned = [DIGITS_RE.sub("", k) for k, _ in items]
    visited: set[str] = set()
    target_low = target.lower()
    for k, v in items:
        if k in visited:
            continue
        visited.add(k)
        if k == target_low:
            _ = _helper(v)
    return has_key, cleaned
"""
        good_rules = {f.rule for f in analyze_source(good, "good_w79.py")}
        self.assertEqual(good_rules & expected, set())

    def test_waves10_12_rules_detect_and_clean(self) -> None:
        bad = """
import numpy as np
import pandas as pd
import re

def bad_waves10_12(df: pd.DataFrame, headers: list[str], names: list[str], ind, hist, xp, expr: str):
    for i in range(len(df)):
        row = df.iloc[i]
        val = eval("i + 1")
        seen = np.isin(ind, hist)
        opts = {
            "bool": xp.bool,
            "float": xp.real(xp.asarray(1)),
            "complex": xp.result_type(xp.asarray(1)),
        }
        _ = (row, val, seen, opts)
    for name in names:
        if name in headers:
            idx = headers.index(name)
            _ = idx
        if re.search(rf"\\b{name}\\b", expr):
            pass
"""
        rules = {f.rule for f in analyze_source(bad, "bad_w1012.py")}
        expected = {
            "py-dict-dispatch-with-eager-calls-in-loop",
            "py-eval-in-loop",
            "py-pandas-iloc-loop-access",
            "py-list-in-then-index",
            "py-np-isin-in-loop",
            "py-re-fstring-in-loop",
        }
        for rid in expected:
            self.assertIn(rid, rules, f"Missing Waves 10-12 rule: {rid}")

        good = """
import numpy as np
import pandas as pd
import re

def good_waves10_12(df: pd.DataFrame, headers: list[str], names: list[str], expr: str):
    header_pos = {h: i for i, h in enumerate(headers)}
    arr = df.to_numpy()
    combined = re.compile("|".join(re.escape(n) for n in names))
    for name in names:
        idx = header_pos.get(name)
        _ = idx
    return arr, combined.search(expr)
"""
        good_rules = {f.rule for f in analyze_source(good, "good_w1012.py")}
        self.assertEqual(good_rules & expected, set())

    def test_waves13_15_rules_detect_and_clean(self) -> None:
        bad = """
import asyncio
import json
import subprocess

async def bad_waves13_15(d: dict[str, int], items: list[str], raw_json: str, lock, db_session):
    for k in list(d.keys()):
        _ = k
    async with lock:
        await asyncio.sleep(0.1)
    for x in items:
        await db_session.commit()
        joined = ",".join(c.upper() for c in x)
        parsed = json.loads(raw_json)
        subprocess.run(["echo", x])
        _ = (joined, parsed)
"""
        rules = {f.rule for f in analyze_source(bad, "bad_w1315.py")}
        expected = {
            "py-redundant-list-dict-view-in-for",
            "py-async-io-or-sleep-under-lock",
            "py-async-orm-commit-in-loop",
            "py-str-join-genexpr-in-loop",
            "py-loop-invariant-json-loads",
            "py-subprocess-spawn-in-loop",
        }
        for rid in expected:
            self.assertIn(rid, rules, f"Missing Waves 13-15 rule: {rid}")

        good = """
import asyncio
import json
import subprocess

async def good_waves13_15(d: dict[str, int], items: list[str], raw_json: str, lock, db_session):
    for k in list(d.keys()):
        del d[k]
    async with lock:
        val = 1
    await asyncio.sleep(0.1)
    parsed = json.loads(raw_json)
    for x in items:
        joined = ",".join([c.upper() for c in x])
        _ = (joined, parsed, val)
    await db_session.commit()
    subprocess.run(["echo", *items])
"""
        good_rules = {f.rule for f in analyze_source(good, "good_w1315.py")}
        self.assertEqual(good_rules & expected, set())

    def test_waves16_18_rules_detect_and_clean(self) -> None:
        bad = """
import copy
import re

def bad_waves16_18(lines: list[str], raw_items: list[dict], keys: list[str], nums: list[int]):
    first = lines[0].split(",")[0]
    buckets = dict.fromkeys(keys, [])
    cloned = [copy.deepcopy(x) for x in raw_items]
    for line in lines:
        parts = re.split(",", line)
        rt = line.encode().decode()
        ordered = sorted(nums)
        _ = (parts, rt, ordered)
    return first, buckets, cloned
"""
        rules = {f.rule for f in analyze_source(bad, "bad_w1618.py")}
        expected = {
            "py-str-split-without-maxsplit",
            "py-re-split-plain-literal-in-loop",
            "py-redundant-encode-decode-roundtrip",
            "py-dict-fromkeys-mutable-default",
            "py-deepcopy-in-comprehension",
            "py-loop-invariant-sorted",
        }
        for rid in expected:
            self.assertIn(rid, rules, f"Missing Waves 16-18 rule: {rid}")

        good = """
import functools

class Singleton:
    @functools.lru_cache  # noqa: B019
    def cached(self, x: int) -> int:
        return x

def good_waves16_18(lines: list[str], raw_items: list[dict], keys: list[str], nums: list[int]):
    first = lines[0].partition(",")[0]
    second = lines[0].split(",", 1)[1]
    buckets = {k: [] for k in keys}
    cloned = [dict(x) for x in raw_items]
    ordered = sorted(nums)
    for line in lines:
        parts = line.split(",")
        _ = (parts, ordered)
    return first, second, buckets, cloned
"""
        good_rules = {f.rule for f in analyze_source(good, "good_w1618.py")}
        self.assertEqual(good_rules & (expected | {"py-lru-cache-on-method"}), set())

    def test_067_false_positives_regression(self) -> None:
        # Verbatim cases 8, 9, 10 from the 0.67.0 false-positive report must produce 0 findings.
        safe_code = """
import re

NAME = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")

def is_slug(text):
    return NAME.fullmatch(text) is not None

def plan(settings=None):
    settings = settings or {}
    return sorted(settings)

def sizes(folders):
    out = {}
    for folder in folders:
        out[folder.name] = sum(p.stat().st_size for p in folder.rglob("*") if p.is_file())
    return out
"""
        safe_findings = analyze_source(safe_code, "safe_067.py")
        safe_rules = {f.rule for f in safe_findings}
        self.assertEqual(
            safe_rules & {
                "py-re-catastrophic-backtracking",
                "py-falsy-mutable-default-or",
                "py-filesystem-walk-in-loop",
            },
            set(),
            f"Unexpected false positives on 0.67.0 Python repros: {safe_findings}",
        )

        # True positives must still fire, with py-falsy-mutable-default-or at medium severity.
        bad_code = """
import re

EVIL = re.compile(r"(a+)+$")

def mutate_default(items, seen=None):
    seen = seen or set()
    for x in items:
        seen.add(x)
    return seen

def walk_same_root(names, root):
    out = {}
    for name in names:
        out[name] = sum(1 for p in root.rglob("*") if p.name == name)
    return out
"""
        bad_findings = analyze_source(bad_code, "bad_067.py")
        by_rule = {f.rule: f for f in bad_findings}
        self.assertIn("py-re-catastrophic-backtracking", by_rule)
        self.assertEqual(by_rule["py-re-catastrophic-backtracking"].severity, "critical")
        self.assertIn("py-falsy-mutable-default-or", by_rule)
        self.assertEqual(by_rule["py-falsy-mutable-default-or"].severity, "medium")
        self.assertIn("py-filesystem-walk-in-loop", by_rule)

    def test_numpy_loop_carried_vs_independent_slice_and_fixed_regex_loop(self) -> None:
        repro = """
import numpy as np
import re

def pairs(blocks):
    for block in blocks:
        block[:] = np.column_stack((block[:, 1], block[:, 0]))

def rebind_loop_var_and_local(blocks):
    for block in blocks:
        block = np.column_stack((block[:, 1], block[:, 0]))
        tmp = block[:, 0]
        tmp = np.column_stack((tmp, block[:, 1]))
    return blocks

def count_hits(text):
    count = 0
    for i in range(2):
        count += bool(re.compile(r"^a+$").search(text[i]))
    return count

def unbounded_and_nested_regex(items, text):
    c = 0
    for x in items:
        c += bool(re.compile(r"^a+$").search(x))
        for i in range(2):
            c += bool(re.compile(r"^b+$").search(text[i]))
    return c

def true_loop_carried(blocks):
    acc = np.zeros((0, 2))
    for block in blocks:
        acc = np.vstack((acc, block))
    for i, block in enumerate(blocks):
        if i == 0:
            cond_acc = block
        else:
            cond_acc = np.vstack((cond_acc, block))
    return acc, cond_acc

class Accumulator:
    def run(self, blocks):
        for block in blocks:
            self.acc = np.concatenate((self.acc, block))
"""
        findings = analyze_source(repro, "repro_075.py")

        # 1. Independent slice overwrite gets low temporary-allocation hint, not critical O(N^2)
        pairs_findings = [f for f in findings if f.fn == "pairs"]
        self.assertEqual(len(pairs_findings), 1)
        self.assertEqual(pairs_findings[0].rule, "py-numpy-append-or-concat-in-loop")
        self.assertEqual(pairs_findings[0].severity, "low")
        self.assertNotIn("reallocating and copying all accumulated elements", pairs_findings[0].message)

        # 2. Rebinding loop target variable or loop-local variable is not O(N^2)
        rebind_findings = [f for f in findings if f.fn == "rebind_loop_var_and_local"]
        self.assertEqual(rebind_findings, [])

        # 3. Fixed 2-iteration loop lowers regex severity to low while retaining hint
        hits_findings = [f for f in findings if f.fn == "count_hits"]
        self.assertEqual(len(hits_findings), 1)
        self.assertEqual(hits_findings[0].rule, "py-regex-compile-in-loop")
        self.assertEqual(hits_findings[0].severity, "low")

        # 4. Unbounded loop and fixed loop nested inside unbounded loop stay high
        unbounded_findings = [f for f in findings if f.fn == "unbounded_and_nested_regex"]
        self.assertEqual(len(unbounded_findings), 2)
        for f in unbounded_findings:
            self.assertEqual(f.rule, "py-regex-compile-in-loop")
            self.assertEqual(f.severity, "high")

        # 5. True loop-carried NumPy growth (outer var, conditional first-iter, self.attr) stays critical O(N^2)
        carried_findings = [f for f in findings if f.fn == "true_loop_carried"]
        self.assertEqual(len(carried_findings), 2)
        for f in carried_findings:
            self.assertEqual(f.rule, "py-numpy-append-or-concat-in-loop")
            self.assertEqual(f.severity, "critical")
            self.assertIn("O(N^2)", f.message)

        attr_findings = [f for f in findings if f.fn == "Accumulator.run"]
        self.assertEqual(len(attr_findings), 1)
        self.assertEqual(attr_findings[0].rule, "py-numpy-append-or-concat-in-loop")
        self.assertEqual(attr_findings[0].severity, "critical")


if __name__ == "__main__":
    unittest.main()
