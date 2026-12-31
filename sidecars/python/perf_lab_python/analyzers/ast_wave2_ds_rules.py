"""Wave 2 Python AST rules (15 rules): Data Science, ML, Polars, NumPy, PyTorch, SciPy & C-level vectorization."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_TORCH_FACTORY_FUNCS = frozenset({"zeros", "ones", "empty", "full", "randn", "rand", "arange", "linspace", "eye", "tensor"})
_SPARSE_STACK_FUNCS = frozenset({"vstack", "hstack", "bmat", "block_diag"})
_KEY_SORT_FUNCS = frozenset({"sorted", "min", "max"})


def _dotted(node: ast.AST) -> str:
    parts: list[str] = []
    cur = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
        parts.reverse()
        return ".".join(parts)
    return ""


def _is_np_zeros_or_ones(node: ast.AST) -> tuple[bool, str]:
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        if isinstance(node.func.value, ast.Name) and node.func.value.id in {"np", "numpy"}:
            if node.func.attr in {"zeros", "ones"}:
                return True, node.func.attr
    return False, ""


def _is_linalg_inv(node: ast.AST) -> bool:
    if isinstance(node, ast.Call):
        d = _dotted(node.func)
        if d in {"np.linalg.inv", "numpy.linalg.inv", "scipy.linalg.inv", "linalg.inv"}:
            return True
    return False


def _is_trivial_item_or_attr_lambda(node: ast.AST) -> str | None:
    """Detects `lambda x: x[const]` or `lambda x: x.attr` where operator.itemgetter/attrgetter is ~2.5x faster."""
    if not isinstance(node, ast.Lambda):
        return None
    args = node.args
    if len(args.args) != 1 or args.posonlyargs or args.kwonlyargs or args.vararg or args.kwarg:
        return None
    param = args.args[0].arg
    body = node.body
    if (
        isinstance(body, ast.Subscript)
        and isinstance(body.value, ast.Name)
        and body.value.id == param
        and isinstance(body.slice, ast.Constant)
        and isinstance(body.slice.value, (int, str))
    ):
        return f"operator.itemgetter({body.slice.value!r})"
    if (
        isinstance(body, ast.Attribute)
        and isinstance(body.value, ast.Name)
        and body.value.id == param
    ):
        return f"operator.attrgetter({body.attr!r})"
    return None


def check_wave2_binop(v: UnifiedPerfAstVisitor, node: ast.BinOp) -> None:
    if v.is_cold:
        return

    # Wave 2 Rule 10: np.linalg.inv(A) @ b -> np.linalg.solve(A, b)
    if isinstance(node.op, ast.MatMult) and (_is_linalg_inv(node.left)):
        v.add(
            rule="py-numpy-linalg-inv-matmul",
            severity="high",
            score=84,
            node=node,
            message="`linalg.inv(A) @ b` computes a full explicit matrix inverse (2-3x slower and less numerically stable).",
            fix="Use `np.linalg.solve(A, b)` (or `scipy.linalg.solve(A, b)`) directly.",
        )
        return

    # Wave 2 Rule 12: np.zeros(...) + val / np.ones(...) * val -> np.full(..., val)
    if v.has_import("numpy"):
        if isinstance(node.op, (ast.Add, ast.Sub)):
            is_z, fn = _is_np_zeros_or_ones(node.left)
            if is_z and fn == "zeros" and isinstance(node.right, ast.Constant) and isinstance(node.right.value, (int, float)) and node.right.value != 0:
                v.add(
                    rule="py-numpy-zeros-then-fill-or-add",
                    severity="medium",
                    score=72,
                    node=node,
                    message="`np.zeros(...) + c` allocates and zeros an array then makes a second full-memory pass to add the constant.",
                    fix="Use `np.full(shape, c, dtype=...)` for a single allocation and single fill pass.",
                )
        elif isinstance(node.op, ast.Mult):
            is_o, fn = _is_np_zeros_or_ones(node.left)
            if is_o and fn == "ones" and isinstance(node.right, ast.Constant) and isinstance(node.right.value, (int, float)) and node.right.value not in (0, 1):
                v.add(
                    rule="py-numpy-zeros-then-fill-or-add",
                    severity="medium",
                    score=72,
                    node=node,
                    message="`np.ones(...) * c` fills an array with 1s then executes a second full-memory multiplication pass.",
                    fix="Use `np.full(shape, c, dtype=...)` to fill directly in one pass.",
                )


def check_wave2_assign(v: UnifiedPerfAstVisitor, node: ast.Assign) -> None:
    if v.is_cold or v.loop_depth == 0:
        return

    # Wave 2 Rule 6: df.loc[len(df)] = ... inside a loop (O(N^2) row-by-row DataFrame growth)
    if v.has_import("pandas"):
        for target in node.targets:
            if (
                isinstance(target, ast.Subscript)
                and isinstance(target.value, ast.Attribute)
                and target.value.attr == "loc"
                and isinstance(target.slice, ast.Call)
                and isinstance(target.slice.func, ast.Name)
                and target.slice.func.id == "len"
            ):
                v.add(
                    rule="py-pandas-df-loc-append-in-loop",
                    severity="critical",
                    score=94,
                    node=node,
                    message="Appending rows with `df.loc[len(df)] = ...` inside a loop reallocates and copies the entire DataFrame every iteration (O(N^2)).",
                    fix="Collect row dicts/tuples in a Python `list` and construct `pd.DataFrame(rows)` once after the loop.",
                )
                return

    # Wave 2 Rule 11: Scalar element-by-element assignment into known numeric ndarray/Tensor inside a range() loop
    if v.has_import("numpy") or v.has_import("torch"):
        if isinstance(node.value, (ast.Tuple, ast.Dict, ast.List)):
            return
        if isinstance(node.value, ast.BinOp) and (isinstance(node.value.left, ast.Tuple) or isinstance(node.value.right, ast.Tuple)):
            return
        for target in node.targets:
            if (
                isinstance(target, ast.Subscript)
                and isinstance(target.value, ast.Name)
                and v.is_known_np_or_tensor(target.value.id)
                and isinstance(target.slice, ast.Name)
                and v.current_scope.var_decl_loop_depth.get(target.value.id, -1) < v.loop_depth
            ):
                # Only flag if the subscript index is a numeric range() loop induction variable
                if target.slice.id in v.active_range_loop_vars:
                    v.add(
                        rule="py-numpy-python-loop-elementwise-index",
                        severity="high",
                        score=80,
                        node=node,
                        message=f"Element-by-element assignment `{target.value.id}[{target.slice.id}] = ...` inside a Python `range()` loop bypasses C/SIMD vectorization.",
                        fix="Vectorize the computation using array expressions, ufuncs, or NumPy/PyTorch broadcasting.",
                    )
                    return


def check_wave2_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold:
        return

    dotted = _dotted(node.func)

    # Wave 2 Rule 15: sorted/min/max(..., key=lambda x: x[0] / x.attr) inside a loop
    if (
        v.loop_depth > 0
        and isinstance(node.func, ast.Name)
        and node.func.id in _KEY_SORT_FUNCS
    ):
        for kw in node.keywords:
            if kw.arg == "key":
                replacement = _is_trivial_item_or_attr_lambda(kw.value)
                if replacement:
                    v.add(
                        rule="py-lambda-key-itemgetter-in-loop",
                        severity="medium",
                        score=74,
                        node=kw.value,
                        message=f"`{node.func.id}(..., key=lambda ...)` inside a loop allocates a lambda closure and runs Python bytecode per element.",
                        fix=f"Use C-implemented `{replacement}` (~2.5x faster, zero per-element Python call overhead).",
                    )
                    return

    # Wave 2 Rule 14: pickle.loads(pickle.dumps(obj))
    if (
        dotted == "pickle.loads"
        and len(node.args) >= 1
        and isinstance(node.args[0], ast.Call)
        and _dotted(node.args[0].func) == "pickle.dumps"
    ):
        v.add(
            rule="py-pickle-loads-dumps-roundtrip",
            severity="high",
            score=84,
            node=node,
            message="`pickle.loads(pickle.dumps(...))` serializes and deserializes an entire object graph solely to clone it.",
            fix="Use `copy.deepcopy(...)` or explicit structural/shallow copying instead.",
        )
        return

    # Wave 2 Rule 10b: np.dot(np.linalg.inv(A), b)
    if dotted in {"np.dot", "numpy.dot", "np.matmul", "numpy.matmul"} and len(node.args) == 2:
        if _is_linalg_inv(node.args[0]):
            v.add(
                rule="py-numpy-linalg-inv-matmul",
                severity="high",
                score=84,
                node=node,
                message=f"`{dotted}(linalg.inv(A), b)` computes a full matrix inverse instead of solving the linear system.",
                fix="Use `np.linalg.solve(A, b)` (faster and better conditioned).",
            )
            return

    # Wave 2 Rule 1: torch.tensor([arr for ...]) from listcomp of arrays/tensors (skip simple int/float/len scalar comps)
    if v.has_import("torch") and dotted in {"torch.tensor", "torch.as_tensor", "torch.FloatTensor"} and node.args:
        arg0 = node.args[0]
        if isinstance(arg0, ast.ListComp):
            elt = arg0.elt
            is_scalar_builtin = isinstance(elt, ast.Call) and isinstance(elt.func, ast.Name) and elt.func.id in {"int", "float", "bool", "len"}
            is_array_like = (
                (isinstance(elt, ast.Call) and (
                    _dotted(elt.func).startswith(("np.", "numpy.", "torch."))
                    or (isinstance(elt.func, ast.Attribute) and elt.func.attr in {"numpy", "asarray", "array", "reshape", "astype"})
                ))
                or isinstance(elt, (ast.List, ast.ListComp))
                or (isinstance(elt, ast.Name) and v.is_known_np_or_tensor(elt.id))
            )
            if not is_scalar_builtin and is_array_like:
                v.add(
                    rule="py-torch-tensor-from-list-of-arrays",
                    severity="high" if v.loop_depth > 0 else "medium",
                    score=84 if v.loop_depth > 0 else 72,
                    node=node,
                    message=f"`{dotted}([...])` constructs a tensor from a Python list of arrays/sequences (slow element-by-element unboxing in PyTorch).",
                    fix="Stack into a single contiguous NumPy array (`np.asarray(...)` / `torch.stack(...)`) before converting to a tensor.",
                )
                return

    # Wave 2 Rule 2: DataLoader(..., batch_size>=16, num_workers=0/omitted)
    if v.has_import("torch") and dotted in {"DataLoader", "torch.utils.data.DataLoader"}:
        batch_size = None
        num_workers = None
        for kw in node.keywords:
            if kw.arg == "batch_size" and isinstance(kw.value, ast.Constant) and type(kw.value.value) is int:
                batch_size = kw.value.value
            elif kw.arg == "num_workers" and isinstance(kw.value, ast.Constant) and type(kw.value.value) is int:
                num_workers = kw.value.value
        if batch_size is not None and batch_size >= 16 and num_workers == 0:
            v.add(
                rule="py-torch-dataloader-num-workers-zero",
                severity="medium",
                score=72,
                node=node,
                message=f"`DataLoader(..., batch_size={batch_size}, num_workers=0)` loads and preprocesses batches synchronously on the main thread.",
                fix="Set `num_workers > 0` (and `pin_memory=True` for CUDA) to overlap data loading with model compute.",
            )
            return

    if not isinstance(node.func, ast.Attribute):
        return

    attr = node.func.attr
    recv = node.func.value

    # Wave 2 Rule 3: optimizer.zero_grad(set_to_none=False)
    if v.has_import("torch") and attr == "zero_grad":
        has_false = any(
            kw.arg == "set_to_none" and isinstance(kw.value, ast.Constant) and kw.value.value is False
            for kw in node.keywords
        )
        if has_false:
            v.add(
                rule="py-torch-zero-grad-set-to-none-false",
                severity="medium",
                score=74,
                node=node,
                message="`zero_grad(set_to_none=False)` explicitly memsets every gradient tensor to zero on every step.",
                fix="Use `zero_grad(set_to_none=True)` (default in PyTorch 2.x) to skip memset kernels and reduce memory traffic.",
            )
            return

    # Wave 2 Rule 4: torch.zeros(...).to(device) / .cuda() inside a loop
    if v.loop_depth > 0 and v.has_import("torch") and attr in {"to", "cuda"}:
        if (
            isinstance(recv, ast.Call)
            and isinstance(recv.func, ast.Attribute)
            and isinstance(recv.func.value, ast.Name)
            and recv.func.value.id == "torch"
            and recv.func.attr in _TORCH_FACTORY_FUNCS
        ):
            v.add(
                rule="py-torch-cpu-alloc-then-to-device",
                severity="high",
                score=84,
                node=node,
                message=f"`torch.{recv.func.attr}(...).{attr}(...)` inside a loop allocates on CPU and launches an unnecessary H2D PCIe transfer every iteration.",
                fix=f"Allocate directly on the target device: `torch.{recv.func.attr}(..., device=device)`.",
            )
            return

    # Wave 2 Rule 7: df.sort_values(...).head(k) / .iloc[:k] -> df.nlargest / nsmallest
    if v.has_import("pandas") and attr in {"head", "tail"}:
        if (
            isinstance(recv, ast.Call)
            and isinstance(recv.func, ast.Attribute)
            and recv.func.attr == "sort_values"
        ):
            v.add(
                rule="py-pandas-sort-values-then-head",
                severity="high" if v.loop_depth > 0 else "medium",
                score=82 if v.loop_depth > 0 else 72,
                node=node,
                message=f"`df.sort_values(...).{attr}(...)` sorts the entire DataFrame in O(N log N) solely to extract top/bottom K rows.",
                fix="Use `df.nlargest(k, col)` or `df.nsmallest(k, col)` for O(N) partial selection.",
            )
            return

    # Wave 2 Rule 9: Polars .map_elements(...) UDF exiting Rust/SIMD to Python GIL
    if v.has_import("polars") and attr == "map_elements":
        v.add(
            rule="py-polars-map-elements-udf",
            severity="high",
            score=84,
            node=node,
            message="Polars `.map_elements(...)` exits the Rust/SIMD engine into the Python GIL row-by-row (10-100x slower).",
            fix="Rewrite using native Polars expressions (`pl.col(...)`, `pl.when(...).then(...)`, `.str.*`, `.dt.*`).",
        )
        return

    # Loop-scoped Wave 2 rules below
    if v.loop_depth == 0:
        return

    # Wave 2 Rule 5: pd.DataFrame(...) / pd.Series(...) constructed inside a loop
    if v.has_import("pandas") and dotted in {"pd.DataFrame", "pandas.DataFrame", "pd.Series", "pandas.Series"}:
        v.add(
            rule="py-pandas-dataframe-construct-in-loop",
            severity="high",
            score=80,
            node=node,
            message=f"Constructing `{dotted}(...)` inside a loop pays DataFrame/BlockManager initialization overhead on every iteration.",
            fix="Accumulate plain Python dicts/lists in the loop and build one DataFrame/Series after the loop.",
        )
        return

    # Wave 2 Rule 7b: pd.merge(...) / df.merge(...) inside a loop
    if v.has_import("pandas") and (
        dotted in {"pd.merge", "pandas.merge"}
        or (attr == "merge" and isinstance(recv, ast.Name) and v.is_known_df(recv.id))
    ):
        v.add(
            rule="py-pandas-merge-in-loop",
            severity="critical",
            score=90,
            node=node,
            message=f"Calling `{dotted or 'df.merge'}(...)` inside a loop repeatedly builds join hash tables and copies DataFrames (O(N^2)).",
            fix="Concatenate or index lookup tables once and perform a single vectorized merge outside the loop.",
        )
        return

    # Wave 2 Rule 8: Polars LazyFrame .collect() inside a loop
    if v.has_import("polars") and attr == "collect" and not node.args:
        v.add(
            rule="py-polars-collect-in-loop",
            severity="high",
            score=86,
            node=node,
            message="Calling Polars `.collect()` inside a loop triggers full query optimization and eager materialization on every iteration.",
            fix="Build LazyFrame plans across the loop and call `pl.concat(lazy_frames).collect()` (or `pl.collect_all(...)`) once.",
        )
        return

    # Wave 2 Rule 13: scipy.sparse.vstack / hstack / bmat inside a loop
    if v.has_import("scipy") and attr in _SPARSE_STACK_FUNCS and (
        "sparse" in dotted or (isinstance(recv, ast.Name) and recv.id in {"sp", "sparse", "sps"})
    ):
        v.add(
            rule="py-scipy-sparse-stack-in-loop",
            severity="critical",
            score=90,
            node=node,
            message=f"Calling `{dotted}(...)` inside a loop reallocates and copies CSR/CSC sparse index buffers on every iteration (O(N^2)).",
            fix="Collect sparse blocks in a Python `list` and call `scipy.sparse.vstack(blocks)` once after the loop.",
        )
        return
