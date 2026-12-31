# Python Performance Analysis Guide

`perf-lab` brings zero-bloat, empirically verified static, bytecode, and memory-scaling performance analysis to **Python** repositories — with **zero third-party `pip` dependencies** (pure Python 3.10+ stdlib) and **0 bytes added** to the `@tiberriver256/perf-lab` npm tarball.

---

## Architecture

The Python engine lives under [`sidecars/python/`](../sidecars/python) (`perf_lab_python`) and is invoked automatically by [`packages/cli/src/python-bridge.mjs`](../packages/cli/src/python-bridge.mjs) whenever Python project markers (`pyproject.toml`, `setup.py`, `setup.cfg`, `requirements.txt`, `Pipfile`, `poetry.lock`, `uv.lock`, or `*.py`) are detected. Findings stream directly into the unified `perf-lab` text, Markdown, JSON, and SARIF 2.1.0 reports.

```mermaid
flowchart LR
    CLI["perf-lab CLI<br/>(python-bridge.mjs)"] -->|auto-detects pyproject.toml / *.py| SIDECAR["perf_lab_python Sidecar<br/>(Pure Python 3.10+ stdlib)"]
    SIDECAR --> AST["python-ast<br/>165 parallel AST rules<br/>(scope/type/loop/async tracking)"]
    SIDECAR --> BC["python-bytecode<br/>30 zero-exec CFG dominator rules<br/>(compile + dis natural loops)"]
    SIDECAR --> SYM["python-symbolic<br/>2 isolated-subprocess rules<br/>(CPU α & tracemalloc α_alloc)"]
```

### Why CPython 3.11+/3.12+ CFG Dominators Matter

In CPython 3.11+ zero-cost exception handling, `except` handler blocks are laid out out-of-line at the bottom of the compiled code object and jump back to the post-`try` instruction with `JUMP_BACKWARD`. Naive back-edge offset scans falsely treat entire modules as inside a loop. `python-bytecode` builds a true basic-block Control-Flow Graph (CFG), computes entry reachability and iterative dominators, and extracts exact natural loop bodies via backward DFS — achieving **0 false loop triggers** on CPython 3.11+/3.12+ `try`/`except` blocks.

### Empirical CPython 3.12 Verification

Every transformation recommended by `perf-lab-python` was empirically benchmarked on CPython 3.12 (including PEP 709 inlined comprehensions). Folklore rules that actually **regress** performance on CPython 3.12 (such as rewriting `"".join([...])`, `list.extend([...])`, `tuple([...])`, `sum([...])`, or `min([...])` to generator expressions) are intentionally **excluded** — and `str.join(genexpr)` inside loops recommends the faster `[listcomp]`.

| Anti-Pattern                              | Recommended Fix                              | Measured CPython 3.12 Speedup |
| ----------------------------------------- | -------------------------------------------- | ----------------------------- |
| `any([x == 5 for x in r])`                | `any(x == 5 for x in r)`                     | **502.7x** (short-circuit)    |
| `[x for x in r if x == 5][0]`             | `next(x for x in r if x == 5)`               | **370.8x** (short-circuit)    |
| `all([x < 5 for x in r])`                 | `all(x < 5 for x in r)`                      | **365.1x** (short-circuit)    |
| `s.split(",")[0]` (200 fields)            | `s.partition(",")[0]` / `s.split(",", 1)[0]` | **39.2x** / **33.2x**         |
| `datetime.strptime(s, "%Y-%m-%d")`        | `datetime.fromisoformat(s)`                  | **33.5x**                     |
| `s = s \| chunk` in loop                  | `s \|= chunk`                                | **20.0x** ($O(N^2) \to O(N)$) |
| `sum(lists, [])`                          | `[x for sub in lists for x in sub]`          | **19.8x** ($O(N^2) \to O(N)$) |
| `re.sub(r'(?:[^.[\]]+\.)+...', r'\1', x)` | `x.rsplit(".", 1)[-1]`                       | **6.6x**                      |
| `re.sub("foo", "bar", s)`                 | `s.replace("foo", "bar")`                    | **5.3x**                      |
| 3x chained `s.startswith(...)`            | `s.startswith(("a", "b", "c"))`              | **3.0x**                      |
| `max(xs, key=lambda kv: kv[1])`           | `max(xs, key=operator.itemgetter(1))`        | **2.5x**                      |
| `list(map(lambda x: ..., xs))`            | `[... for x in xs]`                          | **2.1x**                      |
| `dict([(k, v) for ...])`                  | `{k: v for ...}`                             | **2.0x**                      |
| `d.setdefault(k, []).append(v)`           | `collections.defaultdict(list)`              | **2.0x**                      |
| `",".join(x.upper() for x in xs)`         | `",".join([x.upper() for x in xs])`          | **1.4x** (PEP 709)            |

