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


if __name__ == "__main__":
    unittest.main()
