using System.Collections.Immutable;
using System.Diagnostics;
using System.Reflection;
using System.Runtime.Loader;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

namespace PerfLab.DotNet.Symbolic;

/// <summary>
/// Compiled reflection + scaling/allocation profiler for .NET assemblies and standalone C# sources.
/// Runs external target assemblies inside a short-lived isolated child worker process with a hard
/// wall-clock timeout so target `.cctor` bugs, infinite loops, or native crashes cannot destabilize the CLI.
/// Fits log-log scaling exponents for BOTH wall-clock CPU (alpha_cpu) AND exact per-thread managed allocations
/// via GC.GetAllocatedBytesForCurrentThread() (alpha_alloc).
/// </summary>
public static class DotNetSymbolicProfiler
{
    public const string ToolId = "dotnet-symbolic";

    private static readonly int[] ScaleSizes = [16, 64, 256];

    private static readonly Lazy<ImmutableArray<MetadataReference>> CachedTpaReferences = new(BuildTrustedPlatformReferences);

    private sealed class CollectibleLoadContext(string baseDir) : AssemblyLoadContext(isCollectible: true)
    {
        protected override Assembly? Load(AssemblyName assemblyName)
        {
            var candidate = Path.Combine(baseDir, $"{assemblyName.Name}.dll");
            if (File.Exists(candidate))
            {
                return LoadFromAssemblyPath(candidate);
            }
            return null;
        }
    }

    /// <summary>
    /// Profiles a compiled assembly inside an isolated child worker process with a hard timeout.
    /// Falls back safely to an empty result if the worker crashes or times out.
    /// </summary>
    public static (List<Finding> Findings, List<SymbolicTargetReport> Targets) ProfileAssembly(
        string dllPath,
        string rootDir,
        int maxTargets = 50,
        int timeoutMs = 15000)
    {
        if (!File.Exists(dllPath)) return (new List<Finding>(), new List<SymbolicTargetReport>());

        var selfDll = typeof(DotNetSymbolicProfiler).Assembly.Location;
        if (string.IsNullOrEmpty(selfDll) || !File.Exists(selfDll))
        {
            return ProfileAssemblyInProcess(dllPath, rootDir, maxTargets);
        }

        try
        {
            var psi = new ProcessStartInfo("dotnet")
            {
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            psi.ArgumentList.Add(selfDll);
            psi.ArgumentList.Add("--symbolic-worker");
            psi.ArgumentList.Add(Path.GetFullPath(dllPath));
            psi.ArgumentList.Add(Path.GetFullPath(rootDir));
            psi.ArgumentList.Add(maxTargets.ToString(System.Globalization.CultureInfo.InvariantCulture));

            using var proc = Process.Start(psi);
            if (proc == null) return (new List<Finding>(), new List<SymbolicTargetReport>());

            var stdoutTask = proc.StandardOutput.ReadToEndAsync();
            var stderrTask = proc.StandardError.ReadToEndAsync();

            if (!proc.WaitForExit(timeoutMs))
            {
                try { proc.Kill(entireProcessTree: true); } catch (InvalidOperationException) { }
                return (new List<Finding>(), new List<SymbolicTargetReport>());
            }

            var stdout = stdoutTask.GetAwaiter().GetResult().Trim();
            _ = stderrTask.GetAwaiter().GetResult();

            if (proc.ExitCode != 0 || string.IsNullOrEmpty(stdout))
            {
                return (new List<Finding>(), new List<SymbolicTargetReport>());
            }

            var parsed = JsonSerializer.Deserialize(stdout, PerfLabJsonContext.Default.SymbolicWorkerResult);
            return parsed != null
                ? (parsed.Findings, parsed.Targets)
                : (new List<Finding>(), new List<SymbolicTargetReport>());
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or JsonException or System.ComponentModel.Win32Exception)
        {
            return (new List<Finding>(), new List<SymbolicTargetReport>());
        }
    }

    public static (List<Finding> Findings, List<SymbolicTargetReport> Targets) ProfileAssemblyInProcess(
        string dllPath,
        string rootDir,
        int maxTargets = 50)
    {
        var findings = new List<Finding>();
        var targets = new List<SymbolicTargetReport>();
        if (!File.Exists(dllPath)) return (findings, targets);

        var absDll = Path.GetFullPath(dllPath);
        var relDll = Path.GetRelativePath(rootDir, absDll).Replace('\\', '/');
        var alc = new CollectibleLoadContext(Path.GetDirectoryName(absDll) ?? rootDir);

        try
        {
            var asm = alc.LoadFromAssemblyPath(absDll);
            ProfileLoadedAssembly(asm, relDll, findings, targets, maxTargets);
        }
        catch (Exception ex) when (ex is IOException or BadImageFormatException or FileLoadException or ReflectionTypeLoadException)
        {
            // Assembly may require runtime hosts or native deps not present in standalone load.
        }
        finally
        {
            alc.Unload();
        }

        return (findings, targets);
    }

    /// <summary>
    /// Compiles a self-contained C# source snippet in memory with Roslyn, loads it into a
    /// collectible AssemblyLoadContext, and runs the CPU + managed-allocation scaling profiler.
    /// Useful for standalone C# algorithms and deterministic unit tests.
    /// </summary>
    public static (List<Finding> Findings, List<SymbolicTargetReport> Targets, byte[]? PeBytes, byte[]? PdbBytes)
        CompileAndProfileSource(string sourceCode, string relPath, int maxTargets = 50)
    {
        var findings = new List<Finding>();
        var targets = new List<SymbolicTargetReport>();

        var tree = CSharpSyntaxTree.ParseText(
            sourceCode,
            CSharpParseOptions.Default.WithLanguageVersion(LanguageVersion.Preview),
            path: relPath,
            encoding: System.Text.Encoding.UTF8);

        var compilation = CSharpCompilation.Create(
            assemblyName: $"PerfLabDynamic_{Guid.NewGuid():N}",
            syntaxTrees: [tree],
            references: CachedTpaReferences.Value,
            options: new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, optimizationLevel: OptimizationLevel.Release));

        using var peStream = new MemoryStream();
        using var pdbStream = new MemoryStream();
        var emitResult = compilation.Emit(peStream, pdbStream);
        if (!emitResult.Success)
        {
            return (findings, targets, null, null);
        }

        var peBytes = peStream.ToArray();
        var pdbBytes = pdbStream.ToArray();

        var alc = new CollectibleLoadContext(AppContext.BaseDirectory);
        try
        {
            using var loadStream = new MemoryStream(peBytes);
            var asm = alc.LoadFromStream(loadStream);
            ProfileLoadedAssembly(asm, relPath, findings, targets, maxTargets);
        }
        finally
        {
            alc.Unload();
        }

        return (findings, targets, peBytes, pdbBytes);
    }

