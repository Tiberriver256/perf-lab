using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Partial methods of <see cref="UnifiedPerfSyntaxWalker"/> implementing 8 high-signal .NET Core
/// allocation, LINQ, string, and synchronization rules mined across Waves 2 & 3
/// (Uno, LiveCharts2, WPF-UI, HandyControl, ImageSharp, Garnet, YARP, BenchmarkDotNet, Polly, FusionCache, Serilog).
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private void CheckPerfPatternsAssignment(AssignmentExpressionSyntax node)
    {
        // Wave 2/3 Rule 4: `seq = seq.Concat(...)` / `.Union(...)` / `.Append(...)` / `.Prepend(...)` inside a loop
        if (_loopDepth > 0
            && node.IsKind(SyntaxKind.SimpleAssignmentExpression)
            && node.Left is IdentifierNameSyntax lhsId
            && node.Right is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text is "Concat" or "Union" or "Append" or "Prepend"
            && SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var recvId)
            && recvId == lhsId.Identifier.Text
            && !IsKnownStringBuilder(recvId)
            && !(ma.Name.Identifier.Text == "Append" && recvId is "last" or "tail" or "head" or "node" or "segment" or "current")
            && !IsCold(node))
        {
            var isDeclaredInsideLoop = _methodStack.Count > 0
                && _methodStack.Peek().LocalDeclLoopDepth.TryGetValue(recvId, out var declDepth)
                && declDepth >= _loopDepth;
            if (!isDeclaredInsideLoop)
            {
                Add(
                    rule: "cs-linq-concat-in-loop",
                    severity: "high",
                    score: 88,
                    node: node,
                    message: $"`{recvId} = {recvId}.{ma.Name.Identifier.Text}(...)` inside a loop nests deferred LINQ iterators O(N) deep (O(N^2) enumeration and stack-overflow risk).",
                    fix: $"Accumulate items into a `List<T>` (or `HashSet<T>` for `Union`) outside the loop instead of chaining `.{ma.Name.Identifier.Text}(...)` per iteration."
                );
            }
        }
    }

    private void CheckPerfPatternsObjectCreation(ObjectCreationExpressionSyntax node, string simpleType)
    {
        // Wave 2/3 Rule 5: `new StringBuilder(...)` inside a loop without escaping
        if (_loopDepth > 0
            && simpleType == "StringBuilder"
            && node.Parent is not ReturnStatementSyntax
            && node.Parent is not ArrowExpressionClauseSyntax
            && !SyntaxNodeHelpers.IsInsideLazyNullGuard(node))
        {
            var isInsideLambda = node.Ancestors().TakeWhile(a => a is not MethodDeclarationSyntax).Any(a => a is LambdaExpressionSyntax);
            var escapesLoop = node.Parent is ArgumentSyntax { Parent.Parent: InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax { Name.Identifier.Text: "Add" or "Enqueue" or "Push" } } };
            if (!isInsideLambda && !escapesLoop)
            {
                Add(
                    rule: "cs-stringbuilder-new-in-loop",
                    severity: "medium",
                    score: 76,
                    node: node,
                    message: "Allocating `new StringBuilder(...)` inside a loop creates a new builder and internal `char[]` chunk on every iteration.",
                    fix: "Hoist a single `StringBuilder` outside the loop and call `sb.Clear()` at the start of each iteration (or use `ValueStringBuilder`)."
                );
            }
        }
    }

    private void CheckPerfPatternsMethodBody(SyntaxNode body, MethodContext ctx)
    {
        // Wave 2/3 Rule 7 (mined from garnet@2d6a303): SemaphoreSlim.Wait/WaitAsync without Release() in a `finally` block
        if (ctx.Name.StartsWith("Acquire", StringComparison.Ordinal)
            || ctx.Name.StartsWith("Enter", StringComparison.Ordinal)
            || ctx.Name.StartsWith("Lock", StringComparison.Ordinal)
            || ctx.Name.StartsWith("Begin", StringComparison.Ordinal)
            || ctx.Name.StartsWith("Wait", StringComparison.Ordinal))
        {
            return;
        }

        InvocationExpressionSyntax? waitCall = null;
        string? semName = null;
        var hasReleaseInFinally = false;
        var hasDirectRelease = false;

        foreach (var inv in body.DescendantNodes().OfType<InvocationExpressionSyntax>())
        {
            if (inv.Expression is not MemberAccessExpressionSyntax ma) continue;
            var mName = ma.Name.Identifier.Text;

            if (mName == "Release")
            {
                // Skip Release() captured inside a lambda (e.g. `return Disposable.Create(() => _sem.Release())`)
                var inLambda = inv.Ancestors().TakeWhile(a => a != body).Any(a => a is LambdaExpressionSyntax);
                if (!inLambda)
                {
                    hasDirectRelease = true;
                    if (inv.Ancestors().TakeWhile(a => a != body).Any(a => a is FinallyClauseSyntax))
                    {
                        hasReleaseInFinally = true;
                    }
                }
            }
            else if (waitCall == null
                && mName is "Wait" or "WaitAsync"
                && IsSemaphoreReceiver(ma.Expression))
            {
                waitCall = inv;
                semName = SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var sid) ? sid : ma.Expression.ToString();
            }
        }

        // Only flag when the method directly acquires AND releases the semaphore without a `finally` block
        if (waitCall != null && hasDirectRelease && !hasReleaseInFinally && !IsCold(waitCall))
        {
            Add(
                rule: "cs-semaphore-wait-without-finally-release",
                severity: "high",
                score: 86,
                node: waitCall,
                message: $"`{semName}` is acquired and released in `{ctx.Name}`, but `.Release()` is not inside a `finally` block — an exception or early return permanently leaks the semaphore permit.",
                fix: $"Wrap the critical section in `try {{ ... }} finally {{ {semName}.Release(); }}`."
            );
        }
    }

    private bool IsSemaphoreReceiver(ExpressionSyntax expr)
    {
        if (expr is IdentifierNameSyntax id)
        {
            var n = id.Identifier.Text;
            if (n.Contains("Semaphore", StringComparison.OrdinalIgnoreCase)
                || n.Contains("semaphore", StringComparison.Ordinal)
                || (_methodStack.Count > 0 && _methodStack.Peek().SemaphoreLocals.Contains(n)))
            {
                return true;
            }
            foreach (var tc in _typeCtxStack)
            {
                if (tc.SemaphoreMembers.Contains(n)) return true;
            }
            return false;
        }
        return SyntaxNodeHelpers.ExpressionContainsIdentifier(expr, "Semaphore")
            || SyntaxNodeHelpers.ExpressionContainsIdentifier(expr, "semaphore");
    }

    private void CheckPerfPatternsInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Wave 2/3 Rule 1 (mined from LiveCharts2@e43725ee): new List<T>(src).ToArray()
        if (methodName == "ToArray"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is ObjectCreationExpressionSyntax listCtor
            && SyntaxNodeHelpers.GetSimpleTypeName(listCtor.Type) == "List"
            && listCtor.ArgumentList is { Arguments.Count: 1 })
        {
            Add(
                rule: "cs-new-list-then-toarray",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 74,
                node: node,
                message: "`new List<T>(source).ToArray()` copies the sequence into a `List<T>` and immediately copies it a second time into a new array.",
                fix: "Use `source.ToArray()` or `[.. source]` (or a single-pass `Array` copy when count is known)."
            );
        }

        // Wave 2/3 Rule 2: string.Join(sep, expr.ToArray()) / string.Join(sep, expr.ToList())
        if (methodName == "Join"
            && node.ArgumentList.Arguments.Count == 2
            && SyntaxNodeHelpers.IsStringReceiver(ma.Expression)
            && node.ArgumentList.Arguments[1].Expression is InvocationExpressionSyntax matInv
            && matInv.ArgumentList.Arguments.Count == 0
            && matInv.Expression is MemberAccessExpressionSyntax matMa
            && matMa.Name.Identifier.Text is "ToArray" or "ToList")
        {
            Add(
                rule: "cs-string-join-toarray",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 70,
                node: matInv,
                message: $"`string.Join(sep, seq.{matMa.Name.Identifier.Text}())` allocates an unnecessary intermediate array/list; `string.Join` already accepts `IEnumerable<T>` directly.",
                fix: $"Remove `.{matMa.Name.Identifier.Text}()` and pass the sequence directly to `string.Join`."
            );
        }

        // Wave 2/3 Rule 3: .OrderBy(...).First() / .FirstOrDefault() / .OrderByDescending(...).First()
        if (methodName is "First" or "FirstOrDefault"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax orderInv
            && orderInv.Expression is MemberAccessExpressionSyntax orderMa
            && orderMa.Name.Identifier.Text is "OrderBy" or "OrderByDescending")
        {
            // Skip IQueryable chains (SQL `ORDER BY ... TOP 1` is already optimal!)
            var looksLikeQueryable = SyntaxNodeHelpers.ExpressionContainsIdentifier(orderMa.Expression, "AsQueryable")
                || SyntaxNodeHelpers.ExpressionContainsIdentifier(orderMa.Expression, "Query")
                || SyntaxNodeHelpers.ExpressionContainsIdentifier(orderMa.Expression, "DbContext")
                || SyntaxNodeHelpers.ExpressionContainsIdentifier(orderMa.Expression, "Set");
            if (!looksLikeQueryable)
            {
                var replacement = orderMa.Name.Identifier.Text == "OrderBy" ? "MinBy" : "MaxBy";
                Add(
                    rule: "cs-linq-orderby-then-first",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 86 : 74,
                    node: node,
                    message: $"`.{orderMa.Name.Identifier.Text}(...).{methodName}()` performs an O(N log N) full sort and buffers the entire sequence just to pick one element.",
                    fix: $"Use `.{replacement}(...)` (.NET 6+) or a single O(N) pass with zero sort buffer allocations."
                );
            }
        }

        // Wave 2/3 Rule 8: .Distinct().Any() or .Reverse().First()/.FirstOrDefault()
        if (methodName == "Any"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax distInv
            && distInv.ArgumentList.Arguments.Count == 0
            && distInv.Expression is MemberAccessExpressionSyntax { Name.Identifier.Text: "Distinct" })
        {
            Add(
                rule: "cs-linq-redundant-transform-before-terminal",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 74,
                node: node,
                message: "`.Distinct().Any()` allocates a hash set even though `.Any()` produces the exact same boolean result in O(1).",
                fix: "Remove `.Distinct()` and call `.Any()` directly."
            );
        }
        else if (methodName is "First" or "FirstOrDefault"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax revInv
            && revInv.ArgumentList.Arguments.Count == 0
            && revInv.Expression is MemberAccessExpressionSyntax { Name.Identifier.Text: "Reverse" })
        {
            var replacement = methodName == "First" ? "Last" : "LastOrDefault";
            Add(
                rule: "cs-linq-redundant-transform-before-terminal",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 74,
                node: node,
                message: $"`.Reverse().{methodName}()` buffers the entire sequence just to read the final element.",
                fix: $"Call `.{replacement}()` directly (O(1) on `IList<T>`/`T[]`)."
            );
        }

        // Wave 2/3 Rule 6 (mined from serilog@f951c20c): Culture-sensitive string.StartsWith("lit")/EndsWith("lit")/IndexOf("lit") in a loop
        if (_loopDepth > 0
            && methodName is "StartsWith" or "EndsWith" or "IndexOf"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax strLit
            && strLit.IsKind(SyntaxKind.StringLiteralExpression)
            && strLit.Token.ValueText.Length >= 1
            && !IsSpanExpression(ma.Expression))
        {
            // Skip IQueryable / Expression trees where `StartsWith(s)` translates to SQL `LIKE`
            var insideLambda = node.Ancestors().TakeWhile(a => a is not MethodDeclarationSyntax).Any(a => a is LambdaExpressionSyntax);
            if (!insideLambda)
            {
                Add(
                    rule: "cs-culture-string-compare-in-loop",
                    severity: "medium",
                    score: 76,
                    node: node,
                    message: $"`string.{methodName}(\"...\")` inside a loop without `StringComparison.Ordinal` runs current-culture ICU/NLS collation on every iteration (10x-30x slower).",
                    fix: $"Pass `StringComparison.Ordinal` (or use a single `char` overload when testing 1 character)."
                );
            }
        }
    }
}
