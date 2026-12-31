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

    def test_r2_par_chunks_per_pixel_transcendental(self) -> None:
        bad = """
        fn print_frame(rgba: &mut [u8], frame: &[f32]) {
            rgba.par_chunks_mut(4).zip(frame.par_iter()).for_each(|(out, &v)| {
                let s = v.powf(1.0 / 2.4);
                out[0] = (s * 255.0).round() as u8;
            });
        }
        """
        self.assertIn("rust-r2-par-chunks-per-pixel-transcendental", self._rules(bad))

        good_rows = """
        fn print_frame(rgba: &mut [u8], width: usize, lut: &[u8; 512]) {
            rgba.par_chunks_mut(width * 4).for_each(|row| {
                for px in row.chunks_exact_mut(4) {
                    px[0] = lut[0];
                }
            });
        }
        """
        self.assertNotIn("rust-r2-par-chunks-per-pixel-transcendental", self._rules(good_rows))

    def test_r2_2d_stencil_bilinear_samples(self) -> None:
        bad = """
        fn add_upsampled(dst: &mut [f32], coarse: &Img, w: usize, h: usize, du: f32, dv: f32) {
            for y in 0..h {
                for x in 0..w {
                    let (u, v) = (x as f32 * du, y as f32 * dv);
                    let s = coarse.sample(u - du, v)
                        + coarse.sample(u + du, v)
                        + coarse.sample(u, v - dv)
                        + coarse.sample(u, v + dv);
                    dst[y * w + x] += s;
                }
            }
        }
        """
        self.assertIn("rust-r2-2d-stencil-bilinear-samples", self._rules(bad))

        good_single = """
        fn copy_img(dst: &mut [f32], coarse: &Img, w: usize, h: usize, du: f32, dv: f32) {
            for y in 0..h {
                for x in 0..w {
                    dst[y * w + x] = coarse.sample(x as f32 * du, y as f32 * dv);
                }
            }
        }
        """
        self.assertNotIn("rust-r2-2d-stencil-bilinear-samples", self._rules(good_single))

    def test_r2_rem_euclid_in_nested_loop_and_z3_wrap_mod(self) -> None:
        bad_downsample = """
        fn downsample(src: &[f32], w: usize, h: usize, out: &mut [f32]) {
            for y in 0..h / 2 {
                for x in 0..w / 2 {
                    let mut sum = 0.0;
                    for dy in -1i64..=2 {
                        for dx in -1i64..=2 {
                            let sx = (x as i64 * 2 + dx).rem_euclid(w as i64) as usize;
                            sum += src[sx];
                        }
                    }
                    out[y * (w / 2) + x] = sum;
                }
            }
        }
        """
        self.assertIn("rust-r2-rem-euclid-or-mod-in-pixel-loop", self._rules(bad_downsample))

        bad_bilinear = """
        fn bilinear(x0: f32, w: i32) -> (i32, i32) {
            let xi = (x0 as i32).rem_euclid(w);
            let xi1 = (xi + 1) % w;
            (xi, xi1)
        }
        """
        self.assertIn("rust-z3-redundant-wrap-mod-after-euclid", self._rules(bad_bilinear))

        good_bilinear = """
        fn bilinear(x0: f32, w: i32) -> (i32, i32) {
            let xi = (x0 as i32).rem_euclid(w);
            let xi1 = if xi + 1 == w { 0 } else { xi + 1 };
            (xi, xi1)
        }
        """
        self.assertNotIn("rust-z3-redundant-wrap-mod-after-euclid", self._rules(good_bilinear))

    def test_r2_duplicate_resampler_phase_call(self) -> None:
        bad = """
        fn frame(&self, resampler: &SincResampler, position: f64) -> (f32, Option<f32>) {
            (
                read_sample(resampler, self.left, position),
                self.right.map(|right| read_sample(resampler, right, position)),
            )
        }
        """
        self.assertIn("rust-r2-duplicate-resampler-phase-call", self._rules(bad))

        good = """
        fn frame(&self, resampler: &SincResampler, position: f64) -> (f32, Option<f32>) {
            match self.right {
                Some(right) => {
                    let (l, r) = resampler.sample_stereo(self.left, right, position);
                    (l, Some(r))
                }
                None => (resampler.sample(self.left, position), None),
            }
        }
        """
        self.assertNotIn("rust-r2-duplicate-resampler-phase-call", self._rules(good))

    def test_r2_per_block_vec_alloc_in_dsp(self) -> None:
        bad_render = """
        impl Mixer {
            fn render(&mut self, len: usize, out: &mut [f32]) {
                let mut raw_l = vec![0.; len];
                let mut raw_r = vec![0.; len];
                self.mix(&mut raw_l, &mut raw_r);
                out[0] = raw_l[0] + raw_r[0];
            }
        }
        """
        self.assertIn("rust-r2-per-block-vec-alloc-in-dsp", self._rules(bad_render))

        bad_window = """
        fn hann_window(samples: &[f32]) -> Vec<f32> {
            let mut out = Vec::with_capacity(samples.len());
            for i in 0..samples.len() {
                let m = 0.5 * (1.0 - cosf((2.0 * PI * i as f32) / (samples.len() as f32)));
                out.push(m * samples[i]);
            }
            out
        }
        """
        self.assertIn("rust-r2-per-block-vec-alloc-in-dsp", self._rules(bad_window))

        good_reused = """
        impl Mixer {
            fn render(&mut self, len: usize, out: &mut [f32]) {
                self.raw_l.resize(len, 0.0);
                self.raw_r.resize(len, 0.0);
                out[0] = self.raw_l[0] + self.raw_r[0];
            }
        }
        """
        self.assertNotIn("rust-r2-per-block-vec-alloc-in-dsp", self._rules(good_reused))


if __name__ == "__main__":
    unittest.main()
