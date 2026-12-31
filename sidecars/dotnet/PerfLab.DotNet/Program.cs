using System.Diagnostics;
using System.Text.Json;
using PerfLab.DotNet;
using PerfLab.DotNet.Analyzers;
using PerfLab.DotNet.IlAnalyzers;
using PerfLab.DotNet.Symbolic;

return PerfLab.DotNet.CliApplication.Run(args);

namespace PerfLab.DotNet
{
    public static class CliApplication
    {
    public static int Run(string[] args)
    {
        // Internal isolated worker mode for process-sandboxed reflection profiling:
        // `perf-lab-dotnet --symbolic-worker <dllPath> <rootDir> <maxTargets>`
        if (args.Length >= 4 && args[0] == "--symbolic-worker")
        {
            var dllPath = args[1];
            var rootDir = args[2];
            var maxTargets = int.TryParse(args[3], System.Globalization.CultureInfo.InvariantCulture, out var parsed) ? parsed : 50;
            var (wf, wt) = DotNetSymbolicProfiler.ProfileAssemblyInProcess(dllPath, rootDir, maxTargets);
            var workerJson = JsonSerializer.Serialize(new SymbolicWorkerResult(wf, wt), PerfLabJsonContext.Default.SymbolicWorkerResult);
            Console.WriteLine(workerJson);
            return 0;
        }

        var opts = ParseArgs(args, out var showVersion, out var showList, out var showRules, out var showHelp);

        if (showHelp)
        {
            Console.WriteLine($"""
            Usage: perf-lab-dotnet [scan] [options]

            Zero-bloat .NET performance sidecar for @tiberriver256/perf-lab.
            Outputs unified perf-lab JSON on stdout.

            Options:
              --root <dir>             Repository root to scan (default: cwd)
              --include <a,b,c>        Subdirectories to scan
              --only <id1,id2>         Run only specified analyzers (dotnet-roslyn, dotnet-il, dotnet-symbolic)
              --skip <id1,id2>         Skip specified analyzers
              --assembly <path>        Explicit compiled .dll assembly to analyze with IL / symbolic passes (repeatable)
              --no-il                  Skip IL bytecode analysis
              --symbolic               Enable process-isolated compiled reflection CPU & allocation scaling profiler
              --symbolic-max <n>       Max targets for symbolic profiling (default: 50)
              --symbolic-timeout <ms>  Timeout per assembly in isolated worker (default: 15000)
              --include-tests          Include test/benchmark files
              --tests-only             Scan only test/benchmark files
              --verbose                Emit diagnostic warnings to stderr
              --list                   List available .NET analyzers
              --list-rules             List all {RuleCatalog.All.Count} registered .NET rules as JSON
              --version                Print sidecar version
            """);
            return 0;
        }

        if (showVersion)
        {
            Console.WriteLine("0.2.0");
            return 0;
        }

        if (showList)
        {
            Console.WriteLine($"dotnet-roslyn          [dotnet  ] Zero-build single-pass Roslyn C# AST analyzer ({RuleCatalog.All.Count(r => r.Tool == RoslynSyntaxAnalyzer.ToolId)} rules)");
            Console.WriteLine($"dotnet-il              [dotnet  ] Zero-exec ECMA-335 IL + CFG natural-loop scanner ({RuleCatalog.All.Count(r => r.Tool == IlBytecodeAnalyzer.ToolId)} rules)");
            Console.WriteLine($"dotnet-symbolic        [dotnet  ] Process-isolated CPU (alpha) & GC allocation (alpha_alloc) scaling profiler ({RuleCatalog.All.Count(r => r.Tool == DotNetSymbolicProfiler.ToolId)} rules)");
            return 0;
        }

        if (showRules)
        {
            var rulesJson = JsonSerializer.Serialize(RuleCatalog.All.ToList(), PerfLabJsonContext.Default.ListRuleDescriptor);
            Console.WriteLine(rulesJson);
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

        // 1. Roslyn C# Syntax Analyzer (zero-build, single-pass)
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
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException)
            {
                sw.Stop();
                if (opts.Verbose) Console.Error.WriteLine($"[dotnet-roslyn] error: {ex.Message}");
                runs.Add(new AnalyzerRun(RoslynSyntaxAnalyzer.ToolId, "dotnet", "error", sw.ElapsedMilliseconds, 0, ex.Message));
            }
        }
        else
        {
            runs.Add(new AnalyzerRun(RoslynSyntaxAnalyzer.ToolId, "dotnet", "skipped", 0, 0));
        }

