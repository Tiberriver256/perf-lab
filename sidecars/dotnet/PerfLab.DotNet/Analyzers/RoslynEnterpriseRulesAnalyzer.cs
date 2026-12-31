using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Wave 4 enterprise .NET Core, Dapper, EF Core, serialization &amp; concurrency rules
/// mined from abp, bitwarden-server, elsa-core, marten, wolverine, and Hangfire:
///   1. cs-dapper-query-then-single
///   2. cs-new-cultureinfo-allocation
///   3. cs-thread-sleep-in-async
///   4. cs-regex-compiled-in-method
///   5. cs-json-document-without-dispose
///   6. cs-httpclient-readasstring-then-deserialize
///   7. cs-activator-createinstance-in-loop
///   8. cs-ef-tolist-before-count-or-any
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private void CheckEnterpriseMethodBody(SyntaxNode body, MethodContext ctx)
    {
        CheckJsonDocumentWithoutDispose(body, ctx);
        CheckHttpClientReadAsStringThenDeserialize(body);
        CheckEfToListAsyncLocalThenScalar(body);
    }

    private void CheckEnterpriseObjectCreation(ObjectCreationExpressionSyntax node, string simpleType)
    {
        // Rule 2: new CultureInfo(name) / new CultureInfo(name, false) in loop or passed inline to formatting/parsing
        if (simpleType == "CultureInfo" && node.ArgumentList != null && node.ArgumentList.Arguments.Count is 1 or 2)
        {
            var args = node.ArgumentList.Arguments;
            var secondArgDisablesUserOverride = args.Count == 1
                || (args[1].Expression is LiteralExpressionSyntax lit && lit.IsKind(SyntaxKind.FalseLiteralExpression));

            if (secondArgDisablesUserOverride)
            {
                var passedDirectlyToFormatter = node.Parent is ArgumentSyntax arg
                    && arg.Parent?.Parent is InvocationExpressionSyntax inv
                    && inv.Expression is MemberAccessExpressionSyntax ma
                    && ma.Name.Identifier.Text is "ToString" or "Format" or "Parse" or "TryParse" or "Compare" or "CompareTo" or "ToLower" or "ToUpper";

                if ((_loopDepth > 0 || passedDirectlyToFormatter) && !IsMutatedCultureLocal(node))
                {
                    Add(
                        rule: "cs-new-cultureinfo-allocation",
                        severity: _loopDepth > 0 ? "high" : "medium",
                        score: _loopDepth > 0 ? 80 : 68,
                        node: node,
                        message: "Allocating `new CultureInfo(...)` constructs a fresh mutable culture instance on every call.",
                        fix: "Use `CultureInfo.GetCultureInfo(...)` which returns a cached read-only instance with zero allocations."
                    );
                }
            }
        }

        // Rule 4: new Regex(..., RegexOptions.Compiled) inside a non-static method body
        if (simpleType == "Regex"
            && _loopDepth == 0 // _loopDepth > 0 is already reported as critical cs-regex-new-in-loop
            && _methodStack.Count > 0
            && node.ArgumentList != null
            && node.ArgumentList.Arguments.Count >= 2
            && HasRegexOptionsCompiled(node.ArgumentList))
        {
            var methodName = _methodStack.Peek().Name;
            var isStaticCtorOrFactory = methodName is ".cctor" or ".ctor"
                || IsAssignedToStaticOrCache(node);

            if (!isStaticCtorOrFactory)
            {
                Add(
                    rule: "cs-regex-compiled-in-method",
                    severity: "high",
                    score: 86,
                    node: node,
                    message: "Creating `new Regex(..., RegexOptions.Compiled)` inside a method emits and JIT-compiles IL on every invocation.",
                    fix: "Hoist to a `static readonly Regex` field, use `[GeneratedRegex]` (source generator), or cache in a `ConcurrentDictionary`."
                );
            }
        }
    }

    private void CheckEnterpriseInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Rule 1: Dapper Query<T>(...).FirstOrDefault() / SingleOrDefault() / multi.Read<T>().SingleOrDefault()
        if (FileHasDapperUsing
            && methodName is "First" or "FirstOrDefault" or "Single" or "SingleOrDefault"
            && node.ArgumentList.Arguments.Count == 0)
        {
            var innerExpr = SyntaxNodeHelpers.UnwrapParens(ma.Expression);
            if (innerExpr is AwaitExpressionSyntax awaitExpr)
            {
                innerExpr = SyntaxNodeHelpers.UnwrapParens(awaitExpr.Expression);
            }

            if (innerExpr is InvocationExpressionSyntax dapperInv
                && dapperInv.Expression is MemberAccessExpressionSyntax dapperMa)
            {
                var dapperMethod = dapperMa.Name.Identifier.Text;
                var isDapperMultiRow = dapperMethod is "Query" or "QueryAsync" or "Read" or "ReadAsync";
                if (isDapperMultiRow && !FirstArgIsLambda(dapperInv))
                {
                    var suggested = dapperMethod switch
                    {
                        "Query" => $"Query{methodName}",
                        "QueryAsync" => $"Query{methodName}Async",
                        "Read" => $"Read{methodName}",
                        "ReadAsync" => $"Read{methodName}Async",
                        _ => $"Query{methodName}",
                    };
                    Add(
                        rule: "cs-dapper-query-then-single",
                        severity: "high",
                        score: 82,
                        node: node,
                        message: $"Calling Dapper `.{dapperMethod}(...).{methodName}()` buffers all rows into a `List<T>` just to take one element.",
                        fix: $"Use Dapper's `.{suggested}(...)` directly to avoid intermediate list allocation and extra row reads."
                    );
                }
            }
        }

        // Rule 3: Thread.Sleep(...) directly inside an async method
        if (methodName == "Sleep"
            && _methodStack.Count > 0
            && _methodStack.Peek().IsAsync
            && !IsInsideNonAsyncNestedFunction(node)
            && ma.Expression.ToString() is "Thread" or "System.Threading.Thread")
        {
            Add(
                rule: "cs-thread-sleep-in-async",
                severity: "critical",
                score: 92,
                node: node,
                message: "Calling `Thread.Sleep(...)` inside an `async` method blocks a thread-pool worker synchronously.",
                fix: "Use `await Task.Delay(..., cancellationToken)` so the thread is returned to the pool while waiting."
            );
        }

        // Rule 7: Activator.CreateInstance(...) inside a loop
        if (_loopDepth > 0
            && methodName == "CreateInstance"
            && ma.Expression.ToString() is "Activator" or "System.Activator"
            && !IsInsideStartupOrMetadataBuilder()
            && !SyntaxNodeHelpers.IsInsideLazyNullGuard(node))
        {
            Add(
                rule: "cs-activator-createinstance-in-loop",
                severity: "high",
                score: 82,
                node: node,
                message: "Calling `Activator.CreateInstance(...)` inside a loop performs reflection constructor resolution and boxing on every iteration.",
                fix: "Cache a compiled factory delegate (`Func<T>` via `Expression.New` or `ObjectFactory`) outside the loop."
            );
        }

        // Rule 8 (inline form): (await query.ToListAsync(...)).Any() / .FirstOrDefault() / .Count()
        if (methodName is "Any" or "Count" or "First" or "FirstOrDefault" or "Single" or "SingleOrDefault"
            && node.ArgumentList.Arguments.Count <= 1)
        {
            var inner = SyntaxNodeHelpers.UnwrapParens(ma.Expression);
            if (inner is AwaitExpressionSyntax awaitExpr
                && IsToListOrArrayAsyncCall(awaitExpr.Expression, out var matName))
            {
                Add(
                    rule: "cs-ef-tolist-before-count-or-any",
                    severity: "critical",
                    score: 92,
                    node: node,
                    message: $"Calling `.{matName}()` and immediately invoking `.{methodName}()` pulls all rows across the network into memory.",
                    fix: $"Translate directly in SQL with `.{methodName}Async(...)` instead of materializing with `.{matName}()`."
                );
            }
        }
    }

    private void CheckEnterpriseMemberAccess(MemberAccessExpressionSyntax node, string memberName)
    {
        // Rule 8 (property form): (await query.ToListAsync(...)).Count / .Length
        if (memberName is "Count" or "Length")
        {
            var inner = SyntaxNodeHelpers.UnwrapParens(node.Expression);
            if (inner is AwaitExpressionSyntax awaitExpr
                && IsToListOrArrayAsyncCall(awaitExpr.Expression, out var matName))
            {
                Add(
                    rule: "cs-ef-tolist-before-count-or-any",
                    severity: "critical",
                    score: 92,
                    node: node,
                    message: $"Materializing via `.{matName}()` only to read `.{memberName}` transfers every row and column across the network.",
                    fix: "Use `.CountAsync(...)` (or `.AnyAsync(...)` for emptiness checks) so the database computes the count."
                );
            }
        }
    }

    private void CheckJsonDocumentWithoutDispose(SyntaxNode body, MethodContext ctx)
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

            foreach (var v in localDecl.Declaration.Variables)
            {
                if (v.Initializer?.Value is null) continue;
                var init = SyntaxNodeHelpers.UnwrapParens(v.Initializer.Value);
                if (init is AwaitExpressionSyntax awaitInit) init = SyntaxNodeHelpers.UnwrapParens(awaitInit.Expression);

                if (init is not InvocationExpressionSyntax inv
                    || inv.Expression is not MemberAccessExpressionSyntax ma
                    || ma.Name.Identifier.Text is not ("Parse" or "ParseAsync" or "ParseValue")
                    || ma.Expression.ToString() is not ("JsonDocument" or "System.Text.Json.JsonDocument"))
                {
                    continue;
                }

                var varName = v.Identifier.Text;
                if (IsCold(localDecl)) continue;
                if (IsStoredInFieldOrReturned(inv, body, ctx, localNames)) continue;

                // Check if disposed explicitly or transferred via ownership
                var isDisposed = body.DescendantNodes().OfType<InvocationExpressionSyntax>().Any(call =>
                    call.Expression is MemberAccessExpressionSyntax cma
                    && cma.Name.Identifier.Text is "Dispose" or "DisposeAsync"
                    && SyntaxNodeHelpers.TryGetSimpleIdentifier(cma.Expression, out var recv)
                    && recv == varName)
                    || body.DescendantNodes().OfType<ConditionalAccessExpressionSyntax>().Any(ca =>
                        SyntaxNodeHelpers.TryGetSimpleIdentifier(ca.Expression, out var recv)
                        && recv == varName
                        && ca.WhenNotNull is InvocationExpressionSyntax { Expression: MemberBindingExpressionSyntax { Name.Identifier.Text: "Dispose" or "DisposeAsync" } });

                var passedAsArg = body.DescendantNodes().OfType<ArgumentSyntax>().Any(a =>
                    SyntaxNodeHelpers.TryGetSimpleIdentifier(a.Expression, out var argId) && argId == varName);

                if (!isDisposed && !passedAsArg)
                {
                    Add(
                        rule: "cs-json-document-without-dispose",
                        severity: "high",
                        score: 84,
                        node: localDecl,
                        message: $"`JsonDocument` `{varName}` created via `{ma.Name.Identifier.Text}(...)` is not wrapped in `using` or disposed, leaking pooled `ArrayPool<byte>` buffers.",
                        fix: $"Declare `using var {varName} = ...` so `JsonDocument.Dispose()` returns its rented buffer to `ArrayPool<byte>`."
                    );
                }
            }
        }
    }

    private void CheckHttpClientReadAsStringThenDeserialize(SyntaxNode body)
    {
        foreach (var localDecl in body.DescendantNodes().OfType<LocalDeclarationStatementSyntax>())
        {
            if (IsCold(localDecl)) continue;
            foreach (var v in localDecl.Declaration.Variables)
            {
                if (v.Initializer?.Value is null) continue;
                var init = SyntaxNodeHelpers.UnwrapParens(v.Initializer.Value);
                if (init is not AwaitExpressionSyntax awaitInit) continue;
                var awaited = SyntaxNodeHelpers.UnwrapParens(awaitInit.Expression);
                if (awaited is InvocationExpressionSyntax cfgInv
                    && cfgInv.Expression is MemberAccessExpressionSyntax cfgMa
                    && cfgMa.Name.Identifier.Text == "ConfigureAwait")
                {
                    awaited = SyntaxNodeHelpers.UnwrapParens(cfgMa.Expression);
                }

                if (awaited is not InvocationExpressionSyntax readInv
                    || readInv.Expression is not MemberAccessExpressionSyntax readMa
                    || readMa.Name.Identifier.Text != "ReadAsStringAsync")
                {
                    continue;
                }

                var varName = v.Identifier.Text;
                // Find all identifier usages of varName in the enclosing block after the declaration
                var scope = localDecl.Parent as BlockSyntax ?? body;
                var refs = scope.DescendantNodes().OfType<IdentifierNameSyntax>()
                    .Where(id => id.Identifier.Text == varName && id.SpanStart > v.Span.End)
                    .ToList();

                if (refs.Count != 1) continue;
                var onlyRef = refs[0];

                if (onlyRef.Parent is ArgumentSyntax arg
                    && arg.Parent?.Parent is InvocationExpressionSyntax deserInv
                    && deserInv.Expression is MemberAccessExpressionSyntax deserMa
                    && deserMa.Name.Identifier.Text is "Deserialize" or "DeserializeObject" or "Parse"
                    && deserMa.Expression.ToString() is "JsonSerializer" or "System.Text.Json.JsonSerializer"
                        or "JsonConvert" or "Newtonsoft.Json.JsonConvert"
                        or "JsonDocument" or "System.Text.Json.JsonDocument")
                {
                    Add(
                        rule: "cs-httpclient-readasstring-then-deserialize",
                        severity: "high",
                        score: 80,
                        node: localDecl,
                        message: $"Reading HTTP content into UTF-16 string `{varName}` via `ReadAsStringAsync()` solely for `{deserMa.Name.Identifier.Text}()` allocates an entire intermediate string (potentially LOH).",
                        fix: "Stream UTF-8 directly via `content.ReadFromJsonAsync<T>()` or `await using var s = await content.ReadAsStreamAsync(); await JsonSerializer.DeserializeAsync<T>(s)`."
                    );
                }
            }
        }
    }

    private void CheckEfToListAsyncLocalThenScalar(SyntaxNode body)
    {
        foreach (var localDecl in body.DescendantNodes().OfType<LocalDeclarationStatementSyntax>())
        {
            if (IsCold(localDecl)) continue;
            foreach (var v in localDecl.Declaration.Variables)
            {
                if (v.Initializer?.Value is null) continue;
                var init = SyntaxNodeHelpers.UnwrapParens(v.Initializer.Value);
                if (init is not AwaitExpressionSyntax awaitInit) continue;
                if (!IsToListOrArrayAsyncCall(awaitInit.Expression, out var matName)) continue;

                var varName = v.Identifier.Text;
                var scope = localDecl.Parent as BlockSyntax ?? body;
                var refs = scope.DescendantNodes().OfType<IdentifierNameSyntax>()
                    .Where(id => id.Identifier.Text == varName && id.SpanStart > v.Span.End)
                    .ToList();

                if (refs.Count != 1) continue;
                var onlyRef = refs[0];

                if (onlyRef.Parent is MemberAccessExpressionSyntax useMa
                    && useMa.Expression == onlyRef
                    && useMa.Name.Identifier.Text is "Count" or "Length" or "Any")
                {
                    var opName = useMa.Name.Identifier.Text;
                    Add(
                        rule: "cs-ef-tolist-before-count-or-any",
                        severity: "critical",
                        score: 92,
                        node: localDecl,
                        message: $"Materializing `{varName}` via `.{matName}()` only to inspect `.{opName}` fetches every row and column from the database.",
                        fix: $"Replace `.{matName}()` + `.{opName}` with `.CountAsync()` or `.AnyAsync()` so SQL evaluates the scalar directly."
                    );
                }
            }
        }
    }

    private static bool IsToListOrArrayAsyncCall(ExpressionSyntax expr, out string methodName)
    {
        var cur = SyntaxNodeHelpers.UnwrapParens(expr);
        if (cur is InvocationExpressionSyntax cfgInv
            && cfgInv.Expression is MemberAccessExpressionSyntax cfgMa
            && cfgMa.Name.Identifier.Text == "ConfigureAwait")
        {
            cur = SyntaxNodeHelpers.UnwrapParens(cfgMa.Expression);
        }

        if (cur is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text is "ToListAsync" or "ToArrayAsync")
        {
            methodName = ma.Name.Identifier.Text;
            return true;
        }

        methodName = string.Empty;
        return false;
    }

    private static bool FirstArgIsLambda(InvocationExpressionSyntax inv) =>
        inv.ArgumentList.Arguments.Count > 0
        && inv.ArgumentList.Arguments[0].Expression is LambdaExpressionSyntax or AnonymousMethodExpressionSyntax;

    private static bool HasRegexOptionsCompiled(ArgumentListSyntax argList) =>
        argList.DescendantNodes().OfType<MemberAccessExpressionSyntax>().Any(m =>
            m.Name.Identifier.Text == "Compiled" && m.Expression.ToString() is "RegexOptions" or "System.Text.RegularExpressions.RegexOptions");

    private bool IsAssignedToStaticOrCache(ObjectCreationExpressionSyntax node)
    {
        foreach (var anc in node.Ancestors().Take(5))
        {
            if (anc is FieldDeclarationSyntax f && (f.Modifiers.Any(SyntaxKind.StaticKeyword) || f.Modifiers.Any(SyntaxKind.ReadOnlyKeyword)))
            {
                return true;
            }
            if (anc is AssignmentExpressionSyntax assign
                && SyntaxNodeHelpers.TryGetSimpleIdentifier(assign.Left, out var lhsName)
                && IsStaticMember(lhsName))
            {
                return true;
            }
            if (anc is InvocationExpressionSyntax inv
                && inv.Expression is MemberAccessExpressionSyntax ma
                && ma.Name.Identifier.Text is "GetOrAdd" or "TryAdd" or "Add" or "GetOrCreate")
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsMutatedCultureLocal(ObjectCreationExpressionSyntax node)
    {
        if (node.Parent is not EqualsValueClauseSyntax { Parent: VariableDeclaratorSyntax v }) return false;
        var varName = v.Identifier.Text;
        var block = node.Ancestors().OfType<BlockSyntax>().FirstOrDefault();
        if (block == null) return false;
        return block.DescendantNodes().OfType<AssignmentExpressionSyntax>().Any(a =>
            a.Left is MemberAccessExpressionSyntax ma
            && ma.DescendantNodes().OfType<IdentifierNameSyntax>().Any(id => id.Identifier.Text == varName));
    }

    private static bool IsInsideNonAsyncNestedFunction(SyntaxNode node)
    {
        foreach (var anc in node.Ancestors())
        {
            if (anc is LambdaExpressionSyntax lambda)
            {
                return !lambda.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword);
            }
            if (anc is AnonymousMethodExpressionSyntax anon)
            {
                return !anon.AsyncKeyword.IsKind(SyntaxKind.AsyncKeyword);
            }
            if (anc is LocalFunctionStatementSyntax lf)
            {
                return !lf.Modifiers.Any(SyntaxKind.AsyncKeyword);
            }
            if (anc is MethodDeclarationSyntax) break;
        }
        return false;
    }
}
