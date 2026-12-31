using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public sealed class RoslynMilestoneRulesTests
{
    [Fact]
    public void Waves6And7_MilestoneRules_DetectRealIssues_WithZeroFalsePositives()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Linq.Expressions;
        using System.Text.RegularExpressions;

        public class MilestoneService
        {
            public object? CompilePerCall(Expression expr) =>
                Expression.Lambda(expr).Compile().DynamicInvoke();

            public IEnumerable<int> CompileInLinq(IEnumerable<int> items, Expression<Func<int, bool>> pred) =>
                items.Where(i => pred.Compile()(i));

            public List<int> InMemoryQueryable(List<int> items) =>
                items.AsQueryable().Where(x => x > 0).ToList();

            public string PlainRegexReplace(string name) =>
                Regex.Replace(name, "google", string.Empty);

            public int RandomPerCall()
            {
                var r = new Random();
                return r.Next(100);
            }

            public int MaterializeCount(IEnumerable<string> items) =>
                items.ToArray().Length + items.ToList().Count;

            public IEnumerable<string> DoubleOrderBy(IEnumerable<string> items) =>
                items.OrderBy(x => x.Length).OrderBy(x => x);

            public string ConcatToArray(IEnumerable<string> parts) =>
                string.Concat(parts.ToArray());

            public void ToListForEach(IEnumerable<string> parts)
            {
                parts.ToList().ForEach(p => Console.WriteLine(p));
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "MilestoneService.cs");
        Assert.Equal(2, findings.Count(f => f.Rule == "cs-expression-compile-in-hot-path"));
        Assert.Contains(findings, f => f.Rule == "cs-in-memory-asqueryable");
        Assert.Contains(findings, f => f.Rule == "cs-regex-replace-simple-literal");
        Assert.Contains(findings, f => f.Rule == "cs-new-random-per-call");
        Assert.Equal(2, findings.Count(f => f.Rule == "cs-materialize-just-for-count"));
        Assert.Contains(findings, f => f.Rule == "cs-linq-orderby-then-orderby");
        Assert.Contains(findings, f => f.Rule == "cs-string-concat-array-or-tolist");
        Assert.Contains(findings, f => f.Rule == "cs-linq-select-tolist-foreach");

        var good = """
        using System;
        using System.Collections.Concurrent;
        using System.Collections.Generic;
        using System.Linq;
        using System.Linq.Expressions;
        using System.Text.RegularExpressions;

        public class CleanMilestoneService
        {
            private static readonly Random SeededField = new Random();
            private readonly ConcurrentDictionary<string, Func<int, bool>> _cache = new();

            public Func<int, bool> CachedCompile(string key, Expression<Func<int, bool>> expr) =>
                _cache.GetOrAdd(key, _ => expr.Compile());

            public List<int> DirectLinq(List<int> items) =>
                items.Where(x => x > 0).ToList();

            public string RealRegexReplace(string name) =>
                Regex.Replace(name, @"\s+", " ");

            public int DeterministicSeededRandom(int seed) =>
                new Random(seed).Next(100);

            public int SharedRandom() => Random.Shared.Next(100);

            public int DirectCount(IEnumerable<string> items) => items.Count();

            public IEnumerable<string> ProperThenBy(IEnumerable<string> items) =>
                items.OrderBy(x => x.Length).ThenBy(x => x);

            public string DirectConcat(IEnumerable<string> parts) =>
                string.Concat(parts);

            public void ProperForEach(IEnumerable<string> parts)
            {
                foreach (var p in parts) Console.WriteLine(p);
            }
        }
        """;

        var cleanFindings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "CleanMilestoneService.cs");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-expression-compile-in-hot-path");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-in-memory-asqueryable");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-regex-replace-simple-literal");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-new-random-per-call");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-materialize-just-for-count");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-linq-orderby-then-orderby");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-string-concat-array-or-tolist");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-linq-select-tolist-foreach");
    }
}
