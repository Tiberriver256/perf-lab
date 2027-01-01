"""Positive and zero-FP negative unit tests for perf-lab-rust (Tiers 1-5)."""

from __future__ import annotations

import unittest

from perf_lab_rust.ast_analyzer import analyze_source
from perf_lab_rust.symbolic_analyzer import analyze_source_symbolic


class TestAllTierRustRules(unittest.TestCase):
    def _rules(self, code: str) -> set[str]:
        ast_f = analyze_source("src/lib.rs", code.encode("utf-8"))
        sym_f = analyze_source_symbolic("src/lib.rs", code.encode("utf-8"))
        return {f.rule for f in ast_f + sym_f}

    def test_loop_local_collection_positive_and_negative(self) -> None:
        bad = """
        use std::collections::HashSet;
        fn walk(groups: &[Vec<u32>]) -> usize {
            let mut count = 0;
            for g in groups {
                let mut seen = HashSet::new();
                for &x in g {
                    if seen.insert(x) { count += 1; }
                }
            }
            count
        }
        """
        self.assertIn("rust-loop-local-collection-alloc", self._rules(bad))

        good_escaping = """
        use std::collections::HashSet;
        fn build(groups: &[Vec<u32>]) -> Vec<HashSet<u32>> {
            let mut out = Vec::new();
            for g in groups {
                let mut seen = HashSet::new();
                for &x in g { seen.insert(x); }
                out.push(seen);
            }
            out
        }
        """
        self.assertNotIn("rust-loop-local-collection-alloc", self._rules(good_escaping))

    def test_collect_fixed_slice_match_positive_and_negative(self) -> None:
        bad = """
        fn parse(lines: &[&str]) -> Vec<[f64; 3]> {
            let mut out = Vec::new();
            for line in lines {
                let c: Vec<f64> = line.split_whitespace().take(3).filter_map(|x| x.parse().ok()).collect();
                if let [x, y, z] = c[..] {
                    out.push([x, y, z]);
                }
            }
            out
        }
        """
        self.assertIn("rust-loop-collect-fixed-slice-match", self._rules(bad))

        good = """
        fn parse(lines: &[&str]) -> Vec<[f64; 3]> {
            let mut out = Vec::new();
            for line in lines {
                let mut it = line.split_whitespace().filter_map(|x| x.parse::<f64>().ok());
                if let (Some(x), Some(y), Some(z)) = (it.next(), it.next(), it.next()) {
                    out.push([x, y, z]);
                }
            }
            out
        }
        """
        self.assertNotIn("rust-loop-collect-fixed-slice-match", self._rules(good))

    def test_scratch_vec_extend_positive(self) -> None:
        bad = """
        fn assemble(n: usize, unknowns: usize, aeq: &mut Vec<f64>) {
            for _ in 0..n {
                let mut row = vec![0.0; unknowns];
                row[0] = 1.0;
                aeq.extend_from_slice(&row);
            }
        }
        """
        self.assertIn("rust-loop-scratch-vec-extend", self._rules(bad))

    def test_format_alloc_skips_error_paths(self) -> None:
        bad = """
        fn emit(faces: &[Vec<u32>], out: &mut String) {
            for f in faces {
                for &e in f {
                    out.push_str(&format!("#{e}"));
                }
            }
        }
        """
        self.assertIn("rust-loop-format-alloc", self._rules(bad))

        good_owned_vec_push = """
        fn collect_labels(faces: &[Vec<u32>], out: &mut Vec<String>) {
            for f in faces {
                for &e in f {
                    out.push(format!("#{e}"));
                }
            }
        }
        """
        self.assertNotIn("rust-loop-format-alloc", self._rules(good_owned_vec_push))

        good_err = """
        fn validate(faces: &[Vec<u32>]) -> Result<(), String> {
            for f in faces {
                for &e in f {
                    if e == 0 {
                        return Err(format!("bad edge {e}"));
                    }
                }
            }
            Ok(())
        }
        """
        self.assertNotIn("rust-loop-format-alloc", self._rules(good_err))

    def test_default_hasher_and_key_clone(self) -> None:
        bad = """
        use std::collections::{HashMap, hash_map::DefaultHasher};
        fn index(batches: &[Vec<Vec<u64>>]) -> HashMap<Vec<u64>, u64> {
            let mut m = HashMap::new();
            for batch in batches {
                for k in batch {
                    let mut h = DefaultHasher::new();
                    *m.entry(k.clone()).or_insert(0) += 1;
                }
            }
            m
        }
        """
        rules = self._rules(bad)
        self.assertIn("rust-loop-default-hasher-init", rules)
        self.assertIn("rust-loop-key-clone-before-probe", rules)

    def test_z3_bounded_vec_in_nested_loop(self) -> None:
        bad = """
        fn fill_hole(n: usize) -> f64 {
            let mut total = 0.0;
            for d in 1..=9 {
                for _ in 0..n {
                    let mut s = vec![0.0; d + 1];
                    s[0] = 1.0;
                    total += s[0];
                }
            }
            total
        }
        """
        self.assertIn("rust-z3-bounded-vec-in-nested-loop", self._rules(bad))

        good_unbounded = """
        fn fill_hole(n: usize, big: usize) -> f64 {
            let mut total = 0.0;
            for _ in 0..n {
                for _ in 0..4 {
                    let mut s = vec![0.0; big + 1];
                    s[0] = 1.0;
                    total += s[0];
                }
            }
            total
        }
        """
        self.assertNotIn("rust-z3-bounded-vec-in-nested-loop", self._rules(good_unbounded))

    def test_tier2_vec_remove_zero_and_dedup(self) -> None:
        bad = """
        fn drain_and_dedup(mut q: Vec<u32>, src: &[u32]) -> Vec<u32> {
            let mut out = Vec::new();
            while !q.is_empty() {
                let x = q.remove(0);
                if !out.contains(&x) {
                    out.push(x);
                }
            }
            for &s in src {
                if !out.iter().any(|y| *y == s) {
                    out.push(s);
                }
            }
            out
        }
        """
        rules = self._rules(bad)
        self.assertIn("rust-quad-vec-remove-or-insert-zero-in-loop", rules)
        self.assertIn("rust-quad-vec-contains-dedup-in-loop", rules)

    def test_tier2_fixpoint_and_retain_and_cubic_z3(self) -> None:
        bad = """
        use std::collections::BTreeMap;
        fn grow(part: &[usize], hs: &[f64]) -> usize {
            let mut taker: BTreeMap<usize, usize> = BTreeMap::new();
            loop {
                let before = taker.len();
                for &t in part {
                    if taker.contains_key(&t) { continue; }
                    taker.insert(t, 1);
                }
                if taker.len() == before { break; }
            }
            let mut count = 0;
            for i in 0..hs.len() {
                for j in (i + 1)..hs.len() {
                    for k in (j + 1)..hs.len() {
                        count += i + j + k;
                    }
                }
            }
            count
        }
        """
        rules = self._rules(bad)
        self.assertIn("rust-quad-fixpoint-full-scan", rules)
        self.assertIn("rust-z3-polynomial-loop-degree", rules)

        good_const = """
        fn tiny_3x3() -> usize {
            let mut s = 0;
            for i in 0..3 {
                for j in 0..3 {
                    for k in 0..3 {
                        s += i + j + k;
                    }
                }
            }
            s
        }
        """
        self.assertNotIn("rust-z3-polynomial-loop-degree", self._rules(good_const))

    def test_tier3_serde_hash_lock_gpu_drop_and_z3_deadlock(self) -> None:
        bad = """
        fn digest(state: &State) -> u64 {
            let mut h = DefaultHasher::new();
            serde_json::to_string(&state.threads).unwrap_or_default().hash(&mut h);
            h.finish()
        }
        fn upload(&self, queue: &wgpu::Queue, bytes: &[u8]) {
            let mut taken = self.taken.lock().unwrap();
            queue.write_buffer(&self.buf, *taken, bytes);
            *taken += bytes.len() as u64;
        }
        impl Drop for Autosaver {
            fn drop(&mut self) {
                if let Some(w) = self.writing.take() {
                    let _ = w.done.recv();
                }
            }
        }
        fn accept_loop(listener: &TcpListener) {
            loop {
                match listener.accept() {
                    Ok((s, _)) => handle(s),
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        std::thread::sleep(ACCEPT_POLL);
                        continue;
                    }
                    Err(_) => break,
                }
            }
        }
        fn cut_all(mut body: Body, plates: &[Body]) -> Body {
            for p in plates {
                body = solidcraft_kernel::boolean(&body, p, BoolOp::Cut).unwrap();
            }
            body
        }
        fn active_for(op: &str) {
            let route = ROUTE.read().unwrap();
            let reg = REGISTERED.read().unwrap();
            use_both(&route, &reg);
        }
        fn registered() {
            let all = REGISTERED.read().unwrap();
            let route = ROUTE.read().unwrap();
            use_both(&all, &route);
        }
        """
        rules = self._rules(bad)
        self.assertIn("rust-t3-serde-json-hash-key", rules)
        self.assertIn("rust-t3-mutex-held-across-heavy-io-or-gpu", rules)
        self.assertIn("rust-t3-blocking-recv-in-drop", rules)
        self.assertIn("rust-t3-wouldblock-sleep-poll-loop", rules)
        self.assertIn("rust-t3-serial-boolean-in-loop", rules)
        self.assertIn("rust-z3-lock-order-inversion", rules)

        good_ordered = """
        fn a() {
            let r = ROUTE.read().unwrap();
            let g = REGISTERED.read().unwrap();
            use_both(&r, &g);
        }
        fn b() {
            let r = ROUTE.read().unwrap();
            drop(r);
            let g = REGISTERED.read().unwrap();
            use_one(&g);
        }
        """
        self.assertNotIn("rust-z3-lock-order-inversion", self._rules(good_ordered))

    def test_tier4_cache_wipe_clone_diff_json_brep_sliding_and_gpu_upload(self) -> None:
        bad = """
        fn put_cache(map: &mut HashMap<u64, Vec<u8>>, k: u64, v: Vec<u8>) {
            if map.len() >= MAX_CACHE_ENTRIES {
                map.clear();
            }
            map.insert(k, v);
        }
        fn only_hidden_changed(&self, previous: &Doc) -> bool {
            let mut other = previous.clone();
            other.hidden = self.hidden.clone();
            *self == other
        }
        fn hash_payload(bytes: &[u8], hasher: &mut Sha256) {
            let v: serde_json::Value = serde_json::from_slice(bytes).unwrap();
            let out = serde_json::to_vec(&v).unwrap();
            hasher.update(&out);
        }
        fn union_retry(ctx: &mut Ctx, target: &Body) {
            let a = brep_copy(ctx, target);
            let b = brep_copy(ctx, target);
            use_both(a, b);
        }
        fn refine(&self, levels: usize) -> f64 {
            let mut err = 0.0;
            for level in 0..levels {
                let coarse = self.eval_level(level);
                let fine = self.eval_level(level + 1);
                err += (fine - coarse).abs();
            }
            err
        }
        fn upload_scene(&mut self, device: &Device) {
            self.verts = upload(device, "sc_verts", &[]);
            self.edges = upload(device, "sc_edges", &[]);
            self.faces = upload(device, "sc_faces", &[]);
            self.lines = upload(device, "sc_lines", &[]);
            self.hover = upload(device, "sc_hover", &[]);
            self.sel = upload(device, "sc_sel", &[]);
        }
        """
        rules = self._rules(bad)
        self.assertIn("rust-t4-cache-wipe-clear-on-cap", rules)
        self.assertIn("rust-t4-clone-self-for-field-diff", rules)
        self.assertIn("rust-t4-json-dom-roundtrip-for-hash", rules)
        self.assertIn("rust-t4-duplicate-full-brep-copy-in-block", rules)
        self.assertIn("rust-t4-sliding-level-recompute", rules)
        self.assertIn("rust-t4-coarse-scene-gpu-reupload", rules)

    def test_tier5_oom_static_leak_box_leak_detached_thread_zero_pad_and_scroll(self) -> None:
        bad = """
        static ATTEMPT_LOG: Mutex<Vec<String>> = Mutex::new(Vec::new());
        fn record(msg: String) {
            ATTEMPT_LOG.lock().unwrap().push(msg);
        }
        fn move_no_replace(from: &Path, to: &Path) -> io::Result<bool> {
            if std::fs::read(from)? != std::fs::read(to)? {
                return Ok(false);
            }
            Ok(true)
        }
        fn intern(map: &mut HashMap<String, &'static str>, s: &str) -> &'static str {
            let leaked: &'static str = Box::leak(s.to_string().into_boxed_str());
            map.insert(s.to_string(), leaked);
            leaked
        }
        fn keep_weld_preview(state: Arc<ModelState>) {
            let cloned = Arc::clone(&state);
            let _ = std::thread::Builder::new().name("weld".into()).spawn(move || {
                compute(cloned);
            });
        }
        fn arena_new(device: &Device, mut vertices: Vec<u8>, room: usize) -> Buffer {
            vertices.resize(room, 0);
            buffer_init(device, &vertices)
        }
        fn show_rows_bad(ui: &mut egui::Ui, rows: &[String]) {
            egui::ScrollArea::vertical().show(ui, |ui| {
                for row in rows {
                    ui.label(row);
                }
            });
        }
        """
        rules = self._rules(bad)
        self.assertIn("rust-t5-fs-read-equality-or-zip-buffer", rules)
        self.assertIn("rust-t5-unbounded-static-mutex-collection", rules)
        self.assertIn("rust-t5-box-leak-double-string-intern", rules)
        self.assertIn("rust-t5-detached-thread-spawn-with-arc-state", rules)
        self.assertIn("rust-t5-zero-padded-gpu-buffer-init", rules)
        self.assertIn("rust-t5-unvirtualized-scroll-area", rules)

        good_bounded_and_virtualized = """
        static BOUNDED_CACHE: Mutex<HashMap<u64, u64>> = Mutex::new(HashMap::new());
        fn insert_bounded(k: u64, v: u64) {
            let mut g = BOUNDED_CACHE.lock().unwrap();
            if g.len() > 64 { g.remove(&k); }
            g.insert(k, v);
        }
        fn show_rows_good(ui: &mut egui::Ui, rows: &[String]) {
            egui::ScrollArea::vertical().show_rows(ui, 18.0, rows.len(), |ui, range| {
                for row in &rows[range] {
                    ui.label(row);
                }
            });
        }
        """
        good_rules = self._rules(good_bounded_and_virtualized)
        self.assertNotIn("rust-t5-unbounded-static-mutex-collection", good_rules)
        self.assertNotIn("rust-t5-unvirtualized-scroll-area", good_rules)

    def test_cfg_test_excluded(self) -> None:
        test_mod = """
        #[cfg(test)]
        mod tests {
            use std::collections::HashSet;
            fn helper(xs: &[u32]) {
                for _ in xs {
                    let mut s = HashSet::new();
                    s.insert(1);
                }
            }
        }
        """
        self.assertEqual(self._rules(test_mod), set())

    def test_radix_insert_zero_loop_not_flagged(self) -> None:
        radix_code = """
        fn get_numbered_id(mut num: usize) -> String {
            const CHARS: &[u8] = b"etaoinshrdlucwmfygpbTAOISWCBvkxjqzPHFMDRELNGUKVYJQZX_$";
            let mut out = Vec::new();
            loop {
                out.insert(0, CHARS[num % CHARS.len()]);
                num /= CHARS.len();
                if num == 0 {
                    break;
                }
            }
            String::from_utf8(out).unwrap()
        }
        """
        self.assertNotIn("rust-quad-vec-remove-or-insert-zero-in-loop", self._rules(radix_code))


if __name__ == "__main__":
    unittest.main()
