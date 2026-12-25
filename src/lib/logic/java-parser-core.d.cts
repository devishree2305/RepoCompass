export function parseJava(source: string, cancellation?: () => string | null, mode?: "syntax" | "cfg" | "spring"): Promise<unknown>;
export function extractJavaTree(tree: unknown, source: string, cancellation?: () => string | null, mode?: "syntax" | "cfg" | "spring"): unknown;
