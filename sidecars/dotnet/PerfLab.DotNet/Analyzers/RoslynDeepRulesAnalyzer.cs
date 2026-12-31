using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Partial methods of <see cref="UnifiedPerfSyntaxWalker"/> implementing the 19 Deep Roslyn rules
/// mined across Rounds 1-6 from dotnet/efcore and dotnet/aspnetcore (zero extra tree passes).
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private void CheckDeepMethodDeclaration(MethodDeclarationSyntax node)
    {
        // Round 4 Rule 1: async Task/Task<T> passthrough state machine
        if (!node.Modifiers.Any(SyntaxKind.AsyncKeyword) || IsCold(node)) return;

        var simpleRet = SyntaxNodeHelpers.GetSimpleTypeName(node.ReturnType);
        if (simpleRet != "Task") return;

        AwaitExpressionSyntax? singleAwait = null;
        if (node.ExpressionBody?.Expression is AwaitExpressionSyntax exprAwait)
        {
            singleAwait = exprAwait;
        }
        else if (node.Body is { Statements.Count: 1 } b)
        {
            if (b.Statements[0] is ReturnStatementSyntax { Expression: AwaitExpressionSyntax retAwait })
            {
                singleAwait = retAwait;
            }
            else if (b.Statements[0] is ExpressionStatementSyntax { Expression: AwaitExpressionSyntax stmtAwait }
                && node.ReturnType is not GenericNameSyntax
                && !(node.ReturnType is QualifiedNameSyntax { Right: GenericNameSyntax }))
            {
                singleAwait = stmtAwait;
            }
        }

        if (singleAwait == null) return;

        foreach (var token in singleAwait.Expression.DescendantTokens())
        {
            if (token.IsKind(SyntaxKind.IdentifierToken)
                && token.Text is "ConfigureAwait" or "AsTask" or "DisposeAsync" or "ReadAsync" or "WriteAsync" or "FlushAsync" or "LogErrorAsync")
            {
                return;
            }
        }

        if (singleAwait.Expression is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax invMa }
            && invMa.Expression is InvocationExpressionSyntax or PostfixUnaryExpressionSyntax)
        {
            return;
        }

        _methodStack.Push(new MethodContext { Name = node.Identifier.Text });
        Add(
            rule: "cs-async-passthrough-state-machine",
            severity: "medium",
            score: 74,
            node: node,
            message: $"`async` method `{node.Identifier.Text}` only awaits a single `Task` without `try`/`using`; the compiler emits an unnecessary async state machine and wrapper `Task`.",
            fix: "Remove `async`/`await` and return the inner `Task` directly (note: synchronous exceptions will throw at call time rather than faulting the returned `Task`)."
        );
        _methodStack.Pop();
    }

    private void CheckDeepLocalVariable(LocalDeclarationStatementSyntax node, VariableDeclaratorSyntax v, bool isUsingDecl)
    {
        // Round 4 Rule 3: CancellationTokenSource with timeout / CreateLinkedTokenSource without using or Dispose
        if (isUsingDecl || v.Initializer?.Value == null || IsCold(node)) return;

        var isRiskyCts = false;
        if (v.Initializer.Value is ObjectCreationExpressionSyntax ctsNew
            && SyntaxNodeHelpers.GetSimpleTypeName(ctsNew.Type) == "CancellationTokenSource"
            && ctsNew.ArgumentList is { Arguments.Count: > 0 })
        {
            isRiskyCts = true;
        }
        else if (v.Initializer.Value is InvocationExpressionSyntax ctsInv
            && ctsInv.Expression is MemberAccessExpressionSyntax ctsMa
            && ctsMa.Name.Identifier.Text == "CreateLinkedTokenSource")
        {
            isRiskyCts = true;
        }

        if (!isRiskyCts) return;

        var id = v.Identifier.Text;
        var enclosingBody = node.Ancestors().OfType<BlockSyntax>().LastOrDefault();
        if (enclosingBody != null && !IsCtsDisposedOrEscapes(id, enclosingBody))
        {
            Add(
                rule: "cs-cts-without-dispose",
                severity: "high",
                score: 88,
                node: v,
                message: $"`CancellationTokenSource` `{id}` (linked or with timeout) is not disposed via `using` or `.Dispose()`, leaking timer queue entries or parent token registrations.",
                fix: $"Declare `{id}` with `using var {id} = ...` or dispose it in a `finally` block."
            );
        }
    }

    private static bool IsCtsDisposedOrEscapes(string varName, BlockSyntax methodBody)
    {
        foreach (var inv in methodBody.DescendantNodes().OfType<InvocationExpressionSyntax>())
        {
            if (inv.Expression is MemberAccessExpressionSyntax m
                && SyntaxNodeHelpers.TryGetSimpleIdentifier(m.Expression, out var recv) && recv == varName
                && m.Name.Identifier.Text is "Dispose" or "DisposeAsync")
            {
                return true;
            }
            if (inv.ArgumentList.Arguments.Any(a => a.Expression is IdentifierNameSyntax aid && aid.Identifier.Text == varName))
            {
                return true;
            }
        }
        if (methodBody.DescendantNodes().OfType<ObjectCreationExpressionSyntax>().Any(o =>
            o.ArgumentList?.Arguments.Any(a => a.Expression is IdentifierNameSyntax aid && aid.Identifier.Text == varName) == true))
        {
            return true;
        }
        if (methodBody.DescendantNodes().OfType<ImplicitObjectCreationExpressionSyntax>().Any(o =>
            o.ArgumentList.Arguments.Any(a => a.Expression is IdentifierNameSyntax aid && aid.Identifier.Text == varName)))
        {
            return true;
        }
        if (methodBody.DescendantNodes().OfType<ReturnStatementSyntax>().Any(r => IsDirectIdentifierReturn(r.Expression, varName)))
        {
            return true;
        }
        if (methodBody.DescendantNodes().OfType<AssignmentExpressionSyntax>().Any(a =>
            (a.Left is MemberAccessExpressionSyntax || (a.Left is IdentifierNameSyntax lid && lid.Identifier.Text.StartsWith('_')) || a.Parent is InitializerExpressionSyntax)
            && IsDirectIdentifierReturn(a.Right, varName)))
        {
            return true;
        }
        if (methodBody.DescendantNodes().OfType<UsingStatementSyntax>().Any(u =>
            u.Expression is IdentifierNameSyntax uid && uid.Identifier.Text == varName))
        {
            return true;
        }
        return false;
    }

    private static bool IsDirectIdentifierReturn(ExpressionSyntax? expr, string varName) => expr switch
    {
        IdentifierNameSyntax id => id.Identifier.Text == varName,
        ParenthesizedExpressionSyntax paren => IsDirectIdentifierReturn(paren.Expression, varName),
        CastExpressionSyntax cast => IsDirectIdentifierReturn(cast.Expression, varName),
        ConditionalExpressionSyntax cond => IsDirectIdentifierReturn(cond.WhenTrue, varName) || IsDirectIdentifierReturn(cond.WhenFalse, varName),
        TupleExpressionSyntax tuple => tuple.Arguments.Any(a => IsDirectIdentifierReturn(a.Expression, varName)),
        _ => false,
    };

    private void CheckDeepIfStatement(IfStatementSyntax node)
    {
        // Round 1 Rule 3: if (dict.ContainsKey(k)) { ... dict[k] ... }
        if (IsCold(node)) return;
        if (node.Condition is not InvocationExpressionSyntax inv
            || inv.ArgumentList.Arguments.Count != 1
            || inv.Expression is not MemberAccessExpressionSyntax ma
            || ma.Name.Identifier.Text != "ContainsKey")
        {
            return;
        }

        var dictExpr = ma.Expression.ToString();
        var keyExpr = inv.ArgumentList.Arguments[0].Expression.ToString();

        List<ElementAccessExpressionSyntax>? indexReads = null;
        foreach (var ea in node.Statement.DescendantNodes().OfType<ElementAccessExpressionSyntax>())
        {
            if (ea.ArgumentList.Arguments.Count == 1
                && ea.Expression.ToString() == dictExpr
                && ea.ArgumentList.Arguments[0].Expression.ToString() == keyExpr)
            {
                indexReads ??= new List<ElementAccessExpressionSyntax>();
                indexReads.Add(ea);
            }
        }

        if (indexReads == null) return;

        var hasWrite = indexReads.Any(ea =>
            (ea.Parent is AssignmentExpressionSyntax assign && assign.Left == ea)
            || ea.Parent is PrefixUnaryExpressionSyntax or PostfixUnaryExpressionSyntax);

        if (!hasWrite)
        {
            Add(
                rule: "cs-dict-containskey-then-index",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 72,
                node: inv,
                message: $"`{dictExpr}.ContainsKey({keyExpr})` followed by `{dictExpr}[{keyExpr}]` hashes and probes the dictionary twice.",
                fix: $"Use `if ({dictExpr}.TryGetValue({keyExpr}, out var value))` to perform a single lookup."
            );
        }
    }

    private void CheckDeepBinaryExpression(BinaryExpressionSyntax node, SyntaxKind kind)
    {
        if (kind is SyntaxKind.EqualsExpression or SyntaxKind.NotEqualsExpression
            or SyntaxKind.GreaterThanExpression or SyntaxKind.GreaterThanOrEqualExpression or SyntaxKind.LessThanExpression)
        {
            CheckConcurrentDictCountEmptiness(node.Left, node.Right, kind, node);
            CheckConcurrentDictCountEmptiness(node.Right, node.Left, FlipComparison(kind), node);
        }

        if (kind is SyntaxKind.EqualsExpression or SyntaxKind.NotEqualsExpression)
        {
            // Round 2 Rule 6: s.Substring(...) == ...
            if (SyntaxNodeHelpers.IsSubstringCall(node.Left) || SyntaxNodeHelpers.IsSubstringCall(node.Right))
            {
                Add(
                    rule: "cs-substring-before-compare",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 85 : 74,
                    node: node,
                    message: "Calling `.Substring(...)` solely to compare strings allocates a throwaway substring on every call.",
                    fix: "Use `str.AsSpan(start, len).SequenceEqual(other)` (or `MemoryExtensions.Equals(..., StringComparison.Ordinal)`) for zero-allocation comparison."
                );
            }

            // Round 2 Rule 7: s.Trim() == ""
            if (IsTrimEmptinessComparison(node.Left, node.Right) || IsTrimEmptinessComparison(node.Right, node.Left))
            {
                Add(
                    rule: "cs-trim-before-empty-check",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 82 : 70,
                    node: node,
                    message: "Calling `.Trim()` to test for empty/whitespace allocates a trimmed string on every call.",
                    fix: "Use `string.IsNullOrWhiteSpace(str)` (or `str.AsSpan().Trim().IsEmpty`) with zero allocations."
                );
            }
        }

        if (kind is SyntaxKind.GreaterThanExpression or SyntaxKind.GreaterThanOrEqualExpression
            or SyntaxKind.EqualsExpression or SyntaxKind.NotEqualsExpression)
        {
            if (IsTrimLengthEmptiness(node.Left, node.Right, kind) || IsTrimLengthEmptiness(node.Right, node.Left, FlipComparison(kind)))
            {
                Add(
                    rule: "cs-trim-before-empty-check",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 82 : 70,
                    node: node,
                    message: "Checking `.Trim().Length` to test for empty/whitespace allocates a trimmed string on every call.",
                    fix: "Use `string.IsNullOrWhiteSpace(str)` (or `str.AsSpan().Trim().IsEmpty`) with zero allocations."
                );
            }
        }
    }

    private void CheckConcurrentDictCountEmptiness(ExpressionSyntax lhs, ExpressionSyntax rhs, SyntaxKind op, SyntaxNode fullNode)
    {
        if (lhs is not MemberAccessExpressionSyntax ma || ma.Name.Identifier.Text != "Count") return;
        if (rhs is not LiteralExpressionSyntax lit || lit.Token.Value is not int num) return;

        var isEmptinessCheck = (op == SyntaxKind.EqualsExpression && num == 0)
            || (op == SyntaxKind.NotEqualsExpression && num == 0)
            || (op == SyntaxKind.GreaterThanExpression && num == 0)
            || (op == SyntaxKind.GreaterThanOrEqualExpression && num == 1);
        if (!isEmptinessCheck) return;

        var dictName = SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var id) ? id : ma.Expression.ToString();
        if (!IsKnownConcurrentDict(dictName)) return;

        Add(
            rule: "cs-concurrent-dict-count-emptiness",
            severity: "high",
            score: 88,
            node: fullNode,
            message: $"`{dictName}.Count` acquires ALL internal bucket locks on `ConcurrentDictionary` just to check emptiness.",
            fix: $"Use `{dictName}.IsEmpty` (or `!{dictName}.IsEmpty`) to avoid locking all buckets unnecessarily."
        );
    }

    private bool IsSpanExpression(ExpressionSyntax expr)
    {
        if (SyntaxNodeHelpers.ExpressionContainsIdentifier(expr, "AsSpan")
            || SyntaxNodeHelpers.ExpressionContainsIdentifier(expr, "Span"))
        {
            return true;
        }
        if (_methodStack.Count > 0)
        {
            var spans = _methodStack.Peek().SpanLocals;
            if (expr is IdentifierNameSyntax id && spans.Contains(id.Identifier.Text)) return true;
            if (expr is ElementAccessExpressionSyntax ea && ea.Expression is IdentifierNameSyntax baseId && spans.Contains(baseId.Identifier.Text)) return true;
        }
        return false;
    }

    private bool IsTrimCall(ExpressionSyntax expr)
    {
        if (expr is not InvocationExpressionSyntax inv
            || inv.ArgumentList.Arguments.Count != 0
            || inv.Expression is not MemberAccessExpressionSyntax ma
            || ma.Name.Identifier.Text is not ("Trim" or "TrimStart" or "TrimEnd"))
        {
            return false;
        }
        return !IsSpanExpression(ma.Expression);
    }

    private static bool IsEmptyStringExpr(ExpressionSyntax expr) =>
        (expr is LiteralExpressionSyntax lit && lit.IsKind(SyntaxKind.StringLiteralExpression) && (string?)lit.Token.Value == string.Empty)
        || (expr is MemberAccessExpressionSyntax { Name.Identifier.Text: "Empty" } ma && SyntaxNodeHelpers.IsStringReceiver(ma.Expression));

    private bool IsTrimEmptinessComparison(ExpressionSyntax a, ExpressionSyntax b) =>
        IsTrimCall(a) && IsEmptyStringExpr(b);

    private bool IsTrimLengthEmptiness(ExpressionSyntax lhs, ExpressionSyntax rhs, SyntaxKind op)
    {
        if (lhs is not MemberAccessExpressionSyntax ma || ma.Name.Identifier.Text != "Length") return false;
        if (!IsTrimCall(ma.Expression)) return false;
        if (rhs is not LiteralExpressionSyntax lit || lit.Token.Value is not int n) return false;
        return (op is SyntaxKind.EqualsExpression or SyntaxKind.NotEqualsExpression or SyntaxKind.GreaterThanExpression && n == 0)
            || (op == SyntaxKind.GreaterThanOrEqualExpression && n == 1);
    }

    private void CheckDeepObjectCreation(ObjectCreationExpressionSyntax node, string simpleType)
    {
        if (simpleType == "TaskCompletionSource" && (node.ArgumentList == null || node.ArgumentList.Arguments.Count == 0))
        {
            var isStaticFieldInit = SyntaxNodeHelpers.IsInsideStaticFieldInitializer(node);
            var isSingleThreadedWasm = relPath.Contains("WebAssembly", StringComparison.OrdinalIgnoreCase);

            if (!isStaticFieldInit && !isSingleThreadedWasm)
            {
                Add(
                    rule: "cs-tcs-sync-continuations",
                    severity: "high",
                    score: 84,
                    node: node,
                    message: "`new TaskCompletionSource(...)` without `TaskCreationOptions.RunContinuationsAsynchronously` runs await continuations synchronously on the `SetResult` thread (lock-reentrancy and thread-hijack risk).",
                    fix: "Pass `TaskCreationOptions.RunContinuationsAsynchronously` to `new TaskCompletionSource(...)`."
                );
            }
        }
        else if (simpleType == "MemoryStream" && _loopDepth > 0 && node.Parent is not ReturnStatementSyntax)
        {
            var isLazyNullInit = SyntaxNodeHelpers.IsInsideLazyNullGuard(node);
            var isInsideLambda = node.Ancestors().TakeWhile(a => a is not MethodDeclarationSyntax).Any(a => a is LambdaExpressionSyntax);
            var wrapsExistingBuffer = node.ArgumentList is { Arguments.Count: >= 1 }
                && node.ArgumentList.Arguments[0].Expression is not LiteralExpressionSyntax;

            if (!isLazyNullInit && !isInsideLambda && !wrapsExistingBuffer)
            {
                Add(
                    rule: "cs-memorystream-in-loop",
                    severity: "high",
                    score: 84,
                    node: node,
                    message: "Allocating `new MemoryStream(...)` inside a loop creates a stream and resizable `byte[]` buffer on every iteration.",
                    fix: "Reuse a single `MemoryStream` via `SetLength(0)` / `Position = 0`, use `ArrayPool<byte>.Shared`, or write to an `IBufferWriter<byte>`."
                );
            }
        }
        else if (simpleType == "JsonSerializerOptions" && _methodStack.Count > 0)
        {
            var mName = _methodStack.Peek().Name;
            var isStartupOrConfig = mName is ".ctor"
                || mName.StartsWith("Create", StringComparison.Ordinal)
                || mName.StartsWith("Configure", StringComparison.Ordinal)
                || mName.StartsWith("Build", StringComparison.Ordinal)
                || mName.StartsWith("Initialize", StringComparison.Ordinal)
                || mName.StartsWith("GetDefault", StringComparison.Ordinal)
                || mName.StartsWith("GetOrCreate", StringComparison.Ordinal)
                || mName.StartsWith("GetSerializerOptions", StringComparison.Ordinal)
                || mName.StartsWith("SetMessageSerializerOptions", StringComparison.Ordinal)
                || mName.StartsWith("Map", StringComparison.Ordinal);
            var isStaticFieldInit = SyntaxNodeHelpers.IsInsideStaticFieldInitializer(node);
            var isLazyCached = SyntaxNodeHelpers.IsInsideLazyNullGuard(node)
                || (node.Parent is AssignmentExpressionSyntax assignExpr && assignExpr.Left is IdentifierNameSyntax lid && lid.Identifier.Text.StartsWith('_'))
                || node.Ancestors().Take(4).OfType<InvocationExpressionSyntax>().Any(inv =>
                    inv.Expression is MemberAccessExpressionSyntax cma && cma.Name.Identifier.Text == "CompareExchange");
            var isReturned = node.Parent is ReturnStatementSyntax or ArrowExpressionClauseSyntax;

            if (!isStartupOrConfig && !isStaticFieldInit && !isLazyCached && !isReturned)
            {
                Add(
                    rule: "cs-json-serializer-options-new",
                    severity: _loopDepth > 0 ? "critical" : "high",
                    score: _loopDepth > 0 ? 94 : 86,
                    node: node,
                    message: "Instantiating `new JsonSerializerOptions(...)` per call bypasses `System.Text.Json`'s internal type-metadata cache and forces reflection/converter rebuilds on every call.",
                    fix: "Hoist and reuse a `static readonly JsonSerializerOptions` instance (or `JsonSerializerOptions.Web` / source-generated `JsonSerializerContext`)."
                );
            }
        }
    }

    private void CheckDeepArrayCreation(ArrayCreationExpressionSyntax node)
    {
        // Round 3 Rule 9: new T[0] -> Array.Empty<T>()
        if (node.Initializer != null) return;
        if (node.Type.RankSpecifiers.Count == 1
            && node.Type.RankSpecifiers[0].Sizes.Count == 1
            && node.Type.RankSpecifiers[0].Sizes[0] is LiteralExpressionSyntax lit
            && lit.Token.Value is int n && n == 0)
        {
            var isStaticFieldInit = SyntaxNodeHelpers.IsInsideStaticFieldInitializer(node);
            var isInlineTest = _typeStack.Count > 0 && (_typeStack.Peek() == "Tests" || _typeStack.Peek().EndsWith("Tests", StringComparison.Ordinal));
            if (!isStaticFieldInit && !isInlineTest)
            {
                Add(
                    rule: "cs-new-empty-array",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 82 : 68,
                    node: node,
                    message: $"`new {node.Type.ElementType}[0]` allocates a new zero-length array on the heap on every execution.",
                    fix: $"Use `Array.Empty<{node.Type.ElementType}>()` (or `[]`) to reuse the cached singleton empty array."
                );
            }
        }
    }

    private void CheckDeepInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Round 1 Rule 2: ConcurrentDictionary.AddOrUpdate(key, addFactory, updateFactory) with capturing lambdas
        if (methodName == "AddOrUpdate" && node.ArgumentList.Arguments.Count == 3)
        {
            var arg1 = node.ArgumentList.Arguments[1].Expression;
            var arg2 = node.ArgumentList.Arguments[2].Expression;
            var captures1 = arg1 is LambdaExpressionSyntax l1 && !l1.Modifiers.Any(SyntaxKind.StaticKeyword) && LambdaCapturesOuter(l1);
            var captures2 = arg2 is LambdaExpressionSyntax l2 && !l2.Modifiers.Any(SyntaxKind.StaticKeyword) && LambdaCapturesOuter(l2);
            if (captures1 || captures2)
            {
                Add(
                    rule: "cs-concurrent-dict-addorupdate-closure",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 86 : 78,
                    node: node,
                    message: "3-argument `AddOrUpdate(key, addFactory, updateFactory)` with capturing lambdas allocates closures/delegates on every call.",
                    fix: "Use the 4-argument `AddOrUpdate(key, static (k, arg) => ..., static (k, v, arg) => ..., factoryArg)` overload."
                );
            }
        }

        // Round 2 Rule 5: x.Split(...).ToArray()
        if (methodName == "ToArray" && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax prevSplit
            && prevSplit.Expression is MemberAccessExpressionSyntax splitMa
            && splitMa.Name.Identifier.Text == "Split")
        {
            Add(
                rule: "cs-split-to-array",
                severity: "high",
                score: 84,
                node: node,
                message: "`.Split(...).ToArray()` copies an array that `string.Split(...)` already allocated as `string[]`.",
                fix: "Remove the redundant `.ToArray()` call (or parse with `ReadOnlySpan<char>.Split` for zero allocations)."
            );
        }

        // Round 4 Rule 4: str.Split(...) inside a loop (skip ReadOnlySpan<char>.Split)
        if (_loopDepth > 0 && methodName == "Split"
            && !SyntaxNodeHelpers.IsRegexStaticReceiver(ma.Expression)
            && !IsSpanExpression(ma.Expression)
            && !IsSpanSplitForEach(node, ma))
        {
            Add(
                rule: "cs-string-split-in-loop",
                severity: "high",
                score: 80,
                node: node,
                message: "Calling `string.Split(...)` inside a loop allocates a `string[]` and substring objects on every iteration.",
                fix: "Use `ReadOnlySpan<char>.Split(...)` (.NET 8/9+) or an `IndexOf` / `Slice` loop for zero-allocation tokenization."
            );
        }

        // Round 5 Rule 6: Static Regex.IsMatch / Match / Matches / Replace / Split inside a loop
        if (_loopDepth > 0
            && methodName is "IsMatch" or "Match" or "Matches" or "Replace" or "Split"
            && node.ArgumentList.Arguments.Count >= 2
            && SyntaxNodeHelpers.IsRegexStaticReceiver(ma.Expression))
        {
            Add(
                rule: "cs-regex-static-in-loop",
                severity: "high",
                score: 86,
                node: node,
                message: $"`Regex.{methodName}(...)` inside a loop queries the global 15-entry `Regex` cache on every iteration (thrashing and recompiling under load).",
                fix: "Hoist the pattern to a `[GeneratedRegex(...)]` source-generated method or `static readonly Regex` field."
            );
        }

        // Round 5 Rule 7: Enum.GetValues / Enum.GetNames / Enum.GetName inside a loop
        if (_loopDepth > 0
            && methodName is "GetValues" or "GetValuesAsUnderlyingType" or "GetNames" or "GetName"
            && SyntaxNodeHelpers.IsEnumStaticReceiver(ma.Expression))
        {
            Add(
                rule: "cs-enum-getvalues-or-name-in-loop",
                severity: "high",
                score: 82,
                node: node,
                message: $"`Enum.{methodName}(...)` inside a loop allocates reflection arrays/strings on every iteration.",
                fix: $"Hoist `Enum.{methodName}(...)` to a `static readonly` field or before the loop."
            );
        }

        // Round 2 Rule 6b: s.Substring(...).Equals(...) / .StartsWith(...) / .EndsWith(...) / .Contains(...)
        if (methodName is "Equals" or "StartsWith" or "EndsWith" or "Contains"
            && SyntaxNodeHelpers.IsSubstringCall(ma.Expression))
        {
            Add(
                rule: "cs-substring-before-compare",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 85 : 74,
                node: node,
                message: $"Calling `.Substring(...)` before `.{methodName}(...)` allocates a throwaway substring on every call.",
                fix: $"Slice with `str.AsSpan(...)` and call `.{methodName}(...)` / `.SequenceEqual(...)` with zero allocations."
            );
        }

        // Round 2 Rule 7b: string.IsNullOrEmpty(s.Trim())
        if (methodName == "IsNullOrEmpty" && node.ArgumentList.Arguments.Count == 1
            && IsTrimCall(node.ArgumentList.Arguments[0].Expression))
        {
            Add(
                rule: "cs-trim-before-empty-check",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 72,
                node: node,
                message: "`string.IsNullOrEmpty(s.Trim())` allocates a trimmed string just to check for whitespace.",
                fix: "Use `string.IsNullOrWhiteSpace(s)` for a zero-allocation check."
            );
        }

        // Round 2 Rule 8 & Round 3 Rule 11: StringBuilder.Append(a + b) or sb.Append(string.Format(...))
        if (methodName is "Append" or "AppendLine" && node.ArgumentList.Arguments.Count == 1
            && ma.Expression is IdentifierNameSyntax sbId
            && IsKnownStringBuilder(sbId.Identifier.Text))
        {
            var argExpr = node.ArgumentList.Arguments[0].Expression;
            if (argExpr is BinaryExpressionSyntax addBin && addBin.IsKind(SyntaxKind.AddExpression)
                && HasNonConstantStringOperand(addBin))
            {
                Add(
                    rule: "cs-stringbuilder-append-concat",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 84 : 72,
                    node: node,
                    message: $"`{sbId.Identifier.Text}.{methodName}(a + b)` allocates a temporary concatenated string before appending it to the `StringBuilder`.",
                    fix: $"Chain `{sbId.Identifier.Text}.Append(a).Append(b)` (or use an interpolated string handler `{sbId.Identifier.Text}.{methodName}($\"...\")` on .NET 6+) to avoid intermediate string allocation."
                );
            }
            else if (argExpr is InvocationExpressionSyntax fmtInv
                && fmtInv.Expression is MemberAccessExpressionSyntax fmtMa
                && fmtMa.Name.Identifier.Text == "Format"
                && SyntaxNodeHelpers.IsStringReceiver(fmtMa.Expression))
            {
                Add(
                    rule: "cs-stringbuilder-append-format-call",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 84 : 74,
                    node: node,
                    message: $"`{sbId.Identifier.Text}.{methodName}(string.Format(...))` allocates a formatted string just to copy it into the `StringBuilder`.",
                    fix: $"Call `{sbId.Identifier.Text}.AppendFormat(...)` directly to format straight into the `StringBuilder` buffer."
                );
            }
        }

        // Round 3 Rule 10: .Where(pred).FirstOrDefault() / .Any() / .Count() / .First() / .Single() / .SingleOrDefault()
        if (methodName is "First" or "FirstOrDefault" or "Any" or "Count" or "Single" or "SingleOrDefault"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax whereInv
            && whereInv.ArgumentList.Arguments.Count == 1
            && whereInv.Expression is MemberAccessExpressionSyntax whereMa
            && whereMa.Name.Identifier.Text == "Where"
            && whereInv.ArgumentList.Arguments[0].Expression is SimpleLambdaExpressionSyntax)
        {
            var isStaticFieldInit = SyntaxNodeHelpers.IsInsideStaticFieldInitializer(node);
            var looksLikeQueryable = SyntaxNodeHelpers.ExpressionContainsIdentifier(whereMa.Expression, "AsQueryable")
                || SyntaxNodeHelpers.ExpressionContainsIdentifier(whereMa.Expression, "Query")
                || SyntaxNodeHelpers.ExpressionContainsIdentifier(whereMa.Expression, "Set");

            if (!isStaticFieldInit && !looksLikeQueryable)
            {
                Add(
                    rule: "cs-linq-where-then-terminal",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 84 : 70,
                    node: node,
                    message: $"`.Where(pred).{methodName}()` allocates an unnecessary `WhereEnumerableIterator` wrapper.",
                    fix: $"Fold the predicate directly into `.{methodName}(pred)`."
                );
            }
        }

        // Round 3 Rule 12: list.Contains(item) inside a loop on a known List<T>/T[]
        if (_loopDepth > 0 && methodName == "Contains" && node.ArgumentList.Arguments.Count == 1
            && ma.Expression is IdentifierNameSyntax cid
            && IsKnownLinearList(cid.Identifier.Text)
            && !IsInsideLinqQuantifierLambda(node))
        {
            Add(
                rule: "cs-list-contains-in-loop",
                severity: "high",
                score: 82,
                node: node,
                message: $"`{cid.Identifier.Text}.Contains(...)` inside a loop performs an O(N*M) linear scan over a list/array.",
                fix: $"Convert `{cid.Identifier.Text}` to a `HashSet<T>` (or `FrozenSet<T>`) outside the loop for O(1) lookups."
            );
        }
    }

    private static bool IsSpanSplitForEach(InvocationExpressionSyntax splitNode, MemberAccessExpressionSyntax ma)
    {
        if (splitNode.Parent is not ForEachStatementSyntax fe || fe.Expression != splitNode) return false;
        var loopVar = fe.Identifier.Text;
        var receiverStr = ma.Expression.ToString();
        return fe.Statement.DescendantNodes().OfType<ElementAccessExpressionSyntax>().Any(ea =>
            ea.ArgumentList.Arguments.Count == 1
            && ea.ArgumentList.Arguments[0].Expression is IdentifierNameSyntax idxId
            && idxId.Identifier.Text == loopVar
            && ea.Expression.ToString() == receiverStr);
    }

    private static bool IsInsideLinqQuantifierLambda(InvocationExpressionSyntax containsNode)
    {
        foreach (var anc in containsNode.Ancestors().TakeWhile(a => a is not MethodDeclarationSyntax))
        {
            if (anc is LambdaExpressionSyntax
                && anc.Parent is ArgumentSyntax { Parent: ArgumentListSyntax { Parent: InvocationExpressionSyntax outerInv } }
                && outerInv.Expression is MemberAccessExpressionSyntax outerMa
                && outerMa.Name.Identifier.Text is "Any" or "All")
            {
                return true;
            }
        }
        return false;
    }

    private static bool HasNonConstantStringOperand(BinaryExpressionSyntax addBin)
    {
        var hasStringLiteral = false;
        var hasNonLiteral = false;
        var stack = new Stack<ExpressionSyntax>();
        stack.Push(addBin);
        while (stack.Count > 0)
        {
            var e = stack.Pop();
            if (e is BinaryExpressionSyntax b && b.IsKind(SyntaxKind.AddExpression))
            {
                stack.Push(b.Left);
                stack.Push(b.Right);
            }
            else if (e is LiteralExpressionSyntax lit && lit.IsKind(SyntaxKind.StringLiteralExpression))
            {
                hasStringLiteral = true;
            }
            else if (e is not LiteralExpressionSyntax)
            {
                hasNonLiteral = true;
            }
        }
        return hasStringLiteral && hasNonLiteral;
    }
}
