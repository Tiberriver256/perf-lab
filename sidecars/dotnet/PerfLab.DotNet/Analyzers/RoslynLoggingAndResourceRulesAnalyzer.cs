using System.Collections.Frozen;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Wave 13 .NET logging, EF Core change-tracker, IO/SQL handle, and allocation rules (rules 121–128):
///   1. cs-logger-interpolated-string       (ILogger.Log*($"...") eager formatting + template cache blowup)
///   2. cs-ef-add-or-remove-in-loop         (DbContext/DbSet Add/Update/Remove in loop -> O(N^2) DetectChanges)
///   3. cs-stream-or-reader-without-dispose (FileStream/StreamReader/Writer/GZip/SqlConnection/SqlCommand leak)
///   4. cs-string-split-inline-array-alloc  (Split/Trim/IndexOfAny(new[] { ... }) inline array allocation)
///   5. cs-guid-newguid-tostring-replace    (Guid.ToString().Replace("-", "") -> ToString("N"))
///   6. cs-double-collection-materialize    (.ToList().ToArray() / .ToArray().ToList() / .ToList().ToList())
///   7. cs-stopwatch-alloc-in-loop          (Stopwatch.StartNew() / new Stopwatch() in loop -> GetTimestamp())
///   8. cs-enumerable-repeat-materialize    (Enumerable.Repeat(v, n).ToArray()/ToList() -> Array.Fill)
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private static readonly FrozenSet<string> LoggerLevelMethods = FrozenSet.ToFrozenSet(
        [
            "LogTrace",
            "LogDebug",
            "LogInformation",
            "LogWarning",
            "LogError",
            "LogCritical",
        ],
        StringComparer.Ordinal);

    private static readonly FrozenSet<string> StreamAndDbDisposableNewTypes = FrozenSet.ToFrozenSet(
        [
            "FileStream",
            "StreamReader",
            "StreamWriter",
            "BinaryReader",
            "BinaryWriter",
            "GZipStream",
            "DeflateStream",
            "BrotliStream",
            "SqlConnection",
            "SqlCommand",
            "NpgsqlConnection",
            "NpgsqlCommand",
            "SqliteConnection",
            "SqliteCommand",
            "MySqlConnection",
            "MySqlCommand",
        ],
        StringComparer.Ordinal);

    private static readonly FrozenSet<string> StringInlineArrayMethods = FrozenSet.ToFrozenSet(
        [
            "Split",
            "Trim",
            "TrimStart",
            "TrimEnd",
            "IndexOfAny",
            "LastIndexOfAny",
        ],
        StringComparer.Ordinal);

    private void CheckLoggingAndResourceMethodBody(SyntaxNode body, MethodContext ctx)
    {
        CheckStreamOrReaderWithoutDispose(body, ctx);
    }

    private void CheckLoggingAndResourceObjectCreation(ObjectCreationExpressionSyntax node, string simpleType)
    {
        // Rule 7a: new Stopwatch() inside a loop
        if (_loopDepth > 0
            && simpleType == "Stopwatch"
            && node.Parent is not ReturnStatementSyntax
            && node.Parent is not ArrowExpressionClauseSyntax)
        {
            Add(
                rule: "cs-stopwatch-alloc-in-loop",
                severity: "medium",
                score: 74,
                node: node,
                message: "Allocating `new Stopwatch()` inside a loop creates a heap object on every iteration.",
                fix: "Use zero-allocation `long start = Stopwatch.GetTimestamp()` with `Stopwatch.GetElapsedTime(start)` (.NET 7+) or hoist and `Restart()` a single `Stopwatch`."
            );
        }
    }

    private void CheckLoggingAndResourceInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Rule 1: ILogger.LogInformation($"...") / LogDebug / LogWarning / LogError / LogTrace / LogCritical
        if (LoggerLevelMethods.Contains(methodName)
            && node.ArgumentList.Arguments.Count >= 1
            && LooksLikeLoggerReceiver(ma.Expression))
        {
            foreach (var arg in node.ArgumentList.Arguments)
            {
                if (arg.Expression is InterpolatedStringExpressionSyntax interp
                    && HasInterpolationSyntax(interp))
                {
                    Add(
                        rule: "cs-logger-interpolated-string",
                        severity: _loopDepth > 0 ? "high" : "medium",
                        score: _loopDepth > 0 ? 84 : 74,
                        node: node,
                        message: $"Passing an interpolated string to `{methodName}($\"...\")` eagerly allocates/formats even when the log level is disabled and fragments structured log template caches.",
                        fix: $"Use a constant structured message template (`{methodName}(\"User {{UserId}}\", id)`) or `[LoggerMessage]` source generation."
                    );
                    break;
                }
            }
        }

        // Rule 2: EF Core DbContext/DbSet Add/Update/Remove inside a loop -> O(N^2) DetectChanges()
        if (_loopDepth > 0
            && methodName is "Add" or "AddAsync" or "Update" or "Remove"
            && node.ArgumentList.Arguments.Count >= 1
            && IsDbContextOrDbSetReceiver(ma.Expression))
        {
            var rangeMethod = methodName switch
            {
                "Add" => "AddRange",
                "AddAsync" => "AddRangeAsync",
                "Update" => "UpdateRange",
                _ => "RemoveRange",
            };
            Add(
                rule: "cs-ef-add-or-remove-in-loop",
                severity: "high",
                score: 86,
                node: node,
                message: $"Calling EF Core `.{methodName}()` inside a loop triggers `ChangeTracker.DetectChanges()` on every iteration, causing O(N^2) graph traversal.",
                fix: $"Batch items and call `.{rangeMethod}(items)` once outside the loop so `DetectChanges()` runs only once."
            );
        }

        // Rule 4: string.Split / Trim / IndexOfAny with inline new[] { ... } / new char[] { ... }
        if (StringInlineArrayMethods.Contains(methodName)
            && node.ArgumentList.Arguments.Count >= 1
            && !IsInsideStaticFieldOrCtor(node))
        {
            var firstArg = node.ArgumentList.Arguments[0].Expression;
            if (IsInlineCharOrStringArrayAlloc(firstArg))
            {
                Add(
                    rule: "cs-string-split-inline-array-alloc",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 84 : 68,
                    node: node,
                    message: $"Passing an inline array allocation to `.{methodName}(new[] {{ ... }})` allocates a fresh separator array on every call.",
                    fix: "Hoist separators to a `private static readonly char[]` field, use a `SearchValues<char>` (.NET 8+), or pass a single `char` overload."
                );
            }
        }

        // Rule 5: guid.ToString().Replace("-", "") / Replace("-", string.Empty)
        if (methodName == "Replace"
            && node.ArgumentList.Arguments.Count == 2
            && IsStringLiteral(node.ArgumentList.Arguments[0].Expression, "-")
            && IsEmptyStringExpr(node.ArgumentList.Arguments[1].Expression)
            && ma.Expression is InvocationExpressionSyntax toStrInv
            && toStrInv.Expression is MemberAccessExpressionSyntax toStrMa
            && toStrMa.Name.Identifier.Text == "ToString"
            && toStrInv.ArgumentList.Arguments.Count <= 1
            && LooksLikeGuidExpr(toStrMa.Expression))
        {
            Add(
                rule: "cs-guid-newguid-tostring-replace",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 70,
                node: node,
                message: "Calling `Guid.ToString().Replace(\"-\", \"\")` allocates a 36-char hyphenated string and a second 32-char string.",
                fix: "Use `guid.ToString(\"N\")` to format directly without hyphens in a single allocation."
            );
        }

        // Rule 6: Double collection materialization (.ToList().ToArray(), .ToArray().ToList(), .ToList().ToList(), .ToArray().ToArray())
        if (methodName is "ToList" or "ToArray"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax innerMat
            && innerMat.ArgumentList.Arguments.Count == 0
            && innerMat.Expression is MemberAccessExpressionSyntax innerMatMa
            && innerMatMa.Name.Identifier.Text is "ToList" or "ToArray" or "ToHashSet")
        {
            var prevMat = innerMatMa.Name.Identifier.Text;
            // Skip intentional defensive copy of a field/local like `list.ToArray()` — here both calls are inline chained materializations
            if (!(prevMat == "ToHashSet" && methodName is "ToList" or "ToArray"))
            {
                Add(
                    rule: "cs-double-collection-materialize",
                    severity: _loopDepth > 0 ? "high" : "medium",
                    score: _loopDepth > 0 ? 82 : 70,
                    node: node,
                    message: $"Chaining `.{prevMat}().{methodName}()` materializes the sequence twice and immediately discards the intermediate collection.",
                    fix: $"Call `.{methodName}()` directly without the intermediate `.{prevMat}()` allocation."
                );
            }
        }

        // Rule 7b: Stopwatch.StartNew() inside a loop
        if (_loopDepth > 0
            && methodName == "StartNew"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression.ToString() is "Stopwatch" or "System.Diagnostics.Stopwatch"
            && node.Parent is not ReturnStatementSyntax
            && node.Parent is not ArrowExpressionClauseSyntax)
        {
            Add(
                rule: "cs-stopwatch-alloc-in-loop",
                severity: "medium",
                score: 76,
                node: node,
                message: "Calling `Stopwatch.StartNew()` inside a loop allocates a new `Stopwatch` object on every iteration.",
                fix: "Use zero-allocation `long start = Stopwatch.GetTimestamp()` with `Stopwatch.GetElapsedTime(start)` (.NET 7+)."
            );
        }

        // Rule 8: Enumerable.Repeat(value, count).ToArray() / .ToList()
        if (methodName is "ToArray" or "ToList"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax repInv
            && repInv.ArgumentList.Arguments.Count == 2
            && repInv.Expression is MemberAccessExpressionSyntax repMa
            && repMa.Name.Identifier.Text == "Repeat"
            && repMa.Expression.ToString() is "Enumerable" or "System.Linq.Enumerable")
        {
            Add(
                rule: "cs-enumerable-repeat-materialize",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 72,
                node: node,
                message: $"`Enumerable.Repeat(...).{methodName}()` allocates a repeat iterator and grows a buffer instead of allocating a pre-sized array directly.",
                fix: "Allocate `new T[count]` (zero-initialized for defaults) and call `Array.Fill(array, value)` when filling with a non-default value."
            );
        }
    }

    private void CheckStreamOrReaderWithoutDispose(SyntaxNode body, MethodContext ctx)
    {
        if (ctx.Name is ".ctor" or "Dispose" or "DisposeAsync"
            || ctx.Name.StartsWith("Create", StringComparison.Ordinal)
            || ctx.Name.StartsWith("Open", StringComparison.Ordinal)
            || ctx.Name.StartsWith("Get", StringComparison.Ordinal)
            || ctx.Name.StartsWith("Build", StringComparison.Ordinal))
        {
            return;
        }

        HashSet<string>? localNames = null;

        foreach (var localDecl in body.DescendantNodes().OfType<LocalDeclarationStatementSyntax>())
        {
            if (localDecl.UsingKeyword.IsKind(SyntaxKind.UsingKeyword)) continue;
            if (localDecl.Parent is UsingStatementSyntax) continue;

            foreach (var v in localDecl.Declaration.Variables)
            {
                var init = v.Initializer?.Value;
                if (init == null) continue;

                string? resourceKind = null;
                if (init is ObjectCreationExpressionSyntax obj)
                {
                    var simpleType = SyntaxNodeHelpers.GetSimpleTypeName(obj.Type);
                    if (StreamAndDbDisposableNewTypes.Contains(simpleType))
                    {
                        resourceKind = simpleType;
                    }
                }
                else if (init is InvocationExpressionSyntax inv
                    && inv.Expression is MemberAccessExpressionSyntax facMa
                    && facMa.Expression.ToString() is "File" or "System.IO.File"
                    && facMa.Name.Identifier.Text is "OpenRead" or "OpenWrite" or "Create" or "Open" or "OpenText" or "CreateText")
                {
                    resourceKind = $"File.{facMa.Name.Identifier.Text}()";
                }

                if (resourceKind == null) continue;

                localNames ??= new HashSet<string>(
                    body.DescendantNodes().OfType<VariableDeclaratorSyntax>().Select(vd => vd.Identifier.Text),
                    StringComparer.Ordinal);

                var varName = v.Identifier.Text;
                if (StreamOrDbVarEscapesOrDisposed(varName, body, localDecl, ctx, localNames)) continue;

                Add(
                    rule: "cs-stream-or-reader-without-dispose",
                    severity: "critical",
                    score: 90,
                    node: v,
                    message: $"`{resourceKind}` local `{varName}` is not wrapped in `using` or explicitly disposed, risking leaked OS file handles or database connections.",
                    fix: $"Declare `using var {varName} = ...` (or `await using var {varName} = ...`) so handles are deterministically released."
                );
            }
        }
    }

    private static bool StreamOrDbVarEscapesOrDisposed(
        string varName,
        SyntaxNode body,
        LocalDeclarationStatementSyntax decl,
        MethodContext ctx,
        HashSet<string> localNames)
    {
        if (GdiVarEscapesOrDisposed(varName, body, ctx, localNames)) return true;

        // Also treat .DisposeAsync(), .Close(), or passing the stream into a wrapping Stream/Reader/Writer/Content/ZipArchive/Task constructor as ownership transfer
        foreach (var inv in body.DescendantNodes().OfType<InvocationExpressionSyntax>())
        {
            if (inv.SpanStart <= decl.Span.End) continue;

            if (inv.Expression is MemberAccessExpressionSyntax ma
                && ma.Name.Identifier.Text is "DisposeAsync" or "Close" or "CloseAsync"
                && SyntaxNodeHelpers.TryGetSimpleIdentifier(ma.Expression, out var recv)
                && recv == varName)
            {
                return true;
            }

            // Conditional access: stream?.DisposeAsync() / stream?.Close()
            if (inv.Expression is MemberBindingExpressionSyntax mb
                && mb.Name.Identifier.Text is "DisposeAsync" or "Close" or "CloseAsync"
                && inv.Parent is ConditionalAccessExpressionSyntax condAccess
                && SyntaxNodeHelpers.TryGetSimpleIdentifier(condAccess.Expression, out var condRecv)
                && condRecv == varName)
            {
                return true;
            }
        }

        // Disposed via separate `await using var _ = stream.ConfigureAwait(false);` or `using (stream)`
        foreach (var usingDecl in body.DescendantNodes().OfType<LocalDeclarationStatementSyntax>())
        {
            if (usingDecl.SpanStart <= decl.Span.End || !usingDecl.UsingKeyword.IsKind(SyntaxKind.UsingKeyword)) continue;
            if (SyntaxNodeHelpers.ExpressionContainsIdentifier(usingDecl.Declaration, varName))
            {
                return true;
            }
        }

        foreach (var usingStmt in body.DescendantNodes().OfType<UsingStatementSyntax>())
        {
            if (usingStmt.SpanStart <= decl.Span.End) continue;
            if (usingStmt.Expression != null && SyntaxNodeHelpers.ExpressionContainsIdentifier(usingStmt.Expression, varName))
            {
                return true;
            }
            if (usingStmt.Declaration != null && SyntaxNodeHelpers.ExpressionContainsIdentifier(usingStmt.Declaration, varName))
            {
                return true;
            }
        }

        // Passed into another object creation (e.g., `using var sr = new StreamReader(fs)` or `new StreamContent(fs)`)
        foreach (var obj in body.DescendantNodes().OfType<BaseObjectCreationExpressionSyntax>())
        {
            if (obj.SpanStart <= decl.Span.End || obj.ArgumentList == null) continue;
            foreach (var arg in obj.ArgumentList.Arguments)
            {
                if (SyntaxNodeHelpers.TryGetSimpleIdentifier(arg.Expression, out var argId) && argId == varName)
                {
                    return true;
                }
            }
        }

        // Assigned to an out parameter or local/member wrapper
        foreach (var assign in body.DescendantNodes().OfType<AssignmentExpressionSyntax>())
        {
            if (assign.SpanStart <= decl.Span.End) continue;
            if (SyntaxNodeHelpers.TryGetSimpleIdentifier(assign.Right, out var rhsId) && rhsId == varName)
            {
                return true;
            }
        }

        return false;
    }

    private static bool LooksLikeLoggerReceiver(ExpressionSyntax expr)
    {
        var text = expr.ToString();
        return text.Contains("logger", StringComparison.OrdinalIgnoreCase)
            || text.Equals("log", StringComparison.OrdinalIgnoreCase)
            || text.Equals("_log", StringComparison.OrdinalIgnoreCase)
            || text.EndsWith(".Log", StringComparison.OrdinalIgnoreCase)
            || text.EndsWith(".Logger", StringComparison.OrdinalIgnoreCase);
    }

    private bool IsDbContextOrDbSetReceiver(ExpressionSyntax expr)
    {
        // Direct: dbContext.Add(entity)
        if (SyntaxNodeHelpers.TryGetSimpleIdentifier(expr, out var directId))
        {
            return IsKnownDbContext(directId);
        }

        // Property: dbContext.Users.Add(entity)
        if (expr is MemberAccessExpressionSyntax propMa
            && SyntaxNodeHelpers.TryGetSimpleIdentifier(propMa.Expression, out var ctxId))
        {
            return IsKnownDbContext(ctxId);
        }

        // Generic Set<T>(): dbContext.Set<User>().Add(entity)
        if (expr is InvocationExpressionSyntax setInv
            && setInv.Expression is MemberAccessExpressionSyntax setMa
            && setMa.Name.Identifier.Text == "Set"
            && SyntaxNodeHelpers.TryGetSimpleIdentifier(setMa.Expression, out var setCtxId))
        {
            return IsKnownDbContext(setCtxId);
        }

        return false;
    }

    private static bool IsInlineCharOrStringArrayAlloc(ExpressionSyntax expr)
    {
        if (expr is ImplicitArrayCreationExpressionSyntax imp)
        {
            return imp.Initializer.Expressions.Count > 0
                && imp.Initializer.Expressions.All(e =>
                    e is LiteralExpressionSyntax lit
                    && (lit.IsKind(SyntaxKind.CharacterLiteralExpression) || lit.IsKind(SyntaxKind.StringLiteralExpression)));
        }

        if (expr is ArrayCreationExpressionSyntax arr)
        {
            var elemType = arr.Type.ElementType.ToString();
            return elemType is "char" or "string" or "System.Char" or "System.String";
        }

        return false;
    }

    private static bool IsInsideStaticFieldOrCtor(SyntaxNode node)
    {
        for (var cur = node.Parent; cur != null; cur = cur.Parent)
        {
            if (cur is FieldDeclarationSyntax f && f.Modifiers.Any(SyntaxKind.StaticKeyword)) return true;
            if (cur is PropertyDeclarationSyntax p && p.Modifiers.Any(SyntaxKind.StaticKeyword)) return true;
            if (cur is ConstructorDeclarationSyntax c && c.Modifiers.Any(SyntaxKind.StaticKeyword)) return true;
            if (cur is BaseMethodDeclarationSyntax) return false;
        }
        return false;
    }

    private static bool IsStringLiteral(ExpressionSyntax expr, string expected) =>
        expr is LiteralExpressionSyntax lit
        && lit.IsKind(SyntaxKind.StringLiteralExpression)
        && lit.Token.ValueText == expected;

    private static bool LooksLikeGuidExpr(ExpressionSyntax expr)
    {
        if (expr is InvocationExpressionSyntax inv
            && inv.Expression is MemberAccessExpressionSyntax ma
            && ma.Name.Identifier.Text is "NewGuid" or "CreateVersion7"
            && ma.Expression.ToString() is "Guid" or "System.Guid")
        {
            return true;
        }

        var text = expr.ToString();
        return text.Contains("guid", StringComparison.OrdinalIgnoreCase);
    }

    private static bool HasInterpolationSyntax(InterpolatedStringExpressionSyntax interp)
    {
        foreach (var content in interp.Contents)
        {
            if (content is InterpolationSyntax) return true;
        }
        return false;
    }
}
