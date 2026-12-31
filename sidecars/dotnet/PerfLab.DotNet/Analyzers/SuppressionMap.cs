namespace PerfLab.DotNet.Analyzers;

/// <summary>
/// Fast, zero-overhead inline suppression map supporting:
/// - `// perf-lab-ignore` or `// perf-lab-ignore rule-a, rule-b` (same line or next line)
/// - `// perf-lab-disable-next-line [rule-a, rule-b]`
/// - `#pragma warning disable rule-id` ... `#pragma warning restore rule-id`
/// </summary>
internal sealed class SuppressionMap
{
    private static readonly SuppressionMap Empty = new(null, null);

    // line -> set of suppressed rule IDs (or "*" for all rules)
    private readonly Dictionary<int, HashSet<string>>? _lineSuppressions;
    private readonly List<(int StartLine, int EndLine, HashSet<string> Rules)>? _pragmaRanges;

    private SuppressionMap(
        Dictionary<int, HashSet<string>>? lineSuppressions,
        List<(int StartLine, int EndLine, HashSet<string> Rules)>? pragmaRanges)
    {
        _lineSuppressions = lineSuppressions;
        _pragmaRanges = pragmaRanges;
    }

    public static SuppressionMap Parse(string sourceText)
    {
        var span = sourceText.AsSpan();
        var hasComment = span.Contains("perf-lab-ignore".AsSpan(), StringComparison.OrdinalIgnoreCase)
            || span.Contains("perf-lab-disable".AsSpan(), StringComparison.OrdinalIgnoreCase);
        var hasPragma = span.Contains("#pragma warning disable".AsSpan(), StringComparison.Ordinal);

        if (!hasComment && !hasPragma)
        {
            return Empty;
        }

        Dictionary<int, HashSet<string>>? lines = null;
        List<(int StartLine, int EndLine, HashSet<string> Rules)>? ranges = null;
        Dictionary<string, int>? openPragmas = null;

        var lineNo = 0;
        var pos = 0;
        while (pos <= sourceText.Length)
        {
            lineNo++;
            var nl = sourceText.IndexOf('\n', pos);
            var end = nl < 0 ? sourceText.Length : nl;
            var lineSpan = sourceText.AsSpan(pos, end - pos).Trim();
            pos = nl < 0 ? sourceText.Length + 1 : nl + 1;

            if (lineSpan.IsEmpty) continue;

            if (hasComment)
            {
                var commentIdx = lineSpan.IndexOf("//".AsSpan(), StringComparison.Ordinal);
                if (commentIdx >= 0)
                {
                    var comment = lineSpan[(commentIdx + 2)..].Trim();
                    if (TryExtractDirective(comment, "perf-lab-disable-next-line", out var nextRules))
                    {
                        lines ??= new Dictionary<int, HashSet<string>>();
                        AddLineRules(lines, lineNo + 1, nextRules);
                    }
                    else if (TryExtractDirective(comment, "perf-lab-ignore", out var ignoreRules))
                    {
                        lines ??= new Dictionary<int, HashSet<string>>();
                        // Applies to current line (inline trailing comment) and next line (standalone comment above)
                        AddLineRules(lines, lineNo, ignoreRules);
                        if (commentIdx == 0)
                        {
                            AddLineRules(lines, lineNo + 1, ignoreRules);
                        }
                    }
                }
            }

            if (hasPragma && lineSpan.StartsWith("#pragma warning ".AsSpan(), StringComparison.Ordinal))
            {
                var rest = lineSpan["#pragma warning ".Length..].Trim();
                if (rest.StartsWith("disable".AsSpan(), StringComparison.Ordinal))
                {
                    var ids = ParseRuleIds(rest["disable".Length..]);
                    openPragmas ??= new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
                    foreach (var id in ids)
                    {
                        if (id.StartsWith("cs-", StringComparison.OrdinalIgnoreCase)
                            || id.StartsWith("il-", StringComparison.OrdinalIgnoreCase)
                            || id.StartsWith("PLAB", StringComparison.OrdinalIgnoreCase))
                        {
                            openPragmas.TryAdd(id, lineNo);
                        }
                    }
                }
                else if (rest.StartsWith("restore".AsSpan(), StringComparison.Ordinal) && openPragmas is { Count: > 0 })
                {
                    var ids = ParseRuleIds(rest["restore".Length..]);
                    if (ids.Count == 1 && ids.Contains("*"))
                    {
                        ranges ??= new List<(int, int, HashSet<string>)>();
                        foreach (var kv in openPragmas)
                        {
                            ranges.Add((kv.Value, lineNo, new HashSet<string>(StringComparer.OrdinalIgnoreCase) { kv.Key }));
                        }
                        openPragmas.Clear();
                    }
                    else
                    {
                        foreach (var id in ids)
                        {
                            if (openPragmas.Remove(id, out var startLine))
                            {
                                ranges ??= new List<(int, int, HashSet<string>)>();
                                ranges.Add((startLine, lineNo, new HashSet<string>(StringComparer.OrdinalIgnoreCase) { id }));
                            }
                        }
                    }
                }
            }
        }

        if (openPragmas is { Count: > 0 })
        {
            ranges ??= new List<(int, int, HashSet<string>)>();
            foreach (var kv in openPragmas)
            {
                ranges.Add((kv.Value, int.MaxValue, new HashSet<string>(StringComparer.OrdinalIgnoreCase) { kv.Key }));
            }
        }

        return (lines == null && ranges == null) ? Empty : new SuppressionMap(lines, ranges);
    }

