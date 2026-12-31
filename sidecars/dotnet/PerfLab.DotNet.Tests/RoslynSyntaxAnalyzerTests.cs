using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public sealed class RoslynSyntaxAnalyzerTests
{
    [Fact]
    public void Detects_GetCustomAttributes_Any_And_Allows_IsDefined()
    {
        var bad = """
        using System;
        using System.Linq;
        using System.Reflection;
        public class SchemaHelper {
            public bool HasReq(ParameterInfo p) =>
                p.GetCustomAttributes(true).Any(a => a is ObsoleteAttribute);
            public bool HasObs(Type t) =>
                t.GetCustomAttributes(false).OfType<ObsoleteAttribute>().Any();
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "SchemaHelper.cs");
        Assert.Equal(2, hits.Count(h => h.Rule == "cs-get-custom-attributes-any"));

        var good = """
        using System;
        using System.Reflection;
        public class SchemaHelper {
            public bool HasReq(ParameterInfo p) => p.IsDefined(typeof(ObsoleteAttribute), true);
            public object[] GetFiltered(Type t) => t.GetCustomAttributes(typeof(ObsoleteAttribute), false);
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(good, "SchemaHelper.cs");
        Assert.DoesNotContain(goodHits, h => h.Rule == "cs-get-custom-attributes-any");
    }

    [Fact]
    public void Detects_Linq_Any_Contains_Linear_And_Allows_HashSet()
    {
        var bad = """
        using System.Linq;
        public class Validator {
            public bool IsValid(string userName, string allowedChars) =>
                !userName.Any(c => !allowedChars.Contains(c));
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Validator.cs");
        Assert.Single(hits, h => h.Rule == "cs-linq-any-contains-linear");

        var good = """
        using System.Collections.Generic;
        using System.Linq;
        public class Validator {
            public bool IsValid(string userName, HashSet<char> allowedChars) =>
                !userName.Any(c => !allowedChars.Contains(c));
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(good, "Validator.cs");
        Assert.DoesNotContain(goodHits, h => h.Rule == "cs-linq-any-contains-linear");
    }

    [Fact]
    public void Detects_StringConcat_InLoop_And_Allows_StringBuilder_And_NumericAdd()
    {
        var bad = """
        public class QueryGen {
            public string Build(string[] cols) {
                var sql = "";
                foreach (var c in cols) {
                    sql += c + ",";
                }
                return sql;
            }
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "QueryGen.cs");
        Assert.Single(hits, h => h.Rule == "cs-string-concat-in-loop");

        var good = """
        using System.Text;
        public class QueryGen {
            public string Build(string[] cols) {
                var sb = new StringBuilder();
                int total = 0;
                foreach (var c in cols) {
                    sb.Append(c);
                    total += c.Length;
                }
                return sb.ToString();
            }
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(good, "QueryGen.cs");
        Assert.DoesNotContain(goodHits, h => h.Rule == "cs-string-concat-in-loop");
    }

    [Fact]
    public void Detects_ToLower_Compare_And_Allows_OrdinalIgnoreCase()
    {
        var bad = """
        public class Matcher {
            public bool Eq(string a, string b) => a.ToLower() == b.ToLower();
            public bool Has(string a, string b) => a.ToLowerInvariant().Contains(b);
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Matcher.cs");
        Assert.Equal(2, hits.Count(h => h.Rule == "cs-tolower-compare"));

        var good = """
        using System;
        public class Matcher {
            public bool Eq(string a, string b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
            public bool Has(string a, string b) => a.Contains(b, StringComparison.OrdinalIgnoreCase);
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(good, "Matcher.cs");
        Assert.DoesNotContain(goodHits, h => h.Rule == "cs-tolower-compare");
    }

    [Fact]
    public void Detects_ArrayPool_Rent_Without_Return_And_Allows_TryFinally_Return()
    {
        var bad = """
        using System.Buffers;
        public class BufferUser {
            public int Process(int n) {
                var buf = ArrayPool<byte>.Shared.Rent(n);
                return buf[0];
            }
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "BufferUser.cs");
        Assert.Single(hits, h => h.Rule == "cs-arraypool-rent-without-return");

        var good = """
        using System.Buffers;
        public class BufferUser {
            public int Process(int n) {
                var buf = ArrayPool<byte>.Shared.Rent(n);
                try { return buf[0]; }
                finally { ArrayPool<byte>.Shared.Return(buf); }
            }
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(good, "BufferUser.cs");
        Assert.DoesNotContain(goodHits, h => h.Rule == "cs-arraypool-rent-without-return");
    }

    [Fact]
    public void Detects_SyncOverAsync_And_Allows_IsCompleted_FastPath()
    {
        var bad = """
        using System.Threading.Tasks;
        public class Handler {
            public async Task<int> RunAsync(Task<int> workTask) {
                var x = workTask.Result;
                var y = FetchAsync().GetAwaiter().GetResult();
                return x + y;
            }
            private Task<int> FetchAsync() => Task.FromResult(1);
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Handler.cs");
        Assert.Equal(2, hits.Count(h => h.Rule == "cs-sync-over-async"));

        var good = """
        using System.Threading.Tasks;
        public class Handler {
            public async Task<int> RunAsync(Task<int> workTask) {
                if (workTask.IsCompletedSuccessfully) return workTask.Result;
                return await workTask;
            }
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(good, "Handler.cs");
        Assert.DoesNotContain(goodHits, h => h.Rule == "cs-sync-over-async");
    }

    [Fact]
    public void Detects_MaterializeBeforeFilter_And_RegexInLoop_And_GetOrAddClosure()
    {
        var bad = """
        using System.Collections.Concurrent;
        using System.Collections.Generic;
        using System.Linq;
        using System.Text.RegularExpressions;
        public class Mixed {
            private readonly ConcurrentDictionary<string, string> _cache = new();
            public List<string> Run(IEnumerable<string> items, string prefix) {
                var filtered = items.ToList().Where(x => x.Length > 0).ToList();
                foreach (var x in filtered) {
                    var r = new Regex("[a-z]+");
                    _cache.GetOrAdd(x, k => prefix + k);
                }
                return filtered;
            }
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Mixed.cs");
        Assert.Contains(hits, h => h.Rule == "cs-materialize-before-filter");
        Assert.Contains(hits, h => h.Rule == "cs-regex-new-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-concurrent-dict-closure-alloc");

        var good = """
        using System.Collections.Concurrent;
        using System.Collections.Generic;
        using System.Linq;
        using System.Text.RegularExpressions;
        public class Mixed {
            private static readonly Regex Pattern = new("[a-z]+", RegexOptions.Compiled);
            private readonly ConcurrentDictionary<string, string> _cache = new();
            public List<string> Run(IEnumerable<string> items, string prefix) {
                var filtered = items.Where(x => x.Length > 0).ToList();
                foreach (var x in filtered) {
                    _ = Pattern.IsMatch(x);
                    _cache.GetOrAdd(x, static (k, p) => p + k, prefix);
                }
                return filtered;
            }
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(good, "Mixed.cs");
        Assert.Empty(goodHits);
    }

    [Fact]
    public void Detects_ToArrayForIteration_OnlyWhenUnmutated()
    {
        var bad = """
        using System.Collections.Generic;
        using System.Linq;
        public class Iter {
            public int Sum(List<int> items) {
                var s = 0;
                foreach (var x in items.ToArray()) s += x;
                return s;
            }
        }
        """;
        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Iter.cs");
        Assert.Single(hits, h => h.Rule == "cs-to-array-for-iteration");

        var goodMutating = """
        using System.Collections.Generic;
        public class Iter {
            public void ClearEven(List<int> items) {
                foreach (var x in items.ToArray()) {
                    if (x % 2 == 0) items.Remove(x);
                }
            }
        }
        """;
        var goodHits = RoslynSyntaxAnalyzer.AnalyzeSource(goodMutating, "Iter.cs");
        Assert.DoesNotContain(goodHits, h => h.Rule == "cs-to-array-for-iteration");
    }

    [Fact]
    public void ZeroFP_LoopLocalStringConcat_OutParamRent_WhenAnyResult_And_OuterForeachOrderBy()
    {
        var code = """
        using System.Buffers;
        using System.Collections.Generic;
        using System.Linq;
        using System.Threading.Tasks;

        public class HardenedPatterns {
            public void LoopLocalString(string[] files) {
                foreach (var f in files) {
                    var path = f;
                    path += ".cs";
                }
            }

            public void OutParamRent(int len, out byte[] lease) {
                lease = ArrayPool<byte>.Shared.Rent(len);
            }

            public async Task<int> AfterWhenAny(Task<int> workTask, Task timeoutTask) {
                var done = await Task.WhenAny(workTask, timeoutTask);
                if (done == workTask) return workTask.Result;
                return -1;
            }

            public void OuterForeachSort(IEnumerable<string> items) {
                foreach (var item in items.OrderBy(x => x)) {
                    _ = item.Length;
                }
            }

            public void SnapshotKeysMutation(Dictionary<string, int> dict) {
                foreach (var k in dict.Keys.ToArray()) {
                    dict[k] = dict[k] + 1;
                }
            }
        }
        """;

        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(code, "HardenedPatterns.cs");
        Assert.Empty(hits);
    }

    [Fact]
    public void ZeroFP_StaticFieldGetOrAdd_NestedLambda_RanToCompletion_ColdThrow_ReturnedBuffer_And_UsingRent()
    {
        var code = """
        using System;
        using System.Buffers;
        using System.Collections.Concurrent;
        using System.Collections.Generic;
        using System.Linq;
        using System.Reflection;
        using System.Threading.Tasks;

        public class HardenedRound2 {
            private static readonly MethodInfo _staticHelper = typeof(HardenedRound2).GetMethod(nameof(ZeroHelper))!;
            private readonly ConcurrentDictionary<Type, Func<int, int>> _cache = new();

            public static int ZeroHelper(int x) => x;

            public void StaticFieldAndNestedLambdaGetOrAdd(Type[] types) {
                foreach (var t in types) {
                    _cache.GetOrAdd(t, type => {
                        _ = _staticHelper.MakeGenericMethod(type);
                        Func<int, int> inner = a => a + 1;
                        return inner;
                    });
                }
            }

            public void ConditionalOutRentAndUsingPool(bool pool, int len, out byte[] lease, Stack<IDisposable> ctsPool) {
                lease = pool ? ArrayPool<byte>.Shared.Rent(len) : new byte[len];
                using var cts = ctsPool.Pop();
            }

            public async Task<int> GuardedRanToCompletionAndWhenAnyWait(Task<int> t1, Task t2) {
                if (t1.Status == TaskStatus.RanToCompletion) return t1.Result;
                if (t2 == await Task.WhenAny(t2, Task.Delay(10))) {
                    t2.Wait();
                }
                return await t1;
            }

            public byte[] ReturnedAndDoublingBuffers(int count) {
                var span = new byte[64];
                for (int i = 0; i < count; i++) {
                    if (i == 2) {
                        var token = new byte[32];
                        return token;
                    }
                    span = new byte[span.Length * 2];
                }
                return span;
            }

            public void ColdThrowBlockSort(Dictionary<string, string> values, string[] keys) {
                foreach (var k in keys) {
                    if (!values.ContainsKey(k)) {
                        var msg = string.Join(", ", values.Keys.OrderBy(x => x));
                        throw new InvalidOperationException(msg);
                    }
                }
            }
        }
        """;

        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(code, "HardenedRound2.cs");
        Assert.Empty(hits);
    }
}
