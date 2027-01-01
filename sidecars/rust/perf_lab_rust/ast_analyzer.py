"""Parallel Tree-sitter Rust AST performance analyzer (Tiers 1-5)."""

from __future__ import annotations

from concurrent.futures import ProcessPoolExecutor
import os
import re
from typing import Iterable

import tree_sitter_rust as tsrust
from tree_sitter import Language, Node, Parser

from .models import Finding
from .rule_catalog import AST_TOOL

RUST_LANGUAGE = Language(tsrust.language())
_PARSER: Parser | None = None

LOOP_NODES = {"for_expression", "while_expression", "loop_expression"}
COLD_CALLEE_SUBSTRS = (
    "Err",
    "ok_or_else",
    "ok_or",
    "with_context",
    "context",
    "map_err",
    "format_err",
    "expect",
    "panic",
    "unreachable",
    "unimplemented",
    "todo",
    "eprintln",
    "println",
    "debug_assert",
    "assert",
    "tracing::",
    "log::",
    "log_line",
    "report",
    "record_load_failure",
    "add_error_message",
    "add_info_message",
    "warn",
    "error",
    "invalid",
    "bail",
    "anyhow",
    "SolidError",
)
COLLECTION_NEW_RE = re.compile(
    r"^(?:[a-zA-Z0-9_:]+::)?(HashMap|HashSet|FxHashMap|FxHashSet|AHashMap|AHashSet|IndexMap|IndexSet)::new\s*\(\s*\)$"
)
VEC_NEW_RE = re.compile(r"\bVec::new\s*\(\s*\)")
DEFAULT_HASHER_RE = re.compile(r"\b(?:std::collections::hash_map::)?DefaultHasher::new\s*\(\s*\)")
VEC_MACRO_REPEAT_RE = re.compile(r"\bvec!\s*\[\s*([^;,\]]+)\s*;\s*([^\]]+)\s*\]")

# Tier-2 regex helpers (applied only on already-identified AST loop nodes)
REMOVE_ZERO_RE = re.compile(r"\.remove\s*\(\s*0\s*\)")
INSERT_ZERO_RE = re.compile(r"\.insert\s*\(\s*0\s*,")
CONTAINS_DEDUP_RE = re.compile(
    r"!\s*([a-zA-Z_]\w*(?:\.\w+)*)\.(?:contains|iter\(\)\.any)\s*\("
)
LINEAR_FIND_RE = re.compile(r"\.(?:iter|iter_mut)\s*\(\s*\)\s*(?:\.\w+\s*\([^)]*\)\s*)*\.(?:find|position)\s*\(")
WHILE_POS_REMOVE_RE = re.compile(
    r"while\s+let\s+Some\s*\(\s*(\w+)\s*\)\s*=\s*([a-zA-Z_]\w*)\.iter\(\)\.position\s*\("
)
RETAIN_ANY_RE = re.compile(r"\.retain\s*\([^;]*\.iter\(\)\.any\s*\(")
FIXPOINT_BEFORE_RE = re.compile(r"let\s+(\w+)\s*=\s*(\w+)\.len\s*\(\s*\)")
SELF_PAIR_SKIP_RE = re.compile(
    r"\.iter\(\)\.enumerate\(\)\.(?:skip\s*\(\s*\w+\s*\+\s*1\s*\)|take\s*\(\s*\w+\s*\))"
)
RANGE_TRIANGULAR_RE = re.compile(r"\(\s*\w+\s*\+\s*1\s*\)\s*\.\.\s*([a-zA-Z_]\w*(?:\.len\(\))?)")
EXACT_BOUNDS_RE = re.compile(r"\.(?:exact_bounds|bounds)\s*\(\s*\)")

# Tier-3/4 regex helpers (applied only on already-identified AST nodes)
SERDE_HASH_RE = re.compile(r"serde_json::to_string\s*\([^;]+\)\s*(?:\.[a-zA-Z_]\w*\([^)]*\)|\?)?\s*\.hash\s*\(")
HEAVY_LOCK_SINKS = (
    "queue.write_buffer(",
    "ctx.load_texture(",
    "write_atomic(",
    "std::fs::write(",
    "std::fs::read(",
    "export_mesh_with(",
    "kernel::smooth_picks(",
    "kernel::iso_grid(",
    "documents_match(",
)
SERIAL_BOOL_RE = re.compile(
    r"\b([a-zA-Z_]\w*(?:\.\w+)*)\s*=\s*(?:Some\s*\(\s*)?(?:match\s+)?[^;]*(?:boolean|planar_regions_boolean)\s*\(\s*&?\s*\1\b"
)
SLIDING_LEVEL_RE = re.compile(r"self\.([a-zA-Z_]\w*)\s*\(\s*(\w+)\s*\)")
CACHE_CLEAR_CAP_RE = re.compile(r"([a-zA-Z_]\w*(?:\.\w+)*)\.len\s*\(\s*\)\s*>=?\s*[A-Z][A-Z0-9_]+")
BREP_COPY_RE = re.compile(r"\b(?:brep_copy_mapped|brep_copy|rebuild_native)\s*\(\s*[^,]+,\s*(&?\s*[a-zA-Z_]\w*)")

# Tier-5 regex helpers (applied only on already-identified AST nodes)
FS_READ_EQ_RE = re.compile(
    r"(?:std::)?fs::read\s*\([^)]+\)\??\s*[!=]=\s*(?:std::)?fs::read\s*\([^)]+\)"
)
ZIP_FULL_READ_RE = re.compile(
    r"(?:zip_entries_within\s*\(\s*&(?:vfs|std::fs|fs)::read|ZipArchive::new\s*\(\s*(?:std::io::)?Cursor::new\s*\(\s*(?:vfs|std::fs|fs)::read)"
)
STATIC_MUTEX_COLL_RE = re.compile(
    r"static\s+([A-Z][A-Z0-9_]+)\s*:\s*[^=]*(?:Mutex|RwLock)\s*<\s*(?:HashMap|BTreeMap|HashSet|BTreeSet|Vec|Option<\s*(?:HashMap|BTreeMap|Vec))"
)
EVICTION_TOKENS = (
    ".remove(",
    ".retain(",
    ".clear(",
    ".truncate(",
    ".pop(",
    ".pop_front(",
    ".drain(",
    ".swap_remove(",
    "mem::take(",
    "mem::replace(",
    "mem::swap(",
    "MAX_",
    "CAP",
)
DETACHED_THREAD_RE = re.compile(
    r"let\s+_\s*=\s*(?:std::)?thread::(?:Builder::new\(\)[^;]*\.spawn|spawn)\s*\(\s*move\s*\|\|"
)
ZERO_RESIZE_RE = re.compile(r"\b([a-zA-Z_]\w*)\.resize\s*\([^,]+,\s*(?:0(?:u8|u16|u32|u64|usize|f32|f64)?|0\.0)\s*\)")
SCROLL_SMALL_RANGE_RE = re.compile(r"for\s+\w+\s+in\s+0\s*\.\.=?\s*\d+\b")
SYNC_RECV_RE = re.compile(r"\.recv\s*\(\s*\)(?!\s*\.await\b)")


def _get_parser() -> Parser:
    global _PARSER
    if _PARSER is None:
        _PARSER = Parser(RUST_LANGUAGE)
    return _PARSER


def _node_text(node: Node, src: bytes) -> str:
    return src[node.start_byte : node.end_byte].decode("utf-8", errors="replace")


def _is_small_const_array_loop(loop_node: Node, src: bytes) -> bool:
    if loop_node.type != "for_expression":
        return False
    val = loop_node.child_by_field_name("value")
    if val is None:
        return False
    vtxt = _node_text(val, src).strip().lstrip("&")
    return vtxt.startswith("[") and vtxt.endswith("]")


