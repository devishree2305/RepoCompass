import { handleLogicRead } from "@/lib/logic/read-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request, context: { params: Promise<{ repositoryId: string; functionKey: string }> }) {
  const { repositoryId, functionKey } = await context.params;
  return handleLogicRead(request, repositoryId, "graph", functionKey);
}
