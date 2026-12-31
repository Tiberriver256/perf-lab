using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Wave 15 modern .NET, XmlSerializer leak, dictionary iteration, and string SIMD rules (rules 137–144):
///   1. cs-new-xmlserializer-assembly-leak     (non-cached new XmlSerializer(type, root/overrides/extraTypes) leaks dynamic assemblies)
///   2. cs-dictionary-keys-then-indexer-loop   (foreach (var k in dict.Keys) reading dict[k] -> foreach (var (k, v) in dict))
///   3. cs-linq-select-then-count-or-any       (.Select(...).Count() / .Any() wastes projection/iterator allocation)
///   4. cs-linq-distinct-tohashset             (.Distinct().ToHashSet() / new HashSet(seq.Distinct()) builds two hash sets)
///   5. cs-stream-readbyte-in-loop             (stream.ReadByte()/WriteByte() in loop -> buffered Span Read/Write)
///   6. cs-string-single-char-search-in-loop   (IndexOf/StartsWith/EndsWith/Contains("x") 1-char string in loop -> char overload)
///   7. cs-task-whenall-tolist-alloc           (Task.WhenAll(seq.ToList()) / Task.WhenAny(seq.ToList()) copies twice)
///   8. cs-string-substring-full-copy          (str.Substring(0) or str.Substring(0, str.Length) redundant substring)
/// </summary>
internal sealed partial class UnifiedPerfSyntaxWalker
{
    private void CheckModernDotNetMethodBody(SyntaxNode body)
    {
        CheckDictionaryKeysThenIndexerLoop(body);
    }

    private void CheckModernDotNetObjectCreation(ObjectCreationExpressionSyntax node, string simpleType)
    {
        // Rule 1: Non-cached XmlSerializer overload leaks dynamic assemblies forever
        // Only `new XmlSerializer(Type)` and `new XmlSerializer(Type, string defaultNamespace)` are cached by .NET.
        if (simpleType == "XmlSerializer"
            && node.ArgumentList is { Arguments.Count: >= 2 } args
            && !IsInsideStaticFieldOrCtor(node)
            && !IsInsideCacheFactoryLambda(node))
        {
            // Exclude the cached 2-arg `(Type, string defaultNamespace)` overload when the 2nd arg is clearly a string literal or defaultNamespace
            var isCachedDefaultNs = args.Arguments.Count == 2
                && ((args.Arguments[1].Expression is LiteralExpressionSyntax lit && lit.IsKind(SyntaxKind.StringLiteralExpression))
                    || args.Arguments[1].NameColon?.Name.Identifier.Text == "defaultNamespace");

            if (!isCachedDefaultNs)
            {
                Add(
                    rule: "cs-new-xmlserializer-assembly-leak",
                    severity: "critical",
                    score: 94,
                    node: node,
                    message: "Constructing `new XmlSerializer(type, ...)` with a non-cached overload dynamically emits and permanently leaks an assembly on every call.",
                    fix: "Cache the `XmlSerializer` instance in a `static readonly` field or `ConcurrentDictionary` keyed by the schema configuration."
                );
            }
        }

        // Rule 4b: new HashSet<T>(seq.Distinct())
        if (simpleType == "HashSet"
            && node.ArgumentList is { Arguments.Count: >= 1 }
            && node.ArgumentList.Arguments[0].Expression is InvocationExpressionSyntax distinctInv
            && distinctInv.ArgumentList.Arguments.Count == 0
            && distinctInv.Expression is MemberAccessExpressionSyntax distinctMa
            && distinctMa.Name.Identifier.Text == "Distinct")
        {
            Add(
                rule: "cs-linq-distinct-tohashset",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 70,
                node: node,
                message: "`new HashSet<T>(seq.Distinct())` deduplicates into an internal `Distinct` set and then copies into a second `HashSet<T>`.",
                fix: "Pass `seq` directly to `new HashSet<T>(seq)` since `HashSet<T>` deduplicates automatically."
            );
        }
    }

