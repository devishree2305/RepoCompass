import { configuredExplanationProvider } from "../../../../../lib/explanations/groq-config";
import { createExplanationHandler } from "../../../../../lib/explanations/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ repositoryId: string }> }) {
  const { repositoryId } = await context.params;
  const handle = createExplanationHandler({
    provider: configuredExplanationProvider(),
    recordDiagnostic: (event) => console.info("RepoCompass explanation outcome", event),
  });
  return handle(request, repositoryId);
}
