# .NET / C# Performance Analysis Guide

`perf-lab` brings the same zero-false-positive static, bytecode, and scaling-profiler rigor to **.NET / C#** repositories — without bloating the `@tiberriver256/perf-lab` npm package for TypeScript/JavaScript users.

---

## Architecture

The .NET stack lives under [`sidecars/dotnet/`](../sidecars/dotnet) and consists of three projects in [`PerfLab.DotNet.slnx`](../sidecars/dotnet/PerfLab.DotNet.slnx):

1. **`PerfLab.DotNet`** — Standalone CLI sidecar invoked on demand by [`packages/cli/src/dotnet-bridge.mjs`](../packages/cli/src/dotnet-bridge.mjs) when `.sln`, `.slnx`, `.csproj`, `.cs`, or `Directory.Build.props` markers are detected. Streams JSON findings into the unified `perf-lab` text, Markdown, JSON, and SARIF reports.
2. **`PerfLab.DotNet.Analyzer`** — First-class **Roslyn `DiagnosticAnalyzer`** (`PLAB001`–`PLAB100`, 100 semantic rules) for live IDE squiggles in Visual Studio, Rider, VS Code, and `dotnet build` enforcement.
3. **`PerfLab.DotNet.Tests`** — Comprehensive xUnit test suite covering every Roslyn AST rule, IL bytecode rule, symbolic scaling profiler, and semantic IDE analyzer.

```mermaid
flowchart LR
    CLI["perf-lab CLI<br/>(dotnet-bridge.mjs)"] -->|auto-detects .sln / .csproj / .cs| SIDECAR["PerfLab.DotNet Sidecar"]
    SIDECAR --> ROS["dotnet-roslyn<br/>174 zero-build AST rules<br/>(parallel CSharpSyntaxTree)"]
    SIDECAR --> IL["dotnet-il<br/>24 zero-exec ECMA-335 IL rules<br/>(PEReader + Portable PDB)"]
    SIDECAR --> SYM["dotnet-symbolic<br/>2 CPU α & GC α_alloc rules<br/>(GC.GetAllocatedBytesForCurrentThread)"]
    IDE["Visual Studio / Rider / dotnet build"] --> ANA["PerfLab.DotNet.Analyzer<br/>100 semantic IDE rules<br/>(PLAB001–PLAB100)"]
```

---

## Building & Running the Sidecar

### Prerequisites

- .NET SDK (check `sidecars/dotnet/PerfLab.DotNet/PerfLab.DotNet.csproj` for the target framework).

### Build & Test Locally

```bash
# Build and run all .NET sidecar & Roslyn analyzer unit tests
dotnet test sidecars/dotnet/PerfLab.DotNet.slnx

# Build Release binary for fast CLI invocation
dotnet build sidecars/dotnet/PerfLab.DotNet/PerfLab.DotNet.csproj -c Release
```

### Invoking via `perf-lab`

`perf-lab` automatically discovers a built `perf-lab-dotnet` binary inside `sidecars/dotnet/`, or you can point to a prebuilt binary/DLL via the `PERF_LAB_DOTNET_BIN` environment variable:

```bash
# Auto-detect polyglot repo (runs both TS/JS + .NET analyzers)
perf-lab /path/to/repo

# Scan only .NET/C# (zero-build Roslyn AST + auto-discovered IL assemblies)
perf-lab /path/to/dotnet-repo --only dotnet

# Point to an explicit sidecar binary
PERF_LAB_DOTNET_BIN=/path/to/perf-lab-dotnet perf-lab /path/to/dotnet-repo --only dotnet
```

---

## Complete .NET Rule Catalog (200 CLI Rules)

All 200 rules are registered centrally in [`sidecars/dotnet/PerfLab.DotNet/RuleCatalog.cs`](../sidecars/dotnet/PerfLab.DotNet/RuleCatalog.cs) and have been cross-vetted across **210+ .NET repositories**.

### 1. `dotnet-roslyn` — 174 Zero-Build Roslyn AST Rules

Runs `CSharpSyntaxTree.ParseText` in parallel across CPU cores with **zero `dotnet build` or NuGet restore required**.

#### Core Allocations, Async, LINQ & Reflection (15 rules)

