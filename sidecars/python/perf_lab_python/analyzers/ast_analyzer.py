"""Single-pass parallel Python AST performance analyzer."""

from __future__ import annotations

import ast
import os
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass, field

from ..models import Finding, PathFilters
from ..rule_catalog import AST_TOOL
from ..suppression import SuppressionMap
from .ast_async_io_rules import (
    check_async_io_assign,
    check_async_io_call,
    check_async_io_expr,
    check_async_io_for,
)
from .ast_core_rules import (
    check_core_assign,
    check_core_aug_assign,
    check_core_call,
    check_core_compare,
    check_core_comprehension,
    check_core_for,
    check_core_import,
    check_core_subscript,
)
from .ast_data_science_rules import (
    check_data_science_assign,
    check_data_science_call,
    check_data_science_func,
)
from .ast_web_orm_rules import (
    check_web_orm_call,
    check_web_orm_compare,
    check_web_orm_subscript,
)
from .ast_wave1_rules import (
    check_wave1_await,
    check_wave1_call,
    check_wave1_compare,
    check_wave1_loop_body,
)
from .ast_wave2_ds_rules import (
    check_wave2_assign,
    check_wave2_binop,
    check_wave2_call,
)
from .ast_wave3_systems_rules import (
    check_wave3_assign,
    check_wave3_aug_assign,
    check_wave3_boolop,
    check_wave3_call,
    check_wave3_compare,
    check_wave3_for,
    check_wave3_func,
    check_wave3_subscript,
    check_wave3_with,
)
from .ast_wave4_6_rules import (
    check_wave4_6_assign,
    check_wave4_6_call,
    check_wave4_6_for,
    check_wave4_6_module,
)
from .ast_wave7_9_rules import (
    check_wave7_9_call,
    check_wave7_9_compare,
    check_wave7_9_comprehension,
    check_wave7_9_loop_body,
)
from .ast_wave10_12_rules import (
    check_wave10_12_assign,
    check_wave10_12_call,
    check_wave10_12_if,
    check_wave10_12_subscript,
)
from .ast_wave13_15_rules import (
    check_wave13_15_async_with,
    check_wave13_15_await,
    check_wave13_15_call,
    check_wave13_15_for,
)
from .ast_wave16_18_rules import (
    check_wave16_18_call,
    check_wave16_18_comprehension,
    check_wave16_18_subscript,
)
from .ast_escalation_r1_rules import (
    check_r1_call,
    check_r1_compare,
    check_r1_comprehension,
    check_r1_for,
    check_r1_if,
    check_r1_while,
)
from .ast_escalation_r2_rules import (
    check_r2_assign,
    check_r2_call,
    check_r2_comprehension,
    check_r2_delete,
    check_r2_expr,
    check_r2_func,
    check_r2_loop_body,
    check_r2_subscript,
)
from .ast_escalation_r3_rules import (
    check_r3_assign,
    check_r3_aug_assign,
    check_r3_boolop,
    check_r3_call,
    check_r3_comprehension,
    check_r3_func,
    check_r3_subscript,
)
from .ast_escalation_r4_rules import (
    check_r4_boolop,
    check_r4_call,
    check_r4_delete,
    check_r4_func,
    check_r4_subscript,
)
from .ast_escalation_r5_rules import (
    check_r5_call,
    check_r5_func,
    check_r5_subscript,
)


@dataclass(slots=True)
class ScopeContext:
    name: str
    fn_node: ast.AST | None = None
    str_vars: set[str] = field(default_factory=set)
    non_str_vars: set[str] = field(default_factory=set)
    bytes_vars: set[str] = field(default_factory=set)
    bytearray_vars: set[str] = field(default_factory=set)
    list_vars: set[str] = field(default_factory=set)
    dict_vars: set[str] = field(default_factory=set)
    set_vars: set[str] = field(default_factory=set)
    df_vars: set[str] = field(default_factory=set)
    np_vars: set[str] = field(default_factory=set)
    tensor_vars: set[str] = field(default_factory=set)
    var_decl_loop_depth: dict[str, int] = field(default_factory=dict)
    uncond_var_decl_loop_depth: dict[str, int] = field(default_factory=dict)
    reported_str_concat_vars: set[str] = field(default_factory=set)
    reported_bytes_concat_vars: set[str] = field(default_factory=set)


