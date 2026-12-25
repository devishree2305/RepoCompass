import { createHash } from "node:crypto";
import type { LogicEdge, LogicFileIdentity, LogicFunctionDefinition, LogicNode, LogicRange } from "./contracts";

/** Lengths count UTF-8 bytes; domain and each field are independently framed. */
function logicalId(domain: string, fields: readonly string[]): string {
  const digest = createHash("sha256");
  for (const field of [domain, ...fields]) {
    if (!field.isWellFormed()) throw new Error("invalid_identity");
    digest.update(String(Buffer.byteLength(field, "utf8")) + ":");
    digest.update(field, "utf8");
  }
  return digest.digest("hex");
}

function offsets(range: LogicRange | null): string[] {
  return range === null ? ["absent"] : ["range", String(range.start.offset), String(range.end.offset)];
}

export function functionId(file: LogicFileIdentity, definition: Pick<LogicFunctionDefinition, "declaration" | "body">): string {
  return logicalId("repocompass.logic.function", [
    file.schemaVersion, file.extractorVersion, file.language, file.repositoryId, file.snapshotId,
    file.relativePath, file.contentSha256, ...offsets(definition.declaration), ...offsets(definition.body),
  ]);
}

export function graphId(functionKey: string): string {
  return logicalId("repocompass.logic.graph", [functionKey]);
}

export function nodeId(graphKey: string, node: Pick<LogicNode, "kind" | "ordinal" | "range">): string {
  return logicalId("repocompass.logic.node", [graphKey, node.kind, String(node.ordinal), ...offsets(node.range)]);
}

export function edgeId(graphKey: string, edge: Omit<LogicEdge, "id">): string {
  return logicalId("repocompass.logic.edge", [graphKey, edge.kind, String(edge.ordinal), edge.from, edge.to]);
}

export function springEvidenceId(file: LogicFileIdentity, kind: string, range: LogicRange, discriminator: LogicRange | null = null): string {
  return logicalId("repocompass.logic.spring-evidence", [file.schemaVersion, file.extractorVersion, file.language,
    file.repositoryId, file.snapshotId, file.relativePath, file.contentSha256, kind, ...offsets(range), ...offsets(discriminator)]);
}
