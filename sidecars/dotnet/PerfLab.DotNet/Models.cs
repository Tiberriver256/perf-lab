using System.Text.Json.Serialization;

namespace PerfLab.DotNet;

public sealed class ScanOptions
{
    public string RootDir { get; set; } = Directory.GetCurrentDirectory();
    public List<string> Include { get; set; } = new();
    public HashSet<string> Only { get; set; } = new(StringComparer.OrdinalIgnoreCase);
    public HashSet<string> Skip { get; set; } = new(StringComparer.OrdinalIgnoreCase);
    public List<string> Assemblies { get; set; } = new();
    public bool RunRoslyn { get; set; } = true;
    public bool RunIl { get; set; } = true;
    public bool RunSymbolic { get; set; }
    public bool IncludeTests { get; set; }
    public bool TestsOnly { get; set; }
    public int SymbolicMaxTargets { get; set; } = 50;
    public int SymbolicTimeoutMs { get; set; } = 15000;
    public bool Verbose { get; set; }
}

public sealed record Finding(
    [property: JsonPropertyName("tool")] string Tool,
    [property: JsonPropertyName("rule")] string Rule,
    [property: JsonPropertyName("severity")] string Severity,
    [property: JsonPropertyName("score")] int Score,
    [property: JsonPropertyName("file")] string File,
    [property: JsonPropertyName("line")] int Line,
    [property: JsonPropertyName("fn")] string Fn,
    [property: JsonPropertyName("message")] string Message,
    [property: JsonPropertyName("fix")] string Fix
);

public sealed record AnalyzerRun(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("group")] string Group,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("ms")] long Ms,
    [property: JsonPropertyName("count")] int Count,
    [property: JsonPropertyName("error")] string? Error = null
);

public sealed record SymbolicTargetReport(
    [property: JsonPropertyName("file")] string File,
    [property: JsonPropertyName("fn")] string Fn,
    [property: JsonPropertyName("cpuAlpha")] double CpuAlpha,
    [property: JsonPropertyName("cpuR2")] double CpuR2,
    [property: JsonPropertyName("allocAlpha")] double AllocAlpha,
    [property: JsonPropertyName("allocR2")] double AllocR2,
    [property: JsonPropertyName("bytesAtMaxN")] long BytesAtMaxN,
    [property: JsonPropertyName("msAtMaxN")] double MsAtMaxN,
    [property: JsonPropertyName("isSuperlinearCpu")] bool IsSuperlinearCpu,
    [property: JsonPropertyName("isSuperlinearAlloc")] bool IsSuperlinearAlloc
);

public sealed record ScanReport(
    [property: JsonPropertyName("version")] string Version,
    [property: JsonPropertyName("engine")] string Engine,
    [property: JsonPropertyName("dotnetVersion")] string DotnetVersion,
    [property: JsonPropertyName("filesScanned")] int FilesScanned,
    [property: JsonPropertyName("assembliesScanned")] int AssembliesScanned,
    [property: JsonPropertyName("runs")] List<AnalyzerRun> Runs,
    [property: JsonPropertyName("findings")] List<Finding> Findings,
    [property: JsonPropertyName("symbolicTargets")] List<SymbolicTargetReport>? SymbolicTargets = null
);

public static class PathFilters
{
    private static readonly System.Collections.Frozen.FrozenSet<string> IgnoredDirNames =
        System.Collections.Frozen.FrozenSet.ToFrozenSet(
        [
            ".git",
            ".github",
            ".vs",
            ".vscode",
            ".idea",
            ".claude",
            ".cursor",
            "bin",
            "obj",
            "node_modules",
            "packages",
            "artifacts",
            "TestResults",
            ".artifacts",
        ],
        StringComparer.OrdinalIgnoreCase);

    public static bool IsIgnoredDirectory(string dirName) =>
        (dirName.Length > 0 && dirName[0] == '.') || IgnoredDirNames.Contains(dirName);

