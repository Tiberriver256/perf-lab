"""Data science AST rules (8 rules): Pandas, NumPy, and PyTorch performance anti-patterns."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .ast_analyzer import UnifiedPerfAstVisitor

_NP_CONCAT_FUNCS = frozenset({"append", "concatenate", "vstack", "hstack", "dstack", "column_stack", "row_stack", "stack"})
_EVAL_FN_HINTS = ("eval", "evaluate", "validate", "val_", "infer", "inference", "predict", "score", "benchmark")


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


def check_data_science_assign(v: UnifiedPerfAstVisitor, node: ast.Assign) -> None:
    if v.is_cold or not v.has_import("pandas"):
        return
    # Rule 29: Chained DataFrame indexing `df[cond][col] = ...`
    for target in node.targets:
        if (
            isinstance(target, ast.Subscript)
            and isinstance(target.value, ast.Subscript)
            and isinstance(target.value.value, ast.Name)
            and (v.is_known_df(target.value.value.id) or target.value.value.id in {"df", "data", "frame"})
            and isinstance(target.slice, ast.Constant)
            and isinstance(target.slice.value, str)
        ):
            v.add(
                rule="py-pandas-chained-indexing",
                severity="medium",
                score=76,
                node=node,
                message=f"Chained DataFrame assignment `{target.value.value.id}[...][...] = ...` allocates an intermediate copy and triggers Copy-on-Write / SettingWithCopy bugs.",
                fix=f"Use single-pass `.loc`: `{target.value.value.id}.loc[mask, {target.slice.value!r}] = ...`.",
            )


def check_data_science_func(v: UnifiedPerfAstVisitor, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
    if not v.has_import("torch"):
        return
    # Rule 28: Model eval/inference function calling model.eval() without torch.no_grad() or torch.inference_mode()
    # Skip if function has @torch.no_grad() or @torch.inference_mode() decorator
    for dec in node.decorator_list:
        dec_name = _dotted(dec.func if isinstance(dec, ast.Call) else dec)
        if "no_grad" in dec_name or "inference_mode" in dec_name:
            return

    fn_low = node.name.lower()
    is_eval_named = any(hint in fn_low for hint in _EVAL_FN_HINTS)

    has_model_eval = False
    has_no_grad_ctx = False
    model_names: set[str] = set()

    for child in ast.walk(node):
        if isinstance(child, ast.Call) and isinstance(child.func, ast.Attribute) and child.func.attr == "eval" and not child.args:
            has_model_eval = True
            if isinstance(child.func.value, ast.Name):
                model_names.add(child.func.value.id)
        if isinstance(child, (ast.With, ast.AsyncWith)):
            for item in child.items:
                ctx_name = _dotted(item.context_expr.func if isinstance(item.context_expr, ast.Call) else item.context_expr)
                if "no_grad" in ctx_name or "inference_mode" in ctx_name or "set_grad_enabled" in ctx_name:
                    has_no_grad_ctx = True

    if has_model_eval and not has_no_grad_ctx and (is_eval_named or model_names):
        # Verify the model is actually invoked in this function
        for child in ast.walk(node):
            if (
                isinstance(child, ast.Call)
                and isinstance(child.func, ast.Name)
                and child.func.id in model_names
                and child.args
            ):
                v.add(
                    rule="py-torch-missing-no-grad-in-eval",
                    severity="high",
                    score=88,
                    node=child,
                    message=f"Invoking `{child.func.id}(...)` after `.eval()` without `torch.inference_mode()` or `torch.no_grad()` builds full autograd activation graphs during evaluation.",
                    fix="Wrap evaluation forward passes in `with torch.inference_mode():` (or `@torch.inference_mode()`).",
                )
                return


def check_data_science_call(v: UnifiedPerfAstVisitor, node: ast.Call) -> None:
    if v.is_cold:
        return

    # Rule 30: Python built-in sum()/min()/max() on a known NumPy/Torch array
    if (
        isinstance(node.func, ast.Name)
        and node.func.id in {"sum", "min", "max"}
        and len(node.args) == 1
        and isinstance(node.args[0], ast.Name)
        and v.is_known_np_or_tensor(node.args[0].id)
    ):
        fn_name = node.func.id
        arr_name = node.args[0].id
        v.add(
            rule="py-numpy-sum-python-builtin-on-array",
            severity="high" if v.loop_depth > 0 else "medium",
            score=82 if v.loop_depth > 0 else 72,
            node=node,
            message=f"Built-in `{fn_name}({arr_name})` iterates element-by-element in Python instead of using vectorized C/SIMD reductions.",
            fix=f"Use `{arr_name}.{fn_name}()` (or `np.{fn_name}({arr_name})`).",
        )
        return

    if not isinstance(node.func, ast.Attribute):
        return

    attr = node.func.attr
    recv = node.func.value
    dotted = _dotted(node.func)

    # Rule 23: df.iterrows()
    if attr == "iterrows" and not node.args and v.has_import("pandas"):
        v.add(
            rule="py-pandas-iterrows-in-code",
            severity="critical",
            score=92,
            node=node,
            message="`DataFrame.iterrows()` constructs a new `pandas.Series` per row (100x–1000x slower than vectorized operations).",
            fix="Use vectorized column/NumPy operations, or `df.itertuples(index=False)` / `zip(df['a'], df['b'])` when row iteration is unavoidable.",
        )
        return

    # Rule 24: pd.concat(...) (self-accumulating) or df.append(...) inside a loop
    if v.loop_depth > 0 and v.has_import("pandas"):
        if attr == "append" and isinstance(recv, ast.Name) and v.is_known_df(recv.id):
            v.add(
                rule="py-pandas-concat-in-loop",
                severity="critical",
                score=94,
                node=node,
                message="Calling `df.append(...)` inside a loop reallocates and copies the entire DataFrame on every iteration (O(N^2)).",
                fix="Append DataFrames/dicts to a Python `list` inside the loop and call `pd.concat(frames, ignore_index=True)` once after the loop.",
            )
            return
        if dotted in {"pd.concat", "pandas.concat"} and v.is_self_accumulating_call(node):
            v.add(
                rule="py-pandas-concat-in-loop",
                severity="critical",
                score=94,
                node=node,
                message=f"Re-accumulating `{dotted}([acc, ...])` inside a loop reallocates and copies the entire DataFrame on every iteration (O(N^2)).",
                fix="Append DataFrames to a Python `list` inside the loop and call `pd.concat(frames, ignore_index=True)` once after the loop.",
            )
            return

    # Rule 25: df.apply(..., axis=1 / axis="columns")
    if attr == "apply" and v.has_import("pandas"):
        is_row_axis = any(
            kw.arg == "axis"
            and isinstance(kw.value, ast.Constant)
            and kw.value.value in {1, "columns"}
            for kw in node.keywords
        )
        if is_row_axis:
            v.add(
                rule="py-pandas-apply-axis-one",
                severity="high",
                score=84,
                node=node,
                message="`DataFrame.apply(..., axis=1)` invokes a Python function once per row with Series boxing overhead.",
                fix="Replace with vectorized Pandas/NumPy column arithmetic (`np.where`, `np.select`, string `.str.*` methods).",
            )
            return

    # Rule 26: np.append or self-accumulating np.concatenate/vstack/hstack inside a loop
    if v.loop_depth > 0 and v.has_import("numpy"):
        if isinstance(recv, ast.Name) and recv.id in {"np", "numpy"} and attr in _NP_CONCAT_FUNCS:
            if v.is_self_accumulating_call(node):
                v.add(
                    rule="py-numpy-append-or-concat-in-loop",
                    severity="critical",
                    score=94,
                    node=node,
                    message=f"`{recv.id}.{attr}(...)` re-accumulates into a loop-carried array on every iteration, reallocating and copying all accumulated elements (O(N^2)).",
                    fix="Collect arrays/elements in a Python `list` and call `np.concatenate(...)` once after the loop, or preallocate with `np.empty(...)`.",
                )
                return
            if v.is_subscript_assign_target():
                v.add(
                    rule="py-numpy-append-or-concat-in-loop",
                    severity="low",
                    score=54,
                    node=node,
                    message=f"`{recv.id}.{attr}(...)` inside a loop allocates a temporary array on every iteration before copying into a slice (linear per-iteration allocation, not O(N^2)).",
                    fix="Mutate the slice in-place or reuse a preallocated scratch buffer outside the loop to avoid per-iteration temporary allocations.",
                )
                return
            if attr == "append":
                v.add(
                    rule="py-numpy-append-or-concat-in-loop",
                    severity="low",
                    score=54,
                    node=node,
                    message=f"`{recv.id}.append(...)` inside a loop allocates and copies a fresh temporary array on every iteration.",
                    fix="Preallocate the output array or collect elements in a Python `list` before converting to NumPy.",
                )
                return

    # Rule 27: PyTorch GPU-CPU sync (.item() / .cpu() / .numpy() / torch.cuda.synchronize()) inside a loop
    if v.loop_depth > 0 and v.has_import("torch"):
        if dotted == "torch.cuda.synchronize":
            v.add(
                rule="py-torch-cuda-sync-in-loop",
                severity="high",
                score=86,
                node=node,
                message="`torch.cuda.synchronize()` inside a loop stalls the host-to-GPU command queue on every iteration.",
                fix="Remove per-step synchronization or synchronize only at epoch/logging boundaries.",
            )
            return
        if attr in {"item", "cpu", "numpy"} and not node.args:
            recv_low = _dotted(recv).lower()
            if (
                (isinstance(recv, ast.Name) and v.is_known_tensor(recv.id))
                or any(k in recv_low for k in ("loss", "tensor", "logit", "grad", "output", "pred", "metric"))
            ):
                v.add(
                    rule="py-torch-cuda-sync-in-loop",
                    severity="high",
                    score=84,
                    node=node,
                    message=f"Calling `.{attr}()` on a tensor inside a loop forces a blocking GPU-to-CPU synchronization every step.",
                    fix="Accumulate scalar metrics on-device (`running_loss += loss.detach()`) and call `.item()` once after the loop.",
                )
