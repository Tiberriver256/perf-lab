using System.Diagnostics;
using System.Text.Json;
using PerfLab.DotNet;
using PerfLab.DotNet.Analyzers;
using PerfLab.DotNet.IlAnalyzers;
using PerfLab.DotNet.Symbolic;

var opts = ParseArgs(args, out var showVersion, out var showList, out var showHelp);

if (showHelp)
{
    Console.WriteLine("""
    Usage: perf-lab-dotnet [scan] [options]

    Zero-bloat .NET performance sidecar for @tiberriver256/perf-lab.
    Outputs unified perf-lab JSON on stdout.

    Options:
      --root <dir>           Repository root to scan (default: cwd)
      --include <a,b,c>      Subdirectories to scan
      --only <id1,id2>       Run only specified analyzers (dotnet-roslyn, dotnet-il, dotnet-symbolic)
      --skip <id1,id2>       Skip specified analyzers
      --assembly <path>      Explicit compiled .dll assembly to analyze with IL / symbolic passes (repeatable)
      --no-il                Skip IL bytecode analysis
      --symbolic             Enable compiled reflection CPU & allocation scaling profiler
      --symbolic-max <n>     Max targets for symbolic profiling (default: 50)
      --include-tests        Include test/benchmark files
      --tests-only           Scan only test/benchmark files
      --list                 List available .NET analyzers
      --version              Print sidecar version
    """);
    return 0;
}

if (showVersion)
{
    Console.WriteLine("0.1.0");
    return 0;
}

if (showList)
{
    Console.WriteLine("dotnet-roslyn          [dotnet  ] Zero-build Roslyn C# AST perf & allocation analyzer (mined from EF Core & ASP.NET Core)");
    Console.WriteLine("dotnet-il              [dotnet  ] Zero-exec ECMA-335 IL bytecode scanner (loop boxing, DisplayClass closures, params arrays)");
    Console.WriteLine("dotnet-symbolic        [dotnet  ] Reflection + JIT-warmed CPU (alpha) & GC allocation (alpha_alloc) scaling profiler");
    return 0;
}

bool ShouldRun(string id, bool defaultEnabled)
{
    if (opts.Only.Count > 0 && !opts.Only.Contains(id)) return false;
    if (opts.Skip.Contains(id)) return false;
    return defaultEnabled || opts.Only.Contains(id);
}

var runs = new List<AnalyzerRun>();
var findings = new List<Finding>();
var filesScanned = 0;
var assembliesScanned = 0;
List<SymbolicTargetReport>? symbolicTargets = null;

// 1. Roslyn C# Syntax Analyzer (zero-build)
if (ShouldRun(RoslynSyntaxAnalyzer.ToolId, opts.RunRoslyn))
{
    var sw = Stopwatch.StartNew();
    try
    {
        var (roslynFindings, count) = RoslynSyntaxAnalyzer.AnalyzeDirectory(
            opts.RootDir, opts.Include, opts.IncludeTests, opts.TestsOnly);
        sw.Stop();
        filesScanned = count;
        findings.AddRange(roslynFindings);
        runs.Add(new AnalyzerRun(RoslynSyntaxAnalyzer.ToolId, "dotnet", "ok", sw.ElapsedMilliseconds, roslynFindings.Count));
    }
    catch (Exception ex)
    {
        sw.Stop();
        runs.Add(new AnalyzerRun(RoslynSyntaxAnalyzer.ToolId, "dotnet", "error", sw.ElapsedMilliseconds, 0, ex.Message));
    }
}
else
{
    runs.Add(new AnalyzerRun(RoslynSyntaxAnalyzer.ToolId, "dotnet", "skipped", 0, 0));
}

