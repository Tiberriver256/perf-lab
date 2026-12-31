using System.Collections.Concurrent;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;

namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// High-precision, zero-build Roslyn syntax analyzer for C# performance &amp; allocation anti-patterns.
/// Rules are mined from real merged commits in dotnet/efcore, dotnet/aspnetcore, and core .NET libraries.
/// </summary>
public static class RoslynSyntaxAnalyzer
{
    public const string ToolId = "dotnet-roslyn";

    private static readonly CSharpParseOptions ParseOptions =
        CSharpParseOptions.Default.WithLanguageVersion(LanguageVersion.Preview);

    public static (List<Finding> Findings, int FilesScanned) AnalyzeDirectory(
        string rootDir,
        List<string> include,
        bool includeTests,
        bool testsOnly)
    {
        var absRoot = Path.GetFullPath(rootDir);
        var files = PathFilters.EnumerateCSharpFiles(absRoot, include, includeTests, testsOnly);
        var bag = new ConcurrentBag<Finding>();

        Parallel.ForEach(files, file =>
        {
            try
            {
                var source = File.ReadAllText(file);
                var relPath = Path.GetRelativePath(absRoot, file).Replace('\\', '/');
                var fileFindings = AnalyzeSource(source, relPath);
                foreach (var f in fileFindings)
                {
                    bag.Add(f);
                }
            }
            catch
            {
                // Never crash the whole repo scan on a single unreadable file.
            }
        });

        var list = bag.ToList();
        list.Sort((a, b) =>
        {
            var cmp = b.Score.CompareTo(a.Score);
            if (cmp != 0) return cmp;
            cmp = string.Compare(a.File, b.File, StringComparison.Ordinal);
            return cmp != 0 ? cmp : a.Line.CompareTo(b.Line);
        });
        return (list, files.Count);
    }

    public static List<Finding> AnalyzeSource(string sourceText, string relPath)
    {
        var tree = CSharpSyntaxTree.ParseText(sourceText, ParseOptions, path: relPath);
        var root = tree.GetCompilationUnitRoot();
        var walker = new PerfSyntaxWalker(relPath);
        walker.Visit(root);
        return walker.Findings;
    }

    private sealed class PerfSyntaxWalker(string relPath) : CSharpSyntaxWalker
    {
        public List<Finding> Findings { get; } = new();

        private readonly Stack<string> _typeStack = new();
        private readonly Stack<HashSet<string>> _typeStaticMembersStack = new();
        private readonly Stack<MethodContext> _methodStack = new();
        private int _loopDepth;
        private int _lockDepth;

        private sealed class MethodContext
        {
            public required string Name { get; init; }
            public bool IsAsync { get; init; }
            public bool HasWhenAny { get; set; }
            public HashSet<string> CheckedCompletedTasks { get; } = new(StringComparer.Ordinal);
            public HashSet<string> ReportedStringConcatVars { get; } = new(StringComparer.Ordinal);
            public HashSet<string> OutOrRefParams { get; } = new(StringComparer.Ordinal);
            public Dictionary<string, int> LocalDeclLoopDepth { get; } = new(StringComparer.Ordinal);
            public HashSet<string> StringLocals { get; } = new(StringComparer.Ordinal);
            public HashSet<string> NonStringLocals { get; } = new(StringComparer.Ordinal);
            public HashSet<string> KnownCollectionParamsOrLocals { get; } = new(StringComparer.Ordinal);
            public HashSet<string> HashOrSetLocals { get; } = new(StringComparer.Ordinal);
        }

        private string CurrentFn
        {
            get
            {
                var typeName = _typeStack.Count > 0 ? _typeStack.Peek() : "<global>";
                var methodName = _methodStack.Count > 0 ? _methodStack.Peek().Name : "<ctor/init>";
                return $"{typeName}.{methodName}";
            }
        }

        private static int LineOf(SyntaxNode node) =>
            node.GetLocation().GetLineSpan().StartLinePosition.Line + 1;

        private void Add(string rule, string severity, int score, SyntaxNode node, string message, string fix)
        {
            Findings.Add(new Finding(
                Tool: ToolId,
                Rule: rule,
                Severity: severity,
                Score: score,
                File: relPath,
                Line: LineOf(node),
                Fn: CurrentFn,
                Message: message,
                Fix: fix));
        }

        private bool IsInsideColdErrorOrThrowBlock(SyntaxNode node)
        {
            if (_methodStack.Count > 0)
            {
                var m = _methodStack.Peek().Name;
                if (m.StartsWith("Throw", StringComparison.Ordinal)
                    || m.EndsWith("ErrorMessage", StringComparison.Ordinal))
                {
                    return true;
                }
            }

            foreach (var anc in node.Ancestors())
            {
                if (anc is ThrowStatementSyntax or ThrowExpressionSyntax) return true;
                if (anc is ObjectCreationExpressionSyntax obj)
                {
                    var t = obj.Type.ToString();
                    if (t.EndsWith("Exception", StringComparison.Ordinal)) return true;
                }
                // Cold error block ending unconditionally in `throw ...;` (e.g. `var msg = ...; throw new ...Exception(msg);`)
                if (anc is BlockSyntax block && block.Statements.Count > 0
                    && block.Statements[^1] is ThrowStatementSyntax)
                {
                    return true;
                }
                if (anc is MethodDeclarationSyntax or ConstructorDeclarationSyntax or LocalFunctionStatementSyntax)
                {
                    break;
                }
            }
            return false;
        }

        private static bool IsInsideExpressionTreeOrDebugAssert(SyntaxNode node)
        {
            foreach (var anc in node.Ancestors())
            {
                if (anc is InvocationExpressionSyntax inv)
                {
                    var exprText = inv.Expression.ToString();
                    if (exprText.StartsWith("Debug.Assert", StringComparison.Ordinal)
                        || exprText.StartsWith("Trace.", StringComparison.Ordinal))
                    {
                        return true;
                    }
                }
            }
            return false;
        }

        private static HashSet<string> CollectStaticMembers(TypeDeclarationSyntax node)
        {
            var set = new HashSet<string>(StringComparer.Ordinal);
            foreach (var member in node.Members)
            {
                if (member is FieldDeclarationSyntax field
                    && (field.Modifiers.Any(SyntaxKind.StaticKeyword) || field.Modifiers.Any(SyntaxKind.ConstKeyword)))
                {
                    foreach (var v in field.Declaration.Variables)
                    {
                        set.Add(v.Identifier.Text);
                    }
                }
                else if (member is PropertyDeclarationSyntax prop && prop.Modifiers.Any(SyntaxKind.StaticKeyword))
                {
                    set.Add(prop.Identifier.Text);
                }
            }
            return set;
        }

