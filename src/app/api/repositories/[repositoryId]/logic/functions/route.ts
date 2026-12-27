import { handleLogicRead } from "@/lib/logic/read-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request, context: { params: Promise<{ repositoryId: string }> }) {
  return handleLogicRead(request, (await context.params).repositoryId, "functions");
}
