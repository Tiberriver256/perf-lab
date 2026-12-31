using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Ecosystem rules mined across Waves A-D from the 15-repo .NET corpus:
/// - Wave A (runtime, roslyn): StringBuilder.Append(x.ToString(fmt)), Parse(Substring/Span.ToString),
///   Encoding.GetBytes in loops, string.Concat with Substring.
/// - Wave B (StackExchange.Redis, Dapper, grpc-dotnet, npgsql, MessagePack): discarded CancellationToken.Register,
///   ValueTask multiple-await / sync-blocking, sync wait inside lock, Split().Select().ToArray().
/// - Wave C (jellyfin, OrchardCore, openiddict-core): EF SaveChanges in loop, EF N+1 query in loop,
///   sync File.* I/O in async methods, IServiceProvider resolution in loops.
/// - Wave D (orleans, MassTransit, Avalonia): await Task.Run in loop, LINQ allocs in UI render/layout hot paths,
///   DateTime.Now in loops.
/// </summary>
internal sealed class RoslynEcosystemRulesWalker(string relPath) : CSharpSyntaxWalker
{
    public List<Finding> Findings { get; } = new();

    private readonly Stack<string> _typeStack = new();
    private readonly Stack<TypeCtx> _typeCtxStack = new();
    private readonly Stack<MethodCtx> _methodStack = new();
    private int _loopDepth;
    private int _lockDepth;
    private int _scopeInLoopDepth;
    private int _retryLoopDepth;
    private int _uiHotPathDepth;

    private static readonly HashSet<string> ParseablePrimitives = new(StringComparer.Ordinal)
    {
        "int", "uint", "long", "ulong", "short", "ushort", "byte", "sbyte",
        "float", "double", "decimal", "bool",
        "Int32", "UInt32", "Int64", "UInt64", "Int16", "UInt16", "Byte", "SByte",
        "Single", "Double", "Decimal", "Boolean",
        "Guid", "DateTime", "DateTimeOffset", "TimeSpan", "DateOnly", "TimeOnly",
        "IPAddress", "Version", "Half", "Int128", "UInt128", "nint", "nuint",
    };

    private static readonly HashSet<string> BlockingFileMethods = new(StringComparer.Ordinal)
    {
        "ReadAllText", "ReadAllBytes", "ReadAllLines",
        "WriteAllText", "WriteAllBytes", "WriteAllLines",
        "AppendAllText", "AppendAllLines",
    };

    private static readonly HashSet<string> EfAsyncTerminalMethods = new(StringComparer.Ordinal)
    {
        "FirstOrDefaultAsync", "SingleOrDefaultAsync", "FirstAsync", "SingleAsync",
        "ToListAsync", "ToArrayAsync", "ToDictionaryAsync", "ToHashSetAsync",
        "AnyAsync", "AllAsync", "CountAsync", "LongCountAsync", "FindAsync",
    };

    private static readonly HashSet<string> DiResolveMethods = new(StringComparer.Ordinal)
    {
        "GetService", "GetRequiredService", "GetServices",
        "GetKeyedService", "GetRequiredKeyedService", "GetKeyedServices",
    };

    private static readonly HashSet<string> UiHotPathMethods = new(StringComparer.Ordinal)
    {
        "MeasureOverride", "ArrangeOverride", "MeasureCore", "ArrangeCore",
        "Render", "OnRender", "OnPointerMoved", "HitTest",
    };

    private sealed class TypeCtx
    {
        public HashSet<string> StringBuilderMembers { get; } = new(StringComparer.Ordinal);
        public HashSet<string> DbContextMembers { get; } = new(StringComparer.Ordinal);
    }

    private sealed class MethodCtx
    {
        public required string Name { get; init; }
        public bool IsAsync { get; init; }
        public HashSet<string> StringBuilderLocals { get; } = new(StringComparer.Ordinal);
        public HashSet<string> SpanLocals { get; } = new(StringComparer.Ordinal);
        public HashSet<string> ValueTaskLocals { get; } = new(StringComparer.Ordinal);
        public HashSet<string> DbContextLocals { get; } = new(StringComparer.Ordinal);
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

