using System.Collections.Frozen;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Wave 14 .NET runtime, Span/Memory, LINQ, and kernel sync-primitive rules (rules 129–136):
///   1. cs-task-fromresult-in-loop                     (Task.FromResult(const) in loop -> cache static Task or ValueTask)
///   2. cs-span-toarray-for-encoding-or-convert        (span.ToArray() passed to Encoding.GetString / Convert.ToBase64/ToHex)
///   3. cs-dictionary-uninitialized-capacity-before-loop (new Dictionary&lt;K,V&gt;() before unconditional Add/index loop)
///   4. cs-convert-tobase64-memorystream-toarray       (Convert.ToBase64String/ToHexString(ms.ToArray()) -> TryGetBuffer)
///   5. cs-linq-orderby-then-count-or-any              (.OrderBy().Any()/Count()/ToHashSet() discards O(N log N) sort)
///   6. cs-recursive-skip-materialize                  (seq.Skip(1).ToList()/ToArray() in recursive method or loop)
///   7. cs-linq-first-predicate-in-loop                (.First/.FirstOrDefault/.Single(pred) inside a loop -> O(N*M))
///   8. cs-sync-primitive-without-dispose              (Timer/PeriodicTimer/SemaphoreSlim/ManualResetEventSlim/ReaderWriterLockSlim leak)
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private static readonly FrozenSet<string> SyncPrimitiveDisposableTypes = FrozenSet.ToFrozenSet(
        [
            "Timer",
            "PeriodicTimer",
            "SemaphoreSlim",
            "ManualResetEventSlim",
            "ManualResetEvent",
            "AutoResetEvent",
            "ReaderWriterLockSlim",
            "CountdownEvent",
            "Barrier",
            "Mutex",
        ],
        StringComparer.Ordinal);

    private void CheckRuntimeAndSpanMethodBody(SyntaxNode body, MethodContext ctx)
    {
        CheckDictionaryUninitializedCapacityBeforeLoop(body);
        CheckSyncPrimitiveWithoutDispose(body, ctx);
    }

    private void CheckRuntimeAndSpanInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Rule 1: Task.FromResult(constant) inside a loop
        if (_loopDepth > 0
            && methodName == "FromResult"
            && ma.Expression.ToString() is "Task" or "System.Threading.Tasks.Task"
            && node.ArgumentList.Arguments.Count == 1
            && IsConstantOrLiteralExpression(node.ArgumentList.Arguments[0].Expression))
        {
            Add(
                rule: "cs-task-fromresult-in-loop",
                severity: "medium",
                score: 74,
                node: node,
                message: "Calling `Task.FromResult(constant)` inside a loop allocates a fresh `Task<T>` object on every iteration.",
                fix: "Cache a `private static readonly Task<T>` for constant results or return `ValueTask<T>`."
            );
        }

        // Rule 2 & Rule 4: Encoding.GetString(span.ToArray()) / Convert.ToBase64String(ms.ToArray() or span.ToArray()) / Convert.ToHexString(...)
        if ((methodName is "ToBase64String" or "ToHexString"
                && ma.Expression.ToString() is "Convert" or "System.Convert"
                && node.ArgumentList.Arguments.Count >= 1)
            || (methodName == "GetString"
                && node.ArgumentList.Arguments.Count == 1
                && ma.Expression.ToString().Contains("Encoding", StringComparison.Ordinal)))
        {
            var firstArg = node.ArgumentList.Arguments[0].Expression;
            if (firstArg is InvocationExpressionSyntax toArrInv
                && toArrInv.ArgumentList.Arguments.Count == 0
                && toArrInv.Expression is MemberAccessExpressionSyntax toArrMa
                && toArrMa.Name.Identifier.Text == "ToArray")
            {
                if (methodName is "ToBase64String" or "ToHexString" && IsMemoryStreamExpr(toArrMa.Expression))
                {
                    Add(
                        rule: "cs-convert-tobase64-memorystream-toarray",
                        severity: _loopDepth > 0 ? "high" : "medium",
                        score: _loopDepth > 0 ? 84 : 74,
                        node: node,
                        message: $"`Convert.{methodName}(memoryStream.ToArray())` copies the entire stream buffer into a throwaway `byte[]` solely to encode it.",
                        fix: $"Use `memoryStream.TryGetBuffer(out var seg)` and pass `seg.AsSpan()` to `Convert.{methodName}(seg.AsSpan())` with zero extra array copy."
                    );
                }
                else if (IsKnownSpanOrMemoryExpr(toArrMa.Expression))
                {
                    Add(
                        rule: "cs-span-toarray-for-encoding-or-convert",
                        severity: _loopDepth > 0 ? "high" : "medium",
                        score: _loopDepth > 0 ? 84 : 74,
                        node: node,
                        message: $"Calling `.ToArray()` on a Span/Memory before `{methodName}(...)` allocates a throwaway heap array even though `{methodName}` accepts `ReadOnlySpan<byte>`.",
                        fix: $"Pass the `ReadOnlySpan<byte>` directly to `{methodName}(span)` without `.ToArray()`."
                    );
                }
            }
        }

        // Rule 5: seq.OrderBy(...).Any() / .Count() / .ToHashSet() (discards O(N log N) sort!)
        if (methodName is "Any" or "Count" or "LongCount" or "ToHashSet"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax sortInv
            && sortInv.Expression is MemberAccessExpressionSyntax sortMa
            && sortMa.Name.Identifier.Text is "OrderBy" or "OrderByDescending" or "Order" or "OrderDescending")
        {
            var sortOp = sortMa.Name.Identifier.Text;
            Add(
                rule: "cs-linq-orderby-then-count-or-any",
                severity: "high",
                score: 84,
                node: node,
                message: $"Calling `.{sortOp}(...).{methodName}()` pays O(N log N) sorting and buffer allocation cost before an order-independent `.{methodName}()` call.",
                fix: $"Remove `.{sortOp}(...)` and call `.{methodName}()` directly."
            );
        }

        // Rule 6: seq.Skip(n).ToList()/ToArray() inside a loop (or inside a recursive call) — O(N^2) tail copying (mined from Rebus@1e94ce2)
        if (methodName is "ToList" or "ToArray"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax skipInv
            && skipInv.ArgumentList.Arguments.Count == 1
            && skipInv.Expression is MemberAccessExpressionSyntax skipMa
            && skipMa.Name.Identifier.Text == "Skip"
            && (_loopDepth > 0 || IsInsideSelfRecursiveMethod(node)))
        {
            Add(
                rule: "cs-recursive-skip-materialize",
                severity: "high",
                score: 84,
                node: node,
                message: $"Materializing `.Skip(...).{methodName}()` inside a loop or recursive method copies the remaining tail repeatedly, causing O(N^2) allocations.",
                fix: "Pass a `ReadOnlySpan<T>` / `ArraySegment<T>` slice (`span.Slice(1)`) or an integer start index instead of copying tails."
            );
        }

        // Rule 7: seq.First(pred) / FirstOrDefault(pred) / Single(pred) / SingleOrDefault(pred) inside a loop -> O(N*M) scan
        if (_loopDepth > 0
            && methodName is "First" or "FirstOrDefault" or "Single" or "SingleOrDefault"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is LambdaExpressionSyntax predLambda
            && !IsDbContextOrDbSetReceiver(ma.Expression)
            && !IsSmallInlineSequenceExpr(ma.Expression)
            && LambdaUsesLoopOrEqualityPredicate(predLambda))
        {
            Add(
                rule: "cs-linq-first-predicate-in-loop",
                severity: "high",
                score: 82,
                node: node,
                message: $"Calling `.{methodName}(predicate)` inside a loop performs an O(N*M) linear scan with delegate invocation on every iteration.",
                fix: "Pre-index the target sequence into a `Dictionary<TKey, TValue>` (or `ILookup<TKey, TValue>`) before the loop for O(1) lookups."
            );
        }
    }

    private void CheckDictionaryUninitializedCapacityBeforeLoop(SyntaxNode body)
    {
        foreach (var block in body.DescendantNodesAndSelf().OfType<BlockSyntax>())
        {
            var stmts = block.Statements;
            for (var i = 0; i + 1 < stmts.Count; i++)
            {
                if (stmts[i] is not LocalDeclarationStatementSyntax localDecl
                    || localDecl.Declaration.Variables.Count != 1)
                {
                    continue;
                }

                var v = localDecl.Declaration.Variables[0];
                var init = v.Initializer?.Value;
                if (init == null) continue;

                var isZeroArgDictCtor = false;
                if (init is ObjectCreationExpressionSyntax obj
                    && (obj.ArgumentList == null || obj.ArgumentList.Arguments.Count == 0)
                    && obj.Initializer == null
                    && SyntaxNodeHelpers.IsDictionaryType(obj.Type.ToString())
                    && !SyntaxNodeHelpers.IsConcurrentDictType(obj.Type.ToString()))
                {
                    isZeroArgDictCtor = true;
                }
                else if (init is ImplicitObjectCreationExpressionSyntax imp
                    && imp.ArgumentList.Arguments.Count == 0
                    && imp.Initializer == null
                    && SyntaxNodeHelpers.IsDictionaryType(localDecl.Declaration.Type.ToString())
                    && !SyntaxNodeHelpers.IsConcurrentDictType(localDecl.Declaration.Type.ToString()))
                {
                    isZeroArgDictCtor = true;
                }

                if (!isZeroArgDictCtor) continue;

                var dictName = v.Identifier.Text;
                var next = stmts[i + 1];
                if (next is ForEachStatementSyntax fe
                    && SyntaxNodeHelpers.TryGetSimpleIdentifier(fe.Expression, out var srcName)
                    && IsKnownLinearList(srcName)
                    && IsUnconditionalDictPopulateLoop(fe.Statement, dictName))
                {
                    Add(
                        rule: "cs-dictionary-uninitialized-capacity-before-loop",
                        severity: "medium",
                        score: 70,
                        node: localDecl,
                        message: $"`Dictionary` `{dictName}` is allocated with default capacity 0 before an unconditional loop over `{srcName}`, triggering repeated bucket reallocations and full rehashes.",
                        fix: $"Pre-size the dictionary with `new Dictionary<TKey, TValue>({srcName}.Count)` (or `.Length`)."
                    );
                }
            }
        }
    }

    private void CheckSyncPrimitiveWithoutDispose(SyntaxNode body, MethodContext ctx)
    {
        if (ctx.Name is ".ctor" or "Dispose" or "DisposeAsync"
            || ctx.Name.StartsWith("Create", StringComparison.Ordinal)
            || ctx.Name.StartsWith("Build", StringComparison.Ordinal)
            || ctx.Name.StartsWith("Get", StringComparison.Ordinal))
        {
            return;
        }

        HashSet<string>? localNames = null;

        foreach (var localDecl in body.DescendantNodes().OfType<LocalDeclarationStatementSyntax>())
        {
            if (localDecl.UsingKeyword.IsKind(SyntaxKind.UsingKeyword)) continue;
            if (localDecl.Parent is UsingStatementSyntax) continue;

            foreach (var v in localDecl.Declaration.Variables)
            {
                if (v.Initializer?.Value is not ObjectCreationExpressionSyntax obj) continue;
                var simpleType = SyntaxNodeHelpers.GetSimpleTypeName(obj.Type);
                if (!SyncPrimitiveDisposableTypes.Contains(simpleType)) continue;

                localNames ??= new HashSet<string>(
                    body.DescendantNodes().OfType<VariableDeclaratorSyntax>().Select(vd => vd.Identifier.Text),
                    StringComparer.Ordinal);

                var varName = v.Identifier.Text;
                if (StreamOrDbVarEscapesOrDisposed(varName, body, localDecl, ctx, localNames)) continue;

                Add(
                    rule: "cs-sync-primitive-without-dispose",
                    severity: "high",
                    score: 86,
                    node: v,
                    message: $"`{simpleType}` local `{varName}` is not wrapped in `using` or explicitly disposed, leaking timer callbacks or kernel wait handles.",
                    fix: $"Declare `using var {varName} = new {simpleType}(...)` so native handles and timer registrations are deterministically released."
                );
            }
        }
    }

    private static bool IsUnconditionalDictPopulateLoop(StatementSyntax loopBody, string dictName)
    {
        var stmts = loopBody is BlockSyntax b ? b.Statements : SyntaxFactory.SingletonList(loopBody);
        if (stmts.Count == 0 || stmts.Count > 5) return false;

        if (loopBody.DescendantNodes().Any(n => n is IfStatementSyntax or ContinueStatementSyntax or SwitchStatementSyntax or SwitchExpressionSyntax))
        {
            return false;
        }

        foreach (var s in stmts)
        {
            if (s is ExpressionStatementSyntax
                {
                    Expression: InvocationExpressionSyntax
                    {
                        Expression: MemberAccessExpressionSyntax { Name.Identifier.Text: "Add" or "TryAdd" } addMa
                    }
                }
                && SyntaxNodeHelpers.TryGetSimpleIdentifier(addMa.Expression, out var recv)
                && recv == dictName)
            {
                return true;
            }

            if (s is ExpressionStatementSyntax
                {
                    Expression: AssignmentExpressionSyntax
                    {
                        Left: ElementAccessExpressionSyntax elem
                    }
                }
                && SyntaxNodeHelpers.TryGetSimpleIdentifier(elem.Expression, out var assignRecv)
                && assignRecv == dictName)
            {
                return true;
            }
        }

        return false;
    }

    private bool IsKnownSpanOrMemoryExpr(ExpressionSyntax expr)
    {
        if (SyntaxNodeHelpers.TryGetSimpleIdentifier(expr, out var id))
        {
            if (_methodStack.Count > 0 && _methodStack.Peek().SpanLocals.Contains(id)) return true;
            if (id.Contains("span", StringComparison.OrdinalIgnoreCase)
                && !id.Contains("timeSpan", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        if (expr is MemberAccessExpressionSyntax ma && ma.Name.Identifier.Text is "Span" or "WrittenSpan")
        {
            return true;
        }

        if (expr is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax invMa
            && invMa.Name.Identifier.Text is "AsSpan" or "Slice")
        {
            return true;
        }

        return false;
    }

    private bool IsInsideSelfRecursiveMethod(SyntaxNode node)
    {
        if (_methodStack.Count == 0) return false;
        var methodName = _methodStack.Peek().Name;
        if (string.IsNullOrEmpty(methodName) || methodName is ".ctor" or ".cctor" or "<lambda>") return false;

        // Walk up to enclosing method/local function body and check if it invokes itself by name
        for (var cur = node.Parent; cur != null; cur = cur.Parent)
        {
            if (cur is MethodDeclarationSyntax md)
            {
                return md.DescendantNodes().OfType<InvocationExpressionSyntax>().Any(inv =>
                    (inv.Expression is IdentifierNameSyntax id && id.Identifier.Text == methodName)
                    || (inv.Expression is MemberAccessExpressionSyntax m && m.Name.Identifier.Text == methodName));
            }
            if (cur is LocalFunctionStatementSyntax lf)
            {
                var lfName = lf.Identifier.Text;
                return lf.DescendantNodes().OfType<InvocationExpressionSyntax>().Any(inv =>
                    inv.Expression is IdentifierNameSyntax id && id.Identifier.Text == lfName);
            }
        }
        return false;
    }

    private static bool IsConstantOrLiteralExpression(ExpressionSyntax expr) =>
        expr is LiteralExpressionSyntax
        || expr is DefaultExpressionSyntax
        || (expr is PrefixUnaryExpressionSyntax u && u.Operand is LiteralExpressionSyntax)
        || (expr is MemberAccessExpressionSyntax ma && ma.Name.Identifier.Text is "Empty" or "Zero" && ma.Expression.ToString() is "string" or "String" or "TimeSpan" or "Guid");

    private static bool IsSmallInlineSequenceExpr(ExpressionSyntax expr) =>
        expr is ArrayCreationExpressionSyntax
        or ImplicitArrayCreationExpressionSyntax
        or CollectionExpressionSyntax;

    private static bool LambdaUsesLoopOrEqualityPredicate(LambdaExpressionSyntax lambda)
    {
        // High-precision guard: require an equality/comparison check (`==`, `.Equals`, `string.Equals`) inside the predicate
        // so trivial property checks like `.FirstOrDefault(x => x.IsActive)` on tiny config lists don't trigger noise.
        foreach (var bin in lambda.Body.DescendantNodesAndSelf().OfType<BinaryExpressionSyntax>())
        {
            if (bin.IsKind(SyntaxKind.EqualsExpression))
            {
                // Exclude comparisons against bool/null literals (`x.IsValid == true`, `x.Name == null`)
                if (bin.Right is LiteralExpressionSyntax { Token.RawKind: (int)SyntaxKind.TrueKeyword or (int)SyntaxKind.FalseKeyword or (int)SyntaxKind.NullKeyword }
                    || bin.Left is LiteralExpressionSyntax { Token.RawKind: (int)SyntaxKind.TrueKeyword or (int)SyntaxKind.FalseKeyword or (int)SyntaxKind.NullKeyword })
                {
                    continue;
                }
                return true;
            }
        }

        foreach (var inv in lambda.Body.DescendantNodesAndSelf().OfType<InvocationExpressionSyntax>())
        {
            if (inv.Expression is MemberAccessExpressionSyntax m && m.Name.Identifier.Text == "Equals")
            {
                return true;
            }
        }

        return false;
    }
}
