"""Registered rule catalog for perf-lab-rust (Tiers 1-5)."""

from __future__ import annotations

from dataclasses import dataclass

AST_TOOL = "rust-ast"
SYMBOLIC_TOOL = "rust-symbolic"


@dataclass(frozen=True)
class RuleMeta:
    id: str
    tool: str
    severity: str
    score: int
    tier: int
    description: str

    def to_dict(self) -> dict[str, object]:
        return {
            "id": self.id,
            "tool": self.tool,
            "severity": self.severity,
            "score": self.score,
            "tier": self.tier,
            "description": self.description,
        }


ALL_RULES: list[RuleMeta] = [
    # --- Tier 1: Local allocation, clone, hashing, String/format, Vec-growth ---
    RuleMeta(
        id="rust-loop-local-collection-alloc",
        tool=AST_TOOL,
        severity="high",
        score=88,
        tier=1,
        description="Non-escaping HashMap/HashSet/BTreeMap/BTreeSet/Vec allocated and dropped every loop iteration",
    ),
    RuleMeta(
        id="rust-loop-collect-fixed-slice-match",
        tool=AST_TOOL,
        severity="critical",
        score=95,
        tier=1,
        description="Iterator collected into heap Vec inside loop solely for fixed-length slice pattern matching",
    ),
    RuleMeta(
        id="rust-loop-local-collect-vec",
        tool=AST_TOOL,
        severity="high",
        score=90,
        tier=1,
        description="Non-escaping .collect::<Vec<_>>() or Option<Vec<_>> inside loop body",
    ),
    RuleMeta(
        id="rust-loop-scratch-vec-extend",
        tool=AST_TOOL,
        severity="high",
        score=91,
        tier=1,
        description="Loop-local vec![val; len] scratch buffer immediately copied into outer Vec via extend_from_slice",
    ),
    RuleMeta(
        id="rust-loop-format-alloc",
        tool=AST_TOOL,
        severity="high",
        score=89,
        tier=1,
        description="format!() heap String allocation on non-error hot path in nested loop or write!/sink argument",
    ),
    RuleMeta(
        id="rust-nested-loop-invariant-clone",
        tool=AST_TOOL,
        severity="high",
        score=88,
        tier=1,
        description="Redundant .clone() / .to_vec() of loop-invariant or dead-field value inside loop",
    ),
    RuleMeta(
        id="rust-loop-key-clone-before-probe",
        tool=AST_TOOL,
        severity="medium",
        score=78,
        tier=1,
        description="Unconditional .clone() or .to_vec() key allocation passed to HashMap::entry / HashSet::insert in loop",
    ),
    RuleMeta(
        id="rust-loop-default-hasher-init",
        tool=AST_TOOL,
        severity="high",
        score=84,
        tier=1,
        description="DefaultHasher::new() SipHash initialization inside loop body",
    ),
    RuleMeta(
        id="rust-loop-unreserved-vec-known-len",
        tool=AST_TOOL,
        severity="medium",
        score=80,
        tier=1,
        description="Multiple unreserved Vec::new() buffers grown inside an inner loop over a slice with known length",
    ),
    RuleMeta(
        id="rust-z3-bounded-vec-in-nested-loop",
        tool=SYMBOLIC_TOOL,
        severity="high",
        score=85,
        tier=1,
        description="Z3-proven small-bounded vec![init; len] (<= 32 elements) inside nested loop eligible for stack array",
    ),
    # --- Tier 2: Superlinear O(N^2)+ algorithms, linear scans in loops, missing spatial index ---
    RuleMeta(
        id="rust-quad-vec-remove-or-insert-zero-in-loop",
        tool=AST_TOOL,
        severity="critical",
        score=93,
        tier=2,
        description="O(N^2) Vec::remove(0) or Vec::insert(0, _) memmove shifting inside a loop",
    ),
    RuleMeta(
        id="rust-quad-vec-contains-dedup-in-loop",
        tool=AST_TOOL,
        severity="high",
        score=91,
        tier=2,
        description="O(N^2) linear Vec::contains / .iter().any() deduplication guard before Vec::push inside a loop",
    ),
    RuleMeta(
        id="rust-quad-linear-find-in-loop",
        tool=AST_TOOL,
        severity="high",
        score=90,
        tier=2,
        description="O(N*M) linear .iter().find() / .iter().position() scan inside a loop over an unindexed slice/Vec",
    ),
    RuleMeta(
        id="rust-quad-retain-linear-scan",
        tool=AST_TOOL,
        severity="high",
        score=89,
        tier=2,
        description="O(N*M) .retain() calling linear .iter().any() or .retain() inside an outer loop",
    ),
    RuleMeta(
        id="rust-quad-fixpoint-full-scan",
        tool=AST_TOOL,
        severity="critical",
        score=94,
        tier=2,
        description="O(N^2 log N)+ monotone graph-growth fixpoint loop rescanning full slice instead of BFS frontier queue",
    ),
    RuleMeta(
        id="rust-quad-self-pair-no-spatial-index",
        tool=AST_TOOL,
        severity="high",
        score=92,
        tier=2,
        description="O(N^2) unindexed all-pairs self-join loop without sweep-and-prune break or spatial index",
    ),
    RuleMeta(
        id="rust-quad-invariant-bounds-in-nested-loop",
        tool=AST_TOOL,
        severity="high",
        score=89,
        tier=2,
        description="Recomputing .exact_bounds() / .bounds() on inner-loop geometry inside nested loop without caching",
    ),
    RuleMeta(
        id="rust-z3-polynomial-loop-degree",
        tool=SYMBOLIC_TOOL,
        severity="critical",
        score=96,
        tier=2,
        description="Z3-verified cubic or higher O(N^3)+ nested loop degree over unbounded runtime slice lengths",
    ),
    # --- Tier 3: Per-frame GPU/UI stalls, serial CSG booleans, lock-held I/O & deadlock inversion ---
    RuleMeta(
        id="rust-t3-serde-json-hash-key",
        tool=AST_TOOL,
        severity="high",
        score=91,
        tier=3,
        description="serde_json::to_string() or format!() heap-allocated solely to feed .hash(&mut hasher) on cache-key path",
    ),
    RuleMeta(
        id="rust-t3-mutex-held-across-heavy-io-or-gpu",
        tool=AST_TOOL,
        severity="critical",
        score=94,
        tier=3,
        description="Mutex/RwLock guard held across GPU buffer upload, texture upload, synchronous disk I/O, or B-rep tessellation",
    ),
    RuleMeta(
        id="rust-t3-gpu-poll-wait-in-pass",
        tool=AST_TOOL,
        severity="critical",
        score=95,
        tier=3,
        description="Synchronous GPU queue drain (device.poll(Wait) / self.wait(queue.submit)) stalling CPU-GPU pipelining",
    ),
    RuleMeta(
        id="rust-t3-gpu-buffer-upload-in-nested-loop",
        tool=AST_TOOL,
        severity="high",
        score=92,
        tier=3,
        description="Per-frame GPU buffer allocation or nested-loop staging Vec collect + queue.write_buffer upload",
    ),
    RuleMeta(
        id="rust-t3-blocking-recv-in-drop",
        tool=AST_TOOL,
        severity="critical",
        score=93,
        tier=3,
        description="Unbounded blocking channel Receiver::recv() inside Drop::drop stalling the UI/owner thread",
    ),
    RuleMeta(
        id="rust-t3-wouldblock-sleep-poll-loop",
        tool=AST_TOOL,
        severity="high",
        score=89,
        tier=3,
        description="Non-blocking WouldBlock arm busy-polling with std::thread::sleep inside accept/read loop",
    ),
    RuleMeta(
        id="rust-t3-serial-boolean-in-loop",
        tool=AST_TOOL,
        severity="critical",
        score=95,
        tier=3,
        description="Sequential CSG 3D/2D boolean fold inside loop instead of batched union_all / compound cut",
    ),
    RuleMeta(
        id="rust-z3-lock-order-inversion",
        tool=SYMBOLIC_TOOL,
        severity="critical",
        score=96,
        tier=3,
        description="Z3-proven AB-BA static lock-order inversion cycle across functions (deadlock & contention hazard)",
    ),
    # --- Tier 4: Cross-boundary recomputation cascades, invalidation storms, whole-model clones ---
    RuleMeta(
        id="rust-t4-cache-wipe-clear-on-cap",
        tool=AST_TOOL,
        severity="critical",
        score=95,
        tier=4,
        description="Full cache .clear() wipe on capacity threshold causing frame-by-frame thrashing storm instead of LRU eviction",
    ),
    RuleMeta(
        id="rust-t4-clone-self-for-field-diff",
        tool=AST_TOOL,
        severity="high",
        score=92,
        tier=4,
        description="Full aggregate .clone() solely for field equality check (*self == cloned) or rollback swap",
    ),
    RuleMeta(
        id="rust-t4-json-dom-roundtrip-for-hash",
        tool=AST_TOOL,
        severity="high",
        score=91,
        tier=4,
        description="Full serde_json DOM parse + re-serialize for hashing, or unbounded to_string() before size-limit check",
    ),
    RuleMeta(
        id="rust-t4-duplicate-full-brep-copy-in-block",
        tool=AST_TOOL,
        severity="critical",
        score=94,
        tier=4,
        description="Repeated full-body brep_copy / brep_copy_mapped / rebuild_native on the same immutable source in one scope",
    ),
    RuleMeta(
        id="rust-t4-sliding-level-recompute",
        tool=AST_TOOL,
        severity="high",
        score=90,
        tier=4,
        description="Sliding-window loop calling self.method(level) and self.method(level + 1) without carrying prior result",
    ),
    RuleMeta(
        id="rust-t4-coarse-scene-gpu-reupload",
        tool=AST_TOOL,
        severity="critical",
        score=95,
        tier=4,
        description="Coarse scene-upload function unconditionally recreating >= 4 GPU buffers without per-stream dirty checks",
    ),
    # --- Tier 5: Systemic OOM amplification, unbounded global leaks, detached thread storms, UI freezes ---
    RuleMeta(
        id="rust-t5-fs-read-equality-or-zip-buffer",
        tool=AST_TOOL,
        severity="critical",
        score=97,
        tier=5,
        description="Unbounded fs::read(a) ==/!= fs::read(b) loading two full files into RAM simultaneously, or full-archive read into RAM before ZIP parsing",
    ),
    RuleMeta(
        id="rust-t5-unbounded-static-mutex-collection",
        tool=AST_TOOL,
        severity="critical",
        score=96,
        tier=5,
        description="Process-global static Mutex<Vec/HashMap/BTreeMap> growing via push/insert with zero cap or eviction",
    ),
    RuleMeta(
        id="rust-t5-box-leak-double-string-intern",
        tool=AST_TOOL,
        severity="high",
        score=92,
        tier=5,
        description="Box::leak(s.to_string()) paired with map.insert(s.to_string()) double-allocating and permanently leaking interned strings",
    ),
    RuleMeta(
        id="rust-t5-detached-thread-spawn-with-arc-state",
        tool=AST_TOOL,
        severity="critical",
        score=95,
        tier=5,
        description="Uncapped detached OS thread spawn (let _ = thread::Builder::new()...spawn) cloning Arc/model state without cancellation",
    ),
    RuleMeta(
        id="rust-t5-zero-padded-gpu-buffer-init",
        tool=AST_TOOL,
        severity="critical",
        score=95,
        tier=5,
        description="CPU zero-fill resize(..., 0) followed by buffer_init uploading an over-allocated zero tail (~4.5x RAM/VRAM amplification)",
    ),
    RuleMeta(
        id="rust-t5-unvirtualized-scroll-area",
        tool=AST_TOOL,
        severity="high",
        score=91,
        tier=5,
        description="Unvirtualized egui::ScrollArea::show() running a collection loop per frame instead of show_rows/show_viewport",
    ),
]
