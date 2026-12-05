import { describe, expect, it } from "vitest";
import { assertDedicatedIntegrationDatabaseUrl } from "./integration-test-database";

describe("assertDedicatedIntegrationDatabaseUrl", () => {
  it("requires an explicit test-only database URL", () => {
    expect(() => assertDedicatedIntegrationDatabaseUrl(undefined, undefined)).toThrow(
      "Set REPOCOMPASS_TEST_DATABASE_URL",
    );
  });

  it("rejects non-PostgreSQL targets and databases without the dedicated name", () => {
    expect(() => assertDedicatedIntegrationDatabaseUrl("https://db.example/repocompass_test", undefined)).toThrow(
      "valid PostgreSQL database URL",
    );
    expect(() => assertDedicatedIntegrationDatabaseUrl("postgres://user:pass@localhost/repocompass", undefined)).toThrow(
      "only on the repocompass_test database",
    );
  });

  it("refuses the configured development database even when credentials differ", () => {
    expect(() => assertDedicatedIntegrationDatabaseUrl(
      "postgres://test:secret@localhost/repocompass_test",
      "postgres://dev:other@127.0.0.1:5432/repocompass_test",
    )).toThrow("separate from DATABASE_URL");
  });

  it("accepts only the dedicated test database and returns the unmodified URL", () => {
    const testUrl = "postgresql://test_user:fake@localhost:5433/repocompass_test";
    expect(assertDedicatedIntegrationDatabaseUrl(
      testUrl,
      "postgresql://dev_user:fake@localhost:5432/repocompass",
    )).toBe(testUrl);
  });

  it("does not include a supplied credential-bearing URL in errors", () => {
    const url = "postgres://private-user:private-password@db.example/repocompass";
    let message = "";
    try {
      assertDedicatedIntegrationDatabaseUrl(url, undefined);
    } catch (error) {
      message = error instanceof Error ? error.message : "";
    }
    expect(message).not.toContain("private-user");
    expect(message).not.toContain("private-password");
  });
});
