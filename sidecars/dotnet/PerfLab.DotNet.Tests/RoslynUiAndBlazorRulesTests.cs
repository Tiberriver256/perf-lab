using PerfLab.DotNet.Analyzers;
using Xunit;

namespace PerfLab.DotNet.Tests;

public class RoslynUiAndBlazorRulesTests
{
    [Fact]
    public void Wave1_BlazorRules_DetectAndZeroFP()
    {
        var bad = """
        using System;
        using System.Threading.Tasks;

        public class BadBlazorComponent {
            private IJSObjectReference? _module;
            private readonly IJSRuntime _jsRuntime = null!;

            protected override async Task OnAfterRenderAsync(bool firstRender) {
                _module = await _jsRuntime.InvokeAsync<IJSObjectReference>("import", "./comp.js");
                StateHasChanged();
            }

            public async Task UpdateAllAsync(string[] ids) {
                foreach (var id in ids) {
                    await _jsRuntime.InvokeVoidAsync("focusEl", id);
                    StateHasChanged();
                }
            }
        }

        public interface IJSRuntime {
            ValueTask<T> InvokeAsync<T>(string id, params object[] args);
            ValueTask InvokeVoidAsync(string id, params object[] args);
        }
        public interface IJSObjectReference : IAsyncDisposable { }
        """;

        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "BadBlazorComponent.cs");
        Assert.Contains(hits, h => h.Rule == "cs-blazor-jsmodule-without-dispose");
        Assert.Contains(hits, h => h.Rule == "cs-blazor-onafterrender-missing-firstrender-guard");
        Assert.Contains(hits, h => h.Rule == "cs-blazor-jsinterop-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-blazor-statehaschanged-in-loop");

        var good = """
        using System;
        using System.Threading;
        using System.Threading.Tasks;

        public class GoodBlazorComponent : IAsyncDisposable {
            private IJSObjectReference? _module;
            private readonly IJSRuntime _jsRuntime = null!;

            protected override async Task OnAfterRenderAsync(bool firstRender) {
                if (firstRender) {
                    _module = await _jsRuntime.InvokeAsync<IJSObjectReference>("import", "./comp.js");
                }
            }

            public async Task UpdateAllAsync(string[] ids) {
                await _jsRuntime.InvokeVoidAsync("focusBatch", ids);
                StateHasChanged();
            }

            public async Task PollLoopAsync(CancellationToken ct) {
                while (!ct.IsCancellationRequested) {
                    await Task.Delay(1000, ct);
                    StateHasChanged();
                }
            }

            public async ValueTask DisposeAsync() {
                if (_module is not null) await _module.DisposeAsync();
            }
        }
        """;

        Assert.Empty(RoslynSyntaxAnalyzer.AnalyzeSource(good, "GoodBlazorComponent.cs"));
    }

    [Fact]
    public void Wave1_WpfAndMauiRules_DetectAndZeroFP()
    {
        var bad = """
        using System;
        using System.Collections.ObjectModel;
        using System.Windows.Media;

        public class BadWpfMauiControl {
            public event EventHandler<CustomEventArgs>? Changed;
            private readonly ObservableCollection<string> _items = new();

            public void OnRender(object dc) {
                var brush = new SolidColorBrush();
                _ = brush;
            }

            public void BindItems(ButtonStub[] buttons, string[] names) {
                foreach (var btn in buttons) {
                    btn.Clicked += (s, e) => OnClick();
                }
                foreach (var n in names) {
                    _items.Add(n);
                }
            }

            public void RaiseChanged(int v) {
                var args = new CustomEventArgs(v);
                Changed?.Invoke(this, args);
            }

            private void OnClick() { }
        }

        public sealed class CustomEventArgs(int v) : EventArgs { public int Value { get; } = v; }
        public sealed class ButtonStub { public event EventHandler? Clicked; }
        public sealed class SolidColorBrush { public void Freeze() { } }
        """;

        var hits = RoslynSyntaxAnalyzer.AnalyzeSource(bad, "BadWpfMauiControl.cs");
        Assert.Contains(hits, h => h.Rule == "cs-wpf-unfrozen-freezable-in-render");
        Assert.Contains(hits, h => h.Rule == "cs-ui-event-subscribe-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-wpf-maui-observablecollection-add-in-loop");
        Assert.Contains(hits, h => h.Rule == "cs-ui-unconditional-eventargs-alloc");

        var good = """
        using System;
        using System.Collections.Generic;
        using System.Collections.ObjectModel;
        using System.Windows.Media;

        public class GoodWpfMauiControl {
            public event EventHandler<CustomEventArgs>? Changed;
            private ObservableCollection<string> _items = new();
            private readonly EventHandler _handler;

            public GoodWpfMauiControl() { _handler = OnClick; }

            public void OnRender(object dc) {
                var brush = new SolidColorBrush();
                brush.Freeze();
                _ = brush;
            }

            public void BindItems(ButtonStub[] buttons, string[] names) {
                foreach (var btn in buttons) {
                    btn.Clicked += _handler;
                }
                var list = new List<string>(names.Length);
                foreach (var n in names) list.Add(n);
                _items = new ObservableCollection<string>(list);
            }

            public void RaiseChanged(int v) {
                if (Changed is not null) {
                    Changed.Invoke(this, new CustomEventArgs(v));
                }
            }

            private void OnClick(object? s, EventArgs e) { }
        }
        """;

        Assert.Empty(RoslynSyntaxAnalyzer.AnalyzeSource(good, "GoodWpfMauiControl.cs"));
    }
}
