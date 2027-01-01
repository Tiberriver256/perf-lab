using System.Reflection;
using System.Reflection.Emit;
using System.Reflection.Metadata;

namespace PerfLab.DotNet.IlAnalyzers;

internal readonly record struct ConcurrencyIlInstruction(
    int Offset,
    int NextOffset,
    OpCode OpCode,
    int MetadataToken,
    int IntOperand,
    bool HasIntOperand,
    int VarIndex,
    int BranchTarget,
    int[]? SwitchTargets);

internal readonly record struct IlExceptionClause(
    ExceptionRegionKind Kind,
    int TryOffset,
    int TryEndOffset,
    int HandlerOffset,
    int HandlerEndOffset);

internal sealed class FieldMetadataInfo
{
    public required int Token { get; init; }
    public required string DeclaringType { get; init; }
    public required string Name { get; init; }
    public required string FullName { get; init; }
    public required bool IsStatic { get; init; }
    public required bool IsInitOnly { get; init; }
    public required bool IsThreadStatic { get; init; }
    public required bool IsVolatile { get; init; }
    public bool IsNullableValueType { get; init; }
}

internal sealed class MethodMetadataInfo
{
    public required int Token { get; init; }
    public required MethodDefinitionHandle Handle { get; init; }
    public required TypeDefinitionHandle DeclaringTypeHandle { get; init; }
    public required string DeclaringType { get; init; }
    public required string Name { get; init; }
    public required string FullName { get; init; }
    public required int RelativeVirtualAddress { get; init; }
    public required bool IsStatic { get; init; }
    public required bool IsSynchronized { get; init; }
    public required bool IsConstructor { get; init; }
    public bool IsStaticConstructor { get; init; }
    public required bool IsAsyncStateMachineMoveNext { get; init; }
    public required bool IsCompilerGenerated { get; init; }
    public required bool IsPublic { get; init; }
    public bool IsVirtual { get; init; }
    public required int ParameterCount { get; init; }
    public required bool ReturnsVoid { get; init; }
    public List<ConcurrencyIlInstruction>? Instructions { get; set; }
    public List<IlExceptionClause>? ExceptionClauses { get; set; }
    public bool HasConcurrencyPrimitives { get; set; }
    public bool HasUnmodeledSignaling { get; set; }
    public bool HasStrongUnmodeledSignaling { get; set; }
    public bool HasLoopBackEdge { get; set; }
}

internal enum SymValKind
{
    Unknown,
    Null,
    ConstInt,
    Param,
    This,
    Alloc,
    StaticField,
    InstanceField,
    TypeObj,
    Delegate,
    TaskObj,
    ThreadObj,
    ByRefField,
    ByRefLocal,
    ByRefArg,
    LockScope,
    Awaiter,
    CompareExpr,
    TcsObj,
    CtrObj,
    TimerObj,
    LazyObj,
    BoxedVal,
    StringLit,
}