---

## Running Locally

### Prerequisites

- Python **3.10+** (`python3` on `PATH`) — zero `pip install` required.

### Invoking via `perf-lab`

```bash
# Auto-detect polyglot or Python repository
perf-lab /path/to/repo

# Scan only Python analyzers (AST + CPython Bytecode CFG)
perf-lab /path/to/python-repo --only python

# Run the Python sidecar directly
PYTHONPATH=sidecars/python python3 -m perf_lab_python scan --root /path/to/python-repo

# Include isolated-subprocess CPU & tracemalloc scaling profiler
PYTHONPATH=sidecars/python python3 -m perf_lab_python scan --root /path/to/python-repo --symbolic

# List all 197 registered Python rules as JSON
PYTHONPATH=sidecars/python python3 -m perf_lab_python --list-rules

# Run all Python sidecar unit tests
python3 -m unittest discover -s sidecars/python/tests -v
```

### Inline Suppressions

```python
# Ignore a specific rule on the current line
result = re.compile(r"\d+")  # perf-lab-ignore py-regex-compile-in-loop

# Ignore the next line (also honors Ruff/Flake8 noqa aliases: B019, RUF006, S307, S608)
# perf-lab-disable-next-line py-string-concat-in-loop
text += chunk

# Block suppression
# perf-lab-disable py-list-insert-zero-in-loop
items.insert(0, header)
# perf-lab-enable py-list-insert-zero-in-loop
```

---

## Real-World Flywheel & 5-Round Escalation Validation

All **197 rules** were mined, audited, and precision-hardened across **18 flywheel waves (40 flagship Python repositories)** plus a **5-round stacking escalation campaign** that uncovered **200/200 zero-duplicate, empirically measured hot-path findings** (50 per repo) across `django/django`, `sqlalchemy/sqlalchemy`, `python/mypy`, and `pandas-dev/pandas`:

- **Waves 1–3 (Broad Ecosystem — 40 repos):** Web/ORM (`django`, `fastapi`, `pydantic`, `sqlalchemy`, `httpx`, `starlette`, `uvicorn`, `requests`, `flask`, `aiohttp`, `celery`, `pytest`), Data Science/ML (`pandas`, `numpy`, `scikit-learn`, `polars`, `dask`, `xarray`, `scipy`, `matplotlib`, `pytorch/vision`, `huggingface/datasets`, `langchain`, `prefect`), Systems/Tooling (`home-assistant/core` — 11,686 files scanned in 27.4s, `mypy`, `black`, `scrapy`, `tornado`, `litestar`, `rich`, `urllib3`, `werkzeug`, `django-rest-framework`, `sqlmodel`, `streamlit`, `gradio`, `jinja`, `click`, `pyyaml`)
- **Waves 4–18 (15 Deep 2-Repo Domain Waves):** CLI Startup (`click`, `black`), Compilers & Test Runners (`mypy`, `pytest`), ASGI (`uvicorn`, `starlette`), Async HTTP (`aiohttp`, `httpx`), Web & Schema (`fastapi`, `pydantic`), ORM Core (`sqlalchemy`, `django`), DataFrames (`pandas`, `polars`), Scientific Kernels (`numpy`, `scipy`), Distributed Scheduling (`dask`, `celery`), ML Data Pipelines (`datasets`, `vision`), LLM & Retrieval (`langchain`, `gradio`), Reactive Apps & Orchestration (`streamlit`, `prefect`), Event Loops & IoT (`home-assistant`, `tornado`), Crawlers & HTTP Core (`scrapy`, `urllib3`), Rendering & Templates (`rich`, `jinja`).
- **5-Round Escalating Audit (4 Flagship Codebases × 5 Rounds × 10 Findings = 200 Measured Bugs → +63 Generic Rules):**
  - **Round 1 (+13 rules):** `StylerRenderer._translate_body` (28,274x), `map_instance_to_supertype` (23,777x), `SQLCompiler` invariant filter (1,038x), `bulk_update` (373x)
  - **Round 2 (+12 rules):** `_BulkORMUpdate` empty-map guard (106,264x), `BinaryExpression._from_objects` $O(2^D)$ (55,331x), `ExcelFormatter` `reduce(and)` (10,282x), `ExtendsNode.render` (1,551x), `InstanceJoiner` $O(4^D)$ (1,381x), write-only BFS `seen` set in `mypy` (62.8x)
  - **Round 3 (+12 rules):** `sql/visitors.py:iterate()` missing BFS `seen` (6,422x & -99.99% RAM), `ClassIR.subclasses` (2,644x), `NDFrame._rename` (2,214x), `ModelState.__del__` lazy descriptor alloc during GC teardown (7.37x teardown / 2.66x lifecycle)
  - **Round 4 (+12 rules):** `_deep_is_literal` scanning `bytes` byte-by-byte (4,999,216x / 12,090x `lambda_stmt`), `TraversalComparatorStrategy` dropping `self.cache` (3,911x), `DataFrame.set_index` (1,581x), `HttpResponse.tell` `len(b"".join(...))` (397x), `any(mask_a & mask_b)` NumPy bool boxing (209x)
  - **Round 5 (+14 rules):** `ColumnCollection.corresponding_column` (578,015x), `RollingGroupby` (346,669x), `ClauseAdapter` $O(K!)$ branch-local `_seen.union()` (84,214x), `_straight_evaluate` duplicate call (48,029x), `ArrowExtensionArray.__setitem__` (12,559x), `collectstatic` interval scan (790x), `maybe_load_deps` (447x)

---

## Complete Python Rule Catalog (197 CLI Rules)

All 197 rules are centrally registered in [`sidecars/python/perf_lab_python/rule_catalog.py`](../sidecars/python/perf_lab_python/rule_catalog.py).

### 1. `python-ast` — 165 Parallel AST Rules

#### Core Allocations, Algorithms, Regex, Logging & Imports (14 rules)

- `py-string-concat-in-loop` — `+=` or `s = s + ...` across loop iterations ($O(N^2)$ copies)
- `py-regex-compile-in-loop` (**critical**) — `re.compile`/`match`/`search`/`sub`/`findall` with constant pattern in a loop
- `py-list-insert-zero-in-loop` (**critical**) — `list.insert(0, x)` inside a loop ($O(N^2)$ shift; use `collections.deque`)
- `py-list-pop-zero-in-loop` (**critical**) — `list.pop(0)` inside a loop ($O(N^2)$ shift; use `deque.popleft()`)
- `py-list-membership-in-loop` — `x in list_var` inside a loop ($O(N \cdot M)$; convert to `set`)
- `py-nested-membership-comprehension` — Comprehension filtering on `x in list_var` ($O(N \cdot M)$)
- `py-list-comp-in-any-all-sum` — List comprehension inside short-circuiting `any([...])`/`all([...])`
- `py-sorted-then-index-zero` — `sorted(xs)[0]` or `sorted(xs)[-1]` ($O(N \log N)$ vs $O(N)$ `min`/`max`)
- `py-dict-keys-iteration` — `for k in d.keys(): ... d[k]` instead of `d.items()`
- `py-json-deepcopy-roundtrip` — `json.loads(json.dumps(obj))` solely to clone data
- `py-deepcopy-in-loop` — `copy.deepcopy(...)` inside a loop
- `py-logger-eager-fstring` — Eager f-string/`.format()`/`%` formatting inside `logger.debug`/`info` or loops
- `py-global-import-in-loop` — `import` statement inside a loop repeating `sys.modules` lookup
- `py-list-concat-in-loop` — `acc = acc + [...]` inside a loop ($O(N^2)$ copy)