def _constant_int(node: ast.AST) -> int | None:
    if isinstance(node, ast.Constant) and type(node.value) is int:
        return node.value
    if (
        isinstance(node, ast.UnaryOp)
        and isinstance(node.op, ast.USub)
        and isinstance(node.operand, ast.Constant)
        and type(node.operand.value) is int
    ):
        return -node.operand.value
    return None


def _constant_for_trip_count(iter_node: ast.AST) -> int | None:
    """Returns exact iteration count for constant-bounded `for` iterables, or None if unbounded."""
    if (
        isinstance(iter_node, ast.Call)
        and isinstance(iter_node.func, ast.Name)
        and iter_node.func.id == "range"
        and not iter_node.keywords
        and 1 <= len(iter_node.args) <= 3
    ):
        vals = [_constant_int(arg) for arg in iter_node.args]
        if all(v is not None for v in vals):
            if len(vals) == 3 and vals[2] == 0:
                return None
            return len(range(*vals))  # type: ignore[arg-type]
        return None
    if isinstance(iter_node, (ast.Tuple, ast.List, ast.Set)):
        if any(isinstance(elt, ast.Starred) for elt in iter_node.elts):
            return None
        return len(iter_node.elts)
    if isinstance(iter_node, ast.Constant) and isinstance(iter_node.value, str):
        return len(iter_node.value)
    return None


def _dotted_target(node: ast.AST) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    parts: list[str] = []
    cur: ast.AST = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name) and parts:
        parts.append(cur.id)
        parts.reverse()
        return ".".join(parts)
    return None


def _iter_target_names(target: ast.AST) -> list[str]:
    names: list[str] = []
    for sub in ast.walk(target):
        if isinstance(sub, ast.Name) and isinstance(sub.ctx, ast.Store):
            names.append(sub.id)
    return names


