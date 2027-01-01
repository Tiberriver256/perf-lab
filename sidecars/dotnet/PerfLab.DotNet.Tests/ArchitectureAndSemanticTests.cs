using System.Collections.Immutable;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.Diagnostics;
using PerfLab.DotNet.Analyzer;
using PerfLab.DotNet.Analyzers;
using PerfLab.DotNet.IlAnalyzers;
using PerfLab.DotNet.Symbolic;
using Xunit;

namespace PerfLab.DotNet.Tests;

public class ArchitectureAndSemanticTests
{
    [Fact]
    public void RuleCatalog_ContainsAllRegisteredRules_AndSerializesViaSourceGenContext()
    {
        Assert.Equal(206, RuleCatalog.All.Count);
        Assert.Equal(206, RuleCatalog.ById.Count);
        Assert.Equal(174, RuleCatalog.All.Count(r => r.Tool == RoslynSyntaxAnalyzer.ToolId));
        Assert.Equal(30, RuleCatalog.All.Count(r => r.Tool == IlBytecodeAnalyzer.ToolId));
        Assert.Equal(2, RuleCatalog.All.Count(r => r.Tool == DotNetSymbolicProfiler.ToolId));
        Assert.Equal(100, new PerfLabDiagnosticAnalyzer().SupportedDiagnostics.Length);

        var json = JsonSerializer.Serialize(RuleCatalog.All.ToList(), PerfLabJsonContext.Default.ListRuleDescriptor);
        var roundTrip = JsonSerializer.Deserialize(json, PerfLabJsonContext.Default.ListRuleDescriptor);
        Assert.NotNull(roundTrip);
        Assert.Equal(206, roundTrip!.Count);
    }

    [Fact]
    public void SuppressionMap_RespectsInlineIgnore_DisableNextLine_AndPragmaDisableRestore()
    {
        var code = """
        using System;
        using System.Text;
        using System.Threading.Tasks;

        public class SuppressedSample {
            public string Run(string[] parts) {
                var sb = new StringBuilder();
                // perf-lab-disable-next-line cs-stringbuilder-append-concat
                sb.Append(parts[0] + "!");
                var a = new int[0]; // perf-lab-ignore cs-new-empty-array

        #pragma warning disable cs-tcs-sync-continuations
                var tcs1 = new TaskCompletionSource<int>();
        #pragma warning restore cs-tcs-sync-continuations

                // Unsuppressed finding must still fire!
                var tcs2 = new TaskCompletionSource<int>();
                return sb.ToString() + a.Length + tcs1.Task.Id + tcs2.Task.Id;
            }
        }
        """;

        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(code, "SuppressedSample.cs");
        Assert.DoesNotContain(hits, h => h.Rule == "cs-stringbuilder-append-concat");
        Assert.DoesNotContain(hits, h => h.Rule == "cs-new-empty-array");
        var tcsHits = hits.Where(h => h.Rule == "cs-tcs-sync-continuations").ToList();
        Assert.Single(tcsHits);
        Assert.Equal(17, tcsHits[0].Line);
    }

    [Fact]
    public void CliApplication_ParseArgs_ParsesAllFlagsCorrectly()
    {
        var opts = CliApplication.ParseArgs(
            ["scan", "/repo/path", "--include", "src,lib", "--only", "dotnet-roslyn,dotnet-il", "--skip", "dotnet-symbolic", "--assembly", "a.dll", "--symbolic-max", "25", "--symbolic-timeout", "8000", "--verbose", "--list-rules"],
            out var showVersion,
            out var showList,
            out var showRules,
            out var showHelp);

        Assert.False(showVersion);
        Assert.False(showList);
        Assert.True(showRules);
        Assert.False(showHelp);
        Assert.Equal("/repo/path", opts.RootDir);
        Assert.Equal(["src", "lib"], opts.Include);
        Assert.Contains("dotnet-roslyn", opts.Only);
        Assert.Contains("dotnet-il", opts.Only);
        Assert.Contains("dotnet-symbolic", opts.Skip);
        Assert.Equal(["a.dll"], opts.Assemblies);
        Assert.Equal(25, opts.SymbolicMaxTargets);
        Assert.Equal(8000, opts.SymbolicTimeoutMs);
        Assert.True(opts.Verbose);
    }

    [Fact]
    public void RoslynSyntaxAnalyzer_HandlesMalformedCSharpWithoutThrowing()
    {
        var broken = "public class Broken { void M( { if (true) var x = ; }";
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(broken, "Broken.cs");
        Assert.NotNull(hits);
    }

