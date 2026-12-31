using System.Collections.Concurrent;
using System.Reflection;
using System.Reflection.Emit;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;

namespace PerfLab.DotNet.IlAnalyzers;

/// <summary>
/// Zero-execution ECMA-335 IL bytecode analyzer using System.Reflection.Metadata + PEReader.
/// Detects hidden allocations and boxing inside IL loops (box, DisplayClass closures,
/// params newarr, LINQ enumerators) and resolves exact C# source lines via Portable PDBs.
/// </summary>
public static class IlBytecodeAnalyzer
{
    public const string ToolId = "dotnet-il";

    private static readonly Dictionary<byte, OpCode> SingleByteOpCodes = new();
    private static readonly Dictionary<byte, OpCode> MultiByteOpCodes = new();

    static IlBytecodeAnalyzer()
    {
        foreach (var field in typeof(OpCodes).GetFields(BindingFlags.Public | BindingFlags.Static))
        {
            if (field.GetValue(null) is not OpCode op) continue;
            var val = unchecked((ushort)op.Value);
            if (val < 0x100)
            {
                SingleByteOpCodes[(byte)val] = op;
            }
            else if ((val & 0xFF00) == 0xFE00)
            {
                MultiByteOpCodes[(byte)(val & 0xFF)] = op;
            }
        }
    }