- `cs-get-custom-attributes-any` — `GetCustomAttributes().Any()` over-instantiates attributes instead of `IsDefined`
- `cs-string-concat-in-loop` — `+=` string concatenation across loop iterations ($O(N^2)$ copies)
- `cs-to-array-for-iteration` — Unnecessary `.ToArray()`/`.ToList()` copy solely for `foreach` iteration
- `cs-regex-new-in-loop` — Instantiating `new Regex()` inside a loop
- `cs-arraypool-rent-without-return` — `ArrayPool`/`MemoryPool` `Rent()` without matching `Return()`
- `cs-linq-count-gt-zero` — `.Count() > 0` instead of `.Any()` or `.Count` property
- `cs-tolower-compare` — Case-insensitive comparison via `.ToLower()`/`.ToUpper()`
- `cs-sync-over-async` (**critical**) — Blocking `.Result`/`.Wait()` inside an `async` method
- `cs-concurrent-dict-closure-alloc` — 2-arg `ConcurrentDictionary.GetOrAdd` with capturing lambda
- `cs-materialize-before-filter` — `.ToList()`/`.ToArray()` before `.Where()`/`.Take()`
- `cs-linq-sort-in-loop` — `.OrderBy()`/`.GroupBy()` inside a loop
- `cs-linq-any-contains-linear` — Nested `.Any(x => list.Contains(x))` $O(N \cdot M)$ scan
- `cs-new-httpclient-in-method` — Per-call `new HttpClient()` causing socket exhaustion
- `cs-new-buffer-in-loop` — Allocating `new byte[]`/`char[]` buffer inside a loop
- `cs-reflection-in-loop` — Reflection metadata lookup inside a loop

#### Deep Concurrency, Strings, Disposables & Serialization (19 rules)

- `cs-concurrent-dict-count-emptiness` — `ConcurrentDictionary.Count` emptiness check acquires all bucket locks
- `cs-concurrent-dict-addorupdate-closure` — 3-arg `ConcurrentDictionary.AddOrUpdate` with capturing lambdas
- `cs-dict-containskey-then-index` — `Dictionary.ContainsKey(k)` followed by `dict[k]` double hash lookup
- `cs-tcs-sync-continuations` — `TaskCompletionSource` missing `TaskCreationOptions.RunContinuationsAsynchronously`
- `cs-split-to-array` — Redundant `.Split(...).ToArray()` copying an existing `string[]`
- `cs-substring-before-compare` — `.Substring(...)` before comparison instead of `AsSpan()`
- `cs-trim-before-empty-check` — `.Trim()` just to test emptiness instead of `string.IsNullOrWhiteSpace`
- `cs-stringbuilder-append-concat` — `StringBuilder.Append(a + b)` allocates an intermediate string
- `cs-new-empty-array` — `new T[0]` instead of `Array.Empty<T>()`
- `cs-linq-where-then-terminal` — `.Where(pred).FirstOrDefault()`/`.Any()` allocates `WhereEnumerableIterator`
- `cs-stringbuilder-append-format-call` — `StringBuilder.Append(string.Format(...))` instead of `AppendFormat`
- `cs-list-contains-in-loop` — `List`/`array` `.Contains()` inside a loop ($O(N \cdot M)$ linear scan)
- `cs-async-passthrough-state-machine` — Single-await `async` passthrough method emitting unnecessary state machine
- `cs-memorystream-in-loop` — Allocating `new MemoryStream()` inside a loop
- `cs-cts-without-dispose` — Linked/timeout `CancellationTokenSource` not disposed via `using`/`Dispose`
- `cs-string-split-in-loop` — `string.Split(...)` inside a loop allocates `string[]` per iteration
- `cs-json-serializer-options-new` — Per-call `new JsonSerializerOptions()` bypasses STJ metadata cache
- `cs-regex-static-in-loop` — Static `Regex.*` call inside a loop thrashes global 15-entry cache
- `cs-enum-getvalues-or-name-in-loop` — `Enum.GetValues`/`GetNames`/`GetName` inside a loop

#### Ecosystem: EF Core, DI, ValueTask, Lock Scope & I/O (15 rules)

