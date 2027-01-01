using System.Collections.Frozen;
using System.Text.Json.Serialization;

namespace PerfLab.DotNet;

public sealed record RuleDescriptor(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("tool")] string Tool,
    [property: JsonPropertyName("category")] string Category,
    [property: JsonPropertyName("defaultSeverity")] string DefaultSeverity,
    [property: JsonPropertyName("title")] string Title
);

/// <summary>
/// Central registry of all 171 .NET sidecar performance rules (153 Roslyn AST, 16 IL bytecode, 2 symbolic scaling).
/// </summary>
public static class RuleCatalog
{
    public static IReadOnlyList<RuleDescriptor> All { get; } =
    [
        // Core Roslyn AST rules (15)
        new("cs-get-custom-attributes-any", "dotnet-roslyn", "reflection", "high", "GetCustomAttributes().Any() over-instantiates attributes"),
        new("cs-string-concat-in-loop", "dotnet-roslyn", "allocations", "high", "String concatenation (+=) across loop iterations causes O(N^2) copies"),
        new("cs-to-array-for-iteration", "dotnet-roslyn", "allocations", "medium", "Unnecessary .ToArray()/.ToList() copy solely for foreach iteration"),
        new("cs-regex-new-in-loop", "dotnet-roslyn", "regex", "high", "Instantiating new Regex() inside a loop"),
        new("cs-arraypool-rent-without-return", "dotnet-roslyn", "pooling", "high", "ArrayPool/MemoryPool Rent() without matching Return()"),
        new("cs-linq-count-gt-zero", "dotnet-roslyn", "linq", "medium", "Using LINQ .Count() > 0 instead of .Any() or .Count property"),
        new("cs-tolower-compare", "dotnet-roslyn", "strings", "medium", "Case-insensitive comparison via .ToLower()/.ToUpper()"),
        new("cs-sync-over-async", "dotnet-roslyn", "async", "critical", "Blocking .Result/.Wait() inside an async method"),
        new("cs-concurrent-dict-closure-alloc", "dotnet-roslyn", "concurrency", "medium", "2-arg ConcurrentDictionary.GetOrAdd with capturing lambda"),
        new("cs-materialize-before-filter", "dotnet-roslyn", "linq", "high", "Materializing .ToList()/.ToArray() before .Where()/.Take()"),
        new("cs-linq-sort-in-loop", "dotnet-roslyn", "linq", "high", "LINQ .OrderBy()/.GroupBy() inside a loop"),
        new("cs-linq-any-contains-linear", "dotnet-roslyn", "collections", "high", "Nested .Any(x => list.Contains(x)) O(N*M) scan"),
        new("cs-new-httpclient-in-method", "dotnet-roslyn", "networking", "high", "Per-call new HttpClient() causes socket exhaustion"),
        new("cs-new-buffer-in-loop", "dotnet-roslyn", "allocations", "high", "Allocating new byte[]/char[] buffer inside a loop"),
        new("cs-reflection-in-loop", "dotnet-roslyn", "reflection", "high", "Reflection metadata lookup inside a loop"),

        // Deep Roslyn AST rules (19)
        new("cs-concurrent-dict-count-emptiness", "dotnet-roslyn", "concurrency", "high", "ConcurrentDictionary.Count emptiness check acquires all bucket locks"),
        new("cs-concurrent-dict-addorupdate-closure", "dotnet-roslyn", "concurrency", "medium", "3-arg ConcurrentDictionary.AddOrUpdate with capturing lambdas"),
        new("cs-dict-containskey-then-index", "dotnet-roslyn", "collections", "medium", "Dictionary.ContainsKey(k) followed by dict[k] double hash lookup"),
        new("cs-tcs-sync-continuations", "dotnet-roslyn", "async", "high", "TaskCompletionSource missing TaskCreationOptions.RunContinuationsAsynchronously"),
        new("cs-split-to-array", "dotnet-roslyn", "strings", "high", "Redundant .Split(...).ToArray() copying an existing string[]"),
        new("cs-substring-before-compare", "dotnet-roslyn", "strings", "medium", "Allocating .Substring(...) before comparison instead of AsSpan()"),
        new("cs-trim-before-empty-check", "dotnet-roslyn", "strings", "medium", "Allocating .Trim() just to test emptiness instead of IsNullOrWhiteSpace"),
        new("cs-stringbuilder-append-concat", "dotnet-roslyn", "strings", "medium", "StringBuilder.Append(a + b) allocates an intermediate string"),
        new("cs-new-empty-array", "dotnet-roslyn", "allocations", "medium", "new T[0] allocates a zero-length array instead of Array.Empty<T>()"),
        new("cs-linq-where-then-terminal", "dotnet-roslyn", "linq", "medium", ".Where(pred).FirstOrDefault()/.Any() allocates WhereEnumerableIterator"),
        new("cs-stringbuilder-append-format-call", "dotnet-roslyn", "strings", "medium", "StringBuilder.Append(string.Format(...)) allocates intermediate string"),
        new("cs-list-contains-in-loop", "dotnet-roslyn", "collections", "high", "List/array .Contains() inside a loop causes O(N*M) linear scan"),
        new("cs-async-passthrough-state-machine", "dotnet-roslyn", "async", "medium", "Single-await async passthrough method emits unnecessary state machine"),
        new("cs-memorystream-in-loop", "dotnet-roslyn", "streams", "high", "Allocating new MemoryStream() inside a loop"),
        new("cs-cts-without-dispose", "dotnet-roslyn", "disposables", "high", "Linked/timeout CancellationTokenSource not disposed via using/Dispose"),
        new("cs-string-split-in-loop", "dotnet-roslyn", "strings", "high", "Calling string.Split(...) inside a loop allocates string[] per iteration"),
        new("cs-json-serializer-options-new", "dotnet-roslyn", "serialization", "high", "Per-call new JsonSerializerOptions() bypasses STJ metadata cache"),
        new("cs-regex-static-in-loop", "dotnet-roslyn", "regex", "high", "Static Regex.* call inside a loop thrashes global 15-entry Regex cache"),
        new("cs-enum-getvalues-or-name-in-loop", "dotnet-roslyn", "reflection", "high", "Enum.GetValues/GetNames/GetName inside a loop"),

        // Ecosystem Roslyn AST rules (15)
        new("cs-stringbuilder-append-tostring-in-loop", "dotnet-roslyn", "strings", "medium", "StringBuilder.Append(x.ToString(fmt)) allocates intermediate formatted string"),
        new("cs-parse-substring-or-span-tostring", "dotnet-roslyn", "strings", "medium", "Primitive.Parse(s.Substring/span.ToString) allocates throwaway string"),
        new("cs-encoding-getbytes-in-loop", "dotnet-roslyn", "strings", "high", "Encoding.*.GetBytes(string) inside a loop allocates byte[] per iteration"),
        new("cs-string-concat-with-substring", "dotnet-roslyn", "strings", "medium", "string.Concat with .Substring() instead of .AsSpan()"),
        new("cs-ctr-register-without-dispose", "dotnet-roslyn", "disposables", "high", "Discarded CancellationToken.Register() leaks callback closure"),
        new("cs-valuetask-multiple-await", "dotnet-roslyn", "async", "critical", "Awaiting the same ValueTask more than once without .Preserve()"),
        new("cs-lock-over-sync-wait", "dotnet-roslyn", "concurrency", "critical", "Blocking .Result/.Wait()/.GetAwaiter().GetResult() while holding a lock"),
        new("cs-linq-select-toarray-on-split", "dotnet-roslyn", "strings", "medium", ".Split(...).Select(...).ToArray() allocates iterator + duplicate array"),
        new("cs-ef-savechanges-in-loop", "dotnet-roslyn", "efcore", "critical", "Unbatched SaveChanges/SaveChangesAsync inside a loop (N+1 writes)"),
        new("cs-ef-query-in-loop", "dotnet-roslyn", "efcore", "critical", "Unbatched EF Core async query inside a loop (N+1 round-trips)"),
        new("cs-sync-file-io-in-async", "dotnet-roslyn", "io", "medium", "Blocking File.ReadAll*/WriteAll* inside an async method"),
        new("cs-service-provider-resolve-in-loop", "dotnet-roslyn", "di", "high", "IServiceProvider.GetService/GetRequiredService inside a loop"),
        new("cs-await-task-run-in-loop", "dotnet-roslyn", "async", "high", "await Task.Run(...) inside a loop serializes thread-pool hops"),
        new("cs-linq-alloc-in-ui-hot-path", "dotnet-roslyn", "ui", "high", "Uncached LINQ materialization/sorting inside UI render/layout hot paths"),
        new("cs-datetime-now-in-loop", "dotnet-roslyn", "time", "medium", "DateTime.Now/DateTimeOffset.Now timezone lookup inside a loop"),

        // WPF, MAUI & Blazor Component Library rules (8)
        new("cs-blazor-jsinterop-in-loop", "dotnet-roslyn", "blazor", "critical", "Blazor JSRuntime/IJSObjectReference InvokeAsync inside a loop causes N serialized round-trips"),
        new("cs-blazor-statehaschanged-in-loop", "dotnet-roslyn", "blazor", "high", "Calling StateHasChanged() inside a loop queues full RenderTree diffs per iteration"),
        new("cs-blazor-onafterrender-missing-firstrender-guard", "dotnet-roslyn", "blazor", "high", "OnAfterRender/OnAfterRenderAsync invokes StateHasChanged or JS import without checking firstRender"),
        new("cs-blazor-jsmodule-without-dispose", "dotnet-roslyn", "blazor", "high", "Type holds an IJSObjectReference field without DisposeAsync/IAsyncDisposable"),
        new("cs-wpf-unfrozen-freezable-in-render", "dotnet-roslyn", "wpf", "high", "Unfrozen WPF Freezable (Brush/Pen/Geometry/Transform) allocated in render/layout hot path or loop"),
        new("cs-ui-event-subscribe-in-loop", "dotnet-roslyn", "ui", "high", "Subscribing an inline lambda via += inside a loop leaks delegates and visual trees"),
        new("cs-ui-unconditional-eventargs-alloc", "dotnet-roslyn", "ui", "medium", "Allocating EventArgs before null-conditional Event?.Invoke allocates when zero subscribers exist"),
        new("cs-wpf-maui-observablecollection-add-in-loop", "dotnet-roslyn", "ui", "high", "ObservableCollection.Add/Remove inside a loop fires UI CollectionChanged per item"),

        // Waves 2 & 3 .NET Core, Graphics & High-Throughput Infra rules (8)
        new("cs-new-list-then-toarray", "dotnet-roslyn", "allocations", "medium", "new List<T>(source).ToArray() copies sequence twice"),
        new("cs-string-join-toarray", "dotnet-roslyn", "strings", "medium", "string.Join(sep, seq.ToArray()/ToList()) allocates unnecessary copy"),
        new("cs-linq-orderby-then-first", "dotnet-roslyn", "linq", "medium", ".OrderBy().First() sorts O(N log N) instead of O(N) MinBy/MaxBy"),
        new("cs-linq-concat-in-loop", "dotnet-roslyn", "linq", "high", "Chaining seq = seq.Concat/Union/Append inside a loop nests O(N) iterators"),
        new("cs-stringbuilder-new-in-loop", "dotnet-roslyn", "strings", "medium", "Allocating new StringBuilder() per loop iteration instead of hoisting + Clear()"),
        new("cs-culture-string-compare-in-loop", "dotnet-roslyn", "strings", "medium", "Culture-sensitive string.StartsWith/EndsWith/IndexOf without StringComparison.Ordinal in a loop"),
        new("cs-semaphore-wait-without-finally-release", "dotnet-roslyn", "concurrency", "high", "SemaphoreSlim Wait/WaitAsync released outside a finally block leaks permits on exception"),
        new("cs-linq-redundant-transform-before-terminal", "dotnet-roslyn", "linq", "medium", "Redundant .Distinct().Any() or .Reverse().First() materialization"),

        // Wave 4 Enterprise .NET Core, Dapper, EF Core & Serialization rules (8)
        new("cs-dapper-query-then-single", "dotnet-roslyn", "data", "high", "Dapper Query/Read followed by First/Single allocates full List<T>"),
        new("cs-new-cultureinfo-allocation", "dotnet-roslyn", "strings", "medium", "Allocating new CultureInfo() instead of cached CultureInfo.GetCultureInfo()"),
        new("cs-thread-sleep-in-async", "dotnet-roslyn", "async", "critical", "Blocking Thread.Sleep() inside an async method stalls thread-pool worker"),
        new("cs-regex-compiled-in-method", "dotnet-roslyn", "regex", "high", "new Regex(..., RegexOptions.Compiled) per call emits and JITs IL repeatedly"),
        new("cs-json-document-without-dispose", "dotnet-roslyn", "disposables", "high", "JsonDocument.Parse() without using/Dispose leaks ArrayPool<byte> buffers"),
        new("cs-httpclient-readasstring-then-deserialize", "dotnet-roslyn", "serialization", "high", "ReadAsStringAsync() solely for JSON deserialization allocates intermediate UTF-16 string"),
        new("cs-activator-createinstance-in-loop", "dotnet-roslyn", "reflection", "high", "Activator.CreateInstance() inside a loop repeats reflection constructor lookup"),
        new("cs-ef-tolist-before-count-or-any", "dotnet-roslyn", "efcore", "critical", "Materializing .ToListAsync() solely for .Count/.Any()/.First() transfers all rows"),

        // Wave 5 Systems, WinForms/GDI+, MSBuild, NuGet & Aspire rules (8)
        new("cs-bitconverter-hex-alloc", "dotnet-roslyn", "strings", "medium", "BitConverter.ToString().Replace(\"-\", \"\") allocates multiple intermediate strings"),
        new("cs-string-split-single-element", "dotnet-roslyn", "strings", "medium", "string.Split()[0]/.First()/.Last() allocates full array for a single segment"),
        new("cs-task-run-async-passthrough", "dotnet-roslyn", "async", "medium", "Task.Run(async () => await ...) creates a redundant nested async state machine"),
        new("cs-gdi-resource-without-dispose", "dotnet-roslyn", "winforms", "critical", "GDI+ Brush/Pen/Font/Region/Bitmap without using/Dispose leaks native handles"),
        new("cs-hashset-contains-then-mutate", "dotnet-roslyn", "collections", "medium", "HashSet Contains() before Add()/Remove() performs a redundant second hash lookup"),
        new("cs-dict-containskey-then-remove", "dotnet-roslyn", "collections", "medium", "Dictionary ContainsKey() before Remove() performs a redundant second hash lookup"),
        new("cs-sync-stream-read-in-async", "dotnet-roslyn", "io", "high", "Blocking ReadToEnd()/CopyTo() inside an async method stalls a thread-pool worker"),
        new("cs-string-replace-chain-in-loop", "dotnet-roslyn", "strings", "medium", "3+ chained string.Replace() calls inside a loop allocate multiple copies per iteration"),

        // Waves 6 & 7 Component Libraries & Big .NET Apps milestone rules (8 -> 100 total)
        new("cs-expression-compile-in-hot-path", "dotnet-roslyn", "reflection", "critical", "Expression.Compile() per call/iteration emits and JITs dynamic IL repeatedly"),
        new("cs-in-memory-asqueryable", "dotnet-roslyn", "linq", "high", "Calling .AsQueryable() on an in-memory collection compiles expression trees on every enumeration"),
        new("cs-regex-replace-simple-literal", "dotnet-roslyn", "regex", "medium", "Static Regex.Replace() on a plain literal string invokes the regex engine unnecessarily"),
        new("cs-new-random-per-call", "dotnet-roslyn", "allocations", "medium", "Instantiating new Random() per call allocates seed table instead of using Random.Shared"),
        new("cs-materialize-just-for-count", "dotnet-roslyn", "linq", "medium", "Calling .ToArray().Length or .ToList().Count allocates a full collection solely to count"),
        new("cs-linq-orderby-then-orderby", "dotnet-roslyn", "linq", "high", "Chaining .OrderBy().OrderBy() sorts twice and discards the first primary ordering"),
        new("cs-string-concat-array-or-tolist", "dotnet-roslyn", "strings", "medium", "string.Concat(seq.ToArray()/ToList()) allocates an unnecessary copy"),
        new("cs-linq-select-tolist-foreach", "dotnet-roslyn", "linq", "medium", ".ToList().ForEach() allocates a full list and delegate solely to iterate"),

        // Waves 8 & 9 Crypto, GC, Concurrency & Async Safety rules (8)
        new("cs-crypto-resource-without-dispose", "dotnet-roslyn", "disposables", "critical", "X509Chain/HashAlgorithm/Aes/RSA without using/Dispose leaks native crypto handles"),
        new("cs-hash-create-instead-of-static-hashdata", "dotnet-roslyn", "allocations", "medium", "SHA256/SHA512/MD5.Create() for one-shot ComputeHash allocates native handle instead of HashData()"),
        new("cs-enumerable-empty-materialize", "dotnet-roslyn", "allocations", "medium", "Enumerable.Empty<T>().ToArray()/ToList() allocates unnecessarily instead of Array.Empty<T>()"),
        new("cs-string-format-tostring-arg", "dotnet-roslyn", "strings", "medium", "Passing x.ToString() to string.Format() allocates an unnecessary intermediate string"),
        new("cs-async-void-non-event-handler", "dotnet-roslyn", "async", "high", "async void on non-event-handler method crashes process on exception and cannot be awaited"),
        new("cs-gc-collect-in-prod", "dotnet-roslyn", "gc", "high", "Explicit GC.Collect() causes stop-the-world pauses and degrades GC ergonomics"),
        new("cs-new-thread-in-loop", "dotnet-roslyn", "concurrency", "critical", "Spawning new Thread() inside a loop creates unbounded OS threads"),
        new("cs-enum-tostring-tolower-alloc", "dotnet-roslyn", "strings", "medium", "x.ToString().ToLower*()/ToUpper*() inside a loop allocates two transient strings per iteration"),

        // Waves 10–12 Quadratic Scans, Preallocation & Pipeline rules (8 -> 120 total)
        new("cs-linq-nested-quadratic-scan", "dotnet-roslyn", "linq", "critical", "Nested .Where/.Any/.All with inner .Any/.Contains performs O(N*M) quadratic scan"),
        new("cs-list-find-or-first-in-loop", "dotnet-roslyn", "collections", "high", "List.Find/Exists or Array.IndexOf/Find inside a loop performs O(N*M) linear scan"),
        new("cs-encoding-getstring-memorystream-toarray", "dotnet-roslyn", "streams", "high", "Encoding.GetString(memoryStream.ToArray()) copies full buffer into throwaway byte[]"),
        new("cs-list-uninitialized-capacity-before-loop", "dotnet-roslyn", "allocations", "medium", "new List<T>() without initial capacity before unconditional loop triggers growth copies"),
        new("cs-linq-except-any", "dotnet-roslyn", "linq", "medium", ".Except().Any() or .Intersect().Any() allocates hash set and iterator for membership check"),
        new("cs-dictionary-keys-values-materialize-in-loop", "dotnet-roslyn", "collections", "high", "Materializing Dictionary.Keys/Values.ToList()/ToArray() inside a loop copies all entries per iteration"),
        new("cs-linq-where-where-chain", "dotnet-roslyn", "linq", "medium", "Inline .Where(p1).Where(p2) chains two Where iterators instead of combining predicates"),
        new("cs-task-delay-zero", "dotnet-roslyn", "async", "medium", "Task.Delay(0) / Task.Delay(TimeSpan.Zero) instead of Task.CompletedTask or Task.Yield()"),

        // Wave 13 Logging, EF Core Batching, IO/SQL Handles & Allocation rules (8 -> 128 total)
        new("cs-logger-interpolated-string", "dotnet-roslyn", "logging", "medium", "Interpolated string in ILogger.Log*() allocates eagerly and fragments structured templates"),
        new("cs-ef-add-or-remove-in-loop", "dotnet-roslyn", "efcore", "high", "EF Core Add/Update/Remove inside a loop triggers O(N^2) ChangeTracker.DetectChanges()"),
        new("cs-stream-or-reader-without-dispose", "dotnet-roslyn", "disposables", "critical", "FileStream/StreamReader/Writer/GZip/SqlConnection/SqlCommand without using/Dispose leaks native handles"),
        new("cs-string-split-inline-array-alloc", "dotnet-roslyn", "strings", "medium", "Inline new[] separator array passed to Split/Trim/IndexOfAny allocates per call"),
        new("cs-guid-newguid-tostring-replace", "dotnet-roslyn", "strings", "medium", "Guid.ToString().Replace(\"-\", \"\") allocates two strings instead of Guid.ToString(\"N\")"),
        new("cs-double-collection-materialize", "dotnet-roslyn", "linq", "medium", "Chained .ToList().ToArray()/.ToArray().ToList()/.ToList().ToList() materializes twice"),
        new("cs-stopwatch-alloc-in-loop", "dotnet-roslyn", "allocations", "medium", "Stopwatch.StartNew() / new Stopwatch() inside a loop allocates per iteration"),
        new("cs-enumerable-repeat-materialize", "dotnet-roslyn", "allocations", "medium", "Enumerable.Repeat().ToArray()/ToList() allocates iterator instead of new T[n] + Array.Fill"),

        // Wave 14 Runtime, Span/Memory, LINQ & Kernel Sync-Primitive rules (8 -> 121 Roslyn AST)
        new("cs-task-fromresult-in-loop", "dotnet-roslyn", "async", "medium", "Task.FromResult(constant) inside a loop allocates a fresh Task<T> per iteration"),
        new("cs-span-toarray-for-encoding-or-convert", "dotnet-roslyn", "allocations", "high", "Span/Memory.ToArray() passed to Encoding.GetString or Convert.ToBase64/ToHex allocates unnecessarily"),
        new("cs-dictionary-uninitialized-capacity-before-loop", "dotnet-roslyn", "allocations", "medium", "new Dictionary<K,V>() without initial capacity before unconditional loop triggers rehashes"),
        new("cs-convert-tobase64-memorystream-toarray", "dotnet-roslyn", "streams", "high", "Convert.ToBase64String/ToHexString(memoryStream.ToArray()) copies full buffer unnecessarily"),
        new("cs-linq-orderby-then-count-or-any", "dotnet-roslyn", "linq", "high", "OrderBy().Any()/Count()/ToHashSet() pays O(N log N) sort cost before discarding order"),
        new("cs-recursive-skip-materialize", "dotnet-roslyn", "linq", "high", "Materializing .Skip().ToList()/ToArray() in a loop or recursive method causes O(N^2) tail copies"),
        new("cs-linq-first-predicate-in-loop", "dotnet-roslyn", "collections", "high", "LINQ First/FirstOrDefault/Single(predicate) inside a loop causes O(N*M) linear scans"),
        new("cs-sync-primitive-without-dispose", "dotnet-roslyn", "disposables", "high", "Timer/PeriodicTimer/SemaphoreSlim/ManualResetEventSlim/ReaderWriterLockSlim without using/Dispose leaks handles"),

        // Wave 15 XmlSerializer Leaks, Dictionary Iteration, Stream I/O & SIMD String rules (8 -> 129 Roslyn AST, 147 total)
        new("cs-new-xmlserializer-assembly-leak", "dotnet-roslyn", "serialization", "critical", "Non-cached new XmlSerializer(type, ...) overload leaks dynamically emitted assemblies forever"),
        new("cs-dictionary-keys-then-indexer-loop", "dotnet-roslyn", "collections", "high", "Iterating Dictionary.Keys and indexing dict[key] re-hashes every key instead of enumerating pairs"),
        new("cs-linq-select-then-count-or-any", "dotnet-roslyn", "linq", "medium", "Calling .Select(...).Count()/.Any() allocates a projection iterator unnecessarily"),
        new("cs-linq-distinct-tohashset", "dotnet-roslyn", "linq", "medium", "Calling .Distinct().ToHashSet() or new HashSet(seq.Distinct()) builds two hash sets"),
        new("cs-stream-readbyte-in-loop", "dotnet-roslyn", "io", "high", "Calling Stream.ReadByte()/WriteByte() inside a loop incurs virtual/syscall overhead per byte"),
        new("cs-string-single-char-search-in-loop", "dotnet-roslyn", "strings", "medium", "Calling IndexOf/StartsWith/EndsWith/Contains with a 1-char string literal in a loop misses SIMD char overload"),
        new("cs-task-whenall-tolist-alloc", "dotnet-roslyn", "async", "medium", "Task.WhenAll(seq.ToList()) / Task.WhenAny(seq.ToList()) allocates List<Task> then copies into Task[]"),
        new("cs-string-substring-full-copy", "dotnet-roslyn", "strings", "medium", "Redundant .Substring(0) or .Substring(0, str.Length) on immutable string"),

        // Wave 16 Streaming I/O, Async Stream R/W & Materialization rules (8 -> 137 Roslyn AST, 155 total)
        new("cs-linq-concat-single-element-array", "dotnet-roslyn", "linq", "medium", "Concat(new[] { x }) / new[] { x }.Concat(seq) allocates a 1-element array instead of Append/Prepend"),
        new("cs-sync-stream-rw-in-async", "dotnet-roslyn", "io", "high", "Blocking Stream.Read/Write(buf, offset, count) inside an async method stalls a thread-pool worker"),
        new("cs-linq-toarray-then-index", "dotnet-roslyn", "linq", "medium", "Calling .ToArray()[i] or .ToList()[i] materializes the full sequence for a single element"),
        new("cs-linq-materialize-then-any-or-first", "dotnet-roslyn", "linq", "medium", "Calling .ToList()/.ToArray() before .Any()/.First()/.FirstOrDefault() materializes unnecessarily"),
        new("cs-string-split-then-length", "dotnet-roslyn", "strings", "medium", "string.Split(...).Length allocates string[] + substrings solely to count delimiters"),
        new("cs-file-readalllines-streaming", "dotnet-roslyn", "io", "high", "File.ReadAllLines() in foreach or LINQ buffers the entire file instead of lazy File.ReadLines()"),
        new("cs-collection-addrange-materialized", "dotnet-roslyn", "allocations", "medium", "AddRange/new List/new HashSet with inline .ToList()/.ToArray() materializes twice"),
        new("cs-linq-count-method-on-collection-in-loop", "dotnet-roslyn", "collections", "medium", "Calling LINQ .Count() extension on a known collection inside a loop instead of .Count/.Length"),

        // Wave 17 Quadratic Collection Shifts, WPF MultiSelect & Regex.Matches rules (8 -> 145 Roslyn AST, 163 total)
        new("cs-wpf-selecteditems-mutate-in-loop", "dotnet-roslyn", "wpf", "high", "Mutating SelectedItems.Add/Remove inside a loop triggers SelectionChanged per row"),
        new("cs-list-insert-zero-in-loop", "dotnet-roslyn", "collections", "critical", "List.Insert(0, item) inside a loop shifts all elements per iteration (O(N^2))"),
        new("cs-list-removeat-zero-in-loop", "dotnet-roslyn", "collections", "critical", "List.RemoveAt(0) inside a loop shifts all remaining elements per iteration (O(N^2))"),
        new("cs-array-resize-in-loop", "dotnet-roslyn", "allocations", "critical", "Array.Resize() inside a loop reallocates and copies the entire array per iteration (O(N^2))"),
        new("cs-regex-matches-count", "dotnet-roslyn", "regex", "medium", "Regex.Matches(...).Count allocates Match objects instead of zero-alloc Regex.Count()"),
        new("cs-regex-matches-any", "dotnet-roslyn", "regex", "medium", "Regex.Matches(...).Any() / .Count > 0 scans all matches instead of short-circuiting Regex.IsMatch()"),
        new("cs-string-split-then-trim-or-filter-empty", "dotnet-roslyn", "strings", "medium", "Split().Select(Trim) / Where(IsNullOrEmpty) instead of StringSplitOptions.TrimEntries/RemoveEmptyEntries"),
        new("cs-linq-reverse-then-count-or-any", "dotnet-roslyn", "linq", "medium", ".Reverse().Count()/.Any()/.ToHashSet() buffers full sequence and discards order"),

        // Wave 18 MVVM Command Caching, Directory Enumeration, StringBuilder Span & SIMD Replace rules (8 -> 153 Roslyn AST, 171 total)
        new("cs-mvvm-command-property-new-per-get", "dotnet-roslyn", "ui", "high", "Expression-bodied ICommand property allocates a new RelayCommand/DelegateCommand on every getter read"),
        new("cs-directory-getfiles-streaming", "dotnet-roslyn", "io", "high", "Directory.GetFiles/GetDirectories in foreach/LINQ buffers all paths instead of lazy Directory.Enumerate*"),
        new("cs-stringbuilder-append-substring", "dotnet-roslyn", "strings", "medium", "StringBuilder.Append(str.Substring(...)) allocates a throwaway substring instead of AsSpan()"),
        new("cs-string-indexof-equals-zero", "dotnet-roslyn", "strings", "medium", "string.IndexOf(prefix) == 0 scans O(N) instead of O(1) string.StartsWith(prefix)"),
        new("cs-string-replace-single-char-in-loop", "dotnet-roslyn", "strings", "medium", "string.Replace(\"a\", \"b\") in a loop misses the vectorized SIMD char overload"),
        new("cs-linq-materialize-then-contains", "dotnet-roslyn", "linq", "medium", ".ToList().Contains(x) / .ToArray().Contains(x) materializes the entire sequence to search"),
        new("cs-linq-take-one-then-first", "dotnet-roslyn", "linq", "medium", ".Take(1).First()/FirstOrDefault()/Any() allocates a redundant Take iterator"),
        new("cs-memorystream-toarray-length", "dotnet-roslyn", "streams", "high", "memoryStream.ToArray().Length copies the entire stream buffer solely to read Length"),

        // Wave 19 Dictionary TryAdd, HttpClient Streaming, Non-Generic Collections, LINQ Chains & Substring Span rules (8 -> 161 Roslyn AST, 183 total)
        new("cs-dictionary-containskey-then-add", "dotnet-roslyn", "collections", "medium", "if (!dict.ContainsKey(k)) dict.Add(k, v) performs two hash lookups instead of dict.TryAdd(k, v)"),
        new("cs-httpclient-getasync-without-completionoption", "dotnet-roslyn", "networking", "high", "HttpClient.GetAsync/SendAsync without ResponseHeadersRead double-buffers body before ReadAsStreamAsync"),
        new("cs-non-generic-collection-alloc", "dotnet-roslyn", "allocations", "medium", "Legacy non-generic ArrayList/Hashtable boxes value types instead of List<T>/Dictionary<K,V>"),
        new("cs-stream-flush-in-loop", "dotnet-roslyn", "streams", "high", "Unconditional Stream/StreamWriter Flush()/FlushAsync() inside a loop defeats buffering per iteration"),
        new("cs-linq-select-then-select", "dotnet-roslyn", "linq", "medium", "Inline chained .Select(f).Select(g) allocates two SelectEnumerableIterator state machines"),
        new("cs-task-factory-startnew-async", "dotnet-roslyn", "async", "high", "Task.Factory.StartNew(async () => ...) without .Unwrap() returns nested Task<Task>"),
        new("cs-file-readalltext-then-split-lines", "dotnet-roslyn", "streams", "high", "File.ReadAllText(path).Split('\\n') buffers full file + string[] instead of lazy File.ReadLines"),
        new("cs-string-substring-then-startswith", "dotnet-roslyn", "strings", "medium", "str.Substring(...).StartsWith/EndsWith/Contains allocates a throwaway substring instead of AsSpan()"),

        // Wave 20 Milestone 200 rules: Blazor DotNetObjectReference, ValueTask.AsTask, LINQ Single/Last/Reverse/Distinct, Writers & Streams (13 -> 174 Roslyn AST, 200 total)
        new("cs-blazor-dotnetobjectreference-without-dispose", "dotnet-roslyn", "blazor", "critical", "DotNetObjectReference.Create(...) without Dispose/using leaks JS interop handles and roots components"),
        new("cs-regex-ismatch-plain-literal", "dotnet-roslyn", "regex", "medium", "Regex.IsMatch with plain literal pattern runs regex engine instead of SIMD string.Contains"),
        new("cs-valuetask-astask-in-loop", "dotnet-roslyn", "async", "high", "ValueTask.AsTask() inside a loop allocates a Task wrapper per iteration"),
        new("cs-linq-last-predicate-in-loop", "dotnet-roslyn", "linq", "high", "LINQ .Last(pred)/.LastOrDefault(pred) inside a loop scans O(N^2)"),
        new("cs-linq-count-predicate-in-loop", "dotnet-roslyn", "linq", "high", "LINQ .Count(pred) inside a loop scans the full collection per iteration (O(N^2))"),
        new("cs-string-join-single-char-in-loop", "dotnet-roslyn", "strings", "medium", "string.Join(\"x\", ...) in a loop misses the faster single-char separator overload"),
        new("cs-xmlwriter-or-jsonwriter-in-loop", "dotnet-roslyn", "serialization", "high", "XmlWriter.Create() / new Utf8JsonWriter() inside a loop allocates writer buffers per iteration"),
        new("cs-encoding-new-in-loop", "dotnet-roslyn", "allocations", "medium", "new UTF8Encoding()/ASCIIEncoding()/UnicodeEncoding() inside a loop allocates per iteration"),
        new("cs-linq-orderby-then-reverse", "dotnet-roslyn", "linq", "high", ".OrderBy().Reverse() sorts and allocates a full reverse buffer instead of .OrderByDescending()"),
        new("cs-linq-distinct-then-any", "dotnet-roslyn", "linq", "medium", ".Distinct().Any() allocates a hash set solely to test non-emptiness instead of .Any()"),
        new("cs-linq-toarray-then-span", "dotnet-roslyn", "allocations", "medium", ".ToArray().AsSpan() allocates a heap copy solely to obtain a Span<T>"),
        new("cs-stream-writebyte-in-loop", "dotnet-roslyn", "streams", "high", "stream.WriteByte() inside a loop dispatches per byte instead of buffered stream.Write(Span<byte>)"),
        new("cs-task-whenall-single-task", "dotnet-roslyn", "async", "medium", "Task.WhenAll(new[] { task }) allocates an array and WhenAllPromise wrapper for a single task"),

        // ECMA-335 IL bytecode rules (24)
        new("il-boxing-in-loop", "dotnet-il", "il-allocations", "high", "IL box instruction inside a natural loop"),
        new("il-boxed-enumerator-in-loop", "dotnet-il", "il-allocations", "high", "IL box of a value-type Enumerator inside a natural loop"),
        new("il-enum-hasflag-boxing", "dotnet-il", "il-allocations", "high", "IL box before Enum.HasFlag inside a natural loop"),
        new("il-closure-alloc-in-loop", "dotnet-il", "il-allocations", "high", "IL newobj DisplayClass closure allocation inside a natural loop"),
        new("il-delegate-alloc-in-loop", "dotnet-il", "il-allocations", "high", "IL newobj delegate allocation inside a natural loop"),
        new("il-params-array-in-loop", "dotnet-il", "il-allocations", "medium", "IL temporary/params newarr allocation inside a natural loop"),
        new("il-linq-in-loop", "dotnet-il", "il-linq", "high", "IL Enumerable materialization/sort call inside a natural loop"),
        new("il-string-concat-in-loop", "dotnet-il", "il-strings", "high", "Self-accumulating IL String::Concat inside a natural loop"),
        new("il-string-format-in-loop", "dotnet-il", "il-strings", "high", "IL String::Format allocation inside a natural loop"),
        new("il-regex-newobj-in-loop", "dotnet-il", "il-regex", "critical", "IL newobj Regex::.ctor inside a natural loop"),
        new("il-stream-or-buffer-newobj-in-loop", "dotnet-il", "il-allocations", "high", "IL newobj MemoryStream/StringBuilder/CancellationTokenSource inside a natural loop"),
        new("il-async-state-machine-in-loop", "dotnet-il", "il-async", "high", "IL AsyncTaskMethodBuilder::Start inside a natural loop"),
        new("il-reflection-call-in-loop", "dotnet-il", "il-reflection", "high", "IL reflection Activator/MethodBase/Type lookup inside a natural loop"),
        new("il-string-split-in-loop", "dotnet-il", "il-strings", "high", "IL callvirt String::Split inside a natural loop allocates string[] per iteration"),
        new("il-collection-newobj-in-loop", "dotnet-il", "il-allocations", "medium", "IL newobj List/Dictionary/HashSet inside a natural loop allocates collection per iteration"),
        new("il-sync-wait-in-async-state-machine", "dotnet-il", "il-async", "critical", "IL blocking Task::Wait/get_Result or Thread::Sleep inside an IAsyncStateMachine.MoveNext"),
        new("il-xmlserializer-newobj-leak", "dotnet-il", "il-serialization", "critical", "IL newobj XmlSerializer::.ctor with non-cached overload emits and leaks a dynamic assembly per call"),
        new("il-cultureinfo-newobj-in-loop", "dotnet-il", "il-strings", "medium", "IL newobj CultureInfo::.ctor inside a natural loop allocates and resolves culture tables per iteration"),
        new("il-stopwatch-startnew-in-loop", "dotnet-il", "il-allocations", "medium", "IL call Stopwatch::StartNew inside a natural loop allocates a Stopwatch per iteration"),
        new("il-string-replace-string-in-loop", "dotnet-il", "il-strings", "medium", "IL callvirt String::Replace(string, ...) inside a natural loop allocates intermediate strings per iteration"),
        new("il-encoding-newobj-in-loop", "dotnet-il", "il-allocations", "medium", "IL newobj UTF8Encoding/ASCIIEncoding/UnicodeEncoding inside a natural loop allocates per iteration"),
        new("il-valuetask-astask-in-loop", "dotnet-il", "il-async", "high", "IL call ValueTask::AsTask inside a natural loop allocates a Task wrapper per iteration"),
        new("il-json-serializer-options-newobj", "dotnet-il", "il-serialization", "high", "IL newobj JsonSerializerOptions::.ctor inside a natural loop rebuilds reflection caches per iteration"),
        new("il-stream-copyto-in-async-state-machine", "dotnet-il", "il-async", "high", "IL callvirt Stream::CopyTo inside an IAsyncStateMachine.MoveNext blocks a thread-pool worker"),
        // Symbolic ECMA-335 IL concurrency & deadlock rules (11 -> 35 dotnet-il rules, 211 total)
        new("il-deadlock-sync-over-async", "dotnet-il", "il-concurrency", "critical", "Exclusive lock held across blocking Task Wait/Result/GetResult, Timer.Dispose(WaitHandle), or CancellationTokenRegistration.Dispose while target continuation/callback re-acquires the same lock"),
        new("il-deadlock-lock-order-cycle", "dotnet-il", "il-concurrency", "critical", "Circular lock acquisition order (2-4 lock cycle, including CLR .cctor type-initializer and Lazy<T> locks) across concurrent units or distinct methods without a common outer gate lock"),
        new("il-deadlock-semaphore-reentry", "dotnet-il", "il-concurrency", "critical", "Non-reentrant mutex-mode SemaphoreSlim(1) re-acquired via blocking Wait on the same call stack"),
        new("il-deadlock-lock-in-finally", "dotnet-il", "il-concurrency", "critical", "Lock acquired inside a finally handler without a matching release in that same finally block (leaks lock on error paths)"),
        new("il-deadlock-sync-tcs-under-lock", "dotnet-il", "il-concurrency", "high", "TaskCompletionSource created without TaskCreationOptions.RunContinuationsAsynchronously completed while holding an exclusive lock (runs continuations inline under the lock)"),
        new("il-deadlock-thread-affine-lock-across-await", "dotnet-il", "il-concurrency", "critical", "Thread-affine lock (Monitor, Lock, ReaderWriterLockSlim, Mutex) acquired and held across an await suspension point"),
        new("il-deadlock-nonvolatile-spinwait", "dotnet-il", "il-concurrency", "high", "Tight spin-wait loop polling a non-volatile field with no memory barrier, lock, or call (hoisted into an infinite loop by Release JIT)"),
        new("il-deadlock-invalid-lock-object", "dotnet-il", "il-concurrency", "critical", "Monitor.Enter/lock on a freshly boxed value type (zero mutual exclusion) or interned string literal (process-wide shared lock)"),
        new("il-race-mixed-atomic-plain", "dotnet-il", "il-concurrency", "high", "Shared field updated via Interlocked/Volatile in one concurrent path and written unsynchronized in another"),
        new("il-race-write-under-read-lock", "dotnet-il", "il-concurrency", "high", "Shared field mutated while holding a ReaderWriterLockSlim read lock without an exclusive write lock"),
        new("il-race-unsync-shared-mutation", "dotnet-il", "il-concurrency", "high", "Unsynchronized concurrent mutation of a shared field, loop-captured closure variable, torn Nullable<T> hash code, or non-thread-safe collection across tasks/threads/Parallel"),

        // Compiled reflection + GC allocation scaling rules (2)
        new("dotnet-symbolic-superlinear-cpu", "dotnet-symbolic", "scaling", "critical", "Measured wall-clock CPU scaling exponent alpha >= 1.75 (superlinear)"),
        new("dotnet-symbolic-superlinear-alloc", "dotnet-symbolic", "scaling", "critical", "Measured managed heap allocation scaling exponent alpha_alloc >= 1.75 (superlinear)"),
    ];

    public static FrozenDictionary<string, RuleDescriptor> ById { get; } =
        All.ToFrozenDictionary(r => r.Id, StringComparer.Ordinal);
}
