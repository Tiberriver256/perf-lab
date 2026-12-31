"""Positive and zero-FP negative unit tests for escalating-ladder Rust rules (Rounds 1-5)."""

from __future__ import annotations

import unittest

from perf_lab_rust.ast_analyzer import analyze_source
from perf_lab_rust.symbolic_analyzer import analyze_source_symbolic


class TestEscalationRustRules(unittest.TestCase):
    def _rules(self, code: str) -> set[str]:
        ast_f = analyze_source("src/lib.rs", code.encode("utf-8"))
        sym_f = analyze_source_symbolic("src/lib.rs", code.encode("utf-8"))
        return {f.rule for f in ast_f + sym_f}

    def test_r1_alloc_in_par_for_each(self) -> None:
        bad = """
        fn rasterize(tiles: usize) {
            (0..tiles).into_par_iter().for_each(|tile| {
                let mut depth = vec![0.0f32; 4096];
                depth[0] = tile as f32;
                use_slice(&depth);
            });
        }
        """
        self.assertIn("rust-r1-alloc-in-par-for-each", self._rules(bad))

        bad_helper = """
        fn render_tile(tile: usize) {
            let mut depth = vec![0.0f32; 4096];
            depth[0] = tile as f32;
            use_slice(&depth);
        }
        fn rasterize(tiles: usize) {
            (0..tiles).into_par_iter().for_each(|tile| {
                render_tile(tile);
            });
        }
        """
        self.assertIn("rust-r1-alloc-in-par-for-each", self._rules(bad_helper))

        good_init = """
        fn rasterize(tiles: usize) {
            (0..tiles).into_par_iter().for_each_init(
                || vec![0.0f32; 4096],
                |depth, tile| {
                    depth.fill(0.0);
                    depth[0] = tile as f32;
                    use_slice(depth);
                },
            );
        }
        """
        self.assertNotIn("rust-r1-alloc-in-par-for-each", self._rules(good_init))

    def test_r1_to_vec_into_copy_from_slice(self) -> None:
        bad = """
        fn pack(uniforms: &[f32], data: &mut [u8]) {
            for (i, v) in uniforms.iter().enumerate() {
                let bytes = v.to_ne_bytes().to_vec();
                let off = i * 4;
                data[off..off + bytes.len()].copy_from_slice(&bytes);
            }
        }
        """
        self.assertIn("rust-r1-to-vec-into-copy-from-slice", self._rules(bad))

        good = """
        fn pack(uniforms: &[f32], data: &mut [u8]) {
            for (i, v) in uniforms.iter().enumerate() {
                let off = i * 4;
                data[off..off + 4].copy_from_slice(&v.to_ne_bytes());
            }
        }
        """
        self.assertNotIn("rust-r1-to-vec-into-copy-from-slice", self._rules(good))

    def test_r1_redundant_map_double_probe(self) -> None:
        bad = """
        fn cache_insert(&mut self, key: u64, val: u32) {
            let old = self.current.get(&key).copied().unwrap_or(0);
            if self.current.contains_key(&key) || self.current.len() < 1024 {
                self.current.insert(key, val + old);
            }
        }
        """
        self.assertIn("rust-r1-redundant-map-double-probe", self._rules(bad))

        good_entry = """
        fn cache_insert(&mut self, key: u64, val: u32) {
            match self.current.entry(key) {
                Entry::Occupied(mut e) => { *e.get_mut() += val; }
                Entry::Vacant(e) => { e.insert(val); }
            }
        }
        """
        self.assertNotIn("rust-r1-redundant-map-double-probe", self._rules(good_entry))

    def test_r1_powf_base10_in_loop(self) -> None:
        bad = """
        fn compress(samples: &mut [f32], reduction: &[f32]) {
            for i in 0..samples.len() {
                let gain = 10f32.powf(-reduction[i] / 20.0);
                samples[i] *= gain;
            }
        }
        """
        self.assertIn("rust-r1-powf-base10-in-loop", self._rules(bad))

        good_exp = """
        fn compress(samples: &mut [f32], reduction: &[f32]) {
            const NEG_LN10_20: f32 = -std::f32::consts::LN_10 / 20.0;
            for i in 0..samples.len() {
                let gain = (reduction[i] * NEG_LN10_20).exp();
                samples[i] *= gain;
            }
        }
        """
        self.assertNotIn("rust-r1-powf-base10-in-loop", self._rules(good_exp))

    def test_r1_hashmap_vec_adjacency(self) -> None:
        bad = """
        fn smooth(tris: &[[u32; 3]]) -> usize {
            let mut faces_at: HashMap<u32, Vec<usize>> = HashMap::new();
            for (f, t) in tris.iter().enumerate() {
                for &v in t {
                    faces_at.entry(v).or_default().push(f);
                }
            }
            faces_at.len()
        }
        """
        self.assertIn("rust-r1-hashmap-vec-adjacency", self._rules(bad))

        good_returned = """
        fn build_map(tris: &[[u32; 3]]) -> HashMap<u32, Vec<usize>> {
            let mut faces_at: HashMap<u32, Vec<usize>> = HashMap::new();
            for (f, t) in tris.iter().enumerate() {
                for &v in t {
                    faces_at.entry(v).or_default().push(f);
                }
            }
            faces_at
        }
        """
        self.assertNotIn("rust-r1-hashmap-vec-adjacency", self._rules(good_returned))

    def test_z3_bounds_checked_fir_loop(self) -> None:
        bad = """
        fn true_peak(channel: &[f32], phases: &[[f64; 12]; 4]) -> f64 {
            let mut peak = 0.0f64;
            let tail = 11;
            for n in 0..channel.len() + tail {
                for phase in phases {
                    let mut acc = 0.0;
                    for (k, c) in phase.iter().enumerate() {
                        if let Some(&s) = channel.get(n.wrapping_sub(k)) {
                            acc += c * f64::from(s);
                        }
                    }
                    peak = peak.max(acc.abs());
                }
            }
            peak
        }
        """
        self.assertIn("rust-z3-bounds-checked-fir-loop", self._rules(bad))

        good_windows = """
        fn true_peak(channel: &[f32], phase: &[f64; 12]) -> f64 {
            let mut peak = 0.0f64;
            for w in channel.windows(12) {
                let mut acc = 0.0;
                for i in 0..12 {
                    acc += phase[i] * f64::from(w[i]);
                }
                peak = peak.max(acc.abs());
            }
            peak
        }
        """
        self.assertNotIn("rust-z3-bounds-checked-fir-loop", self._rules(good_windows))


if __name__ == "__main__":
    unittest.main()
