using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public class RoslynMilestone200RulesTests
{
    [Fact]
    public void Wave20_Rules_Detect_All_Thirteen_Milestone_Patterns()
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

        public sealed class BlazorBadComponent
        {
            public object? JsInterop { get; set; }
            public void LeakRef()
            {
                _ = DotNetObjectReference.Create(this);
            }
        }

        public sealed class Wave20Bad
        {
            public async Task<string> RunAsync(
                List<int> list,
                ValueTask<int> vt,
                FileStream fileStream,
                MemoryStream dest,
                string[] items,
                string text,
                Task singleTask)
            {
                var plainHit = Regex.IsMatch(text, "hello");
                int sum = 0;
                for (int i = 0; i < items.Length; i++)
                {
                    var t = vt.AsTask();
                    var last = list.LastOrDefault(x => x == i);
                    var cnt = list.Count(x => x == i);
                    var joined = string.Join(",", items);
                    using var xw = XmlWriter.Create(dest);
                    using var jw = new Utf8JsonWriter(dest);
                    var enc = new UTF8Encoding(false);
                    fileStream.WriteByte((byte)i);
                    sum += last + cnt + joined.Length + enc.CodePage + t.Id;
                }

                var rev = list.OrderBy(x => x).Reverse().ToList();
                var anyDist = list.Distinct().Any();
                var spanLen = list.ToArray().AsSpan().Length;
                await Task.WhenAll(new[] { singleTask });

                return $"{plainHit}:{sum}:{rev.Count}:{anyDist}:{spanLen}";
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "Wave20Bad.cs");
        var rules = findings.Select(f => f.Rule).ToHashSet();

        Assert.Contains("cs-blazor-dotnetobjectreference-without-dispose", rules);
        Assert.Contains("cs-regex-ismatch-plain-literal", rules);
        Assert.Contains("cs-valuetask-astask-in-loop", rules);
        Assert.Contains("cs-linq-last-predicate-in-loop", rules);
        Assert.Contains("cs-linq-count-predicate-in-loop", rules);
        Assert.Contains("cs-string-join-single-char-in-loop", rules);
        Assert.Contains("cs-xmlwriter-or-jsonwriter-in-loop", rules);
        Assert.Contains("cs-encoding-new-in-loop", rules);
        Assert.Contains("cs-linq-orderby-then-reverse", rules);
        Assert.Contains("cs-linq-distinct-then-any", rules);
        Assert.Contains("cs-linq-toarray-then-span", rules);
        Assert.Contains("cs-stream-writebyte-in-loop", rules);
        Assert.Contains("cs-task-whenall-single-task", rules);
    }

    [Fact]
    public void Wave20_Rules_ZeroFalsePositives_On_Clean_Code()
    {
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

        public sealed class BlazorGoodComponent : IDisposable
        {
            private object? _objRef;
            public void Init() => _objRef = DotNetObjectReference.Create(this);
            public void Dispose() { _objRef = null; }
        }

        public sealed class Wave20Good
        {
            public async Task<string> RunAsync(
                List<int> list,
                Dictionary<int, int> index,
                ValueTask<int> vt,
                FileStream fileStream,
                MemoryStream memSrc,
                MemoryStream memDst,
                string[] items,
                string text,
                Task t1,
                Task t2)
            {
                var regexHit = Regex.IsMatch(text, @"\d+");
                var plainHit = text.Contains("hello", StringComparison.Ordinal);
                using var xw = XmlWriter.Create(memDst);
                using var jw = new Utf8JsonWriter(memDst);
                int sum = 0;
                for (int i = 0; i < items.Length; i++)
                {
                    sum += await vt;
                    if (index.TryGetValue(i, out var found)) sum += found;
                    var joined = string.Join(',', items);
                    memDst.WriteByte((byte)i);
                    sum += joined.Length + Encoding.UTF8.CodePage;
                }

                var desc = list.OrderByDescending(x => x).ToList();
                var any = list.Any();
                var spanLen = CollectionsMarshal.AsSpan(list).Length;
                await fileStream.WriteAsync(new byte[] { 1, 2 });
                await Task.WhenAll(new[] { t1, t2 });

                return $"{regexHit}:{plainHit}:{sum}:{desc.Count}:{any}:{spanLen}";
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "Wave20Good.cs");
        var wave20 = new HashSet<string>
        {
            "cs-blazor-dotnetobjectreference-without-dispose",
            "cs-regex-ismatch-plain-literal",
            "cs-valuetask-astask-in-loop",
            "cs-linq-last-predicate-in-loop",
            "cs-linq-count-predicate-in-loop",
            "cs-string-join-single-char-in-loop",
            "cs-xmlwriter-or-jsonwriter-in-loop",
            "cs-encoding-new-in-loop",
            "cs-linq-orderby-then-reverse",
            "cs-linq-distinct-then-any",
            "cs-linq-toarray-then-span",
            "cs-stream-writebyte-in-loop",
            "cs-task-whenall-single-task",
        };

        Assert.DoesNotContain(findings, f => wave20.Contains(f.Rule));
    }
}