internal enum GuardOp
{
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

internal readonly record struct GuardAtom(
    string LeftVar,
    GuardOp Op,
    string RightVar,
    long? RightConst);

internal sealed record SymVal(
    SymValKind Kind,
    string Id = "",
    string TypeName = "",
    long IntValue = 0,
    int TargetToken = 0,
    SymVal? BaseVal = null,
    SymVal? TargetVal = null,
    int SlotIndex = -1,
    GuardOp CmpOp = GuardOp.Eq)
{
    public static readonly SymVal UnknownVal = new(SymValKind.Unknown, "?");
    public static readonly SymVal NullVal = new(SymValKind.Null, "null");

    public static SymVal Const(long v) => new(SymValKind.ConstInt, v.ToString(System.Globalization.CultureInfo.InvariantCulture), IntValue: v);

    public static SymVal ParamSym(int index, string typeName = "") =>
        new(SymValKind.Param, $"param_{index}", typeName, SlotIndex: index);

    public static SymVal ThisSym(string typeName) =>
        new(SymValKind.This, $"this:{typeName}", typeName);

    public static SymVal AllocSym(string allocId, string typeName) =>
        new(SymValKind.Alloc, allocId, typeName);

    public static SymVal StaticFieldSym(string fieldFullName, int fieldToken) =>
        new(SymValKind.StaticField, $"static:{fieldFullName}", TargetToken: fieldToken);

    public static SymVal TypeObjSym(string typeName) =>
        new(SymValKind.TypeObj, $"typeof:{typeName}", typeName);

    public static SymVal DelegateSym(int methodToken, SymVal? target) =>
        new(SymValKind.Delegate, $"del:0x{methodToken:X8}", TargetToken: methodToken, TargetVal: target);

    public static SymVal TaskSym(string taskUnitId) =>
        new(SymValKind.TaskObj, taskUnitId);

    public static SymVal ThreadSym(string threadUnitId) =>
        new(SymValKind.ThreadObj, threadUnitId);

    public static SymVal TcsSym(string tcsId, bool runsAsync) =>
        new(SymValKind.TcsObj, tcsId, "System.Threading.Tasks.TaskCompletionSource", IntValue: runsAsync ? 1 : 0);

    public static SymVal CtrSym(string ctrUnitId) =>
        new(SymValKind.CtrObj, ctrUnitId, "System.Threading.CancellationTokenRegistration");

    public static SymVal TimerSym(string timerUnitId) =>
        new(SymValKind.TimerObj, timerUnitId, "System.Threading.Timer");

    public static SymVal LazySym(string lazyId, bool usesLock) =>
        new(SymValKind.LazyObj, lazyId, "System.Lazy", IntValue: usesLock ? 1 : 0);

    public static SymVal BoxedSym(string valueTypeName) =>
        new(SymValKind.BoxedVal, $"box:{valueTypeName}", valueTypeName);

    public static SymVal StringLitSym() =>
        new(SymValKind.StringLit, "ldstr", "System.String");

    public static SymVal ByRefFieldSym(SymVal? owner, string fieldFullName, int fieldToken) =>
        new(SymValKind.ByRefField, fieldFullName, TargetToken: fieldToken, BaseVal: owner);

    public static SymVal ByRefLocalSym(int localIndex) =>
        new(SymValKind.ByRefLocal, $"loc_{localIndex}", SlotIndex: localIndex);

    public static SymVal ByRefArgSym(int argIndex) =>
        new(SymValKind.ByRefArg, $"arg_{argIndex}", SlotIndex: argIndex);

    public static SymVal LockScopeSym(SymVal lockObj) =>
        new(SymValKind.LockScope, $"scope:{lockObj.Id}", TargetVal: lockObj);

    public static SymVal AwaiterSym(SymVal? taskVal) =>
        new(SymValKind.Awaiter, taskVal?.Id ?? "awaiter", TargetVal: taskVal);

    public static SymVal CompareSym(SymVal left, GuardOp op, SymVal right) =>
        new(SymValKind.CompareExpr, $"cmp:{left.Id}:{op}:{right.Id}", BaseVal: left, TargetVal: right, CmpOp: op);

    public bool IsDefiniteLockIdentity =>
        Kind is SymValKind.Alloc or SymValKind.StaticField or SymValKind.InstanceField
            or SymValKind.TypeObj or SymValKind.This or SymValKind.Param or SymValKind.LazyObj;

    public string ToCanonicalLockKey() => Kind switch
    {
        SymValKind.Alloc => Id,
        SymValKind.StaticField => Id,
        SymValKind.InstanceField => BaseVal != null ? $"{BaseVal.ToCanonicalLockKey()}.{Id}" : Id,
        SymValKind.TypeObj => Id,
        SymValKind.This => Id,
        SymValKind.Param => Id,
        SymValKind.LazyObj => Id,
        _ => string.Empty,
    };

    public string ToDisplayName() => Kind switch
    {
        SymValKind.StaticField => Id.StartsWith("static:", StringComparison.Ordinal) ? Id[7..] : Id,
        SymValKind.InstanceField => BaseVal is { Kind: SymValKind.This } ? $"this.{Id}" : (BaseVal != null ? $"{BaseVal.ToDisplayName()}.{Id}" : Id),
        SymValKind.TypeObj => Id.StartsWith("typeof:", StringComparison.Ordinal)
            ? $"typeof({Id[7..]})"
            : Id.StartsWith("cctor:", StringComparison.Ordinal) ? $"{Id[6..]}..cctor" : Id,
        SymValKind.This => Id.StartsWith("this:", StringComparison.Ordinal) ? $"this ({Id[5..]})" : "this",
        SymValKind.Alloc => string.IsNullOrEmpty(TypeName) ? Id : $"{TypeName} ({Id})",
        SymValKind.LazyObj => $"Lazy<T> ({Id})",
        _ => Id,
    };

    public static SymVal CctorLockSym(string typeName) =>
        new(SymValKind.TypeObj, $"cctor:{typeName}", typeName);
}

internal enum LockKind
{
    Monitor,
    DotNetLock,
    ReaderWriterWrite,
    ReaderWriterUpgradeable,
    ReaderWriterRead,
    Mutex,
    SemaphoreSlim,
    TypeInitializer,
    LazyInit,
}

internal readonly record struct HeldLockEntry(
    string LockKey,
    string LockDisplay,
    LockKind Kind,
    bool IsReentrant,
    bool IsExclusive,
    int AcquireOffset,
    MethodDefinitionHandle AcquireMethodHandle);

internal sealed record LockEdgeEvent(
    string UnitId,
    string RootMethodName,
    MethodDefinitionHandle MethodHandle,
    int IlOffset,
    string HeldLockKey,
    string HeldLockDisplay,
    string AcquiredLockKey,
    string AcquiredLockDisplay,
    LockKind AcquiredKind,
    bool IsBlocking,
    bool IsMonitorWaitReacquire,
    IReadOnlyList<string> AllHeldExclusiveLocks,
    IReadOnlyList<GuardAtom> PathGuards,
    bool IsOpenWorldMethodEdge);

internal sealed record SemaphoreReentryEvent(
    string UnitId,
    string RootMethodName,
    MethodDefinitionHandle MethodHandle,
    int IlOffset,
    string SemKey,
    string SemDisplay,
    int FirstAcquireOffset,
    MethodDefinitionHandle FirstAcquireMethodHandle,
    bool IsBlocking,
    IReadOnlyList<GuardAtom> PathGuards);

internal sealed record WaitUnderLockEvent(
    string UnitId,
    string RootMethodName,
    MethodDefinitionHandle MethodHandle,
    int IlOffset,
    string TargetTaskUnitId,
    IReadOnlyList<HeldLockEntry> HeldExclusiveLocks,
    bool HasTimeoutOrCancel,
    IReadOnlyList<GuardAtom> PathGuards);

internal enum FieldAccessMode
{
    PlainRead,
    PlainWrite,
    AtomicRead,
    AtomicWrite,
    AtomicRmw,
    CollectionMutate,
    CollectionRead,
}

internal sealed record FieldAccessEvent(
    string UnitId,
    int StepIndex,
    int EntryRunId,
    string RootMethodName,
    MethodDefinitionHandle MethodHandle,
    int IlOffset,
    string TargetKey,
    string TargetDisplay,
    string FieldFullName,
    FieldAccessMode Mode,
    bool IsVolatile,
    bool IsInLoop,
    IReadOnlyList<string> HeldExclusiveLocks,
    IReadOnlyList<string> HeldReadLocks,
    IReadOnlyList<GuardAtom> PathGuards,
    bool EnclosingHasUnmodeledSignaling,
    bool IsClosureField,
    bool IsArithmeticRmw = false,
    bool IsConstantOrNullWrite = false);

internal sealed record HbEdge(
    string FromUnitId,
    int FromStep,
    string ToUnitId,
    int ToStep);

internal sealed class SemaphoreTrackingInfo
{
    public required string SemKey { get; init; }
    public int? InitialCount { get; set; }
    public HashSet<string> AcquiringUnits { get; } = new(StringComparer.Ordinal);
    public HashSet<string> ReleasingUnits { get; } = new(StringComparer.Ordinal);

