using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Wave 17 quadratic collection shifts, WPF multi-select loops, Array.Resize, and Regex.Matches rules (rules 153–160 -> 163 total):
///   1. cs-wpf-selecteditems-mutate-in-loop         (mined from gong-wpf-dragdrop@a7d4d37: SelectedItems.Add/Remove in loop)
///   2. cs-list-insert-zero-in-loop                 (list.Insert(0, x) in loop -> O(N^2) shifts; Add + Reverse)
///   3. cs-list-removeat-zero-in-loop               (list.RemoveAt(0) in loop -> O(N^2) FIFO shifts; use Queue&lt;T&gt;)
///   4. cs-array-resize-in-loop                     (Array.Resize(ref arr, ...) in loop -> O(N^2) copies; use List&lt;T&gt;)
///   5. cs-regex-matches-count                      (Regex.Matches(...).Count -> zero-alloc Regex.Count() .NET 7+)
///   6. cs-regex-matches-any                        (Regex.Matches(...).Any() / .Count &gt; 0 -> Regex.IsMatch())
///   7. cs-string-split-then-trim-or-filter-empty   (str.Split().Select(s =&gt; s.Trim()) / .Where(IsNullOrWhiteSpace) -> StringSplitOptions)
///   8. cs-linq-reverse-then-count-or-any           (.Reverse().Count() / .Any() / .ToHashSet() buffers whole sequence unnecessarily)
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private void CheckQuadraticCollectionAndRegexInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Rule 1: WPF/WinForms/Avalonia SelectedItems.Add / SelectedItems.Remove inside a loop (mined from gong-wpf-dragdrop@a7d4d37)
        if (_loopDepth > 0
            && methodName is "Add" or "Remove"
            && ma.Expression is MemberAccessExpressionSyntax selMa
            && selMa.Name.Identifier.Text == "SelectedItems")
        {
            Add(
                rule: "cs-wpf-selecteditems-mutate-in-loop",
                severity: "high",
                score: 86,
                node: node,
                message: $"Calling `SelectedItems.{methodName}()` inside a loop fires `SelectionChanged` and UI layout updates on every row (O(N^2) in large grids).",
                fix: "Use `UnselectAll()`/`SelectAll()` or batch changes inside `BeginUpdateSelectedItems()` / `EndUpdateSelectedItems()`."
            );
        }

        // Rule 2: list.Insert(0, item) inside a loop -> O(N^2) array shifts
        if (_loopDepth > 0
            && methodName == "Insert"
            && node.ArgumentList.Arguments.Count == 2
            && node.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax { Token.Value: 0 }
            && SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var insertId)
            && (IsKnownLinearList(insertId) || IsKnownObservableCollection(insertId)))
        {
            Add(
                rule: "cs-list-insert-zero-in-loop",
                severity: "critical",
                score: 90,
                node: node,
                message: $"Calling `{insertId}.Insert(0, ...)` inside a loop shifts every existing element on each iteration, causing O(N^2) copies.",
                fix: "Append with `.Add(...)` and call `.Reverse()` once after the loop, or use a `Stack<T>` / `LinkedList<T>`."
            );
        }

        // Rule 3: list.RemoveAt(0) inside a loop -> O(N^2) FIFO shifts
        if (_loopDepth > 0
            && methodName == "RemoveAt"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax { Token.Value: 0 }
            && SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var remId)
            && (IsKnownLinearList(remId) || IsKnownObservableCollection(remId)))
        {
            Add(
                rule: "cs-list-removeat-zero-in-loop",
                severity: "critical",
                score: 90,
                node: node,
                message: $"Calling `{remId}.RemoveAt(0)` inside a loop shifts all remaining elements on each iteration, causing O(N^2) copies.",
                fix: "Use `Queue<T>.Dequeue()` for O(1) FIFO removal (or iterate backwards with `RemoveAt(list.Count - 1)`)."
            );
        }

        // Rule 4: Array.Resize(ref arr, ...) inside a loop -> O(N^2) realloc + copy (exempt geometric 2x doubling)
        if (_loopDepth > 0
            && methodName == "Resize"
            && ma.Expression.ToString() is "Array" or "System.Array"
            && node.ArgumentList.Arguments.Count == 2
            && !IsGeometricGrowthExpression(node.ArgumentList.Arguments[1].Expression))
        {
            Add(
                rule: "cs-array-resize-in-loop",
                severity: "critical",
                score: 90,
                node: node,
                message: "Calling `Array.Resize(...)` inside a loop allocates a new array and copies every element on each iteration (O(N^2)).",
                fix: "Accumulate items in a `List<T>` (or `ArrayBufferWriter<T>`) and materialize once after the loop."
            );
        }

        // Rule 5 & Rule 6: Regex.Matches(...).Count / Regex.Matches(...).Any()
        if (methodName == "Matches" && LooksLikeRegexReceiver(ma.Expression))
        {
            if (node.Parent is MemberAccessExpressionSyntax propMa
                && propMa.Expression == node
                && propMa.Name.Identifier.Text == "Count")
            {
                if (IsEmptinessComparisonBinary(propMa.Parent))
                {
                    Add(
                        rule: "cs-regex-matches-any",
                        severity: _loopDepth > 0 ? "high" : "medium",
                        score: _loopDepth > 0 ? 84 : 74,
                        node: propMa.Parent!,
                        message: "Checking `Regex.Matches(...).Count > 0` / `== 0` scans the entire input and allocates every `Match` instead of stopping at the first match.",
                        fix: "Use `Regex.IsMatch(...)` / `regex.IsMatch(...)` to short-circuit on the first match with zero `MatchCollection` allocations."
                    );
                }
                else
                {
                    Add(
                        rule: "cs-regex-matches-count",
                        severity: _loopDepth > 0 ? "high" : "medium",
                        score: _loopDepth > 0 ? 84 : 72,
                        node: propMa,
                        message: "`Regex.Matches(...).Count` allocates a `MatchCollection` and `Match` objects solely to count matches.",
                        fix: "Use `Regex.Count(...)` / `regex.Count(...)` (.NET 7+) for zero-allocation match counting."
                    );
                }
            }
        }

        if (methodName == "Any"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax matchesInv
            && matchesInv.Expression is MemberAccessExpressionSyntax matchesMa
            && matchesMa.Name.Identifier.Text == "Matches"
            && LooksLikeRegexReceiver(matchesMa.Expression))
        {
            Add(
                rule: "cs-regex-matches-any",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 74,
                node: node,
                message: "Calling `Matches(...).Any()` allocates a `MatchCollection` and `Match` object instead of using `IsMatch(...)`.",
                fix: "Use `Regex.IsMatch(...)` / `regex.IsMatch(...)` directly."
            );
        }

        // Rule 7: str.Split(...).Select(s => s.Trim()) or str.Split(...).Where(s => !string.IsNullOrEmpty(s) / IsNullOrWhiteSpace(s))
        if (methodName == "Select"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is SimpleLambdaExpressionSyntax trimLambda
            && IsSimpleTrimLambda(trimLambda)
            && IsStringSplitCall(ma.Expression))
        {
            Add(
                rule: "cs-string-split-then-trim-or-filter-empty",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 70,
                node: node,
                message: "Calling `.Split(...).Select(s => s.Trim())` allocates untrimmed substrings, trimmed copies, and a LINQ iterator.",
                fix: "Pass `StringSplitOptions.TrimEntries` (.NET 5+) directly to `.Split(...)`."
            );
        }

        if (methodName == "Where"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is SimpleLambdaExpressionSyntax emptyLambda
            && IsNotNullOrEmptyOrWhiteSpaceLambda(emptyLambda)
            && IsStringSplitCall(ma.Expression))
        {
            Add(
                rule: "cs-string-split-then-trim-or-filter-empty",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 70,
                node: node,
                message: "Calling `.Split(...).Where(s => !string.IsNullOrEmpty/WhiteSpace(s))` allocates empty substrings and a LINQ iterator.",
                fix: "Pass `StringSplitOptions.RemoveEmptyEntries` (and `StringSplitOptions.TrimEntries` if ignoring whitespace) directly to `.Split(...)`."
            );
        }

        // Rule 8: seq.Reverse().Count() / .LongCount() / .Any() / .ToHashSet()
        if (methodName is "Count" or "LongCount" or "Any" or "ToHashSet"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax revInv
            && revInv.ArgumentList.Arguments.Count == 0
            && revInv.Expression is MemberAccessExpressionSyntax revMa
            && revMa.Name.Identifier.Text == "Reverse")
        {
            Add(
                rule: "cs-linq-reverse-then-count-or-any",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 74,
                node: node,
                message: $"Calling `.Reverse().{methodName}()` buffers the entire sequence into an internal array solely to discard the reversed order.",
                fix: $"Remove `.Reverse()` and call `.{methodName}()` directly."
            );
        }
    }

    private static bool IsGeometricGrowthExpression(ExpressionSyntax expr)
    {
        foreach (var bin in expr.DescendantNodesAndSelf().OfType<BinaryExpressionSyntax>())
        {
            if (bin.IsKind(SyntaxKind.MultiplyExpression) || bin.IsKind(SyntaxKind.LeftShiftExpression))
            {
                return true;
            }
        }
        return false;
    }

    private static bool LooksLikeRegexReceiver(ExpressionSyntax expr)
    {
        var text = expr.ToString();
        return text is "Regex" or "System.Text.RegularExpressions.Regex"
            || text.Contains("regex", StringComparison.OrdinalIgnoreCase)
            || text.Contains("pattern", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsEmptinessComparisonBinary(SyntaxNode? node)
    {
        if (node is not BinaryExpressionSyntax bin) return false;
        if (bin.Right is LiteralExpressionSyntax { Token.Value: 0 })
        {
            return bin.IsKind(SyntaxKind.GreaterThanExpression)
                || bin.IsKind(SyntaxKind.EqualsExpression)
                || bin.IsKind(SyntaxKind.NotEqualsExpression);
        }
        if (bin.Right is LiteralExpressionSyntax { Token.Value: 1 })
        {
            return bin.IsKind(SyntaxKind.GreaterThanOrEqualExpression)
                || bin.IsKind(SyntaxKind.LessThanExpression);
        }
        if (bin.Left is LiteralExpressionSyntax { Token.Value: 0 })
        {
            return bin.IsKind(SyntaxKind.LessThanExpression)
                || bin.IsKind(SyntaxKind.EqualsExpression)
                || bin.IsKind(SyntaxKind.NotEqualsExpression);
        }
        return false;
    }

    private static bool IsStringSplitCall(ExpressionSyntax expr) =>
        expr is InvocationExpressionSyntax inv
        && inv.Expression is MemberAccessExpressionSyntax ma
        && ma.Name.Identifier.Text == "Split";

    private static bool IsSimpleTrimLambda(SimpleLambdaExpressionSyntax lambda) =>
        lambda.Body is InvocationExpressionSyntax inv
        && inv.ArgumentList.Arguments.Count == 0
        && inv.Expression is MemberAccessExpressionSyntax ma
        && ma.Name.Identifier.Text == "Trim"
        && SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var recv)
        && recv == lambda.Parameter.Identifier.Text;

    private static bool IsNotNullOrEmptyOrWhiteSpaceLambda(SimpleLambdaExpressionSyntax lambda) =>
        lambda.Body is PrefixUnaryExpressionSyntax { RawKind: (int)SyntaxKind.LogicalNotExpression } notExpr
        && notExpr.Operand is InvocationExpressionSyntax inv
        && inv.ArgumentList.Arguments.Count == 1
        && inv.Expression is MemberAccessExpressionSyntax ma
        && ma.Name.Identifier.Text is "IsNullOrEmpty" or "IsNullOrWhiteSpace"
        && SyntaxNodeHelpers.IsStringReceiver(ma.Expression)
        && SyntaxNodeHelpers.TryGetSimpleIdentifier(inv.ArgumentList.Arguments[0].Expression, out var argId)
        && argId == lambda.Parameter.Identifier.Text;
}
