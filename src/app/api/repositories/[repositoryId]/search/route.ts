import { parseSearch } from "../../../../../lib/search/params";
import { search } from "../../../../../lib/search/service";
import { readApiError } from "../../../../../lib/api/read-api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ repositoryId: string }> }) {
  const { repositoryId } = await context.params;
  const input = parseSearch(repositoryId, new URL(request.url));
  return input ? search(input, request.signal) : readApiError(400, "invalid_request");
}
