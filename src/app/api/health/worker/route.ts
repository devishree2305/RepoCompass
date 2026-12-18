import { isIndexingWorkerReady } from "../../../../lib/indexing/worker";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET() {
  const ready = isIndexingWorkerReady();
  return Response.json(
    { status: ready ? "ok" : "unavailable", worker: ready ? "available" : "unavailable" },
    { status: ready ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
