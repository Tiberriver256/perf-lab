using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public sealed class RoslynQuadraticAndAllocationRulesTests
{
    [Fact]
    public void Waves10To12_QuadraticAndAllocationRules_DetectRealIssues_WithZeroFalsePositives()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Threading.Tasks;

        public class QuadraticService
        {
            public bool NestedAnyBad(List<int> a, List<int> b) =>
                a.Any(x => b.Any(y => y == x));

            public List<int> ListFindInLoopBad(List<int> items, List<int> lookup)
            {
                var result = new List<int>();
                foreach (var item in items)
                {
                    result.Add(lookup.Find(x => x == item));
                }
                return result;
            }

            public string EncodingMemoryStreamToArrayBad()
            {
                using var ms = new MemoryStream();
                return Encoding.UTF8.GetString(ms.ToArray());
            }

            public bool ExceptAnyBad(IEnumerable<int> a, IEnumerable<int> b) =>
                a.Except(b).Any();

            public int DictKeysMaterializeInLoopBad(Dictionary<string, int> map, int n)
            {
                int total = 0;
                for (int i = 0; i < n; i++)
                {
                    total += map.Keys.ToList().Count;
                }
                return total;
            }

            public IEnumerable<int> ChainedWhereBad(IEnumerable<int> xs) =>
                xs.Where(x => x > 0).Where(x => x < 100);

            public Task DelayZeroBad() => Task.Delay(0);
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "QuadraticService.cs");
        Assert.Contains(findings, f => f.Rule == "cs-linq-nested-quadratic-scan");
        Assert.Contains(findings, f => f.Rule == "cs-list-find-or-first-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-list-uninitialized-capacity-before-loop");
        Assert.Contains(findings, f => f.Rule == "cs-encoding-getstring-memorystream-toarray");
        Assert.Contains(findings, f => f.Rule == "cs-linq-except-any");
        Assert.Contains(findings, f => f.Rule == "cs-dictionary-keys-values-materialize-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-linq-where-where-chain");
        Assert.Contains(findings, f => f.Rule == "cs-task-delay-zero");

        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Threading.Tasks;

        public class CleanQuadraticService
        {
            public bool SetOverlapGood(HashSet<int> a, HashSet<int> b) => a.Overlaps(b);

            public List<int> PreSizedAndFilteredGood(List<int> items)
            {
                var all = new List<int>(items.Count);
                foreach (var item in items)
                {
                    all.Add(item * 2);
                }

                var filtered = new List<int>();
                foreach (var item in items)
                {
                    if (item > 0) filtered.Add(item);
                }
                return filtered.Count > 0 ? filtered : all;
            }

            public string EncodingTryGetBufferGood()
            {
                using var ms = new MemoryStream();
                return ms.TryGetBuffer(out var seg) ? Encoding.UTF8.GetString(seg) : string.Empty;
            }

            public IEnumerable<int> CombinedWhereGood(IEnumerable<int> xs) =>
                xs.Where(x => x > 0 && x < 100);

            public Task CompletedGood() => Task.CompletedTask;

            public void SafeMutationSnapshotAndHeadersGood(
                Dictionary<string, int> dict,
                List<Dictionary<string, List<string>>> batches)
            {
                foreach (var responseHeader in batches)
                {
                    foreach (var key in dict.Keys.ToList())
                    {
                        if (key.Length == 0) dict.Remove(key);
                    }
                    _ = responseHeader.Values.ToArray();
                }
            }
        }
        """;

        var cleanFindings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "CleanQuadraticService.cs");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-linq-nested-quadratic-scan");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-list-find-or-first-in-loop");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-list-uninitialized-capacity-before-loop");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-encoding-getstring-memorystream-toarray");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-linq-except-any");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-dictionary-keys-values-materialize-in-loop");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-linq-where-where-chain");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-task-delay-zero");
    }
}