    private static bool IsStringBuilderType(string t)
    {
        var clean = t.TrimEnd('?');
        return clean is "StringBuilder" or "System.Text.StringBuilder" or "IndentedStringBuilder" or "ValueStringBuilder";
    }

    private static bool IsDbContextType(string t)
    {
        var clean = t.TrimEnd('?');
        return clean.EndsWith("DbContext", StringComparison.Ordinal)
            || clean.StartsWith("DbSet<", StringComparison.Ordinal)
            || clean.StartsWith("IQueryable<", StringComparison.Ordinal)
            || clean.Contains("DbContextFactory", StringComparison.Ordinal);
    }

    private static TypeCtx BuildTypeCtx(TypeDeclarationSyntax node)
    {
        var tc = new TypeCtx();
        foreach (var m in node.Members)
        {
            if (m is FieldDeclarationSyntax f)
            {
                var t = f.Declaration.Type.ToString();
                foreach (var v in f.Declaration.Variables)
                {
                    if (IsStringBuilderType(t)) tc.StringBuilderMembers.Add(v.Identifier.Text);
                    else if (IsDbContextType(t)) tc.DbContextMembers.Add(v.Identifier.Text);
                }
            }
            else if (m is PropertyDeclarationSyntax p)
            {
                var t = p.Type.ToString();
                if (IsStringBuilderType(t)) tc.StringBuilderMembers.Add(p.Identifier.Text);
                else if (IsDbContextType(t)) tc.DbContextMembers.Add(p.Identifier.Text);
            }
        }
        return tc;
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

    private bool IsKnownDbContext(string name)
    {
        if (_methodStack.Count > 0 && _methodStack.Peek().DbContextLocals.Contains(name)) return true;
        foreach (var tc in _typeCtxStack)
        {
            if (tc.DbContextMembers.Contains(name)) return true;
        }
        return false;
    }

    public override void VisitClassDeclaration(ClassDeclarationSyntax node)
    {
        _typeStack.Push(node.Identifier.Text);
        _typeCtxStack.Push(BuildTypeCtx(node));
        base.VisitClassDeclaration(node);
        _typeCtxStack.Pop();
        _typeStack.Pop();
    }

    public override void VisitStructDeclaration(StructDeclarationSyntax node)
    {
        _typeStack.Push(node.Identifier.Text);
        _typeCtxStack.Push(BuildTypeCtx(node));
        base.VisitStructDeclaration(node);
        _typeCtxStack.Pop();
        _typeStack.Pop();
    }

    public override void VisitRecordDeclaration(RecordDeclarationSyntax node)
    {
        _typeStack.Push(node.Identifier.Text);
        _typeCtxStack.Push(BuildTypeCtx(node));
        base.VisitRecordDeclaration(node);
        _typeCtxStack.Pop();
        _typeStack.Pop();
    }

    private void VisitCallable(string name, bool isAsync, ParameterListSyntax? parameters, SyntaxNode? body, ArrowExpressionClauseSyntax? exprBody)
    {
        var ctx = new MethodCtx { Name = name, IsAsync = isAsync };
        if (parameters != null)
        {
            foreach (var p in parameters.Parameters)
            {
                var t = p.Type?.ToString() ?? "";
                ClassifyLocal(ctx, p.Identifier.Text, t);
            }
        }

        _methodStack.Push(ctx);
        var savedLoop = _loopDepth;
        var savedLock = _lockDepth;
        var savedScope = _scopeInLoopDepth;
        var savedRetry = _retryLoopDepth;
        var savedUi = _uiHotPathDepth;
        _loopDepth = 0;
        _lockDepth = 0;
        _scopeInLoopDepth = 0;
        _retryLoopDepth = 0;
        _uiHotPathDepth = IsUiHotPathMethod(name, parameters) ? 1 : 0;

        if (body != null)
        {
            CheckValueTaskMultipleAwait(body, ctx);
            Visit(body);
        }
        else if (exprBody != null)
        {
            Visit(exprBody);
        }

        _loopDepth = savedLoop;
        _lockDepth = savedLock;
        _scopeInLoopDepth = savedScope;
        _retryLoopDepth = savedRetry;
        _uiHotPathDepth = savedUi;
        _methodStack.Pop();
    }

    private static bool IsUiHotPathMethod(string name, ParameterListSyntax? parameters)
    {
        if (!UiHotPathMethods.Contains(name)) return false;
        if (name != "Render") return true;
        // `Render` is generic in non-UI libraries (e.g. Redis script rendering); require a UI rendering parameter
        if (parameters == null) return false;
        foreach (var p in parameters.Parameters)
        {
            var t = p.Type?.ToString() ?? "";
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

    private static void ClassifyLocal(MethodCtx ctx, string name, string typeStr)
    {
        var clean = typeStr.TrimEnd('?');
        if (IsStringBuilderType(clean)) ctx.StringBuilderLocals.Add(name);
        else if (clean.Contains("Span<", StringComparison.Ordinal)) ctx.SpanLocals.Add(name);
        else if (clean == "ValueTask" || clean.StartsWith("ValueTask<", StringComparison.Ordinal)
            || clean == "System.Threading.Tasks.ValueTask" || clean.StartsWith("System.Threading.Tasks.ValueTask<", StringComparison.Ordinal))
        {
            ctx.ValueTaskLocals.Add(name);
        }
        else if (IsDbContextType(clean)) ctx.DbContextLocals.Add(name);
    }

    public override void VisitMethodDeclaration(MethodDeclarationSyntax node) =>
        VisitCallable(node.Identifier.Text, node.Modifiers.Any(SyntaxKind.AsyncKeyword), node.ParameterList, node.Body, node.ExpressionBody);

    public override void VisitConstructorDeclaration(ConstructorDeclarationSyntax node) =>
        VisitCallable(".ctor", false, node.ParameterList, node.Body, node.ExpressionBody);

    public override void VisitAccessorDeclaration(AccessorDeclarationSyntax node)
    {
        var propName = (node.Parent?.Parent as PropertyDeclarationSyntax)?.Identifier.Text ?? "accessor";
        VisitCallable($"{propName}.{node.Keyword.Text}", false, null, node.Body, node.ExpressionBody);
    }

    public override void VisitLocalDeclarationStatement(LocalDeclarationStatementSyntax node)
    {
        if (_methodStack.Count > 0)
        {
            var ctx = _methodStack.Peek();
            var declType = node.Declaration.Type.ToString();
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
                else if (v.Initializer?.Value is InvocationExpressionSyntax inv
                    && inv.Expression is MemberAccessExpressionSyntax initMa)
                {
                    var m = initMa.Name.Identifier.Text;
                    if (m is "AsSpan" or "Slice") ctx.SpanLocals.Add(id);
                    else if (m is "CreateDbContext" or "CreateDbContextAsync") ctx.DbContextLocals.Add(id);
                }
            }
        }
        base.VisitLocalDeclarationStatement(node);
    }

    // Wave B Rule 6: ValueTask awaited multiple times (or .Result without IsCompleted check)
    private void CheckValueTaskMultipleAwait(SyntaxNode body, MethodCtx ctx)
    {
        var vtLocals = new HashSet<string>(ctx.ValueTaskLocals, StringComparer.Ordinal);
        foreach (var decl in body.DescendantNodes().OfType<LocalDeclarationStatementSyntax>())
        {
            var t = decl.Declaration.Type.ToString().TrimEnd('?');
            if (t == "ValueTask" || t.StartsWith("ValueTask<", StringComparison.Ordinal)
                || t == "System.Threading.Tasks.ValueTask" || t.StartsWith("System.Threading.Tasks.ValueTask<", StringComparison.Ordinal))
            {
                foreach (var v in decl.Declaration.Variables) vtLocals.Add(v.Identifier.Text);
            }
        }
        if (vtLocals.Count == 0) return;

        foreach (var vtName in vtLocals)
        {
            var awaits = body.DescendantNodes()
                .OfType<AwaitExpressionSyntax>()
                .Where(a => UnwrapConfigureAwait(a.Expression) is IdentifierNameSyntax id && id.Identifier.Text == vtName)
                .ToList();

            if (awaits.Count >= 2)
            {
                // Ignore mutually exclusive if/else branches or reassignments between awaits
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

    private static ExpressionSyntax UnwrapConfigureAwait(ExpressionSyntax expr)
    {
        if (expr is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text == "ConfigureAwait")
        {
            return ma.Expression;
        }
        return expr;
    }

    private static bool LoopCreatesDiScope(SyntaxNode loopBody) =>
        loopBody.DescendantNodes().OfType<InvocationExpressionSyntax>().Any(inv =>
            inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text is "CreateScope" or "CreateAsyncScope");

    private static bool LoopLooksLikeRetryOrBatch(SyntaxNode loopBody)
    {
        if (loopBody.DescendantNodes().OfType<CatchClauseSyntax>().Any(c =>
        {
            var catchType = c.Declaration?.Type.ToString() ?? "";
            return catchType.Contains("Concurrency", StringComparison.OrdinalIgnoreCase)
                || catchType.Contains("DbUpdate", StringComparison.OrdinalIgnoreCase)
                || catchType.Contains("Transient", StringComparison.OrdinalIgnoreCase)
                || catchType.Contains("Timeout", StringComparison.OrdinalIgnoreCase);
        }))
        {
            return true;
        }
        // Intentional chunked/partitioned migration batching (`ChangeTracker.Clear()`, `.Take(batchSize)`, `.Chunk(...)`, `GetRange(offset, ...)`)
        var text = loopBody.ToString();
        return text.Contains("ChangeTracker.Clear(", StringComparison.Ordinal)
            || text.Contains("BatchSize", StringComparison.OrdinalIgnoreCase)
            || text.Contains("batchSize", StringComparison.Ordinal)
            || text.Contains(".Take(", StringComparison.Ordinal)
            || text.Contains(".Chunk(", StringComparison.Ordinal);
    }

    private void VisitLoopBody(SyntaxNode body)
    {
        var createsScope = LoopCreatesDiScope(body);
        var isRetryOrBatch = LoopLooksLikeRetryOrBatch(body);
        _loopDepth++;
        if (createsScope) _scopeInLoopDepth++;
        if (isRetryOrBatch) _retryLoopDepth++;
        Visit(body);
        if (isRetryOrBatch) _retryLoopDepth--;
        if (createsScope) _scopeInLoopDepth--;
        _loopDepth--;
    }

    public override void VisitForStatement(ForStatementSyntax node)
    {
        if (node.Declaration != null) Visit(node.Declaration);
        foreach (var init in node.Initializers) Visit(init);
        _loopDepth++;
        if (node.Condition != null) Visit(node.Condition);
        foreach (var inc in node.Incrementors) Visit(inc);
        _loopDepth--;
        VisitLoopBody(node.Statement);
    }

    public override void VisitForEachStatement(ForEachStatementSyntax node)
    {
        Visit(node.Expression);
        var isChunkedIter = node.Expression.ToString().Contains(".Chunk(", StringComparison.Ordinal);
        if (isChunkedIter) _retryLoopDepth++;
        VisitLoopBody(node.Statement);
        if (isChunkedIter) _retryLoopDepth--;
    }

    public override void VisitWhileStatement(WhileStatementSyntax node)
    {
        Visit(node.Condition);
        VisitLoopBody(node.Statement);
    }

    public override void VisitDoStatement(DoStatementSyntax node)
    {
        VisitLoopBody(node.Statement);
        Visit(node.Condition);
    }

    public override void VisitLockStatement(LockStatementSyntax node)
    {
        Visit(node.Expression);
        _lockDepth++;
        Visit(node.Statement);
        _lockDepth--;
    }

    // Wave B Rule 5: Discarded CancellationToken.Register(...) / UnsafeRegister(...)
    public override void VisitExpressionStatement(ExpressionStatementSyntax node)
    {
        if (node.Expression is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text is "Register" or "UnsafeRegister"
            && inv.ArgumentList.Arguments.Count >= 1
            && !IsInsideColdErrorOrThrowBlock(node))
        {
            var recv = ma.Expression.ToString();
            var looksLikeCt = recv.EndsWith("Token", StringComparison.OrdinalIgnoreCase)
                || recv is "ct" or "cancellation" or "cancellationToken" or "_cancellationToken"
                || recv.EndsWith(".Token", StringComparison.Ordinal)
                || recv.EndsWith(".RequestAborted", StringComparison.Ordinal);

            // Skip long-lived host/app shutdown lifetime tokens and locally-owned CTS (`cts.Token.Register(...)` where `cts` is disposed/returned)
            var isAppLifetime = recv.Contains("ApplicationStopping", StringComparison.Ordinal)
                || recv.Contains("ApplicationStopped", StringComparison.Ordinal)
                || recv.Contains("ApplicationStarted", StringComparison.Ordinal);
            var isLocalOwnedCts = recv.EndsWith(".Token", StringComparison.Ordinal)
                && ma.Expression is MemberAccessExpressionSyntax tokenMa
                && tokenMa.Expression is IdentifierNameSyntax ctsId
                && IsLocalCtsDeclaredInMethod(node, ctsId.Identifier.Text);

            var mName = _methodStack.Count > 0 ? _methodStack.Peek().Name : "";
            var isStartupOrAdapter = mName is ".ctor"
                || mName.StartsWith("Start", StringComparison.Ordinal)
                || mName.Contains("AsTask", StringComparison.Ordinal)
                || mName.Contains("Shutdown", StringComparison.Ordinal);

            if (looksLikeCt && !isAppLifetime && !isLocalOwnedCts && !isStartupOrAdapter)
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

        base.VisitExpressionStatement(node);
    }

    private static bool IsLocalCtsDeclaredInMethod(SyntaxNode node, string ctsName)
    {
        var methodBody = node.Ancestors().OfType<BlockSyntax>().LastOrDefault();
        if (methodBody == null) return false;
        return methodBody.DescendantNodes().OfType<VariableDeclaratorSyntax>().Any(v => v.Identifier.Text == ctsName);
    }

    // Wave D Rule 13: `await Task.Run(...)` inside a loop (serializes thread-pool hops)
    public override void VisitAwaitExpression(AwaitExpressionSyntax node)
    {
        if (_loopDepth > 0
            && !IsInsideColdErrorOrThrowBlock(node)
            && UnwrapConfigureAwait(node.Expression) is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text == "Run"
            && ma.Expression.ToString() is "Task" or "System.Threading.Tasks.Task")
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

        base.VisitAwaitExpression(node);
    }

    // Wave B Rule 7 (lock + .Result) & Wave D Rule 15 (DateTime.Now in loop)
    public override void VisitMemberAccessExpression(MemberAccessExpressionSyntax node)
    {
        if (!IsInsideColdErrorOrThrowBlock(node))
        {
            var memberName = node.Name.Identifier.Text;

            if (_loopDepth > 0
                && memberName == "Now"
                && node.Expression.ToString() is "DateTime" or "System.DateTime" or "DateTimeOffset" or "System.DateTimeOffset")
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
                if (looksLikeTask && !IsGuardedByIsCompleted(node, recv))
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

        base.VisitMemberAccessExpression(node);
    }

    private static bool IsGuardedByIsCompleted(SyntaxNode node, string receiver)
    {
        foreach (var anc in node.Ancestors().TakeWhile(a => a is not MethodDeclarationSyntax))
        {
            if (anc is IfStatementSyntax ifStmt)
            {
                var cond = ifStmt.Condition.ToString();
                if (cond.Contains(receiver, StringComparison.Ordinal)
                    && (cond.Contains("IsCompleted", StringComparison.Ordinal) || cond.Contains("IsCompletedSuccessfully", StringComparison.Ordinal)))
                {
                    return true;
                }
            }
            if (anc is ConditionalExpressionSyntax tern)
            {
                var cond = tern.Condition.ToString();
                if (cond.Contains(receiver, StringComparison.Ordinal) && cond.Contains("IsCompleted", StringComparison.Ordinal))
                {
                    return true;
                }
            }
            if (anc is BlockSyntax block)
            {
                // Check preceding early-return guard in the same block: `if (!t.IsCompletedSuccessfully) return false; t.GetAwaiter().GetResult();`
                var stmt = node.AncestorsAndSelf().OfType<StatementSyntax>().FirstOrDefault(s => s.Parent == block);
                if (stmt != null)
                {
                    var idx = block.Statements.IndexOf(stmt);
                    for (var i = Math.Max(0, idx - 3); i < idx; i++)
                    {
                        if (block.Statements[i] is IfStatementSyntax prevIf)
                        {
                            var cond = prevIf.Condition.ToString();
                            if (cond.Contains(receiver, StringComparison.Ordinal) && cond.Contains("IsCompleted", StringComparison.Ordinal))
                            {
                                return true;
                            }
                        }
                    }
                }
            }
        }
        return false;
    }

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
            var recvStr = ma.Expression.ToString();

            // Wave A Rule 1 (mined from npgsql@f9ac0b7): sb.Append(x.ToString(fmt, ...))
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

            // Wave A Rule 2 (mined from Avalonia#23364): Primitive.Parse / TryParse(s.Substring(...) or span.ToString())
            if (methodName is "Parse" or "TryParse"
                && node.ArgumentList.Arguments.Count >= 1
                && IsParseablePrimitiveReceiver(recvStr))
            {
                var firstArg = node.ArgumentList.Arguments[0].Expression;
                if (IsThrowawaySliceString(firstArg))
                {
                    Add(
                        rule: "cs-parse-substring-or-span-tostring",
                        severity: _loopDepth > 0 ? "high" : "medium",
                        score: _loopDepth > 0 ? 86 : 78,
                        node: node,
                        message: $"`{recvStr}.{methodName}({firstArg})` allocates a temporary `string` solely to parse a value type that supports `ReadOnlySpan<char>`.",
                        fix: $"Pass a `ReadOnlySpan<char>` slice directly (e.g. `{recvStr}.{methodName}(str.AsSpan(...))`) to parse with zero heap allocations."
                    );
                }
            }

            // Wave A Rule 3 (mined from orleans#11738): Encoding.*.GetBytes(str) inside a loop
            if (_loopDepth > 0
                && methodName == "GetBytes"
                && node.ArgumentList.Arguments.Count == 1
                && (recvStr.StartsWith("Encoding.", StringComparison.Ordinal)
                    || recvStr.StartsWith("System.Text.Encoding.", StringComparison.Ordinal)))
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
                        message: $"`{recvStr}.GetBytes(string)` inside a loop allocates a fresh `byte[]` on every iteration.",
                        fix: "Encode into a `Span<byte>` via `Encoding.UTF8.GetBytes(str, destSpan)` using `stackalloc`, `ArrayPool<byte>.Shared`, or `IBufferWriter<byte>`."
                    );
                }
            }

            // Wave A Rule 4: string.Concat(..., x.Substring(...), ...)
            if (methodName == "Concat"
                && recvStr is "string" or "String" or "System.String"
                && node.ArgumentList.Arguments.Count is >= 2 and <= 4
                && node.ArgumentList.Arguments.Any(a => IsSubstringCall(a.Expression)))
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

            // Wave B Rule 7 (lock + .Wait() / .GetAwaiter().GetResult())
            if (_lockDepth > 0)
            {
                var isSyncWait = methodName == "Wait" && node.ArgumentList.Arguments.Count <= 1 && LooksLikeTaskReceiver(recvStr);
                var isGetResult = methodName == "GetResult" && recvStr.EndsWith(".GetAwaiter()", StringComparison.Ordinal);
                if (isSyncWait || isGetResult)
                {
                    var taskTarget = isGetResult ? recvStr[..^".GetAwaiter()".Length] : recvStr;
                    if (!IsGuardedByIsCompleted(node, taskTarget))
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
            }

            // Wave B Rule 8 (mined from Dapper#2213): x.Split(...).Select(...).ToArray() / .ToList()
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
            if (_loopDepth > 0
                && _retryLoopDepth == 0
                && methodName is "SaveChanges" or "SaveChangesAsync")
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

            // Wave C Rule 10: EF Core N+1 query inside a loop (skip already-batched `.Where(x => batch.Contains(x.Id))`)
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
                && recvStr is "File" or "System.IO.File"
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
                && IsServiceProviderReceiver(recvStr)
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

        base.VisitInvocationExpression(node);
    }

    private static bool IsBatchedQueryChain(ExpressionSyntax expr)
    {
        var text = expr.ToString();
        return text.Contains(".Contains(", StringComparison.Ordinal)
            || text.Contains(".Skip(", StringComparison.Ordinal)
            || text.Contains(".Take(", StringComparison.Ordinal);
    }

    private static bool IsLazyCachedOrLoopLocalProvider(InvocationExpressionSyntax node, ExpressionSyntax providerExpr)
    {
        // `_loader ??= httpContext.RequestServices.GetRequiredService<PageLoader>();`
        if (node.Parent is AssignmentExpressionSyntax assign && assign.IsKind(SyntaxKind.CoalesceAssignmentExpression))
        {
            return true;
        }
        // Check if root identifier of `doc.Project.Services` was declared inside the enclosing loop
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
            var cond = ifStmt.Condition.ToString();
            if (cond.Contains("Dirty", StringComparison.OrdinalIgnoreCase)
                || cond.Contains("== null", StringComparison.Ordinal)
                || cond.Contains("is null", StringComparison.Ordinal))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsParseablePrimitiveReceiver(string recv)
    {
        var simple = recv.Contains('.') ? recv[(recv.LastIndexOf('.') + 1)..] : recv;
        return ParseablePrimitives.Contains(simple);
    }

    private static bool IsSubstringCall(ExpressionSyntax expr) =>
        expr is InvocationExpressionSyntax inv
        && inv.Expression is MemberAccessExpressionSyntax ma
        && ma.Name.Identifier.Text == "Substring";

    private bool IsThrowawaySliceString(ExpressionSyntax expr)
    {
        if (IsSubstringCall(expr)) return true;
        if (expr is InvocationExpressionSyntax inv
            && inv.ArgumentList.Arguments.Count == 0
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text == "ToString")
        {
            var r = ma.Expression.ToString();
            if (r.Contains("AsSpan", StringComparison.Ordinal)
                || r.Contains("Span", StringComparison.Ordinal)
                || r.Contains(".Slice(", StringComparison.Ordinal))
            {
                return true;
            }
            if (_methodStack.Count > 0 && ma.Expression is IdentifierNameSyntax id && _methodStack.Peek().SpanLocals.Contains(id.Identifier.Text))
            {
                return true;
            }
        }
        return false;
    }

    private static bool LooksLikeTaskReceiver(string recv) =>
        recv.EndsWith("Task", StringComparison.OrdinalIgnoreCase)
        || recv.Contains("Async(", StringComparison.Ordinal);

    private bool LooksLikeEfQueryChain(ExpressionSyntax expr)
    {
        var text = expr.ToString();
        if (text.Contains("DbContext", StringComparison.OrdinalIgnoreCase)
            || text.Contains("dbContext", StringComparison.Ordinal)
            || text.Contains(".Set<", StringComparison.Ordinal)
            || text.Contains(".AsNoTracking", StringComparison.Ordinal)
            || text.Contains(".Include(", StringComparison.Ordinal))
        {
            return true;
        }
        // Walk to root identifier of fluent chain (e.g. `_context.Users.Where(...).FirstOrDefaultAsync(...)`)
        var cur = expr;
        while (true)
        {
            if (cur is InvocationExpressionSyntax inv && inv.Expression is MemberAccessExpressionSyntax ima)
            {
                cur = ima.Expression;
            }
            else if (cur is MemberAccessExpressionSyntax mma)
            {
                cur = mma.Expression;
            }
            else
            {
                break;
            }
        }
        if (cur is IdentifierNameSyntax rootId && IsKnownDbContext(rootId.Identifier.Text))
        {
            return true;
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
                && ma.Expression.ToString() is "Task" or "System.Threading.Tasks.Task")
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsServiceProviderReceiver(string recv)
    {
        var lower = recv.ToLowerInvariant();
        return lower.Contains("serviceprovider")
            || lower.Contains("services")
            || lower.EndsWith("requestservices")
            || lower.EndsWith("applicationservices");
    }

    private static bool DependsOnLoopVariable(InvocationExpressionSyntax node)
    {
        // If `GetService(typeVar)` takes a loop-varying argument (like `foreach (var t in types) sp.GetService(t)`), it cannot be hoisted!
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
}
