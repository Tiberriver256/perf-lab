"""Unit tests (positive + zero-FP) for 5-round escalation Python AST & bytecode rules."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

SIDECAR_ROOT = Path(__file__).resolve().parents[1]
if str(SIDECAR_ROOT) not in sys.path:
    sys.path.insert(0, str(SIDECAR_ROOT))

from perf_lab_python.analyzers.ast_analyzer import analyze_source
from perf_lab_python.bytecode_analyzer import analyze_source_bytecode


class TestEscalationRules(unittest.TestCase):
    def test_round1_ast_rules_positive(self) -> None:
        code = """
import hashlib

def bad_r1(data, blocks, removed_blknos, rows, hidden, seq, vars_a, vars_b, single_procs, name, deps, done, blob_a, blob_b, seqs, used, items):
    # 1. py-any-all-nested-listcomp-bug (Pandas json_normalize)
    has_dict = any([isinstance(x, dict) for x in y.values()] for y in data)

    # 2a. py-set-construct-in-loop-membership (Pandas BlockManager.iset)
    kept = tuple(b for i, b in enumerate(blocks) if i not in set(removed_blknos))

    # 2b. py-set-construct-in-loop-membership (.difference/.intersection in loop, SQLAlchemy)
    for c in items:
        rem = set(vars_a).difference(done)

    # 3. py-eager-listcomp-for-with-break (Pandas StylerRenderer)
    for r, row in [z for z in enumerate(rows) if z[0] not in hidden]:
        if r > 50:
            break

    # 4. py-attr-in-dir-check (Django Variable._resolve_lookup)
    if name in dir(data):
        pass

    # 5. py-while-tail-reslice-chunking (SQLAlchemy _SelectInLoader)
    while seq:
        chunk = seq[:500]
        seq = seq[500:]

    # 6. py-in-list-concat-in-loop (Mypy solve_constraints)
    for c in items:
        if c in vars_a + vars_b:
            pass

    # 7. py-loop-invariant-filter-in-comp (SQLAlchemy SQLCompiler)
    out = [(k, single_procs[name]) for k, _ in items if name in single_procs]

    # 8. py-set-diff-bool-in-loop (Django Collector.sort)
    for m in items:
        if not (deps and deps.difference(done)):
            pass

    # 9. py-hashlib-concat-bytes (Mypy write_cache)
    digest = hashlib.sha1(blob_a + blob_b).digest()

    # 10. py-truthy-listcomp-in-cond (Mypy C3 MRO merge)
    for s in seqs:
        if not [x for x in seqs if s in x]:
            break

    # 11. py-name-dedup-restart-counter (Mypy generate_names_for_ir)
    for base in items:
        if base in used:
            n = 2
            while True:
                cand = "%s_%d" % (base, n)
                if cand not in used:
                    break
                n += 1

    return has_dict, kept, out, digest
"""
        findings = analyze_source(code, "r1_bad.py")
        rules = {f.rule for f in findings}
        expected = {
            "py-any-all-nested-listcomp-bug",
            "py-set-construct-in-loop-membership",
            "py-eager-listcomp-for-with-break",
            "py-attr-in-dir-check",
            "py-while-tail-reslice-chunking",
            "py-in-list-concat-in-loop",
            "py-loop-invariant-filter-in-comp",
            "py-set-diff-bool-in-loop",
            "py-hashlib-concat-bytes",
            "py-truthy-listcomp-in-cond",
            "py-name-dedup-restart-counter",
        }
        for rule in expected:
            self.assertIn(rule, rules, f"Expected Round 1 AST rule {rule} to fire; got {sorted(rules)}")

    def test_round1_ast_rules_zero_fp(self) -> None:
        code = """
import hashlib

