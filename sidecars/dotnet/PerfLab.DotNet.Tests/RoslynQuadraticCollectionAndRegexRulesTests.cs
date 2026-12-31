using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public class RoslynQuadraticCollectionAndRegexRulesTests
{
    [Fact]
    public void DetectsWave17QuadraticShiftsWpfMultiSelectAndRegexMatchesPatterns()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Text.RegularExpressions;

        public class BadWave17Service
        {
            private static readonly Regex DigitsRegex = new(@"\d+");

            public void WpfSelectedItemsBad(dynamic grid, object[] items)
            {
                foreach (var item in items)
                {
                    grid.SelectedItems.Remove(item);
                }
            }

            public List<int> ListInsertZeroBad(int n)
            {
                var list = new List<int>();
                for (int i = 0; i < n; i++)
                {
                    list.Insert(0, i);
                }
                return list;
            }

            public void ListRemoveAtZeroBad(List<int> queue)
            {
                while (queue.Count > 0)
                {
                    queue.RemoveAt(0);
                }
            }

            public int[] ArrayResizeLoopBad(int n)
            {
                var arr = Array.Empty<int>();
                for (int i = 0; i < n; i++)
                {
                    Array.Resize(ref arr, arr.Length + 1);
                    arr[^1] = i;
                }
                return arr;
            }

            public int RegexMatchesCountBad(string text) => DigitsRegex.Matches(text).Count;

            public bool RegexMatchesAnyBad(string text) => DigitsRegex.Matches(text).Count > 0;

            public IEnumerable<string> SplitSelectTrimBad(string csv) => csv.Split(',').Select(s => s.Trim());

            public int ReverseCountBad(IEnumerable<int> xs) => xs.Reverse().Count();
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "BadWave17Service.cs");

        Assert.Contains(findings, f => f.Rule == "cs-wpf-selecteditems-mutate-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-list-insert-zero-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-list-removeat-zero-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-array-resize-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-regex-matches-count");
        Assert.Contains(findings, f => f.Rule == "cs-regex-matches-any");
        Assert.Contains(findings, f => f.Rule == "cs-string-split-then-trim-or-filter-empty");
        Assert.Contains(findings, f => f.Rule == "cs-linq-reverse-then-count-or-any");
    }

    [Fact]
    public void ZeroFalsePositivesOnCleanWave17Patterns()
    {
        var good = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Text.RegularExpressions;

        public class CleanWave17Service
        {
            private static readonly Regex DigitsRegex = new(@"\d+");

            public List<int> AddThenReverseGood(int n)
            {
                var list = new List<int>(n);
                for (int i = 0; i < n; i++)
                {
                    list.Add(i);
                }
                list.Reverse();
                return list;
            }

            public void QueueDequeueGood(Queue<int> queue)
            {
                while (queue.Count > 0)
                {
                    _ = queue.Dequeue();
                }
            }

            public int RegexCountGood(string text) => DigitsRegex.Count(text);

            public bool RegexIsMatchGood(string text) => DigitsRegex.IsMatch(text);

            public string[] SplitTrimEntriesGood(string csv) =>
                csv.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);

            public int DirectCountGood(IEnumerable<int> xs) => xs.Count();

            public int[] GeometricResizeGood(int n)
            {
                var buf = new int[4];
                for (int i = 0; i < n; i++)
                {
                    if (i == buf.Length) Array.Resize(ref buf, buf.Length * 2);
                    buf[i] = i;
                }
                return buf;
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "CleanWave17Service.cs");

        Assert.DoesNotContain(findings, f => f.Rule == "cs-wpf-selecteditems-mutate-in-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-list-insert-zero-in-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-list-removeat-zero-in-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-array-resize-in-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-regex-matches-count");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-regex-matches-any");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-string-split-then-trim-or-filter-empty");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-linq-reverse-then-count-or-any");
    }
}
