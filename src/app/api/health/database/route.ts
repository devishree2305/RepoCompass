import { getPool } from "../../../../lib/db/pool";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const responseHeaders = { "Cache-Control": "no-store" };
// pg supports a per-query read timeout. Keep it local to this probe; the shared
// pool already bounds checkout, and pool.query discards a failed client.
const probe = { text: "SELECT 1 AS connected", query_timeout: 1_000 };

export async function GET() {
  try {
    const result = await getPool().query(probe);
    if (result.rows[0]?.connected !== 1) {
      return unavailableResponse();
    }

    return Response.json(
      { status: "ok", database: "available" },
      { headers: responseHeaders },
    );
  } catch {
    return unavailableResponse();
  }
}

function unavailableResponse() {
  return Response.json(
    { status: "unavailable", database: "unavailable" },
    { status: 503, headers: responseHeaders },
  );
}