def clean_r1(data, blocks, removed_blknos, rows, hidden, seq, vars_a, vars_b, single_procs, name, deps, done, blob_a, blob_b, seqs, used, items):
    # 1. Clean flattened generator
    has_dict = any(isinstance(x, dict) for y in data for x in y.values())

    # 2. Hoisted set outside comprehension & loop
    removed_set = set(removed_blknos)
    kept = tuple(b for i, b in enumerate(blocks) if i not in removed_set)
    # Variant set per item (uses loop var) should NOT fire
    for row in data:
        if name in set(row):
            pass

    # 3. Lazy generator or direct loop with break
    for r, row in enumerate(rows):
        if r in hidden:
            continue
        if r > 50:
            break

    # 4. Static hasattr / MRO check instead of dir()
    if hasattr(data, name):
        pass

    # 5. Range-offset chunking instead of tail re-slice
    for i in range(0, len(seq), 500):
        chunk = seq[i : i + 500]

    # 6. Precomputed combined set
    combined = set(vars_a) | set(vars_b)
    for c in items:
        if c in combined:
            pass

    # 7. Hoisted invariant guard + loop-variant filter
    out = [(k, v) for k, v in items if k in single_procs] if name in single_procs else []

    # 8. Zero-allocation issubset
    for m in items:
        if deps.issubset(done):
            pass

    # 9. Incremental hashlib.update
    h = hashlib.sha1(blob_a)
    h.update(blob_b)
    digest = h.digest()

    # 10. Short-circuiting any()
    for s in seqs:
        if not any(s in x for x in seqs):
            break

    # 11. Cached per-base counter
    next_suffix = {}
    for base in items:
        if base in used:
            n = next_suffix.get(base, 2)
            while True:
                cand = f"{base}_{n}"
                if cand not in used:
                    next_suffix[base] = n + 1
                    break
                n += 1

    return has_dict, kept, out, digest
"""
        findings = analyze_source(code, "r1_clean.py")
        r1_rules = {
            "py-any-all-nested-listcomp-bug",
            "py-set-construct-in-loop-membership",
            "py-eager-listcomp-for-with-break",
            "py-attr-in-dir-check",
            "py-while-tail-reslice-chunking",
            "py-in-list-concat-in-loop",
            "py-loop-invariant-filter-in-comp",
            "py-set-diff-bool-in-loop",
            "py-hashlib-concat-bytes",
            "py-truthy-listcomp-in-cond",
            "py-name-dedup-restart-counter",
        }
        triggered = {f.rule for f in findings} & r1_rules
        self.assertEqual(triggered, set(), f"False positives on clean code: {triggered}")

    def test_round1_bytecode_rules(self) -> None:
        bad = """
def bad_bc(items, obj, allowed):
    found = 0
    for x in items:
        if x in dir(obj):
            found += 1
        if x in set(allowed):
            found += 1
    return found
"""
        good = """
def good_bc(items, obj, allowed):
    allowed_set = set(allowed)
    found = 0
    for x in items:
        if hasattr(obj, x):
            found += 1
        if x in allowed_set:
            found += 1
    return found
"""
        bad_rules = {f.rule for f in analyze_source_bytecode(bad, "bc_r1_bad.py")}
        good_rules = {f.rule for f in analyze_source_bytecode(good, "bc_r1_good.py")}
        self.assertIn("pybc-dir-membership-in-loop", bad_rules)
        self.assertIn("pybc-set-construct-in-loop-membership", bad_rules)
        self.assertNotIn("pybc-dir-membership-in-loop", good_rules)
        self.assertNotIn("pybc-set-construct-in-loop-membership", good_rules)

    def test_round2_ast_rules_positive(self) -> None:
        code = """
import functools
import re

