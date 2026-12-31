using System.Collections.Frozen;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Waves 8 &amp; 9 advanced .NET rules (crypto, GC, concurrency, formatting, async safety):
///   1. cs-crypto-resource-without-dispose          (mined from SqlClient@458b774)
///   2. cs-hash-create-instead-of-static-hashdata   (SHA256/SHA512/MD5.Create -> HashData)
///   3. cs-enumerable-empty-materialize             (Enumerable.Empty&lt;T&gt;().ToArray()/ToList())
///   4. cs-string-format-tostring-arg               (string.Format(..., x.ToString()))
///   5. cs-async-void-non-event-handler             (async void outside event handlers)
///   6. cs-gc-collect-in-prod                       (GC.Collect() in production paths)
///   7. cs-new-thread-in-loop                       (new Thread(...) inside a loop)
///   8. cs-enum-tostring-tolower-alloc              (x.ToString().ToLower*()/ToUpper*() in loop)
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private static readonly FrozenSet<string> CryptoDisposableNewTypes = FrozenSet.ToFrozenSet(
        [
            "X509Chain",
            "HMACSHA256",
            "HMACSHA512",
            "HMACSHA1",
            "HMACSHA384",
            "Rfc2898DeriveBytes",
        ],
        StringComparer.Ordinal);

    private static readonly FrozenSet<string> CryptoDisposableFactoryTypes = FrozenSet.ToFrozenSet(
        [
            "SHA256",
            "SHA512",
            "SHA384",
            "SHA1",
            "MD5",
            "Aes",
            "RSA",
            "ECDsa",
            "ECDiffieHellman",
            "RandomNumberGenerator",
        ],
        StringComparer.Ordinal);

    private static readonly FrozenSet<string> OneShotHashFactoryTypes = FrozenSet.ToFrozenSet(
        ["SHA256", "SHA512", "SHA384", "SHA1", "MD5"],
        StringComparer.Ordinal);

    private void CheckAdvancedMethodDeclaration(MethodDeclarationSyntax node)
    {
        // Rule 5: async void on non-event-handler methods
        if (!node.Modifiers.Any(SyntaxKind.AsyncKeyword)) return;
        if (node.ReturnType is not PredefinedTypeSyntax pt || !pt.Keyword.IsKind(SyntaxKind.VoidKeyword)) return;
        if (node.Modifiers.Any(SyntaxKind.OverrideKeyword)) return;

        var mName = node.Identifier.Text;
        if ((mName.Contains("SafeFireAndForget", StringComparison.OrdinalIgnoreCase)
                || mName.Contains("FireAndForgetSafe", StringComparison.OrdinalIgnoreCase))
            && node.Body != null
            && node.Body.DescendantNodes().OfType<TryStatementSyntax>().Any())
        {
            return;
        }
        if (LooksLikeEventHandlerMethod(mName, node.ParameterList)) return;

        _methodStack.Push(new MethodContext { Name = mName, IsAsync = true });
        Add(
            rule: "cs-async-void-non-event-handler",
            severity: "high",
            score: 86,
            node: node.ReturnType,
            message: $"`async void {mName}(...)` cannot be awaited and crashes the process on unhandled exceptions.",
            fix: "Return `Task` (or `ValueTask`) instead of `void` unless the signature is strictly required by a UI event handler."
        );
        _methodStack.Pop();
    }

    private void CheckAdvancedMethodBody(SyntaxNode body, MethodContext ctx)
    {
        CheckCryptoResourceWithoutDispose(body, ctx);
        CheckHashCreateInsteadOfStaticHashData(body);
    }

    private void CheckAdvancedObjectCreation(ObjectCreationExpressionSyntax node, string simpleType)
    {
        // Rule 7: new Thread(...) inside a loop
        if (_loopDepth > 0 && simpleType == "Thread")
        {
            Add(
                rule: "cs-new-thread-in-loop",
                severity: "critical",
                score: 92,
                node: node,
                message: "Spawning `new Thread(...)` inside a loop creates unbounded OS threads (~1 MB stack each + kernel creation cost).",
                fix: "Use `Task.Run`, `Parallel.ForEachAsync`, or a bounded `Channel<T>` worker pool instead of spawning threads per iteration."
            );
        }
    }

    private void CheckAdvancedInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Rule 3: Enumerable.Empty<T>().ToArray() / .ToList()
        if (methodName is "ToArray" or "ToList"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax emptyInv
            && emptyInv.ArgumentList.Arguments.Count == 0
            && emptyInv.Expression is MemberAccessExpressionSyntax emptyMa
            && emptyMa.Name.Identifier.Text == "Empty"
            && emptyMa.Expression.ToString() is "Enumerable" or "System.Linq.Enumerable")
        {
            Add(
                rule: "cs-enumerable-empty-materialize",
                severity: "medium",
                score: 72,
                node: node,
                message: $"Calling `Enumerable.Empty<T>().{methodName}()` unnecessarily allocates/enumerates an empty iterator.",
                fix: methodName == "ToArray"
                    ? "Use `Array.Empty<T>()` (or `[]`) directly with zero allocations."
                    : "Use `new List<T>()` (or `[]`) directly."
            );
        }

        // Rule 4: string.Format(fmt, ..., x.ToString(), ...)
        if (methodName == "Format"
            && SyntaxNodeHelpers.IsStringReceiver(ma.Expression)
            && node.ArgumentList.Arguments.Count >= 2)
        {
            // Determine index of first format argument (skip IFormatProvider if 1st arg is CultureInfo/provider)
            var firstArgExpr = node.ArgumentList.Arguments[0].Expression;
            var formatArgStart = firstArgExpr is LiteralExpressionSyntax or InterpolatedStringExpressionSyntax ? 1 : 2;
            for (var i = formatArgStart; i < node.ArgumentList.Arguments.Count; i++)
            {
                var argExpr = node.ArgumentList.Arguments[i].Expression;
                if (argExpr is InvocationExpressionSyntax toStrInv
                    && toStrInv.ArgumentList.Arguments.Count == 0
                    && toStrInv.Expression is MemberAccessExpressionSyntax toStrMa
                    && toStrMa.Name.Identifier.Text == "ToString")
                {
                    Add(
                        rule: "cs-string-format-tostring-arg",
                        severity: _loopDepth > 0 ? "high" : "medium",
                        score: _loopDepth > 0 ? 78 : 64,
                        node: toStrInv,
                        message: "Calling `.ToString()` on an argument passed to `string.Format(...)` allocates an extra intermediate string.",
                        fix: "Pass the value directly (or use an interpolated string / `ISpanFormattable` format specifier)."
                    );
                    break;
                }
            }
        }

        // Rule 6: GC.Collect(...) in production code (excluding explicit memory-trimming/disposal/low-memory handlers)
        if (methodName == "Collect"
            && ma.Expression.ToString() is "GC" or "System.GC"
            && !IsAllowedGcCollectContext())
        {
            Add(
                rule: "cs-gc-collect-in-prod",
                severity: "high",
                score: 84,
                node: node,
                message: "Explicit `GC.Collect(...)` triggers a stop-the-world pause and disrupts the CLR GC's self-tuning generation budgets.",
                fix: "Remove explicit `GC.Collect()` calls and instead reduce allocations or dispose unmanaged resources deterministically."
            );
        }

        // Rule 8: x.ToString().ToLower() / .ToLowerInvariant() / .ToUpper() / .ToUpperInvariant() inside a loop
        if (_loopDepth > 0
            && methodName is "ToLower" or "ToLowerInvariant" or "ToUpper" or "ToUpperInvariant"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax toStrCall
            && toStrCall.ArgumentList.Arguments.Count == 0
            && toStrCall.Expression is MemberAccessExpressionSyntax toStrCallMa
            && toStrCallMa.Name.Identifier.Text == "ToString")
        {
            Add(
                rule: "cs-enum-tostring-tolower-alloc",
                severity: "medium",
                score: 74,
                node: node,
                message: $"Chaining `.ToString().{methodName}()` inside a loop allocates two transient strings on every iteration.",
                fix: "Cache normalized string mappings in a `static` lookup/switch, or compare with `StringComparison.OrdinalIgnoreCase`."
            );
        }
    }

    private void CheckCryptoResourceWithoutDispose(SyntaxNode body, MethodContext ctx)
    {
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

            var declaredTypeName = SyntaxNodeHelpers.GetSimpleTypeName(localDecl.Declaration.Type);

            foreach (var v in localDecl.Declaration.Variables)
            {
                if (v.Initializer?.Value is null) continue;
                var init = SyntaxNodeHelpers.UnwrapParens(v.Initializer.Value);
                string? cryptoType = null;

                if (init is ObjectCreationExpressionSyntax oc)
                {
                    var t = SyntaxNodeHelpers.GetSimpleTypeName(oc.Type);
                    if (CryptoDisposableNewTypes.Contains(t)) cryptoType = t;
                }
                else if (init is ImplicitObjectCreationExpressionSyntax && CryptoDisposableNewTypes.Contains(declaredTypeName))
                {
                    cryptoType = declaredTypeName;
                }
                else if (init is InvocationExpressionSyntax inv
                    && inv.Expression is MemberAccessExpressionSyntax invMa
                    && invMa.Name.Identifier.Text == "Create"
                    && SyntaxNodeHelpers.TryGetSimpleIdentifier(invMa.Expression, out var factoryType)
                    && CryptoDisposableFactoryTypes.Contains(factoryType))
                {
                    cryptoType = factoryType;
                }

                if (cryptoType == null) continue;

                var varName = v.Identifier.Text;
                if (GdiVarEscapesOrDisposed(varName, body, ctx, localNames)) continue;

                Add(
                    rule: "cs-crypto-resource-without-dispose",
                    severity: "critical",
                    score: 90,
                    node: localDecl,
                    message: $"Cryptographic resource `{varName}` (`{cryptoType}`) is not wrapped in `using` or disposed, leaking native OS CryptoAPI/OpenSSL handles.",
                    fix: $"Declare `using var {varName} = ...` (or use one-shot static methods like `{cryptoType}.HashData(...)` when hashing a single buffer)."
                );
            }
        }
    }

    private void CheckHashCreateInsteadOfStaticHashData(SyntaxNode body)
    {
        foreach (var localDecl in body.DescendantNodes().OfType<LocalDeclarationStatementSyntax>())
        {
            if (IsCold(localDecl)) continue;
            foreach (var v in localDecl.Declaration.Variables)
            {
                if (v.Initializer?.Value is null) continue;
                var init = SyntaxNodeHelpers.UnwrapParens(v.Initializer.Value);
                if (init is not InvocationExpressionSyntax createInv
                    || createInv.ArgumentList.Arguments.Count != 0
                    || createInv.Expression is not MemberAccessExpressionSyntax createMa
                    || createMa.Name.Identifier.Text != "Create"
                    || !SyntaxNodeHelpers.TryGetSimpleIdentifier(createMa.Expression, out var algo)
                    || !OneShotHashFactoryTypes.Contains(algo))
                {
                    continue;
                }

                var varName = v.Identifier.Text;
                var scope = localDecl.Parent as BlockSyntax ?? body;
                var refs = scope.DescendantNodes().OfType<IdentifierNameSyntax>()
                    .Where(id => id.Identifier.Text == varName && id.SpanStart > v.Span.End)
                    .ToList();

                // Only flag when used ONCE for ComputeHash(singleBuf) (not TransformBlock / multi-chunk / Stream)
                if (refs.Count != 1) continue;
                var onlyRef = refs[0];
                if (onlyRef.Parent is MemberAccessExpressionSyntax useMa
                    && useMa.Expression == onlyRef
                    && useMa.Name.Identifier.Text == "ComputeHash"
                    && useMa.Parent is InvocationExpressionSyntax hashInv
                    && hashInv.ArgumentList.Arguments.Count == 1
                    && !LooksLikeIoStreamReceiver(hashInv.ArgumentList.Arguments[0].Expression))
                {
                    Add(
                        rule: "cs-hash-create-instead-of-static-hashdata",
                        severity: _loopDepth > 0 ? "high" : "medium",
                        score: _loopDepth > 0 ? 82 : 68,
                        node: localDecl,
                        message: $"Allocating `{algo}.Create()` solely for a single `ComputeHash(...)` allocates a native hash handle and disposable wrapper.",
                        fix: $"Use one-shot `{algo}.HashData(bytes)` (zero handle allocation, 3–5x faster on .NET 5+)."
                    );
                }
            }
        }
    }

    private static bool LooksLikeEventHandlerMethod(string methodName, ParameterListSyntax parameters)
    {
        if (parameters.Parameters.Count == 2)
        {
            var p0Type = parameters.Parameters[0].Type?.ToString().TrimEnd('?') ?? string.Empty;
            var p1Type = parameters.Parameters[1].Type?.ToString().TrimEnd('?') ?? string.Empty;
            if ((p0Type is "object" or "Object" or "System.Object")
                || p1Type.EndsWith("EventArgs", StringComparison.Ordinal)
                || p1Type.EndsWith("Args", StringComparison.Ordinal))
            {
                return true;
            }
        }

        // ICommand.Execute(object? parameter) in WPF/MAUI/WinUI has a fixed void interface contract
        if (methodName == "Execute" && parameters.Parameters.Count == 1)
        {
            var p0Type = parameters.Parameters[0].Type?.ToString().TrimEnd('?') ?? string.Empty;
            if (p0Type is "object" or "Object" or "System.Object") return true;
        }

        return methodName.Contains('_', StringComparison.Ordinal)
            || methodName.StartsWith("On", StringComparison.Ordinal)
            || methodName.EndsWith("Click", StringComparison.Ordinal)
            || methodName.EndsWith("Clicked", StringComparison.Ordinal)
            || methodName.EndsWith("Changed", StringComparison.Ordinal)
            || methodName.EndsWith("Loaded", StringComparison.Ordinal)
            || methodName.EndsWith("Unloaded", StringComparison.Ordinal)
            || methodName.EndsWith("Closing", StringComparison.Ordinal)
            || methodName.EndsWith("Closed", StringComparison.Ordinal)
            || methodName.EndsWith("Handler", StringComparison.Ordinal)
            || methodName.EndsWith("Callback", StringComparison.Ordinal);
    }

    private bool IsAllowedGcCollectContext()
    {
        if (_methodStack.Count > 0)
        {
            var m = _methodStack.Peek().Name;
            if (m.Contains("Dispose", StringComparison.OrdinalIgnoreCase)
                || m.Contains("Trim", StringComparison.OrdinalIgnoreCase)
                || m.Contains("Compact", StringComparison.OrdinalIgnoreCase)
                || m.Contains("Memory", StringComparison.OrdinalIgnoreCase)
                || m.Contains("Collect", StringComparison.OrdinalIgnoreCase)
                || m.Contains("Flush", StringComparison.OrdinalIgnoreCase)
                || m.Contains("Cleanup", StringComparison.OrdinalIgnoreCase)
                || m.Contains("Unload", StringComparison.OrdinalIgnoreCase)
                || m.Contains("Reload", StringComparison.OrdinalIgnoreCase)
                || m.Contains("GC", StringComparison.Ordinal)
                || m.EndsWith("Gc", StringComparison.Ordinal))
            {
                return true;
            }
        }
        if (_typeStack.Count > 0)
        {
            var t = _typeStack.Peek();
            if (t.Contains("Memory", StringComparison.OrdinalIgnoreCase)
                || t.Contains("GC", StringComparison.Ordinal)
                || t.Contains("Diagnostic", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }
}