def _is_unique_map_key_loop(loop_node: Node, src: bytes) -> bool:
    if loop_node.type != "for_expression":
        return False
    pat = loop_node.child_by_field_name("pattern")
    val = loop_node.child_by_field_name("value")
    if pat is None or val is None:
        return False
    ptxt = _node_text(pat, src).strip()
    vtxt = _node_text(val, src).strip()
    if ".keys()" in vtxt:
        return True
    return ptxt.startswith("(") and "," in ptxt and ".enumerate()" not in vtxt and ".zip(" not in vtxt


def _format_escapes_as_owned_string(fmt_node: Node, src: bytes) -> bool:
    """Returns True when a `format!(...)` macro directly produces an owned `String`
    escaping into a struct field, return value, Vec/Map push/insert, PathBuf, or Span/Line."""
    p = fmt_node.parent
    if p is None:
        return False
    pt = p.type
    if pt == "reference_expression":
        return False
    if pt in {
        "field_initializer",
        "return_expression",
        "assignment_expression",
        "tuple_expression",
        "array_expression",
    }:
        return True
    if pt == "arguments":
        call = p.parent
        if call is not None and call.type == "call_expression":
            fn_node = call.child_by_field_name("function")
            if fn_node is not None:
                ftxt = _node_text(fn_node, src)
                if any(
                    tok in ftxt
                    for tok in (
                        ".push",
                        ".insert",
                        "Some",
                        "Ok",
                        "Err",
                        "PathBuf::from",
                        ".join",
                        "Span::",
                        "Line::",
                        "Cow::Owned",
                        "String::from",
                        "::new",
                    )
                ):
                    return True
    return False


def _has_test_attr(node: Node, src: bytes) -> bool:
    prev = node.prev_sibling
    while prev is not None and prev.type in {"attribute_item", "line_comment", "block_comment"}:
        if prev.type == "attribute_item":
            txt = _node_text(prev, src)
            if "cfg(test)" in txt or "#[test]" in txt or "::test]" in txt:
                return True
        prev = prev.prev_sibling
    return False


def _is_cold_node(node: Node, src: bytes) -> bool:
    nt = node.type
    if nt == "return_expression":
        txt = _node_text(node, src)
        return "Err(" in txt or "None" in txt
    if nt == "match_arm":
        pat = node.child_by_field_name("pattern")
        if pat is not None and "Err(" in _node_text(pat, src):
            return True
    if nt == "if_expression":
        cond = node.child_by_field_name("condition")
        if cond is not None:
            ctxt = _node_text(cond, src)
            if "let Err(" in ctxt or ".is_err()" in ctxt:
                return True
    if nt in {"call_expression", "macro_invocation"}:
        head = node.child_by_field_name("function") or node.child_by_field_name("macro")
        if head is not None:
            htxt = _node_text(head, src)
            return any(c in htxt for c in COLD_CALLEE_SUBSTRS)
    return False


def _extract_let_idents(pat_node: Node, src: bytes) -> list[str]:
    idents: list[str] = []
    stack = [pat_node]
    while stack:
        n = stack.pop()
        if n.type == "identifier":
            name = _node_text(n, src)
            if name != "_" and not name[0].isupper():
                idents.append(name)
        else:
            for ch in reversed(n.children):
                stack.append(ch)
    return idents


def _ident_escapes_loop(ident: str, loop_body: Node, decl_node: Node, src: bytes) -> bool:
    ident_bytes = ident.encode("utf-8")
    if src[loop_body.start_byte : loop_body.end_byte].count(ident_bytes) <= 1:
        return False

    escaped = False

    def walk(n: Node) -> None:
        nonlocal escaped
        if escaped or n.id == decl_node.id:
            return
        if n.type == "identifier" and src[n.start_byte : n.end_byte] == ident_bytes:
            p = n.parent
            if p is None:
                return
            pt = p.type
            if pt == "block":
                named = [c for c in p.children if c.is_named]
                if named and named[-1].id == n.id:
                    escaped = True
                    return
            if pt == "field_expression" and p.child_by_field_name("value") == n:
                return
            if pt == "reference_expression":
                return
            if pt == "index_expression" and p.children and p.children[0] == n:
                return
            if pt == "for_expression" and p.child_by_field_name("value") == n:
                return
            if pt in {"match_expression", "let_condition"}:
                return
            if pt in {
                "return_expression",
                "field_initializer",
                "shorthand_field_initializer",
                "tuple_expression",
                "array_expression",
            }:
                escaped = True
                return
            if pt == "arguments":
                # Passed directly by value (not `&ident`, which has parent `reference_expression`):
                # moves ownership into the callee so the collection cannot be hoisted and cleared.
                escaped = True
                return
        for ch in n.children:
            walk(ch)

    walk(loop_body)
    return escaped


def _ident_is_mutated_in_loop(ident: str, body_text: str) -> bool:
    return bool(
        re.search(
            rf"\b{re.escape(ident)}\s*\.\s*(?:insert|entry|push|extend|extend_from_slice|remove|get_mut)\b",
            body_text,
        )
    )


def _ident_used_only_for_slice_match(ident: str, loop_body: Node, decl_node: Node, src: bytes) -> bool:
    ident_bytes = ident.encode("utf-8")
    uses: list[Node] = []

    def walk(n: Node) -> None:
        if n.id == decl_node.id:
            return
        if n.type == "identifier" and src[n.start_byte : n.end_byte] == ident_bytes:
            uses.append(n)
            if len(uses) > 2:
                return
        for ch in n.children:
            walk(ch)

    walk(loop_body)
    if not uses or len(uses) > 2:
        return False
    for u in uses:
        p = u.parent
        if p is None:
            return False
        ptxt = _node_text(p, src)
        if f"{ident}[..]" in ptxt or f"{ident}.as_slice()" in ptxt:
            continue
        return False
    return True