- `cs-stringbuilder-append-tostring-in-loop` — `StringBuilder.Append(x.ToString(fmt))` intermediate string alloc
- `cs-parse-substring-or-span-tostring` — `Primitive.Parse(s.Substring/span.ToString)` throwaway string alloc
- `cs-encoding-getbytes-in-loop` — `Encoding.*.GetBytes(string)` inside a loop allocates `byte[]` per iteration
- `cs-string-concat-with-substring` — `string.Concat` with `.Substring()` instead of `.AsSpan()`
- `cs-ctr-register-without-dispose` — Discarded `CancellationToken.Register()` leaks callback closure
- `cs-valuetask-multiple-await` (**critical**) — Awaiting the same `ValueTask` more than once without `.Preserve()`
- `cs-lock-over-sync-wait` (**critical**) — Blocking `.Result`/`.Wait()`/`.GetAwaiter().GetResult()` while holding a `lock`
- `cs-linq-select-toarray-on-split` — `.Split(...).Select(...).ToArray()` iterator + duplicate array
- `cs-ef-savechanges-in-loop` (**critical**) — Unbatched `SaveChanges`/`SaveChangesAsync` inside a loop (N+1 writes)
- `cs-ef-query-in-loop` (**critical**) — Unbatched EF Core async query inside a loop (N+1 round-trips)
- `cs-sync-file-io-in-async` — Blocking `File.ReadAll*`/`WriteAll*` inside an `async` method
- `cs-service-provider-resolve-in-loop` — `IServiceProvider.GetService`/`GetRequiredService` inside a loop
- `cs-await-task-run-in-loop` — `await Task.Run(...)` inside a loop serializes thread-pool hops
- `cs-linq-alloc-in-ui-hot-path` — Uncached LINQ materialization/sorting inside UI render/layout hot paths
- `cs-datetime-now-in-loop` — `DateTime.Now`/`DateTimeOffset.Now` timezone lookup inside a loop

#### Blazor, WPF & MAUI Component Libraries (8 rules)

- `cs-blazor-jsinterop-in-loop` (**critical**) — Blazor `JSRuntime`/`IJSObjectReference` `InvokeAsync` in a loop ($N$ serialized round-trips)
- `cs-blazor-statehaschanged-in-loop` — `StateHasChanged()` in a loop queues full RenderTree diffs per iteration
- `cs-blazor-onafterrender-missing-firstrender-guard` — `OnAfterRender`/`OnAfterRenderAsync` invoking `StateHasChanged` or JS import without checking `firstRender`
- `cs-blazor-jsmodule-without-dispose` — Type holding an `IJSObjectReference` field without `DisposeAsync`/`IAsyncDisposable`
- `cs-wpf-unfrozen-freezable-in-render` — Unfrozen WPF `Freezable` (`Brush`/`Pen`/`Geometry`/`Transform`) allocated in render/layout or loop
- `cs-ui-event-subscribe-in-loop` — Subscribing an inline lambda via `+=` inside a loop leaks delegates and visual trees
- `cs-ui-unconditional-eventargs-alloc` — Allocating `EventArgs` before null-conditional `Event?.Invoke` when zero subscribers exist
- `cs-wpf-maui-observablecollection-add-in-loop` — `ObservableCollection.Add`/`Remove` in a loop fires UI `CollectionChanged` per item

#### .NET Core, Graphics & High-Throughput Infra (8 rules)

- `cs-new-list-then-toarray` — `new List<T>(source).ToArray()` copies sequence twice
- `cs-string-join-toarray` — `string.Join(sep, seq.ToArray()/ToList())` allocates unnecessary copy
- `cs-linq-orderby-then-first` — `.OrderBy().First()` sorts $O(N \log N)$ instead of $O(N)$ `MinBy`/`MaxBy`
- `cs-linq-concat-in-loop` — Chaining `seq = seq.Concat`/`Union`/`Append` in a loop nests $O(N)$ iterators
- `cs-stringbuilder-new-in-loop` — Allocating `new StringBuilder()` per loop iteration instead of hoisting + `Clear()`
- `cs-culture-string-compare-in-loop` — Culture-sensitive `StartsWith`/`EndsWith`/`IndexOf` without `StringComparison.Ordinal` in a loop
- `cs-semaphore-wait-without-finally-release` — `SemaphoreSlim` `Wait`/`WaitAsync` released outside `finally` leaks permits on exception
- `cs-linq-redundant-transform-before-terminal` — Redundant `.Distinct().Any()` or `.Reverse().First()`

#### Enterprise Data, Dapper, EF Core & Serialization (8 rules)

- `cs-dapper-query-then-single` — Dapper `Query`/`Read` followed by `First`/`Single` allocates full `List<T>`
- `cs-new-cultureinfo-allocation` — `new CultureInfo()` instead of cached `CultureInfo.GetCultureInfo()`
- `cs-thread-sleep-in-async` (**critical**) — Blocking `Thread.Sleep()` inside an `async` method stalls thread-pool worker
- `cs-regex-compiled-in-method` — `new Regex(..., RegexOptions.Compiled)` per call emits and JITs IL repeatedly
- `cs-json-document-without-dispose` — `JsonDocument.Parse()` without `using`/`Dispose` leaks `ArrayPool<byte>` buffers
- `cs-httpclient-readasstring-then-deserialize` — `ReadAsStringAsync()` solely for JSON deserialization allocates intermediate UTF-16 string
- `cs-activator-createinstance-in-loop` — `Activator.CreateInstance()` inside a loop repeats reflection constructor lookup
- `cs-ef-tolist-before-count-or-any` (**critical**) — `.ToListAsync()` solely for `.Count`/`.Any()`/`.First()` transfers all rows

