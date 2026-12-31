using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public class RoslynLoggingAndResourceRulesTests
{
    [Fact]
    public void DetectsWave13LoggingResourceAndAllocationPatterns()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.Diagnostics;
        using System.IO;
        using System.Linq;
        using Microsoft.EntityFrameworkCore;

        public class BadWave13Service
        {
            private readonly ILogger _logger;
            private readonly AppDbContext _dbContext;

            public void LogInterpolatedBad(int userId)
            {
                _logger.LogInformation($"Processing user {userId}");
            }

            public void EfAddInLoopBad(List<User> users)
            {
                foreach (var u in users)
                {
                    _dbContext.Users.Add(u);
                }
            }

            public string StreamWithoutDisposeBad(string path)
            {
                var reader = new StreamReader(path);
                return reader.ReadToEnd();
            }

            public string[] InlineSplitArrayBad(string csv)
            {
                return csv.Split(new[] { ',', ';' });
            }

            public string GuidReplaceBad()
            {
                return Guid.NewGuid().ToString().Replace("-", "");
            }

            public int[] DoubleMaterializeBad(IEnumerable<int> xs)
            {
                return xs.Where(x => x > 0).ToList().ToArray();
            }

            public long StopwatchInLoopBad(int n)
            {
                long total = 0;
                for (int i = 0; i < n; i++)
                {
                    var sw = Stopwatch.StartNew();
                    total += sw.ElapsedTicks;
                }
                return total;
            }

            public byte[] RepeatMaterializeBad(int n)
            {
                return Enumerable.Repeat((byte)0, n).ToArray();
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "BadWave13Service.cs");

        Assert.Contains(findings, f => f.Rule == "cs-logger-interpolated-string");
        Assert.Contains(findings, f => f.Rule == "cs-ef-add-or-remove-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-stream-or-reader-without-dispose");
        Assert.Contains(findings, f => f.Rule == "cs-string-split-inline-array-alloc");
        Assert.Contains(findings, f => f.Rule == "cs-guid-newguid-tostring-replace");
        Assert.Contains(findings, f => f.Rule == "cs-double-collection-materialize");
        Assert.Contains(findings, f => f.Rule == "cs-stopwatch-alloc-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-enumerable-repeat-materialize");
    }

    [Fact]
    public void ZeroFalsePositivesOnCleanWave13Patterns()
    {
        var good = """
        using System;
        using System.Collections.Generic;
        using System.Diagnostics;
        using System.IO;
        using System.Linq;
        using Microsoft.EntityFrameworkCore;

        public class CleanWave13Service
        {
            private static readonly char[] Separators = [',', ';'];
            private readonly ILogger _logger;
            private readonly AppDbContext _dbContext;

            public void StructuredLoggingGood(int userId)
            {
                _logger.LogInformation("Processing user {UserId}", userId);
                _logger.LogDebug($"Constant message without holes");
            }

            public void EfBatchAndListAddGood(List<User> users)
            {
                _dbContext.Users.AddRange(users);

                var copy = new List<User>(users.Count);
                foreach (var u in users)
                {
                    copy.Add(u);
                }
            }

            public string StreamProperlyDisposedGood(string path)
            {
                using var fs = File.OpenRead(path);
                using var reader = new StreamReader(fs);
                return reader.ReadToEnd();
            }

            public string StreamOwnershipTransferredGood(string path)
            {
                var fs = File.OpenRead(path);
                using var reader = new StreamReader(fs);
                return reader.ReadLine() ?? string.Empty;
            }

            public async System.Threading.Tasks.Task StreamAwaitUsingConfigureAwaitGood(string path)
            {
                var stream = File.Create(path);
                await using var _ = stream.ConfigureAwait(false);
                await stream.WriteAsync(new byte[4]).ConfigureAwait(false);
            }

            public string[] CachedSplitGood(string csv)
            {
                return csv.Split(Separators);
            }

            public string GuidFormatNGood()
            {
                return Guid.NewGuid().ToString("N");
            }

            public int[] SingleMaterializeGood(IEnumerable<int> xs)
            {
                return xs.Where(x => x > 0).ToArray();
            }

            public double StopwatchTimestampGood(int n)
            {
                double total = 0;
                for (int i = 0; i < n; i++)
                {
                    var start = Stopwatch.GetTimestamp();
                    total += Stopwatch.GetElapsedTime(start).TotalMilliseconds;
                }
                return total;
            }

            public byte[] DirectArrayAllocGood(int n)
            {
                var buf = new byte[n];
                Array.Fill(buf, (byte)1);
                return buf;
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "CleanWave13Service.cs");

        Assert.DoesNotContain(findings, f => f.Rule == "cs-logger-interpolated-string");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-ef-add-or-remove-in-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-stream-or-reader-without-dispose");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-string-split-inline-array-alloc");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-guid-newguid-tostring-replace");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-double-collection-materialize");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-stopwatch-alloc-in-loop");
        Assert.DoesNotContain(findings, f => f.Rule == "cs-enumerable-repeat-materialize");
    }
}