    private void CheckModernDotNetInvocation(InvocationExpressionSyntax node, MemberAccessExpressionSyntax ma, string methodName)
    {
        // Rule 3: seq.Select(...).Count() / .LongCount() / .Any() (no predicate)
        if (methodName is "Count" or "LongCount" or "Any"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax selInv
            && selInv.ArgumentList.Arguments.Count == 1
            && selInv.Expression is MemberAccessExpressionSyntax selMa
            && selMa.Name.Identifier.Text == "Select")
        {
            Add(
                rule: "cs-linq-select-then-count-or-any",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 70,
                node: node,
                message: $"Calling `.Select(...).{methodName}()` allocates a `Select` iterator before an element-value-independent `.{methodName}()` call.",
                fix: $"Call `.{methodName}()` directly on the source sequence without `.Select(...)`."
            );
        }

        // Rule 4a: seq.Distinct().ToHashSet()
        if (methodName == "ToHashSet"
            && node.ArgumentList.Arguments.Count == 0
            && ma.Expression is InvocationExpressionSyntax distinctInv
            && distinctInv.ArgumentList.Arguments.Count == 0
            && distinctInv.Expression is MemberAccessExpressionSyntax distinctMa
            && distinctMa.Name.Identifier.Text == "Distinct")
        {
            Add(
                rule: "cs-linq-distinct-tohashset",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 70,
                node: node,
                message: "Calling `.Distinct().ToHashSet()` builds an internal hash set in `Distinct()` and copies every element into a second `HashSet<T>`.",
                fix: "Call `.ToHashSet()` directly without `.Distinct()`."
            );
        }

        // Rule 5: stream.ReadByte() / stream.WriteByte(...) inside a loop on non-MemoryStream I/O streams
        if (_loopDepth > 0
            && methodName is "ReadByte" or "WriteByte"
            && LooksLikeIoStreamReceiver(ma.Expression)
            && !IsMemoryStreamExpr(ma.Expression))
        {
            Add(
                rule: "cs-stream-readbyte-in-loop",
                severity: "high",
                score: 82,
                node: node,
                message: $"Calling `.{methodName}()` inside a loop performs a virtual call (and potentially a kernel syscall) per individual byte.",
                fix: "Read/write chunks using a stackalloc/pooled `Span<byte>` buffer via `Read(Span<byte>)` / `Write(ReadOnlySpan<byte>)` or wrap in `BufferedStream`."
            );
        }

        // Rule 6: str.IndexOf("x") / LastIndexOf("x") / StartsWith("x") / EndsWith("x") / Contains("x") with 1-char ASCII string literal in loop
        if (_loopDepth > 0
            && methodName is "IndexOf" or "LastIndexOf" or "StartsWith" or "EndsWith" or "Contains"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax lit
            && lit.IsKind(SyntaxKind.StringLiteralExpression)
            && lit.Token.ValueText is { Length: 1 } singleChar
            && singleChar[0] < 128
            && !IsLikelyCollectionOrNonStringReceiver(ma.Expression))
        {
            Add(
                rule: "cs-string-single-char-search-in-loop",
                severity: "medium",
                score: 74,
                node: node,
                message: $"Calling `.{methodName}(\"{singleChar}\")` inside a loop with a 1-char string literal incurs string/culture overhead instead of the vectorized `char` overload.",
                fix: $"Pass a character literal `.{methodName}('{EscapeCharForFix(singleChar[0])}')` for fast ordinal SIMD scanning."
            );
        }

        // Rule 7: Task.WhenAll(seq.ToList()) / Task.WhenAny(seq.ToList())
        if (methodName is "WhenAll" or "WhenAny"
            && ma.Expression.ToString() is "Task" or "System.Threading.Tasks.Task"
            && node.ArgumentList.Arguments.Count == 1
            && node.ArgumentList.Arguments[0].Expression is InvocationExpressionSyntax toListInv
            && toListInv.ArgumentList.Arguments.Count == 0
            && toListInv.Expression is MemberAccessExpressionSyntax toListMa
            && toListMa.Name.Identifier.Text == "ToList")
        {
            Add(
                rule: "cs-task-whenall-tolist-alloc",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 82 : 70,
                node: node,
                message: $"`Task.{methodName}(seq.ToList())` allocates a `List<Task>` that `Task.{methodName}(IEnumerable<Task>)` immediately copies into a second `Task[]`.",
                fix: $"Pass `seq` directly or materialize with `.ToArray()` so `Task.{methodName}(params Task[])` reuses the single array."
            );
        }

        // Rule 8: str.Substring(0) or str.Substring(0, str.Length)
        if (methodName == "Substring"
            && node.ArgumentList.Arguments.Count is 1 or 2
            && node.ArgumentList.Arguments[0].Expression is LiteralExpressionSyntax { Token.Value: 0 })
        {
            var isFullCopy = node.ArgumentList.Arguments.Count == 1
                || (node.ArgumentList.Arguments[1].Expression is MemberAccessExpressionSyntax lenMa
                    && lenMa.Name.Identifier.Text == "Length"
                    && lenMa.Expression.ToString() == ma.Expression.ToString());

            if (isFullCopy)
            {
                Add(
                    rule: "cs-string-substring-full-copy",
                    severity: "medium",
                    score: 68,
                    node: node,
                    message: "Calling `.Substring(0)` or `.Substring(0, str.Length)` is redundant because `string` is immutable in .NET.",
                    fix: "Use the string reference directly without calling `Substring`."
                );
            }
        }
    }

