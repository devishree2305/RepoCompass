import { classifyRepositoryFile, isSafeRelativePosixPath } from "../indexing/file-selection";
import { SnapshotModuleResolver, type ModuleResolutionStatus } from "./module-resolver";
import type { ParseSummary, SourceRange, SyntacticModuleReference } from "./types";

export const DEFAULT_DEPENDENCY_GRAPH_LIMITS = Object.freeze({
  maxFiles: 1_000,
  maxReferences: 1_000,
  maxSkippedPathSamples: 200,
});

export interface DependencyGraphFile {
  path: string;
  analysis: ParseSummary | null;
  skipReason?: string;
}

export interface DependencyReferenceEvidence {
  kind: SyntacticModuleReference["kind"];
  specifier: string | null;
  specifierTruncated: boolean;
  typeOnly: boolean;
  range: SourceRange;
}

export interface DependencyGraphEdge {
  from: string;
  to: string;
  referenceCount: number;
  typeOnlyReferenceCount: number;
  potentiallyRuntimeReferenceCount: number;
  evidence: DependencyReferenceEvidence[];
}

export interface DependencyGraphNode {
  path: string;
  incoming: string[];
  outgoing: string[];
  analysisState: "complete" | "partial" | "skipped";
}

export interface GraphResolution {
  sourcePath: string;
  kind: SyntacticModuleReference["kind"];
  specifier: string | null;
  specifierTruncated: boolean;
  status: ModuleResolutionStatus;
  externalKind?: "node_builtin" | "bare_package";
  range: SourceRange;
  targetPath?: string;
  candidateCount?: number;
  reason?: string;
}

