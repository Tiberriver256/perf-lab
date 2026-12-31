using System.Collections.Frozen;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Partial methods of <see cref="UnifiedPerfSyntaxWalker"/> implementing 8 WPF, .NET MAUI,
/// and Blazor component library performance rules mined from Wave 1 (dotnet/wpf, dotnet/maui,
/// MudBlazor, fluentui-blazor, CommunityToolkit.Maui, radzen-blazor).
/// Runs inside the single shared syntax tree pass with zero re-parse overhead.
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private static readonly FrozenSet<string> WpfFreezableTypes = FrozenSet.ToFrozenSet(
    [
        "SolidColorBrush",
        "LinearGradientBrush",
        "RadialGradientBrush",
        "Pen",
        "PathGeometry",
        "GeometryGroup",
        "StreamGeometry",
        "MatrixTransform",
        "ScaleTransform",
        "TranslateTransform",
        "RotateTransform",
    ], StringComparer.Ordinal);

    private void CheckUiTypeDeclaration(TypeDeclarationSyntax node)
    {
        // Wave 1 Rule 4 (mined from fluentui-blazor#5502): class holding an IJSObjectReference field without DisposeAsync
        var hasJsObjRefField = false;
        FieldDeclarationSyntax? jsFieldNode = null;
        var hasDisposeAsync = false;

        foreach (var member in node.Members)
        {
            if (member is FieldDeclarationSyntax f)
            {
                var simpleType = SyntaxNodeHelpers.GetSimpleTypeName(f.Declaration.Type);
                if (simpleType == "IJSObjectReference")
                {
                    hasJsObjRefField = true;
                    jsFieldNode = f;
                }
            }
            else if (member is MethodDeclarationSyntax m
                && m.Identifier.Text is "DisposeAsync" or "DisposeAsyncCore" or "Dispose")
            {
                hasDisposeAsync = true;
            }
        }

        if (hasJsObjRefField && !hasDisposeAsync && jsFieldNode != null)
        {
            // Skip partial classes where DisposeAsync may live in the companion `.razor` or partial `.cs` file
            if (!node.Modifiers.Any(SyntaxKind.PartialKeyword))
            {
                Add(
                    rule: "cs-blazor-jsmodule-without-dispose",
                    severity: "high",
                    score: 86,
                    node: jsFieldNode,
                    message: "Type holds an `IJSObjectReference` field without implementing `DisposeAsync()` / `IAsyncDisposable`, leaking the JS module reference in the browser runtime.",
                    fix: "Implement `IAsyncDisposable` and `await _module.DisposeAsync()` (catching `JSDisconnectedException`) when the component/service is disposed."
                );
            }
        }
    }

    private void CheckUiMethodDeclaration(MethodDeclarationSyntax node)
    {
        // Wave 1 Rule 3: OnAfterRender / OnAfterRenderAsync calling StateHasChanged or JS interop import without checking firstRender
        var mName = node.Identifier.Text;
        if (mName is not ("OnAfterRender" or "OnAfterRenderAsync")) return;
        if (node.ParameterList.Parameters.Count != 1) return;
        var body = (SyntaxNode?)node.Body ?? node.ExpressionBody;
        if (body == null) return;

        var firstRenderParam = node.ParameterList.Parameters[0].Identifier.Text;
        var usesFirstRender = false;
        InvocationExpressionSyntax? riskyCall = null;

        foreach (var token in body.DescendantTokens())
        {
            if (token.IsKind(SyntaxKind.IdentifierToken) && token.Text == firstRenderParam)
            {
                usesFirstRender = true;
                break;
            }
        }
        if (usesFirstRender) return;

        foreach (var inv in body.DescendantNodes().OfType<InvocationExpressionSyntax>())
        {
            if (inv.Expression is IdentifierNameSyntax { Identifier.Text: "StateHasChanged" })
            {
                riskyCall = inv;
                break;
            }
            if (inv.Expression is MemberAccessExpressionSyntax ma
                && ma.Name.Identifier.Text is "InvokeAsync" or "InvokeVoidAsync"
                && inv.ArgumentList.Arguments.Count >= 1
                && inv.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax lit
                && lit.IsKind(SyntaxKind.StringLiteralExpression)
                && lit.Token.ValueText == "import")
            {
                riskyCall = inv;
                break;
            }
        }

        if (riskyCall != null)
        {
            // Skip lazy-init null guards like `if (_jsModule is null) { _jsModule = await JSRuntime.InvokeAsync("import", ...); }`
            var isNullGuarded = riskyCall.Ancestors().TakeWhile(a => a != node).OfType<IfStatementSyntax>()
                .Any(ifStmt => ifStmt.Condition.DescendantTokens().Any(t => t.IsKind(SyntaxKind.NullKeyword)));
            if (isNullGuarded) return;

            _methodStack.Push(new MethodContext { Name = mName });
            Add(
                rule: "cs-blazor-onafterrender-missing-firstrender-guard",
                severity: "high",
                score: 88,
                node: riskyCall,
                message: $"`{mName}` invokes `StateHasChanged` or JS module `import` without checking `{firstRenderParam}`, risking infinite re-render loops or repeated JS interop on every render.",
                fix: $"Guard with `if ({firstRenderParam})` (or a state-changed dirty flag) so it does not re-trigger on every render."
            );
            _methodStack.Pop();
        }
    }

    private void CheckUiEventArgsBeforeNullConditional(SyntaxNode body)
    {
        // Wave 1 Rule 7 (mined from maui#42541): `var args = new FooEventArgs(...); SomeEvent?.Invoke(this, args);`
        if (body is not BlockSyntax block) return;

        for (var i = 0; i < block.Statements.Count - 1; i++)
        {
            if (block.Statements[i] is not LocalDeclarationStatementSyntax decl) continue;
            if (decl.Declaration.Variables.Count != 1) continue;

            var v = decl.Declaration.Variables[0];
            if (v.Initializer?.Value is not ObjectCreationExpressionSyntax objCreate) continue;
            var createdType = SyntaxNodeHelpers.GetSimpleTypeName(objCreate.Type);
            if (!createdType.EndsWith("EventArgs", StringComparison.Ordinal)) continue;

            var varName = v.Identifier.Text;
            if (block.Statements[i + 1] is ExpressionStatementSyntax
                {
                    Expression: ConditionalAccessExpressionSyntax
                    {
                        WhenNotNull: InvocationExpressionSyntax
                        {
                            Expression: MemberBindingExpressionSyntax { Name.Identifier.Text: "Invoke" }
                        } invokeCall
                    }
                }
                && invokeCall.ArgumentList.Arguments.Any(a => SyntaxNodeHelpers.TryGetSimpleIdentifier(a.Expression, out var aid) && aid == varName))
            {
                // Verify `varName` is not used anywhere else in the block after statement i+1
                var usedLater = false;
                for (var j = i + 2; j < block.Statements.Count; j++)
                {
                    if (SyntaxNodeHelpers.ExpressionContainsIdentifier(block.Statements[j], varName))
                    {
                        usedLater = true;
                        break;
                    }
                }

                if (!usedLater && !IsCold(decl))
                {
                    Add(
                        rule: "cs-ui-unconditional-eventargs-alloc",
                        severity: _loopDepth > 0 ? "high" : "medium",
                        score: _loopDepth > 0 ? 84 : 74,
                        node: objCreate,
                        message: $"Allocating `new {createdType}(...)` before null-conditional `Event?.Invoke(...)` allocates an `EventArgs` instance even when there are zero subscribers.",
                        fix: $"Guard with `if (Event is not null)` or inline `Event?.Invoke(this, new {createdType}(...))` so allocation is skipped when no listeners are attached."
                    );
                }
            }
        }
    }

    private void CheckUiAssignment(AssignmentExpressionSyntax node)
    {
        // Wave 1 Rule 6 (mined from maui#42604): subscribing an anonymous lambda with `+=` inside a loop
        if (_loopDepth > 0
            && node.IsKind(SyntaxKind.AddAssignmentExpression)
            && node.Right is LambdaExpressionSyntax
            && node.Left is MemberAccessExpressionSyntax
            && !IsCold(node))
        {
            Add(
                rule: "cs-ui-event-subscribe-in-loop",
                severity: "high",
                score: 86,
                node: node,
                message: "Subscribing an inline lambda via `+=` inside a loop allocates a delegate/closure per item and cannot be unsubscribed via `-=` (event-handler memory leak).",
                fix: "Cache a named handler delegate outside the loop and unsubscribe it with `-=` during cleanup/disposal."
            );
        }
    }

    private void CheckUiObjectCreation(ObjectCreationExpressionSyntax node, string simpleType)
    {
        // Wave 1 Rule 5: Unfrozen WPF Freezable (SolidColorBrush/Pen/Geometry/Transform) in render hot path or loop
        if (!WpfFreezableTypes.Contains(simpleType)) return;
        if (_uiHotPathDepth == 0 && _loopDepth == 0) return;
        if (node.Parent is ReturnStatementSyntax or ArrowExpressionClauseSyntax) return;

        // Check if `.Freeze()` is called on this local or enclosing block
        var enclosingBlock = node.Ancestors().OfType<BlockSyntax>().FirstOrDefault();
        if (enclosingBlock != null && SyntaxNodeHelpers.ExpressionContainsIdentifier(enclosingBlock, "Freeze"))
        {
            return;
        }

        // Only fire when WPF/System.Windows.Media context is present (avoid colliding with Avalonia/MAUI SolidColorBrush which has no Freeze())
        if (!relPath.Contains("wpf", StringComparison.OrdinalIgnoreCase)
            && !FileHasWpfUsing)
        {
            return;
        }

        Add(
            rule: "cs-wpf-unfrozen-freezable-in-render",
            severity: "high",
            score: 84,
            node: node,
            message: $"Creating an unfrozen WPF `{simpleType}` inside a render/layout hot path or loop attaches change-notification hooks and allocates per frame.",
            fix: $"Hoist a `static readonly` frozen instance (`brush.Freeze()`) or call `.Freeze()` immediately after construction."
        );
    }

    private void CheckUiInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Wave 1 Rule 1: Blazor IJSRuntime / IJSObjectReference InvokeAsync / InvokeVoidAsync inside a loop
        if (_loopDepth > 0
            && methodName is "InvokeAsync" or "InvokeVoidAsync"
            && node.ArgumentList.Arguments.Count >= 1
            && node.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax { Token.RawKind: (int)SyntaxKind.StringLiteralToken }
            && IsJsInteropReceiver(ma.Expression))
        {
            Add(
                rule: "cs-blazor-jsinterop-in-loop",
                severity: "critical",
                score: 92,
                node: node,
                message: $"Calling Blazor JS interop `.{methodName}(...)` inside a loop triggers N sequential JSON-serialized round-trips across the WebAssembly/SignalR boundary.",
                fix: "Collect the items/commands into a single payload and invoke one batched JS interop function outside the loop."
            );
        }

        // Wave 1 Rule 8: ObservableCollection<T>.Add(...) / .Remove(...) inside a loop
        if (_loopDepth > 0
            && methodName is "Add" or "Remove"
            && node.ArgumentList.Arguments.Count == 1
            && ma.Expression is IdentifierNameSyntax obsId
            && IsKnownObservableCollection(obsId.Identifier.Text))
        {
            Add(
                rule: "cs-wpf-maui-observablecollection-add-in-loop",
                severity: "high",
                score: 84,
                node: node,
                message: $"Calling `{obsId.Identifier.Text}.{methodName}(...)` on an `ObservableCollection<T>` inside a loop fires `CollectionChanged` and UI binding/layout updates on every iteration.",
                fix: "Build the items in a `List<T>` first and construct/replace the `ObservableCollection<T>` once, or use a batching `AddRange` collection."
            );
        }
    }

    private void CheckUiIdentifierInvocation(InvocationExpressionSyntax node, string methodName)
    {
        // Wave 1 Rule 2: Blazor StateHasChanged() inside a loop (skipping streaming/timer while loops with Task.Delay/WaitForNextTickAsync)
        if (_loopDepth > 0 && methodName == "StateHasChanged" && node.ArgumentList.Arguments.Count == 0)
        {
            var loopNode = node.Ancestors().FirstOrDefault(a =>
                a is ForStatementSyntax or ForEachStatementSyntax or WhileStatementSyntax or DoStatementSyntax);
            if (loopNode is ForEachStatementSyntax fe && fe.AwaitKeyword.IsKind(SyntaxKind.AwaitKeyword))
            {
                return;
            }
            if (loopNode is WhileStatementSyntax { Condition: var cond } && cond.DescendantNodesAndSelf().OfType<AwaitExpressionSyntax>().Any())
            {
                return;
            }
            if (loopNode is WhileStatementSyntax or DoStatementSyntax
                && (SyntaxNodeHelpers.ExpressionContainsIdentifier(loopNode, "Delay")
                    || SyntaxNodeHelpers.ExpressionContainsIdentifier(loopNode, "WaitForNextTickAsync")
                    || SyntaxNodeHelpers.ExpressionContainsIdentifier(loopNode, "ReadAsync")
                    || SyntaxNodeHelpers.ExpressionContainsIdentifier(loopNode, "MoveNextAsync")))
            {
                return;
            }

            Add(
                rule: "cs-blazor-statehaschanged-in-loop",
                severity: "high",
                score: 88,
                node: node,
                message: "Calling `StateHasChanged()` inside a loop queues a full Blazor RenderTree diff on every iteration.",
                fix: "Apply all state mutations inside the loop and call `StateHasChanged()` once after the loop completes."
            );
        }
    }

    private static bool IsJsInteropReceiver(ExpressionSyntax expr)
    {
        foreach (var token in expr.DescendantTokens())
        {
            if (!token.IsKind(SyntaxKind.IdentifierToken)) continue;
            var t = token.Text;
            if (t.Contains("JSRuntime", StringComparison.OrdinalIgnoreCase)
                || t.Contains("JsRuntime", StringComparison.OrdinalIgnoreCase)
                || t is "js" or "_js" or "JS" or "_jsRuntime" or "module" or "_module" or "_jsModule" or "jsModule")
            {
                return true;
            }
        }
        return false;
    }
}
