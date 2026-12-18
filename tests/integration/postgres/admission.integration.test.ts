import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assertDedicatedIntegrationDatabaseUrl } from "../../../src/lib/db/integration-test-database";
import { reserveGroq, reserveSubmission } from "../../../src/lib/db/admission";

const connectionString = assertDedicatedIntegrationDatabaseUrl(process.env.REPOCOMPASS_TEST_DATABASE_URL);
const open = () => new Pool({ connectionString, max: 5, connectionTimeoutMillis: 3000 });
let pool: Pool;
let created = false;
// This identifier is generated here, never supplied by a caller. Redirect
// only the relation name so tests cannot spend or clear an existing ledger.
const table = "public.test_admission_" + randomUUID().replaceAll("-", "");
vi.mock("../../../src/lib/db/pool", () => ({
  getPool: () => ({
    async connect() {
      const client = await pool.connect();
      return {
        on: client.on.bind(client),
        off: client.off.bind(client),
        query: (config: { text: string }) =>
          client.query({ ...config, text: config.text.replaceAll("public.admission_events", table) }),
        release: (destroy: boolean) => client.release(destroy),
      };
    },
  }),
}));

beforeAll(async () => {
  pool = open();
  const result = await pool.query(`SELECT current_database() = 'repocompass_test'
    AND to_regclass('public.admission_events') IS NOT NULL AS ready`);
  if (!result.rows[0]?.ready) throw new Error("Requires migrated repocompass_test (0003).");
  await pool.query(`CREATE TABLE ${table} (LIKE public.admission_events INCLUDING ALL)`);
  created = true;
});
beforeEach(async () => { await pool.query(`TRUNCATE ${table}`); });
afterAll(async () => {
  try { if (created) await pool.query(`DROP TABLE ${table}`); }
  finally { await pool?.end(); }
});

async function seed(count: number, units: number, ageMinutes: number, category = "groq") {
  await pool.query(
    `INSERT INTO ${table} (category, units, charged_at)
     SELECT $1, $2, statement_timestamp() - $3 * interval '1 minute' FROM generate_series(1, $4::integer)`,
    [category, units, ageMinutes, count],
  );
}

describe("database admission", () => {
  it("serializes competing charges and preserves an ambiguous dispatch across pool replacement", async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => reserveGroq(3800)));
    expect(results.sort()).toEqual(["allowed", "allowed", "limited", "limited", "limited"]);
    await pool.end();
    pool = open();
    expect(await reserveGroq(1)).toBe("limited");
    const submissions = await Promise.all(Array.from({ length: 4 }, () => reserveSubmission()));
    expect(submissions.sort()).toEqual(["allowed", "allowed", "limited", "limited"]);
  });

  it("enforces minute and day counts independently, expires old events and separates categories", async () => {
    await seed(4, 1, 0);
    await seed(44, 1, 2);
    await seed(2, 1, 1441);
    await seed(12, 0, 120, "submission");
    expect(await reserveGroq(1)).toBe("allowed");
    expect(await reserveGroq(1)).toBe("limited");
    await pool.query(`UPDATE ${table} SET charged_at = statement_timestamp() - interval '2 minutes'`);
    expect(await reserveGroq(1)).toBe("allowed");
    expect(await reserveGroq(1)).toBe("limited");
    expect(await reserveSubmission()).toBe("limited");
    expect((await pool.query(`SELECT * FROM ${table}`)).rowCount).toBe(62);
  });

  it("allows the exact daily unit ceiling then refuses another unit", async () => {
    await seed(25, 7500, 100);
    expect(await reserveGroq(2500)).toBe("allowed");
    expect(await reserveGroq(1)).toBe("limited");
  });

  it("rolls back cleanup on insert failure and releases the lock", async () => {
    await seed(1, 1, 1441);
    await pool.query(`ALTER TABLE ${table} ADD CONSTRAINT reject_fixture CHECK (units <> 42)`);
    try {
      expect(await reserveGroq(42)).toBe("unavailable");
      expect((await pool.query(`SELECT * FROM ${table}`)).rowCount).toBe(1);
      expect(await reserveGroq(43)).toBe("allowed");
    } finally {
      await pool.query(`ALTER TABLE ${table} DROP CONSTRAINT reject_fixture`);
    }
  });
});
