using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Allocation-minimized structural Roslyn syntax helpers shared across all Roslyn rule passes.
/// Prefer token/identifier comparisons over `SyntaxNode.ToString()` on hot visitor paths.
/// </summary>
internal static class SyntaxNodeHelpers
{
    public static int LineOf(SyntaxNode node) =>
        node.GetLocation().GetLineSpan().StartLinePosition.Line + 1;

    public static ExpressionSyntax UnwrapParens(ExpressionSyntax expr)
    {
        while (expr is ParenthesizedExpressionSyntax paren)
        {
            expr = paren.Expression;
        }
        return expr;
    }

    public static bool TryGetSimpleIdentifier(ExpressionSyntax? expr, out string name)
    {
        if (expr is IdentifierNameSyntax id)
        {
            name = id.Identifier.Text;
            return true;
        }
        name = string.Empty;
        return false;
    }

    public static string GetSimpleTypeName(TypeSyntax type) => type switch
    {
        IdentifierNameSyntax id => id.Identifier.Text,
        GenericNameSyntax gn => gn.Identifier.Text,
        QualifiedNameSyntax qn => GetSimpleTypeName(qn.Right),
        AliasQualifiedNameSyntax aqn => GetSimpleTypeName(aqn.Name),
        NullableTypeSyntax nt => GetSimpleTypeName(nt.ElementType),
        PredefinedTypeSyntax pt => pt.Keyword.Text,
        _ => type.ToString(),
    };

    public static bool IsPredefinedOrNamedType(ExpressionSyntax expr, string shortName, string fullNamespace)
    {
        if (expr is PredefinedTypeSyntax pt)
        {
            return pt.Keyword.Text.Equals(shortName, StringComparison.Ordinal);
        }
        if (expr is IdentifierNameSyntax id)
        {
            return id.Identifier.Text.Equals(shortName, StringComparison.Ordinal);
        }
        if (expr is MemberAccessExpressionSyntax ma && ma.Name.Identifier.Text.Equals(shortName, StringComparison.Ordinal))
        {
            return ma.Expression.ToString().Equals(fullNamespace, StringComparison.Ordinal);
        }
        return false;
    }

    public static bool IsStringReceiver(ExpressionSyntax expr) =>
        (expr is PredefinedTypeSyntax pt && pt.Keyword.IsKind(SyntaxKind.StringKeyword))
        || (expr is IdentifierNameSyntax id && id.Identifier.Text is "String" or "string")
        || (expr is MemberAccessExpressionSyntax ma && ma.Name.Identifier.Text == "String" && ma.Expression is IdentifierNameSyntax ns && ns.Identifier.Text == "System");

    public static bool IsRegexStaticReceiver(ExpressionSyntax expr) =>
        (expr is IdentifierNameSyntax id && id.Identifier.Text == "Regex")
        || (expr is MemberAccessExpressionSyntax ma && ma.Name.Identifier.Text == "Regex" && ma.Expression.ToString() == "System.Text.RegularExpressions");

    public static bool IsEnumStaticReceiver(ExpressionSyntax expr) =>
        (expr is IdentifierNameSyntax id && id.Identifier.Text == "Enum")
        || (expr is MemberAccessExpressionSyntax ma && ma.Name.Identifier.Text == "Enum" && ma.Expression is IdentifierNameSyntax ns && ns.Identifier.Text == "System");

    public static bool IsFileStaticReceiver(ExpressionSyntax expr) =>
        (expr is IdentifierNameSyntax id && id.Identifier.Text == "File")
        || (expr is MemberAccessExpressionSyntax ma && ma.Name.Identifier.Text == "File" && ma.Expression.ToString() == "System.IO");

    public static bool IsTaskStaticReceiver(ExpressionSyntax expr) =>
        (expr is IdentifierNameSyntax id && id.Identifier.Text == "Task")
        || (expr is MemberAccessExpressionSyntax ma && ma.Name.Identifier.Text == "Task" && ma.Expression.ToString() == "System.Threading.Tasks");

    public static bool IsDateTimeStaticReceiver(ExpressionSyntax expr) =>
        (expr is IdentifierNameSyntax id && id.Identifier.Text is "DateTime" or "DateTimeOffset")
        || (expr is MemberAccessExpressionSyntax ma && ma.Name.Identifier.Text is "DateTime" or "DateTimeOffset" && ma.Expression is IdentifierNameSyntax ns && ns.Identifier.Text == "System");

    public static bool IsEncodingPropertyReceiver(ExpressionSyntax expr) =>
        expr is MemberAccessExpressionSyntax ma
        && ((ma.Expression is IdentifierNameSyntax id && id.Identifier.Text == "Encoding")
            || (ma.Expression is MemberAccessExpressionSyntax inner && inner.Name.Identifier.Text == "Encoding" && inner.Expression.ToString() == "System.Text"));