    public bool IsSuppressed(string ruleId, int line)
    {
        if (_lineSuppressions != null && _lineSuppressions.TryGetValue(line, out var set))
        {
            if (set.Contains("*") || set.Contains(ruleId)) return true;
        }
        if (_pragmaRanges != null)
        {
            foreach (var (start, end, rules) in _pragmaRanges)
            {
                if (line >= start && line <= end && (rules.Contains("*") || rules.Contains(ruleId)))
                {
                    return true;
                }
            }
        }
        return false;
    }

    private static bool TryExtractDirective(ReadOnlySpan<char> comment, string keyword, out HashSet<string> rules)
    {
        if (comment.StartsWith(keyword.AsSpan(), StringComparison.OrdinalIgnoreCase))
        {
            var tail = comment[keyword.Length..].Trim();
            if (tail.StartsWith(":".AsSpan(), StringComparison.Ordinal)) tail = tail[1..].Trim();
            // Strip optional trailing explanation after `--` or `(`
            var dashIdx = tail.IndexOf("--".AsSpan(), StringComparison.Ordinal);
            if (dashIdx >= 0) tail = tail[..dashIdx].Trim();
            rules = ParseRuleIds(tail);
            return true;
        }
        rules = null!;
        return false;
    }

    private static HashSet<string> ParseRuleIds(ReadOnlySpan<char> tail)
    {
        var result = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (tail.IsEmpty)
        {
            result.Add("*");
            return result;
        }

        var i = 0;
        while (i < tail.Length)
        {
            while (i < tail.Length && (char.IsWhiteSpace(tail[i]) || tail[i] == ',')) i++;
            var start = i;
            while (i < tail.Length && (char.IsLetterOrDigit(tail[i]) || tail[i] == '-' || tail[i] == '_')) i++;
            if (i > start)
            {
                result.Add(tail[start..i].ToString());
            }
            else
            {
                break;
            }
        }

        if (result.Count == 0) result.Add("*");
        return result;
    }

    private static void AddLineRules(Dictionary<int, HashSet<string>> map, int line, HashSet<string> rules)
    {
        if (!map.TryGetValue(line, out var existing))
        {
            map[line] = new HashSet<string>(rules, StringComparer.OrdinalIgnoreCase);
            return;
        }
        foreach (var r in rules) existing.Add(r);
    }
}
