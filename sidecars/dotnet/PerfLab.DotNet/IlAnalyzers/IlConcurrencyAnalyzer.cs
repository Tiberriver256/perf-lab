using System.Buffers.Binary;
using System.Reflection;
using System.Reflection.Emit;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;

namespace PerfLab.DotNet.IlAnalyzers;

/// <summary>
/// Zero-execution Pure-C# symbolic ECMA-335 IL concurrency &amp; deadlock analyzer.
///
/// Combines a call-graph concurrency pre-filter, bounded interprocedural abstract IL
/// interpretation (with ExceptionRegions `finally`-on-`leave`, Roslyn closure/display-class
/// tracking, and two-phase `IAsyncStateMachine.MoveNext()` pre/post-await splitting),
/// and a demand-driven pure-C# guard refuter (CEGAR) to detect high-precision Tier-1
/// deadlocks and scoped data races with zero external dependencies.
/// </summary>
public static class IlConcurrencyAnalyzer
{
    public const string RuleSyncOverAsyncDeadlock = "il-deadlock-sync-over-async";
    public const string RuleLockOrderCycle = "il-deadlock-lock-order-cycle";
    public const string RuleSemaphoreReentry = "il-deadlock-semaphore-reentry";
    public const string RuleLockInFinally = "il-deadlock-lock-in-finally";
    public const string RuleSyncTcsUnderLock = "il-deadlock-sync-tcs-under-lock";
    public const string RuleThreadAffineLockAcrossAwait = "il-deadlock-thread-affine-lock-across-await";
    public const string RuleNonVolatileSpinWait = "il-deadlock-nonvolatile-spinwait";
    public const string RuleInvalidLockObject = "il-deadlock-invalid-lock-object";
    public const string RuleMixedAtomicPlain = "il-race-mixed-atomic-plain";
    public const string RuleWriteUnderReadLock = "il-race-write-under-read-lock";
    public const string RuleUnsyncSharedMutation = "il-race-unsync-shared-mutation";

    private const int MaxStepsPerEntry = 6_000;
    private const int MaxTotalStepsPerAssembly = 1_500_000;
    private const int MaxCallDepth = 8;
    private const int MaxBranchesPerEntry = 16;
    private const int MaxLoopVisitsPerOffset = 2;
    private const int MaxCycleSearchVisits = 25_000;
    private const int MaxPairChecksPerGroup = 2_500;

    private static readonly HashSet<string> NonThreadSafeCollectionTypes = new(StringComparer.Ordinal)
    {
        "System.Collections.Generic.List`1",
        "System.Collections.Generic.Dictionary`2",
        "System.Collections.Generic.HashSet`1",
        "System.Collections.Generic.Queue`1",
        "System.Collections.Generic.Stack`1",
        "System.Collections.Generic.SortedDictionary`2",
        "System.Collections.Generic.SortedSet`1",
        "System.Collections.Generic.LinkedList`1",
        "System.Collections.Hashtable",
        "System.Collections.ArrayList",
    };

    private static readonly HashSet<string> CollectionMutatorMethods = new(StringComparer.Ordinal)
    {
        "Add", "Remove", "RemoveAt", "Clear", "Insert", "Sort", "Reverse",
        "set_Item", "TryAdd", "Enqueue", "Dequeue", "Push", "Pop",
        "AddFirst", "AddLast", "RemoveFirst", "RemoveLast", "AddRange", "RemoveAll",
    };

    private static readonly HashSet<string> CollectionReaderMethods = new(StringComparer.Ordinal)
    {
        "get_Item", "TryGetValue", "Contains", "ContainsKey", "ContainsValue",
        "get_Count", "IndexOf", "Find", "Peek", "GetEnumerator",
    };

    private static readonly HashSet<string> CollectionInterfaceTypes = new(StringComparer.Ordinal)
    {
        "System.Collections.Generic.ICollection`1",
        "System.Collections.Generic.IList`1",
        "System.Collections.Generic.IDictionary`2",
        "System.Collections.Generic.ISet`1",
        "System.Collections.IList",
        "System.Collections.IDictionary",
        "System.Collections.ICollection",
    };

    private static readonly HashSet<string> UnmodeledSignalingTypes = new(StringComparer.Ordinal)
    {
        "System.Threading.ManualResetEvent",
        "System.Threading.ManualResetEventSlim",
        "System.Threading.AutoResetEvent",
        "System.Threading.EventWaitHandle",
        "System.Threading.CountdownEvent",
        "System.Threading.Barrier",
        "System.Threading.Tasks.TaskCompletionSource",
        "System.Threading.Tasks.TaskCompletionSource`1",
    };

    private static readonly HashSet<string> TaskCompletionSourceTypes = new(StringComparer.Ordinal)
    {
        "System.Threading.Tasks.TaskCompletionSource",
        "System.Threading.Tasks.TaskCompletionSource`1",
    };