        private bool IsStaticMemberOfEnclosingType(string name)
        {
            foreach (var set in _typeStaticMembersStack)
            {
                if (set.Contains(name)) return true;
            }
            return false;
        }

        public override void VisitClassDeclaration(ClassDeclarationSyntax node)
        {
            _typeStack.Push(node.Identifier.Text);
            _typeStaticMembersStack.Push(CollectStaticMembers(node));
            base.VisitClassDeclaration(node);
            _typeStaticMembersStack.Pop();
            _typeStack.Pop();
        }

        public override void VisitStructDeclaration(StructDeclarationSyntax node)
        {
            _typeStack.Push(node.Identifier.Text);
            _typeStaticMembersStack.Push(CollectStaticMembers(node));
            base.VisitStructDeclaration(node);
            _typeStaticMembersStack.Pop();
            _typeStack.Pop();
        }

        public override void VisitRecordDeclaration(RecordDeclarationSyntax node)
        {
            _typeStack.Push(node.Identifier.Text);
            _typeStaticMembersStack.Push(CollectStaticMembers(node));
            base.VisitRecordDeclaration(node);
            _typeStaticMembersStack.Pop();
            _typeStack.Pop();
        }

        private void VisitCallable(
            string name,
            bool isAsync,
            ParameterListSyntax? parameters,
            SyntaxNode? body,
            ArrowExpressionClauseSyntax? exprBody)
        {
            var ctx = new MethodContext { Name = name, IsAsync = isAsync };
            if (parameters != null)
            {
                foreach (var p in parameters.Parameters)
                {
                    var t = p.Type?.ToString() ?? "";
                    var id = p.Identifier.Text;
                    ClassifyType(ctx, id, t);
                    if (p.Modifiers.Any(SyntaxKind.OutKeyword) || p.Modifiers.Any(SyntaxKind.RefKeyword))
                    {
                        ctx.OutOrRefParams.Add(id);
                    }
                }
            }

            var rootBody = (SyntaxNode?)body ?? exprBody;
            if (isAsync && rootBody != null)
            {
                ctx.HasWhenAny = rootBody.DescendantNodes()
                    .OfType<InvocationExpressionSyntax>()
                    .Any(inv => inv.Expression is MemberAccessExpressionSyntax m && m.Name.Identifier.Text == "WhenAny");

                foreach (var ma in rootBody.DescendantNodes().OfType<MemberAccessExpressionSyntax>())
                {
                    if (ma.Name.Identifier.Text is "IsCompleted" or "IsCompletedSuccessfully" or "Status")
                    {
                        ctx.CheckedCompletedTasks.Add(ma.Expression.ToString());
                    }
                }
            }

            _methodStack.Push(ctx);
            var savedLoop = _loopDepth;
            var savedLock = _lockDepth;
            _loopDepth = 0;
            _lockDepth = 0;

            if (body != null)
            {
                CheckMethodLevelPatterns(body, ctx);
                Visit(body);
            }
            else if (exprBody != null)
            {
                CheckMethodLevelPatterns(exprBody, ctx);
                Visit(exprBody);
            }

            _loopDepth = savedLoop;
            _lockDepth = savedLock;
            _methodStack.Pop();
        }

        private static void ClassifyType(MethodContext ctx, string name, string typeText)
        {
            var clean = typeText.TrimEnd('?');
            if (clean is "string" or "String" or "System.String")
            {
                ctx.StringLocals.Add(name);
                return;
            }

            if (clean.StartsWith("HashSet<", StringComparison.Ordinal)
                || clean.StartsWith("ISet<", StringComparison.Ordinal)
                || clean.StartsWith("IReadOnlySet<", StringComparison.Ordinal)
                || clean.StartsWith("FrozenSet<", StringComparison.Ordinal)
                || clean.StartsWith("ImmutableHashSet<", StringComparison.Ordinal)
                || clean.StartsWith("Dictionary<", StringComparison.Ordinal)
                || clean.StartsWith("IDictionary<", StringComparison.Ordinal)
                || clean.StartsWith("IReadOnlyDictionary<", StringComparison.Ordinal)
                || clean.StartsWith("ConcurrentDictionary<", StringComparison.Ordinal)
                || clean.StartsWith("FrozenDictionary<", StringComparison.Ordinal)
                || clean.StartsWith("SearchValues<", StringComparison.Ordinal))
            {
                ctx.HashOrSetLocals.Add(name);
                ctx.NonStringLocals.Add(name);
                return;
            }

            if (clean.StartsWith("List<", StringComparison.Ordinal)
                || clean.StartsWith("IList<", StringComparison.Ordinal)
                || clean.StartsWith("IReadOnlyList<", StringComparison.Ordinal)
                || clean.StartsWith("IEnumerable<", StringComparison.Ordinal)
                || clean.EndsWith("[]", StringComparison.Ordinal))
            {
                ctx.KnownCollectionParamsOrLocals.Add(name);
                ctx.NonStringLocals.Add(name);
                return;
            }

            if (clean.Length > 0 && clean != "var")
            {
                ctx.NonStringLocals.Add(name);
            }
        }

        public override void VisitMethodDeclaration(MethodDeclarationSyntax node)
        {
            var isAsync = node.Modifiers.Any(SyntaxKind.AsyncKeyword);
            VisitCallable(node.Identifier.Text, isAsync, node.ParameterList, node.Body, node.ExpressionBody);
        }

        public override void VisitConstructorDeclaration(ConstructorDeclarationSyntax node)
        {
            VisitCallable(".ctor", false, node.ParameterList, node.Body, node.ExpressionBody);
        }

        public override void VisitAccessorDeclaration(AccessorDeclarationSyntax node)
        {
            var propName = (node.Parent?.Parent as PropertyDeclarationSyntax)?.Identifier.Text ?? "accessor";
            VisitCallable($"{propName}.{node.Keyword.Text}", false, null, node.Body, node.ExpressionBody);
        }

