const REQUIRED_TEST_DATABASE = "repocompass_test";

/** Validate an explicit test-only URL before the integration suite opens a connection. */
export function assertDedicatedIntegrationDatabaseUrl(
  testDatabaseUrl: unknown,
  developmentDatabaseUrl: unknown = process.env.DATABASE_URL,
): string {
  if (typeof testDatabaseUrl !== "string" || testDatabaseUrl.trim() === "") {
    throw new Error("Set REPOCOMPASS_TEST_DATABASE_URL to the dedicated repocompass_test database.");
  }

  const testDatabase = parseDatabaseTarget(testDatabaseUrl);
  if (testDatabase !== REQUIRED_TEST_DATABASE) {
    throw new Error("Integration tests are permitted only on the repocompass_test database.");
  }

  if (typeof developmentDatabaseUrl === "string" && developmentDatabaseUrl.trim() !== "") {
    const developmentDatabase = parseDatabaseTarget(developmentDatabaseUrl);
    if (testDatabase === developmentDatabase) {
      throw new Error("The integration test target must be separate from DATABASE_URL.");
    }
  }

  return testDatabaseUrl;
}

function parseDatabaseTarget(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
      throw new Error("unsupported protocol");
    }
    const database = decodeURIComponent(url.pathname.slice(1));
    if (!url.hostname || !database || database.includes("/")) {
      throw new Error("invalid target");
    }
    return database;
  } catch {
    throw new Error("A valid PostgreSQL database URL is required for integration tests.");
  }
}
