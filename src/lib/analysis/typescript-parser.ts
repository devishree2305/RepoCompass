import { ParserWorkerClient } from "./parser-worker";
import type { ParseSummary, RepositoryParser } from "./types";

export class TypeScriptParser implements RepositoryParser {
  constructor(private readonly workerClient = new ParserWorkerClient()) {}

  parse(input: { fileName: string; sourceText: string }): Promise<ParseSummary> {
    return this.workerClient.parse(input);
  }

  dispose(): Promise<void> {
    return this.workerClient.dispose();
  }
}