        public override void VisitLocalDeclarationStatement(LocalDeclarationStatementSyntax node)
        {
            if (_methodStack.Count > 0)
            {
                var ctx = _methodStack.Peek();
                var declType = node.Declaration.Type.ToString();
                foreach (var v in node.Declaration.Variables)
                {
                    var id = v.Identifier.Text;
                    ctx.LocalDeclLoopDepth[id] = _loopDepth;
                    if (declType != "var")
                    {
                        ClassifyType(ctx, id, declType);
                    }
                    else if (v.Initializer?.Value is LiteralExpressionSyntax lit && lit.IsKind(SyntaxKind.StringLiteralExpression))
                    {
                        ctx.StringLocals.Add(id);
                    }
                    else if (v.Initializer?.Value is InterpolatedStringExpressionSyntax)
                    {
                        ctx.StringLocals.Add(id);
                    }
                    else if (v.Initializer?.Value is MemberAccessExpressionSyntax ma && ma.ToString() == "string.Empty")
                    {
                        ctx.StringLocals.Add(id);
                    }
                    else if (v.Initializer?.Value is ObjectCreationExpressionSyntax obj)
                    {
                        ClassifyType(ctx, id, obj.Type.ToString());
                    }
                    else if (v.Initializer?.Value is InvocationExpressionSyntax inv)
                    {
                        var invStr = inv.Expression.ToString();
                        if (invStr.EndsWith(".ToHashSet", StringComparison.Ordinal)
                            || invStr.EndsWith(".ToDictionary", StringComparison.Ordinal)
                            || invStr.EndsWith(".ToFrozenSet", StringComparison.Ordinal)
                            || invStr.EndsWith(".ToFrozenDictionary", StringComparison.Ordinal))
                        {
                            ctx.HashOrSetLocals.Add(id);
                            ctx.NonStringLocals.Add(id);
                        }
                        else if (invStr.EndsWith(".ToList", StringComparison.Ordinal)
                            || invStr.EndsWith(".ToArray", StringComparison.Ordinal))
                        {
                            ctx.KnownCollectionParamsOrLocals.Add(id);
                            ctx.NonStringLocals.Add(id);
                        }
                    }
                }
            }

            base.VisitLocalDeclarationStatement(node);
        }

        private void CheckMethodLevelPatterns(SyntaxNode body, MethodContext ctx)
        {
            // Rule 11 (mined from efcore#39820): ArrayPool.Rent() without matching .Return() in the same method
            // Only targets ArrayPool/MemoryPool (not IDisposable CTS/DbContext pools) and skips `using` and ownership transfers.
            var rentCalls = body.DescendantNodes()
                .OfType<InvocationExpressionSyntax>()
                .Where(inv =>
                {
                    if (inv.Expression is MemberAccessExpressionSyntax ma && ma.Name.Identifier.Text == "Rent")
                    {
                        var target = ma.Expression.ToString();
                        return target.Contains("ArrayPool", StringComparison.Ordinal)
                            || target.Contains("MemoryPool", StringComparison.Ordinal);
                    }
                    return false;
                })
                .ToList();

            if (rentCalls.Count > 0)
            {
                var hasReturnCall = body.DescendantNodes()
                    .OfType<InvocationExpressionSyntax>()
                    .Any(inv => inv.Expression is MemberAccessExpressionSyntax ma && ma.Name.Identifier.Text == "Return");

                if (!hasReturnCall)
                {
                    foreach (var rent in rentCalls)
                    {
                        if (IsStoredInFieldOrReturned(rent, body, ctx)) continue;
                        Add(
                            rule: "cs-arraypool-rent-without-return",
                            severity: "high",
                            score: 86,
                            node: rent,
                            message: $"Pooled buffer rented via `{rent.Expression}` without a matching `.Return(...)` in the same method (leaks pool capacity on every call).",
                            fix: "Return the rented buffer in a `try { ... } finally { pool.Return(buf); }` block so pooled arrays are never leaked."
                        );
                    }
                }
            }
        }

        private static bool IsStoredInFieldOrReturned(InvocationExpressionSyntax rent, SyntaxNode body, MethodContext ctx)
        {
            // Unwrap transparent wrappers like `cond ? pool.Rent(n) : new T[n]` or `(T[])pool.Rent(n)`
            SyntaxNode cur = rent;
            while (cur.Parent is ConditionalExpressionSyntax or ParenthesizedExpressionSyntax or CastExpressionSyntax or BinaryExpressionSyntax)
            {
                cur = cur.Parent;
            }

            // Disposed via `using var x = pool.Rent()` or `using (var x = pool.Rent())`
            if (cur.Ancestors().Take(4).Any(a =>
                a is UsingStatementSyntax
                || (a is LocalDeclarationStatementSyntax lds && lds.UsingKeyword.IsKind(SyntaxKind.UsingKeyword))))
            {
                return true;
            }

            // Directly returned, passed as argument to ownership-taking helper/ctor, or assigned inside an object initializer
            if (cur.Parent is ReturnStatementSyntax or ArrowExpressionClauseSyntax or ArgumentSyntax) return true;
            if (cur.Parent is AssignmentExpressionSyntax assign)
            {
                if (assign.Parent is InitializerExpressionSyntax) return true;
                var left = assign.Left.ToString();
                if (ctx.OutOrRefParams.Contains(left)
                    || left.StartsWith("_", StringComparison.Ordinal)
                    || left.StartsWith("this.", StringComparison.Ordinal)
                    || left.Contains('.', StringComparison.Ordinal))
                {
                    return true;
                }
            }
            if (cur.Parent is EqualsValueClauseSyntax { Parent: VariableDeclaratorSyntax v })
            {
                var varName = v.Identifier.Text;
                foreach (var ret in body.DescendantNodes().OfType<ReturnStatementSyntax>())
                {
                    if (ret.Expression is IdentifierNameSyntax retId && retId.Identifier.Text == varName)
                    {
                        return true;
                    }
                    if (ret.Expression is ObjectCreationExpressionSyntax or ImplicitObjectCreationExpressionSyntax or TupleExpressionSyntax
                        && ret.Expression.DescendantNodes().OfType<IdentifierNameSyntax>().Any(id => id.Identifier.Text == varName))
                    {
                        return true;
                    }
                }
                foreach (var assign2 in body.DescendantNodes().OfType<AssignmentExpressionSyntax>())
                {
                    var l = assign2.Left.ToString();
                    if ((ctx.OutOrRefParams.Contains(l) || l.StartsWith("_", StringComparison.Ordinal) || l.Contains('.', StringComparison.Ordinal) || assign2.Parent is InitializerExpressionSyntax)
                        && assign2.Right.DescendantNodesAndSelf().OfType<IdentifierNameSyntax>().Any(id => id.Identifier.Text == varName))
                    {
                        return true;
                    }
                }
                foreach (var arg in body.DescendantNodes().OfType<ArgumentSyntax>())
                {
                    if (arg.RefKindKeyword.IsKind(SyntaxKind.OutKeyword) || arg.RefKindKeyword.IsKind(SyntaxKind.RefKeyword))
                    {
                        if (arg.Expression.ToString() == varName) return true;
                    }
                    if (arg.Parent?.Parent is ObjectCreationExpressionSyntax or ImplicitObjectCreationExpressionSyntax)
                    {
                        if (arg.Expression is IdentifierNameSyntax id && id.Identifier.Text == varName) return true;
                    }
                }
            }
            return false;
        }

