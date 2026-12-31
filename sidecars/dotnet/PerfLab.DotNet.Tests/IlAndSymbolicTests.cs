using PerfLab.DotNet.IlAnalyzers;
using PerfLab.DotNet.Symbolic;
using Xunit;

namespace PerfLab.DotNet.Tests;

public sealed class IlAndSymbolicTests
{
    [Fact]
    public void IlAnalyzer_Detects_LoopBoxing_LoopClosure_And_LoopParamsArray_WithPdbLineNumbers()
    {
        var src = """
        using System;
        using System.Collections.Generic;
        public static class HotIl {
            public static int BoxInLoop(int n) {
                var list = new List<object>();
                for (int i = 0; i < n; i++) {
                    object boxed = i;
                    list.Add(boxed);
                }
                return list.Count;
            }

            public static int ClosureInLoop(int[] items) {
                int sum = 0;
                for (int i = 0; i < items.Length; i++) {
                    int local = items[i];
                    Func<int> fn = () => local + 1;
                    sum += fn();
                }
                return sum;
            }

            public static int ParamsInLoop(int n) {
                int acc = 0;
                for (int i = 0; i < n; i++) {
                    acc += TakeParams("a", "b", "c", "d", "e");
                }
                return acc;
            }

            private static int TakeParams(params string[] values) => values.Length;

            public static int CleanLoop(int[] items) {
                int sum = 0;
                for (int i = 0; i < items.Length; i++) {
                    sum += items[i];
                }
                return sum;
            }
        }
        """;

        var tempDir = Path.Combine(Path.GetTempPath(), $"perflab-il-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var csPath = Path.Combine(tempDir, "HotIl.cs");
            File.WriteAllText(csPath, src);

            var (_, _, peBytes, pdbBytes) = DotNetSymbolicProfiler.CompileAndProfileSource(src, csPath, maxTargets: 0);
            Assert.NotNull(peBytes);
            Assert.NotNull(pdbBytes);

            var dllPath = Path.Combine(tempDir, "HotIl.dll");
            var pdbPath = Path.Combine(tempDir, "HotIl.pdb");
            File.WriteAllBytes(dllPath, peBytes!);
            File.WriteAllBytes(pdbPath, pdbBytes!);

            var findings = IlBytecodeAnalyzer.AnalyzeAssembly(dllPath, tempDir);

            Assert.Contains(findings, f => f.Rule == "il-boxing-in-loop" && f.Fn.Contains("BoxInLoop") && f.File == "HotIl.cs" && f.Line > 1);
            Assert.Contains(findings, f => f.Rule == "il-closure-alloc-in-loop" && f.Fn.Contains("ClosureInLoop"));
            Assert.Contains(findings, f => f.Rule == "il-params-array-in-loop" && f.Fn.Contains("ParamsInLoop"));
            Assert.DoesNotContain(findings, f => f.Fn.Contains("CleanLoop"));
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public void SymbolicProfiler_Detects_QuadraticAlloc_And_Allows_LinearStringBuilder()
    {
        var src = """
        using System.Text;
        public static class ScalingSample {
            public static string QuadraticConcat(int n) {
                string s = "";
                for (int i = 0; i < n; i++) {
                    s += "abcd";
                }
                return s;
            }

            public static string LinearBuilder(int n) {
                var sb = new StringBuilder(n * 4);
                for (int i = 0; i < n; i++) {
                    sb.Append("abcd");
                }
                return sb.ToString();
            }
        }
        """;

        var (findings, targets, _, _) = DotNetSymbolicProfiler.CompileAndProfileSource(src, "ScalingSample.cs");

        Assert.Equal(2, targets.Count);
        var quad = targets.Single(t => t.Fn.EndsWith("QuadraticConcat"));
        var lin = targets.Single(t => t.Fn.EndsWith("LinearBuilder"));

        Assert.True(quad.AllocAlpha >= 1.7, $"Expected quadratic alloc alpha >= 1.7, got {quad.AllocAlpha}");
        Assert.True(lin.AllocAlpha <= 1.25, $"Expected linear alloc alpha <= 1.25, got {lin.AllocAlpha}");

        Assert.Contains(findings, f => f.Rule == "dotnet-symbolic-superlinear-alloc" && f.Fn.EndsWith("QuadraticConcat"));
        Assert.DoesNotContain(findings, f => f.Fn.EndsWith("LinearBuilder"));
    }

    [Fact]
    public void IlAnalyzer_Round6_Detects_StringConcatInLoop_And_InstanceDelegateAllocInLoop()
    {
        var src = """
        using System;
        using System.Collections.Generic;

        public sealed class IlRound6 {
            private readonly int _threshold = 5;
            private bool Matches(int x) => x > _threshold;

            public string ConcatLoop(string[] items) {
                string res = "";
                for (int i = 0; i < items.Length; i++) {
                    res = res + items[i];
                }
                return res;
            }

            public int DelegateLoop(List<int> items) {
                int count = 0;
                for (int i = 0; i < items.Count; i++) {
                    Func<int, bool> pred = Matches;
                    if (pred(items[i])) count++;
                }
                return count;
            }

            public int FormatLoop(int[] items) {
                int total = 0;
                for (int i = 0; i < items.Length; i++) {
                    var s = string.Format("item-{0}", items[i]);
                    total += s.Length;
                }
                return total;
            }
        }
        """;

        var tempDir = Path.Combine(Path.GetTempPath(), $"perflab-il-r6-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var csPath = Path.Combine(tempDir, "IlRound6.cs");
            File.WriteAllText(csPath, src);
            var (_, _, peBytes, pdbBytes) = DotNetSymbolicProfiler.CompileAndProfileSource(src, csPath, maxTargets: 0);
            Assert.NotNull(peBytes);
            Assert.NotNull(pdbBytes);

            var dllPath = Path.Combine(tempDir, "IlRound6.dll");
            File.WriteAllBytes(dllPath, peBytes!);
            File.WriteAllBytes(Path.ChangeExtension(dllPath, ".pdb"), pdbBytes!);

            var findings = IlBytecodeAnalyzer.AnalyzeAssembly(dllPath, tempDir);
            Assert.Contains(findings, f => f.Rule == "il-string-concat-in-loop" && f.Fn.Contains("ConcatLoop"));
            Assert.Contains(findings, f => f.Rule == "il-delegate-alloc-in-loop" && f.Fn.Contains("DelegateLoop"));
            Assert.Contains(findings, f => f.Rule == "il-string-format-in-loop" && f.Fn.Contains("FormatLoop"));
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public void IlAnalyzer_Waves8And9_Detects_Regex_Buffer_AsyncStateMachine_And_Reflection_InLoop()
    {
        var src = """
        using System;
        using System.IO;
        using System.Text;
        using System.Text.RegularExpressions;
        using System.Threading.Tasks;

        public sealed class IlWaves8And9 {
            public int RegexLoop(string[] items) {
                int hits = 0;
                for (int i = 0; i < items.Length; i++) {
                    var rx = new Regex("^a+");
                    if (rx.IsMatch(items[i])) hits++;
                }
                return hits;
            }

            public int BufferLoop(string[] items) {
                int total = 0;
                for (int i = 0; i < items.Length; i++) {
                    var sb = new StringBuilder();
                    sb.Append(items[i]);
                    total += sb.Length;
                }
                return total;
            }

            public int ReflectionLoop(Type[] types) {
                int total = 0;
                for (int i = 0; i < types.Length; i++) {
                    var obj = Activator.CreateInstance(types[i]);
                    if (obj != null) total++;
                }
                return total;
            }

            public Task<int> AsyncLocalFnInLoop(int n) {
                Task<int> last = Task.FromResult(0);
                for (int i = 0; i < n; i++) {
                    async Task<int> Inner(int x) {
                        await Task.Yield();
                        return x + 1;
                    }
                    last = Inner(i);
                }
                return last;
            }
        }
        """;

        var tempDir = Path.Combine(Path.GetTempPath(), $"perflab-il-w89-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var csPath = Path.Combine(tempDir, "IlWaves8And9.cs");
            File.WriteAllText(csPath, src);
            var (_, _, peBytes, pdbBytes) = DotNetSymbolicProfiler.CompileAndProfileSource(src, csPath, maxTargets: 0);
            Assert.NotNull(peBytes);
            Assert.NotNull(pdbBytes);

            var dllPath = Path.Combine(tempDir, "IlWaves8And9.dll");
            File.WriteAllBytes(dllPath, peBytes!);
            File.WriteAllBytes(Path.ChangeExtension(dllPath, ".pdb"), pdbBytes!);

            var findings = IlBytecodeAnalyzer.AnalyzeAssembly(dllPath, tempDir);
            Assert.Contains(findings, f => f.Rule == "il-regex-newobj-in-loop" && f.Fn.Contains("RegexLoop"));
            Assert.Contains(findings, f => f.Rule == "il-stream-or-buffer-newobj-in-loop" && f.Fn.Contains("BufferLoop"));
            Assert.Contains(findings, f => f.Rule == "il-reflection-call-in-loop" && f.Fn.Contains("ReflectionLoop"));
            Assert.Contains(findings, f => f.Rule == "il-async-state-machine-in-loop" && f.Fn.Contains("AsyncLocalFnInLoop"));
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public void IlAnalyzer_Wave14_Detects_StringSplit_CollectionNewobj_And_SyncWaitInAsyncStateMachine()
    {
        var src = """
        using System;
        using System.Collections.Generic;
        using System.Threading;
        using System.Threading.Tasks;

        public sealed class IlWave14 {
            public int SplitLoop(string[] lines) {
                int count = 0;
                for (int i = 0; i < lines.Length; i++) {
                    var parts = lines[i].Split(',');
                    count += parts.Length;
                }
                return count;
            }

            public int CollectionAllocLoop(int n) {
                int sum = 0;
                for (int i = 0; i < n; i++) {
                    var scratch = new List<int>();
                    scratch.Add(i);
                    sum += scratch.Count;
                }
                return sum;
            }

            public async Task<int> BlockingAsyncMethod(Task<int> other) {
                await Task.Yield();
                Thread.Sleep(1);
                return other.Result;
            }

            public async Task<int> CleanAsyncMethod(Task<int> other) {
                await Task.Yield();
                return await other;
            }
        }
        """;

        var tempDir = Path.Combine(Path.GetTempPath(), $"perflab-il-w14-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var csPath = Path.Combine(tempDir, "IlWave14.cs");
            File.WriteAllText(csPath, src);
            var (_, _, peBytes, pdbBytes) = DotNetSymbolicProfiler.CompileAndProfileSource(src, csPath, maxTargets: 0);
            Assert.NotNull(peBytes);
            Assert.NotNull(pdbBytes);

            var dllPath = Path.Combine(tempDir, "IlWave14.dll");
            File.WriteAllBytes(dllPath, peBytes!);
            File.WriteAllBytes(Path.ChangeExtension(dllPath, ".pdb"), pdbBytes!);

            var findings = IlBytecodeAnalyzer.AnalyzeAssembly(dllPath, tempDir);
            Assert.Contains(findings, f => f.Rule == "il-string-split-in-loop" && f.Fn.Contains("SplitLoop"));
            Assert.Contains(findings, f => f.Rule == "il-collection-newobj-in-loop" && f.Fn.Contains("CollectionAllocLoop"));
            Assert.Contains(findings, f => f.Rule == "il-sync-wait-in-async-state-machine" && f.Fn.Contains("BlockingAsyncMethod"));
            Assert.DoesNotContain(findings, f => f.Rule == "il-sync-wait-in-async-state-machine" && f.Fn.Contains("CleanAsyncMethod"));
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public void IlAnalyzer_Wave19_Detects_XmlSerializer_CultureInfo_Stopwatch_And_StringReplace()
    {
        var src = """
        using System;
        using System.Diagnostics;
        using System.Globalization;
        using System.Xml.Serialization;

        public sealed class IlWave19 {
            private static readonly XmlSerializer CachedSerializer = new(typeof(string), new XmlRootAttribute("R"));

            public XmlSerializer LeakingXml() {
                return new XmlSerializer(typeof(string), new XmlRootAttribute("Root"));
            }

            public XmlSerializer CachedXml() {
                return new XmlSerializer(typeof(string), "urn:default");
            }

            public long LoopsBad(string[] items) {
                long total = 0;
                for (int i = 0; i < items.Length; i++) {
                    var sw = Stopwatch.StartNew();
                    var ci = new CultureInfo("en-US");
                    var s = items[i].Replace("foo", "bar");
                    total += sw.ElapsedTicks + ci.LCID + s.Length;
                }
                return total;
            }

            public long LoopsClean(string[] items) {
                long total = 0;
                for (int i = 0; i < items.Length; i++) {
                    var s = items[i].Replace('-', '_');
                    total += s.Length;
                }
                return total + CachedSerializer.GetHashCode();
            }
        }
        """;

        var tempDir = Path.Combine(Path.GetTempPath(), $"perflab-il-w19-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var csPath = Path.Combine(tempDir, "IlWave19.cs");
            File.WriteAllText(csPath, src);
            var (_, _, peBytes, pdbBytes) = DotNetSymbolicProfiler.CompileAndProfileSource(src, csPath, maxTargets: 0);
            Assert.NotNull(peBytes);
            Assert.NotNull(pdbBytes);

            var dllPath = Path.Combine(tempDir, "IlWave19.dll");
            File.WriteAllBytes(dllPath, peBytes!);
            File.WriteAllBytes(Path.ChangeExtension(dllPath, ".pdb"), pdbBytes!);

            var findings = IlBytecodeAnalyzer.AnalyzeAssembly(dllPath, tempDir);
            Assert.Contains(findings, f => f.Rule == "il-xmlserializer-newobj-leak" && f.Fn.Contains("LeakingXml"));
            Assert.DoesNotContain(findings, f => f.Rule == "il-xmlserializer-newobj-leak" && f.Fn.Contains("CachedXml"));
            Assert.DoesNotContain(findings, f => f.Rule == "il-xmlserializer-newobj-leak" && f.Fn.Contains(".cctor"));
            Assert.Contains(findings, f => f.Rule == "il-cultureinfo-newobj-in-loop" && f.Fn.Contains("LoopsBad"));
            Assert.Contains(findings, f => f.Rule == "il-stopwatch-startnew-in-loop" && f.Fn.Contains("LoopsBad"));
            Assert.Contains(findings, f => f.Rule == "il-string-replace-string-in-loop" && f.Fn.Contains("LoopsBad"));
            Assert.DoesNotContain(findings, f => f.Rule == "il-string-replace-string-in-loop" && f.Fn.Contains("LoopsClean"));
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public void IlAnalyzer_Wave20_Detects_Encoding_ValueTaskAsTask_JsonOptions_And_StreamCopyToInAsync()
    {
        var src = """
        using System;
        using System.IO;
        using System.Text;
        using System.Text.Json;
        using System.Threading.Tasks;

        public sealed class IlWave20 {
            public int LoopsBad(int n, ValueTask<int> vt) {
                int sum = 0;
                for (int i = 0; i < n; i++) {
                    var enc = new UTF8Encoding(false);
                    var opts = new JsonSerializerOptions();
                    var task = vt.AsTask();
                    sum += enc.CodePage + opts.MaxDepth + task.Id;
                }
                return sum;
            }

            public async Task SyncCopyInAsync(Stream srcStream, Stream dstStream) {
                await Task.Yield();
                srcStream.CopyTo(dstStream);
            }

            public async Task CleanCopyInAsync(Stream srcStream, Stream dstStream) {
                await Task.Yield();
                await srcStream.CopyToAsync(dstStream);
            }
        }
        """;

        var tempDir = Path.Combine(Path.GetTempPath(), $"perflab-il-w20-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var csPath = Path.Combine(tempDir, "IlWave20.cs");
            File.WriteAllText(csPath, src);
            var (_, _, peBytes, pdbBytes) = DotNetSymbolicProfiler.CompileAndProfileSource(src, csPath, maxTargets: 0);
            Assert.NotNull(peBytes);
            Assert.NotNull(pdbBytes);

            var dllPath = Path.Combine(tempDir, "IlWave20.dll");
            File.WriteAllBytes(dllPath, peBytes!);
            File.WriteAllBytes(Path.ChangeExtension(dllPath, ".pdb"), pdbBytes!);

            var findings = IlBytecodeAnalyzer.AnalyzeAssembly(dllPath, tempDir);
            Assert.Contains(findings, f => f.Rule == "il-encoding-newobj-in-loop" && f.Fn.Contains("LoopsBad"));
            Assert.Contains(findings, f => f.Rule == "il-json-serializer-options-newobj" && f.Fn.Contains("LoopsBad"));
            Assert.Contains(findings, f => f.Rule == "il-valuetask-astask-in-loop" && f.Fn.Contains("LoopsBad"));
            Assert.Contains(findings, f => f.Rule == "il-stream-copyto-in-async-state-machine" && f.Fn.Contains("SyncCopyInAsync"));
            Assert.DoesNotContain(findings, f => f.Rule == "il-stream-copyto-in-async-state-machine" && f.Fn.Contains("CleanCopyInAsync"));
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }
}