#### AsyncIO, HTTP & File I/O (8 rules)

- `py-sync-sleep-in-async` (**critical**) — Blocking `time.sleep()` inside `async def`
- `py-blocking-http-in-async` (**critical**) — Blocking `requests`/`urllib`/sync `httpx` inside `async def`
- `py-blocking-subprocess-in-async` (**critical**) — Blocking `subprocess.run`/`Popen`/`os.system` inside `async def`
- `py-requests-without-session-in-loop` — Top-level `requests.*`/`httpx.*` inside a loop defeating keep-alive pooling
- `py-new-http-client-in-loop` — Instantiating `requests.Session()`/`httpx.Client()`/`aiohttp.ClientSession()` in a loop
- `py-asyncio-create-task-unreferenced` — Fire-and-forget `asyncio.create_task()` vulnerable to mid-flight GC
- `py-file-readlines-in-loop` — `for line in f.readlines():` buffering entire file into memory
- `py-open-without-context-manager` — `open(...)` without a `with` context manager risking FD leaks

#### Web, ORM & Serialization (7 rules)

- `py-orm-query-in-loop` (**critical**) — Django/SQLAlchemy/DBAPI query inside a loop (N+1 queries)
- `py-orm-save-or-create-in-loop` — ORM `.save()`/`.create()`/`session.commit()` inside a loop
- `py-django-len-queryset` — `len(Model.objects.filter(...))` loading all rows solely to count
- `py-django-count-gt-zero` — `qs.count() > 0` / `== 0` instead of short-circuiting `qs.exists()`
- `py-pydantic-typeadapter-in-loop` — Rebuilding Pydantic `TypeAdapter(...)` core schema inside a loop
- `py-sql-string-format-query` — Interpolated SQL string inside `.execute()` defeating plan caching
- `py-sqlalchemy-all-then-len-or-first` — `len(session.query(...).all())` or `.all()[0]` instead of `.count()`/`.first()`

#### Wave 1 Web/ORM/Runtime Flywheel Pack (14 rules)

- `py-sum-of-lists-quadratic` (**critical**) — `sum(iterable, []/()/...)` quadratic sequence flattening
- `py-redundant-list-around-comp-for-set-dict` — `set([...])`/`dict([...])`/`frozenset([...])` throwaway list
- `py-map-filter-lambda` — `list(map(lambda ...))`/`list(filter(lambda ...))` lambda frame overhead
- `py-re-sub-plain-literal` — `re.sub()` on a plain literal string without metacharacters or flags
- `py-datetime-strptime-in-loop` — `datetime.strptime()` inside a loop vs `fromisoformat()`
- `py-yaml-load-without-cloader` — Pure-Python `yaml.safe_load()`/`SafeLoader` inside a loop vs `CSafeLoader`
- `py-subprocess-shell-true-in-loop` (**critical**) — `subprocess.*(..., shell=True)`/`os.system()` inside a loop
- `py-typing-get-type-hints-in-loop` — `typing.get_type_hints()`/`inspect.signature()` inside a loop
- `py-list-remove-in-loop` — `list.remove()` inside a loop ($O(N^2)$ scan + shift)
- `py-list-index-in-loop` — `list.index()` inside a loop ($O(N^2)$ linear scan)
- `py-dict-setdefault-alloc-in-loop` — `dict.setdefault(k, []/{}/set())` allocating on every hit
- `py-membership-on-dict-keys-or-list` — `x in list(...)` or `x in d.keys()` inside a loop
- `py-sequential-await-in-loop` — Serial `await client.get/execute(...)` inside a loop
- `py-pathlib-stat-calls-repeated-in-loop` — Multiple `stat(2)` checks (`exists`/`is_file`/`is_dir`/`stat`) on the same path in a loop