    /// <summary>
    /// Matches davidfowl/rill's SemaphoreSlim classification:
    /// a semaphore is mutex-like only when InitialCount == 1 AND every releasing unit also acquires it
    /// (cross-thread signaling semaphores where another unit releases without acquiring are excluded).
    /// </summary>
    public bool IsMutexLike =>
        InitialCount == 1
        && AcquiringUnits.Count > 0
        && (ReleasingUnits.Count == 0 || ReleasingUnits.IsSubsetOf(AcquiringUnits));
}

/// <summary>
/// Pure-C# lightweight demand-driven (CEGAR) guard feasibility refuter.
/// Checks contradictions over boolean/integer equality, inequality, and ordering predicates
/// (e.g. `mode == 1` vs `mode == 0`, or ID-ordered locking `a &lt; b` vs `b &lt; a`) with zero external dependencies.
/// </summary>
internal static class GuardRefuter
{
    public static GuardOp Negate(GuardOp op) => op switch
    {
        GuardOp.Eq => GuardOp.Ne,
        GuardOp.Ne => GuardOp.Eq,
        GuardOp.Lt => GuardOp.Ge,
        GuardOp.Le => GuardOp.Gt,
        GuardOp.Gt => GuardOp.Le,
        GuardOp.Ge => GuardOp.Lt,
        _ => op,
    };