#### Systems, WinForms/GDI+, MSBuild, NuGet & Aspire (8 rules)

- `cs-bitconverter-hex-alloc` — `BitConverter.ToString().Replace("-", "")` allocates multiple intermediate strings
- `cs-string-split-single-element` — `string.Split()[0]`/`.First()`/`.Last()` allocates full array for one segment
- `cs-task-run-async-passthrough` — `Task.Run(async () => await ...)` creates redundant nested async state machine
- `cs-gdi-resource-without-dispose` (**critical**) — GDI+ `Brush`/`Pen`/`Font`/`Region`/`Bitmap` without `using`/`Dispose` leaks native handles
- `cs-hashset-contains-then-mutate` — `HashSet.Contains()` before `Add()`/`Remove()` performs double hash lookup
- `cs-dict-containskey-then-remove` — `Dictionary.ContainsKey()` before `Remove()` performs double hash lookup
- `cs-sync-stream-read-in-async` — Blocking `ReadToEnd()`/`CopyTo()` inside an `async` method stalls thread-pool worker
- `cs-string-replace-chain-in-loop` — 3+ chained `string.Replace()` calls inside a loop

#### Component Libraries & Large .NET Applications (8 rules)

- `cs-expression-compile-in-hot-path` (**critical**) — `Expression.Compile()` per call/iteration emits and JITs dynamic IL repeatedly
- `cs-in-memory-asqueryable` — Calling `.AsQueryable()` on an in-memory collection compiles expression trees on every enumeration
- `cs-regex-replace-simple-literal` — Static `Regex.Replace()` on a plain literal string invokes the regex engine unnecessarily
- `cs-new-random-per-call` — Instantiating `new Random()` per call allocates seed table instead of `Random.Shared`
- `cs-materialize-just-for-count` — `.ToArray().Length` or `.ToList().Count` allocates a full collection solely to count
- `cs-linq-orderby-then-orderby` — Chaining `.OrderBy().OrderBy()` sorts twice and discards the first primary ordering
- `cs-string-concat-array-or-tolist` — `string.Concat(seq.ToArray()/ToList())` allocates an unnecessary copy
- `cs-linq-select-tolist-foreach` — `.ToList().ForEach()` allocates a full list and delegate solely to iterate

#### Crypto, GC, Concurrency & Async Safety (8 rules)

- `cs-crypto-resource-without-dispose` (**critical**) — `X509Chain`/`HashAlgorithm`/`Aes`/`RSA` without `using`/`Dispose` leaks native crypto handles
- `cs-hash-create-instead-of-static-hashdata` — `SHA256`/`SHA512`/`MD5.Create()` for one-shot `ComputeHash` instead of `HashData()`
- `cs-enumerable-empty-materialize` — `Enumerable.Empty<T>().ToArray()`/`.ToList()` instead of `Array.Empty<T>()`
- `cs-string-format-tostring-arg` — Passing `x.ToString()` to `string.Format()` allocates an unnecessary intermediate string
- `cs-async-void-non-event-handler` — `async void` on non-event-handler methods cannot be awaited and crashes the process on exceptions
- `cs-gc-collect-in-prod` — Explicit `GC.Collect()` causes stop-the-world pauses and disrupts CLR GC generation tuning
- `cs-new-thread-in-loop` (**critical**) — Spawning `new Thread()` inside a loop creates unbounded OS threads
- `cs-enum-tostring-tolower-alloc` — `x.ToString().ToLower*()`/`.ToUpper*()` inside a loop allocates two transient strings per iteration

#### Quadratic Scans, Preallocation & Pipeline Optimization (8 rules)

- `cs-linq-nested-quadratic-scan` (**critical**) — Nested `.Where`/`.Any`/`.All` with inner `.Any`/`.Contains` performs $O(N \cdot M)$ quadratic scan
- `cs-list-find-or-first-in-loop` — `List.Find`/`Exists` or `Array.IndexOf`/`Find` inside a loop performs $O(N \cdot M)$ linear scan
- `cs-encoding-getstring-memorystream-toarray` — `Encoding.GetString(memoryStream.ToArray())` copies the stream buffer solely to decode a string
- `cs-list-uninitialized-capacity-before-loop` — `new List<T>()` without initial capacity before an unconditional loop triggers repeated growth copies
- `cs-linq-except-any` — `.Except().Any()` or `.Intersect().Any()` allocates hash set + iterator for membership check
- `cs-dictionary-keys-values-materialize-in-loop` — Materializing `Dictionary.Keys`/`Values.ToList()`/`.ToArray()` inside a loop copies all entries per iteration
- `cs-linq-where-where-chain` — Inline `.Where(p1).Where(p2)` chains two `Where` iterators instead of combining predicates
- `cs-task-delay-zero` — `Task.Delay(0)` / `Task.Delay(TimeSpan.Zero)` instead of `Task.CompletedTask` or `Task.Yield()`

