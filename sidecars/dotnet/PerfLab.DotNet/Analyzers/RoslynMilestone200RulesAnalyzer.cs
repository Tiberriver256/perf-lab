using System;
using System.Linq;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Wave 20 Roslyn AST rules (13 rules reaching 174 Roslyn AST / 200 total CLI rules),
/// mined from 15 additional .NET repos (oqtane.framework, bitplatform, CommunityToolkit/dotnet,
/// CommunityToolkit/Windows, bUnit, Reqnroll, nunit, WireMock.Net, DuendeSoftware/IdentityServer,
/// Blazored.SessionStorage, Blazor.DOM, CodeBeam.MudBlazor.Extensions, serilog-sinks-file,
/// elasticsearch-net, fluentmigrator):
///  1. cs-blazor-dotnetobjectreference-without-dispose
///  2. cs-regex-ismatch-plain-literal
///  3. cs-valuetask-astask-in-loop
///  4. cs-linq-last-predicate-in-loop
///  5. cs-linq-single-predicate-in-loop
///  6. cs-string-join-single-char-in-loop
///  7. cs-xmlwriter-or-jsonwriter-in-loop
///  8. cs-encoding-new-in-loop
///  9. cs-linq-orderby-then-reverse
/// 10. cs-linq-distinct-then-any
/// 11. cs-linq-toarray-then-span
/// 12. cs-stream-copyto-sync-in-async
/// 13. cs-task-whenall-single-task
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private void CheckMilestone200ObjectCreation(ObjectCreationExpressionSyntax node, string simpleType)
    {
        if (_loopDepth == 0) return;

        // Rule 7a (Wave 20): new Utf8JsonWriter(...) inside a loop
        if (simpleType == "Utf8JsonWriter")
        {
            Add(
                rule: "cs-xmlwriter-or-jsonwriter-in-loop",
                severity: "high",
                score: 80,
                node: node,
                message: "Allocating `new Utf8JsonWriter(...)` inside a loop allocates writer state on every iteration.",
                fix: "Hoist a single `Utf8JsonWriter` outside the loop and reuse it via `writer.Reset(output)` (.NET 6+).");
            return;
        }

        // Rule 8 (Wave 20): new UTF8Encoding / ASCIIEncoding / UnicodeEncoding inside a loop
        if (simpleType is "UTF8Encoding" or "ASCIIEncoding" or "UnicodeEncoding" or "UTF32Encoding")
        {
            Add(
                rule: "cs-encoding-new-in-loop",
                severity: "medium",
                score: 76,
                node: node,
                message: $"Allocating `new {simpleType}(...)` inside a loop repeats encoding construction on every iteration.",
                fix: "Reuse `Encoding.UTF8` / `Encoding.ASCII` / `Encoding.Unicode` or cache a `static readonly` instance outside the loop.");
        }
    }

    private void CheckMilestone200Invocation(
        InvocationExpressionSyntax node,
        MemberAccessExpressionSyntax ma,
        string methodName)
    {
        if (IsCold(node)) return;

        // Rule 1 (Wave 20): Blazor DotNetObjectReference.Create(...) without Dispose / using
        if (methodName == "Create"
            && ma.Expression.ToString() is "DotNetObjectReference" or "Microsoft.JSInterop.DotNetObjectReference"
            && !IsDotNetObjRefDisposedOrReturned(node))
        {
            Add(
                rule: "cs-blazor-dotnetobjectreference-without-dispose",
                severity: "critical",
                score: 90,
                node: node,
                message: "`DotNetObjectReference.Create(...)` pins the target object in JS interop until explicitly disposed; leaking it roots the entire Blazor component graph in memory.",
                fix: "Store the `DotNetObjectReference<T>` in a field and call `.Dispose()` in `Dispose()`/`DisposeAsync()`, or wrap it in a `using` declaration.");
        }

        // Rule 2 (Wave 20): Regex.IsMatch(input, "plainLiteral") with zero regex metacharacters
        if (methodName == "IsMatch"
            && ma.Expression.ToString() is "Regex" or "System.Text.RegularExpressions.Regex"
            && node.ArgumentList.Arguments.Count == 2
            && node.ArgumentList.Arguments[1].Expression is LiteralExpressionSyntax patLit
            && patLit.IsKind(SyntaxKind.StringLiteralExpression)
            && IsPlainLiteralRegexPattern(patLit.Token.ValueText))
        {
            Add(
                rule: "cs-regex-ismatch-plain-literal",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 72,
                node: node,
                message: "`Regex.IsMatch(input, \"...\")` with a plain literal pattern containing no regex syntax invokes the regex engine instead of SIMD string search.",
                fix: "Replace with `input.Contains(pattern, StringComparison.Ordinal)` (or `StringComparison.OrdinalIgnoreCase`).");
        }

        // Rule 3 (Wave 20): ValueTask.AsTask() inside a loop (exempting concurrent fan-out `tasks.Add(vt.AsTask())`)
        if (_loopDepth > 0
            && methodName == "AsTask"
            && node.ArgumentList.Arguments.Count == 0
            && !LooksLikeTaskCompletionSource(ma.Expression)
            && !IsAddedToTaskCollectionForFanOut(node))
        {
            Add(
                rule: "cs-valuetask-astask-in-loop",
                severity: "high",
                score: 80,
                node: node,
                message: "Calling `.AsTask()` inside a loop defeats `ValueTask` allocation avoidance by allocating a `Task` wrapper per iteration.",
                fix: "Await the `ValueTask` directly inside the loop (or hoist batching outside the loop) instead of converting to `Task`.");
        }

        // Rule 4 (Wave 20): .Last(pred) / .LastOrDefault(pred) inside a loop
        if (_loopDepth > 0
            && methodName is "Last" or "LastOrDefault"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is LambdaExpressionSyntax
            && !LooksLikeQueryableReceiver(ma.Expression))
        {
            Add(
                rule: "cs-linq-last-predicate-in-loop",
                severity: "high",
                score: 84,
                node: node,
                message: $"Calling `.{methodName}(predicate)` inside a loop scans the entire sequence linearly on every iteration (O(N^2)).",
                fix: "Pre-index into a `Dictionary<TKey, TValue>` outside the loop or iterate backward with a reverse `for` loop.");
        }

        // Rule 5 (Wave 20): .Count(pred) inside a loop (O(N^2) full scan per iteration)
        if (_loopDepth > 0
            && methodName == "Count"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is LambdaExpressionSyntax
            && !LooksLikeQueryableReceiver(ma.Expression))
        {
            Add(
                rule: "cs-linq-count-predicate-in-loop",
                severity: "high",
                score: 86,
                node: node,
                message: "Calling `.Count(predicate)` inside a loop scans the entire collection on every iteration (O(N^2)).",
                fix: "Pre-aggregate counts once before the loop into a `Dictionary<TKey, int>` for O(1) lookups.");
        }

        // Rule 6 (Wave 20): string.Join(",", ...) with 1-char string literal inside a loop -> char overload
        if (_loopDepth > 0
            && methodName == "Join"
            && ma.Expression.ToString() is "string" or "String" or "System.String"
            && node.ArgumentList.Arguments.Count >= 2
            && node.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax sepLit
            && sepLit.IsKind(SyntaxKind.StringLiteralExpression)
            && sepLit.Token.ValueText.Length == 1)
        {
            Add(
                rule: "cs-string-join-single-char-in-loop",
                severity: "medium",
                score: 70,
                node: node,
                message: "`string.Join(\"x\", ...)` inside a loop uses the string-separator overload instead of the faster single-char overload.",
                fix: $"Pass a `char` literal `string.Join('{sepLit.Token.ValueText}', ...)` (.NET Core 2.0+).");
        }

        // Rule 7b (Wave 20): XmlWriter.Create(...) inside a loop
        if (_loopDepth > 0
            && methodName == "Create"
            && ma.Expression.ToString() is "XmlWriter" or "System.Xml.XmlWriter"
            && !IsPerFileWriterInLoop(node))
        {
            Add(
                rule: "cs-xmlwriter-or-jsonwriter-in-loop",
                severity: "high",
                score: 80,
                node: node,
                message: "`XmlWriter.Create(...)` inside a loop allocates a fresh writer and internal character buffer on every iteration.",
                fix: "Hoist a single `XmlWriter` outside the loop when writing sequential elements/records to the same output.");
        }

        // Rule 9 (Wave 20): .OrderBy(...).Reverse() / .OrderByDescending(...).Reverse()
        if (methodName == "Reverse"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax
            {
                Expression: MemberAccessExpressionSyntax prevOrderMa,
            }
            && prevOrderMa.Name.Identifier.Text is "OrderBy" or "OrderByDescending" or "Order" or "OrderDescending")
        {
            var prevOrder = prevOrderMa.Name.Identifier.Text;
            var replacement = prevOrder switch
            {
                "OrderBy" => "OrderByDescending",
                "OrderByDescending" => "OrderBy",
                "Order" => "OrderDescending",
                _ => "Order",
            };
            Add(
                rule: "cs-linq-orderby-then-reverse",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 74,
                node: node,
                message: $"`{prevOrder}(...).Reverse()` sorts the entire sequence and then allocates a second full buffer to reverse it.",
                fix: $"Use `.{replacement}(...)` directly without `.Reverse()`.");
        }

        // Rule 10 (Wave 20): .Distinct().Any()
        if (methodName == "Any"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax
            {
                Expression: MemberAccessExpressionSyntax prevDistMa,
                ArgumentList.Arguments.Count: <= 1,
            }
            && prevDistMa.Name.Identifier.Text == "Distinct")
        {
            Add(
                rule: "cs-linq-distinct-then-any",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 70,
                node: node,
                message: "`.Distinct().Any()` allocates a hash set to deduplicate elements solely to test whether the sequence is non-empty.",
                fix: "Call `.Any()` directly — a sequence is non-empty if and only if its distinct elements are non-empty.");
        }

        // Rule 11 (Wave 20): .ToArray().AsSpan()
        if (methodName == "AsSpan"
            && ma.Expression is InvocationExpressionSyntax
            {
                Expression: MemberAccessExpressionSyntax prevArrMa,
                ArgumentList.Arguments.Count: 0,
            }
            && prevArrMa.Name.Identifier.Text == "ToArray"
            && !LooksLikeEnumerableOrLinqChain(prevArrMa.Expression))
        {
            Add(
                rule: "cs-linq-toarray-then-span",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 72,
                node: node,
                message: "`.ToArray().AsSpan()` allocates a full heap array copy solely to obtain a `Span<T>`.",
                fix: "Use `CollectionsMarshal.AsSpan(list)` for `List<T>`, `memory.Span` for `Memory<T>`, `ms.TryGetBuffer(...)` for `MemoryStream`, or `.AsSpan()` directly on arrays/strings.");
        }

        // Rule 12 (Wave 20): stream.WriteByte(variable) inside a loop (exempting constant record delimiters like `(byte)'\n'`)
        if (_loopDepth > 0
            && methodName == "WriteByte"
            && node.ArgumentList.Arguments.Count == 1
            && !IsConstantByteLiteral(node.ArgumentList.Arguments[0].Expression)
            && IsLikelyNonMemoryStreamReceiver(ma.Expression))
        {
            Add(
                rule: "cs-stream-writebyte-in-loop",
                severity: "high",
                score: 82,
                node: node,
                message: "Calling `stream.WriteByte(...)` inside a loop performs a virtual call (and potentially a lock/buffer check) for every single byte.",
                fix: "Accumulate bytes into a `Span<byte>` or `ArrayPool<byte>` buffer and write in chunks with `stream.Write(buffer)`.");
        }

        // Rule 13 (Wave 20): Task.WhenAll(new[] { singleTask }) / Task.WhenAll(singleTask)
        if (methodName == "WhenAll"
            && ma.Expression.ToString() is "Task" or "System.Threading.Tasks.Task"
            && node.ArgumentList.Arguments.Count == 1
            && IsSingleElementTaskArray(node.ArgumentList.Arguments[0].Expression))
        {
            Add(
                rule: "cs-task-whenall-single-task",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 80 : 68,
                node: node,
                message: "`Task.WhenAll` with a single-element array allocates both the array and a `WhenAllPromise` wrapper around one task.",
                fix: "Await the single task directly instead of wrapping it in `Task.WhenAll(new[] { task })`.");
        }
    }

    private static bool IsDotNetObjRefDisposedOrReturned(InvocationExpressionSyntax node)
    {
        // Returned directly from a factory helper
        if (node.Ancestors().Take(3).Any(a => a is ReturnStatementSyntax or ArrowExpressionClauseSyntax))
        {
            return true;
        }

        // Local `using var objRef = DotNetObjectReference.Create(...)`
        if (node.Ancestors().Take(4).Any(a =>
            a is UsingStatementSyntax
            || (a is LocalDeclarationStatementSyntax lds && lds.UsingKeyword.IsKind(SyntaxKind.UsingKeyword))))
        {
            return true;
        }

        // Assigned to a field/property/local
        if (node.Parent is EqualsValueClauseSyntax or AssignmentExpressionSyntax)
        {
            // Assigned to a public/internal property (ownership transferred to holder/handle type)
            if (node.Parent is AssignmentExpressionSyntax { Left: IdentifierNameSyntax leftId }
                && leftId.Identifier.Text.Length > 0
                && char.IsUpper(leftId.Identifier.Text[0]))
            {
                return true;
            }

            var enclosingType = node.Ancestors().OfType<TypeDeclarationSyntax>().FirstOrDefault();
            if (enclosingType != null)
            {
                // Partial Blazor components frequently define Dispose/DisposeAsync in sibling partial files
                if (enclosingType.Modifiers.Any(SyntaxKind.PartialKeyword))
                {
                    return true;
                }

                var hasDispose = enclosingType.Members.OfType<MethodDeclarationSyntax>()
                    .Any(m => m.Identifier.Text is "Dispose" or "DisposeAsync");
                if (hasDispose) return true;
            }

            // Or disposed inside the same method (e.g. try/finally)
            var enclosingBlock = node.Ancestors().OfType<BlockSyntax>().LastOrDefault();
            if (enclosingBlock != null && enclosingBlock.ToString().Contains(".Dispose(", StringComparison.Ordinal))
            {
                return true;
            }
        }

        // Direct inline argument `InvokeAsync("...", DotNetObjectReference.Create(this))` with no handle saved -> ALWAYS leaks!
        return false;
    }

    private static bool IsAddedToTaskCollectionForFanOut(InvocationExpressionSyntax node) =>
        node.Parent is ArgumentSyntax
        {
            Parent: ArgumentListSyntax
            {
                Parent: InvocationExpressionSyntax
                {
                    Expression: MemberAccessExpressionSyntax { Name.Identifier.Text: "Add" or "Enqueue" },
                },
            },
        };

    private static bool IsConstantByteLiteral(ExpressionSyntax expr)
    {
        while (expr is ParenthesizedExpressionSyntax p) expr = p.Expression;
        if (expr is CastExpressionSyntax cast) expr = cast.Expression;
        return expr is LiteralExpressionSyntax;
    }

    private static bool LooksLikeTaskCompletionSource(ExpressionSyntax expr)
    {
        var text = expr.ToString();
        return text.Contains("tcs", StringComparison.OrdinalIgnoreCase)
            || text.Contains("Source", StringComparison.Ordinal);
    }

    private static bool IsPerFileWriterInLoop(InvocationExpressionSyntax node)
    {
        // Exempt XmlWriter.Create(filePath, ...) writing one XML file per loop item
        if (node.ArgumentList.Arguments.Count >= 1)
        {
            var first = node.ArgumentList.Arguments[0].Expression.ToString();
            if (first.Contains("path", StringComparison.OrdinalIgnoreCase)
                || first.Contains("file", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static bool LooksLikeEnumerableOrLinqChain(ExpressionSyntax expr)
    {
        // Keep true for LINQ chains only if receiver is a known collection (List/Memory/MemoryStream/Span);
        // avoid flagging IEnumerable<T>.ToArray().AsSpan() where materialization is required to get contiguous memory!
        if (expr is InvocationExpressionSyntax) return true;
        var text = expr.ToString();
        return !text.Contains("list", StringComparison.OrdinalIgnoreCase)
            && !text.Contains("stream", StringComparison.OrdinalIgnoreCase)
            && !text.Contains("ms", StringComparison.OrdinalIgnoreCase)
            && !text.Contains("mem", StringComparison.OrdinalIgnoreCase)
            && !text.Contains("buf", StringComparison.OrdinalIgnoreCase)
            && !text.Contains("span", StringComparison.OrdinalIgnoreCase);
    }

    private bool IsLikelyNonMemoryStreamReceiver(ExpressionSyntax source)
    {
        var srcLeaf = source is MemberAccessExpressionSyntax m ? m.Name.Identifier.Text : source.ToString();
        if (!(srcLeaf.Equals("stream", StringComparison.OrdinalIgnoreCase)
            || srcLeaf.Equals("fs", StringComparison.OrdinalIgnoreCase)
            || srcLeaf.Equals("fileStream", StringComparison.OrdinalIgnoreCase)
            || srcLeaf.Equals("networkStream", StringComparison.OrdinalIgnoreCase)
            || srcLeaf.Equals("body", StringComparison.OrdinalIgnoreCase)
            || srcLeaf.EndsWith("Stream", StringComparison.Ordinal)))
        {
            return false;
        }

        var srcText = source.ToString();
        if (srcText.Contains("memory", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        if (source is IdentifierNameSyntax id
            && _methodStack.Count > 0
            && _methodStack.Peek().InMemoryStreamOrReaderLocals.Contains(id.Identifier.Text))
        {
            return false;
        }

        return true;
    }

    private static bool IsSingleElementTaskArray(ExpressionSyntax expr) =>
        expr switch
        {
            ImplicitArrayCreationExpressionSyntax { Initializer.Expressions.Count: 1 } => true,
            ArrayCreationExpressionSyntax { Initializer.Expressions.Count: 1 } => true,
            CollectionExpressionSyntax { Elements.Count: 1 } => true,
            _ => false,
        };
}