    public static bool IsSubstringCall(ExpressionSyntax expr) =>
        expr is InvocationExpressionSyntax inv
        && inv.Expression is MemberAccessExpressionSyntax ma
        && ma.Name.Identifier.Text == "Substring";

    public static bool ExpressionContainsIdentifier(SyntaxNode root, string text)
    {
        foreach (var token in root.DescendantTokens())
        {
            if (token.IsKind(SyntaxKind.IdentifierToken) && token.Text.Contains(text, StringComparison.Ordinal))
            {
                return true;
            }
        }
        return false;
    }

    public static bool IsInsideColdErrorOrThrowBlock(SyntaxNode node, string? currentMethodName)
    {
        if (currentMethodName != null
            && (currentMethodName.StartsWith("Throw", StringComparison.Ordinal)
                || currentMethodName.EndsWith("ErrorMessage", StringComparison.Ordinal)))
        {
            return true;
        }
        foreach (var anc in node.Ancestors())
        {
            if (anc is ThrowStatementSyntax or ThrowExpressionSyntax) return true;
            if (anc is ObjectCreationExpressionSyntax obj && GetSimpleTypeName(obj.Type).EndsWith("Exception", StringComparison.Ordinal))
            {
                return true;
            }
            if (anc is BlockSyntax block && block.Statements.Count > 0 && block.Statements[^1] is ThrowStatementSyntax)
            {
                return true;
            }
            if (anc is InvocationExpressionSyntax inv && inv.Expression is MemberAccessExpressionSyntax ma)
            {
                if (ma.Expression is IdentifierNameSyntax recvId && recvId.Identifier.Text is "Debug" or "Trace")
                {
                    if (recvId.Identifier.Text == "Trace" || ma.Name.Identifier.Text == "Assert")
                    {
                        return true;
                    }
                }
            }
            if (anc is MethodDeclarationSyntax or ConstructorDeclarationSyntax or LocalFunctionStatementSyntax)
            {
                break;
            }
        }
        return false;
    }

    public static bool IsInsideStaticFieldInitializer(SyntaxNode node)
    {
        foreach (var anc in node.Ancestors())
        {
            if (anc is FieldDeclarationSyntax field)
            {
                return field.Modifiers.Any(SyntaxKind.StaticKeyword);
            }
            if (anc is MethodDeclarationSyntax or ConstructorDeclarationSyntax or PropertyDeclarationSyntax)
            {
                break;
            }
        }
        return false;
    }

    public static bool IsSmallInlineCollection(ExpressionSyntax? expr, int maxCount = 8) => expr switch
    {
        CollectionExpressionSyntax ce => ce.Elements.Count <= maxCount,
        ArrayCreationExpressionSyntax ac => ac.Initializer != null && ac.Initializer.Expressions.Count <= maxCount,
        ImplicitArrayCreationExpressionSyntax iac => iac.Initializer.Expressions.Count <= maxCount,
        InitializerExpressionSyntax init => init.Expressions.Count <= maxCount,
        _ => false,
    };

    public static bool IsInsideLazyNullGuard(SyntaxNode node)
    {
        SyntaxNode cur = node;
        while (cur.Parent is MemberAccessExpressionSyntax or InvocationExpressionSyntax)
        {
            cur = cur.Parent;
        }
        if (cur.Parent is AssignmentExpressionSyntax assign && assign.IsKind(SyntaxKind.CoalesceAssignmentExpression))
        {
            return true;
        }
        if (cur.Parent is AssignmentExpressionSyntax simpleAssign && simpleAssign.Left is IdentifierNameSyntax lhs)
        {
            var varName = lhs.Identifier.Text;
            foreach (var anc in cur.Ancestors())
            {
                if (anc is MethodDeclarationSyntax or ConstructorDeclarationSyntax or AccessorDeclarationSyntax) break;
                if (anc is IfStatementSyntax ifStmt && ConditionChecksNullFor(ifStmt.Condition, varName))
                {
                    return true;
                }
            }
        }
        return false;
    }

    public static bool ConditionChecksNullFor(ExpressionSyntax cond, string varName)
    {
        foreach (var node in cond.DescendantNodesAndSelf())
        {
            if (node is BinaryExpressionSyntax bin && bin.IsKind(SyntaxKind.EqualsExpression))
            {
                if ((TryGetSimpleIdentifier(bin.Left, out var l) && l == varName && bin.Right.IsKind(SyntaxKind.NullLiteralExpression))
                    || (TryGetSimpleIdentifier(bin.Right, out var r) && r == varName && bin.Left.IsKind(SyntaxKind.NullLiteralExpression)))
                {
                    return true;
                }
            }
            else if (node is IsPatternExpressionSyntax isPat
                && TryGetSimpleIdentifier(isPat.Expression, out var target) && target == varName
                && isPat.Pattern is ConstantPatternSyntax { Expression: LiteralExpressionSyntax lit } && lit.IsKind(SyntaxKind.NullLiteralExpression))
            {
                return true;
            }
        }
        return false;
    }

