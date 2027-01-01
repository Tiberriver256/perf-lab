using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using PerfLab.DotNet.IlAnalyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public sealed class IlConcurrencyAnalyzerTests
{
    private static readonly HashSet<string> ConcurrencyRules = new(StringComparer.Ordinal)
    {
        IlConcurrencyAnalyzer.RuleSyncOverAsyncDeadlock,
        IlConcurrencyAnalyzer.RuleLockOrderCycle,
        IlConcurrencyAnalyzer.RuleSemaphoreReentry,
        IlConcurrencyAnalyzer.RuleLockInFinally,
        IlConcurrencyAnalyzer.RuleSyncTcsUnderLock,
        IlConcurrencyAnalyzer.RuleThreadAffineLockAcrossAwait,
        IlConcurrencyAnalyzer.RuleNonVolatileSpinWait,
        IlConcurrencyAnalyzer.RuleInvalidLockObject,
        IlConcurrencyAnalyzer.RuleMixedAtomicPlain,
        IlConcurrencyAnalyzer.RuleWriteUnderReadLock,
        IlConcurrencyAnalyzer.RuleUnsyncSharedMutation,
    };

    private static List<Finding> CompileAndAnalyze(string source, OptimizationLevel optLevel = OptimizationLevel.Release)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"perflab-ilconc-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var csPath = Path.Combine(tempDir, "Cases.cs");
            File.WriteAllText(csPath, source);

            var tree = CSharpSyntaxTree.ParseText(source, path: csPath, encoding: System.Text.Encoding.UTF8);
            var refs = new List<MetadataReference>();
            if (AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") is string tpa)
            {
                foreach (var p in tpa.Split(Path.PathSeparator))
                {
                    if (!string.IsNullOrEmpty(p) && File.Exists(p))
                    {
                        refs.Add(MetadataReference.CreateFromFile(p));
                    }
                }
            }

            var compilation = CSharpCompilation.Create(
                assemblyName: "ConcurrencyCases",
                syntaxTrees: [tree],
                references: refs,
                options: new CSharpCompilationOptions(
                    OutputKind.DynamicallyLinkedLibrary,
                    optimizationLevel: optLevel));

            var dllPath = Path.Combine(tempDir, "ConcurrencyCases.dll");
            var pdbPath = Path.Combine(tempDir, "ConcurrencyCases.pdb");
            using (var peStream = File.Create(dllPath))
            using (var pdbStream = File.Create(pdbPath))
            {
                var emit = compilation.Emit(peStream, pdbStream);
                Assert.True(emit.Success, string.Join("\n", emit.Diagnostics.Select(d => d.ToString())));
            }

            return IlConcurrencyAnalyzer.AnalyzeAssembly(dllPath, tempDir);
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    [Theory]
    [InlineData(OptimizationLevel.Debug)]
    [InlineData(OptimizationLevel.Release)]
    public void Detects_All_Tier1_Deadlock_And_Race_Rules(OptimizationLevel optLevel)
    {
        var src = """
        using System;
        using System.Collections.Generic;
        using System.Threading;
        using System.Threading.Tasks;

        public sealed class Box { public int Value; }

        public sealed class CacheService
        {
            private readonly object _lockA = new();
            private readonly object _lockB = new();
            public int Value;

            public void Read()
            {
                lock (_lockA)
                {
                    lock (_lockB) { Value++; }
                }
            }

            public void Evict()
            {
                lock (_lockB)
                {
                    lock (_lockA) { Value--; }
                }
            }
        }

        public static class TruePositiveSuite
        {
            private static readonly object s_asyncGate = new();
            private static readonly object s_chainGate = new();
            private static readonly object s_coldA = new();
            private static readonly object s_coldB = new();
            private static int s_mixed;
            private static int s_rwShared;
            private static readonly ReaderWriterLockSlim s_rw = new();

            private static async Task LoadAfterAwaitAsync()
            {
                await Task.Yield();
                lock (s_asyncGate) { s_rwShared = 1; }
            }

            public static void TP01_SyncOverAsyncDeadlock()
            {
                lock (s_asyncGate)
                {
                    LoadAfterAwaitAsync().Wait();
                }
            }

            private static async Task InnerChainAsync()
            {
                await Task.Yield();
                lock (s_chainGate) { s_rwShared = 2; }
            }

            private static async Task OuterChainAsync()
            {
                await InnerChainAsync();
            }

            public static void TP02_SyncOverAsyncMultiHop()
            {
                lock (s_chainGate)
                {
                    OuterChainAsync().GetAwaiter().GetResult();
                }
            }

            public static void TP03_TwoLockInversion()
            {
                var a = new object();
                var b = new object();
                var t1 = Task.Run(() => { lock (a) { lock (b) { } } });
                var t2 = Task.Run(() => { lock (b) { lock (a) { } } });
                Task.WaitAll(t1, t2);
            }

            public static void TP04_ThreeLockCycle()
            {
                var a = new object();
                var b = new object();
                var c = new object();
                var t1 = Task.Run(() => { lock (a) { lock (b) { } } });
                var t2 = Task.Run(() => { lock (b) { lock (c) { } } });
                var t3 = Task.Run(() => { lock (c) { lock (a) { } } });
                Task.WaitAll(t1, t2, t3);
            }

            public static void TP05_ColdPathDeadlock(bool rareFault)
            {
                var t1 = Task.Run(() => { lock (s_coldA) { lock (s_coldB) { } } });
                var t2 = Task.Run(() =>
                {
                    if (rareFault)
                    {
                        lock (s_coldB) { lock (s_coldA) { } }
                    }
                });
                Task.WaitAll(t1, t2);
            }

            public static void TP06_MonitorWaitLockInversion()
            {
                var a = new object();
                var b = new object();
                var t1 = Task.Run(() => { lock (a) { lock (b) { Monitor.Wait(a); } } });
                var t2 = Task.Run(() => { lock (a) { lock (b) { } } });
                Task.WaitAll(t1, t2);
            }

            public static void TP07_SemaphoreSlimReentry()
            {
                var sem = new SemaphoreSlim(1, 1);
                void Inner()
                {
                    sem.Wait();
                    sem.Release();
                }
                sem.Wait();
                try { Inner(); }
                finally { sem.Release(); }
            }

            public static void TP08_MixedAtomicAndPlainRace()
            {
                var t1 = Task.Run(() => Interlocked.Increment(ref s_mixed));
                var t2 = Task.Run(() => { s_mixed++; });
                Task.WaitAll(t1, t2);
            }

            public static void TP09_WriteUnderReadLock()
            {
                s_rw.EnterReadLock();
                try { s_rwShared++; }
                finally { s_rw.ExitReadLock(); }
            }

            public static void TP10_UnsyncSharedFieldRace()
            {
                var box = new Box();
                var t1 = Task.Run(() => { box.Value = 1; });
                var t2 = Task.Run(() => { box.Value = 2; });
                Task.WaitAll(t1, t2);
            }

            public static void TP11_UnsyncCollectionMutation()
            {
                var list = new List<int>();
                var t1 = Task.Run(() => list.Add(1));
                var t2 = Task.Run(() => list.Add(2));
                Task.WaitAll(t1, t2);
            }

            private static int Consume(int x) => x;

            public static void TP12_ClosureLoopCaptureRace()
            {
                var tasks = new Task[4];
                for (int i = 0; i < 4; i++)
                {
                    tasks[i] = Task.Run(() => Consume(i));
                }
                Task.WaitAll(tasks);
            }
        }
        """;

        var findings = CompileAndAnalyze(src, optLevel);

        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleSyncOverAsyncDeadlock && f.Fn.Contains("TP01_SyncOverAsyncDeadlock"));
        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleSyncOverAsyncDeadlock && f.Fn.Contains("TP02_SyncOverAsyncMultiHop"));
        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleLockOrderCycle && f.Fn.Contains("TP03_TwoLockInversion"));
        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleLockOrderCycle && f.Fn.Contains("TP04_ThreeLockCycle"));
        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleLockOrderCycle && f.Fn.Contains("TP05_ColdPathDeadlock"));
        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleLockOrderCycle && f.Fn.Contains("TP06_MonitorWaitLockInversion"));
        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleLockOrderCycle && f.Fn.Contains("CacheService."));
        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleSemaphoreReentry && f.Fn.Contains("TP07_SemaphoreSlimReentry"));
        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleMixedAtomicPlain && f.Fn.Contains("TP08_MixedAtomicAndPlainRace"));
        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleWriteUnderReadLock && f.Fn.Contains("TP09_WriteUnderReadLock"));
        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleUnsyncSharedMutation && f.Fn.Contains("TP10_UnsyncSharedFieldRace"));
        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleUnsyncSharedMutation && f.Fn.Contains("TP11_UnsyncCollectionMutation"));
        Assert.Contains(findings, f => f.Rule == IlConcurrencyAnalyzer.RuleUnsyncSharedMutation && f.Fn.Contains("TP12_ClosureLoopCaptureRace"));
    }

    [Theory]
    [InlineData(OptimizationLevel.Debug)]
    [InlineData(OptimizationLevel.Release)]
    public void Zero_False_Positives_On_All_Hard_Synchronization_And_Trap_Cases(OptimizationLevel optLevel)
    {
        var src = """
        using System;
        using System.Runtime.InteropServices;
        using System.Threading;
        using System.Threading.Tasks;

        public sealed class SafeBox
        {
            public readonly int Immutable = 42;
            public int Value;
        }

        public static class FalsePositiveTrapSuite
        {
            [ThreadStatic]
            private static int s_tls;
            private static int s_atomicOnly;
            private static readonly object s_preAwaitGate = new();
            private static readonly object s_otherGate = new();
            private static int s_volatileFlag;
            private static int s_publishedPayload;

            public static void FP01_ThreadConfinedLocal()
            {
                static int Worker()
                {
                    var local = new SafeBox();
                    local.Value = 10;
                    return local.Value;
                }
                var t1 = Task.Run(Worker);
                var t2 = Task.Run(Worker);
                Task.WaitAll(t1, t2);
            }

            public static void FP02_SafePublicationBeforeFork()
            {
                var box = new SafeBox();
                box.Value = 99;
                var t1 = Task.Run(() => box.Value);
                var t2 = Task.Run(() => box.Value);
                Task.WaitAll(t1, t2);
            }

            public static void FP03_SameLockProtected()
            {
                var gate = new object();
                var box = new SafeBox();
                var t1 = Task.Run(() => { lock (gate) { box.Value = 1; } });
                var t2 = Task.Run(() => { lock (gate) { box.Value = 2; } });
                Task.WaitAll(t1, t2);
            }

            public static void FP04_CommonOuterGateLock()
            {
                var outer = new object();
                var a = new object();
                var b = new object();
                var t1 = Task.Run(() => { lock (outer) { lock (a) { lock (b) { } } } });
                var t2 = Task.Run(() => { lock (outer) { lock (b) { lock (a) { } } } });
                Task.WaitAll(t1, t2);
            }

            public static void FP05_ProperInterlockedAndVolatile()
            {
                var t1 = Task.Run(() => Interlocked.Increment(ref s_atomicOnly));
                var t2 = Task.Run(() => Volatile.Read(ref s_atomicOnly));
                Task.WaitAll(t1, t2);
            }

            public static void FP06_ReadonlyAndThreadStatic()
            {
                var box = new SafeBox();
                var t1 = Task.Run(() => { s_tls = box.Immutable; });
                var t2 = Task.Run(() => { s_tls = box.Immutable + 1; });
                Task.WaitAll(t1, t2);
            }

            public static void FP07_SemaphoreSlimCrossThreadSignaling()
            {
                var signal = new SemaphoreSlim(0, 1);
                var handoff = new SemaphoreSlim(1, 1);
                var t1 = Task.Run(() =>
                {
                    signal.Wait();
                    handoff.Wait();
                });
                var t2 = Task.Run(() =>
                {
                    signal.Release();
                    handoff.Release();
                });
                Task.WaitAll(t1, t2);
            }

            public static void FP08_SemaphoreCountTwo()
            {
                var sem = new SemaphoreSlim(2, 2);
                sem.Wait();
                sem.Wait();
                sem.Release(2);
            }

            public static void FP09_TimedTryEnterNoDeadlock()
            {
                var a = new object();
                var b = new object();
                var t1 = Task.Run(() => { lock (a) { if (Monitor.TryEnter(b, 10)) Monitor.Exit(b); } });
                var t2 = Task.Run(() => { lock (b) { if (Monitor.TryEnter(a, 10)) Monitor.Exit(a); } });
                Task.WaitAll(t1, t2);
            }

            public static void FP10_SingleThreadLockReordering()
            {
                var a = new object();
                var b = new object();
                lock (a) { lock (b) { } }
                lock (b) { lock (a) { } }
            }

            private static async Task PreAwaitOnlyLockAsync()
            {
                lock (s_preAwaitGate) { _ = s_preAwaitGate; }
                await Task.Yield();
                lock (s_otherGate) { _ = s_otherGate; }
            }

            public static void FP11_SyncOverAsyncPreAwaitOnlySafe()
            {
                lock (s_preAwaitGate)
                {
                    PreAwaitOnlyLockAsync().Wait();
                }
            }

            public static void FP12_ManualResetEventHandoffAbstains()
            {
                var mre = new ManualResetEventSlim(false);
                var box = new SafeBox();
                var t1 = Task.Run(() => { box.Value = 7; mre.Set(); });
                var t2 = Task.Run(() => { mre.Wait(); _ = box.Value; });
                Task.WaitAll(t1, t2);
            }

            public static void FP13_VolatileSpinPublishAbstains()
            {
                var t1 = Task.Run(() => { s_publishedPayload = 123; Volatile.Write(ref s_volatileFlag, 1); });
                var t2 = Task.Run(() => { while (Volatile.Read(ref s_volatileFlag) == 0) { } _ = s_publishedPayload; });
                Task.WaitAll(t1, t2);
            }

            public static void FP14_ForeachFreshClosureNoLoopRace(Action[] bodies)
            {
                foreach (var body in bodies)
                {
                    var t = new Thread(() => body());
                    t.Start();
                    t.Join();
                }
            }

            public static void FP15_TaskContinueWithAndWhenAllHbChain()
            {
                var box = new SafeBox();
                Task.Run(() => box.Value++).ContinueWith(_ => box.Value++).ContinueWith(_ => box.Value++, TaskScheduler.Default).Wait();
                Task.WhenAll(Task.Run(() => { }), Task.Run(() => box.Value++)).GetAwaiter().GetResult();
                ThreadPool.QueueUserWorkItem(_ => { lock (box) { box.Value++; Monitor.Pulse(box); } });
                lock (box) while (box.Value < 5) Monitor.Wait(box);
            }

            [DllImport("libc")]
            private static extern int epoll_wait(int epfd, nint events, int maxevents, int timeout);

            [DllImport("libc")]
            private static extern int epoll_ctl(int epfd, int op, int fd, nint ev);

            public static void FP16_PInvokeNativeSyncAbstains()
            {
                var box = new SafeBox();
                var t = new Thread(() =>
                {
                    _ = epoll_wait(0, 0, 1, 1000);
                    box.Value++;
                });
                t.Start();
                box.Value++;
                _ = epoll_ctl(0, 1, 0, 0);
                t.Join();
            }

            public static void FP17_ContinueWithCancellationTokenNoDeadlock()
            {
                object a = new();
                Task Ask() => Task.Run(() => { lock (a) { } });
                lock (a)
                {
                    using var cts = new CancellationTokenSource(1000);
                    try { Ask().ContinueWith(_ => { }, cts.Token).Wait(); } catch (AggregateException) { }
                }
            }
        }

        // FP18: Internal helper called solely under lock(this) (TraceSource.Initialize -> OnInitializing pattern)
        public sealed class FP18_InternalHelperUnderOuterLock
        {
            private static readonly object s_global = new();
            private bool _init;

            public void EnsureInit()
            {
                if (!_init)
                {
                    lock (this)
                    {
                        if (_init) return;
                        OnInitInternal();
                        _init = true;
                    }
                }
            }

            internal void OnInitInternal()
            {
                lock (s_global)
                {
                    EnsureInit();
                }
            }
        }

        // FP19: Static process-wide RWLock read lock while mutating thread-confined instance fields (Process.ForkAndExecProcess)
        public sealed class FP19_StaticRwLockWithInstanceField
        {
            private static readonly ReaderWriterLockSlim s_forkLock = new();
            private int _pid;

            public void StartInstance()
            {
                s_forkLock.EnterReadLock();
                try
                {
                    _pid = 1234;
                }
                finally
                {
                    s_forkLock.ExitReadLock();
                }
            }
        }

        // FP20: ValueTask fast-path vs async slow-path mutually exclusive branches (RequestServicesFeature.DisposeAsync)
        public sealed class FP20_FastPathVsAsyncSlowPath
        {
            private object? _scope;
            private object? _services;

            public ValueTask DisposeAsync(IAsyncDisposable? inner)
            {
                if (inner != null)
                {
                    var vt = inner.DisposeAsync();
                    if (!vt.IsCompletedSuccessfully)
                    {
                        return Awaited(this, vt);
                    }
                    vt.GetAwaiter().GetResult();
                }
                _scope = null;
                _services = null;
                return default;

                static async ValueTask Awaited(FP20_FastPathVsAsyncSlowPath self, ValueTask vt)
                {
                    await vt;
                    self._scope = null;
                    self._services = null;
                }
            }
        }

        // FP21: Lock-free CAS-winner plain write (EndpointRoutingMiddleware._initializationTask / SslStream._nestedRead)
        public sealed class FP21_CasWinnerPlainWrite
        {
            private Task<int>? _initTask;

            public Task<int> InitializeAsync()
            {
                var existing = _initTask;
                if (existing != null) return existing;

                var tcs = new TaskCompletionSource<int>();
                var raced = Interlocked.CompareExchange(ref _initTask, tcs.Task, null);
                if (raced != null) return raced;

                var done = Task.FromResult(42);
                _initTask = done;
                tcs.SetResult(42);
                return done;
            }
        }

        // FP22: C# field-like event cleared in Dispose (DbContext.SavingChanges)
        public sealed class FP22_EventBackingFieldDispose : IDisposable
        {
            public event EventHandler? Changed;
            public void Trigger() => Changed?.Invoke(this, EventArgs.Empty);
            public void Dispose() => Changed = null;
        }

        // FP23: Plain write fenced by Thread.MemoryBarrier() (Kestrel IOQueue._doingWork)
        public sealed class FP23_MemoryBarrierFencedWrite
        {
            private int _doingWork;

            public void Schedule()
            {
                if (Interlocked.CompareExchange(ref _doingWork, 1, 0) == 0)
                {
                    Execute();
                }
            }

            public void Execute()
            {
                _doingWork = 0;
                Thread.MemoryBarrier();
            }
        }

        // FP24: Overloaded methods with identical names spawning work after safe publication (BackgroundWorker.RunWorkerAsync)
        public sealed class FP24_OverloadedSafePublish
        {
            private SafeBox? _op;

            public void RunAsync() => RunAsync(null);

            public void RunAsync(object? arg)
            {
                _op = new SafeBox { Value = 1 };
                Task.Factory.StartNew(() => _ = _op?.Value);
            }
        }

        // FP25: Single-owner pooled/lifecycle plain reset vs lazy CompareExchange/Exchange (Http3Stream._isClosed / Activity._spanId)
        public sealed class FP25_LifecycleResetAndLazyCache
        {
            private int _isClosed;
            private string? _cachedId;

            public void Initialize()
            {
                _isClosed = 0;
                _cachedId = "initial";
            }

            public bool TryClose() => Interlocked.Exchange(ref _isClosed, 1) == 0;

            public string GetOrInitId()
            {
                if (_cachedId is null)
                {
                    Interlocked.CompareExchange(ref _cachedId, "computed", null);
                }
                return _cachedId;
            }
        }
        """;

        var findings = CompileAndAnalyze(src, optLevel);
        var concFindings = findings.Where(f => ConcurrencyRules.Contains(f.Rule)).ToList();
        Assert.True(
            concFindings.Count == 0,
            $"Expected 0 false positives in {optLevel} mode, got {concFindings.Count}:\n"
                + string.Join("\n", concFindings.Select(f => $"  [{f.Rule}] {f.Fn} ({f.File}:{f.Line}): {f.Message}")));
    }

    [Fact]
    public void GuardRefuter_Proves_MutuallyExclusive_And_OrderedId_Guards_Unsatisfiable()
    {
        Assert.False(GuardRefuter.AreJointlySatisfiable([
            new GuardAtom("param_0", GuardOp.Eq, string.Empty, 1),
            new GuardAtom("param_0", GuardOp.Eq, string.Empty, 0),
        ]));

        Assert.False(GuardRefuter.AreJointlySatisfiable([
            new GuardAtom("param_0", GuardOp.Lt, "param_1", null),
            new GuardAtom("param_1", GuardOp.Lt, "param_0", null),
        ]));

        Assert.True(GuardRefuter.AreJointlySatisfiable([
            new GuardAtom("param_0", GuardOp.Ne, string.Empty, 0),
            new GuardAtom("param_1", GuardOp.Lt, string.Empty, 10),
        ]));
    }

    [Theory]
    [InlineData(OptimizationLevel.Debug)]
    [InlineData(OptimizationLevel.Release)]
    public void Detects_Real_DotNet_Pr_Bugs_PreFix_And_Zero_FPs_PostFix(OptimizationLevel optLevel)
    {
        var buggySrc = """
        using System;
        using System.Collections.Generic;

        // Real PR 1: dotnet/aspnetcore#70667 (ModelMetadata.GetHashCode torn Nullable<int> race)
        public sealed class BuggyModelMetadata
        {
            private readonly string _identity;
            private int? _hashCode;
            public BuggyModelMetadata(string identity) => _identity = identity;
            public override int GetHashCode()
            {
                if (_hashCode == null)
                {
                    _hashCode = _identity.GetHashCode();
                }
                return _hashCode.Value;
            }
        }

        // Real PR 2: dotnet/runtime#105259 (Instrument.Publish <-> MeterListener..cctor deadlock)
        public static class BuggyInstrument
        {
            public static readonly object SyncObject = new();
            public static void Publish()
            {
                lock (SyncObject)
                {
                    _ = BuggyMeterListener.GetAllListeners();
                }
            }
        }

        public static class BuggyMeterListener
        {
            private static readonly List<object> s_allListeners = [];
            static BuggyMeterListener()
            {
                BuggyInstrument.Publish();
            }
            public static List<object> GetAllListeners() => s_allListeners;
        }

        // Real PR 3: dotnet/runtime#131501 (EventSource.DoCommand <-> ArrayPoolEventSource..cctor deadlock)
        public static class BuggyEventListener
        {
            public static readonly object EventListenersLock = new();
            public static void DoCommand()
            {
                lock (EventListenersLock)
                {
                    _ = BuggyArrayPoolEventSource.Log;
                }
            }
            public static void RegisterSource()
            {
                lock (EventListenersLock) { }
            }
        }

        public sealed class BuggyArrayPoolEventSource
        {
            public static readonly BuggyArrayPoolEventSource Log = new();
            private BuggyArrayPoolEventSource()
            {
                BuggyEventListener.RegisterSource();
            }
        }
        """;

        var buggyFindings = CompileAndAnalyze(buggySrc, optLevel);
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleUnsyncSharedMutation && f.Fn.Contains("BuggyModelMetadata.GetHashCode"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleLockOrderCycle && f.Message.Contains("BuggyMeterListener..cctor"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleLockOrderCycle && f.Message.Contains("BuggyArrayPoolEventSource..cctor"));

        var fixedSrc = """
        using System;
        using System.Collections.Generic;
        using System.Runtime.CompilerServices;

        // Post-fix PR 1: dotnet/aspnetcore#70667 (eager readonly int)
        public sealed class FixedModelMetadata
        {
            private readonly int _hashCode;
            public FixedModelMetadata(string identity) => _hashCode = identity.GetHashCode();
            public override int GetHashCode() => _hashCode;
        }

        // Post-fix PR 2: dotnet/runtime#105259 (RunClassConstructor before taking lock)
        public static class FixedInstrument
        {
            public static readonly object SyncObject = new();
            public static void Publish()
            {
                RuntimeHelpers.RunClassConstructor(typeof(FixedMeterListener).TypeHandle);
                lock (SyncObject)
                {
                    _ = FixedMeterListener.GetAllListeners();
                }
            }
        }

        public static class FixedMeterListener
        {
            private static readonly List<object> s_allListeners = [];
            static FixedMeterListener()
            {
                FixedInstrument.Publish();
            }
            public static List<object> GetAllListeners() => s_allListeners;
        }

        // Post-fix PR 3: dotnet/runtime#131501 (pre-touch .Log before taking lock)
        public static class FixedEventListener
        {
            public static readonly object EventListenersLock = new();
            public static void DoCommand()
            {
                _ = FixedArrayPoolEventSource.Log;
                lock (EventListenersLock)
                {
                    _ = FixedArrayPoolEventSource.Log;
                }
            }
            public static void RegisterSource()
            {
                lock (EventListenersLock) { }
            }
        }

        public sealed class FixedArrayPoolEventSource
        {
            public static readonly FixedArrayPoolEventSource Log = new();
            private FixedArrayPoolEventSource()
            {
                FixedEventListener.RegisterSource();
            }
        }
        """;

        var fixedFindings = CompileAndAnalyze(fixedSrc, optLevel).Where(f => ConcurrencyRules.Contains(f.Rule)).ToList();
        Assert.True(
            fixedFindings.Count == 0,
            $"Expected 0 findings on post-fix PR code ({optLevel}), got {fixedFindings.Count}:\n"
                + string.Join("\n", fixedFindings.Select(f => $"  [{f.Rule}] {f.Fn}: {f.Message}")));
    }

    [Theory]
    [InlineData(OptimizationLevel.Debug)]
    [InlineData(OptimizationLevel.Release)]
    public void MinedRealPrs_Wave1_Rounds1To5_PreFixVsPostFix(OptimizationLevel optLevel)
    {
        var buggySrc = """
        using System;
        using System.Threading;
        using System.Threading.Tasks;

        // Round 1 (AvaloniaUI/Avalonia#7455): unbalanced Monitor.Enter in finally block
        public sealed class BuggyEglContext
        {
            private readonly object _lock = new();
            public void MakeCurrent(bool fail)
            {
                Monitor.Enter(_lock);
                try
                {
                    if (fail) throw new InvalidOperationException();
                }
                finally
                {
                    Monitor.Enter(_lock); // copy-paste bug: Enter instead of Exit
                }
            }
        }

        // Round 2 (npgsql/npgsql#4667): CancellationTokenRegistration.Dispose() blocking while holding callback lock
        public sealed class BuggyNpgsqlConnector
        {
            private readonly object _cancelLock = new();
            public void CancelAndDispose(CancellationToken ct)
            {
                var reg = ct.Register(() =>
                {
                    lock (_cancelLock)
                    {
                        _ = 1;
                    }
                });
                lock (_cancelLock)
                {
                    reg.Dispose(); // blocks waiting for in-flight callback that needs _cancelLock
                }
            }
        }

        // Round 3 (App-vNext/Polly#2953): TaskCompletionSource without RunContinuationsAsynchronously completed under lock
        public sealed class BuggyPollyExecutor
        {
            private readonly object _gate = new();
            private readonly TaskCompletionSource<int> _tcs = new();
            public void Complete(int value)
            {
                lock (_gate)
                {
                    _tcs.TrySetResult(value);
                }
            }
        }

        // Round 4 (dotnet/maui#41206): 2-type .cctor <-> .cctor deadlock cycle
        public static class BuggyRemappingA
        {
            public static readonly int Value;
            static BuggyRemappingA()
            {
                Value = BuggyRemappingB.Value + 1;
            }
        }

        public static class BuggyRemappingB
        {
            public static readonly int Value;
            static BuggyRemappingB()
            {
                Value = BuggyRemappingA.Value + 1;
            }
        }

        // Round 5 (dotnet/orleans#8950): Timer.Dispose(WaitHandle) blocking under lock held by timer callback
        public sealed class BuggySafeTimer
        {
            private readonly object _timerLock = new();
            public void StartAndStop()
            {
                var timer = new Timer(_ =>
                {
                    lock (_timerLock)
                    {
                        _ = 42;
                    }
                }, null, 10, 10);
                using var waitHandle = new ManualResetEvent(false);
                lock (_timerLock)
                {
                    timer.Dispose(waitHandle);
                }
            }
        }
        """;

        var buggyFindings = CompileAndAnalyze(buggySrc, optLevel);
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleLockInFinally && f.Fn.Contains("BuggyEglContext.MakeCurrent"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleSyncOverAsyncDeadlock && f.Fn.Contains("BuggyNpgsqlConnector.CancelAndDispose"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleSyncTcsUnderLock && f.Fn.Contains("BuggyPollyExecutor.Complete"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleLockOrderCycle && f.Message.Contains("BuggyRemappingA..cctor") && f.Message.Contains("BuggyRemappingB..cctor"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleSyncOverAsyncDeadlock && f.Fn.Contains("BuggySafeTimer.StartAndStop"));

        var fixedSrc = """
        using System;
        using System.Threading;
        using System.Threading.Tasks;

        // Post-fix Round 1a: proper Exit in finally
        public sealed class FixedEglContext
        {
            private readonly object _lock = new();
            public void MakeCurrent(bool fail)
            {
                Monitor.Enter(_lock);
                try
                {
                    if (fail) throw new InvalidOperationException();
                }
                finally
                {
                    Monitor.Exit(_lock);
                }
            }
            // Post-fix Round 1b: legitimate temporary-unlock pattern (Exit in try, Enter in finally)
            public void TemporaryUnlock()
            {
                Monitor.Enter(_lock);
                try
                {
                    Monitor.Exit(_lock);
                    try
                    {
                        _ = 1;
                    }
                    finally
                    {
                        Monitor.Enter(_lock);
                    }
                }
                finally
                {
                    Monitor.Exit(_lock);
                }
            }
            // Post-fix Round 1c: scoped lock inside finally (balanced Enter+Exit inside finally)
            public void ScopedLockInFinally()
            {
                try { _ = 1; }
                finally
                {
                    lock (_lock) { _ = 2; }
                }
            }
        }

        // Post-fix Round 2: Dispose outside lock (or Unregister)
        public sealed class FixedNpgsqlConnector
        {
            private readonly object _cancelLock = new();
            public void CancelAndDispose(CancellationToken ct)
            {
                var reg = ct.Register(() =>
                {
                    lock (_cancelLock) { _ = 1; }
                });
                reg.Dispose();
            }
        }

        // Post-fix Round 3: RunContinuationsAsynchronously passed
        public sealed class FixedPollyExecutor
        {
            private readonly object _gate = new();
            private readonly TaskCompletionSource<int> _tcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
            public void Complete(int value)
            {
                lock (_gate)
                {
                    _tcs.TrySetResult(value);
                }
            }
        }

        // Post-fix Round 4: acyclic .cctor dependency (A -> B only)
        public static class FixedRemappingA
        {
            public static readonly int Value;
            static FixedRemappingA()
            {
                Value = FixedRemappingB.Value + 1;
            }
        }

        public static class FixedRemappingB
        {
            public static readonly int Value;
            static FixedRemappingB()
            {
                Value = 42;
            }
        }

        // Post-fix Round 5: non-blocking 0-arg Timer.Dispose() inside lock
        public sealed class FixedSafeTimer
        {
            private readonly object _timerLock = new();
            public void StartAndStop()
            {
                var timer = new Timer(_ =>
                {
                    lock (_timerLock) { _ = 42; }
                }, null, 10, 10);
                lock (_timerLock)
                {
                    timer.Dispose();
                }
            }
        }
        """;

        var fixedFindings = CompileAndAnalyze(fixedSrc, optLevel).Where(f => ConcurrencyRules.Contains(f.Rule)).ToList();
        Assert.True(
            fixedFindings.Count == 0,
            $"Expected 0 findings on post-fix Wave 1 PR code ({optLevel}), got {fixedFindings.Count}:\n"
                + string.Join("\n", fixedFindings.Select(f => $"  [{f.Rule}] {f.Fn}: {f.Message}")));
    }

    [Theory]
    [InlineData(OptimizationLevel.Debug)]
    [InlineData(OptimizationLevel.Release)]
    public void MinedRealPrs_Wave2_Rounds6To10_PreFixVsPostFix(OptimizationLevel optLevel)
    {
        var buggySrc = """
        using System;
        using System.Threading;
        using System.Threading.Tasks;

        // Round 6 (aspnetcore#70667 generalized): torn Nullable<T> write inside override Equals / ToString
        public sealed class BuggyLazyEquals
        {
            private readonly int _id;
            private int? _cachedRank;
            public BuggyLazyEquals(int id) => _id = id;
            public override bool Equals(object? obj)
            {
                if (_cachedRank == null) _cachedRank = _id * 31;
                return obj is BuggyLazyEquals other && other._id == _id;
            }
            public override int GetHashCode() => _id;
        }

        // Round 7 (grpc-dotnet#2209 / NLog#3758): thread-affine Monitor/RWLock held across await
        public sealed class BuggyLockAcrossAwait
        {
            private readonly object _gate = new();
            private readonly ReaderWriterLockSlim _rw = new();

            public async Task HoldMonitorAcrossAwaitAsync()
            {
                Monitor.Enter(_gate);
                try
                {
                    await Task.Yield();
                }
                finally
                {
                    Monitor.Exit(_gate);
                }
            }

            public async Task HoldRwLockAcrossAwaitAsync()
            {
                _rw.EnterWriteLock();
                try
                {
                    await Task.Delay(1);
                }
                finally
                {
                    _rw.ExitWriteLock();
                }
            }
        }

        // Round 8 (NLog#3415): Monitor.Wait/Pulse on a different lock object than the held Monitor lock
        public sealed class BuggyWrongMonitorWait
        {
            private readonly object _lockA = new();
            private readonly object _lockB = new();
            public void SignalWrongLock()
            {
                lock (_lockA)
                {
                    Monitor.Pulse(_lockB);
                }
            }
        }

        // Round 9 (NuGet#7681 / akka.net#1977): Lazy<T> ExecutionAndPublication lock cycle with explicit lock
        public sealed class BuggyLazyLockCycle
        {
            private readonly object _sync = new();
            private readonly Lazy<int> _lazy;

            public BuggyLazyLockCycle()
            {
                _lazy = new Lazy<int>(CreateValue);
            }

            private int CreateValue()
            {
                lock (_sync)
                {
                    return 42;
                }
            }

            public int PathA() => _lazy.Value; // LazyInit -> _sync

            public int PathB()
            {
                lock (_sync)
                {
                    return _lazy.Value; // _sync -> LazyInit
                }
            }
        }

        // Round 10 (Release JIT infinite hang): tight spin-wait loop polling non-volatile field
        public sealed class BuggyNonVolatileSpin
        {
            private bool _ready;
            public void Signal() => _ready = true;
            public void SpinUntilReady()
            {
                while (!_ready)
                {
                }
            }
        }
        """;

        var buggyFindings = CompileAndAnalyze(buggySrc, optLevel);
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleUnsyncSharedMutation && f.Fn.Contains("BuggyLazyEquals.Equals"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleThreadAffineLockAcrossAwait && f.Fn.Contains("HoldMonitorAcrossAwaitAsync"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleThreadAffineLockAcrossAwait && f.Fn.Contains("HoldRwLockAcrossAwaitAsync"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleInvalidLockObject && f.Fn.Contains("BuggyWrongMonitorWait.SignalWrongLock"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleLockOrderCycle && f.Fn.Contains("BuggyLazyLockCycle"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleNonVolatileSpinWait && f.Fn.Contains("BuggyNonVolatileSpin.SpinUntilReady"));

        var fixedSrc = """
        using System;
        using System.Threading;
        using System.Threading.Tasks;

        // Post-fix Round 6: readonly eager int
        public sealed class FixedLazyEquals
        {
            private readonly int _id;
            private readonly int _rank;
            public FixedLazyEquals(int id) { _id = id; _rank = id * 31; }
            public override bool Equals(object? obj) => obj is FixedLazyEquals other && other._rank == _rank;
            public override int GetHashCode() => _id;
        }

        // Post-fix Round 7: async-compatible SemaphoreSlim(1, 1) across await, OR release lock before await
        public sealed class FixedLockAcrossAwait
        {
            private readonly object _gate = new();
            private readonly SemaphoreSlim _sem = new(1, 1);

            public async Task UseSemaphoreAsync()
            {
                await _sem.WaitAsync();
                try
                {
                    await Task.Yield();
                }
                finally
                {
                    _sem.Release();
                }
            }

            public async Task ReleaseBeforeAwaitAsync()
            {
                lock (_gate)
                {
                    _ = 1;
                }
                await Task.Yield();
            }
        }

        // Post-fix Round 8: Monitor.Pulse on the SAME held lock
        public sealed class FixedMonitorWait
        {
            private readonly object _lockA = new();
            public void SignalRightLock()
            {
                lock (_lockA)
                {
                    Monitor.Pulse(_lockA);
                }
            }
        }

        // Post-fix Round 9: Lazy<T> with LazyThreadSafetyMode.PublicationOnly (no lock held) or consistent lock order
        public sealed class FixedLazyNoLockCycle
        {
            private readonly object _sync = new();
            private readonly Lazy<int> _lazy;

            public FixedLazyNoLockCycle()
            {
                _lazy = new Lazy<int>(CreateValue, LazyThreadSafetyMode.None);
            }

            private int CreateValue()
            {
                lock (_sync) { return 42; }
            }

            public int PathA() => _lazy.Value;
            public int PathB()
            {
                lock (_sync) { return _lazy.Value; }
            }
        }

        // Post-fix Round 10: volatile field OR Volatile.Read OR SpinWait.SpinOnce
        public sealed class FixedVolatileSpin
        {
            private volatile bool _ready;
            private bool _ready2;
            public void Signal() { _ready = true; Volatile.Write(ref _ready2, true); }
            public void SpinVolatile()
            {
                while (!_ready) { }
            }
            public void SpinVolatileRead()
            {
                while (!Volatile.Read(ref _ready2)) { }
            }
            public void SpinWithSpinWait()
            {
                var sw = new SpinWait();
                while (!_ready2) { sw.SpinOnce(); }
            }
        }
        """;

        var fixedFindings = CompileAndAnalyze(fixedSrc, optLevel).Where(f => ConcurrencyRules.Contains(f.Rule)).ToList();
        Assert.True(
            fixedFindings.Count == 0,
            $"Expected 0 findings on post-fix Wave 2 PR code ({optLevel}), got {fixedFindings.Count}:\n"
                + string.Join("\n", fixedFindings.Select(f => $"  [{f.Rule}] {f.Fn}: {f.Message}")));
    }

    [Theory]
    [InlineData(OptimizationLevel.Debug)]
    [InlineData(OptimizationLevel.Release)]
    public void MinedRealPrs_Wave3_Rounds11To14_PreFixVsPostFix(OptimizationLevel optLevel)
    {
        var buggySrc = """
        using System;
        using System.Collections.Generic;
        using System.Threading;
        using System.Threading.Tasks;

        // Round 11 (dotnet/roslyn#82289): Constructor escape race (Task.Run spawned before readonly field is initialized)
        public sealed class BuggyFileChangeContext
        {
            private readonly string _rootPath;
            public BuggyFileChangeContext(string path)
            {
                _ = Task.Run(() => _ = _rootPath.Length);
                _rootPath = path; // written AFTER Task.Run already escaped `this`!
            }
        }

        // Round 12 (Classic .NET IL bug): Monitor.Enter on boxed value type and interned string literal
        public sealed class BuggyInvalidLocks
        {
            private int _valLock = 1;
            public void LockOnBoxedStruct()
            {
                Monitor.Enter(_valLock);
                Monitor.Exit(_valLock);
            }
            public void LockOnStringLiteral()
            {
                lock ("global-process-wide-lock")
                {
                    _ = 42;
                }
            }
        }

        // Round 13 (Newtonsoft.Json#2602 & Parallel.For/Invoke): Unsynchronized List.Add & lock-order cycle inside Parallel.*
        public sealed class BuggyParallelWork
        {
            private readonly List<int> _results = [];
            private readonly object _a = new();
            private readonly object _b = new();

            public void ParallelForListRace()
            {
                Parallel.For(0, 10, i =>
                {
                    _results.Add(i);
                });
            }

            public void ParallelInvokeLockCycle()
            {
                Parallel.Invoke(
                    () => { lock (_a) { lock (_b) { _ = 1; } } },
                    () => { lock (_b) { lock (_a) { _ = 2; } } });
            }
        }

        // Round 14 (dotnet/yarp#1725 / broken DCL): post-publication mutation visible to unlocked fast-path reader
        public sealed class BuggyDclCache
        {
            public sealed class CacheEntry { public bool Ready; }
            private readonly object _gate = new();
            private CacheEntry? _entry;

            public CacheEntry GetOrCreate()
            {
                if (_entry == null)
                {
                    lock (_gate)
                    {
                        if (_entry == null)
                        {
                            _entry = new CacheEntry(); // published BEFORE initialization finishes!
                            _entry.Ready = true;       // post-publication mutation!
                        }
                    }
                }
                return _entry;
            }
        }
        """;

        var buggyFindings = CompileAndAnalyze(buggySrc, optLevel);
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleUnsyncSharedMutation && f.Fn.Contains("BuggyFileChangeContext..ctor"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleInvalidLockObject && f.Fn.Contains("LockOnBoxedStruct"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleInvalidLockObject && f.Fn.Contains("LockOnStringLiteral"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleUnsyncSharedMutation && f.Fn.Contains("ParallelForListRace"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleLockOrderCycle && f.Fn.Contains("ParallelInvokeLockCycle"));
        Assert.Contains(buggyFindings, f => f.Rule == IlConcurrencyAnalyzer.RuleUnsyncSharedMutation && f.Fn.Contains("BuggyDclCache.GetOrCreate"));

        var fixedSrc = """
        using System;
        using System.Collections.Concurrent;
        using System.Collections.Generic;
        using System.Threading;
        using System.Threading.Tasks;

        // Post-fix Round 11: initialize readonly field BEFORE spawning Task.Run
        public sealed class FixedFileChangeContext
        {
            private readonly string _rootPath;
            public FixedFileChangeContext(string path)
            {
                _rootPath = path;
                _ = Task.Run(() => _ = _rootPath.Length);
            }
        }

        // Post-fix Round 12: private readonly object lock
        public sealed class FixedValidLock
        {
            private readonly object _gate = new();
            public void SafeLock()
            {
                lock (_gate) { _ = 42; }
            }
        }

        // Post-fix Round 13: thread-safe ConcurrentBag & consistent lock order in Parallel.*
        public sealed class FixedParallelWork
        {
            private readonly ConcurrentBag<int> _results = [];
            private readonly object _a = new();
            private readonly object _b = new();

            public void ParallelForSafe()
            {
                Parallel.For(0, 10, i =>
                {
                    _results.Add(i);
                });
            }

            public void ParallelInvokeSafe()
            {
                Parallel.Invoke(
                    () => { lock (_a) { lock (_b) { _ = 1; } } },
                    () => { lock (_a) { lock (_b) { _ = 2; } } });
            }
        }

        // Post-fix Round 14: fully initialize local BEFORE publishing to shared field
        public sealed class FixedDclCache
        {
            public sealed class CacheEntry { public bool Ready; }
            private readonly object _gate = new();
            private CacheEntry? _entry;

            public CacheEntry GetOrCreate()
            {
                if (_entry == null)
                {
                    lock (_gate)
                    {
                        if (_entry == null)
                        {
                            var tmp = new CacheEntry();
                            tmp.Ready = true;
                            Volatile.Write(ref _entry, tmp);
                        }
                    }
                }
                return _entry;
            }
        }
        """;

        var fixedFindings = CompileAndAnalyze(fixedSrc, optLevel).Where(f => ConcurrencyRules.Contains(f.Rule)).ToList();
        Assert.True(
            fixedFindings.Count == 0,
            $"Expected 0 findings on post-fix Wave 3 PR code ({optLevel}), got {fixedFindings.Count}:\n"
                + string.Join("\n", fixedFindings.Select(f => $"  [{f.Rule}] {f.Fn}: {f.Message}")));
    }

    /// <summary>
    /// Regression tests for the 5 false-positive patterns discovered when sweeping 55 production .NET OSS DLLs
    /// (Garnet, EF Core, OpenTelemetry, MassTransit, SqlClient, Dapper, Orleans, MSBuild, Avalonia, LiteDB):
    ///   1. Async `while` loop with `lock` released before `await` (Phase-2 `MoveNext` `<>1__state` local = -1).
    ///   2. Acyclic Release-mode backward `br.s` across `ret` (no actual spin loop).
    ///   3. Signaling `SemaphoreSlim(0, 1)` + `TrySetResult` and fresh local TCS inside `Lazy<T>` factory.
    ///   4. Non-blocking `if (_sem.Wait(0, ct)) return ...; else return _sem.WaitAsync();` try-wait fast path.
    ///   5. Non-DCL locked lifecycle init, `.cctor` init, and single-owner recovery reset (`_id = maxId` vs `Interlocked.Increment`).
    /// </summary>
    [Theory]
    [InlineData(OptimizationLevel.Debug)]
    [InlineData(OptimizationLevel.Release)]
    public void Zero_False_Positives_On_Wild_Oss_Patterns(OptimizationLevel optLevel)
    {
        const string src = """
        using System;
        using System.Collections.Generic;
        using System.Threading;
        using System.Threading.Tasks;

        // Pattern 1 (Garnet ExceptionInjectionHelper.ResetAndWaitAsync): lock released before await inside while loop
        public sealed class SafeAsyncLoopLockBeforeAwait
        {
            private readonly object _lock = new();
            private Task? _pending;

            public async Task ResetAndWaitAsync(int rounds)
            {
                int i = 0;
                while (i++ < rounds)
                {
                    Task? toWait;
                    lock (_lock)
                    {
                        toWait = _pending;
                        _pending = null;
                    }
                    if (toWait != null)
                    {
                        await toWait.ConfigureAwait(false);
                    }
                }
            }
        }

        // Pattern 2 (EF Core VisitExtension): acyclic conditional/switch control flow with non-volatile field read
        public sealed class SafeAcyclicBranching
        {
            private bool _flag;
            public void SetFlag(bool v) => _flag = v;

            public int Evaluate(int kind)
            {
                switch (kind)
                {
                    case 0:
                        if (_flag) return 1;
                        return 2;
                    case 1:
                        return _flag ? 3 : 4;
                    default:
                        return 0;
                }
            }
        }

        // Pattern 3a (OpenTelemetry PeriodicExportingMetricReaderTaskWorker): signaling SemaphoreSlim(0, 1) + TrySetResult
        public sealed class SafeSignalingSemaphoreWithTcs
        {
            private readonly SemaphoreSlim _trigger = new(0, 1);
            private TaskCompletionSource<bool>? _tcs;

            public void Signal() => _trigger.Release();

            public void WorkerLoop(bool stop)
            {
                _trigger.Wait();
                if (stop)
                {
                    _tcs?.TrySetResult(true);
                }
            }
        }

        // Pattern 3b (MassTransit AsyncTestHarness): fresh local TCS inside Lazy<T> factory
        public sealed class SafeLazyLocalTcs
        {
            private readonly Lazy<Task<bool>> _inactivity;

            public SafeLazyLocalTcs()
            {
                _inactivity = new Lazy<Task<bool>>(() =>
                {
                    var tcs = new TaskCompletionSource<bool>();
                    tcs.TrySetResult(true);
                    return tcs.Task;
                });
            }

            public Task<bool> InactivityTask => _inactivity.Value;
        }

        // Pattern 4 (SqlClient ConcurrentQueueSemaphore): non-blocking Wait(0, ct) fast path followed by WaitAsync()
        public sealed class SafeTryWaitFastPath
        {
            private readonly SemaphoreSlim _sem = new(1, 1);

            public Task WaitAsync(CancellationToken ct)
            {
                if (_sem.Wait(0, ct))
                {
                    return Task.CompletedTask;
                }
                return _sem.WaitAsync(ct);
            }

            public void Release() => _sem.Release();
        }

        // Pattern 5a (Orleans/MSBuild/Avalonia/Dapper): non-DCL locked lifecycle init & .cctor init
        public sealed class SafeLifecycleAndCctorInit
        {
            public sealed class Bag { public int Count; public readonly List<int> Items = []; }
            private static readonly object s_gate = new();
            private static Bag? s_bag;
            private readonly object _gate = new();
            private Bag? _state;

            static SafeLifecycleAndCctorInit()
            {
                lock (s_gate)
                {
                    s_bag = new Bag();
                    s_bag.Count = 1;
                    s_bag.Items.Add(1);
                }
            }

            public void BeginBuild()
            {
                lock (_gate)
                {
                    _state = new Bag();
                    _state.Count = 42;
                    _state.Items.Add(42);
                }
            }

            public int ReadCount() => (_state?.Count ?? 0) + (s_bag?.Count ?? 0);
        }

        // Pattern 4b (SqlClient SyncAsyncLock): dual-mode Monitor-vs-SemaphoreSlim wrapper with unknown async flag
        public sealed class SafeDualModeSyncAsyncLock
        {
            private readonly SemaphoreSlim _sem = new(1, 1);

            public void Wait(bool canReleaseFromAnyThread)
            {
                Monitor.Enter(_sem);
                if (canReleaseFromAnyThread || _sem.CurrentCount == 0)
                {
                    _sem.Wait();
                    if (canReleaseFromAnyThread)
                    {
                        Monitor.Exit(_sem);
                    }
                    else
                    {
                        _sem.Release();
                    }
                }
            }

            public void Release()
            {
                if (_sem.CurrentCount == 0) _sem.Release();
                else Monitor.Exit(_sem);
            }

            public void NestedSyncCalls(bool outerAsync)
            {
                Wait(outerAsync);
                try
                {
                    Wait(false);
                    try { _ = 1; }
                    finally { Release(); }
                }
                finally
                {
                    Release();
                }
            }
        }

        // Pattern 5b (LiteDB/Garnet): single-owner startup/recovery overwrite vs Interlocked.Increment
        public sealed class SafeRecoveryCounterReset
        {
            private long _lastTransactionId;

            public void RecoverFromLog(long maxSeenId)
            {
                _lastTransactionId = maxSeenId;
            }

            public long NextTransactionId() => Interlocked.Increment(ref _lastTransactionId);
        }

        // Pattern 6 (Avalonia Gestures/InputElement): internal static class with capturing lambda only called by InputElement
        internal static class SafeInternalGestures
        {
            private static int s_state;
            public static event Action<int>? Tapped;

            static SafeInternalGestures()
            {
                SafePublicInputElement.RegisterHandler(OnPointer);
            }

            private static void OnPointer(int arg)
            {
                int captured = arg;
                Action cb = () =>
                {
                    s_state = captured;
                    Tapped?.Invoke(s_state);
                };
                cb();
            }
        }

        public class SafePublicInputElement
        {
            private static Action<int>? s_handler;
            public static void RegisterHandler(Action<int> handler) => s_handler = handler;

            static SafePublicInputElement()
            {
                SafeInternalGestures.Tapped += x => _ = x;
            }
        }

        // Pattern 7 (dotnet/runtime Regex.Symbolic.BitVector): internal struct with lazy Nullable<int> GetHashCode
        internal struct SafeInternalBitVector
        {
            private readonly ulong[] _blocks;
            private int? _hashcode;

            public SafeInternalBitVector(ulong[] blocks)
            {
                _blocks = blocks;
                _hashcode = null;
            }

            public override int GetHashCode()
            {
                if (_hashcode == null)
                {
                    _hashcode = _blocks?.Length ?? 0;
                }
                return _hashcode.GetValueOrDefault();
            }
        }
        """;

        var findings = CompileAndAnalyze(src, optLevel).Where(f => ConcurrencyRules.Contains(f.Rule)).ToList();
        Assert.True(
            findings.Count == 0,
            $"Expected 0 findings on wild OSS FP patterns ({optLevel}), got {findings.Count}:\n"
                + string.Join("\n", findings.Select(f => $"  [{f.Rule}] {f.Fn}: {f.Message}")));
    }

    [Theory]
    [InlineData(OptimizationLevel.Debug)]
    [InlineData(OptimizationLevel.Release)]
    public void ContinueWithInLoop_PropertyBackedIList_DetectsUnsyncRaceAndAvoidsFalsePositives(OptimizationLevel optLevel)
    {
        const string src = """
        using System;
        using System.Collections.Concurrent;
        using System.Collections.Generic;
        using System.Threading.Tasks;

        public sealed class ChangeSetBag
        {
            private readonly TaskCompletionSource<bool> _done = new();
            public IList<Exception> Exceptions { get; private set; }

            public ChangeSetBag()
            {
                Exceptions = new List<Exception>();
            }
        }

        public static class RestierLikeBatch
        {
            // POSITIVE: loop-spawned ContinueWith mutating shared List<Exception> via IList<Exception> property
            // even when a local TaskCompletionSource is allocated per iteration.
            public static void BuggyContinueWithInLoop(IEnumerable<Func<Task>> items)
            {
                var bag = new ChangeSetBag();
                var tasks = new List<Task>();
                foreach (var item in items)
                {
                    var tcs = new TaskCompletionSource<bool>();
                    var t = item().ContinueWith(prev =>
                    {
                        if (prev.Exception is not null)
                        {
                            bag.Exceptions.Add(prev.Exception);
                            tcs.SetException(prev.Exception);
                        }
                        else
                        {
                            tcs.SetResult(true);
                        }
                        return tcs.Task;
                    });
                    tasks.Add(t);
                }
            }

            // NEGATIVE 1: same pattern protected by a common lock
            public static void SafeLockedContinueWithInLoop(IEnumerable<Func<Task>> items)
            {
                var bag = new ChangeSetBag();
                var gate = new object();
                foreach (var item in items)
                {
                    var tcs = new TaskCompletionSource<bool>();
                    _ = item().ContinueWith(prev =>
                    {
                        if (prev.Exception is not null)
                        {
                            lock (gate)
                            {
                                bag.Exceptions.Add(prev.Exception);
                            }
                            tcs.SetException(prev.Exception);
                        }
                        else
                        {
                            tcs.SetResult(true);
                        }
                    });
                }
            }

            // NEGATIVE 2: single non-loop ContinueWith (only one continuation writer)
            public static void SafeSingleContinueWith(Func<Task> item)
            {
                var bag = new ChangeSetBag();
                _ = item().ContinueWith(prev =>
                {
                    if (prev.Exception is not null)
                    {
                        bag.Exceptions.Add(prev.Exception);
                    }
                });
            }

            // NEGATIVE 3: ConcurrentBag<Exception> in loop-spawned ContinueWith
            public static void SafeConcurrentBagInLoop(IEnumerable<Func<Task>> items)
            {
                var errors = new ConcurrentBag<Exception>();
                foreach (var item in items)
                {
                    _ = item().ContinueWith(prev =>
                    {
                        if (prev.Exception is not null)
                        {
                            errors.Add(prev.Exception);
                        }
                    });
                }
            }
        }
        """;

        var findings = CompileAndAnalyze(src, optLevel)
            .Where(f => f.Rule == IlConcurrencyAnalyzer.RuleUnsyncSharedMutation)
            .ToList();

        Assert.Contains(findings, f => f.Fn.Contains("BuggyContinueWithInLoop", StringComparison.Ordinal));
        Assert.DoesNotContain(findings, f => f.Fn.Contains("SafeLockedContinueWithInLoop", StringComparison.Ordinal));
        Assert.DoesNotContain(findings, f => f.Fn.Contains("SafeSingleContinueWith", StringComparison.Ordinal));
        Assert.DoesNotContain(findings, f => f.Fn.Contains("SafeConcurrentBagInLoop", StringComparison.Ordinal));
    }
}
