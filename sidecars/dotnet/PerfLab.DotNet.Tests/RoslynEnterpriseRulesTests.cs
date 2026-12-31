using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public sealed class RoslynEnterpriseRulesTests
{
    [Fact]
    public void Wave4_EnterpriseRules_DetectRealIssues_WithZeroFalsePositives()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.Globalization;
        using System.Linq;
        using System.Net.Http;
        using System.Text.Json;
        using System.Text.RegularExpressions;
        using System.Threading;
        using System.Threading.Tasks;
        using Dapper;

        public class EnterpriseService
        {
            public object? DapperBad(IDbConnection conn, string sql) =>
                conn.Query<object>(sql).FirstOrDefault();

            public string CultureBad(decimal price) =>
                price.ToString("C", new CultureInfo("en-US"));

            public async Task SleepBadAsync()
            {
                await Task.Yield();
                Thread.Sleep(50);
            }

            public bool CompiledRegexBad(string input)
            {
                var rx = new Regex(@"^\d+$", RegexOptions.Compiled);
                return rx.IsMatch(input);
            }

            public string JsonDocLeak(string json)
            {
                var doc = JsonDocument.Parse(json);
                return doc.RootElement.GetProperty("name").GetString()!;
            }

            public async Task<object?> ReadStringThenDeserializeAsync(HttpResponseMessage resp)
            {
                var payload = await resp.Content.ReadAsStringAsync();
                return JsonSerializer.Deserialize<object>(payload);
            }

            public List<object> ActivatorLoop(Type[] types)
            {
                var list = new List<object>();
                foreach (var t in types)
                {
                    list.Add(Activator.CreateInstance(t)!);
                }
                return list;
            }

            public async Task<int> EfToListCountAsync(IQueryable<string> q)
            {
                return (await q.ToListAsync()).Count;
            }

            public async Task<bool> EfToListLocalAnyAsync(IQueryable<string> q)
            {
                var rows = await q.ToListAsync();
                return rows.Any();
            }
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "EnterpriseService.cs");
        Assert.Contains(findings, f => f.Rule == "cs-dapper-query-then-single");
        Assert.Contains(findings, f => f.Rule == "cs-new-cultureinfo-allocation");
        Assert.Contains(findings, f => f.Rule == "cs-thread-sleep-in-async");
        Assert.Contains(findings, f => f.Rule == "cs-regex-compiled-in-method");
        Assert.Contains(findings, f => f.Rule == "cs-json-document-without-dispose");
        Assert.Contains(findings, f => f.Rule == "cs-httpclient-readasstring-then-deserialize");
        Assert.Contains(findings, f => f.Rule == "cs-activator-createinstance-in-loop");
        Assert.Equal(2, findings.Count(f => f.Rule == "cs-ef-tolist-before-count-or-any"));

        var good = """
        using System;
        using System.Collections.Concurrent;
        using System.Collections.Generic;
        using System.Globalization;
        using System.Linq;
        using System.Net.Http;
        using System.Text.Json;
        using System.Text.RegularExpressions;
        using System.Threading;
        using System.Threading.Tasks;
        using Dapper;

        public class CleanEnterpriseService
        {
            private static readonly Regex CachedRx = new(@"^\d+$", RegexOptions.Compiled);
            private static readonly ConcurrentDictionary<string, Regex> RxCache = new();

            public object? DapperGood(IDbConnection conn, string sql) =>
                conn.QueryFirstOrDefault<object>(sql);

            public string CultureGood(decimal price) =>
                price.ToString("C", CultureInfo.GetCultureInfo("en-US"));

            public async Task DelayGoodAsync(CancellationToken ct)
            {
                await Task.Delay(50, ct);
            }

            public Regex CachedCompiledRegex(string pat) =>
                RxCache.GetOrAdd(pat, p => new Regex(p, RegexOptions.Compiled));

            public string JsonDocGood(string json)
            {
                using var doc = JsonDocument.Parse(json);
                return doc.RootElement.GetProperty("name").GetString()!;
            }

            public JsonDocument JsonDocReturnedGood(string json)
            {
                var doc = JsonDocument.Parse(json);
                return doc;
            }

            public async Task<(string raw, object? obj)> ReadStringUsedTwiceAsync(HttpResponseMessage resp)
            {
                var payload = await resp.Content.ReadAsStringAsync();
                return (payload, JsonSerializer.Deserialize<object>(payload));
            }

            public async Task<(int, string)> WhenAllResultNotSyncOverAsync(Task<int> aTask, Task<string> bTask)
            {
                await Task.WhenAll(aTask, bTask);
                return (aTask.Result, bTask.Result);
            }

            public async Task<int> EfCountGoodAsync(IQueryable<string> q)
            {
                return await q.CountAsync();
            }
        }
        """;

        var cleanFindings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "CleanEnterpriseService.cs");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-dapper-query-then-single");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-new-cultureinfo-allocation");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-thread-sleep-in-async");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-regex-compiled-in-method");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-json-document-without-dispose");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-httpclient-readasstring-then-deserialize");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-activator-createinstance-in-loop");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-ef-tolist-before-count-or-any");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-sync-over-async");
    }
}
