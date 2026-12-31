using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public sealed class RoslynDeepRulesTests
{
    [Fact]
    public void Round1_ConcurrentDictCount_AddOrUpdateClosure_DictContainsKeyIndex_And_TcsSync()
    {
        var bad = """
        using System.Collections.Concurrent;
        using System.Collections.Generic;
        using System.Threading.Tasks;

        public class Round1Bad {
            private readonly ConcurrentDictionary<string, int> _map = new();
            private int _seed = 1;

            public int Run(Dictionary<string, int> d, string k) {
                if (_map.Count == 0) {
                    _map.AddOrUpdate(k, key => _seed, (key, old) => old + _seed);
                }
                var tcs = new TaskCompletionSource<int>();
                if (d.ContainsKey(k)) {
                    return d[k] + tcs.Task.Id;
                }
                return 0;
            }
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Round1Bad.cs");
        Assert.Contains(hits, h => h.Rule == "cs-concurrent-dict-count-emptiness");
        Assert.Contains(hits, h => h.Rule == "cs-concurrent-dict-addorupdate-closure");
        Assert.Contains(hits, h => h.Rule == "cs-dict-containskey-then-index");
        Assert.Contains(hits, h => h.Rule == "cs-tcs-sync-continuations");

        var good = """
        using System.Collections.Concurrent;
        using System.Collections.Generic;
        using System.Threading.Tasks;

        public class Round1Good {
            private readonly ConcurrentDictionary<string, int> _map = new();
            private int _seed = 1;

            public int Run(Dictionary<string, int> d, string k) {
                if (_map.IsEmpty) {
                    _map.AddOrUpdate(k, static (key, s) => s, static (key, old, s) => old + s, _seed);
                }
                var tcs = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
                if (d.ContainsKey(k)) {
                    d[k] = 42;
                }
                if (d.TryGetValue(k, out var val)) {
                    return val + tcs.Task.Id;
                }
                return 0;
            }
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(good, "Round1Good.cs");
        Assert.Empty(goodHits);
    }

    [Fact]
    public void Round2_SplitToArray_SubstringCompare_TrimEmpty_And_StringBuilderConcatFormat()
    {
        var bad = """
        using System.Linq;
        using System.Text;

        public class Round2Bad {
            public string Process(string input, string prefix) {
                var parts = input.Split(',').ToArray();
                var sb = new StringBuilder();
                if (input.Substring(0, 3) == "abc") sb.Append("x" + prefix);
                if (input.Substring(0, 2).StartsWith("a")) sb.Append(string.Format("{0}", prefix));
                if (string.IsNullOrEmpty(input.Trim()) || input.Trim().Length == 0) return "";
                return sb.ToString() + parts.Length;
            }
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Round2Bad.cs");
        Assert.Contains(hits, h => h.Rule == "cs-split-to-array");
        Assert.Equal(2, hits.Count(h => h.Rule == "cs-substring-before-compare"));
        Assert.Equal(2, hits.Count(h => h.Rule == "cs-trim-before-empty-check"));
        Assert.Contains(hits, h => h.Rule == "cs-stringbuilder-append-concat");
        Assert.Contains(hits, h => h.Rule == "cs-stringbuilder-append-format-call");

        var good = """
        using System;
        using System.Text;

        public class Round2Good {
            public string Process(string input, string prefix) {
                var parts = input.Split(',');
                var sb = new StringBuilder();
                if (input.AsSpan(0, 3).SequenceEqual("abc")) sb.Append("x").Append(prefix);
                sb.AppendFormat("{0}", prefix);
                sb.Append("compile" + "time");
                if (string.IsNullOrWhiteSpace(input)) return "";
                return sb.ToString() + parts.Length;
            }
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(good, "Round2Good.cs");
        Assert.Empty(goodHits);
    }

    [Fact]
    public void Round3_NewEmptyArray_WhereThenTerminal_And_ListContainsInLoop()
    {
        var bad = """
        using System.Collections.Generic;
        using System.Linq;

        public class Round3Bad {
            public int[] Run(List<string> items, List<string> denyList) {
                var first = items.Where(x => x.Length > 3).FirstOrDefault();
                var any = items.Where(x => x.Length > 5).Any();
                var found = 0;
                foreach (var x in items) {
                    if (denyList.Contains(x)) found++;
                }
                if (first == null && !any && found == 0) return new int[0];
                return new[] { found };
            }
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Round3Bad.cs");
        Assert.Contains(hits, h => h.Rule == "cs-new-empty-array");
        Assert.Equal(2, hits.Count(h => h.Rule == "cs-linq-where-then-terminal"));
        Assert.Contains(hits, h => h.Rule == "cs-list-contains-in-loop");

        var good = """
        using System;
        using System.Collections.Generic;
        using System.Linq;

        public class Round3Good {
            private static readonly int[] Sentinel = new int[0];
            public int[] Run(List<string> items, HashSet<string> denySet) {
                var first = items.FirstOrDefault(x => x.Length > 3);
                var any = items.Any(x => x.Length > 5);
                var found = 0;
                foreach (var x in items) {
                    if (denySet.Contains(x)) found++;
                }
                if (first == null && !any && found == 0) return Array.Empty<int>();
                return Sentinel;
            }
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(good, "Round3Good.cs");
        Assert.Empty(goodHits);
    }

    [Fact]
    public void Round4_AsyncPassthrough_MemoryStreamInLoop_CtsWithoutDispose_SplitInLoop_And_AsSpanTrimZeroFP()
    {
        var bad = """
        using System;
        using System.IO;
        using System.Threading;
        using System.Threading.Tasks;

        public class Round4Bad {
            public async Task<int> WrapperAsync(Task<int> inner) {
                return await inner;
            }

            public int Work(string[] lines, CancellationToken ct) {
                var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                var total = 0;
                foreach (var line in lines) {
                    using var ms = new MemoryStream();
                    var cols = line.Split(',');
                    total += cols.Length + (int)ms.Length;
                }
                return total + (cts.IsCancellationRequested ? 1 : 0);
            }
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Round4Bad.cs");
        Assert.Contains(hits, h => h.Rule == "cs-async-passthrough-state-machine");
        Assert.Contains(hits, h => h.Rule == "cs-cts-without-dispose");
        Assert.Contains(hits, h => h.Rule == "cs-memorystream-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-string-split-in-loop");

        var good = """
        using System;
        using System.IO;
        using System.Threading;
        using System.Threading.Tasks;

        public class Round4Good {
            public Task<int> WrapperAsync(Task<int> inner) => inner;

            public async Task<int> ConfiguredAsync(Task<int> inner) => await inner.ConfigureAwait(false);

            public int Work(string[] lines, CancellationToken ct) {
                using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                using var ms = new MemoryStream();
                var total = 0;
                foreach (var line in lines) {
                    if (line.AsSpan().Trim().Length == 0) continue;
                    ms.SetLength(0);
                    total += line.Length;
                }
                return total + (cts.IsCancellationRequested ? 1 : 0);
            }
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(good, "Round4Good.cs");
        Assert.Empty(goodHits);
    }

    [Fact]
    public void Round5_JsonSerializerOptionsNew_RegexStaticInLoop_And_EnumGetValuesInLoop()
    {
        var bad = """
        using System;
        using System.Text.Json;
        using System.Text.RegularExpressions;

        public class Round5Bad {
            public string Serialize(object payload, string[] items) {
                var opts = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
                foreach (var item in items) {
                    _ = Regex.IsMatch(item, "^[a-z]+$");
                    _ = Enum.GetNames(typeof(DayOfWeek));
                }
                return JsonSerializer.Serialize(payload, opts);
            }
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Round5Bad.cs");
        Assert.Contains(hits, h => h.Rule == "cs-json-serializer-options-new");
        Assert.Contains(hits, h => h.Rule == "cs-regex-static-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-enum-getvalues-or-name-in-loop");

        var good = """
        using System;
        using System.Text.Json;
        using System.Text.RegularExpressions;

        public class Round5Good {
            private static readonly JsonSerializerOptions SharedOpts = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
            private static readonly Regex Pattern = new Regex("^[a-z]+$", RegexOptions.Compiled);
            private static readonly string[] Days = Enum.GetNames(typeof(DayOfWeek));

            public string Serialize(object payload, string[] items) {
                foreach (var item in items) {
                    _ = Pattern.IsMatch(item);
                    _ = Days.Length;
                }
                return JsonSerializer.Serialize(payload, SharedOpts);
            }
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(good, "Round5Good.cs");
        Assert.Empty(goodHits);
    }

    [Fact]
    public void PrecisionHardening_ZeroFalsePositives_OnRealEfCoreAndAspNetCorePatterns()
    {
        var autoGen = """
        // <auto-generated>
        // This code was generated by T4.
        // </auto-generated>
        using System.Collections.Generic;
        public class GeneratedTemplate {
            public Dictionary<string, object> Session = new();
            public object? Init() {
                if (Session.ContainsKey("Model")) return Session["Model"];
                return null;
            }
        }
        """;
        Assert.Empty(RoslynSyntaxAnalyzer.AnalyzeSource(autoGen, "GeneratedTemplate.cs"));

        var zeroFp = """
        using System;
        using System.IO;
        using System.Threading.Tasks;

        public class HardenedGood {
            private static readonly TaskCompletionSource<int> CompletedSentinel = new TaskCompletionSource<int>();
            private static readonly Type[] SmallOps = [typeof(int), typeof(string)];

            public int ParseVaryHeaders(string[] headers, Type[] candidates) {
                MemoryStream? lazyBuf = null;
                int hits = 0;
                foreach (var h in headers) {
                    var raw = h.AsSpan();
                    foreach (var seg in raw.Split(',')) {
                        if (raw[seg].Trim().Length > 0) hits++;
                    }
                    if (lazyBuf is null) {
                        lazyBuf = new MemoryStream(200);
                    }
                }
                lazyBuf?.Dispose();
                foreach (var t in candidates) {
                    if (SmallOps.Contains(t)) hits++;
                }
                return hits + CompletedSentinel.Task.Id;
            }

            public async Task ExecuteWithSyncCheck(object? x) {
                await EnsureNotNull(x).RunAsync();
            }

            private static Helper EnsureNotNull(object? x) => new Helper();
            private sealed class Helper { public Task RunAsync() => Task.CompletedTask; }
        }
        """;
        Assert.Empty(RoslynSyntaxAnalyzer.AnalyzeSource(zeroFp, "HardenedGood.cs"));
    }
}
