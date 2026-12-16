import { createGroqProvider } from "./groq";
import { createFakeProvider, type Provider } from "./provider";

export function configuredExplanationProvider(env: Readonly<Record<string, string | undefined>> = process.env): Provider | undefined {
  const provider = env.REPOCOMPASS_EXPLANATIONS_PROVIDER;
  const freeTier = env.REPOCOMPASS_GROQ_FREE_TIER;
  const fake = env.REPOCOMPASS_EXPLANATIONS_FAKE;
  if (fake && fake !== "0" && fake !== "1") return undefined;
  if (fake === "1") {
    if (provider || freeTier === "1" || env.NODE_ENV !== "development") return undefined;
    return createFakeProvider();
  }

  if (provider !== "groq" || freeTier !== "1" || env.NODE_ENV === "test") return undefined;
  const apiKey = env.GROQ_API_KEY;
  // Check only for a plausible credential. Authentication is left to Groq.
  if (!apiKey || !/^gsk_[A-Za-z0-9_-]{24,252}$/.test(apiKey)) return undefined;
  return createGroqProvider(apiKey);
}
