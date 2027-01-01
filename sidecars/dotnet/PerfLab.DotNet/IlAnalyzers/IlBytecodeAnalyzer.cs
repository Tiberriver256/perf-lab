using System.Collections.Concurrent;
using System.Reflection;
using System.Reflection.Emit;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;

namespace PerfLab.DotNet.IlAnalyzers;

/// <summary>
/// Zero-execution ECMA-335 IL bytecode analyzer using System.Reflection.Metadata + PEReader.
/// Uses flat O(1) OpCode[256] lookup tables, basic-block CFG + iterative dominator natural-loop
/// detection, nested TypeReference/TypeSpecification decoding, and Portable PDB line mapping.
/// </summary>
public static class IlBytecodeAnalyzer
{
    public const string ToolId = "dotnet-il";

    private static readonly OpCode[] SingleByteOpCodes = new OpCode[256];
    private static readonly bool[] HasSingleByteOpCode = new bool[256];
    private static readonly OpCode[] MultiByteOpCodes = new OpCode[256];
    private static readonly bool[] HasMultiByteOpCode = new bool[256];

    static IlBytecodeAnalyzer()
    {
        foreach (var field in typeof(OpCodes).GetFields(BindingFlags.Public | BindingFlags.Static))
        {
            if (field.GetValue(null) is not OpCode op) continue;
            var val = unchecked((ushort)op.Value);
            if (val < 0x100)
            {
                SingleByteOpCodes[(byte)val] = op;
                HasSingleByteOpCode[(byte)val] = true;
            }
            else if ((val & 0xFF00) == 0xFE00)
            {
                var lo = (byte)(val & 0xFF);
                MultiByteOpCodes[lo] = op;
                HasMultiByteOpCode[lo] = true;
            }
        }
    }

    internal static bool TryGetSingleByteOpCode(byte opByte, out OpCode op)
    {
        if (HasSingleByteOpCode[opByte])
        {
            op = SingleByteOpCodes[opByte];
            return true;
        }
        op = default;
        return false;
    }

    internal static bool TryGetMultiByteOpCode(byte opByte, out OpCode op)
    {
        if (HasMultiByteOpCode[opByte])
        {
            op = MultiByteOpCodes[opByte];
            return true;
        }
        op = default;
        return false;
    }

    public readonly record struct IlInstruction(
        int Offset,
        int NextOffset,
        OpCode OpCode,
        int MetadataToken,
        int BranchTarget,
        int[]? SwitchTargets = null
    );