    private static ImmutableArray<MetadataReference> BuildTrustedPlatformReferences()
    {
        var builder = ImmutableArray.CreateBuilder<MetadataReference>();
        var tpa = AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string;
        if (!string.IsNullOrEmpty(tpa))
        {
            foreach (var p in tpa.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            {
                if (File.Exists(p))
                {
                    builder.Add(MetadataReference.CreateFromFile(p));
                }
            }
        }
        return builder.ToImmutable();
    }

    private static void ProfileLoadedAssembly(
        Assembly asm,
        string fileLabel,
        List<Finding> findings,
        List<SymbolicTargetReport> targets,
        int maxTargets)
    {
        Type[] types;
        try
        {
            types = asm.GetExportedTypes();
        }
        catch (ReflectionTypeLoadException ex)
        {
            types = ex.Types.Where(t => t != null).Cast<Type>().ToArray();
        }

        var profiled = 0;
        foreach (var type in types)
        {
            if (profiled >= maxTargets) break;
            if (type.IsGenericTypeDefinition || type.IsInterface) continue;

            var methods = type.GetMethods(BindingFlags.Public | BindingFlags.Static | BindingFlags.DeclaredOnly);
            foreach (var method in methods)
            {
                if (profiled >= maxTargets) break;
                if (method.IsGenericMethodDefinition || method.IsSpecialName) continue;

                var parameters = method.GetParameters();
                if (parameters.Length == 0 || parameters.Length > 3) continue;
                if (!CanSynthesizeAll(parameters)) continue;

                var report = MeasureMethod(method, fileLabel);
                if (report == null) continue;

                profiled++;
                targets.Add(report);

                if (report.IsSuperlinearAlloc)
                {
                    findings.Add(new Finding(
                        Tool: ToolId,
                        Rule: "dotnet-symbolic-superlinear-alloc",
                        Severity: "critical",
                        Score: 95,
                        File: fileLabel,
                        Line: 1,
                        Fn: report.Fn,
                        Message: $"Superlinear managed heap allocation scaling α_alloc={report.AllocAlpha:F2} (R²={report.AllocR2:F2}) — allocated {report.BytesAtMaxN:N0} bytes at N={ScaleSizes[^1]}.",
                        Fix: "Eliminate O(N^2) allocations (string concatenation, repeated array/List copies, per-iteration closures/boxing) using StringBuilder, ArrayPool<T>, or pre-sized buffers."
                    ));
                }
                else if (report.IsSuperlinearCpu)
                {
                    findings.Add(new Finding(
                        Tool: ToolId,
                        Rule: "dotnet-symbolic-superlinear-cpu",
                        Severity: "critical",
                        Score: 95,
                        File: fileLabel,
                        Line: 1,
                        Fn: report.Fn,
                        Message: $"Superlinear CPU scaling α_cpu={report.CpuAlpha:F2} (R²={report.CpuR2:F2}) — {report.MsAtMaxN:F3} ms at N={ScaleSizes[^1]}.",
                        Fix: "Replace nested O(N^2) collection scans or repeated sorting with HashSet<T>/Dictionary<K,V> lookups or a single-pass algorithm."
                    ));
                }
            }
        }
    }

    private static bool CanSynthesizeAll(ParameterInfo[] parameters)
    {
        var hasScalable = false;
        foreach (var p in parameters)
        {
            if (p.IsOut || p.ParameterType.IsByRef) return false;
            var t = p.ParameterType;
            if (t == typeof(int) || t == typeof(string)
                || t == typeof(int[]) || t == typeof(string[]) || t == typeof(byte[])
                || t == typeof(List<int>) || t == typeof(List<string>)
                || t == typeof(IList<int>) || t == typeof(IList<string>)
                || t == typeof(IReadOnlyList<int>) || t == typeof(IReadOnlyList<string>)
                || t == typeof(IEnumerable<int>) || t == typeof(IEnumerable<string>))
            {
                hasScalable = true;
                continue;
            }
            if (t == typeof(bool)) continue;
            return false;
        }
        return hasScalable;
    }

    private static object?[] SynthesizeArgs(ParameterInfo[] parameters, int n)
    {
        var args = new object?[parameters.Length];
        for (var i = 0; i < parameters.Length; i++)
        {
            var t = parameters[i].ParameterType;
            if (t == typeof(int))
            {
                args[i] = n;
            }
            else if (t == typeof(string))
            {
                args[i] = new string('a', n);
            }
            else if (t == typeof(byte[]))
            {
                var arr = new byte[n];
                for (var k = 0; k < n; k++) arr[k] = (byte)(k & 0xFF);
                args[i] = arr;
            }
            else if (t == typeof(int[]) || t == typeof(IEnumerable<int>) || t == typeof(IReadOnlyList<int>) || t == typeof(IList<int>))
            {
                var arr = new int[n];
                for (var k = 0; k < n; k++) arr[k] = k;
                args[i] = arr;
            }
            else if (t == typeof(List<int>))
            {
                var list = new List<int>(n);
                for (var k = 0; k < n; k++) list.Add(k);
                args[i] = list;
            }
            else if (t == typeof(string[]) || t == typeof(IEnumerable<string>) || t == typeof(IReadOnlyList<string>) || t == typeof(IList<string>))
            {
                var arr = new string[n];
                for (var k = 0; k < n; k++) arr[k] = $"item_{k}";
                args[i] = arr;
            }
            else if (t == typeof(List<string>))
            {
                var list = new List<string>(n);
                for (var k = 0; k < n; k++) list.Add($"item_{k}");
                args[i] = list;
            }
            else if (t == typeof(bool))
            {
                args[i] = true;
            }
        }
        return args;
    }

    private static SymbolicTargetReport? MeasureMethod(MethodInfo method, string fileLabel)
    {
        var parameters = method.GetParameters();
        var xs = new double[ScaleSizes.Length];
        var cpuYs = new double[ScaleSizes.Length];
        var allocYs = new double[ScaleSizes.Length];
        long maxNBytes = 0;
        double maxNMs = 0;

        try
        {
            // JIT warmup past .NET TieredCompilation's 30-call threshold so all scale points run at Tier1
            var warmArgs = SynthesizeArgs(parameters, ScaleSizes[0]);
            for (var w = 0; w < 40; w++)
            {
                method.Invoke(null, warmArgs);
            }

            for (var s = 0; s < ScaleSizes.Length; s++)
            {
                var n = ScaleSizes[s];
                var args = SynthesizeArgs(parameters, n);

                // Measure single-call exact managed allocations first (reflection Invoke itself allocates ~0-32B,
                // so run 3 iterations and divide to keep signal crisp).
                const int allocRuns = 3;
                var b0 = GC.GetAllocatedBytesForCurrentThread();
                for (var r = 0; r < allocRuns; r++)
                {
                    method.Invoke(null, args);
                }
                var b1 = GC.GetAllocatedBytesForCurrentThread();
                var bytesPerCall = Math.Max(1L, (b1 - b0) / allocRuns);

                // Take the minimum across 3 short bursts to reject single-burst OS preemption or GC pauses
                var bestMsPerCall = double.MaxValue;
                for (var burst = 0; burst < 3; burst++)
                {
                    var startTs = Stopwatch.GetTimestamp();
                    var iters = 0;
                    while (Stopwatch.GetElapsedTime(startTs).TotalMilliseconds < 6.0 && iters < 200)
                    {
                        method.Invoke(null, args);
                        iters++;
                    }
                    var candidate = Stopwatch.GetElapsedTime(startTs).TotalMilliseconds / Math.Max(1, iters);
                    if (candidate < bestMsPerCall) bestMsPerCall = candidate;
                }
                var msPerCall = bestMsPerCall;

                xs[s] = Math.Log(n);
                cpuYs[s] = Math.Log(Math.Max(1e-6, msPerCall));
                allocYs[s] = Math.Log(bytesPerCall);

                if (s == ScaleSizes.Length - 1)
                {
                    maxNBytes = bytesPerCall;
                    maxNMs = msPerCall;
                }
            }
        }
        catch
        {
            return null;
        }

        var (cpuAlpha, cpuR2) = FitLinearRegression(xs, cpuYs);
        var (allocAlpha, allocR2) = FitLinearRegression(xs, allocYs);

        var isSuperlinearAlloc = allocAlpha >= 1.60 && allocR2 >= 0.90 && maxNBytes >= 8192;
        var isSuperlinearCpu = cpuAlpha >= 1.75 && cpuR2 >= 0.92 && maxNMs >= 0.05;

        return new SymbolicTargetReport(
            File: fileLabel,
            Fn: $"{method.DeclaringType?.Name}.{method.Name}",
            CpuAlpha: Math.Round(cpuAlpha, 3),
            CpuR2: Math.Round(cpuR2, 3),
            AllocAlpha: Math.Round(allocAlpha, 3),
            AllocR2: Math.Round(allocR2, 3),
            BytesAtMaxN: maxNBytes,
            MsAtMaxN: Math.Round(maxNMs, 4),
            IsSuperlinearCpu: isSuperlinearCpu,
            IsSuperlinearAlloc: isSuperlinearAlloc
        );
    }

    private static (double Slope, double R2) FitLinearRegression(double[] xs, double[] ys)
    {
        var n = xs.Length;
        double sumX = 0, sumY = 0;
        for (var i = 0; i < n; i++)
        {
            sumX += xs[i];
            sumY += ys[i];
        }
        var meanX = sumX / n;
        var meanY = sumY / n;

        double sxx = 0, sxy = 0, syy = 0;
        for (var i = 0; i < n; i++)
        {
            var dx = xs[i] - meanX;
            var dy = ys[i] - meanY;
            sxx += dx * dx;
            sxy += dx * dy;
            syy += dy * dy;
        }

        if (sxx <= 1e-12) return (0, 0);
        var slope = sxy / sxx;
        var r2 = syy <= 1e-12 ? 1.0 : Math.Min(1.0, Math.Max(0.0, (sxy * sxy) / (sxx * syy)));
        return (slope, r2);
    }
}
