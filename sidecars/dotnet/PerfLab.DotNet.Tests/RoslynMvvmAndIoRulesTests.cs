using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public class RoslynMvvmAndIoRulesTests
{
    [Fact]
    public void DetectsWave18MvvmDirectoryStringBuilderAndSimdReplacePatterns()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Windows.Input;

        public class BadWave18ViewModel
        {
            public ICommand SaveCommand => new RelayCommand(() => { });

            public string? FirstCsFileBad(string dir) =>
                Directory.GetFiles(dir, "*.cs").FirstOrDefault();

            public string AppendSubBad(string input)
            {
                var sb = new StringBuilder();
                sb.Append(input.Substring(1, 3));
                return sb.ToString();
            }

            public bool PrefixViaIndexOfBad(string s) => s.IndexOf("http", StringComparison.Ordinal) == 0;

            public string ReplaceSingleCharLoopBad(string[] rows)
            {
                var last = "";
                foreach (var r in rows)
                {
                    last = r.Replace("a", "b");
                }
                return last;
            }

            public bool MaterializeThenContainsBad(IEnumerable<int> xs, int target) =>
                xs.Where(x => x > 0).ToList().Contains(target);

            public int TakeOneFirstBad(IEnumerable<int> xs) => xs.Take(1).FirstOrDefault();

            public int MemoryStreamToArrayLengthBad()
            {
                using var ms = new MemoryStream();
                return ms.ToArray().Length;
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "BadWave18ViewModel.cs");

        Assert.Contains(findings, f => f.Rule == "cs-mvvm-command-property-new-per-get");
        Assert.Contains(findings, f => f.Rule == "cs-directory-getfiles-streaming");
        Assert.Contains(findings, f => f.Rule == "cs-stringbuilder-append-substring");
        Assert.Contains(findings, f => f.Rule == "cs-string-indexof-equals-zero");
        Assert.Contains(findings, f => f.Rule == "cs-string-replace-single-char-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-linq-materialize-then-contains");
        Assert.Contains(findings, f => f.Rule == "cs-linq-take-one-then-first");
        Assert.Contains(findings, f => f.Rule == "cs-memorystream-toarray-length");
    }

    [Fact]
    public void ZeroFalsePositivesOnCleanWave18Patterns()
    {
        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Windows.Input;

        public class CleanWave18ViewModel
        {
            private ICommand? _saveCommand;
            public ICommand SaveCommand => _saveCommand ??= new RelayCommand(() => { });

            public string? FirstCsFileGood(string dir) =>
                Directory.EnumerateFiles(dir, "*.cs").FirstOrDefault();

            public string AppendSpanGood(string input)
            {
                var sb = new StringBuilder();
                sb.Append(input.AsSpan(1, 3));
                return sb.ToString();
            }

            public bool PrefixStartsWithGood(string s) => s.StartsWith("http", StringComparison.Ordinal);

            public string ReplaceCharLoopGood(string[] rows)
            {
                var last = "";
                foreach (var r in rows)
                {
                    last = r.Replace('a', 'b');
                }
                return last;
            }

            public bool ContainsDirectGood(IEnumerable<int> xs, int target) =>
                xs.Where(x => x > 0).Contains(target);

            public int FirstDirectGood(IEnumerable<int> xs) => xs.FirstOrDefault();

            public long MemoryStreamLengthGood()
            {
                using var ms = new MemoryStream();
                return ms.Length;
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "CleanWave18ViewModel.cs");

        Assert.DoesNotContain(findings, f => f.Rule == "cs-mvvm-command-property-new-per-get");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-directory-getfiles-streaming");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-stringbuilder-append-substring");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-string-indexof-equals-zero");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-string-replace-single-char-in-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-linq-materialize-then-contains");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-linq-take-one-then-first");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-memorystream-toarray-length");
    }
}