    public static (List<Finding> Findings, int AssembliesScanned) AnalyzeDirectory(
        string rootDir,
        List<string> explicitAssemblies,
        bool includeTests,
        bool testsOnly)
    {
        var absRoot = Path.GetFullPath(rootDir);
        var dllPaths = explicitAssemblies.Count > 0
            ? explicitAssemblies.Select(Path.GetFullPath).Where(File.Exists).Distinct(StringComparer.Ordinal).ToList()
            : DiscoverBuiltAssemblies(absRoot, includeTests, testsOnly);

        var bag = new ConcurrentBag<Finding>();
        var scanned = 0;

        Parallel.ForEach(dllPaths, dll =>
        {
            try
            {
                var findings = AnalyzeAssembly(dll, absRoot);
                Interlocked.Increment(ref scanned);
                foreach (var f in findings)
                {
                    bag.Add(f);
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or BadImageFormatException)
            {
                // Skip native/unreadable DLLs cleanly.
            }
        });

        var list = bag.ToList();
        list.Sort((a, b) =>
        {
            var cmp = b.Score.CompareTo(a.Score);
            if (cmp != 0) return cmp;
            cmp = string.CompareOrdinal(a.File, b.File);
            return cmp != 0 ? cmp : a.Line.CompareTo(b.Line);
        });

        return (list, scanned);
    }

    private static List<string> DiscoverBuiltAssemblies(string absRoot, bool includeTests, bool testsOnly)
    {
        var found = new List<string>();
        var seenNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        var stack = new Stack<string>();
        stack.Push(absRoot);

        while (stack.Count > 0)
        {
            var dir = stack.Pop();
            try
            {
                foreach (var sub in Directory.EnumerateDirectories(dir))
                {
                    var name = Path.GetFileName(sub);
                    if (name is ".git" or "node_modules" or "obj" or "packages" or ".vs") continue;
                    stack.Push(sub);
                }

                var normDir = dir.Replace('\\', '/');
                if (!normDir.Contains("/bin/", StringComparison.OrdinalIgnoreCase)) continue;

                foreach (var dll in Directory.EnumerateFiles(dir, "*.dll"))
                {
                    var fileName = Path.GetFileName(dll);
                    if (fileName.StartsWith("System.", StringComparison.OrdinalIgnoreCase)
                        || fileName.StartsWith("Microsoft.", StringComparison.OrdinalIgnoreCase)
                        || fileName.StartsWith("xunit.", StringComparison.OrdinalIgnoreCase)
                        || fileName.StartsWith("NuGet.", StringComparison.OrdinalIgnoreCase)
                        || fileName.StartsWith("Newtonsoft.", StringComparison.OrdinalIgnoreCase)
                        || fileName.StartsWith("testhost", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    if (!File.Exists(Path.ChangeExtension(dll, ".pdb"))) continue;

                    var rel = Path.GetRelativePath(absRoot, dll);
                    var isTest = PathFilters.IsTestOrBenchmarkFile(rel);
                    if (testsOnly && !isTest) continue;
                    if (!includeTests && !testsOnly && isTest) continue;

                    if (seenNames.Add(fileName))
                    {
                        found.Add(dll);
                    }
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // Ignore unreadable directories.
            }
        }

        return found;
    }

    public static List<Finding> AnalyzeAssembly(string dllPath, string rootDir)
    {
        var findings = new List<Finding>();
        using var peStream = File.OpenRead(dllPath);
        using var peReader = new PEReader(peStream);
        if (!peReader.HasMetadata) return findings;

        var mdReader = peReader.GetMetadataReader();

        MetadataReaderProvider? pdbProvider = null;
        MetadataReader? pdbReader = null;
        FileStream? pdbStream = null;
        var pdbPath = Path.ChangeExtension(dllPath, ".pdb");
        try
        {
            if (File.Exists(pdbPath))
            {
                pdbStream = File.OpenRead(pdbPath);
                pdbProvider = MetadataReaderProvider.FromPortablePdbStream(pdbStream);
                pdbReader = pdbProvider.GetMetadataReader();
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or BadImageFormatException)
        {
            if (pdbProvider != null)
            {
                pdbProvider.Dispose();
            }
            else
            {
                pdbStream?.Dispose();
            }
            pdbProvider = null;
            pdbReader = null;
        }

        using (pdbProvider)
        {
            var relDll = Path.GetRelativePath(rootDir, dllPath).Replace('\\', '/');

            foreach (var typeHandle in mdReader.TypeDefinitions)
            {
                var typeDef = mdReader.GetTypeDefinition(typeHandle);
                var typeName = mdReader.GetString(typeDef.Name);
                if (typeName.StartsWith("<Module>", StringComparison.Ordinal)) continue;

                var fullType = FormatTypeDef(mdReader, typeHandle);

                foreach (var methodHandle in typeDef.GetMethods())
                {
                    var methodDef = mdReader.GetMethodDefinition(methodHandle);
                    if (methodDef.RelativeVirtualAddress == 0) continue;

                    var methodName = mdReader.GetString(methodDef.Name);
                    MethodBodyBlock body;
                    try
                    {
                        body = peReader.GetMethodBody(methodDef.RelativeVirtualAddress);
                    }
                    catch (Exception ex) when (ex is BadImageFormatException or InvalidOperationException)
                    {
                        continue;
                    }

                    var ilBytes = body.GetILBytes();
                    if (ilBytes == null || ilBytes.Length == 0) continue;

                    var instructions = DecodeIl(ilBytes);
                    if (instructions.Count == 0) continue;

                    var isAsyncStateMachineMoveNext = methodName == "MoveNext"
                        && typeName.Contains(">d__", StringComparison.Ordinal)
                        && TypeImplementsInterface(mdReader, typeDef, "System.Runtime.CompilerServices.IAsyncStateMachine");

                    var loopOffsets = FindNaturalLoopOffsets(instructions);
                    var hasXmlSerializerCtor = methodName != ".cctor" && ContainsXmlSerializerNewobj(mdReader, instructions);
                    if (loopOffsets.Count == 0 && !isAsyncStateMachineMoveNext && !hasXmlSerializerCtor) continue;

                    var throwOffsets = FindColdThrowOffsets(instructions, mdReader);
                    var seqPoints = LoadSequencePoints(pdbReader, methodHandle);
                    var reported = new HashSet<string>(StringComparer.Ordinal);

                    if (hasXmlSerializerCtor)
                    {
                        for (var idx = 0; idx < instructions.Count; idx++)
                        {
                            var ins = instructions[idx];
                            if (ins.OpCode != OpCodes.Newobj || throwOffsets.Contains(ins.Offset)) continue;
                            var ctorDecl = ResolveMemberDeclaringType(mdReader, ins.MetadataToken);
                            if (ctorDecl != "System.Xml.Serialization.XmlSerializer") continue;
                            if (!IsLeakingXmlSerializerCtor(mdReader, ins.MetadataToken)) continue;

                            var storesToStaticField = (idx + 1 < instructions.Count && instructions[idx + 1].OpCode == OpCodes.Stsfld)
                                || (idx + 2 < instructions.Count && instructions[idx + 2].OpCode == OpCodes.Stsfld);
                            if (storesToStaticField) continue;

                            var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                            const string rule = "il-xmlserializer-newobj-leak";
                            if (!reported.Add($"{rule}:{line}")) continue;

                            findings.Add(new Finding(
                                Tool: ToolId,
                                Rule: rule,
                                Severity: "critical",
                                Score: 96,
                                File: file,
                                Line: line,
                                Fn: $"{fullType}.{methodName}",
                                Message: "IL `newobj System.Xml.Serialization.XmlSerializer::.ctor` invokes a non-cached constructor overload that emits and leaks a dynamic assembly on every call.",
                                Fix: "Cache the `XmlSerializer` in a `static readonly` field or `ConcurrentDictionary`, or use the cached `(Type)` / `(Type, string)` constructor overloads."
                            ));
                        }
                    }

                    if (isAsyncStateMachineMoveNext)
                    {
                        for (var idx = 0; idx < instructions.Count; idx++)
                        {
                            var ins = instructions[idx];
                            if (throwOffsets.Contains(ins.Offset)) continue;
                            if (ins.OpCode != OpCodes.Call && ins.OpCode != OpCodes.Callvirt) continue;

                            var (declType, callName) = ResolveMemberName(mdReader, ins.MetadataToken);
                            var isBlockingTaskCall = declType != null
                                && (declType == "System.Threading.Tasks.Task" || declType.StartsWith("System.Threading.Tasks.Task`1", StringComparison.Ordinal))
                                && callName is "Wait" or "get_Result";
                            var isThreadSleep = declType == "System.Threading.Thread" && callName == "Sleep";
                            var isSyncStreamCopy = declType == "System.IO.Stream" && callName == "CopyTo";

                            if (isBlockingTaskCall || isThreadSleep)
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-sync-wait-in-async-state-machine";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "critical",
                                    Score: 95,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: $"IL `call {declType}::{callName}` inside an `async` state machine (`IAsyncStateMachine.MoveNext`) blocks a thread-pool worker and risks deadlocks.",
                                    Fix: isThreadSleep
                                        ? "Replace `Thread.Sleep(...)` with `await Task.Delay(...)`."
                                        : "Replace blocking `.Wait()` / `.Result` with `await`."
                                ));
                            }
                            else if (isSyncStreamCopy)
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-stream-copyto-in-async-state-machine";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "high",
                                    Score: 84,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: "IL `callvirt System.IO.Stream::CopyTo` inside an `async` state machine (`IAsyncStateMachine.MoveNext`) blocks a thread-pool worker during I/O copy.",
                                    Fix: "Replace synchronous `stream.CopyTo(...)` with `await stream.CopyToAsync(...)`."
                                ));
                            }
                        }
                    }

                    if (loopOffsets.Count == 0) continue;

                    for (var idx = 0; idx < instructions.Count; idx++)
                    {
                        var ins = instructions[idx];
                        if (!loopOffsets.Contains(ins.Offset)) continue;
                        if (throwOffsets.Contains(ins.Offset)) continue;

                        if (ins.OpCode == OpCodes.Box)
                        {
                            var boxedType = ResolveTypeName(mdReader, ins.MetadataToken);
                            if (string.IsNullOrEmpty(boxedType)) continue;
                            if (boxedType.StartsWith("System.Nullable", StringComparison.Ordinal)) continue;

                            var isEnumHasFlag = false;
                            for (var ahead = idx + 1; ahead < Math.Min(instructions.Count, idx + 5); ahead++)
                            {
                                if (instructions[ahead].OpCode == OpCodes.Call || instructions[ahead].OpCode == OpCodes.Callvirt)
                                {
                                    var (dType, mName) = ResolveMemberName(mdReader, instructions[ahead].MetadataToken);
                                    if (dType == "System.Enum" && mName == "HasFlag")
                                    {
                                        isEnumHasFlag = true;
                                        break;
                                    }
                                }
                            }

                            var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                            var isEnumerator = boxedType.Contains("Enumerator", StringComparison.Ordinal);
                            var rule = isEnumHasFlag
                                ? "il-enum-hasflag-boxing"
                                : isEnumerator
                                    ? "il-boxed-enumerator-in-loop"
                                    : "il-boxing-in-loop";
                            if (!reported.Add($"{rule}:{line}")) continue;

                            findings.Add(new Finding(
                                Tool: ToolId,
                                Rule: rule,
                                Severity: "high",
                                Score: isEnumerator || isEnumHasFlag ? 88 : 84,
                                File: file,
                                Line: line,
                                Fn: $"{fullType}.{methodName}",
                                Message: isEnumHasFlag
                                    ? $"IL `box {boxedType}` before `Enum.HasFlag` inside a loop boxes the enum on every iteration."
                                    : isEnumerator
                                        ? $"IL `box {boxedType}` inside a loop boxes a value-type enumerator on every iteration."
                                        : $"IL `box {boxedType}` inside a loop allocates a boxed heap object on every iteration.",
                                Fix: isEnumHasFlag
                                    ? "Use a bitwise test `(flags & flag) == flag` or ensure JIT-devirtualized non-boxed `HasFlag`."
                                    : isEnumerator
                                        ? "Enumerate the concrete collection type (`List<T>`, `Dictionary<K,V>`, `HashSet<T>`) instead of upcasting to `IEnumerable<T>` / `IDictionary<K,V>`."
                                        : "Avoid boxing value types inside loops: use generic overloads (`EqualityComparer<T>.Default`, `ISpanFormattable`, `InterpolatedStringHandler`) or constrained generic parameters."
                            ));
                        }
                        else if (ins.OpCode == OpCodes.Newobj)
                        {
                            var ctorDecl = ResolveMemberDeclaringType(mdReader, ins.MetadataToken);
                            if (ctorDecl != null && ctorDecl.Contains("DisplayClass", StringComparison.Ordinal))
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-closure-alloc-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "high",
                                    Score: 86,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: $"IL `newobj {ctorDecl}::.ctor` inside a loop allocates a closure display class on every iteration.",
                                    Fix: "Replace the capturing lambda with a `static` lambda + state parameter, or hoist the captured variable / delegate outside the loop."
                                ));
                            }
                            else if (ctorDecl != null
                                && (ctorDecl.StartsWith("System.Func`", StringComparison.Ordinal)
                                    || ctorDecl.StartsWith("System.Action`", StringComparison.Ordinal)
                                    || ctorDecl == "System.Action"
                                    || ctorDecl.StartsWith("System.Predicate`", StringComparison.Ordinal)
                                    || ctorDecl.StartsWith("System.Comparison`", StringComparison.Ordinal)))
                            {
                                var isStaticCached = (idx + 1 < instructions.Count && instructions[idx + 1].OpCode == OpCodes.Stsfld)
                                    || (idx + 2 < instructions.Count && instructions[idx + 2].OpCode == OpCodes.Stsfld);
                                var isClosureMethod = idx > 0
                                    && (instructions[idx - 1].OpCode == OpCodes.Ldftn || instructions[idx - 1].OpCode == OpCodes.Ldvirtftn)
                                    && (ResolveMemberDeclaringType(mdReader, instructions[idx - 1].MetadataToken)?.Contains("DisplayClass", StringComparison.Ordinal) == true);
                                if (!isStaticCached && !isClosureMethod)
                                {
                                    var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                    const string rule = "il-delegate-alloc-in-loop";
                                    if (!reported.Add($"{rule}:{line}")) continue;

                                    findings.Add(new Finding(
                                        Tool: ToolId,
                                        Rule: rule,
                                        Severity: "high",
                                        Score: 84,
                                        File: file,
                                        Line: line,
                                        Fn: $"{fullType}.{methodName}",
                                        Message: $"IL `newobj {ctorDecl}::.ctor` inside a loop allocates a delegate instance on every iteration.",
                                        Fix: "Cache the delegate outside the loop or use a `static` lambda / `static` method group so the compiler caches the delegate."
                                    ));
                                }
                            }
                            else if (ctorDecl == "System.Text.RegularExpressions.Regex")
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-regex-newobj-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "critical",
                                    Score: 94,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: "IL `newobj System.Text.RegularExpressions.Regex::.ctor` inside a loop recompiles the regex engine on every iteration.",
                                    Fix: "Hoist to a `static readonly Regex` field or use `[GeneratedRegex]`."
                                ));
                            }
                            else if (ctorDecl is "System.IO.MemoryStream" or "System.Text.StringBuilder" or "System.Threading.CancellationTokenSource")
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-stream-or-buffer-newobj-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "high",
                                    Score: 82,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: $"IL `newobj {ctorDecl}::.ctor` inside a loop allocates a fresh buffer/disposable object on every iteration.",
                                    Fix: "Hoist outside the loop and reuse via `Clear()` / `SetLength(0)` / `TryReset()`, or pool with `RecyclableMemoryStream`."
                                ));
                            }
                            else if (ctorDecl != null
                                && (ctorDecl.StartsWith("System.Collections.Generic.List`1", StringComparison.Ordinal)
                                    || ctorDecl.StartsWith("System.Collections.Generic.Dictionary`2", StringComparison.Ordinal)
                                    || ctorDecl.StartsWith("System.Collections.Generic.HashSet`1", StringComparison.Ordinal))
                                && idx + 1 < instructions.Count
                                && GetStoreLocalIndex(instructions[idx + 1]) >= 0)
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-collection-newobj-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "medium",
                                    Score: 76,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: $"IL `newobj {ctorDecl}::.ctor` inside a loop allocates a new collection local on every iteration.",
                                    Fix: "Hoist the collection outside the loop and call `.Clear()` per iteration if it does not escape the loop."
                                ));
                            }
                            else if (ctorDecl == "System.Globalization.CultureInfo")
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-cultureinfo-newobj-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "medium",
                                    Score: 78,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: "IL `newobj System.Globalization.CultureInfo::.ctor` inside a loop allocates and resolves culture tables on every iteration.",
                                    Fix: "Use cached `CultureInfo.GetCultureInfo(...)` or hoist to a `static readonly CultureInfo` field."
                                ));
                            }
                            else if (ctorDecl is "System.Text.UTF8Encoding" or "System.Text.ASCIIEncoding" or "System.Text.UnicodeEncoding" or "System.Text.UTF32Encoding")
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-encoding-newobj-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "medium",
                                    Score: 76,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: $"IL `newobj {ctorDecl}::.ctor` inside a loop allocates an encoding instance on every iteration.",
                                    Fix: "Reuse `Encoding.UTF8` / `Encoding.ASCII` / `Encoding.Unicode` or cache a `static readonly` encoding outside the loop."
                                ));
                            }
                            else if (ctorDecl == "System.Text.Json.JsonSerializerOptions")
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-json-serializer-options-newobj";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "high",
                                    Score: 88,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: "IL `newobj System.Text.Json.JsonSerializerOptions::.ctor` inside a loop rebuilds reflection/metadata caches on every iteration.",
                                    Fix: "Hoist and reuse a single `static readonly JsonSerializerOptions` instance."
                                ));
                            }
                        }
                        else if (ins.OpCode == OpCodes.Newarr)
                        {
                            var elemType = ResolveTypeName(mdReader, ins.MetadataToken);
                            if (!LooksLikeParamsOrTempArray(instructions, idx)) continue;

                            var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                            const string rule = "il-params-array-in-loop";
                            if (!reported.Add($"{rule}:{line}")) continue;

                            findings.Add(new Finding(
                                Tool: ToolId,
                                Rule: rule,
                                Severity: "medium",
                                Score: 78,
                                File: file,
                                Line: line,
                                Fn: $"{fullType}.{methodName}",
                                Message: $"IL `newarr {elemType}` inside a loop allocates a temporary/`params` array on every iteration.",
                                Fix: "Use a `ReadOnlySpan<T>` overload, hoist a `static readonly` array outside the loop, or rent from `ArrayPool<T>.Shared`."
                            ));
                        }
                        else if (ins.OpCode == OpCodes.Call || ins.OpCode == OpCodes.Callvirt)
                        {
                            var (declType, callName) = ResolveMemberName(mdReader, ins.MetadataToken);
                            if (declType == "System.Linq.Enumerable"
                                && callName is "ToList" or "ToArray" or "OrderBy" or "OrderByDescending" or "GroupBy" or "Count")
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-linq-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "high",
                                    Score: 84,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: $"IL `call System.Linq.Enumerable::{callName}` inside a loop allocates enumerators/collections on every iteration.",
                                    Fix: "Hoist the LINQ materialization/sort outside the loop or replace with a direct `for`/`foreach` pass."
                                ));
                            }
                            else if (declType == "System.String" && callName == "Concat" && IsAccumulatingStringConcat(instructions, idx))
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-string-concat-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "high",
                                    Score: 84,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: "IL `call System.String::Concat` accumulates into the same variable across loop iterations, causing O(N^2) string copies.",
                                    Fix: "Use `StringBuilder`, `ValueStringBuilder`, `string.Join`, or `string.Create` outside the loop."
                                ));
                            }
                            else if (declType == "System.String" && callName == "Format")
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-string-format-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "high",
                                    Score: 82,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: "IL `call System.String::Format` inside a loop allocates formatted strings (and often boxed `object[]` arguments) on every iteration.",
                                    Fix: "Use `StringBuilder.Append($\"...\")` (`AppendInterpolatedStringHandler`), `ISpanFormattable.TryFormat`, or hoist formatting outside the loop."
                                ));
                            }
                            else if (declType == "System.String" && callName == "Split")
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-string-split-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "high",
                                    Score: 82,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: "IL `callvirt System.String::Split` inside a loop allocates a `string[]` and substring objects on every iteration.",
                                    Fix: "Use `MemoryExtensions.Split(ReadOnlySpan<char>, ...)` (.NET 8+) or manual `IndexOf`/`AsSpan` slicing."
                                ));
                            }
                            else if (declType == "System.String" && callName == "Replace" && IsStringOverloadReplace(mdReader, ins.MetadataToken))
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-string-replace-string-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "medium",
                                    Score: 76,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: "IL `callvirt System.String::Replace(string, ...)` inside a loop allocates intermediate replacement strings on every iteration.",
                                    Fix: "Use `StringBuilder.Replace` outside the loop, single-char `Replace(char, char)` when applicable, or span-based rewriting."
                                ));
                            }
                            else if (declType == "System.Diagnostics.Stopwatch" && callName == "StartNew")
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-stopwatch-startnew-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "medium",
                                    Score: 76,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: "IL `call System.Diagnostics.Stopwatch::StartNew` inside a loop allocates a `Stopwatch` heap object on every iteration.",
                                    Fix: "Use allocation-free `long start = Stopwatch.GetTimestamp()` with `Stopwatch.GetElapsedTime(start)` (.NET 7+)."
                                ));
                            }
                            else if (callName == "AsTask"
                                && declType != null
                                && (declType == "System.Threading.Tasks.ValueTask"
                                    || declType.StartsWith("System.Threading.Tasks.ValueTask`1", StringComparison.Ordinal)))
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-valuetask-astask-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "high",
                                    Score: 80,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: $"IL `call {declType}::AsTask` inside a loop allocates a `Task` wrapper on every iteration.",
                                    Fix: "Await the `ValueTask` directly inside the loop instead of converting it to `Task`."
                                ));
                            }
                            else if ((callName == "Start"
                                && declType != null
                                && (declType.StartsWith("System.Runtime.CompilerServices.AsyncTaskMethodBuilder", StringComparison.Ordinal)
                                    || declType.StartsWith("System.Runtime.CompilerServices.AsyncValueTaskMethodBuilder", StringComparison.Ordinal)))
                                || (callName != null
                                    && callName.Contains(">g__", StringComparison.Ordinal)
                                    && MethodCallsAsyncBuilderStart(peReader, mdReader, ins.MetadataToken)))
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-async-state-machine-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "high",
                                    Score: 84,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: $"IL `call {declType}::{callName}` inside a loop launches a compiler-generated async state machine on every iteration.",
                                    Fix: "Batch asynchronous work outside the loop or return a synchronous fast-path `ValueTask` without launching an inner async state machine per iteration."
                                ));
                            }
                            else if ((declType == "System.Activator" && callName == "CreateInstance")
                                || (declType == "System.Reflection.MethodBase" && callName == "Invoke")
                                || (declType == "System.Type" && callName is "GetMethod" or "GetProperty" or "GetCustomAttributes"))
                            {
                                var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                                const string rule = "il-reflection-call-in-loop";
                                if (!reported.Add($"{rule}:{line}")) continue;

                                findings.Add(new Finding(
                                    Tool: ToolId,
                                    Rule: rule,
                                    Severity: "high",
                                    Score: 84,
                                    File: file,
                                    Line: line,
                                    Fn: $"{fullType}.{methodName}",
                                    Message: $"IL `call {declType}::{callName}` inside a loop repeats reflection metadata lookup/invocation on every iteration.",
                                    Fix: "Cache reflection metadata or compiled factory/invoker delegates outside the loop."
                                ));
                            }
                        }
                    }
                }
            }

            IlConcurrencyAnalyzer.AnalyzeAssembly(peReader, mdReader, pdbReader, rootDir, relDll, findings);
        }

        return findings;
    }

    private static bool ContainsXmlSerializerNewobj(MetadataReader mdReader, List<IlInstruction> instructions)
    {
        for (var i = 0; i < instructions.Count; i++)
        {
            if (instructions[i].OpCode == OpCodes.Newobj
                && ResolveMemberDeclaringType(mdReader, instructions[i].MetadataToken) == "System.Xml.Serialization.XmlSerializer")
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsLeakingXmlSerializerCtor(MetadataReader mdReader, int token)
    {
        try
        {
            var handle = MetadataTokens.EntityHandle(token);
            if (handle.Kind != HandleKind.MemberReference) return false;
            var mr = mdReader.GetMemberReference((MemberReferenceHandle)handle);
            var sig = mdReader.GetBlobReader(mr.Signature);
            var header = sig.ReadSignatureHeader();
            if (header.IsGeneric) _ = sig.ReadCompressedInteger();
            var paramCount = sig.ReadCompressedInteger();
            if (paramCount <= 1) return false; // XmlSerializer(Type) is cached
            if (paramCount >= 3) return true;  // 3+ args are never cached

            // Skip return type (Void) and first parameter (Type)
            SkipSignatureType(ref sig);
            SkipSignatureType(ref sig);
            var secondParamCode = sig.ReadSignatureTypeCode();
            // XmlSerializer(Type, string defaultNamespace) is cached; all other 2-arg overloads leak
            return secondParamCode != SignatureTypeCode.String;
        }
        catch (BadImageFormatException)
        {
            return false;
        }
    }

    private static bool IsStringOverloadReplace(MetadataReader mdReader, int token)
    {
        try
        {
            var handle = MetadataTokens.EntityHandle(token);
            if (handle.Kind != HandleKind.MemberReference) return false;
            var mr = mdReader.GetMemberReference((MemberReferenceHandle)handle);
            var sig = mdReader.GetBlobReader(mr.Signature);
            var header = sig.ReadSignatureHeader();
            if (header.IsGeneric) _ = sig.ReadCompressedInteger();
            var paramCount = sig.ReadCompressedInteger();
            if (paramCount < 2) return false;

            // Skip return type (String)
            SkipSignatureType(ref sig);
            var firstParamCode = sig.ReadSignatureTypeCode();
            return firstParamCode == SignatureTypeCode.String;
        }
        catch (BadImageFormatException)
        {
            return false;
        }
    }

    private static void SkipSignatureType(ref BlobReader sig)
    {
        var code = sig.ReadSignatureTypeCode();
        switch (code)
        {
            case SignatureTypeCode.TypeHandle:
                _ = sig.ReadTypeHandle();
                break;
            case SignatureTypeCode.SZArray:
            case SignatureTypeCode.ByReference:
            case SignatureTypeCode.Pointer:
            case SignatureTypeCode.Pinned:
                SkipSignatureType(ref sig);
                break;
            case SignatureTypeCode.GenericTypeInstance:
                _ = sig.ReadByte();
                _ = sig.ReadTypeHandle();
                var argCount = sig.ReadCompressedInteger();
                for (var i = 0; i < argCount; i++) SkipSignatureType(ref sig);
                break;
            case SignatureTypeCode.GenericTypeParameter:
            case SignatureTypeCode.GenericMethodParameter:
                _ = sig.ReadCompressedInteger();
                break;
            case SignatureTypeCode.RequiredModifier:
            case SignatureTypeCode.OptionalModifier:
                _ = sig.ReadTypeHandle();
                SkipSignatureType(ref sig);
                break;
        }
    }

    internal static bool TypeImplementsInterface(MetadataReader mdReader, TypeDefinition typeDef, string expectedFullName)
    {
        foreach (var ifaceHandle in typeDef.GetInterfaceImplementations())
        {
            var iface = mdReader.GetInterfaceImplementation(ifaceHandle);
            var name = ResolveTypeName(mdReader, MetadataTokens.GetToken(iface.Interface));
            if (name == expectedFullName) return true;
        }
        return false;
    }

    private static bool MethodCallsAsyncBuilderStart(PEReader peReader, MetadataReader mdReader, int metadataToken)
    {
        try
        {
            var handle = MetadataTokens.EntityHandle(metadataToken);
            if (handle.Kind == HandleKind.MethodSpecification)
            {
                handle = mdReader.GetMethodSpecification((MethodSpecificationHandle)handle).Method;
            }
            if (handle.Kind != HandleKind.MethodDefinition) return false;
            var methodDef = mdReader.GetMethodDefinition((MethodDefinitionHandle)handle);
            if (methodDef.RelativeVirtualAddress == 0) return false;

            var body = peReader.GetMethodBody(methodDef.RelativeVirtualAddress);
            var il = body.GetILBytes();
            if (il == null || il.Length == 0) return false;

            foreach (var ins in DecodeIl(il))
            {
                if (ins.OpCode == OpCodes.Call || ins.OpCode == OpCodes.Callvirt)
                {
                    var (decl, name) = ResolveMemberName(mdReader, ins.MetadataToken);
                    if (name == "Start"
                        && decl != null
                        && (decl.StartsWith("System.Runtime.CompilerServices.AsyncTaskMethodBuilder", StringComparison.Ordinal)
                            || decl.StartsWith("System.Runtime.CompilerServices.AsyncValueTaskMethodBuilder", StringComparison.Ordinal)))
                    {
                        return true;
                    }
                }
            }
        }
        catch
        {
            // Ignore malformed tokens/bodies
        }
        return false;
    }

    private static bool IsAccumulatingStringConcat(List<IlInstruction> instructions, int concatIdx)
    {
        if (concatIdx + 1 >= instructions.Count) return false;
        var next = instructions[concatIdx + 1];
        var lookbackStart = Math.Max(0, concatIdx - 12);

        var storedLocal = GetStoreLocalIndex(next);
        if (storedLocal >= 0)
        {
            for (var i = concatIdx - 1; i >= lookbackStart; i--)
            {
                if (GetLoadLocalIndex(instructions[i]) == storedLocal) return true;
            }
            return false;
        }

        if ((next.OpCode == OpCodes.Stfld || next.OpCode == OpCodes.Stsfld) && next.MetadataToken != 0)
        {
            var expectedLoad = next.OpCode == OpCodes.Stfld ? OpCodes.Ldfld : OpCodes.Ldsfld;
            for (var i = concatIdx - 1; i >= lookbackStart; i--)
            {
                if (instructions[i].OpCode == expectedLoad && instructions[i].MetadataToken == next.MetadataToken)
                {
                    return true;
                }
            }
        }
        return false;
    }

    private static int GetStoreLocalIndex(IlInstruction ins)
    {
        if (ins.OpCode == OpCodes.Stloc_0) return 0;
        if (ins.OpCode == OpCodes.Stloc_1) return 1;
        if (ins.OpCode == OpCodes.Stloc_2) return 2;
        if (ins.OpCode == OpCodes.Stloc_3) return 3;
        if (ins.OpCode == OpCodes.Stloc_S || ins.OpCode == OpCodes.Stloc) return ins.MetadataToken;
        return -1;
    }

    private static int GetLoadLocalIndex(IlInstruction ins)
    {
        if (ins.OpCode == OpCodes.Ldloc_0) return 0;
        if (ins.OpCode == OpCodes.Ldloc_1) return 1;
        if (ins.OpCode == OpCodes.Ldloc_2) return 2;
        if (ins.OpCode == OpCodes.Ldloc_3) return 3;
        if (ins.OpCode == OpCodes.Ldloc_S || ins.OpCode == OpCodes.Ldloc) return ins.MetadataToken;
        return -1;
    }

    public static List<IlInstruction> DecodeIl(byte[] il)
    {
        var result = new List<IlInstruction>();
        var pos = 0;

        while (pos < il.Length)
        {
            var offset = pos;
            var b = il[pos++];
            OpCode op;

            if (b == 0xFE)
            {
                if (pos >= il.Length) break;
                var b2 = il[pos++];
                if (!HasMultiByteOpCode[b2]) break;
                op = MultiByteOpCodes[b2];
            }
            else
            {
                if (!HasSingleByteOpCode[b]) break;
                op = SingleByteOpCodes[b];
            }

            var token = 0;
            var branchTarget = -1;
            int[]? switchTargets = null;

            switch (op.OperandType)
            {
                case OperandType.InlineNone:
                    break;
                case OperandType.ShortInlineBrTarget:
                    if (pos + 1 > il.Length) return result;
                    var sRel = unchecked((sbyte)il[pos]);
                    pos += 1;
                    branchTarget = pos + sRel;
                    break;
                case OperandType.InlineBrTarget:
                    if (pos + 4 > il.Length) return result;
                    var iRel = BitConverter.ToInt32(il, pos);
                    pos += 4;
                    branchTarget = pos + iRel;
                    break;
                case OperandType.ShortInlineI:
                    pos += 1;
                    break;
                case OperandType.ShortInlineVar:
                    if (pos + 1 > il.Length) return result;
                    token = il[pos];
                    pos += 1;
                    break;
                case OperandType.InlineVar:
                    if (pos + 2 > il.Length) return result;
                    token = BitConverter.ToUInt16(il, pos);
                    pos += 2;
                    break;
                case OperandType.InlineField:
                case OperandType.InlineMethod:
                case OperandType.InlineSig:
                case OperandType.InlineString:
                case OperandType.InlineTok:
                case OperandType.InlineType:
                    if (pos + 4 > il.Length) return result;
                    token = BitConverter.ToInt32(il, pos);
                    pos += 4;
                    break;
                case OperandType.InlineI:
                case OperandType.ShortInlineR:
                    pos += 4;
                    break;
                case OperandType.InlineI8:
                case OperandType.InlineR:
                    pos += 8;
                    break;
                case OperandType.InlineSwitch:
                    if (pos + 4 > il.Length) return result;
                    var count = BitConverter.ToInt32(il, pos);
                    pos += 4;
                    if (count < 0 || pos + count * 4 > il.Length) return result;
                    var baseNext = pos + count * 4;
                    switchTargets = new int[count];
                    for (var k = 0; k < count; k++)
                    {
                        switchTargets[k] = baseNext + BitConverter.ToInt32(il, pos + k * 4);
                    }
                    pos = baseNext;
                    break;
            }

            if (pos > il.Length) break;
            result.Add(new IlInstruction(offset, pos, op, token, branchTarget, switchTargets));
        }

        return result;
    }

    /// <summary>
    /// Computes exact instruction offsets belonging to natural loops via basic-block CFG construction
    /// and iterative dominator fixpoint analysis (back-edge u -> h where h dominates u).
    /// Avoids false loops from non-dominating backward gotos while accurately handling multi-exit loops.
    /// </summary>
    public static HashSet<int> FindNaturalLoopOffsets(List<IlInstruction> instructions)
    {
        var loopOffsets = new HashSet<int>();
        if (instructions.Count == 0) return loopOffsets;

        // Fast bail-out: if there are no branches/switches at all, no loops can exist
        var hasAnyBackOrSwitch = false;
        foreach (var ins in instructions)
        {
            if ((ins.BranchTarget >= 0 && ins.BranchTarget <= ins.Offset) || ins.SwitchTargets != null)
            {
                hasAnyBackOrSwitch = true;
                break;
            }
        }
        if (!hasAnyBackOrSwitch) return loopOffsets;

        // Map IL offset -> instruction index
        var offsetToIdx = new Dictionary<int, int>(instructions.Count);
        for (var i = 0; i < instructions.Count; i++) offsetToIdx[instructions[i].Offset] = i;

        // Identify basic-block leaders (instruction indices)
        var leaderSet = new HashSet<int> { 0 };
        for (var i = 0; i < instructions.Count; i++)
        {
            var ins = instructions[i];
            var fc = ins.OpCode.FlowControl;
            var isTerminator = fc is FlowControl.Branch or FlowControl.Cond_Branch or FlowControl.Return or FlowControl.Throw;
            if (ins.BranchTarget >= 0 && offsetToIdx.TryGetValue(ins.BranchTarget, out var targetIdx))
            {
                leaderSet.Add(targetIdx);
            }
            if (ins.SwitchTargets != null)
            {
                foreach (var st in ins.SwitchTargets)
                {
                    if (offsetToIdx.TryGetValue(st, out var sIdx)) leaderSet.Add(sIdx);
                }
            }
            if (isTerminator && i + 1 < instructions.Count)
            {
                leaderSet.Add(i + 1);
            }
        }

        var leaders = leaderSet.OrderBy(x => x).ToArray();
        var blockCount = leaders.Length;
        var instrToBlock = new int[instructions.Count];
        var blockEnd = new int[blockCount];
        for (var b = 0; b < blockCount; b++)
        {
            var start = leaders[b];
            var end = b + 1 < blockCount ? leaders[b + 1] - 1 : instructions.Count - 1;
            blockEnd[b] = end;
            for (var i = start; i <= end; i++) instrToBlock[i] = b;
        }

        var succs = new List<int>[blockCount];
        var preds = new List<int>[blockCount];
        for (var b = 0; b < blockCount; b++)
        {
            succs[b] = new List<int>(2);
            preds[b] = new List<int>(2);
        }

        void AddEdge(int from, int to)
        {
            if (!succs[from].Contains(to)) succs[from].Add(to);
            if (!preds[to].Contains(from)) preds[to].Add(from);
        }

        for (var b = 0; b < blockCount; b++)
        {
            var last = instructions[blockEnd[b]];
            var fc = last.OpCode.FlowControl;

            if (last.BranchTarget >= 0 && offsetToIdx.TryGetValue(last.BranchTarget, out var targetIdx))
            {
                AddEdge(b, instrToBlock[targetIdx]);
            }
            if (last.SwitchTargets != null)
            {
                foreach (var st in last.SwitchTargets)
                {
                    if (offsetToIdx.TryGetValue(st, out var sIdx)) AddEdge(b, instrToBlock[sIdx]);
                }
            }
            if (fc is not (FlowControl.Branch or FlowControl.Return or FlowControl.Throw) && b + 1 < blockCount)
            {
                AddEdge(b, b + 1);
            }
        }

        // Compute reachable blocks from entry block 0
        var reachable = new bool[blockCount];
        var bfs = new Queue<int>();
        reachable[0] = true;
        bfs.Enqueue(0);
        while (bfs.Count > 0)
        {
            var cur = bfs.Dequeue();
            foreach (var nxt in succs[cur])
            {
                if (!reachable[nxt])
                {
                    reachable[nxt] = true;
                    bfs.Enqueue(nxt);
                }
            }
        }

        // Iterative dominator sets: dom[0] = {0}; dom[b] = {b} U intersect(dom[p] for reachable p in preds[b])
        var allReachable = new HashSet<int>();
        for (var b = 0; b < blockCount; b++)
        {
            if (reachable[b]) allReachable.Add(b);
        }

        var dom = new HashSet<int>[blockCount];
        dom[0] = new HashSet<int> { 0 };
        for (var b = 1; b < blockCount; b++)
        {
            dom[b] = reachable[b] ? new HashSet<int>(allReachable) : new HashSet<int>();
        }

        var changed = true;
        var guard = 0;
        while (changed && guard++ < blockCount * 4 + 16)
        {
            changed = false;
            for (var b = 1; b < blockCount; b++)
            {
                if (!reachable[b]) continue;
                HashSet<int>? inter = null;
                foreach (var p in preds[b])
                {
                    if (!reachable[p]) continue;
                    if (inter == null) inter = new HashSet<int>(dom[p]);
                    else inter.IntersectWith(dom[p]);
                }
                inter ??= new HashSet<int>();
                inter.Add(b);
                if (!inter.SetEquals(dom[b]))
                {
                    dom[b] = inter;
                    changed = true;
                }
            }
        }

        // For every back-edge u -> h where h dominates u, walk predecessors backward to collect natural loop blocks
        var loopBlocks = new HashSet<int>();
        var workStack = new Stack<int>();
        for (var u = 0; u < blockCount; u++)
        {
            if (!reachable[u]) continue;
            foreach (var h in succs[u])
            {
                if (!dom[u].Contains(h)) continue;
                var natLoop = new HashSet<int> { h };
                if (natLoop.Add(u)) workStack.Push(u);
                while (workStack.Count > 0)
                {
                    var cur = workStack.Pop();
                    foreach (var p in preds[cur])
                    {
                        if (reachable[p] && natLoop.Add(p)) workStack.Push(p);
                    }
                }
                loopBlocks.UnionWith(natLoop);
            }
        }

        foreach (var b in loopBlocks)
        {
            for (var i = leaders[b]; i <= blockEnd[b]; i++)
            {
                loopOffsets.Add(instructions[i].Offset);
            }
        }

        return loopOffsets;
    }

    private static HashSet<int> FindColdThrowOffsets(List<IlInstruction> instructions, MetadataReader md)
    {
        var cold = new HashSet<int>();
        for (var i = 0; i < instructions.Count; i++)
        {
            if (instructions[i].OpCode != OpCodes.Throw) continue;
            cold.Add(instructions[i].Offset);
            for (var back = i - 1; back >= Math.Max(0, i - 14); back--)
            {
                var prev = instructions[back];
                if (prev.BranchTarget >= 0 || prev.OpCode == OpCodes.Ret) break;
                cold.Add(prev.Offset);
            }
        }

        for (var i = 0; i < instructions.Count; i++)
        {
            if (instructions[i].OpCode == OpCodes.Newobj)
            {
                var decl = ResolveMemberDeclaringType(md, instructions[i].MetadataToken);
                if (decl != null && decl.EndsWith("Exception", StringComparison.Ordinal))
                {
                    for (var back = i - 1; back >= Math.Max(0, i - 10); back--)
                    {
                        var prev = instructions[back];
                        if (prev.BranchTarget >= 0 || prev.OpCode == OpCodes.Ret) break;
                        cold.Add(prev.Offset);
                    }
                }
            }
        }

        return cold;
    }

    private static bool LooksLikeParamsOrTempArray(List<IlInstruction> instructions, int newarrIdx)
    {
        var sawStelem = false;
        var limit = Math.Min(instructions.Count, newarrIdx + 64);
        for (var i = newarrIdx + 1; i < limit; i++)
        {
            var op = instructions[i].OpCode;
            if (op == OpCodes.Ret || op == OpCodes.Stfld || op == OpCodes.Stsfld) return false;
            if (op.Name != null && op.Name.StartsWith("stelem", StringComparison.Ordinal))
            {
                sawStelem = true;
            }
            if (sawStelem && (op == OpCodes.Call || op == OpCodes.Callvirt || op == OpCodes.Newobj))
            {
                return true;
            }
        }
        return false;
    }

    internal static List<(int Offset, string File, int Line)> LoadSequencePoints(MetadataReader? pdbReader, MethodDefinitionHandle methodHandle)
    {
        var points = new List<(int, string, int)>();
        if (pdbReader == null) return points;

        try
        {
            var debugInfo = pdbReader.GetMethodDebugInformation(methodHandle);
            foreach (var sp in debugInfo.GetSequencePoints())
            {
                if (sp.IsHidden) continue;
                var doc = pdbReader.GetDocument(sp.Document);
                var docName = pdbReader.GetString(doc.Name);
                points.Add((sp.Offset, docName, sp.StartLine));
            }
        }
        catch (Exception ex) when (ex is BadImageFormatException or InvalidOperationException)
        {
            // Ignore malformed PDB entries cleanly.
        }
        return points;
    }

    internal static (string File, int Line) ResolveLocation(
        List<(int Offset, string File, int Line)> seqPoints,
        int ilOffset,
        string rootDir,
        string fallbackDll)
    {
        if (seqPoints.Count == 0) return (fallbackDll, 1);

        var best = seqPoints[0];
        foreach (var sp in seqPoints)
        {
            if (sp.Offset <= ilOffset) best = sp;
            else break;
        }

        var file = best.File.Replace('\\', '/');
        try
        {
            // Strip deterministic SourceLink / ContinuousIntegrationBuild PDB prefixes (e.g. "/_/" or "/_1/")
            if (file.StartsWith("/_/", StringComparison.Ordinal))
            {
                file = file.Substring(3);
            }
            else if (file.Length > 3 && file[0] == '/' && file[1] == '_')
            {
                var slash = file.IndexOf('/', 2);
                if (slash > 2)
                {
                    var allDigits = true;
                    for (var idx = 2; idx < slash; idx++)
                    {
                        if (!char.IsAsciiDigit(file[idx]))
                        {
                            allDigits = false;
                            break;
                        }
                    }
                    if (allDigits)
                    {
                        file = file.Substring(slash + 1);
                    }
                }
            }
            else if (Path.IsPathRooted(file))
            {
                var rel = Path.GetRelativePath(rootDir, file).Replace('\\', '/');
                if (!rel.StartsWith("..", StringComparison.Ordinal))
                {
                    file = rel;
                }
            }
        }
        catch (ArgumentException)
        {
            // Keep original path on invalid path characters.
        }

        return (file, Math.Max(1, best.Line));
    }

    private static string ResolveTypeName(MetadataReader md, int token)
    {
        if (token == 0) return string.Empty;
        try
        {
            var handle = MetadataTokens.EntityHandle(token);
            return handle.Kind switch
            {
                HandleKind.TypeDefinition => FormatTypeDef(md, (TypeDefinitionHandle)handle),
                HandleKind.TypeReference => FormatTypeRef(md, (TypeReferenceHandle)handle),
                HandleKind.TypeSpecification => FormatTypeSpec(md, (TypeSpecificationHandle)handle),
                _ => string.Empty,
            };
        }
        catch (Exception ex) when (ex is BadImageFormatException or ArgumentException)
        {
            return string.Empty;
        }
    }

    internal static string FormatTypeSpec(MetadataReader md, TypeSpecificationHandle h)
    {
        try
        {
            var ts = md.GetTypeSpecification(h);
            var reader = md.GetBlobReader(ts.Signature);
            var code = reader.ReadSignatureTypeCode();
            if (code == SignatureTypeCode.GenericTypeInstance)
            {
                _ = reader.ReadByte();
                var genericHandle = reader.ReadTypeHandle();
                return genericHandle.Kind switch
                {
                    HandleKind.TypeDefinition => FormatTypeDef(md, (TypeDefinitionHandle)genericHandle),
                    HandleKind.TypeReference => FormatTypeRef(md, (TypeReferenceHandle)genericHandle),
                    _ => "GenericType",
                };
            }
            if (code == SignatureTypeCode.SZArray || code == SignatureTypeCode.Array)
            {
                return "Array";
            }
        }
        catch (BadImageFormatException)
        {
            // Fall back to placeholder on malformed signature.
        }
        return "GenericType";
    }

    internal static string FormatTypeDef(MetadataReader md, TypeDefinitionHandle h)
    {
        var td = md.GetTypeDefinition(h);
        var name = md.GetString(td.Name);
        var declaring = td.GetDeclaringType();
        if (!declaring.IsNil)
        {
            return $"{FormatTypeDef(md, declaring)}+{name}";
        }
        var ns = md.GetString(td.Namespace);
        return string.IsNullOrEmpty(ns) ? name : $"{ns}.{name}";
    }

    internal static string FormatTypeRef(MetadataReader md, TypeReferenceHandle h)
    {
        var tr = md.GetTypeReference(h);
        var name = md.GetString(tr.Name);
        if (tr.ResolutionScope.Kind == HandleKind.TypeReference)
        {
            return $"{FormatTypeRef(md, (TypeReferenceHandle)tr.ResolutionScope)}+{name}";
        }
        var ns = md.GetString(tr.Namespace);
        return string.IsNullOrEmpty(ns) ? name : $"{ns}.{name}";
    }

    private static string? ResolveMemberDeclaringType(MetadataReader md, int token) =>
        ResolveMemberName(md, token).DeclaringType;

    internal static (string? DeclaringType, string? MethodName) ResolveMemberName(MetadataReader md, int token)
    {
        if (token == 0) return (null, null);
        try
        {
            var handle = MetadataTokens.EntityHandle(token);
            if (handle.Kind == HandleKind.MethodSpecification)
            {
                var ms = md.GetMethodSpecification((MethodSpecificationHandle)handle);
                handle = ms.Method;
            }

            if (handle.Kind == HandleKind.MethodDefinition)
            {
                var m = md.GetMethodDefinition((MethodDefinitionHandle)handle);
                var td = m.GetDeclaringType();
                return (FormatTypeDef(md, td), md.GetString(m.Name));
            }
            if (handle.Kind == HandleKind.MemberReference)
            {
                var mr = md.GetMemberReference((MemberReferenceHandle)handle);
                var parent = mr.Parent;
                var decl = parent.Kind switch
                {
                    HandleKind.TypeReference => FormatTypeRef(md, (TypeReferenceHandle)parent),
                    HandleKind.TypeDefinition => FormatTypeDef(md, (TypeDefinitionHandle)parent),
                    HandleKind.TypeSpecification => FormatTypeSpec(md, (TypeSpecificationHandle)parent),
                    _ => null,
                };
                return (decl, md.GetString(mr.Name));
            }
        }
        catch (Exception ex) when (ex is BadImageFormatException or ArgumentException)
        {
            // Ignore malformed tokens.
        }
        return (null, null);
    }
}
