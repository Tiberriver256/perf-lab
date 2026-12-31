using System;
using System.Linq;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Wave 19 Roslyn AST rules mined from 13 additional .NET repos (MimeKit, Autofac, DryIoc,
/// Castle.Core, Silk.NET, MASA.Blazor, blazorbootstrap, NSubstitute, xunit, AutoFixture,
/// FluentAssertions, SimpleInjector, dotnet/interactive):
/// 1. cs-dictionary-containskey-then-add
/// 2. cs-httpclient-getasync-without-completionoption
/// 3. cs-non-generic-collection-alloc
/// 4. cs-linq-where-then-where
/// 5. cs-linq-select-then-select
/// 6. cs-task-factory-startnew-async
/// 7. cs-file-readalltext-then-split-lines
/// 8. cs-string-substring-then-startswith
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private void CheckCollectionsAndProtocolIfStatement(IfStatementSyntax node)
    {
        if (IsCold(node)) return;

        // Rule 1 (Wave 19): if (!dict.ContainsKey(k)) dict.Add(k, v) -> dict.TryAdd(k, v)
        if (node.Else != null) return;
        if (!TryExtractNegatedContainsKey(node.Condition, out var dictExpr, out var keyExpr)) return;

        var bodyStatements = node.Statement is BlockSyntax block
            ? block.Statements
            : SyntaxFactory.SingletonList(node.Statement);

        if (bodyStatements.Count != 1) return;
        if (bodyStatements[0] is not ExpressionStatementSyntax
            {
                Expression: InvocationExpressionSyntax
                {
                    Expression: MemberAccessExpressionSyntax addMa,
                    ArgumentList.Arguments.Count: 2,
                } addInv,
            })
        {
            return;
        }

        if (addMa.Name.Identifier.Text != "Add") return;
        if (!string.Equals(addMa.Expression.ToString(), dictExpr, StringComparison.Ordinal)) return;
        if (!string.Equals(addInv.ArgumentList.Arguments[0].Expression.ToString(), keyExpr, StringComparison.Ordinal)) return;

        // Skip if the value expression has side effects / calls a factory or allocation only meant to run on miss
        var valExpr = addInv.ArgumentList.Arguments[1].Expression;
        if (valExpr is ObjectCreationExpressionSyntax or ImplicitObjectCreationExpressionSyntax
            or InvocationExpressionSyntax or AwaitExpressionSyntax)
        {
            return;
        }

        Add(
            rule: "cs-dictionary-containskey-then-add",
            severity: _loopDepth > 0 ? "high" : "medium",
            score: _loopDepth > 0 ? 82 : 70,
            node: node,
            message: $"`if (!{dictExpr}.ContainsKey(...)) {dictExpr}.Add(...)` performs two separate hash lookups.",
            fix: $"Use `{dictExpr}.TryAdd(key, value)` (.NET Core 2.0+) to check and insert in a single hash lookup.");
    }

    private void CheckCollectionsAndProtocolObjectCreation(ObjectCreationExpressionSyntax node, string simpleType)
    {
        // Rule 3 (Wave 19): Legacy non-generic ArrayList / Hashtable instantiation
        if (simpleType is "ArrayList" or "Hashtable")
        {
            Add(
                rule: "cs-non-generic-collection-alloc",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 70,
                node: node,
                message: $"Instantiating legacy non-generic `new {simpleType}(...)` boxes every value-type element and incurs untyped `object` indirection.",
                fix: simpleType == "ArrayList"
                    ? "Replace `ArrayList` with generic `List<T>`."
                    : "Replace `Hashtable` with generic `Dictionary<TKey, TValue>` (or `ConcurrentDictionary<TKey, TValue>` for thread safety).");
        }
    }

    private void CheckCollectionsAndProtocolInvocation(
        InvocationExpressionSyntax node,
        MemberAccessExpressionSyntax ma,
        string methodName)
    {
        // Rule 2 (Wave 19): httpClient.GetAsync(url) / SendAsync(req) without ResponseHeadersRead before ReadAsStreamAsync
        if (methodName is "GetAsync" or "SendAsync" && !IsCold(node))
        {
            CheckHttpClientMissingResponseHeadersRead(node, ma, methodName);
        }

        // Rule 4 (Wave 19): Unconditional stream/writer Flush() / FlushAsync() on every iteration of a loop
        if (_loopDepth > 0
            && methodName is "Flush" or "FlushAsync"
            && node.ArgumentList.Arguments.Count <= 1
            && !IsCold(node)
            && IsBufferedStreamOrWriterReceiver(ma.Expression)
            && !IsPipeWriterOrPerIterationFlush(node, ma.Expression)
            && !IsConditionallyGuardedInsideLoop(node))
        {
            Add(
                rule: "cs-stream-flush-in-loop",
                severity: "high",
                score: 82,
                node: node,
                message: $"Unconditional `{methodName}()` on a buffered stream/writer inside a loop defeats internal buffering and forces a syscall/write per iteration.",
                fix: "Flush once after the loop completes (or batch flushes periodically behind a threshold check).");
        }

        // Rule 5 (Wave 19): Inline chained .Select(f).Select(g)
        if (methodName == "Select"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is SimpleLambdaExpressionSyntax outerSel
            && ma.Expression is InvocationExpressionSyntax
            {
                Expression: MemberAccessExpressionSyntax innerSelMa,
                ArgumentList.Arguments.Count: 1,
            } innerSelInv
            && innerSelMa.Name.Identifier.Text == "Select"
            && innerSelInv.ArgumentList.Arguments[0].Expression is SimpleLambdaExpressionSyntax innerSel
            && !LooksLikeQueryableReceiver(innerSelMa.Expression)
            && !IsCold(node))
        {
            if (outerSel.AsyncKeyword.IsKind(SyntaxKind.None)
                && innerSel.AsyncKeyword.IsKind(SyntaxKind.None)
                && outerSel.ExpressionBody != null
                && innerSel.ExpressionBody != null)
            {
                Add(
                    rule: "cs-linq-select-then-select",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 78 : 66,
                    node: node,
                    message: "Inline chained `.Select(...).Select(...)` allocates two nested `SelectEnumerableIterator` state machines and invokes two delegates per element.",
                    fix: "Fuse the two projections into a single `.Select(...)` call.");
            }
        }

        // Rule 6 (Wave 19): Task.Factory.StartNew(async () => ...) without .Unwrap()
        if (methodName == "StartNew"
            && ma.Expression is MemberAccessExpressionSyntax factoryMa
            && factoryMa.Name.Identifier.Text == "Factory"
            && factoryMa.Expression.ToString() is "Task" or "System.Threading.Tasks.Task"
            && node.ArgumentList.Arguments.Count >= 1
            && node.ArgumentList.Arguments[0].Expression is AnonymousFunctionExpressionSyntax fn
            && fn.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword)
            && !IsUnwrappedStartNew(node)
            && !IsCold(node))
        {
            Add(
                rule: "cs-task-factory-startnew-async",
                severity: "high",
                score: 86,
                node: node,
                message: "`Task.Factory.StartNew(async () => ...)` without `.Unwrap()` returns a nested `Task<Task>`, allocates extra task wrappers, and can silently drop exceptions/completions.",
                fix: "Use `Task.Run(async () => ...)` (which natively unwraps async delegates) or chain `.Unwrap()` if custom `TaskCreationOptions`/`TaskScheduler` are required.");
        }

        // Rule 7 (Wave 19): File.ReadAllText(path).Split('\n' / "\r\n" / Environment.NewLine)
        if (methodName == "Split"
            && ma.Expression is InvocationExpressionSyntax
            {
                Expression: MemberAccessExpressionSyntax readMa,
            }
            && readMa.Name.Identifier.Text == "ReadAllText"
            && readMa.Expression.ToString() is "File" or "System.IO.File"
            && SplitsOnLineBreak(node.ArgumentList)
            && !IsCold(node))
        {
            Add(
                rule: "cs-file-readalltext-then-split-lines",
                severity: _loopDepth > 0 ? "critical" : "high",
                score: _loopDepth > 0 ? 90 : 80,
                node: node,
                message: "`File.ReadAllText(...).Split(...)` loads the entire file into a giant UTF-16 string and then copies every line into a `string[]`.",
                fix: "Stream lines lazily with `File.ReadLines(path)` (or `File.ReadLinesAsync(path)` in async methods).");
        }

        // Rule 8 (Wave 19): s.Substring(...).StartsWith/EndsWith/Contains(...)
        if (methodName is "StartsWith" or "EndsWith" or "Contains"
            && ma.Expression is InvocationExpressionSyntax
            {
                Expression: MemberAccessExpressionSyntax subMa,
            }
            && subMa.Name.Identifier.Text == "Substring"
            && !IsCold(node))
        {
            Add(
                rule: "cs-string-substring-then-startswith",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 72,
                node: node,
                message: $"`str.Substring(...).{methodName}(...)` allocates a throwaway substring solely to inspect a slice.",
                fix: $"Use `str.AsSpan(...).{methodName}(...)` for zero-allocation slice inspection.");
        }
    }

    private void CheckHttpClientMissingResponseHeadersRead(
        InvocationExpressionSyntax node,
        MemberAccessExpressionSyntax ma,
        string methodName)
    {
        // Only flag if ResponseHeadersRead is NOT already passed
        foreach (var arg in node.ArgumentList.Arguments)
        {
            if (arg.ToString().Contains("ResponseHeadersRead", StringComparison.Ordinal)
                || arg.ToString().Contains("HttpCompletionOption", StringComparison.Ordinal))
            {
                return;
            }
        }

        // Check receiver looks like an HttpClient
        var recv = ma.Expression.ToString();
        if (!recv.Contains("http", StringComparison.OrdinalIgnoreCase)
            && !recv.Contains("client", StringComparison.OrdinalIgnoreCase))
        {
            return;
        }

        // Find the local variable receiving the HttpResponseMessage
        var parentExpr = node.Parent is AwaitExpressionSyntax awaitExpr ? awaitExpr.Parent : node.Parent;
        if (parentExpr is InvocationExpressionSyntax confInv
            && confInv.Expression is MemberAccessExpressionSyntax confMa
            && confMa.Name.Identifier.Text == "ConfigureAwait")
        {
            parentExpr = confInv.Parent is AwaitExpressionSyntax aw2 ? aw2.Parent : confInv.Parent;
        }

        if (parentExpr is not EqualsValueClauseSyntax { Parent: VariableDeclaratorSyntax decl }) return;
        var respVar = decl.Identifier.Text;

        // Inspect enclosing block for `respVar.Content.ReadAsStreamAsync` or `CopyToAsync`
        var block = node.Ancestors().OfType<BlockSyntax>().FirstOrDefault();
        if (block == null) return;

        var blockText = block.ToString();
        if (!blockText.Contains($"{respVar}.Content.ReadAsStream", StringComparison.Ordinal)
            && !blockText.Contains($"{respVar}.Content.CopyToAsync", StringComparison.Ordinal))
        {
            return;
        }

        Add(
            rule: "cs-httpclient-getasync-without-completionoption",
            severity: "high",
            score: 82,
            node: node,
            message: $"`{methodName}(...)` without `HttpCompletionOption.ResponseHeadersRead` buffers the entire HTTP response body into memory before `{respVar}.Content` is streamed.",
            fix: $"Pass `HttpCompletionOption.ResponseHeadersRead` to `{methodName}(...)` so the response streams directly without double-buffering in a `MemoryStream`.");
    }

    private static bool TryExtractNegatedContainsKey(ExpressionSyntax condition, out string dictExpr, out string keyExpr)
    {
        dictExpr = string.Empty;
        keyExpr = string.Empty;

        while (condition is ParenthesizedExpressionSyntax p) condition = p.Expression;

        if (condition is PrefixUnaryExpressionSyntax { RawKind: (int)SyntaxKind.LogicalNotExpression } notExpr
            && notExpr.Operand is InvocationExpressionSyntax
            {
                Expression: MemberAccessExpressionSyntax ma,
                ArgumentList.Arguments.Count: 1,
            } inv
            && ma.Name.Identifier.Text == "ContainsKey")
        {
            dictExpr = ma.Expression.ToString();
            keyExpr = inv.ArgumentList.Arguments[0].Expression.ToString();
            return true;
        }

        return false;
    }

    private static bool LooksLikeQueryableReceiver(ExpressionSyntax expr)
    {
        var text = expr.ToString();
        return text.Contains("Queryable", StringComparison.OrdinalIgnoreCase)
            || text.Contains("AsNoTracking", StringComparison.Ordinal)
            || text.Contains(".Set<", StringComparison.Ordinal)
            || text.Contains("DbContext", StringComparison.OrdinalIgnoreCase)
            || text.Contains("_db.", StringComparison.Ordinal)
            || text.Contains("context.", StringComparison.OrdinalIgnoreCase)
            || text.Contains("Query(", StringComparison.Ordinal);
    }

    private static bool IsUnwrappedStartNew(InvocationExpressionSyntax node)
    {
        return node.Parent is MemberAccessExpressionSyntax parentMa
            && parentMa.Name.Identifier.Text == "Unwrap";
    }

    private static bool SplitsOnLineBreak(ArgumentListSyntax args)
    {
        if (args.Arguments.Count == 0) return false;
        var first = args.Arguments[0].Expression.ToString();
        return first.Contains("\\n", StringComparison.Ordinal)
            || first.Contains("\\r", StringComparison.Ordinal)
            || first.Contains("NewLine", StringComparison.Ordinal);
    }

    private bool IsBufferedStreamOrWriterReceiver(ExpressionSyntax expr)
    {
        var text = expr.ToString();
        if (text.Contains("pipe", StringComparison.OrdinalIgnoreCase)
            || text.Contains("console", StringComparison.OrdinalIgnoreCase)
            || text.Contains("debug", StringComparison.OrdinalIgnoreCase)
            || text.Contains("trace", StringComparison.OrdinalIgnoreCase)
            || text.Contains("response", StringComparison.OrdinalIgnoreCase)
            || text.Contains("memory", StringComparison.OrdinalIgnoreCase)
            || text.Contains("stringWriter", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        if (expr is IdentifierNameSyntax id
            && _methodStack.Count > 0
            && _methodStack.Peek().InMemoryStreamOrReaderLocals.Contains(id.Identifier.Text))
        {
            return false;
        }

        var leaf = expr is MemberAccessExpressionSyntax m ? m.Name.Identifier.Text : text;
        return leaf.Equals("sw", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("bw", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("fs", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("stream", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("writer", StringComparison.OrdinalIgnoreCase)
            || leaf.EndsWith("Stream", StringComparison.Ordinal)
            || leaf.EndsWith("Writer", StringComparison.Ordinal);
    }

    private bool IsPipeWriterOrPerIterationFlush(InvocationExpressionSyntax node, ExpressionSyntax receiver)
    {
        // PipeWriter.FlushAsync() returns ValueTask<FlushResult> and is assigned/inspected;
        // Stream.Flush()/FlushAsync() is a void/Task statement.
        SyntaxNode stmtCheck = node.Parent is AwaitExpressionSyntax aw ? aw : node;
        if (stmtCheck.Parent is InvocationExpressionSyntax confInv
            && confInv.Expression is MemberAccessExpressionSyntax confMa
            && confMa.Name.Identifier.Text == "ConfigureAwait")
        {
            stmtCheck = confInv.Parent is AwaitExpressionSyntax aw2 ? aw2 : confInv;
        }
        if (stmtCheck.Parent is not ExpressionStatementSyntax)
        {
            return true;
        }

        // Exempt streams/writers declared inside the same loop iteration (per-file writer flushed before Dispose)
        if (receiver is IdentifierNameSyntax id
            && _methodStack.Count > 0
            && _methodStack.Peek().LocalDeclLoopDepth.TryGetValue(id.Identifier.Text, out var declDepth)
            && declDepth >= _loopDepth)
        {
            return true;
        }

        // Exempt PipeWriter loops that call .Advance( or .GetMemory( / .GetSpan(
        var loop = node.Ancestors().FirstOrDefault(a =>
            a is ForStatementSyntax or ForEachStatementSyntax or ForEachVariableStatementSyntax
                or WhileStatementSyntax or DoStatementSyntax);
        if (loop != null)
        {
            var loopText = loop.ToString();
            var recvName = receiver.ToString();
            if (loopText.Contains($"{recvName}.Advance(", StringComparison.Ordinal)
                || loopText.Contains($"{recvName}.GetMemory(", StringComparison.Ordinal)
                || loopText.Contains($"{recvName}.GetSpan(", StringComparison.Ordinal)
                || loopText.Contains($"{recvName}.Dispose(", StringComparison.Ordinal)
                || loopText.Contains($"{recvName}.Close(", StringComparison.Ordinal))
            {
                return true;
            }
        }

        return false;
    }

    private static bool IsConditionallyGuardedInsideLoop(SyntaxNode node)
    {
        for (var cur = node.Parent; cur != null; cur = cur.Parent)
        {
            if (cur is ForStatementSyntax or ForEachStatementSyntax or ForEachVariableStatementSyntax
                or WhileStatementSyntax or DoStatementSyntax)
            {
                return false;
            }
            if (cur is IfStatementSyntax or SwitchSectionSyntax or SwitchExpressionArmSyntax or ConditionalExpressionSyntax)
            {
                return true;
            }
        }
        return false;
    }
}
