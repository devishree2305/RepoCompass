import { describe, expect, it, vi } from "vitest";

import { configuredExplanationProvider } from "./groq-config";

const key = "gsk_" + "Z".repeat(40);
const live = {
  NODE_ENV: "production",
  REPOCOMPASS_EXPLANATIONS_PROVIDER: "groq",
  REPOCOMPASS_GROQ_FREE_TIER: "1",
  GROQ_API_KEY: key,
} as const;

describe("explanation provider configuration", () => {
  it("requires explicit authorization and server-only key configuration", () => {
    expect(configuredExplanationProvider({})).toBeUndefined();
    expect(configuredExplanationProvider({ GROQ_API_KEY: key })).toBeUndefined();
    expect(configuredExplanationProvider({ ...live, REPOCOMPASS_EXPLANATIONS_PROVIDER: " " })).toBeUndefined();
    expect(configuredExplanationProvider({ ...live, REPOCOMPASS_EXPLANATIONS_PROVIDER: "openai" })).toBeUndefined();
    expect(configuredExplanationProvider({ ...live, REPOCOMPASS_GROQ_FREE_TIER: "" })).toBeUndefined();
    expect(configuredExplanationProvider({ ...live, REPOCOMPASS_GROQ_FREE_TIER: "true" })).toBeUndefined();
    expect(configuredExplanationProvider({ ...live, GROQ_API_KEY: "", NEXT_PUBLIC_GROQ_API_KEY: key })).toBeUndefined();
    expect(configuredExplanationProvider({ ...live, GROQ_API_KEY: "placeholder" })).toBeUndefined();
    expect(configuredExplanationProvider({ ...live, GROQ_API_KEY: key + "\n" })).toBeUndefined();
    expect(configuredExplanationProvider(live)?.kind).toBe("live");
  });

  it("returns only an explicitly enabled HTTP fixture in development", () => {
    expect(configuredExplanationProvider({ NODE_ENV: "development" })).toBeUndefined();
    expect(configuredExplanationProvider({ NODE_ENV: "development", REPOCOMPASS_EXPLANATIONS_FAKE: "1" })?.kind)
      .toBe("fixture");
    expect(configuredExplanationProvider({ NODE_ENV: "test", REPOCOMPASS_EXPLANATIONS_FAKE: "1" })).toBeUndefined();
    expect(configuredExplanationProvider({ NODE_ENV: "production", REPOCOMPASS_EXPLANATIONS_FAKE: "1" })).toBeUndefined();
    expect(configuredExplanationProvider({ ...live, NODE_ENV: "test" })).toBeUndefined();
  });

  it("does not fall back to either provider on conflicting or invalid settings", () => {
    expect(configuredExplanationProvider({ ...live, NODE_ENV: "development", REPOCOMPASS_EXPLANATIONS_FAKE: "1" }))
      .toBeUndefined();
    expect(configuredExplanationProvider({ ...live, REPOCOMPASS_EXPLANATIONS_FAKE: "2" })).toBeUndefined();
    expect(configuredExplanationProvider({ ...live, REPOCOMPASS_EXPLANATIONS_FAKE: "0" })?.kind).toBe("live");
  });

  it("does not read the key while live configuration is disabled", () => {
    const readKey = vi.fn(() => { throw new Error("Unexpected key read."); });
    const env = {
      NODE_ENV: "development",
      REPOCOMPASS_EXPLANATIONS_PROVIDER: "groq",
      get GROQ_API_KEY() { return readKey(); },
    };
    expect(configuredExplanationProvider(env)).toBeUndefined();
    expect(readKey).not.toHaveBeenCalled();
  });
});
