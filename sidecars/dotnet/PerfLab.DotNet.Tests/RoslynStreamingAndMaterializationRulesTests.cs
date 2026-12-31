using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public class RoslynStreamingAndMaterializationRulesTests
{
    [Fact]
    public void DetectsWave16StreamingAndMaterializationPatterns()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;

        public class BadWave16Service
        {
            public IEnumerable<int> ConcatSingleBad(IEnumerable<int> nums, int last) =>
                nums.Concat(new[] { last });

            public async Task<int> SyncStreamReadInAsyncBad(FileStream stream, byte[] buf)
            {
                await Task.Yield();
                return stream.Read(buf, 0, buf.Length);
            }

            public int ToArrayIndexBad(IEnumerable<int> xs) => xs.Where(x => x > 0).ToArray()[0];

            public bool MaterializeBeforeAnyBad(IEnumerable<int> xs) => xs.Where(x => x > 0).ToList().Any();

            public int SplitLengthBad(string csv) => csv.Split(',').Length;

            public string? ReadAllLinesStreamBad(string path) =>
                File.ReadAllLines(path).FirstOrDefault(l => l.StartsWith('#'));

            public List<int> AddRangeMaterializedBad(IEnumerable<int> xs)
            {
                var result = new List<int>();
                result.AddRange(xs.Where(x => x > 0).ToList());
                return result;
            }

            public int CountMethodInForHeaderBad(List<int> items)
            {
                int sum = 0;
                for (int i = 0; i < items.Count(); i++)
                {
                    sum += items[i];
                }
                return sum;
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "BadWave16Service.cs");

        Assert.Contains(findings, f => f.Rule == "cs-linq-concat-single-element-array");
        Assert.Contains(findings, f => f.Rule == "cs-sync-stream-rw-in-async");
        Assert.Contains(findings, f => f.Rule == "cs-linq-toarray-then-index");
        Assert.Contains(findings, f => f.Rule == "cs-linq-materialize-then-any-or-first");
        Assert.Contains(findings, f => f.Rule == "cs-string-split-then-length");
        Assert.Contains(findings, f => f.Rule == "cs-file-readalllines-streaming");
        Assert.Contains(findings, f => f.Rule == "cs-collection-addrange-materialized");
        Assert.Contains(findings, f => f.Rule == "cs-linq-count-method-on-collection-in-loop");
    }

    [Fact]
    public void ZeroFalsePositivesOnCleanWave16Patterns()
    {
        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;

        public class CleanWave16Service
        {
            public IEnumerable<int> AppendGood(IEnumerable<int> nums, int last) => nums.Append(last);

            public async Task<int> AsyncStreamAndMemoryStreamGood(FileStream stream, MemoryStream ms, byte[] buf, bool useAsync)
            {
                var n = useAsync ? await stream.ReadAsync(buf) : stream.Read(buf, 0, buf.Length);
                return n + ms.Read(buf, 0, buf.Length);
            }

            public int FirstDirectGood(IEnumerable<int> xs) => xs.First(x => x > 0);

            public bool AnyDirectGood(IEnumerable<int> xs) => xs.Any(x => x > 0);

            public int SpanCountGood(string csv) => csv.AsSpan().Count(',') + 1;

            public string? ReadLinesGood(string path) =>
                File.ReadLines(path).FirstOrDefault(l => l.StartsWith('#'));

            public List<int> AddRangeDirectGood(IEnumerable<int> xs)
            {
                var result = new List<int>();
                result.AddRange(xs.Where(x => x > 0));
                result.AddRange(xs.Except(result).ToList());
                return result;
            }

            public int CountPropInForHeaderGood(List<int> items)
            {
                int sum = 0;
                for (int i = 0; i < items.Count; i++)
                {
                    sum += items[i];
                }
                return sum;
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "CleanWave16Service.cs");

        Assert.DoesNotContain(findings, f => f.Rule == "cs-linq-concat-single-element-array");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-sync-stream-rw-in-async");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-linq-toarray-then-index");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-linq-materialize-then-any-or-first");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-string-split-then-length");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-file-readalllines-streaming");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-collection-addrange-materialized");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-linq-count-method-on-collection-in-loop");
    }
}
