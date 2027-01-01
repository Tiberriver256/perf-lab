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
}