class UnifiedPerfAstVisitor(ast.NodeVisitor):
    """Single-pass AST walker tracking scopes, types, imports, loop depth, async context, and cold branches."""

    def __init__(self, rel_path: str, suppressions: SuppressionMap) -> None:
        self.rel_path = rel_path
        self.suppressions = suppressions
        self.findings: list[Finding] = []
        self.imports: set[str] = set()
        self.imported_from: dict[str, set[str]] = {}
        self.class_stack: list[str] = []
        self.scope_stack: list[ScopeContext] = [ScopeContext(name="<module>")]
        self.loop_depth: int = 0
        self.async_fn_depth: int = 0
        self.cold_depth: int = 0
        self._branch_depth: int = 0
        self._loop_trip_bounds: list[int | None] = []
        self.active_loop_vars: set[str] = set()
        self.active_range_loop_vars: set[str] = set()
        self._assign_target_stack: list[set[str]] = []
        self._assign_subscript_target_stack: list[bool] = []

    @property
    def max_loop_iterations(self) -> int | None:
        """Product of enclosing constant loop trip counts, or None if any enclosing loop is unbounded."""
        if not self._loop_trip_bounds:
            return 0
        total = 1
        for bound in self._loop_trip_bounds:
            if bound is None:
                return None
            total *= bound
        return total

    def is_self_accumulating_call(self, call_node: ast.Call) -> bool:
        """True when an enclosing loop-carried Assign target (Name or Attribute, not a slice/loop var) also appears in `call_node` arguments."""
        if not self._assign_target_stack:
            return False
        targets = self._assign_target_stack[-1]
        if not targets:
            return False
        arg_nodes = list(call_node.args) + [kw.value for kw in call_node.keywords]
        for arg in arg_nodes:
            for sub in ast.walk(arg):
                if isinstance(sub, ast.Name) and sub.id in targets:
                    return True
                if isinstance(sub, ast.Attribute):
                    dotted = _dotted_target(sub)
                    if dotted and dotted in targets:
                        return True
        return False

    def is_subscript_assign_target(self) -> bool:
        """True when the enclosing Assign writes into a subscript/slice target (e.g. `block[:] = ...`)."""
        return bool(self._assign_subscript_target_stack and self._assign_subscript_target_stack[-1])

    @property
    def current_scope(self) -> ScopeContext:
        return self.scope_stack[-1]

    @property
    def is_cold(self) -> bool:
        return self.cold_depth > 0

    @property
    def current_fn(self) -> str:
        fn = self.scope_stack[-1].name
        if self.class_stack:
            return f"{'.'.join(self.class_stack)}.{fn}"
        return fn

    def has_import(self, root_module: str) -> bool:
        return root_module in self.imports

    def is_imported_from(self, symbol: str, root_module: str) -> bool:
        mods = self.imported_from.get(symbol)
        return bool(mods and root_module in mods)

    def is_known_str(self, name: str) -> bool:
        for sc in reversed(self.scope_stack):
            if name in sc.str_vars:
                return True
            if name in sc.non_str_vars:
                return False
        return False

    def is_known_list(self, name: str) -> bool:
        for sc in reversed(self.scope_stack):
            if name in sc.list_vars:
                return True
            if name in sc.dict_vars or name in sc.set_vars:
                return False
        return False

    def is_known_dict(self, name: str) -> bool:
        for sc in reversed(self.scope_stack):
            if name in sc.dict_vars:
                return True
        return False

    def is_known_set(self, name: str) -> bool:
        for sc in reversed(self.scope_stack):
            if name in sc.set_vars:
                return True
        return False

    def is_known_bytearray_or_mutated(self, name: str) -> bool:
        for sc in reversed(self.scope_stack):
            if name in sc.bytearray_vars or name in sc.list_vars:
                return True
        return False

    def is_known_bytes(self, name: str) -> bool:
        for sc in reversed(self.scope_stack):
            if name in sc.bytes_vars:
                return True
            if name in sc.bytearray_vars or name in sc.str_vars:
                return False
        return False

    def is_known_bytearray(self, name: str) -> bool:
        for sc in reversed(self.scope_stack):
            if name in sc.bytearray_vars:
                return True
        return False

    def is_known_non_list(self, name: str) -> bool:
        for sc in reversed(self.scope_stack):
            if name in sc.dict_vars or name in sc.set_vars or name in sc.str_vars:
                return True
        return False

    def is_known_df(self, name: str) -> bool:
        for sc in reversed(self.scope_stack):
            if name in sc.df_vars:
                return True
        return False

    def is_known_tensor(self, name: str) -> bool:
        for sc in reversed(self.scope_stack):
            if name in sc.tensor_vars:
                return True
        return False

    def is_known_np_or_tensor(self, name: str) -> bool:
        for sc in reversed(self.scope_stack):
            if name in sc.np_vars or name in sc.tensor_vars:
                return True
        return False

    def add(self, rule: str, severity: str, score: int, node: ast.AST, message: str, fix: str) -> None:
        line = getattr(node, "lineno", 1) or 1
        if self.suppressions.is_suppressed(rule, line):
            return
        self.findings.append(
            Finding(
                tool=AST_TOOL,
                rule=rule,
                severity=severity,
                score=score,
                file=self.rel_path,
                line=line,
                fn=self.current_fn,
                message=message,
                fix=fix,
            )
        )

    def _record_type_from_annotation(self, scope: ScopeContext, name: str, ann: ast.AST | None) -> None:
        if ann is None:
            return
        text = ast.unparse(ann) if hasattr(ast, "unparse") else ""
        if text in {"str", "Optional[str]", "str | None"}:
            scope.str_vars.add(name)
        elif text in {"bytes", "Optional[bytes]", "bytes | None"}:
            scope.bytes_vars.add(name)
            scope.non_str_vars.add(name)
        elif text in {"bytearray", "Optional[bytearray]", "bytearray | None"}:
            scope.bytearray_vars.add(name)
            scope.non_str_vars.add(name)
        elif text in {"int", "float", "bool"}:
            scope.non_str_vars.add(name)
        elif text.startswith(("list[", "List[")) or text in {"list", "List"}:
            scope.list_vars.add(name)
            scope.non_str_vars.add(name)
        elif text.startswith(("dict[", "Dict[", "Mapping[", "MutableMapping[")) or text in {"dict", "Dict"}:
            scope.dict_vars.add(name)
            scope.non_str_vars.add(name)
        elif text.startswith(("set[", "Set[", "frozenset[", "FrozenSet[")) or text in {"set", "Set", "frozenset"}:
            scope.set_vars.add(name)
            scope.non_str_vars.add(name)
        elif "DataFrame" in text:
            scope.df_vars.add(name)
            scope.non_str_vars.add(name)
        elif "ndarray" in text:
            scope.np_vars.add(name)
            scope.non_str_vars.add(name)
        elif "Tensor" in text:
            scope.tensor_vars.add(name)
            scope.non_str_vars.add(name)

    def _record_type_from_value(self, scope: ScopeContext, name: str, value: ast.AST | None) -> None:
        if value is None:
            return
        scope.var_decl_loop_depth.setdefault(name, self.loop_depth)
        if isinstance(value, (ast.JoinedStr,)) or (isinstance(value, ast.Constant) and isinstance(value.value, str)):
            scope.str_vars.add(name)
        elif isinstance(value, ast.Constant) and isinstance(value.value, bytes):
            scope.bytes_vars.add(name)
            scope.non_str_vars.add(name)
        elif isinstance(value, ast.Constant) and isinstance(value.value, (int, float, bool)):
            scope.non_str_vars.add(name)
        elif isinstance(value, (ast.List, ast.ListComp)):
            scope.list_vars.add(name)
            scope.non_str_vars.add(name)
        elif isinstance(value, (ast.Dict, ast.DictComp)):
            scope.dict_vars.add(name)
            scope.non_str_vars.add(name)
        elif isinstance(value, (ast.Set, ast.SetComp)):
            scope.set_vars.add(name)
            scope.non_str_vars.add(name)
        elif isinstance(value, ast.Call):
            if isinstance(value.func, ast.Name):
                fn = value.func.id
                if fn == "list":
                    scope.list_vars.add(name)
                    scope.non_str_vars.add(name)
                elif fn == "dict":
                    scope.dict_vars.add(name)
                    scope.non_str_vars.add(name)
                elif fn in {"set", "frozenset", "range"}:
                    scope.set_vars.add(name)
                    scope.non_str_vars.add(name)
                elif fn == "str":
                    scope.str_vars.add(name)
                elif fn == "bytes":
                    scope.bytes_vars.add(name)
                    scope.non_str_vars.add(name)
                elif fn == "bytearray":
                    scope.bytearray_vars.add(name)
                    scope.non_str_vars.add(name)
                elif fn in {"int", "float", "bool"}:
                    scope.non_str_vars.add(name)
            elif isinstance(value.func, ast.Attribute):
                attr = value.func.attr
                recv = value.func.value
                if attr in {
                    "read_text",
                    "decode",
                    "strip",
                    "lstrip",
                    "rstrip",
                    "lower",
                    "upper",
                    "replace",
                    "join",
                    "format",
                }:
                    scope.str_vars.add(name)
                elif isinstance(recv, ast.Name) and recv.id in {"pd", "pandas"} and attr in {
                    "DataFrame",
                    "read_csv",
                    "read_parquet",
                    "read_json",
                    "read_sql",
                    "read_excel",
                    "concat",
                    "merge",
                }:
                    scope.df_vars.add(name)
                    scope.non_str_vars.add(name)
                elif isinstance(recv, ast.Name) and recv.id in {"np", "numpy"} and attr in {
                    "array",
                    "zeros",
                    "ones",
                    "empty",
                    "arange",
                    "linspace",
                    "full",
                    "asarray",
                }:
                    is_object_dtype = any(
                        kw.arg == "dtype"
                        and (
                            (isinstance(kw.value, ast.Name) and kw.value.id == "object")
                            or (isinstance(kw.value, ast.Constant) and kw.value.value in {"object", "O"})
                        )
                        for kw in value.keywords
                    )
                    if not is_object_dtype:
                        scope.np_vars.add(name)
                    scope.non_str_vars.add(name)
                elif isinstance(recv, ast.Name) and recv.id == "torch" and attr in {
                    "tensor",
                    "zeros",
                    "ones",
                    "empty",
                    "randn",
                    "rand",
                    "arange",
                    "from_numpy",
                }:
                    scope.tensor_vars.add(name)
                    scope.non_str_vars.add(name)

    def visit_Import(self, node: ast.Import) -> None:
        for alias in node.names:
            root = alias.name.split(".")[0]
            self.imports.add(root)
            if alias.asname:
                self.imported_from.setdefault(alias.asname, set()).add(root)
        check_core_import(self, node)

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        if node.module:
            root = node.module.split(".")[0]
            self.imports.add(root)
            for alias in node.names:
                local = alias.asname or alias.name
                self.imported_from.setdefault(local, set()).add(root)
        check_core_import(self, node)

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        self.class_stack.append(node.name)
        saved_loop = self.loop_depth
        saved_bounds = self._loop_trip_bounds
        saved_branch = self._branch_depth
        self.loop_depth = 0
        self._loop_trip_bounds = []
        self._branch_depth = 0
        self.generic_visit(node)
        self.loop_depth = saved_loop
        self._loop_trip_bounds = saved_bounds
        self._branch_depth = saved_branch
        self.class_stack.pop()

    def _visit_function(self, node: ast.FunctionDef | ast.AsyncFunctionDef, is_async: bool) -> None:
        scope = ScopeContext(name=node.name, fn_node=node)
        all_args = list(node.args.posonlyargs) + list(node.args.args) + list(node.args.kwonlyargs)
        for arg in all_args:
            scope.var_decl_loop_depth[arg.arg] = 0
            scope.uncond_var_decl_loop_depth[arg.arg] = 0
            self._record_type_from_annotation(scope, arg.arg, arg.annotation)

        self.scope_stack.append(scope)
        saved_loop = self.loop_depth
        saved_bounds = self._loop_trip_bounds
        saved_branch = self._branch_depth
        self.loop_depth = 0
        self._loop_trip_bounds = []
        self._branch_depth = 0
        if is_async:
            self.async_fn_depth += 1

        check_data_science_func(self, node)
        check_wave3_func(self, node)
        check_r2_func(self, node)
        check_r3_func(self, node)
        check_r4_func(self, node)
        check_r5_func(self, node)
        self.generic_visit(node)

        if is_async:
            self.async_fn_depth -= 1
        self.loop_depth = saved_loop
        self._loop_trip_bounds = saved_bounds
        self._branch_depth = saved_branch
        self.scope_stack.pop()

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self._visit_function(node, is_async=False)

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        self._visit_function(node, is_async=True)

    def visit_Lambda(self, node: ast.Lambda) -> None:
        saved_loop = self.loop_depth
        saved_bounds = self._loop_trip_bounds
        saved_async = self.async_fn_depth
        saved_branch = self._branch_depth
        self.loop_depth = 0
        self._loop_trip_bounds = []
        self.async_fn_depth = 0
        self._branch_depth = 0
        self.generic_visit(node)
        self.loop_depth = saved_loop
        self._loop_trip_bounds = saved_bounds
        self.async_fn_depth = saved_async
        self._branch_depth = saved_branch

    def visit_If(self, node: ast.If) -> None:
        # Skip `if TYPE_CHECKING:` blocks completely (typing-only, never runs at runtime)
        if (isinstance(node.test, ast.Name) and node.test.id == "TYPE_CHECKING") or (
            isinstance(node.test, ast.Attribute) and node.test.attr == "TYPE_CHECKING"
        ):
            return
        # Treat `if __name__ == "__main__":` as cold CLI/script entrypoint
        if (
            isinstance(node.test, ast.Compare)
            and isinstance(node.test.left, ast.Name)
            and node.test.left.id == "__name__"
        ):
            self.cold_depth += 1
            self.generic_visit(node)
            self.cold_depth -= 1
            return
        check_wave10_12_if(self, node)
        check_r1_if(self, node)
        self.visit(node.test)
        self._branch_depth += 1
        try:
            for stmt in node.body:
                self.visit(stmt)
            for stmt in node.orelse:
                self.visit(stmt)
        finally:
            self._branch_depth -= 1

    def visit_ExceptHandler(self, node: ast.ExceptHandler) -> None:
        self.cold_depth += 1
        self.generic_visit(node)
        self.cold_depth -= 1

    def visit_Raise(self, node: ast.Raise) -> None:
        self.cold_depth += 1
        self.generic_visit(node)
        self.cold_depth -= 1

    def visit_With(self, node: ast.With) -> None:
        check_wave3_with(self, node)
        self.generic_visit(node)

    def visit_AsyncWith(self, node: ast.AsyncWith) -> None:
        check_wave13_15_async_with(self, node)
        self.generic_visit(node)

    def visit_BoolOp(self, node: ast.BoolOp) -> None:
        check_wave3_boolop(self, node)
        check_r3_boolop(self, node)
        check_r4_boolop(self, node)
        self.generic_visit(node)

    def visit_Delete(self, node: ast.Delete) -> None:
        check_r2_delete(self, node)
        check_r4_delete(self, node)
        self.generic_visit(node)

    def visit_For(self, node: ast.For) -> None:
        self.visit(node.iter)
        check_core_for(self, node)
        check_async_io_for(self, node)
        check_wave1_loop_body(self, node)
        check_wave3_for(self, node)
        check_wave4_6_for(self, node)
        check_wave7_9_loop_body(self, node)
        check_wave13_15_for(self, node)
        check_r1_for(self, node)
        check_r2_loop_body(self, node)
        added_vars: list[str] = []
        added_range_vars: list[str] = []
        is_range_iter = (
            isinstance(node.iter, ast.Call)
            and isinstance(node.iter.func, ast.Name)
            and node.iter.func.id == "range"
        )
        for var_name in _iter_target_names(node.target):
            if var_name not in self.active_loop_vars:
                self.active_loop_vars.add(var_name)
                added_vars.append(var_name)
        if isinstance(node.target, ast.Name):
            if is_range_iter and node.target.id not in self.active_range_loop_vars:
                self.active_range_loop_vars.add(node.target.id)
                added_range_vars.append(node.target.id)
        self.loop_depth += 1
        self._loop_trip_bounds.append(_constant_for_trip_count(node.iter))
        try:
            for stmt in node.body:
                self.visit(stmt)
        finally:
            self._loop_trip_bounds.pop()
            self.loop_depth -= 1
            for var in added_vars:
                self.active_loop_vars.discard(var)
            for var in added_range_vars:
                self.active_range_loop_vars.discard(var)
        for stmt in node.orelse:
            self.visit(stmt)

    def visit_AsyncFor(self, node: ast.AsyncFor) -> None:
        self.visit(node.iter)
        check_core_for(self, node)
        check_async_io_for(self, node)
        check_wave1_loop_body(self, node)
        check_wave3_for(self, node)
        check_wave4_6_for(self, node)
        check_wave7_9_loop_body(self, node)
        check_wave13_15_for(self, node)
        check_r1_for(self, node)
        check_r2_loop_body(self, node)
        added_vars: list[str] = []
        for var_name in _iter_target_names(node.target):
            if var_name not in self.active_loop_vars:
                self.active_loop_vars.add(var_name)
                added_vars.append(var_name)
        self.loop_depth += 1
        self._loop_trip_bounds.append(None)
        try:
            for stmt in node.body:
                self.visit(stmt)
        finally:
            self._loop_trip_bounds.pop()
            self.loop_depth -= 1
            for var in added_vars:
                self.active_loop_vars.discard(var)
        for stmt in node.orelse:
            self.visit(stmt)

    def visit_While(self, node: ast.While) -> None:
        self.visit(node.test)
        check_wave1_loop_body(self, node)
        check_wave7_9_loop_body(self, node)
        check_r1_while(self, node)
        check_r2_loop_body(self, node)
        self.loop_depth += 1
        self._loop_trip_bounds.append(None)
        try:
            for stmt in node.body:
                self.visit(stmt)
        finally:
            self._loop_trip_bounds.pop()
            self.loop_depth -= 1
        for stmt in node.orelse:
            self.visit(stmt)

    def visit_Assign(self, node: ast.Assign) -> None:
        target_names: set[str] = set()
        has_subscript_target = False
        scope = self.current_scope
        for target in node.targets:
            if isinstance(target, ast.Name):
                prior_uncond_depth = scope.uncond_var_decl_loop_depth.get(target.id)
                if (
                    target.id not in self.active_loop_vars
                    and (prior_uncond_depth is None or prior_uncond_depth < self.loop_depth)
                ):
                    target_names.add(target.id)
                if self._branch_depth == 0:
                    scope.uncond_var_decl_loop_depth.setdefault(target.id, self.loop_depth)
                self._record_type_from_value(scope, target.id, node.value)
            elif isinstance(target, ast.Attribute):
                dotted = _dotted_target(target)
                if dotted:
                    target_names.add(dotted)
            elif isinstance(target, ast.Subscript):
                has_subscript_target = True
        check_core_assign(self, node)
        check_async_io_assign(self, node)
        check_data_science_assign(self, node)
        check_wave2_assign(self, node)
        check_wave3_assign(self, node)
        check_wave4_6_assign(self, node)
        check_wave10_12_assign(self, node)
        check_r2_assign(self, node)
        check_r3_assign(self, node)
        self._assign_target_stack.append(target_names)
        self._assign_subscript_target_stack.append(has_subscript_target)
        try:
            self.generic_visit(node)
        finally:
            self._assign_target_stack.pop()
            self._assign_subscript_target_stack.pop()

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        target_names: set[str] = set()
        has_subscript_target = False
        scope = self.current_scope
        if isinstance(node.target, ast.Name):
            prior_uncond_depth = scope.uncond_var_decl_loop_depth.get(node.target.id)
            if (
                node.target.id not in self.active_loop_vars
                and (prior_uncond_depth is None or prior_uncond_depth < self.loop_depth)
            ):
                target_names.add(node.target.id)
            if self._branch_depth == 0:
                scope.uncond_var_decl_loop_depth.setdefault(node.target.id, self.loop_depth)
            self._record_type_from_annotation(scope, node.target.id, node.annotation)
            self._record_type_from_value(scope, node.target.id, node.value)
        elif isinstance(node.target, ast.Attribute):
            dotted = _dotted_target(node.target)
            if dotted:
                target_names.add(dotted)
        elif isinstance(node.target, ast.Subscript):
            has_subscript_target = True
        self._assign_target_stack.append(target_names)
        self._assign_subscript_target_stack.append(has_subscript_target)
        try:
            self.generic_visit(node)
        finally:
            self._assign_target_stack.pop()
            self._assign_subscript_target_stack.pop()

    def visit_AugAssign(self, node: ast.AugAssign) -> None:
        check_core_aug_assign(self, node)
        check_wave3_aug_assign(self, node)
        check_r3_aug_assign(self, node)
        self.generic_visit(node)

    def visit_BinOp(self, node: ast.BinOp) -> None:
        check_wave2_binop(self, node)
        self.generic_visit(node)

    def visit_Expr(self, node: ast.Expr) -> None:
        check_async_io_expr(self, node)
        check_r2_expr(self, node)
        self.generic_visit(node)

    def visit_Await(self, node: ast.Await) -> None:
        check_wave1_await(self, node)
        check_wave13_15_await(self, node)
        self.generic_visit(node)

    def visit_Compare(self, node: ast.Compare) -> None:
        check_core_compare(self, node)
        check_web_orm_compare(self, node)
        check_wave1_compare(self, node)
        check_wave3_compare(self, node)
        check_wave7_9_compare(self, node)
        check_r1_compare(self, node)
        self.generic_visit(node)

    def visit_Subscript(self, node: ast.Subscript) -> None:
        check_core_subscript(self, node)
        check_web_orm_subscript(self, node)
        check_wave3_subscript(self, node)
        check_wave10_12_subscript(self, node)
        check_wave16_18_subscript(self, node)
        check_r2_subscript(self, node)
        check_r3_subscript(self, node)
        check_r4_subscript(self, node)
        check_r5_subscript(self, node)
        self.generic_visit(node)

    def visit_ListComp(self, node: ast.ListComp) -> None:
        check_core_comprehension(self, node)
        check_wave7_9_comprehension(self, node)
        check_wave16_18_comprehension(self, node)
        check_r1_comprehension(self, node)
        check_r2_comprehension(self, node)
        check_r3_comprehension(self, node)
        self.generic_visit(node)

    def visit_SetComp(self, node: ast.SetComp) -> None:
        check_core_comprehension(self, node)
        check_wave7_9_comprehension(self, node)
        check_wave16_18_comprehension(self, node)
        check_r1_comprehension(self, node)
        check_r2_comprehension(self, node)
        check_r3_comprehension(self, node)
        self.generic_visit(node)

    def visit_DictComp(self, node: ast.DictComp) -> None:
        check_core_comprehension(self, node)
        check_wave7_9_comprehension(self, node)
        check_wave16_18_comprehension(self, node)
        check_r1_comprehension(self, node)
        check_r2_comprehension(self, node)
        check_r3_comprehension(self, node)
        self.generic_visit(node)

    def visit_GeneratorExp(self, node: ast.GeneratorExp) -> None:
        check_core_comprehension(self, node)
        check_wave7_9_comprehension(self, node)
        check_wave16_18_comprehension(self, node)
        check_r1_comprehension(self, node)
        check_r2_comprehension(self, node)
        check_r3_comprehension(self, node)
        self.generic_visit(node)

    def visit_Call(self, node: ast.Call) -> None:
        check_core_call(self, node)
        check_async_io_call(self, node)
        check_data_science_call(self, node)
        check_web_orm_call(self, node)
        check_wave1_call(self, node)
        check_wave2_call(self, node)
        check_wave3_call(self, node)
        check_wave4_6_call(self, node)
        check_wave7_9_call(self, node)
        check_wave10_12_call(self, node)
        check_wave13_15_call(self, node)
        check_wave16_18_call(self, node)
        check_r1_call(self, node)
        check_r2_call(self, node)
        check_r3_call(self, node)
        check_r4_call(self, node)
        check_r5_call(self, node)
        self.generic_visit(node)