#### Logging, EF Core Batching, IO/SQL Handles & Allocations (8 rules)

- `cs-logger-interpolated-string` — Interpolated string in `ILogger.Log*()` eagerly formats and fragments structured log templates
- `cs-ef-add-or-remove-in-loop` — EF Core `Add`/`Update`/`Remove` inside a loop triggers $O(N^2)$ `ChangeTracker.DetectChanges()`
- `cs-stream-or-reader-without-dispose` (**critical**) — `FileStream`/`StreamReader`/`StreamWriter`/`GZipStream`/`SqlConnection`/`SqlCommand` without `using`/`Dispose` leaks OS handles
- `cs-string-split-inline-array-alloc` — Passing inline `new[] { ... }` separator array to `Split`/`Trim`/`IndexOfAny` allocates per call
- `cs-guid-newguid-tostring-replace` — `Guid.ToString().Replace("-", "")` allocates two strings instead of `Guid.ToString("N")`
- `cs-double-collection-materialize` — Chained `.ToList().ToArray()`/`.ToArray().ToList()`/`.ToList().ToList()` materializes twice
- `cs-stopwatch-alloc-in-loop` — `Stopwatch.StartNew()` / `new Stopwatch()` inside a loop instead of zero-alloc `Stopwatch.GetTimestamp()`
- `cs-enumerable-repeat-materialize` — `Enumerable.Repeat().ToArray()`/`.ToList()` allocates iterator instead of `new T[n]` + `Array.Fill`

#### Runtime, Span/Memory, LINQ & Kernel Sync Primitives (8 rules)

- `cs-task-fromresult-in-loop` — `Task.FromResult(constant)` inside a loop allocates a fresh `Task<T>` per iteration
- `cs-span-toarray-for-encoding-or-convert` — `Span`/`Memory.ToArray()` passed to `Encoding.GetString` or `Convert.ToBase64String`/`ToHexString` allocates unnecessarily
- `cs-dictionary-uninitialized-capacity-before-loop` — `new Dictionary<K,V>()` without initial capacity before an unconditional loop triggers repeated rehashes
- `cs-convert-tobase64-memorystream-toarray` — `Convert.ToBase64String`/`ToHexString(memoryStream.ToArray())` copies the stream buffer instead of using `TryGetBuffer()`
- `cs-linq-orderby-then-count-or-any` — `.OrderBy().Any()`/`.Count()`/`.ToHashSet()` pays $O(N \log N)$ sort cost and discards order
- `cs-recursive-skip-materialize` — Materializing `.Skip().ToList()`/`.ToArray()` inside a loop or recursive method causes $O(N^2)$ tail copies
- `cs-linq-first-predicate-in-loop` — `.First`/`.FirstOrDefault`/`.Single(predicate)` inside a loop performs $O(N \cdot M)$ linear scans
- `cs-sync-primitive-without-dispose` — `Timer`/`PeriodicTimer`/`SemaphoreSlim`/`ManualResetEventSlim`/`ReaderWriterLockSlim` without `using`/`Dispose` leaks handles

#### XmlSerializer Leaks, Dictionary Iteration, Stream I/O & SIMD Strings (8 rules)

- `cs-new-xmlserializer-assembly-leak` (**critical**) — Non-cached `new XmlSerializer(type, ...)` overload dynamically emits and permanently leaks assemblies
- `cs-dictionary-keys-then-indexer-loop` — Iterating `dict.Keys` and indexing `dict[key]` re-hashes every key instead of `foreach (var (k, v) in dict)`
- `cs-linq-select-then-count-or-any` — Calling `.Select(...).Count()` / `.Any()` allocates a projection iterator unnecessarily
- `cs-linq-distinct-tohashset` — Calling `.Distinct().ToHashSet()` or `new HashSet<T>(seq.Distinct())` builds two hash sets
- `cs-stream-readbyte-in-loop` — Calling `Stream.ReadByte()`/`WriteByte()` inside a loop incurs virtual/syscall overhead per byte
- `cs-string-single-char-search-in-loop` — `IndexOf`/`StartsWith`/`EndsWith`/`Contains` with a 1-char string literal in a loop misses vectorized `char` overloads
- `cs-task-whenall-tolist-alloc` — `Task.WhenAll(seq.ToList())` / `Task.WhenAny(seq.ToList())` allocates `List<Task>` then copies into `Task[]`
- `cs-string-substring-full-copy` — Redundant `.Substring(0)` or `.Substring(0, str.Length)` on an immutable string

