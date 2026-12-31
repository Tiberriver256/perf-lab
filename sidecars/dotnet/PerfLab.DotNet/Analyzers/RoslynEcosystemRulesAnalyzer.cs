using System.Collections.Frozen;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Partial methods of <see cref="UnifiedPerfSyntaxWalker"/> implementing the 15 Ecosystem Roslyn rules
/// mined across Waves A-D from all 15 .NET repositories (zero extra tree passes, zero loopBody.ToString()).
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private static readonly FrozenSet<string> ParseablePrimitives = FrozenSet.ToFrozenSet(
    [
        "int", "uint", "long", "ulong", "short", "ushort", "byte", "sbyte",
        "float", "double", "decimal", "bool",
        "Int32", "UInt32", "Int64", "UInt64", "Int16", "UInt16", "Byte", "SByte",
        "Single", "Double", "Decimal", "Boolean",
        "Guid", "DateTime", "DateTimeOffset", "TimeSpan", "DateOnly", "TimeOnly",
        "IPAddress", "Version", "Half", "Int128", "UInt128", "nint", "nuint",
    ], StringComparer.Ordinal);

    private static readonly FrozenSet<string> BlockingFileMethods = FrozenSet.ToFrozenSet(
    [
        "ReadAllText", "ReadAllBytes", "ReadAllLines",
        "WriteAllText", "WriteAllBytes", "WriteAllLines",
        "AppendAllText", "AppendAllLines",
    ], StringComparer.Ordinal);

    private static readonly FrozenSet<string> EfAsyncTerminalMethods = FrozenSet.ToFrozenSet(
    [
        "FirstOrDefaultAsync", "SingleOrDefaultAsync", "FirstAsync", "SingleAsync",
        "ToListAsync", "ToArrayAsync", "ToDictionaryAsync", "ToHashSetAsync",
        "AnyAsync", "AllAsync", "CountAsync", "LongCountAsync", "FindAsync",
    ], StringComparer.Ordinal);

    private static readonly FrozenSet<string> DiResolveMethods = FrozenSet.ToFrozenSet(
    [
        "GetService", "GetRequiredService", "GetServices",
        "GetKeyedService", "GetRequiredKeyedService", "GetKeyedServices",
    ], StringComparer.Ordinal);

    private static readonly FrozenSet<string> UiHotPathMethods = FrozenSet.ToFrozenSet(
    [
        "MeasureOverride", "ArrangeOverride", "MeasureCore", "ArrangeCore",
        "Render", "OnRender", "OnPointerMoved", "HitTest",
    ], StringComparer.Ordinal);

    private static bool IsUiHotPathMethod(string name, ParameterListSyntax? parameters)
    {
        if (!UiHotPathMethods.Contains(name)) return false;
        if (name != "Render") return true;
        if (parameters == null) return false;
        foreach (var p in parameters.Parameters)
        {
            if (p.Type == null) continue;
            var t = SyntaxNodeHelpers.GetSimpleTypeName(p.Type);
            if (t.Contains("DrawingContext", StringComparison.Ordinal)
                || t.Contains("Visual", StringComparison.Ordinal)
                || t.Contains("Canvas", StringComparison.Ordinal)
                || t.Contains("Graphics", StringComparison.Ordinal)
                || t.Contains("RenderTarget", StringComparison.Ordinal)
                || t.Contains("Compositor", StringComparison.Ordinal))
            {
                return true;
            }
        }
        return false;
    }

    private static bool LoopCreatesDiScope(SyntaxNode loopBody)
    {
        foreach (var token in loopBody.DescendantTokens())
        {
            if (token.IsKind(SyntaxKind.IdentifierToken)
                && token.Text is "CreateScope" or "CreateAsyncScope")
            {
                return true;
            }
        }
        return false;
    }

    private static bool LoopLooksLikeRetryOrBatch(SyntaxNode loopBody)
    {
        // Allocation-free token scan replacing `loopBody.ToString()`!
        foreach (var token in loopBody.DescendantTokens())
        {
            if (!token.IsKind(SyntaxKind.IdentifierToken)) continue;
            var t = token.Text;
            if (t is "Take" or "Chunk" or "BatchSize" or "batchSize" or "ChangeTracker"
                || t.Contains("DbUpdate", StringComparison.OrdinalIgnoreCase)
                || t.Contains("Concurrency", StringComparison.OrdinalIgnoreCase)
                || t.Contains("Transient", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    // Wave B Rule 6: ValueTask awaited multiple times
    private void CheckEcosystemValueTaskMultipleAwait(SyntaxNode body, MethodContext ctx)
    {
        HashSet<string>? vtLocals = ctx.ValueTaskLocals.Count > 0
            ? new HashSet<string>(ctx.ValueTaskLocals, StringComparer.Ordinal)
            : null;

        foreach (var decl in body.DescendantNodes().OfType<LocalDeclarationStatementSyntax>())
        {
            if (SyntaxNodeHelpers.GetSimpleTypeName(decl.Declaration.Type) == "ValueTask")
            {
                vtLocals ??= new HashSet<string>(StringComparer.Ordinal);
                foreach (var v in decl.Declaration.Variables) vtLocals.Add(v.Identifier.Text);
            }
        }
        if (vtLocals == null) return;

        foreach (var vtName in vtLocals)
        {
            var awaits = body.DescendantNodes()
                .OfType<AwaitExpressionSyntax>()
                .Where(a => SyntaxNodeHelpers.UnwrapConfigureAwait(a.Expression) is IdentifierNameSyntax id && id.Identifier.Text == vtName)
                .ToList();

            if (awaits.Count >= 2)
            {
                var hasReassignment = body.DescendantNodes()
                    .OfType<AssignmentExpressionSyntax>()
                    .Any(assign => assign.Left is IdentifierNameSyntax lid && lid.Identifier.Text == vtName);
                var sameBlock = awaits[0].Ancestors().OfType<BlockSyntax>().FirstOrDefault()
                    == awaits[1].Ancestors().OfType<BlockSyntax>().FirstOrDefault();

                if (!hasReassignment && sameBlock)
                {
                    Add(
                        rule: "cs-valuetask-multiple-await",
                        severity: "critical",
                        score: 94,
                        node: awaits[1],
                        message: $"`ValueTask` `{vtName}` is awaited more than once in the same block; `IValueTaskSource` instances may be pooled and recycled after the first await.",
                        fix: $"Convert `{vtName}` with `.Preserve()` or `.AsTask()` before awaiting it multiple times."
                    );
                }
            }
        }
    }

    // Wave B Rule 5: Discarded CancellationToken.Register(...) / UnsafeRegister(...)
    private void CheckEcosystemExpressionStatement(ExpressionStatementSyntax node)
    {
        if (node.Expression is not InvocationExpressionSyntax inv
            || inv.ArgumentList.Arguments.Count < 1
            || inv.Expression is not MemberAccessExpressionSyntax ma
            || ma.Name.Identifier.Text is not ("Register" or "UnsafeRegister")
            || IsCold(node))
        {
            return;
        }

        var recv = ma.Expression.ToString();
        var looksLikeCt = recv.EndsWith("Token", StringComparison.OrdinalIgnoreCase)
            || recv is "ct" or "cancellation" or "cancellationToken" or "_cancellationToken"
            || recv.EndsWith(".Token", StringComparison.Ordinal)
            || recv.EndsWith(".RequestAborted", StringComparison.Ordinal);

        if (!looksLikeCt) return;

        var isAppLifetime = recv.Contains("ApplicationStopping", StringComparison.Ordinal)
            || recv.Contains("ApplicationStopped", StringComparison.Ordinal)
            || recv.Contains("ApplicationStarted", StringComparison.Ordinal);
        var isLocalOwnedCts = recv.EndsWith(".Token", StringComparison.Ordinal)
            && ma.Expression is MemberAccessExpressionSyntax { Expression: IdentifierNameSyntax ctsId }
            && IsLocalCtsDeclaredInMethod(node, ctsId.Identifier.Text);

        var mName = CurrentMethodName ?? string.Empty;
        var isStartupOrAdapter = mName is ".ctor"
            || mName.StartsWith("Start", StringComparison.Ordinal)
            || mName.Contains("AsTask", StringComparison.Ordinal)
            || mName.Contains("Shutdown", StringComparison.Ordinal);

        if (!isAppLifetime && !isLocalOwnedCts && !isStartupOrAdapter)
        {
            Add(
                rule: "cs-ctr-register-without-dispose",
                severity: "high",
                score: 86,
                node: inv,
                message: $"`{recv}.{ma.Name.Identifier.Text}(...)` discards its `CancellationTokenRegistration`, leaking the callback closure until the token is canceled or disposed.",
                fix: "Capture and dispose the returned `CancellationTokenRegistration` via `using var reg = ...` or `await using var reg = ...`."
            );
        }
    }

    private static bool IsLocalCtsDeclaredInMethod(SyntaxNode node, string ctsName)
    {
        var methodBody = node.Ancestors().OfType<BlockSyntax>().LastOrDefault();
        if (methodBody == null) return false;
        return methodBody.DescendantNodes().OfType<VariableDeclaratorSyntax>().Any(v => v.Identifier.Text == ctsName);
    }

    // Wave D Rule 13: `await Task.Run(...)` inside a loop
    private void CheckEcosystemAwait(AwaitExpressionSyntax node)
    {
        if (_loopDepth > 0
            && !IsCold(node)
            && SyntaxNodeHelpers.UnwrapConfigureAwait(node.Expression) is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text == "Run"
            && SyntaxNodeHelpers.IsTaskStaticReceiver(ma.Expression))
        {
            Add(
                rule: "cs-await-task-run-in-loop",
                severity: "high",
                score: 84,
                node: node,
                message: "`await Task.Run(...)` inside a loop serializes work across thread-pool hops one iteration at a time, paying scheduling and closure overhead with zero concurrency.",
                fix: "Wrap the entire loop in a single `Task.Run(...)`, or collect tasks and await `Task.WhenAll(...)` / `Parallel.ForEachAsync(...)`."
            );
        }
    }

    // Wave B Rule 7 (lock + .Result) & Wave D Rule 15 (DateTime.Now in loop)
    private void CheckEcosystemMemberAccess(MemberAccessExpressionSyntax node, string memberName)
    {
        if (_loopDepth > 0 && memberName == "Now" && SyntaxNodeHelpers.IsDateTimeStaticReceiver(node.Expression))
        {
            Add(
                rule: "cs-datetime-now-in-loop",
                severity: "medium",
                score: 76,
                node: node,
                message: $"`{node}` inside a loop performs local timezone conversion and system clock lookups on every iteration.",
                fix: "Hoist the timestamp before the loop, or use `DateTime.UtcNow` / `Stopwatch.GetTimestamp()` / `Environment.TickCount64`."
            );
        }

        if (_lockDepth > 0 && memberName == "Result")
        {
            var recv = node.Expression.ToString();
            var looksLikeTask = recv.EndsWith("Task", StringComparison.OrdinalIgnoreCase)
                || recv.Contains("Async(", StringComparison.Ordinal);
            if (looksLikeTask && !SyntaxNodeHelpers.IsGuardedByIsCompleted(node, recv))
            {
                Add(
                    rule: "cs-lock-over-sync-wait",
                    severity: "critical",
                    score: 96,
                    node: node,
                    message: $"Blocking `{recv}.Result` while holding a `lock` risks deadlocks and starves threads waiting on the monitor.",
                    fix: "Await the task outside the `lock`, or switch to `SemaphoreSlim.WaitAsync(...)`."
                );
            }
        }
    }

    private void CheckEcosystemInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Wave A Rule 1: sb.Append(x.ToString(fmt, ...))
        if (methodName is "Append" or "AppendLine"
            && node.ArgumentList.Arguments.Count == 1
            && ma.Expression is IdentifierNameSyntax sbId
            && IsKnownStringBuilder(sbId.Identifier.Text)
            && node.ArgumentList.Arguments[0].Expression is InvocationExpressionSyntax innerToStr
            && innerToStr.Expression is MemberAccessExpressionSyntax toStrMa
            && toStrMa.Name.Identifier.Text == "ToString"
            && innerToStr.ArgumentList.Arguments.Count >= 1)
        {
            Add(
                rule: "cs-stringbuilder-append-tostring-in-loop",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 74,
                node: node,
                message: $"`{sbId.Identifier.Text}.{methodName}(x.ToString(...))` allocates an intermediate formatted `string` just to copy it into the `StringBuilder`.",
                fix: $"Use `{sbId.Identifier.Text}.{methodName}(CultureInfo.InvariantCulture, $\"{{x:fmt}}\")` (.NET 6+ `AppendInterpolatedStringHandler`) or `ISpanFormattable.TryFormat` for zero intermediate string allocations."
            );
        }

        // Wave A Rule 2: Primitive.Parse / TryParse(s.Substring(...) or span.ToString())
        if (methodName is "Parse" or "TryParse"
            && node.ArgumentList.Arguments.Count >= 1
            && IsParseablePrimitiveReceiver(ma.Expression))
        {
            var firstArg = node.ArgumentList.Arguments[0].Expression;
            if (IsThrowawaySliceString(firstArg))
            {
                Add(
                    rule: "cs-parse-substring-or-span-tostring",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 86 : 78,
                    node: node,
                    message: $"`{ma.Expression}.{methodName}({firstArg})` allocates a temporary `string` solely to parse a value type that supports `ReadOnlySpan<char>`.",
                    fix: $"Pass a `ReadOnlySpan<char>` slice directly (e.g. `{ma.Expression}.{methodName}(str.AsSpan(...))`) to parse with zero heap allocations."
                );
            }
        }

        // Wave A Rule 3: Encoding.*.GetBytes(str) inside a loop
        if (_loopDepth > 0
            && methodName == "GetBytes"
            && node.ArgumentList.Arguments.Count == 1
            && SyntaxNodeHelpers.IsEncodingPropertyReceiver(ma.Expression))
        {
            var escapesLoop = node.Parent is ReturnStatementSyntax
                || node.Ancestors().Take(3).Any(a =>
                    a is ArgumentSyntax { Parent: ArgumentListSyntax { Parent: InvocationExpressionSyntax outer } }
                    && outer.Expression is MemberAccessExpressionSyntax outerMa
                    && outerMa.Name.Identifier.Text is "Add" or "Enqueue" or "Push" or "TryAdd");
            if (!escapesLoop)
            {
                Add(
                    rule: "cs-encoding-getbytes-in-loop",
                    severity: "high",
                    score: 84,
                    node: node,
                    message: $"`{ma.Expression}.GetBytes(string)` inside a loop allocates a fresh `byte[]` on every iteration.",
                    fix: "Encode into a `Span<byte>` via `Encoding.UTF8.GetBytes(str, destSpan)` using `stackalloc`, `ArrayPool<byte>.Shared`, or `IBufferWriter<byte>`."
                );
            }
        }

        // Wave A Rule 4: string.Concat(..., x.Substring(...), ...)
        if (methodName == "Concat"
            && node.ArgumentList.Arguments.Count is >= 2 and <= 4
            && SyntaxNodeHelpers.IsStringReceiver(ma.Expression)
            && node.ArgumentList.Arguments.Any(a => SyntaxNodeHelpers.IsSubstringCall(a.Expression)))
        {
            Add(
                rule: "cs-string-concat-with-substring",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 74,
                node: node,
                message: "`string.Concat(...)` with `.Substring(...)` arguments allocates throwaway substrings before concatenating.",
                fix: "Replace `.Substring(...)` with `.AsSpan(...)` so `string.Concat(ReadOnlySpan<char>, ...)` allocates only the single final string."
            );
        }

        // Wave B Rule 7: lock + .Wait() / .GetAwaiter().GetResult()
        if (_lockDepth > 0 && methodName is "Wait" or "GetResult")
        {
            string? taskTarget = null;
            if (methodName == "GetResult"
                && ma.Expression is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax { Name.Identifier.Text: "GetAwaiter" } gaMa })
            {
                taskTarget = gaMa.Expression.ToString();
            }
            else if (methodName == "Wait" && node.ArgumentList.Arguments.Count <= 1)
            {
                var recvStr = ma.Expression.ToString();
                if (recvStr.EndsWith("Task", StringComparison.OrdinalIgnoreCase) || recvStr.Contains("Async(", StringComparison.Ordinal))
                {
                    taskTarget = recvStr;
                }
            }

            if (taskTarget != null && !SyntaxNodeHelpers.IsGuardedByIsCompleted(node, taskTarget))
            {
                Add(
                    rule: "cs-lock-over-sync-wait",
                    severity: "critical",
                    score: 96,
                    node: node,
                    message: $"Blocking `{node}` while holding a `lock` risks deadlocks and starves threads waiting on the monitor.",
                    fix: "Await the task outside the `lock`, or switch to `SemaphoreSlim.WaitAsync(...)`."
                );
            }
        }

        // Wave B Rule 8: x.Split(...).Select(...).ToArray() / .ToList()
        if (methodName is "ToArray" or "ToList"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax selInv
            && selInv.Expression is MemberAccessExpressionSyntax selMa
            && selMa.Name.Identifier.Text == "Select"
            && selMa.Expression is InvocationExpressionSyntax splitInv
            && splitInv.Expression is MemberAccessExpressionSyntax splitMa
            && splitMa.Name.Identifier.Text == "Split")
        {
            Add(
                rule: "cs-linq-select-toarray-on-split",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 85 : 74,
                node: node,
                message: $"`.Split(...).Select(...).{methodName}()` allocates a `string[]`, a LINQ `SelectArrayIterator`, and a second copy of the array.",
                fix: "Transform the `string[]` returned by `.Split(...)` in-place with a `for` loop (or tokenize via `ReadOnlySpan<char>.Split`)."
            );
        }

        // Wave C Rule 9: EF Core SaveChanges / SaveChangesAsync inside a loop
        if (_loopDepth > 0 && _retryLoopDepth == 0 && methodName is "SaveChanges" or "SaveChangesAsync")
        {
            Add(
                rule: "cs-ef-savechanges-in-loop",
                severity: "critical",
                score: 92,
                node: node,
                message: $"Calling `{methodName}(...)` inside a loop commits a separate database round-trip and transaction on every iteration (N+1 writes).",
                fix: $"Accumulate tracked entity changes across the loop and call `{methodName}(...)` once after the loop (or batch with `ExecuteUpdateAsync`/`ExecuteDeleteAsync`)."
            );
        }

        // Wave C Rule 10: EF Core N+1 query inside a loop
        if (_loopDepth > 0
            && _retryLoopDepth == 0
            && EfAsyncTerminalMethods.Contains(methodName)
            && LooksLikeEfQueryChain(ma.Expression)
            && !IsBatchedQueryChain(ma.Expression))
        {
            Add(
                rule: "cs-ef-query-in-loop",
                severity: "critical",
                score: 92,
                node: node,
                message: $"Executing EF Core query `.{methodName}(...)` inside a loop triggers N+1 sequential database round-trips.",
                fix: "Batch the keys before the loop and issue a single `.Where(x => keys.Contains(x.Id)).ToListAsync()` / `.ToDictionaryAsync(...)` query."
            );
        }

        // Wave C Rule 11: Sync File.* I/O inside an async method
        if (_methodStack.Count > 0
            && _methodStack.Peek().IsAsync
            && BlockingFileMethods.Contains(methodName)
            && SyntaxNodeHelpers.IsFileStaticReceiver(ma.Expression)
            && !IsInsideTaskRunLambda(node))
        {
            Add(
                rule: "cs-sync-file-io-in-async",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 86 : 76,
                node: node,
                message: $"Blocking `File.{methodName}(...)` inside an `async` method stalls a thread-pool thread on disk I/O.",
                fix: $"Use `await File.{methodName}Async(...)` to release the thread while waiting on disk I/O."
            );
        }

        // Wave C Rule 12: IServiceProvider.GetService / GetRequiredService inside a loop
        if (_loopDepth > 0
            && _scopeInLoopDepth == 0
            && DiResolveMethods.Contains(methodName)
            && IsServiceProviderReceiver(ma.Expression)
            && !DependsOnLoopVariable(node)
            && !IsLazyCachedOrLoopLocalProvider(node, ma.Expression))
        {
            Add(
                rule: "cs-service-provider-resolve-in-loop",
                severity: "high",
                score: 82,
                node: node,
                message: $"Resolving services via `{ma.Name}` inside a loop repeats DI container lookups on every iteration.",
                fix: $"Hoist `{ma.Name}` outside the loop (or inject the dependency through the constructor)."
            );
        }

        // Wave D Rule 14: Allocating LINQ materialization/sorting inside UI render/layout hot paths
        if (_uiHotPathDepth > 0
            && methodName is "ToList" or "ToArray" or "OrderBy" or "OrderByDescending" or "GroupBy"
            && !IsChainedUnderLinqMaterializer(node)
            && !IsInsideDirtyOrLazyCacheGuard(node))
        {
            Add(
                rule: "cs-linq-alloc-in-ui-hot-path",
                severity: "high",
                score: 84,
                node: node,
                message: $"LINQ `.{methodName}(...)` inside UI hot-path method `{_methodStack.Peek().Name}` allocates on every layout/render/input frame.",
                fix: "Use a direct indexed `for` loop, reusable scratch buffer, or cached collection to keep frame callbacks allocation-free."
            );
        }
    }

    private static bool IsParseablePrimitiveReceiver(ExpressionSyntax expr) => expr switch
    {
        PredefinedTypeSyntax pt => ParseablePrimitives.Contains(pt.Keyword.Text),
        IdentifierNameSyntax id => ParseablePrimitives.Contains(id.Identifier.Text),
        MemberAccessExpressionSyntax ma => ParseablePrimitives.Contains(ma.Name.Identifier.Text),
        _ => false,
    };

    private bool IsThrowawaySliceString(ExpressionSyntax expr)
    {
        if (SyntaxNodeHelpers.IsSubstringCall(expr)) return true;
        if (expr is InvocationExpressionSyntax inv
            && inv.ArgumentList.Arguments.Count == 0
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text == "ToString")
        {
            if (IsSpanExpression(ma.Expression) || SyntaxNodeHelpers.ExpressionContainsIdentifier(ma.Expression, "Slice"))
            {
                return true;
            }
        }
        return false;
    }

    private bool LooksLikeEfQueryChain(ExpressionSyntax expr)
    {
        foreach (var token in expr.DescendantTokens())
        {
            if (!token.IsKind(SyntaxKind.IdentifierToken)) continue;
            var t = token.Text;
            if (t is "Set" or "AsNoTracking" or "Include"
                || t.Contains("DbContext", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        var cur = expr;
        while (true)
        {
            if (cur is InvocationExpressionSyntax inv && inv.Expression is MemberAccessExpressionSyntax ima) cur = ima.Expression;
            else if (cur is MemberAccessExpressionSyntax mma) cur = mma.Expression;
            else break;
        }
        return cur is IdentifierNameSyntax rootId && IsKnownDbContext(rootId.Identifier.Text);
    }

    private static bool IsBatchedQueryChain(ExpressionSyntax expr)
    {
        foreach (var token in expr.DescendantTokens())
        {
            if (token.IsKind(SyntaxKind.IdentifierToken) && token.Text is "Contains" or "Skip" or "Take")
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsInsideTaskRunLambda(SyntaxNode node)
    {
        foreach (var anc in node.Ancestors().TakeWhile(a => a is not MethodDeclarationSyntax))
        {
            if (anc is LambdaExpressionSyntax
                && anc.Parent is ArgumentSyntax { Parent: ArgumentListSyntax { Parent: InvocationExpressionSyntax inv } }
                && inv.Expression is MemberAccessExpressionSyntax ma
                && ma.Name.Identifier.Text == "Run"
                && SyntaxNodeHelpers.IsTaskStaticReceiver(ma.Expression))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsServiceProviderReceiver(ExpressionSyntax expr)
    {
        foreach (var token in expr.DescendantTokens())
        {
            if (!token.IsKind(SyntaxKind.IdentifierToken)) continue;
            var t = token.Text;
            if (t.Contains("ServiceProvider", StringComparison.OrdinalIgnoreCase)
                || t.Contains("Services", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static bool DependsOnLoopVariable(InvocationExpressionSyntax node)
    {
        if (node.ArgumentList.Arguments.Count == 0) return false;
        foreach (var arg in node.ArgumentList.Arguments)
        {
            if (arg.Expression is not TypeOfExpressionSyntax && arg.Expression is not LiteralExpressionSyntax)
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsLazyCachedOrLoopLocalProvider(InvocationExpressionSyntax node, ExpressionSyntax providerExpr)
    {
        if (node.Parent is AssignmentExpressionSyntax assign && assign.IsKind(SyntaxKind.CoalesceAssignmentExpression))
        {
            return true;
        }
        var root = providerExpr;
        while (root is MemberAccessExpressionSyntax m) root = m.Expression;
        if (root is IdentifierNameSyntax rootId)
        {
            var loopNode = node.Ancestors().FirstOrDefault(a =>
                a is ForStatementSyntax or ForEachStatementSyntax or WhileStatementSyntax or DoStatementSyntax);
            if (loopNode != null)
            {
                if (loopNode is ForEachStatementSyntax fe && fe.Identifier.Text == rootId.Identifier.Text) return true;
                if (loopNode.DescendantNodes().OfType<VariableDeclaratorSyntax>().Any(v => v.Identifier.Text == rootId.Identifier.Text))
                {
                    return true;
                }
            }
        }
        return false;
    }

    private static bool IsChainedUnderLinqMaterializer(InvocationExpressionSyntax node) =>
        node.Parent is MemberAccessExpressionSyntax { Name.Identifier.Text: "ToList" or "ToArray" };

    private static bool IsInsideDirtyOrLazyCacheGuard(InvocationExpressionSyntax node)
    {
        foreach (var ifStmt in node.Ancestors().TakeWhile(a => a is not MethodDeclarationSyntax).OfType<IfStatementSyntax>())
        {
            foreach (var token in ifStmt.Condition.DescendantTokens())
            {
                if (token.IsKind(SyntaxKind.NullKeyword)
                    || (token.IsKind(SyntaxKind.IdentifierToken) && token.Text.Contains("Dirty", StringComparison.OrdinalIgnoreCase)))
                {
                    return true;
                }
            }
        }
        return false;
    }
}
