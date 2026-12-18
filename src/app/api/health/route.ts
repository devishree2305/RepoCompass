export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ status: "ok", service: "repocompass" }, {
    headers: { "Cache-Control": "no-store" },
  });
}