    private void CheckDictionaryKeysThenIndexerLoop(SyntaxNode body)
    {
        foreach (var fe in body.DescendantNodes().OfType<ForEachStatementSyntax>())
        {
            if (fe.Expression is not MemberAccessExpressionSyntax keysMa
                || keysMa.Name.Identifier.Text != "Keys")
            {
                continue;
            }

            var keyVar = fe.Identifier.Text;
            var dictExpr = keysMa.Expression;
            var dictText = dictExpr.ToString();
            if (string.IsNullOrEmpty(dictText)) continue;

            // Ensure receiver is a known Dictionary/ConcurrentDictionary (or named like a dict/map/cache)
            var looksLikeDict = false;
            if (SyntaxNodeHelpers.TryGetSimpleIdentifier(dictExpr, out var dictId))
            {
                looksLikeDict = IsKnownDict(dictId)
                    || IsKnownConcurrentDict(dictId)
                    || dictId.Contains("dict", StringComparison.OrdinalIgnoreCase)
                    || dictId.Contains("map", StringComparison.OrdinalIgnoreCase)
                    || dictId.Contains("cache", StringComparison.OrdinalIgnoreCase);
            }
            else
            {
                looksLikeDict = dictText.Contains("dict", StringComparison.OrdinalIgnoreCase)
                    || dictText.Contains("map", StringComparison.OrdinalIgnoreCase)
                    || dictText.Contains("cache", StringComparison.OrdinalIgnoreCase);
            }

            if (!looksLikeDict) continue;

            // Check if the loop body reads dict[keyVar] WITHOUT writing dict[keyVar] = ... or mutating dict
            var hasReadLookup = false;
            var hasMutation = false;

            foreach (var elem in fe.Statement.DescendantNodes().OfType<ElementAccessExpressionSyntax>())
            {
                if (elem.Expression.ToString() != dictText) continue;
                if (elem.ArgumentList.Arguments.Count != 1) continue;
                if (!SyntaxNodeHelpers.TryGetSimpleIdentifier(elem.ArgumentList.Arguments[0].Expression, out var idxId)
                    || idxId != keyVar)
                {
                    continue;
                }

                if (elem.Parent is AssignmentExpressionSyntax assign && assign.Left == elem)
                {
                    hasMutation = true;
                    break;
                }
                if (elem.Parent is PrefixUnaryExpressionSyntax or PostfixUnaryExpressionSyntax)
                {
                    hasMutation = true;
                    break;
                }

                hasReadLookup = true;
            }

            if (!hasReadLookup || hasMutation) continue;

            foreach (var inv in fe.Statement.DescendantNodes().OfType<InvocationExpressionSyntax>())
            {
                if (inv.Expression is MemberAccessExpressionSyntax m
                    && m.Expression.ToString() == dictText
                    && m.Name.Identifier.Text is "Remove" or "TryRemove" or "Add" or "TryAdd" or "Clear")
                {
                    hasMutation = true;
                    break;
                }
            }

            if (hasMutation) continue;

            Add(
                rule: "cs-dictionary-keys-then-indexer-loop",
                severity: "high",
                score: 82,
                node: fe,
                message: $"Iterating `{dictText}.Keys` and indexing `{dictText}[{keyVar}]` inside the loop re-hashes every key on every iteration.",
                fix: $"Iterate `foreach (var ({keyVar}, value) in {dictText})` directly to access both key and value with zero hash lookups."
            );
        }
    }

