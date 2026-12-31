using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Deep rules mined across Rounds 1-6 from dotnet/efcore and dotnet/aspnetcore
/// (ConcurrentDictionary/locking, string/span/formatting, LINQ/collections, async/streams/disposables,
/// serialization/regex/reflection). Runs on the already-parsed Roslyn SyntaxTree with zero re-parse cost.
/// </summary>
internal sealed class RoslynDeepRulesWalker(string relPath) : CSharpSyntaxWalker
{
    public List<Finding> Findings { get; } = new();

    private readonly Stack<string> _typeStack = new();
    private readonly Stack<TypeContext> _typeCtxStack = new();
    private readonly Stack<MethodCtx> _methodStack = new();
    private int _loopDepth;

    private sealed class TypeContext
    {
        public HashSet<string> StaticMembers { get; } = new(StringComparer.Ordinal);
        public HashSet<string> ConcurrentDictMembers { get; } = new(StringComparer.Ordinal);
        public HashSet<string> StringBuilderMembers { get; } = new(StringComparer.Ordinal);
        public HashSet<string> LinearListMembers { get; } = new(StringComparer.Ordinal);
    }

    private sealed class MethodCtx
    {
        public required string Name { get; init; }
        public HashSet<string> ConcurrentDictLocals { get; } = new(StringComparer.Ordinal);
        public HashSet<string> StringBuilderLocals { get; } = new(StringComparer.Ordinal);
        public HashSet<string> LinearListLocals { get; } = new(StringComparer.Ordinal);
        public HashSet<string> DictLocals { get; } = new(StringComparer.Ordinal);
        public HashSet<string> SpanLocals { get; } = new(StringComparer.Ordinal);
    }

    private string CurrentFn
    {
        get
        {
            var t = _typeStack.Count > 0 ? _typeStack.Peek() : "<global>";
            var m = _methodStack.Count > 0 ? _methodStack.Peek().Name : "<ctor/init>";
            return $"{t}.{m}";
        }
    }

    private static int LineOf(SyntaxNode node) =>
        node.GetLocation().GetLineSpan().StartLinePosition.Line + 1;

    private void Add(string rule, string severity, int score, SyntaxNode node, string message, string fix)
    {
        Findings.Add(new Finding(
            Tool: RoslynSyntaxAnalyzer.ToolId,
            Rule: rule,
            Severity: severity,
            Score: score,
            File: relPath,
            Line: LineOf(node),
            Fn: CurrentFn,
            Message: message,
            Fix: fix));
    }

    private bool IsInsideColdErrorOrThrowBlock(SyntaxNode node)
    {
        if (_methodStack.Count > 0)
        {
            var m = _methodStack.Peek().Name;
            if (m.StartsWith("Throw", StringComparison.Ordinal)
                || m.EndsWith("ErrorMessage", StringComparison.Ordinal))
            {
                return true;
            }
        }
        foreach (var anc in node.Ancestors())
        {
            if (anc is ThrowStatementSyntax or ThrowExpressionSyntax) return true;
            if (anc is ObjectCreationExpressionSyntax obj && obj.Type.ToString().EndsWith("Exception", StringComparison.Ordinal))
            {
                return true;
            }
            if (anc is BlockSyntax block && block.Statements.Count > 0 && block.Statements[^1] is ThrowStatementSyntax)
            {
                return true;
            }
            if (anc is InvocationExpressionSyntax inv)
            {
                var expr = inv.Expression.ToString();
                if (expr.StartsWith("Debug.Assert", StringComparison.Ordinal) || expr.StartsWith("Trace.", StringComparison.Ordinal))
                {
                    return true;
                }
            }
            if (anc is MethodDeclarationSyntax or ConstructorDeclarationSyntax or LocalFunctionStatementSyntax)
            {
                break;
            }
        }
        return false;
    }

