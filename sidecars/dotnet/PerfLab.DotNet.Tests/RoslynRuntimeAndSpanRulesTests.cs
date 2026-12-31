using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public class RoslynRuntimeAndSpanRulesTests
{
    [Fact]
    public void DetectsWave14RuntimeSpanLinqAndSyncPrimitivePatterns()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Threading;
        using System.Threading.Tasks;

        public class BadWave14Service
        {
            public List<Task<bool>> TaskFromResultInLoopBad(int n)
            {
                var tasks = new List<Task<bool>>(n);
                for (int i = 0; i < n; i++)
                {
                    tasks.Add(Task.FromResult(true));
                }
                return tasks;
            }

            public string SpanToArrayEncodingBad(ReadOnlySpan<byte> data)
            {
                return Encoding.UTF8.GetString(data.ToArray());
            }

            public Dictionary<int, string> DictUninitializedBeforeLoopBad(List<string> items)
            {
                var map = new Dictionary<int, string>();
                foreach (var item in items)
                {
                    map[item.Length] = item;
                }
                return map;
            }

            public string ConvertMemoryStreamToArrayBad()
            {
                using var ms = new MemoryStream();
                return Convert.ToBase64String(ms.ToArray());
            }

            public int OrderByThenCountBad(IEnumerable<int> xs)
            {
                return xs.OrderBy(x => x).Count();
            }

            public int RecursiveSkipToListBad(IReadOnlyList<int> items)
            {
                if (items.Count == 0) return 0;
                var tail = items.Skip(1).ToList();
                return items[0] + RecursiveSkipToListBad(tail);
            }

            public int FirstPredicateInLoopBad(List<int> ids, List<string> rows)
            {
                int found = 0;
                foreach (var id in ids)
                {
                    if (rows.FirstOrDefault(r => r.Length == id) != null) found++;
                }
                return found;
            }

            public void SyncPrimitiveWithoutDisposeBad()
            {
                var sem = new SemaphoreSlim(1, 1);
                sem.Wait();
                sem.Release();
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "BadWave14Service.cs");

        Assert.Contains(findings, f => f.Rule == "cs-task-fromresult-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-span-toarray-for-encoding-or-convert");
        Assert.Contains(findings, f => f.Rule == "cs-dictionary-uninitialized-capacity-before-loop");
        Assert.Contains(findings, f => f.Rule == "cs-convert-tobase64-memorystream-toarray");
        Assert.Contains(findings, f => f.Rule == "cs-linq-orderby-then-count-or-any");
        Assert.Contains(findings, f => f.Rule == "cs-recursive-skip-materialize");
        Assert.Contains(findings, f => f.Rule == "cs-linq-first-predicate-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-sync-primitive-without-dispose");
    }

    [Fact]
    public void ZeroFalsePositivesOnCleanWave14Patterns()
    {
        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Threading;
        using System.Threading.Tasks;

        public class CleanWave14Service
        {
            private static readonly Task<bool> TrueTask = Task.FromResult(true);

            public List<Task<bool>> CachedTaskGood(int n)
            {
                var tasks = new List<Task<bool>>(n);
                for (int i = 0; i < n; i++)
                {
                    tasks.Add(TrueTask);
                }
                return tasks;
            }

            public string SpanDirectEncodingGood(ReadOnlySpan<byte> data)
            {
                return Encoding.UTF8.GetString(data);
            }

            public Dictionary<int, string> PreSizedDictGood(List<string> items)
            {
                var map = new Dictionary<int, string>(items.Count);
                foreach (var item in items)
                {
                    map[item.Length] = item;
                }

                var filtered = new Dictionary<int, string>();
                foreach (var item in items)
                {
                    if (item.Length > 0) filtered[item.Length] = item;
                }
                return filtered.Count > 0 ? filtered : map;
            }

            public string ConvertTryGetBufferGood()
            {
                using var ms = new MemoryStream();
                return ms.TryGetBuffer(out var seg) ? Convert.ToBase64String(seg.AsSpan()) : string.Empty;
            }

            public int DirectCountGood(IEnumerable<int> xs) => xs.Count();

            public int SpanSliceRecursionGood(ReadOnlySpan<int> items)
            {
                if (items.IsEmpty) return 0;
                return items[0] + SpanSliceRecursionGood(items.Slice(1));
            }

            public int DictLookupInLoopGood(List<int> ids, Dictionary<int, string> byLen)
            {
                int found = 0;
                foreach (var id in ids)
                {
                    if (byLen.ContainsKey(id)) found++;
                }
                return found;
            }

            public void SyncPrimitiveDisposedGood()
            {
                using var sem = new SemaphoreSlim(1, 1);
                sem.Wait();
                try { } finally { sem.Release(); }
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "CleanWave14Service.cs");

        Assert.DoesNotContain(findings, f => f.Rule == "cs-task-fromresult-in-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-span-toarray-for-encoding-or-convert");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-dictionary-uninitialized-capacity-before-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-convert-tobase64-memorystream-toarray");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-linq-orderby-then-count-or-any");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-recursive-skip-materialize");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-linq-first-predicate-in-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-sync-primitive-without-dispose");
    }
}