def bad_r2(items, mapping, text, batches, adj, pattern, keys, source_items):
    # 1. py-reduce-logical-and-or (Pandas ExcelFormatter)
    ok = functools.reduce(lambda x, y: x and y, items)

    # 2. py-list-count-in-loop (Pandas melt / StataWriter)
    dupes = [x for x in items if items.count(x) > 1]

    # 3. py-list-materialize-before-slice (Pandas _pprint_dict)
    first_10 = list(mapping.items())[:10]

    # 4. py-str-split-slice-without-maxsplit (Django Truncator._text_words)
    words = text.split()[:20]

    # 5. py-dict-get-eager-call-default (Django Serializer.handle_m2m_field)
    for k in keys:
        val = mapping.get(k, expensive_fetch(k))

    # 6. py-write-only-visited-set (Mypy is_transitive_scc_dep)
    seen = set()
    for node in items:
        seen.add(node)

    # 7a & 7b. py-front-slice-delete-in-loop (SQLAlchemy _deliver_insertmanyvalues_batches & Mypy mro)
    while batches:
        chunk = batches[:50]
        batches[0:50] = []

    # 8. py-nested-loop-del-by-index (Mypy sametype.py)
    other = list(items)
    for a in items:
        for j, b in enumerate(other):
            if a == b:
                del other[j]
                break

    # 9. py-noop-regex-sub-identity (SQLAlchemy TextClause.__init__)
    pattern.sub(lambda m: m.group(0), text)

    # 10. py-loop-invariant-collection-clear-rebuild (SQLAlchemy DedupeColumnCollection)
    index = {}
    for k in keys:
        index.clear()
        for item in source_items:
            index[item] = k

    return ok, dupes, first_10, words
"""
        findings = analyze_source(code, "r2_bad.py")
        rules = {f.rule for f in findings}
        expected = {
            "py-reduce-logical-and-or",
            "py-list-count-in-loop",
            "py-list-materialize-before-slice",
            "py-str-split-slice-without-maxsplit",
            "py-dict-get-eager-call-default",
            "py-write-only-visited-set",
            "py-front-slice-delete-in-loop",
            "py-nested-loop-del-by-index",
            "py-noop-regex-sub-identity",
            "py-loop-invariant-collection-clear-rebuild",
        }
        for rule in expected:
            self.assertIn(rule, rules, f"Expected Round 2 AST rule {rule} to fire; got {sorted(rules)}")

    def test_round2_ast_rules_zero_fp(self) -> None:
        code = """
import collections
import itertools
import re

def clean_r2(items, mapping, text, batches, pattern, keys):
    ok = all(items)
    counts = collections.Counter(items)
    dupes = [x for x in items if counts[x] > 1]
    first_10 = list(itertools.islice(mapping.items(), 10))
    words = text.split(None, 20)[:20]

    for k in keys:
        val = mapping[k] if k in mapping else expensive_fetch(k)
        # Cheap zero-arg default ctor should NOT fire
        bucket = mapping.get(k, list())

    seen = set()
    for node in items:
        if node in seen:
            continue
        seen.add(node)

    for offset in range(0, len(batches), 50):
        chunk = batches[offset : offset + 50]

    cleaned = pattern.sub("", text)
    return ok, dupes, first_10, words, cleaned
"""
        findings = analyze_source(code, "r2_clean.py")
        r2_rules = {
            "py-reduce-logical-and-or",
            "py-list-count-in-loop",
            "py-list-materialize-before-slice",
            "py-str-split-slice-without-maxsplit",
            "py-dict-get-eager-call-default",
            "py-write-only-visited-set",
            "py-front-slice-delete-in-loop",
            "py-nested-loop-del-by-index",
            "py-noop-regex-sub-identity",
            "py-loop-invariant-collection-clear-rebuild",
        }
        triggered = {f.rule for f in findings} & r2_rules
        self.assertEqual(triggered, set(), f"False positives on clean R2 code: {triggered}")

    def test_round2_bytecode_rules(self) -> None:
        bad = """
def bad_bc_r2(items, queue):
    out = 0
    for x in items:
        if items.count(x) > 1:
            out += 1
    while queue:
        del queue[0]
    return out
"""
        good = """
from collections import Counter, deque

def good_bc_r2(items, queue):
    counts = Counter(items)
    out = 0
    for x in items:
        if counts[x] > 1:
            out += 1
    dq = deque(queue)
    while dq:
        dq.popleft()
    return out
"""
        bad_rules = {f.rule for f in analyze_source_bytecode(bad, "bc_r2_bad.py")}
        good_rules = {f.rule for f in analyze_source_bytecode(good, "bc_r2_good.py")}
        self.assertIn("pybc-list-count-in-loop", bad_rules)
        self.assertIn("pybc-front-slice-delete-in-loop", bad_rules)
        self.assertNotIn("pybc-list-count-in-loop", good_rules)
        self.assertNotIn("pybc-front-slice-delete-in-loop", good_rules)

    def test_round3_ast_rules_positive(self) -> None:
        code = """
