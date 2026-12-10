import { Buffer } from "node:buffer";
import { classifyRepositoryFile, DEFAULT_INDEXING_LIMITS, isSafeRelativePosixPath } from "../indexing/file-selection";
import { buildDependencyGraph, type DependencyGraph, type DependencyGraphFile } from "./dependency-graph";
import { ParserError, type ParseSummary, type ParserErrorCode, type RepositoryParser } from "./types";

export const PROVISIONAL_ANALYSIS_LIMITS = Object.freeze({
  maxFiles: DEFAULT_INDEXING_LIMITS.maxSelectedBlobs,
  maxFileBytes: DEFAULT_INDEXING_LIMITS.maxFileBytes,
  maxAggregateBytes: DEFAULT_INDEXING_LIMITS.maxAggregateBytes,
  maxAstNodes: 5_000_000,
  maxReferences: 10_000,
  maxSymbols: 20_000,
  maxResultBytes: 8 * 1024 * 1024,
});
const SAFE_PARSER_ERROR_CODES = new Set<ParserErrorCode>([
  "invalid_source", "parser_timeout", "parser_unavailable", "parser_queue_full", "parser_failure",
]);

export interface SnapshotSourceFile {
  path: string;
  content: string;
}

export interface ParsedSnapshotFile {
  path: string;
  analysis: ParseSummary;
}

export interface RepositoryAnalysisResult {
  files: ParsedSnapshotFile[];
  graph: DependencyGraph;
}

export async function analyzeSnapshotFiles(
  input: readonly SnapshotSourceFile[],
  parser: RepositoryParser,
  limits: { maxFiles?: number; maxFileBytes?: number; maxAggregateBytes?: number; maxAstNodes?: number; maxReferences?: number; maxSymbols?: number; maxResultBytes?: number; maxSkippedPathSamples?: number } = {},
): Promise<RepositoryAnalysisResult> {
  const maxFiles = limits.maxFiles ?? PROVISIONAL_ANALYSIS_LIMITS.maxFiles;
  const maxFileBytes = limits.maxFileBytes ?? PROVISIONAL_ANALYSIS_LIMITS.maxFileBytes;
  const maxAggregateBytes = limits.maxAggregateBytes ?? PROVISIONAL_ANALYSIS_LIMITS.maxAggregateBytes;
  const maxAstNodes = limits.maxAstNodes ?? PROVISIONAL_ANALYSIS_LIMITS.maxAstNodes;
  const maxReferences = limits.maxReferences ?? PROVISIONAL_ANALYSIS_LIMITS.maxReferences;
  const maxSymbols = limits.maxSymbols ?? PROVISIONAL_ANALYSIS_LIMITS.maxSymbols;
  const maxResultBytes = limits.maxResultBytes ?? PROVISIONAL_ANALYSIS_LIMITS.maxResultBytes;
  const maxSkippedPathSamples = limits.maxSkippedPathSamples ?? 200;
  for (const [name, value] of Object.entries({ maxFiles, maxFileBytes, maxAggregateBytes, maxAstNodes, maxReferences, maxSymbols, maxResultBytes, maxSkippedPathSamples })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative safe integer.`);
  }

  const ordered = [...input].sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const groups = new Map<string, SnapshotSourceFile[]>();
  for (const file of ordered) {
    const group = groups.get(file.path) ?? [];
    group.push(file);
    groups.set(file.path, group);
  }

  const work: DependencyGraphFile[] = [];
  const sourcePaths = new Set<string>();
  const selectedSourcePaths = new Set<string>();
  let fileBudgetCount = 0;
  let aggregateBytes = 0;
  let astNodesVisited = 0;
  let symbolCount = 0;
  let referenceCount = 0;
  let resultBytes = 0;
  let exhaustedBudgetReason: string | undefined;

  for (const [path, group] of groups) {
    if (!isSafeRelativePosixPath(path)) {
      if (classifyRepositoryFile(path).fileType === "source") sourcePaths.add(path);
      work.push({ path, analysis: null, skipReason: "unsafe_path" });
      continue;
    }
    if (group.length > 1) {
      if (classifyRepositoryFile(path).fileType === "source") sourcePaths.add(path);
      for (const duplicate of group) work.push({ path: duplicate.path, analysis: null, skipReason: "duplicate_path" });
      continue;
    }
    const file = group[0];
    const classification = classifyRepositoryFile(path);
    if (classification.fileType !== "source") continue;
    sourcePaths.add(path);
    if (classification.language !== "JavaScript" && classification.language !== "TypeScript") {
      work.push({ path, analysis: null, skipReason: "unsupported_language" });
      continue;
    }
    if (fileBudgetCount >= maxFiles) {
      work.push({ path, analysis: null, skipReason: "analysis_file_limit" });
      continue;
    }
    fileBudgetCount += 1;
    const sizeBytes = Buffer.byteLength(file.content, "utf8");
    if (sizeBytes > maxFileBytes) {
      work.push({ path, analysis: null, skipReason: "analysis_file_size_limit" });
      continue;
    }
    if (sizeBytes > maxAggregateBytes - aggregateBytes) {
      work.push({ path, analysis: null, skipReason: "analysis_aggregate_size_limit" });
      continue;
    }
    if (!exhaustedBudgetReason && astNodesVisited >= maxAstNodes) exhaustedBudgetReason = "analysis_computation_limit";
    if (!exhaustedBudgetReason && symbolCount >= maxSymbols) exhaustedBudgetReason = "analysis_symbol_limit";
    if (!exhaustedBudgetReason && referenceCount >= maxReferences) exhaustedBudgetReason = "analysis_reference_limit";
    if (!exhaustedBudgetReason && resultBytes >= maxResultBytes) exhaustedBudgetReason = "analysis_result_limit";
    if (exhaustedBudgetReason) {
      work.push({ path, analysis: null, skipReason: exhaustedBudgetReason });
      continue;
    }
    aggregateBytes += sizeBytes;
    selectedSourcePaths.add(path);
    try {
      const analysis = await parser.parse({ fileName: path, sourceText: file.content });
      const analysisBytes = Buffer.byteLength(JSON.stringify(analysis), "utf8");
      exhaustedBudgetReason = analysis.astNodesVisited > maxAstNodes - astNodesVisited
        ? "analysis_computation_limit"
        : analysis.symbols.length > maxSymbols - symbolCount
          ? "analysis_symbol_limit"
          : analysis.moduleReferences.length > maxReferences - referenceCount
            ? "analysis_reference_limit"
            : analysisBytes > maxResultBytes - resultBytes
              ? "analysis_result_limit"
              : undefined;
      if (exhaustedBudgetReason) {
        work.push({ path, analysis: null, skipReason: exhaustedBudgetReason });
      } else {
        astNodesVisited += analysis.astNodesVisited;
        symbolCount += analysis.symbols.length;
        referenceCount += analysis.moduleReferences.length;
        resultBytes += analysisBytes;
        work.push({ path, analysis });
      }
    } catch (error) {
      const reason = error instanceof ParserError && SAFE_PARSER_ERROR_CODES.has(error.code) ? error.code : "parser_failure";
      work.push({ path, analysis: null, skipReason: reason });
    }
  }

  const graphInput = work.filter((file) => sourcePaths.has(file.path) && (selectedSourcePaths.has(file.path) || file.analysis === null));
  const graph = buildDependencyGraph(graphInput, { maxReferences, maxSkippedPathSamples });
  const files = work.filter((file): file is DependencyGraphFile & { analysis: ParseSummary } => file.analysis !== null)
    .map(({ path, analysis }) => ({ path, analysis }));
  return { files, graph };
}
