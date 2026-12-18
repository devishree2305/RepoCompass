import { Buffer } from "node:buffer";
import { GROQ_LIMITS, reserveGroq } from "../db/admission";

import { isRecord } from "./contracts";
import {
  GROQ_INPUT_LIMIT,
  GROQ_MODEL_FORMAT_BYTES,
  MAX_OUTPUT_TOKENS,
  PROVIDER_OUTPUT_SCHEMA,
  type Provider,
  type ProviderInput,
} from "./provider";

const ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";
const MODEL = "openai/gpt-oss-120b";
const MAX_RESPONSE_BYTES = 64 * 1024;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export class GroqQuotaError extends Error {
  constructor() {
    super("The explanation provider quota is temporarily exhausted.");
  }
}

export class GroqResponseError extends Error {
  constructor() {
    super("The explanation provider response could not be validated.");
  }
}

interface GroqQuota {
  active: boolean;
  dispatched: Array<{ time: number; tokens: number }>;
}

const shared = globalThis as typeof globalThis & { repoCompassGroqQuota?: GroqQuota };

function reserve(tokens: number): () => void {
  const quota = shared.repoCompassGroqQuota ??= { active: false, dispatched: [] };
  const now = performance.now();
  quota.dispatched = quota.dispatched.filter(entry => now - entry.time < DAY_MS);
  const minute = quota.dispatched.filter(entry => now - entry.time < MINUTE_MS);
  const sumTokens = (entries: GroqQuota["dispatched"]) => entries.reduce((sum, entry) => sum + entry.tokens, 0);
  if (quota.active || minute.length >= GROQ_LIMITS.minute || quota.dispatched.length >= GROQ_LIMITS.day ||
      sumTokens(minute) + tokens > GROQ_LIMITS.minuteUnits || sumTokens(quota.dispatched) + tokens > GROQ_LIMITS.dayUnits) {
    throw new GroqQuotaError();
  }
  // Check and reserve synchronously before the single dispatch. A failed or
  // cancelled dispatch keeps its reservation until the rolling windows expire.
  quota.dispatched.push({ time: now, tokens });
  quota.active = true;
  return () => { quota.active = false; };
}

export function createGroqProvider(apiKey: string, transport: typeof fetch = fetch): Provider {
  return {
    kind: "live",
    async generate(input) {
      input.signal.throwIfAborted();
      const completionBudget = Math.min(input.maxOutputTokens, MAX_OUTPUT_TOKENS);
      if (!Number.isSafeInteger(completionBudget) || completionBudget < 1) throw new GroqResponseError();
      const body = groqRequest(input, completionBudget);
      // GPT-OSS uses a byte-based tokenizer. Charge one token per serialized
      // UTF-8 byte and reserve additional units for the server-side Harmony format.
      // This intentionally overcounts JSON syntax and escaping. It is not a token count.
      const inputBudget = Buffer.byteLength(body) + GROQ_MODEL_FORMAT_BYTES;
      if (inputBudget > GROQ_INPUT_LIMIT || inputBudget > input.maxInputTokens) throw new GroqResponseError();

      const release = reserve(inputBudget + completionBudget);
      try {
        const admission = await reserveGroq(inputBudget + completionBudget, input.signal);
        input.signal.throwIfAborted();
        if (admission === "limited") throw new GroqQuotaError();
        if (admission !== "allowed") throw new Error("Explanation generation is unavailable.");
        const response = await transport(ENDPOINT, {
          method: "POST",
          headers: {
            "Authorization": "Bearer " + apiKey,
            "Content-Type": "application/json",
            "Accept": "application/json",
          },
          body,
          signal: input.signal,
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
        });

        if (response.redirected || (response.url && response.url !== ENDPOINT) || response.status !== 200) {
          discard(response);
          if (response.status === 429) throw new GroqQuotaError();
          if (response.redirected || (response.url && response.url !== ENDPOINT)) throw new GroqResponseError();
          throw new Error("Explanation generation is unavailable.");
        }
        return generatedContent(await readResponse(response, input.signal));
      } catch (error) {
        if (input.signal.aborted) input.signal.throwIfAborted();
        if (error instanceof GroqQuotaError || error instanceof GroqResponseError) throw error;
        throw new Error("Explanation generation is unavailable.");
      } finally {
        release();
      }
    },
  };
}

function groqRequest(input: ProviderInput, completionBudget: number): string {
  return JSON.stringify({
    model: MODEL,
    messages: [
      { role: "system", content: input.instructions },
      { role: "user", content: input.context },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: "repository_explanation", strict: true, schema: PROVIDER_OUTPUT_SCHEMA },
    },
    reasoning_effort: "low",
    include_reasoning: false,
    max_completion_tokens: completionBudget,
    stream: false,
  });
}

function discard(response: Response) {
  void response.body?.cancel().catch(() => {});
}

async function readResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get("content-length");
  const type = response.headers.get("content-type");
  if (!type || !/^application\/json(?:[ \t]*;|$)/i.test(type) ||
      (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) ||
      !response.body || signal.aborted) {
    discard(response);
    signal.throwIfAborted();
    throw new GroqResponseError();
  }

  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const bytes = new Uint8Array(MAX_RESPONSE_BYTES);
  let size = 0;
  let complete = false;
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (let reads = 0; reads <= MAX_RESPONSE_BYTES; reads++) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) {
        complete = true;
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
      }
      if (chunk.value.byteLength > MAX_RESPONSE_BYTES - size) break;
      bytes.set(chunk.value, size);
      size += chunk.value.byteLength;
    }
    throw new GroqResponseError();
  } catch {
    signal.throwIfAborted();
    throw new GroqResponseError();
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
}

function generatedContent(value: unknown): string {
  if (!isRecord(value) || value.object !== "chat.completion" || value.model !== MODEL ||
      !Array.isArray(value.choices) || value.choices.length !== 1) throw new GroqResponseError();
  const choice: unknown = value.choices[0];
  if (!isRecord(choice) || choice.index !== 0 || choice.finish_reason !== "stop" || !isRecord(choice.message)) {
    throw new GroqResponseError();
  }
  const { role, content, refusal, tool_calls: toolCalls, function_call: functionCall } = choice.message;
  if (role !== "assistant" || refusal != null || toolCalls != null || functionCall != null ||
      typeof content !== "string" || !content.trim()) throw new GroqResponseError();
  // The service independently validates this raw structured output and the citation map.
  return content;
}
