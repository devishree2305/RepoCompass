import { createFakeProvider } from "../../../../../lib/explanations/provider";
import { createExplanationHandler } from "../../../../../lib/explanations/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ repositoryId: string }> }) {
  const { repositoryId } = await context.params;
  const fixtureEnabled = process.env.NODE_ENV === "development" && process.env.REPOCOMPASS_EXPLANATIONS_FAKE === "1";
  const handle = createExplanationHandler({ provider: fixtureEnabled ? createFakeProvider() : undefined });
  return handle(request, repositoryId);
}
