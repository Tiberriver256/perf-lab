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
    public bool RunSymbolic { get; set; } = false;
    public bool IncludeTests { get; set; } = false;
    public bool TestsOnly { get; set; } = false;
    public int SymbolicMaxTargets { get; set; } = 50;
    public int SymbolicTimeoutMs { get; set; } = 5000;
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
    private static readonly string[] IgnoredDirNames =
    [
        ".git",
        ".vs",
        ".vscode",
        ".idea",
        "bin",
        "obj",
        "node_modules",
        "packages",
        "artifacts",
        "TestResults",
        ".artifacts",
    ];

    public static bool IsIgnoredDirectory(string dirName)
    {
        foreach (var ignored in IgnoredDirNames)
        {
            if (dirName.Equals(ignored, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    public static bool IsGeneratedFile(string relPath)
    {
        return relPath.EndsWith(".g.cs", StringComparison.OrdinalIgnoreCase)
            || relPath.EndsWith(".g.i.cs", StringComparison.OrdinalIgnoreCase)
            || relPath.EndsWith(".Designer.cs", StringComparison.OrdinalIgnoreCase)
            || relPath.EndsWith(".generated.cs", StringComparison.OrdinalIgnoreCase)
            || relPath.EndsWith("AssemblyInfo.cs", StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsTestOrBenchmarkFile(string relPath)
    {
        var normalized = relPath.Replace('\\', '/');
        var segments = normalized.Split('/', StringSplitOptions.RemoveEmptyEntries);
        foreach (var seg in segments)
        {
            if (seg.Equals("test", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("tests", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("testing", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("testassets", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("fuzzing", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("stress", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("tools", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("codegenerator", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("benchmark", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("benchmarks", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("benchmarkapps", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("microbenchmarks", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("perf", StringComparison.OrdinalIgnoreCase)
                || seg.Equals("samples", StringComparison.OrdinalIgnoreCase)
                || seg.StartsWith("IntegrationTesting", StringComparison.OrdinalIgnoreCase)
                || seg.EndsWith(".Tests", StringComparison.OrdinalIgnoreCase)
                || seg.EndsWith(".Test", StringComparison.OrdinalIgnoreCase)
                || seg.EndsWith(".Testing", StringComparison.OrdinalIgnoreCase)
                || seg.EndsWith(".IntegrationTesting", StringComparison.OrdinalIgnoreCase)
                || seg.Contains(".IntegrationTesting.", StringComparison.OrdinalIgnoreCase)
                || seg.EndsWith(".UnitTests", StringComparison.OrdinalIgnoreCase)
                || seg.EndsWith(".FunctionalTests", StringComparison.OrdinalIgnoreCase)
                || seg.EndsWith(".IntegrationTests", StringComparison.OrdinalIgnoreCase)
                || seg.EndsWith(".Microbenchmarks", StringComparison.OrdinalIgnoreCase)
                || seg.EndsWith(".Benchmarks", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        var fileName = segments.Length > 0 ? segments[^1] : normalized;
        return fileName.EndsWith("Tests.cs", StringComparison.OrdinalIgnoreCase)
            || fileName.EndsWith("Test.cs", StringComparison.OrdinalIgnoreCase)
            || fileName.EndsWith("Benchmark.cs", StringComparison.OrdinalIgnoreCase)
            || fileName.EndsWith("Benchmarks.cs", StringComparison.OrdinalIgnoreCase);
    }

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
                    var relPath = Path.GetRelativePath(absRoot, file).Replace('\\', '/');
                    if (IsGeneratedFile(relPath)) continue;

                    var isTest = IsTestOrBenchmarkFile(relPath);
                    if (testsOnly && !isTest) continue;
                    if (!includeTests && !testsOnly && isTest) continue;

                    results.Add(file);
                }
            }
            catch
            {
                // Skip unreadable directories safely.
            }
        }

        results.Sort(StringComparer.Ordinal);
        return results;
    }
}
