export function readApiError(status: number, code: "invalid_request" | "not_found" | "service_unavailable"): Response {
  const message = {
    invalid_request: "The request parameters are invalid.",
    not_found: "The requested resource was not found.",
    service_unavailable: "The requested data is temporarily unavailable.",
  }[code];
  return Response.json({ error: { code, message } }, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export function readApiJson(value: unknown, status = 200): Response {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}
