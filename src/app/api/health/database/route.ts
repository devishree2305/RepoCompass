import { getPool } from "../../../../lib/db/pool";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const responseHeaders = { "Cache-Control": "no-store" };

export async function GET() {
  try {
    const result = await getPool().query("SELECT 1 AS connected");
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