    private static TypeContext BuildTypeContext(TypeDeclarationSyntax node)
    {
        var tc = new TypeContext();
        foreach (var member in node.Members)
        {
            if (member is FieldDeclarationSyntax field)
            {
                var typeStr = field.Declaration.Type.ToString();
                var isStatic = field.Modifiers.Any(SyntaxKind.StaticKeyword) || field.Modifiers.Any(SyntaxKind.ConstKeyword);
                foreach (var v in field.Declaration.Variables)
                {
                    var name = v.Identifier.Text;
                    if (isStatic) tc.StaticMembers.Add(name);
                    if (IsConcurrentDictType(typeStr)) tc.ConcurrentDictMembers.Add(name);
                    else if (IsStringBuilderType(typeStr)) tc.StringBuilderMembers.Add(name);
                    else if (IsLinearListType(typeStr) && !(isStatic && IsSmallInlineCollection(v.Initializer?.Value)))
                    {
                        tc.LinearListMembers.Add(name);
                    }
                }
            }
            else if (member is PropertyDeclarationSyntax prop)
            {
                var typeStr = prop.Type.ToString();
                var name = prop.Identifier.Text;
                if (prop.Modifiers.Any(SyntaxKind.StaticKeyword)) tc.StaticMembers.Add(name);
                if (IsConcurrentDictType(typeStr)) tc.ConcurrentDictMembers.Add(name);
                else if (IsStringBuilderType(typeStr)) tc.StringBuilderMembers.Add(name);
                else if (IsLinearListType(typeStr)) tc.LinearListMembers.Add(name);
            }
        }
        return tc;
    }

    private static bool IsSmallInlineCollection(ExpressionSyntax? expr)
    {
        const int SmallThreshold = 8;
        return expr switch
        {
            CollectionExpressionSyntax ce => ce.Elements.Count <= SmallThreshold,
            ArrayCreationExpressionSyntax ac => ac.Initializer != null && ac.Initializer.Expressions.Count <= SmallThreshold,
            ImplicitArrayCreationExpressionSyntax iac => iac.Initializer.Expressions.Count <= SmallThreshold,
            InitializerExpressionSyntax init => init.Expressions.Count <= SmallThreshold,
            _ => false,
        };
    }

    private static bool IsConcurrentDictType(string t)
    {
        var clean = t.TrimEnd('?');
        return clean.StartsWith("ConcurrentDictionary<", StringComparison.Ordinal)
            || clean.Contains(".ConcurrentDictionary<", StringComparison.Ordinal);
    }

    private static bool IsStringBuilderType(string t)
    {
        var clean = t.TrimEnd('?');
        return clean is "StringBuilder" or "System.Text.StringBuilder" or "IndentedStringBuilder" or "ValueStringBuilder";
    }

    private static bool IsLinearListType(string t)
    {
        var clean = t.TrimEnd('?');
        return clean.StartsWith("List<", StringComparison.Ordinal)
            || clean.StartsWith("IList<", StringComparison.Ordinal)
            || clean.StartsWith("IReadOnlyList<", StringComparison.Ordinal)
            || clean.EndsWith("[]", StringComparison.Ordinal);
    }

    private static bool IsDictionaryType(string t)
    {
        var clean = t.TrimEnd('?');
        return clean.StartsWith("Dictionary<", StringComparison.Ordinal)
            || clean.StartsWith("IDictionary<", StringComparison.Ordinal)
            || clean.StartsWith("IReadOnlyDictionary<", StringComparison.Ordinal)
            || clean.StartsWith("ConcurrentDictionary<", StringComparison.Ordinal)
            || clean.StartsWith("FrozenDictionary<", StringComparison.Ordinal);
    }

    private bool IsKnownConcurrentDict(string name)
    {
        if (_methodStack.Count > 0 && _methodStack.Peek().ConcurrentDictLocals.Contains(name)) return true;
        foreach (var tc in _typeCtxStack)
        {
            if (tc.ConcurrentDictMembers.Contains(name)) return true;
        }
        return false;
    }

    private bool IsKnownStringBuilder(string name)
    {
        if (name is "sb" or "builder" or "_builder" or "stringBuilder") return true;
        if (_methodStack.Count > 0 && _methodStack.Peek().StringBuilderLocals.Contains(name)) return true;
        foreach (var tc in _typeCtxStack)
        {
            if (tc.StringBuilderMembers.Contains(name)) return true;
        }
        return false;
    }

    private bool IsKnownLinearList(string name)
    {
        if (_methodStack.Count > 0 && _methodStack.Peek().LinearListLocals.Contains(name)) return true;
        foreach (var tc in _typeCtxStack)
        {
            if (tc.LinearListMembers.Contains(name)) return true;
        }
        return false;
    }

    private bool IsStaticMember(string name)
    {
        foreach (var tc in _typeCtxStack)
        {
            if (tc.StaticMembers.Contains(name)) return true;
        }
        return false;
    }

    public override void VisitClassDeclaration(ClassDeclarationSyntax node)
    {
        _typeStack.Push(node.Identifier.Text);
        _typeCtxStack.Push(BuildTypeContext(node));
        base.VisitClassDeclaration(node);
        _typeCtxStack.Pop();
        _typeStack.Pop();
    }