#### Data Science, ML & Vectorization — Base + Wave 2 Pack (24 rules)

- `py-pandas-iterrows-in-code` (**critical**) — `DataFrame.iterrows()` boxing every row into a `Series`
- `py-pandas-concat-in-loop` (**critical**) — Self-accumulating `pd.concat([acc, ...])` / `df.append()` in a loop ($O(N^2)$)
- `py-pandas-apply-axis-one` — Row-wise `df.apply(..., axis=1)` Python callbacks
- `py-numpy-append-or-concat-in-loop` (**critical**) — `np.append()` or self-accumulating `np.concatenate()` in a loop ($O(N^2)$)
- `py-torch-cuda-sync-in-loop` — `.item()`/`.cpu()`/`.numpy()`/`torch.cuda.synchronize()` stalling GPU/CPU overlap
- `py-torch-missing-no-grad-in-eval` — Model forward call after `.eval()` without `torch.inference_mode()`/`no_grad()`
- `py-pandas-chained-indexing` — `df[cond][col] = ...` copy + double-masking vs `df.loc[cond, col]`
- `py-numpy-sum-python-builtin-on-array` — Built-in `sum()`/`min()`/`max()` on NumPy/Torch arrays
- `py-torch-tensor-from-list-of-arrays` — `torch.tensor([np.array(...) for ...])` slow element-wise unboxing
- `py-torch-dataloader-num-workers-zero` — `DataLoader(..., batch_size>=16, num_workers=0)` main-thread bottleneck
- `py-torch-zero-grad-set-to-none-false` — `optimizer.zero_grad(set_to_none=False)` redundant memset kernels
- `py-torch-cpu-alloc-then-to-device` — `torch.zeros/ones/randn(...).to(device)` in a loop vs `device=...`
- `py-pandas-dataframe-construct-in-loop` — Constructing `pd.DataFrame()`/`pd.Series()` inside a loop
- `py-pandas-df-loc-append-in-loop` (**critical**) — `df.loc[len(df)] = ...` inside a loop ($O(N^2)$)
- `py-pandas-merge-in-loop` (**critical**) — `pd.merge()`/`df.merge()` inside a loop ($O(N^2)$)
- `py-pandas-sort-values-then-head` — `df.sort_values(...).head(k)` vs $O(N)$ `df.nlargest()`/`nsmallest()`
- `py-polars-collect-in-loop` — Polars `LazyFrame.collect()` inside a loop vs `pl.collect_all()`
- `py-polars-map-elements-udf` — Polars `.map_elements()` exiting Rust/SIMD into Python GIL
- `py-numpy-linalg-inv-matmul` — `linalg.inv(A) @ b` vs faster, stabler `linalg.solve(A, b)`
- `py-numpy-python-loop-elementwise-index` — Numeric `ndarray`/`Tensor[i] = ...` inside a `range()` loop
- `py-numpy-zeros-then-fill-or-add` — `np.zeros(...) + c` / `np.ones(...) * c` vs single-pass `np.full()`
- `py-scipy-sparse-stack-in-loop` (**critical**) — `scipy.sparse.vstack`/`hstack`/`bmat` in a loop ($O(N^2)$)
- `py-pickle-loads-dumps-roundtrip` — `pickle.loads(pickle.dumps(obj))` solely to clone
- `py-lambda-key-itemgetter-in-loop` — `sorted`/`min`/`max(..., key=lambda x: x[k]/x.a)` in a loop vs `operator.itemgetter`/`attrgetter`

#### Wave 3 Systems, Concurrency, Memory Leaks & ReDoS Pack (15 rules)

