using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public sealed class RoslynSystemsAndDesktopRulesTests
{
    [Fact]
    public void Wave5_SystemsAndDesktopRules_DetectRealIssues_WithZeroFalsePositives()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.Drawing;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;

        public class SystemsService
        {
            private readonly HashSet<string> _seen = new();
            private readonly Dictionary<string, int> _counts = new();

            public string HexBad(byte[] hash) =>
                BitConverter.ToString(hash).Replace("-", "");

            public string SplitFirstBad(string path) =>
                path.Split('/')[0];

            public string SplitLastBad(string name) =>
                name.Split('.').Last();

            public Task<int> TaskRunPassthroughBad() =>
                Task.Run(async () => await ComputeAsync());

            public void PaintGdiLeak(Graphics g)
            {
                var brush = new SolidBrush(Color.Red);
                g.FillRectangle(brush, 0, 0, 10, 10);
            }

            public void DoubleHashLookups(string key)
            {
                if (!_seen.Contains(key))
                {
                    _seen.Add(key);
                }

                if (_counts.ContainsKey(key))
                {
                    _counts.Remove(key);
                }
            }

            public async Task<string> SyncStreamInAsync(StreamReader reader, Stream input, Stream output)
            {
                await Task.Yield();
                input.CopyTo(output);
                return reader.ReadToEnd();
            }

            public string ReplaceChainInLoop(string[] lines)
            {
                string last = "";
                foreach (var line in lines)
                {
                    last = line.Replace("a", "b").Replace("c", "d").Replace("e", "f");
                }
                return last;
            }

            private static Task<int> ComputeAsync() => Task.FromResult(1);
        }
        """;

        var findings = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "SystemsService.cs");
        Assert.Contains(findings, f => f.Rule == "cs-bitconverter-hex-alloc");
        Assert.Equal(2, findings.Count(f => f.Rule == "cs-string-split-single-element"));
        Assert.Contains(findings, f => f.Rule == "cs-task-run-async-passthrough");
        Assert.Contains(findings, f => f.Rule == "cs-gdi-resource-without-dispose");
        Assert.Contains(findings, f => f.Rule == "cs-hashset-contains-then-mutate");
        Assert.Contains(findings, f => f.Rule == "cs-dict-containskey-then-remove");
        Assert.Equal(2, findings.Count(f => f.Rule == "cs-sync-stream-read-in-async"));
        Assert.Contains(findings, f => f.Rule == "cs-string-replace-chain-in-loop");

        var good = """
        using System;
        using System.Collections.Generic;
        using System.Drawing;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;

        public class CleanSystemsService
        {
            private readonly HashSet<string> _seen = new();
            private readonly Dictionary<string, int> _counts = new();

            public string HexGood(byte[] hash) => Convert.ToHexString(hash);

            public string SplitLimitedGood(string path) => path.Split('/', 2)[0];

            public Task<int> TaskRunGood() => Task.Run(() => ComputeAsync());

            public void PaintGdiGood(Graphics g)
            {
                using var brush = new SolidBrush(Color.Red);
                g.FillRectangle(brush, 0, 0, 10, 10);

                Brush? penBrush = new SolidBrush(Color.Green);
                try { g.FillRectangle(penBrush, 0, 0, 5, 5); }
                finally { penBrush?.Dispose(); }
            }

            public SolidBrush CreateBrushReturnedGood() => new SolidBrush(Color.Blue);

            public void SingleHashLookups(string key)
            {
                if (_seen.Add(key))
                {
                    _counts.Remove(key);
                }
            }

            public async Task<string> AsyncStreamAndMemoryGood(StreamReader reader, Stream input, Stream output, string text, byte[] buf)
            {
                await input.CopyToAsync(output);
                "hdr"u8.CopyTo(buf);
                buf.AsMemory().CopyTo(buf);
                using var memReader = new StringReader(text);
                var mem = memReader.ReadToEnd();
                return mem + await reader.ReadToEndAsync();
            }

            public async Task WatchAsync(IAsyncEnumerable<int> updates)
            {
                await foreach (var _ in updates)
                {
                    StateHasChanged();
                }
            }

            private void StateHasChanged() { }
            private static Task<int> ComputeAsync() => Task.FromResult(1);
        }
        """;

        var cleanFindings = RoslynSyntaxAnalyzer.AnalyzeSource(good, "CleanSystemsService.cs");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-bitconverter-hex-alloc");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-string-split-single-element");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-task-run-async-passthrough");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-gdi-resource-without-dispose");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-hashset-contains-then-mutate");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-dict-containskey-then-remove");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-sync-stream-read-in-async");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-string-replace-chain-in-loop");
        Assert.DoesNotContain(cleanFindings, f => f.Rule == "cs-blazor-statehaschanged-in-loop");
    }
}
