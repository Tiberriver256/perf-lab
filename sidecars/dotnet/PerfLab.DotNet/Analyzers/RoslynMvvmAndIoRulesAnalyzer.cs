using System.Collections.Frozen;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Wave 18 MVVM command caching, Directory lazy enumeration, StringBuilder Span, and SIMD Replace rules (rules 161–168 -> 171 total):
///   1. cs-mvvm-command-property-new-per-get     (mined from dnSpy@03535f7: ICommand Prop => new RelayCommand(...) allocates every read)
///   2. cs-directory-getfiles-streaming          (Directory.GetFiles/GetDirectories in foreach/LINQ -> Directory.EnumerateFiles)
///   3. cs-stringbuilder-append-substring        (sb.Append(s.Substring(...)) -> sb.Append(s.AsSpan(...)) zero-alloc)
///   4. cs-string-indexof-equals-zero            (s.IndexOf(prefix) == 0 -> s.StartsWith(prefix) O(1) vs O(N))
///   5. cs-string-replace-single-char-in-loop    (s.Replace("a", "b") in loop -> SIMD s.Replace('a', 'b'))
///   6. cs-linq-materialize-then-contains        (.ToList().Contains(x) / .ToArray().Contains(x) materializes whole sequence to search)
///   7. cs-linq-take-one-then-first              (.Take(1).First()/FirstOrDefault()/SingleOrDefault()/Any() redundant Take iterator)
///   8. cs-memorystream-toarray-length           (ms.ToArray().Length copies full buffer solely to read Length)
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private static readonly FrozenSet<string> MvvmCommandConcreteTypes = FrozenSet.ToFrozenSet(
        [
            "RelayCommand",
            "AsyncRelayCommand",
            "DelegateCommand",
            "CompositeCommand",
            "Command",
            "RoutedCommand",
            "RoutedUICommand",
            "ActionCommand",
            "AsyncCommand",
            "SimpleCommand",
            "PrismCommand",
        ],
        StringComparer.Ordinal);

    public override void VisitPropertyDeclaration(PropertyDeclarationSyntax node)
    {
        CheckMvvmPropertyDeclaration(node);
        base.VisitPropertyDeclaration(node);
    }

    private void CheckMvvmPropertyDeclaration(PropertyDeclarationSyntax node)
    {
        // Rule 1: `public ICommand SaveCommand => new RelayCommand(...);` without `??=` caching (mined from dnSpy@03535f7)
        if (node.Modifiers.Any(SyntaxKind.StaticKeyword)) return;

        ExpressionSyntax? returnedExpr = null;
        if (node.ExpressionBody != null)
        {
            returnedExpr = node.ExpressionBody.Expression;
        }
        else if (node.AccessorList != null)
        {
            var getter = node.AccessorList.Accessors.FirstOrDefault(a => a.IsKind(SyntaxKind.GetAccessorDeclaration));
            if (getter?.ExpressionBody != null)
            {
                returnedExpr = getter.ExpressionBody.Expression;
            }
            else if (getter?.Body is { Statements.Count: 1 } gb && gb.Statements[0] is ReturnStatementSyntax ret)
            {
                returnedExpr = ret.Expression;
            }
        }

        if (returnedExpr is not ObjectCreationExpressionSyntax objCreate) return;

        var createdSimple = SyntaxNodeHelpers.GetSimpleTypeName(objCreate.Type);
        var propSimple = SyntaxNodeHelpers.GetSimpleTypeName(node.Type);

        if (MvvmCommandConcreteTypes.Contains(createdSimple)
            || (propSimple is "ICommand" or "IRelayCommand" or "IAsyncRelayCommand"
                && createdSimple.EndsWith("Command", StringComparison.Ordinal)))
        {
            Add(
                rule: "cs-mvvm-command-property-new-per-get",
                severity: "high",
                score: 86,
                node: node,
                message: $"Property `{node.Identifier.Text}` allocates a new `{createdSimple}` and closures on every UI binding getter evaluation.",
                fix: $"Cache the command instance with `=> _backingField ??= new {createdSimple}(...);` (or C# 14 `=> field ??= new {createdSimple}(...);`)."
            );
        }
    }

    private void CheckMvvmAndIoInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Rule 2: Directory.GetFiles / GetDirectories / GetFileSystemEntries streamed into foreach or LINQ
        if (methodName is "GetFiles" or "GetDirectories" or "GetFileSystemEntries"
            && ma.Expression.ToString() is "Directory" or "System.IO.Directory")
        {
            var usedStreaming = (node.Parent is ForEachStatementSyntax fe && fe.Expression == node)
                || (node.Parent is MemberAccessExpressionSyntax linqMa
                    && linqMa.Expression == node
                    && linqMa.Name.Identifier.Text is "Where" or "Select" or "First" or "FirstOrDefault" or "Any" or "Skip" or "Take" or "Count");

            if (usedStreaming)
            {
                var lazyName = methodName switch
                {
                    "GetFiles" => "EnumerateFiles",
                    "GetDirectories" => "EnumerateDirectories",
                    _ => "EnumerateFileSystemEntries",
                };
                Add(
                    rule: "cs-directory-getfiles-streaming",
                    severity: "high",
                    score: 82,
                    node: node,
                    message: $"`Directory.{methodName}(...)` eagerly buffers every matching path into a `string[]` before iterating.",
                    fix: $"Use `Directory.{lazyName}(...)` to stream entries lazily with O(1) memory overhead."
                );
            }
        }

        // Rule 3: sb.Append(str.Substring(...)) / sb.AppendLine(str.Substring(...))
        if (methodName is "Append" or "AppendLine"
            && node.ArgumentList.Arguments.Count == 1
            && SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var sbId)
            && IsKnownStringBuilder(sbId)
            && node.ArgumentList.Arguments[0].Expression is InvocationExpressionSyntax subInv
            && subInv.Expression is MemberAccessExpressionSyntax subMa
            && subMa.Name.Identifier.Text == "Substring")
        {
            Add(
                rule: "cs-stringbuilder-append-substring",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 72,
                node: node,
                message: $"`{sbId}.{methodName}(str.Substring(...))` allocates a throwaway substring on the heap solely to copy its characters into the `StringBuilder`.",
                fix: $"Pass `str.AsSpan(...)` (or `{sbId}.Append(str, startIndex, count)`) for zero-allocation copying."
            );
        }

        // Rule 4: str.IndexOf(prefix) == 0 / != 0 -> str.StartsWith(prefix)
        if (methodName == "IndexOf"
            && node.ArgumentList.Arguments.Count is 1 or 2
            && !IsLikelyCollectionOrNonStringReceiver(ma.Expression)
            && node.Parent is BinaryExpressionSyntax idxBin
            && (idxBin.IsKind(SyntaxKind.EqualsExpression) || idxBin.IsKind(SyntaxKind.NotEqualsExpression))
            && ((idxBin.Left == node && idxBin.Right is LiteralExpressionSyntax { Token.Value: 0 })
                || (idxBin.Right == node && idxBin.Left is LiteralExpressionSyntax { Token.Value: 0 })))
        {
            // Only flag when 2nd arg (if present) is a StringComparison, not a startIndex offset
            var secondArgIsStartIndex = node.ArgumentList.Arguments.Count == 2
                && !node.ArgumentList.Arguments[1].Expression.ToString().Contains("StringComparison", StringComparison.Ordinal);

            if (!secondArgIsStartIndex)
            {
                Add(
                    rule: "cs-string-indexof-equals-zero",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 82 : 70,
                    node: idxBin,
                    message: "`IndexOf(...) == 0` scans the entire string on non-matching inputs (O(N)) solely to check a prefix.",
                    fix: "Use `.StartsWith(...)` for O(1) prefix matching."
                );
            }
        }

        // Rule 5: str.Replace("a", "b") with two 1-char string literals inside a loop -> SIMD str.Replace('a', 'b')
        if (_loopDepth > 0
            && methodName == "Replace"
            && node.ArgumentList.Arguments.Count == 2
            && node.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax litA
            && litA.IsKind(SyntaxKind.StringLiteralExpression)
            && litA.Token.ValueText is { Length: 1 } oldCh
            && node.ArgumentList.Arguments[1].Expression is LiteralExpressionSyntax litB
            && litB.IsKind(SyntaxKind.StringLiteralExpression)
            && litB.Token.ValueText is { Length: 1 } newCh
            && !IsLikelyCollectionOrNonStringReceiver(ma.Expression))
        {
            Add(
                rule: "cs-string-replace-single-char-in-loop",
                severity: "medium",
                score: 74,
                node: node,
                message: $"Calling `.Replace(\"{oldCh}\", \"{newCh}\")` inside a loop invokes the string-search replacement path instead of the SIMD `char` overload.",
                fix: $"Use `.Replace('{EscapeCharForFix(oldCh[0])}', '{EscapeCharForFix(newCh[0])}')` for 4–10x faster vectorized replacement."
            );
        }

        // Rule 6: seq.ToList().Contains(x) / seq.ToArray().Contains(x) / seq.ToList().IndexOf(x)
        if (methodName is "Contains" or "IndexOf"
            && node.ArgumentList.Arguments.Count == 1
            && IsInlineLinqMaterializeCall(ma.Expression, out var matBeforeSearch))
        {
            Add(
                rule: "cs-linq-materialize-then-contains",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 74,
                node: node,
                message: $"Calling `.{matBeforeSearch}().{methodName}(...)` materializes the entire sequence into a collection solely to linearly search it.",
                fix: methodName == "Contains"
                    ? "Call `.Contains(...)` directly on the sequence (or build a cached `HashSet<T>` if searching repeatedly)."
                    : "Avoid materializing before searching or iterate with an index counter."
            );
        }

        // Rule 7: seq.Take(1).First() / FirstOrDefault() / Single() / SingleOrDefault() / Any()
        if (methodName is "First" or "FirstOrDefault" or "Single" or "SingleOrDefault" or "Any"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax takeInv
            && takeInv.ArgumentList.Arguments.Count == 1
            && takeInv.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax { Token.Value: 1 }
            && takeInv.Expression is MemberAccessExpressionSyntax takeMa
            && takeMa.Name.Identifier.Text == "Take")
        {
            Add(
                rule: "cs-linq-take-one-then-first",
                severity: "medium",
                score: 70,
                node: node,
                message: $"Calling `.Take(1).{methodName}()` allocates a redundant `Take` iterator wrapper before `.{methodName}()`.",
                fix: methodName is "Single" or "SingleOrDefault"
                    ? "Use `.First()` / `.FirstOrDefault()` directly without `.Take(1)`."
                    : $"Call `.{methodName}()` directly without `.Take(1)`."
            );
        }

        // Rule 8: memoryStream.ToArray().Length -> memoryStream.Length
        if (methodName == "ToArray"
            && node.ArgumentList.Arguments.Count == 0
            && IsMemoryStreamExpr(ma.Expression)
            && node.Parent is MemberAccessExpressionSyntax msLenMa
            && msLenMa.Expression == node
            && msLenMa.Name.Identifier.Text == "Length")
        {
            Add(
                rule: "cs-memorystream-toarray-length",
                severity: "high",
                score: 86,
                node: msLenMa,
                message: "`memoryStream.ToArray().Length` copies the entire stream buffer into a throwaway `byte[]` solely to read its length.",
                fix: "Read `memoryStream.Length` directly with O(1) time and zero allocations."
            );
        }
    }
}