    public static bool IsGuardedByIsCompleted(SyntaxNode node, string receiver)
    {
        foreach (var anc in node.Ancestors())
        {
            if (anc is MethodDeclarationSyntax or ConstructorDeclarationSyntax) break;

            if (anc is IfStatementSyntax ifStmt && ConditionChecksIsCompleted(ifStmt.Condition, receiver))
            {
                return true;
            }
            if (anc is ConditionalExpressionSyntax tern && ConditionChecksIsCompleted(tern.Condition, receiver))
            {
                return true;
            }
            if (anc is BlockSyntax block)
            {
                var stmt = node.AncestorsAndSelf().OfType<StatementSyntax>().FirstOrDefault(s => s.Parent == block);
                if (stmt != null)
                {
                    var idx = block.Statements.IndexOf(stmt);
                    for (var i = Math.Max(0, idx - 3); i < idx; i++)
                    {
                        if (block.Statements[i] is IfStatementSyntax prevIf && ConditionChecksIsCompleted(prevIf.Condition, receiver))
                        {
                            return true;
                        }
                    }
                }
            }
        }
        return false;
    }

    private static bool ConditionChecksIsCompleted(ExpressionSyntax cond, string receiver)
    {
        foreach (var ma in cond.DescendantNodesAndSelf().OfType<MemberAccessExpressionSyntax>())
        {
            var name = ma.Name.Identifier.Text;
            if (name is "RanToCompletion") return true;
            if (name is "IsCompleted" or "IsCompletedSuccessfully"
                && (ma.Expression.ToString().Equals(receiver, StringComparison.Ordinal)
                    || cond.Parent is ConditionalExpressionSyntax))
            {
                return true;
            }
        }
        // C# property pattern matching: `if (_referenceTask is { IsCompletedSuccessfully: true } referenceTask)`
        foreach (var rp in cond.DescendantNodesAndSelf().OfType<RecursivePatternSyntax>())
        {
            if (rp.Designation is SingleVariableDesignationSyntax svd
                && svd.Identifier.Text.Equals(receiver, StringComparison.Ordinal)
                && rp.PropertyPatternClause != null
                && rp.PropertyPatternClause.Subpatterns.Any(sp =>
                    sp.NameColon?.Name.Identifier.Text is "IsCompleted" or "IsCompletedSuccessfully"
                    || sp.ExpressionColon?.Expression is IdentifierNameSyntax { Identifier.Text: "IsCompleted" or "IsCompletedSuccessfully" }))
            {
                return true;
            }
        }
        return false;
    }

    public static ExpressionSyntax UnwrapConfigureAwait(ExpressionSyntax expr)
    {
        if (expr is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text == "ConfigureAwait")
        {
            return ma.Expression;
        }
        return expr;
    }

    public static bool IsConcurrentDictType(string t)
    {
        var clean = t.TrimEnd('?');
        return clean.StartsWith("ConcurrentDictionary<", StringComparison.Ordinal)
            || clean.Contains(".ConcurrentDictionary<", StringComparison.Ordinal);
    }

    public static bool IsStringBuilderType(string t)
    {
        var clean = t.TrimEnd('?');
        return clean is "StringBuilder" or "System.Text.StringBuilder" or "IndentedStringBuilder" or "ValueStringBuilder";
    }

    public static bool IsLinearListType(string t)
    {
        var clean = t.TrimEnd('?');
        return clean.StartsWith("List<", StringComparison.Ordinal)
            || clean.StartsWith("IList<", StringComparison.Ordinal)
            || clean.StartsWith("IReadOnlyList<", StringComparison.Ordinal)
            || clean.EndsWith("[]", StringComparison.Ordinal);
    }

    public static bool IsDictionaryType(string t)
    {
        var clean = t.TrimEnd('?');
        return clean.StartsWith("Dictionary<", StringComparison.Ordinal)
            || clean.StartsWith("IDictionary<", StringComparison.Ordinal)
            || clean.StartsWith("IReadOnlyDictionary<", StringComparison.Ordinal)
            || clean.StartsWith("ConcurrentDictionary<", StringComparison.Ordinal)
            || clean.StartsWith("FrozenDictionary<", StringComparison.Ordinal);
    }

    public static bool IsDbContextType(string t)
    {
        var clean = t.TrimEnd('?');
        return clean.EndsWith("DbContext", StringComparison.Ordinal)
            || clean.StartsWith("DbSet<", StringComparison.Ordinal)
            || clean.StartsWith("IQueryable<", StringComparison.Ordinal)
            || clean.Contains("DbContextFactory", StringComparison.Ordinal);
    }
}