        // Track loop depth accurately: loop header/initializer runs ONCE at outer depth; body runs at _loopDepth + 1.
        public override void VisitForStatement(ForStatementSyntax node)
        {
            if (node.Declaration != null) Visit(node.Declaration);
            foreach (var init in node.Initializers) Visit(init);
            _loopDepth++;
            if (node.Condition != null) Visit(node.Condition);
            foreach (var inc in node.Incrementors) Visit(inc);
            Visit(node.Statement);
            _loopDepth--;
        }

        public override void VisitForEachStatement(ForEachStatementSyntax node)
        {
            // Visit collection expression at OUTER loop depth (runs once before iterating!)
            Visit(node.Expression);

            // Rule 3 (mined from aspnetcore#70148): foreach (var x in localOrParam.ToArray() / .ToList())
            // Only flag direct local/parameter collections (not deferred Get*()/Find*()/Cast<>() method calls that
            // intentionally snapshot mutable backing collections) when the loop body performs no mutations.
            if (node.Expression is InvocationExpressionSyntax inv
                && inv.Expression is MemberAccessExpressionSyntax ma
                && inv.ArgumentList.Arguments.Count == 0
                && ma.Name.Identifier.Text is "ToArray" or "ToList"
                && ma.Expression is IdentifierNameSyntax)
            {
                var receiverName = ma.Expression.ToString();
                var mutatesCollection = node.Statement.DescendantNodes()
                    .OfType<InvocationExpressionSyntax>()
                    .Any(inner =>
                    {
                        if (inner.Expression is MemberAccessExpressionSyntax innerMa)
                        {
                            var m = innerMa.Name.Identifier.Text;
                            if (m.Contains("Remove", StringComparison.Ordinal)
                                || m.Contains("Delete", StringComparison.Ordinal)
                                || m.Contains("Clear", StringComparison.Ordinal)
                                || m.Contains("Dispose", StringComparison.Ordinal)
                                || m.Contains("Add", StringComparison.Ordinal)
                                || m.Contains("Insert", StringComparison.Ordinal)
                                || m.Contains("Set", StringComparison.Ordinal))
                            {
                                return true;
                            }
                        }
                        return false;
                    })
                    || node.Statement.DescendantNodes()
                        .OfType<AssignmentExpressionSyntax>()
                        .Any(a => a.Left is ElementAccessExpressionSyntax ea
                            && ea.Expression.ToString() == receiverName);

                var isFieldSnapshot = receiverName.StartsWith("_", StringComparison.Ordinal) || _lockDepth > 0;

                if (!mutatesCollection && !isFieldSnapshot && !IsInsideColdErrorOrThrowBlock(node))
                {
                    Add(
                        rule: "cs-to-array-for-iteration",
                        severity: _loopDepth > 0 ? "high" : "medium",
                        score: _loopDepth > 0 ? 84 : 68,
                        node: inv,
                        message: $"Unnecessary `.{ma.Name.Identifier.Text}()` materialization inside `foreach` without mutating `{receiverName}` (allocates a copy before iterating).",
                        fix: $"Iterate `{receiverName}` directly without `.{ma.Name.Identifier.Text}()` unless snapshot isolation against concurrent modification is required."
                    );
                }
            }

            _loopDepth++;
            Visit(node.Statement);
            _loopDepth--;
        }

        public override void VisitWhileStatement(WhileStatementSyntax node)
        {
            _loopDepth++;
            base.VisitWhileStatement(node);
            _loopDepth--;
        }

        public override void VisitDoStatement(DoStatementSyntax node)
        {
            _loopDepth++;
            base.VisitDoStatement(node);
            _loopDepth--;
        }

        public override void VisitLockStatement(LockStatementSyntax node)
        {
            _lockDepth++;
            base.VisitLockStatement(node);
            _lockDepth--;
        }

        // Rule 4: String concatenation (+=) in a loop -> O(N^2) allocations
        // Only flags variables declared OUTSIDE the current loop (accumulating across iterations).
        public override void VisitAssignmentExpression(AssignmentExpressionSyntax node)
        {
            if (_loopDepth > 0 && node.IsKind(SyntaxKind.AddAssignmentExpression) && !IsInsideColdErrorOrThrowBlock(node))
            {
                var leftName = node.Left is IdentifierNameSyntax id ? id.Identifier.Text : null;
                var isStringConcat = false;

                if (node.Right is LiteralExpressionSyntax lit && lit.IsKind(SyntaxKind.StringLiteralExpression))
                {
                    isStringConcat = true;
                }
                else if (node.Right is InterpolatedStringExpressionSyntax)
                {
                    isStringConcat = true;
                }
                else if (leftName != null && _methodStack.Count > 0 && _methodStack.Peek().StringLocals.Contains(leftName))
                {
                    isStringConcat = true;
                }

                if (isStringConcat && leftName != null && _methodStack.Count > 0)
                {
                    var ctx = _methodStack.Peek();
                    var isDeclaredInsideCurrentLoop =
                        ctx.LocalDeclLoopDepth.TryGetValue(leftName, out var declDepth) && declDepth >= _loopDepth;

                    if (!isDeclaredInsideCurrentLoop
                        && !ctx.NonStringLocals.Contains(leftName)
                        && ctx.ReportedStringConcatVars.Add(leftName))
                    {
                        Add(
                            rule: "cs-string-concat-in-loop",
                            severity: "high",
                            score: 88,
                            node: node,
                            message: $"String concatenation (`{leftName} += ...`) across loop iterations causes O(N^2) string copies and Gen0/LOH heap churn.",
                            fix: "Use a `StringBuilder` (or `ValueStringBuilder` / `string.Join` / `string.Create`) outside the loop instead of `+=` on `string`."
                        );
                    }
                }
            }

            base.VisitAssignmentExpression(node);
        }

