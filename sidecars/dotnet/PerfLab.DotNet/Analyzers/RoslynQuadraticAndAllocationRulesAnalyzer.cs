using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Waves 10–12 quadratic-scan, preallocation &amp; pipeline rules (rules 113–120):
///   1. cs-linq-nested-quadratic-scan            (mined from BootstrapBlazor@16f67a4)
///   2. cs-list-find-or-first-in-loop            (mined from QuestPDF@d24eaba)
///   3. cs-encoding-getstring-memorystream-toarray
///   4. cs-list-uninitialized-capacity-before-loop (mined from Newtonsoft.Json@d1eb539)
///   5. cs-linq-except-any                       (mined from BootstrapBlazor@16f67a4)
///   6. cs-dictionary-keys-values-materialize-in-loop
///   7. cs-linq-where-where-chain
///   8. cs-task-delay-zero
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private void CheckQuadraticMethodBody(SyntaxNode body)
    {
        if (body is not BlockSyntax block) return;

        // Rule 4: var list = new List<T>(); immediately followed by unconditional foreach/for adding from known-size collection
        for (var i = 0; i < block.Statements.Count - 1; i++)
        {
            if (block.Statements[i] is not LocalDeclarationStatementSyntax decl) continue;
            if (decl.Declaration.Variables.Count != 1) continue;
            if (IsCold(decl)) continue;

            var v = decl.Declaration.Variables[0];
            if (v.Initializer?.Value is null) continue;
            var init = SyntaxNodeHelpers.UnwrapParens(v.Initializer.Value);

            var isZeroArgList = init is ObjectCreationExpressionSyntax oc
                && SyntaxNodeHelpers.GetSimpleTypeName(oc.Type) == "List"
                && (oc.ArgumentList == null || oc.ArgumentList.Arguments.Count == 0)
                && oc.Initializer == null;
            var isImplicitZeroArgList = init is ImplicitObjectCreationExpressionSyntax ioc
                && SyntaxNodeHelpers.GetSimpleTypeName(decl.Declaration.Type) == "List"
                && ioc.ArgumentList.Arguments.Count == 0
                && ioc.Initializer == null;

            if (!isZeroArgList && !isImplicitZeroArgList) continue;
            var listName = v.Identifier.Text;

            var nextStmt = block.Statements[i + 1];
            string? sourceSizeHint = null;
            StatementSyntax? loopBody = null;

            if (nextStmt is ForEachStatementSyntax fe
                && SyntaxNodeHelpers.TryGetSimpleIdentifier(fe.Expression, out var srcId)
                && IsKnownLinearList(srcId))
            {
                sourceSizeHint = srcId;
                loopBody = fe.Statement;
            }
            else if (nextStmt is ForStatementSyntax forStmt
                && forStmt.Condition is BinaryExpressionSyntax { Right: MemberAccessExpressionSyntax { Name.Identifier.Text: "Length" or "Count" } lenMa })
            {
                sourceSizeHint = lenMa.ToString();
                loopBody = forStmt.Statement;
            }

            if (sourceSizeHint == null || loopBody == null) continue;

            // Only flag when the loop unconditionally calls list.Add(...) (no filtering `if` or `continue` skipping items)
            if (IsUnconditionalListAddLoop(loopBody, listName))
            {
                Add(
                    rule: "cs-list-uninitialized-capacity-before-loop",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 80 : 66,
                    node: decl,
                    message: $"Allocating `new List<T>()` without initial capacity before an unconditional loop over `{sourceSizeHint}` triggers repeated internal array reallocations and copies.",
                    fix: $"Pre-size the list (`new List<T>(capacity)`) to eliminate growth reallocations."
                );
            }
        }
    }

    private void CheckQuadraticInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Rule 1: Nested quadratic LINQ scan: .Where(x => other.Any(...)) / .Any(x => other.Any(...)) / .All(x => other.Any(...)) / .Where(x => list.Contains(...))
        if (methodName is "Where" or "Any" or "All"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is LambdaExpressionSyntax outerLambda)
        {
            foreach (var innerInv in outerLambda.Body.DescendantNodesAndSelf().OfType<InvocationExpressionSyntax>())
            {
                if (innerInv.Expression is not MemberAccessExpressionSyntax innerMa) continue;
                var innerMethod = innerMa.Name.Identifier.Text;

                // Avoid duplicating cs-linq-any-contains-linear when outer is Any + inner is Contains
                if (methodName == "Any" && innerMethod == "Contains") continue;

                var isInnerAnyScan = innerMethod is "Any" or "FirstOrDefault" or "First" && innerInv.ArgumentList.Arguments.Count == 1;
                var isInnerLinearContains = innerMethod == "Contains"
                    && innerInv.ArgumentList.Arguments.Count == 1
                    && SyntaxNodeHelpers.TryGetSimpleIdentifier(innerMa.Expression, out var recvId)
                    && IsKnownLinearList(recvId);

                if (isInnerAnyScan || isInnerLinearContains)
                {
                    // Skip tiny inline array/collection expressions like `new[] { a, b }.Contains(x)`
                    if (SyntaxNodeHelpers.IsSmallInlineCollection(innerMa.Expression)) continue;

                    Add(
                        rule: "cs-linq-nested-quadratic-scan",
                        severity: "critical",
                        score: 90,
                        node: node,
                        message: $"Nested LINQ `.{methodName}(... => ...{innerMethod}(...))` performs an O(N*M) quadratic scan across both sequences.",
                        fix: "Materialize the inner lookup keys into a `HashSet<T>` or `Dictionary<K,V>` before the outer query for O(N + M) complexity."
                    );
                    break;
                }
            }
        }

        // Rule 2: List.Find / FindIndex / Exists / Array.IndexOf / Array.Find inside a loop
        if (_loopDepth > 0)
        {
            if (methodName is "Find" or "FindIndex" or "Exists"
                && node.ArgumentList.Arguments.Count == 1
                && SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var listId)
                && IsKnownLinearList(listId))
            {
                Add(
                    rule: "cs-list-find-or-first-in-loop",
                    severity: "high",
                    score: 86,
                    node: node,
                    message: $"Calling `{listId}.{methodName}(...)` inside a loop performs an O(N*M) linear scan on every iteration.",
                    fix: "Pre-index the collection into a `Dictionary<K,V>` (or `FrozenDictionary<K,V>`) before the loop for O(1) lookups."
                );
            }
            else if (methodName is "IndexOf" or "Find" or "FindIndex" or "Exists"
                && ma.Expression.ToString() is "Array" or "System.Array"
                && node.ArgumentList.Arguments.Count >= 2
                && !SyntaxNodeHelpers.IsSmallInlineCollection(node.ArgumentList.Arguments[0].Expression))
            {
                Add(
                    rule: "cs-list-find-or-first-in-loop",
                    severity: "high",
                    score: 84,
                    node: node,
                    message: $"Calling `Array.{methodName}(...)` inside a loop performs an O(N*M) linear scan per iteration.",
                    fix: "Pre-index the array into a `Dictionary<K,V>` / `HashSet<T>` / `SearchValues<T>` outside the loop."
                );
            }
        }

        // Rule 3: Encoding.*.GetString(ms.ToArray())
        if (methodName == "GetString"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is InvocationExpressionSyntax argInv
            && argInv.ArgumentList.Arguments.Count == 0
            && argInv.Expression is MemberAccessExpressionSyntax argMa
            && argMa.Name.Identifier.Text == "ToArray"
            && IsMemoryStreamExpr(argMa.Expression))
        {
            Add(
                rule: "cs-encoding-getstring-memorystream-toarray",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 74,
                node: node,
                message: "`Encoding.GetString(memoryStream.ToArray())` copies the entire stream buffer into a throwaway `byte[]` solely to decode a string.",
                fix: "Use `memoryStream.TryGetBuffer(out var seg) ? Encoding.UTF8.GetString(seg) : Encoding.UTF8.GetString(memoryStream.ToArray())` to decode with zero extra array copy."
            );
        }

        // Rule 5: seq.Except(other).Any() / seq.Intersect(other).Any()
        if (methodName == "Any"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax setInv
            && setInv.Expression is MemberAccessExpressionSyntax setMa
            && setMa.Name.Identifier.Text is "Except" or "Intersect")
        {
            var setOp = setMa.Name.Identifier.Text;
            Add(
                rule: "cs-linq-except-any",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 72,
                node: node,
                message: $"Calling `.{setOp}(...).Any()` allocates a fresh internal hash set and LINQ iterator solely for a set-membership test.",
                fix: setOp == "Intersect"
                    ? "Use `HashSet<T>.Overlaps(...)` (or a cached `HashSet<T>`) for zero-iterator set intersection checks."
                    : "Use `HashSet<T>.IsSubsetOf(...)` (or check membership against a `HashSet<T>`) instead of `.Except(...).Any()`."
            );
        }

        // Rule 6: dict.Keys.ToList() / dict.Keys.ToArray() / dict.Values.ToList() / dict.Values.ToArray() inside a loop
        if (_loopDepth > 0
            && methodName is "ToList" or "ToArray"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is MemberAccessExpressionSyntax kvMa
            && kvMa.Name.Identifier.Text is "Keys" or "Values"
            && !IsNonDictionaryValuesReceiver(kvMa.Expression)
            && !IsSafeSnapshotBeforeMutation(node, kvMa.Expression))
        {
            Add(
                rule: "cs-dictionary-keys-values-materialize-in-loop",
                severity: "high",
                score: 84,
                node: node,
                message: $"Materializing `.{kvMa.Name.Identifier.Text}.{methodName}()` inside a loop copies every dictionary entry into a fresh collection on every iteration.",
                fix: "Iterate `.Keys`/`.Values` directly (or snapshot once outside the loop if mutating the dictionary)."
            );
        }

        // Rule 7: Chained inline .Where(p1).Where(p2)
        if (methodName == "Where"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is LambdaExpressionSyntax
            && ma.Expression is InvocationExpressionSyntax prevWhere
            && prevWhere.ArgumentList.Arguments.Count == 1
            && prevWhere.ArgumentList.Arguments[0].Expression is LambdaExpressionSyntax
            && prevWhere.Expression is MemberAccessExpressionSyntax prevWhereMa
            && prevWhereMa.Name.Identifier.Text == "Where")
        {
            Add(
                rule: "cs-linq-where-where-chain",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 80 : 66,
                node: node,
                message: "Chaining `.Where(p1).Where(p2)` inline allocates two nested `Where` iterators and invokes two predicates per element.",
                fix: "Combine both conditions into a single `.Where(x => p1 && p2)` call."
            );
        }

        // Rule 8: Task.Delay(0) / Task.Delay(TimeSpan.Zero)
        if (methodName == "Delay"
            && ma.Expression.ToString() is "Task" or "System.Threading.Tasks.Task"
            && node.ArgumentList.Arguments.Count >= 1
            && IsZeroDelayArg(node.ArgumentList.Arguments[0].Expression))
        {
            Add(
                rule: "cs-task-delay-zero",
                severity: "medium",
                score: 68,
                node: node,
                message: "`Task.Delay(0)` / `Task.Delay(TimeSpan.Zero)` schedules a trivial delay call instead of returning `Task.CompletedTask` or yielding explicitly.",
                fix: "Use `Task.CompletedTask` (no-op) or `await Task.Yield()` if intentional asynchronous yielding is required."
            );
        }
    }

    private static bool IsUnconditionalListAddLoop(StatementSyntax loopBody, string listName)
    {
        var stmts = loopBody is BlockSyntax b ? b.Statements : SyntaxFactory.SingletonList(loopBody);
        if (stmts.Count == 0 || stmts.Count > 5) return false;

        // If the loop has conditional skipping (`if` / `continue` / `switch`), final count may be much smaller than source
        if (loopBody.DescendantNodes().Any(n => n is IfStatementSyntax or ContinueStatementSyntax or SwitchStatementSyntax or SwitchExpressionSyntax))
        {
            return false;
        }

        return stmts.Any(s =>
            s is ExpressionStatementSyntax
            {
                Expression: InvocationExpressionSyntax
                {
                    Expression: MemberAccessExpressionSyntax { Name.Identifier.Text: "Add" } addMa
                }
            }
            && SyntaxNodeHelpers.TryGetSimpleIdentifier(addMa.Expression, out var recv)
            && recv == listName);
    }

    private bool IsMemoryStreamExpr(ExpressionSyntax expr)
    {
        if (SyntaxNodeHelpers.TryGetSimpleIdentifier(expr, out var id))
        {
            if (_methodStack.Count > 0 && _methodStack.Peek().InMemoryStreamOrReaderLocals.Contains(id)) return true;
            if (id.Contains("memoryStream", StringComparison.OrdinalIgnoreCase)
                || id.Equals("ms", StringComparison.OrdinalIgnoreCase)
                || id.Equals("memStream", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsZeroDelayArg(ExpressionSyntax expr)
    {
        if (expr is LiteralExpressionSyntax lit && lit.Token.Value is 0) return true;
        if (expr is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text == "Zero"
            && ma.Expression.ToString() is "TimeSpan" or "System.TimeSpan")
        {
            return true;
        }
        return false;
    }

    private static bool IsNonDictionaryValuesReceiver(ExpressionSyntax expr)
    {
        var text = expr.ToString();
        return text.Contains("Header", StringComparison.OrdinalIgnoreCase)
            || text.Contains("Query", StringComparison.OrdinalIgnoreCase)
            || text.Contains("Form", StringComparison.OrdinalIgnoreCase)
            || text.Contains("Cookie", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsSafeSnapshotBeforeMutation(InvocationExpressionSyntax toListNode, ExpressionSyntax dictExpr)
    {
        // Only exempt when used directly as the collection expression of a foreach whose body mutates the same dictionary
        if (toListNode.Parent is not ForEachStatementSyntax fe || fe.Expression != toListNode)
        {
            return false;
        }

        var dictText = dictExpr.ToString();
        if (string.IsNullOrEmpty(dictText)) return false;

        foreach (var inv in fe.Statement.DescendantNodes().OfType<InvocationExpressionSyntax>())
        {
            if (inv.Expression is MemberAccessExpressionSyntax m
                && m.Name.Identifier.Text is "Remove" or "TryRemove" or "Add" or "TryAdd" or "Clear"
                && m.Expression.ToString() == dictText)
            {
                return true;
            }
        }

        foreach (var assign in fe.Statement.DescendantNodes().OfType<AssignmentExpressionSyntax>())
        {
            if (assign.Left is ElementAccessExpressionSyntax el
                && el.Expression.ToString() == dictText)
            {
                return true;
            }
        }

        return false;
    }
}