import re
from collections import deque

class State:
    def __del__(self):
        self.fields_cache.clear()

def walk_dag(root):
    stack = [root]
    out = []
    while stack:
        node = stack.pop()
        out.append(node)
        stack.extend(node.children)
    return out

def bad_r3(items, arr, df, idx, queryset, seen_aliases=None):
    # 1. py-falsy-mutable-default-or (Mypy deps.py)
    seen = seen_aliases or set()

    # 2. py-tuple-concat-in-loop (SQLAlchemy Select.where)
    criteria = ()
    for x in items:
        seen.add(x)
        criteria += (x,)

    # 3. py-argsort-index-extremum (Pandas IntervalArray.min/max)
    first = arr.argsort()[0]

    # 5. py-membership-on-deque-in-loop (SQLAlchemy _ClsLevelDispatch)
    dq = deque()
    for x in items:
        if x not in dq:
            dq.append(x)

    # 6. py-immutable-union-rebind-in-loop (Pandas union_indexes / SQLAlchemy immutabledict)
    merged = idx
    for other in items:
        merged = merged.union(other)

    # 7. py-repeated-property-in-comp (Pandas combine_first & groupby plotting)
    col_types = {c: df.dtypes[c] for c in items}
    for g in items:
        vals = idx.get_level_values(0)

    # 8. py-re-split-uncompiled-in-loop (Django dateformat)
    for text in items:
        parts = re.split(r"(?<!\\\\)([a-zA-Z])", text)

    # 10. py-queryset-filter-in-loop (Django ModelMultipleChoiceField)
    for pk in items:
        sub = queryset.filter(pk=pk)

    return seen, criteria, first, merged, col_types
"""
        findings = analyze_source(code, "r3_bad.py")
        rules = {f.rule for f in findings}
        expected = {
            "py-falsy-mutable-default-or",
            "py-tuple-concat-in-loop",
            "py-argsort-index-extremum",
            "py-del-method-lazy-attr-clear",
            "py-membership-on-deque-in-loop",
            "py-immutable-union-rebind-in-loop",
            "py-repeated-property-in-comp",
            "py-re-split-uncompiled-in-loop",
            "py-bfs-while-without-visited",
            "py-queryset-filter-in-loop",
        }
        for rule in expected:
            self.assertIn(rule, rules, f"Expected Round 3 AST rule {rule} to fire; got {sorted(rules)}")

    def test_round3_ast_rules_zero_fp(self) -> None:
        code = """
import re
from collections import deque

PATTERN = re.compile(r"(?<!\\\\)([a-zA-Z])")

class CleanState:
    def __del__(self):
        if "fields_cache" in self.__dict__:
            self.__dict__["fields_cache"].clear()

def clean_walk_dag(root):
    stack = [root]
    seen = set()
    out = []
    while stack:
        node = stack.pop()
        if id(node) in seen:
            continue
        seen.add(id(node))
        out.append(node)
        stack.extend(node.children)
    return out

def clean_r3(items, arr, df, idx, queryset, seen_aliases=None):
    seen = set() if seen_aliases is None else seen_aliases
    buf = []
    for x in items:
        buf.append(x)
    criteria = tuple(buf)
    first = arr.argmin()
    dq = deque()
    dq_set = set()
    for x in items:
        if x not in dq_set:
            dq_set.add(x)
            dq.append(x)
    dtypes = df.dtypes
    col_types = {c: dtypes[c] for c in items}
    level_vals = idx.get_level_values(0)
    for text in items:
        parts = PATTERN.split(text)
    sub = queryset.filter(pk__in=items)
    return seen, criteria, first, col_types, level_vals, sub