def analyze_source(source: str, rel_path: str) -> list[Finding]:
    """Analyze a single Python source string using the unified AST visitor."""
    if not source or PathFilters.is_generated_source(source):
        return []
    try:
        tree = ast.parse(source, filename=rel_path)
    except (SyntaxError, ValueError):
        return []

    suppressions = SuppressionMap.parse(source)
    visitor = UnifiedPerfAstVisitor(rel_path, suppressions)
    check_wave4_6_module(visitor, tree)
    visitor.visit(tree)
    return visitor.findings


def _analyze_file_worker(item: tuple[str, str]) -> list[Finding]:
    abs_path, rel_path = item
    try:
        with open(abs_path, "r", encoding="utf-8", errors="replace") as fh:
            source = fh.read()
    except OSError:
        return []
    return analyze_source(source, rel_path)


def analyze_files(files: list[tuple[str, str]]) -> list[Finding]:
    """Analyze Python files in parallel across CPU cores when beneficial."""
    if not files:
        return []
    if len(files) < 64:
        findings: list[Finding] = []
        for item in files:
            findings.extend(_analyze_file_worker(item))
        return findings

    workers = min(os.cpu_count() or 2, 8)
    findings = []
    with ProcessPoolExecutor(max_workers=workers) as pool:
        for batch in pool.map(_analyze_file_worker, files, chunksize=16):
            findings.extend(batch)
    return findings