    /// <summary>Standalone entrypoint for unit testing or single-assembly scans.</summary>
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
            if (pdbProvider != null) pdbProvider.Dispose();
            else pdbStream?.Dispose();
            pdbProvider = null;
            pdbReader = null;
        }

        using (pdbProvider)
        {
            var relDll = Path.GetRelativePath(rootDir, dllPath).Replace('\\', '/');
            AnalyzeAssembly(peReader, mdReader, pdbReader, rootDir, relDll, findings);
        }

        return findings;
    }

    internal static void AnalyzeAssembly(
        PEReader peReader,
        MetadataReader mdReader,
        MetadataReader? pdbReader,
        string rootDir,
        string relDll,
        List<Finding> findings)
    {
        var index = BuildIndex(peReader, mdReader);
        var ctx = new AnalysisSession(index, mdReader, pdbReader, rootDir, relDll);
        var emitted = new HashSet<string>(StringComparer.Ordinal);

        // Pure-IL structural verifiers that do not require explicit synchronization primitives to seed
        VerifyNonVolatileSpinWaits(ctx, findings, emitted);
        if (index.ConcurrencyRelevantTokens.Count == 0) return;

        // 1. Analyze explicit concurrency entrypoints (methods spawning tasks/threads,
        //    holding locks across waits, acquiring locks, locking .cctors, or using atomics/RWLock/SemaphoreSlim).
        foreach (var method in index.MethodsByToken.Values)
        {
            if (ctx.TotalRemainingSteps <= 0) break;
            if (!index.ConcurrencyRelevantTokens.Contains(method.Token)) continue;
            if (method.Instructions == null || method.Instructions.Count == 0) continue;
            if ((method.IsConstructor && !method.IsStaticConstructor && !index.SpawningConstructors.Contains(method.Token))
                || method.IsAsyncStateMachineMoveNext) continue;

            // Skip compiler-generated lambda/closure bodies as top-level entrypoints —
            // they are executed in context when reached from their enclosing method.
            if (method.IsCompilerGenerated && IsClosureOrDisplayType(method.DeclaringType)) continue;

            // Non-public, non-virtual helper methods with intra-assembly callers are analyzed
            // inside their callers' real lock/heap context rather than as unconstrained entrypoints.
            if (!method.IsPublic && !method.IsVirtual && !method.IsStaticConstructor && !index.SpawningConstructors.Contains(method.Token)
                && index.CallersByCallee.TryGetValue(method.Token, out var callers)
                && callers.Any(c => c != method.Token))
            {
                continue;
            }

            ctx.AnalyzeEntrypoint(method);
        }

        // 2. Emit verified findings from the high-precision Tier-1 rules
        VerifySyncOverAsyncDeadlocks(ctx, findings, emitted);
        VerifySemaphoreReentryDeadlocks(ctx, findings, emitted);
        VerifyLockOrderCycles(ctx, findings, emitted);
        VerifyLockInFinally(ctx, findings, emitted);
        VerifySyncTcsUnderLock(ctx, findings, emitted);
        VerifyThreadAffineLockAcrossAwait(ctx, findings, emitted);
        VerifyInvalidLockObject(ctx, findings, emitted);
        VerifyWriteUnderReadLock(ctx, findings, emitted);
        VerifyMixedAtomicPlainRaces(ctx, findings, emitted);
        VerifyUnsyncSharedMutations(ctx, findings, emitted);
        VerifyTornNullableHashCodeWrites(ctx, findings, emitted);
        VerifyPostPublicationMutations(ctx, findings, emitted);
    }

    #region Stage 1: Metadata Indexing & Call-Graph Concurrency Pre-Filter

    private sealed class AssemblyIndex
    {
        public Dictionary<int, MethodMetadataInfo> MethodsByToken { get; } = [];
        public Dictionary<int, FieldMetadataInfo> FieldsByToken { get; } = [];
        public Dictionary<string, MethodMetadataInfo> AsyncMoveNextByType { get; } = new(StringComparer.Ordinal);
        public HashSet<string> AsyncStateMachineTypes { get; } = new(StringComparer.Ordinal);
        public HashSet<string> EventBackingFields { get; } = new(StringComparer.Ordinal);
        public HashSet<int> MethodsWithMemoryBarrier { get; } = [];
        public HashSet<string> TypesWithLockingCctor { get; } = new(StringComparer.Ordinal);
        public HashSet<string> PublicTypes { get; } = new(StringComparer.Ordinal);
        public HashSet<string> ValueTypes { get; } = new(StringComparer.Ordinal);
        public Dictionary<string, HashSet<string>> TypeExternalReferrers { get; } = new(StringComparer.Ordinal);
        public HashSet<string> SyncTcsFields { get; } = new(StringComparer.Ordinal);
        public Dictionary<string, int> LazyFieldFactories { get; } = new(StringComparer.Ordinal);
        public HashSet<int> WrittenFieldTokens { get; } = [];
        public HashSet<int> SpawningConstructors { get; } = [];
        public Dictionary<int, List<int>> CallersByCallee { get; } = [];
        public HashSet<int> ConcurrencyRelevantTokens { get; } = [];
        public HashSet<int> PInvokeTokens { get; } = [];
    }

    private static AssemblyIndex BuildIndex(PEReader peReader, MetadataReader md)
    {
        var idx = new AssemblyIndex();
        var seedTokens = new HashSet<int>();

        // Pre-scan P/Invoke declarations (RVA == 0) so native OS synchronization syscalls
        // (e.g. epoll_wait, eventfd, futex, WaitForSingleObject) activate the Signaling-Silence gate.
        foreach (var mh in md.MethodDefinitions)
        {
            var mdef = md.GetMethodDefinition(mh);
            if ((mdef.Attributes & MethodAttributes.PinvokeImpl) != 0)
            {
                idx.PInvokeTokens.Add(MetadataTokens.GetToken(mh));
            }
        }

        // Index fields first (with InitOnly / ThreadStatic / modreq(IsVolatile))
        foreach (var typeHandle in md.TypeDefinitions)
        {
            var td = md.GetTypeDefinition(typeHandle);
            var typeName = md.GetString(td.Name);
            if (typeName.StartsWith("<Module>", StringComparison.Ordinal)) continue;
            var fullType = IlBytecodeAnalyzer.FormatTypeDef(md, typeHandle);
            if (IsExternallyVisibleType(md, typeHandle))
            {
                idx.PublicTypes.Add(fullType);
            }
            if (!td.BaseType.IsNil && td.BaseType.Kind == HandleKind.TypeReference
                && IlBytecodeAnalyzer.FormatTypeRef(md, (TypeReferenceHandle)td.BaseType) == "System.ValueType")
            {
                idx.ValueTypes.Add(fullType);
            }

            HashSet<string>? declaredEventNames = null;
            foreach (var evHandle in td.GetEvents())
            {
                declaredEventNames ??= new HashSet<string>(StringComparer.Ordinal);
                declaredEventNames.Add(md.GetString(md.GetEventDefinition(evHandle).Name));
            }

            foreach (var fieldHandle in td.GetFields())
            {
                var fd = md.GetFieldDefinition(fieldHandle);
                var fName = md.GetString(fd.Name);
                var token = MetadataTokens.GetToken(fieldHandle);
                var attrs = fd.Attributes;
                var isThreadStatic = HasCustomAttribute(md, fd.GetCustomAttributes(), "System.ThreadStaticAttribute");
                var (isVolatile, isNullableValueType) = DecodeFieldSignatureFlags(md, fd.Signature);
                var fullFieldName = $"{fullType}.{fName}";

                if (declaredEventNames != null && declaredEventNames.Contains(fName))
                {
                    idx.EventBackingFields.Add(fullFieldName);
                }

                idx.FieldsByToken[token] = new FieldMetadataInfo
                {
                    Token = token,
                    DeclaringType = fullType,
                    Name = fName,
                    FullName = fullFieldName,
                    IsStatic = (attrs & FieldAttributes.Static) != 0,
                    IsInitOnly = (attrs & FieldAttributes.InitOnly) != 0,
                    IsThreadStatic = isThreadStatic,
                    IsVolatile = isVolatile,
                    IsNullableValueType = isNullableValueType,
                };
            }

            var isAsyncSmType = IlBytecodeAnalyzer.TypeImplementsInterface(md, td, "System.Runtime.CompilerServices.IAsyncStateMachine");
            if (isAsyncSmType)
            {
                idx.AsyncStateMachineTypes.Add(fullType);
            }
            var isTypeCompilerGen = typeName.Contains("<>", StringComparison.Ordinal)
                || HasCustomAttribute(md, td.GetCustomAttributes(), "System.Runtime.CompilerServices.CompilerGeneratedAttribute");

            foreach (var methodHandle in td.GetMethods())
            {
                var mdef = md.GetMethodDefinition(methodHandle);
                if (mdef.RelativeVirtualAddress == 0) continue;

                var mName = md.GetString(mdef.Name);
                var token = MetadataTokens.GetToken(methodHandle);
                var isStatic = (mdef.Attributes & MethodAttributes.Static) != 0;
                var isSync = (mdef.ImplAttributes & MethodImplAttributes.Synchronized) != 0;
                var isCtor = mName is ".ctor" or ".cctor";
                var isCctor = mName == ".cctor";
                var isPublic = (mdef.Attributes & MethodAttributes.MemberAccessMask) == MethodAttributes.Public;
                var isVirtual = (mdef.Attributes & MethodAttributes.Virtual) != 0;
                var isMoveNext = isAsyncSmType && mName == "MoveNext";
                var isCompilerGen = isTypeCompilerGen
                    || mName.StartsWith('<')
                    || HasCustomAttribute(md, mdef.GetCustomAttributes(), "System.Runtime.CompilerServices.CompilerGeneratedAttribute");

                var (paramCount, returnsVoid) = DecodeMethodHeader(md, mdef.Signature);

                MethodBodyBlock body;
                try
                {
                    body = peReader.GetMethodBody(mdef.RelativeVirtualAddress);
                }
                catch (Exception ex) when (ex is BadImageFormatException or InvalidOperationException)
                {
                    continue;
                }

                var ilBytes = body.GetILBytes();
                if (ilBytes == null || ilBytes.Length == 0) continue;

                var insns = DecodeConcurrencyIl(ilBytes);
                if (insns.Count == 0) continue;

                var clauses = new List<IlExceptionClause>();
                foreach (var r in body.ExceptionRegions)
                {
                    clauses.Add(new IlExceptionClause(
                        r.Kind,
                        r.TryOffset,
                        r.TryOffset + r.TryLength,
                        r.HandlerOffset,
                        r.HandlerOffset + r.HandlerLength));
                }

                var meta = new MethodMetadataInfo
                {
                    Token = token,
                    Handle = methodHandle,
                    DeclaringTypeHandle = typeHandle,
                    DeclaringType = fullType,
                    Name = mName,
                    FullName = $"{fullType}.{mName}",
                    RelativeVirtualAddress = mdef.RelativeVirtualAddress,
                    IsStatic = isStatic,
                    IsSynchronized = isSync,
                    IsConstructor = isCtor,
                    IsStaticConstructor = isCctor,
                    IsAsyncStateMachineMoveNext = isMoveNext,
                    IsCompilerGenerated = isCompilerGen,
                    IsPublic = isPublic,
                    IsVirtual = isVirtual,
                    ParameterCount = paramCount,
                    ReturnsVoid = returnsVoid,
                    Instructions = insns,
                    ExceptionClauses = clauses,
                };

                idx.MethodsByToken[token] = meta;
                if (isMoveNext)
                {
                    idx.AsyncMoveNextByType[fullType] = meta;
                }

                // Quick linear scan for concurrency primitives, signaling, loops, and intra-assembly call edges
                var hasPrim = isSync;
                var hasUnmodeledSig = false;
                var hasStrongUnmodeledSig = false;
                var hasBackEdge = false;
                var sawVolatilePrefix = false;
                var isTornNullableCandidateOverride = isVirtual && !isStatic && (
                    (mName == "GetHashCode" && paramCount == 0)
                    || (mName == "ToString" && paramCount == 0)
                    || (mName == "Equals" && paramCount == 1));

                foreach (var ins in insns)
                {
                    if (ins.BranchTarget >= 0 && ins.BranchTarget <= ins.Offset)
                    {
                        hasBackEdge = true;
                    }
                    if (ins.OpCode == OpCodes.Volatile)
                    {
                        sawVolatilePrefix = true;
                        hasPrim = true;
                    }
                    if (ins.MetadataToken == 0) continue;

                    if (ins.OpCode == OpCodes.Call || ins.OpCode == OpCodes.Callvirt || ins.OpCode == OpCodes.Newobj || ins.OpCode == OpCodes.Ldftn)
                    {
                        var targetToken = ResolveLocalMethodToken(md, ins.MetadataToken);
                        if (targetToken != 0)
                        {
                            if (!idx.CallersByCallee.TryGetValue(targetToken, out var callers))
                            {
                                callers = [];
                                idx.CallersByCallee[targetToken] = callers;
                            }
                            callers.Add(token);
                            if (idx.PInvokeTokens.Contains(targetToken))
                            {
                                hasUnmodeledSig = true;
                                hasStrongUnmodeledSig = true;
                            }
                        }

                        var (decl, member) = IlBytecodeAnalyzer.ResolveMemberName(md, ins.MetadataToken);
                        if (decl != null && member != null)
                        {
                            if (IsConcurrencyTrigger(decl, member))
                            {
                                hasPrim = true;
                            }
                            if (isCtor && !isCctor
                                && ((decl == "System.Threading.Tasks.Task" && member == "Run")
                                    || (decl == "System.Threading.Tasks.TaskFactory" && member == "StartNew")
                                    || (decl == "System.Threading.Thread" && member == "Start")
                                    || (decl == "System.Threading.ThreadPool" && member == "QueueUserWorkItem")))
                            {
                                idx.SpawningConstructors.Add(token);
                                hasPrim = true;
                            }
                            if (IsUnmodeledSignalingCall(decl, member))
                            {
                                hasUnmodeledSig = true;
                                if (!TaskCompletionSourceTypes.Contains(decl))
                                {
                                    hasStrongUnmodeledSig = true;
                                }
                            }
                            if ((decl is "System.Threading.Thread" or "System.Threading.Interlocked") && member == "MemoryBarrier")
                            {
                                idx.MethodsWithMemoryBarrier.Add(token);
                            }
                        }
                    }
                    else if (ins.OpCode == OpCodes.Ldfld || ins.OpCode == OpCodes.Ldsfld || ins.OpCode == OpCodes.Stfld || ins.OpCode == OpCodes.Stsfld)
                    {
                        var fToken = ResolveLocalFieldToken(md, ins.MetadataToken);
                        if (fToken != 0 && idx.FieldsByToken.TryGetValue(fToken, out var fi))
                        {
                            if (ins.OpCode == OpCodes.Stfld || ins.OpCode == OpCodes.Stsfld)
                            {
                                idx.WrittenFieldTokens.Add(fToken);
                            }
                            if (fi.IsVolatile)
                            {
                                hasPrim = true;
                            }
                            if (isTornNullableCandidateOverride && ins.OpCode == OpCodes.Stfld && fi.IsNullableValueType)
                            {
                                hasPrim = true;
                            }
                        }
                    }
                }

                // Heuristic: a `volatile.` load or `Volatile.Read` inside a method with a backward branch
                // strongly indicates a spin-wait / lock-free handshake (`while (!ready) {}`).
                if (hasBackEdge && (sawVolatilePrefix || ContainsVolatileRead(md, insns)))
                {
                    hasUnmodeledSig = true;
                    hasStrongUnmodeledSig = true;
                }

                meta.HasConcurrencyPrimitives = hasPrim;
                meta.HasUnmodeledSignaling = hasUnmodeledSig;
                meta.HasStrongUnmodeledSignaling = hasStrongUnmodeledSig;
                meta.HasLoopBackEdge = hasBackEdge;

                if (hasPrim)
                {
                    seedTokens.Add(token);
                }
            }
        }

        // Link `AsyncTaskMethodBuilder*.Start<TStateMachine>` / `AsyncValueTaskMethodBuilder*.Start<TStateMachine>`
        // to `TStateMachine.MoveNext` so async methods whose state machines acquire locks/tasks are always seeded.
        if (idx.AsyncMoveNextByType.Count > 0)
        {
            foreach (var m in idx.MethodsByToken.Values)
            {
                if (m.Instructions == null) continue;
                foreach (var ins in m.Instructions)
                {
                    if ((ins.OpCode != OpCodes.Call && ins.OpCode != OpCodes.Callvirt) || ins.MetadataToken == 0) continue;
                    var (decl, name) = IlBytecodeAnalyzer.ResolveMemberName(md, ins.MetadataToken);
                    if (name == "Start" && decl != null
                        && (decl.StartsWith("System.Runtime.CompilerServices.AsyncTaskMethodBuilder", StringComparison.Ordinal)
                            || decl.StartsWith("System.Runtime.CompilerServices.AsyncValueTaskMethodBuilder", StringComparison.Ordinal)))
                    {
                        var smType = DecodeFirstMethodSpecTypeArg(md, ins.MetadataToken);
                        if (!string.IsNullOrEmpty(smType) && idx.AsyncMoveNextByType.TryGetValue(smType, out var mn))
                        {
                            if (!idx.CallersByCallee.TryGetValue(mn.Token, out var callers))
                            {
                                callers = [];
                                idx.CallersByCallee[mn.Token] = callers;
                            }
                            callers.Add(m.Token);
                        }
                    }
                }
            }
        }

        // Expand seed set backwards up the call graph (up to 4 hops) so callers of helpers
        // that acquire locks or spawn threads are included, while skipping ~95-99% of pure methods.
        var queue = new Queue<(int Token, int Depth)>();
        foreach (var t in seedTokens)
        {
            if (idx.ConcurrencyRelevantTokens.Add(t))
            {
                queue.Enqueue((t, 0));
            }
        }

        while (queue.Count > 0)
        {
            var (cur, depth) = queue.Dequeue();
            if (depth >= 4) continue;
            if (!idx.CallersByCallee.TryGetValue(cur, out var callers)) continue;
            foreach (var caller in callers)
            {
                if (idx.ConcurrencyRelevantTokens.Add(caller))
                {
                    queue.Enqueue((caller, depth + 1));
                }
            }
        }

        // Identify types whose static constructor (.cctor) transitively touches concurrency primitives / locks
        // or references another type with a `.cctor` in the same assembly (2-type .cctor cycles).
        var allCctorTypes = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var m in idx.MethodsByToken.Values)
        {
            if (m.IsStaticConstructor)
            {
                allCctorTypes[m.DeclaringType] = m.Token;
                if (idx.ConcurrencyRelevantTokens.Contains(m.Token))
                {
                    idx.TypesWithLockingCctor.Add(m.DeclaringType);
                }
            }
        }

        // Cross-type `.cctor` dependency seeding (catches pure A..cctor <-> B..cctor deadlocks with no explicit locks)
        foreach (var (cctorType, cctorTok) in allCctorTypes)
        {
            var m = idx.MethodsByToken[cctorTok];
            if (m.Instructions == null) continue;
            foreach (var ins in m.Instructions)
            {
                if (ins.MetadataToken == 0) continue;
                string? decl = null;
                if (ins.OpCode == OpCodes.Ldsfld || ins.OpCode == OpCodes.Stsfld || ins.OpCode == OpCodes.Ldsflda)
                {
                    var fTok = ResolveLocalFieldToken(md, ins.MetadataToken);
                    if (fTok != 0 && idx.FieldsByToken.TryGetValue(fTok, out var fi))
                    {
                        decl = fi.DeclaringType;
                    }
                }
                else if (ins.OpCode == OpCodes.Call || ins.OpCode == OpCodes.Newobj || ins.OpCode == OpCodes.Ldftn)
                {
                    (decl, _) = IlBytecodeAnalyzer.ResolveMemberName(md, ins.MetadataToken);
                }

                if (decl != null && decl != cctorType && allCctorTypes.TryGetValue(decl, out var otherTok))
                {
                    idx.TypesWithLockingCctor.Add(cctorType);
                    idx.TypesWithLockingCctor.Add(decl);
                    idx.ConcurrencyRelevantTokens.Add(cctorTok);
                    idx.ConcurrencyRelevantTokens.Add(otherTok);
                }
            }
        }

        // For every type with a tracked `.cctor`, record which external types reference it (for dominance pruning)
        if (idx.TypesWithLockingCctor.Count > 0)
        {
            foreach (var m in idx.MethodsByToken.Values)
            {
                if (m.Instructions == null) continue;
                foreach (var ins in m.Instructions)
                {
                    if (ins.MetadataToken == 0) continue;
                    string? decl = null;
                    if (ins.OpCode == OpCodes.Ldsfld || ins.OpCode == OpCodes.Stsfld || ins.OpCode == OpCodes.Ldsflda)
                    {
                        var fTok = ResolveLocalFieldToken(md, ins.MetadataToken);
                        if (fTok != 0 && idx.FieldsByToken.TryGetValue(fTok, out var fi))
                        {
                            decl = fi.DeclaringType;
                        }
                    }
                    else if (ins.OpCode == OpCodes.Call || ins.OpCode == OpCodes.Callvirt || ins.OpCode == OpCodes.Newobj || ins.OpCode == OpCodes.Ldftn)
                    {
                        (decl, _) = IlBytecodeAnalyzer.ResolveMemberName(md, ins.MetadataToken);
                    }

                    var referrerType = StripCompilerGeneratedNesting(m.DeclaringType);
                    if (decl != null && decl != referrerType && idx.TypesWithLockingCctor.Contains(decl))
                    {
                        if (!idx.TypeExternalReferrers.TryGetValue(decl, out var refs))
                        {
                            refs = new HashSet<string>(StringComparer.Ordinal);
                            idx.TypeExternalReferrers[decl] = refs;
                        }
                        refs.Add(referrerType);
                    }
                }
            }
        }

        // Detect fields assigned a synchronous-continuation TaskCompletionSource (`new TaskCompletionSource()` with 0 args
        // or explicit options without `RunContinuationsAsynchronously` = 0x40).
        var asyncTcsFields = new HashSet<string>(StringComparer.Ordinal);
        foreach (var m in idx.MethodsByToken.Values)
        {
            var insns = m.Instructions;
            if (insns == null) continue;
            for (var i = 0; i + 1 < insns.Count; i++)
            {
                var ins = insns[i];
                if (ins.OpCode != OpCodes.Newobj || ins.MetadataToken == 0) continue;
                var (decl, _) = IlBytecodeAnalyzer.ResolveMemberName(md, ins.MetadataToken);
                if (decl is not ("System.Threading.Tasks.TaskCompletionSource" or "System.Threading.Tasks.TaskCompletionSource`1")) continue;
                var next = insns[i + 1];
                if (next.OpCode != OpCodes.Stfld && next.OpCode != OpCodes.Stsfld) continue;
                var fTok = ResolveLocalFieldToken(md, next.MetadataToken);
                if (fTok == 0 || !idx.FieldsByToken.TryGetValue(fTok, out var fi)) continue;

                var ctorParams = DecodeCallParamCount(md, ins.MetadataToken);
                var isAsyncTcs = ctorParams >= 1 && i > 0 && insns[i - 1].HasIntOperand && (insns[i - 1].IntOperand & 0x40) != 0;
                var prevIsNonConst = ctorParams >= 1 && (i == 0 || !insns[i - 1].HasIntOperand);
                if (isAsyncTcs || prevIsNonConst)
                {
                    asyncTcsFields.Add(fi.FullName);
                }
                else
                {
                    idx.SyncTcsFields.Add(fi.FullName);
                }
            }
        }
        idx.SyncTcsFields.ExceptWith(asyncTcsFields);

        // Detect `ExecutionAndPublication` `Lazy<T>` fields whose factory delegate touches concurrency primitives
        // (NuGet/NuGet.Client#7681, akka.net#1977) and seed methods that access `.Value` on those fields.
        foreach (var m in idx.MethodsByToken.Values)
        {
            var insns = m.Instructions;
            if (insns == null) continue;
            for (var i = 0; i + 1 < insns.Count; i++)
            {
                var ins = insns[i];
                if (ins.OpCode != OpCodes.Newobj || ins.MetadataToken == 0) continue;
                var (decl, _) = IlBytecodeAnalyzer.ResolveMemberName(md, ins.MetadataToken);
                if (decl != "System.Lazy`1") continue;
                var next = insns[i + 1];
                if (next.OpCode != OpCodes.Stfld && next.OpCode != OpCodes.Stsfld) continue;
                var fTok = ResolveLocalFieldToken(md, next.MetadataToken);
                if (fTok == 0 || !idx.FieldsByToken.TryGetValue(fTok, out var fi)) continue;

                var ctorParams = DecodeCallParamCount(md, ins.MetadataToken);
                // ExecutionAndPublication is the default for 1-arg `Lazy(Func<T>)`, or 2-arg with `isThreadSafe == true` (1)
                // or `LazyThreadSafetyMode.ExecutionAndPublication` (2). Skip `None` (0) and `PublicationOnly` (1 when mode enum).
                var isSyncInit = ctorParams == 1
                    || (ctorParams == 2 && i > 0 && insns[i - 1].HasIntOperand && insns[i - 1].IntOperand != 0);
                if (!isSyncInit) continue;

                var factoryToken = 0;
                for (var back = i - 1; back >= Math.Max(0, i - 8); back--)
                {
                    if (insns[back].OpCode == OpCodes.Ldftn && insns[back].MetadataToken != 0)
                    {
                        factoryToken = ResolveLocalMethodToken(md, insns[back].MetadataToken);
                        break;
                    }
                }
                if (factoryToken != 0 && idx.ConcurrencyRelevantTokens.Contains(factoryToken))
                {
                    idx.LazyFieldFactories[fi.FullName] = factoryToken;
                }
            }
        }
        if (idx.LazyFieldFactories.Count > 0)
        {
            foreach (var m in idx.MethodsByToken.Values)
            {
                if (m.Instructions == null) continue;
                foreach (var ins in m.Instructions)
                {
                    if ((ins.OpCode == OpCodes.Ldfld || ins.OpCode == OpCodes.Ldsfld) && ins.MetadataToken != 0)
                    {
                        var fTok = ResolveLocalFieldToken(md, ins.MetadataToken);
                        if (fTok != 0 && idx.FieldsByToken.TryGetValue(fTok, out var fi) && idx.LazyFieldFactories.ContainsKey(fi.FullName))
                        {
                            idx.ConcurrencyRelevantTokens.Add(m.Token);
                            break;
                        }
                    }
                }
            }
        }

        return idx;
    }

    private static bool ContainsVolatileRead(MetadataReader md, List<ConcurrencyIlInstruction> insns)
    {
        foreach (var ins in insns)
        {
            if ((ins.OpCode == OpCodes.Call || ins.OpCode == OpCodes.Callvirt) && ins.MetadataToken != 0)
            {
                var (decl, name) = IlBytecodeAnalyzer.ResolveMemberName(md, ins.MetadataToken);
                if (decl == "System.Threading.Volatile" && name == "Read") return true;
            }
        }
        return false;
    }

    private static bool IsConcurrencyTrigger(string decl, string member) =>
        decl is "System.Threading.Monitor"
            or "System.Threading.Lock"
            or "System.Threading.Lock+Scope"
            or "System.Threading.ReaderWriterLockSlim"
            or "System.Threading.SemaphoreSlim"
            or "System.Threading.Mutex"
            or "System.Threading.Interlocked"
            or "System.Threading.Volatile"
            or "System.Threading.Thread"
            or "System.Threading.ThreadPool"
            or "System.Threading.Timer"
            or "System.Threading.Tasks.Parallel"
        || (decl == "System.Threading.CancellationToken" && member is "Register" or "UnsafeRegister")
        || (decl == "System.Threading.CancellationTokenRegistration" && member == "Dispose")
        || (decl is "System.Threading.Tasks.TaskCompletionSource" or "System.Threading.Tasks.TaskCompletionSource`1")
        || (decl == "System.Threading.Tasks.Task" && member is "Run" or "Wait" or "WaitAll" or "WaitAny" or "WhenAll" or "ContinueWith" or "get_Result")
        || (decl == "System.Threading.Tasks.Task`1" && member is "get_Result" or "Wait" or "ContinueWith")
        || (decl == "System.Threading.Tasks.TaskFactory" && member == "StartNew")
        || (decl.StartsWith("System.Runtime.CompilerServices.TaskAwaiter", StringComparison.Ordinal) && member == "GetResult")
        || (decl.StartsWith("System.Runtime.CompilerServices.ValueTaskAwaiter", StringComparison.Ordinal) && member == "GetResult");

    private static bool IsUnmodeledSignalingCall(string decl, string member) =>
        UnmodeledSignalingTypes.Contains(decl)
        || decl.StartsWith("System.Threading.Channels.", StringComparison.Ordinal)
        || (decl == "System.Threading.Monitor" && member is "Pulse" or "PulseAll");

    private static bool IsClosureOrDisplayType(string fullType) =>
        fullType.Contains("<>c", StringComparison.Ordinal)
        || fullType.Contains(">d__", StringComparison.Ordinal);

    private static bool IsExternallyVisibleType(MetadataReader md, TypeDefinitionHandle typeHandle)
    {
        var cur = typeHandle;
        while (!cur.IsNil)
        {
            var td = md.GetTypeDefinition(cur);
            var vis = td.Attributes & TypeAttributes.VisibilityMask;
            var declaring = td.GetDeclaringType();
            if (declaring.IsNil)
            {
                return vis == TypeAttributes.Public;
            }
            if (vis is not (TypeAttributes.NestedPublic or TypeAttributes.NestedFamily or TypeAttributes.NestedFamORAssem))
            {
                return false;
            }
            cur = declaring;
        }
        return false;
    }

    private static string StripCompilerGeneratedNesting(string fullType)
    {
        var idx = fullType.IndexOf("+<", StringComparison.Ordinal);
        return idx > 0 ? fullType[..idx] : fullType;
    }

    #endregion

    #region Stage 2: Bounded Abstract IL Interpreter

    private sealed class AnalysisSession
    {
        public AssemblyIndex Index { get; }
        public MetadataReader Md { get; }
        public MetadataReader? Pdb { get; }
        public string RootDir { get; }
        public string RelDll { get; }

        public List<LockEdgeEvent> LockEdges { get; } = [];
        public List<SemaphoreReentryEvent> SemaphoreReentries { get; } = [];
        public List<WaitUnderLockEvent> WaitsUnderLock { get; } = [];
        public List<FieldAccessEvent> FieldAccesses { get; } = [];
        public List<(MethodDefinitionHandle MethodHandle, int IlOffset, string RootMethodName, string FieldFullName)> TornNullableHashCodeWrites { get; } = [];
        public List<(MethodDefinitionHandle MethodHandle, int IlOffset, string RootMethodName, string LockKey, string LockDisplay, LockKind LockKind, string MethodName)> SyncTcsUnderLockEvents { get; } = [];
        public List<(MethodDefinitionHandle MethodHandle, int IlOffset, string RootMethodName, string LockDisplay, LockKind Kind)> ThreadAffineLockAcrossAwaitEvents { get; } = [];
        public List<(MethodDefinitionHandle MethodHandle, int IlOffset, string RootMethodName, string Reason)> InvalidLockObjectEvents { get; } = [];
        public List<(MethodDefinitionHandle MethodHandle, int IlOffset, string RootMethodName, int EntryRunId, int StepIndex, string PublishedFieldFullName, string MutatedMember, List<string> PublishLockKeys)> PostPublicationMutations { get; } = [];
        public List<HbEdge> HbEdges { get; } = [];
        public Dictionary<string, SemaphoreTrackingInfo> Semaphores { get; } = new(StringComparer.Ordinal);
        public Dictionary<string, List<HeldLockEntry>> LocksAcquiredByUnit { get; } = new(StringComparer.Ordinal);
        public Dictionary<string, HashSet<string>> TaskNeedsGraph { get; } = new(StringComparer.Ordinal);
        public HashSet<string> AsyncContinuationUnits { get; } = new(StringComparer.Ordinal);
        public HashSet<string> SpawnedUnits { get; } = new(StringComparer.Ordinal);
        public HashSet<string> LoopAllocatedAllocs { get; } = new(StringComparer.Ordinal);
        public HashSet<int> RootsWithUnmodeledSignaling { get; } = [];
        public HashSet<int> RootsWithStrongUnmodeledSignaling { get; } = [];
        public Dictionary<string, string> UnitToEntryRoot { get; } = new(StringComparer.Ordinal);
        public Dictionary<(string UnitId, string FieldFullName), int> EarliestCasStep { get; } = [];
        public int TotalRemainingSteps { get; private set; } = MaxTotalStepsPerAssembly;

        private int _nextAllocId;
        private int _nextUnitId;
        private int _nextEntryRunId;
        private readonly Dictionary<int, List<(int Offset, string File, int Line)>> _seqPointCache = [];

        public AnalysisSession(AssemblyIndex index, MetadataReader md, MetadataReader? pdb, string rootDir, string relDll)
        {
            Index = index;
            Md = md;
            Pdb = pdb;
            RootDir = rootDir;
            RelDll = relDll;
        }

        public string NextAlloc(string prefix) => $"{prefix}#{++_nextAllocId}";
        public string NextUnit(string prefix, string entryRoot)
        {
            var id = $"{prefix}#{++_nextUnitId}";
            UnitToEntryRoot[id] = entryRoot;
            return id;
        }

        public SemaphoreTrackingInfo GetOrAddSemaphore(string key)
        {
            if (!Semaphores.TryGetValue(key, out var info))
            {
                info = new SemaphoreTrackingInfo { SemKey = key };
                Semaphores[key] = info;
            }
            return info;
        }

        public void RecordUnitLock(string unitId, HeldLockEntry entry)
        {
            if (!LocksAcquiredByUnit.TryGetValue(unitId, out var list))
            {
                list = [];
                LocksAcquiredByUnit[unitId] = list;
            }
            list.Add(entry);
        }

        public void AddTaskNeed(string parentTaskUnit, string childTaskUnit)
        {
            if (string.IsNullOrEmpty(parentTaskUnit) || string.IsNullOrEmpty(childTaskUnit) || parentTaskUnit == childTaskUnit)
                return;
            if (!TaskNeedsGraph.TryGetValue(parentTaskUnit, out var set))
            {
                set = new HashSet<string>(StringComparer.Ordinal);
                TaskNeedsGraph[parentTaskUnit] = set;
            }
            set.Add(childTaskUnit);
        }

        public (string File, int Line) ResolveLoc(MethodDefinitionHandle mh, int ilOffset)
        {
            var token = MetadataTokens.GetToken(mh);
            if (!_seqPointCache.TryGetValue(token, out var pts))
            {
                pts = IlBytecodeAnalyzer.LoadSequencePoints(Pdb, mh);
                _seqPointCache[token] = pts;
            }
            return IlBytecodeAnalyzer.ResolveLocation(pts, ilOffset, RootDir, RelDll);
        }

        public void AnalyzeEntrypoint(MethodMetadataInfo entry)
        {
            if (TotalRemainingSteps <= 0) return;

            var entryRunId = ++_nextEntryRunId;
            var rootUnit = NextUnit($"U_{entry.Name}", entry.FullName);
            var heap = new Dictionary<string, Dictionary<string, SymVal>>(StringComparer.Ordinal);
            var args = new SymVal[entry.ParameterCount + (entry.IsStatic ? 0 : 1)];
            var argOffset = 0;
            if (!entry.IsStatic)
            {
                args[0] = SymVal.ThisSym(entry.DeclaringType);
                argOffset = 1;
            }
            for (var i = 0; i < entry.ParameterCount; i++)
            {
                args[argOffset + i] = SymVal.ParamSym(i);
            }

            var stepCap = Math.Min(MaxStepsPerEntry, TotalRemainingSteps);
            var execBudget = new EntryBudget(stepCap, MaxBranchesPerEntry);
            var state = new ExecState(
                UnitId: rootUnit,
                EntryRunId: entryRunId,
                EntryRootName: entry.FullName,
                Heap: heap,
                HeldLocks: [],
                Guards: [],
                InitializedCctors: new HashSet<string>(StringComparer.Ordinal) { entry.DeclaringType },
                EnclosingHasUnmodeledSignaling: entry.HasUnmodeledSignaling,
                StepCounter: new StepBox(),
                Budget: execBudget,
                IsOpenWorldUnit: !entry.IsCompilerGenerated,
                IsSpawningCtorEntry: Index.SpawningConstructors.Contains(entry.Token),
                PublishedAllocs: new Dictionary<string, string>(StringComparer.Ordinal),
                PublishedFields: new Dictionary<string, string>(StringComparer.Ordinal));

            _ = ExecuteMethod(entry, args, state, depth: 0, startOffset: 0, stopAtFirstAwait: false);
            TotalRemainingSteps -= Math.Max(0, stepCap - execBudget.RemainingSteps);
        }

        private sealed class StepBox
        {
            public int Value;
            public int Next() => ++Value;
        }

        private sealed class EntryBudget(int maxSteps, int maxBranches)
        {
            public int RemainingSteps = maxSteps;
            public int RemainingBranches = maxBranches;
            public int NextBranchSplitId;
        }

        private sealed class ExecState(
            string UnitId,
            int EntryRunId,
            string EntryRootName,
            Dictionary<string, Dictionary<string, SymVal>> Heap,
            List<HeldLockEntry> HeldLocks,
            List<GuardAtom> Guards,
            HashSet<string> InitializedCctors,
            bool EnclosingHasUnmodeledSignaling,
            StepBox StepCounter,
            EntryBudget Budget,
            bool IsOpenWorldUnit,
            bool IsSpawningCtorEntry,
            Dictionary<string, string> PublishedAllocs,
            Dictionary<string, string> PublishedFields)
        {
            public string UnitId { get; } = UnitId;
            public int EntryRunId { get; } = EntryRunId;
            public string EntryRootName { get; } = EntryRootName;
            public Dictionary<string, Dictionary<string, SymVal>> Heap { get; } = Heap;
            public List<HeldLockEntry> HeldLocks { get; } = HeldLocks;
            public List<GuardAtom> Guards { get; } = Guards;
            public HashSet<string> InitializedCctors { get; } = InitializedCctors;
            public bool EnclosingHasUnmodeledSignaling { get; set; } = EnclosingHasUnmodeledSignaling;
            public StepBox StepCounter { get; } = StepCounter;
            public EntryBudget Budget { get; } = Budget;
            public bool IsOpenWorldUnit { get; } = IsOpenWorldUnit;
            public bool IsSpawningCtorEntry { get; } = IsSpawningCtorEntry;
            public Dictionary<string, string> PublishedAllocs { get; } = PublishedAllocs;
            public Dictionary<string, string> PublishedFields { get; } = PublishedFields;

            public ExecState ForkBranch(GuardAtom? extraGuard)
            {
                var nextGuards = new List<GuardAtom>(Guards);
                if (extraGuard.HasValue) nextGuards.Add(extraGuard.Value);
                return new ExecState(
                    UnitId,
                    EntryRunId,
                    EntryRootName,
                    Heap,
                    new List<HeldLockEntry>(HeldLocks),
                    nextGuards,
                    new HashSet<string>(InitializedCctors, StringComparer.Ordinal),
                    EnclosingHasUnmodeledSignaling,
                    StepCounter,
                    Budget,
                    IsOpenWorldUnit,
                    IsSpawningCtorEntry,
                    new Dictionary<string, string>(PublishedAllocs, StringComparer.Ordinal),
                    new Dictionary<string, string>(PublishedFields, StringComparer.Ordinal));
            }

            public ExecState SpawnChildUnit(string childUnitId) =>
                new(
                    childUnitId,
                    EntryRunId,
                    EntryRootName,
                    Heap,
                    [],
                    new List<GuardAtom>(Guards),
                    new HashSet<string>(InitializedCctors, StringComparer.Ordinal),
                    EnclosingHasUnmodeledSignaling,
                    new StepBox(),
                    Budget,
                    IsOpenWorldUnit: false,
                    IsSpawningCtorEntry: IsSpawningCtorEntry,
                    PublishedAllocs: new Dictionary<string, string>(StringComparer.Ordinal),
                    PublishedFields: new Dictionary<string, string>(StringComparer.Ordinal));
        }

        private SymVal ExecuteMethod(
            MethodMetadataInfo method,
            SymVal[] args,
            ExecState state,
            int depth,
            int startOffset,
            bool stopAtFirstAwait,
            SymVal[]? callerLocalsForByRef = null,
            SymVal[]? callerArgsForByRef = null,
            string? currentTaskUnitId = null,
            int moveNextEntryLockCount = -1)
        {
            if (depth > MaxCallDepth || state.Budget.RemainingSteps <= 0) return SymVal.UnknownVal;
            var insns = method.Instructions;
            if (insns == null || insns.Count == 0) return SymVal.UnknownVal;

            if (method.HasUnmodeledSignaling)
            {
                state.EnclosingHasUnmodeledSignaling = true;
                RootsWithUnmodeledSignaling.Add(state.EntryRunId);
            }
            if (method.HasStrongUnmodeledSignaling)
            {
                RootsWithStrongUnmodeledSignaling.Add(state.EntryRunId);
            }

            // Acquire implicit CLR type-initializer lock for `.cctor` entrypoints
            HeldLockEntry? cctorLock = null;
            if (depth == 0 && method.IsStaticConstructor)
            {
                cctorLock = AcquireLock(
                    SymVal.CctorLockSym(method.DeclaringType),
                    LockKind.TypeInitializer,
                    isBlocking: true,
                    isReentrant: true,
                    isExclusive: true,
                    method,
                    0,
                    state);
            }

            // Acquire implicit lock for [MethodImpl(MethodImplOptions.Synchronized)]
            HeldLockEntry? syncMethodLock = null;
            if (method.IsSynchronized)
            {
                var lockObj = method.IsStatic
                    ? SymVal.TypeObjSym(method.DeclaringType)
                    : (args.Length > 0 ? args[0] : SymVal.ThisSym(method.DeclaringType));
                syncMethodLock = AcquireLock(lockObj, LockKind.Monitor, isBlocking: true, isReentrant: true, isExclusive: true, method, 0, state);
            }

            var offsetToIdx = new Dictionary<int, int>(insns.Count);
            for (var i = 0; i < insns.Count; i++)
            {
                offsetToIdx[insns[i].Offset] = i;
            }

            var loopOffsets = ComputeLoopOffsets(insns);
            var startIdx = offsetToIdx.TryGetValue(startOffset, out var si) ? si : 0;

            var worklist = new Stack<(int Idx, Stack<SymVal> EvalStack, SymVal[] Locals, ExecState St, Dictionary<int, int> Visits, Stack<int> FinallyReturnTargets, bool InVolatile)>();
            var initialLocals = new SymVal[64];
            Array.Fill(initialLocals, SymVal.UnknownVal);
            if (method.IsAsyncStateMachineMoveNext && startOffset > 0)
            {
                // Phase-2 post-await resume jumps past GetResult() and Roslyn's `num = (this.<>1__state = -1);`
                // prologue. Seed the cached state local with -1 so finally-block guards (`if (num < 0) Monitor.Exit(...)`)
                // do not fork an impossible suspended-state path that skips releasing the lock.
                var stateLocalIdx = -1;
                var scanLimit = Math.Min(insns.Count - 1, 12);
                for (var k = 0; k < scanLimit; k++)
                {
                    if (insns[k].OpCode == OpCodes.Ldfld)
                    {
                        var (_, fFullName, fi) = ResolveField(insns[k].MetadataToken);
                        if ((fi != null && fi.Name == "<>1__state")
                            || fFullName.EndsWith(".<>1__state", StringComparison.Ordinal))
                        {
                            var stIdx = k + 1;
                            if (stIdx < insns.Count && insns[stIdx].OpCode == OpCodes.Dup) stIdx++;
                            if (stIdx < insns.Count && IsStloc(insns[stIdx].OpCode) && insns[stIdx].VarIndex >= 0)
                            {
                                stateLocalIdx = insns[stIdx].VarIndex;
                                break;
                            }
                        }
                    }
                }
                if (stateLocalIdx < 0)
                {
                    stateLocalIdx = 0;
                }
                if (stateLocalIdx < initialLocals.Length)
                {
                    initialLocals[stateLocalIdx] = SymVal.Const(-1);
                }
            }
            worklist.Push((startIdx, new Stack<SymVal>(), initialLocals, state.ForkBranch(null), new Dictionary<int, int>(), new Stack<int>(), false));

            SymVal returnVal = SymVal.UnknownVal;
            List<HeldLockEntry>? bestNormalRetLocks = null;

            while (worklist.Count > 0 && state.Budget.RemainingSteps > 0)
            {
                var (idx, eval, locals, curState, visits, finallyReturns, volatileNext) = worklist.Pop();
                var curVolatile = volatileNext;

                while (idx >= 0 && idx < insns.Count && curState.Budget.RemainingSteps > 0)
                {
                    curState.Budget.RemainingSteps--;
                    var ins = insns[idx];
                    var op = ins.OpCode;

                    if (loopOffsets.Contains(ins.Offset))
                    {
                        var count = visits.GetValueOrDefault(ins.Offset);
                        if (count >= MaxLoopVisitsPerOffset)
                        {
                            break;
                        }
                        visits[ins.Offset] = count + 1;
                    }

                    if (op == OpCodes.Volatile)
                    {
                        curVolatile = true;
                        idx++;
                        continue;
                    }

                    var isVolatileNow = curVolatile;
                    curVolatile = false;

                    // --- Constants & Loads ---
                    if (ins.HasIntOperand && IsLdcI4(op))
                    {
                        eval.Push(SymVal.Const(ins.IntOperand));
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Ldnull)
                    {
                        eval.Push(SymVal.NullVal);
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Ldstr)
                    {
                        eval.Push(SymVal.StringLitSym());
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Box)
                    {
                        _ = PopSafe(eval);
                        var boxedType = ResolveTokenTypeName(ins.MetadataToken);
                        eval.Push(SymVal.BoxedSym(boxedType));
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Ldtoken)
                    {
                        var tn = ResolveTokenTypeName(ins.MetadataToken);
                        eval.Push(SymVal.TypeObjSym(tn));
                        idx++;
                        continue;
                    }
                    if (IsLdarg(op))
                    {
                        var aIdx = ins.VarIndex;
                        eval.Push(aIdx >= 0 && aIdx < args.Length ? args[aIdx] : SymVal.UnknownVal);
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Ldarga || op == OpCodes.Ldarga_S)
                    {
                        eval.Push(SymVal.ByRefArgSym(ins.VarIndex));
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Starg || op == OpCodes.Starg_S)
                    {
                        var v = PopSafe(eval);
                        if (ins.VarIndex >= 0 && ins.VarIndex < args.Length) args[ins.VarIndex] = v;
                        idx++;
                        continue;
                    }
                    if (IsLdloc(op))
                    {
                        var lIdx = ins.VarIndex;
                        eval.Push(lIdx >= 0 && lIdx < locals.Length ? locals[lIdx] : SymVal.UnknownVal);
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Ldloca || op == OpCodes.Ldloca_S)
                    {
                        eval.Push(SymVal.ByRefLocalSym(ins.VarIndex));
                        idx++;
                        continue;
                    }
                    if (IsStloc(op))
                    {
                        var v = PopSafe(eval);
                        if (ins.VarIndex >= 0 && ins.VarIndex < locals.Length) locals[ins.VarIndex] = v;
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Dup)
                    {
                        var top = eval.Count > 0 ? eval.Peek() : SymVal.UnknownVal;
                        eval.Push(top);
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Pop)
                    {
                        _ = PopSafe(eval);
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Initobj)
                    {
                        var dest = PopSafe(eval);
                        var tn = ResolveTokenTypeName(ins.MetadataToken);
                        if (dest.Kind == SymValKind.ByRefLocal && dest.SlotIndex >= 0 && dest.SlotIndex < locals.Length)
                        {
                            locals[dest.SlotIndex] = SymVal.AllocSym(NextAlloc(ShortType(tn)), tn);
                        }
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Newarr)
                    {
                        _ = PopSafe(eval); // length
                        var tn = ResolveTokenTypeName(ins.MetadataToken);
                        eval.Push(SymVal.AllocSym(NextAlloc($"arr_{ShortType(tn)}"), $"{tn}[]"));
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Stelem || op == OpCodes.Stelem_I || op == OpCodes.Stelem_I1 || op == OpCodes.Stelem_I2
                        || op == OpCodes.Stelem_I4 || op == OpCodes.Stelem_I8 || op == OpCodes.Stelem_R4 || op == OpCodes.Stelem_R8
                        || op == OpCodes.Stelem_Ref)
                    {
                        var val = PopSafe(eval);
                        var arrIdx = PopSafe(eval);
                        var arr = PopSafe(eval);
                        if (arr.Kind == SymValKind.Alloc && arrIdx.Kind == SymValKind.ConstInt)
                        {
                            WriteHeapField(curState.Heap, arr.Id, $"[{arrIdx.IntValue}]", val);
                        }
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Ldelem || op == OpCodes.Ldelem_I || op == OpCodes.Ldelem_I1 || op == OpCodes.Ldelem_I2
                        || op == OpCodes.Ldelem_I4 || op == OpCodes.Ldelem_I8 || op == OpCodes.Ldelem_R4 || op == OpCodes.Ldelem_R8
                        || op == OpCodes.Ldelem_Ref || op == OpCodes.Ldelem_U1 || op == OpCodes.Ldelem_U2 || op == OpCodes.Ldelem_U4)
                    {
                        var arrIdx = PopSafe(eval);
                        var arr = PopSafe(eval);
                        if (arr.Kind == SymValKind.Alloc && arrIdx.Kind == SymValKind.ConstInt)
                        {
                            eval.Push(ReadHeapField(curState.Heap, arr.Id, $"[{arrIdx.IntValue}]"));
                        }
                        else
                        {
                            eval.Push(SymVal.UnknownVal);
                        }
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Ldelema)
                    {
                        _ = PopSafe(eval);
                        _ = PopSafe(eval);
                        eval.Push(SymVal.UnknownVal);
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Ldlen)
                    {
                        _ = PopSafe(eval);
                        eval.Push(SymVal.UnknownVal);
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Stind_Ref || op == OpCodes.Stind_I4 || op == OpCodes.Stind_I8 || op == OpCodes.Stind_I)
                    {
                        var val = PopSafe(eval);
                        var addr = PopSafe(eval);
                        WriteByRef(addr, val, locals, args, callerLocalsForByRef, callerArgsForByRef, curState.Heap);
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Ldind_Ref || op == OpCodes.Ldind_I4 || op == OpCodes.Ldind_I8 || op == OpCodes.Ldind_I)
                    {
                        var addr = PopSafe(eval);
                        eval.Push(ReadByRef(addr, locals, args, callerLocalsForByRef, callerArgsForByRef, curState.Heap));
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Ldftn || op == OpCodes.Ldvirtftn)
                    {
                        if (op == OpCodes.Ldvirtftn) _ = PopSafe(eval);
                        var mTok = ResolveLocalMethodToken(Md, ins.MetadataToken);
                        eval.Push(SymVal.DelegateSym(mTok, null));
                        idx++;
                        continue;
                    }

                    // --- Field Loads / Stores / Addresses ---
                    if (op == OpCodes.Ldfld || op == OpCodes.Ldsfld || op == OpCodes.Ldflda || op == OpCodes.Ldsflda)
                    {
                        var isStaticOp = op == OpCodes.Ldsfld || op == OpCodes.Ldsflda;
                        var isAddr = op == OpCodes.Ldflda || op == OpCodes.Ldsflda;
                        var obj = isStaticOp ? null : DerefContainer(PopSafe(eval), locals, args, callerLocalsForByRef, callerArgsForByRef);
                        var (fToken, fFullName, fInfo) = ResolveField(ins.MetadataToken);

                        if (isStaticOp && fInfo != null)
                        {
                            TouchStaticTypeCctor(fInfo.DeclaringType, method, ins.Offset, curState);
                        }

                        if (isAddr)
                        {
                            eval.Push(SymVal.ByRefFieldSym(obj, fFullName, fToken));
                            idx++;
                            continue;
                        }

                        var isVolatileField = isVolatileNow || (fInfo?.IsVolatile ?? false);
                        if (fInfo != null && (!fInfo.IsInitOnly || curState.IsSpawningCtorEntry) && !fInfo.IsThreadStatic && !IsSyntheticCachedDelegateField(fInfo.Name)
                            && !Index.AsyncStateMachineTypes.Contains(fInfo.DeclaringType))
                        {
                            var targetKey = BuildFieldTargetKey(isStaticOp, obj, fFullName);
                            if (!string.IsNullOrEmpty(targetKey))
                            {
                                RecordFieldAccess(
                                    curState, method, ins.Offset, targetKey, fFullName, fFullName,
                                    isVolatileField ? FieldAccessMode.AtomicRead : FieldAccessMode.PlainRead,
                                    isVolatileField, loopOffsets.Contains(ins.Offset),
                                    IsClosureOrDisplayType(fInfo.DeclaringType));
                            }
                        }

                        SymVal loaded;
                        if (isStaticOp)
                        {
                            if (fInfo != null && IsSyntheticCachedDelegateField(fInfo.Name))
                            {
                                // Roslyn cached lambda field (`<>c::<>9__*`): treat uninitialized as null so the
                                // initializer branch runs and binds the real delegate target.
                                loaded = ReadHeapField(curState.Heap, "$static", fFullName, defaultNull: true);
                            }
                            else
                            {
                                var fromHeap = ReadHeapField(curState.Heap, "$static", fFullName);
                                loaded = fromHeap.Kind != SymValKind.Unknown ? fromHeap : SymVal.StaticFieldSym(fFullName, fToken);
                            }
                        }
                        else if (obj != null && obj.Kind == SymValKind.Alloc)
                        {
                            var fromHeap = ReadHeapField(curState.Heap, obj.Id, fInfo?.Name ?? fFullName);
                            loaded = fromHeap.Kind != SymValKind.Unknown
                                ? fromHeap
                                : new SymVal(SymValKind.InstanceField, fInfo?.Name ?? fFullName, TargetToken: fToken, BaseVal: obj);
                        }
                        else if (obj != null && obj.IsDefiniteLockIdentity)
                        {
                            loaded = new SymVal(SymValKind.InstanceField, fInfo?.Name ?? fFullName, TargetToken: fToken, BaseVal: obj);
                        }
                        else
                        {
                            loaded = SymVal.UnknownVal;
                        }

                        eval.Push(loaded);
                        idx++;
                        continue;
                    }

                    if (op == OpCodes.Stfld || op == OpCodes.Stsfld)
                    {
                        var isStaticOp = op == OpCodes.Stsfld;
                        var val = PopSafe(eval);
                        var obj = isStaticOp ? null : DerefContainer(PopSafe(eval), locals, args, callerLocalsForByRef, callerArgsForByRef);
                        var (fToken, fFullName, fInfo) = ResolveField(ins.MetadataToken);

                        if (isStaticOp && fInfo != null)
                        {
                            TouchStaticTypeCctor(fInfo.DeclaringType, method, ins.Offset, curState);
                        }

                        if (isStaticOp)
                        {
                            WriteHeapField(curState.Heap, "$static", fFullName, val);
                        }
                        else if (obj != null && obj.Kind == SymValKind.Alloc)
                        {
                            WriteHeapField(curState.Heap, obj.Id, fInfo?.Name ?? fFullName, val);
                        }

                        // Round 14 (broken DCL / unsafe publication): track newly allocated objects published to
                        // shared `this`/static fields under an exclusive lock on the current path, and flag subsequent mutations.
                        if (fInfo != null && !fInfo.IsThreadStatic && !IsClosureOrDisplayType(fInfo.DeclaringType)
                            && !Index.AsyncStateMachineTypes.Contains(fInfo.DeclaringType)
                            && !method.IsConstructor && !method.IsStaticConstructor
                            && !curState.HeldLocks.Any(h => h.Kind == LockKind.TypeInitializer))
                        {
                            var isSharedContainer = isStaticOp || (obj != null && obj.Kind == SymValKind.This);
                            if (isSharedContainer && val.Kind == SymValKind.Alloc && curState.HeldLocks.Any(h => h.IsExclusive && h.Kind != LockKind.TypeInitializer))
                            {
                                curState.PublishedAllocs[val.Id] = fFullName;
                                var pubTargetKey = BuildFieldTargetKey(isStaticOp, obj, fFullName);
                                if (!string.IsNullOrEmpty(pubTargetKey))
                                {
                                    curState.PublishedFields[pubTargetKey] = fFullName;
                                }
                            }
                            else if (!isStaticOp && obj != null)
                            {
                                var pubLocks = curState.HeldLocks.Where(h => h.IsExclusive).Select(h => h.LockKey).Distinct(StringComparer.Ordinal).ToList();
                                if (obj.Kind == SymValKind.Alloc
                                    && curState.PublishedAllocs.TryGetValue(obj.Id, out var pubAllocField))
                                {
                                    PostPublicationMutations.Add((method.Handle, ins.Offset, curState.EntryRootName, curState.EntryRunId, curState.StepCounter.Next(), pubAllocField, fInfo.Name, pubLocks));
                                }
                                else if (obj.Kind is SymValKind.InstanceField or SymValKind.StaticField
                                    && obj.TargetToken != 0
                                    && Index.FieldsByToken.TryGetValue(obj.TargetToken, out var ownerFi))
                                {
                                    var ownerKey = BuildFieldTargetKey(ownerFi.IsStatic, obj.BaseVal, ownerFi.FullName);
                                    if (!string.IsNullOrEmpty(ownerKey)
                                        && curState.PublishedFields.TryGetValue(ownerKey, out var pubFldName))
                                    {
                                        PostPublicationMutations.Add((method.Handle, ins.Offset, curState.EntryRootName, curState.EntryRunId, curState.StepCounter.Next(), pubFldName, fInfo.Name, pubLocks));
                                    }
                                }
                            }
                        }

                        var isVolatileField = isVolatileNow || (fInfo?.IsVolatile ?? false) || Index.MethodsWithMemoryBarrier.Contains(method.Token);
                        if (fInfo != null && (!fInfo.IsInitOnly || curState.IsSpawningCtorEntry) && !fInfo.IsThreadStatic && !IsSyntheticCachedDelegateField(fInfo.Name)
                            && !Index.AsyncStateMachineTypes.Contains(fInfo.DeclaringType) && (!method.IsConstructor || curState.IsSpawningCtorEntry))
                        {
                            if (!isStaticOp
                                && fInfo.IsNullableValueType
                                && !isVolatileField
                                && !(Index.ValueTypes.Contains(fInfo.DeclaringType) && !Index.PublicTypes.Contains(fInfo.DeclaringType))
                                && method.IsVirtual && !method.IsStatic
                                && ((method.Name == "GetHashCode" && method.ParameterCount == 0)
                                    || (method.Name == "ToString" && method.ParameterCount == 0)
                                    || (method.Name == "Equals" && method.ParameterCount == 1))
                                && curState.HeldLocks.All(h => !h.IsExclusive))
                            {
                                TornNullableHashCodeWrites.Add((method.Handle, ins.Offset, curState.EntryRootName, fFullName));
                            }

                            var targetKey = BuildFieldTargetKey(isStaticOp, obj, fFullName);
                            if (!string.IsNullOrEmpty(targetKey))
                            {
                                RecordFieldAccess(
                                    curState, method, ins.Offset, targetKey, fFullName, fFullName,
                                    isVolatileField ? FieldAccessMode.AtomicWrite : FieldAccessMode.PlainWrite,
                                    isVolatileField, loopOffsets.Contains(ins.Offset),
                                    IsClosureOrDisplayType(fInfo.DeclaringType),
                                    isConstantOrNullWrite: val.Kind is SymValKind.ConstInt or SymValKind.Null);
                            }
                        }

                        idx++;
                        continue;
                    }

                    // --- Comparisons & Arithmetic ---
                    if (op == OpCodes.Ceq || op == OpCodes.Clt || op == OpCodes.Clt_Un || op == OpCodes.Cgt || op == OpCodes.Cgt_Un)
                    {
                        var r = PopSafe(eval);
                        var l = PopSafe(eval);
                        var cmpOp = op == OpCodes.Ceq ? GuardOp.Eq : (op == OpCodes.Clt || op == OpCodes.Clt_Un ? GuardOp.Lt : GuardOp.Gt);
                        eval.Push(SymVal.CompareSym(l, cmpOp, r));
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Add || op == OpCodes.Sub || op == OpCodes.Mul || op == OpCodes.Div || op == OpCodes.Rem
                        || op == OpCodes.And || op == OpCodes.Or || op == OpCodes.Xor || op == OpCodes.Shl || op == OpCodes.Shr || op == OpCodes.Shr_Un)
                    {
                        var r = PopSafe(eval);
                        var l = PopSafe(eval);
                        if (l.Kind == SymValKind.ConstInt && r.Kind == SymValKind.ConstInt)
                        {
                            long res = op == OpCodes.Add ? l.IntValue + r.IntValue
                                : op == OpCodes.Sub ? l.IntValue - r.IntValue
                                : op == OpCodes.Mul ? l.IntValue * r.IntValue
                                : (op == OpCodes.Div && r.IntValue != 0) ? l.IntValue / r.IntValue
                                : 0;
                            eval.Push(SymVal.Const(res));
                        }
                        else
                        {
                            eval.Push(SymVal.UnknownVal);
                        }
                        idx++;
                        continue;
                    }
                    if (op == OpCodes.Neg || op == OpCodes.Not || op == OpCodes.Conv_I || op == OpCodes.Conv_I4 || op == OpCodes.Conv_I8
                        || op == OpCodes.Conv_U || op == OpCodes.Conv_U4 || op == OpCodes.Conv_U8 || op == OpCodes.Conv_R4 || op == OpCodes.Conv_R8
                        || op == OpCodes.Box || op == OpCodes.Unbox_Any || op == OpCodes.Castclass || op == OpCodes.Isinst || op == OpCodes.Ldlen)
                    {
                        var v = PopSafe(eval);
                        eval.Push(op == OpCodes.Box || op == OpCodes.Castclass || op == OpCodes.Unbox_Any ? v : SymVal.UnknownVal);
                        idx++;
                        continue;
                    }

                    // --- Calls & Object Construction ---
                    if (op == OpCodes.Newobj || op == OpCodes.Call || op == OpCodes.Callvirt)
                    {
                        var hitAwaitStop = HandleCallOrNewobj(
                            ins, method, eval, locals, args, curState, depth,
                            loopOffsets.Contains(ins.Offset), stopAtFirstAwait,
                            callerLocalsForByRef, callerArgsForByRef, currentTaskUnitId, moveNextEntryLockCount);
                        if (hitAwaitStop)
                        {
                            break;
                        }
                        idx++;
                        continue;
                    }

                    // --- Control Flow (Try/Finally, Branches, Return) ---
                    if (op == OpCodes.Br || op == OpCodes.Br_S)
                    {
                        idx = offsetToIdx.TryGetValue(ins.BranchTarget, out var tIdx) ? tIdx : -1;
                        continue;
                    }
                    if (op == OpCodes.Leave || op == OpCodes.Leave_S)
                    {
                        eval.Clear();
                        var targetOffset = ins.BranchTarget;
                        var enclosingFinallies = FindEnclosingFinallyHandlers(method.ExceptionClauses, ins.Offset, targetOffset);
                        if (enclosingFinallies.Count > 0)
                        {
                            // Push final target first, then outer-to-inner finally handlers so innermost runs first
                            finallyReturns.Push(targetOffset);
                            for (var fi = enclosingFinallies.Count - 1; fi >= 1; fi--)
                            {
                                finallyReturns.Push(enclosingFinallies[fi]);
                            }
                            idx = offsetToIdx.TryGetValue(enclosingFinallies[0], out var fIdx) ? fIdx : -1;
                        }
                        else
                        {
                            idx = offsetToIdx.TryGetValue(targetOffset, out var tIdx) ? tIdx : -1;
                        }
                        continue;
                    }
                    if (op == OpCodes.Endfinally)
                    {
                        eval.Clear();
                        if (finallyReturns.Count > 0)
                        {
                            var resumeOff = finallyReturns.Pop();
                            idx = offsetToIdx.TryGetValue(resumeOff, out var rIdx) ? rIdx : -1;
                        }
                        else
                        {
                            break;
                        }
                        continue;
                    }
                    if (op == OpCodes.Ret)
                    {
                        if (!method.ReturnsVoid && eval.Count > 0)
                        {
                            var retCandidate = eval.Pop();
                            if (returnVal.Kind == SymValKind.Unknown
                                || (returnVal.Kind != SymValKind.TaskObj && retCandidate.Kind != SymValKind.Unknown)
                                || retCandidate.Kind == SymValKind.TaskObj)
                            {
                                returnVal = retCandidate;
                            }
                        }
                        if (bestNormalRetLocks == null)
                        {
                            bestNormalRetLocks = [.. curState.HeldLocks];
                        }
                        else
                        {
                            // Must-hold lattice meet across normal return paths: a lock is guaranteed
                            // held after a callee returns only if held on ALL normal return paths
                            // (prevents dual-mode lock wrappers like Monitor-vs-SemaphoreSlim from
                            // propagating one branch's lock as unconditionally held).
                            bestNormalRetLocks.RemoveAll(e =>
                                !curState.HeldLocks.Any(c => c.LockKey == e.LockKey && c.Kind == e.Kind));
                        }
                        break;
                    }
                    if (op == OpCodes.Throw || op == OpCodes.Rethrow)
                    {
                        break;
                    }
                    if (IsConditionalBranch(op))
                    {
                        var (takenGuard, fallGuard, knownTaken) = EvaluateConditionalBranch(op, eval);
                        var targetIdx = offsetToIdx.TryGetValue(ins.BranchTarget, out var ti) ? ti : -1;
                        var fallIdx = idx + 1 < insns.Count ? idx + 1 : -1;

                        if (knownTaken == true)
                        {
                            idx = targetIdx;
                            continue;
                        }
                        if (knownTaken == false)
                        {
                            idx = fallIdx;
                            continue;
                        }

                        // Fork both branches within budget so cold paths (e.g., `if (rareError)`) are explored.
                        // Loop back-edges are already strictly bounded by `MaxLoopVisitsPerOffset` and `RemainingSteps`,
                        // so do not let downstream post-loop branches starve a loop's 2nd iteration (e.g., spawning
                        // concurrent `Task.Run`/`ContinueWith` callbacks inside a `foreach` loop).
                        var isLoopBackEdge = targetIdx >= 0 && targetIdx < idx && loopOffsets.Contains(ins.BranchTarget);
                        var backEdgeAllowed = isLoopBackEdge && visits.GetValueOrDefault(ins.BranchTarget) < MaxLoopVisitsPerOffset;
                        if (targetIdx >= 0 && targetIdx != fallIdx && (curState.Budget.RemainingBranches > 0 || backEdgeAllowed))
                        {
                            // For acyclic uninterpreted branches (e.g., `if (!vt.IsCompletedSuccessfully) return Awaited(...);`),
                            // synthesize a fresh symbolic predicate `br_k` so GuardRefuter proves the taken and fallthrough
                            // paths (and any tasks/continuations spawned solely on one side) are mutually exclusive.
                            if (!takenGuard.HasValue && !fallGuard.HasValue && !loopOffsets.Contains(ins.Offset) && !isLoopBackEdge)
                            {
                                var brVar = $"br_{++curState.Budget.NextBranchSplitId}";
                                takenGuard = new GuardAtom(brVar, GuardOp.Eq, string.Empty, 1);
                                fallGuard = new GuardAtom(brVar, GuardOp.Eq, string.Empty, 0);
                            }

                            if (!backEdgeAllowed && curState.Budget.RemainingBranches > 0)
                            {
                                curState.Budget.RemainingBranches--;
                            }
                            var takenState = curState.ForkBranch(takenGuard);
                            if (GuardRefuter.AreJointlySatisfiable(takenState.Guards))
                            {
                                worklist.Push((
                                    targetIdx,
                                    CloneStack(eval),
                                    (SymVal[])locals.Clone(),
                                    takenState,
                                    new Dictionary<int, int>(visits),
                                    CloneIntStack(finallyReturns),
                                    false));
                            }
                        }

                        if (fallGuard.HasValue)
                        {
                            curState = curState.ForkBranch(fallGuard);
                            if (!GuardRefuter.AreJointlySatisfiable(curState.Guards)) break;
                        }
                        idx = fallIdx;
                        continue;
                    }
                    if (op == OpCodes.Switch)
                    {
                        _ = PopSafe(eval);
                        if (ins.SwitchTargets != null)
                        {
                            // Explore state-machine / switch targets within branch budget
                            foreach (var swOff in ins.SwitchTargets)
                            {
                                if (curState.Budget.RemainingBranches <= 0) break;
                                if (!offsetToIdx.TryGetValue(swOff, out var swIdx)) continue;
                                curState.Budget.RemainingBranches--;
                                worklist.Push((
                                    swIdx,
                                    CloneStack(eval),
                                    (SymVal[])locals.Clone(),
                                    curState.ForkBranch(null),
                                    new Dictionary<int, int>(visits),
                                    CloneIntStack(finallyReturns),
                                    false));
                            }
                        }
                        idx++;
                        continue;
                    }

                    idx++;
                }
            }

            if (!stopAtFirstAwait && bestNormalRetLocks != null)
            {
                state.HeldLocks.Clear();
                state.HeldLocks.AddRange(bestNormalRetLocks);
            }

            if (syncMethodLock.HasValue)
            {
                ReleaseLock(syncMethodLock.Value.LockKey, LockKind.Monitor, state);
            }
            if (cctorLock.HasValue)
            {
                ReleaseLock(cctorLock.Value.LockKey, LockKind.TypeInitializer, state);
            }

            return returnVal;
        }

        private bool HandleCallOrNewobj(
            ConcurrencyIlInstruction ins,
            MethodMetadataInfo caller,
            Stack<SymVal> eval,
            SymVal[] locals,
            SymVal[] args,
            ExecState state,
            int depth,
            bool isInLoop,
            bool stopAtFirstAwait,
            SymVal[]? callerLocalsForByRef,
            SymVal[]? callerArgsForByRef,
            string? currentTaskUnitId,
            int moveNextEntryLockCount = -1)
        {
            var isNewobj = ins.OpCode == OpCodes.Newobj;
            var (declType, memberName) = IlBytecodeAnalyzer.ResolveMemberName(Md, ins.MetadataToken);
            var (sigParamCount, sigReturnsVoid, hasThis) = DecodeCallSignature(ins.MetadataToken);
            var argCount = isNewobj ? sigParamCount : sigParamCount + (hasThis ? 1 : 0);

            var callArgs = new SymVal[argCount];
            for (var i = argCount - 1; i >= 0; i--)
            {
                callArgs[i] = PopSafe(eval);
            }

            var decl = declType ?? string.Empty;
            var name = memberName ?? string.Empty;

            if (decl == "System.Type" && name == "get_TypeHandle" && callArgs.Length >= 1)
            {
                eval.Push(callArgs[0]);
                return false;
            }
            if (decl == "System.Runtime.CompilerServices.RuntimeHelpers" && name == "RunClassConstructor" && callArgs.Length >= 1)
            {
                if (!string.IsNullOrEmpty(callArgs[0].TypeName))
                {
                    TouchStaticTypeCctor(callArgs[0].TypeName, caller, ins.Offset, state);
                }
                return false;
            }
            if ((isNewobj || !hasThis) && !string.IsNullOrEmpty(decl))
            {
                TouchStaticTypeCctor(decl, caller, ins.Offset, state);
            }

            // --- 1. Object Creation (`newobj`) ---
            if (isNewobj)
            {
                // Delegate creation: `new Action(target, ldftn)` / `new ThreadStart(...)` / `new Func<Task>(...)`
                if (callArgs.Length == 2 && callArgs[1].Kind == SymValKind.Delegate)
                {
                    var del = callArgs[1] with { TargetVal = callArgs[0] };
                    eval.Push(del);
                    return false;
                }

                // `new Thread(ThreadStart)` -> create symbolic thread carrying delegate target
                if (decl == "System.Threading.Thread" && callArgs.Length >= 1)
                {
                    var thUnit = NextUnit($"U_thread_{caller.Name}", state.EntryRootName);
                    var thObj = SymVal.ThreadSym(thUnit);
                    WriteHeapField(state.Heap, thUnit, "$delegate", callArgs[0]);
                    eval.Push(thObj);
                    return false;
                }

                // `new SemaphoreSlim(initialCount)` / `(initialCount, maxCount)`
                if (decl == "System.Threading.SemaphoreSlim")
                {
                    var allocId = NextAlloc("SemSlim");
                    var semVal = SymVal.AllocSym(allocId, decl);
                    if (callArgs.Length >= 1 && callArgs[0].Kind == SymValKind.ConstInt)
                    {
                        var info = GetOrAddSemaphore(allocId);
                        info.InitialCount = (int)callArgs[0].IntValue;
                    }
                    eval.Push(semVal);
                    return false;
                }

                // `new TaskCompletionSource(...)` -> track whether RunContinuationsAsynchronously (0x40) was set
                if (decl is "System.Threading.Tasks.TaskCompletionSource" or "System.Threading.Tasks.TaskCompletionSource`1")
                {
                    var tcsId = NextAlloc("Tcs");
                    var runsAsync = callArgs.Length > 0 && (
                        (callArgs[^1].Kind == SymValKind.ConstInt && (callArgs[^1].IntValue & 0x40) != 0)
                        || (callArgs[^1].Kind != SymValKind.ConstInt && callArgs.Length >= 2));
                    eval.Push(SymVal.TcsSym(tcsId, runsAsync));
                    return false;
                }

                // `new Timer(TimerCallback, ...)` -> spawn callback unit for blocking Timer.Dispose(WaitHandle) checks
                if (decl == "System.Threading.Timer")
                {
                    var timerUnit = NextUnit($"U_timer_{caller.Name}", state.EntryRootName);
                    var delArg = callArgs.FirstOrDefault(a => a.Kind == SymValKind.Delegate);
                    if (delArg != null && Index.MethodsByToken.TryGetValue(delArg.TargetToken, out var cbMethod))
                    {
                        var cbState = state.SpawnChildUnit(timerUnit);
                        var cbArgs = BuildDelegateCallArgs(cbMethod, delArg.TargetVal);
                        _ = ExecuteMethod(cbMethod, cbArgs, cbState, depth + 1, 0, stopAtFirstAwait: false, currentTaskUnitId: timerUnit);
                    }
                    eval.Push(SymVal.TimerSym(timerUnit));
                    return false;
                }

                // `new Lazy<T>(Func<T>, ...)` -> model ExecutionAndPublication exclusive initialization lock (NuGet#7681)
                if (decl == "System.Lazy`1")
                {
                    var lazyId = NextAlloc("Lazy");
                    var delArg = callArgs.FirstOrDefault(a => a.Kind == SymValKind.Delegate);
                    var isSyncInit = callArgs.Length == 1
                        || (callArgs.Length >= 2 && callArgs[1].Kind == SymValKind.ConstInt && callArgs[1].IntValue != 0);
                    if (delArg != null && isSyncInit)
                    {
                        WriteHeapField(state.Heap, lazyId, "$factory", delArg);
                    }
                    eval.Push(SymVal.LazySym(lazyId, isSyncInit));
                    return false;
                }

                // General allocation (object, Lock, Mutex, ReaderWriterLockSlim, DisplayClass, user class)
                var objId = NextAlloc(ShortType(decl));
                if (isInLoop)
                {
                    LoopAllocatedAllocs.Add(objId);
                }
                var newObj = SymVal.AllocSym(objId, decl);

                // Invoke intra-assembly constructor so lock fields (`_lockA = new object()`) get initialized
                var ctorToken = ResolveLocalMethodToken(Md, ins.MetadataToken);
                if (ctorToken != 0 && Index.MethodsByToken.TryGetValue(ctorToken, out var ctorMeta))
                {
                    var ctorArgs = new SymVal[callArgs.Length + 1];
                    ctorArgs[0] = newObj;
                    Array.Copy(callArgs, 0, ctorArgs, 1, callArgs.Length);
                    _ = ExecuteMethod(ctorMeta, ctorArgs, state, depth + 1, 0, stopAtFirstAwait: false);
                }

                eval.Push(newObj);
                return false;
            }

            // --- 2. C# 13 `params ReadOnlySpan<Task>` lowering (`InlineArrayElementRef` / `InlineArrayAsReadOnlySpan`) ---
            if (decl == "<PrivateImplementationDetails>" && name.StartsWith("InlineArrayElementRef", StringComparison.Ordinal) && callArgs.Length >= 2)
            {
                var arrBase = DerefContainer(callArgs[0], locals, args, callerLocalsForByRef, callerArgsForByRef);
                var elemIdx = callArgs[1].Kind == SymValKind.ConstInt ? callArgs[1].IntValue : 0;
                eval.Push(SymVal.ByRefFieldSym(arrBase, $"[{elemIdx}]", 0));
                return false;
            }
            if (decl == "<PrivateImplementationDetails>" && name.StartsWith("InlineArrayAsReadOnlySpan", StringComparison.Ordinal) && callArgs.Length >= 1)
            {
                eval.Push(DerefContainer(callArgs[0], locals, args, callerLocalsForByRef, callerArgsForByRef));
                return false;
            }

            // --- 3. Synchronization Primitives ---
            if (decl == "System.Threading.Monitor")
            {
                if (name is "Enter" or "TryEnter" && callArgs.Length >= 1)
                {
                    if (callArgs[0].Kind == SymValKind.BoxedVal)
                    {
                        InvalidLockObjectEvents.Add((
                            caller.Handle,
                            ins.Offset,
                            state.EntryRootName,
                            $"`Monitor.{name}` locks on a freshly boxed value type (`{callArgs[0].TypeName}`), creating a distinct object instance on every lock entry and providing zero mutual exclusion"));
                    }
                    else if (callArgs[0].Kind == SymValKind.StringLit)
                    {
                        InvalidLockObjectEvents.Add((
                            caller.Handle,
                            ins.Offset,
                            state.EntryRootName,
                            $"`Monitor.{name}` locks on an interned string literal, which is shared process-wide across assemblies and can cause unrelated deadlocks"));
                    }
                }
                if (name == "Enter" && callArgs.Length >= 1)
                {
                    AcquireLock(callArgs[0], LockKind.Monitor, isBlocking: true, isReentrant: true, isExclusive: true, caller, ins.Offset, state);
                    if (callArgs.Length >= 2) WriteByRef(callArgs[1], SymVal.Const(1), locals, args, callerLocalsForByRef, callerArgsForByRef, state.Heap);
                    return false;
                }
                if (name == "TryEnter" && callArgs.Length >= 1)
                {
                    var isBlocking = IsInfiniteTimeoutTryEnter(callArgs);
                    AcquireLock(callArgs[0], LockKind.Monitor, isBlocking: isBlocking, isReentrant: true, isExclusive: true, caller, ins.Offset, state);
                    if (!sigReturnsVoid) eval.Push(SymVal.Const(1));
                    return false;
                }
                if (name == "Exit" && callArgs.Length >= 1)
                {
                    ReleaseLock(callArgs[0].ToCanonicalLockKey(), LockKind.Monitor, state);
                    return false;
                }
                if (name is "Wait" or "Pulse" or "PulseAll" && callArgs.Length >= 1)
                {
                    if (callArgs[0].IsDefiniteLockIdentity)
                    {
                        var targetKey = callArgs[0].ToCanonicalLockKey();
                        var targetDisplay = callArgs[0].ToDisplayName();
                        var heldMonitors = state.HeldLocks.Where(h => h.Kind == LockKind.Monitor).ToList();
                        if (heldMonitors.Count > 0 && !heldMonitors.Any(h => h.LockKey == targetKey))
                        {
                            InvalidLockObjectEvents.Add((
                                caller.Handle,
                                ins.Offset,
                                state.EntryRootName,
                                $"`Monitor.{name}({targetDisplay})` is called while holding a different monitor lock (`{heldMonitors[^1].LockDisplay}`), which throws `SynchronizationLockException` or causes a missed-signal deadlock"));
                        }

                        if (name == "Wait")
                        {
                            var isBlocking = callArgs.Length == 1 || (callArgs[1].Kind == SymValKind.ConstInt && callArgs[1].IntValue == -1);
                            if (isBlocking)
                            {
                                // Monitor.Wait(A) releases A, keeps all other locks B, and re-acquires A while holding B
                                foreach (var held in state.HeldLocks)
                                {
                                    if (!held.IsExclusive || held.LockKey == targetKey) continue;
                                    LockEdges.Add(new LockEdgeEvent(
                                        state.UnitId, state.EntryRootName, caller.Handle, ins.Offset,
                                        held.LockKey, held.LockDisplay, targetKey, targetDisplay,
                                        LockKind.Monitor, IsBlocking: true, IsMonitorWaitReacquire: true,
                                        state.HeldLocks.Where(h => h.IsExclusive && h.LockKey != targetKey).Select(h => h.LockKey).Distinct(StringComparer.Ordinal).ToList(),
                                        [.. state.Guards], state.IsOpenWorldUnit));
                                }
                            }
                        }
                    }
                    if (!sigReturnsVoid) eval.Push(SymVal.Const(1));
                    return false;
                }
            }

            // .NET 9+ System.Threading.Lock & Lock.Scope
            if (decl == "System.Threading.Lock" && callArgs.Length >= 1)
            {
                if (name == "EnterScope")
                {
                    AcquireLock(callArgs[0], LockKind.DotNetLock, isBlocking: true, isReentrant: true, isExclusive: true, caller, ins.Offset, state);
                    eval.Push(SymVal.LockScopeSym(callArgs[0]));
                    return false;
                }
                if (name == "Enter")
                {
                    AcquireLock(callArgs[0], LockKind.DotNetLock, isBlocking: true, isReentrant: true, isExclusive: true, caller, ins.Offset, state);
                    return false;
                }
                if (name == "TryEnter")
                {
                    var isBlocking = IsInfiniteTimeoutTryEnter(callArgs);
                    AcquireLock(callArgs[0], LockKind.DotNetLock, isBlocking: isBlocking, isReentrant: true, isExclusive: true, caller, ins.Offset, state);
                    if (!sigReturnsVoid) eval.Push(SymVal.Const(1));
                    return false;
                }
                if (name == "Exit")
                {
                    ReleaseLock(callArgs[0].ToCanonicalLockKey(), LockKind.DotNetLock, state);
                    return false;
                }
            }
            if (decl == "System.Threading.Lock+Scope" && name == "Dispose" && callArgs.Length >= 1)
            {
                var scopeVal = DerefContainer(callArgs[0], locals, args, callerLocalsForByRef, callerArgsForByRef);
                if (scopeVal.Kind == SymValKind.LockScope && scopeVal.TargetVal != null)
                {
                    ReleaseLock(scopeVal.TargetVal.ToCanonicalLockKey(), LockKind.DotNetLock, state);
                }
                else
                {
                    ReleaseMostRecentLock(LockKind.DotNetLock, state);
                }
                return false;
            }

            // ReaderWriterLockSlim
            if (decl == "System.Threading.ReaderWriterLockSlim" && callArgs.Length >= 1)
            {
                if (name == "EnterReadLock")
                {
                    AcquireLock(callArgs[0], LockKind.ReaderWriterRead, isBlocking: true, isReentrant: false, isExclusive: false, caller, ins.Offset, state);
                    return false;
                }
                if (name == "EnterWriteLock")
                {
                    AcquireLock(callArgs[0], LockKind.ReaderWriterWrite, isBlocking: true, isReentrant: false, isExclusive: true, caller, ins.Offset, state);
                    return false;
                }
                if (name == "EnterUpgradeableReadLock")
                {
                    AcquireLock(callArgs[0], LockKind.ReaderWriterUpgradeable, isBlocking: true, isReentrant: false, isExclusive: true, caller, ins.Offset, state);
                    return false;
                }
                if (name == "TryEnterWriteLock")
                {
                    var isBlocking = callArgs.Length >= 2 && callArgs[1].Kind == SymValKind.ConstInt && callArgs[1].IntValue == -1;
                    AcquireLock(callArgs[0], LockKind.ReaderWriterWrite, isBlocking: isBlocking, isReentrant: false, isExclusive: true, caller, ins.Offset, state);
                    if (!sigReturnsVoid) eval.Push(SymVal.Const(1));
                    return false;
                }
                if (name == "ExitReadLock")
                {
                    ReleaseLock(callArgs[0].ToCanonicalLockKey(), LockKind.ReaderWriterRead, state);
                    return false;
                }
                if (name == "ExitWriteLock")
                {
                    ReleaseLock(callArgs[0].ToCanonicalLockKey(), LockKind.ReaderWriterWrite, state);
                    return false;
                }
                if (name == "ExitUpgradeableReadLock")
                {
                    ReleaseLock(callArgs[0].ToCanonicalLockKey(), LockKind.ReaderWriterUpgradeable, state);
                    return false;
                }
            }

            // SemaphoreSlim
            if (decl == "System.Threading.SemaphoreSlim" && callArgs.Length >= 1)
            {
                var semKey = callArgs[0].ToCanonicalLockKey();
                if (name is "Wait" or "WaitAsync")
                {
                    var isBlocking = name == "Wait"
                        ? (sigReturnsVoid || (callArgs.Length == 2 && callArgs[1].Kind == SymValKind.ConstInt && callArgs[1].IntValue == -1))
                        : (callArgs.Length == 1
                            || (callArgs.Length == 2
                                && ((callArgs[1].Kind == SymValKind.ConstInt && callArgs[1].IntValue == -1)
                                    || callArgs[1].TypeName == "System.Threading.CancellationToken")));
                    if (!string.IsNullOrEmpty(semKey))
                    {
                        GetOrAddSemaphore(semKey).AcquiringUnits.Add(state.UnitId);
                    }
                    if (isBlocking)
                    {
                        AcquireLock(callArgs[0], LockKind.SemaphoreSlim, isBlocking: true, isReentrant: false, isExclusive: true, caller, ins.Offset, state);
                    }
                    if (!sigReturnsVoid) eval.Push(name == "WaitAsync" ? SymVal.TaskSym(state.UnitId) : SymVal.UnknownVal);
                    return false;
                }
                if (name == "Release")
                {
                    if (!string.IsNullOrEmpty(semKey))
                    {
                        GetOrAddSemaphore(semKey).ReleasingUnits.Add(state.UnitId);
                    }
                    ReleaseLock(semKey, LockKind.SemaphoreSlim, state);
                    if (!sigReturnsVoid) eval.Push(SymVal.Const(1));
                    return false;
                }
            }

            // Mutex
            if (decl is "System.Threading.Mutex" or "System.Threading.WaitHandle" && callArgs.Length >= 1)
            {
                if (name == "WaitOne")
                {
                    var isBlocking = callArgs.Length == 1
                        || (callArgs[1].Kind == SymValKind.ConstInt && callArgs[1].IntValue == -1);
                    AcquireLock(callArgs[0], LockKind.Mutex, isBlocking: isBlocking, isReentrant: true, isExclusive: true, caller, ins.Offset, state);
                    if (!sigReturnsVoid) eval.Push(SymVal.Const(1));
                    return false;
                }
                if (name == "ReleaseMutex")
                {
                    ReleaseLock(callArgs[0].ToCanonicalLockKey(), LockKind.Mutex, state);
                    return false;
                }
            }

            // Interlocked & Volatile
            if (decl == "System.Threading.Interlocked" && callArgs.Length >= 1)
            {
                var isArithRmw = name is "Increment" or "Decrement" or "Add" or "And" or "Or";
                RecordByRefAtomicAccess(callArgs[0], name == "Read" ? FieldAccessMode.AtomicRead : FieldAccessMode.AtomicRmw, caller, ins.Offset, isInLoop, state, isArithRmw);
                if (name is "CompareExchange" or "Exchange" && callArgs[0].Kind == SymValKind.ByRefField && !string.IsNullOrEmpty(callArgs[0].Id))
                {
                    var key = (state.UnitId, callArgs[0].Id);
                    var step = state.StepCounter.Value;
                    if (!EarliestCasStep.TryGetValue(key, out var existing) || step < existing)
                    {
                        EarliestCasStep[key] = step;
                    }
                }
                if (!sigReturnsVoid) eval.Push(SymVal.UnknownVal);
                return false;
            }
            if (decl == "System.Threading.Volatile" && callArgs.Length >= 1)
            {
                RecordByRefAtomicAccess(callArgs[0], name == "Read" ? FieldAccessMode.AtomicRead : FieldAccessMode.AtomicWrite, caller, ins.Offset, isInLoop, state);
                if (!sigReturnsVoid) eval.Push(SymVal.UnknownVal);
                return false;
            }

            // --- 4. Spawning Concurrent Units (`Task.Run`, `Thread.Start`, `ThreadPool.QueueUserWorkItem`, `Parallel.*`) ---
            if (decl == "System.Threading.Tasks.Parallel")
            {
                if (name is "For" or "ForEach" or "ForEachAsync")
                {
                    var delArg = callArgs.FirstOrDefault(a => a.Kind == SymValKind.Delegate);
                    if (delArg != null && Index.MethodsByToken.TryGetValue(delArg.TargetToken, out var bodyMethod))
                    {
                        var forkStep = state.StepCounter.Next();
                        var workerUnits = new string[2];
                        for (var w = 0; w < 2; w++)
                        {
                            var parUnit = NextUnit($"U_par{w + 1}_{caller.Name}", state.EntryRootName);
                            workerUnits[w] = parUnit;
                            SpawnedUnits.Add(parUnit);
                            HbEdges.Add(new HbEdge(state.UnitId, forkStep, parUnit, 0));
                            var workerState = state.SpawnChildUnit(parUnit);
                            var workerArgs = BuildDelegateCallArgs(bodyMethod, delArg.TargetVal);
                            _ = ExecuteMethod(bodyMethod, workerArgs, workerState, depth + 1, 0, stopAtFirstAwait: false, currentTaskUnitId: parUnit);
                        }
                        if (name != "ForEachAsync")
                        {
                            // Synchronous Parallel.For/ForEach blocks until all worker iterations complete
                            RecordBlockingWait(workerUnits[0], hasTimeoutOrCancel: false, caller, ins.Offset, state);
                            var joinStep = state.StepCounter.Next();
                            HbEdges.Add(new HbEdge(workerUnits[1], int.MaxValue / 2, state.UnitId, joinStep));
                        }
                    }
                    if (!sigReturnsVoid) eval.Push(SymVal.UnknownVal);
                    return false;
                }
                if (name == "Invoke")
                {
                    var delegates = new List<SymVal>();
                    foreach (var arg in callArgs)
                    {
                        if (arg.Kind == SymValKind.Delegate)
                        {
                            delegates.Add(arg);
                        }
                        else if (arg.Kind == SymValKind.Alloc && state.Heap.TryGetValue(arg.Id, out var elems))
                        {
                            foreach (var elem in elems.Values)
                            {
                                if (elem.Kind == SymValKind.Delegate) delegates.Add(elem);
                            }
                        }
                    }
                    if (delegates.Count > 0)
                    {
                        var forkStep = state.StepCounter.Next();
                        var spawned = new List<string>(delegates.Count);
                        for (var di = 0; di < delegates.Count; di++)
                        {
                            var del = delegates[di];
                            if (!Index.MethodsByToken.TryGetValue(del.TargetToken, out var bodyMethod)) continue;
                            var parUnit = NextUnit($"U_parinv{di + 1}_{caller.Name}", state.EntryRootName);
                            spawned.Add(parUnit);
                            SpawnedUnits.Add(parUnit);
                            HbEdges.Add(new HbEdge(state.UnitId, forkStep, parUnit, 0));
                            var workerState = state.SpawnChildUnit(parUnit);
                            var workerArgs = BuildDelegateCallArgs(bodyMethod, del.TargetVal);
                            _ = ExecuteMethod(bodyMethod, workerArgs, workerState, depth + 1, 0, stopAtFirstAwait: false, currentTaskUnitId: parUnit);
                        }
                        foreach (var su in spawned)
                        {
                            RecordBlockingWait(su, hasTimeoutOrCancel: false, caller, ins.Offset, state);
                        }
                    }
                    return false;
                }
            }

            if ((decl == "System.Threading.Tasks.Task" && name == "Run")
                || (decl == "System.Threading.Tasks.TaskFactory" && name == "StartNew")
                || (decl == "System.Threading.ThreadPool" && name == "QueueUserWorkItem"))
            {
                var delArg = callArgs.FirstOrDefault(a => a.Kind == SymValKind.Delegate);
                var taskUnitId = NextUnit($"U_task_{caller.Name}", state.EntryRootName);
                SpawnedUnits.Add(taskUnitId);
                var forkStep = state.StepCounter.Next();
                HbEdges.Add(new HbEdge(state.UnitId, forkStep, taskUnitId, 0));
                if (!string.IsNullOrEmpty(currentTaskUnitId))
                {
                    AddTaskNeed(currentTaskUnitId, taskUnitId);
                }

                if (delArg != null && Index.MethodsByToken.TryGetValue(delArg.TargetToken, out var targetMethod))
                {
                    var childState = state.SpawnChildUnit(taskUnitId);
                    var childArgs = BuildDelegateCallArgs(targetMethod, delArg.TargetVal);
                    var delRet = ExecuteMethod(targetMethod, childArgs, childState, depth + 1, 0, stopAtFirstAwait: false, currentTaskUnitId: taskUnitId);
                    if (delRet.Kind == SymValKind.TaskObj && !string.IsNullOrEmpty(delRet.Id))
                    {
                        AddTaskNeed(taskUnitId, delRet.Id);
                    }
                }

                if (!sigReturnsVoid) eval.Push(SymVal.TaskSym(taskUnitId));
                return false;
            }

            if (decl == "System.Threading.CancellationTokenSource" && name == "get_Token")
            {
                eval.Push(SymVal.AllocSym("ct", "System.Threading.CancellationToken"));
                return false;
            }

            // `CancellationToken.Register(callback)` + blocking `CancellationTokenRegistration.Dispose()` (npgsql#4667)
            if (decl == "System.Threading.CancellationToken" && name is "Register" or "UnsafeRegister")
            {
                var ctrUnit = NextUnit($"U_ctr_{caller.Name}", state.EntryRootName);
                var delArg = callArgs.FirstOrDefault(a => a.Kind == SymValKind.Delegate);
                if (delArg != null && Index.MethodsByToken.TryGetValue(delArg.TargetToken, out var cbMethod))
                {
                    var cbState = state.SpawnChildUnit(ctrUnit);
                    var cbArgs = BuildDelegateCallArgs(cbMethod, delArg.TargetVal);
                    _ = ExecuteMethod(cbMethod, cbArgs, cbState, depth + 1, 0, stopAtFirstAwait: false, currentTaskUnitId: ctrUnit);
                }
                if (!sigReturnsVoid) eval.Push(SymVal.CtrSym(ctrUnit));
                return false;
            }
            if (decl == "System.Threading.CancellationTokenRegistration" && name == "Dispose" && callArgs.Length >= 1)
            {
                var ctrVal = DerefContainer(callArgs[0], locals, args, callerLocalsForByRef, callerArgsForByRef);
                if (ctrVal.Kind == SymValKind.CtrObj)
                {
                    RecordBlockingWait(ctrVal.Id, hasTimeoutOrCancel: false, caller, ins.Offset, state);
                }
                return false;
            }

            // Blocking `Timer.Dispose(WaitHandle)` overload (orleans#8950) — 0-arg Dispose() is non-blocking
            if (decl == "System.Threading.Timer" && name == "Dispose" && callArgs.Length >= 2)
            {
                if (callArgs[0].Kind == SymValKind.TimerObj)
                {
                    RecordBlockingWait(callArgs[0].Id, hasTimeoutOrCancel: false, caller, ins.Offset, state);
                }
                if (!sigReturnsVoid) eval.Push(SymVal.Const(1));
                return false;
            }

            // Synchronous-continuation `TaskCompletionSource.SetResult`/`TrySetResult` under exclusive lock (Polly#2953)
            if ((decl is "System.Threading.Tasks.TaskCompletionSource" or "System.Threading.Tasks.TaskCompletionSource`1")
                && name is "SetResult" or "TrySetResult" or "SetException" or "TrySetException" or "SetCanceled" or "TrySetCanceled"
                && callArgs.Length >= 1)
            {
                var tcsRecv = callArgs[0];
                var isSyncTcs = (tcsRecv.Kind == SymValKind.TcsObj && tcsRecv.IntValue == 0)
                    || (tcsRecv.TargetToken != 0
                        && Index.FieldsByToken.TryGetValue(tcsRecv.TargetToken, out var tcsField)
                        && Index.SyncTcsFields.Contains(tcsField.FullName));
                if (isSyncTcs)
                {
                    var heldExcl = state.HeldLocks.FirstOrDefault(h =>
                        h.IsExclusive
                        && h.Kind != LockKind.TypeInitializer
                        && !(h.Kind == LockKind.LazyInit && tcsRecv.Kind == SymValKind.TcsObj));
                    if (!string.IsNullOrEmpty(heldExcl.LockKey))
                    {
                        SyncTcsUnderLockEvents.Add((caller.Handle, ins.Offset, state.EntryRootName, heldExcl.LockKey, heldExcl.LockDisplay, heldExcl.Kind, name));
                    }
                }
                if (!sigReturnsVoid) eval.Push(SymVal.Const(1));
                return false;
            }

            if ((decl is "System.Threading.Tasks.Task" or "System.Threading.Tasks.Task`1") && name == "ContinueWith")
            {
                var prevTask = callArgs.Length >= 1 && callArgs[0].Kind == SymValKind.TaskObj ? callArgs[0] : null;
                var delArg = callArgs.FirstOrDefault(a => a.Kind == SymValKind.Delegate);
                var hasCancellationToken = callArgs.Any(a => a.TypeName == "System.Threading.CancellationToken");
                var contUnit = NextUnit($"U_cont_{caller.Name}", state.EntryRootName);
                SpawnedUnits.Add(contUnit);
                var forkStep = state.StepCounter.Next();
                HbEdges.Add(new HbEdge(state.UnitId, forkStep, contUnit, 0));
                if (prevTask != null)
                {
                    if (!hasCancellationToken)
                    {
                        AddTaskNeed(contUnit, prevTask.Id);
                    }
                    HbEdges.Add(new HbEdge(prevTask.Id, int.MaxValue / 2, contUnit, 0));
                }
                if (!string.IsNullOrEmpty(currentTaskUnitId))
                {
                    AddTaskNeed(currentTaskUnitId, contUnit);
                }

                if (delArg != null && Index.MethodsByToken.TryGetValue(delArg.TargetToken, out var targetMethod))
                {
                    var childState = state.SpawnChildUnit(contUnit);
                    var invokeArgs = prevTask != null ? new[] { prevTask } : [];
                    var childArgs = BuildDelegateCallArgs(targetMethod, delArg.TargetVal, invokeArgs);
                    var delRet = ExecuteMethod(targetMethod, childArgs, childState, depth + 1, 0, stopAtFirstAwait: false, currentTaskUnitId: contUnit);
                    if (delRet.Kind == SymValKind.TaskObj && !string.IsNullOrEmpty(delRet.Id))
                    {
                        AddTaskNeed(contUnit, delRet.Id);
                    }
                }

                if (!sigReturnsVoid) eval.Push(SymVal.TaskSym(contUnit));
                return false;
            }

            if (decl == "System.Threading.Thread" && name == "Start" && callArgs.Length >= 1 && callArgs[0].Kind == SymValKind.ThreadObj)
            {
                var thUnit = callArgs[0].Id;
                SpawnedUnits.Add(thUnit);
                var forkStep = state.StepCounter.Next();
                HbEdges.Add(new HbEdge(state.UnitId, forkStep, thUnit, 0));
                var del = ReadHeapField(state.Heap, thUnit, "$delegate");
                if (del.Kind == SymValKind.Delegate && Index.MethodsByToken.TryGetValue(del.TargetToken, out var targetMethod))
                {
                    var childState = state.SpawnChildUnit(thUnit);
                    var childArgs = BuildDelegateCallArgs(targetMethod, del.TargetVal);
                    _ = ExecuteMethod(targetMethod, childArgs, childState, depth + 1, 0, stopAtFirstAwait: false, currentTaskUnitId: thUnit);
                }
                return false;
            }

            // --- 5. Blocking Waits (`Task.Wait`, `Task.Result`, `GetAwaiter().GetResult()`, `Task.WaitAll`, `Thread.Join`) ---
            if ((name == "ConfigureAwait" || name == "AsTask") && callArgs.Length >= 1
                && (decl.StartsWith("System.Threading.Tasks.Task", StringComparison.Ordinal)
                    || decl.StartsWith("System.Threading.Tasks.ValueTask", StringComparison.Ordinal)))
            {
                eval.Push(callArgs[0]);
                return false;
            }

            if (name == "GetAwaiter" && callArgs.Length >= 1)
            {
                eval.Push(SymVal.AwaiterSym(callArgs[0]));
                return false;
            }

            if (decl.StartsWith("System.Runtime.CompilerServices.", StringComparison.Ordinal)
                && decl.Contains("Awaiter", StringComparison.Ordinal))
            {
                if (name == "GetResult" && callArgs.Length >= 1)
                {
                    var awaiter = callArgs[0].Kind == SymValKind.ByRefField
                        ? ReadByRef(callArgs[0], locals, args, callerLocalsForByRef, callerArgsForByRef, state.Heap)
                        : DerefContainer(callArgs[0], locals, args, callerLocalsForByRef, callerArgsForByRef);
                    var taskVal = awaiter.Kind == SymValKind.Awaiter ? awaiter.TargetVal : awaiter;
                    if (taskVal != null && taskVal.Kind == SymValKind.TaskObj)
                    {
                        if (!caller.IsAsyncStateMachineMoveNext)
                        {
                            RecordBlockingWait(taskVal.Id, hasTimeoutOrCancel: false, caller, ins.Offset, state);
                        }
                        else
                        {
                            var joinStep = state.StepCounter.Next();
                            HbEdges.Add(new HbEdge(taskVal.Id, int.MaxValue / 2, state.UnitId, joinStep));
                        }
                    }
                    if (!sigReturnsVoid) eval.Push(SymVal.UnknownVal);
                    return false;
                }
            }

            if ((decl is "System.Threading.Tasks.Task" or "System.Threading.Tasks.Task`1") && name is "Wait" or "get_Result")
            {
                var hasTimeout = name == "Wait" && callArgs.Length >= 2 && !(callArgs[1].Kind == SymValKind.ConstInt && callArgs[1].IntValue == -1);
                if (callArgs.Length >= 1 && callArgs[0].Kind == SymValKind.TaskObj)
                {
                    RecordBlockingWait(callArgs[0].Id, hasTimeout, caller, ins.Offset, state);
                }
                if (!sigReturnsVoid) eval.Push(SymVal.UnknownVal);
                return false;
            }

            if (decl == "System.Threading.Tasks.Task" && name == "WaitAll" && callArgs.Length >= 1)
            {
                var hasTimeout = callArgs.Length >= 2 && !(callArgs[1].Kind == SymValKind.ConstInt && callArgs[1].IntValue == -1);
                foreach (var arg in callArgs)
                {
                    if (arg.Kind == SymValKind.TaskObj)
                    {
                        RecordBlockingWait(arg.Id, hasTimeout, caller, ins.Offset, state);
                    }
                    else if (arg.Kind == SymValKind.Alloc && state.Heap.TryGetValue(arg.Id, out var elems))
                    {
                        foreach (var elem in elems.Values)
                        {
                            if (elem.Kind == SymValKind.TaskObj)
                            {
                                RecordBlockingWait(elem.Id, hasTimeout, caller, ins.Offset, state);
                            }
                        }
                    }
                }
                if (!sigReturnsVoid) eval.Push(SymVal.Const(1));
                return false;
            }

            if (decl == "System.Threading.Tasks.Task" && name == "WhenAll" && callArgs.Length >= 1)
            {
                var whenAllUnit = NextUnit($"U_whenall_{caller.Name}", state.EntryRootName);
                var joinedTasks = new List<string>();
                foreach (var arg in callArgs)
                {
                    if (arg.Kind == SymValKind.TaskObj)
                    {
                        AddTaskNeed(whenAllUnit, arg.Id);
                        HbEdges.Add(new HbEdge(arg.Id, int.MaxValue / 2, whenAllUnit, 0));
                        joinedTasks.Add(arg.Id);
                    }
                    else if (arg.Kind == SymValKind.Alloc && state.Heap.TryGetValue(arg.Id, out var elems))
                    {
                        foreach (var elem in elems.Values)
                        {
                            if (elem.Kind == SymValKind.TaskObj)
                            {
                                AddTaskNeed(whenAllUnit, elem.Id);
                                HbEdges.Add(new HbEdge(elem.Id, int.MaxValue / 2, whenAllUnit, 0));
                                joinedTasks.Add(elem.Id);
                            }
                        }
                    }
                }
                if (joinedTasks.Count >= 2)
                {
                    foreach (var tid in joinedTasks) SpawnedUnits.Add(tid);
                }
                eval.Push(SymVal.TaskSym(whenAllUnit));
                return false;
            }

            if (decl == "System.Threading.Thread" && name == "Join" && callArgs.Length >= 1 && callArgs[0].Kind == SymValKind.ThreadObj)
            {
                var hasTimeout = callArgs.Length >= 2 && !(callArgs[1].Kind == SymValKind.ConstInt && callArgs[1].IntValue == -1);
                RecordBlockingWait(callArgs[0].Id, hasTimeout, caller, ins.Offset, state);
                if (!sigReturnsVoid) eval.Push(SymVal.Const(1));
                return false;
            }

            // `Lazy<T>.Value` (`ExecutionAndPublication` exclusive lock around factory delegate — NuGet#7681 / akka.net#1977)
            if (decl == "System.Lazy`1" && name == "get_Value" && callArgs.Length >= 1)
            {
                var lazyRecv = callArgs[0];
                MethodMetadataInfo? factoryMethod = null;
                SymVal? factoryTarget = null;
                if (lazyRecv.Kind == SymValKind.LazyObj && lazyRecv.IntValue != 0)
                {
                    var fac = ReadHeapField(state.Heap, lazyRecv.Id, "$factory");
                    if (fac.Kind == SymValKind.Delegate && Index.MethodsByToken.TryGetValue(fac.TargetToken, out var fm))
                    {
                        factoryMethod = fm;
                        factoryTarget = fac.TargetVal;
                    }
                }
                else if (lazyRecv.TargetToken != 0
                    && Index.FieldsByToken.TryGetValue(lazyRecv.TargetToken, out var lazyField)
                    && Index.LazyFieldFactories.TryGetValue(lazyField.FullName, out var facTok)
                    && Index.MethodsByToken.TryGetValue(facTok, out var fm2))
                {
                    factoryMethod = fm2;
                    factoryTarget = lazyRecv.BaseVal;
                }

                if (factoryMethod != null)
                {
                    var lockEntry = AcquireLock(lazyRecv, LockKind.LazyInit, isBlocking: true, isReentrant: true, isExclusive: true, caller, ins.Offset, state);
                    var facArgs = BuildDelegateCallArgs(factoryMethod, factoryTarget);
                    var facRet = ExecuteMethod(factoryMethod, facArgs, state, depth + 1, 0, stopAtFirstAwait: false, currentTaskUnitId: currentTaskUnitId);
                    if (lockEntry.HasValue)
                    {
                        ReleaseLock(lockEntry.Value.LockKey, LockKind.LazyInit, state);
                    }
                    if (!sigReturnsVoid) eval.Push(facRet);
                    return false;
                }

                if (!sigReturnsVoid) eval.Push(SymVal.UnknownVal);
                return false;
            }

            // --- 6. Async State Machine Kickoff (`AsyncTaskMethodBuilder.Start`) & Await Splitting ---
            if ((decl.StartsWith("System.Runtime.CompilerServices.AsyncTaskMethodBuilder", StringComparison.Ordinal)
                || decl.StartsWith("System.Runtime.CompilerServices.AsyncValueTaskMethodBuilder", StringComparison.Ordinal)))
            {
                if (name == "Start" && callArgs.Length >= 2)
                {
                    var smObj = DerefContainer(callArgs[1], locals, args, callerLocalsForByRef, callerArgsForByRef);
                    var smTypeName = DecodeFirstMethodSpecTypeArg(Md, ins.MetadataToken);
                    if (string.IsNullOrEmpty(smTypeName)) smTypeName = smObj.TypeName;

                    if (smObj.Kind == SymValKind.Alloc && !string.IsNullOrEmpty(smTypeName)
                        && Index.AsyncMoveNextByType.TryGetValue(smTypeName, out var moveNext))
                    {
                        var asyncUnitId = NextUnit($"U_async_{ShortType(smTypeName)}", state.EntryRootName);
                        AsyncContinuationUnits.Add(asyncUnitId);
                        WriteHeapField(state.Heap, smObj.Id, "$asyncUnitId", SymVal.TaskSym(asyncUnitId));
                        if (!string.IsNullOrEmpty(currentTaskUnitId))
                        {
                            AddTaskNeed(currentTaskUnitId, asyncUnitId);
                        }

                        // Phase 1: Synchronous pre-await execution on caller's unit (inherits caller locks!)
                        _ = ExecuteMethod(moveNext, [smObj], state, depth + 1, 0, stopAtFirstAwait: true, currentTaskUnitId: asyncUnitId, moveNextEntryLockCount: state.HeldLocks.Count);

                        // Phase 2: Post-await continuation on distinct ThreadPool unit (does NOT inherit caller locks!)
                        var postAwaitOffsets = FindPostAwaitResumeOffsets(moveNext);
                        if (postAwaitOffsets.Count > 0)
                        {
                            var contStep = state.StepCounter.Next();
                            HbEdges.Add(new HbEdge(state.UnitId, contStep, asyncUnitId, 0));
                            var contState = state.SpawnChildUnit(asyncUnitId);
                            foreach (var resumeOff in postAwaitOffsets)
                            {
                                _ = ExecuteMethod(moveNext, [smObj], contState, depth + 1, resumeOff, stopAtFirstAwait: false, currentTaskUnitId: asyncUnitId, moveNextEntryLockCount: 0);
                            }
                        }
                    }
                    return false;
                }

                if (name is "AwaitUnsafeOnCompleted" or "AwaitOnCompleted")
                {
                    if (caller.IsAsyncStateMachineMoveNext && moveNextEntryLockCount >= 0 && state.HeldLocks.Count > moveNextEntryLockCount)
                    {
                        for (var li = moveNextEntryLockCount; li < state.HeldLocks.Count; li++)
                        {
                            var held = state.HeldLocks[li];
                            if (held.Kind is LockKind.Monitor or LockKind.DotNetLock
                                or LockKind.ReaderWriterRead or LockKind.ReaderWriterWrite or LockKind.ReaderWriterUpgradeable
                                or LockKind.Mutex)
                            {
                                ThreadAffineLockAcrossAwaitEvents.Add((caller.Handle, ins.Offset, state.EntryRootName, held.LockDisplay, held.Kind));
                            }
                        }
                    }

                    if (callArgs.Length >= 2 && !string.IsNullOrEmpty(currentTaskUnitId))
                    {
                        var awaiter = callArgs[1].Kind == SymValKind.ByRefField
                            ? ReadByRef(callArgs[1], locals, args, callerLocalsForByRef, callerArgsForByRef, state.Heap)
                            : DerefContainer(callArgs[1], locals, args, callerLocalsForByRef, callerArgsForByRef);
                        var awaitedTask = awaiter.Kind == SymValKind.Awaiter ? awaiter.TargetVal : awaiter;
                        if (awaitedTask != null && awaitedTask.Kind == SymValKind.TaskObj)
                        {
                            AddTaskNeed(currentTaskUnitId, awaitedTask.Id);
                            HbEdges.Add(new HbEdge(awaitedTask.Id, int.MaxValue / 2, currentTaskUnitId, 0));
                        }
                    }
                    if (stopAtFirstAwait)
                    {
                        return true;
                    }
                    return false;
                }

                if (name == "get_Task")
                {
                    SymVal? taskFound = null;
                    if (callArgs.Length >= 1 && callArgs[0].Kind == SymValKind.ByRefField && callArgs[0].BaseVal is { Kind: SymValKind.Alloc } smOwner)
                    {
                        var tid = ReadHeapField(state.Heap, smOwner.Id, "$asyncUnitId");
                        if (tid.Kind == SymValKind.TaskObj) taskFound = tid;
                    }
                    if (taskFound == null)
                    {
                        foreach (var loc in locals)
                        {
                            if (loc.Kind == SymValKind.Alloc)
                            {
                                var tid = ReadHeapField(state.Heap, loc.Id, "$asyncUnitId");
                                if (tid.Kind == SymValKind.TaskObj)
                                {
                                    taskFound = tid;
                                    break;
                                }
                            }
                        }
                    }
                    eval.Push(taskFound ?? SymVal.TaskSym(NextUnit($"U_taskret_{caller.Name}", state.EntryRootName)));
                    return false;
                }
            }

            // --- 7. Non-thread-safe BCL Collection Mutation/Read Summaries ---
            if (callArgs.Length >= 1)
            {
                var recv = callArgs[0];
                var isNonThreadSafeDecl = NonThreadSafeCollectionTypes.Contains(decl);
                var isNonThreadSafeIface = !isNonThreadSafeDecl
                    && CollectionInterfaceTypes.Contains(decl)
                    && !string.IsNullOrEmpty(recv.TypeName)
                    && NonThreadSafeCollectionTypes.Contains(recv.TypeName);
                if (isNonThreadSafeDecl || isNonThreadSafeIface)
                {
                    var effectiveDecl = isNonThreadSafeDecl ? decl : recv.TypeName;
                    var targetKey = recv.IsDefiniteLockIdentity ? $"coll:{recv.ToCanonicalLockKey()}" : string.Empty;
                    if (!string.IsNullOrEmpty(targetKey))
                    {
                        if (CollectionMutatorMethods.Contains(name))
                        {
                            RecordFieldAccess(
                                state, caller, ins.Offset, targetKey, $"{ShortType(effectiveDecl)}.{name}", $"{effectiveDecl}.{name}",
                                FieldAccessMode.CollectionMutate, isVolatile: false, isInLoop, isClosureField: false);
                            if (!caller.IsConstructor && !caller.IsStaticConstructor
                                && !state.HeldLocks.Any(h => h.Kind == LockKind.TypeInitializer))
                            {
                                var pubLocks = state.HeldLocks.Where(h => h.IsExclusive).Select(h => h.LockKey).Distinct(StringComparer.Ordinal).ToList();
                                if (recv.Kind == SymValKind.Alloc
                                    && state.PublishedAllocs.TryGetValue(recv.Id, out var pubAllocField))
                                {
                                    PostPublicationMutations.Add((caller.Handle, ins.Offset, state.EntryRootName, state.EntryRunId, state.StepCounter.Next(), pubAllocField, $"{ShortType(effectiveDecl)}.{name}", pubLocks));
                                }
                                else if (recv.Kind is SymValKind.InstanceField or SymValKind.StaticField
                                    && recv.TargetToken != 0
                                    && Index.FieldsByToken.TryGetValue(recv.TargetToken, out var ownerFi))
                                {
                                    var ownerKey = BuildFieldTargetKey(ownerFi.IsStatic, recv.BaseVal, ownerFi.FullName);
                                    if (!string.IsNullOrEmpty(ownerKey)
                                        && state.PublishedFields.TryGetValue(ownerKey, out var pubFldName))
                                    {
                                        PostPublicationMutations.Add((caller.Handle, ins.Offset, state.EntryRootName, state.EntryRunId, state.StepCounter.Next(), pubFldName, $"{ShortType(effectiveDecl)}.{name}", pubLocks));
                                    }
                                }
                            }
                        }
                        else if (CollectionReaderMethods.Contains(name))
                        {
                            RecordFieldAccess(
                                state, caller, ins.Offset, targetKey, $"{ShortType(effectiveDecl)}.{name}", $"{effectiveDecl}.{name}",
                                FieldAccessMode.CollectionRead, isVolatile: false, isInLoop, isClosureField: false);
                        }
                    }
                    if (!sigReturnsVoid) eval.Push(SymVal.UnknownVal);
                    return false;
                }
            }

            // --- 8. System.Type.GetTypeFromHandle (for `lock (typeof(T))`) ---
            if (decl == "System.Type" && name == "GetTypeFromHandle" && callArgs.Length >= 1)
            {
                eval.Push(callArgs[0]);
                return false;
            }

            // --- 9. Delegate `.Invoke(...)` ---
            if (name == "Invoke" && callArgs.Length >= 1 && callArgs[0].Kind == SymValKind.Delegate)
            {
                var del = callArgs[0];
                if (Index.MethodsByToken.TryGetValue(del.TargetToken, out var delMethod))
                {
                    var invokeArgs = BuildDelegateCallArgs(delMethod, del.TargetVal, callArgs.AsSpan(1));
                    var delRes = ExecuteMethod(delMethod, invokeArgs, state, depth + 1, 0, stopAtFirstAwait: false, currentTaskUnitId: currentTaskUnitId);
                    if (!sigReturnsVoid) eval.Push(delRes);
                    return false;
                }
            }

            // --- 10. Intra-Assembly Method Call ---
            var localToken = ResolveLocalMethodToken(Md, ins.MetadataToken);
            if (localToken != 0 && Index.MethodsByToken.TryGetValue(localToken, out var callee) && callee.Token != caller.Token)
            {
                // Remap caller-frame ByRefLocal (IntValue 0 -> 1) and drop deeper frame refs so callee `stind`
                // updates callerLocals rather than clobbering the callee's own locals[slot] (e.g. lockTaken).
                for (var ci = 0; ci < callArgs.Length; ci++)
                {
                    var ca = callArgs[ci];
                    if (ca.Kind == SymValKind.ByRefLocal)
                    {
                        callArgs[ci] = ca.IntValue == 0 ? ca with { IntValue = 1 } : SymVal.UnknownVal;
                    }
                    else if (ca.Kind == SymValKind.ByRefArg)
                    {
                        callArgs[ci] = ca.IntValue == 0 ? ca with { IntValue = 1 } : SymVal.UnknownVal;
                    }
                }
                var calleeRet = ExecuteMethod(
                    callee, callArgs, state, depth + 1, 0, stopAtFirstAwait: false,
                    callerLocalsForByRef: locals, callerArgsForByRef: args, currentTaskUnitId: currentTaskUnitId);
                if (!sigReturnsVoid) eval.Push(calleeRet);
                return false;
            }

            if (!sigReturnsVoid) eval.Push(SymVal.UnknownVal);
            return false;
        }

        private List<int> FindPostAwaitResumeOffsets(MethodMetadataInfo moveNext)
        {
            var results = new List<int>();
            var insns = moveNext.Instructions;
            if (insns == null) return results;

            // 1. State-machine dispatch switch targets (states >= 0 are always post-await resumptions)
            foreach (var ins in insns)
            {
                if (ins.OpCode == OpCodes.Switch && ins.SwitchTargets != null)
                {
                    foreach (var target in ins.SwitchTargets)
                    {
                        if (!results.Contains(target)) results.Add(target);
                    }
                    if (results.Count > 0) return results;
                }
            }

            // 2. Single-await state machines optimize the 1-arm switch: find every Awaiter::GetResult() resume point
            for (var i = 0; i < insns.Count; i++)
            {
                var ins = insns[i];
                if ((ins.OpCode == OpCodes.Call || ins.OpCode == OpCodes.Callvirt) && ins.MetadataToken != 0)
                {
                    var (decl, name) = IlBytecodeAnalyzer.ResolveMemberName(Md, ins.MetadataToken);
                    if (decl != null
                        && name == "GetResult"
                        && (decl.EndsWith("Awaiter", StringComparison.Ordinal)
                            || decl.Contains("Awaiter`", StringComparison.Ordinal))
                        && i + 1 < insns.Count)
                    {
                        var resumeOff = insns[i + 1].Offset;
                        if (!results.Contains(resumeOff)) results.Add(resumeOff);
                    }
                }
            }

            return results;
        }

        private HeldLockEntry? AcquireLock(
            SymVal lockObj,
            LockKind kind,
            bool isBlocking,
            bool isReentrant,
            bool isExclusive,
            MethodMetadataInfo method,
            int ilOffset,
            ExecState state)
        {
            if (!lockObj.IsDefiniteLockIdentity) return null;
            var key = lockObj.ToCanonicalLockKey();
            if (string.IsNullOrEmpty(key)) return null;
            var display = lockObj.ToDisplayName();

            var alreadyHeld = state.HeldLocks.FirstOrDefault(h => h.LockKey == key && h.Kind == kind);
            if (!string.IsNullOrEmpty(alreadyHeld.LockKey))
            {
                if (!isReentrant && kind == LockKind.SemaphoreSlim && isBlocking)
                {
                    SemaphoreReentries.Add(new SemaphoreReentryEvent(
                        state.UnitId, state.EntryRootName, method.Handle, ilOffset,
                        key, display, alreadyHeld.AcquireOffset, alreadyHeld.AcquireMethodHandle,
                        IsBlocking: true, [.. state.Guards]));
                }
                // Reentrant monitor/Lock already held — do not create self-edge,
                // but push a nested stack entry so balanced Exit/Dispose does not pop the outer lock.
                if (isReentrant)
                {
                    state.HeldLocks.Add(alreadyHeld);
                }
                return alreadyHeld;
            }

            // Record directed lock-order edges `held -> acquired` for exclusive blocking acquisitions
            if (isExclusive)
            {
                var allHeldExcl = state.HeldLocks
                    .Where(h => h.IsExclusive)
                    .Select(h => h.LockKey)
                    .Distinct(StringComparer.Ordinal)
                    .ToList();

                foreach (var held in state.HeldLocks)
                {
                    if (!held.IsExclusive || held.LockKey == key) continue;
                    LockEdges.Add(new LockEdgeEvent(
                        state.UnitId, state.EntryRootName, method.Handle, ilOffset,
                        held.LockKey, held.LockDisplay, key, display,
                        kind, isBlocking, IsMonitorWaitReacquire: false,
                        allHeldExcl, [.. state.Guards], state.IsOpenWorldUnit));
                }
            }

            var entry = new HeldLockEntry(key, display, kind, isReentrant, isExclusive, ilOffset, method.Handle);
            state.HeldLocks.Add(entry);
            RecordUnitLock(state.UnitId, entry);
            return entry;
        }

        private static void ReleaseLock(string lockKey, LockKind kind, ExecState state)
        {
            if (string.IsNullOrEmpty(lockKey)) return;
            for (var i = state.HeldLocks.Count - 1; i >= 0; i--)
            {
                if (state.HeldLocks[i].LockKey == lockKey && state.HeldLocks[i].Kind == kind)
                {
                    state.HeldLocks.RemoveAt(i);
                    return;
                }
            }
        }

        private static void ReleaseMostRecentLock(LockKind kind, ExecState state)
        {
            for (var i = state.HeldLocks.Count - 1; i >= 0; i--)
            {
                if (state.HeldLocks[i].Kind == kind)
                {
                    state.HeldLocks.RemoveAt(i);
                    return;
                }
            }
        }

        private void TouchStaticTypeCctor(string targetType, MethodMetadataInfo caller, int ilOffset, ExecState state)
        {
            if (string.IsNullOrEmpty(targetType) || targetType == caller.DeclaringType) return;
            if (!Index.TypesWithLockingCctor.Contains(targetType)) return;
            if (!state.InitializedCctors.Add(targetType)) return;

            if (state.HeldLocks.Any(h => h.IsExclusive))
            {
                var cctorSym = SymVal.CctorLockSym(targetType);
                var entry = AcquireLock(cctorSym, LockKind.TypeInitializer, isBlocking: true, isReentrant: true, isExclusive: true, caller, ilOffset, state);
                if (entry.HasValue)
                {
                    ReleaseLock(entry.Value.LockKey, LockKind.TypeInitializer, state);
                }
            }
        }

        private void RecordBlockingWait(string targetUnitId, bool hasTimeoutOrCancel, MethodMetadataInfo method, int ilOffset, ExecState state)
        {
            var joinStep = state.StepCounter.Next();
            HbEdges.Add(new HbEdge(targetUnitId, int.MaxValue / 2, state.UnitId, joinStep));

            var heldExcl = state.HeldLocks.Where(h => h.IsExclusive).ToList();
            if (heldExcl.Count > 0)
            {
                WaitsUnderLock.Add(new WaitUnderLockEvent(
                    state.UnitId, state.EntryRootName, method.Handle, ilOffset,
                    targetUnitId, heldExcl, hasTimeoutOrCancel, [.. state.Guards]));
            }
        }

        private void RecordFieldAccess(
            ExecState state,
            MethodMetadataInfo method,
            int ilOffset,
            string targetKey,
            string targetDisplay,
            string fieldFullName,
            FieldAccessMode mode,
            bool isVolatile,
            bool isInLoop,
            bool isClosureField,
            bool isArithmeticRmw = false,
            bool isConstantOrNullWrite = false)
        {
            var step = state.StepCounter.Next();
            var excl = state.HeldLocks.Where(h => h.IsExclusive).Select(h => h.LockKey).Distinct(StringComparer.Ordinal).ToList();
            var read = state.HeldLocks.Where(h => h.Kind == LockKind.ReaderWriterRead).Select(h => h.LockKey).Distinct(StringComparer.Ordinal).ToList();

            FieldAccesses.Add(new FieldAccessEvent(
                state.UnitId, step, state.EntryRunId, state.EntryRootName, method.Handle, ilOffset,
                targetKey, targetDisplay, fieldFullName, mode, isVolatile, isInLoop,
                excl, read, [.. state.Guards], state.EnclosingHasUnmodeledSignaling, isClosureField,
                isArithmeticRmw, isConstantOrNullWrite));
        }

        private void RecordByRefAtomicAccess(SymVal byRef, FieldAccessMode mode, MethodMetadataInfo method, int ilOffset, bool isInLoop, ExecState state, bool isArithmeticRmw = false)
        {
            if (byRef.Kind != SymValKind.ByRefField) return;
            var isStatic = byRef.BaseVal == null;
            var targetKey = BuildFieldTargetKey(isStatic, byRef.BaseVal, byRef.Id);
            if (string.IsNullOrEmpty(targetKey)) return;
            RecordFieldAccess(state, method, ilOffset, targetKey, byRef.Id, byRef.Id, mode, isVolatile: true, isInLoop, isClosureField: false, isArithmeticRmw: isArithmeticRmw);
        }

        private static bool IsInfiniteTimeoutTryEnter(SymVal[] callArgs)
        {
            // Monitor.TryEnter(obj) -> immediate (non-blocking)
            // Monitor.TryEnter(obj, int timeout) -> blocking ONLY if timeout == -1 (Timeout.Infinite)
            if (callArgs.Length < 2) return false;
            return callArgs[1].Kind == SymValKind.ConstInt && callArgs[1].IntValue == -1;
        }

        private static string BuildFieldTargetKey(bool isStatic, SymVal? owner, string fieldFullName)
        {
            if (isStatic) return $"static:{fieldFullName}";
            if (owner == null || !owner.IsDefiniteLockIdentity) return string.Empty;
            return $"{owner.ToCanonicalLockKey()}::{fieldFullName}";
        }

        private static bool IsSyntheticCachedDelegateField(string fieldName) =>
            fieldName.StartsWith("<>9__", StringComparison.Ordinal);

        private (int FieldToken, string FullName, FieldMetadataInfo? Info) ResolveField(int token)
        {
            var localToken = ResolveLocalFieldToken(Md, token);
            if (localToken != 0 && Index.FieldsByToken.TryGetValue(localToken, out var info))
            {
                return (localToken, info.FullName, info);
            }
            var (decl, name) = IlBytecodeAnalyzer.ResolveMemberName(Md, token);
            return (token, decl != null && name != null ? $"{decl}.{name}" : $"field_0x{token:X8}", null);
        }

        private string ResolveTokenTypeName(int token)
        {
            if (token == 0) return "Object";
            try
            {
                var h = MetadataTokens.EntityHandle(token);
                return h.Kind switch
                {
                    HandleKind.TypeDefinition => IlBytecodeAnalyzer.FormatTypeDef(Md, (TypeDefinitionHandle)h),
                    HandleKind.TypeReference => IlBytecodeAnalyzer.FormatTypeRef(Md, (TypeReferenceHandle)h),
                    HandleKind.TypeSpecification => IlBytecodeAnalyzer.FormatTypeSpec(Md, (TypeSpecificationHandle)h),
                    _ => "Object",
                };
            }
            catch (Exception ex) when (ex is BadImageFormatException or ArgumentException)
            {
                return "Object";
            }
        }

        private (int ParamCount, bool ReturnsVoid, bool HasThis) DecodeCallSignature(int token)
        {
            if (token == 0) return (0, true, false);
            try
            {
                var h = MetadataTokens.EntityHandle(token);
                if (h.Kind == HandleKind.MethodSpecification)
                {
                    h = Md.GetMethodSpecification((MethodSpecificationHandle)h).Method;
                }
                if (h.Kind == HandleKind.MethodDefinition)
                {
                    var mdef = Md.GetMethodDefinition((MethodDefinitionHandle)h);
                    var (pc, rv) = DecodeMethodHeader(Md, mdef.Signature);
                    return (pc, rv, (mdef.Attributes & MethodAttributes.Static) == 0);
                }
                if (h.Kind == HandleKind.MemberReference)
                {
                    var mr = Md.GetMemberReference((MemberReferenceHandle)h);
                    var reader = Md.GetBlobReader(mr.Signature);
                    var hdr = reader.ReadSignatureHeader();
                    if (hdr.Kind != SignatureKind.Method) return (0, true, false);
                    if (hdr.IsGeneric) _ = reader.ReadCompressedInteger();
                    var pc = reader.ReadCompressedInteger();
                    var retCode = reader.ReadSignatureTypeCode();
                    return (pc, retCode == SignatureTypeCode.Void, hdr.IsInstance);
                }
            }
            catch (Exception ex) when (ex is BadImageFormatException or ArgumentException)
            {
                // Ignore malformed call signatures
            }
            return (0, true, false);
        }

        private static SymVal[] BuildDelegateCallArgs(MethodMetadataInfo target, SymVal? capturedThis, ReadOnlySpan<SymVal> invokeArgs = default)
        {
            var total = target.ParameterCount + (target.IsStatic ? 0 : 1);
            var arr = new SymVal[total];
            Array.Fill(arr, SymVal.UnknownVal);
            var offset = 0;
            if (!target.IsStatic)
            {
                arr[0] = capturedThis ?? SymVal.ThisSym(target.DeclaringType);
                offset = 1;
            }
            for (var i = 0; i < invokeArgs.Length && offset + i < arr.Length; i++)
            {
                arr[offset + i] = invokeArgs[i];
            }
            return arr;
        }
    }

    #endregion

    #region Stage 3: High-Precision Tier-1 Verifiers

    /// <summary>
    /// Rule 1 (`il-deadlock-sync-over-async`):
    /// Exclusive lock L held across blocking `.Wait()`/`.Result`/`.GetResult()`/`WaitAll`
    /// where the waited task (or any transitive `TaskNeeds` continuation) acquires L on another unit.
    /// </summary>
    private static void VerifySyncOverAsyncDeadlocks(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        foreach (var wait in ctx.WaitsUnderLock)
        {
            if (wait.HasTimeoutOrCancel) continue;
            if (!GuardRefuter.AreJointlySatisfiable(wait.PathGuards)) continue;

            // BFS over transitive task/continuation dependency graph
            var reachableUnits = new HashSet<string>(StringComparer.Ordinal);
            var q = new Queue<string>();
            q.Enqueue(wait.TargetTaskUnitId);
            while (q.Count > 0)
            {
                var u = q.Dequeue();
                if (!reachableUnits.Add(u)) continue;
                if (ctx.TaskNeedsGraph.TryGetValue(u, out var children))
                {
                    foreach (var c in children) q.Enqueue(c);
                }
            }

            foreach (var held in wait.HeldExclusiveLocks)
            {
                if (held.Kind == LockKind.SemaphoreSlim
                    && ctx.Semaphores.TryGetValue(held.LockKey, out var semInfo)
                    && !semInfo.IsMutexLike)
                {
                    continue;
                }

                foreach (var targetUnit in reachableUnits)
                {
                    if (targetUnit == wait.UnitId) continue;
                    if (!ctx.LocksAcquiredByUnit.TryGetValue(targetUnit, out var unitLocks)) continue;

                    var conflict = unitLocks.FirstOrDefault(ul => ul.IsExclusive && ul.LockKey == held.LockKey);
                    if (string.IsNullOrEmpty(conflict.LockKey)) continue;

                    var (waitFile, waitLine) = ctx.ResolveLoc(wait.MethodHandle, wait.IlOffset);
                    var (contFile, contLine) = ctx.ResolveLoc(conflict.AcquireMethodHandle, conflict.AcquireOffset);
                    var dedupKey = $"{RuleSyncOverAsyncDeadlock}:{waitFile}:{waitLine}:{held.LockKey}";
                    if (!emitted.Add(dedupKey)) continue;

                    findings.Add(new Finding(
                        Tool: IlBytecodeAnalyzer.ToolId,
                        Rule: RuleSyncOverAsyncDeadlock,
                        Severity: "critical",
                        Score: 96,
                        File: waitFile,
                        Line: waitLine,
                        Fn: wait.RootMethodName,
                        Message: $"Sync-over-async deadlock: thread holds exclusive lock `{held.LockDisplay}` across a blocking task wait, while post-await continuation/task at `{contFile}:{contLine}` attempts to acquire the same lock `{held.LockDisplay}`.",
                        Fix: "Never block on `.Wait()`/`.Result`/`.GetAwaiter().GetResult()` while holding a lock. Release the lock before awaiting asynchronously (`await`), or restructure so the async continuation does not re-acquire the same lock."));
                }
            }
        }
    }

    /// <summary>
    /// Rule 2 (`il-deadlock-semaphore-reentry`):
    /// Non-reentrant mutex-mode `SemaphoreSlim(1)` acquired via blocking Wait while already held on the same thread/unit.
    /// </summary>
    private static void VerifySemaphoreReentryDeadlocks(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        foreach (var ev in ctx.SemaphoreReentries)
        {
            if (!ev.IsBlocking) continue;
            if (!GuardRefuter.AreJointlySatisfiable(ev.PathGuards)) continue;
            if (!ctx.Semaphores.TryGetValue(ev.SemKey, out var semInfo) || !semInfo.IsMutexLike) continue;

            var (file, line) = ctx.ResolveLoc(ev.MethodHandle, ev.IlOffset);
            var (firstFile, firstLine) = ctx.ResolveLoc(ev.FirstAcquireMethodHandle, ev.FirstAcquireOffset);
            var dedupKey = $"{RuleSemaphoreReentry}:{file}:{line}:{ev.SemKey}";
            if (!emitted.Add(dedupKey)) continue;

            findings.Add(new Finding(
                Tool: IlBytecodeAnalyzer.ToolId,
                Rule: RuleSemaphoreReentry,
                Severity: "critical",
                Score: 95,
                File: file,
                Line: line,
                Fn: ev.RootMethodName,
                Message: $"Self-deadlock on non-reentrant `SemaphoreSlim(1)` `{ev.SemDisplay}`: re-acquired via blocking `Wait()` on the same call path after already being acquired at `{firstFile}:{firstLine}`.",
                Fix: "Unlike `lock`/`Monitor`, `SemaphoreSlim(1)` is not reentrant. Extract an unlocked internal helper method for nested calls, or release the semaphore before re-entering."));
        }
    }

    /// <summary>
    /// Rule 3 (`il-deadlock-lock-order-cycle`):
    /// Detects 2-, 3-, and 4-lock ordering cycles across distinct concurrent units (or distinct
    /// public/non-ctor methods on the same class owning distinct lock fields), filtering out:
    /// common outer gate locks, finite-timeout TryEnter/Wait, signaling SemaphoreSlims,
    /// same-thread sequential reversals, and contradictory path guards.
    /// </summary>
    private static void VerifyLockOrderCycles(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        var validEdges = new List<LockEdgeEvent>();
        foreach (var e in ctx.LockEdges)
        {
            if (!e.IsBlocking) continue;
            if (e.HeldLockKey == e.AcquiredLockKey) continue;
            if (e.AcquiredKind == LockKind.SemaphoreSlim
                && ctx.Semaphores.TryGetValue(e.AcquiredLockKey, out var acqSem)
                && !acqSem.IsMutexLike)
            {
                continue;
            }
            if (ctx.Semaphores.TryGetValue(e.HeldLockKey, out var heldSem) && !heldSem.IsMutexLike)
            {
                continue;
            }
            validEdges.Add(e);
        }

        if (validEdges.Count < 2) return;

        // Index edges by HeldLockKey
        var adj = new Dictionary<string, List<LockEdgeEvent>>(StringComparer.Ordinal);
        foreach (var e in validEdges)
        {
            if (!adj.TryGetValue(e.HeldLockKey, out var list))
            {
                list = [];
                adj[e.HeldLockKey] = list;
            }
            list.Add(e);
        }

        // Bounded simple-cycle search (k = 2..4)
        var reportedCycles = new HashSet<string>(StringComparer.Ordinal);
        var remainingVisits = MaxCycleSearchVisits;
        foreach (var startNode in adj.Keys.OrderBy(k => k, StringComparer.Ordinal))
        {
            if (remainingVisits <= 0) break;
            var path = new List<LockEdgeEvent>(4);
            var visitedLocks = new HashSet<string>(StringComparer.Ordinal) { startNode };
            SearchLockCycles(startNode, startNode, adj, path, visitedLocks, ctx, findings, emitted, reportedCycles, ref remainingVisits);
        }
    }

    private static void SearchLockCycles(
        string startNode,
        string currentNode,
        Dictionary<string, List<LockEdgeEvent>> adj,
        List<LockEdgeEvent> path,
        HashSet<string> visitedLocks,
        AnalysisSession ctx,
        List<Finding> findings,
        HashSet<string> emitted,
        HashSet<string> reportedCycles,
        ref int remainingVisits)
    {
        if (remainingVisits <= 0 || path.Count >= 4 || !adj.TryGetValue(currentNode, out var outgoing)) return;

        foreach (var edge in outgoing)
        {
            if (--remainingVisits <= 0) return;
            var next = edge.AcquiredLockKey;
            if (next == startNode && path.Count >= 1)
            {
                path.Add(edge);
                TryReportCycle(path, ctx, findings, emitted, reportedCycles);
                path.RemoveAt(path.Count - 1);
                continue;
            }

            // Canonical ordering avoids reporting the same cycle starting from every vertex
            if (string.CompareOrdinal(next, startNode) <= 0) continue;
            if (!visitedLocks.Add(next)) continue;

            path.Add(edge);
            SearchLockCycles(startNode, next, adj, path, visitedLocks, ctx, findings, emitted, reportedCycles, ref remainingVisits);
            path.RemoveAt(path.Count - 1);
            visitedLocks.Remove(next);
        }
    }

    private static void TryReportCycle(
        List<LockEdgeEvent> cycle,
        AnalysisSession ctx,
        List<Finding> findings,
        HashSet<string> emitted,
        HashSet<string> reportedCycles)
    {
        // 1. Every edge in the cycle must come from a distinct concurrent unit (prevents single-thread AB then BA FPs)
        var units = new HashSet<string>(StringComparer.Ordinal);
        foreach (var e in cycle)
        {
            if (!units.Add(e.UnitId)) return;
        }

        // 2. Pairwise gate-lock exclusion: if any two edges share a common held exclusive lock,
        //    they are mutually serialized and can NEVER deadlock.
        for (var i = 0; i < cycle.Count; i++)
        {
            for (var j = i + 1; j < cycle.Count; j++)
            {
                if (HasIntersection(cycle[i].AllHeldExclusiveLocks, cycle[j].AllHeldExclusiveLocks))
                {
                    return;
                }
            }
        }

        // 3. Demand-driven pure-C# CEGAR guard feasibility check
        var combinedGuards = new List<GuardAtom>();
        foreach (var e in cycle) combinedGuards.AddRange(e.PathGuards);
        if (!GuardRefuter.AreJointlySatisfiable(combinedGuards)) return;

        // 3b. Pure `.cctor` dominance check: if a pure type-initializer cycle involves a non-public helper
        //     type whose ONLY external referrers in the assembly are the other types in the cycle (e.g.,
        //     `Interop+Ssl` -> `Interop+SslInitializer`), the outer `.cctor` strictly dominates the inner `.cctor`,
        //     so no second thread can independently enter the inner `.cctor` first.
        if (cycle.All(e => e.AcquiredKind == LockKind.TypeInitializer))
        {
            var cycleTypes = new HashSet<string>(
                cycle.Select(e => e.HeldLockKey.StartsWith("cctor:", StringComparison.Ordinal) ? e.HeldLockKey[6..] : e.HeldLockKey),
                StringComparer.Ordinal);
            foreach (var t in cycleTypes)
            {
                if (ctx.Index.PublicTypes.Contains(t)) continue;
                if (ctx.Index.TypeExternalReferrers.TryGetValue(t, out var refs)
                    && refs.Count > 0
                    && refs.IsSubsetOf(cycleTypes))
                {
                    return;
                }
            }
        }

        // 4. Canonical cycle key to deduplicate
        var lockSig = string.Join("->", cycle.Select(e => e.HeldLockKey));
        if (!reportedCycles.Add(lockSig)) return;

        var primary = cycle[0];
        var (file, line) = ctx.ResolveLoc(primary.MethodHandle, primary.IlOffset);
        var dedupKey = $"{RuleLockOrderCycle}:{file}:{line}:{lockSig}";
        if (!emitted.Add(dedupKey)) return;

        var cycleSteps = string.Join(" | ", cycle.Select(e =>
        {
            var (ef, el) = ctx.ResolveLoc(e.MethodHandle, e.IlOffset);
            var waitTag = e.IsMonitorWaitReacquire ? " (via Monitor.Wait re-acquire)" : "";
            return $"{e.RootMethodName} ({ef}:{el}): `{e.HeldLockDisplay}` -> `{e.AcquiredLockDisplay}`{waitTag}";
        }));

        findings.Add(new Finding(
            Tool: IlBytecodeAnalyzer.ToolId,
            Rule: RuleLockOrderCycle,
            Severity: "critical",
            Score: 95,
            File: file,
            Line: line,
            Fn: primary.RootMethodName,
            Message: $"Lock-order inversion deadlock ({cycle.Count}-lock cycle): {cycleSteps}.",
            Fix: "Establish and enforce a strict global lock acquisition order across all threads/methods (or guard both paths with a single coarse lock / lock-id ordering)."));
    }

    /// <summary>
    /// Rule 4 (`il-race-write-under-read-lock`):
    /// Plain unsynchronized write to a shared field while holding `ReaderWriterLockSlim.EnterReadLock()`
    /// and NO exclusive lock.
    /// </summary>
    private static void VerifyWriteUnderReadLock(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        foreach (var acc in ctx.FieldAccesses)
        {
            if (acc.Mode is not (FieldAccessMode.PlainWrite or FieldAccessMode.CollectionMutate)) continue;
            if (acc.HeldReadLocks.Count == 0 || acc.HeldExclusiveLocks.Count > 0) continue;

            // A static ReaderWriterLockSlim read lock (e.g., Process.s_processStartLock) coordinates
            // process-wide events across distinct `this` instances — mutating an instance field on `this`
            // under only static read locks is thread-confined to that instance, not shared static state.
            if (acc.TargetKey.StartsWith("this:", StringComparison.Ordinal)
                && acc.HeldReadLocks.All(l => l.StartsWith("static:", StringComparison.Ordinal)))
            {
                continue;
            }

            if (!GuardRefuter.AreJointlySatisfiable(acc.PathGuards)) continue;

            var (file, line) = ctx.ResolveLoc(acc.MethodHandle, acc.IlOffset);
            var dedupKey = $"{RuleWriteUnderReadLock}:{file}:{line}:{acc.TargetKey}";
            if (!emitted.Add(dedupKey)) continue;

            findings.Add(new Finding(
                Tool: IlBytecodeAnalyzer.ToolId,
                Rule: RuleWriteUnderReadLock,
                Severity: "high",
                Score: 88,
                File: file,
                Line: line,
                Fn: acc.RootMethodName,
                Message: $"Data race: mutating `{acc.TargetDisplay}` while holding a shared `ReaderWriterLockSlim` read lock (multiple reader threads execute concurrently without mutual exclusion).",
                Fix: "Acquire `EnterWriteLock()` (or upgrade from `EnterUpgradeableReadLock()`) before mutating shared state, or use `Interlocked`/thread-safe collections."));
        }
    }

    /// <summary>
    /// Rule 5 (`il-race-mixed-atomic-plain`):
    /// Same non-readonly, non-ThreadStatic field accessed with `Interlocked`/`Volatile` in one
    /// concurrent unit (or non-ctor method) and mutated via a plain unsynchronized write in another.
    /// </summary>
    private static void VerifyMixedAtomicPlainRaces(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        var hb = BuildTransitiveHb(ctx.HbEdges);
        var byField = ctx.FieldAccesses
            .Where(a => a.Mode is FieldAccessMode.PlainWrite or FieldAccessMode.PlainRead
                or FieldAccessMode.AtomicRmw or FieldAccessMode.AtomicWrite or FieldAccessMode.AtomicRead)
            .GroupBy(a => a.FieldFullName, StringComparer.Ordinal);

        foreach (var group in byField)
        {
            // C# field-like events always emit Interlocked.CompareExchange in compiler-generated add_/remove_,
            // while Dispose() legitimately clears the backing delegate with a plain null assignment.
            if (ctx.Index.EventBackingFields.Contains(group.Key)) continue;

            var accesses = group.ToList();
            var atomics = accesses.Where(a => a.Mode is FieldAccessMode.AtomicRmw or FieldAccessMode.AtomicWrite).ToList();
            var plainWrites = accesses
                .Where(a => a.Mode == FieldAccessMode.PlainWrite
                    && a.HeldExclusiveLocks.Count == 0
                    && !(ctx.EarliestCasStep.TryGetValue((a.UnitId, group.Key), out var casStep) && casStep < a.StepIndex))
                .ToList();
            if (atomics.Count == 0 || plainWrites.Count == 0) continue;

            var earliestPlainReadStepByUnit = new Dictionary<string, int>(StringComparer.Ordinal);
            foreach (var a in accesses)
            {
                if (a.Mode == FieldAccessMode.PlainRead)
                {
                    if (!earliestPlainReadStepByUnit.TryGetValue(a.UnitId, out var prev) || a.StepIndex < prev)
                    {
                        earliestPlainReadStepByUnit[a.UnitId] = a.StepIndex;
                    }
                }
            }

            var pairBudget = MaxPairChecksPerGroup;
            foreach (var atom in atomics)
            {
                foreach (var plain in plainWrites)
                {
                    if (--pairBudget <= 0) goto nextField;
                    if (atom.UnitId == plain.UnitId) continue;
                    // Check same target key when both are instance-scoped (avoid false match across two distinct allocs)
                    if (atom.TargetKey != plain.TargetKey
                        && !(atom.TargetKey.StartsWith("this:", StringComparison.Ordinal) && plain.TargetKey.StartsWith("this:", StringComparison.Ordinal)))
                    {
                        continue;
                    }

                    // For instance fields across unrelated non-concurrent methods, idiomatic C# classes combine
                    // lazy CompareExchange/Volatile cache publication (or idempotent TryClose / checkpoint reset)
                    // with plain writes during single-owner lifecycle phases (Initialize/Start/Recover/Reset/Dispose).
                    // Require either:
                    //   (1) explicit concurrency within the same entry run,
                    //   (2) a process-wide static field, or
                    //   (3) an arithmetic Interlocked counter RMW paired with a plain read-modify-write (`_x++`/`_x += k`),
                    //       not a one-shot startup/recovery overwrite (`_x = value`).
                    var isExplicitConcurrent = atom.EntryRunId == plain.EntryRunId
                        && (ctx.SpawnedUnits.Contains(atom.UnitId)
                            || ctx.SpawnedUnits.Contains(plain.UnitId)
                            || ctx.AsyncContinuationUnits.Contains(atom.UnitId)
                            || ctx.AsyncContinuationUnits.Contains(plain.UnitId));
                    var isStaticField = atom.TargetKey.StartsWith("static:", StringComparison.Ordinal) && !plain.IsConstantOrNullWrite;
                    var isPlainRmw = earliestPlainReadStepByUnit.TryGetValue(plain.UnitId, out var readStep) && readStep < plain.StepIndex;
                    var isArithCounterRmw = atom.IsArithmeticRmw && !plain.IsConstantOrNullWrite && isPlainRmw;
                    if (!isExplicitConcurrent && !isStaticField && !isArithCounterRmw)
                    {
                        continue;
                    }

                    if (HasIntersection(atom.HeldExclusiveLocks, plain.HeldExclusiveLocks)) continue;
                    if (IsOrderedByHb(hb, atom, plain) || IsOrderedByHb(hb, plain, atom)) continue;
                    if (!GuardRefuter.AreJointlySatisfiable(atom.PathGuards.Concat(plain.PathGuards))) continue;

                    var (pFile, pLine) = ctx.ResolveLoc(plain.MethodHandle, plain.IlOffset);
                    var (aFile, aLine) = ctx.ResolveLoc(atom.MethodHandle, atom.IlOffset);
                    var dedupKey = $"{RuleMixedAtomicPlain}:{pFile}:{pLine}:{group.Key}";
                    if (!emitted.Add(dedupKey)) continue;

                    findings.Add(new Finding(
                        Tool: IlBytecodeAnalyzer.ToolId,
                        Rule: RuleMixedAtomicPlain,
                        Severity: "high",
                        Score: 88,
                        File: pFile,
                        Line: pLine,
                        Fn: plain.RootMethodName,
                        Message: $"Data race (mixed atomic & plain access): `{group.Key}` is updated atomically at `{aFile}:{aLine}` (`Interlocked`/`Volatile`) but written without synchronization at `{pFile}:{pLine}`.",
                        Fix: "Use `Interlocked` / `Volatile` consistently for every concurrent read and write to this field, or protect all accesses with the same lock."));
                    goto nextField;
                }
            }
            nextField:;
        }
    }

    /// <summary>
    /// Rule 6 (`il-race-unsync-shared-mutation`):
    /// High-precision scoped concurrent mutation detector:
    ///   (a) Explicit `Task.Run`/`Thread` shared-field or non-thread-safe BCL collection (`List`/`Dictionary`/`HashSet`)
    ///       races with definite non-Unknown target identity, HB non-ordering, disjoint locks, AND signaling-silence gate.
    ///   (b) Classic C# closure loop-variable capture race (`<>c__DisplayClass` mutated in a loop while read in a spawned task).
    /// </summary>
    private static void VerifyUnsyncSharedMutations(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        var hb = BuildTransitiveHb(ctx.HbEdges);
        var byTarget = ctx.FieldAccesses.GroupBy(a => a.TargetKey, StringComparer.Ordinal);

        foreach (var group in byTarget)
        {
            var accesses = group.ToList();
            if (accesses.Count < 2) continue;

            var sepIdx = group.Key.IndexOf("::", StringComparison.Ordinal);
            var isLoopAllocatedClosure = sepIdx > 0 && ctx.LoopAllocatedAllocs.Contains(group.Key[..sepIdx]);

            var pairBudget = MaxPairChecksPerGroup;
            for (var i = 0; i < accesses.Count; i++)
            {
                var a1 = accesses[i];
                for (var j = i + 1; j < accesses.Count; j++)
                {
                    if (--pairBudget <= 0) goto nextTarget;
                    var a2 = accesses[j];
                    if (a1.UnitId == a2.UnitId) continue;

                    // Require both units to belong to the exact same entrypoint invocation (EntryRunId,
                    // preventing overloaded methods with identical names from cross-comparing units)
                    // AND at least one genuinely concurrently spawned unit (Task.Run, Thread.Start, ContinueWith,
                    // multi-task Task.WhenAll, or Parallel.* — not strictly sequential single-await continuations).
                    if (a1.EntryRunId != a2.EntryRunId) continue;
                    var involvesSpawned = ctx.SpawnedUnits.Contains(a1.UnitId)
                        || ctx.SpawnedUnits.Contains(a2.UnitId);
                    if (!involvesSpawned) continue;

                    // Require at least one unsynchronized mutation (plain write or BCL collection mutator)
                    var a1Mut = a1.Mode is FieldAccessMode.PlainWrite or FieldAccessMode.CollectionMutate;
                    var a2Mut = a2.Mode is FieldAccessMode.PlainWrite or FieldAccessMode.CollectionMutate;
                    if (!a1Mut && !a2Mut) continue;

                    // Strict Signaling-Silence FP Gate: abstain if unmodeled signaling (`ManualResetEvent`, `Channel`,
                    // `Monitor.Pulse`, P/Invoke syscalls, or volatile spin-wait) exists anywhere in the enclosing root.
                    // A `TaskCompletionSource` is a one-shot completion signal (not a mutual-exclusion lock), so it does
                    // not serialize concurrent mutations of a shared non-thread-safe collection across spawned tasks.
                    var isConcurrentCollectionMutate = a1.Mode == FieldAccessMode.CollectionMutate
                        && a2.Mode == FieldAccessMode.CollectionMutate
                        && ctx.SpawnedUnits.Contains(a1.UnitId)
                        && ctx.SpawnedUnits.Contains(a2.UnitId);
                    if (isConcurrentCollectionMutate)
                    {
                        if (ctx.RootsWithStrongUnmodeledSignaling.Contains(a1.EntryRunId))
                        {
                            continue;
                        }
                    }
                    else if (a1.EnclosingHasUnmodeledSignaling
                        || a2.EnclosingHasUnmodeledSignaling
                        || ctx.RootsWithUnmodeledSignaling.Contains(a1.EntryRunId))
                    {
                        continue;
                    }

                    // Exclude mixed atomic/plain (already reported with a sharper message by Rule 5)
                    var a1Atomic = a1.Mode is FieldAccessMode.AtomicRead or FieldAccessMode.AtomicWrite or FieldAccessMode.AtomicRmw;
                    var a2Atomic = a2.Mode is FieldAccessMode.AtomicRead or FieldAccessMode.AtomicWrite or FieldAccessMode.AtomicRmw;
                    if (a1Atomic || a2Atomic) continue;

                    // Common exclusive lock protects both accesses
                    if (HasIntersection(a1.HeldExclusiveLocks, a2.HeldExclusiveLocks)) continue;

                    // Happens-before ordering (safe publication before Task.Run/Thread.Start or after Join/WaitAll).
                    // Only hoisted closures (allocated outside the loop, e.g. C# `for (int i = ...)`) race across iterations;
                    // C# 5+ `foreach` allocates a fresh closure object inside each iteration (`isLoopAllocatedClosure == true`).
                    var isLoopCapture = !isLoopAllocatedClosure
                        && ((a1.IsClosureField && a1.IsInLoop && a1Mut && ctx.SpawnedUnits.Contains(a2.UnitId))
                            || (a2.IsClosureField && a2.IsInLoop && a2Mut && ctx.SpawnedUnits.Contains(a1.UnitId)));
                    if (!isLoopCapture && (IsOrderedByHb(hb, a1, a2) || IsOrderedByHb(hb, a2, a1))) continue;

                    if (!GuardRefuter.AreJointlySatisfiable(a1.PathGuards.Concat(a2.PathGuards))) continue;

                    var primary = a1Mut ? a1 : a2;
                    var other = a1Mut ? a2 : a1;
                    var (f1, l1) = ctx.ResolveLoc(primary.MethodHandle, primary.IlOffset);
                    var (f2, l2) = ctx.ResolveLoc(other.MethodHandle, other.IlOffset);
                    var dedupKey = $"{RuleUnsyncSharedMutation}:{f1}:{l1}:{f2}:{l2}:{primary.FieldFullName}";
                    if (!emitted.Add(dedupKey)) continue;

                    var kindNote = isLoopCapture
                        ? $"Closure loop-variable race: captured variable `{primary.TargetDisplay}` is mutated in a loop at `{f1}:{l1}` while read concurrently by a spawned task at `{f2}:{l2}`."
                        : primary.Mode == FieldAccessMode.CollectionMutate
                            ? $"Concurrent unsynchronized mutation of non-thread-safe collection (`{primary.TargetDisplay}`) across concurrent tasks at `{f1}:{l1}` and `{f2}:{l2}`."
                            : $"Unsynchronized concurrent data race on shared `{primary.TargetDisplay}` between `{f1}:{l1}` ({primary.Mode}) and `{f2}:{l2}` ({other.Mode}) with no common lock or happens-before edge.";

                    var fixHint = isLoopCapture
                        ? "Copy the loop variable into a fresh local inside the loop body before capturing it in `Task.Run`/`Thread`."
                        : primary.Mode == FieldAccessMode.CollectionMutate
                            ? "Protect collection accesses with a shared lock or switch to a thread-safe `System.Collections.Concurrent` collection."
                            : "Synchronize shared field accesses with a common `lock`, `Interlocked`, or `Volatile`, or avoid mutating shared state across concurrent tasks.";

                    findings.Add(new Finding(
                        Tool: IlBytecodeAnalyzer.ToolId,
                        Rule: RuleUnsyncSharedMutation,
                        Severity: "high",
                        Score: 86,
                        File: f1,
                        Line: l1,
                        Fn: primary.RootMethodName,
                        Message: kindNote,
                        Fix: fixHint));
                    goto nextTarget;
                }
            }
            nextTarget:;
        }
    }

    /// <summary>
    /// Detects unsynchronized writes to multi-word `Nullable&lt;T&gt;` fields inside `override GetHashCode()`,
    /// which is invoked concurrently by shared dictionaries/caches and suffers torn `hasValue`/`value` reads
    /// (e.g., dotnet/aspnetcore#70667 `ModelMetadata.GetHashCode`).
    /// </summary>
    private static void VerifyTornNullableHashCodeWrites(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        foreach (var (mh, ilOffset, rootName, fieldFullName) in ctx.TornNullableHashCodeWrites)
        {
            var (file, line) = ctx.ResolveLoc(mh, ilOffset);
            var dedupKey = $"{RuleUnsyncSharedMutation}:nullable-hash:{file}:{line}:{fieldFullName}";
            if (!emitted.Add(dedupKey)) continue;

            findings.Add(new Finding(
                Tool: IlBytecodeAnalyzer.ToolId,
                Rule: RuleUnsyncSharedMutation,
                Severity: "high",
                Score: 88,
                File: file,
                Line: line,
                Fn: rootName,
                Message: $"Data race (torn `Nullable<T>` write in `GetHashCode()`): `{fieldFullName}` is lazily written without synchronization inside `GetHashCode()`. Because `Nullable<T>` stores `hasValue` and `value` non-atomically, concurrent dictionary/cache lookups can observe a torn hash code or throw `InvalidOperationException`.",
                Fix: "Compute the hash eagerly into a `readonly int` field in the constructor, or cache an `int` sentinel (e.g. `0` = uncomputed) with atomic `int` reads/writes instead of `Nullable<int>`."));
        }
    }

    /// <summary>
    /// Detects broken double-checked locking / unsafe publication: a newly allocated object is assigned to a
    /// shared field under a lock and then mutated AFTER publication, while another path reads that shared field
    /// outside the lock (fast-path DCL read), allowing readers to observe a partially initialized object (e.g. yarp#1725).
    /// </summary>
    private static void VerifyPostPublicationMutations(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        if (ctx.PostPublicationMutations.Count == 0) return;

        // Group unlocked reads by field name
        var unlockedReadsByField = new Dictionary<string, List<FieldAccessEvent>>(StringComparer.Ordinal);
        foreach (var acc in ctx.FieldAccesses)
        {
            if (acc.Mode is FieldAccessMode.PlainRead or FieldAccessMode.AtomicRead && acc.HeldExclusiveLocks.Count == 0)
            {
                if (!unlockedReadsByField.TryGetValue(acc.FieldFullName, out var list))
                {
                    list = [];
                    unlockedReadsByField[acc.FieldFullName] = list;
                }
                list.Add(acc);
            }
        }
        if (unlockedReadsByField.Count == 0) return;

        foreach (var (mh, ilOffset, rootName, entryRunId, mutStepIndex, pubField, mutMember, pubLocks) in ctx.PostPublicationMutations)
        {
            if (pubLocks.Count == 0) continue;
            if (!unlockedReadsByField.TryGetValue(pubField, out var reads)) continue;

            // Require an actual intra-method DCL fast-path unlocked read BEFORE the locked publish+mutate
            // (`if (_field == null) { lock (_gate) { _field = new ...; _field.X = ...; } }`).
            // Cross-method unlocked reads frequently belong to single-owner lifecycle/startup phases
            // (e.g. BuildManager.BeginBuild, ActivationData, RenderTarget.BeginDrawCore) rather than DCL.
            var hasDclFastPathRead = false;
            foreach (var r in reads)
            {
                if (r.EntryRunId == entryRunId && r.RootMethodName == rootName && r.StepIndex < mutStepIndex)
                {
                    hasDclFastPathRead = true;
                    break;
                }
            }
            if (!hasDclFastPathRead) continue;

            var (file, line) = ctx.ResolveLoc(mh, ilOffset);
            var dedupKey = $"{RuleUnsyncSharedMutation}:post-pub:{file}:{line}:{pubField}:{mutMember}";
            if (!emitted.Add(dedupKey)) continue;

            findings.Add(new Finding(
                Tool: IlBytecodeAnalyzer.ToolId,
                Rule: RuleUnsyncSharedMutation,
                Severity: "high",
                Score: 88,
                File: file,
                Line: line,
                Fn: rootName,
                Message: $"Unsafe publication / broken double-checked locking: `{pubField}` is read outside a lock on a fast path, yet the newly allocated object is mutated (`{mutMember}`) AFTER already being assigned to `{pubField}` inside the lock. Concurrent readers can observe a partially initialized object.",
                Fix: "Fully initialize the new object in a local variable (`var tmp = new ...; tmp.Init();`) before publishing it to the shared field with `Volatile.Write` / `volatile`."));
        }
    }

    /// <summary>
    /// Detects unbalanced lock acquisitions inside `finally` blocks where the lock is neither released
    /// within the `finally` handler nor released inside the corresponding `try` block (temporary-unlock pattern).
    /// Catches copy-paste `Monitor.Enter` in `finally` and leaked locks on exception unwind (e.g. Avalonia#7455).
    /// </summary>
    private static void VerifyLockInFinally(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        foreach (var method in ctx.Index.MethodsByToken.Values)
        {
            if (method.Instructions == null || method.ExceptionClauses == null || method.ExceptionClauses.Count == 0)
                continue;

            foreach (var clause in method.ExceptionClauses)
            {
                if (clause.Kind != ExceptionRegionKind.Finally) continue;

                // Precompute offsets that belong to any finally handler in this method
                bool IsInsideAnyFinally(int off)
                {
                    foreach (var other in method.ExceptionClauses)
                    {
                        if (other.Kind == ExceptionRegionKind.Finally && off >= other.HandlerOffset && off < other.HandlerEndOffset)
                            return true;
                    }
                    return false;
                }

                // Collect lock acquires/releases inside this `finally` handler and temporary-unlock releases
                // executed in normal/try code prior to `clause.TryEndOffset` (e.g. `Monitor.Exit(x); try { ... } finally { Monitor.Enter(x); }`).
                List<(int Offset, LockKind Kind, string CallDesc)>? acquires = null;
                HashSet<LockKind>? finallyReleases = null;
                HashSet<LockKind>? priorReleases = null;

                foreach (var ins in method.Instructions)
                {
                    if ((ins.OpCode != OpCodes.Call && ins.OpCode != OpCodes.Callvirt) || ins.MetadataToken == 0)
                        continue;

                    var inFinally = ins.Offset >= clause.HandlerOffset && ins.Offset < clause.HandlerEndOffset;
                    var isPriorNormalCode = ins.Offset < clause.TryEndOffset && !IsInsideAnyFinally(ins.Offset);
                    if (!inFinally && !isPriorNormalCode) continue;

                    var (decl, name) = IlBytecodeAnalyzer.ResolveMemberName(ctx.Md, ins.MetadataToken);
                    if (decl == null || name == null) continue;

                    if (inFinally)
                    {
                        if (TryClassifyLockAcquire(decl, name, out var acqKind))
                        {
                            acquires ??= [];
                            acquires.Add((ins.Offset, acqKind, $"{decl}.{name}"));
                        }
                        if (TryClassifyLockRelease(decl, name, out var relKind))
                        {
                            finallyReleases ??= [];
                            finallyReleases.Add(relKind);
                        }
                    }
                    else if (isPriorNormalCode && TryClassifyLockRelease(decl, name, out var priorRelKind))
                    {
                        priorReleases ??= [];
                        priorReleases.Add(priorRelKind);
                    }
                }

                if (acquires == null) continue;

                foreach (var (offset, kind, callDesc) in acquires)
                {
                    if (finallyReleases != null && finallyReleases.Contains(kind)) continue;
                    if (priorReleases != null && priorReleases.Contains(kind)) continue;

                    var (file, line) = ctx.ResolveLoc(method.Handle, offset);
                    var dedupKey = $"{RuleLockInFinally}:{file}:{line}:{kind}";
                    if (!emitted.Add(dedupKey)) continue;

                    findings.Add(new Finding(
                        Tool: IlBytecodeAnalyzer.ToolId,
                        Rule: RuleLockInFinally,
                        Severity: "critical",
                        Score: 96,
                        File: file,
                        Line: line,
                        Fn: method.FullName,
                        Message: $"Unbalanced lock acquisition in `finally` block: `{callDesc}` acquires `{kind}` inside a `finally` handler without a matching release in the `finally` or `try` block, leaking the lock or deadlocking on unwind.",
                        Fix: "Release the lock in `finally` (e.g. `Monitor.Exit` / `ExitWriteLock` / `Release`) instead of acquiring it, or ensure any lock acquired inside `finally` is scoped and released within the same `finally` block."));
                }
            }
        }
    }

    private static bool TryClassifyLockAcquire(string decl, string name, out LockKind kind)
    {
        if (decl == "System.Threading.Monitor" && name is "Enter" or "TryEnter") { kind = LockKind.Monitor; return true; }
        if (decl == "System.Threading.Lock" && name is "Enter" or "EnterScope" or "TryEnter") { kind = LockKind.DotNetLock; return true; }
        if (decl == "System.Threading.ReaderWriterLockSlim" && name is "EnterReadLock" or "TryEnterReadLock") { kind = LockKind.ReaderWriterRead; return true; }
        if (decl == "System.Threading.ReaderWriterLockSlim" && name is "EnterWriteLock" or "TryEnterWriteLock") { kind = LockKind.ReaderWriterWrite; return true; }
        if (decl == "System.Threading.ReaderWriterLockSlim" && name is "EnterUpgradeableReadLock" or "TryEnterUpgradeableReadLock") { kind = LockKind.ReaderWriterUpgradeable; return true; }
        if (decl == "System.Threading.SemaphoreSlim" && name is "Wait" or "WaitAsync") { kind = LockKind.SemaphoreSlim; return true; }
        if (decl == "System.Threading.Mutex" && name == "WaitOne") { kind = LockKind.Mutex; return true; }
        kind = default;
        return false;
    }

    private static bool TryClassifyLockRelease(string decl, string name, out LockKind kind)
    {
        if (decl == "System.Threading.Monitor" && name == "Exit") { kind = LockKind.Monitor; return true; }
        if ((decl == "System.Threading.Lock" && name == "Exit") || (decl == "System.Threading.Lock+Scope" && name == "Dispose")) { kind = LockKind.DotNetLock; return true; }
        if (decl == "System.Threading.ReaderWriterLockSlim" && name == "ExitReadLock") { kind = LockKind.ReaderWriterRead; return true; }
        if (decl == "System.Threading.ReaderWriterLockSlim" && name == "ExitWriteLock") { kind = LockKind.ReaderWriterWrite; return true; }
        if (decl == "System.Threading.ReaderWriterLockSlim" && name == "ExitUpgradeableReadLock") { kind = LockKind.ReaderWriterUpgradeable; return true; }
        if (decl == "System.Threading.SemaphoreSlim" && name == "Release") { kind = LockKind.SemaphoreSlim; return true; }
        if (decl == "System.Threading.Mutex" && name == "ReleaseMutex") { kind = LockKind.Mutex; return true; }
        kind = default;
        return false;
    }

    /// <summary>
    /// Detects completing a `TaskCompletionSource` created without `TaskCreationOptions.RunContinuationsAsynchronously`
    /// while holding an exclusive lock, which executes arbitrary caller `await` continuations synchronously under the lock
    /// and causes reentrant deadlocks or lock-order inversions (e.g. App-vNext/Polly#2953).
    /// </summary>
    private static void VerifySyncTcsUnderLock(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        foreach (var (mh, ilOffset, rootName, lockKey, lockDisplay, lockKind, methodName) in ctx.SyncTcsUnderLockEvents)
        {
            if (lockKind == LockKind.SemaphoreSlim
                && (!ctx.Semaphores.TryGetValue(lockKey, out var semInfo) || !semInfo.IsMutexLike))
            {
                continue;
            }

            var (file, line) = ctx.ResolveLoc(mh, ilOffset);
            var dedupKey = $"{RuleSyncTcsUnderLock}:{file}:{line}:{methodName}";
            if (!emitted.Add(dedupKey)) continue;

            findings.Add(new Finding(
                Tool: IlBytecodeAnalyzer.ToolId,
                Rule: RuleSyncTcsUnderLock,
                Severity: "high",
                Score: 90,
                File: file,
                Line: line,
                Fn: rootName,
                Message: $"Deadlock / lock-inversion risk: `TaskCompletionSource.{methodName}()` is called while holding exclusive lock `{lockDisplay}` on a `TaskCompletionSource` constructed without `TaskCreationOptions.RunContinuationsAsynchronously`. Downstream `await` continuations run synchronously on this thread while the lock is still held.",
                Fix: "Construct the `TaskCompletionSource` with `TaskCreationOptions.RunContinuationsAsynchronously`, or move the `TrySetResult`/`SetResult` call outside the `lock` block."));
        }
    }

    /// <summary>
    /// Detects thread-affine locks (`Monitor`, `Lock`, `ReaderWriterLockSlim`, `Mutex`) acquired inside an
    /// `IAsyncStateMachine.MoveNext()` and still held at an `await` suspension point (e.g. grpc-dotnet#2209, NLog#3758).
    /// </summary>
    private static void VerifyThreadAffineLockAcrossAwait(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        foreach (var (mh, ilOffset, rootName, lockDisplay, kind) in ctx.ThreadAffineLockAcrossAwaitEvents)
        {
            var (file, line) = ctx.ResolveLoc(mh, ilOffset);
            var dedupKey = $"{RuleThreadAffineLockAcrossAwait}:{file}:{line}:{lockDisplay}";
            if (!emitted.Add(dedupKey)) continue;

            findings.Add(new Finding(
                Tool: IlBytecodeAnalyzer.ToolId,
                Rule: RuleThreadAffineLockAcrossAwait,
                Severity: "critical",
                Score: 97,
                File: file,
                Line: line,
                Fn: rootName,
                Message: $"Thread-affine lock held across `await`: `{kind}` (`{lockDisplay}`) is acquired inside an `async` method and still held when suspending at `await`. Because execution resumes on an arbitrary ThreadPool thread, releasing the lock throws `SynchronizationLockException` or permanently leaks/deadlocks the lock.",
                Fix: "Release the thread-affine lock before `await`, or replace it with an async-compatible `SemaphoreSlim(1, 1)` (`await sem.WaitAsync()` / `sem.Release()`)."));
        }
    }

    /// <summary>
    /// Detects invalid Monitor lock targets: boxed value types (zero mutual exclusion), interned string literals
    /// (process-wide contention/deadlock), and `Monitor.Wait`/`Pulse` called on an unheld monitor lock object
    /// while holding a different monitor lock (e.g. NLog#3415).
    /// </summary>
    private static void VerifyInvalidLockObject(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        foreach (var (mh, ilOffset, rootName, reason) in ctx.InvalidLockObjectEvents)
        {
            var (file, line) = ctx.ResolveLoc(mh, ilOffset);
            var dedupKey = $"{RuleInvalidLockObject}:{file}:{line}:{reason}";
            if (!emitted.Add(dedupKey)) continue;

            findings.Add(new Finding(
                Tool: IlBytecodeAnalyzer.ToolId,
                Rule: RuleInvalidLockObject,
                Severity: "critical",
                Score: 95,
                File: file,
                Line: line,
                Fn: rootName,
                Message: $"Invalid Monitor synchronization target: {reason}.",
                Fix: "Lock on a dedicated private `readonly object` (or `.NET 9+ System.Threading.Lock`) field, and pass the exact same lock instance to `Monitor.Enter`, `Monitor.Wait`, `Monitor.Pulse`, and `Monitor.Exit`."));
        }
    }

    /// <summary>
    /// Detects tight busy-wait spin loops (`while (!flag) {}`) polling a non-volatile field with no `volatile.`
    /// prefix, memory barrier, lock, write, or method call in the loop body — hoisted into an infinite hang by Release JIT.
    /// </summary>
    private static void VerifyNonVolatileSpinWaits(AnalysisSession ctx, List<Finding> findings, HashSet<string> emitted)
    {
        foreach (var method in ctx.Index.MethodsByToken.Values)
        {
            if (!method.HasLoopBackEdge || method.IsAsyncStateMachineMoveNext) continue;
            if (method.Instructions == null || method.Instructions.Count == 0) continue;
            if (ctx.Index.MethodsWithMemoryBarrier.Contains(method.Token)) continue;

            var insns = method.Instructions;
            for (var b = 0; b < insns.Count; b++)
            {
                var br = insns[b];
                if (br.BranchTarget < 0 || br.BranchTarget >= br.Offset) continue;
                if (!IsConditionalBranch(br.OpCode) && br.OpCode != OpCodes.Br && br.OpCode != OpCodes.Br_S) continue;

                // Collect instructions strictly within the natural back-edge loop [br.BranchTarget, br.Offset]
                var loopStartIdx = -1;
                for (var k = 0; k <= b; k++)
                {
                    if (insns[k].Offset >= br.BranchTarget) { loopStartIdx = k; break; }
                }
                if (loopStartIdx < 0) continue;
                var loopLen = b - loopStartIdx + 1;
                if (loopLen < 2 || loopLen > 24) continue;

                var hasDisqualifyingOp = false;
                var hasConditionalExit = IsConditionalBranch(br.OpCode);
                FieldMetadataInfo? polledField = null;
                var polledOffset = br.Offset;
                var sawVolatilePrefix = false;
                HashSet<int>? loadedLocals = null;
                HashSet<int>? writtenLocals = null;

                for (var k = loopStartIdx; k <= b; k++)
                {
                    var li = insns[k];
                    var op = li.OpCode;

                    // Reject acyclic backward jumps emitted by Release Roslyn for shared-block reuse
                    // (e.g. `br.s` jumping backward over a `ret`/`leave`/`switch` or an exiting unconditional `br`).
                    if (k < b && (op == OpCodes.Ret || op == OpCodes.Leave || op == OpCodes.Leave_S
                        || op == OpCodes.Endfinally || op == OpCodes.Endfilter || op == OpCodes.Switch
                        || ((op == OpCodes.Br || op == OpCodes.Br_S)
                            && (li.BranchTarget < br.BranchTarget || li.BranchTarget > br.Offset))))
                    {
                        hasDisqualifyingOp = true;
                        break;
                    }

                    if (op == OpCodes.Volatile)
                    {
                        sawVolatilePrefix = true;
                        hasDisqualifyingOp = true;
                        break;
                    }

                    // Any argument store/address-take inside the loop means loop-carried state (e.g. `node = node.next`)
                    if (op == OpCodes.Starg || op == OpCodes.Starg_S || op == OpCodes.Ldarga || op == OpCodes.Ldarga_S
                        || op == OpCodes.Ldloca || op == OpCodes.Ldloca_S)
                    {
                        hasDisqualifyingOp = true;
                        break;
                    }

                    if (IsLdloc(op) && li.VarIndex >= 0)
                    {
                        loadedLocals ??= [];
                        loadedLocals.Add(li.VarIndex);
                    }
                    else if (IsStloc(op) && li.VarIndex >= 0)
                    {
                        // If this local was already loaded earlier in the loop body, it carries state across iterations
                        // (e.g. linked-list pointer chasing `cur = cur.next`), NOT a pure spin loop.
                        if (loadedLocals != null && loadedLocals.Contains(li.VarIndex))
                        {
                            hasDisqualifyingOp = true;
                            break;
                        }
                        writtenLocals ??= [];
                        writtenLocals.Add(li.VarIndex);
                    }

                    // Any call (Volatile.Read, Interlocked, SpinWait.SpinOnce, Thread.Yield/Sleep, property getter),
                    // object creation, memory write, array/pointer load, or arithmetic/counter op disqualifies a pure field spin loop.
                    if (op == OpCodes.Call || op == OpCodes.Callvirt || op == OpCodes.Calli || op == OpCodes.Newobj
                        || op == OpCodes.Stfld || op == OpCodes.Stsfld || op == OpCodes.Stelem || op == OpCodes.Stelem_I
                        || op == OpCodes.Stelem_I1 || op == OpCodes.Stelem_I2 || op == OpCodes.Stelem_I4 || op == OpCodes.Stelem_I8
                        || op == OpCodes.Stelem_R4 || op == OpCodes.Stelem_R8 || op == OpCodes.Stelem_Ref
                        || op == OpCodes.Stind_I || op == OpCodes.Stind_I1 || op == OpCodes.Stind_I2 || op == OpCodes.Stind_I4
                        || op == OpCodes.Stind_I8 || op == OpCodes.Stind_R4 || op == OpCodes.Stind_R8 || op == OpCodes.Stind_Ref
                        || op == OpCodes.Ldelem || op == OpCodes.Ldelem_I || op == OpCodes.Ldelem_I1 || op == OpCodes.Ldelem_I2
                        || op == OpCodes.Ldelem_I4 || op == OpCodes.Ldelem_I8 || op == OpCodes.Ldelem_R4 || op == OpCodes.Ldelem_R8
                        || op == OpCodes.Ldelem_Ref || op == OpCodes.Ldelem_U1 || op == OpCodes.Ldelem_U2 || op == OpCodes.Ldelem_U4
                        || op == OpCodes.Ldind_I || op == OpCodes.Ldind_I1 || op == OpCodes.Ldind_I2 || op == OpCodes.Ldind_I4
                        || op == OpCodes.Ldind_I8 || op == OpCodes.Ldind_R4 || op == OpCodes.Ldind_R8 || op == OpCodes.Ldind_Ref
                        || op == OpCodes.Ldind_U1 || op == OpCodes.Ldind_U2 || op == OpCodes.Ldind_U4
                        || op == OpCodes.Add || op == OpCodes.Sub || op == OpCodes.Mul || op == OpCodes.Div || op == OpCodes.Rem
                        || op == OpCodes.And || op == OpCodes.Or || op == OpCodes.Xor || op == OpCodes.Shl || op == OpCodes.Shr || op == OpCodes.Shr_Un
                        || op == OpCodes.Throw || op == OpCodes.Rethrow || op == OpCodes.Ldlen)
                    {
                        hasDisqualifyingOp = true;
                        break;
                    }

                    if (IsConditionalBranch(op))
                    {
                        hasConditionalExit = true;
                    }

                    if ((op == OpCodes.Ldfld || op == OpCodes.Ldsfld) && li.MetadataToken != 0)
                    {
                        // Also reject if the immediately preceding instruction loaded a local that is written inside the loop
                        if (op == OpCodes.Ldfld && k > loopStartIdx && IsLdloc(insns[k - 1].OpCode)
                            && writtenLocals != null && writtenLocals.Contains(insns[k - 1].VarIndex))
                        {
                            hasDisqualifyingOp = true;
                            break;
                        }
                        var fTok = ResolveLocalFieldToken(ctx.Md, li.MetadataToken);
                        if (fTok != 0 && ctx.Index.FieldsByToken.TryGetValue(fTok, out var fi))
                        {
                            if (fi.IsVolatile)
                            {
                                hasDisqualifyingOp = true;
                                break;
                            }
                            if (!fi.IsInitOnly && !fi.IsThreadStatic && ctx.Index.WrittenFieldTokens.Contains(fTok))
                            {
                                polledField = fi;
                                polledOffset = li.Offset;
                            }
                        }
                    }
                }

                if (hasDisqualifyingOp || sawVolatilePrefix || !hasConditionalExit || polledField == null)
                    continue;

                var (file, line) = ctx.ResolveLoc(method.Handle, polledOffset);
                var dedupKey = $"{RuleNonVolatileSpinWait}:{file}:{line}:{polledField.FullName}";
                if (!emitted.Add(dedupKey)) continue;

                findings.Add(new Finding(
                    Tool: IlBytecodeAnalyzer.ToolId,
                    Rule: RuleNonVolatileSpinWait,
                    Severity: "high",
                    Score: 88,
                    File: file,
                    Line: line,
                    Fn: method.FullName,
                    Message: $"Non-volatile spin-wait hang risk: tight loop polls non-volatile field `{polledField.FullName}` with no `volatile.` load, `Volatile.Read`, `Interlocked`, lock, or call. Release JIT can hoist the field load into a register and turn the loop into an infinite hang.",
                    Fix: "Mark the field `volatile`, poll with `Volatile.Read(ref field)`, or use `SpinWait` / `ManualResetEventSlim` / `TaskCompletionSource` instead of a busy loop."));
            }
        }
    }

    private static string DecodeFirstMethodSpecTypeArg(MetadataReader md, int token)
    {
        if (token == 0) return string.Empty;
        try
        {
            var h = MetadataTokens.EntityHandle(token);
            if (h.Kind != HandleKind.MethodSpecification) return string.Empty;
            var ms = md.GetMethodSpecification((MethodSpecificationHandle)h);
            var reader = md.GetBlobReader(ms.Signature);
            var hdr = reader.ReadSignatureHeader();
            if (hdr.Kind != SignatureKind.MethodSpecification) return string.Empty;
            var argCount = reader.ReadCompressedInteger();
            if (argCount < 1) return string.Empty;
            var code = reader.ReadSignatureTypeCode();
            if (code is SignatureTypeCode.TypeHandle)
            {
                var th = reader.ReadTypeHandle();
                return th.Kind switch
                {
                    HandleKind.TypeDefinition => IlBytecodeAnalyzer.FormatTypeDef(md, (TypeDefinitionHandle)th),
                    HandleKind.TypeReference => IlBytecodeAnalyzer.FormatTypeRef(md, (TypeReferenceHandle)th),
                    _ => string.Empty,
                };
            }
            if (code == SignatureTypeCode.GenericTypeInstance)
            {
                _ = reader.ReadByte();
                var th = reader.ReadTypeHandle();
                return th.Kind switch
                {
                    HandleKind.TypeDefinition => IlBytecodeAnalyzer.FormatTypeDef(md, (TypeDefinitionHandle)th),
                    HandleKind.TypeReference => IlBytecodeAnalyzer.FormatTypeRef(md, (TypeReferenceHandle)th),
                    _ => string.Empty,
                };
            }
        }
        catch (Exception ex) when (ex is BadImageFormatException or ArgumentException)
        {
            // Ignore malformed MethodSpec signatures
        }
        return string.Empty;
    }

    private static Dictionary<string, List<HbEdge>> BuildTransitiveHb(List<HbEdge> edges)
    {
        var map = new Dictionary<string, List<HbEdge>>(StringComparer.Ordinal);
        foreach (var e in edges)
        {
            if (!map.TryGetValue(e.FromUnitId, out var list))
            {
                list = [];
                map[e.FromUnitId] = list;
            }
            list.Add(e);
        }
        return map;
    }

    /// <summary>True when event `a` strictly happens-before event `b` via program order + Fork/Join/Await edges.</summary>
    private static bool IsOrderedByHb(Dictionary<string, List<HbEdge>> hb, FieldAccessEvent a, FieldAccessEvent b)
    {
        if (a.UnitId == b.UnitId) return a.StepIndex < b.StepIndex;

        var visited = new HashSet<string>(StringComparer.Ordinal);
        var queue = new Queue<(string Unit, int MinStep)>();
        queue.Enqueue((a.UnitId, a.StepIndex));

        while (queue.Count > 0)
        {
            var (unit, minStep) = queue.Dequeue();
            if (!hb.TryGetValue(unit, out var outEdges)) continue;
            foreach (var e in outEdges)
            {
                if (e.FromStep < minStep) continue;
                if (e.ToUnitId == b.UnitId && e.ToStep <= b.StepIndex) return true;
                if (visited.Add($"{e.ToUnitId}:{e.ToStep}"))
                {
                    queue.Enqueue((e.ToUnitId, e.ToStep));
                }
            }
        }
        return false;
    }

    #endregion

    #region IL Decoding & Helper Utilities

    private static List<ConcurrencyIlInstruction> DecodeConcurrencyIl(byte[] il)
    {
        var list = new List<ConcurrencyIlInstruction>(il.Length / 2 + 1);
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
                if (!IlBytecodeAnalyzer.TryGetMultiByteOpCode(b2, out op)) break;
            }
            else
            {
                if (!IlBytecodeAnalyzer.TryGetSingleByteOpCode(b, out op)) break;
            }

            var token = 0;
            var intVal = 0;
            var hasInt = false;
            var varIdx = -1;
            var branchTarget = -1;
            int[]? switchTargets = null;

            switch (op.OperandType)
            {
                case OperandType.InlineNone:
                    (hasInt, intVal, varIdx) = DecodeImplicitOperand(op);
                    break;
                case OperandType.ShortInlineBrTarget:
                    if (pos + 1 > il.Length) return list;
                    branchTarget = pos + 1 + unchecked((sbyte)il[pos]);
                    pos += 1;
                    break;
                case OperandType.InlineBrTarget:
                    if (pos + 4 > il.Length) return list;
                    branchTarget = pos + 4 + BinaryPrimitives.ReadInt32LittleEndian(il.AsSpan(pos, 4));
                    pos += 4;
                    break;
                case OperandType.ShortInlineI:
                    if (pos + 1 > il.Length) return list;
                    intVal = op == OpCodes.Ldc_I4_S ? unchecked((sbyte)il[pos]) : il[pos];
                    hasInt = true;
                    pos += 1;
                    break;
                case OperandType.InlineI:
                    if (pos + 4 > il.Length) return list;
                    intVal = BinaryPrimitives.ReadInt32LittleEndian(il.AsSpan(pos, 4));
                    hasInt = true;
                    pos += 4;
                    break;
                case OperandType.ShortInlineVar:
                    if (pos + 1 > il.Length) return list;
                    varIdx = il[pos];
                    pos += 1;
                    break;
                case OperandType.InlineVar:
                    if (pos + 2 > il.Length) return list;
                    varIdx = BinaryPrimitives.ReadUInt16LittleEndian(il.AsSpan(pos, 2));
                    pos += 2;
                    break;
                case OperandType.InlineI8:
                case OperandType.InlineR:
                    if (pos + 8 > il.Length) return list;
                    pos += 8;
                    break;
                case OperandType.ShortInlineR:
                    if (pos + 4 > il.Length) return list;
                    pos += 4;
                    break;
                case OperandType.InlineMethod:
                case OperandType.InlineField:
                case OperandType.InlineType:
                case OperandType.InlineTok:
                case OperandType.InlineString:
                case OperandType.InlineSig:
                    if (pos + 4 > il.Length) return list;
                    token = BinaryPrimitives.ReadInt32LittleEndian(il.AsSpan(pos, 4));
                    pos += 4;
                    break;
                case OperandType.InlineSwitch:
                    if (pos + 4 > il.Length) return list;
                    var count = BinaryPrimitives.ReadInt32LittleEndian(il.AsSpan(pos, 4));
                    pos += 4;
                    if (count < 0 || pos + count * 4 > il.Length) return list;
                    var nextAfterSwitch = pos + count * 4;
                    switchTargets = new int[count];
                    for (var k = 0; k < count; k++)
                    {
                        var rel = BinaryPrimitives.ReadInt32LittleEndian(il.AsSpan(pos + k * 4, 4));
                        switchTargets[k] = nextAfterSwitch + rel;
                    }
                    pos = nextAfterSwitch;
                    break;
            }

            list.Add(new ConcurrencyIlInstruction(offset, pos, op, token, intVal, hasInt, varIdx, branchTarget, switchTargets));
        }

        return list;
    }

    private static (bool HasInt, int IntVal, int VarIdx) DecodeImplicitOperand(OpCode op)
    {
        if (op == OpCodes.Ldc_I4_M1) return (true, -1, -1);
        if (op == OpCodes.Ldc_I4_0) return (true, 0, -1);
        if (op == OpCodes.Ldc_I4_1) return (true, 1, -1);
        if (op == OpCodes.Ldc_I4_2) return (true, 2, -1);
        if (op == OpCodes.Ldc_I4_3) return (true, 3, -1);
        if (op == OpCodes.Ldc_I4_4) return (true, 4, -1);
        if (op == OpCodes.Ldc_I4_5) return (true, 5, -1);
        if (op == OpCodes.Ldc_I4_6) return (true, 6, -1);
        if (op == OpCodes.Ldc_I4_7) return (true, 7, -1);
        if (op == OpCodes.Ldc_I4_8) return (true, 8, -1);
        if (op == OpCodes.Ldarg_0) return (false, 0, 0);
        if (op == OpCodes.Ldarg_1) return (false, 0, 1);
        if (op == OpCodes.Ldarg_2) return (false, 0, 2);
        if (op == OpCodes.Ldarg_3) return (false, 0, 3);
        if (op == OpCodes.Ldloc_0 || op == OpCodes.Stloc_0) return (false, 0, 0);
        if (op == OpCodes.Ldloc_1 || op == OpCodes.Stloc_1) return (false, 0, 1);
        if (op == OpCodes.Ldloc_2 || op == OpCodes.Stloc_2) return (false, 0, 2);
        if (op == OpCodes.Ldloc_3 || op == OpCodes.Stloc_3) return (false, 0, 3);
        return (false, 0, -1);
    }

    private static bool IsLdcI4(OpCode op) =>
        op == OpCodes.Ldc_I4 || op == OpCodes.Ldc_I4_S || op == OpCodes.Ldc_I4_M1
        || op == OpCodes.Ldc_I4_0 || op == OpCodes.Ldc_I4_1 || op == OpCodes.Ldc_I4_2
        || op == OpCodes.Ldc_I4_3 || op == OpCodes.Ldc_I4_4 || op == OpCodes.Ldc_I4_5
        || op == OpCodes.Ldc_I4_6 || op == OpCodes.Ldc_I4_7 || op == OpCodes.Ldc_I4_8;

    private static bool IsLdarg(OpCode op) =>
        op == OpCodes.Ldarg || op == OpCodes.Ldarg_S || op == OpCodes.Ldarg_0
        || op == OpCodes.Ldarg_1 || op == OpCodes.Ldarg_2 || op == OpCodes.Ldarg_3;

    private static bool IsLdloc(OpCode op) =>
        op == OpCodes.Ldloc || op == OpCodes.Ldloc_S || op == OpCodes.Ldloc_0
        || op == OpCodes.Ldloc_1 || op == OpCodes.Ldloc_2 || op == OpCodes.Ldloc_3;

    private static bool IsStloc(OpCode op) =>
        op == OpCodes.Stloc || op == OpCodes.Stloc_S || op == OpCodes.Stloc_0
        || op == OpCodes.Stloc_1 || op == OpCodes.Stloc_2 || op == OpCodes.Stloc_3;

    private static bool IsConditionalBranch(OpCode op) =>
        op == OpCodes.Brfalse || op == OpCodes.Brfalse_S
        || op == OpCodes.Brtrue || op == OpCodes.Brtrue_S
        || op == OpCodes.Beq || op == OpCodes.Beq_S
        || op == OpCodes.Bne_Un || op == OpCodes.Bne_Un_S
        || op == OpCodes.Blt || op == OpCodes.Blt_S || op == OpCodes.Blt_Un || op == OpCodes.Blt_Un_S
        || op == OpCodes.Ble || op == OpCodes.Ble_S || op == OpCodes.Ble_Un || op == OpCodes.Ble_Un_S
        || op == OpCodes.Bgt || op == OpCodes.Bgt_S || op == OpCodes.Bgt_Un || op == OpCodes.Bgt_Un_S
        || op == OpCodes.Bge || op == OpCodes.Bge_S || op == OpCodes.Bge_Un || op == OpCodes.Bge_Un_S;

    private static (GuardAtom? TakenGuard, GuardAtom? FallGuard, bool? KnownTaken) EvaluateConditionalBranch(OpCode op, Stack<SymVal> eval)
    {
        if (op == OpCodes.Brfalse || op == OpCodes.Brfalse_S || op == OpCodes.Brtrue || op == OpCodes.Brtrue_S)
        {
            var isTrueBr = op == OpCodes.Brtrue || op == OpCodes.Brtrue_S;
            var cond = PopSafe(eval);
            if (cond.Kind == SymValKind.Null) return (null, null, !isTrueBr);
            if (cond.Kind == SymValKind.ConstInt) return (null, null, isTrueBr ? cond.IntValue != 0 : cond.IntValue == 0);
            if (cond.Kind == SymValKind.Alloc || cond.Kind == SymValKind.Delegate) return (null, null, isTrueBr);

            if (cond.Kind == SymValKind.CompareExpr && cond.BaseVal != null && cond.TargetVal != null)
            {
                var atom = BuildGuardAtom(cond.BaseVal, isTrueBr ? cond.CmpOp : GuardRefuter.Negate(cond.CmpOp), cond.TargetVal);
                var negAtom = BuildGuardAtom(cond.BaseVal, isTrueBr ? GuardRefuter.Negate(cond.CmpOp) : cond.CmpOp, cond.TargetVal);
                return (atom, negAtom, null);
            }
            if (cond.Kind is SymValKind.Param or SymValKind.InstanceField or SymValKind.StaticField)
            {
                var vName = cond.ToCanonicalLockKey();
                var taken = new GuardAtom(vName, isTrueBr ? GuardOp.Ne : GuardOp.Eq, string.Empty, 0);
                var fall = new GuardAtom(vName, isTrueBr ? GuardOp.Eq : GuardOp.Ne, string.Empty, 0);
                return (taken, fall, null);
            }
            return (null, null, null);
        }

        var right = PopSafe(eval);
        var left = PopSafe(eval);
        var cmpOp = op == OpCodes.Beq || op == OpCodes.Beq_S ? GuardOp.Eq
            : op == OpCodes.Bne_Un || op == OpCodes.Bne_Un_S ? GuardOp.Ne
            : op == OpCodes.Blt || op == OpCodes.Blt_S || op == OpCodes.Blt_Un || op == OpCodes.Blt_Un_S ? GuardOp.Lt
            : op == OpCodes.Ble || op == OpCodes.Ble_S || op == OpCodes.Ble_Un || op == OpCodes.Ble_Un_S ? GuardOp.Le
            : op == OpCodes.Bgt || op == OpCodes.Bgt_S || op == OpCodes.Bgt_Un || op == OpCodes.Bgt_Un_S ? GuardOp.Gt
            : GuardOp.Ge;

        if (left.Kind == SymValKind.ConstInt && right.Kind == SymValKind.ConstInt)
        {
            var res = cmpOp switch
            {
                GuardOp.Eq => left.IntValue == right.IntValue,
                GuardOp.Ne => left.IntValue != right.IntValue,
                GuardOp.Lt => left.IntValue < right.IntValue,
                GuardOp.Le => left.IntValue <= right.IntValue,
                GuardOp.Gt => left.IntValue > right.IntValue,
                GuardOp.Ge => left.IntValue >= right.IntValue,
                _ => false,
            };
            return (null, null, res);
        }

        var tGuard = BuildGuardAtom(left, cmpOp, right);
        var fGuard = BuildGuardAtom(left, GuardRefuter.Negate(cmpOp), right);
        return (tGuard, fGuard, null);
    }

    private static GuardAtom? BuildGuardAtom(SymVal left, GuardOp op, SymVal right)
    {
        if (left.IsDefiniteLockIdentity && right.Kind == SymValKind.ConstInt)
            return new GuardAtom(left.ToCanonicalLockKey(), op, string.Empty, right.IntValue);
        if (right.IsDefiniteLockIdentity && left.Kind == SymValKind.ConstInt)
        {
            var flipped = op switch
            {
                GuardOp.Lt => GuardOp.Gt,
                GuardOp.Le => GuardOp.Ge,
                GuardOp.Gt => GuardOp.Lt,
                GuardOp.Ge => GuardOp.Le,
                _ => op,
            };
            return new GuardAtom(right.ToCanonicalLockKey(), flipped, string.Empty, left.IntValue);
        }
        if (left.IsDefiniteLockIdentity && right.IsDefiniteLockIdentity)
            return new GuardAtom(left.ToCanonicalLockKey(), op, right.ToCanonicalLockKey(), null);
        return null;
    }

    private static List<int> FindEnclosingFinallyHandlers(List<IlExceptionClause>? clauses, int leaveOffset, int targetOffset)
    {
        var handlers = new List<(int TryLen, int HandlerOffset)>();
        if (clauses == null) return [];
        foreach (var c in clauses)
        {
            if (c.Kind != ExceptionRegionKind.Finally) continue;
            if (leaveOffset >= c.TryOffset && leaveOffset < c.TryEndOffset
                && !(targetOffset >= c.TryOffset && targetOffset < c.TryEndOffset))
            {
                handlers.Add((c.TryEndOffset - c.TryOffset, c.HandlerOffset));
            }
        }
        // Innermost try block has smallest TryLen -> executes first
        handlers.Sort((a, b) => a.TryLen.CompareTo(b.TryLen));
        return handlers.Select(h => h.HandlerOffset).ToList();
    }

    private static HashSet<int> ComputeLoopOffsets(List<ConcurrencyIlInstruction> insns)
    {
        var loops = new HashSet<int>();
        foreach (var ins in insns)
        {
            if (ins.BranchTarget >= 0 && ins.BranchTarget <= ins.Offset)
            {
                foreach (var other in insns)
                {
                    if (other.Offset >= ins.BranchTarget && other.Offset <= ins.Offset)
                    {
                        loops.Add(other.Offset);
                    }
                }
            }
        }
        return loops;
    }

    private static SymVal PopSafe(Stack<SymVal> eval) => eval.Count > 0 ? eval.Pop() : SymVal.UnknownVal;

    private static Stack<SymVal> CloneStack(Stack<SymVal> s) => new(s.Reverse());

    private static Stack<int> CloneIntStack(Stack<int> s) => new(s.Reverse());

    private static SymVal DerefContainer(
        SymVal val,
        SymVal[] locals,
        SymVal[] args,
        SymVal[]? callerLocals,
        SymVal[]? callerArgs)
    {
        if (val.Kind == SymValKind.ByRefLocal && val.SlotIndex >= 0)
        {
            var targetLocals = val.IntValue == 0 ? locals : callerLocals;
            if (targetLocals != null && val.SlotIndex < targetLocals.Length)
            {
                if (targetLocals[val.SlotIndex].Kind == SymValKind.Unknown)
                {
                    targetLocals[val.SlotIndex] = SymVal.AllocSym($"locStruct_{val.SlotIndex}", "Struct");
                }
                return targetLocals[val.SlotIndex];
            }
            return SymVal.UnknownVal;
        }
        if (val.Kind == SymValKind.ByRefArg && val.SlotIndex >= 0)
        {
            var targetArgs = val.IntValue == 0 ? args : callerArgs;
            if (targetArgs == null || val.SlotIndex >= targetArgs.Length) return SymVal.UnknownVal;
            var argVal = targetArgs[val.SlotIndex];
            if (argVal.Kind == SymValKind.ByRefLocal && callerLocals != null && argVal.SlotIndex >= 0 && argVal.SlotIndex < callerLocals.Length)
            {
                if (callerLocals[argVal.SlotIndex].Kind == SymValKind.Unknown)
                {
                    callerLocals[argVal.SlotIndex] = SymVal.AllocSym($"callerLocStruct_{argVal.SlotIndex}", "Struct");
                }
                return callerLocals[argVal.SlotIndex];
            }
            if (argVal.Kind == SymValKind.ByRefArg && callerArgs != null && argVal.SlotIndex >= 0 && argVal.SlotIndex < callerArgs.Length)
            {
                return callerArgs[argVal.SlotIndex];
            }
            return argVal;
        }
        return val;
    }

    private static void WriteByRef(
        SymVal addr,
        SymVal val,
        SymVal[] locals,
        SymVal[] args,
        SymVal[]? callerLocals,
        SymVal[]? callerArgs,
        Dictionary<string, Dictionary<string, SymVal>> heap)
    {
        if (addr.Kind == SymValKind.ByRefLocal && addr.SlotIndex >= 0)
        {
            var targetLocals = addr.IntValue == 0 ? locals : callerLocals;
            if (targetLocals != null && addr.SlotIndex < targetLocals.Length)
            {
                targetLocals[addr.SlotIndex] = val;
            }
        }
        else if (addr.Kind == SymValKind.ByRefArg && addr.SlotIndex >= 0)
        {
            var targetArgs = addr.IntValue == 0 ? args : callerArgs;
            if (targetArgs == null || addr.SlotIndex >= targetArgs.Length) return;
            var existing = targetArgs[addr.SlotIndex];
            if (existing.Kind == SymValKind.ByRefLocal && callerLocals != null && existing.SlotIndex >= 0 && existing.SlotIndex < callerLocals.Length)
                callerLocals[existing.SlotIndex] = val;
            else if (existing.Kind == SymValKind.ByRefArg && callerArgs != null && existing.SlotIndex >= 0 && existing.SlotIndex < callerArgs.Length)
                callerArgs[existing.SlotIndex] = val;
            else
                targetArgs[addr.SlotIndex] = val;
        }
        else if (addr.Kind == SymValKind.ByRefField)
        {
            var isInstanceAlloc = addr.BaseVal != null && addr.BaseVal.Kind == SymValKind.Alloc;
            var ownerKey = isInstanceAlloc ? addr.BaseVal!.Id : "$static";
            var dot = isInstanceAlloc ? addr.Id.LastIndexOf('.') : -1;
            var fieldKey = dot >= 0 && dot + 1 < addr.Id.Length ? addr.Id[(dot + 1)..] : addr.Id;
            WriteHeapField(heap, ownerKey, fieldKey, val);
        }
    }

    private static SymVal ReadByRef(
        SymVal addr,
        SymVal[] locals,
        SymVal[] args,
        SymVal[]? callerLocals,
        SymVal[]? callerArgs,
        Dictionary<string, Dictionary<string, SymVal>> heap)
    {
        if (addr.Kind == SymValKind.ByRefLocal && addr.SlotIndex >= 0)
        {
            var targetLocals = addr.IntValue == 0 ? locals : callerLocals;
            return targetLocals != null && addr.SlotIndex < targetLocals.Length ? targetLocals[addr.SlotIndex] : SymVal.UnknownVal;
        }
        if (addr.Kind == SymValKind.ByRefArg && addr.SlotIndex >= 0)
        {
            var targetArgs = addr.IntValue == 0 ? args : callerArgs;
            if (targetArgs == null || addr.SlotIndex >= targetArgs.Length) return SymVal.UnknownVal;
            var existing = targetArgs[addr.SlotIndex];
            if (existing.Kind == SymValKind.ByRefLocal && callerLocals != null && existing.SlotIndex >= 0 && existing.SlotIndex < callerLocals.Length)
                return callerLocals[existing.SlotIndex];
            if (existing.Kind == SymValKind.ByRefArg && callerArgs != null && existing.SlotIndex >= 0 && existing.SlotIndex < callerArgs.Length)
                return callerArgs[existing.SlotIndex];
            return existing;
        }
        if (addr.Kind == SymValKind.ByRefField)
        {
            var isInstanceAlloc = addr.BaseVal != null && addr.BaseVal.Kind == SymValKind.Alloc;
            var ownerKey = isInstanceAlloc ? addr.BaseVal!.Id : "$static";
            var dot = isInstanceAlloc ? addr.Id.LastIndexOf('.') : -1;
            var fieldKey = dot >= 0 && dot + 1 < addr.Id.Length ? addr.Id[(dot + 1)..] : addr.Id;
            return ReadHeapField(heap, ownerKey, fieldKey);
        }
        return SymVal.UnknownVal;
    }

    private static void WriteHeapField(Dictionary<string, Dictionary<string, SymVal>> heap, string objId, string fieldKey, SymVal val)
    {
        if (!heap.TryGetValue(objId, out var fields))
        {
            fields = new Dictionary<string, SymVal>(StringComparer.Ordinal);
            heap[objId] = fields;
        }
        fields[fieldKey] = val;
    }

    private static SymVal ReadHeapField(Dictionary<string, Dictionary<string, SymVal>> heap, string objId, string fieldKey, bool defaultNull = false)
    {
        if (heap.TryGetValue(objId, out var fields) && fields.TryGetValue(fieldKey, out var val))
        {
            return val;
        }
        return defaultNull ? SymVal.NullVal : SymVal.UnknownVal;
    }

    private static bool HasIntersection(IReadOnlyList<string> a, IReadOnlyList<string> b)
    {
        if (a.Count == 0 || b.Count == 0) return false;
        for (var i = 0; i < a.Count; i++)
        {
            for (var j = 0; j < b.Count; j++)
            {
                if (string.Equals(a[i], b[j], StringComparison.Ordinal)) return true;
            }
        }
        return false;
    }

    private static string ShortType(string fullName)
    {
        if (string.IsNullOrEmpty(fullName)) return "Obj";
        var dot = fullName.LastIndexOf('.');
        var plus = fullName.LastIndexOf('+');
        var cut = Math.Max(dot, plus);
        return cut >= 0 && cut + 1 < fullName.Length ? fullName[(cut + 1)..] : fullName;
    }

    private static int ResolveLocalMethodToken(MetadataReader md, int token)
    {
        if (token == 0) return 0;
        try
        {
            var h = MetadataTokens.EntityHandle(token);
            if (h.Kind == HandleKind.MethodSpecification)
            {
                h = md.GetMethodSpecification((MethodSpecificationHandle)h).Method;
            }
            if (h.Kind == HandleKind.MethodDefinition)
            {
                return MetadataTokens.GetToken(h);
            }
            if (h.Kind == HandleKind.MemberReference)
            {
                var mr = md.GetMemberReference((MemberReferenceHandle)h);
                if (mr.Parent.Kind == HandleKind.TypeDefinition)
                {
                    var td = md.GetTypeDefinition((TypeDefinitionHandle)mr.Parent);
                    var mName = md.GetString(mr.Name);
                    foreach (var mh in td.GetMethods())
                    {
                        if (md.GetString(md.GetMethodDefinition(mh).Name) == mName)
                            return MetadataTokens.GetToken(mh);
                    }
                }
            }
        }
        catch (Exception ex) when (ex is BadImageFormatException or ArgumentException)
        {
            // Ignore malformed tokens
        }
        return 0;
    }

    private static int ResolveLocalFieldToken(MetadataReader md, int token)
    {
        if (token == 0) return 0;
        try
        {
            var h = MetadataTokens.EntityHandle(token);
            if (h.Kind == HandleKind.FieldDefinition)
            {
                return MetadataTokens.GetToken(h);
            }
            if (h.Kind == HandleKind.MemberReference)
            {
                var mr = md.GetMemberReference((MemberReferenceHandle)h);
                if (mr.Parent.Kind == HandleKind.TypeDefinition)
                {
                    var td = md.GetTypeDefinition((TypeDefinitionHandle)mr.Parent);
                    var fName = md.GetString(mr.Name);
                    foreach (var fh in td.GetFields())
                    {
                        if (md.GetString(md.GetFieldDefinition(fh).Name) == fName)
                            return MetadataTokens.GetToken(fh);
                    }
                }
            }
        }
        catch (Exception ex) when (ex is BadImageFormatException or ArgumentException)
        {
            // Ignore malformed tokens
        }
        return 0;
    }

    private static (int ParamCount, bool ReturnsVoid) DecodeMethodHeader(MetadataReader md, BlobHandle sigHandle)
    {
        try
        {
            var reader = md.GetBlobReader(sigHandle);
            var hdr = reader.ReadSignatureHeader();
            if (hdr.IsGeneric) _ = reader.ReadCompressedInteger();
            var pc = reader.ReadCompressedInteger();
            var retCode = reader.ReadSignatureTypeCode();
            return (pc, retCode == SignatureTypeCode.Void);
        }
        catch (BadImageFormatException)
        {
            return (0, true);
        }
    }

    private static int DecodeCallParamCount(MetadataReader md, int token)
    {
        if (token == 0) return 0;
        try
        {
            var h = MetadataTokens.EntityHandle(token);
            if (h.Kind == HandleKind.MethodSpecification)
            {
                h = md.GetMethodSpecification((MethodSpecificationHandle)h).Method;
            }
            if (h.Kind == HandleKind.MethodDefinition)
            {
                return DecodeMethodHeader(md, md.GetMethodDefinition((MethodDefinitionHandle)h).Signature).ParamCount;
            }
            if (h.Kind == HandleKind.MemberReference)
            {
                return DecodeMethodHeader(md, md.GetMemberReference((MemberReferenceHandle)h).Signature).ParamCount;
            }
        }
        catch (Exception ex) when (ex is BadImageFormatException or ArgumentException)
        {
            // Ignore malformed tokens
        }
        return 0;
    }

    private static bool HasCustomAttribute(MetadataReader md, CustomAttributeHandleCollection attrs, string expectedFullName)
    {
        foreach (var attrHandle in attrs)
        {
            try
            {
                var attr = md.GetCustomAttribute(attrHandle);
                var (decl, _) = IlBytecodeAnalyzer.ResolveMemberName(md, MetadataTokens.GetToken(attr.Constructor));
                if (decl == expectedFullName) return true;
            }
            catch (BadImageFormatException)
            {
                // Ignore malformed custom attribute
            }
        }
        return false;
    }

    private static (bool IsVolatile, bool IsNullableValueType) DecodeFieldSignatureFlags(MetadataReader md, BlobHandle sigHandle)
    {
        var isVolatile = false;
        var isNullableValueType = false;
        try
        {
            var reader = md.GetBlobReader(sigHandle);
            var hdr = reader.ReadSignatureHeader();
            if (hdr.Kind != SignatureKind.Field) return (false, false);

            var code = reader.ReadSignatureTypeCode();
            while (code is SignatureTypeCode.RequiredModifier or SignatureTypeCode.OptionalModifier)
            {
                var modHandle = reader.ReadTypeHandle();
                var modName = modHandle.Kind switch
                {
                    HandleKind.TypeReference => IlBytecodeAnalyzer.FormatTypeRef(md, (TypeReferenceHandle)modHandle),
                    HandleKind.TypeDefinition => IlBytecodeAnalyzer.FormatTypeDef(md, (TypeDefinitionHandle)modHandle),
                    _ => string.Empty,
                };
                if (modName == "System.Runtime.CompilerServices.IsVolatile")
                {
                    isVolatile = true;
                }
                code = reader.ReadSignatureTypeCode();
            }

            if (code == SignatureTypeCode.GenericTypeInstance)
            {
                _ = reader.ReadByte(); // ELEMENT_TYPE_VALUETYPE / ELEMENT_TYPE_CLASS
                var th = reader.ReadTypeHandle();
                var typeName = th.Kind switch
                {
                    HandleKind.TypeReference => IlBytecodeAnalyzer.FormatTypeRef(md, (TypeReferenceHandle)th),
                    HandleKind.TypeDefinition => IlBytecodeAnalyzer.FormatTypeDef(md, (TypeDefinitionHandle)th),
                    _ => string.Empty,
                };
                isNullableValueType = typeName == "System.Nullable`1";
            }
        }
        catch (BadImageFormatException)
        {
            // Ignore malformed field signature
        }
        return (isVolatile, isNullableValueType);
    }

    #endregion
}
