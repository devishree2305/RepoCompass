export function parseJavaRaw(source: string, options?: { signal?: AbortSignal; timeoutMs?: number; maxAstNodes?: number; mode?: "syntax" | "cfg" | "spring" }): Promise<unknown>;