"""
        findings = analyze_source(code, "r3_clean.py")
        r3_rules = {
            "py-falsy-mutable-default-or",
            "py-tuple-concat-in-loop",
            "py-argsort-index-extremum",
            "py-del-method-lazy-attr-clear",
            "py-membership-on-deque-in-loop",
            "py-immutable-union-rebind-in-loop",
            "py-repeated-property-in-comp",
            "py-re-split-uncompiled-in-loop",
            "py-bfs-while-without-visited",
            "py-queryset-filter-in-loop",
        }
        triggered = {f.rule for f in findings} & r3_rules
        self.assertEqual(triggered, set(), f"False positives on clean R3 code: {triggered}")

    def test_round3_bytecode_rules(self) -> None:
        bad = """
def bad_bc_r3(items, arr):
    acc = ()
    for x in items:
        acc += (x,)
        best = arr.argsort()[0]
    return acc, best
"""
        good = """
def good_bc_r3(items, arr):
    buf = []
    for x in items:
        buf.append(x)
    best = arr.argmin()
    return tuple(buf), best
"""
        bad_rules = {f.rule for f in analyze_source_bytecode(bad, "bc_r3_bad.py")}
        good_rules = {f.rule for f in analyze_source_bytecode(good, "bc_r3_good.py")}
        self.assertIn("pybc-tuple-concat-in-loop", bad_rules)
        self.assertIn("pybc-argsort-index-extremum", bad_rules)
        self.assertNotIn("pybc-tuple-concat-in-loop", good_rules)
        self.assertNotIn("pybc-argsort-index-extremum", good_rules)

    def test_round4_ast_rules_positive(self) -> None:
        code = """
import re
import numpy as np
import pandas as pd
from collections.abc import Sequence

class UnionT:
    def __hash__(self):
        return hash(frozenset(self.items))

class Comparator:
    def compare(self, a, b):
        if (a, b) in self.cache:
            return self.cache[(a, b)]
        return self.__class__().compare(a.left, b.left)