    public override void VisitStructDeclaration(StructDeclarationSyntax node)
    {
        _typeStack.Push(node.Identifier.Text);
        _typeCtxStack.Push(BuildTypeContext(node));
        base.VisitStructDeclaration(node);
        _typeCtxStack.Pop();
        _typeStack.Pop();
    }

    public override void VisitRecordDeclaration(RecordDeclarationSyntax node)
    {
        _typeStack.Push(node.Identifier.Text);
        _typeCtxStack.Push(BuildTypeContext(node));
        base.VisitRecordDeclaration(node);
        _typeCtxStack.Pop();
        _typeStack.Pop();
    }

    private void VisitCallable(string name, ParameterListSyntax? parameters, SyntaxNode? body, ArrowExpressionClauseSyntax? exprBody)
    {
        var ctx = new MethodCtx { Name = name };
        if (parameters != null)
        {
            foreach (var p in parameters.Parameters)
            {
                var t = p.Type?.ToString() ?? "";
                var id = p.Identifier.Text;
                ClassifyLocal(ctx, id, t);
            }
        }

        _methodStack.Push(ctx);
        var savedLoop = _loopDepth;
        _loopDepth = 0;

        if (body != null) Visit(body);
        else if (exprBody != null) Visit(exprBody);

        _loopDepth = savedLoop;
        _methodStack.Pop();
    }

    private static void ClassifyLocal(MethodCtx ctx, string name, string typeStr)
    {
        if (IsConcurrentDictType(typeStr))
        {
            ctx.ConcurrentDictLocals.Add(name);
            ctx.DictLocals.Add(name);
        }
        else if (IsDictionaryType(typeStr))
        {
            ctx.DictLocals.Add(name);
        }
        else if (IsStringBuilderType(typeStr))
        {
            ctx.StringBuilderLocals.Add(name);
        }
        else if (IsLinearListType(typeStr))
        {
            ctx.LinearListLocals.Add(name);
        }
        else if (typeStr.Contains("Span<", StringComparison.Ordinal))
        {
            ctx.SpanLocals.Add(name);
        }
    }

    public override void VisitMethodDeclaration(MethodDeclarationSyntax node)
    {
        // Round 4 Rule 1: async Task/Task<T> passthrough state machine (`=> await FooAsync()` or `{ return await FooAsync(); }`)
        if (node.Modifiers.Any(SyntaxKind.AsyncKeyword) && !IsInsideColdErrorOrThrowBlock(node))
        {
            var retType = node.ReturnType.ToString();
            var isTaskReturn = retType == "Task" || retType.StartsWith("Task<", StringComparison.Ordinal)
                || retType == "System.Threading.Tasks.Task" || retType.StartsWith("System.Threading.Tasks.Task<", StringComparison.Ordinal);

            if (isTaskReturn)
            {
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
                    else if (b.Statements[0] is ExpressionStatementSyntax { Expression: AwaitExpressionSyntax stmtAwait } && retType is "Task" or "System.Threading.Tasks.Task")
                    {
                        singleAwait = stmtAwait;
                    }
                }

                if (singleAwait != null)
                {
                    var innerStr = singleAwait.Expression.ToString();
                    // Skip .ConfigureAwait(...) (returns ConfiguredTaskAwaitable, not Task) and ValueTask-returning calls
                    var isConfigureAwait = innerStr.Contains(".ConfigureAwait(", StringComparison.Ordinal);
                    var looksLikeValueTask = innerStr.Contains("AsTask(", StringComparison.Ordinal)
                        || innerStr.Contains("DisposeAsync(", StringComparison.Ordinal)
                        || innerStr.Contains("ReadAsync(", StringComparison.Ordinal)
                        || innerStr.Contains("WriteAsync(", StringComparison.Ordinal)
                        || innerStr.Contains("FlushAsync(", StringComparison.Ordinal)
                        || innerStr.Contains("LogErrorAsync(", StringComparison.Ordinal);
                    // Skip when receiver is a sync helper invocation (e.g. EnsureNotNull(x).ExecuteAsync()) or uses `!`
                    // because `async` deliberately captures synchronous throw into a faulted Task
                    var hasSyncReceiverRisk = singleAwait.Expression is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax invMa }
                        && (invMa.Expression is InvocationExpressionSyntax || invMa.Expression is PostfixUnaryExpressionSyntax);

                    if (!isConfigureAwait && !looksLikeValueTask && !hasSyncReceiverRisk)
                    {
                        _methodStack.Push(new MethodCtx { Name = node.Identifier.Text });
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
                }
            }
        }