#### Streaming I/O, Async Stream R/W & LINQ Materialization (8 rules)

- `cs-linq-concat-single-element-array` — `.Concat(new[] { x })` / `new[] { x }.Concat(seq)` allocates a 1-element array instead of `.Append(x)` / `.Prepend(x)`
- `cs-sync-stream-rw-in-async` — Blocking `Stream.Read`/`Write(buf, offset, count)` inside an `async` method stalls a thread-pool worker
- `cs-linq-toarray-then-index` — `.ToArray()[i]` / `.ToList()[i]` materializes the entire sequence for a single element
- `cs-linq-materialize-then-any-or-first` — `.ToList()`/`.ToArray()` before `.Any()`/`.First()`/`.FirstOrDefault()` materializes unnecessarily
- `cs-string-split-then-length` — `string.Split(...).Length` allocates `string[]` + substrings solely to count delimiters
- `cs-file-readalllines-streaming` — `File.ReadAllLines()` in `foreach`/LINQ buffers the entire file instead of lazy `File.ReadLines()`
- `cs-collection-addrange-materialized` — `AddRange`/collection constructors with inline `.ToList()`/`.ToArray()` materialize twice
- `cs-linq-count-method-on-collection-in-loop` — Calling LINQ `.Count()` on a known collection inside a loop instead of `.Count`/`.Length`

#### Quadratic Collection Shifts, WPF MultiSelect & Regex.Matches (8 rules)

- `cs-wpf-selecteditems-mutate-in-loop` — Mutating `SelectedItems.Add`/`Remove` inside a loop fires `SelectionChanged` per row
- `cs-list-insert-zero-in-loop` (**critical**) — `List.Insert(0, item)` inside a loop shifts all elements per iteration ($O(N^2)$)
- `cs-list-removeat-zero-in-loop` (**critical**) — `List.RemoveAt(0)` inside a loop shifts all remaining elements per iteration ($O(N^2)$)
- `cs-array-resize-in-loop` (**critical**) — Non-geometric `Array.Resize()` inside a loop reallocates and copies the array per iteration ($O(N^2)$)
- `cs-regex-matches-count` — `Regex.Matches(...).Count` allocates `Match` objects instead of zero-alloc `Regex.Count()`
- `cs-regex-matches-any` — `Regex.Matches(...).Any()` / `.Count > 0` scans all matches instead of short-circuiting `Regex.IsMatch()`
- `cs-string-split-then-trim-or-filter-empty` — `.Split().Select(Trim)` / `.Where(IsNullOrEmpty)` instead of `StringSplitOptions.TrimEntries`/`RemoveEmptyEntries`
- `cs-linq-reverse-then-count-or-any` — `.Reverse().Count()`/`.Any()`/`.ToHashSet()` buffers full sequence and discards order

#### MVVM Commands, Directory Streaming, StringBuilder & MemoryStream (8 rules)

- `cs-mvvm-command-property-new-per-get` — `ICommand` / `RelayCommand` / `DelegateCommand` property getter allocating `new ...Command(...)` per read instead of caching
- `cs-directory-getfiles-streaming` — `Directory.GetFiles`/`GetDirectories`/`GetFileSystemEntries` eagerly buffers `string[]` when streamed in `foreach`/LINQ instead of lazy `Directory.Enumerate*`
- `cs-stringbuilder-append-substring` — `StringBuilder.Append(s.Substring(...))` allocates a throwaway string instead of `Append(s.AsSpan(...))` or `Append(s, start, count)`
- `cs-string-indexof-equals-zero` — `s.IndexOf(...) == 0` scans the entire string on non-matches instead of $O(1)$ `s.StartsWith(...)`
- `cs-string-replace-single-char-in-loop` — `s.Replace("a", "b")` with single-char strings inside a loop misses the SIMD `Replace(char, char)` overload
- `cs-linq-materialize-then-contains` — `.ToList().Contains(x)` / `.ToArray().Contains(x)` allocates a copy solely to search instead of calling `.Contains(x)` directly
- `cs-linq-take-one-then-first` — `.Take(1).FirstOrDefault()` / `.First()` allocates a needless `TakeIterator` wrapper
- `cs-memorystream-toarray-length` — `ms.ToArray().Length` copies the entire byte buffer just to read `ms.Length`