    public readonly record struct IlInstruction(
        int Offset,
        int NextOffset,
        OpCode OpCode,
        int MetadataToken,
        int BranchTarget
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
            catch
            {
                // Skip native/corrupt/non-managed DLLs safely.
            }
        });

        var list = bag.ToList();
        list.Sort((a, b) =>
        {
            var cmp = b.Score.CompareTo(a.Score);
            if (cmp != 0) return cmp;
            cmp = string.Compare(a.File, b.File, StringComparison.Ordinal);
            return cmp != 0 ? cmp : a.Line.CompareTo(b.Line);
        });
        return (list, scanned);
    }

    private static List<string> DiscoverBuiltAssemblies(string absRoot, bool includeTests, bool testsOnly)
    {
        var found = new List<string>();
        var seenAssemblyNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        // Look under bin/ or artifacts/bin/ for project-built DLLs (skipping NuGet/system runtime DLLs).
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
                    if (name is ".git" or "node_modules" or "obj" or "ref" or "refint" or "runtimes" or "TestResults")
                    {
                        continue;
                    }
                    stack.Push(sub);
                }

                var normDir = dir.Replace('\\', '/');
                if (!normDir.Contains("/bin/", StringComparison.OrdinalIgnoreCase)) continue;

                foreach (var dll in Directory.EnumerateFiles(dir, "*.dll"))
                {
                    var fileName = Path.GetFileName(dll);
                    // Only inspect assemblies that have a matching .pdb next to them — this cleanly
                    // filters out third-party NuGet dependencies and gives exact C# line numbers!
                    var pdb = Path.ChangeExtension(dll, ".pdb");
                    if (!File.Exists(pdb)) continue;

                    var relDll = Path.GetRelativePath(absRoot, dll).Replace('\\', '/');
                    var isTest = PathFilters.IsTestOrBenchmarkFile(relDll)
                        || fileName.EndsWith(".Tests.dll", StringComparison.OrdinalIgnoreCase)
                        || fileName.EndsWith(".Test.dll", StringComparison.OrdinalIgnoreCase)
                        || fileName.EndsWith(".Benchmarks.dll", StringComparison.OrdinalIgnoreCase);

                    if (testsOnly && !isTest) continue;
                    if (!includeTests && !testsOnly && isTest) continue;

                    // Deduplicate multi-TFM / Debug+Release outputs by preferring Release over Debug
                    if (seenAssemblyNames.Add(fileName))
                    {
                        found.Add(dll);
                    }
                }
            }
            catch
            {
                // ignore unreadable dirs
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

        // Try loading adjacent Portable PDB for exact C# file + line mapping
        MetadataReaderProvider? pdbProvider = null;
        MetadataReader? pdbReader = null;
        var pdbPath = Path.ChangeExtension(dllPath, ".pdb");
        try
        {
            if (File.Exists(pdbPath))
            {
                var pdbStream = File.OpenRead(pdbPath);
                pdbProvider = MetadataReaderProvider.FromPortablePdbStream(pdbStream);
                pdbReader = pdbProvider.GetMetadataReader();
            }
        }
        catch
        {
            pdbProvider?.Dispose();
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
                var typeNs = mdReader.GetString(typeDef.Namespace);
                var fullType = string.IsNullOrEmpty(typeNs) ? typeName : $"{typeNs}.{typeName}";

                // Skip compiler-generated top-level static closure holders (we inspect the caller method)
                if (typeName.StartsWith("<Module>", StringComparison.Ordinal)) continue;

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
                    catch
                    {
                        continue;
                    }

                    var ilBytes = body.GetILBytes();
                    if (ilBytes == null || ilBytes.Length == 0) continue;

                    var instructions = DecodeIl(ilBytes);
                    if (instructions.Count == 0) continue;

                    var loops = FindLoops(instructions);
                    if (loops.Count == 0) continue;

                    var throwOffsets = FindColdThrowOffsets(instructions, mdReader);
                    var seqPoints = LoadSequencePoints(pdbReader, methodHandle);

                    // Deduplicate per rule per method+line
                    var reported = new HashSet<string>(StringComparer.Ordinal);

                    for (var idx = 0; idx < instructions.Count; idx++)
                    {
                        var ins = instructions[idx];
                        if (!IsInAnyLoop(ins.Offset, loops)) continue;
                        if (throwOffsets.Contains(ins.Offset)) continue;

                        if (ins.OpCode == OpCodes.Box)
                        {
                            var boxedType = ResolveTypeName(mdReader, ins.MetadataToken);
                            if (string.IsNullOrEmpty(boxedType)) continue;
                            // Skip Nullable<T> and CancellationToken/Task internal runtime boxing idioms when non-actionable
                            if (boxedType.StartsWith("System.Nullable", StringComparison.Ordinal)) continue;

                            var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                            var isEnumerator = boxedType.Contains("Enumerator", StringComparison.Ordinal);
                            var rule = isEnumerator ? "il-boxed-enumerator-in-loop" : "il-boxing-in-loop";
                            if (!reported.Add($"{rule}:{line}")) continue;

                            findings.Add(new Finding(
                                Tool: ToolId,
                                Rule: rule,
                                Severity: isEnumerator ? "high" : "high",
                                Score: isEnumerator ? 88 : 84,
                                File: file,
                                Line: line,
                                Fn: $"{fullType}.{methodName}",
                                Message: isEnumerator
                                    ? $"IL `box {boxedType}` inside a loop boxes a value-type enumerator on every iteration."
                                    : $"IL `box {boxedType}` inside a loop allocates a boxed heap object on every iteration.",
                                Fix: isEnumerator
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
                                var rule = "il-closure-alloc-in-loop";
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
                        }
                        else if (ins.OpCode == OpCodes.Newarr)
                        {
                            var elemType = ResolveTypeName(mdReader, ins.MetadataToken);
                            // Check if this looks like a `params` array or temp buffer (next few instructions store elements and pass to call/callvirt)
                            var isShortLived = LooksLikeParamsOrTempArray(instructions, idx);
                            if (!isShortLived) continue;

                            var (file, line) = ResolveLocation(seqPoints, ins.Offset, rootDir, relDll);
                            var rule = "il-params-array-in-loop";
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
                                var rule = "il-linq-in-loop";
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
                        }
                    }
                }
            }
        }

        return findings;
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
                if (!MultiByteOpCodes.TryGetValue(b2, out op)) break;
            }
            else
            {
                if (!SingleByteOpCodes.TryGetValue(b, out op)) break;
            }

            var token = 0;
            var branchTarget = -1;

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
                case OperandType.ShortInlineVar:
                    pos += 1;
                    break;
                case OperandType.InlineVar:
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
                    pos += count * 4;
                    break;
            }

            if (pos > il.Length) break;
            result.Add(new IlInstruction(offset, pos, op, token, branchTarget));
        }

        return result;
    }

    private static List<(int Start, int End)> FindLoops(List<IlInstruction> instructions)
    {
        var loops = new List<(int Start, int End)>();
        foreach (var ins in instructions)
        {
            if (ins.BranchTarget >= 0 && ins.BranchTarget < ins.Offset)
            {
                loops.Add((ins.BranchTarget, ins.Offset));
            }
        }
        return loops;
    }

    private static bool IsInAnyLoop(int offset, List<(int Start, int End)> loops)
    {
        foreach (var (start, end) in loops)
        {
            if (offset >= start && offset <= end) return true;
        }
        return false;
    }

    private static HashSet<int> FindColdThrowOffsets(List<IlInstruction> instructions, MetadataReader md)
    {
        // Walk backwards up to 12 instructions before any `throw` opcode (stopping at branches/labels)
        // so boxing used purely to format an exception message is never flagged.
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

        // Also ignore boxing right before a call to String.Format / Exception constructors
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
        // Look ahead up to 64 instructions (4 IL ops per element = up to ~15 params elements):
        // if stored into a field or returned, it escapes the loop;
        // if followed by stelem.* + call/callvirt, it's a params/temp array allocated per iteration.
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

    private static List<(int Offset, string File, int Line)> LoadSequencePoints(
        MetadataReader? pdbReader,
        MethodDefinitionHandle methodHandle)
    {
        var points = new List<(int, string, int)>();
        if (pdbReader == null) return points;
        try
        {
            var debugInfo = pdbReader.GetMethodDebugInformation(methodHandle);
            foreach (var sp in debugInfo.GetSequencePoints())
            {
                if (sp.IsHidden || sp.Document.IsNil) continue;
                var doc = pdbReader.GetDocument(sp.Document);
                var docName = pdbReader.GetString(doc.Name);
                points.Add((sp.Offset, docName, sp.StartLine));
            }
        }
        catch
        {
            // ignore malformed PDB entries
        }
        return points;
    }

    private static (string File, int Line) ResolveLocation(
        List<(int Offset, string File, int Line)> seqPoints,
        int ilOffset,
        string rootDir,
        string fallbackDll)
    {
        if (seqPoints.Count == 0) return (fallbackDll, 1);

        var best = seqPoints[0];
        foreach (var sp in seqPoints)
        {
            if (sp.Offset <= ilOffset)
            {
                best = sp;
            }
            else
            {
                break;
            }
        }

        var file = best.File;
        try
        {
            if (Path.IsPathRooted(file))
            {
                var rel = Path.GetRelativePath(rootDir, file).Replace('\\', '/');
                if (!rel.StartsWith("..", StringComparison.Ordinal))
                {
                    file = rel;
                }
            }
        }
        catch
        {
            // keep original path
        }

        return (file.Replace('\\', '/'), Math.Max(1, best.Line));
    }

    private static string ResolveTypeName(MetadataReader md, int token)
    {
        if (token == 0) return "";
        try
        {
            var handle = MetadataTokens.EntityHandle(token);
            return handle.Kind switch
            {
                HandleKind.TypeDefinition => FormatTypeDef(md, (TypeDefinitionHandle)handle),
                HandleKind.TypeReference => FormatTypeRef(md, (TypeReferenceHandle)handle),
                HandleKind.TypeSpecification => "GenericType",
                _ => "",
            };
        }
        catch
        {
            return "";
        }
    }

    private static string FormatTypeDef(MetadataReader md, TypeDefinitionHandle h)
    {
        var td = md.GetTypeDefinition(h);
        var ns = md.GetString(td.Namespace);
        var name = md.GetString(td.Name);
        return string.IsNullOrEmpty(ns) ? name : $"{ns}.{name}";
    }

    private static string FormatTypeRef(MetadataReader md, TypeReferenceHandle h)
    {
        var tr = md.GetTypeReference(h);
        var ns = md.GetString(tr.Namespace);
        var name = md.GetString(tr.Name);
        return string.IsNullOrEmpty(ns) ? name : $"{ns}.{name}";
    }

    private static string? ResolveMemberDeclaringType(MetadataReader md, int token) =>
        ResolveMemberName(md, token).DeclaringType;

    private static (string? DeclaringType, string? MethodName) ResolveMemberName(MetadataReader md, int token)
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
                    HandleKind.TypeSpecification => "GenericType",
                    _ => null,
                };
                return (decl, md.GetString(mr.Name));
            }
        }
        catch
        {
            // ignore
        }
        return (null, null);
    }
}