    [Fact]
    public void DotNetSymbolicProfiler_IsolatedChildWorker_ProfilesCompiledAssemblySafely()
    {
        var src = """
        public static class IsolatedTarget {
            public static string QuadraticConcat(int n) {
                string s = "";
                for (int i = 0; i < n; i++) s += "x";
                return s;
            }
        }
        """;

        var tempDir = Path.Combine(Path.GetTempPath(), $"perflab-worker-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            var csPath = Path.Combine(tempDir, "IsolatedTarget.cs");
            File.WriteAllText(csPath, src);
            var (_, _, peBytes, pdbBytes) = DotNetSymbolicProfiler.CompileAndProfileSource(src, csPath, maxTargets: 0);
            Assert.NotNull(peBytes);

            var dllPath = Path.Combine(tempDir, "IsolatedTarget.dll");
            File.WriteAllBytes(dllPath, peBytes!);
            if (pdbBytes != null) File.WriteAllBytes(Path.ChangeExtension(dllPath, ".pdb"), pdbBytes);

            // Runs in a real isolated child `dotnet perf-lab-dotnet.dll --symbolic-worker` process!
            var (findings, targets) = DotNetSymbolicProfiler.ProfileAssembly(dllPath, tempDir, maxTargets: 10, timeoutMs: 15000);
            Assert.NotEmpty(targets);
            Assert.Contains(findings, f => f.Rule == "dotnet-symbolic-superlinear-alloc" && f.Fn.Contains("QuadraticConcat"));
        }
        finally
        {
            Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_DetectsThroughVarAndTypeAliases_WithZeroFalsePositives()
    {
        var bad = """
        using System;
        using System.Collections.Concurrent;
        using System.Collections.Generic;
        using System.Globalization;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Text.Json;
        using System.Text.RegularExpressions;
        using System.Threading.Tasks;
        using MyCache = System.Collections.Concurrent.ConcurrentDictionary<string, int>;
        using MyList = System.Collections.Generic.List<string>;

        public class SemanticBad {
            private static MyCache GetCache() => new();
            private static MyList GetList() => new();
            private static StringBuilder GetOut() => new();

            public async Task<int> RunAsync(string[] items, IServiceProvider provider) {
                // Hidden behind `var` + type alias + helper return type (syntax-only cannot see these!)
                var c = GetCache();
                var empty = c.Count == 0;
                var tcs = new TaskCompletionSource<int>();
                var opts = new JsonSerializerOptions();
                var output = GetOut();
                output.Append(items[0] + ":");
                output.Append(items.Length.ToString("D", CultureInfo.InvariantCulture));
                var parts = items[0].Split(',').ToArray();
                var txt = File.ReadAllText("a.txt");

                var hiddenList = GetList();
                int hits = 0;
                foreach (var item in items) {
                    if (hiddenList.Contains(item)) hits++;
                    var bytes = Encoding.UTF8.GetBytes(item);
                    using var ms = new MemoryStream();
                    _ = Regex.IsMatch(item, "^a+$");
                    _ = provider.GetService(typeof(string));
                    hits += bytes.Length + (int)ms.Length + DateTime.Now.Second;
                }
                return hits + (empty ? 1 : 0) + tcs.Task.Id + opts.MaxDepth + parts.Length + txt.Length;
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet(StringComparer.Ordinal);
        Assert.Contains("PLAB001", ids);
        Assert.Contains("PLAB002", ids);
        Assert.Contains("PLAB003", ids);
        Assert.Contains("PLAB004", ids);
        Assert.Contains("PLAB005", ids);
        Assert.Contains("PLAB006", ids);
        Assert.Contains("PLAB007", ids);
        Assert.Contains("PLAB008", ids);
        Assert.Contains("PLAB009", ids);
        Assert.Contains("PLAB010", ids);
        Assert.Contains("PLAB011", ids);
        Assert.Contains("PLAB012", ids);

        var good = """
        using System;
        using System.Collections.Concurrent;
        using System.Collections.Generic;
        using System.Globalization;
        using System.IO;
        using System.Text;
        using System.Text.Json;
        using System.Text.RegularExpressions;
        using System.Threading.Tasks;

        public class SemanticGood {
            private static readonly JsonSerializerOptions SharedOpts = new();
            private static readonly Regex Pattern = new("^a+$", RegexOptions.Compiled);

            public async Task<int> RunAsync(string[] items, HashSet<string> set, IServiceProvider provider) {
                var c = new ConcurrentDictionary<string, int>();
                var empty = c.IsEmpty;
                var tcs = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
                var output = new StringBuilder();
                output.Append(items[0]).Append(':');
                output.Append(CultureInfo.InvariantCulture, $"{items.Length:D}");
                var parts = items[0].Split(',');
                var txt = await File.ReadAllTextAsync("a.txt");
                var svc = provider.GetService(typeof(string));
                using var ms = new MemoryStream();
                Span<byte> buf = stackalloc byte[128];
                var now = DateTime.UtcNow;

                int hits = 0;
                foreach (var item in items) {
                    if (set.Contains(item)) hits++;
                    hits += Encoding.UTF8.GetBytes(item, buf);
                    ms.SetLength(0);
                    _ = Pattern.IsMatch(item);
                }
                return hits + (empty ? 1 : 0) + tcs.Task.Id + SharedOpts.MaxDepth + parts.Length + txt.Length + now.Second + (svc != null ? 1 : 0);
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Wave4Rules_PLAB013_Through_PLAB018()
    {
        var bad = """
        using System;
        using System.Globalization;
        using System.Linq;
        using System.Text;
        using System.Threading;
        using System.Threading.Tasks;

        public class Wave4SemanticBad
        {
            public async Task<string> RunAsync(string[] items, Type[] types)
            {
                await Task.Yield();
                Thread.Sleep(10);
                var price = 42m.ToString("C", new CultureInfo("en-US"));
                var first = items.OrderBy(x => x.Length).FirstOrDefault();
                var joined = string.Join(",", items.Select(x => x).ToArray());
                foreach (var t in types)
                {
                    var obj = Activator.CreateInstance(t);
                    var sb = new StringBuilder();
                    sb.Append(obj?.ToString());
                }
                return price + first + joined;
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        Assert.Contains("PLAB013", ids);
        Assert.Contains("PLAB014", ids);
        Assert.Contains("PLAB015", ids);
        Assert.Contains("PLAB016", ids);
        Assert.Contains("PLAB017", ids);
        Assert.Contains("PLAB018", ids);

        var good = """
        using System;
        using System.Globalization;
        using System.Linq;
        using System.Text;
        using System.Threading.Tasks;

        public class Wave4SemanticGood
        {
            public async Task<string> RunAsync(string[] items)
            {
                await Task.Delay(10);
                var price = 42m.ToString("C", CultureInfo.GetCultureInfo("en-US"));
                var first = items.MinBy(x => x.Length);
                var joined = string.Join(",", items.Select(x => x));
                var sb = new StringBuilder();
                foreach (var item in items)
                {
                    sb.Clear();
                    sb.Append(item);
                }
                return price + first + joined + sb.ToString();
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Wave5Rules_PLAB019_Through_PLAB024()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;

        public class Wave5SemanticBad
        {
            public async Task<string> RunAsync(byte[] bytes, HashSet<string> set, Dictionary<string, int> dict, StreamReader reader, IEnumerable<int> seq)
            {
                var hex = BitConverter.ToString(bytes).Replace("-", "");
                var t = await Task.Run(async () => await Task.FromResult(1));
                if (!set.Contains("a"))
                {
                    set.Add("a");
                }
                if (dict.ContainsKey("a"))
                {
                    dict.Remove("a");
                }
                var body = reader.ReadToEnd();
                var n = seq.ToArray().Length + seq.ToList().Count;
                return hex + t + body + n;
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        Assert.Contains("PLAB019", ids);
        Assert.Contains("PLAB020", ids);
        Assert.Contains("PLAB021", ids);
        Assert.Contains("PLAB022", ids);
        Assert.Contains("PLAB023", ids);
        Assert.Contains("PLAB024", ids);

        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;

        public class Wave5SemanticGood
        {
            public async Task<string> RunAsync(byte[] bytes, HashSet<string> set, Dictionary<string, int> dict, StreamReader reader, IEnumerable<int> seq)
            {
                var hex = Convert.ToHexString(bytes);
                var t = await Task.Run(() => Task.FromResult(1));
                if (set.Add("a")) { }
                dict.Remove("a");
                using var sr = new StringReader("hello");
                var mem = sr.ReadToEnd();
                var body = await reader.ReadToEndAsync();
                var n = seq.Count();
                return hex + t + mem + body + n;
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Waves6And7_PLAB025_Through_PLAB030()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Linq.Expressions;
        using System.Text.RegularExpressions;

        public class Waves6And7SemanticBad
        {
            public string Run(IEnumerable<string> items, Expression<Func<string, bool>> pred)
            {
                var r = new Random().Next();
                var sorted = items.OrderBy(x => x.Length).OrderBy(x => x);
                sorted.ToList().ForEach(x => Console.WriteLine(x));
                var joined = string.Concat(items.ToArray());
                var replaced = Regex.Replace(joined, "plain", "other");
                var matches = 0;
                foreach (var item in items)
                {
                    if (pred.Compile()(item)) matches++;
                }
                return replaced + r + matches;
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        Assert.Contains("PLAB025", ids);
        Assert.Contains("PLAB026", ids);
        Assert.Contains("PLAB027", ids);
        Assert.Contains("PLAB028", ids);
        Assert.Contains("PLAB029", ids);
        Assert.Contains("PLAB030", ids);

        var good = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Linq.Expressions;
        using System.Text.RegularExpressions;

        public class Waves6And7SemanticGood
        {
            private readonly Random _seeded = new Random();

            public string Run(IEnumerable<string> items, Expression<Func<string, bool>> pred)
            {
                var r = Random.Shared.Next() + _seeded.Next();
                var sorted = items.OrderBy(x => x.Length).ThenBy(x => x);
                foreach (var x in sorted) Console.WriteLine(x);
                var joined = string.Concat(items);
                var replaced = Regex.Replace(joined, @"\d+", "0");
                var fn = pred.Compile();
                var matches = 0;
                foreach (var item in items)
                {
                    if (fn(item)) matches++;
                }
                return replaced + r + matches;
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Waves8And9_PLAB031_Through_PLAB036()
    {
        var bad = """
        using System;
        using System.Linq;
        using System.Threading;
        using System.Threading.Tasks;

        public class Waves8And9SemanticBad
        {
            public async void BadAsyncVoid()
            {
                await Task.Yield();
            }

            public string Run(DayOfWeek[] days)
            {
                var empty = Enumerable.Empty<int>().ToArray();
                GC.Collect();
                var formatted = string.Format("len={0}", empty.Length.ToString());
                string last = "";
                foreach (var d in days)
                {
                    var t = new Thread(() => { });
                    last = d.ToString().ToLowerInvariant() + t.ManagedThreadId;
                }
                return formatted + last;
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        Assert.Contains("PLAB031", ids);
        Assert.Contains("PLAB032", ids);
        Assert.Contains("PLAB033", ids);
        Assert.Contains("PLAB034", ids);
        Assert.Contains("PLAB035", ids);
        Assert.Contains("PLAB036", ids);

        var good = """
        using System;
        using System.Threading.Tasks;

        public class Waves8And9SemanticGood
        {
            public async void Button_Click(object? sender, EventArgs e)
            {
                await Task.Yield();
            }

            public void TrimMemory()
            {
                GC.Collect();
            }

            public string Run(int count)
            {
                var empty = Array.Empty<int>();
                return $"len={empty.Length + count}";
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Waves10To12_PLAB037_Through_PLAB042()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Threading.Tasks;

        public class Waves10To12SemanticBad
        {
            public async Task<string> RunAsync(List<int> xs, List<int> ys)
            {
                var filtered = xs.Where(x => x > 0).Where(x => x < 10);
                using var ms = new MemoryStream();
                var text = Encoding.UTF8.GetString(ms.ToArray());
                var diff = xs.Except(ys).Any();
                await Task.Delay(TimeSpan.Zero);
                var nested = xs.Any(x => ys.Any(y => y == x));
                int found = 0;
                foreach (var x in xs)
                {
                    if (ys.Exists(y => y == x)) found++;
                }
                return text + diff + nested + found + filtered.Count();
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        Assert.Contains("PLAB037", ids);
        Assert.Contains("PLAB038", ids);
        Assert.Contains("PLAB039", ids);
        Assert.Contains("PLAB040", ids);
        Assert.Contains("PLAB041", ids);
        Assert.Contains("PLAB042", ids);

        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Threading.Tasks;

        public class Waves10To12SemanticGood
        {
            public async Task<string> RunAsync(List<int> xs, HashSet<int> set)
            {
                var filtered = xs.Where(x => x > 0 && x < 10);
                using var ms = new MemoryStream();
                var text = ms.TryGetBuffer(out var seg) ? Encoding.UTF8.GetString(seg) : string.Empty;
                await Task.CompletedTask;
                var nested = set.Overlaps(xs);
                int found = 0;
                foreach (var x in xs)
                {
                    if (set.Contains(x)) found++;
                }
                return text + nested + found + filtered.Count();
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Wave13_PLAB043_Through_PLAB048()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.Diagnostics;
        using System.Linq;

        public interface ISimpleLogger
        {
            void LogInformation(string message, params object[] args);
        }

        public class Wave13SemanticBad
        {
            public string Run(ISimpleLogger logger, IEnumerable<int> xs, string csv)
            {
                logger.LogInformation($"Items: {csv}");
                var id = Guid.NewGuid().ToString().Replace("-", "");
                var parts = csv.Split(new[] { ',', ';' });
                var doubled = xs.Where(x => x > 0).ToList().ToArray();
                var filled = Enumerable.Repeat((byte)0, 16).ToArray();
                long ticks = 0;
                for (int i = 0; i < 5; i++)
                {
                    var sw = Stopwatch.StartNew();
                    ticks += sw.ElapsedTicks;
                }
                return id + parts.Length + doubled.Length + filled.Length + ticks;
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        Assert.Contains("PLAB043", ids);
        Assert.Contains("PLAB044", ids);
        Assert.Contains("PLAB045", ids);
        Assert.Contains("PLAB046", ids);
        Assert.Contains("PLAB047", ids);
        Assert.Contains("PLAB048", ids);

        var good = """
        using System;
        using System.Collections.Generic;
        using System.Diagnostics;
        using System.Linq;

        public interface ISimpleLogger
        {
            void LogInformation(string message, params object[] args);
        }

        public class Wave13SemanticGood
        {
            private static readonly char[] Seps = [',', ';'];

            public string Run(ISimpleLogger logger, IEnumerable<int> xs, string csv)
            {
                logger.LogInformation("Items: {Csv}", csv);
                var id = Guid.NewGuid().ToString("N");
                var parts = csv.Split(Seps);
                var single = xs.Where(x => x > 0).ToArray();
                var filled = new byte[16];
                double ms = 0;
                for (int i = 0; i < 5; i++)
                {
                    var start = Stopwatch.GetTimestamp();
                    ms += Stopwatch.GetElapsedTime(start).TotalMilliseconds;
                }
                return id + parts.Length + single.Length + filled.Length + ms;
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Wave14_PLAB049_Through_PLAB054()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Threading.Tasks;

        public class Wave14SemanticBad
        {
            public string Run(List<int> xs, List<string> rows, ReadOnlySpan<byte> span, string s)
            {
                var c = xs.OrderBy(x => x).Count();
                using var ms = new MemoryStream();
                var b64 = Convert.ToBase64String(ms.ToArray());
                var decoded = Encoding.UTF8.GetString(span.ToArray());
                var empty = string.IsNullOrEmpty(s.Trim());
                int found = 0;
                for (int i = 0; i < xs.Count; i++)
                {
                    var t = Task.FromResult(true);
                    if (rows.FirstOrDefault(r => r.Length == xs[i]) != null && t.IsCompleted) found++;
                }
                return $"{c}:{b64}:{decoded}:{empty}:{found}";
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        Assert.Contains("PLAB049", ids);
        Assert.Contains("PLAB050", ids);
        Assert.Contains("PLAB051", ids);
        Assert.Contains("PLAB052", ids);
        Assert.Contains("PLAB053", ids);
        Assert.Contains("PLAB054", ids);

        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Threading.Tasks;

        public class Wave14SemanticGood
        {
            private static readonly Task<bool> TrueTask = Task.FromResult(true);

            public string Run(List<int> xs, Dictionary<int, string> byLen, ReadOnlySpan<byte> span, string s)
            {
                var c = xs.Count;
                using var ms = new MemoryStream();
                var b64 = ms.TryGetBuffer(out var seg) ? Convert.ToBase64String(seg.AsSpan()) : string.Empty;
                var decoded = Encoding.UTF8.GetString(span);
                var empty = string.IsNullOrWhiteSpace(s);
                int found = 0;
                for (int i = 0; i < xs.Count; i++)
                {
                    if (byLen.ContainsKey(xs[i]) && TrueTask.IsCompleted) found++;
                }
                return $"{c}:{b64}:{decoded}:{empty}:{found}";
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Wave15_PLAB055_Through_PLAB060()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Threading.Tasks;
        using System.Xml.Serialization;

        public class Wave15SemanticBad
        {
            public async Task<string> RunAsync(string[] lines, IEnumerable<Task> tasks)
            {
                var xs = new XmlSerializer(typeof(string), new XmlRootAttribute("R"));
                var count = lines.Select(l => l.Length).Count();
                var uniq = lines.Distinct().ToHashSet();
                var copy = lines[0].Substring(0);
                int hits = 0;
                foreach (var line in lines)
                {
                    if (line.IndexOf(",") >= 0) hits++;
                }
                await Task.WhenAll(tasks.ToList());
                return $"{xs}:{count}:{uniq.Count}:{copy}:{hits}";
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        Assert.Contains("PLAB055", ids);
        Assert.Contains("PLAB056", ids);
        Assert.Contains("PLAB057", ids);
        Assert.Contains("PLAB058", ids);
        Assert.Contains("PLAB059", ids);
        Assert.Contains("PLAB060", ids);

        var good = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Threading.Tasks;
        using System.Xml.Serialization;

        public class Wave15SemanticGood
        {
            private static readonly XmlSerializer Cached = new(typeof(string), new XmlRootAttribute("R"));

            public async Task<string> RunAsync(string[] lines, IEnumerable<Task> tasks)
            {
                var cachedNs = new XmlSerializer(typeof(string), "urn:default");
                var count = lines.Length;
                var uniq = lines.ToHashSet();
                int hits = 0;
                foreach (var line in lines)
                {
                    if (line.IndexOf(',') >= 0) hits++;
                }
                await Task.WhenAll(tasks);
                return $"{Cached}:{cachedNs}:{count}:{uniq.Count}:{hits}";
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Wave16_PLAB061_Through_PLAB066()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;

        public class Wave16SemanticBad
        {
            public string? SyncFirstLine(string path) => File.ReadAllLines(path).FirstOrDefault();

            public async Task<int> RunAsync(IEnumerable<int> xs, FileStream fs, byte[] buf, string csv)
            {
                await Task.Yield();
                var appended = xs.Concat(new[] { 99 });
                var n = fs.Read(buf, 0, buf.Length);
                var any = xs.Where(x => x > 0).ToList().Any();
                var segs = csv.Split(',').Length;
                var list = new List<int>();
                list.AddRange(xs.Where(x => x > 0).ToList());
                return n + segs + list.Count + (any ? 1 : 0) + appended.Count();
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        Assert.Contains("PLAB061", ids);
        Assert.Contains("PLAB062", ids);
        Assert.Contains("PLAB063", ids);
        Assert.Contains("PLAB064", ids);
        Assert.Contains("PLAB065", ids);
        Assert.Contains("PLAB066", ids);

        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;

        public class Wave16SemanticGood
        {
            public string? SyncFirstLine(string path) => File.ReadLines(path).FirstOrDefault();

            public async Task<int> RunAsync(IEnumerable<int> xs, FileStream fs, MemoryStream ms, byte[] buf, string csv)
            {
                var appended = xs.Append(99);
                var n = await fs.ReadAsync(buf, 0, buf.Length) + ms.Read(buf, 0, buf.Length);
                var any = xs.Any(x => x > 0);
                var segs = csv.AsSpan().Count(',') + 1;
                var list = new List<int>();
                list.AddRange(xs.Where(x => x > 0));
                return n + segs + list.Count + (any ? 1 : 0) + appended.Count();
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Wave17_PLAB067_Through_PLAB072()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Text.RegularExpressions;

        public class Wave17SemanticBad
        {
            private static readonly Regex Digits = new(@"\d+");

            public int Run(IEnumerable<int> xs, string text)
            {
                var list = new List<int>();
                var arr = Array.Empty<int>();
                for (int i = 0; i < 5; i++)
                {
                    list.Insert(0, i);
                    Array.Resize(ref arr, arr.Length + 1);
                }
                while (list.Count > 0)
                {
                    list.RemoveAt(0);
                }
                var cnt = Digits.Matches(text).Count;
                var any = Digits.Matches(text).Any();
                var rev = xs.Reverse().Count();
                return cnt + rev + arr.Length + (any ? 1 : 0);
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        Assert.Contains("PLAB067", ids);
        Assert.Contains("PLAB068", ids);
        Assert.Contains("PLAB069", ids);
        Assert.Contains("PLAB070", ids);
        Assert.Contains("PLAB071", ids);
        Assert.Contains("PLAB072", ids);

        var good = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Text.RegularExpressions;

        public class Wave17SemanticGood
        {
            private static readonly Regex Digits = new(@"\d+");

            public int Run(IEnumerable<int> xs, string text)
            {
                var list = new List<int>(5);
                var queue = new Queue<int>();
                for (int i = 0; i < 5; i++)
                {
                    list.Add(i);
                    queue.Enqueue(i);
                }
                list.Reverse();
                while (queue.Count > 0)
                {
                    _ = queue.Dequeue();
                }
                var cnt = Digits.Count(text);
                var any = Digits.IsMatch(text);
                var direct = xs.Count();
                return cnt + direct + list.Count + (any ? 1 : 0);
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Wave18_PLAB073_Through_PLAB078()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;

        public class Wave18SemanticBad
        {
            public string Run(string dir, string text, IEnumerable<int> xs, MemoryStream ms)
            {
                var sb = new StringBuilder();
                foreach (var f in Directory.GetFiles(dir))
                {
                    sb.Append(f.Substring(1, 2));
                }
                var starts = text.IndexOf("http", StringComparison.Ordinal) == 0;
                string acc = text;
                for (int i = 0; i < 3; i++)
                {
                    acc = acc.Replace("-", "_");
                }
                var has = xs.Where(x => x > 0).ToList().Contains(5);
                var bytes = ms.ToArray().Length;
                return $"{sb}:{starts}:{acc}:{has}:{bytes}";
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        Assert.Contains("PLAB073", ids);
        Assert.Contains("PLAB074", ids);
        Assert.Contains("PLAB075", ids);
        Assert.Contains("PLAB076", ids);
        Assert.Contains("PLAB077", ids);
        Assert.Contains("PLAB078", ids);

        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;

        public class Wave18SemanticGood
        {
            public string Run(string dir, string text, IEnumerable<int> xs, MemoryStream ms)
            {
                var sb = new StringBuilder();
                foreach (var f in Directory.EnumerateFiles(dir))
                {
                    sb.Append(f.AsSpan(1, 2));
                }
                var starts = text.StartsWith("http", StringComparison.Ordinal);
                string acc = text;
                for (int i = 0; i < 3; i++)
                {
                    acc = acc.Replace('-', '_');
                }
                var has = xs.Where(x => x > 0).Contains(5);
                var bytes = (int)ms.Length;
                return $"{sb}:{starts}:{acc}:{has}:{bytes}";
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Wave19_PLAB079_Through_PLAB084()
    {
        var bad = """
        using System;
        using System.Collections;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;

        public class Wave19SemanticBad
        {
            public string Run(Dictionary<string, int> map, IEnumerable<int> xs, string path, string text)
            {
                if (!map.ContainsKey("k"))
                {
                    map.Add("k", 1);
                }
                var arr = new ArrayList();
                var projected = xs.Select(x => x + 1).Select(x => x * 2);
                var task = Task.Factory.StartNew(async () => await Task.Yield());
                var lines = File.ReadAllText(path).Split('\n');
                var has = text.Substring(1).StartsWith("ab", StringComparison.Ordinal);
                return $"{arr.Count}:{projected.Count()}:{task.Id}:{lines.Length}:{has}";
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        Assert.Contains("PLAB079", ids);
        Assert.Contains("PLAB080", ids);
        Assert.Contains("PLAB081", ids);
        Assert.Contains("PLAB082", ids);
        Assert.Contains("PLAB083", ids);
        Assert.Contains("PLAB084", ids);

        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;

        public class Wave19SemanticGood
        {
            public async Task<string> RunAsync(Dictionary<string, int> map, IEnumerable<int> xs, string path, string text)
            {
                map.TryAdd("k", 1);
                var list = new List<int>();
                var projected = xs.Select(x => (x + 1) * 2);
                await Task.Run(async () => await Task.Yield());
                await Task.Factory.StartNew(async () => await Task.Yield()).Unwrap();
                var first = File.ReadLines(path).FirstOrDefault();
                var has = text.AsSpan(1).StartsWith("ab", StringComparison.Ordinal);
                return $"{list.Count}:{projected.Count()}:{first}:{has}";
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    [Fact]
    public async Task SemanticDiagnosticAnalyzer_Wave20_PLAB085_Through_PLAB100()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Text.Json;
        using System.Text.RegularExpressions;
        using System.Threading.Tasks;
        using System.Xml;

        public class Wave20SemanticBad
        {
            public async Task<string> RunAsync(
                List<int> list,
                Dictionary<string, int> dict,
                ValueTask<int> vt,
                FileStream fs,
                MemoryStream ms,
                StreamWriter sw,
                string[] items,
                string text,
                Task singleTask)
            {
                var plainHit = Regex.IsMatch(text, "hello");
                int sum = 0;
                for (int i = 0; i < items.Length; i++)
                {
                    var t = vt.AsTask();
                    var s1 = list.Count(x => x == i);
                    var l1 = list.LastOrDefault(x => x == i);
                    var enc = new UTF8Encoding(false);
                    using var xw = XmlWriter.Create(ms);
                    using var jw = new Utf8JsonWriter(ms);
                    var j = string.Join(",", items);
                    sw.Flush();
                    fs.WriteByte((byte)i);
                    sum += t.Id + s1 + l1 + enc.CodePage + j.Length;
                }

                foreach (var key in dict.Keys)
                {
                    sum += dict[key];
                }

                var rev = list.OrderBy(x => x).Reverse().ToList();
                var anyDist = list.Distinct().Any();
                var spanLen = list.ToArray().AsSpan().Length;
                await Task.WhenAll(new[] { singleTask });
                var one = list.Take(1).FirstOrDefault();
                var empty = new int[0];

                return $"{plainHit}:{sum}:{rev.Count}:{anyDist}:{spanLen}:{one}:{empty.Length}";
            }
        }
        """;

        var badDiags = await RunSemanticAnalyzerAsync(bad);
        var ids = badDiags.Select(d => d.Id).ToHashSet();
        for (int n = 85; n <= 100; n++)
        {
            Assert.Contains($"PLAB{n:D3}", ids);
        }

        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Runtime.InteropServices;
        using System.Text;
        using System.Text.Json;
        using System.Text.RegularExpressions;
        using System.Threading.Tasks;
        using System.Xml;

        public class Wave20SemanticGood
        {
            public async Task<string> RunAsync(
                List<int> list,
                Dictionary<string, int> dict,
                ValueTask<int> vt,
                FileStream fs,
                MemoryStream ms,
                StreamWriter sw,
                string[] items,
                string text,
                Task t1,
                Task t2)
            {
                var regexHit = Regex.IsMatch(text, @"\d+");
                var plainHit = text.Contains("hello", StringComparison.Ordinal);
                using var xw = XmlWriter.Create(ms);
                using var jw = new Utf8JsonWriter(ms);
                int sum = 0;
                for (int i = 0; i < items.Length; i++)
                {
                    sum += await vt;
                    var j = string.Join(',', items);
                    if (i % 10 == 0) sw.Flush();
                    ms.WriteByte((byte)i);
                    sum += j.Length + Encoding.UTF8.CodePage;
                }
                sw.Flush();

                foreach (var kv in dict)
                {
                    sum += kv.Value;
                }

                var desc = list.OrderByDescending(x => x).ToList();
                var any = list.Any();
                var spanLen = CollectionsMarshal.AsSpan(list).Length;
                await fs.WriteAsync(new byte[] { 1, 2 });
                await Task.WhenAll(new[] { t1, t2 });
                var one = list.FirstOrDefault();
                var empty = Array.Empty<int>();

                return $"{regexHit}:{plainHit}:{sum}:{desc.Count}:{any}:{spanLen}:{one}:{empty.Length}";
            }
        }
        """;

        var goodDiags = await RunSemanticAnalyzerAsync(good);
        Assert.Empty(goodDiags);
    }

    private static async Task<ImmutableArray<Diagnostic>> RunSemanticAnalyzerAsync(string source)
    {
        var tree = CSharpSyntaxTree.ParseText(source, CSharpParseOptions.Default.WithLanguageVersion(LanguageVersion.Preview));
        var tpa = (AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string ?? string.Empty)
            .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
            .Where(File.Exists)
            .Select(p => (MetadataReference)MetadataReference.CreateFromFile(p))
            .ToArray();

        var compilation = CSharpCompilation.Create(
            "SemanticTest",
            [tree],
            tpa,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));

        var withAnalyzers = compilation.WithAnalyzers([new PerfLabDiagnosticAnalyzer()]);
        return await withAnalyzers.GetAnalyzerDiagnosticsAsync();
    }
}
