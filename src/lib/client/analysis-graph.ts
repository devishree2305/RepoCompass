export { isTestFilePath, filterGraphLayout } from "./analysis-graph-layout";
export type { GraphLayout, PositionedGraphEdge, PositionedGraphNode } from "./analysis-graph-layout";

export function dependencyTargetLabel(input: { resolutionStatus: string; specifier: string | null; targetPath: string | null }): string {
  if ((input.resolutionStatus === "internal" || input.resolutionStatus === "local") && input.targetPath) return input.targetPath;
  if (input.resolutionStatus === "unresolved") return input.specifier ? `Unresolved target: ${input.specifier}` : "Unresolved target (specifier unavailable)";
  return input.specifier ?? input.targetPath ?? `${input.resolutionStatus} reference`;
}
