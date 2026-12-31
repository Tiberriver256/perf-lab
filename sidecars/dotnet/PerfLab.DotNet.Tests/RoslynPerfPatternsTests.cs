using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public class RoslynPerfPatternsTests
{
    [Fact]
    public void Waves2And3_AllEightRules_DetectAndZeroFP()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Text;
        using System.Threading;
        using System.Threading.Tasks;

        public class Wave23Bad {
            private readonly SemaphoreSlim _gate = new(1, 1);

            public async Task<string> RunAsync(IEnumerable<string> src, string[] lines) {
                var arr = new List<string>(src).ToArray();
                var joined = string.Join(",", src.Select(x => x).ToArray());
                var cheapest = arr.OrderBy(x => x.Length).FirstOrDefault();
                var hasAny = arr.Distinct().Any();
                var last = arr.Reverse().First();

                IEnumerable<string> acc = Array.Empty<string>();
                int hits = 0;
                foreach (var line in lines) {
                    acc = acc.Concat(arr);
                    var sb = new StringBuilder();
                    sb.Append(line);
                    if (line.StartsWith("http")) hits++;
                    hits += sb.Length;
                }

                await _gate.WaitAsync();
                hits += arr.Length;
                _gate.Release();

                return joined + cheapest + last + (hasAny ? hits : 0) + acc.Count();
            }
        }
        """;

        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Wave23Bad.cs");
        Assert.Contains(hits, h => h.Rule == "cs-new-list-then-toarray");
        Assert.Contains(hits, h => h.Rule == "cs-string-join-toarray");
        Assert.Contains(hits, h => h.Rule == "cs-linq-orderby-then-first");
        Assert.Contains(hits, h => h.Rule == "cs-linq-redundant-transform-before-terminal");
        Assert.Contains(hits, h => h.Rule == "cs-linq-concat-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-stringbuilder-new-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-culture-string-compare-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-semaphore-wait-without-finally-release");

        var good = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Text;
        using System.Threading;
        using System.Threading.Tasks;

        public class Wave23Good {
            private readonly SemaphoreSlim _gate = new(1, 1);

            public async Task<string> RunAsync(IEnumerable<string> src, string[] lines) {
                var arr = src.ToArray();
                var joined = string.Join(",", src);
                var cheapest = arr.MinBy(x => x.Length);
                var hasAny = arr.Any();
                var last = arr.Last();

                var acc = new List<string>();
                var sb = new StringBuilder();
                int hits = 0;
                foreach (var line in lines) {
                    acc.AddRange(arr);
                    sb.Clear();
                    sb.Append(line);
                    if (line.StartsWith("http", StringComparison.Ordinal)) hits++;
                    hits += sb.Length;
                }

                await _gate.WaitAsync();
                try {
                    hits += arr.Length;
                } finally {
                    _gate.Release();
                }

                return joined + cheapest + last + (hasAny ? hits : 0) + acc.Count;
            }
        }
        """;

        Assert.Empty(RoslynSyntaxAnalyzer.AnalyzeSource(good, "Wave23Good.cs"));
    }
}