    private bool IsLikelyCollectionOrNonStringReceiver(ExpressionSyntax expr)
    {
        if (SyntaxNodeHelpers.TryGetSimpleIdentifier(expr, out var id))
        {
            if (_methodStack.Count > 0)
            {
                var ctx = _methodStack.Peek();
                if (ctx.StringLocals.Contains(id)) return false;
                if (ctx.NonStringLocals.Contains(id) || ctx.HashOrSetLocals.Contains(id) || ctx.KnownCollectionParamsOrLocals.Contains(id))
                {
                    return true;
                }
            }
            if (IsKnownLinearList(id) || IsKnownDict(id) || IsKnownConcurrentDict(id) || IsKnownHashSet(id))
            {
                return true;
            }
            if (id.EndsWith('s')
                && id is not ("s" or "str" or "pos" or "os" or "dns" or "tls" or "css" or "rss" or "class" or "address" or "status" or "alias" or "prefix" or "suffix")
                && (id.Contains("list", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("set", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("items", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("keys", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("values", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("names", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("tokens", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("tags", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("headers", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("args", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("parts", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("lines", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("chars", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("bytes", StringComparison.OrdinalIgnoreCase)
                    || id.Contains("array", StringComparison.OrdinalIgnoreCase)
                    || id.Equals("ids", StringComparison.OrdinalIgnoreCase)
                    || id.EndsWith("Ids", StringComparison.Ordinal)
                    || id.EndsWith("Rules", StringComparison.OrdinalIgnoreCase)
                    || id.EndsWith("Files", StringComparison.OrdinalIgnoreCase)
                    || id.EndsWith("Paths", StringComparison.OrdinalIgnoreCase)
                    || id.EndsWith("Nodes", StringComparison.OrdinalIgnoreCase)
                    || id.EndsWith("Types", StringComparison.OrdinalIgnoreCase)
                    || id.EndsWith("Entries", StringComparison.OrdinalIgnoreCase)
                    || id.EndsWith("Fields", StringComparison.OrdinalIgnoreCase)
                    || id.EndsWith("Errors", StringComparison.OrdinalIgnoreCase)
                    || id.EndsWith("Words", StringComparison.OrdinalIgnoreCase)
                    || id.EndsWith("Elements", StringComparison.OrdinalIgnoreCase)
                    || id.EndsWith("Columns", StringComparison.OrdinalIgnoreCase)
                    || id.EndsWith("Rows", StringComparison.OrdinalIgnoreCase)))
            {
                return true;
            }
        }

        // For Contains("x"), require the receiver to look string-like so List<string>.Contains(",") doesn't false-positive
        return false;
    }

    private bool IsKnownDict(string name)
    {
        if (_methodStack.Count > 0 && _methodStack.Peek().DictLocals.Contains(name)) return true;
        foreach (var tc in _typeCtxStack)
        {
            if (tc.DictMembers.Contains(name)) return true;
        }
        return false;
    }

    private bool IsKnownHashSet(string name)
    {
        if (_methodStack.Count > 0 && _methodStack.Peek().HashOrSetLocals.Contains(name)) return true;
        foreach (var tc in _typeCtxStack)
        {
            if (tc.HashSetMembers.Contains(name)) return true;
        }
        return false;
    }

    private static string EscapeCharForFix(char c) => c switch
    {
        '\'' => "\\'",
        '\\' => "\\\\",
        '\n' => "\\n",
        '\r' => "\\r",
        '\t' => "\\t",
        _ => c.ToString(),
    };

    private static bool IsInsideCacheFactoryLambda(SyntaxNode node)
    {
        for (var cur = node.Parent; cur != null; cur = cur.Parent)
        {
            if (cur is LambdaExpressionSyntax
                && cur.Parent is ArgumentSyntax { Parent: ArgumentListSyntax { Parent: InvocationExpressionSyntax inv } }
                && inv.Expression is MemberAccessExpressionSyntax ma
                && ma.Name.Identifier.Text is "GetOrAdd" or "AddOrUpdate" or "GetOrCreate" or "GetOrCreateAsync")
            {
                return true;
            }
        }
        return false;
    }
}
