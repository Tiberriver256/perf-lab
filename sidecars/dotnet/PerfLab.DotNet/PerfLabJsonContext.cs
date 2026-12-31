using System.Text.Json.Serialization;

namespace PerfLab.DotNet;

public sealed record SymbolicWorkerResult(
    [property: JsonPropertyName("findings")] List<Finding> Findings,
    [property: JsonPropertyName("targets")] List<SymbolicTargetReport> Targets
);

[JsonSourceGenerationOptions(
    WriteIndented = false,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(ScanReport))]
[JsonSerializable(typeof(SymbolicWorkerResult))]
[JsonSerializable(typeof(List<RuleDescriptor>))]
public sealed partial class PerfLabJsonContext : JsonSerializerContext;