        VisitCallable(node.Identifier.Text, node.ParameterList, node.Body, node.ExpressionBody);
    }

    public override void VisitConstructorDeclaration(ConstructorDeclarationSyntax node)
        => VisitCallable(".ctor", node.ParameterList, node.Body, node.ExpressionBody);

    public override void VisitAccessorDeclaration(AccessorDeclarationSyntax node)
    {
        var propName = (node.Parent?.Parent as PropertyDeclarationSyntax)?.Identifier.Text ?? "accessor";
        VisitCallable($"{propName}.{node.Keyword.Text}", null, node.Body, node.ExpressionBody);
    }

    public override void VisitLocalDeclarationStatement(LocalDeclarationStatementSyntax node)
    {
        if (_methodStack.Count > 0)
        {
            var ctx = _methodStack.Peek();
            var declType = node.Declaration.Type.ToString();
            var isUsingDecl = node.UsingKeyword.IsKind(SyntaxKind.UsingKeyword);

            foreach (var v in node.Declaration.Variables)
            {
                var id = v.Identifier.Text;
                if (declType != "var")
                {
                    ClassifyLocal(ctx, id, declType);
                }
                else if (v.Initializer?.Value is ObjectCreationExpressionSyntax obj)
                {
                    ClassifyLocal(ctx, id, obj.Type.ToString());
                }
                else if (v.Initializer?.Value is InvocationExpressionSyntax initInv
                    && initInv.Expression is MemberAccessExpressionSyntax initMa
                    && initMa.Name.Identifier.Text is "AsSpan" or "Slice")
                {
                    ctx.SpanLocals.Add(id);
                }

                // Round 4 Rule 3 (mined from aspnetcore#70418): CancellationTokenSource with timeout / CreateLinkedTokenSource without using or Dispose
                if (!isUsingDecl && v.Initializer?.Value != null && !IsInsideColdErrorOrThrowBlock(node))
                {
                    var isRiskyCts = false;
                    if (v.Initializer.Value is ObjectCreationExpressionSyntax ctsNew
                        && (ctsNew.Type.ToString() is "CancellationTokenSource" or "System.Threading.CancellationTokenSource")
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

                    if (isRiskyCts)
                    {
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
                }
            }
        }
        base.VisitLocalDeclarationStatement(node);
    }

    private static bool IsCtsDisposedOrEscapes(string varName, BlockSyntax methodBody)
    {
        // Disposed via .Dispose() / DisposeTokenSource(...) / TryReset() / CancelAfter
        if (methodBody.DescendantNodes().OfType<InvocationExpressionSyntax>().Any(inv =>
        {
            if (inv.Expression is MemberAccessExpressionSyntax m
                && m.Expression.ToString() == varName
                && m.Name.Identifier.Text is "Dispose" or "DisposeAsync")
            {
                return true;
            }
            // Passed as an argument to another method/ctor (ownership transfer, e.g. Register/Store/DisposeHelper)
            if (inv.ArgumentList.Arguments.Any(a => a.Expression is IdentifierNameSyntax aid && aid.Identifier.Text == varName))
            {
                return true;
            }
            return false;
        }))
        {
            return true;
        }

        // Passed into object constructor / initializer, assigned to field/property, or returned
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
            (a.Left.ToString().StartsWith("_", StringComparison.Ordinal) || a.Left.ToString().Contains('.', StringComparison.Ordinal) || a.Parent is InitializerExpressionSyntax)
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

    private static bool IsDirectIdentifierReturn(ExpressionSyntax? expr, string varName)
    {
        return expr switch
        {
            IdentifierNameSyntax id => id.Identifier.Text == varName,
            ParenthesizedExpressionSyntax paren => IsDirectIdentifierReturn(paren.Expression, varName),
            CastExpressionSyntax cast => IsDirectIdentifierReturn(cast.Expression, varName),
            ConditionalExpressionSyntax cond => IsDirectIdentifierReturn(cond.WhenTrue, varName) || IsDirectIdentifierReturn(cond.WhenFalse, varName),
            TupleExpressionSyntax tuple => tuple.Arguments.Any(a => IsDirectIdentifierReturn(a.Expression, varName)),
            _ => false,
        };
    }

    public override void VisitForStatement(ForStatementSyntax node)
    {
        if (node.Declaration != null) Visit(node.Declaration);
        foreach (var init in node.Initializers) Visit(init);
        _loopDepth++;
        if (node.Condition != null) Visit(node.Condition);
        foreach (var inc in node.Incrementors) Visit(inc);
        Visit(node.Statement);
        _loopDepth--;
    }

    public override void VisitForEachStatement(ForEachStatementSyntax node)
    {
        Visit(node.Expression);
        _loopDepth++;
        Visit(node.Statement);
        _loopDepth--;
    }

    public override void VisitWhileStatement(WhileStatementSyntax node)
    {
        _loopDepth++;
        base.VisitWhileStatement(node);
        _loopDepth--;
    }

    public override void VisitDoStatement(DoStatementSyntax node)
    {
        _loopDepth++;
        base.VisitDoStatement(node);
        _loopDepth--;
    }

    // Round 1 Rule 3: if (dict.ContainsKey(k)) { ... dict[k] ... } (double lookup without write)
    public override void VisitIfStatement(IfStatementSyntax node)
    {
        if (!IsInsideColdErrorOrThrowBlock(node)
            && node.Condition is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text == "ContainsKey"
            && inv.ArgumentList.Arguments.Count == 1)
        {
            var dictExpr = ma.Expression.ToString();
            var keyExpr = inv.ArgumentList.Arguments[0].Expression.ToString();

            var indexReads = node.Statement.DescendantNodes()
                .OfType<ElementAccessExpressionSyntax>()
                .Where(ea =>
                    ea.Expression.ToString() == dictExpr
                    && ea.ArgumentList.Arguments.Count == 1
                    && ea.ArgumentList.Arguments[0].Expression.ToString() == keyExpr)
                .ToList();

            if (indexReads.Count > 0)
            {
                // Skip if the indexed slot is being written/mutated (e.g. `dict[k] = ...` or `dict[k]++`)
                var hasWrite = indexReads.Any(ea =>
                    (ea.Parent is AssignmentExpressionSyntax assign && assign.Left == ea)
                    || ea.Parent is PrefixUnaryExpressionSyntax
                    || ea.Parent is PostfixUnaryExpressionSyntax);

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
        }

        base.VisitIfStatement(node);
    }

    // Round 1 Rule 1: ConcurrentDictionary.Count == 0 / > 0 / != 0 (acquires all bucket locks!)
    // Round 2 Rule 6: s.Substring(...) == ...
    // Round 2 Rule 7: s.Trim().Length == 0 / s.Trim() == ""
    public override void VisitBinaryExpression(BinaryExpressionSyntax node)
    {
        if (!IsInsideColdErrorOrThrowBlock(node))
        {
            var kind = node.Kind();
            if (kind is SyntaxKind.EqualsExpression or SyntaxKind.NotEqualsExpression
                or SyntaxKind.GreaterThanExpression or SyntaxKind.GreaterThanOrEqualExpression
                or SyntaxKind.LessThanExpression)
            {
                CheckConcurrentDictCountEmptiness(node.Left, node.Right, kind, node);
                CheckConcurrentDictCountEmptiness(node.Right, node.Left, FlipOp(kind), node);
            }

            if (kind is SyntaxKind.EqualsExpression or SyntaxKind.NotEqualsExpression)
            {
                // Round 2 Rule 6: s.Substring(...) == ...
                if (IsSubstringCall(node.Left) || IsSubstringCall(node.Right))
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

                // Round 2 Rule 7: s.Trim() == "" / s.Trim() != "" / s.Trim().Length == 0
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
                if (IsTrimLengthEmptiness(node.Left, node.Right, kind) || IsTrimLengthEmptiness(node.Right, node.Left, FlipOp(kind)))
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

        base.VisitBinaryExpression(node);
    }

    private static SyntaxKind FlipOp(SyntaxKind k) => k switch
    {
        SyntaxKind.GreaterThanExpression => SyntaxKind.LessThanExpression,
        SyntaxKind.LessThanExpression => SyntaxKind.GreaterThanExpression,
        SyntaxKind.GreaterThanOrEqualExpression => SyntaxKind.LessThanOrEqualExpression,
        SyntaxKind.LessThanOrEqualExpression => SyntaxKind.GreaterThanOrEqualExpression,
        _ => k,
    };

    private void CheckConcurrentDictCountEmptiness(ExpressionSyntax lhs, ExpressionSyntax rhs, SyntaxKind op, SyntaxNode fullNode)
    {
        if (lhs is not MemberAccessExpressionSyntax ma || ma.Name.Identifier.Text != "Count") return;
        if (rhs is not LiteralExpressionSyntax lit || lit.Token.Value is not int num) return;

        var isEmptinessCheck = (op == SyntaxKind.EqualsExpression && num == 0)
            || (op == SyntaxKind.NotEqualsExpression && num == 0)
            || (op == SyntaxKind.GreaterThanExpression && num == 0)
            || (op == SyntaxKind.GreaterThanOrEqualExpression && num == 1);
        if (!isEmptinessCheck) return;

        var dictName = ma.Expression is IdentifierNameSyntax id ? id.Identifier.Text : ma.Expression.ToString();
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

    private static bool IsSubstringCall(ExpressionSyntax expr) =>
        expr is InvocationExpressionSyntax inv
        && inv.Expression is MemberAccessExpressionSyntax ma
        && ma.Name.Identifier.Text == "Substring";

    private bool IsSpanExpression(ExpressionSyntax expr)
    {
        var text = expr.ToString();
        if (text.Contains("AsSpan", StringComparison.Ordinal) || text.Contains("Span", StringComparison.Ordinal))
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
        // Zero-allocation ReadOnlySpan<char>.Trim() (e.g. `value.AsSpan().Trim().Length == 0` or `raw[seg].Trim()`) is NOT a string alloc!
        return !IsSpanExpression(ma.Expression);
    }

    private static bool IsEmptyStringExpr(ExpressionSyntax expr) =>
        (expr is LiteralExpressionSyntax lit && lit.IsKind(SyntaxKind.StringLiteralExpression) && (string?)lit.Token.Value == "")
        || (expr is MemberAccessExpressionSyntax ma && ma.ToString() is "string.Empty" or "String.Empty");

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

    // Round 1 Rule 4: new TaskCompletionSource<T>() without RunContinuationsAsynchronously
    // Round 4 Rule 2: new MemoryStream(...) inside a loop
    // Round 5 Rule 5: new JsonSerializerOptions(...) inside a non-constructor/non-factory method
    public override void VisitObjectCreationExpression(ObjectCreationExpressionSyntax node)
    {
        if (!IsInsideColdErrorOrThrowBlock(node))
        {
            var typeStr = node.Type.ToString();
            var simpleType = typeStr.Contains('.') ? typeStr[(typeStr.LastIndexOf('.') + 1)..] : typeStr;

            if ((typeStr == "TaskCompletionSource" || typeStr.StartsWith("TaskCompletionSource<", StringComparison.Ordinal)
                || typeStr.EndsWith(".TaskCompletionSource", StringComparison.Ordinal)
                || typeStr.Contains(".TaskCompletionSource<", StringComparison.Ordinal))
                && (node.ArgumentList == null || node.ArgumentList.Arguments.Count == 0))
            {
                var isStaticFieldInit = node.Ancestors().OfType<FieldDeclarationSyntax>()
                    .Any(f => f.Modifiers.Any(SyntaxKind.StaticKeyword));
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
                var isLazyNullInit = IsInsideLazyNullGuard(node);
                var isInsideLambda = node.Ancestors().TakeWhile(a => a is not MethodDeclarationSyntax).Any(a => a is LambdaExpressionSyntax);
                // `new MemoryStream(byteArray)` wraps an existing buffer rather than allocating a resizable byte[]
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
                var isStaticFieldInit = node.Ancestors().OfType<FieldDeclarationSyntax>()
                    .Any(f => f.Modifiers.Any(SyntaxKind.StaticKeyword));
                var isLazyCached = IsInsideLazyNullGuard(node)
                    || node.Parent is AssignmentExpressionSyntax { OperatorToken.RawKind: (int)SyntaxKind.QuestionQuestionEqualsToken }
                    || (node.Parent is AssignmentExpressionSyntax assignExpr && assignExpr.Left.ToString().StartsWith("_", StringComparison.Ordinal))
                    || node.Ancestors().Take(4).OfType<InvocationExpressionSyntax>().Any(inv => inv.Expression.ToString().Contains("CompareExchange", StringComparison.Ordinal));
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
        base.VisitObjectCreationExpression(node);
    }

    // Round 3 Rule 9: new T[0] -> Array.Empty<T>()
    public override void VisitArrayCreationExpression(ArrayCreationExpressionSyntax node)
    {
        if (!IsInsideColdErrorOrThrowBlock(node) && node.Initializer == null)
        {
            if (node.Type.RankSpecifiers.Count == 1
                && node.Type.RankSpecifiers[0].Sizes.Count == 1
                && node.Type.RankSpecifiers[0].Sizes[0] is LiteralExpressionSyntax lit
                && lit.Token.Value is int n && n == 0)
            {
                // Skip static readonly field initializers and inline test classes (e.g. runtime/src/mono/mono/mini/objects.cs)
                var isStaticFieldInit = node.Ancestors().OfType<FieldDeclarationSyntax>()
                    .Any(f => f.Modifiers.Any(SyntaxKind.StaticKeyword));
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
        base.VisitArrayCreationExpression(node);
    }

    // Invocation rules: Rounds 1-5
    public override void VisitInvocationExpression(InvocationExpressionSyntax node)
    {
        if (IsInsideColdErrorOrThrowBlock(node))
        {
            base.VisitInvocationExpression(node);
            return;
        }

        if (node.Expression is MemberAccessExpressionSyntax ma)
        {
            var methodName = ma.Name.Identifier.Text;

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

            // Round 2 Rule 5: x.Split(...).ToArray() -> Split already returns string[]!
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

            // Round 4 Rule 4: str.Split(...) inside a loop (skip ReadOnlySpan<char>.Split zero-alloc enumerator)
            if (_loopDepth > 0 && methodName == "Split"
                && !ma.Expression.ToString().Contains("AsSpan", StringComparison.Ordinal)
                && !ma.Expression.ToString().Contains("Span", StringComparison.Ordinal)
                && ma.Expression.ToString() is not ("Regex" or "System.Text.RegularExpressions.Regex")
                && !IsSpanSplitCall(node, ma))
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
                && ma.Expression.ToString() is "Regex" or "System.Text.RegularExpressions.Regex"
                && node.ArgumentList.Arguments.Count >= 2)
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
                && ma.Expression.ToString() is "Enum" or "System.Enum")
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
                && IsSubstringCall(ma.Expression))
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
            if (methodName is "Append" or "AppendLine" && node.ArgumentList.Arguments.Count == 1)
            {
                var targetName = ma.Expression is IdentifierNameSyntax tid ? tid.Identifier.Text : "";
                if (IsKnownStringBuilder(targetName))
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
                            message: $"`{targetName}.{methodName}(a + b)` allocates a temporary concatenated string before appending it to the `StringBuilder`.",
                            fix: $"Chain `{targetName}.Append(a).Append(b)` (or use an interpolated string handler `{targetName}.{methodName}($\"...\")` on .NET 6+) to avoid intermediate string allocation."
                        );
                    }
                    else if (argExpr is InvocationExpressionSyntax fmtInv
                        && fmtInv.Expression is MemberAccessExpressionSyntax fmtMa
                        && fmtMa.Name.Identifier.Text == "Format"
                        && fmtMa.Expression.ToString() is "string" or "String" or "System.String")
                    {
                        Add(
                            rule: "cs-stringbuilder-append-format-call",
                            severity: _loopDepth > 0 ? "high" : "medium",
                            score: _loopDepth > 0 ? 84 : 74,
                            node: node,
                            message: $"`{targetName}.{methodName}(string.Format(...))` allocates a formatted string just to copy it into the `StringBuilder`.",
                            fix: $"Call `{targetName}.AppendFormat(...)` directly to format straight into the `StringBuilder` buffer."
                        );
                    }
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
                var isStaticFieldInit = node.Ancestors().OfType<FieldDeclarationSyntax>()
                    .Any(f => f.Modifiers.Any(SyntaxKind.StaticKeyword));
                var fullChain = whereMa.Expression.ToString();
                var looksLikeQueryable = fullChain.Contains("Set<", StringComparison.Ordinal)
                    || fullChain.Contains("AsQueryable", StringComparison.Ordinal)
                    || fullChain.Contains("Query", StringComparison.Ordinal);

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

            // Round 3 Rule 12: list.Contains(item) inside a loop on a known List<T>/T[] (O(N*M) linear scan)
            if (_loopDepth > 0 && methodName == "Contains" && node.ArgumentList.Arguments.Count == 1)
            {
                var targetName = ma.Expression is IdentifierNameSyntax cid ? cid.Identifier.Text : "";
                if (targetName.Length > 0 && IsKnownLinearList(targetName) && !IsInsideLinqQuantifierLambda(node))
                {
                    Add(
                        rule: "cs-list-contains-in-loop",
                        severity: "high",
                        score: 82,
                        node: node,
                        message: $"`{targetName}.Contains(...)` inside a loop performs an O(N*M) linear scan over a list/array.",
                        fix: $"Convert `{targetName}` to a `HashSet<T>` (or `FrozenSet<T>`) outside the loop for O(1) lookups."
                    );
                }
            }

            // Reset loop depth inside GetOrAdd / AddOrUpdate cache factory lambdas
            if (methodName is "GetOrAdd" or "AddOrUpdate")
            {
                Visit(node.Expression);
                foreach (var arg in node.ArgumentList.Arguments)
                {
                    if (arg.Expression is LambdaExpressionSyntax)
                    {
                        var saved = _loopDepth;
                        _loopDepth = 0;
                        Visit(arg);
                        _loopDepth = saved;
                    }
                    else
                    {
                        Visit(arg);
                    }
                }
                return;
            }
        }

        base.VisitInvocationExpression(node);
    }

    private bool IsSpanSplitCall(InvocationExpressionSyntax splitNode, MemberAccessExpressionSyntax ma)
    {
        if (ma.Expression is IdentifierNameSyntax id
            && _methodStack.Count > 0
            && _methodStack.Peek().SpanLocals.Contains(id.Identifier.Text))
        {
            return true;
        }
        // .NET 9 MemoryExtensions.Split returns SpanSplitEnumerator<char> yielding Range values indexed back into receiver:
        // `foreach (var seg in raw.Split(',')) { ... raw[seg] ... }`
        if (splitNode.Parent is ForEachStatementSyntax fe && fe.Expression == splitNode)
        {
            var loopVar = fe.Identifier.Text;
            var receiverStr = ma.Expression.ToString();
            if (fe.Statement.DescendantNodes().OfType<ElementAccessExpressionSyntax>().Any(ea =>
                ea.Expression.ToString() == receiverStr
                && ea.ArgumentList.Arguments.Count == 1
                && ea.ArgumentList.Arguments[0].Expression is IdentifierNameSyntax idxId
                && idxId.Identifier.Text == loopVar))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsInsideLazyNullGuard(ObjectCreationExpressionSyntax node)
    {
        // `x ??= new MemoryStream(...)`
        if (node.Parent is AssignmentExpressionSyntax assign && assign.IsKind(SyntaxKind.CoalesceAssignmentExpression))
        {
            return true;
        }
        // `if (x == null) { x = new MemoryStream(...); }` or `if (x is null) { x = new MemoryStream(...); }`
        if (node.Parent is AssignmentExpressionSyntax simpleAssign && simpleAssign.Left is IdentifierNameSyntax lhs)
        {
            var varName = lhs.Identifier.Text;
            foreach (var ifStmt in node.Ancestors().TakeWhile(a => a is not MethodDeclarationSyntax).OfType<IfStatementSyntax>())
            {
                var cond = ifStmt.Condition.ToString();
                if (cond.Contains($"{varName} == null", StringComparison.Ordinal)
                    || cond.Contains($"{varName} is null", StringComparison.Ordinal)
                    || cond.Contains($"null == {varName}", StringComparison.Ordinal))
                {
                    return true;
                }
            }
        }
        return false;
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
            else if (e is LiteralExpressionSyntax)
            {
                // char/int literal
            }
            else
            {
                hasNonLiteral = true;
            }
        }
        return hasStringLiteral && hasNonLiteral;
    }

    private bool LambdaCapturesOuter(LambdaExpressionSyntax lambda)
    {
        var lambdaParams = new HashSet<string>(StringComparer.Ordinal);
        foreach (var l in lambda.DescendantNodesAndSelf().OfType<LambdaExpressionSyntax>())
        {
            if (l is SimpleLambdaExpressionSyntax s) lambdaParams.Add(s.Parameter.Identifier.Text);
            else if (l is ParenthesizedLambdaExpressionSyntax p)
            {
                foreach (var prm in p.ParameterList.Parameters) lambdaParams.Add(prm.Identifier.Text);
            }
        }
        var declared = new HashSet<string>(StringComparer.Ordinal);
        foreach (var v in lambda.Body.DescendantNodes().OfType<VariableDeclaratorSyntax>()) declared.Add(v.Identifier.Text);
        foreach (var d in lambda.Body.DescendantNodes().OfType<SingleVariableDesignationSyntax>()) declared.Add(d.Identifier.Text);

        if (lambda.Body.DescendantNodesAndSelf().OfType<ThisExpressionSyntax>().Any()) return true;

        foreach (var id in lambda.Body.DescendantNodesAndSelf().OfType<IdentifierNameSyntax>())
        {
            if (id.Parent is MemberAccessExpressionSyntax ma && ma.Name == id) continue;
            if (id.Parent is NameColonSyntax or TypeSyntax or ObjectCreationExpressionSyntax) continue;
            if (id.Parent is InvocationExpressionSyntax inv && inv.Expression == id) continue;
            var name = id.Identifier.Text;
            if (lambdaParams.Contains(name) || declared.Contains(name) || IsStaticMember(name)) continue;
            if (name is "var" or "default" or "nameof" or "typeof" or "null" or "true" or "false" or "_") continue;
            if (name.StartsWith("_", StringComparison.Ordinal) && name.Length > 1) return true;
            if (char.IsLower(name[0])) return true;
        }
        return false;
    }
}