def analyze_source(rel_path: str, source: bytes) -> list[Finding]:
    if (
        b"for " not in source
        and b"while " not in source
        and b"loop " not in source
        and b"publish_handle" not in source
        and b"publish_rect" not in source
        and b".retain(" not in source
        and b".lock()" not in source
        and b"serde_json::to_string" not in source
        and b"serde_json::from_slice" not in source
        and b"PollType::Wait" not in source
        and b"Maintain::Wait" not in source
        and b"Drop for" not in source
        and b"brep_copy" not in source
        and b".clear()" not in source
        and b"fs::read" not in source
        and b"zip_entries_within" not in source
        and b"ZipArchive::new" not in source
        and b"static " not in source
        and b"Box::leak" not in source
        and b"Builder::new" not in source
        and b"thread::spawn" not in source
        and b"buffer_init" not in source
        and b"ScrollArea::" not in source
        and b"par_" not in source
        and b".contains_key(" not in source
        and b".powf(" not in source
        and b".to_ne_bytes(" not in source
        and b".to_le_bytes(" not in source
        and b".to_be_bytes(" not in source
        and b".or_default()" not in source
        and b"par_chunks" not in source
        and b".sample(" not in source
        and b".rem_euclid(" not in source
        and b"vec![" not in source
        and b"left" not in source
        and b".to_svg()" not in source
        and b"f16::from_bits" not in source
        and b".iter().sum" not in source
        and b".concat()" not in source
        and b".flat_map(" not in source
        and b"Ratio::new" not in source
        and b"parent().is_none()" not in source
        and b".rev()" not in source
        and b".chars()" not in source
        and b"'0'..='9'" not in source
        and b"Face::parse" not in source
    ):
        return []

    parser = _get_parser()
    tree = parser.parse(source)
    findings: list[Finding] = []
    seen_keys: set[tuple[str, int, str]] = set()
    full_text = source.decode("utf-8", errors="replace")

    def emit(rule: str, severity: str, score: int, node: Node, fn_name: str, msg: str, fix: str) -> None:
        line = node.start_point[0] + 1
        key = (rule, line, rel_path)
        if key in seen_keys:
            return
        seen_keys.add(key)
        findings.append(
            Finding(
                tool=AST_TOOL,
                rule=rule,
                severity=severity,
                score=score,
                file=rel_path,
                line=line,
                fn=fn_name,
                message=msg,
                fix=fix,
            )
        )

    def check_function_body(fn_node: Node, body: Node, fn_name: str) -> None:
        braw = source[body.start_byte : body.end_byte]
        btxt = braw.decode("utf-8", errors="replace")

        # Tier-5: Unbounded fs::read(a) ==/!= fs::read(b) or full-ZIP read into RAM
        if b"fs::read" in braw and FS_READ_EQ_RE.search(btxt):
            emit(
                "rust-t5-fs-read-equality-or-zip-buffer",
                "critical",
                97,
                fn_node,
                fn_name,
                "Unbounded `fs::read(a) ==/!= fs::read(b)` loads both entire files into RAM simultaneously",
                "Check file lengths via metadata first, then compare fixed-size streaming chunks via `BufReader`.",
            )
        elif (b"zip_entries_within" in braw or b"ZipArchive::new" in braw) and ZIP_FULL_READ_RE.search(btxt):
            emit(
                "rust-t5-fs-read-equality-or-zip-buffer",
                "critical",
                96,
                fn_node,
                fn_name,
                "Full archive read into RAM before ZIP parsing causes unbounded memory amplification",
                "Open a seekable `File` handle directly with `ZipArchive::new(file)` instead of buffering the entire archive in RAM.",
            )

        # Tier-5: Box::leak(s.to_string()) + map.insert(s.to_string(), ...) double-alloc intern leak
        if b"Box::leak" in braw and b".to_string()" in braw and b".insert(" in braw:
            if re.search(r"Box::leak\s*\([^)]*\.to_string\(\)", btxt) and re.search(
                r"\.insert\s*\([^)]*\.to_string\(\)", btxt
            ):
                emit(
                    "rust-t5-box-leak-double-string-intern",
                    "high",
                    92,
                    fn_node,
                    fn_name,
                    "`Box::leak(s.to_string())` paired with `.insert(s.to_string(), ...)` double-allocates and leaks every interned string forever",
                    "Store `&'static str` as the map key itself (or use a bounded arena/lasso interner) so each string is allocated at most once.",
                )

        # Tier-5: Detached uncapped OS thread spawn cloning Arc/model state without cancellation
        if (b"Builder::new()" in braw or b"thread::spawn" in braw) and b"let _ =" in braw:
            if DETACHED_THREAD_RE.search(btxt) and (b".clone()" in braw or b"Arc::clone(" in braw) and (
                b"Arc::clone" in braw or b"state" in braw or b"bodies" in braw or b"model" in braw
            ):
                has_cap_or_cancel = (
                    b"AtomicBool" in braw
                    or b"cancel" in braw.lower()
                    or b"Semaphore" in braw
                    or b"try_acquire" in braw
                    or b"acquire_owned" in braw
                    or b"acquire_arc" in braw
                    or b"MAX_FLOWS" in braw
                    or b"MAX_WORKERS" in braw
                    or b"MAX_THREADS" in braw
                )
                if not has_cap_or_cancel:
                    emit(
                        "rust-t5-detached-thread-spawn-with-arc-state",
                        "critical",
                        95,
                        fn_node,
                        fn_name,
                        f"Detached uncapped OS thread spawn (`let _ = ...spawn(move || ...)`) clones state in `{fn_name}` with no cancellation or worker cap",
                        "Dispatch preview/background work onto a single reusable worker thread or bounded rayon pool with a generation/cancellation token.",
                    )

        # Tier-5: CPU zero-fill resize(..., 0) + buffer_init uploading zero-padded tail
        if b".resize(" in braw and (b"buffer_init" in braw or b"create_buffer_init" in braw):
            for m_zr in ZERO_RESIZE_RE.finditer(btxt):
                buf_var = m_zr.group(1)
                if re.search(rf"(?:create_)?buffer_init\s*\([^;]*&{re.escape(buf_var)}\b", btxt):
                    emit(
                        "rust-t5-zero-padded-gpu-buffer-init",
                        "critical",
                        95,
                        fn_node,
                        fn_name,
                        f"`{buf_var}.resize(..., 0)` zero-fills unused tail on CPU and uploads it via `buffer_init` (~4.5x RAM/VRAM amplification)",
                        "Allocate the over-sized GPU buffer with `device.create_buffer` (COPY_DST) and upload only active bytes via `queue.write_buffer`.",
                    )
                    break

        # Tier-3: Mutex guard held across heavy GPU / disk / tessellation / doc-eq sink
        if b".lock()" in braw:
            lock_idx = btxt.find(".lock()")
            after_lock = btxt[lock_idx:]
            for sink in HEAVY_LOCK_SINKS:
                s_idx = after_lock.find(sink)
                if s_idx != -1:
                    between = after_lock[:s_idx]
                    if "drop(" not in between:
                        emit(
                            "rust-t3-mutex-held-across-heavy-io-or-gpu",
                            "critical",
                            94,
                            body,
                            fn_name,
                            f"Mutex guard held across heavy blocking/GPU/IO sink `{sink.rstrip('(')}`",
                            "Compute or copy data outside the lock (or reserve an offset/slot first), then re-acquire the lock only to commit.",
                        )
                        break

        # Tier-3: Synchronous GPU queue drain in pass/frame/render function
        if (b"PollType::Wait" in braw or b"Maintain::Wait" in braw or b"self.wait(queue.submit" in braw) and any(
            k in fn_name.lower() for k in ("pass", "render", "frame", "step", "draw", "tile")
        ):
            is_pipelined_batch = (
                b"submission_index: Some(" in braw
                and b".replace(" in braw
                and (b"is_multiple_of(" in braw or b" % " in braw)
            )
            if not is_pipelined_batch:
                emit(
                    "rust-t3-gpu-poll-wait-in-pass",
                    "critical",
                    95,
                    fn_node,
                    fn_name,
                    f"Synchronous GPU wait/poll drain inside `{fn_name}` stalls CPU-GPU command pipelining",
                    "Batch multiple passes/samples before polling or use ring-buffered staging frames instead of draining per pass.",
                )

        # Tier-4: Full aggregate clone solely for `*self == cloned` diff check
        if b".clone()" in braw and (b"*self == " in braw or b"self.clone()" in braw):
            m_diff = re.search(r"let\s+mut\s+(\w+)\s*=\s*(?:previous|other|self)\.clone\(\);", btxt)
            if m_diff:
                cname = m_diff.group(1)
                if f"*self == {cname}" in btxt or f"{cname} == *self" in btxt:
                    emit(
                        "rust-t4-clone-self-for-field-diff",
                        "high",
                        92,
                        fn_node,
                        fn_name,
                        f"Deep `.clone()` into `{cname}` solely to run `*self == {cname}` structural equality",
                        "Compare fields directly while skipping the ignored field instead of deep-cloning the entire aggregate.",
                    )

        # Tier-4: Full JSON DOM parse + re-serialize for hashing OR unbounded to_string before len > MAX
        if b"serde_json::from_slice" in braw and b"serde_json::to_vec" in braw and b".update(" in braw:
            emit(
                "rust-t4-json-dom-roundtrip-for-hash",
                "high",
                91,
                fn_node,
                fn_name,
                "Full `serde_json::from_slice` DOM parse + `serde_json::to_vec` re-serialization solely to feed a hash",
                "Stream canonicalized tokens directly into the hasher or hash the raw bytes without building a full DOM.",
            )
        elif b"serde_json::to_string" in braw:
            m_sz = re.search(r"let\s+(\w+)\s*=\s*serde_json::to_string\([^;]+;\s*if\s+\1\.len\(\)\s*>", btxt)
            if m_sz:
                emit(
                    "rust-t4-json-dom-roundtrip-for-hash",
                    "high",
                    91,
                    fn_node,
                    fn_name,
                    f"Unbounded `serde_json::to_string(...)` allocates full `{m_sz.group(1)}` before checking `.len() > LIMIT`",
                    "Use `serde_json::to_writer` with a bounded `Write` adapter that aborts immediately once the byte cap is exceeded.",
                )

        # Tier-4: Repeated full-body brep_copy / rebuild_native on the same source in one function
        if b"brep_copy" in braw or b"rebuild_native" in braw:
            copies = BREP_COPY_RE.findall(btxt)
            if len(copies) >= 2:
                norm = [c.replace(" ", "") for c in copies]
                for target in set(norm):
                    if norm.count(target) >= 2:
                        emit(
                            "rust-t4-duplicate-full-brep-copy-in-block",
                            "critical",
                            94,
                            fn_node,
                            fn_name,
                            f"Multiple full B-rep copies/rebuilds (`brep_copy`/`rebuild_native`) of `{target}` in `{fn_name}`",
                            "Snapshot or rebuild the B-rep once and reuse/clone lazily only on the branch that actually needs it.",
                        )
                        break

        # Tier-4: Coarse scene GPU upload recreating >= 4 buffers without per-stream dirty checks
        if "upload" in fn_name.lower() and braw.count(b"self.") >= 6:
            gpu_uploads = re.findall(r"self\.\w+\s*=\s*(?:own|upload)\s*\(\s*(?:device,\s*)?\"sc_", btxt)
            if len(gpu_uploads) >= 4:
                emit(
                    "rust-t4-coarse-scene-gpu-reupload",
                    "critical",
                    95,
                    fn_node,
                    fn_name,
                    f"Coarse `{fn_name}` unconditionally recreates {len(gpu_uploads)} GPU buffers on every key change",
                    "Track per-stream generation/Arc::ptr_eq tokens so hover/overlay updates only re-upload the changed stream.",
                )

    def check_loop_body(loop_node: Node, body: Node, fn_name: str, loop_depth: int, in_async_fn: bool) -> None:
        body_text = _node_text(body, source)
        loop_text = _node_text(loop_node, source)
        is_const_arr_loop = _is_small_const_array_loop(loop_node, source)
        has_await_in_loop = ".await" in body_text

        # --- Tier-4 Loop-level check: sliding-window self.method(level) + self.method(level + 1) ---
        if loop_node.type == "for_expression" and " + 1" in body_text:
            for m_sl in SLIDING_LEVEL_RE.finditer(body_text):
                meth, lvar = m_sl.group(1), m_sl.group(2)
                if re.search(rf"self\.{re.escape(meth)}\s*\(\s*{re.escape(lvar)}\s*\+\s*1\s*\)", body_text):
                    emit(
                        "rust-t4-sliding-level-recompute",
                        "high",
                        90,
                        loop_node,
                        fn_name,
                        f"Loop calls both `self.{meth}({lvar})` and `self.{meth}({lvar} + 1)` every iteration without sliding-window reuse",
                        f"Compute `self.{meth}(start)` before the loop and carry `fine` forward as the next iteration's coarse result.",
                    )
                    break

        # --- Tier-3 Loop-level checks ---
        if loop_node.type == "loop_expression" and "WouldBlock" in body_text and "thread::sleep" in body_text:
            # Verify `WouldBlock` and `thread::sleep` occur in the same match_arm (or if_expression),
            # and skip portable bounded-deadline `File::try_lock()` loops in sync functions.
            is_file_try_lock = (
                "TryLockError::WouldBlock" in body_text
                or ".try_lock(" in body_text
                or ".try_lock_shared(" in body_text
            )
            same_arm_poll = False
            stack_wb = [body]
            while stack_wb:
                wn = stack_wb.pop()
                if wn.type in {"match_arm", "if_expression"}:
                    wtxt = _node_text(wn, source)
                    if "WouldBlock" in wtxt and "thread::sleep" in wtxt:
                        same_arm_poll = True
                        break
                stack_wb.extend(wn.children)
            if same_arm_poll and (not is_file_try_lock or in_async_fn):
                emit(
                    "rust-t3-wouldblock-sleep-poll-loop",
                    "critical" if in_async_fn else "high",
                    93 if in_async_fn else 89,
                    loop_node,
                    fn_name,
                    "Non-blocking `WouldBlock` arm busy-polls with `std::thread::sleep` inside `loop`",
                    "Use blocking I/O with a shutdown pipe/wake-up fd or OS readiness polling (`poll`/`epoll`/`mio`) instead of sleep-polling.",
                )

        if ("boolean(" in body_text or "planar_regions_boolean(" in body_text) and SERIAL_BOOL_RE.search(body_text):
            emit(
                "rust-t3-serial-boolean-in-loop",
                "critical",
                95,
                loop_node,
                fn_name,
                f"Sequential CSG boolean fold inside loop (depth {loop_depth}) rebuilds growing geometry every iteration",
                "Batch tool bodies with `union_all` / multi-region slice first, or use balanced pairwise tree reduction.",
            )

        if loop_depth >= 2 and "queue.write_buffer(" in body_text and ".collect()" in body_text:
            emit(
                "rust-t3-gpu-buffer-upload-in-nested-loop",
                "high",
                92,
                loop_node,
                fn_name,
                f"Nested loop (depth {loop_depth}) allocates a fresh `.collect()` staging Vec and fires `queue.write_buffer` per iteration",
                "Pack all instances/levels into a single reused scratch `Vec<u8>` and issue one batched `queue.write_buffer` upload.",
            )
        elif (
            ("create_buffer_init(" in body_text or "optional_buffer_init(" in body_text)
            and "COPY_DST" not in body_text
            and any(k in fn_name.lower() for k in ("cull", "update", "render", "paint", "frame"))
        ):
            emit(
                "rust-t3-gpu-buffer-upload-in-nested-loop",
                "high",
                92,
                loop_node,
                fn_name,
                f"Per-frame `{fn_name}` allocates new GPU buffers via `buffer_init` without `COPY_DST` inside loop",
                "Reuse a persistent `COPY_DST` GPU buffer (growing only when capacity is exceeded) via `queue.write_buffer`.",
            )

        # --- Tier-2 Loop-level checks ---
        if loop_node.type == "while_expression":
            m_pos = WHILE_POS_REMOVE_RE.search(loop_text[:300])
            if m_pos:
                idx_var, vec_var = m_pos.group(1), m_pos.group(2)
                if re.search(rf"\b{re.escape(vec_var)}\.remove\s*\(\s*{re.escape(idx_var)}\s*\)", body_text):
                    emit(
                        "rust-quad-linear-find-in-loop",
                        "high",
                        91,
                        loop_node,
                        fn_name,
                        f"O(N^2) shrinking-Vec drain: `while let Some({idx_var}) = {vec_var}.iter().position(...)` + `{vec_var}.remove({idx_var})`",
                        "Index elements into a HashMap/adjacency list and drain via VecDeque or swap_remove in O(N).",
                    )

        if loop_node.type == "loop_expression" and "for " in body_text:
            m_fp = FIXPOINT_BEFORE_RE.search(body_text)
            if m_fp:
                before_var, map_var = m_fp.group(1), m_fp.group(2)
                if (
                    f"{map_var}.len() == {before_var}" in body_text
                    and f"{map_var}.insert(" in body_text
                    and "VecDeque" not in body_text
                ):
                    emit(
                        "rust-quad-fixpoint-full-scan",
                        "critical" if loop_depth >= 2 else "high",
                        94 if loop_depth >= 2 else 88,
                        loop_node,
                        fn_name,
                        f"O(N^2 log N)+ monotone fixpoint loop rescanning full slice until `{map_var}.len() == {before_var}`",
                        "Replace full-slice rescanning with a BFS/worklist frontier (`VecDeque`) to achieve O(N) traversal.",
                    )

        if loop_depth >= 2 and loop_node.type == "for_expression":
            header_val = loop_node.child_by_field_name("value")
            if header_val is not None:
                htxt = _node_text(header_val, source)
                if (SELF_PAIR_SKIP_RE.search(htxt) or RANGE_TRIANGULAR_RE.search(htxt)) and "break" not in body_text:
                    if any(
                        tok in body_text
                        for tok in (
                            ".dist(",
                            ".distance(",
                            "intersections(",
                            "loop_placement(",
                            "loop_nearest(",
                            "overlaps(",
                            ".dot(",
                            "exact_bounds(",
                        )
                    ):
                        emit(
                            "rust-quad-self-pair-no-spatial-index",
                            "high",
                            92,
                            loop_node,
                            fn_name,
                            f"O(N^2) unindexed all-pairs triangular loop (`{htxt[:60]}`) without sweep-and-prune break or spatial index",
                            "Sort by coordinate axis with early sweep-and-prune `break`, or query a BVH / spatial hash grid.",
                        )

        # --- Tier-1 Statement-level checks ---
        unreserved_vecs: list[tuple[str, Node]] = []
        has_inner_for = False

        for stmt in body.children:
            if stmt.type == "for_expression":
                has_inner_for = True
            if stmt.type != "let_declaration":
                continue

            pat = stmt.child_by_field_name("pattern")
            val = stmt.child_by_field_name("value")
            if pat is None or val is None:
                continue
            idents = _extract_let_idents(pat, source)
            val_txt = _node_text(val, source).strip()

            if len(idents) == 1 and VEC_NEW_RE.search(val_txt) and "with_capacity" not in val_txt:
                unreserved_vecs.append((idents[0], stmt))

            # Only flag direct `HashMap::new()`/`HashSet::new()` call_expressions (never BTreeMap/BTreeSet
            # whose `.clear()` frees all nodes, never multiline `if/else` RHS blocks, and never const-array or `.await` loops).
            if val.type == "call_expression" and not is_const_arr_loop and not has_await_in_loop:
                coll_match = COLLECTION_NEW_RE.match(val_txt)
                if coll_match:
                    coll_kind = coll_match.group(1)
                    non_escaping = [
                        ident
                        for ident in idents
                        if _ident_is_mutated_in_loop(ident, body_text)
                        and not _ident_escapes_loop(ident, body, stmt, source)
                    ]
                    if non_escaping:
                        emit(
                            "rust-loop-local-collection-alloc",
                            "medium" if loop_depth == 1 else "high",
                            78 if loop_depth == 1 else 90,
                            stmt,
                            fn_name,
                            f"{coll_kind}::new() allocated and dropped inside loop (depth {loop_depth}) for `{', '.join(non_escaping)}`",
                            f"Hoist `{non_escaping[0]}` outside the loop and call `.clear()` each iteration to reuse its heap capacity.",
                        )

            if len(idents) == 1 and ".collect" in val_txt:
                ident = idents[0]
                if _ident_used_only_for_slice_match(ident, body, stmt, source):
                    emit(
                        "rust-loop-collect-fixed-slice-match",
                        "critical",
                        95,
                        stmt,
                        fn_name,
                        f"Heap `Vec` allocated via `.collect()` for `{ident}` inside loop solely for fixed slice pattern match",
                        "Pull fixed elements directly with `it.next()` into stack bindings/array instead of heap-allocating a `Vec`.",
                    )
                elif (
                    not _ident_escapes_loop(ident, body, stmt, source)
                    and (
                        "Vec<" in _node_text(stmt, source)
                        or ".collect::<Vec" in val_txt
                        or ".collect::<Option<Vec" in val_txt
                    )
                    and (
                        ".chars().collect" in val_txt
                        or "Option<Vec<" in _node_text(stmt, source)
                        or loop_depth >= 2
                    )
                ):
                    emit(
                        "rust-loop-local-collect-vec",
                        "high",
                        90,
                        stmt,
                        fn_name,
                        f"Non-escaping `.collect()` heap Vec `{ident}` allocated every loop iteration (depth {loop_depth})",
                        "Hoist a reusable scratch `Vec` outside the loop (`.clear()` + `.extend(...)`) or stream the iterator without collecting.",
                    )

            if len(idents) == 1 and "vec![" in val_txt and VEC_MACRO_REPEAT_RE.search(val_txt):
                ident = idents[0]
                if re.search(
                    rf"\.extend(?:_from_slice)?\s*\(\s*&{re.escape(ident)}\s*\)",
                    body_text,
                ) and not _ident_escapes_loop(ident, body, stmt, source):
                    emit(
                        "rust-loop-scratch-vec-extend",
                        "high",
                        91,
                        stmt,
                        fn_name,
                        f"Scratch `vec![...; ...]` `{ident}` allocated inside loop (depth {loop_depth}) only to be copied via `extend_from_slice`",
                        "Hoist the scratch buffer outside the loop and reset with `.fill(...)`, or write directly into a pre-allocated slice of the destination `Vec`.",
                    )

            if len(idents) == 1 and (val_txt.endswith(".to_vec()") or val_txt.endswith(".clone()")):
                ident = idents[0]
                if val_txt.endswith(".to_vec()") and not _ident_escapes_loop(ident, body, stmt, source):
                    emit(
                        "rust-nested-loop-invariant-clone",
                        "high",
                        88,
                        stmt,
                        fn_name,
                        f"Non-escaping `.to_vec()` heap copy `{ident}` inside loop (depth {loop_depth})",
                        "Hoist and reuse a scratch `Vec` outside the loop or borrow the slice directly without cloning.",
                    )
                elif val_txt.endswith(".clone()") and re.search(
                    rf"\b{re.escape(ident)}\.\w+\.(?:fill\s*\(\s*None\s*\)|clear\s*\(\s*\))",
                    body_text,
                ):
                    emit(
                        "rust-nested-loop-invariant-clone",
                        "high",
                        90,
                        stmt,
                        fn_name,
                        f"Deep `.clone()` into `{ident}` inside loop immediately discards a cloned field via `.fill(None)`/`.clear()`",
                        "Clone only the retained fields or construct `{ident}` with an empty target buffer instead of cloning then clearing it.",
                    )

        if has_inner_for and len(unreserved_vecs) >= 3:
            pushed = [
                (name, n)
                for name, n in unreserved_vecs
                if re.search(rf"\b{re.escape(name)}\.push\s*\(", body_text)
            ]
            if len(pushed) >= 3:
                first_name, first_node = pushed[0]
                emit(
                    "rust-loop-unreserved-vec-known-len",
                    "medium",
                    80,
                    first_node,
                    fn_name,
                    f"{len(pushed)} unreserved `Vec::new()` buffers (`{first_name}`, ...) grown inside nested loop without `Vec::with_capacity`",
                    "Pre-allocate each `Vec` with `Vec::with_capacity(len)` using the inner slice length, or hoist and `.clear()` across iterations.",
                )

    def walk(
        node: Node,
        fn_name: str,
        loop_depth: int,
        in_cold: bool,
        in_async_fn: bool = False,
        in_const_arr: bool = False,
        in_await_loop: bool = False,
        in_io_loop: bool = False,
        in_unique_key_loop: bool = False,
        in_consume_loop: bool = False,
        loop_local_vars: frozenset[str] = frozenset(),
    ) -> None:
        nt = node.type
        if nt in {"mod_item", "function_item"} and _has_test_attr(node, source):
            return

        # Tier-5: Process-global static Mutex<Vec/HashMap/BTreeMap> with push/insert and zero eviction
        if nt == "static_item":
            stxt = _node_text(node, source)
            m_st = STATIC_MUTEX_COLL_RE.search(stxt)
            if m_st:
                sname = m_st.group(1)
                # Skip compile-time-bounded `&'static` registries (e.g. `Vec<&'static Gauge>` with `Once`)
                is_static_ref_registry = "&'static" in stxt or "& 'static" in stxt
                fn_chunks = [
                    _node_text(ch, source)
                    for ch in tree.root_node.children
                    if ch.type in {"function_item", "impl_item"} and sname in _node_text(ch, source)
                ]
                scope_txt = "\n".join(fn_chunks) if fn_chunks else full_text
                if (
                    not is_static_ref_registry
                    and (".push(" in scope_txt or ".insert(" in scope_txt)
                    and not any(ev in scope_txt for ev in EVICTION_TOKENS)
                ):
                    is_bounded_host_cache = (
                        "Weak<" in stxt
                        or "PathBuf," in stxt
                        or "PathBuf>" in stxt
                        or any(tok in sname for tok in ("VERSION", "METADATA", "CERT", "CA", "GATE"))
                    ) and not any(
                        tok in stxt for tok in ("Desktop", "Handle", "HDESK", "File", "Socket", "Texture", "Buffer")
                    )
                    emit(
                        "rust-t5-unbounded-static-mutex-collection",
                        "high" if is_bounded_host_cache else "critical",
                        85 if is_bounded_host_cache else 96,
                        node,
                        sname,
                        f"Process-global `static {sname}` Mutex-guarded collection grows via push/insert with zero eviction or capacity cap",
                        "Bound the collection with an LRU/ring-buffer cap or scope it to the owning session/context instead of a process-global static.",
                    )

        # Tier-3: Blocking .recv() inside impl Drop for ... (ignore async `.recv().await` inside spawned tasks)
        if nt == "impl_item":
            raw = source[node.start_byte : node.end_byte]
            if b"Drop for" in raw[:120] and b".recv" in raw:
                rtxt = raw.decode("utf-8", errors="replace")
                if SYNC_RECV_RE.search(rtxt):
                    emit(
                        "rust-t3-blocking-recv-in-drop",
                        "critical",
                        93,
                        node,
                        "Drop::drop",
                        "Unbounded blocking `.recv()` inside `impl Drop` stalls the owner/UI thread until background work finishes",
                        "Signal a cancellation flag before dropping or detach/join on a dedicated background teardown thread.",
                    )

        cur_fn = fn_name
        cur_async = in_async_fn
        if nt == "function_item":
            name_node = node.child_by_field_name("name")
            if name_node is not None:
                cur_fn = _node_text(name_node, source)
            sig_prefix = source[node.start_byte : min(node.end_byte, node.start_byte + 80)]
            cur_async = b"async fn " in sig_prefix or b"async unsafe fn " in sig_prefix
            body = node.child_by_field_name("body")
            if body is not None:
                check_function_body(node, body, cur_fn)
        elif nt == "call_expression":
            fn_node = node.child_by_field_name("function")
            if fn_node is not None:
                ftxt_async = source[fn_node.start_byte : fn_node.end_byte]
                if b"spawn_blocking" in ftxt_async or b"thread::spawn" in ftxt_async:
                    cur_async = False

        if nt in LOOP_NODES:
            next_depth = loop_depth + 1
            body = node.child_by_field_name("body")
            next_const_arr = in_const_arr or _is_small_const_array_loop(node, source)
            next_unique_key = _is_unique_map_key_loop(node, source)
            next_await_loop = in_await_loop
            next_io_loop = in_io_loop
            next_consume_loop = in_consume_loop
            local_decls: set[str] = set()
            if body is not None:
                braw = source[body.start_byte : body.end_byte]
                next_await_loop = in_await_loop or (b".await" in braw)
                next_io_loop = (
                    in_io_loop
                    or (b"fs::" in braw)
                    or (b"env::var" in braw)
                    or (b".contents()" in braw)
                    or (b"Command::" in braw)
                )
                next_consume_loop = in_consume_loop or (b".consume(" in braw)
                for st in body.children:
                    if st.type == "let_declaration":
                        pat = st.child_by_field_name("pattern")
                        if pat is not None:
                            local_decls.update(_extract_let_idents(pat, source))
                if not in_cold:
                    check_loop_body(node, body, cur_fn, next_depth, cur_async)
            next_locals = loop_local_vars | frozenset(local_decls)
            for ch in node.children:
                walk(
                    ch,
                    cur_fn,
                    next_depth,
                    in_cold,
                    cur_async,
                    next_const_arr,
                    next_await_loop,
                    next_io_loop,
                    next_unique_key,
                    next_consume_loop,
                    next_locals,
                )
            return

        next_cold = in_cold or _is_cold_node(node, source)

        if not next_cold:
            # Tier-4: Full cache wipe `if map.len() >= CAP { map.clear(); }`
            if nt == "if_expression":
                raw = source[node.start_byte : node.end_byte]
                if b".len()" in raw and b".clear()" in raw:
                    cond = node.child_by_field_name("condition")
                    cons = node.child_by_field_name("consequence")
                    if cond is not None and cons is not None:
                        ctxt = _node_text(cond, source)
                        btxt = _node_text(cons, source)
                        m_cap = CACHE_CLEAR_CAP_RE.search(ctxt)
                        if m_cap and f"{m_cap.group(1)}.clear()" in btxt:
                            coll_name = m_cap.group(1)
                            tail_name = coll_name.split(".")[-1].lower()
                            is_dedup_set = (
                                tail_name in {"seen", "visited", "repeated", "logged", "warned", "emitted"}
                                or (
                                    ("HashSet" in full_text or "BTreeSet" in full_text)
                                    and "HashMap" not in full_text
                                    and "BTreeMap" not in full_text
                                    and any(k in cur_fn.lower() for k in ("repeat", "warn", "log", "dedup", "once"))
                                )
                            )
                            if not is_dedup_set:
                                emit(
                                    "rust-t4-cache-wipe-clear-on-cap",
                                    "high" if loop_depth >= 1 else "medium",
                                    88 if loop_depth >= 1 else 78,
                                    node,
                                    cur_fn,
                                    f"Full cache wipe `{coll_name}.clear()` when `.len()` hits cap risks thrashing instead of LRU eviction",
                                    "Evict only the least-recently-used entry (LRU/clock eviction) instead of clearing the entire cache.",
                                )

            if nt == "call_expression":
                raw = source[node.start_byte : node.end_byte]

                # Tier-5: Unvirtualized egui::ScrollArea::show with collection loop
                if b"ScrollArea::" in raw and b".show(" in raw and b"for " in raw:
                    if b"show_rows" not in raw and b"show_viewport" not in raw:
                        txt = raw.decode("utf-8", errors="replace")
                        if not SCROLL_SMALL_RANGE_RE.search(txt):
                            emit(
                                "rust-t5-unvirtualized-scroll-area",
                                "high",
                                91,
                                node,
                                cur_fn,
                                "Unvirtualized `ScrollArea::show()` iterates over a collection every UI frame",
                                "Use `ScrollArea::show_rows(...)` or `show_viewport(...)` to render only visible rows.",
                            )

                # Tier-3: serde_json::to_string(...).hash(&mut h)
                if b"serde_json::to_string" in raw and b".hash(" in raw:
                    txt = raw.decode("utf-8", errors="replace")
                    if SERDE_HASH_RE.search(txt):
                        emit(
                            "rust-t3-serde-json-hash-key",
                            "high",
                            91,
                            node,
                            cur_fn,
                            "`serde_json::to_string(...)` allocates a full JSON String solely to feed `.hash(&mut h)`",
                            "Implement/derive `Hash` directly on the struct (or stream fields into the hasher) without JSON serialization.",
                        )

                # Tier-2: `.retain(|x| !other.iter().any(...))`
                if b".retain(" in raw and b".iter().any(" in raw:
                    txt = raw.decode("utf-8", errors="replace")
                    if RETAIN_ANY_RE.search(txt):
                        emit(
                            "rust-quad-retain-linear-scan",
                            "high" if loop_depth >= 1 else "medium",
                            89 if loop_depth >= 1 else 78,
                            node,
                            cur_fn,
                            "O(N*M) `.retain(...)` executes linear `.iter().any(...)` scan on every element",
                            "Build a `HashSet` of keys before `.retain(...)` to reduce membership checks from O(M) to O(1).",
                        )

            if loop_depth >= 1:
                if nt == "if_expression":
                    raw = source[node.start_byte : node.end_byte]
                    if (b".contains(" in raw or b".iter().any(" in raw) and b".push(" in raw:
                        cond = node.child_by_field_name("condition")
                        cons = node.child_by_field_name("consequence")
                        if cond is not None and cons is not None:
                            ctxt = _node_text(cond, source)
                            btxt = _node_text(cons, source)
                            m_dedup = CONTAINS_DEDUP_RE.search(ctxt)
                            if m_dedup:
                                vec_name = m_dedup.group(1)
                                # Skip `.any(|a| a.field == "const")` constant-literal singleton checks
                                # and loop-local `let mut vec = ...;` freshly constructed inside the loop
                                is_const_literal_any = (
                                    ".any(" in ctxt
                                    and ('== "' in ctxt or "== '" in ctxt)
                                )
                                is_loop_local_vec = False
                                p_blk = node.parent
                                while p_blk is not None:
                                    if p_blk.type in {"for_expression", "while_expression", "loop_expression"}:
                                        blk_txt = _node_text(p_blk, source)
                                        if f"let mut {vec_name}" in blk_txt or f"let {vec_name}" in blk_txt:
                                            is_loop_local_vec = True
                                        break
                                    p_blk = p_blk.parent
                                if (
                                    not is_const_literal_any
                                    and not is_loop_local_vec
                                    and f"{vec_name}.push(" in btxt
                                    and f"{vec_name}.push('" not in btxt
                                    and f"{vec_name}.push_str(" not in btxt
                                ):
                                    emit(
                                        "rust-quad-vec-contains-dedup-in-loop",
                                        "high" if loop_depth >= 2 else "medium",
                                        91 if loop_depth >= 2 else 76,
                                        node,
                                        cur_fn,
                                        f"O(N^2) linear membership guard `!{vec_name}.contains/any(...)` before `{vec_name}.push(...)` inside loop (depth {loop_depth})",
                                        f"Track seen keys in a `HashSet` alongside `{vec_name}` (or use `IndexSet`) for O(1) deduplication.",
                                    )

                if nt == "call_expression":
                    raw = source[node.start_byte : node.end_byte]

                    if (b".remove(0)" in raw or b".insert(0," in raw) and not in_const_arr:
                        txt = raw.decode("utf-8", errors="replace")
                        if REMOVE_ZERO_RE.search(txt) or INSERT_ZERO_RE.search(txt):
                            # Only flag when the mutated Vec outlives the loop (not freshly allocated each iteration)
                            fn_part = node.child_by_field_name("function")
                            recv_root = ""
                            if fn_part is not None and fn_part.type == "field_expression":
                                rv = fn_part.child_by_field_name("value")
                                if rv is not None:
                                    recv_root = _node_text(rv, source).strip().split(".")[0]
                            if not recv_root or recv_root not in loop_local_vars:
                                in_guarded_arm = False
                                in_radix_loop = False
                                anc = node.parent
                                for _ in range(8):
                                    if anc is None:
                                        break
                                    if anc.type == "match_arm" and not in_guarded_arm:
                                        pat_a = anc.child_by_field_name("pattern")
                                        if pat_a is not None and b" if " in source[pat_a.start_byte : pat_a.end_byte]:
                                            in_guarded_arm = True
                                    if anc.type in ("loop_expression", "while_expression"):
                                        loop_txt = _node_text(anc, source)
                                        if re.search(r"\b[A-Za-z_]\w*\s*(?:/=|>>=)\s*", loop_txt):
                                            in_radix_loop = True
                                        break
                                    anc = anc.parent
                                if not in_radix_loop:
                                    is_crit_shift = loop_depth >= 2 and not in_guarded_arm
                                    op = "remove(0)" if ".remove(" in txt else "insert(0, _)"
                                    emit(
                                        "rust-quad-vec-remove-or-insert-zero-in-loop",
                                        "critical" if is_crit_shift else "high",
                                        93 if is_crit_shift else 88,
                                        node,
                                        cur_fn,
                                        f"O(N^2) `Vec::{op}` memmove shift inside loop (depth {loop_depth})",
                                        "Use `VecDeque::pop_front` / `push_front` (O(1)) or single-pass `drain(..cut)` instead of shifting a `Vec` per iteration.",
                                    )

                    if (
                        loop_depth >= 2
                        and not in_consume_loop
                        and (b".find(" in raw or b".position(" in raw)
                        and (b".iter()" in raw or b".iter_mut()" in raw)
                    ):
                        txt = raw.decode("utf-8", errors="replace")
                        if LINEAR_FIND_RE.search(txt):
                            # Skip scanning a disjoint child slice owned by an enclosing `for` loop variable
                            # (e.g. `relative.simple.iter().position(...)`, `complex.parts.iter().position(...)`)
                            # or a tiny `&'static [...]` lookup slice returned from a helper.
                            recv_root = txt.split(".", 1)[0].strip().lstrip("&*")
                            is_loop_owned_child = False
                            if "." in txt.split(".iter", 1)[0]:
                                p_lp = node.parent
                                while p_lp is not None:
                                    if p_lp.type == "for_expression":
                                        pat = p_lp.child_by_field_name("pattern")
                                        if pat is not None and re.search(
                                            rf"\b{re.escape(recv_root)}\b",
                                            _node_text(pat, source),
                                        ):
                                            is_loop_owned_child = True
                                            break
                                    p_lp = p_lp.parent
                            is_static_slice_lookup = bool(
                                re.search(
                                    rf"let\s+{re.escape(recv_root)}\s*=\s*([A-Za-z_]\w*)\s*\(",
                                    source.decode("utf-8", errors="replace"),
                                )
                                and re.search(
                                    r"->\s*&'static\s*\[",
                                    source.decode("utf-8", errors="replace"),
                                )
                            )
                            if not is_loop_owned_child and not is_static_slice_lookup:
                                emit(
                                    "rust-quad-linear-find-in-loop",
                                    "high",
                                    90,
                                    node,
                                    cur_fn,
                                    f"O(N*M) linear `.iter().find/position(...)` scan inside nested loop (depth {loop_depth})",
                                    "Pre-index the searched slice into a `HashMap` / `BTreeMap` once before the loop for O(1) lookup.",
                                )

                    if loop_depth >= 2 and (b".exact_bounds()" in raw or b".bounds()" in raw):
                        fn_part = node.child_by_field_name("function")
                        if fn_part is not None and EXACT_BOUNDS_RE.search(_node_text(node, source)):
                            emit(
                                "rust-quad-invariant-bounds-in-nested-loop",
                                "high",
                                89,
                                node,
                                cur_fn,
                                f"Invariant geometry `.exact_bounds()`/`.bounds()` recomputed inside nested loop (depth {loop_depth})",
                                "Precompute bounding boxes once before the outer loop (or build a BVH/sweep-and-prune index).",
                            )

                    if (
                        loop_depth >= 2
                        and not in_io_loop
                        and not in_await_loop
                        and b"DefaultHasher::new" in raw
                        and DEFAULT_HASHER_RE.fullmatch(raw.decode("utf-8", errors="replace").strip())
                    ):
                        emit(
                            "rust-loop-default-hasher-init",
                            "medium",
                            76,
                            node,
                            cur_fn,
                            f"`DefaultHasher::new()` (SipHash) initialized inside nested loop (depth {loop_depth})",
                            "Use a fast non-cryptographic hasher (FxHash / AHash / splitmix64) for non-adversarial internal keys.",
                        )
                    elif b".clone()" in raw or b".to_vec()" in raw:
                        fn_part = node.child_by_field_name("function")
                        args_part = node.child_by_field_name("arguments")
                        if fn_part is not None and args_part is not None:
                            ftxt = _node_text(fn_part, source)
                            atxt = _node_text(args_part, source)
                            if (
                                ftxt.endswith(".entry")
                                and (".clone()" in atxt or ".to_vec()" in atxt)
                                and "Arc::clone" not in atxt
                                and "Rc::clone" not in atxt
                                and not in_await_loop
                                and not in_io_loop
                                and not (loop_depth == 1 and in_unique_key_loop)
                            ):
                                arg_exprs = [c for c in args_part.children if c.is_named]
                                if arg_exprs:
                                    first_arg = _node_text(arg_exprs[0], source).strip()
                                    if first_arg.endswith(".clone()") or first_arg.endswith(".to_vec()"):
                                        emit(
                                            "rust-loop-key-clone-before-probe",
                                            "medium",
                                            78,
                                            node,
                                            cur_fn,
                                            f"Unconditional key allocation `{first_arg}` passed to `entry()` inside loop",
                                            "Check membership with a borrowed slice/str (`contains_key`/`get_mut`) first and allocate only on miss, or use borrowed map keys / `raw_entry`.",
                                        )

                elif nt == "reference_expression" and not in_const_arr and not in_await_loop:
                    # Match `&format!(...)` directly on the reference_expression AST node so cold outer
                    # wrappers (e.g. `.map_err(...)`, `.with_context(...)`, `log_line(...)`) already set `next_cold`.
                    named_ch = [c for c in node.children if c.is_named]
                    if named_ch and named_ch[0].type == "macro_invocation":
                        fmt_node = named_ch[0]
                        mn = fmt_node.child_by_field_name("macro")
                        in_return = False
                        anc = node.parent
                        while anc is not None:
                            if anc.type == "return_expression":
                                in_return = True
                                break
                            if anc.type in {"for_expression", "while_expression", "loop_expression", "function_item"}:
                                break
                            anc = anc.parent
                        if mn is not None and source[mn.start_byte : mn.end_byte] == b"format" and not in_return:
                            is_push_str = False
                            p_args = node.parent
                            if p_args is not None and p_args.type == "arguments" and p_args.parent is not None:
                                p_fn = p_args.parent.child_by_field_name("function")
                                if p_fn is not None and _node_text(p_fn, source).endswith(".push_str"):
                                    is_push_str = True
                            is_high_fmt = is_push_str or loop_depth >= 2
                            emit(
                                "rust-loop-format-alloc",
                                "high" if is_high_fmt else "medium",
                                90 if is_push_str else (89 if loop_depth >= 2 else 78),
                                fmt_node,
                                cur_fn,
                                f"`&format!(...)` allocates a temporary `String` inside loop (depth {loop_depth}) before passing `&str`",
                                "Write directly via `std::fmt::Write::write!` into the target/scratch `String` buffer instead of allocating.",
                            )

                elif nt == "macro_invocation" and loop_depth >= 2 and not in_const_arr and not in_await_loop:
                    macro_node = node.child_by_field_name("macro")
                    if (
                        macro_node is not None
                        and source[macro_node.start_byte : macro_node.end_byte] == b"format"
                        and not _format_escapes_as_owned_string(node, source)
                    ):
                        emit(
                            "rust-loop-format-alloc",
                            "high",
                            89,
                            node,
                            cur_fn,
                            f"`format!(...)` heap `String` allocation inside nested loop (depth {loop_depth})",
                            "Write directly into a pre-allocated `&mut String` buffer via `std::fmt::Write::write!` instead of allocating per iteration.",
                        )

                elif nt == "array_expression" and loop_depth >= 2:
                    raw = source[node.start_byte : node.end_byte]
                    if raw.count(b".clone()") >= 2 and b"Arc::clone" not in raw and b"Rc::clone" not in raw:
                        emit(
                            "rust-nested-loop-invariant-clone",
                            "high",
                            90,
                            node,
                            cur_fn,
                            f"Multiple `.clone()` calls inside slice/array literal in nested loop (depth {loop_depth})",
                            "Pass borrowed references (`&[&T]`) or reuse pre-cloned values outside the inner loop.",
                        )

            elif nt == "call_expression":
                raw = source[node.start_byte : node.end_byte]
                if b"&format!(" in raw and (b"publish_handle" in raw or b"publish_rect" in raw):
                    fn_part = node.child_by_field_name("function")
                    if fn_part is not None:
                        ftxt = _node_text(fn_part, source)
                        emit(
                            "rust-loop-format-alloc",
                            "high",
                            92,
                            node,
                            cur_fn,
                            f"`{ftxt}(&format!(...))` performs double heap allocation (`String` + `Arc`/`String`) on per-frame UI path",
                            "Use a cached `Arc<str>` with `publish_shared_handle` or format into a reusable thread-local scratch buffer.",
                        )

        for ch in node.children:
            walk(
                ch,
                cur_fn,
                loop_depth,
                next_cold,
                cur_async,
                in_const_arr,
                in_await_loop,
                in_io_loop,
                in_unique_key_loop,
                in_consume_loop,
                loop_local_vars,
            )

    walk(tree.root_node, "<module>", 0, False)

    from .ast_escalation_r1_rules import analyze_r1_rules
    from .ast_escalation_r2_rules import analyze_r2_rules
    from .ast_escalation_r3_rules import analyze_r3_rules
    from .ast_escalation_r4_rules import analyze_r4_rules
    from .ast_escalation_r5_rules import analyze_r5_rules

    findings.extend(
        analyze_r1_rules(
            rel_path,
            source,
            tree.root_node,
            _has_test_attr,
            _is_cold_node,
            _ident_escapes_loop,
            LOOP_NODES,
        )
    )
    findings.extend(
        analyze_r2_rules(
            rel_path,
            source,
            tree.root_node,
            _has_test_attr,
            _is_cold_node,
            _ident_escapes_loop,
            LOOP_NODES,
        )
    )
    findings.extend(
        analyze_r3_rules(
            rel_path,
            source,
            tree.root_node,
            _has_test_attr,
            _is_cold_node,
            _ident_escapes_loop,
            LOOP_NODES,
        )
    )
    findings.extend(
        analyze_r4_rules(
            rel_path,
            source,
            tree.root_node,
            _has_test_attr,
            _is_cold_node,
            _ident_escapes_loop,
            LOOP_NODES,
        )
    )
    findings.extend(
        analyze_r5_rules(
            rel_path,
            source,
            tree.root_node,
            _has_test_attr,
            _is_cold_node,
            _ident_escapes_loop,
            LOOP_NODES,
        )
    )
    return findings


def _analyze_one(item: tuple[str, str]) -> list[Finding]:
    abs_path, rel_path = item
    try:
        with open(abs_path, "rb") as f:
            data = f.read()
    except OSError:
        return []
    return analyze_source(rel_path, data)


def analyze_files(files: Iterable[tuple[str, str]]) -> list[Finding]:
    file_list = list(files)
    if not file_list:
        return []
    workers = min(max(os.cpu_count() or 4, 2), 8)
    if len(file_list) < 16:
        out: list[Finding] = []
        for item in file_list:
            out.extend(_analyze_one(item))
        return out
    out: list[Finding] = []
    with ProcessPoolExecutor(max_workers=workers) as pool:
        for res in pool.map(_analyze_one, file_list, chunksize=8):
            out.extend(res)
    return out
