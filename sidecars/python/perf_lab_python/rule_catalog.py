"""Single source of truth for all registered perf-lab-python rules."""

from __future__ import annotations

from .models import RuleDescriptor

AST_TOOL = "python-ast"
BYTECODE_TOOL = "python-bytecode"
SYMBOLIC_TOOL = "python-symbolic"

ALL_RULES: tuple[RuleDescriptor, ...] = (
    # Core Python AST rules (14)
    RuleDescriptor("py-string-concat-in-loop", AST_TOOL, "strings", "high", "String += concatenation across loop iterations causes O(N^2) copies; use ''.join()"),
    RuleDescriptor("py-regex-compile-in-loop", AST_TOOL, "regex", "critical", "Calling re.compile/match/search/sub with a constant pattern inside a loop instead of hoisting"),
    RuleDescriptor("py-list-insert-zero-in-loop", AST_TOOL, "collections", "critical", "list.insert(0, x) inside a loop shifts all elements per iteration (O(N^2)); use collections.deque"),
    RuleDescriptor("py-list-pop-zero-in-loop", AST_TOOL, "collections", "critical", "list.pop(0) inside a loop shifts all remaining elements per iteration (O(N^2)); use deque.popleft()"),
    RuleDescriptor("py-list-membership-in-loop", AST_TOOL, "collections", "high", "Linear 'x in list_var' membership scan inside a loop causes O(N*M); convert to a set before the loop"),
    RuleDescriptor("py-nested-membership-comprehension", AST_TOOL, "collections", "high", "Comprehension filtering with 'x in list_var' performs O(N*M) linear scans; use a set"),
    RuleDescriptor("py-list-comp-in-any-all-sum", AST_TOOL, "allocations", "medium", "List comprehension inside any()/all()/sum()/min()/max() allocates full list instead of generator"),
    RuleDescriptor("py-sorted-then-index-zero", AST_TOOL, "algorithms", "medium", "sorted(xs)[0] or sorted(xs)[-1] sorts O(N log N) instead of O(N) min()/max()"),
    RuleDescriptor("py-dict-keys-iteration", AST_TOOL, "collections", "medium", "Iterating d.keys() and indexing d[k] performs redundant hash lookups; use d.items()"),
    RuleDescriptor("py-json-deepcopy-roundtrip", AST_TOOL, "serialization", "high", "json.loads(json.dumps(obj)) serializes and parses JSON solely to clone an object"),
    RuleDescriptor("py-deepcopy-in-loop", AST_TOOL, "allocations", "high", "copy.deepcopy() inside a loop recursively clones entire object graphs per iteration"),
    RuleDescriptor("py-logger-eager-fstring", AST_TOOL, "logging", "medium", "Eager f-string/.format() in logger call formats strings even when the log level is disabled"),
    RuleDescriptor("py-global-import-in-loop", AST_TOOL, "imports", "high", "import statement inside a loop repeats sys.modules lock/lookup per iteration"),
    RuleDescriptor("py-list-concat-in-loop", AST_TOOL, "collections", "high", "Non-augmented list/tuple concat (acc = acc + [...]) inside a loop copies O(N^2); use append/extend"),
    # AsyncIO, HTTP & I/O rules (8)
    RuleDescriptor("py-sync-sleep-in-async", AST_TOOL, "async", "critical", "Blocking time.sleep() inside async def stalls the entire event loop; use await asyncio.sleep()"),
    RuleDescriptor("py-blocking-http-in-async", AST_TOOL, "async", "critical", "Blocking requests/urllib/sync httpx call inside async def stalls the event loop"),
    RuleDescriptor("py-blocking-subprocess-in-async", AST_TOOL, "async", "critical", "Blocking subprocess.run/call/check_output or os.system inside async def stalls the event loop"),
    RuleDescriptor("py-requests-without-session-in-loop", AST_TOOL, "networking", "high", "Top-level requests.*/httpx.* call inside a loop disables HTTP keep-alive connection pooling"),
    RuleDescriptor("py-new-http-client-in-loop", AST_TOOL, "networking", "high", "Creating requests.Session()/httpx.Client()/aiohttp.ClientSession() inside a loop defeats pooling"),
    RuleDescriptor("py-asyncio-create-task-unreferenced", AST_TOOL, "async", "high", "Unreferenced asyncio.create_task() result can be garbage-collected mid-execution"),
    RuleDescriptor("py-file-readlines-in-loop", AST_TOOL, "io", "medium", "Iterating over f.readlines() buffers the entire file into a list instead of streaming lines"),
    RuleDescriptor("py-open-without-context-manager", AST_TOOL, "io", "high", "Calling open() without a 'with' context manager risks leaking OS file descriptors"),
    # Data Science: Pandas, NumPy & PyTorch rules (8)
    RuleDescriptor("py-pandas-iterrows-in-code", AST_TOOL, "data-science", "critical", "DataFrame.iterrows() boxes every row into a Series; vectorize or use itertuples(index=False)"),
    RuleDescriptor("py-pandas-concat-in-loop", AST_TOOL, "data-science", "critical", "pd.concat()/df.append() inside a loop copies DataFrames O(N^2); collect in list and concat once"),
    RuleDescriptor("py-pandas-apply-axis-one", AST_TOOL, "data-science", "high", "DataFrame.apply(..., axis=1) executes Python callbacks row-by-row instead of vectorizing"),
    RuleDescriptor("py-numpy-append-or-concat-in-loop", AST_TOOL, "data-science", "critical", "np.append/concatenate/vstack/hstack inside a loop reallocates arrays O(N^2)"),
    RuleDescriptor("py-torch-cuda-sync-in-loop", AST_TOOL, "data-science", "high", "Calling .item()/.cpu()/.numpy()/torch.cuda.synchronize() inside a loop stalls GPU-CPU pipeline"),
    RuleDescriptor("py-torch-missing-no-grad-in-eval", AST_TOOL, "data-science", "high", "Model forward call in eval/inference function without torch.no_grad()/inference_mode() leaks VRAM"),
    RuleDescriptor("py-pandas-chained-indexing", AST_TOOL, "data-science", "medium", "Chained DataFrame indexing df[cond][col] = ... creates copy and double-masks; use df.loc[cond, col]"),
    RuleDescriptor("py-numpy-sum-python-builtin-on-array", AST_TOOL, "data-science", "medium", "Python built-in sum()/min()/max() on a NumPy/Torch array iterates in Python instead of C"),
    # Web, ORM & Serialization: Django, SQLAlchemy, FastAPI, Pydantic rules (8)
    RuleDescriptor("py-orm-query-in-loop", AST_TOOL, "orm", "critical", "ORM database query inside a loop causes N+1 query round-trips; batch or prefetch"),
    RuleDescriptor("py-orm-save-or-create-in-loop", AST_TOOL, "orm", "high", "ORM create()/save()/session.commit() inside a loop causes N round-trips; use bulk_create/bulk_update"),
    RuleDescriptor("py-django-len-queryset", AST_TOOL, "orm", "high", "len(qs.filter(...)) loads every row into Python solely to count; use qs.count()"),
    RuleDescriptor("py-django-count-gt-zero", AST_TOOL, "orm", "high", "qs.count() > 0 or qs.count() == 0 counts all rows instead of short-circuiting qs.exists()"),
    RuleDescriptor("py-pydantic-typeadapter-in-loop", AST_TOOL, "serialization", "high", "Instantiating Pydantic TypeAdapter(...) inside a loop rebuilds core schema per iteration"),
    RuleDescriptor("py-sql-string-format-query", AST_TOOL, "orm", "high", "Formatted SQL string in execute() prevents statement plan caching and risks SQL injection"),
    RuleDescriptor("py-sqlalchemy-all-then-len-or-first", AST_TOOL, "orm", "high", "session.query(...).all() indexed [0] or passed to len() materializes all rows; use .first()/.count()"),
    # Wave 1 Flywheel AST rules (13) — mined from Django, Pydantic, SQLAlchemy, FastAPI, Starlette, Uvicorn, AIOHTTP, Celery, Pytest
    RuleDescriptor("py-sum-of-lists-quadratic", AST_TOOL, "collections", "critical", "sum(iterable, []/()/...) flattens sequences in O(N^2) time; use a nested comprehension or itertools.chain.from_iterable"),
    RuleDescriptor("py-redundant-list-around-comp-for-set-dict", AST_TOOL, "allocations", "medium", "set([...])/dict([...])/frozenset([...]) allocates a throwaway intermediate list; use set/dict comprehension"),
    RuleDescriptor("py-map-filter-lambda", AST_TOOL, "allocations", "medium", "list(map(lambda ...))/list(filter(lambda ...)) incurs per-element lambda call overhead vs PEP 709 inlined comprehensions"),
    RuleDescriptor("py-re-sub-plain-literal", AST_TOOL, "regex", "medium", "re.sub() on a plain literal pattern without metacharacters or flags is 5-20x slower than str.replace()"),
    RuleDescriptor("py-datetime-strptime-in-loop", AST_TOOL, "algorithms", "high", "datetime.strptime() inside a loop reparses format regex per iteration; use fromisoformat() or cache"),
    RuleDescriptor("py-yaml-load-without-cloader", AST_TOOL, "serialization", "high", "yaml.safe_load()/SafeLoader inside a loop uses pure-Python YAML parser instead of libyaml CSafeLoader"),
    RuleDescriptor("py-subprocess-shell-true-in-loop", AST_TOOL, "io", "critical", "subprocess.*(..., shell=True) or os.system() inside a loop forks /bin/sh on every iteration"),
    RuleDescriptor("py-typing-get-type-hints-in-loop", AST_TOOL, "algorithms", "high", "typing.get_type_hints() or inspect.signature() inside a loop repeats expensive reflection; hoist or lru_cache"),
    RuleDescriptor("py-list-remove-in-loop", AST_TOOL, "collections", "high", "list.remove() inside a loop linearly scans and shifts elements per iteration (O(N^2))"),
    RuleDescriptor("py-list-index-in-loop", AST_TOOL, "collections", "high", "list.index() inside a loop linearly scans per iteration (O(N^2)); build an index dict before the loop"),
    RuleDescriptor("py-dict-setdefault-alloc-in-loop", AST_TOOL, "allocations", "medium", "dict.setdefault(k, []/{}/set()) inside a loop allocates a fresh container on every hit; use defaultdict"),
    RuleDescriptor("py-membership-on-dict-keys-or-list", AST_TOOL, "collections", "high", "Membership test 'x in list(...)' or 'x in d.keys()' inside a loop copies/allocates per iteration"),
    RuleDescriptor("py-sequential-await-in-loop", AST_TOOL, "async", "high", "Sequential await on I/O client/session inside a loop serializes RTT latency; batch with asyncio.gather/TaskGroup"),
    RuleDescriptor("py-pathlib-stat-calls-repeated-in-loop", AST_TOOL, "io", "medium", "Multiple stat-issuing Path checks (exists/is_file/is_dir/stat) on the same path in a loop issue redundant stat(2) syscalls"),
    # Wave 2 Flywheel AST rules (15) — Data Science, ML, Polars, NumPy, PyTorch, SciPy & C-level vectorization
    RuleDescriptor("py-torch-tensor-from-list-of-arrays", AST_TOOL, "data-science", "high", "torch.tensor([...]) from a list comprehension unboxes elements slowly; stack to ndarray/tensor first"),
    RuleDescriptor("py-torch-dataloader-num-workers-zero", AST_TOOL, "data-science", "medium", "DataLoader(..., batch_size>=16, num_workers=0) loads batches synchronously on the main thread"),
    RuleDescriptor("py-torch-zero-grad-set-to-none-false", AST_TOOL, "data-science", "medium", "optimizer.zero_grad(set_to_none=False) memsets every gradient tensor to zero per step"),
    RuleDescriptor("py-torch-cpu-alloc-then-to-device", AST_TOOL, "data-science", "high", "torch.zeros/ones/randn(...).to(device) inside a loop allocates on CPU then transfers H2D; pass device=..."),
    RuleDescriptor("py-pandas-dataframe-construct-in-loop", AST_TOOL, "data-science", "high", "Constructing pd.DataFrame()/pd.Series() inside a loop pays BlockManager overhead per iteration"),
    RuleDescriptor("py-pandas-df-loc-append-in-loop", AST_TOOL, "data-science", "critical", "Appending rows with df.loc[len(df)] = ... inside a loop reallocates the DataFrame O(N^2)"),
    RuleDescriptor("py-pandas-merge-in-loop", AST_TOOL, "data-science", "critical", "pd.merge()/df.merge() inside a loop repeatedly builds join hash tables and copies DataFrames (O(N^2))"),
    RuleDescriptor("py-pandas-sort-values-then-head", AST_TOOL, "data-science", "medium", "df.sort_values(...).head(k)/.tail(k) sorts O(N log N) instead of O(N) df.nlargest()/nsmallest()"),
    RuleDescriptor("py-polars-collect-in-loop", AST_TOOL, "data-science", "high", "Calling Polars LazyFrame.collect() inside a loop materializes on every iteration; use pl.collect_all()"),
    RuleDescriptor("py-polars-map-elements-udf", AST_TOOL, "data-science", "high", "Polars .map_elements() exits Rust/SIMD into the Python GIL row-by-row; use native expressions"),
    RuleDescriptor("py-numpy-linalg-inv-matmul", AST_TOOL, "data-science", "high", "linalg.inv(A) @ b computes an explicit matrix inverse instead of faster, more stable linalg.solve(A, b)"),
    RuleDescriptor("py-numpy-python-loop-elementwise-index", AST_TOOL, "data-science", "high", "Element-by-element ndarray/Tensor[i] = ... assignment in a Python loop bypasses C/SIMD vectorization"),
    RuleDescriptor("py-numpy-zeros-then-fill-or-add", AST_TOOL, "data-science", "medium", "np.zeros(...) + c or np.ones(...) * c makes two full-memory passes instead of np.full(shape, c)"),
    RuleDescriptor("py-scipy-sparse-stack-in-loop", AST_TOOL, "data-science", "critical", "scipy.sparse.vstack/hstack/bmat inside a loop reallocates compressed index buffers O(N^2)"),
    RuleDescriptor("py-pickle-loads-dumps-roundtrip", AST_TOOL, "serialization", "high", "pickle.loads(pickle.dumps(obj)) serializes and parses entire object graphs solely to clone"),
    RuleDescriptor("py-lambda-key-itemgetter-in-loop", AST_TOOL, "algorithms", "medium", "sorted/min/max(..., key=lambda x: x[k]/x.a) in a loop is ~2.5x slower than C operator.itemgetter/attrgetter"),
    # CPython Bytecode CFG Natural-Loop rules (15)
    RuleDescriptor("pybc-closure-or-func-alloc-in-loop", BYTECODE_TOOL, "bytecode", "high", "CPython MAKE_FUNCTION inside a natural loop allocates a function/closure object per iteration"),
    RuleDescriptor("pybc-class-def-in-loop", BYTECODE_TOOL, "bytecode", "critical", "CPython LOAD_BUILD_CLASS inside a natural loop dynamically creates a class per iteration"),
    RuleDescriptor("pybc-import-in-loop", BYTECODE_TOOL, "bytecode", "high", "CPython IMPORT_NAME inside a natural loop repeats module import lookup per iteration"),
    RuleDescriptor("pybc-regex-compile-in-loop", BYTECODE_TOOL, "bytecode", "high", "CPython bytecode invoking re.compile/match/search/sub inside a natural loop"),
    RuleDescriptor("pybc-eval-or-exec-in-loop", BYTECODE_TOOL, "bytecode", "critical", "CPython bytecode invoking eval()/exec()/compile() inside a natural loop"),
    RuleDescriptor("pybc-blocking-call-in-coroutine", BYTECODE_TOOL, "bytecode", "critical", "Compiled CO_COROUTINE bytecode calling blocking time.sleep/requests/subprocess"),
    RuleDescriptor("pybc-string-concat-in-loop", BYTECODE_TOOL, "bytecode", "high", "CPython bytecode BINARY_OP (+=) accumulating strings inside a natural loop"),
    RuleDescriptor("pybc-deepcopy-in-loop", BYTECODE_TOOL, "bytecode", "high", "CPython bytecode calling deepcopy() inside a natural loop"),
    RuleDescriptor("pybc-list-insert-zero-in-loop", BYTECODE_TOOL, "bytecode", "critical", "CPython bytecode calling insert(0, ...) or pop(0) inside a natural loop"),
    RuleDescriptor("pybc-pandas-iterrows-in-code", BYTECODE_TOOL, "bytecode", "critical", "CPython bytecode invoking DataFrame.iterrows()"),
    RuleDescriptor("pybc-list-remove-or-index-in-loop", BYTECODE_TOOL, "bytecode", "high", "CPython bytecode invoking list .remove()/.index() inside a natural loop (O(N^2))"),
    RuleDescriptor("pybc-dict-setdefault-alloc-in-loop", BYTECODE_TOOL, "bytecode", "medium", "CPython bytecode allocating BUILD_LIST/MAP/SET for dict.setdefault() inside a natural loop"),
    RuleDescriptor("pybc-strptime-in-loop", BYTECODE_TOOL, "bytecode", "high", "CPython bytecode invoking strptime() inside a natural loop"),
    RuleDescriptor("pybc-numpy-append-in-loop", BYTECODE_TOOL, "bytecode", "critical", "CPython bytecode invoking np.append() inside a natural loop (O(N^2) reallocation)"),
    RuleDescriptor("pybc-torch-cuda-sync-in-loop", BYTECODE_TOOL, "bytecode", "high", "CPython bytecode invoking cuda.synchronize() inside a natural loop"),
    # Symbolic CPU & tracemalloc Allocation Scaling rules (2)
    RuleDescriptor("py-symbolic-superlinear-cpu", SYMBOLIC_TOOL, "scaling", "critical", "Measured wall-clock CPU scaling exponent alpha >= 1.75 (superlinear)"),
    RuleDescriptor("py-symbolic-superlinear-alloc", SYMBOLIC_TOOL, "scaling", "critical", "Measured tracemalloc heap allocation scaling exponent alpha_alloc >= 1.75 (superlinear)"),
)

RULES_BY_ID: dict[str, RuleDescriptor] = {r.id: r for r in ALL_RULES}