- `py-bytes-concat-in-loop` — `bytes += chunk` across loop iterations ($O(N^2)$; use `bytearray`)
- `py-set-union-in-loop` — `s = s | other` / `s.union()` in a loop ($O(N^2)$; use `|=`)
- `py-dict-merge-copy-in-loop` — `d = d | other` / `{**d, **other}` in a loop ($O(N^2)$; use `.update()`)
- `py-set-literal-union-in-loop` — `x in (SET_A | SET_B)` allocating merged set per loop iteration
- `py-struct-pack-unpack-in-loop` — `struct.pack`/`unpack` with constant format in a loop vs `struct.Struct`
- `py-lru-cache-on-method` — `@lru_cache`/`@cache` on an instance method leaking `self` references
- `py-re-catastrophic-backtracking` (**critical**) — Nested quantifiers (`(...+)+`) vulnerable to exponential ReDoS
- `py-json-dumps-indent-in-loop` — `json.dumps(..., indent=...)` pretty-printing inside a loop
- `py-chained-startswith-endswith` — 3+ chained `s.startswith`/`endswith` vs single tuple call
- `py-loop-invariant-file-read` — Outer `Path.read_text()`/`read_bytes()` re-read on every loop iteration
- `py-filesystem-walk-in-loop` — `os.walk()`/`glob.glob()`/`Path.rglob()` inside a loop
- `py-blocking-io-under-lock` (**critical**) — `time.sleep`/`requests`/`subprocess` called while holding a thread lock
- `py-redundant-slice-copy-in-loop` — `for x in items[:]:` when `items` is never mutated
- `py-listcomp-index-zero` — `[expr for ...][0]` materializing full list vs `next(expr for ...)`
- `py-list-sort-in-loop` — Calling `outer_list.sort()` inside a loop ($O(N^2 \log N)$)

#### Waves 4–18 Deep 2-Repo Domain Flywheel Packs (30 rules)

- **Waves 4–6 (CLI Startup, Compilers & ASGI — 6 rules):** `py-eager-heavy-stdlib-import-cold-only`, `py-star-unpack-concat-in-loop`, `py-regex-match-slice-in-loop`, `py-redundant-list-around-generator-in-for`, `py-path-resolve-in-walk-loop`, `py-list-concat-in-for-iter`
- **Waves 7–9 (HTTP, FastAPI, Pydantic & ORMs — 6 rules):** `py-membership-on-listcomp`, `py-nested-def-in-loop`, `py-re-call-in-comprehension`, `py-bfs-visited-list-append` (**critical**), `py-loop-invariant-str-case-in-compare`, `py-regex-compile-dynamic-in-loop`
- **Waves 10–12 (DataFrames, NumPy, SciPy & Distributed — 6 rules):** `py-dict-dispatch-with-eager-calls-in-loop`, `py-eval-in-loop` (**critical**), `py-pandas-iloc-loop-access` (**critical**), `py-list-in-then-index`, `py-np-isin-in-loop`, `py-re-fstring-in-loop`
- **Waves 13–15 (ML, LLM & Interactive Apps — 6 rules):** `py-redundant-list-dict-view-in-for`, `py-async-io-or-sleep-under-lock` (**critical**), `py-async-orm-commit-in-loop`, `py-str-join-genexpr-in-loop`, `py-loop-invariant-json-loads`, `py-subprocess-spawn-in-loop`
- **Waves 16–18 (Event Loops, Networking & Rendering — 6 rules):** `py-str-split-without-maxsplit`, `py-re-split-plain-literal-in-loop`, `py-redundant-encode-decode-roundtrip`, `py-dict-fromkeys-mutable-default`, `py-deepcopy-in-comprehension`, `py-loop-invariant-sorted`

#### 5-Round 4-Repo Escalation Packs (53 AST rules — Django, SQLAlchemy, Mypy, Pandas)

