using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public sealed class RoslynAdvancedPerfRulesTests
{
    [Fact]
    public void Waves8And9_AdvancedRules_DetectRealIssues_WithZeroFalsePositives()
    {
        var bad = """
        using System;
        using System.Linq;
        using System.Security.Cryptography;
        using System.Security.Cryptography.X509Certificates;
        using System.Threading;
        using System.Threading.Tasks;

        public class AdvancedService
        {
            public bool CryptoLeak(X509Certificate2 cert)
            {
                var chain = new X509Chain();
                return chain.Build(cert);
            }

            public byte[] OneShotHashBad(byte[] data)
            {
                using var sha = SHA256.Create();
                return sha.ComputeHash(data);
            }

            public int[] EmptyToArrayBad() => Enumerable.Empty<int>().ToArray();

            public string FormatToStringBad(int count) =>
                string.Format("Count={0}", count.ToString());

            public async void FireAndForgetBad()
            {
                await Task.Delay(10);
            }

            public void ForceGcBad()
            {
                GC.Collect();
            }

            public void SpawnThreadsInLoop(int n)
            {
                for (int i = 0; i < n; i++)
                {
                    var t = new Thread(() => { });
                    t.Start();
                }
            }

            public string EnumToLowerInLoop(DayOfWeek[] days)
            {
                string last = "";
                foreach (var d in days)
                {
                    last = d.ToString().ToLowerInvariant();
                }
                return last;
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "AdvancedService.cs");
        Assert.Contains(findings, f => f.Rule == "cs-crypto-resource-without-dispose");
        Assert.Contains(findings, f => f.Rule == "cs-hash-create-instead-of-static-hashdata");
        Assert.Contains(findings, f => f.Rule == "cs-enumerable-empty-materialize");
        Assert.Contains(findings, f => f.Rule == "cs-string-format-tostring-arg");
        Assert.Contains(findings, f => f.Rule == "cs-async-void-non-event-handler");
        Assert.Contains(findings, f => f.Rule == "cs-gc-collect-in-prod");
        Assert.Contains(findings, f => f.Rule == "cs-new-thread-in-loop");
        Assert.Contains(findings, f => f.Rule == "cs-enum-tostring-tolower-alloc");

        var good = """
        using System;
        using System.Security.Cryptography;
        using System.Security.Cryptography.X509Certificates;
        using System.Threading.Tasks;

        public class CleanAdvancedService
        {
            public bool CryptoGood(X509Certificate2 cert)
            {
                using var chain = new X509Chain();
                return chain.Build(cert);
            }

            public byte[] OneShotHashGood(byte[] data) => SHA256.HashData(data);

            public int[] EmptyArrayGood() => Array.Empty<int>();

            public string FormatDirectGood(int count) => $"Count={count}";

            public async void Button_Click(object? sender, EventArgs e)
            {
                await Task.Delay(10);
            }

            public void TrimMemory()
            {
                GC.Collect();
            }
        }
        """;

        var cleanFindings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "CleanAdvancedService.cs");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-crypto-resource-without-dispose");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-hash-create-instead-of-static-hashdata");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-enumerable-empty-materialize");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-string-format-tostring-arg");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-async-void-non-event-handler");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-gc-collect-in-prod");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-new-thread-in-loop");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-enum-tostring-tolower-alloc");
    }
}
