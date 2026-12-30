# Changelog

## [0.9.0](https://github.com/Tiberriver256/perf-lab/compare/v0.8.0...v0.9.0) (2026-12-30)


### Features

* add @perf-lab/commit-mined-auditor (8 high-precision static scanners reverse-engineered from BB & Pi Roam perf commits) ([9877b1c](https://github.com/Tiberriver256/perf-lab/commit/9877b1c315249e3c710e20aa7abe3c7b3a46b865))
* **cli,symbolic-profiler:** fail fast on missing node_modules and enable SWC lazy CJS for circular imports ([d86fddd](https://github.com/Tiberriver256/perf-lab/commit/d86fddd37d69897b3be44a90c4e23269d80a5d80))
* **cli:** integrate symbolic-profiler into unified scan with live progress & Ctrl+C partial results ([7ad6b7d](https://github.com/Tiberriver256/perf-lab/commit/7ad6b7d34482db80ae7950b797aba31866879065))
* **commit-mined-auditor:** add 6 Pi-mined perf rules (14 rules total) and tighten stream-buffer-rescan ([73202cf](https://github.com/Tiberriver256/perf-lab/commit/73202cff6b3f720316ba1572a10be6de4c33372c))
* **commit-mined-auditor:** add 9 Pi-swarm rules (29 rules total) with zero-FP hardening ([6c79055](https://github.com/Tiberriver256/perf-lab/commit/6c79055b4b854b23a524b94c57932212c16a719c))
* **commit-mined-auditor:** add remaining 6 Pi-mined rules (20 rules total) ([faaaf36](https://github.com/Tiberriver256/perf-lab/commit/faaaf366ff5fcc5bc389c274cdfd13e6e015efe4))
* **symbolic-profiler,cli:** add AST complexity pre-filter, uncapped mode, and parallel child-process worker pool ([99f98b3](https://github.com/Tiberriver256/perf-lab/commit/99f98b3c815317dd4ee8f369be8a8f02eccd4f76))
* **symbolic-profiler,cli:** zero-bundler cached VM loader, full-codebase default (&lt;2m on kinloom), and 7/7 synthesis edge-case fixes ([fe24e04](https://github.com/Tiberriver256/perf-lab/commit/fe24e040aef50db07b81af23e77fd49363f6d3d3))
* **symbolic-profiler:** 3-stage strategic funnel (static risk funnel, per-tsconfig TS TypeChecker, test-seeded capture-and-scale) ([4e3a447](https://github.com/Tiberriver256/perf-lab/commit/4e3a447c2ab9b9aff19c4d0a38c4181b23519add))
* **symbolic-profiler:** add high-fidelity React Hook lifecycle profiler and fix D1/fs/R2/URL/callable synthesis gaps ([76677e7](https://github.com/Tiberriver256/perf-lab/commit/76677e77d5b07402403a6901376d7cc61723de5b))
* **symbolic-profiler:** host-realm execution, lazy SWC re-exports, class/mapped/Static&lt;typeof&gt; synthesis, node:test & node:sqlite mocks ([a571c22](https://github.com/Tiberriver256/perf-lab/commit/a571c22d92814631ac6547e7e1b7718852dc0257))
* **symbolic-profiler:** patch real React 18/19 internals dispatcher for third-party hooks, PascalCase TSX components, JSX runtime, and QueryClient mocks ([8e3a755](https://github.com/Tiberriver256/perf-lab/commit/8e3a7553a3d53218291d3113cedcb187afd6263b))
* v0.5.0 — add 8 dataflow/SQL/UI static analyzers + V8 Ignition bytecode scanner & IC/deopt miner (28 packages) ([1b6d982](https://github.com/Tiberriver256/perf-lab/commit/1b6d982fab5075fddeb325e26b93310a6286db12))
* v0.6.0 — add @perf-lab/symbolic-profiler (10-round concolic + V8/Chromium profile reconstruction) ([6b47d65](https://github.com/Tiberriver256/perf-lab/commit/6b47d65077449b93d7eb190c8684de1202f30fa5))
* v0.7.0 — symbolic-profiler directory sweep (--dir), external SDK auto-proxying, tsconfig paths, and 18 dogfooding fixes ([6652273](https://github.com/Tiberriver256/perf-lab/commit/665227359cc9f4a1cf87a6a4c795b78f5bf1676d))
* v0.8.0 — close all 20 symbolic-profiler blind spots + class-method, Drizzle, and safe-timer fixes ([44fdd3a](https://github.com/Tiberriver256/perf-lab/commit/44fdd3afdda6e4d67b7061be8bac4d2c6a4c38f8))


### Bug Fixes

* externalize dynamic imports in Node slice bundling (15x faster), prevent exit-13 crash, mute sandbox logs, and add --include-tests / --tests-only DX ([a5d8981](https://github.com/Tiberriver256/perf-lab/commit/a5d8981473b5a2667df86c34bddd7ac4ab04c442))
* **symbolic-profiler:** add process.getuid/getgid/geteuid and fsPromises.mkdtemp to sandbox mocks ([ee8f9be](https://github.com/Tiberriver256/perf-lab/commit/ee8f9be339c8cd5d0c60caeb02a4025eb6263570))
* **symbolic-profiler:** always sandbox fs and child_process in sweep mode and isolate worker cwd ([47212e7](https://github.com/Tiberriver256/perf-lab/commit/47212e76bf1a00dd9244937ae5e11a2c5f95072b))
* **symbolic-profiler:** eliminate all runtime crashes across pi, kinloom, and bb (0/350 crashes) ([33bd862](https://github.com/Tiberriver256/perf-lab/commit/33bd86287cf040101181a88f02db4bd0dda60cfa))
* **symbolic-profiler:** eliminate O(N log N) sort, 2D table header, and concurrency=1 false positives ([d4e3b70](https://github.com/Tiberriver256/perf-lab/commit/d4e3b702058f3a688e00347daf82d4199a88f2b6))


### Performance Improvements

* **symbolic-profiler,cli:** add disk AST cache, file-level bundle reuse, fastSweep calibration, and skip-scripts default ([ed519cc](https://github.com/Tiberriver256/perf-lab/commit/ed519cc73bf6ff2d4a0013ce56c722331af58df6))
* **symbolic-profiler:** externalize node_modules in sweep mode, narrow onLoad IPC filter, cache parsed type files, and bucket by workspace package (3.4x faster) ([ca57b38](https://github.com/Tiberriver256/perf-lab/commit/ca57b387676ef0393c26b7b25af2ea7d508f90af))
* **symbolic-profiler:** replace esbuild.transformSync with in-process Rust @swc/core, disk CJS cache, and 15s cold-worker warmup grace (5.5x faster transpile) ([f7483be](https://github.com/Tiberriver256/perf-lab/commit/f7483be4621dc7ec7a6b2e0ca01ed874fad0200c))