        // Rule 5, 10, 14: Object/array allocations
        public override void VisitObjectCreationExpression(ObjectCreationExpressionSyntax node)
        {
            var typeName = node.Type.ToString();
            var simpleType = typeName.Contains('.') ? typeName[(typeName.LastIndexOf('.') + 1)..] : typeName;

            if (!IsInsideColdErrorOrThrowBlock(node))
            {
                // Rule 5: new Regex(...) inside a loop
                if (simpleType == "Regex" && _loopDepth > 0)
                {
                    Add(
                        rule: "cs-regex-new-in-loop",
                        severity: "critical",
                        score: 94,
                        node: node,
                        message: "`new Regex(...)` instantiated inside a loop recompiles the regex engine on every iteration.",
                        fix: "Hoist the `Regex` to a `static readonly` field or use the `[GeneratedRegex(...)]` source generator."
                    );
                }

                // Rule 10: new HttpClient(...) inside a method (socket exhaustion)
                if (simpleType == "HttpClient" && _methodStack.Count > 0)
                {
                    var isInUsing = node.Ancestors().Take(4).Any(a =>
                        a is UsingStatementSyntax
                        || (a is LocalDeclarationStatementSyntax lds && lds.UsingKeyword.IsKind(SyntaxKind.UsingKeyword)));
                    if (isInUsing || _loopDepth > 0)
                    {
                        Add(
                            rule: "cs-new-httpclient-in-method",
                            severity: _loopDepth > 0 ? "critical" : "high",
                            score: _loopDepth > 0 ? 96 : 86,
                            node: node,
                            message: "Creating and disposing `new HttpClient(...)` per call/loop causes ephemeral socket exhaustion (`TIME_WAIT`) and skips connection pooling.",
                            fix: "Inject `IHttpClientFactory` or reuse a long-lived `HttpClient` / `SocketsHttpHandler` with `PooledConnectionLifetime`."
                        );
                    }
                }
            }

            base.VisitObjectCreationExpression(node);
        }

        // Rule 14 (mined from aspnetcore#70140): new byte[...] / new char[...] inside a loop
        public override void VisitArrayCreationExpression(ArrayCreationExpressionSyntax node)
        {
            if (_loopDepth > 0 && !IsInsideColdErrorOrThrowBlock(node))
            {
                var elemType = node.Type.ElementType.ToString();
                if (elemType is "byte" or "char" && node.Initializer == null)
                {
                    // Skip tiny constant allocations <= 16 bytes or explicit 0-length
                    var rankSize = node.Type.RankSpecifiers.FirstOrDefault()?.Sizes.FirstOrDefault();
                    var isTinyConst = rankSize is LiteralExpressionSyntax lit
                        && lit.Token.Value is int n && n <= 16;

                    // Skip exponential buffer growth patterns (e.g., `new byte[span.Length * 2]`)
                    var isDoublingGrowth = rankSize is BinaryExpressionSyntax bin
                        && bin.IsKind(SyntaxKind.MultiplyExpression)
                        && bin.Right is LiteralExpressionSyntax mulLit && mulLit.Token.Value is int mult && mult == 2;

                    // Skip if returned directly, assigned to a local that is returned from the enclosing block, or stored in a collection
                    var escapesLoop = node.Parent is ReturnStatementSyntax
                        || node.Parent is ArgumentSyntax { Parent.Parent: InvocationExpressionSyntax { Expression: MemberAccessExpressionSyntax { Name.Identifier.Text: "Add" or "Enqueue" or "Push" } } };

                    if (!escapesLoop && node.Parent is EqualsValueClauseSyntax { Parent: VariableDeclaratorSyntax v })
                    {
                        var varName = v.Identifier.Text;
                        var block = node.Ancestors().OfType<BlockSyntax>().FirstOrDefault();
                        if (block != null && block.DescendantNodes().OfType<ReturnStatementSyntax>()
                            .Any(r => r.Expression is IdentifierNameSyntax rid && rid.Identifier.Text == varName))
                        {
                            escapesLoop = true;
                        }
                    }

                    if (!isTinyConst && !isDoublingGrowth && !escapesLoop)
                    {
                        Add(
                            rule: "cs-new-buffer-in-loop",
                            severity: "high",
                            score: 82,
                            node: node,
                            message: $"Allocating `new {elemType}[...]` inside a loop creates per-iteration GC/LOH pressure.",
                            fix: $"Rent a reusable buffer via `ArrayPool<{elemType}>.Shared.Rent(...)` (returned in `finally`) or use `stackalloc {elemType}[...]` for small fixed buffers."
                        );
                    }
                }
            }

            base.VisitArrayCreationExpression(node);
        }

        // Rule 7 & 6: Binary comparisons (.ToLower() == ... and .Count() > 0)
        public override void VisitBinaryExpression(BinaryExpressionSyntax node)
        {
            if (!IsInsideColdErrorOrThrowBlock(node) && !IsInsideExpressionTreeOrDebugAssert(node))
            {
                // Rule 7: a.ToLower() == b / a.ToUpperInvariant() != b
                if (node.IsKind(SyntaxKind.EqualsExpression) || node.IsKind(SyntaxKind.NotEqualsExpression))
                {
                    if (IsCaseAllocatingCall(node.Left) || IsCaseAllocatingCall(node.Right))
                    {
                        Add(
                            rule: "cs-tolower-compare",
                            severity: _loopDepth > 0 ? "high" : "medium",
                            score: _loopDepth > 0 ? 85 : 70,
                            node: node,
                            message: "Case-insensitive comparison using `.ToLower()`/`.ToUpper()` allocates transient strings and can introduce culture-dependent bugs.",
                            fix: "Use `string.Equals(a, b, StringComparison.OrdinalIgnoreCase)` to compare with zero allocations."
                        );
                    }
                }

                // Rule 6: seq.Count() > 0 / seq.Count() == 0 / seq.Count() != 0 / seq.Count() >= 1
                if (node.Kind() is SyntaxKind.GreaterThanExpression
                    or SyntaxKind.GreaterThanOrEqualExpression
                    or SyntaxKind.EqualsExpression
                    or SyntaxKind.NotEqualsExpression
                    or SyntaxKind.LessThanExpression)
                {
                    CheckLinqCountComparison(node.Left, node.Right, node.Kind(), node);
                    CheckLinqCountComparison(node.Right, node.Left, FlipComparison(node.Kind()), node);
                }
            }

            base.VisitBinaryExpression(node);
        }

        private static SyntaxKind FlipComparison(SyntaxKind kind) => kind switch
        {
            SyntaxKind.GreaterThanExpression => SyntaxKind.LessThanExpression,
            SyntaxKind.LessThanExpression => SyntaxKind.GreaterThanExpression,
            SyntaxKind.GreaterThanOrEqualExpression => SyntaxKind.LessThanOrEqualExpression,
            SyntaxKind.LessThanOrEqualExpression => SyntaxKind.GreaterThanOrEqualExpression,
            _ => kind,
        };

