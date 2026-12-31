using System;
using System.Collections.Immutable;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.Diagnostics;
using Microsoft.CodeAnalysis.Operations;

namespace PerfLab.DotNet.Analyzer;

/// <summary>
/// Full semantic Roslyn DiagnosticAnalyzer using CompilationStartAction + IOperation.
/// Resolves exact INamedTypeSymbols so rules work seamlessly through `var`, type aliases,
/// helper return types, custom subclasses, and extension methods, with full IDE + .editorconfig + #pragma support.
/// </summary>
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class PerfLabDiagnosticAnalyzer : DiagnosticAnalyzer
{
    public const string Category = "Performance";

    public static readonly DiagnosticDescriptor ConcurrentDictCount = new(
        id: "PLAB001",
        title: "Avoid ConcurrentDictionary.Count for emptiness checks",
        messageFormat: "Using ConcurrentDictionary.Count to test emptiness acquires all bucket locks; use .IsEmpty instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor TcsSyncContinuations = new(
        id: "PLAB002",
        title: "Pass RunContinuationsAsynchronously to TaskCompletionSource",
        messageFormat: "new TaskCompletionSource() without TaskCreationOptions.RunContinuationsAsynchronously runs continuations synchronously on the SetResult thread",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor JsonSerializerOptionsPerCall = new(
        id: "PLAB003",
        title: "Avoid instantiating JsonSerializerOptions per call",
        messageFormat: "Instantiating new JsonSerializerOptions() per call bypasses System.Text.Json's metadata cache; reuse a static readonly instance",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StringBuilderIntermediateAlloc = new(
        id: "PLAB004",
        title: "Avoid intermediate string allocation in StringBuilder.Append",
        messageFormat: "StringBuilder.{0} receives an intermediate allocated string ({1}); chain Append calls or use an interpolated string handler",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor SplitToArray = new(
        id: "PLAB005",
        title: "Avoid redundant .ToArray() after string.Split()",
        messageFormat: "string.Split() already returns string[]; remove the redundant .ToArray() copy",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor LinearListContainsInLoop = new(
        id: "PLAB006",
        title: "Avoid O(N*M) List/array Contains inside a loop",
        messageFormat: "Calling Contains() on {0} inside a loop performs an O(N*M) linear scan; use HashSet<T> or FrozenSet<T>",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor EncodingGetBytesInLoop = new(
        id: "PLAB007",
        title: "Avoid Encoding.GetBytes(string) array allocation inside a loop",
        messageFormat: "Encoding.GetBytes(string) allocates a byte[] on every loop iteration; use GetBytes(ReadOnlySpan<char>, Span<byte>)",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor MemoryStreamInLoop = new(
        id: "PLAB008",
        title: "Avoid allocating MemoryStream inside a loop",
        messageFormat: "Allocating new MemoryStream() inside a loop creates a stream and resizable byte[] on every iteration; reuse via SetLength(0)",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StaticRegexInLoop = new(
        id: "PLAB009",
        title: "Avoid static Regex calls inside a loop",
        messageFormat: "Static Regex.{0}() inside a loop queries the global 15-entry cache on every iteration; use [GeneratedRegex] or static readonly Regex",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor SyncFileIoInAsync = new(
        id: "PLAB010",
        title: "Avoid synchronous File I/O inside async methods",
        messageFormat: "Blocking File.{0}() inside an async method stalls a thread-pool worker; use File.{0}Async()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ServiceProviderInLoop = new(
        id: "PLAB011",
        title: "Avoid resolving services from IServiceProvider inside a loop",
        messageFormat: "Resolving services via {0} inside a loop repeats DI container lookups on every iteration; hoist before the loop",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor DateTimeNowInLoop = new(
        id: "PLAB012",
        title: "Avoid DateTime.Now inside a loop",
        messageFormat: "{0}.Now performs local timezone conversion on every loop iteration; hoist or use UtcNow / Stopwatch.GetTimestamp()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ThreadSleepInAsync = new(
        id: "PLAB013",
        title: "Avoid Thread.Sleep inside async methods",
        messageFormat: "Thread.Sleep() inside an async method blocks a thread-pool worker; use await Task.Delay()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor CultureInfoAllocation = new(
        id: "PLAB014",
        title: "Avoid allocating new CultureInfo instead of CultureInfo.GetCultureInfo",
        messageFormat: "new CultureInfo() allocates a mutable culture per call; use cached CultureInfo.GetCultureInfo()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ActivatorCreateInstanceInLoop = new(
        id: "PLAB015",
        title: "Avoid Activator.CreateInstance inside a loop",
        messageFormat: "Activator.CreateInstance() inside a loop repeats reflection constructor lookup; cache a compiled factory delegate",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StringBuilderInLoop = new(
        id: "PLAB016",
        title: "Avoid allocating new StringBuilder inside a loop",
        messageFormat: "Allocating new StringBuilder() inside a loop allocates a fresh char[] buffer per iteration; hoist and call Clear()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StringJoinMaterialized = new(
        id: "PLAB017",
        title: "Avoid unnecessary ToArray/ToList inside string.Join",
        messageFormat: "string.Join already accepts IEnumerable<T>; remove the redundant .{0}() allocation",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor OrderByThenFirst = new(
        id: "PLAB018",
        title: "Avoid OrderBy().First() full sort to find minimum or maximum",
        messageFormat: ".{0}().{1}() sorts the entire sequence in O(N log N); use MinBy/MaxBy in O(N)",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor BitConverterHexAlloc = new(
        id: "PLAB019",
        title: "Avoid BitConverter.ToString().Replace(\"-\", \"\") hex formatting",
        messageFormat: "BitConverter.ToString().Replace(\"-\", ...) allocates intermediate hyphenated strings; use Convert.ToHexString()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor TaskRunAsyncPassthrough = new(
        id: "PLAB020",
        title: "Avoid async/await passthrough lambda in Task.Run",
        messageFormat: "Task.Run(async () => await ...) creates an unnecessary nested async state machine; pass a non-async lambda returning the Task",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor HashSetDoubleLookup = new(
        id: "PLAB021",
        title: "Avoid HashSet Contains before Add or Remove",
        messageFormat: "Checking HashSet.Contains() before {0}() hashes and probes the set twice; use the bool return value of {0}()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor DictionaryContainsKeyThenRemove = new(
        id: "PLAB022",
        title: "Avoid Dictionary ContainsKey before Remove",
        messageFormat: "Checking Dictionary.ContainsKey() before Remove() hashes and probes the dictionary twice; call Remove() directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor SyncStreamReadInAsync = new(
        id: "PLAB023",
        title: "Avoid blocking Stream/TextReader I/O inside async methods",
        messageFormat: "Blocking {0}() inside an async method stalls a thread-pool worker; use {0}Async()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor MaterializeJustForCount = new(
        id: "PLAB024",
        title: "Avoid ToArray().Length or ToList().Count solely to count elements",
        messageFormat: "Calling .{0}().{1} allocates a full collection just to count elements; use .Count() instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor NewRandomPerCall = new(
        id: "PLAB025",
        title: "Avoid allocating new Random() per call",
        messageFormat: "Instantiating new Random() inside a method allocates a seed table per call; use Random.Shared instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor DoubleOrderBy = new(
        id: "PLAB026",
        title: "Avoid chaining OrderBy after OrderBy",
        messageFormat: "Chaining .{0}().{1}() sorts the entire sequence twice and overwrites the first ordering; use ThenBy/ThenByDescending",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ToListForEach = new(
        id: "PLAB027",
        title: "Avoid .ToList().ForEach() allocation solely for iteration",
        messageFormat: "Calling .ToList().ForEach() allocates a full List<T> and delegate; use a foreach loop instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StringConcatMaterialized = new(
        id: "PLAB028",
        title: "Avoid unnecessary ToArray/ToList inside string.Concat",
        messageFormat: "string.Concat already accepts IEnumerable<T>; remove the redundant .{0}() allocation",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor RegexReplacePlainLiteral = new(
        id: "PLAB029",
        title: "Avoid static Regex.Replace for plain literal strings",
        messageFormat: "Regex.Replace() on a plain literal string invokes the regex engine unnecessarily; use string.Replace() instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ExpressionCompileInHotPath = new(
        id: "PLAB030",
        title: "Avoid calling Expression.Compile() inside loops or per-element lambdas",
        messageFormat: "LambdaExpression.Compile() emits and JIT-compiles dynamic IL on every iteration; compile once and cache the delegate",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor EnumerableEmptyMaterialize = new(
        id: "PLAB031",
        title: "Avoid Enumerable.Empty<T>().ToArray() or .ToList()",
        messageFormat: "Calling Enumerable.Empty<T>().{0}() allocates unnecessarily; use Array.Empty<T>() or new List<T>()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor NewThreadInLoop = new(
        id: "PLAB032",
        title: "Avoid spawning new Thread() inside a loop",
        messageFormat: "Allocating new Thread() inside a loop spawns unbounded OS threads; use Task.Run or Parallel.ForEachAsync",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor GcCollectInProd = new(
        id: "PLAB033",
        title: "Avoid explicit GC.Collect() calls in production code",
        messageFormat: "Explicit GC.Collect() triggers stop-the-world pauses and disrupts CLR GC generation tuning",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ToStringThenToLowerInLoop = new(
        id: "PLAB034",
        title: "Avoid chaining .ToString().ToLower/ToUpper inside a loop",
        messageFormat: "Chaining .ToString().{0}() inside a loop allocates two transient strings per iteration; cache normalized strings or use StringComparison.OrdinalIgnoreCase",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StringFormatToStringArg = new(
        id: "PLAB035",
        title: "Avoid calling .ToString() on string.Format arguments",
        messageFormat: "Passing x.ToString() to string.Format() allocates an unnecessary intermediate string; pass the value directly or use an interpolated string",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor AsyncVoidNonEventHandler = new(
        id: "PLAB036",
        title: "Avoid async void on non-event-handler methods",
        messageFormat: "async void method '{0}' cannot be awaited and crashes the process on unhandled exceptions; return Task instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ChainedWhereInline = new(
        id: "PLAB037",
        title: "Avoid chaining inline .Where().Where() iterators",
        messageFormat: "Chaining .Where(p1).Where(p2) inline allocates two Where iterators; combine into a single predicate",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor EncodingGetStringMemoryStreamToArray = new(
        id: "PLAB038",
        title: "Avoid Encoding.GetString(memoryStream.ToArray()) buffer copy",
        messageFormat: "Encoding.GetString(MemoryStream.ToArray()) copies the stream buffer solely to decode a string; use TryGetBuffer()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor LinqExceptOrIntersectAny = new(
        id: "PLAB039",
        title: "Avoid .Except().Any() or .Intersect().Any() for set membership checks",
        messageFormat: ".{0}().Any() allocates an internal hash set and LINQ iterator; use HashSet<T>.Overlaps/IsSubsetOf",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor TaskDelayZero = new(
        id: "PLAB040",
        title: "Avoid Task.Delay(0) or Task.Delay(TimeSpan.Zero)",
        messageFormat: "Task.Delay(0) / Task.Delay(TimeSpan.Zero) is redundant; use Task.CompletedTask or Task.Yield()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor LinearFindInLoop = new(
        id: "PLAB041",
        title: "Avoid O(N*M) List.Find/Exists or Array.IndexOf/Find inside a loop",
        messageFormat: "Calling {0}() inside a loop performs an O(N*M) linear scan; pre-index into a Dictionary or HashSet",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor NestedQuadraticLinqAny = new(
        id: "PLAB042",
        title: "Avoid nested O(N*M) LINQ Where/Any/All containing inner Any",
        messageFormat: "Nested LINQ {0} containing inner Any performs an O(N*M) quadratic scan; pre-build a HashSet or Dictionary",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor LoggerInterpolatedString = new(
        id: "PLAB043",
        title: "Avoid interpolated strings in ILogger logging calls",
        messageFormat: "Passing an interpolated string to {0} allocates eagerly even when logging is disabled; use structured templates or LoggerMessage",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor GuidToStringReplaceHyphen = new(
        id: "PLAB044",
        title: "Use Guid.ToString(\"N\") instead of ToString().Replace(\"-\", \"\")",
        messageFormat: "Guid.ToString().Replace(\"-\", \"\") allocates two strings; use Guid.ToString(\"N\") directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StopwatchAllocInLoop = new(
        id: "PLAB045",
        title: "Avoid allocating Stopwatch inside a loop",
        messageFormat: "Allocating Stopwatch inside a loop creates heap garbage per iteration; use Stopwatch.GetTimestamp() and Stopwatch.GetElapsedTime()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StringSplitInlineArrayAlloc = new(
        id: "PLAB046",
        title: "Avoid inline separator array allocations in string Split/Trim/IndexOfAny",
        messageFormat: "Passing a newly allocated separator array to string.{0} allocates on every call; hoist to a static readonly array or SearchValues",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor DoubleCollectionMaterialize = new(
        id: "PLAB047",
        title: "Avoid chained double collection materialization",
        messageFormat: "Chaining .{0}().{1}() materializes the sequence twice; call .{1}() directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor EnumerableRepeatMaterialize = new(
        id: "PLAB048",
        title: "Avoid Enumerable.Repeat().ToArray() or .ToList()",
        messageFormat: "Enumerable.Repeat().{0}() allocates a repeat iterator and resizes a buffer; allocate an array directly and use Array.Fill",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor OrderByThenOrderIndependent = new(
        id: "PLAB049",
        title: "Avoid OrderBy before order-independent Any, Count, or ToHashSet",
        messageFormat: "Calling {0} before {1} pays O(N log N) sorting cost and discards the ordering",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ConvertMemoryStreamToArray = new(
        id: "PLAB050",
        title: "Avoid Convert.ToBase64String/ToHexString on MemoryStream.ToArray()",
        messageFormat: "Convert.{0}(memoryStream.ToArray()) copies the entire buffer into a throwaway byte[]; use TryGetBuffer() instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor LinqFirstPredicateInLoop = new(
        id: "PLAB051",
        title: "Avoid O(N*M) LINQ First/FirstOrDefault/Single(predicate) inside a loop",
        messageFormat: "Calling Enumerable.{0}(predicate) inside a loop performs an O(N*M) linear scan; pre-index into a Dictionary or Lookup",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor TaskFromResultConstantInLoop = new(
        id: "PLAB052",
        title: "Avoid Task.FromResult(constant) inside a loop",
        messageFormat: "Calling Task.FromResult with a constant inside a loop allocates a Task<T> per iteration; cache a static Task<T> or return ValueTask<T>",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor SpanToArrayBeforeConvertOrEncoding = new(
        id: "PLAB053",
        title: "Avoid Span.ToArray() before Span-aware Convert or Encoding APIs",
        messageFormat: "Calling ToArray() on a Span before {0} allocates a throwaway array; pass the ReadOnlySpan directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor TrimBeforeNullOrEmpty = new(
        id: "PLAB054",
        title: "Use string.IsNullOrWhiteSpace instead of string.IsNullOrEmpty(s.Trim())",
        messageFormat: "Calling string.IsNullOrEmpty(s.Trim()) allocates a trimmed string solely to test whitespace; use string.IsNullOrWhiteSpace(s)",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor XmlSerializerAssemblyLeak = new(
        id: "PLAB055",
        title: "Cache non-cached XmlSerializer constructor overloads to avoid assembly leaks",
        messageFormat: "Constructing XmlSerializer with a non-cached overload dynamically emits and permanently leaks an assembly on every call; cache the instance",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor SelectBeforeCountOrAny = new(
        id: "PLAB056",
        title: "Avoid LINQ Select before element-independent Count or Any",
        messageFormat: "Calling Select() before {0}() allocates a projection iterator unnecessarily; call {0}() directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor DistinctBeforeToHashSet = new(
        id: "PLAB057",
        title: "Avoid Distinct().ToHashSet() double hash-set allocation",
        messageFormat: "Calling Distinct().ToHashSet() builds two hash sets; call ToHashSet() directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor SingleCharStringSearchInLoop = new(
        id: "PLAB058",
        title: "Use char overload instead of 1-char string literal in loop",
        messageFormat: "Calling string.{0} with a single-character string literal inside a loop misses the vectorized char overload; pass a char literal",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor TaskWhenAllToListAlloc = new(
        id: "PLAB059",
        title: "Avoid Task.WhenAll/WhenAny(seq.ToList()) double collection allocation",
        messageFormat: "Task.{0}(seq.ToList()) allocates a List<Task> that Task.{0} immediately copies into a Task[]; pass seq directly or use ToArray()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor RedundantSubstringZero = new(
        id: "PLAB060",
        title: "Avoid redundant string.Substring(0)",
        messageFormat: "Calling Substring(0) on an immutable string is redundant; use the string directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ConcatSingleElementArray = new(
        id: "PLAB061",
        title: "Use Append/Prepend instead of Concat with a single-element array",
        messageFormat: "Calling Concat with a single-element array allocates an unnecessary array; use Append or Prepend directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor SyncStreamReadWriteInAsync = new(
        id: "PLAB062",
        title: "Avoid blocking Stream.Read/Write inside an async method",
        messageFormat: "Blocking Stream.{0} inside an async method stalls a thread-pool worker; use {0}Async instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor MaterializeBeforeAnyOrFirst = new(
        id: "PLAB063",
        title: "Avoid materializing before Any, First, or FirstOrDefault",
        messageFormat: "Calling {0}() before {1}() materializes the entire sequence unnecessarily; call {1}() directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor SplitJustForLength = new(
        id: "PLAB064",
        title: "Avoid string.Split().Length solely to count segments",
        messageFormat: "Calling string.Split().Length allocates a string[] and substrings solely to count delimiters; use MemoryExtensions.Count",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor FileReadAllLinesStreaming = new(
        id: "PLAB065",
        title: "Use lazy File.ReadLines instead of File.ReadAllLines when streaming",
        messageFormat: "File.ReadAllLines eagerly buffers every line into memory before streaming; use File.ReadLines instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor AddRangeMaterialized = new(
        id: "PLAB066",
        title: "Avoid materializing sequence before List.AddRange or collection constructor",
        messageFormat: "Passing an inline {0}() into {1} allocates a throwaway collection; pass the sequence directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ListInsertZeroInLoop = new(
        id: "PLAB067",
        title: "Avoid O(N^2) List.Insert(0, item) inside a loop",
        messageFormat: "Calling List.Insert(0, item) inside a loop shifts all elements per iteration; append with Add() and call Reverse()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ListRemoveAtZeroInLoop = new(
        id: "PLAB068",
        title: "Avoid O(N^2) List.RemoveAt(0) inside a loop",
        messageFormat: "Calling List.RemoveAt(0) inside a loop shifts all remaining elements per iteration; use Queue<T>.Dequeue()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ArrayResizeInLoop = new(
        id: "PLAB069",
        title: "Avoid O(N^2) Array.Resize inside a loop",
        messageFormat: "Calling Array.Resize inside a loop reallocates and copies the entire array per iteration; accumulate in a List<T>",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor RegexMatchesCount = new(
        id: "PLAB070",
        title: "Use Regex.Count instead of Regex.Matches().Count",
        messageFormat: "Regex.Matches().Count allocates Match objects solely to count matches; use Regex.Count() instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor RegexMatchesAny = new(
        id: "PLAB071",
        title: "Use Regex.IsMatch instead of Regex.Matches().Any()",
        messageFormat: "Regex.Matches().Any() allocates a MatchCollection instead of short-circuiting; use Regex.IsMatch() instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ReverseBeforeOrderIndependent = new(
        id: "PLAB072",
        title: "Avoid Enumerable.Reverse() before Count, Any, or ToHashSet",
        messageFormat: "Calling Reverse() before {0}() buffers the full sequence only to discard order; call {0}() directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor DirectoryGetFilesStreaming = new(
        id: "PLAB073",
        title: "Use lazy Directory.Enumerate* instead of Directory.Get* when streaming",
        messageFormat: "Directory.{0} eagerly buffers all paths into a string[]; use lazy Directory.{1} instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StringBuilderAppendSubstring = new(
        id: "PLAB074",
        title: "Avoid StringBuilder.Append(str.Substring(...)) allocation",
        messageFormat: "StringBuilder.{0}(str.Substring()) allocates a throwaway substring; pass str.AsSpan() or (str, startIndex, count)",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor IndexOfEqualsZero = new(
        id: "PLAB075",
        title: "Use string.StartsWith instead of string.IndexOf() == 0",
        messageFormat: "string.IndexOf() == 0 scans the full string on non-matches; use string.StartsWith() for O(1) prefix checks",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ReplaceSingleCharStringInLoop = new(
        id: "PLAB076",
        title: "Use char overload of string.Replace inside a loop",
        messageFormat: "Calling string.Replace with single-character string literals inside a loop misses the SIMD char overload; use char literals",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor MaterializeBeforeContains = new(
        id: "PLAB077",
        title: "Avoid materializing sequence solely to call Contains",
        messageFormat: "Calling {0}().Contains() materializes the entire sequence solely to search; call Contains() directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor MemoryStreamToArrayLength = new(
        id: "PLAB078",
        title: "Read MemoryStream.Length instead of MemoryStream.ToArray().Length",
        messageFormat: "MemoryStream.ToArray().Length copies the entire stream buffer solely to read its length; use MemoryStream.Length",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor DictionaryContainsKeyThenAdd = new(
        id: "PLAB079",
        title: "Use Dictionary.TryAdd instead of ContainsKey followed by Add",
        messageFormat: "Checking ContainsKey before Add performs two hash lookups; use Dictionary.TryAdd instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor NonGenericCollectionAlloc = new(
        id: "PLAB080",
        title: "Avoid legacy non-generic ArrayList and Hashtable",
        messageFormat: "Instantiating non-generic {0} boxes value types; use generic List<T> or Dictionary<TKey, TValue>",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ChainedSelectInline = new(
        id: "PLAB081",
        title: "Combine inline chained Enumerable.Select() calls",
        messageFormat: "Chaining Select().Select() allocates two projection iterators; fuse both projections into a single Select()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor TaskFactoryStartNewAsync = new(
        id: "PLAB082",
        title: "Use Task.Run instead of Task.Factory.StartNew with an async delegate",
        messageFormat: "Task.Factory.StartNew with an async delegate returns nested Task<Task> without Unwrap(); use Task.Run instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor FileReadAllTextSplitLines = new(
        id: "PLAB083",
        title: "Use File.ReadLines instead of File.ReadAllText().Split() on newlines",
        messageFormat: "File.ReadAllText().Split() allocates the entire file string plus a line array; stream lazily with File.ReadLines()",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor SubstringBeforeStartsWithOrContains = new(
        id: "PLAB084",
        title: "Use ReadOnlySpan<char> instead of string.Substring() before StartsWith, EndsWith, or Contains",
        messageFormat: "Calling string.Substring() before {0}() allocates a throwaway string; slice with AsSpan() instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor RegexIsMatchPlainLiteral = new(
        id: "PLAB085",
        title: "Use string.Contains instead of Regex.IsMatch with a plain literal pattern",
        messageFormat: "Regex.IsMatch with a plain literal pattern invokes the regex engine; use string.Contains with StringComparison instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ValueTaskAsTaskInLoop = new(
        id: "PLAB086",
        title: "Avoid ValueTask.AsTask() inside a loop",
        messageFormat: "Calling ValueTask.AsTask() inside a loop allocates a Task wrapper per iteration; await the ValueTask directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor LinqCountPredicateInLoop = new(
        id: "PLAB087",
        title: "Avoid LINQ Count(predicate) inside a loop",
        messageFormat: "Calling Enumerable.Count(predicate) inside a loop scans the full collection per iteration; pre-aggregate counts into a Dictionary",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor LinqLastPredicateInLoop = new(
        id: "PLAB088",
        title: "Avoid LINQ Last(predicate) inside a loop",
        messageFormat: "Calling Enumerable.{0}(predicate) inside a loop scans O(N) per iteration; pre-index into a Dictionary or iterate backward",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor EncodingNewInLoop = new(
        id: "PLAB089",
        title: "Avoid allocating Encoding instances inside a loop",
        messageFormat: "Allocating new {0}() inside a loop repeats encoding construction per iteration; reuse Encoding.UTF8 or a static readonly instance",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor OrderByThenReverse = new(
        id: "PLAB090",
        title: "Use OrderByDescending instead of OrderBy().Reverse()",
        messageFormat: "Calling {0}().Reverse() sorts and buffers the entire sequence a second time; use the opposite sort direction directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor DistinctThenAny = new(
        id: "PLAB091",
        title: "Avoid Enumerable.Distinct() before Any()",
        messageFormat: "Calling Distinct().Any() builds a hash set solely to test non-emptiness; call Any() directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ToArrayThenAsSpan = new(
        id: "PLAB092",
        title: "Avoid ToArray().AsSpan() buffer copy",
        messageFormat: "Calling ToArray().AsSpan() allocates a full heap array copy solely to create a Span; use CollectionsMarshal.AsSpan or Memory.Span",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StreamReadOrWriteByteInLoop = new(
        id: "PLAB093",
        title: "Avoid Stream.ReadByte or Stream.WriteByte inside a loop",
        messageFormat: "Calling Stream.{0}() inside a loop dispatches per byte; buffer reads and writes using a Span<byte> or byte[]",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor TaskWhenAllSingleTask = new(
        id: "PLAB094",
        title: "Avoid Task.WhenAll with a single-element array",
        messageFormat: "Task.WhenAll with a single-element array allocates both the array and a WhenAllPromise wrapper; await the single task directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor XmlOrJsonWriterInLoop = new(
        id: "PLAB095",
        title: "Avoid allocating XmlWriter or Utf8JsonWriter inside a loop",
        messageFormat: "Allocating {0} inside a loop creates writer buffers on every iteration; reuse a single writer outside the loop",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StringJoinSingleCharInLoop = new(
        id: "PLAB096",
        title: "Use char overload of string.Join inside a loop",
        messageFormat: "Calling string.Join with a single-character string separator inside a loop misses the faster char overload; use a char literal",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor StreamFlushInLoop = new(
        id: "PLAB097",
        title: "Avoid unconditional Stream or TextWriter Flush inside a loop",
        messageFormat: "Unconditional {0}() on a buffered stream or writer inside a loop defeats buffering; flush once after the loop",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor DictionaryKeysThenIndexerLoop = new(
        id: "PLAB098",
        title: "Iterate Dictionary directly instead of foreach over Keys with indexer lookup",
        messageFormat: "Iterating over Dictionary.Keys and indexing back into the dictionary performs a redundant hash lookup per entry; iterate KeyValuePair entries directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor TakeOneThenFirst = new(
        id: "PLAB099",
        title: "Avoid redundant Enumerable.Take(1) before First or FirstOrDefault",
        messageFormat: "Calling Take(1).{0}() allocates a needless Take iterator; call {0}() directly",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public static readonly DiagnosticDescriptor ArrayEmptyViaNewZero = new(
        id: "PLAB100",
        title: "Use Array.Empty<T>() instead of allocating a zero-length array",
        messageFormat: "Allocating a zero-length array via new T[0] allocates a new object on the heap; use cached Array.Empty<T>() instead",
        category: Category,
        defaultSeverity: DiagnosticSeverity.Warning,
        isEnabledByDefault: true);

    public override ImmutableArray<DiagnosticDescriptor> SupportedDiagnostics { get; } = ImmutableArray.Create(
        ConcurrentDictCount,
        TcsSyncContinuations,
        JsonSerializerOptionsPerCall,
        StringBuilderIntermediateAlloc,
        SplitToArray,
        LinearListContainsInLoop,
        EncodingGetBytesInLoop,
        MemoryStreamInLoop,
        StaticRegexInLoop,
        SyncFileIoInAsync,
        ServiceProviderInLoop,
        DateTimeNowInLoop,
        ThreadSleepInAsync,
        CultureInfoAllocation,
        ActivatorCreateInstanceInLoop,
        StringBuilderInLoop,
        StringJoinMaterialized,
        OrderByThenFirst,
        BitConverterHexAlloc,
        TaskRunAsyncPassthrough,
        HashSetDoubleLookup,
        DictionaryContainsKeyThenRemove,
        SyncStreamReadInAsync,
        MaterializeJustForCount,
        NewRandomPerCall,
        DoubleOrderBy,
        ToListForEach,
        StringConcatMaterialized,
        RegexReplacePlainLiteral,
        ExpressionCompileInHotPath,
        EnumerableEmptyMaterialize,
        NewThreadInLoop,
        GcCollectInProd,
        ToStringThenToLowerInLoop,
        StringFormatToStringArg,
        AsyncVoidNonEventHandler,
        ChainedWhereInline,
        EncodingGetStringMemoryStreamToArray,
        LinqExceptOrIntersectAny,
        TaskDelayZero,
        LinearFindInLoop,
        NestedQuadraticLinqAny,
        LoggerInterpolatedString,
        GuidToStringReplaceHyphen,
        StopwatchAllocInLoop,
        StringSplitInlineArrayAlloc,
        DoubleCollectionMaterialize,
        EnumerableRepeatMaterialize,
        OrderByThenOrderIndependent,
        ConvertMemoryStreamToArray,
        LinqFirstPredicateInLoop,
        TaskFromResultConstantInLoop,
        SpanToArrayBeforeConvertOrEncoding,
        TrimBeforeNullOrEmpty,
        XmlSerializerAssemblyLeak,
        SelectBeforeCountOrAny,
        DistinctBeforeToHashSet,
        SingleCharStringSearchInLoop,
        TaskWhenAllToListAlloc,
        RedundantSubstringZero,
        ConcatSingleElementArray,
        SyncStreamReadWriteInAsync,
        MaterializeBeforeAnyOrFirst,
        SplitJustForLength,
        FileReadAllLinesStreaming,
        AddRangeMaterialized,
        ListInsertZeroInLoop,
        ListRemoveAtZeroInLoop,
        ArrayResizeInLoop,
        RegexMatchesCount,
        RegexMatchesAny,
        ReverseBeforeOrderIndependent,
        DirectoryGetFilesStreaming,
        StringBuilderAppendSubstring,
        IndexOfEqualsZero,
        ReplaceSingleCharStringInLoop,
        MaterializeBeforeContains,
        MemoryStreamToArrayLength,
        DictionaryContainsKeyThenAdd,
        NonGenericCollectionAlloc,
        ChainedSelectInline,
        TaskFactoryStartNewAsync,
        FileReadAllTextSplitLines,
        SubstringBeforeStartsWithOrContains,
        RegexIsMatchPlainLiteral,
        ValueTaskAsTaskInLoop,
        LinqCountPredicateInLoop,
        LinqLastPredicateInLoop,
        EncodingNewInLoop,
        OrderByThenReverse,
        DistinctThenAny,
        ToArrayThenAsSpan,
        StreamReadOrWriteByteInLoop,
        TaskWhenAllSingleTask,
        XmlOrJsonWriterInLoop,
        StringJoinSingleCharInLoop,
        StreamFlushInLoop,
        DictionaryKeysThenIndexerLoop,
        TakeOneThenFirst,
        ArrayEmptyViaNewZero);

    public override void Initialize(AnalysisContext context)
    {
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None);
        context.EnableConcurrentExecution();

        context.RegisterCompilationStartAction(static compilationCtx =>
        {
            var c = compilationCtx.Compilation;
            var symbols = new WellKnownSymbols(
                ConcurrentDict: c.GetTypeByMetadataName("System.Collections.Concurrent.ConcurrentDictionary`2"),
                TcsNonGeneric: c.GetTypeByMetadataName("System.Threading.Tasks.TaskCompletionSource"),
                TcsGeneric: c.GetTypeByMetadataName("System.Threading.Tasks.TaskCompletionSource`1"),
                JsonSerializerOptions: c.GetTypeByMetadataName("System.Text.Json.JsonSerializerOptions"),
                StringBuilder: c.GetTypeByMetadataName("System.Text.StringBuilder"),
                ListGeneric: c.GetTypeByMetadataName("System.Collections.Generic.List`1"),
                IListGeneric: c.GetTypeByMetadataName("System.Collections.Generic.IList`1"),
                IReadOnlyListGeneric: c.GetTypeByMetadataName("System.Collections.Generic.IReadOnlyList`1"),
                Encoding: c.GetTypeByMetadataName("System.Text.Encoding"),
                MemoryStream: c.GetTypeByMetadataName("System.IO.MemoryStream"),
                Regex: c.GetTypeByMetadataName("System.Text.RegularExpressions.Regex"),
                File: c.GetTypeByMetadataName("System.IO.File"),
                IServiceProvider: c.GetTypeByMetadataName("System.IServiceProvider"),
                DateTime: c.GetTypeByMetadataName("System.DateTime"),
                DateTimeOffset: c.GetTypeByMetadataName("System.DateTimeOffset"),
                Enumerable: c.GetTypeByMetadataName("System.Linq.Enumerable"),
                Thread: c.GetTypeByMetadataName("System.Threading.Thread"),
                CultureInfo: c.GetTypeByMetadataName("System.Globalization.CultureInfo"),
                Activator: c.GetTypeByMetadataName("System.Activator"),
                BitConverter: c.GetTypeByMetadataName("System.BitConverter"),
                TaskType: c.GetTypeByMetadataName("System.Threading.Tasks.Task"),
                HashSetGeneric: c.GetTypeByMetadataName("System.Collections.Generic.HashSet`1"),
                DictGeneric: c.GetTypeByMetadataName("System.Collections.Generic.Dictionary`2"),
                Stream: c.GetTypeByMetadataName("System.IO.Stream"),
                TextReader: c.GetTypeByMetadataName("System.IO.TextReader"),
                StringReader: c.GetTypeByMetadataName("System.IO.StringReader"),
                Random: c.GetTypeByMetadataName("System.Random"),
                LambdaExpression: c.GetTypeByMetadataName("System.Linq.Expressions.LambdaExpression"),
                GcType: c.GetTypeByMetadataName("System.GC"),
                EventArgs: c.GetTypeByMetadataName("System.EventArgs"),
                ArrayType: c.GetTypeByMetadataName("System.Array"),
                TimeSpan: c.GetTypeByMetadataName("System.TimeSpan"),
                GuidType: c.GetTypeByMetadataName("System.Guid"),
                StopwatchType: c.GetTypeByMetadataName("System.Diagnostics.Stopwatch"),
                ConvertType: c.GetTypeByMetadataName("System.Convert"),
                SpanGeneric: c.GetTypeByMetadataName("System.Span`1"),
                ReadOnlySpanGeneric: c.GetTypeByMetadataName("System.ReadOnlySpan`1"),
                XmlSerializerType: c.GetTypeByMetadataName("System.Xml.Serialization.XmlSerializer"),
                DirectoryType: c.GetTypeByMetadataName("System.IO.Directory"),
                ArrayListType: c.GetTypeByMetadataName("System.Collections.ArrayList"),
                HashtableType: c.GetTypeByMetadataName("System.Collections.Hashtable"),
                TaskFactoryType: c.GetTypeByMetadataName("System.Threading.Tasks.TaskFactory"),
                ValueTaskType: c.GetTypeByMetadataName("System.Threading.Tasks.ValueTask"),
                ValueTaskGeneric: c.GetTypeByMetadataName("System.Threading.Tasks.ValueTask`1"),
                XmlWriterType: c.GetTypeByMetadataName("System.Xml.XmlWriter"),
                Utf8JsonWriterType: c.GetTypeByMetadataName("System.Text.Json.Utf8JsonWriter"),
                TextWriterType: c.GetTypeByMetadataName("System.IO.TextWriter"),
                StringWriterType: c.GetTypeByMetadataName("System.IO.StringWriter"),
                MemoryExtensionsType: c.GetTypeByMetadataName("System.MemoryExtensions"),
                MemoryGeneric: c.GetTypeByMetadataName("System.Memory`1"),
                ReadOnlyMemoryGeneric: c.GetTypeByMetadataName("System.ReadOnlyMemory`1"));

            compilationCtx.RegisterOperationAction(ctx => AnalyzeBinary(ctx, symbols), OperationKind.Binary);
            compilationCtx.RegisterOperationAction(ctx => AnalyzeObjectCreation(ctx, symbols), OperationKind.ObjectCreation);
            compilationCtx.RegisterOperationAction(ctx => AnalyzeInvocation(ctx, symbols), OperationKind.Invocation);
            compilationCtx.RegisterOperationAction(ctx => AnalyzePropertyReference(ctx, symbols), OperationKind.PropertyReference);
            compilationCtx.RegisterOperationAction(ctx => AnalyzeConditional(ctx, symbols), OperationKind.Conditional);
            compilationCtx.RegisterOperationAction(ctx => AnalyzeLoop(ctx, symbols), OperationKind.Loop);
            compilationCtx.RegisterOperationAction(ctx => AnalyzeArrayCreation(ctx), OperationKind.ArrayCreation);
            compilationCtx.RegisterSymbolAction(ctx => AnalyzeMethodSymbol(ctx, symbols), SymbolKind.Method);
        });
    }

    private sealed class WellKnownSymbols(
        INamedTypeSymbol? ConcurrentDict,
        INamedTypeSymbol? TcsNonGeneric,
        INamedTypeSymbol? TcsGeneric,
        INamedTypeSymbol? JsonSerializerOptions,
        INamedTypeSymbol? StringBuilder,
        INamedTypeSymbol? ListGeneric,
        INamedTypeSymbol? IListGeneric,
        INamedTypeSymbol? IReadOnlyListGeneric,
        INamedTypeSymbol? Encoding,
        INamedTypeSymbol? MemoryStream,
        INamedTypeSymbol? Regex,
        INamedTypeSymbol? File,
        INamedTypeSymbol? IServiceProvider,
        INamedTypeSymbol? DateTime,
        INamedTypeSymbol? DateTimeOffset,
        INamedTypeSymbol? Enumerable,
        INamedTypeSymbol? Thread,
        INamedTypeSymbol? CultureInfo,
        INamedTypeSymbol? Activator,
        INamedTypeSymbol? BitConverter,
        INamedTypeSymbol? TaskType,
        INamedTypeSymbol? HashSetGeneric,
        INamedTypeSymbol? DictGeneric,
        INamedTypeSymbol? Stream,
        INamedTypeSymbol? TextReader,
        INamedTypeSymbol? StringReader,
        INamedTypeSymbol? Random,
        INamedTypeSymbol? LambdaExpression,
        INamedTypeSymbol? GcType,
        INamedTypeSymbol? EventArgs,
        INamedTypeSymbol? ArrayType,
        INamedTypeSymbol? TimeSpan,
        INamedTypeSymbol? GuidType,
        INamedTypeSymbol? StopwatchType,
        INamedTypeSymbol? ConvertType,
        INamedTypeSymbol? SpanGeneric,
        INamedTypeSymbol? ReadOnlySpanGeneric,
        INamedTypeSymbol? XmlSerializerType,
        INamedTypeSymbol? DirectoryType,
        INamedTypeSymbol? ArrayListType,
        INamedTypeSymbol? HashtableType,
        INamedTypeSymbol? TaskFactoryType,
        INamedTypeSymbol? ValueTaskType,
        INamedTypeSymbol? ValueTaskGeneric,
        INamedTypeSymbol? XmlWriterType,
        INamedTypeSymbol? Utf8JsonWriterType,
        INamedTypeSymbol? TextWriterType,
        INamedTypeSymbol? StringWriterType,
        INamedTypeSymbol? MemoryExtensionsType,
        INamedTypeSymbol? MemoryGeneric,
        INamedTypeSymbol? ReadOnlyMemoryGeneric)
    {
        public INamedTypeSymbol? ConcurrentDict { get; } = ConcurrentDict;
        public INamedTypeSymbol? TcsNonGeneric { get; } = TcsNonGeneric;
        public INamedTypeSymbol? TcsGeneric { get; } = TcsGeneric;
        public INamedTypeSymbol? JsonSerializerOptions { get; } = JsonSerializerOptions;
        public INamedTypeSymbol? StringBuilder { get; } = StringBuilder;
        public INamedTypeSymbol? ListGeneric { get; } = ListGeneric;
        public INamedTypeSymbol? IListGeneric { get; } = IListGeneric;
        public INamedTypeSymbol? IReadOnlyListGeneric { get; } = IReadOnlyListGeneric;
        public INamedTypeSymbol? Encoding { get; } = Encoding;
        public INamedTypeSymbol? MemoryStream { get; } = MemoryStream;
        public INamedTypeSymbol? Regex { get; } = Regex;
        public INamedTypeSymbol? File { get; } = File;
        public INamedTypeSymbol? IServiceProvider { get; } = IServiceProvider;
        public INamedTypeSymbol? DateTime { get; } = DateTime;
        public INamedTypeSymbol? DateTimeOffset { get; } = DateTimeOffset;
        public INamedTypeSymbol? Enumerable { get; } = Enumerable;
        public INamedTypeSymbol? Thread { get; } = Thread;
        public INamedTypeSymbol? CultureInfo { get; } = CultureInfo;
        public INamedTypeSymbol? Activator { get; } = Activator;
        public INamedTypeSymbol? BitConverter { get; } = BitConverter;
        public INamedTypeSymbol? TaskType { get; } = TaskType;
        public INamedTypeSymbol? HashSetGeneric { get; } = HashSetGeneric;
        public INamedTypeSymbol? DictGeneric { get; } = DictGeneric;
        public INamedTypeSymbol? Stream { get; } = Stream;
        public INamedTypeSymbol? TextReader { get; } = TextReader;
        public INamedTypeSymbol? StringReader { get; } = StringReader;
        public INamedTypeSymbol? Random { get; } = Random;
        public INamedTypeSymbol? LambdaExpression { get; } = LambdaExpression;
        public INamedTypeSymbol? GcType { get; } = GcType;
        public INamedTypeSymbol? EventArgs { get; } = EventArgs;
        public INamedTypeSymbol? ArrayType { get; } = ArrayType;
        public INamedTypeSymbol? TimeSpan { get; } = TimeSpan;
        public INamedTypeSymbol? GuidType { get; } = GuidType;
        public INamedTypeSymbol? StopwatchType { get; } = StopwatchType;
        public INamedTypeSymbol? ConvertType { get; } = ConvertType;
        public INamedTypeSymbol? SpanGeneric { get; } = SpanGeneric;
        public INamedTypeSymbol? ReadOnlySpanGeneric { get; } = ReadOnlySpanGeneric;
        public INamedTypeSymbol? XmlSerializerType { get; } = XmlSerializerType;
        public INamedTypeSymbol? DirectoryType { get; } = DirectoryType;
        public INamedTypeSymbol? ArrayListType { get; } = ArrayListType;
        public INamedTypeSymbol? HashtableType { get; } = HashtableType;
        public INamedTypeSymbol? TaskFactoryType { get; } = TaskFactoryType;
        public INamedTypeSymbol? ValueTaskType { get; } = ValueTaskType;
        public INamedTypeSymbol? ValueTaskGeneric { get; } = ValueTaskGeneric;
        public INamedTypeSymbol? XmlWriterType { get; } = XmlWriterType;
        public INamedTypeSymbol? Utf8JsonWriterType { get; } = Utf8JsonWriterType;
        public INamedTypeSymbol? TextWriterType { get; } = TextWriterType;
        public INamedTypeSymbol? StringWriterType { get; } = StringWriterType;
        public INamedTypeSymbol? MemoryExtensionsType { get; } = MemoryExtensionsType;
        public INamedTypeSymbol? MemoryGeneric { get; } = MemoryGeneric;
        public INamedTypeSymbol? ReadOnlyMemoryGeneric { get; } = ReadOnlyMemoryGeneric;
    }

    private static void AnalyzeBinary(OperationAnalysisContext ctx, WellKnownSymbols s)
    {
        if (s.ConcurrentDict == null) return;
        var bin = (IBinaryOperation)ctx.Operation;
        var op = bin.OperatorKind;
        if (op is not (BinaryOperatorKind.Equals or BinaryOperatorKind.NotEquals
            or BinaryOperatorKind.GreaterThan or BinaryOperatorKind.GreaterThanOrEqual
            or BinaryOperatorKind.LessThan or BinaryOperatorKind.LessThanOrEqual))
        {
            return;
        }

        if (IsConcurrentDictCountEmptiness(bin.LeftOperand, bin.RightOperand, op, s)
            || IsConcurrentDictCountEmptiness(bin.RightOperand, bin.LeftOperand, Flip(op), s))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ConcurrentDictCount, bin.Syntax.GetLocation()));
        }
    }

    private static bool IsConcurrentDictCountEmptiness(IOperation lhs, IOperation rhs, BinaryOperatorKind op, WellKnownSymbols s)
    {
        if (lhs is not IPropertyReferenceOperation prop || prop.Property.Name != "Count") return false;
        if (prop.Instance?.Type is not INamedTypeSymbol nt
            || !SymbolEqualityComparer.Default.Equals(nt.OriginalDefinition, s.ConcurrentDict))
        {
            return false;
        }

        if (!rhs.ConstantValue.HasValue || rhs.ConstantValue.Value is not int num) return false;
        return (op is BinaryOperatorKind.Equals or BinaryOperatorKind.NotEquals or BinaryOperatorKind.GreaterThan && num == 0)
            || (op == BinaryOperatorKind.GreaterThanOrEqual && num == 1);
    }

    private static BinaryOperatorKind Flip(BinaryOperatorKind op) => op switch
    {
        BinaryOperatorKind.GreaterThan => BinaryOperatorKind.LessThan,
        BinaryOperatorKind.LessThan => BinaryOperatorKind.GreaterThan,
        BinaryOperatorKind.GreaterThanOrEqual => BinaryOperatorKind.LessThanOrEqual,
        BinaryOperatorKind.LessThanOrEqual => BinaryOperatorKind.GreaterThanOrEqual,
        _ => op,
    };

    private static void AnalyzeObjectCreation(OperationAnalysisContext ctx, WellKnownSymbols s)
    {
        var creation = (IObjectCreationOperation)ctx.Operation;
        if (creation.Type is not INamedTypeSymbol type) return;

        // PLAB002: new TaskCompletionSource() without RunContinuationsAsynchronously
        if (creation.Arguments.Length == 0
            && (SymbolEqualityComparer.Default.Equals(type, s.TcsNonGeneric)
                || SymbolEqualityComparer.Default.Equals(type.OriginalDefinition, s.TcsGeneric)))
        {
            if (ctx.ContainingSymbol is not IFieldSymbol { IsStatic: true })
            {
                ctx.ReportDiagnostic(Diagnostic.Create(TcsSyncContinuations, creation.Syntax.GetLocation()));
            }
            return;
        }

        // PLAB003: new JsonSerializerOptions(...) per call
        if (SymbolEqualityComparer.Default.Equals(type, s.JsonSerializerOptions))
        {
            if (ctx.ContainingSymbol is IMethodSymbol { MethodKind: MethodKind.Ordinary } m
                && !m.Name.StartsWith("Create", StringComparison.Ordinal)
                && !m.Name.StartsWith("Configure", StringComparison.Ordinal)
                && !m.Name.StartsWith("Build", StringComparison.Ordinal)
                && !m.Name.StartsWith("GetOrCreate", StringComparison.Ordinal)
                && creation.Parent is not IReturnOperation)
            {
                ctx.ReportDiagnostic(Diagnostic.Create(JsonSerializerOptionsPerCall, creation.Syntax.GetLocation()));
            }
            return;
        }

        // PLAB008: new MemoryStream() inside a loop
        if (SymbolEqualityComparer.Default.Equals(type, s.MemoryStream)
            && IsInsideLoop(creation)
            && creation.Parent is not IReturnOperation)
        {
            var wrapsExistingBuffer = creation.Arguments.Length >= 1
                && creation.Arguments[0].Value.Type?.TypeKind == TypeKind.Array;
            if (!wrapsExistingBuffer)
            {
                ctx.ReportDiagnostic(Diagnostic.Create(MemoryStreamInLoop, creation.Syntax.GetLocation()));
            }
            return;
        }

        // PLAB014: new CultureInfo(name) in loop or passed directly to formatter/parser
        if (SymbolEqualityComparer.Default.Equals(type, s.CultureInfo)
            && creation.Arguments.Length is 1 or 2
            && creation.Arguments[0].Value.Type?.SpecialType == SpecialType.System_String)
        {
            var secondArgFalse = creation.Arguments.Length == 1
                || (creation.Arguments[1].Value.ConstantValue is { HasValue: true, Value: false });
            var parent = creation.Parent;
            while (parent is IConversionOperation) parent = parent.Parent;
            var passedToCall = parent is IArgumentOperation { Parent: IInvocationOperation { TargetMethod.Name: "ToString" or "Format" or "Parse" or "TryParse" or "Compare" } };
            if (secondArgFalse && (IsInsideLoop(creation) || passedToCall))
            {
                ctx.ReportDiagnostic(Diagnostic.Create(CultureInfoAllocation, creation.Syntax.GetLocation()));
            }
            return;
        }

        // PLAB016: new StringBuilder() inside a loop
        if (SymbolEqualityComparer.Default.Equals(type, s.StringBuilder)
            && IsInsideLoop(creation)
            && creation.Parent is not IReturnOperation
            && creation.Parent is not IArgumentOperation)
        {
            ctx.ReportDiagnostic(Diagnostic.Create(StringBuilderInLoop, creation.Syntax.GetLocation()));
            return;
        }

        // PLAB025: parameterless new Random() inside an ordinary method
        if (SymbolEqualityComparer.Default.Equals(type, s.Random)
            && creation.Arguments.Length == 0
            && ctx.ContainingSymbol is IMethodSymbol { MethodKind: MethodKind.Ordinary }
            && creation.Parent is not ISimpleAssignmentOperation { Target: IFieldReferenceOperation or IPropertyReferenceOperation })
        {
            ctx.ReportDiagnostic(Diagnostic.Create(NewRandomPerCall, creation.Syntax.GetLocation()));
            return;
        }

        // PLAB032: new Thread(...) inside a loop
        if (SymbolEqualityComparer.Default.Equals(type, s.Thread) && IsInsideLoop(creation))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(NewThreadInLoop, creation.Syntax.GetLocation()));
            return;
        }

        // PLAB045: new Stopwatch() inside a loop
        if (SymbolEqualityComparer.Default.Equals(type, s.StopwatchType)
            && IsInsideLoop(creation)
            && creation.Parent is not IReturnOperation)
        {
            ctx.ReportDiagnostic(Diagnostic.Create(StopwatchAllocInLoop, creation.Syntax.GetLocation()));
            return;
        }

        // PLAB055: Non-cached XmlSerializer constructor overload (2+ args, excluding (Type, string defaultNamespace) and cache factory lambdas)
        if (SymbolEqualityComparer.Default.Equals(type, s.XmlSerializerType)
            && creation.Arguments.Length >= 2
            && ctx.ContainingSymbol is not IFieldSymbol { IsStatic: true }
            && ctx.ContainingSymbol is not IMethodSymbol { MethodKind: MethodKind.StaticConstructor }
            && !IsInsideCacheFactoryOperation(creation))
        {
            var isCachedDefaultNs = creation.Arguments.Length == 2
                && creation.Arguments[1].Value.Type?.SpecialType == SpecialType.System_String;
            if (!isCachedDefaultNs)
            {
                ctx.ReportDiagnostic(Diagnostic.Create(XmlSerializerAssemblyLeak, creation.Syntax.GetLocation()));
            }
            return;
        }

        // PLAB080: Legacy non-generic ArrayList / Hashtable instantiation
        if (SymbolEqualityComparer.Default.Equals(type, s.ArrayListType)
            || SymbolEqualityComparer.Default.Equals(type, s.HashtableType))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(NonGenericCollectionAlloc, creation.Syntax.GetLocation(), type.Name));
            return;
        }

        // PLAB089: new UTF8Encoding / ASCIIEncoding / UnicodeEncoding inside a loop
        if (IsInsideLoop(creation)
            && DerivesFrom(type, s.Encoding)
            && type.Name is "UTF8Encoding" or "ASCIIEncoding" or "UnicodeEncoding" or "UTF32Encoding")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(EncodingNewInLoop, creation.Syntax.GetLocation(), type.Name));
            return;
        }

        // PLAB095: new Utf8JsonWriter(...) inside a loop
        if (IsInsideLoop(creation)
            && SymbolEqualityComparer.Default.Equals(type, s.Utf8JsonWriterType))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(XmlOrJsonWriterInLoop, creation.Syntax.GetLocation(), "Utf8JsonWriter"));
        }
    }

    private static bool IsInsideCacheFactoryOperation(IOperation op)
    {
        for (var cur = op.Parent; cur != null; cur = cur.Parent)
        {
            if (cur is IAnonymousFunctionOperation
                && cur.Parent is IDelegateCreationOperation { Parent: IArgumentOperation { Parent: IInvocationOperation inv } }
                && inv.TargetMethod.Name is "GetOrAdd" or "AddOrUpdate" or "GetOrCreate" or "GetOrCreateAsync")
            {
                return true;
            }
        }
        return false;
    }

    private static void AnalyzePropertyReference(OperationAnalysisContext ctx, WellKnownSymbols s)
    {
        var prop = (IPropertyReferenceOperation)ctx.Operation;

        // PLAB012: DateTime.Now / DateTimeOffset.Now inside a loop
        if (prop.Property.Name == "Now" && prop.Instance == null)
        {
            var containing = prop.Property.ContainingType;
            if ((SymbolEqualityComparer.Default.Equals(containing, s.DateTime)
                || SymbolEqualityComparer.Default.Equals(containing, s.DateTimeOffset))
                && IsInsideLoop(prop))
            {
                ctx.ReportDiagnostic(Diagnostic.Create(DateTimeNowInLoop, prop.Syntax.GetLocation(), containing.Name));
            }
            return;
        }

        // PLAB024: seq.ToArray().Length or seq.ToList().Count
        if (prop.Instance != null
            && prop.Property.Name is "Length" or "Count"
            && UnwrapConversion(prop.Instance) is IInvocationOperation matInv
            && SymbolEqualityComparer.Default.Equals(matInv.TargetMethod.ContainingType, s.Enumerable)
            && matInv.TargetMethod.Name is "ToArray" or "ToList")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(MaterializeJustForCount, prop.Syntax.GetLocation(), matInv.TargetMethod.Name, prop.Property.Name));
        }
    }

    private static void AnalyzeInvocation(OperationAnalysisContext ctx, WellKnownSymbols s)
    {
        var inv = (IInvocationOperation)ctx.Operation;
        var method = inv.TargetMethod;
        var containingType = method.ContainingType;

        // PLAB004: StringBuilder.Append(a + b) or sb.Append(x.ToString(fmt))
        if (SymbolEqualityComparer.Default.Equals(containingType, s.StringBuilder)
            && (method.Name == "Append" || method.Name == "AppendLine")
            && inv.Arguments.Length == 1)
        {
            var argVal = UnwrapConversion(inv.Arguments[0].Value);
            if (argVal is IBinaryOperation { OperatorKind: BinaryOperatorKind.Add } addOp
                && addOp.Type?.SpecialType == SpecialType.System_String
                && !addOp.ConstantValue.HasValue)
            {
                ctx.ReportDiagnostic(Diagnostic.Create(StringBuilderIntermediateAlloc, inv.Syntax.GetLocation(), method.Name, "string +"));
                return;
            }
            if (argVal is IInvocationOperation innerInv
                && innerInv.TargetMethod.Name == "ToString"
                && innerInv.Arguments.Length >= 1)
            {
                ctx.ReportDiagnostic(Diagnostic.Create(StringBuilderIntermediateAlloc, inv.Syntax.GetLocation(), method.Name, "ToString(...)"));
                return;
            }
        }

        // PLAB005: string.Split(...).ToArray()
        if (method.Name == "ToArray"
            && SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && inv.Arguments.Length >= 1)
        {
            var src = UnwrapConversion(inv.Arguments[0].Value);
            if (src is IInvocationOperation splitInv
                && splitInv.TargetMethod.Name == "Split"
                && splitInv.TargetMethod.ContainingType.SpecialType == SpecialType.System_String)
            {
                ctx.ReportDiagnostic(Diagnostic.Create(SplitToArray, inv.Syntax.GetLocation()));
                return;
            }
        }

        // PLAB006: List<T>.Contains / IList<T>.Contains / IReadOnlyList<T>.Contains / T[].Contains inside a loop
        if (method.Name == "Contains" && IsInsideLoop(inv))
        {
            ITypeSymbol? targetCollectionType = null;
            if (inv.Instance != null && inv.Arguments.Length == 1)
            {
                targetCollectionType = inv.Instance.Type;
            }
            else if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable) && inv.Arguments.Length == 2)
            {
                targetCollectionType = UnwrapConversion(inv.Arguments[0].Value).Type;
            }

            if (targetCollectionType != null && IsLinearListOrArray(targetCollectionType, s))
            {
                ctx.ReportDiagnostic(Diagnostic.Create(LinearListContainsInLoop, inv.Syntax.GetLocation(), targetCollectionType.ToDisplayString(SymbolDisplayFormat.MinimallyQualifiedFormat)));
                return;
            }
        }

        // PLAB007: Encoding.GetBytes(string) inside a loop
        if (method.Name == "GetBytes"
            && inv.Arguments.Length == 1
            && inv.Arguments[0].Value.Type?.SpecialType == SpecialType.System_String
            && DerivesFrom(containingType, s.Encoding)
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(EncodingGetBytesInLoop, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB009: Static Regex.* inside a loop
        if (method.IsStatic
            && SymbolEqualityComparer.Default.Equals(containingType, s.Regex)
            && (method.Name is "IsMatch" or "Match" or "Matches" or "Replace" or "Split")
            && inv.Arguments.Length >= 2
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(StaticRegexInLoop, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB010: Blocking File.ReadAll*/WriteAll* inside an async method
        if (method.IsStatic
            && SymbolEqualityComparer.Default.Equals(containingType, s.File)
            && (method.Name is "ReadAllText" or "ReadAllBytes" or "ReadAllLines" or "WriteAllText" or "WriteAllBytes" or "WriteAllLines" or "AppendAllText")
            && ctx.ContainingSymbol is IMethodSymbol { IsAsync: true })
        {
            ctx.ReportDiagnostic(Diagnostic.Create(SyncFileIoInAsync, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB011: IServiceProvider.GetService / GetRequiredService inside a loop
        if (method.Name is "GetService" or "GetRequiredService" or "GetServices"
            && IsInsideLoop(inv))
        {
            var isSp = SymbolEqualityComparer.Default.Equals(containingType, s.IServiceProvider)
                || (inv.Arguments.Length >= 1 && ImplementsOrEquals(UnwrapConversion(inv.Arguments[0].Value).Type, s.IServiceProvider));
            if (isSp)
            {
                ctx.ReportDiagnostic(Diagnostic.Create(ServiceProviderInLoop, inv.Syntax.GetLocation(), method.Name));
                return;
            }
        }

        // PLAB013: Thread.Sleep(...) inside an async method
        if (method.IsStatic
            && method.Name == "Sleep"
            && SymbolEqualityComparer.Default.Equals(containingType, s.Thread)
            && ctx.ContainingSymbol is IMethodSymbol { IsAsync: true })
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ThreadSleepInAsync, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB015: Activator.CreateInstance(...) inside a loop
        if (method.IsStatic
            && method.Name == "CreateInstance"
            && SymbolEqualityComparer.Default.Equals(containingType, s.Activator)
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ActivatorCreateInstanceInLoop, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB017: string.Join(sep, seq.ToArray()/ToList())
        if (method.IsStatic
            && method.Name == "Join"
            && containingType.SpecialType == SpecialType.System_String
            && inv.Arguments.Length == 2)
        {
            var valuesArg = UnwrapConversion(inv.Arguments[1].Value);
            if (valuesArg is IInvocationOperation matInv
                && SymbolEqualityComparer.Default.Equals(matInv.TargetMethod.ContainingType, s.Enumerable)
                && matInv.TargetMethod.Name is "ToArray" or "ToList")
            {
                ctx.ReportDiagnostic(Diagnostic.Create(StringJoinMaterialized, inv.Syntax.GetLocation(), matInv.TargetMethod.Name));
                return;
            }
        }

        // PLAB018: seq.OrderBy(...).First() / .FirstOrDefault() / .OrderByDescending(...).First()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name is "First" or "FirstOrDefault"
            && inv.Arguments.Length == 1)
        {
            var src = UnwrapConversion(inv.Arguments[0].Value);
            if (src is IInvocationOperation orderInv
                && SymbolEqualityComparer.Default.Equals(orderInv.TargetMethod.ContainingType, s.Enumerable)
                && orderInv.TargetMethod.Name is "OrderBy" or "OrderByDescending")
            {
                ctx.ReportDiagnostic(Diagnostic.Create(OrderByThenFirst, inv.Syntax.GetLocation(), orderInv.TargetMethod.Name, method.Name));
                return;
            }
        }

        // PLAB019: BitConverter.ToString(...).Replace("-", ...)
        if (method.Name == "Replace"
            && containingType.SpecialType == SpecialType.System_String
            && inv.Arguments.Length >= 2
            && inv.Arguments[0].Value.ConstantValue is { HasValue: true, Value: "-" }
            && inv.Instance != null
            && UnwrapConversion(inv.Instance) is IInvocationOperation bcInv
            && bcInv.TargetMethod.Name == "ToString"
            && SymbolEqualityComparer.Default.Equals(bcInv.TargetMethod.ContainingType, s.BitConverter))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(BitConverterHexAlloc, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB020: Task.Run(async () => await ...)
        if (method.IsStatic
            && method.Name == "Run"
            && SymbolEqualityComparer.Default.Equals(containingType, s.TaskType)
            && inv.Arguments.Length >= 1
            && UnwrapConversion(inv.Arguments[0].Value) is IDelegateCreationOperation { Target: IAnonymousFunctionOperation { Symbol.IsAsync: true } anonFn }
            && IsSingleAwaitPassthroughOperation(anonFn.Body))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(TaskRunAsyncPassthrough, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB023: Blocking TextReader.ReadToEnd() / Stream.CopyTo() inside an async method (excluding StringReader/MemoryStream)
        if (ctx.ContainingSymbol is IMethodSymbol { IsAsync: true }
            && inv.Instance?.Type is INamedTypeSymbol instType)
        {
            if (method.Name == "ReadToEnd"
                && DerivesFrom(instType, s.TextReader)
                && !DerivesFrom(instType, s.StringReader))
            {
                ctx.ReportDiagnostic(Diagnostic.Create(SyncStreamReadInAsync, inv.Syntax.GetLocation(), method.Name));
                return;
            }

            if (method.Name == "CopyTo"
                && DerivesFrom(instType, s.Stream)
                && !DerivesFrom(instType, s.MemoryStream))
            {
                ctx.ReportDiagnostic(Diagnostic.Create(SyncStreamReadInAsync, inv.Syntax.GetLocation(), method.Name));
                return;
            }
        }

        // PLAB026: seq.OrderBy(...).OrderBy(...)
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name is "OrderBy" or "OrderByDescending"
            && inv.Arguments.Length >= 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation prevSortInv
            && SymbolEqualityComparer.Default.Equals(prevSortInv.TargetMethod.ContainingType, s.Enumerable)
            && prevSortInv.TargetMethod.Name is "OrderBy" or "OrderByDescending")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(DoubleOrderBy, inv.Syntax.GetLocation(), prevSortInv.TargetMethod.Name, method.Name));
            return;
        }

        // PLAB027: seq.ToList().ForEach(...)
        if (method.Name == "ForEach"
            && SymbolEqualityComparer.Default.Equals(containingType.OriginalDefinition, s.ListGeneric)
            && inv.Instance != null
            && UnwrapConversion(inv.Instance) is IInvocationOperation toListInv
            && SymbolEqualityComparer.Default.Equals(toListInv.TargetMethod.ContainingType, s.Enumerable)
            && toListInv.TargetMethod.Name == "ToList")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ToListForEach, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB028: string.Concat(seq.ToArray()/ToList())
        if (method.IsStatic
            && method.Name == "Concat"
            && containingType.SpecialType == SpecialType.System_String
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation concatMatInv
            && SymbolEqualityComparer.Default.Equals(concatMatInv.TargetMethod.ContainingType, s.Enumerable)
            && concatMatInv.TargetMethod.Name is "ToArray" or "ToList")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(StringConcatMaterialized, inv.Syntax.GetLocation(), concatMatInv.TargetMethod.Name));
            return;
        }

        // PLAB029: static Regex.Replace(input, "plainLiteral", repl) with no regex metacharacters
        if (method.IsStatic
            && method.Name == "Replace"
            && SymbolEqualityComparer.Default.Equals(containingType, s.Regex)
            && inv.Arguments.Length == 3
            && inv.Arguments[1].Value.ConstantValue is { HasValue: true, Value: string pat }
            && IsPlainLiteralPattern(pat))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(RegexReplacePlainLiteral, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB030: LambdaExpression.Compile() inside a loop
        if (method.Name == "Compile"
            && inv.Instance?.Type is INamedTypeSymbol exprInstType
            && DerivesFrom(exprInstType, s.LambdaExpression)
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ExpressionCompileInHotPath, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB031: Enumerable.Empty<T>().ToArray() / .ToList()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name is "ToArray" or "ToList"
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation emptyInv
            && SymbolEqualityComparer.Default.Equals(emptyInv.TargetMethod.ContainingType, s.Enumerable)
            && emptyInv.TargetMethod.Name == "Empty")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(EnumerableEmptyMaterialize, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB033: GC.Collect() in production methods
        if (method.IsStatic
            && method.Name == "Collect"
            && SymbolEqualityComparer.Default.Equals(containingType, s.GcType)
            && ctx.ContainingSymbol is IMethodSymbol gcMethod
            && gcMethod.Name.IndexOf("Dispose", StringComparison.OrdinalIgnoreCase) < 0
            && gcMethod.Name.IndexOf("Trim", StringComparison.OrdinalIgnoreCase) < 0
            && gcMethod.Name.IndexOf("Compact", StringComparison.OrdinalIgnoreCase) < 0
            && gcMethod.Name.IndexOf("Memory", StringComparison.OrdinalIgnoreCase) < 0)
        {
            ctx.ReportDiagnostic(Diagnostic.Create(GcCollectInProd, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB034: x.ToString().ToLower*()/ToUpper*() inside a loop
        if (containingType.SpecialType == SpecialType.System_String
            && method.Name is "ToLower" or "ToLowerInvariant" or "ToUpper" or "ToUpperInvariant"
            && inv.Arguments.Length == 0
            && inv.Instance != null
            && UnwrapConversion(inv.Instance) is IInvocationOperation toStrInv
            && toStrInv.TargetMethod.Name == "ToString"
            && toStrInv.Arguments.Length == 0
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ToStringThenToLowerInLoop, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB035: string.Format(..., x.ToString())
        if (method.IsStatic
            && method.Name == "Format"
            && containingType.SpecialType == SpecialType.System_String
            && inv.Arguments.Length >= 2)
        {
            var startIdx = inv.Arguments[0].Value.Type?.SpecialType == SpecialType.System_String ? 1 : 2;
            for (var i = startIdx; i < inv.Arguments.Length; i++)
            {
                var argVal = UnwrapConversion(inv.Arguments[i].Value);
                if (argVal is IInvocationOperation innerToStr
                    && innerToStr.TargetMethod.Name == "ToString"
                    && innerToStr.Arguments.Length == 0)
                {
                    ctx.ReportDiagnostic(Diagnostic.Create(StringFormatToStringArg, innerToStr.Syntax.GetLocation()));
                    return;
                }
            }
        }

        // PLAB037: seq.Where(p1).Where(p2) inline chain
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name == "Where"
            && inv.Arguments.Length == 2
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation prevWhereInv
            && SymbolEqualityComparer.Default.Equals(prevWhereInv.TargetMethod.ContainingType, s.Enumerable)
            && prevWhereInv.TargetMethod.Name == "Where")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ChainedWhereInline, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB038: Encoding.GetString(memoryStream.ToArray())
        if (method.Name == "GetString"
            && inv.Arguments.Length == 1
            && DerivesFrom(containingType, s.Encoding)
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation msToArrInv
            && msToArrInv.TargetMethod.Name == "ToArray"
            && msToArrInv.Instance?.Type is INamedTypeSymbol msInstType
            && DerivesFrom(msInstType, s.MemoryStream))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(EncodingGetStringMemoryStreamToArray, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB039: seq.Except(other).Any() / seq.Intersect(other).Any()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name == "Any"
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation setOpInv
            && SymbolEqualityComparer.Default.Equals(setOpInv.TargetMethod.ContainingType, s.Enumerable)
            && setOpInv.TargetMethod.Name is "Except" or "Intersect")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(LinqExceptOrIntersectAny, inv.Syntax.GetLocation(), setOpInv.TargetMethod.Name));
            return;
        }

        // PLAB040: Task.Delay(0) or Task.Delay(TimeSpan.Zero)
        if (method.IsStatic
            && method.Name == "Delay"
            && SymbolEqualityComparer.Default.Equals(containingType, s.TaskType)
            && inv.Arguments.Length >= 1)
        {
            var delayArg = UnwrapConversion(inv.Arguments[0].Value);
            var isZeroInt = delayArg.ConstantValue is { HasValue: true, Value: 0 };
            var isZeroTimeSpan = delayArg is IFieldReferenceOperation { Field.Name: "Zero" } fr
                && SymbolEqualityComparer.Default.Equals(fr.Field.ContainingType, s.TimeSpan);
            if (isZeroInt || isZeroTimeSpan)
            {
                ctx.ReportDiagnostic(Diagnostic.Create(TaskDelayZero, inv.Syntax.GetLocation()));
                return;
            }
        }

        // PLAB041: List<T>.Find/FindIndex/Exists or Array.IndexOf/Find inside a loop
        if (IsInsideLoop(inv))
        {
            if (method.Name is "Find" or "FindIndex" or "Exists"
                && inv.Instance?.Type is INamedTypeSymbol listInstType
                && SymbolEqualityComparer.Default.Equals(listInstType.OriginalDefinition, s.ListGeneric))
            {
                ctx.ReportDiagnostic(Diagnostic.Create(LinearFindInLoop, inv.Syntax.GetLocation(), $"List.{method.Name}"));
                return;
            }

            if (method.IsStatic
                && method.Name is "IndexOf" or "Find" or "FindIndex" or "Exists"
                && SymbolEqualityComparer.Default.Equals(containingType, s.ArrayType))
            {
                ctx.ReportDiagnostic(Diagnostic.Create(LinearFindInLoop, inv.Syntax.GetLocation(), $"Array.{method.Name}"));
                return;
            }
        }

        // PLAB042: Nested .Where/.Any/.All containing inner .Any()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name is "Where" or "Any" or "All"
            && inv.Arguments.Length == 2
            && UnwrapConversion(inv.Arguments[1].Value) is IDelegateCreationOperation { Target: IAnonymousFunctionOperation outerAnon }
            && ContainsInnerEnumerableAny(outerAnon.Body, s))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(NestedQuadraticLinqAny, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB043: ILogger.Log*($"...") interpolated string logging
        if (method.Name is "LogTrace" or "LogDebug" or "LogInformation" or "LogWarning" or "LogError" or "LogCritical"
            && (containingType.Name.IndexOf("Logger", StringComparison.OrdinalIgnoreCase) >= 0
                || (inv.Instance?.Type?.Name.IndexOf("Logger", StringComparison.OrdinalIgnoreCase) >= 0)))
        {
            foreach (var arg in inv.Arguments)
            {
                if (UnwrapConversion(arg.Value) is IInterpolatedStringOperation interp
                    && HasInterpolationPart(interp))
                {
                    ctx.ReportDiagnostic(Diagnostic.Create(LoggerInterpolatedString, inv.Syntax.GetLocation(), method.Name));
                    return;
                }
            }
        }

        // PLAB044: Guid.ToString().Replace("-", "")
        if (method.Name == "Replace"
            && containingType.SpecialType == SpecialType.System_String
            && inv.Arguments.Length == 2
            && inv.Arguments[0].Value.ConstantValue is { HasValue: true, Value: "-" }
            && inv.Arguments[1].Value.ConstantValue is { HasValue: true, Value: "" }
            && inv.Instance != null
            && UnwrapConversion(inv.Instance) is IInvocationOperation guidToStrInv
            && guidToStrInv.TargetMethod.Name == "ToString"
            && guidToStrInv.Instance?.Type is INamedTypeSymbol guidInstType
            && SymbolEqualityComparer.Default.Equals(guidInstType, s.GuidType))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(GuidToStringReplaceHyphen, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB045: Stopwatch.StartNew() inside a loop
        if (method.IsStatic
            && method.Name == "StartNew"
            && SymbolEqualityComparer.Default.Equals(containingType, s.StopwatchType)
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(StopwatchAllocInLoop, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB046: string.Split/Trim/TrimStart/TrimEnd/IndexOfAny/LastIndexOfAny with inline new char[]/string[]
        if (containingType.SpecialType == SpecialType.System_String
            && method.Name is "Split" or "Trim" or "TrimStart" or "TrimEnd" or "IndexOfAny" or "LastIndexOfAny"
            && inv.Arguments.Length >= 1
            && UnwrapConversion(inv.Arguments[0].Value) is IArrayCreationOperation arrCreate
            && arrCreate.Initializer != null
            && arrCreate.Initializer.ElementValues.Length > 0
            && !arrCreate.IsImplicit)
        {
            ctx.ReportDiagnostic(Diagnostic.Create(StringSplitInlineArrayAlloc, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB047: Chained double materialization (.ToList().ToArray(), .ToArray().ToList(), .ToList().ToList(), .ToArray().ToArray())
        if ((SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
                && method.Name is "ToList" or "ToArray"
                && inv.Arguments.Length == 1
                && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation prevMatExt
                && (SymbolEqualityComparer.Default.Equals(prevMatExt.TargetMethod.ContainingType, s.Enumerable)
                    || SymbolEqualityComparer.Default.Equals(prevMatExt.TargetMethod.ContainingType?.OriginalDefinition, s.ListGeneric))
                && prevMatExt.TargetMethod.Name is "ToList" or "ToArray")
            || (SymbolEqualityComparer.Default.Equals(containingType.OriginalDefinition, s.ListGeneric)
                && method.Name == "ToArray"
                && inv.Arguments.Length == 0
                && inv.Instance != null
                && UnwrapConversion(inv.Instance) is IInvocationOperation prevMatInst
                && SymbolEqualityComparer.Default.Equals(prevMatInst.TargetMethod.ContainingType, s.Enumerable)
                && prevMatInst.TargetMethod.Name == "ToList"))
        {
            var prevName = inv.Instance != null && UnwrapConversion(inv.Instance) is IInvocationOperation instOp
                ? instOp.TargetMethod.Name
                : ((IInvocationOperation)UnwrapConversion(inv.Arguments[0].Value)).TargetMethod.Name;
            ctx.ReportDiagnostic(Diagnostic.Create(DoubleCollectionMaterialize, inv.Syntax.GetLocation(), prevName, method.Name));
            return;
        }

        // PLAB048: Enumerable.Repeat(...).ToArray() / .ToList()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name is "ToArray" or "ToList"
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation repInv
            && SymbolEqualityComparer.Default.Equals(repInv.TargetMethod.ContainingType, s.Enumerable)
            && repInv.TargetMethod.Name == "Repeat")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(EnumerableRepeatMaterialize, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB049: seq.OrderBy(...).Any() / .Count() / .LongCount() / .ToHashSet()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name is "Any" or "Count" or "LongCount" or "ToHashSet"
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation uselessSortInv
            && SymbolEqualityComparer.Default.Equals(uselessSortInv.TargetMethod.ContainingType, s.Enumerable)
            && uselessSortInv.TargetMethod.Name is "OrderBy" or "OrderByDescending" or "Order" or "OrderDescending")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(OrderByThenOrderIndependent, inv.Syntax.GetLocation(), uselessSortInv.TargetMethod.Name, method.Name));
            return;
        }

        // PLAB050 & PLAB053: Convert.ToBase64String/ToHexString(ms.ToArray() or span.ToArray()) and Encoding.GetString(span.ToArray())
        if (((method.IsStatic
                && method.Name is "ToBase64String" or "ToHexString"
                && SymbolEqualityComparer.Default.Equals(containingType, s.ConvertType))
            || (method.Name == "GetString" && DerivesFrom(containingType, s.Encoding)))
            && inv.Arguments.Length >= 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation toArrArgInv
            && toArrArgInv.TargetMethod.Name == "ToArray"
            && toArrArgInv.Arguments.Length == 0
            && toArrArgInv.Instance?.Type is INamedTypeSymbol toArrInstType)
        {
            if (method.Name is "ToBase64String" or "ToHexString" && DerivesFrom(toArrInstType, s.MemoryStream))
            {
                ctx.ReportDiagnostic(Diagnostic.Create(ConvertMemoryStreamToArray, inv.Syntax.GetLocation(), method.Name));
                return;
            }

            if (SymbolEqualityComparer.Default.Equals(toArrInstType.OriginalDefinition, s.SpanGeneric)
                || SymbolEqualityComparer.Default.Equals(toArrInstType.OriginalDefinition, s.ReadOnlySpanGeneric))
            {
                ctx.ReportDiagnostic(Diagnostic.Create(SpanToArrayBeforeConvertOrEncoding, inv.Syntax.GetLocation(), method.Name));
                return;
            }
        }

        // PLAB051: Enumerable.First/FirstOrDefault/Single/SingleOrDefault(predicate) inside a loop
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name is "First" or "FirstOrDefault" or "Single" or "SingleOrDefault"
            && inv.Arguments.Length == 2
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(LinqFirstPredicateInLoop, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB052: Task.FromResult(constant) inside a loop
        if (method.IsStatic
            && method.Name == "FromResult"
            && SymbolEqualityComparer.Default.Equals(containingType, s.TaskType)
            && inv.Arguments.Length == 1
            && inv.Arguments[0].Value.ConstantValue.HasValue
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(TaskFromResultConstantInLoop, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB054: string.IsNullOrEmpty(s.Trim())
        if (method.IsStatic
            && method.Name == "IsNullOrEmpty"
            && containingType.SpecialType == SpecialType.System_String
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation trimInv
            && trimInv.TargetMethod.ContainingType.SpecialType == SpecialType.System_String
            && trimInv.TargetMethod.Name is "Trim" or "TrimStart" or "TrimEnd"
            && trimInv.Arguments.Length == 0)
        {
            ctx.ReportDiagnostic(Diagnostic.Create(TrimBeforeNullOrEmpty, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB056: seq.Select(...).Count() / .LongCount() / .Any()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name is "Count" or "LongCount" or "Any"
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation selInv
            && SymbolEqualityComparer.Default.Equals(selInv.TargetMethod.ContainingType, s.Enumerable)
            && selInv.TargetMethod.Name == "Select")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(SelectBeforeCountOrAny, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB057: seq.Distinct().ToHashSet()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name == "ToHashSet"
            && inv.Arguments.Length >= 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation distinctInv
            && SymbolEqualityComparer.Default.Equals(distinctInv.TargetMethod.ContainingType, s.Enumerable)
            && distinctInv.TargetMethod.Name == "Distinct")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(DistinctBeforeToHashSet, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB058: string.IndexOf("x") / LastIndexOf / StartsWith / EndsWith / Contains with 1-char ASCII string literal in loop
        if (containingType.SpecialType == SpecialType.System_String
            && method.Name is "IndexOf" or "LastIndexOf" or "StartsWith" or "EndsWith" or "Contains"
            && inv.Arguments.Length == 1
            && inv.Arguments[0].Value.ConstantValue is { HasValue: true, Value: string singleStr }
            && singleStr.Length == 1
            && singleStr[0] < 128
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(SingleCharStringSearchInLoop, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB059: Task.WhenAll(seq.ToList()) / Task.WhenAny(seq.ToList())
        if (method.IsStatic
            && method.Name is "WhenAll" or "WhenAny"
            && SymbolEqualityComparer.Default.Equals(containingType, s.TaskType)
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation whenToListInv
            && SymbolEqualityComparer.Default.Equals(whenToListInv.TargetMethod.ContainingType, s.Enumerable)
            && whenToListInv.TargetMethod.Name == "ToList")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(TaskWhenAllToListAlloc, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB060: str.Substring(0)
        if (containingType.SpecialType == SpecialType.System_String
            && method.Name == "Substring"
            && inv.Arguments.Length == 1
            && inv.Arguments[0].Value.ConstantValue is { HasValue: true, Value: 0 })
        {
            ctx.ReportDiagnostic(Diagnostic.Create(RedundantSubstringZero, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB061: seq.Concat(new[] { x }) or new[] { x }.Concat(seq)
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name == "Concat"
            && inv.Arguments.Length == 2
            && (IsSingleElementArrayOp(inv.Arguments[0].Value) || IsSingleElementArrayOp(inv.Arguments[1].Value)))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ConcatSingleElementArray, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB062: Blocking Stream.Read(byte[], int, int) / Stream.Write(byte[], int, int) inside an async method
        if (ctx.ContainingSymbol is IMethodSymbol { IsAsync: true }
            && method.Name is "Read" or "Write"
            && inv.Arguments.Length == 3
            && inv.Instance?.Type is INamedTypeSymbol rwStreamType
            && DerivesFrom(rwStreamType, s.Stream)
            && !DerivesFrom(rwStreamType, s.MemoryStream))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(SyncStreamReadWriteInAsync, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB063: seq.ToList().Any() / .ToArray().Any() / .ToList().First* / .ToArray().First*
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name is "Any" or "First" or "FirstOrDefault"
            && inv.Arguments.Length is 1 or 2
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation matBeforeInv
            && SymbolEqualityComparer.Default.Equals(matBeforeInv.TargetMethod.ContainingType, s.Enumerable)
            && matBeforeInv.TargetMethod.Name is "ToList" or "ToArray")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(MaterializeBeforeAnyOrFirst, inv.Syntax.GetLocation(), matBeforeInv.TargetMethod.Name, method.Name));
            return;
        }

        // PLAB064: str.Split(...).Length
        if (containingType.SpecialType == SpecialType.System_String
            && method.Name == "Split"
            && inv.Parent is IPropertyReferenceOperation { Property.Name: "Length" } splitLenProp)
        {
            ctx.ReportDiagnostic(Diagnostic.Create(SplitJustForLength, splitLenProp.Syntax.GetLocation()));
            return;
        }

        // PLAB065: File.ReadAllLines(...) streamed directly into foreach or LINQ
        if (method.IsStatic
            && method.Name == "ReadAllLines"
            && SymbolEqualityComparer.Default.Equals(containingType, s.File))
        {
            var p = inv.Parent;
            while (p is IConversionOperation) p = p.Parent;
            var isStreamed = p is IForEachLoopOperation
                || (p is IArgumentOperation { Parent: IInvocationOperation outerLinq }
                    && SymbolEqualityComparer.Default.Equals(outerLinq.TargetMethod.ContainingType, s.Enumerable)
                    && outerLinq.TargetMethod.Name is "Where" or "Select" or "First" or "FirstOrDefault" or "Any" or "Skip" or "Take" or "Count");
            if (isStreamed)
            {
                ctx.ReportDiagnostic(Diagnostic.Create(FileReadAllLinesStreaming, inv.Syntax.GetLocation()));
                return;
            }
        }

        // PLAB066: list.AddRange(seq.ToList()/ToArray())
        if (method.Name == "AddRange"
            && SymbolEqualityComparer.Default.Equals(containingType.OriginalDefinition, s.ListGeneric)
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation addRangeMatInv
            && SymbolEqualityComparer.Default.Equals(addRangeMatInv.TargetMethod.ContainingType, s.Enumerable)
            && addRangeMatInv.TargetMethod.Name is "ToList" or "ToArray")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(AddRangeMaterialized, inv.Syntax.GetLocation(), addRangeMatInv.TargetMethod.Name, "List.AddRange"));
            return;
        }

        // PLAB067: List<T>.Insert(0, item) inside a loop
        if (method.Name == "Insert"
            && SymbolEqualityComparer.Default.Equals(containingType.OriginalDefinition, s.ListGeneric)
            && inv.Arguments.Length == 2
            && inv.Arguments[0].Value.ConstantValue is { HasValue: true, Value: 0 }
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ListInsertZeroInLoop, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB068: List<T>.RemoveAt(0) inside a loop
        if (method.Name == "RemoveAt"
            && SymbolEqualityComparer.Default.Equals(containingType.OriginalDefinition, s.ListGeneric)
            && inv.Arguments.Length == 1
            && inv.Arguments[0].Value.ConstantValue is { HasValue: true, Value: 0 }
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ListRemoveAtZeroInLoop, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB069: Array.Resize(ref arr, ...) inside a loop
        if (method.IsStatic
            && method.Name == "Resize"
            && SymbolEqualityComparer.Default.Equals(containingType, s.ArrayType)
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ArrayResizeInLoop, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB070: Regex.Matches(...).Count (use Regex.Count)
        if (method.Name == "Matches"
            && SymbolEqualityComparer.Default.Equals(containingType, s.Regex)
            && inv.Parent is IPropertyReferenceOperation { Property.Name: "Count" } regexCountProp)
        {
            ctx.ReportDiagnostic(Diagnostic.Create(RegexMatchesCount, regexCountProp.Syntax.GetLocation()));
            return;
        }

        // PLAB071: Regex.Matches(...).Any() (use Regex.IsMatch)
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name == "Any"
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation matchesInv
            && SymbolEqualityComparer.Default.Equals(matchesInv.TargetMethod.ContainingType, s.Regex)
            && matchesInv.TargetMethod.Name == "Matches")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(RegexMatchesAny, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB072: Enumerable.Reverse().Count() / .LongCount() / .Any() / .ToHashSet()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name is "Count" or "LongCount" or "Any" or "ToHashSet"
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation revInv
            && SymbolEqualityComparer.Default.Equals(revInv.TargetMethod.ContainingType, s.Enumerable)
            && revInv.TargetMethod.Name == "Reverse")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ReverseBeforeOrderIndependent, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB073: Directory.GetFiles/GetDirectories/GetFileSystemEntries streamed directly into foreach or LINQ
        if (method.IsStatic
            && method.Name is "GetFiles" or "GetDirectories" or "GetFileSystemEntries"
            && SymbolEqualityComparer.Default.Equals(containingType, s.DirectoryType))
        {
            var p = inv.Parent;
            while (p is IConversionOperation) p = p.Parent;
            var isStreamed = p is IForEachLoopOperation
                || (p is IArgumentOperation { Parent: IInvocationOperation outerLinq }
                    && SymbolEqualityComparer.Default.Equals(outerLinq.TargetMethod.ContainingType, s.Enumerable)
                    && outerLinq.TargetMethod.Name is "Where" or "Select" or "First" or "FirstOrDefault" or "Any" or "Skip" or "Take" or "Count");
            if (isStreamed)
            {
                var lazyName = method.Name switch
                {
                    "GetFiles" => "EnumerateFiles",
                    "GetDirectories" => "EnumerateDirectories",
                    _ => "EnumerateFileSystemEntries",
                };
                ctx.ReportDiagnostic(Diagnostic.Create(DirectoryGetFilesStreaming, inv.Syntax.GetLocation(), method.Name, lazyName));
                return;
            }
        }

        // PLAB074: StringBuilder.Append(str.Substring(...)) / AppendLine(str.Substring(...))
        if (SymbolEqualityComparer.Default.Equals(containingType, s.StringBuilder)
            && method.Name is "Append" or "AppendLine"
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation subInv
            && subInv.TargetMethod.ContainingType.SpecialType == SpecialType.System_String
            && subInv.TargetMethod.Name == "Substring")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(StringBuilderAppendSubstring, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB075: str.IndexOf(prefix) == 0 / != 0 (excluding startIndex overloads)
        if (containingType.SpecialType == SpecialType.System_String
            && method.Name == "IndexOf"
            && inv.Arguments.Length is 1 or 2
            && (inv.Arguments.Length == 1 || inv.Arguments[1].Value.Type?.Name == "StringComparison"))
        {
            if (inv.Parent is IBinaryOperation { OperatorKind: BinaryOperatorKind.Equals or BinaryOperatorKind.NotEquals } idxBin
                && ((idxBin.LeftOperand == inv && idxBin.RightOperand.ConstantValue is { HasValue: true, Value: 0 })
                    || (idxBin.RightOperand == inv && idxBin.LeftOperand.ConstantValue is { HasValue: true, Value: 0 })))
            {
                ctx.ReportDiagnostic(Diagnostic.Create(IndexOfEqualsZero, idxBin.Syntax.GetLocation()));
                return;
            }
        }

        // PLAB076: str.Replace("a", "b") with 1-char string literals inside a loop
        if (containingType.SpecialType == SpecialType.System_String
            && method.Name == "Replace"
            && inv.Arguments.Length == 2
            && inv.Arguments[0].Value.ConstantValue is { HasValue: true, Value: string oldS }
            && oldS.Length == 1
            && inv.Arguments[1].Value.ConstantValue is { HasValue: true, Value: string newS }
            && newS.Length == 1
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ReplaceSingleCharStringInLoop, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB077: seq.ToList().Contains(x) / seq.ToArray().Contains(x)
        if ((method.Name == "Contains"
                && SymbolEqualityComparer.Default.Equals(containingType.OriginalDefinition, s.ListGeneric)
                && inv.Instance != null
                && UnwrapConversion(inv.Instance) is IInvocationOperation listMatInv
                && SymbolEqualityComparer.Default.Equals(listMatInv.TargetMethod.ContainingType, s.Enumerable)
                && listMatInv.TargetMethod.Name == "ToList")
            || (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
                && method.Name == "Contains"
                && inv.Arguments.Length >= 2
                && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation arrMatInv
                && SymbolEqualityComparer.Default.Equals(arrMatInv.TargetMethod.ContainingType, s.Enumerable)
                && arrMatInv.TargetMethod.Name is "ToList" or "ToArray"))
        {
            var prevName = inv.Instance != null && UnwrapConversion(inv.Instance) is IInvocationOperation iOp
                ? iOp.TargetMethod.Name
                : ((IInvocationOperation)UnwrapConversion(inv.Arguments[0].Value)).TargetMethod.Name;
            ctx.ReportDiagnostic(Diagnostic.Create(MaterializeBeforeContains, inv.Syntax.GetLocation(), prevName));
            return;
        }

        // PLAB078: memoryStream.ToArray().Length
        if (method.Name == "ToArray"
            && inv.Arguments.Length == 0
            && inv.Instance?.Type is INamedTypeSymbol msLenType
            && DerivesFrom(msLenType, s.MemoryStream)
            && inv.Parent is IPropertyReferenceOperation { Property.Name: "Length" } msLenProp)
        {
            ctx.ReportDiagnostic(Diagnostic.Create(MemoryStreamToArrayLength, msLenProp.Syntax.GetLocation()));
            return;
        }

        // PLAB081: Inline chained Enumerable.Select().Select()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name == "Select"
            && inv.Arguments.Length == 2
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation innerSelectInv
            && SymbolEqualityComparer.Default.Equals(innerSelectInv.TargetMethod.ContainingType, s.Enumerable)
            && innerSelectInv.TargetMethod.Name == "Select"
            && innerSelectInv.Arguments.Length == 2)
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ChainedSelectInline, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB082: Task.Factory.StartNew(async () => ...) without .Unwrap()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.TaskFactoryType)
            && method.Name == "StartNew"
            && inv.Arguments.Length >= 1
            && UnwrapConversion(inv.Arguments[0].Value) is IDelegateCreationOperation { Target: IAnonymousFunctionOperation { Symbol.IsAsync: true } })
        {
            var isUnwrapped = inv.Parent is IArgumentOperation { Parent: IInvocationOperation { TargetMethod.Name: "Unwrap" } };
            if (!isUnwrapped)
            {
                ctx.ReportDiagnostic(Diagnostic.Create(TaskFactoryStartNewAsync, inv.Syntax.GetLocation()));
            }
            return;
        }

        // PLAB083: File.ReadAllText(path).Split('\n' / "\r\n" / Environment.NewLine)
        if (containingType.SpecialType == SpecialType.System_String
            && method.Name == "Split"
            && inv.Instance != null
            && UnwrapConversion(inv.Instance) is IInvocationOperation readAllTextInv
            && SymbolEqualityComparer.Default.Equals(readAllTextInv.TargetMethod.ContainingType, s.File)
            && readAllTextInv.TargetMethod.Name == "ReadAllText"
            && inv.Arguments.Length >= 1)
        {
            var firstArgSyntax = inv.Arguments[0].Value.Syntax.ToString();
            if (firstArgSyntax.IndexOf("\\n", StringComparison.Ordinal) >= 0
                || firstArgSyntax.IndexOf("\\r", StringComparison.Ordinal) >= 0
                || firstArgSyntax.IndexOf("NewLine", StringComparison.Ordinal) >= 0)
            {
                ctx.ReportDiagnostic(Diagnostic.Create(FileReadAllTextSplitLines, inv.Syntax.GetLocation()));
                return;
            }
        }

        // PLAB084: str.Substring(...).StartsWith/EndsWith/Contains(...)
        if (containingType.SpecialType == SpecialType.System_String
            && method.Name is "StartsWith" or "EndsWith" or "Contains"
            && inv.Instance != null
            && UnwrapConversion(inv.Instance) is IInvocationOperation subStrInv
            && subStrInv.TargetMethod.ContainingType?.SpecialType == SpecialType.System_String
            && subStrInv.TargetMethod.Name == "Substring")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(SubstringBeforeStartsWithOrContains, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB085: Regex.IsMatch(input, "plainLiteral")
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Regex)
            && method.IsStatic
            && method.Name == "IsMatch"
            && inv.Arguments.Length == 2
            && inv.Arguments[1].Value.ConstantValue is { HasValue: true, Value: string isMatchPattern }
            && IsPlainLiteralPattern(isMatchPattern))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(RegexIsMatchPlainLiteral, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB086: ValueTask.AsTask() inside a loop (exempting concurrent fan-out tasks.Add(vt.AsTask()))
        if (method.Name == "AsTask"
            && inv.Arguments.Length == 0
            && IsInsideLoop(inv)
            && (SymbolEqualityComparer.Default.Equals(containingType, s.ValueTaskType)
                || SymbolEqualityComparer.Default.Equals(containingType.OriginalDefinition, s.ValueTaskGeneric))
            && inv.Parent is not IArgumentOperation { Parent: IInvocationOperation { TargetMethod.Name: "Add" or "Enqueue" } })
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ValueTaskAsTaskInLoop, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB087: Enumerable.Count(pred) inside a loop
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name == "Count"
            && inv.Arguments.Length == 2
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(LinqCountPredicateInLoop, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB088: Enumerable.Last(pred) / LastOrDefault(pred) inside a loop
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name is "Last" or "LastOrDefault"
            && inv.Arguments.Length == 2
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(LinqLastPredicateInLoop, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB090: OrderBy(...).Reverse() / OrderByDescending(...).Reverse()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name == "Reverse"
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation prevOrderRevInv
            && SymbolEqualityComparer.Default.Equals(prevOrderRevInv.TargetMethod.ContainingType, s.Enumerable)
            && prevOrderRevInv.TargetMethod.Name is "OrderBy" or "OrderByDescending" or "Order" or "OrderDescending")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(OrderByThenReverse, inv.Syntax.GetLocation(), prevOrderRevInv.TargetMethod.Name));
            return;
        }

        // PLAB091: Distinct().Any()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name == "Any"
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation prevDistAnyInv
            && SymbolEqualityComparer.Default.Equals(prevDistAnyInv.TargetMethod.ContainingType, s.Enumerable)
            && prevDistAnyInv.TargetMethod.Name == "Distinct")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(DistinctThenAny, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB092: list.ToArray().AsSpan() / memory.ToArray().AsSpan() / ms.ToArray().AsSpan()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.MemoryExtensionsType)
            && method.Name == "AsSpan"
            && inv.Arguments.Length >= 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation toArrSpanInv
            && toArrSpanInv.TargetMethod.Name == "ToArray"
            && toArrSpanInv.Instance?.Type is INamedTypeSymbol arrSrcType
            && (SymbolEqualityComparer.Default.Equals(arrSrcType.OriginalDefinition, s.ListGeneric)
                || SymbolEqualityComparer.Default.Equals(arrSrcType.OriginalDefinition, s.MemoryGeneric)
                || SymbolEqualityComparer.Default.Equals(arrSrcType.OriginalDefinition, s.ReadOnlyMemoryGeneric)
                || DerivesFrom(arrSrcType, s.MemoryStream)))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ToArrayThenAsSpan, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB093: Stream.ReadByte() / Stream.WriteByte(nonConst) inside a loop (excluding MemoryStream)
        if (method.Name is "ReadByte" or "WriteByte"
            && IsInsideLoop(inv)
            && inv.Instance?.Type is INamedTypeSymbol byteStreamType
            && DerivesFrom(byteStreamType, s.Stream)
            && !DerivesFrom(byteStreamType, s.MemoryStream)
            && !(method.Name == "WriteByte" && inv.Arguments.Length == 1 && inv.Arguments[0].Value.ConstantValue.HasValue))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(StreamReadOrWriteByteInLoop, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB094: Task.WhenAll(new[] { singleTask })
        if (SymbolEqualityComparer.Default.Equals(containingType, s.TaskType)
            && method.Name == "WhenAll"
            && inv.Arguments.Length == 1
            && IsSingleElementArrayOp(inv.Arguments[0].Value))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(TaskWhenAllSingleTask, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB095b: XmlWriter.Create(...) inside a loop
        if (SymbolEqualityComparer.Default.Equals(containingType, s.XmlWriterType)
            && method.Name == "Create"
            && IsInsideLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(XmlOrJsonWriterInLoop, inv.Syntax.GetLocation(), "XmlWriter"));
            return;
        }

        // PLAB096: string.Join(",", ...) with 1-char string separator inside a loop
        if (containingType.SpecialType == SpecialType.System_String
            && method.IsStatic
            && method.Name == "Join"
            && inv.Arguments.Length >= 2
            && IsInsideLoop(inv)
            && inv.Arguments[0].Value.ConstantValue is { HasValue: true, Value: string joinSep }
            && joinSep.Length == 1)
        {
            ctx.ReportDiagnostic(Diagnostic.Create(StringJoinSingleCharInLoop, inv.Syntax.GetLocation()));
            return;
        }

        // PLAB097: Unconditional Stream/TextWriter Flush() or FlushAsync() inside a loop (excluding MemoryStream/StringWriter)
        if (method.Name is "Flush" or "FlushAsync"
            && IsInsideLoop(inv)
            && inv.Instance?.Type is INamedTypeSymbol flushType
            && ((DerivesFrom(flushType, s.Stream) && !DerivesFrom(flushType, s.MemoryStream))
                || (DerivesFrom(flushType, s.TextWriterType) && !DerivesFrom(flushType, s.StringWriterType)))
            && !IsInsideConditionalInLoop(inv))
        {
            ctx.ReportDiagnostic(Diagnostic.Create(StreamFlushInLoop, inv.Syntax.GetLocation(), method.Name));
            return;
        }

        // PLAB099: Enumerable.Take(1).First()/FirstOrDefault()/Any()
        if (SymbolEqualityComparer.Default.Equals(containingType, s.Enumerable)
            && method.Name is "First" or "FirstOrDefault" or "Any"
            && inv.Arguments.Length == 1
            && UnwrapConversion(inv.Arguments[0].Value) is IInvocationOperation prevTakeInv
            && SymbolEqualityComparer.Default.Equals(prevTakeInv.TargetMethod.ContainingType, s.Enumerable)
            && prevTakeInv.TargetMethod.Name == "Take"
            && prevTakeInv.Arguments.Length == 2
            && prevTakeInv.Arguments[1].Value.ConstantValue is { HasValue: true, Value: 1 })
        {
            ctx.ReportDiagnostic(Diagnostic.Create(TakeOneThenFirst, inv.Syntax.GetLocation(), method.Name));
        }
    }

    private static bool IsInsideConditionalInLoop(IOperation op)
    {
        for (var cur = op.Parent; cur != null; cur = cur.Parent)
        {
            if (cur is ILoopOperation) return false;
            if (cur is IConditionalOperation or ISwitchOperation or ISwitchExpressionOperation) return true;
        }
        return false;
    }

    private static void AnalyzeLoop(OperationAnalysisContext ctx, WellKnownSymbols s)
    {
        // PLAB098: foreach (var key in dict.Keys) { ... dict[key] ... }
        if (ctx.Operation is not IForEachLoopOperation foreachOp) return;
        if (UnwrapConversion(foreachOp.Collection) is not IPropertyReferenceOperation { Property.Name: "Keys", Instance: { } dictExpr }) return;
        if (dictExpr.Type is not INamedTypeSymbol dictType
            || !SymbolEqualityComparer.Default.Equals(dictType.OriginalDefinition, s.DictGeneric))
        {
            return;
        }

        var keySymbol = foreachOp.LoopControlVariable is IVariableDeclaratorOperation loopVar
            ? loopVar.Symbol
            : foreachOp.Locals.Length > 0 ? foreachOp.Locals[0] : null;
        if (keySymbol == null) return;
        var dictText = dictExpr.Syntax.ToString();

        foreach (var desc in foreachOp.Body.Descendants())
        {
            if (desc is IPropertyReferenceOperation { Property.IsIndexer: true, Instance: { } idxDict, Arguments.Length: 1 } propRef
                && !(propRef.Parent is IAssignmentOperation assignOp && assignOp.Target == propRef)
                && idxDict.Syntax.ToString() == dictText
                && UnwrapConversion(propRef.Arguments[0].Value) is ILocalReferenceOperation localRef
                && SymbolEqualityComparer.Default.Equals(localRef.Local, keySymbol))
            {
                ctx.ReportDiagnostic(Diagnostic.Create(DictionaryKeysThenIndexerLoop, foreachOp.Syntax.GetLocation()));
                return;
            }
        }
    }

    private static void AnalyzeArrayCreation(OperationAnalysisContext ctx)
    {
        // PLAB100: new T[0] instead of Array.Empty<T>()
        var arrOp = (IArrayCreationOperation)ctx.Operation;
        if (arrOp.IsImplicit) return;
        if (arrOp.DimensionSizes.Length != 1) return;
        if (arrOp.DimensionSizes[0].ConstantValue is { HasValue: true, Value: 0 })
        {
            ctx.ReportDiagnostic(Diagnostic.Create(ArrayEmptyViaNewZero, arrOp.Syntax.GetLocation()));
        }
    }

    private static bool IsSingleElementArrayOp(IOperation op) =>
        UnwrapConversion(op) is IArrayCreationOperation { Initializer.ElementValues.Length: 1 };

    private static bool HasInterpolationPart(IInterpolatedStringOperation interp)
    {
        foreach (var part in interp.Parts)
        {
            if (part is IInterpolationOperation) return true;
        }
        return false;
    }

    private static bool ContainsInnerEnumerableAny(IOperation op, WellKnownSymbols s)
    {
        foreach (var child in op.Descendants())
        {
            if (child is IInvocationOperation innerInv
                && SymbolEqualityComparer.Default.Equals(innerInv.TargetMethod.ContainingType, s.Enumerable)
                && innerInv.TargetMethod.Name == "Any"
                && innerInv.Arguments.Length == 2)
            {
                return true;
            }
        }
        return false;
    }

    private static void AnalyzeMethodSymbol(SymbolAnalysisContext ctx, WellKnownSymbols s)
    {
        var method = (IMethodSymbol)ctx.Symbol;
        if (!method.IsAsync || !method.ReturnsVoid || method.IsOverride) return;
        if (method.MethodKind is not (MethodKind.Ordinary or MethodKind.LocalFunction)) return;
        if (method.Name.IndexOf("SafeFireAndForget", StringComparison.OrdinalIgnoreCase) >= 0
            || method.Name.IndexOf("FireAndForgetSafe", StringComparison.OrdinalIgnoreCase) >= 0) return;

        // Allow standard event handler signature `(object? sender, EventArgs e)`
        if (method.Parameters.Length == 2
            && method.Parameters[0].Type.SpecialType == SpecialType.System_Object
            && (DerivesFrom(method.Parameters[1].Type as INamedTypeSymbol, s.EventArgs)
                || method.Parameters[1].Type.Name.EndsWith("EventArgs", StringComparison.Ordinal)))
        {
            return;
        }

        if (method.Locations.Length > 0 && method.Locations[0].IsInSource)
        {
            ctx.ReportDiagnostic(Diagnostic.Create(AsyncVoidNonEventHandler, method.Locations[0], method.Name));
        }
    }

    private static bool IsPlainLiteralPattern(string pattern)
    {
        if (pattern.Length == 0 || pattern.Length > 64) return false;
        foreach (var ch in pattern)
        {
            if (ch is '\\' or '.' or '*' or '+' or '?' or '[' or ']' or '(' or ')' or '{' or '}' or '^' or '$' or '|')
            {
                return false;
            }
        }
        return true;
    }

    private static void AnalyzeConditional(OperationAnalysisContext ctx, WellKnownSymbols s)
    {
        var condOp = (IConditionalOperation)ctx.Operation;
        var isNegated = false;
        var cond = UnwrapConversion(condOp.Condition);
        if (cond is IUnaryOperation { OperatorKind: UnaryOperatorKind.Not } notOp)
        {
            isNegated = true;
            cond = UnwrapConversion(notOp.Operand);
        }

        if (cond is not IInvocationOperation condInv
            || condInv.Instance == null
            || condInv.Arguments.Length != 1)
        {
            return;
        }

        var instType = condInv.Instance.Type as INamedTypeSymbol;
        if (instType == null) return;

        var firstInv = GetFirstInvocationInBranch(condOp.WhenTrue);
        if (firstInv == null || firstInv.Instance == null) return;
        if (firstInv.Instance.Syntax.ToString() != condInv.Instance.Syntax.ToString()) return;
        if (firstInv.Arguments.Length < 1 || firstInv.Arguments[0].Value.Syntax.ToString() != condInv.Arguments[0].Value.Syntax.ToString()) return;

        // PLAB021: HashSet<T> Contains before Add/Remove
        if (firstInv.Arguments.Length == 1
            && condInv.TargetMethod.Name == "Contains"
            && SymbolEqualityComparer.Default.Equals(instType.OriginalDefinition, s.HashSetGeneric))
        {
            var expected = isNegated ? "Add" : "Remove";
            if (firstInv.TargetMethod.Name == expected)
            {
                ctx.ReportDiagnostic(Diagnostic.Create(HashSetDoubleLookup, condOp.Syntax.GetLocation(), expected));
            }
            return;
        }

        // PLAB022: Dictionary<K,V> ContainsKey before Remove
        if (!isNegated
            && firstInv.Arguments.Length == 1
            && condInv.TargetMethod.Name == "ContainsKey"
            && SymbolEqualityComparer.Default.Equals(instType.OriginalDefinition, s.DictGeneric)
            && firstInv.TargetMethod.Name == "Remove")
        {
            ctx.ReportDiagnostic(Diagnostic.Create(DictionaryContainsKeyThenRemove, condOp.Syntax.GetLocation()));
            return;
        }

        // PLAB079: if (!dict.ContainsKey(k)) dict.Add(k, v) -> dict.TryAdd(k, v)
        if (isNegated
            && condOp.WhenFalse == null
            && firstInv.Arguments.Length == 2
            && condInv.TargetMethod.Name == "ContainsKey"
            && SymbolEqualityComparer.Default.Equals(instType.OriginalDefinition, s.DictGeneric)
            && firstInv.TargetMethod.Name == "Add")
        {
            var valOp = UnwrapConversion(firstInv.Arguments[1].Value);
            if (valOp is not (IObjectCreationOperation or IInvocationOperation or IAwaitOperation))
            {
                ctx.ReportDiagnostic(Diagnostic.Create(DictionaryContainsKeyThenAdd, condOp.Syntax.GetLocation()));
            }
        }
    }

    private static IInvocationOperation? GetFirstInvocationInBranch(IOperation branch)
    {
        var cur = branch;
        if (cur is IBlockOperation { Operations.Length: > 0 } block)
        {
            cur = block.Operations[0];
        }
        if (cur is IExpressionStatementOperation exprStmt)
        {
            cur = exprStmt.Operation;
        }
        return UnwrapConversion(cur) as IInvocationOperation;
    }

    private static bool IsSingleAwaitPassthroughOperation(IBlockOperation body)
    {
        if (body.Operations.Length != 1) return false;
        var single = body.Operations[0];
        if (single is IReturnOperation { ReturnedValue: IAwaitOperation }) return true;
        if (single is IExpressionStatementOperation { Operation: IAwaitOperation }) return true;
        return false;
    }

    private static IOperation UnwrapConversion(IOperation op)
    {
        while (op is IConversionOperation conv) op = conv.Operand;
        return op;
    }

    private static bool IsInsideLoop(IOperation op)
    {
        for (var cur = op.Parent; cur != null; cur = cur.Parent)
        {
            if (cur is ILoopOperation) return true;
            if (cur is IAnonymousFunctionOperation or ILocalFunctionOperation) return false;
        }
        return false;
    }

    private static bool IsLinearListOrArray(ITypeSymbol type, WellKnownSymbols s)
    {
        if (type.TypeKind == TypeKind.Array) return true;
        if (type is INamedTypeSymbol nt)
        {
            var orig = nt.OriginalDefinition;
            return SymbolEqualityComparer.Default.Equals(orig, s.ListGeneric)
                || SymbolEqualityComparer.Default.Equals(orig, s.IListGeneric)
                || SymbolEqualityComparer.Default.Equals(orig, s.IReadOnlyListGeneric);
        }
        return false;
    }

    private static bool DerivesFrom(INamedTypeSymbol? type, INamedTypeSymbol? baseType)
    {
        if (type == null || baseType == null) return false;
        for (var cur = type; cur != null; cur = cur.BaseType)
        {
            if (SymbolEqualityComparer.Default.Equals(cur, baseType)) return true;
        }
        return false;
    }

    private static bool ImplementsOrEquals(ITypeSymbol? type, INamedTypeSymbol? iface)
    {
        if (type == null || iface == null) return false;
        if (SymbolEqualityComparer.Default.Equals(type, iface)) return true;
        foreach (var i in type.AllInterfaces)
        {
            if (SymbolEqualityComparer.Default.Equals(i, iface)) return true;
        }
        return false;
    }
}