#### Dictionary `TryAdd`, HttpClient Streaming, Stream Flushes & Legacy Collections (8 rules)

- `cs-dictionary-containskey-then-add` — `if (!dict.ContainsKey(k)) dict.Add(k, v)` performs two hash lookups instead of single-lookup `dict.TryAdd(k, v)`
- `cs-httpclient-getasync-without-completionoption` — `HttpClient.GetAsync`/`SendAsync` without `HttpCompletionOption.ResponseHeadersRead` double-buffers the HTTP body before `ReadAsStreamAsync()`
- `cs-non-generic-collection-alloc` — Legacy non-generic `new ArrayList()` / `new Hashtable()` boxes value types instead of generic `List<T>` / `Dictionary<TKey, TValue>`
- `cs-stream-flush-in-loop` — Unconditional `Stream`/`StreamWriter.Flush()`/`FlushAsync()` on every loop iteration defeats internal buffering
- `cs-linq-select-then-select` — Inline chained `.Select(f).Select(g)` allocates two nested `SelectEnumerableIterator` state machines
- `cs-task-factory-startnew-async` — `Task.Factory.StartNew(async () => ...)` without `.Unwrap()` returns nested `Task<Task>` and allocates redundant wrappers
- `cs-file-readalltext-then-split-lines` — `File.ReadAllText(path).Split('\n')` allocates the full file string plus a `string[]` instead of lazy `File.ReadLines(path)`
- `cs-string-substring-then-startswith` — `s.Substring(...).StartsWith`/`EndsWith`/`Contains` allocates a throwaway string instead of `s.AsSpan(...)`

#### Blazor `DotNetObjectReference`, `ValueTask.AsTask`, Writers, Streams & LINQ Milestone Pack (13 rules)

- `cs-blazor-dotnetobjectreference-without-dispose` (**critical**) — `DotNetObjectReference.Create(...)` without `Dispose`/`using` pins JS interop handles and roots Blazor components in memory
- `cs-regex-ismatch-plain-literal` — `Regex.IsMatch(s, "plain")` invokes the regex engine instead of SIMD `s.Contains("plain", StringComparison.Ordinal)`
- `cs-valuetask-astask-in-loop` — Calling `ValueTask.AsTask()` inside a loop allocates a `Task` wrapper per iteration (exempting concurrent fan-out `tasks.Add(...)`)
- `cs-linq-last-predicate-in-loop` — `.Last(pred)` / `.LastOrDefault(pred)` inside a loop scans $O(N^2)$
- `cs-linq-count-predicate-in-loop` — `.Count(pred)` inside a loop scans the entire sequence per iteration ($O(N^2)$)
- `cs-string-join-single-char-in-loop` — `string.Join(",", items)` inside a loop misses the faster `char`-separator overload
- `cs-xmlwriter-or-jsonwriter-in-loop` — `XmlWriter.Create(...)` / `new Utf8JsonWriter(...)` inside a loop allocates writer buffers per iteration
- `cs-encoding-new-in-loop` — `new UTF8Encoding()` / `ASCIIEncoding()` / `UnicodeEncoding()` inside a loop allocates per iteration
- `cs-linq-orderby-then-reverse` — `.OrderBy().Reverse()` sorts and allocates a second full buffer instead of `.OrderByDescending()`
- `cs-linq-distinct-then-any` — `.Distinct().Any()` allocates a hash set solely to test non-emptiness instead of `.Any()`
- `cs-linq-toarray-then-span` — `list.ToArray().AsSpan()` / `mem.ToArray().AsSpan()` copies the entire buffer solely to create a `Span<T>`
- `cs-stream-writebyte-in-loop` — `stream.WriteByte(b)` inside a loop dispatches per byte instead of buffered `stream.Write(Span<byte>)`
- `cs-task-whenall-single-task` — `Task.WhenAll(new[] { task })` allocates an array and `WhenAllPromise` wrapper for a single task

---

### 2. `dotnet-il` — 24 Zero-Execution ECMA-335 IL Bytecode Rules

