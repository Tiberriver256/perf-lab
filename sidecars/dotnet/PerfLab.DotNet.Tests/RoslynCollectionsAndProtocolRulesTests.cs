using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public class RoslynCollectionsAndProtocolRulesTests
{
    [Fact]
    public void Wave19_Rules_Detect_All_Eight_Patterns()
    {
        var bad = """
        using System;
        using System.Collections;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Net.Http;
        using System.Threading.Tasks;

        public sealed class Wave19Bad
        {
            public async Task<string> RunAsync(
                Dictionary<string, int> map,
                HttpClient httpClient,
                IEnumerable<int> xs,
                string path,
                string text)
            {
                if (!map.ContainsKey("a"))
                {
                    map.Add("a", 1);
                }

                using var resp = await httpClient.GetAsync("https://example.com/data");
                await using var stream = await resp.Content.ReadAsStreamAsync();

                var legacyList = new ArrayList();
                var legacyMap = new Hashtable();

                using var sw = new StreamWriter(path);
                foreach (var item in xs)
                {
                    sw.WriteLine(item);
                    sw.Flush();
                }
                var projected = xs.Select(x => x + 1).Select(x => x * 2);

                var task = Task.Factory.StartNew(async () => await Task.Yield());
                var lines = File.ReadAllText(path).Split('\n');
                var isPrefix = text.Substring(2).StartsWith("foo", StringComparison.Ordinal);

                return $"{legacyList.Count}:{legacyMap.Count}:{projected.Count()}:{task.Id}:{lines.Length}:{isPrefix}";
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Wave19Bad.cs");
        var rules = findings.Select(f => f.Rule).ToHashSet();

        Assert.Contains("cs-dictionary-containskey-then-add", rules);
        Assert.Contains("cs-httpclient-getasync-without-completionoption", rules);
        Assert.Contains("cs-non-generic-collection-alloc", rules);
        Assert.Contains("cs-stream-flush-in-loop", rules);
        Assert.Contains("cs-linq-select-then-select", rules);
        Assert.Contains("cs-task-factory-startnew-async", rules);
        Assert.Contains("cs-file-readalltext-then-split-lines", rules);
        Assert.Contains("cs-string-substring-then-startswith", rules);
    }

    [Fact]
    public void Wave19_Rules_ZeroFalsePositives_On_Clean_Code()
    {
        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Net.Http;
        using System.Threading.Tasks;

        public sealed class Wave19Good
        {
            public async Task<string> RunAsync(
                Dictionary<string, int> map,
                Dictionary<string, List<int>> buckets,
                HttpClient httpClient,
                IEnumerable<int> xs,
                string path,
                string text)
            {
                map.TryAdd("a", 1);

                // Lazy factory allocation on cache miss should NOT trigger TryAdd rule
                if (!buckets.ContainsKey("b"))
                {
                    buckets.Add("b", new List<int>());
                }

                using var resp = await httpClient.GetAsync("https://example.com/data", HttpCompletionOption.ResponseHeadersRead);
                await using var stream = await resp.Content.ReadAsStreamAsync();

                var list = new List<int>();
                var dict = new Dictionary<string, int>();

                using var sw = new StreamWriter(path);
                int written = 0;
                foreach (var item in xs)
                {
                    sw.WriteLine(item);
                    if (++written % 100 == 0) sw.Flush();
                }
                sw.Flush();

                var projected = xs.Select(x => (x + 1) * 2);

                await Task.Run(async () => await Task.Yield());
                await Task.Factory.StartNew(async () => await Task.Yield()).Unwrap();

                var firstLine = File.ReadLines(path).FirstOrDefault();
                var isPrefix = text.AsSpan(2).StartsWith("foo", StringComparison.Ordinal);

                return $"{list.Count}:{dict.Count}:{projected.Count()}:{firstLine}:{isPrefix}";
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "Wave19Good.cs");
        var wave19 = new HashSet<string>
        {
            "cs-dictionary-containskey-then-add",
            "cs-httpclient-getasync-without-completionoption",
            "cs-non-generic-collection-alloc",
            "cs-stream-flush-in-loop",
            "cs-linq-select-then-select",
            "cs-task-factory-startnew-async",
            "cs-file-readalltext-then-split-lines",
            "cs-string-substring-then-startswith",
        };

        Assert.DoesNotContain(findings, f => wave19.Contains(f.Rule));
    }
}