- **Round 1 (11 rules):** `py-any-all-nested-listcomp-bug` (**critical**), `py-set-construct-in-loop-membership`, `py-eager-listcomp-for-with-break`, `py-attr-in-dir-check`, `py-while-tail-reslice-chunking`, `py-in-list-concat-in-loop`, `py-loop-invariant-filter-in-comp`, `py-set-diff-bool-in-loop`, `py-hashlib-concat-bytes`, `py-truthy-listcomp-in-cond`, `py-name-dedup-restart-counter`
- **Round 2 (10 rules):** `py-reduce-logical-and-or`, `py-list-count-in-loop`, `py-list-materialize-before-slice`, `py-str-split-slice-without-maxsplit`, `py-dict-get-eager-call-default`, `py-write-only-visited-set` (**critical**), `py-front-slice-delete-in-loop` (**critical**), `py-nested-loop-del-by-index`, `py-noop-regex-sub-identity`, `py-loop-invariant-collection-clear-rebuild`
- **Round 3 (10 rules):** `py-falsy-mutable-default-or` (**critical**), `py-tuple-concat-in-loop`, `py-argsort-index-extremum`, `py-del-method-lazy-attr-clear`, `py-membership-on-deque-in-loop`, `py-immutable-union-rebind-in-loop`, `py-repeated-property-in-comp`, `py-re-split-uncompiled-in-loop`, `py-bfs-while-without-visited` (**critical**), `py-queryset-filter-in-loop`
- **Round 4 (10 rules):** `py-len-of-join`, `py-builtin-any-all-on-array-expr` (**critical**), `py-sequence-isinstance-missing-bytes`, `py-loop-del-subscript-rebuild`, `py-list-pop-mid-in-loop`, `py-hash-method-alloc-frozenset`, `py-re-split-slice-without-maxsplit`, `py-np-argsort-permutation-invert`, `py-double-list-copy-in-return`, `py-self-class-drops-cache-in-recursion` (**critical**)
- **Round 5 (12 rules):** `py-branch-local-visited-union-recursion` (**critical**), `py-len-of-take-or-copy`, `py-groupby-apply-constant-attr`, `py-df-insert-zero-in-loop` (**critical**), `py-np-arange-slice-or-setdiff`, `py-unicodedata-normalize-unguarded-ascii`, `py-pickle-zlib-roundtrip-in-loop`, `py-email-message-in-loop`, `py-duplicate-evaluated-call-in-return` (**critical**), `py-lru-evict-via-sorted`, `py-str-index-in-loop-charset`, `py-pandas-iloc-col-slice-in-loop`

### 2. `python-bytecode` — 30 Zero-Execution CPython Bytecode CFG Natural-Loop Rules

- **Base & Waves 1–18 (20 rules):** `pybc-closure-or-func-alloc-in-loop`, `pybc-class-def-in-loop` (**critical**), `pybc-import-in-loop`, `pybc-regex-compile-in-loop`, `pybc-eval-or-exec-in-loop` (**critical**), `pybc-blocking-call-in-coroutine` (**critical**), `pybc-string-concat-in-loop`, `pybc-bytes-concat-in-loop`, `pybc-star-unpack-in-loop`, `pybc-deepcopy-in-loop`, `pybc-list-insert-zero-in-loop` (**critical**), `pybc-pandas-iterrows-in-code` (**critical**), `pybc-list-remove-or-index-in-loop`, `pybc-dict-setdefault-alloc-in-loop`, `pybc-strptime-in-loop`, `pybc-numpy-append-in-loop` (**critical**), `pybc-torch-cuda-sync-in-loop`, `pybc-struct-pack-unpack-in-loop`, `pybc-list-sort-in-loop`, `pybc-set-or-dict-copy-in-loop`
- **Rounds 1–5 Escalation Pack (10 rules):** `pybc-dir-membership-in-loop`, `pybc-set-construct-in-loop-membership`, `pybc-list-count-in-loop`, `pybc-front-slice-delete-in-loop` (**critical**), `pybc-tuple-concat-in-loop`, `pybc-argsort-index-extremum`, `pybc-len-of-join`, `pybc-hash-method-alloc-frozenset`, `pybc-len-of-sorted-or-copy`, `pybc-np-arange-subscript`

### 3. `python-symbolic` — 2 Isolated-Subprocess CPU & `tracemalloc` Scaling Rules

- `py-symbolic-superlinear-cpu` (**critical**) — Wall-clock CPU scaling exponent $\alpha_{\text{cpu}} \ge 1.75$ across scaled inputs ($N = 20, 40, 80, 160$)
- `py-symbolic-superlinear-alloc` (**critical**) — `tracemalloc` heap allocation scaling exponent $\alpha_{\text{alloc}} \ge 1.75$ across scaled inputs
