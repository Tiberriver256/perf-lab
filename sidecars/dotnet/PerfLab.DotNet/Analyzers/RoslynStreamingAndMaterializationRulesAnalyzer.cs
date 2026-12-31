using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Wave 16 streaming I/O, async stream read/write, and LINQ materialization rules (rules 145–152 -> 155 total):
///   1. cs-linq-concat-single-element-array         (mined from Bogus@90c4fb4: .Concat(new[] { x }) -> .Append(x))
///   2. cs-sync-stream-rw-in-async                  (mined from MailKit@95c6919: blocking stream.Read/Write(buf, off, cnt) in async)
///   3. cs-linq-toarray-then-index                  (.ToArray()[i] / .ToList()[i] inline -> .First() / .ElementAt(i))
///   4. cs-linq-materialize-then-any-or-first       (.ToList().Any() / .ToArray().FirstOrDefault() materializes whole sequence)
///   5. cs-string-split-then-length                 (str.Split(delim).Length solely to count segments -> Span.Count)
///   6. cs-file-readalllines-streaming              (File.ReadAllLines() in foreach/LINQ -> lazy File.ReadLines())
///   7. cs-collection-addrange-materialized         (AddRange(seq.ToList()/ToArray()) / new List/HashSet(seq.ToList()/ToArray()))
///   8. cs-linq-count-method-on-collection-in-loop  (known List/Array/Dict/HashSet .Count() in loop -> .Count/.Length property)
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private void CheckStreamingObjectCreation(ObjectCreationExpressionSyntax node, string simpleType)
    {
        // Rule 7b: new List<T>(seq.ToList()/ToArray()) or new HashSet<T>(seq.ToList()/ToArray())
        if (simpleType is "List" or "HashSet"
            && node.ArgumentList is { Arguments.Count: >= 1 }
            && IsInlineLinqMaterializeCall(node.ArgumentList.Arguments[0].Expression, out var matMethod))
        {
            Add(
                rule: "cs-collection-addrange-materialized",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 72,
                node: node,
                message: $"`new {simpleType}<T>(seq.{matMethod}())` materializes an intermediate collection only to immediately copy it into the new `{simpleType}`.",
                fix: $"Pass `seq` directly to `new {simpleType}<T>(seq)` without `.{matMethod}()`."
            );
        }
    }

    private void CheckStreamingInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Rule 1: seq.Concat(new[] { x }) or new[] { x }.Concat(seq) (mined from Bogus@90c4fb4)
        if (methodName == "Concat" && node.ArgumentList.Arguments.Count == 1)
        {
            if (IsSingleElementArrayOrCollectionAlloc(node.ArgumentList.Arguments[0].Expression))
            {
                Add(
                    rule: "cs-linq-concat-single-element-array",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 82 : 70,
                    node: node,
                    message: "Calling `.Concat(new[] { item })` allocates a single-element array and `Concat` iterator solely to append one item.",
                    fix: "Use `.Append(item)` directly with zero array allocation."
                );
            }
            else if (IsSingleElementArrayOrCollectionAlloc(ma.Expression))
            {
                Add(
                    rule: "cs-linq-concat-single-element-array",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 82 : 70,
                    node: node,
                    message: "Calling `new[] { item }.Concat(seq)` allocates a single-element array and `Concat` iterator solely to prepend one item.",
                    fix: "Use `seq.Prepend(item)` directly with zero array allocation."
                );
            }
        }

        // Rule 2: Blocking 3-arg stream.Read(buf, off, count) / stream.Write(buf, off, count) inside an async method (mined from MailKit@95c6919)
        if (_methodStack.Count > 0
            && _methodStack.Peek().IsAsync
            && methodName is "Read" or "Write"
            && node.ArgumentList.Arguments.Count == 3
            && LooksLikeIoStreamReceiver(ma.Expression)
            && !IsMemoryStreamExpr(ma.Expression)
            && !IsInsideDualSyncAsyncBranch(node))
        {
            Add(
                rule: "cs-sync-stream-rw-in-async",
                severity: "high",
                score: 86,
                node: node,
                message: $"Blocking synchronous `.{methodName}(buffer, offset, count)` inside an `async` method stalls a thread-pool worker during I/O.",
                fix: $"Use `await stream.{methodName}Async(buffer, cancellationToken)` instead of blocking `.{methodName}(...)`."
            );
        }

        // Rule 3: seq.ToArray()[i] / seq.ToList()[i] inline indexing (materializes whole sequence for 1 element)
        if (methodName is "ToArray" or "ToList"
            && node.ArgumentList.Arguments.Count == 0
            && node.Parent is ElementAccessExpressionSyntax elemAccess
            && elemAccess.Expression == node
            && ma.Expression is InvocationExpressionSyntax)
        {
            Add(
                rule: "cs-linq-toarray-then-index",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 74,
                node: elemAccess,
                message: $"Calling `.{methodName}()[...]` materializes the entire sequence into a collection solely to index one element.",
                fix: "Use `.First()` / `.Last()` / `.ElementAt(index)` without materializing the entire sequence."
            );
        }

        // Rule 4: seq.ToList().Any() / .ToArray().Any() / .ToList().First() / .ToList().FirstOrDefault() / .ToArray().First*
        if (methodName is "Any" or "First" or "FirstOrDefault"
            && node.ArgumentList.Arguments.Count <= 1
            && IsInlineLinqMaterializeCall(ma.Expression, out var matBeforeTerminal))
        {
            Add(
                rule: "cs-linq-materialize-then-any-or-first",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 74,
                node: node,
                message: $"Calling `.{matBeforeTerminal}().{methodName}()` materializes every element of the sequence solely to check existence or take the first item.",
                fix: $"Call `.{methodName}()` directly on the sequence so enumeration short-circuits on the first matching element."
            );
        }

        // Rule 5: str.Split(...).Length or str.Split(...).Count() solely to count segments
        if (methodName == "Split"
            && !IsLikelyCollectionOrNonStringReceiver(ma.Expression))
        {
            var onlyCounted = (node.Parent is MemberAccessExpressionSyntax lenMa
                    && lenMa.Expression == node
                    && lenMa.Name.Identifier.Text == "Length")
                || (node.Parent is MemberAccessExpressionSyntax cntMa
                    && cntMa.Expression == node
                    && cntMa.Name.Identifier.Text == "Count"
                    && cntMa.Parent is InvocationExpressionSyntax cntInv
                    && cntInv.ArgumentList.Arguments.Count == 0);

            if (onlyCounted)
            {
                Add(
                    rule: "cs-string-split-then-length",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 84 : 72,
                    node: node.Parent!,
                    message: "Calling `string.Split(...).Length` allocates a `string[]` and every substring on the heap solely to count segments.",
                    fix: "Use `MemoryExtensions.Count(str.AsSpan(), delimiter) + 1` (.NET 8+ SIMD) for zero allocations."
                );
            }
        }

        // Rule 6: File.ReadAllLines(...) streamed into foreach or LINQ pipeline -> File.ReadLines(...)
        if (methodName == "ReadAllLines"
            && ma.Expression.ToString() is "File" or "System.IO.File")
        {
            var usedStreaming = (node.Parent is ForEachStatementSyntax fe && fe.Expression == node)
                || (node.Parent is MemberAccessExpressionSyntax linqMa
                    && linqMa.Expression == node
                    && linqMa.Name.Identifier.Text is "Where" or "Select" or "First" or "FirstOrDefault" or "Any" or "Skip" or "Take" or "Count");

            if (usedStreaming)
            {
                Add(
                    rule: "cs-file-readalllines-streaming",
                    severity: "high",
                    score: 82,
                    node: node,
                    message: "`File.ReadAllLines(...)` eagerly buffers every line of the file into a `string[]` before streaming/filtering.",
                    fix: "Use `File.ReadLines(...)` to stream lines lazily with O(1) memory overhead."
                );
            }
        }

        // Rule 7a: list.AddRange(seq.ToList()/ToArray()) (excluding self-referencing snapshots like `list.AddRange(other.Except(list).ToList())`)
        if (methodName == "AddRange"
            && node.ArgumentList.Arguments.Count == 1
            && IsInlineLinqMaterializeCall(node.ArgumentList.Arguments[0].Expression, out var addRangeMat)
            && !(SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var targetListId)
                && SyntaxNodeHelpers.ExpressionContainsIdentifier(node.ArgumentList.Arguments[0].Expression, targetListId)))
        {
            Add(
                rule: "cs-collection-addrange-materialized",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 72,
                node: node,
                message: $"Calling `.AddRange(seq.{addRangeMat}())` allocates a throwaway collection only to copy every element into the target list.",
                fix: $"Pass `seq` directly to `.AddRange(seq)` without `.{addRangeMat}()`."
            );
        }

        // Rule 8: Known List/Array/Dictionary/HashSet .Count() LINQ extension call inside a loop (or for-loop condition)
        if (methodName == "Count"
            && node.ArgumentList.Arguments.Count == 0
            && (_loopDepth > 0 || IsInsideForLoopHeader(node))
            && SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var colId)
            && (IsKnownLinearList(colId) || IsKnownDict(colId) || IsKnownHashSet(colId)))
        {
            Add(
                rule: "cs-linq-count-method-on-collection-in-loop",
                severity: "medium",
                score: 76,
                node: node,
                message: $"Calling LINQ `{colId}.Count()` inside a loop invokes `Enumerable.Count<T>()` on every iteration instead of reading the O(1) `.Count`/`.Length` property.",
                fix: $"Replace `{colId}.Count()` with `{colId}.Count` (or `{colId}.Length` for arrays)."
            );
        }
    }

    private static bool IsInsideDualSyncAsyncBranch(SyntaxNode node)
    {
        for (var cur = node.Parent; cur != null; cur = cur.Parent)
        {
            if (cur is ConditionalExpressionSyntax cond
                && cond.Condition.ToString().Contains("async", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            if (cur is IfStatementSyntax ifs
                && ifs.Condition.ToString().Contains("async", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
            if (cur is BaseMethodDeclarationSyntax) return false;
        }
        return false;
    }

    private static bool IsInlineLinqMaterializeCall(ExpressionSyntax expr, out string methodName)
    {
        if (expr is InvocationExpressionSyntax inv
            && inv.ArgumentList.Arguments.Count == 0
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text is "ToList" or "ToArray"
            && ma.Expression is InvocationExpressionSyntax)
        {
            methodName = ma.Name.Identifier.Text;
            return true;
        }
        methodName = string.Empty;
        return false;
    }

    private static bool IsSingleElementArrayOrCollectionAlloc(ExpressionSyntax expr)
    {
        if (expr is ImplicitArrayCreationExpressionSyntax imp)
        {
            return imp.Initializer.Expressions.Count == 1;
        }
        if (expr is ArrayCreationExpressionSyntax arr)
        {
            return arr.Initializer is { Expressions.Count: 1 };
        }
        if (expr is CollectionExpressionSyntax col)
        {
            return col.Elements.Count == 1 && col.Elements[0] is ExpressionElementSyntax;
        }
        return false;
    }

    private static bool IsInsideForLoopHeader(SyntaxNode node)
    {
        for (var cur = node.Parent; cur != null; cur = cur.Parent)
        {
            if (cur is ForStatementSyntax forStmt)
            {
                return forStmt.Condition != null && forStmt.Condition.Span.Contains(node.Span);
            }
            if (cur is StatementSyntax) return false;
        }
        return false;
    }
}