        private void CheckLinqCountComparison(ExpressionSyntax lhs, ExpressionSyntax rhs, SyntaxKind op, SyntaxNode fullNode)
        {
            if (lhs is not InvocationExpressionSyntax inv) return;
            if (inv.Expression is not MemberAccessExpressionSyntax ma) return;
            if (ma.Name.Identifier.Text != "Count") return;
            if (inv.ArgumentList.Arguments.Count != 0) return;

            if (rhs is not LiteralExpressionSyntax lit || lit.Token.Value is not int num) return;

            var isEmptinessCheck = (op == SyntaxKind.GreaterThanExpression && num == 0)
                || (op == SyntaxKind.EqualsExpression && num == 0)
                || (op == SyntaxKind.NotEqualsExpression && num == 0)
                || (op == SyntaxKind.GreaterThanOrEqualExpression && num == 1);

            if (!isEmptinessCheck) return;

            Add(
                rule: "cs-linq-count-gt-zero",
                severity: _loopDepth > 0 ? "high" : "medium",
                score: _loopDepth > 0 ? 84 : 72,
                node: fullNode,
                message: "Checking emptiness with LINQ `.Count()` enumerates the entire sequence (O(N)) when the underlying type is not `ICollection`.",
                fix: "Use `.Any()` (O(1) short-circuit) or the `.Count` / `.Length` property directly."
            );
        }

        private static bool IsCaseAllocatingCall(ExpressionSyntax expr)
        {
            return expr is InvocationExpressionSyntax inv
                && inv.ArgumentList.Arguments.Count == 0
                && inv.Expression is MemberAccessExpressionSyntax ma
                && ma.Name.Identifier.Text is "ToLower" or "ToLowerInvariant" or "ToUpper" or "ToUpperInvariant";
        }

        // Rule 8: Sync-over-async (.Result) inside async methods
        public override void VisitMemberAccessExpression(MemberAccessExpressionSyntax node)
        {
            if (node.Name.Identifier.Text == "Result"
                && _methodStack.Count > 0
                && _methodStack.Peek().IsAsync
                && !IsInsideColdErrorOrThrowBlock(node))
            {
                // Avoid false positives when guarded by IsCompleted / IsCompletedSuccessfully on the same receiver,
                // or when accessing Regex Match.Result / ActionResult / validation Result properties.
                var receiver = node.Expression.ToString();
                var looksLikeTask = receiver.EndsWith("Task", StringComparison.OrdinalIgnoreCase)
                    || receiver.EndsWith("Async()", StringComparison.Ordinal)
                    || receiver.Contains("Async(", StringComparison.Ordinal);

                if (looksLikeTask && !IsGuardedByIsCompleted(node, receiver))
                {
                    Add(
                        rule: "cs-sync-over-async",
                        severity: "critical",
                        score: 95,
                        node: node,
                        message: $"Blocking `.Result` on `{receiver}` inside an `async` method causes thread-pool starvation and deadlock risk.",
                        fix: "Use `await` instead of `.Result` so the thread is released while awaiting completion."
                    );
                }
            }

            base.VisitMemberAccessExpression(node);
        }

        private bool IsGuardedByIsCompleted(SyntaxNode node, string receiver)
        {
            if (_methodStack.Count > 0)
            {
                var ctx = _methodStack.Peek();
                if (ctx.HasWhenAny || ctx.CheckedCompletedTasks.Contains(receiver)) return true;
            }
            foreach (var anc in node.Ancestors().Take(8))
            {
                if (anc is IfStatementSyntax ifStmt)
                {
                    var cond = ifStmt.Condition.ToString();
                    if (cond.Contains(receiver, StringComparison.Ordinal)
                        && (cond.Contains("IsCompleted", StringComparison.Ordinal)
                            || cond.Contains("IsCompletedSuccessfully", StringComparison.Ordinal)
                            || cond.Contains("RanToCompletion", StringComparison.Ordinal)))
                    {
                        return true;
                    }
                }
                if (anc is ConditionalExpressionSyntax tern)
                {
                    var cond = tern.Condition.ToString();
                    if (cond.Contains("IsCompleted", StringComparison.Ordinal)
                        || cond.Contains("RanToCompletion", StringComparison.Ordinal))
                    {
                        return true;
                    }
                }
            }
            return false;
        }