        // 2. ECMA-335 IL Bytecode Analyzer (zero-exec, flat opcode table + CFG dominator natural loops)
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
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or BadImageFormatException)
            {
                sw.Stop();
                if (opts.Verbose) Console.Error.WriteLine($"[dotnet-il] error: {ex.Message}");
                runs.Add(new AnalyzerRun(IlBytecodeAnalyzer.ToolId, "dotnet", "error", sw.ElapsedMilliseconds, 0, ex.Message));
            }
        }
        else
        {
            runs.Add(new AnalyzerRun(IlBytecodeAnalyzer.ToolId, "dotnet", "skipped", 0, 0));
        }

        // 3. Process-Isolated Compiled Reflection + Scaling/Allocation Profiler
        if (ShouldRun(DotNetSymbolicProfiler.ToolId, opts.RunSymbolic))
        {
            var sw = Stopwatch.StartNew();
            try
            {
                var symFindings = new List<Finding>();
                var symTargets = new List<SymbolicTargetReport>();
                foreach (var asmPath in opts.Assemblies)
                {
                    var (f, t) = DotNetSymbolicProfiler.ProfileAssembly(
                        asmPath, opts.RootDir, opts.SymbolicMaxTargets, opts.SymbolicTimeoutMs);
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
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException)
            {
                sw.Stop();
                if (opts.Verbose) Console.Error.WriteLine($"[dotnet-symbolic] error: {ex.Message}");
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

        var json = JsonSerializer.Serialize(report, PerfLabJsonContext.Default.ScanReport);
        Console.WriteLine(json);
        return 0;
    }

    public static ScanOptions ParseArgs(
        string[] argv,
        out bool showVersion,
        out bool showList,
        out bool showRules,
        out bool showHelp)
    {
        showVersion = false;
        showList = false;
        showRules = false;
        showHelp = false;
        var o = new ScanOptions();

        for (var i = 0; i < argv.Length; i++)
        {
            var a = argv[i];
            if (a is "scan") continue;
            if (a is "-h" or "--help") showHelp = true;
            else if (a is "--version") showVersion = true;
            else if (a is "--list") showList = true;
            else if (a is "--list-rules") showRules = true;
            else if (a is "--verbose") o.Verbose = true;
            else if (a == "--root" && i + 1 < argv.Length) o.RootDir = argv[++i];
            else if (a == "--include" && i + 1 < argv.Length)
                AddCommaSeparated(argv[++i], o.Include);
            else if (a == "--only" && i + 1 < argv.Length)
                AddCommaSeparated(argv[++i], o.Only);
            else if (a == "--skip" && i + 1 < argv.Length)
                AddCommaSeparated(argv[++i], o.Skip);
            else if (a == "--assembly" && i + 1 < argv.Length) o.Assemblies.Add(argv[++i]);
            else if (a == "--no-il") o.RunIl = false;
            else if (a == "--il") o.RunIl = true;
            else if (a == "--symbolic") o.RunSymbolic = true;
            else if (a == "--symbolic-max" && i + 1 < argv.Length && int.TryParse(argv[++i], System.Globalization.CultureInfo.InvariantCulture, out var maxT))
                o.SymbolicMaxTargets = maxT;
            else if (a == "--symbolic-timeout" && i + 1 < argv.Length && int.TryParse(argv[++i], System.Globalization.CultureInfo.InvariantCulture, out var timeoutMs))
                o.SymbolicTimeoutMs = timeoutMs;
            else if (a == "--include-tests") o.IncludeTests = true;
            else if (a == "--tests-only") o.TestsOnly = true;
            else if (!a.StartsWith('-')) o.RootDir = a;
        }

        return o;
    }

    private static void AddCommaSeparated(string value, ICollection<string> target)
    {
        var span = value.AsSpan();
        var pos = 0;
        while (pos < span.Length)
        {
            var next = span[pos..].IndexOf(',');
            var seg = next < 0 ? span[pos..] : span.Slice(pos, next);
            if (!seg.IsEmpty) target.Add(seg.ToString());
            if (next < 0) break;
            pos += next + 1;
        }
    }
    }
}
