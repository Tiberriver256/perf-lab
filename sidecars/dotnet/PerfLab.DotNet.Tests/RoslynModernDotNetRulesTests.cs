using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public class RoslynModernDotNetRulesTests
{
    [Fact]
    public void DetectsWave15ModernDotNetPatterns()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;
        using System.Xml.Serialization;

        public class BadWave15Service
        {
            public XmlSerializer XmlLeakBad()
            {
                return new XmlSerializer(typeof(string), new XmlRootAttribute("Root"));
            }

            public int DictKeysIndexerBad(Dictionary<string, int> map)
            {
                int total = 0;
                foreach (var key in map.Keys)
                {
                    total += map[key];
                }
                return total;
            }

            public int SelectCountBad(IEnumerable<string> items) => items.Select(x => x.Length).Count();

            public HashSet<string> DistinctToHashSetBad(IEnumerable<string> items) => items.Distinct().ToHashSet();

            public int ReadByteLoopBad(FileStream stream)
            {
                int sum = 0;
                int b;
                while ((b = stream.ReadByte()) != -1)
                {
                    sum += b;
                }
                return sum;
            }

            public int SingleCharSearchLoopBad(string[] lines)
            {
                int hits = 0;
                foreach (var line in lines)
                {
                    if (line.IndexOf(",") >= 0) hits++;
                }
                return hits;
            }

            public Task WhenAllToListBad(IEnumerable<Task> tasks) => Task.WhenAll(tasks.ToList());

            public string SubstringZeroBad(string input) => input.Substring(0);
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "BadWave15Service.cs");

        Assert.Contains(findings, f => f.Rule == "cs-new-xmlserializer-assembly-leak");
        Assert.Contains(findings, f => f.Rule == "cs-dictionary-keys-then-indexer-loop");
        Assert.Contains(findings, f => f.Rule == "cs-linq-select-then-count-or-any");
        Assert.Contains(findings, f => f.Rule == "cs-linq-distinct-tohashset");
        Assert.Contains(findings, f => f.Rule == "cs-stream-readbyte-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-string-single-char-search-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-task-whenall-tolist-alloc");
        Assert.Contains(findings, f => f.Rule == "cs-string-substring-full-copy");
    }

    [Fact]
    public void ZeroFalsePositivesOnCleanWave15PatternsAndMultiTargetedPreproc()
    {
        var good = """
        using System;
        using System.Collections.Generic;
        using System.IO;
        using System.Linq;
        using System.Text;
        using System.Threading.Tasks;
        using System.Xml.Serialization;

        public class CleanWave15Service
        {
            private static readonly XmlSerializer CachedSerializer = new(typeof(string), new XmlRootAttribute("Root"));
            private static readonly System.Collections.Concurrent.ConcurrentDictionary<Type, XmlSerializer> Cache = new();

            public XmlSerializer XmlCachedDefaultNsGood() => new XmlSerializer(typeof(string), "urn:default");

            public XmlSerializer XmlCachedInConcurrentDictGood(Type t) =>
                Cache.GetOrAdd(t, static type => new XmlSerializer(type, new XmlRootAttribute("Root")));

            public int DictPairsAndMutateGood(Dictionary<string, int> map)
            {
                int total = 0;
                foreach (var (_, val) in map)
                {
                    total += val;
                }
                foreach (var key in map.Keys)
                {
                    map[key] = map[key] + 1;
                }
                return total;
            }

            public int DirectCountGood(IEnumerable<string> items) => items.Count();

            public HashSet<string> DirectToHashSetGood(IEnumerable<string> items) => items.ToHashSet();

            public int BufferedReadGood(FileStream stream)
            {
                Span<byte> buf = stackalloc byte[256];
                int read, sum = 0;
                while ((read = stream.Read(buf)) > 0) sum += read;
                return sum;
            }

            public int CharOverloadAndListContainsGood(string[] lines, List<string> tokens)
            {
                int hits = 0;
                foreach (var line in lines)
                {
                    if (line.IndexOf(',') >= 0) hits++;
                    if (tokens.Contains(",")) hits++;
                }
                return hits;
            }

            public Task WhenAllDirectGood(IEnumerable<Task> tasks) => Task.WhenAll(tasks);

            public string MultiTargetedModernBranchGood(ReadOnlySpan<byte> bytes)
            {
        #if NET8_0_OR_GREATER
                return Encoding.UTF8.GetString(bytes);
        #else
                return Encoding.UTF8.GetString(bytes.ToArray());
        #endif
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "CleanWave15Service.cs");

        Assert.DoesNotContain(findings, f => f.Rule == "cs-new-xmlserializer-assembly-leak");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-dictionary-keys-then-indexer-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-linq-select-then-count-or-any");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-linq-distinct-tohashset");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-stream-readbyte-in-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-string-single-char-search-in-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-task-whenall-tolist-alloc");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-string-substring-full-copy");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-span-toarray-for-encoding-or-convert");
    }
}