        // Invocation rules: Rules 1, 2, 7b, 8b, 12, 13, 15, 16
        public override void VisitInvocationExpression(InvocationExpressionSyntax node)
        {
            if (IsInsideColdErrorOrThrowBlock(node) || IsInsideExpressionTreeOrDebugAssert(node))
            {
                base.VisitInvocationExpression(node);
                return;
            }

            if (node.Expression is MemberAccessExpressionSyntax ma)
            {
                var methodName = ma.Name.Identifier.Text;

                // Rule 1 (mined from aspnetcore#70171): GetCustomAttributes(...).Any(...) or .OfType<T>().Any()
                if (methodName == "Any")
                {
                    if (IsGetCustomAttributesChain(ma.Expression))
                    {
                        Add(
                            rule: "cs-get-custom-attributes-any",
                            severity: _loopDepth > 0 ? "high" : "medium",
                            score: _loopDepth > 0 ? 88 : 78,
                            node: node,
                            message: "Calling `GetCustomAttributes(...).Any(...)` instantiates every attribute on the reflection member just to test existence.",
                            fix: "Use `member.IsDefined(typeof(TAttribute), inherit)` (zero attribute instantiation) or `GetCustomAttributes(typeof(TAttribute), inherit)`."
                        );
                    }
                }

                // Rule 2 (mined from aspnetcore#70224): str.Any(c => !allowed.Contains(c)) / str.All(c => allowed.Contains(c))
                if (methodName is "Any" or "All" && node.ArgumentList.Arguments.Count == 1)
                {
                    if (node.ArgumentList.Arguments[0].Expression is SimpleLambdaExpressionSyntax lambda)
                    {
                        var paramName = lambda.Parameter.Identifier.Text;
                        var containsCall = lambda.Body.DescendantNodesAndSelf()
                            .OfType<InvocationExpressionSyntax>()
                            .FirstOrDefault(inner =>
                                inner.Expression is MemberAccessExpressionSyntax innerMa
                                && innerMa.Name.Identifier.Text == "Contains"
                                && inner.ArgumentList.Arguments.Count == 1
                                && inner.ArgumentList.Arguments[0].Expression.ToString() == paramName);

                        if (containsCall != null)
                        {
                            var containsTarget = ((MemberAccessExpressionSyntax)containsCall.Expression).Expression.ToString();
                            var isHashOrSet = _methodStack.Count > 0 && _methodStack.Peek().HashOrSetLocals.Contains(containsTarget);
                            var isStringOrLinear = (_methodStack.Count > 0 && _methodStack.Peek().StringLocals.Contains(containsTarget))
                                || (_methodStack.Count > 0 && _methodStack.Peek().KnownCollectionParamsOrLocals.Contains(containsTarget))
                                || containsTarget.Contains("Chars", StringComparison.OrdinalIgnoreCase)
                                || containsTarget.Contains("Characters", StringComparison.OrdinalIgnoreCase);

                            if (!isHashOrSet && isStringOrLinear)
                            {
                                Add(
                                    rule: "cs-linq-any-contains-linear",
                                    severity: "high",
                                    score: 84,
                                    node: node,
                                    message: $"`.{methodName}({paramName} => ...{containsTarget}.Contains({paramName}))` performs an O(N*M) nested scan with LINQ delegate overhead.",
                                    fix: "Cache a `SearchValues<char>` (for char checks) or `HashSet<T>`/`FrozenSet<T>` outside the loop for O(1) vectorized lookups."
                                );
                            }
                        }
                    }
                }

                // Rule 7b: str.ToLower().Contains(...) / .StartsWith(...) / .EndsWith(...) / .IndexOf(...)
                if (methodName is "Contains" or "StartsWith" or "EndsWith" or "IndexOf" or "Equals"
                    && IsCaseAllocatingCall(ma.Expression))
                {
                    Add(
                        rule: "cs-tolower-compare",
                        severity: _loopDepth > 0 ? "high" : "medium",
                        score: _loopDepth > 0 ? 85 : 70,
                        node: node,
                        message: $"Calling `.ToLower()`/`.ToUpper()` before `.{methodName}(...)` allocates a throwaway string on every call.",
                        fix: $"Call `.{methodName}(..., StringComparison.OrdinalIgnoreCase)` directly without allocating a lowercased copy."
                    );
                }

                // Rule 8b: .Wait() or .GetAwaiter().GetResult() inside async method
                if (_methodStack.Count > 0 && _methodStack.Peek().IsAsync)
                {
                    if (methodName == "GetResult"
                        && ma.Expression is InvocationExpressionSyntax getAwaiterInv
                        && getAwaiterInv.Expression is MemberAccessExpressionSyntax gaMa
                        && gaMa.Name.Identifier.Text == "GetAwaiter")
                    {
                        var taskExpr = gaMa.Expression.ToString();
                        if (!IsGuardedByIsCompleted(node, taskExpr))
                        {
                            Add(
                                rule: "cs-sync-over-async",
                                severity: "critical",
                                score: 95,
                                node: node,
                                message: $"Blocking `.GetAwaiter().GetResult()` inside an `async` method blocks a thread-pool thread and risks deadlocks.",
                                fix: "Use `await` instead of `.GetAwaiter().GetResult()`."
                            );
                        }
                    }
                    else if (methodName == "Wait" && node.ArgumentList.Arguments.Count == 0)
                    {
                        var target = ma.Expression.ToString();
                        if ((target.EndsWith("Task", StringComparison.OrdinalIgnoreCase)
                                || target.Contains("Async(", StringComparison.Ordinal))
                            && !IsGuardedByIsCompleted(node, target))
                        {
                            Add(
                                rule: "cs-sync-over-async",
                                severity: "critical",
                                score: 94,
                                node: node,
                                message: $"Blocking `.Wait()` on `{target}` inside an `async` method causes thread-pool starvation.",
                                fix: "Use `await` instead of `.Wait()`."
                            );
                        }
                    }
                }

                // Rule 15 (EF Core / LINQ over-materialization): .ToList().Where(...) / .ToList().Count() / .ToList().Take(...) / .ToList().FirstOrDefault(...)
                if (methodName is "Where" or "Take" or "Skip" or "First" or "FirstOrDefault" or "Single" or "SingleOrDefault" or "Any" or "Count"
                    && ma.Expression is InvocationExpressionSyntax prevInv
                    && prevInv.ArgumentList.Arguments.Count == 0
                    && prevInv.Expression is MemberAccessExpressionSyntax prevMa
                    && prevMa.Name.Identifier.Text is "ToList" or "ToArray")
                {
                    Add(
                        rule: "cs-materialize-before-filter",
                        severity: "high",
                        score: 86,
                        node: node,
                        message: $"Materializing via `.{prevMa.Name.Identifier.Text}()` before `.{methodName}(...)` allocates the full collection (or pulls full EF query results) before filtering/slicing.",
                        fix: $"Apply `.{methodName}(...)` before `.{prevMa.Name.Identifier.Text}()` so filtering happens lazily or in SQL."
                    );
                }

                // Rule 13: ConcurrentDictionary.GetOrAdd(key, k => ...captured...) with 2-arg capturing lambda
                if (methodName == "GetOrAdd" && node.ArgumentList.Arguments.Count == 2)
                {
                    var factoryArg = node.ArgumentList.Arguments[1].Expression;
                    if (factoryArg is LambdaExpressionSyntax lambda
                        && !lambda.Modifiers.Any(SyntaxKind.StaticKeyword)
                        && LambdaCapturesOuterState(lambda))
                    {
                        Add(
                            rule: "cs-concurrent-dict-closure-alloc",
                            severity: _loopDepth > 0 ? "high" : "medium",
                            score: _loopDepth > 0 ? 84 : 72,
                            node: node,
                            message: "2-argument `GetOrAdd(key, lambda)` with a capturing lambda allocates a closure + delegate on EVERY lookup (including cache hits).",
                            fix: "Use the 3-argument `GetOrAdd(key, static (k, state) => ..., state)` overload to eliminate closure allocations on cache hits."
                        );
                    }
                }

                // Rule 12: Expensive LINQ materialization / sort inside a loop
                if (_loopDepth > 0 && methodName is "OrderBy" or "OrderByDescending" or "GroupBy")
                {
                    Add(
                        rule: "cs-linq-sort-in-loop",
                        severity: "high",
                        score: 82,
                        node: node,
                        message: $"LINQ `.{methodName}(...)` inside a loop allocates enumerators/buffers and performs O(M log M) sorting per iteration.",
                        fix: "Hoist sorting/grouping outside the loop, pre-index into a `Dictionary`, or sort in place with `List<T>.Sort` / `Array.Sort`."
                    );
                }

                // Rule 16 (mined from aspnetcore#70944 & #70188): Reflection metadata lookup inside a loop
                if (_loopDepth > 0
                    && methodName is "GetCustomAttributes" or "GetCustomAttribute" or "MakeGenericMethod" or "MakeGenericType"
                    && !IsInsideStartupOrMetadataBuilder())
                {
                    Add(
                        rule: "cs-reflection-in-loop",
                        severity: "medium",
                        score: 76,
                        node: node,
                        message: $"Reflection call `.{methodName}(...)` inside a loop incurs repeated metadata lookups and heap allocations per iteration.",
                        fix: "Cache reflection results in a `static` `ConcurrentDictionary` or resolve once outside the loop."
                    );
                }

                // Cache factory lambdas (GetOrAdd / AddOrUpdate) only execute on cache misses, NOT per loop iteration!
                if (methodName is "GetOrAdd" or "AddOrUpdate")
                {
                    Visit(node.Expression);
                    foreach (var arg in node.ArgumentList.Arguments)
                    {
                        if (arg.Expression is LambdaExpressionSyntax)
                        {
                            var savedLoop = _loopDepth;
                            _loopDepth = 0;
                            Visit(arg);
                            _loopDepth = savedLoop;
                        }
                        else
                        {
                            Visit(arg);
                        }
                    }
                    return;
                }
            }

            base.VisitInvocationExpression(node);
        }