Reads compiled `.dll` assemblies directly with `System.Reflection.Metadata` + `PEReader` (and maps findings back to C# `file:line` via Portable PDBs) **without executing target code**:

- `il-boxing-in-loop` — `box` instruction inside a natural IL loop
- `il-boxed-enumerator-in-loop` — `box` of a value-type `Enumerator` inside a natural loop
- `il-enum-hasflag-boxing` — `box` before `Enum.HasFlag` inside a natural loop
- `il-closure-alloc-in-loop` — `newobj <>c__DisplayClass` closure allocation inside a natural loop
- `il-delegate-alloc-in-loop` — `newobj` delegate allocation inside a natural loop
- `il-params-array-in-loop` — Hidden `params` `newarr` allocation inside a natural loop
- `il-linq-in-loop` — `Enumerable.*` materialization/sort call inside a natural loop
- `il-string-concat-in-loop` — Self-accumulating `String::Concat` inside a natural loop
- `il-string-format-in-loop` — `String::Format` allocation inside a natural loop
- `il-regex-newobj-in-loop` (**critical**) — `newobj System.Text.RegularExpressions.Regex::.ctor` inside a natural loop
- `il-stream-or-buffer-newobj-in-loop` — `newobj MemoryStream`/`StringBuilder`/`CancellationTokenSource` inside a natural loop
- `il-async-state-machine-in-loop` — `AsyncTaskMethodBuilder::Start` / async local function inside a natural loop
- `il-reflection-call-in-loop` — `Activator::CreateInstance` / `MethodBase::Invoke` / `Type::Get*` inside a natural loop
- `il-string-split-in-loop` — `callvirt System.String::Split` inside a natural loop allocates `string[]` per iteration
- `il-collection-newobj-in-loop` — `newobj List<T>`/`Dictionary<K,V>`/`HashSet<T>` inside a natural loop allocates per iteration
- `il-sync-wait-in-async-state-machine` (**critical**) — Blocking `Task::Wait`/`get_Result` or `Thread::Sleep` inside a compiled `IAsyncStateMachine.MoveNext()`
- `il-xmlserializer-newobj-leak` (**critical**) — `newobj XmlSerializer::.ctor` with non-cached constructor signature emits and leaks a dynamic assembly per call
- `il-cultureinfo-newobj-in-loop` — `newobj CultureInfo::.ctor` inside a natural loop allocates and resolves culture tables per iteration
- `il-stopwatch-startnew-in-loop` — `call Stopwatch::StartNew` inside a natural loop allocates a `Stopwatch` object per iteration
- `il-string-replace-string-in-loop` — `callvirt String::Replace(string, ...)` inside a natural loop allocates intermediate strings per iteration
- `il-encoding-newobj-in-loop` — `newobj UTF8Encoding`/`ASCIIEncoding`/`UnicodeEncoding` inside a natural loop allocates per iteration
- `il-valuetask-astask-in-loop` — `call ValueTask::AsTask` inside a natural loop allocates a `Task` wrapper per iteration
- `il-json-serializer-options-newobj` — `newobj JsonSerializerOptions::.ctor` inside a natural loop rebuilds reflection caches per iteration
- `il-stream-copyto-in-async-state-machine` — `callvirt Stream::CopyTo` inside a compiled `IAsyncStateMachine.MoveNext()` blocks a thread-pool worker

---

### 3. `dotnet-symbolic` — 2 Compiled Reflection & GC Allocation Scaling Rules

Opt-in via `--dotnet-symbolic`. Invokes pure/testable public methods across scaled input sizes ($N$) and fits power-law scaling exponents for both wall-clock CPU and exact managed heap allocations (`GC.GetAllocatedBytesForCurrentThread()`):

- `dotnet-symbolic-superlinear-cpu` (**critical**) — Measured wall-clock CPU scaling exponent $\alpha \ge 1.75$
- `dotnet-symbolic-superlinear-alloc` (**critical**) — Measured managed heap allocation scaling exponent $\alpha_{\text{alloc}} \ge 1.75$

---

## Roslyn IDE Analyzer (`PerfLab.DotNet.Analyzer`)

[`sidecars/dotnet/PerfLab.DotNet.Analyzer`](../sidecars/dotnet/PerfLab.DotNet.Analyzer) ships **100 semantic Roslyn diagnostics (`PLAB001`–`PLAB100`)** that surface live warnings directly in Visual Studio, Rider, VS Code, and `dotnet build`.

To attach it to a local `.csproj` during development:

```xml
<ItemGroup>
  <ProjectReference
    Include="path/to/perf-lab/sidecars/dotnet/PerfLab.DotNet.Analyzer/PerfLab.DotNet.Analyzer.csproj"
    OutputItemType="Analyzer"
    ReferenceOutputAssembly="false" />
</ItemGroup>
```

Rules can be configured via `.editorconfig`:

```ini
[*.cs]
dotnet_diagnostic.PLAB001.severity = error
```
