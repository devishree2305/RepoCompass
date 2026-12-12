export function mergeUniqueById<T extends { id: string }>(existing: T[], incoming: T[]): T[] {
  const seen = new Set(existing.map((item) => item.id));
  const result = [...existing];
  for (const item of incoming) if (!seen.has(item.id)) { seen.add(item.id); result.push(item); }
  return result;
}

/** The set contains cursors already requested for this pinned page scope. */
export function isRepeatedAnalysisCursor(requested: Set<string>, nextCursor: string | null): boolean {
  return nextCursor !== null && requested.has(nextCursor);
}