    public static bool IsGeneratedFile(string relPath)
    {
        var span = relPath.AsSpan();
        return span.EndsWith(".g.cs".AsSpan(), StringComparison.OrdinalIgnoreCase)
            || span.EndsWith(".g.i.cs".AsSpan(), StringComparison.OrdinalIgnoreCase)
            || span.EndsWith(".Designer.cs".AsSpan(), StringComparison.OrdinalIgnoreCase)
            || span.EndsWith(".generated.cs".AsSpan(), StringComparison.OrdinalIgnoreCase)
            || span.EndsWith("AssemblyInfo.cs".AsSpan(), StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsTestOrBenchmarkFile(string relPath)
    {
        var span = relPath.AsSpan();
        ReadOnlySpan<char> lastSeg = span;
        var pos = 0;

        while (pos < span.Length)
        {
            while (pos < span.Length && (span[pos] == '/' || span[pos] == '\\')) pos++;
            if (pos >= span.Length) break;

            var start = pos;
            while (pos < span.Length && span[pos] != '/' && span[pos] != '\\') pos++;
            var seg = span[start..pos];
            lastSeg = seg;

            if (IsTestDirectorySegment(seg))
            {
                return true;
            }
        }

        return lastSeg.EndsWith("Tests.cs".AsSpan(), StringComparison.OrdinalIgnoreCase)
            || lastSeg.EndsWith("Test.cs".AsSpan(), StringComparison.OrdinalIgnoreCase)
            || lastSeg.EndsWith("Benchmark.cs".AsSpan(), StringComparison.OrdinalIgnoreCase)
            || lastSeg.EndsWith("Benchmarks.cs".AsSpan(), StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsTestDirectorySegment(ReadOnlySpan<char> seg) =>
        seg.Equals("test".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("tests".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("testing".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("testassets".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("fuzzing".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("stress".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("tools".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("codegenerator".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("bench".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("benchmark".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("benchmarks".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("benchmarkapps".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("microbenchmarks".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("perf".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("samples".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("samplesapp".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("examples".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("testutils".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Equals("testingsupport".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.StartsWith("IntegrationTesting".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.StartsWith("UITest.".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.EndsWith("Tests".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Contains("Tests.".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.EndsWith("LoadTest".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.EndsWith("Stress".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.EndsWith(".Test".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.EndsWith(".Testing".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Contains(".Testing.".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.EndsWith(".TestKit".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Contains(".Examples.".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Contains(".DeviceTests.".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.EndsWith(".Docs".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Contains(".Docs.".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Contains(".Demo.".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Contains("Demo_Shared".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.EndsWith(".IntegrationTesting".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.Contains(".IntegrationTesting.".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.EndsWith(".IntegrationTests".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.EndsWith(".Microbenchmarks".AsSpan(), StringComparison.OrdinalIgnoreCase)
        || seg.EndsWith(".Benchmarks".AsSpan(), StringComparison.OrdinalIgnoreCase);

    public static List<string> EnumerateCSharpFiles(string rootDir, List<string> include, bool includeTests, bool testsOnly)
    {
        var absRoot = Path.GetFullPath(rootDir);
        var searchRoots = new List<string>();
        if (include.Count > 0 && !(include.Count == 1 && include[0] == "."))
        {
            foreach (var rel in include)
            {
                var candidate = Path.GetFullPath(Path.Combine(absRoot, rel));
                if (Directory.Exists(candidate))
                {
                    searchRoots.Add(candidate);
                }
            }
        }
        if (searchRoots.Count == 0)
        {
            searchRoots.Add(absRoot);
        }

        var results = new List<string>();
        var stack = new Stack<string>(searchRoots);
        var visited = new HashSet<string>(StringComparer.Ordinal);

        while (stack.Count > 0)
        {
            var current = stack.Pop();
            if (!visited.Add(current)) continue;

            try
            {
                foreach (var dir in Directory.EnumerateDirectories(current))
                {
                    var name = Path.GetFileName(dir);
                    if (IsIgnoredDirectory(name)) continue;
                    stack.Push(dir);
                }

                foreach (var file in Directory.EnumerateFiles(current, "*.cs"))
                {
                    var relPath = Path.GetRelativePath(absRoot, file);
                    if (IsGeneratedFile(relPath)) continue;

                    var isTest = IsTestOrBenchmarkFile(relPath);
                    if (testsOnly && !isTest) continue;
                    if (!includeTests && !testsOnly && isTest) continue;

                    results.Add(file);
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // Skip unreadable directories safely.
            }
        }

        results.Sort(StringComparer.Ordinal);
        return results;
    }
}