// 2. ECMA-335 IL Bytecode Analyzer (zero-exec, scans built .dll + Portable .pdb)
if (ShouldRun(IlBytecodeAnalyzer.ToolId, opts.RunIl))
{
    var sw = Stopwatch.StartNew();
    try
    {
        var (ilFindings, asmCount) = IlBytecodeAnalyzer.AnalyzeDirectory(
            opts.RootDir, opts.Assemblies, opts.IncludeTests, opts.TestsOnly);
        sw.Stop();
        assembliesScanned = asmCount;
        findings.AddRange(ilFindings);
        runs.Add(new AnalyzerRun(
            IlBytecodeAnalyzer.ToolId,
            "dotnet",
            asmCount > 0 ? "ok" : "skipped",
            sw.ElapsedMilliseconds,
            ilFindings.Count));
    }
    catch (Exception ex)
    {
        sw.Stop();
        runs.Add(new AnalyzerRun(IlBytecodeAnalyzer.ToolId, "dotnet", "error", sw.ElapsedMilliseconds, 0, ex.Message));
    }
}
else
{
    runs.Add(new AnalyzerRun(IlBytecodeAnalyzer.ToolId, "dotnet", "skipped", 0, 0));
}

// 3. Compiled Reflection + Scaling/Allocation Profiler (opt-in or when --symbolic + assemblies provided)
if (ShouldRun(DotNetSymbolicProfiler.ToolId, opts.RunSymbolic))
{
    var sw = Stopwatch.StartNew();
    try
    {
        var symFindings = new List<Finding>();
        var symTargets = new List<SymbolicTargetReport>();
        foreach (var asmPath in opts.Assemblies)
        {
            var (f, t) = DotNetSymbolicProfiler.ProfileAssembly(asmPath, opts.RootDir, opts.SymbolicMaxTargets);
            symFindings.AddRange(f);
            symTargets.AddRange(t);
        }
        sw.Stop();
        findings.AddRange(symFindings);
        symbolicTargets = symTargets;
        runs.Add(new AnalyzerRun(
            DotNetSymbolicProfiler.ToolId,
            "dotnet",
            opts.Assemblies.Count > 0 ? "ok" : "skipped",
            sw.ElapsedMilliseconds,
            symFindings.Count));
    }
    catch (Exception ex)
    {
        sw.Stop();
        runs.Add(new AnalyzerRun(DotNetSymbolicProfiler.ToolId, "dotnet", "error", sw.ElapsedMilliseconds, 0, ex.Message));
    }
}

var report = new ScanReport(
    Version: "1",
    Engine: "perf-lab-dotnet",
    DotnetVersion: Environment.Version.ToString(),
    FilesScanned: filesScanned,
    AssembliesScanned: assembliesScanned,
    Runs: runs,
    Findings: findings,
    SymbolicTargets: symbolicTargets
);

var json = JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = false });
Console.WriteLine(json);
return 0;

static ScanOptions ParseArgs(string[] argv, out bool showVersion, out bool showList, out bool showHelp)
{
    showVersion = false;
    showList = false;
    showHelp = false;
    var o = new ScanOptions();

    for (var i = 0; i < argv.Length; i++)
    {
        var a = argv[i];
        if (a is "scan") continue;
        if (a is "-h" or "--help") showHelp = true;
        else if (a is "--version") showVersion = true;
        else if (a is "--list") showList = true;
        else if (a == "--root" && i + 1 < argv.Length) o.RootDir = argv[++i];
        else if (a == "--include" && i + 1 < argv.Length)
            o.Include.AddRange(argv[++i].Split(',', StringSplitOptions.RemoveEmptyEntries));
        else if (a == "--only" && i + 1 < argv.Length)
        {
            foreach (var id in argv[++i].Split(',', StringSplitOptions.RemoveEmptyEntries))
                o.Only.Add(id);
        }
        else if (a == "--skip" && i + 1 < argv.Length)
        {
            foreach (var id in argv[++i].Split(',', StringSplitOptions.RemoveEmptyEntries))
                o.Skip.Add(id);
        }
        else if (a == "--assembly" && i + 1 < argv.Length) o.Assemblies.Add(argv[++i]);
        else if (a == "--no-il") o.RunIl = false;
        else if (a == "--il") o.RunIl = true;
        else if (a == "--symbolic") o.RunSymbolic = true;
        else if (a == "--symbolic-max" && i + 1 < argv.Length && int.TryParse(argv[++i], out var maxT))
            o.SymbolicMaxTargets = maxT;
        else if (a == "--include-tests") o.IncludeTests = true;
        else if (a == "--tests-only") o.TestsOnly = true;
        else if (!a.StartsWith('-')) o.RootDir = a;
    }

    return o;
}
