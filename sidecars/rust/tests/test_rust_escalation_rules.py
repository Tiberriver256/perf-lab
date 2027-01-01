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

    def test_r3_all_pairs_segment_cross_without_sweep(self) -> None:
        bad = """
        fn fill_nonzero(edges: &[(f32, f32)]) -> Vec<f32> {
            let mut ys = Vec::new();
            for i in 0..edges.len() {
                for j in i + 1..edges.len() {
                    if let Some(y) = crossing_y(edges[i], edges[j]) {
                        ys.push(y);
                    }
                }
            }
            ys
        }
        """
        self.assertIn("rust-r3-all-pairs-segment-cross-without-sweep", self._rules(bad))

        good_sweep = """
        fn fill_nonzero(edges: &[(f32, f32)]) -> Vec<f32> {
            let mut ys = Vec::new();
            for i in 0..edges.len() {
                for j in i + 1..edges.len() {
                    if edges[j].0 > edges[i].1 { break; }
                    if let Some(y) = crossing_y(edges[i], edges[j]) {
                        ys.push(y);
                    }
                }
            }
            ys
        }
        """
        self.assertNotIn("rust-r3-all-pairs-segment-cross-without-sweep", self._rules(good_sweep))

    def test_r3_zero_init_overwrite_vec_in_readback(self) -> None:
        bad = """
        fn render_linear(width: usize, height: usize, data: &[u8]) -> Vec<Vec4> {
            let mut pixels = vec![Vec4::ZERO; width * height];
            pixels.par_chunks_mut(width).for_each(|dst| {
                for pixel in dst.iter_mut() {
                    *pixel = Vec4::splat(half::f16::from_bits(0).to_f32());
                }
            });
            pixels
        }
        """
        self.assertIn("rust-r3-zero-init-overwrite-vec-in-readback", self._rules(bad))

        good_lut = """
        fn render_linear(pixels: &mut [Vec4], lut: &[f32; 65536], width: usize) {
            pixels.par_chunks_mut(width).for_each(|dst| {
                for pixel in dst.iter_mut() {
                    *pixel = Vec4::splat(lut[0]);
                }
            });
        }
        """
        self.assertNotIn("rust-r3-zero-init-overwrite-vec-in-readback", self._rules(good_lut))

    def test_r3_repeated_window_sum_and_vec_extend_bytes_and_z3_div_index(self) -> None:
        bad = """
        fn loudness(channel: &[f32], hop: usize) -> Vec<f64> {
            let mut hops = vec![0.0; channel.len() / hop];
            for (i, sample) in channel.iter().enumerate().take(hops.len() * hop) {
                hops[i / hop] += f64::from(*sample);
            }
            (0..=hops.len() - 4)
                .map(|i| hops[i..i + 4].iter().sum::<f64>())
                .collect()
        }
        fn encode(left: &[f32], right: &[f32], out: &mut Vec<u8>) {
            for (&l, &r) in left.iter().zip(right) {
                for s in [l, r] {
                    out.extend_from_slice(&s.to_le_bytes());
                }
            }
        }
        """
        rules = self._rules(bad)
        self.assertIn("rust-z3-div-index-chunks-exact", rules)
        self.assertIn("rust-r3-repeated-window-sum-without-sliding", rules)
        self.assertIn("rust-r3-vec-extend-bytes-in-loop", rules)

        good = """
        fn loudness(channel: &[f32], hop: usize) -> Vec<f64> {
            let mut hops = Vec::with_capacity(channel.len() / hop);
            for chunk in channel.chunks_exact(hop) {
                hops.push(chunk.iter().map(|&s| f64::from(s)).sum());
            }
            hops
        }
        """
        good_rules = self._rules(good)
        self.assertNotIn("rust-z3-div-index-chunks-exact", good_rules)
        self.assertNotIn("rust-r3-repeated-window-sum-without-sliding", good_rules)

    def test_r3_serialize_path_to_svg_per_draw(self) -> None:
        bad = """
        fn draw(&mut self, path: &BezPath, transform: &str) {
            let d = path.to_svg();
            let node = svgr!(<path d={d} transform={transform} />);
            self.nodes.push(node);
        }
        """
        self.assertIn("rust-r3-serialize-path-to-svg-per-draw", self._rules(bad))

        good_export = """
        fn export_svg_file(path: &BezPath) -> String {
            path.to_svg()
        }
        """
        self.assertNotIn("rust-r3-serialize-path-to-svg-per-draw", self._rules(good_export))

    def test_r4_array_concat_try_into(self) -> None:
        bad = """
        fn new(n: Mat3) -> [f32; 12] {
            [n.x_axis, n.y_axis, n.z_axis]
                .map(|c| c.extend(0.0).to_array())
                .concat()
                .try_into()
                .unwrap_or([0.0; 12])
        }
        """
        self.assertIn("rust-r4-array-concat-try-into", self._rules(bad))

        good = """
        fn new(n: Mat3) -> [f32; 12] {
            [n.x_axis.x, n.x_axis.y, n.x_axis.z, 0.0,
             n.y_axis.x, n.y_axis.y, n.y_axis.z, 0.0,
             n.z_axis.x, n.z_axis.y, n.z_axis.z, 0.0]
        }
        """
        self.assertNotIn("rust-r4-array-concat-try-into", self._rules(good))

    def test_r4_flat_map_size_hint_loss_z3_and_extend_to_bits(self) -> None:
        bad_readback = """
        fn read_back(mapped: &[u8], padded: usize, row: usize) -> Vec<u8> {
            mapped
                .chunks(padded)
                .flat_map(|line| &line[..row])
                .copied()
                .collect()
        }
        """
        self.assertIn("rust-z3-flat-map-size-hint-loss", self._rules(bad_readback))

        good_readback = """
        fn read_back(mapped: &[u8], padded: usize, row: usize, height: usize) -> Vec<u8> {
            let mut rgba = Vec::with_capacity(row * height);
            for line in mapped.chunks_exact(padded) {
                rgba.extend_from_slice(&line[..row]);
            }
            rgba
        }
        """
        self.assertNotIn("rust-z3-flat-map-size-hint-loss", self._rules(good_readback))

        bad_atlas = """
        fn append(rgb: &[Vec3], words: &mut Vec<u32>) {
            words.extend(rgb.iter().flat_map(|c| c.to_array().map(f32::to_bits)));
        }
        """
        self.assertIn("rust-r4-vec-extend-flat-map-to-bits", self._rules(bad_atlas))

        good_atlas = """
        fn append(rgb: &[Vec3], words: &mut Vec<u32>) {
            words.extend_from_slice(bytemuck::cast_slice(rgb));
        }
        """
        self.assertNotIn("rust-r4-vec-extend-flat-map-to-bits", self._rules(good_atlas))

    def test_r4_bruteforce_rational_and_root_bounds_and_decode_vec(self) -> None:
        bad_rat = """
        fn source_period(duration: f32) -> Option<Ratio<u32>> {
            for rates in [1..=120, 121..=999] {
                for r in rates {
                    return Some(Ratio::new(1, r));
                }
            }
            None
        }
        """
        self.assertIn("rust-r4-bruteforce-rational-denom-scan", self._rules(bad_rat))

        bad_bounds = """
        impl Model {
            pub fn bounds(&self) -> Aabb {
                self.scene
                    .nodes()
                    .filter(|(_, node)| node.parent().is_none())
                    .fold(Aabb::EMPTY, |aabb, (id, _)| aabb.union(self.scene.bounds(id)))
            }
        }
        """
        self.assertIn("rust-r4-loop-calling-full-graph-traversal", self._rules(bad_bounds))

        bad_decode = """
        fn decode_all(&mut self) -> Vec<Vec<f32>> {
            let mut samples = vec![Vec::new(); self.out_channels];
            while av_read_frame(self.fmt, self.pkt) >= 0 {
                self.decode_packet(&mut samples);
            }
            samples
        }
        """
        self.assertIn("rust-r4-unreserved-stream-vec-in-decode-loop", self._rules(bad_decode))

        good_decode = """
        fn decode_all(&mut self, est: usize) -> Vec<Vec<f32>> {
            let mut samples = (0..self.out_channels).map(|_| Vec::with_capacity(est)).collect::<Vec<_>>();
            while av_read_frame(self.fmt, self.pkt) >= 0 {
                self.decode_packet(&mut samples);
            }
            samples
        }
        """
        self.assertNotIn("rust-r4-unreserved-stream-vec-in-decode-loop", self._rules(good_decode))

    def test_r5_par_collect_serial_reduce_and_rev_find(self) -> None:
        bad_par = """
        fn cpu_pixels(&self, moments: &[Scene]) -> Vec<f32> {
            moments
                .par_iter()
                .map(|s| self.render_hdr(s))
                .collect::<Vec<_>>()
                .into_iter()
                .reduce(|mut a, b| { a[0] += b[0]; a })
                .unwrap_or_default()
        }
        """
        self.assertIn("rust-r5-par-collect-then-serial-reduce", self._rules(bad_par))

        good_par = """
        fn cpu_pixels(&self, moments: &[Scene]) -> Vec<f32> {
            moments
                .par_iter()
                .fold(|| vec![0.0; 16], |mut acc, s| { acc[0] += s.v; acc })
                .reduce(|| vec![0.0; 16], |mut a, b| { a[0] += b[0]; a })
        }
        """
        self.assertNotIn("rust-r5-par-collect-then-serial-reduce", self._rules(good_par))

        bad_rev = """
        fn get_cue_by_time(&self, ms: u64) -> Option<(usize, &Cue)> {
            self.cues.iter().enumerate().rev().find_map(|(i, c)| (ms >= c.start).then_some((i, c)))
        }
        """
        self.assertIn("rust-r5-rev-linear-find-on-sorted", self._rules(bad_rev))

    def test_r5_char_to_string_and_face_parse(self) -> None:
        bad_char = """
        fn digit_width(font: &Font) -> f32 {
            ('0'..='9').map(|d| font.measure_str(d.to_string(), None).0).fold(0., f32::max)
        }
        fn draw_tabular(font: &Font, text: &str) -> f32 {
            let mut x = 0.0;
            for ch in text.chars() {
                let s = ch.to_string();
                x += font.measure_str(&s, None).0;
            }
            x
        }
        """
        self.assertIn("rust-r5-char-to-string-in-loop", self._rules(bad_char))

        good_char = """
        fn draw_tabular(font: &Font, text: &str) -> f32 {
            let mut x = 0.0;
            let mut buf = [0u8; 4];
            for ch in text.chars() {
                let s = ch.encode_utf8(&mut buf);
                x += font.measure_str(s, None).0;
            }
            x
        }
        """
        self.assertNotIn("rust-r5-char-to-string-in-loop", self._rules(good_char))

        bad_font = """
        fn resolve_font(&self, data: &[u8]) -> Option<Face<'_>> {
            ttf_parser::Face::parse(data, 0).ok()
        }
        """
        self.assertIn("rust-r5-reparse-font-binary-in-resolve", self._rules(bad_font))

    def test_r5_retain_in_bfs_and_z3_conjunctive_filter(self) -> None:
        bad_pop = """
        fn detect(&mut self, blocks: usize, into: &[f32], out_of: &[f32]) {
            let returned = block_differences(&self.frames[0], &self.frames[2], 64, 36);
            let flagged: Vec<(usize, f32)> = (0..blocks)
                .filter(|&b| into[b] >= 0.2 && out_of[b] >= 0.2 && returned[b] < 0.05)
                .map(|b| (b, into[b]))
                .collect();
            self.report(&flagged);
        }
        fn report(&mut self, flagged: &[(usize, f32)]) {
            let mut unvisited = flagged.to_vec();
            while let Some(start) = unvisited.pop() {
                let mut region = vec![start];
                let mut i = 0;
                while i < region.len() {
                    let b = region[i].0;
                    unvisited.retain(|&(o, s)| {
                        let touches = o.abs_diff(b) <= 1;
                        if touches { region.push((o, s)); }
                        !touches
                    });
                    i += 1;
                }
            }
        }
        """
        rules = self._rules(bad_pop)
        self.assertIn("rust-z3-unconditional-call-before-filter", rules)
        self.assertIn("rust-r5-retain-in-bfs-worklist", rules)

    def test_zero_fp_regressions_from_fframes_audit(self) -> None:
        # 1) Static Mutex drained via std::mem::take -> NOT unbounded leak
        drained_static = """
        static MISSING_MEDIA: Mutex<Vec<String>> = Mutex::new(Vec::new());
        fn record(s: String) { MISSING_MEDIA.lock().unwrap().push(s); }
        fn take_all() -> Vec<String> { std::mem::take(&mut *MISSING_MEDIA.lock().unwrap()) }
        """
        self.assertNotIn("rust-t5-unbounded-static-mutex-collection", self._rules(drained_static))

        # 2) Log dedup HashSet cleared at cap -> NOT compute-cache thrashing storm
        log_dedup = """
        fn repeated(key: u64) -> bool {
            let mut seen = SEEN.lock().unwrap();
            if seen.len() >= 4096 {
                seen.clear();
            }
            !seen.insert(key)
        }
        """
        self.assertNotIn("rust-t4-cache-wipe-clear-on-cap", self._rules(log_dedup))

        # 3) Double-buffered pipelined GPU batch retirement -> NOT per-pass stall
        pipelined_gpu = """
        fn render_tile(&self, samples: u32) {
            let mut previous = None;
            for completed in 1..=samples {
                let index = self.submit();
                if completed.is_multiple_of(8) {
                    if let Some(earlier) = previous.replace(index) {
                        let _ = self.device.poll(wgpu::PollType::Wait {
                            submission_index: Some(earlier),
                            timeout: None,
                        });
                    }
                }
            }
        }
        """
        self.assertNotIn("rust-t3-gpu-poll-wait-in-pass", self._rules(pipelined_gpu))

        # 4) Outer closure allocates returning Vec and runs par_chunks_mut().for_each() inside -> NOT alloc-in-par-for-each
        returning_par = """
        fn render_linear(&self, width: usize, height: usize) -> Vec<f32> {
            read_buffer(&self.device, |data| {
                let mut pixels = vec![0.0; width * height];
                pixels.par_chunks_mut(width).for_each(|dst| {
                    dst[0] = 1.0;
                });
                pixels
            })
        }
        """
        self.assertNotIn("rust-r1-alloc-in-par-for-each", self._rules(returning_par))

        # 5) Cold `if let Err(...)` branch with format! + `.insert(k.clone(), v)` on unique keys -> NOT FPs
        cold_and_insert = """
        fn resolve(items: &[String], map: &mut HashMap<String, usize>) {
            for (i, name) in items.iter().enumerate() {
                map.insert(name.clone(), i);
                if let Err(err) = parse(name) {
                    for alt in items {
                        record(format!("err {err}: {alt}"));
                    }
                }
            }
        }
        """
        rules = self._rules(cold_and_insert)
        self.assertNotIn("rust-loop-key-clone-before-probe", rules)
        self.assertNotIn("rust-loop-format-alloc", rules)

        # 6) Constant 2-element array loop, constructor setup, and outer dispatch loop -> NOT powf10 FP
        cold_powf = """
        fn db_to_gain(db: f32) -> f32 { 10f32.powf(db / 20.0) }
        fn new_rescaled(tracks: &[f32]) -> Vec<f32> {
            let mut out = Vec::new();
            for &t in tracks { out.push(db_to_gain(t)); }
            out
        }
        fn analyze(left: &[f32], right: &[f32]) {
            for ch in [left, right] {
                let g = db_to_gain(1.0);
                for &s in ch { let _ = s * g; }
            }
        }
        """
        self.assertNotIn("rust-r1-powf-base10-in-loop", self._rules(cold_powf))

        # 7) Multiline `&format!(...)` emits only once (no duplicate on call line + macro line)
        multiline_fmt = """
        fn validate(cues: &[Vec<u32>]) {
            for c in cues {
                for &w in c {
                    check_id(
                        &format!("{w}.id"),
                    );
                }
            }
        }
        """
        fmt_hits = [
            f for f in analyze_source("src/lib.rs", multiline_fmt.encode("utf-8"))
            if f.rule == "rust-loop-format-alloc"
        ]
        self.assertEqual(len(fmt_hits), 1)

    def test_recall_improvements_r1_04_r2_09_r3_05(self) -> None:
        # 2-hop powf10 inside inner sample loop (R1-04) + nested-block DSP vec! allocs (R2-09)
        audio = """
        fn db_to_gain(db: f32) -> f32 { 10f32.powf(db / 20.0) }
        fn envelope(&self, n: usize) -> f32 { db_to_gain(n as f32) }
        fn mix_raw(&self, out: &mut [f32]) {
            for i in 0..out.len() {
                out[i] *= self.envelope(i);
            }
        }
        impl Mixer {
            fn render(&mut self, len: usize, out: &mut [f32]) {
                if let Some(lim) = self.limiter.as_mut() {
                    let mut raw_l = vec![0.; len];
                    let mut raw_r = vec![0.; len];
                    lim.process(&raw_l, &raw_r, out);
                }
            }
        }
        """
        rules = self._rules(audio)
        self.assertIn("rust-r1-powf-base10-in-loop", rules)
        self.assertIn("rust-r2-per-block-vec-alloc-in-dsp", rules)

        # Dotted field + cast divisor in Z3 wrap-mod (R3-05)
        env_sample = """
        fn sample(&self, u: f32) -> (i64, i64) {
            let x0 = (u as i64).rem_euclid(self.width as i64);
            let x1 = (x0 + 1) % self.width as i64;
            (x0, x1)
        }
        """
        self.assertIn("rust-z3-redundant-wrap-mod-after-euclid", self._rules(env_sample))

        # R3-05 exact shape: rem_euclid(self.width as i64) as usize followed by (xi + 1) % self.width
        env_sample_mixed_cast = """
        fn sample(&self, x0: f32) -> (usize, usize) {
            let xi = (x0 as i64).rem_euclid(self.width as i64) as usize;
            let xi1 = (xi + 1) % self.width;
            (xi, xi1)
        }
        """
        self.assertIn("rust-z3-redundant-wrap-mod-after-euclid", self._rules(env_sample_mixed_cast))

        # R1-08 exact shape: numeric range sample loop calling db_to_gain before inner per-channel loop
        compressor_process = """
        fn db_to_gain(db: f64) -> f64 { 10f64.powf(db / 20.0) }
        fn process(channels: &mut [Vec<f32>], makeup: f64) {
            for i in 0..channels[0].len() {
                let gain = db_to_gain(makeup - i as f64);
                for ch in channels.iter_mut() {
                    ch[i] = (ch[i] as f64 * gain) as f32;
                }
            }
        }
        """
        self.assertIn("rust-r1-powf-base10-in-loop", self._rules(compressor_process))

    def test_zero_fp_regressions_from_codex_audit(self) -> None:
        # 1. Unsorted enum/variant `.iter().enumerate().rev().find(...)` must NOT fire rev-linear-find-on-sorted
        unsorted_rev_find = """
        fn latest(items: &[Item]) -> Option<usize> {
            items.iter().enumerate().rev().find_map(|(idx, item)| match item {
                Item::Settings => Some(idx),
                _ => None,
            })
        }
        """
        self.assertNotIn("rust-r5-rev-linear-find-on-sorted", self._rules(unsorted_rev_find))

        # 2. `.chars().count()` followed by outer `value.to_string()` must NOT fire char-to-string-in-loop
        truncate_helper = """
        fn truncate_tag_value(value: &str, max: usize) -> String {
            if value.chars().count() <= max {
                return value.to_string();
            }
            value.chars().take(max).collect()
        }
        """
        self.assertNotIn("rust-r5-char-to-string-in-loop", self._rules(truncate_helper))

        # 3. `impl Drop` spawning async `.recv().await` task must NOT fire blocking-recv-in-drop
        async_drop = """
        impl Drop for Guard {
            fn drop(&mut self) {
                let mut rx = self.rx.take();
                self.runtime.spawn(async move {
                    if let Some(mut r) = rx {
                        let _ = r.recv().await;
                    }
                });
            }
        }
        """
        self.assertNotIn("rust-t3-blocking-recv-in-drop", self._rules(async_drop))

        # 4. Semaphore-bounded detached thread spawn must NOT fire uncapped spawn
        bounded_spawn = """
        fn run(permits: Arc<Semaphore>, state: Arc<State>) {
            if let Some(permit) = permits.try_acquire_arc() {
                let st = Arc::clone(&state);
                let _ = std::thread::spawn(move || {
                    let _permit = permit;
                    use_state(&st);
                });
            }
        }
        """
        self.assertNotIn("rust-t5-detached-thread-spawn-with-arc-state", self._rules(bounded_spawn))

        # 5. Compile-time-bounded `&'static` registry must NOT fire static mutex leak
        static_registry = """
        static GAUGES: Mutex<Vec<&'static Gauge>> = Mutex::new(Vec::new());
        fn register(g: &'static Gauge) {
            GAUGES.lock().unwrap().push(g);
        }
        """
        self.assertNotIn("rust-t5-unbounded-static-mutex-collection", self._rules(static_registry))

        # 6. Loop-local fresh `Vec` calling `insert(0, _)` once per outer iteration must NOT fire O(N^2)
        loop_local_insert0 = """
        fn wrap_lines(lines: &[&str]) -> Vec<Vec<String>> {
            let mut out = Vec::new();
            for line in lines {
                let mut words: Vec<String> = line.split_whitespace().map(str::to_string).collect();
                words.insert(0, String::new());
                out.push(words);
            }
            out
        }
        """
        self.assertNotIn("rust-quad-vec-remove-or-insert-zero-in-loop", self._rules(loop_local_insert0))

        # 7. `BTreeMap::new()` in loop (`.clear()` frees all nodes) must NOT fire local-collection-alloc
        btreemap_in_loop = """
        fn build(items: &[&str]) {
            for item in items {
                let mut m = std::collections::BTreeMap::new();
                m.insert(*item, 1usize);
                inspect(&m);
            }
        }
        """
        self.assertNotIn("rust-loop-local-collection-alloc", self._rules(btreemap_in_loop))

        # 8. `Ordering` comparator with `left`/`right` must NOT fire duplicate-resampler-phase-call
        comparator_fn = """
        fn compare_tools(left: &Tool, right: &Tool, descs: &BTreeMap<String, String>) -> std::cmp::Ordering {
            let l = namespace_name(left, descs);
            let r = namespace_name(right, descs);
            l.cmp(&r)
        }
        """
        self.assertNotIn("rust-r2-duplicate-resampler-phase-call", self._rules(comparator_fn))

        # 9. Probes split across match arms or different receivers (`prev.entries` vs `entries`) must NOT fire
        split_probes = """
        fn dispatch(req: Req, prev: &State, entries: &mut HashMap<u64, String>, id: u64) {
            let _ = prev.entries.get(&id);
            match req {
                Req::A => { if entries.contains_key(&id) { return; } entries.insert(id, String::new()); }
                Req::B => { let _ = entries.get(&id); }
            }
        }
        """
        self.assertNotIn("rust-r1-redundant-map-double-probe", self._rules(split_probes))

        # 10. BufReader streaming `position` + `consume` must NOT fire quad-linear-find
        bufreader_scan = """
        fn scan(reader: &mut BufReader<File>) {
            for _ in 0..10 {
                while let Ok(buf) = reader.fill_buf() {
                    if let Some(pos) = buf.iter().position(|b| *b == b'\\n') {
                        reader.consume(pos + 1);
                    }
                }
            }
        }
        """
        self.assertNotIn("rust-quad-linear-find-in-loop", self._rules(bufreader_scan))

        # 11. Cold `.map_err(|e| invalid_env(&format!(...)))` and `match Err(...)` must NOT fire format-alloc
        cold_map_err = """
        fn spawn_all(items: &[&str]) -> Result<(), String> {
            for item in items {
                do_work(item).map_err(|e| invalid_env(&format!("bad {item}: {e}")))?;
            }
            Ok(())
        }
        """
        self.assertNotIn("rust-loop-format-alloc", self._rules(cold_map_err))

    def test_user_impact_severity_calibration(self) -> None:
        # Bounded cache wipe outside loops is defense-in-depth (`medium`), not `critical`
        cache_wipe = """
        const MAX_CAP: usize = 512;
        fn resolve(cache: &mut HashMap<u64, u64>, k: u64) {
            if cache.len() >= MAX_CAP {
                cache.clear();
            }
            cache.insert(k, k);
        }
        """
        fs = analyze_source("src/style.rs", cache_wipe.encode("utf-8"))
        cw = [f for f in fs if f.rule == "rust-t4-cache-wipe-clear-on-cap"]
        self.assertEqual(len(cw), 1)
        self.assertEqual(cw[0].severity, "medium")

        # Depth-1 Vec::remove(0) is `high`, while unguarded nested depth-2 is `critical`
        remove0_d1 = """
        fn drain_rows(rows: &mut Vec<u32>, n: usize) -> Vec<u32> {
            let mut out = Vec::new();
            for _ in 0..n {
                out.push(rows.remove(0));
            }
            out
        }
        """
        r1 = [f for f in analyze_source("src/wrap.rs", remove0_d1.encode("utf-8")) if f.rule == "rust-quad-vec-remove-or-insert-zero-in-loop"]
        self.assertEqual(len(r1), 1)
        self.assertEqual(r1[0].severity, "high")

        remove0_d2 = """
        fn drain_nested(rows: &mut Vec<u32>, batches: &[usize]) {
            for &n in batches {
                for _ in 0..n {
                    rows.remove(0);
                }
            }
        }
        """
        r2 = [f for f in analyze_source("src/wrap.rs", remove0_d2.encode("utf-8")) if f.rule == "rust-quad-vec-remove-or-insert-zero-in-loop"]
        self.assertEqual(len(r2), 1)
        self.assertEqual(r2[0].severity, "critical")


if __name__ == "__main__":
    unittest.main()
