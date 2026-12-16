import { Buffer } from "node:buffer";
import { readApiJson } from "../api/read-api";
import { prepareCitations, validateProviderOutput } from "./citations";
import type { ExplanationRequest, ExplanationResult, RetrievalResult } from "./contracts";
import { buildProviderInput, type Provider } from "./provider";
import { checkRequestHeaders, readExplanationRequest, type RequestError } from "./request";
import { retrieveEvidence } from "./retrieval";

const TOTAL_MS = 20_000;
const PROVIDER_MS = 14_000;
const MAX_RESPONSE_BYTES = 32 * 1024;
const MAX_ACTIVE = 2;
const shared = globalThis as typeof globalThis & { repoCompassExplanationSlots?: number };

const errors = {
  cross_origin: [403, "Submit explanations from the repository explorer."],
  unsupported_media_type: [415, "Send an uncompressed UTF-8 JSON request."],
  payload_too_large: [413, "The explanation request is too large."],
  invalid_request: [400, "The explanation request is invalid."],
  not_found: [404, "The requested repository scope was not found."],
  capacity_exceeded: [429, "Explanation capacity is temporarily full."],
  provider_unavailable: [503, "Explanation generation is unavailable."],
  service_unavailable: [503, "Evidence retrieval is temporarily unavailable."],
  deadline_exceeded: [504, "The explanation request stopped before it could finish."],
  invalid_provider_output: [502, "The explanation could not be validated."],
} as const satisfies Record<RequestError | string, readonly [number, string]>;

function errorResponse(code: keyof typeof errors) {
  const [status, message] = errors[code];
  return readApiJson({ error: { code, message } }, status);
}

interface Options {
  provider?: Provider;
  retrieve?: (input: ExplanationRequest, signal: AbortSignal) => Promise<RetrievalResult>;
  deadlineMs?: number;
  providerDeadlineMs?: number;
}

export function createExplanationHandler({
  provider,
  retrieve = retrieveEvidence,
  deadlineMs = TOTAL_MS,
  providerDeadlineMs = PROVIDER_MS,
}: Options = {}): (request: Request, repositoryId: string) => Promise<Response> {
  return async (request, repositoryId) => {
    const headerError = checkRequestHeaders(request, repositoryId);
    if (headerError) return errorResponse(headerError);
    if (request.signal.aborted) return errorResponse("deadline_exceeded");
    if ((shared.repoCompassExplanationSlots ?? 0) >= MAX_ACTIVE) return errorResponse("capacity_exceeded");
    shared.repoCompassExplanationSlots = (shared.repoCompassExplanationSlots ?? 0) + 1;

    const controller = new AbortController();
    const signal = controller.signal;
    const deadline = performance.now() + Math.min(deadlineMs, TOTAL_MS);
    let stop!: () => void;
    const stopped = new Promise<Response>(resolve => {
      stop = () => {
        controller.abort();
        resolve(errorResponse("deadline_exceeded"));
      };
    });
    const timer = setTimeout(stop, Math.max(0, deadline - performance.now()));
    request.signal.addEventListener("abort", stop, { once: true });

    function checkDeadline(until = deadline) {
      if (performance.now() >= until) stop();
      signal.throwIfAborted();
    }

    async function execute(): Promise<Response> {
      let providerStarted = false;
      try {
        checkDeadline();
        const input = await readExplanationRequest(request, repositoryId, signal);
        checkDeadline();
        if (typeof input === "string") return errorResponse(input);
        if (!provider || (provider.kind === "fixture" &&
            process.env.NODE_ENV !== "test" && process.env.NODE_ENV !== "development")) {
          return errorResponse("provider_unavailable");
        }

        const retrieved = await retrieve(input, signal);
        checkDeadline();
        if (retrieved.kind !== "ok") {
          return errorResponse(retrieved.kind === "not_found" ? "not_found" : "service_unavailable");
        }
        const { scope, coverage } = retrieved;
        if (scope.repositoryId !== input.repositoryId || scope.snapshotId !== input.snapshotId ||
            scope.analysisRunId !== input.analysisRunId) return errorResponse("service_unavailable");

        const evidence = prepareCitations(scope, retrieved.evidence);
        const prompt = buildProviderInput(input.question, evidence, signal);
        const selected = new Set(prompt?.includedIds);
        const scoped = {
          scope,
          coverage: {
            ...coverage,
            retrieval: {
              ...coverage.retrieval,
              truncated: coverage.retrieval.truncated ||
                evidence.length < retrieved.evidence.length || selected.size < evidence.length,
            },
          },
        };
        if (!prompt || !selected.size) {
          return result({ ...scoped, status: "insufficient_evidence", reason: "no_usable_evidence" });
        }

        const providerUntil = Math.min(deadline, performance.now() + Math.min(providerDeadlineMs, PROVIDER_MS));
        checkDeadline(providerUntil);
        providerStarted = true;
        const providerTimer = setTimeout(stop, Math.max(0, providerUntil - performance.now()));
        try {
          const raw = await provider.generate(prompt.input);
          checkDeadline(providerUntil);
          const output = validateProviderOutput(raw, evidence.filter(item => selected.has(item.id)));
          checkDeadline(providerUntil);
          if (!output) return errorResponse("invalid_provider_output");
          if (output.status === "insufficient_evidence") {
            return result({ ...scoped, status: output.status, reason: "evidence_too_narrow" });
          }
          return result({ ...scoped, ...output, generation: provider.kind });
        } finally {
          clearTimeout(providerTimer);
        }
      } catch {
        if (signal.aborted) return errorResponse("deadline_exceeded");
        return errorResponse(providerStarted ? "provider_unavailable" : "service_unavailable");
      } finally {
        clearTimeout(timer);
        request.signal.removeEventListener("abort", stop);
        // Returning the HTTP deadline response does not release capacity while work still owns resources.
        shared.repoCompassExplanationSlots!--;
      }
    }

    return Promise.race([execute(), stopped]);
  };
}

function result(value: ExplanationResult): Response {
  const body = JSON.stringify(value);
  if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) return errorResponse("invalid_provider_output");
  return new Response(body, {
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
