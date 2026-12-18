import type { PoolClient } from "pg";
import { getPool } from "./pool";

export const GROQ_LIMITS = {
  minute: 5, day: 50, minuteUnits: 7_600, dayUnits: 190_000,
} as const;
const budgets = {
  groq: { lock: 4, ...GROQ_LIMITS },
  submission: { lock: 5, minute: 2, day: 12, minuteUnits: 0, dayUnits: 0 },
};
type Decision = "allowed" | "limited" | "unavailable";

export function reserveSubmission(signal?: AbortSignal): Promise<Decision> {
  return reserve("submission", 0, signal);
}

export async function reserveGroq(units: number, signal?: AbortSignal): Promise<Decision> {
  if (!Number.isSafeInteger(units) || units < 1 || units > GROQ_LIMITS.minuteUnits) return "unavailable";
  return reserve("groq", units, signal);
}

async function reserve(category: keyof typeof budgets, units: number, signal?: AbortSignal): Promise<Decision> {
  const limit = budgets[category];
  let client: PoolClient | undefined;
  let discard = false;
  let lost = false;
  const onLoss = () => { lost = true; };
  const deadline = performance.now() + 5000;
  function query(text: string, values?: (number | string)[]) {
    const remaining = Math.floor(deadline - performance.now());
    if (!client || lost || signal?.aborted || remaining < 1) throw new Error("Admission interrupted.");
    const config = { text, values, query_timeout: Math.min(remaining, 2500) };
    return client.query(config);
  }
  try {
    if (signal?.aborted) return "unavailable";
    client = await getPool().connect();
    client.on("error", onLoss);
    await query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await query("SET LOCAL statement_timeout = '2000ms'");
    await query("SET LOCAL lock_timeout = '1000ms'");
    // Acquire separately so the accounting statement sees the preceding
    // transaction's commit even if we waited for it. Never hold across HTTP.
    await query("SELECT pg_advisory_xact_lock(1381256275, $1::integer)", [limit.lock]);
    await query(
      `DELETE FROM public.admission_events WHERE id IN (
         SELECT id FROM public.admission_events
          WHERE category = $1 AND charged_at <= statement_timestamp() - interval '24 hours'
          ORDER BY charged_at LIMIT 50
       )`, [category],
    );
    const charge = await query(
      `WITH recent AS (
         SELECT units, charged_at > statement_timestamp() - interval '1 minute' AS in_minute
           FROM public.admission_events
          WHERE category = $1 AND charged_at > statement_timestamp() - interval '24 hours'
       )
       INSERT INTO public.admission_events (category, units)
       SELECT $1, $2::integer FROM recent
       HAVING count(*) < $3 AND count(*) FILTER (WHERE in_minute) < $4
          AND coalesce(sum(units), 0) + $2::integer <= $5
          AND coalesce(sum(units) FILTER (WHERE in_minute), 0) + $2::integer <= $6`,
      [category, units, limit.day, limit.minute, limit.dayUnits, limit.minuteUnits],
    );
    const commit = await query("COMMIT");
    if (lost || signal?.aborted || performance.now() >= deadline || commit.command !== "COMMIT") return "unavailable";
    return charge.rowCount === 1 ? "allowed" : "limited";
  } catch {
    discard = true;
    try { await query("ROLLBACK"); } catch { /* Closing the session also rolls back open work. */ }
    return "unavailable";
  } finally {
    client?.release(discard || lost);
    client?.off("error", onLoss);
  }
}
