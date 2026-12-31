using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Waves 6 &amp; 7 high-precision .NET rules completing the 100-rule sidecar milestone:
///   1. cs-expression-compile-in-hot-path  (mined from linq2db &amp; FastEndpoints)
///   2. cs-in-memory-asqueryable           (mined from nopCommerce@3df67943)
///   3. cs-regex-replace-simple-literal    (verified in abp)
///   4. cs-new-random-per-call             (verified in abp &amp; bitwarden-server)
///   5. cs-materialize-just-for-count      (ToArray().Length / ToList().Count)
///   6. cs-linq-orderby-then-orderby       (double sort discarding first OrderBy)
///   7. cs-string-concat-array-or-tolist   (string.Concat(seq.ToArray()/ToList()))
///   8. cs-linq-select-tolist-foreach      (seq.ToList().ForEach(...))
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private void CheckMilestoneObjectCreation(ObjectCreationExpressionSyntax node, string simpleType)
    {
        // Rule 4: new Random() (parameterless) inside a method body or loop
        if (simpleType == "Random"
            && _methodStack.Count > 0
            && (node.ArgumentList == null || node.ArgumentList.Arguments.Count == 0))
        {
            var methodName = _methodStack.Peek().Name;
            if (methodName is ".ctor" or ".cctor") return;

            var assignedToField = node.Ancestors().Take(3).OfType<AssignmentExpressionSyntax>().Any(a =>
                a.Left is MemberAccessExpressionSyntax
                || (a.Left is IdentifierNameSyntax id && id.Identifier.Text.StartsWith('_')));
            if (assignedToField) return;

            Add(
                rule: "cs-new-random-per-call",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 68,
                node: node,
                message: "Instantiating `new Random()` inside a method allocates a 248-byte seed table per call (and risks duplicate seeds under rapid calls).",
                fix: "Use thread-safe, zero-allocation `Random.Shared` (.NET 6+) instead of `new Random()`."
            );
        }
    }

    private void CheckMilestoneMemberAccess(MemberAccessExpressionSyntax node, string memberName)
    {
        // Rule 5: seq.ToArray().Length / seq.ToList().Count / seq.ToHashSet().Count
        if (memberName is "Length" or "Count"
            && node.Expression is InvocationExpressionSyntax matInv
            && matInv.ArgumentList.Arguments.Count == 0
            && matInv.Expression is MemberAccessExpressionSyntax matMa
            && matMa.Name.Identifier.Text is "ToArray" or "ToList")
        {
            var matName = matMa.Name.Identifier.Text;
            Add(
                rule: "cs-materialize-just-for-count",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 72,
                node: node,
                message: $"Calling `.{matName}().{memberName}` allocates an entire collection just to count its elements.",
                fix: "Use `.Count()` (or `TryGetNonEnumeratedCount`) directly without materializing."
            );
        }
    }

    private void CheckMilestoneInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Rule 1: Expression.Compile() inside a loop, LINQ predicate/selector lambda, or immediately invoked Compile()(...)
        if (methodName == "Compile"
            && node.ArgumentList.Arguments.Count <= 1
            && !IsRegexCompileReceiver(ma.Expression))
        {
            var immediatelyInvoked = node.Parent is InvocationExpressionSyntax
                || (node.Parent is MemberAccessExpressionSyntax pMa && pMa.Name.Identifier.Text is "Invoke" or "DynamicInvoke");
            var insideLinqLambda = IsInsideLinqLambda(node);
            var inLoopNotCached = _loopDepth > 0 && !IsInsideCacheFactoryCall(node) && !IsInsideStartupOrMetadataBuilder();

            if (immediatelyInvoked || insideLinqLambda || inLoopNotCached)
            {
                Add(
                    rule: "cs-expression-compile-in-hot-path",
                    severity: "critical",
                    score: 92,
                    node: node,
                    message: "Calling `.Compile()` on an expression tree per invocation/iteration emits and JIT-compiles dynamic IL every time.",
                    fix: "Compile the expression once and cache the resulting delegate in a `static` field or `ConcurrentDictionary`."
                );
            }
        }

        // Rule 2: In-memory collection .AsQueryable() followed by LINQ operators (nopCommerce@3df67943)
        if (methodName == "AsQueryable"
            && node.ArgumentList.Arguments.Count == 0
            && IsKnownInMemoryCollectionExpr(ma.Expression)
            && node.Parent is MemberAccessExpressionSyntax nextMa
            && nextMa.Name.Identifier.Text is "Where" or "Select" or "OrderBy" or "OrderByDescending" or "Any" or "Count" or "First" or "FirstOrDefault" or "Single" or "SingleOrDefault" or "ToList" or "ToArray" or "ToListAsync")
        {
            Add(
                rule: "cs-in-memory-asqueryable",
                severity: "high",
                score: 84,
                node: node,
                message: "Calling `.AsQueryable()` on an already in-memory collection wraps it in `EnumerableQuery<T>`, which compiles expression trees dynamically on every enumeration.",
                fix: "Filter/project the in-memory collection directly with LINQ-to-Objects (`.Where(...)` / `.AsEnumerable()`) without `.AsQueryable()`."
            );
        }

        // Rule 3: Regex.Replace(input, "plainLiteral", replacement) with zero regex metacharacters
        if (methodName == "Replace"
            && SyntaxNodeHelpers.IsRegexStaticReceiver(ma.Expression)
            && node.ArgumentList.Arguments.Count == 3
            && node.ArgumentList.Arguments[1].Expression is LiteralExpressionSyntax patLit
            && patLit.IsKind(SyntaxKind.StringLiteralExpression)
            && IsPlainLiteralRegexPattern(patLit.Token.ValueText))
        {
            Add(
                rule: "cs-regex-replace-simple-literal",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 70,
                node: node,
                message: $"Static `Regex.Replace(..., \"{patLit.Token.ValueText}\", ...)` invokes the regex engine for a plain literal with no regex syntax.",
                fix: "Use `input.Replace(oldValue, newValue, StringComparison.Ordinal)` which is 10–50x faster with zero regex overhead."
            );
        }

        // Rule 6: seq.OrderBy(...).OrderBy(...) / OrderByDescending(...).OrderBy(...)
        // Exclude NPoco/SQL-builder fluent methods like .OrderBy<TDto>(x => a, x => b) which use 1 explicit generic type arg or multiple key lambdas
        if (methodName is "OrderBy" or "OrderByDescending"
            && ma.Name is IdentifierNameSyntax
            && node.ArgumentList.Arguments.Count == 1
            && ma.Expression is InvocationExpressionSyntax prevSort
            && prevSort.ArgumentList.Arguments.Count == 1
            && prevSort.Expression is MemberAccessExpressionSyntax prevSortMa
            && prevSortMa.Name is IdentifierNameSyntax
            && prevSortMa.Name.Identifier.Text is "OrderBy" or "OrderByDescending")
        {
            Add(
                rule: "cs-linq-orderby-then-orderby",
                severity: "high",
                score: 86,
                node: node,
                message: $"Chaining `.{prevSortMa.Name.Identifier.Text}(...).{methodName}(...)` sorts the entire sequence twice and overwrites the first primary ordering.",
                fix: $"Replace the second `.{methodName}(...)` with `.{(methodName == "OrderBy" ? "ThenBy" : "ThenByDescending")}(...)`."
            );
        }

        // Rule 7: string.Concat(seq.ToArray()) / string.Concat(seq.ToList())
        if (methodName == "Concat"
            && SyntaxNodeHelpers.IsStringReceiver(ma.Expression)
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is InvocationExpressionSyntax argInv
            && argInv.ArgumentList.Arguments.Count == 0
            && argInv.Expression is MemberAccessExpressionSyntax argMa
            && argMa.Name.Identifier.Text is "ToArray" or "ToList")
        {
            Add(
                rule: "cs-string-concat-array-or-tolist",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 68,
                node: node,
                message: $"`string.Concat(...{argMa.Name.Identifier.Text}())` allocates an unnecessary intermediate collection before concatenating.",
                fix: $"Remove `.{argMa.Name.Identifier.Text}()` — `string.Concat(IEnumerable<T>)` already enumerates directly."
            );
        }

        // Rule 8: seq.ToList().ForEach(...)
        if (methodName == "ForEach"
            && node.ArgumentList.Arguments.Count == 1
            && ma.Expression is InvocationExpressionSyntax toListInv
            && toListInv.ArgumentList.Arguments.Count == 0
            && toListInv.Expression is MemberAccessExpressionSyntax toListMa
            && toListMa.Name.Identifier.Text == "ToList")
        {
            Add(
                rule: "cs-linq-select-tolist-foreach",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 70,
                node: node,
                message: "`.ToList().ForEach(...)` allocates a full `List<T>` copy and an `Action<T>` delegate solely to iterate.",
                fix: "Use a standard `foreach` loop directly over the sequence with zero intermediate list or delegate allocation."
            );
        }
    }

    private static bool IsRegexCompileReceiver(ExpressionSyntax expr)
    {
        var text = expr.ToString();
        return text.Contains("Regex", StringComparison.OrdinalIgnoreCase)
            || text.Contains("Shader", StringComparison.OrdinalIgnoreCase)
            || text.Contains("Script", StringComparison.OrdinalIgnoreCase)
            || text.Contains("Template", StringComparison.OrdinalIgnoreCase)
            || text.Contains("Grammar", StringComparison.OrdinalIgnoreCase)
            || text.Contains("Compiler", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsInsideLinqLambda(SyntaxNode node)
    {
        foreach (var anc in node.Ancestors())
        {
            if (anc is LambdaExpressionSyntax lambda
                && lambda.Parent is ArgumentSyntax arg
                && arg.Parent?.Parent is InvocationExpressionSyntax inv
                && inv.Expression is MemberAccessExpressionSyntax ma
                && ma.Name.Identifier.Text is "Where" or "Select" or "SelectMany" or "OrderBy" or "OrderByDescending" or "GroupBy" or "Any" or "All" or "Count" or "First" or "FirstOrDefault")
            {
                return true;
            }
            if (anc is MethodDeclarationSyntax) break;
        }
        return false;
    }

    private static bool IsInsideCacheFactoryCall(SyntaxNode node) =>
        node.Ancestors().Take(6).OfType<InvocationExpressionSyntax>().Any(inv =>
            inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text is "GetOrAdd" or "AddOrUpdate" or "GetOrCreate" or "GetOrCreateAsync" or "GetValue");

    private bool IsKnownInMemoryCollectionExpr(ExpressionSyntax expr)
    {
        var cur = SyntaxNodeHelpers.UnwrapParens(expr);
        if (cur is ArrayCreationExpressionSyntax or ImplicitArrayCreationExpressionSyntax or CollectionExpressionSyntax)
        {
            return true;
        }
        if (cur is ObjectCreationExpressionSyntax oc
            && SyntaxNodeHelpers.GetSimpleTypeName(oc.Type) is "List" or "HashSet" or "Array")
        {
            return true;
        }
        if (cur is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text is "ToList" or "ToArray" or "ToHashSet")
        {
            return true;
        }
        if (SyntaxNodeHelpers.TryGetSimpleIdentifier(cur, out var id) && IsKnownLinearList(id))
        {
            return true;
        }
        return false;
    }

    private static bool IsPlainLiteralRegexPattern(string pattern)
    {
        if (pattern.Length == 0 || pattern.Length > 64) return false;
        foreach (var ch in pattern)
        {
            if (ch is '\\' or '.' or '*' or '+' or '?' or '[' or ']' or '(' or ')' or '{' or '}' or '^' or '$' or '|')
            {
                return false;
            }
        }
        return true;
    }
}