def bad_r4(chunks, mask_a, mask_b, elem, cols, text, sorter, seq):
    # 1. py-len-of-join (Django HttpResponse.tell)
    n = len(b"".join(chunks))

    # 2. py-builtin-any-all-on-array-expr (Pandas DataFrame.update / read_json)
    overlap = any(mask_a & mask_b)

    # 3. py-sequence-isinstance-missing-bytes (SQLAlchemy _deep_is_literal)
    is_seq = isinstance(elem, Sequence) and not isinstance(elem, str)

    # 4. py-loop-del-subscript-rebuild (Pandas DataFrame.set_index)
    df = pd.DataFrame()
    for c in cols:
        del df[c]

    # 5. py-list-pop-mid-in-loop (Pandas StringFormatter)
    widths = list(cols)
    while len(widths) > 4:
        widths.pop(len(widths) // 2)

    # 7. py-re-split-slice-without-maxsplit (Django TruncateWordsHTMLParser)
    words = re.split(r"\\s+", text)[:20]

    # 8. py-np-argsort-permutation-invert (Pandas GroupBy)
    inv = np.argsort(sorter)

    # 9. py-double-list-copy-in-return (SQLAlchemy PG ARRAY)
    copied = list(list(seq))

    return n, overlap, is_seq, words, inv, copied
"""
        findings = analyze_source(code, "r4_bad.py")
        rules = {f.rule for f in findings}
        expected = {
            "py-len-of-join",
            "py-builtin-any-all-on-array-expr",
            "py-sequence-isinstance-missing-bytes",
            "py-loop-del-subscript-rebuild",
            "py-list-pop-mid-in-loop",
            "py-hash-method-alloc-frozenset",
            "py-re-split-slice-without-maxsplit",
            "py-np-argsort-permutation-invert",
            "py-double-list-copy-in-return",
            "py-self-class-drops-cache-in-recursion",
        }
        for rule in expected:
            self.assertIn(rule, rules, f"Expected Round 4 AST rule {rule} to fire; got {sorted(rules)}")

    def test_round4_ast_rules_zero_fp(self) -> None:
        code = """
import re
import numpy as np
import pandas as pd
from collections.abc import Sequence

class CleanUnionT:
    def __hash__(self):
        if self._hash is None:
            self._hash = hash(frozenset(self.items))
        return self._hash

class CleanComparator:
    def compare(self, a, b):
        if (a, b) in self.cache:
            return self.cache[(a, b)]
        return self.__class__(cache=self.cache).compare(a.left, b.left)

def clean_r4(chunks, mask_a, mask_b, elem, cols, text, values, seq):
    n = sum(map(len, chunks))
    overlap = (mask_a & mask_b).any()
    is_seq = isinstance(elem, Sequence) and not isinstance(elem, (str, bytes, bytearray))
    df = pd.DataFrame().drop(columns=cols)
    widths = list(cols)
    while len(widths) > 4:
        widths.pop()
    words = re.split(r"\\s+", text, maxsplit=20)[:20]
    order = np.argsort(values)
    copied = list(seq)
    return n, overlap, is_seq, df, words, order, copied
"""
        findings = analyze_source(code, "r4_clean.py")
        r4_rules = {
            "py-len-of-join",
            "py-builtin-any-all-on-array-expr",
            "py-sequence-isinstance-missing-bytes",
            "py-loop-del-subscript-rebuild",
            "py-list-pop-mid-in-loop",
            "py-hash-method-alloc-frozenset",
            "py-re-split-slice-without-maxsplit",
            "py-np-argsort-permutation-invert",
            "py-double-list-copy-in-return",
            "py-self-class-drops-cache-in-recursion",
        }
        triggered = {f.rule for f in findings} & r4_rules
        self.assertEqual(triggered, set(), f"False positives on clean R4 code: {triggered}")

    def test_round4_bytecode_rules(self) -> None:
        bad = """
class BadHash:
    def __hash__(self):
        return hash(frozenset(self.items))

def bad_bc_r4(chunks):
    return len(b"".join(chunks))
"""
        good = """
class GoodHash:
    def __hash__(self):
        if self._hash is None:
            self._hash = hash(frozenset(self.items))
        return self._hash

def good_bc_r4(chunks):
    return sum(map(len, chunks))
"""
        bad_rules = {f.rule for f in analyze_source_bytecode(bad, "bc_r4_bad.py")}
        good_rules = {f.rule for f in analyze_source_bytecode(good, "bc_r4_good.py")}
        self.assertIn("pybc-len-of-join", bad_rules)
        self.assertIn("pybc-hash-method-alloc-frozenset", bad_rules)
        self.assertNotIn("pybc-len-of-join", good_rules)
        self.assertNotIn("pybc-hash-method-alloc-frozenset", good_rules)

    def test_round5_ast_rules_positive(self) -> None:
        code = """
import email.message
import numpy as np
import pickle
import unicodedata
import zlib

CSRF_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"

def dfs_factorial(node, _seen=frozenset()):
    for nxt in node.neighbors:
        if nxt not in _seen:
            dfs_factorial(nxt, _seen.union([nxt]))

def eval_twice(obj, eval_left, eval_right):
    left_val = eval_left(obj)
    right_val = eval_right(obj)
    if left_val is None or right_val is None:
        return None
    return (eval_left(obj), right_val)

class Cache:
    def _manage_size(self):
        for k, _ in sorted(self.items()):
            del self[k]

def bad_r5(items, idx, gb, df, blobs, headers, token):
    # 2. py-len-of-take-or-copy (Pandas _reindex_non_unique)
    n = len(idx.take(items))

    # 3. py-groupby-apply-constant-attr (Pandas SeriesGroupBy.dtype)
    dts = gb.apply(lambda ser: ser.dtype)

    # 4. py-df-insert-zero-in-loop (Pandas DataFrame.shift)
    for col in items:
        df.insert(0, col, 0)

    # 5. py-np-arange-slice-or-setdiff (Pandas SparseArray / symmetric_difference)
    rev = np.arange(len(items))[::-1]
    diff = np.setdiff1d(np.arange(len(items)), items)

    # 6. py-unicodedata-normalize-unguarded-ascii (Django Truncator.chars)
    for s in headers:
        norm = unicodedata.normalize("NFC", s)

    # 7. py-pickle-zlib-roundtrip-in-loop (Django FileBasedCache.touch)
    for raw in blobs:
        obj = pickle.loads(zlib.decompress(raw))

    # 8. py-email-message-in-loop (Django parse_header_parameters)
    for h in headers:
        m = email.message.Message()

    # 11. py-str-index-in-loop-charset (Django CSRF)
    pos = [CSRF_CHARS.index(c) for c in token]
    for c in token:
        i = CSRF_CHARS.index(c)

    # 12. py-pandas-iloc-col-slice-in-loop (Pandas DataFrame.isin(dict))
    for i in range(len(items)):
        part = df.iloc[:, [i]]

    return n, dts, rev, diff, pos
"""
        findings = analyze_source(code, "r5_bad.py")
        rules = {f.rule for f in findings}
        expected = {
            "py-branch-local-visited-union-recursion",
            "py-len-of-take-or-copy",
            "py-groupby-apply-constant-attr",
            "py-df-insert-zero-in-loop",
            "py-np-arange-slice-or-setdiff",
            "py-unicodedata-normalize-unguarded-ascii",
            "py-pickle-zlib-roundtrip-in-loop",
            "py-email-message-in-loop",
            "py-duplicate-evaluated-call-in-return",
            "py-lru-evict-via-sorted",
            "py-str-index-in-loop-charset",
            "py-pandas-iloc-col-slice-in-loop",
        }
        for rule in expected:
            self.assertIn(rule, rules, f"Expected Round 5 AST rule {rule} to fire; got {sorted(rules)}")

    def test_round5_ast_rules_zero_fp(self) -> None:
        code = """
import numpy as np
import unicodedata

CSRF_MAP = {c: i for i, c in enumerate("abcdef")}

def dfs_linear(node, seen=None):
    if seen is None:
        seen = set()
    for nxt in node.neighbors:
        if nxt not in seen:
            seen.add(nxt)
            dfs_linear(nxt, seen)

def eval_once(obj, eval_left, eval_right):
    left_val = eval_left(obj)
    right_val = eval_right(obj)
    if left_val is None or right_val is None:
        return None
    return (left_val, right_val)

class FastCache:
    def _manage_size(self):
        oldest = next(iter(self))
        del self[oldest]

def clean_r5(items, headers, token):
    n = len(items)
    rev = np.arange(len(items) - 1, -1, -1)
    for s in headers:
        norm = s if s.isascii() else unicodedata.normalize("NFC", s)
    for c in token:
        i = CSRF_MAP[c]
    return n, rev
"""
        findings = analyze_source(code, "r5_clean.py")
        r5_rules = {
            "py-branch-local-visited-union-recursion",
            "py-len-of-take-or-copy",
            "py-groupby-apply-constant-attr",
            "py-df-insert-zero-in-loop",
            "py-np-arange-slice-or-setdiff",
            "py-unicodedata-normalize-unguarded-ascii",
            "py-pickle-zlib-roundtrip-in-loop",
            "py-email-message-in-loop",
            "py-duplicate-evaluated-call-in-return",
            "py-lru-evict-via-sorted",
            "py-str-index-in-loop-charset",
            "py-pandas-iloc-col-slice-in-loop",
        }
        triggered = {f.rule for f in findings} & r5_rules
        self.assertEqual(triggered, set(), f"False positives on clean R5 code: {triggered}")

    def test_round5_bytecode_rules(self) -> None:
        bad = """
import numpy as np

def bad_bc_r5(xs):
    n = len(sorted(xs))
    s = np.arange(len(xs))[::-1]
    return n, s
"""
        good = """
import numpy as np

def good_bc_r5(xs):
    n = len(xs)
    s = np.arange(len(xs) - 1, -1, -1)
    return n, s
"""
        bad_rules = {f.rule for f in analyze_source_bytecode(bad, "bc_r5_bad.py")}
        good_rules = {f.rule for f in analyze_source_bytecode(good, "bc_r5_good.py")}
        self.assertIn("pybc-len-of-sorted-or-copy", bad_rules)
        self.assertIn("pybc-np-arange-subscript", bad_rules)
        self.assertNotIn("pybc-len-of-sorted-or-copy", good_rules)
        self.assertNotIn("pybc-np-arange-subscript", good_rules)


if __name__ == "__main__":
    unittest.main()
