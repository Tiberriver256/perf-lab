using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public class RoslynEcosystemRulesTests
{
    [Fact]
    public void WaveA_StringBuilderAppendToString_ParseSlice_EncodingGetBytes_StringConcatSubstring()
    {
        var bad = """
        using System;
        using System.Globalization;
        using System.Text;

        public class WaveABad {
            public string Run(string[] lines, double[] nums) {
                var sb = new StringBuilder();
                int sum = 0;
                for (int i = 0; i < lines.Length; i++) {
                    sb.Append(nums[i].ToString("G17", CultureInfo.InvariantCulture));
                    sum += int.Parse(lines[i].Substring(1, 3));
                    var span = lines[i].AsSpan(0, 2);
                    sum += double.TryParse(span.ToString(), out var d) ? (int)d : 0;
                    var bytes = Encoding.UTF8.GetBytes(lines[i]);
                    sum += bytes.Length;
                    var combined = string.Concat(lines[i].Substring(0, 2), ":");
                    sb.Append(combined);
                }
                return sb.ToString() + sum;
            }
        }
        """;

        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "WaveABad.cs");
        Assert.Contains(hits, h => h.Rule == "cs-stringbuilder-append-tostring-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-parse-substring-or-span-tostring");
        Assert.Contains(hits, h => h.Rule == "cs-encoding-getbytes-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-string-concat-with-substring");

        var good = """
        using System;
        using System.Globalization;
        using System.Text;

        public class WaveAGood {
            public string Run(string[] lines, double[] nums) {
                var sb = new StringBuilder();
                Span<byte> scratch = stackalloc byte[256];
                int sum = 0;
                for (int i = 0; i < lines.Length; i++) {
                    sb.Append(CultureInfo.InvariantCulture, $"{nums[i]:G17}");
                    sum += int.Parse(lines[i].AsSpan(1, 3));
                    var span = lines[i].AsSpan(0, 2);
                    sum += double.TryParse(span, out var d) ? (int)d : 0;
                    var n = Encoding.UTF8.GetBytes(lines[i], scratch);
                    sum += n;
                    var combined = string.Concat(lines[i].AsSpan(0, 2), ":");
                    sb.Append(combined);
                }
                return sb.ToString() + sum;
            }
        }
        """;

        Assert.Empty(RoslynSyntaxAnalyzer.AnalyzeSource(good, "WaveAGood.cs"));
    }

    [Fact]
    public void WaveB_CtrRegisterLeak_ValueTaskDoubleAwait_LockOverSyncWait_SplitSelectToArray()
    {
        var bad = """
        using System;
        using System.Linq;
        using System.Threading;
        using System.Threading.Tasks;

        public class WaveBBad {
            private readonly object _gate = new();

            public async Task<int> ProcessAsync(ValueTask<int> vt, Task<int> workTask, string csv, CancellationToken ct) {
                ct.Register(() => { });
                var a = await vt;
                var b = await vt;
                int c;
                lock (_gate) {
                    c = workTask.Result;
                }
                var parts = csv.Split(',').Select(s => s.Trim()).ToArray();
                return a + b + c + parts.Length;
            }
        }
        """;

        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "WaveBBad.cs");
        Assert.Contains(hits, h => h.Rule == "cs-ctr-register-without-dispose");
        Assert.Contains(hits, h => h.Rule == "cs-valuetask-multiple-await");
        Assert.Contains(hits, h => h.Rule == "cs-lock-over-sync-wait");
        Assert.Contains(hits, h => h.Rule == "cs-linq-select-toarray-on-split");

        var good = """
        using System;
        using System.Threading;
        using System.Threading.Tasks;

        public class WaveBGood {
            private readonly object _gate = new();

            public async Task<int> ProcessAsync(ValueTask<int> vt, Task<int> workTask, string csv, CancellationToken ct) {
                using var reg = ct.Register(() => { });
                var preserved = vt.Preserve();
                var a = await preserved;
                var c = await workTask;
                lock (_gate) {
                    c += 1;
                }
                var parts = csv.Split(',');
                for (int i = 0; i < parts.Length; i++) parts[i] = parts[i].Trim();
                return a + c + parts.Length;
            }
        }
        """;

        Assert.Empty(RoslynSyntaxAnalyzer.AnalyzeSource(good, "WaveBGood.cs"));
    }

    [Fact]
    public void WaveC_EfSaveChangesInLoop_EfQueryInLoop_SyncFileIoInAsync_ServiceProviderInLoop()
    {
        var bad = """
        using System;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;

        public class WaveCBad {
            private readonly AppDbContext _dbContext = null!;

            public async Task SyncItemsAsync(int[] ids, IServiceProvider serviceProvider) {
                var raw = File.ReadAllText("config.json");
                foreach (var id in ids) {
                    var svc = serviceProvider.GetRequiredService<IMyService>();
                    var existing = await _dbContext.Items.FirstOrDefaultAsync(x => x == id);
                    if (existing == 0) {
                        await _dbContext.SaveChangesAsync();
                    }
                    svc.Touch(raw);
                }
            }
        }

        public interface IMyService { void Touch(string s); }
        public class AppDbContext {
            public IQueryable<int> Items => null!;
            public Task<int> SaveChangesAsync() => Task.FromResult(0);
        }
        public static class FakeEf {
            public static Task<T> FirstOrDefaultAsync<T>(this IQueryable<T> q, Func<T, bool> p) => Task.FromResult(default(T)!);
            public static T GetRequiredService<T>(this IServiceProvider sp) => default!;
        }
        """;

        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "WaveCBad.cs");
        Assert.Contains(hits, h => h.Rule == "cs-ef-savechanges-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-ef-query-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-sync-file-io-in-async");
        Assert.Contains(hits, h => h.Rule == "cs-service-provider-resolve-in-loop");

        var good = """
        using System;
        using System.IO;
        using System.Linq;
        using System.Threading.Tasks;

        public class WaveCGood {
            private readonly AppDbContext _dbContext = null!;

            public async Task SyncItemsAsync(int[] ids, IServiceProvider serviceProvider) {
                var raw = await File.ReadAllTextAsync("config.json");
                var svc = serviceProvider.GetRequiredService<IMyService>();
                var all = await _dbContext.Items.ToListAsync();
                foreach (var item in all) {
                    svc.Touch(raw);
                    _ = item;
                }
                await _dbContext.SaveChangesAsync();
            }
        }
        """;

        Assert.Empty(RoslynSyntaxAnalyzer.AnalyzeSource(good, "WaveCGood.cs"));
    }

    [Fact]
    public void WaveD_AwaitTaskRunInLoop_UiHotPathLinq_DateTimeNowInLoop()
    {
        var bad = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Threading.Tasks;

        public class WaveDBad {
            public async Task RunBatchAsync(int[] items) {
                foreach (var item in items) {
                    var now = DateTime.Now;
                    await Task.Run(() => Console.WriteLine(item + now.Ticks));
                }
            }

            public int MeasureOverride(List<int> children) {
                var sorted = children.OrderBy(x => x).ToList();
                return sorted.Count;
            }
        }
        """;

        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "WaveDBad.cs");
        Assert.Contains(hits, h => h.Rule == "cs-await-task-run-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-datetime-now-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-linq-alloc-in-ui-hot-path");

        var good = """
        using System;
        using System.Collections.Generic;
        using System.Threading.Tasks;

        public class WaveDGood {
            public Task RunBatchAsync(int[] items) {
                var now = DateTime.UtcNow;
                return Task.Run(() => {
                    foreach (var item in items) {
                        Console.WriteLine(item + now.Ticks);
                    }
                });
            }

            public int MeasureOverride(List<int> children) {
                int max = 0;
                for (int i = 0; i < children.Count; i++) {
                    if (children[i] > max) max = children[i];
                }
                return max;
            }
        }
        """;

        Assert.Empty(RoslynSyntaxAnalyzer.AnalyzeSource(good, "WaveDGood.cs"));
    }

    [Fact]
    public void EcosystemPrecisionHardening_ZeroFalsePositives_Across15Repos()
    {
        var good = """
        using System;
        using System.Collections.Generic;
        using System.Linq;
        using System.Threading;
        using System.Threading.Tasks;

        public class HardenedEcosystemGood {
            private readonly object _gate = new();
            private bool _childrenDirty;
            private int[]? _cachedChildren;
            private object? _loader;

            // Non-UI Render (e.g. Redis script rendering) should not trigger UI hot-path rule
            public byte[] Render(ReadOnlySpan<byte> frame) => frame.ToArray();

            // Dirty-cached MeasureOverride only rebuilds when dirty
            public int MeasureOverride(List<int> children) {
                if (_childrenDirty) {
                    _cachedChildren = children.OrderBy(x => x).ToArray();
                    _childrenDirty = false;
                }
                return _cachedChildren?.Length ?? 0;
            }

            // Guarded IsCompletedSuccessfully early-return inside lock is non-blocking
            public bool TryFinish(Task preparation) {
                lock (_gate) {
                    if (!preparation.IsCompletedSuccessfully) return false;
                    preparation.GetAwaiter().GetResult();
                    return true;
                }
            }

            // Local CTS returned to caller owns registration lifetime
            public CancellationTokenSource CreateLinked(IDisposable timer) {
                var cts = new CancellationTokenSource();
                cts.Token.Register(static t => ((IDisposable)t!).Dispose(), timer);
                return cts;
            }

            // Lazy-cached DI lookup and chunked EF batching with ChangeTracker.Clear()
            public async Task ProcessBatchesAsync(int[] allIds, FakeDbContext dbContext, IServiceProvider serviceProvider) {
                foreach (var batch in allIds.Chunk(100)) {
                    _loader ??= serviceProvider.GetService(typeof(object));
                    var rows = await dbContext.Items.Where(e => batch.Contains(e)).ToListAsync();
                    foreach (var r in rows) { _ = r; }
                    await dbContext.SaveChangesAsync();
                    dbContext.ChangeTracker.Clear();
                }
            }
        }

        public class FakeTracker { public void Clear() { } }
        public class FakeDbContext {
            public IQueryable<int> Items => null!;
            public FakeTracker ChangeTracker { get; } = new();
            public Task<int> SaveChangesAsync() => Task.FromResult(0);
        }
        """;

        Assert.Empty(RoslynSyntaxAnalyzer.AnalyzeSource(good, "HardenedEcosystemGood.cs"));
    }
}