        private bool IsInsideStartupOrMetadataBuilder()
        {
            if (_methodStack.Count > 0)
            {
                var m = _methodStack.Peek().Name;
                if (m == ".ctor"
                    || m.StartsWith("Throw", StringComparison.Ordinal)
                    || m.StartsWith("Create", StringComparison.Ordinal)
                    || m.StartsWith("Build", StringComparison.Ordinal)
                    || m.StartsWith("Discover", StringComparison.Ordinal)
                    || m.StartsWith("Initialize", StringComparison.Ordinal)
                    || m.StartsWith("GetCached", StringComparison.Ordinal)
                    || m.StartsWith("Scan", StringComparison.Ordinal)
                    || m.StartsWith("Translate", StringComparison.Ordinal)
                    || m.StartsWith("Format", StringComparison.Ordinal)
                    || m.StartsWith("Visit", StringComparison.Ordinal)
                    || m.StartsWith("TryFlatten", StringComparison.Ordinal)
                    || m.StartsWith("TryMake", StringComparison.Ordinal)
                    || m.StartsWith("Rewrite", StringComparison.Ordinal)
                    || m.StartsWith("ExecuteHosting", StringComparison.Ordinal)
                    || m.StartsWith("GetBuilder", StringComparison.Ordinal))
                {
                    return true;
                }
            }
            if (_typeStack.Count == 0) return false;
            var t = _typeStack.Peek();
            return t.Contains("ModelBuilder", StringComparison.Ordinal)
                || t.Contains("Convention", StringComparison.Ordinal)
                || t.Contains("Generator", StringComparison.Ordinal)
                || t.Contains("Scaffolder", StringComparison.Ordinal)
                || t.Contains("Activator", StringComparison.Ordinal)
                || t.Contains("Registry", StringComparison.Ordinal)
                || t.Contains("Provider", StringComparison.Ordinal)
                || t.Contains("Metadata", StringComparison.Ordinal)
                || t.Contains("Reflection", StringComparison.Ordinal)
                || t.Contains("Factory", StringComparison.Ordinal)
                || t.Contains("Visitor", StringComparison.Ordinal)
                || t.Contains("Cache", StringComparison.Ordinal)
                || t.Contains("Compiler", StringComparison.Ordinal)
                || t.Contains("Rewriter", StringComparison.Ordinal)
                || t.Contains("Processor", StringComparison.Ordinal)
                || t.Contains("Analyzer", StringComparison.Ordinal)
                || t.Contains("Finder", StringComparison.Ordinal)
                || t.Contains("StackTrace", StringComparison.Ordinal)
                || t.Contains("Assembly", StringComparison.Ordinal)
                || t.Contains("Builder", StringComparison.Ordinal);
        }

        private static bool IsGetCustomAttributesChain(ExpressionSyntax expr)
        {
            // Direct: x.GetCustomAttributes(...)
            if (expr is InvocationExpressionSyntax inv
                && inv.Expression is MemberAccessExpressionSyntax ma)
            {
                if (ma.Name.Identifier.Text == "GetCustomAttributes")
                {
                    // Flag specifically when calling GetCustomAttributes(bool) (materializes ALL attributes!)
                    // or GetCustomAttributes() (0 args) — NOT GetCustomAttributes(typeof(T), bool) which is already filtered.
                    if (inv.ArgumentList.Arguments.Count <= 1) return true;
                }
                // Chained: x.GetCustomAttributes(...).OfType<T>() or .Where(...)
                if (ma.Name.Identifier.Text is "OfType" or "Where")
                {
                    return IsGetCustomAttributesChain(ma.Expression);
                }
            }
            return false;
        }

        private bool LambdaCapturesOuterState(LambdaExpressionSyntax lambda)
        {
            // Collect parameters from this lambda AND any nested lambdas inside its body
            var lambdaParams = new HashSet<string>(StringComparer.Ordinal);
            foreach (var l in lambda.DescendantNodesAndSelf().OfType<LambdaExpressionSyntax>())
            {
                if (l is SimpleLambdaExpressionSyntax simple)
                {
                    lambdaParams.Add(simple.Parameter.Identifier.Text);
                }
                else if (l is ParenthesizedLambdaExpressionSyntax paren)
                {
                    foreach (var p in paren.ParameterList.Parameters)
                    {
                        lambdaParams.Add(p.Identifier.Text);
                    }
                }
            }

            var declaredInside = new HashSet<string>(StringComparer.Ordinal);
            foreach (var v in lambda.Body.DescendantNodes().OfType<VariableDeclaratorSyntax>())
            {
                declaredInside.Add(v.Identifier.Text);
            }
            foreach (var d in lambda.Body.DescendantNodes().OfType<SingleVariableDesignationSyntax>())
            {
                declaredInside.Add(d.Identifier.Text);
            }

            // Explicit `this.` capture
            if (lambda.Body.DescendantNodesAndSelf().OfType<ThisExpressionSyntax>().Any())
            {
                return true;
            }

            // Check identifier references that look like local variables or INSTANCE fields (`_foo`, lowercase locals)
            foreach (var id in lambda.Body.DescendantNodesAndSelf().OfType<IdentifierNameSyntax>())
            {
                // Ignore member access RHS (e.g. `foo.Bar` -> ignore `Bar`) and type names / named argument labels
                if (id.Parent is MemberAccessExpressionSyntax ma && ma.Name == id) continue;
                if (id.Parent is NameColonSyntax) continue;
                if (id.Parent is TypeSyntax || id.Parent is ObjectCreationExpressionSyntax) continue;
                if (id.Parent is InvocationExpressionSyntax inv && inv.Expression == id) continue;

                var name = id.Identifier.Text;
                if (lambdaParams.Contains(name) || declaredInside.Contains(name)) continue;
                if (IsStaticMemberOfEnclosingType(name)) continue;
                if (name is "var" or "default" or "nameof" or "typeof" or "null" or "true" or "false" or "_") continue;

                // Instance field `_foo` or camelCase local variable `foo` (not PascalCase static type like `StringComparer` or `Encoding`)
                if (name.StartsWith("_", StringComparison.Ordinal) && name.Length > 1) return true;
                if (char.IsLower(name[0])) return true;
            }

            return false;
        }
    }
}