    public static bool AreJointlySatisfiable(IEnumerable<GuardAtom> guards)
    {
        var list = guards as IList<GuardAtom> ?? guards.ToList();
        if (list.Count <= 1) return true;

        var eqConsts = new Dictionary<string, long>(StringComparer.Ordinal);
        var neConsts = new Dictionary<string, HashSet<long>>(StringComparer.Ordinal);
        var lowerBound = new Dictionary<string, long>(StringComparer.Ordinal);
        var upperBound = new Dictionary<string, long>(StringComparer.Ordinal);

        // Directed graph for variable ordering constraints: u < v (strict) or u <= v (non-strict)
        var strictLt = new HashSet<(string Left, string Right)>();
        var weakLe = new HashSet<(string Left, string Right)>();
        var varEq = new HashSet<(string Left, string Right)>();
        var varNe = new HashSet<(string Left, string Right)>();

        foreach (var g in list)
        {
            if (string.IsNullOrEmpty(g.LeftVar)) continue;

            if (g.RightConst.HasValue)
            {
                var c = g.RightConst.Value;
                switch (g.Op)
                {
                    case GuardOp.Eq:
                        if (eqConsts.TryGetValue(g.LeftVar, out var existing) && existing != c)
                            return false;
                        eqConsts[g.LeftVar] = c;
                        break;
                    case GuardOp.Ne:
                        if (!neConsts.TryGetValue(g.LeftVar, out var neSet))
                        {
                            neSet = [];
                            neConsts[g.LeftVar] = neSet;
                        }
                        neSet.Add(c);
                        break;
                    case GuardOp.Lt:
                        upperBound[g.LeftVar] = upperBound.TryGetValue(g.LeftVar, out var u1) ? Math.Min(u1, c - 1) : c - 1;
                        break;
                    case GuardOp.Le:
                        upperBound[g.LeftVar] = upperBound.TryGetValue(g.LeftVar, out var u2) ? Math.Min(u2, c) : c;
                        break;
                    case GuardOp.Gt:
                        lowerBound[g.LeftVar] = lowerBound.TryGetValue(g.LeftVar, out var l1) ? Math.Max(l1, c + 1) : c + 1;
                        break;
                    case GuardOp.Ge:
                        lowerBound[g.LeftVar] = lowerBound.TryGetValue(g.LeftVar, out var l2) ? Math.Max(l2, c) : c;
                        break;
                }
            }
            else if (!string.IsNullOrEmpty(g.RightVar))
            {
                if (g.LeftVar == g.RightVar)
                {
                    if (g.Op is GuardOp.Ne or GuardOp.Lt or GuardOp.Gt) return false;
                    continue;
                }

                switch (g.Op)
                {
                    case GuardOp.Eq:
                        varEq.Add((g.LeftVar, g.RightVar));
                        varEq.Add((g.RightVar, g.LeftVar));
                        break;
                    case GuardOp.Ne:
                        varNe.Add((g.LeftVar, g.RightVar));
                        varNe.Add((g.RightVar, g.LeftVar));
                        break;
                    case GuardOp.Lt:
                        strictLt.Add((g.LeftVar, g.RightVar));
                        weakLe.Add((g.LeftVar, g.RightVar));
                        break;
                    case GuardOp.Le:
                        weakLe.Add((g.LeftVar, g.RightVar));
                        break;
                    case GuardOp.Gt:
                        strictLt.Add((g.RightVar, g.LeftVar));
                        weakLe.Add((g.RightVar, g.LeftVar));
                        break;
                    case GuardOp.Ge:
                        weakLe.Add((g.RightVar, g.LeftVar));
                        break;
                }
            }
        }

        // 1. Check constant equality vs != and interval bounds
        foreach (var (v, c) in eqConsts)
        {
            if (neConsts.TryGetValue(v, out var neSet) && neSet.Contains(c)) return false;
            if (lowerBound.TryGetValue(v, out var lo) && c < lo) return false;
            if (upperBound.TryGetValue(v, out var hi) && c > hi) return false;
        }
        foreach (var (v, lo) in lowerBound)
        {
            if (upperBound.TryGetValue(v, out var hi) && lo > hi) return false;
        }

        // 2. Check variable equality vs inequality / strict ordering
        foreach (var (a, b) in varEq)
        {
            if (varNe.Contains((a, b))) return false;
            if (strictLt.Contains((a, b)) || strictLt.Contains((b, a))) return false;
            if (eqConsts.TryGetValue(a, out var ca) && eqConsts.TryGetValue(b, out var cb) && ca != cb) return false;
        }

        // 3. Check strict ordering contradictions (e.g., a < b AND b < a, or a < b <= c < a)
        foreach (var (a, b) in strictLt)
        {
            if (weakLe.Contains((b, a))) return false;
            if (eqConsts.TryGetValue(a, out var ca) && eqConsts.TryGetValue(b, out var cb) && ca >= cb) return false;
        }

        return true;
    }
}