export interface DependencyGraph {
  nodes: DependencyGraphNode[];
  edges: DependencyGraphEdge[];
  resolutions: GraphResolution[];
  cyclicComponents: string[][];
  coverage: {
    complete: boolean;
    totalFiles: number;
    analyzedFiles: number;
    skippedFileCount: number;
    skippedFiles: Array<{ path: string; reason: string }>;
    skippedPathSamplesTruncated: boolean;
    processedReferenceCount: number;
    skippedReferenceCount: number;
    incompleteReasons: string[];
  };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isPartialAnalysis(result: ParseSummary): boolean {
  return result.traversalTruncated || result.symbolsTruncated || result.moduleReferencesTruncated
    || result.bindingsTruncated || result.boundedValuesTruncated || result.diagnosticsTruncated || result.resultTruncated || result.diagnostics.length > 0;
}

function isTypeOnly(reference: SyntacticModuleReference): boolean {
  return reference.typeOnly || (reference.bindings.length > 0 && reference.bindings.every((binding) => binding.typeOnly === true));
}

export function buildDependencyGraph(
  input: readonly DependencyGraphFile[],
  limits: { maxFiles?: number; maxReferences?: number; maxSkippedPathSamples?: number } = {},
): DependencyGraph {
  const maxFiles = limits.maxFiles ?? DEFAULT_DEPENDENCY_GRAPH_LIMITS.maxFiles;
  const maxReferences = limits.maxReferences ?? DEFAULT_DEPENDENCY_GRAPH_LIMITS.maxReferences;
  const maxSkippedPathSamples = limits.maxSkippedPathSamples ?? DEFAULT_DEPENDENCY_GRAPH_LIMITS.maxSkippedPathSamples;
  for (const [name, value] of Object.entries({ maxFiles, maxReferences, maxSkippedPathSamples })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer.`);
  }

  const incompleteReasons = new Set<string>();
  const skippedFiles: DependencyGraph["coverage"]["skippedFiles"] = [];
  let skippedFileCount = 0;
  let skippedPathSamplesTruncated = false;
  function skip(path: string, reason: string): void {
    skippedFileCount += 1;
    if (skippedFiles.length < maxSkippedPathSamples) skippedFiles.push({ path, reason });
    else skippedPathSamplesTruncated = true;
    incompleteReasons.add(reason);
  }

  const sorted = [...input].sort((left, right) => compareText(left.path, right.path));
  const groups = new Map<string, DependencyGraphFile[]>();
  for (const file of sorted) {
    const safePath = isSafeRelativePosixPath(file.path);
    if (!safePath) {
      skip(file.path.slice(0, 1_024), "unsafe_path");
      continue;
    }
    const group = groups.get(file.path) ?? [];
    group.push(file);
    groups.set(file.path, group);
  }

  const validFiles: DependencyGraphFile[] = [];
  for (const [path, group] of [...groups.entries()].sort(([left], [right]) => compareText(left, right))) {
    if (group.length > 1) {
      for (let duplicateIndex = 0; duplicateIndex < group.length; duplicateIndex += 1) skip(path, "duplicate_path");
      continue;
    }
    validFiles.push(group[0]);
  }

  const selected = validFiles.slice(0, maxFiles);
  for (const file of validFiles.slice(maxFiles)) skip(file.path, file.skipReason ?? "graph_file_limit");
  const resolver = new SnapshotModuleResolver(validFiles.map((file) => file.path));
  const selectedPaths = new Set(selected.map((file) => file.path));
  const nodes = selected.map((file) => {
    let state: DependencyGraphNode["analysisState"] = "complete";
    if (!file.analysis) {
      state = "skipped";
      skip(file.path, file.skipReason ?? "analysis_unavailable");
    } else if (isPartialAnalysis(file.analysis)) {
      state = "partial";
      incompleteReasons.add(file.analysis.diagnostics.length > 0 ? "parser_diagnostics" : "parser_truncation");
    }
    if (!isSupportedSource(file.path)) {
      state = "skipped";
      if (file.analysis) skip(file.path, "unsupported_language");
    }
    return { path: file.path, incoming: [] as string[], outgoing: [] as string[], analysisState: state };
  });
  const nodeByPath = new Map(nodes.map((node) => [node.path, node]));

  const processed: Array<{ file: DependencyGraphFile; reference: SyntacticModuleReference }> = [];
  let skippedReferenceCount = 0;
  for (const file of selected) {
    const references = [...(file.analysis?.moduleReferences ?? [])].sort((left, right) =>
      left.range.start.offset - right.range.start.offset
        || left.range.end.offset - right.range.end.offset
        || compareText(left.kind, right.kind));
    for (const reference of references) {
      if (processed.length < maxReferences) processed.push({ file, reference });
      else skippedReferenceCount += 1;
    }
  }
  if (skippedReferenceCount > 0) incompleteReasons.add("graph_reference_limit");

  const edgeMap = new Map<string, DependencyGraphEdge>();
  const resolutions: GraphResolution[] = [];
  for (const { file, reference } of processed) {
    const resolution = resolver.resolve(file.path, reference);
    const targetOmittedByLimit = resolution.status === "internal"
      && resolution.targetPath !== undefined && !selectedPaths.has(resolution.targetPath);
    if (targetOmittedByLimit) {
      incompleteReasons.add("graph_target_limit");
    }
    const status = targetOmittedByLimit ? "unsupported" : resolution.status;
    if (status === "unresolved") incompleteReasons.add("unresolved_reference");
    if (status === "ambiguous") incompleteReasons.add("ambiguous_reference");
    if (resolution.externalKind === "bare_package") incompleteReasons.add("bare_specifier_context_unavailable");
    resolutions.push({
      sourcePath: file.path,
      kind: reference.kind,
      specifier: reference.specifier,
      specifierTruncated: reference.specifierTruncated,
      status,
      ...(resolution.externalKind ? { externalKind: resolution.externalKind } : {}),
      range: reference.range,
      ...(resolution.targetPath ? { targetPath: resolution.targetPath } : {}),
      ...(resolution.candidates ? { candidateCount: resolution.candidates.length } : {}),
      ...(targetOmittedByLimit ? { reason: "graph_target_limit" } : resolution.reason ? { reason: resolution.reason } : {}),
    });
    if (status === "unsupported" && !targetOmittedByLimit) incompleteReasons.add("unsupported_reference");
    if (status !== "internal" || !resolution.targetPath) continue;
    const key = `${file.path}\0${resolution.targetPath}`;
    const edge = edgeMap.get(key) ?? {
      from: file.path,
      to: resolution.targetPath,
      referenceCount: 0,
      typeOnlyReferenceCount: 0,
      potentiallyRuntimeReferenceCount: 0,
      evidence: [],
    };
    const typeOnly = isTypeOnly(reference);
    edge.referenceCount += 1;
    if (typeOnly) edge.typeOnlyReferenceCount += 1;
    else edge.potentiallyRuntimeReferenceCount += 1;
    edge.evidence.push({ kind: reference.kind, specifier: reference.specifier, specifierTruncated: reference.specifierTruncated, typeOnly, range: reference.range });
    edgeMap.set(key, edge);
  }

  const edges = [...edgeMap.values()].sort((left, right) => compareText(left.from, right.from) || compareText(left.to, right.to));
  for (const edge of edges) {
    edge.evidence.sort((left, right) => left.range.start.offset - right.range.start.offset || left.range.end.offset - right.range.end.offset || compareText(left.kind, right.kind));
    nodeByPath.get(edge.from)?.outgoing.push(edge.to);
    nodeByPath.get(edge.to)?.incoming.push(edge.from);
  }
  for (const node of nodes) {
    node.incoming.sort(compareText);
    node.outgoing.sort(compareText);
  }

  const cyclicComponents = findCyclicComponents(nodes.map(({ path }) => path), edges);
  const analyzedFiles = nodes.filter((node) => node.analysisState !== "skipped").length;
  const coverageComplete = incompleteReasons.size === 0 && skippedFileCount === 0;
  return {
    nodes,
    edges,
    resolutions: resolutions.sort((left, right) => compareText(left.sourcePath, right.sourcePath)
      || left.range.start.offset - right.range.start.offset || compareText(left.kind, right.kind)),
    cyclicComponents,
    coverage: {
      complete: coverageComplete,
      totalFiles: input.length,
      analyzedFiles,
      skippedFileCount,
      skippedFiles,
      skippedPathSamplesTruncated,
      processedReferenceCount: processed.length,
      skippedReferenceCount,
      incompleteReasons: [...incompleteReasons].sort(compareText),
    },
  };
}

function isSupportedSource(path: string): boolean {
  const language = classifyRepositoryFile(path).language;
  return language === "JavaScript" || language === "TypeScript";
}

/** Iterative Kosaraju SCC traversal avoids recursion limits and enumerating all possible cycles. */
function findCyclicComponents(paths: readonly string[], edges: readonly DependencyGraphEdge[]): string[][] {
  const adjacency = new Map(paths.map((path) => [path, [] as string[]]));
  const reverse = new Map(paths.map((path) => [path, [] as string[]]));
  const selfLoops = new Set<string>();
  for (const edge of edges) {
    if (!adjacency.has(edge.from) || !adjacency.has(edge.to)) continue;
    adjacency.get(edge.from)!.push(edge.to);
    reverse.get(edge.to)!.push(edge.from);
    if (edge.from === edge.to) selfLoops.add(edge.from);
  }
  for (const values of adjacency.values()) values.sort(compareText);
  for (const values of reverse.values()) values.sort(compareText);

  const visited = new Set<string>();
  const finishOrder: string[] = [];
  for (const start of [...paths].sort(compareText)) {
    if (visited.has(start)) continue;
    visited.add(start);
    const stack: Array<{ path: string; index: number }> = [{ path: start, index: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const neighbors = adjacency.get(frame.path) ?? [];
      if (frame.index < neighbors.length) {
        const neighbor = neighbors[frame.index++];
        if (!visited.has(neighbor)) {
          visited.add(neighbor);
          stack.push({ path: neighbor, index: 0 });
        }
      } else {
        finishOrder.push(frame.path);
        stack.pop();
      }
    }
  }

  const assigned = new Set<string>();
  const cycles: string[][] = [];
  for (let index = finishOrder.length - 1; index >= 0; index -= 1) {
    const start = finishOrder[index];
    if (assigned.has(start)) continue;
    const component: string[] = [];
    const stack = [start];
    assigned.add(start);
    while (stack.length > 0) {
      const path = stack.pop()!;
      component.push(path);
      for (const neighbor of reverse.get(path) ?? []) {
        if (!assigned.has(neighbor)) {
          assigned.add(neighbor);
          stack.push(neighbor);
        }
      }
    }
    component.sort(compareText);
    if (component.length > 1 || selfLoops.has(component[0])) cycles.push(component);
  }
  return cycles.sort((left, right) => compareText(left[0], right[0]));
}
