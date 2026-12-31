using System.Collections.Frozen;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Wave 5 systems, WinForms/GDI+, MSBuild, NuGet, Aspire, and game-loop rules:
///   1. cs-bitconverter-hex-alloc
///   2. cs-string-split-single-element
///   3. cs-task-run-async-passthrough
///   4. cs-gdi-resource-without-dispose
///   5. cs-hashset-contains-then-mutate
///   6. cs-dict-containskey-then-remove
///   7. cs-sync-stream-read-in-async
///   8. cs-string-replace-chain-in-loop
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private static readonly FrozenSet<string> GdiDisposableTypes = FrozenSet.ToFrozenSet(
        [
            "SolidBrush",
            "Pen",
            "Font",
            "GraphicsPath",
            "Region",
            "LinearGradientBrush",
            "PathGradientBrush",
            "TextureBrush",
            "HatchBrush",
            "Bitmap",
        ],
        StringComparer.Ordinal);

    private void CheckSystemsMethodBody(SyntaxNode body, MethodContext ctx)
    {
        CheckGdiResourceWithoutDispose(body, ctx);
    }

    private void CheckSystemsElementAccess(ElementAccessExpressionSyntax node)
    {
        // Rule 2 (indexer form): expr.Split(...)[0]
        if (node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax idxLit
            && idxLit.Token.Value is 0
            && node.Expression is InvocationExpressionSyntax splitInv
            && splitInv.Expression is MemberAccessExpressionSyntax splitMa
            && splitMa.Name.Identifier.Text == "Split"
            && !HasCountLimitArg(splitInv))
        {
            Add(
                rule: "cs-string-split-single-element",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 68,
                node: node,
                message: "Calling `.Split(...)[0]` allocates an entire `string[]` and every segment just to read the first token.",
                fix: "Use `IndexOf(...)` with `.AsSpan()` / `.Substring(0, idx)` (or pass `count: 2` to `Split`) to avoid allocating unneeded segments."
            );
        }
    }

    private void CheckSystemsIfStatement(IfStatementSyntax node)
    {
        // Rule 5 & Rule 6:
        //   if (!set.Contains(x)) { set.Add(x); ... }
        //   if (set.Contains(x))  { set.Remove(x); ... }
        //   if (dict.ContainsKey(k)) { dict.Remove(k); ... }
        var isNegated = false;
        var cond = SyntaxNodeHelpers.UnwrapParens(node.Condition);
        if (cond is PrefixUnaryExpressionSyntax prefix && prefix.IsKind(SyntaxKind.LogicalNotExpression))
        {
            isNegated = true;
            cond = SyntaxNodeHelpers.UnwrapParens(prefix.Operand);
        }

        if (cond is not InvocationExpressionSyntax condInv
            || condInv.ArgumentList.Arguments.Count != 1
            || condInv.Expression is not MemberAccessExpressionSyntax condMa
            || !SyntaxNodeHelpers.TryGetSimpleIdentifier(condMa.Expression, out var recvName))
        {
            return;
        }

        var checkMethod = condMa.Name.Identifier.Text;
        var keyText = condInv.ArgumentList.Arguments[0].Expression.ToString();

        if (checkMethod == "Contains" && IsKnownPureSet(recvName))
        {
            var expectedMut = isNegated ? "Add" : "Remove";
            if (BodyStartsWithSingleMutation(node.Statement, recvName, expectedMut, keyText))
            {
                Add(
                    rule: "cs-hashset-contains-then-mutate",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 80 : 66,
                    node: node,
                    message: $"Checking `{(isNegated ? "!" : "")}{recvName}.Contains(...)` before `{recvName}.{expectedMut}(...)` hashes and probes the set twice.",
                    fix: $"Call `if ({recvName}.{expectedMut}(...))` directly — `{expectedMut}` returns `bool` in a single hash lookup."
                );
            }
        }
        else if (checkMethod == "ContainsKey" && !isNegated && IsKnownDictionary(recvName))
        {
            if (BodyStartsWithSingleMutation(node.Statement, recvName, "Remove", keyText))
            {
                Add(
                    rule: "cs-dict-containskey-then-remove",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 80 : 66,
                    node: node,
                    message: $"Checking `{recvName}.ContainsKey(...)` before `{recvName}.Remove(...)` hashes and probes the dictionary twice.",
                    fix: $"Call `if ({recvName}.Remove(...))` directly (or `TryRemove` on `ConcurrentDictionary`) in a single hash lookup."
                );
            }
        }
    }

    private void CheckSystemsInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Rule 1: BitConverter.ToString(bytes).Replace("-", "")
        if (methodName == "Replace"
            && node.ArgumentList.Arguments.Count >= 2
            && node.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax dashLit
            && dashLit.IsKind(SyntaxKind.StringLiteralExpression)
            && dashLit.Token.ValueText == "-"
            && ma.Expression is InvocationExpressionSyntax bcInv
            && bcInv.Expression is MemberAccessExpressionSyntax bcMa
            && bcMa.Name.Identifier.Text == "ToString"
            && bcMa.Expression.ToString() is "BitConverter" or "System.BitConverter")
        {
            Add(
                rule: "cs-bitconverter-hex-alloc",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 70,
                node: node,
                message: "`BitConverter.ToString(...).Replace(\"-\", ...)` allocates a hyphenated intermediate string and a second replacement string.",
                fix: "Use `Convert.ToHexString(bytes)` (or `Convert.ToHexStringLower(bytes)` on .NET 9+) for a single zero-intermediate hex allocation."
            );
        }

        // Rule 2 (LINQ form): expr.Split(...).First() / .FirstOrDefault() / .Last() / .LastOrDefault()
        if (methodName is "First" or "FirstOrDefault" or "Last" or "LastOrDefault"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax splitInv
            && splitInv.Expression is MemberAccessExpressionSyntax splitMa
            && splitMa.Name.Identifier.Text == "Split"
            && !HasCountLimitArg(splitInv)
            && !HasRemoveEmptyEntriesForLast(splitInv, methodName))
        {
            Add(
                rule: "cs-string-split-single-element",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 68,
                node: node,
                message: $"Calling `.Split(...).{methodName}()` allocates a full `string[]` and all substrings just to read one segment.",
                fix: "Use `IndexOf`/`LastIndexOf` with `.AsSpan()` (or `Split(sep, 2)` for the first element) to avoid full-array allocation."
            );
        }

        // Rule 3: Task.Run(async () => await expr)
        if (methodName == "Run"
            && ma.Expression.ToString() is "Task" or "System.Threading.Tasks.Task"
            && node.ArgumentList.Arguments.Count is 1 or 2
            && node.ArgumentList.Arguments[0].Expression is ParenthesizedLambdaExpressionSyntax lambda
            && lambda.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword)
            && lambda.ParameterList.Parameters.Count == 0
            && IsSingleAwaitPassthroughLambda(lambda))
        {
            Add(
                rule: "cs-task-run-async-passthrough",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 68,
                node: node,
                message: "`Task.Run(async () => await ...)` generates an extra async state machine inside `Task.Run`, which already unwraps returned `Task`s.",
                fix: "Remove `async` and `await` (`Task.Run(() => ...)`) to eliminate the redundant state machine allocation."
            );
        }

        // Rule 7: StreamReader.ReadToEnd() / Stream.CopyTo(...) inside an async method
        if (methodName is "ReadToEnd" or "CopyTo"
            && _methodStack.Count > 0
            && _methodStack.Peek().IsAsync
            && !IsInsideNonAsyncNestedFunction(node)
            && !IsInMemoryStreamOrStringReader(ma.Expression)
            && (methodName == "ReadToEnd" || LooksLikeIoStreamReceiver(ma.Expression)))
        {
            Add(
                rule: "cs-sync-stream-read-in-async",
                severity: "high",
                score: 84,
                node: node,
                message: $"Blocking `.{methodName}(...)` inside an `async` method stalls a thread-pool worker during stream I/O.",
                fix: $"Use `await .{methodName}Async(...)` so the thread is released while waiting for I/O."
            );
        }

        // Rule 8: 3+ chained string.Replace(...).Replace(...).Replace(...) inside a loop
        if (_loopDepth > 0
            && methodName == "Replace"
            && node.Parent is not MemberAccessExpressionSyntax { Name.Identifier.Text: "Replace" })
        {
            var chainLen = CountReplaceChain(node);
            if (chainLen >= 3)
            {
                Add(
                    rule: "cs-string-replace-chain-in-loop",
                    severity: "medium",
                    score: 74,
                    node: node,
                    message: $"Chaining {chainLen} `.Replace(...)` calls inside a loop scans and allocates up to {chainLen} full string copies per iteration.",
                    fix: "Use a single-pass `StringBuilder` (hoisted outside the loop) or `Span<char>` / `SearchValues<char>`."
                );
            }
        }
    }

    private void CheckGdiResourceWithoutDispose(SyntaxNode body, MethodContext ctx)
    {
        if (!FileHasGdiUsing) return;

        var localNames = new HashSet<string>(StringComparer.Ordinal);
        foreach (var decl in body.DescendantNodes().OfType<VariableDeclaratorSyntax>())
        {
            localNames.Add(decl.Identifier.Text);
        }

        foreach (var localDecl in body.DescendantNodes().OfType<LocalDeclarationStatementSyntax>())
        {
            if (localDecl.UsingKeyword.IsKind(SyntaxKind.UsingKeyword)) continue;
            if (localDecl.Parent is UsingStatementSyntax) continue;
            if (IsCold(localDecl)) continue;

            foreach (var v in localDecl.Declaration.Variables)
            {
                if (v.Initializer?.Value is null) continue;
                var init = SyntaxNodeHelpers.UnwrapParens(v.Initializer.Value);
                if (init is not ObjectCreationExpressionSyntax objCreate) continue;

                var typeName = SyntaxNodeHelpers.GetSimpleTypeName(objCreate.Type);
                if (!GdiDisposableTypes.Contains(typeName)) continue;

                var varName = v.Identifier.Text;
                if (GdiVarEscapesOrDisposed(varName, body, ctx, localNames)) continue;

                Add(
                    rule: "cs-gdi-resource-without-dispose",
                    severity: "critical",
                    score: 90,
                    node: localDecl,
                    message: $"GDI+ resource `{varName}` (`new {typeName}(...)`) is not wrapped in `using` or disposed, leaking native Windows GDI/USER handles.",
                    fix: $"Declare `using var {varName} = new {typeName}(...)` so the native handle is deterministically released."
                );
            }
        }
    }

    private static bool GdiVarEscapesOrDisposed(
        string varName,
        SyntaxNode body,
        MethodContext ctx,
        HashSet<string> localNames)
    {
        foreach (var ret in body.DescendantNodes().OfType<ReturnStatementSyntax>())
        {
            if (ret.Expression == null) continue;
            var retExpr = SyntaxNodeHelpers.UnwrapParens(ret.Expression);
            if (SyntaxNodeHelpers.TryGetSimpleIdentifier(retExpr, out var retId) && retId == varName)
            {
                return true;
            }
            if (retExpr is TupleExpressionSyntax or ObjectCreationExpressionSyntax or ImplicitObjectCreationExpressionSyntax or ConditionalExpressionSyntax
                && retExpr.DescendantNodes().OfType<IdentifierNameSyntax>().Any(id =>
                    id.Identifier.Text == varName
                    && id.Parent is not MemberAccessExpressionSyntax))
            {
                return true;
            }
        }

        foreach (var inv in body.DescendantNodes().OfType<InvocationExpressionSyntax>())
        {
            if (inv.Expression is MemberAccessExpressionSyntax ma
                && ma.Name.Identifier.Text == "Dispose"
                && SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var recv)
                && recv == varName)
            {
                return true;
            }
        }

        foreach (var ca in body.DescendantNodes().OfType<ConditionalAccessExpressionSyntax>())
        {
            if (SyntaxNodeHelpers.TryGetSimpleIdentifier(ca.Expression, out var recv)
                && recv == varName
                && ca.WhenNotNull is InvocationExpressionSyntax { Expression: MemberBindingExpressionSyntax { Name.Identifier.Text: "Dispose" } })
            {
                return true;
            }
        }

        foreach (var assign in body.DescendantNodes().OfType<AssignmentExpressionSyntax>())
        {
            if ((assign.Parent is InitializerExpressionSyntax || IsFieldOrOutAssignmentTarget(assign.Left, ctx, localNames))
                && SyntaxNodeHelpers.ExpressionContainsIdentifier(assign.Right, varName))
            {
                return true;
            }
        }

        // Passing a GDI resource into a constructor or collection/container often transfers ownership
        foreach (var arg in body.DescendantNodes().OfType<ArgumentSyntax>())
        {
            if (!SyntaxNodeHelpers.TryGetSimpleIdentifier(arg.Expression, out var argId) || argId != varName) continue;
            if (arg.Parent?.Parent is ObjectCreationExpressionSyntax or ImplicitObjectCreationExpressionSyntax) return true;
            if (arg.Parent?.Parent is InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax callMa }
                && callMa.Name.Identifier.Text is "Add" or "AddRange" or "Push" or "Enqueue" or "Register" or "Dispose")
            {
                return true;
            }
        }

        return false;
    }

    private static bool HasCountLimitArg(InvocationExpressionSyntax splitInv)
    {
        foreach (var arg in splitInv.ArgumentList.Arguments)
        {
            if (arg.Expression is LiteralExpressionSyntax lit && lit.Token.Value is int) return true;
            if (arg.NameColon?.Name.Identifier.Text == "count") return true;
        }
        return false;
    }

    private static bool HasRemoveEmptyEntriesForLast(InvocationExpressionSyntax splitInv, string linqMethod) =>
        linqMethod is "Last" or "LastOrDefault"
        && splitInv.ArgumentList.DescendantTokens().Any(t => t.Text is "RemoveEmptyEntries" or "TrimEntries");

    private static bool IsSingleAwaitPassthroughLambda(ParenthesizedLambdaExpressionSyntax lambda)
    {
        if (lambda.ExpressionBody is AwaitExpressionSyntax exprAwait)
        {
            // Skip if ConfigureAwait or anything beyond plain await task
            return exprAwait.Expression is InvocationExpressionSyntax;
        }
        if (lambda.Block is { Statements.Count: 1 } block)
        {
            if (block.Statements[0] is ReturnStatementSyntax { Expression: AwaitExpressionSyntax retAwait })
            {
                return retAwait.Expression is InvocationExpressionSyntax;
            }
            if (block.Statements[0] is ExpressionStatementSyntax { Expression: AwaitExpressionSyntax stmtAwait })
            {
                return stmtAwait.Expression is InvocationExpressionSyntax;
            }
        }
        return false;
    }

    private static bool BodyStartsWithSingleMutation(
        StatementSyntax stmt,
        string recvName,
        string methodName,
        string keyText)
    {
        StatementSyntax? firstStmt = stmt switch
        {
            BlockSyntax b when b.Statements.Count > 0 => b.Statements[0],
            _ => stmt,
        };

        if (firstStmt is ExpressionStatementSyntax
            {
                Expression: InvocationExpressionSyntax
                {
                    Expression: MemberAccessExpressionSyntax ma,
                    ArgumentList.Arguments.Count: 1,
                } inv
            }
            && ma.Name.Identifier.Text == methodName
            && SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var target)
            && target == recvName
            && inv.ArgumentList.Arguments[0].Expression.ToString() == keyText)
        {
            return true;
        }

        return false;
    }

    private bool IsKnownPureSet(string name)
    {
        if (_methodStack.Count > 0)
        {
            var m = _methodStack.Peek();
            if (m.HashOrSetLocals.Contains(name) && !m.DictLocals.Contains(name)) return true;
        }
        foreach (var tc in _typeCtxStack)
        {
            if (tc.HashSetMembers.Contains(name)) return true;
        }
        return false;
    }

    private bool IsKnownDictionary(string name)
    {
        if (_methodStack.Count > 0 && _methodStack.Peek().DictLocals.Contains(name)) return true;
        foreach (var tc in _typeCtxStack)
        {
            if (tc.DictMembers.Contains(name) || tc.ConcurrentDictMembers.Contains(name)) return true;
        }
        return false;
    }

    private bool LooksLikeIoStreamReceiver(ExpressionSyntax expr)
    {
        // Reject UTF-8 string literals ("..."u8.CopyTo), AsSpan/AsMemory/Slice calls, and known Span/List/array locals
        if (expr is LiteralExpressionSyntax) return false;
        if (expr is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text is "AsSpan" or "AsMemory" or "Slice" or "ToArray" or "GetBuffer" or "GetSpan")
        {
            return false;
        }
        if (SyntaxNodeHelpers.TryGetSimpleIdentifier(expr, out var id))
        {
            if (_methodStack.Count > 0)
            {
                var m = _methodStack.Peek();
                if (m.SpanLocals.Contains(id) || m.LinearListLocals.Contains(id)) return false;
            }
            return id.Contains("stream", StringComparison.OrdinalIgnoreCase)
                || id.Equals("input", StringComparison.OrdinalIgnoreCase)
                || id.Equals("source", StringComparison.OrdinalIgnoreCase)
                || id.Equals("body", StringComparison.OrdinalIgnoreCase)
                || id.Equals("file", StringComparison.OrdinalIgnoreCase)
                || id.Equals("responseStream", StringComparison.OrdinalIgnoreCase);
        }
        if (expr is MemberAccessExpressionSyntax propMa)
        {
            var propName = propMa.Name.Identifier.Text;
            return propName.Contains("Stream", StringComparison.OrdinalIgnoreCase)
                || propName is "Body" or "BaseStream" or "StandardOutput";
        }
        return false;
    }

    private bool IsInMemoryStreamOrStringReader(ExpressionSyntax expr)
    {
        if (SyntaxNodeHelpers.TryGetSimpleIdentifier(expr, out var id))
        {
            if (_methodStack.Count > 0 && _methodStack.Peek().InMemoryStreamOrReaderLocals.Contains(id)) return true;
            if (id.Contains("memory", StringComparison.OrdinalIgnoreCase)
                || id.Contains("stringReader", StringComparison.OrdinalIgnoreCase)
                || id.Equals("ms", StringComparison.OrdinalIgnoreCase)
                || id.Equals("sr", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return expr is ObjectCreationExpressionSyntax oc
            && SyntaxNodeHelpers.GetSimpleTypeName(oc.Type) is "MemoryStream" or "StringReader" or "UnmanagedMemoryStream";
    }

    private static int CountReplaceChain(InvocationExpressionSyntax node)
    {
        var count = 0;
        ExpressionSyntax? cur = node;
        while (cur is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text == "Replace"
            && inv.ArgumentList.Arguments.Count >= 2)
        {
            count++;
            cur = ma.Expression;
        }
        return count;
    }
}
