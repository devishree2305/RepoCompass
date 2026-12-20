// Never forward driver messages, SQL, connection parameters or nested errors
// to deployment logs. Classify using only known error codes and fixed messages.
export type StartupFailureReason =
  | "certificate_verification_failed" | "tls_unavailable" | "tls_configuration_invalid"
  | "connection_timeout" | "network_unavailable" | "connection_lost"
  | "authentication_failed" | "database_not_found" | "server_unavailable"
  | "permission_denied" | "schema_mismatch" | "lock_not_held" | "unknown";

export function classifyStartupFailure(error: unknown): StartupFailureReason {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  switch (code) {
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE": case "UNABLE_TO_GET_ISSUER_CERT":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY": case "SELF_SIGNED_CERT_IN_CHAIN":
    case "DEPTH_ZERO_SELF_SIGNED_CERT": case "CERT_HAS_EXPIRED": case "CERT_NOT_YET_VALID":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "certificate_verification_failed";
    case "ENOENT": case "ERR_INVALID_URL": case "ERR_INVALID_ARG_TYPE":
      return "tls_configuration_invalid";
    case "ETIMEDOUT": return "connection_timeout";
    case "ENOTFOUND": case "EAI_AGAIN": case "ECONNREFUSED": case "ENETUNREACH": case "EHOSTUNREACH":
      return "network_unavailable";
    case "ECONNRESET": case "EPIPE": case "08006": case "08003": return "connection_lost";
    case "28P01": case "28000": return "authentication_failed";
    case "3D000": return "database_not_found";
    case "53300": case "57P01": case "57P03": return "server_unavailable";
    case "42501": return "permission_denied";
    case "42P01": case "42703": case "42883": case "3F000": return "schema_mismatch";
  }
  if (error instanceof Error) {
    switch (error.message) {
      case "Connection terminated due to connection timeout":
      case "timeout exceeded when trying to connect": return "connection_timeout";
      case "The server does not support SSL connections": return "tls_unavailable";
      case "Connection terminated unexpectedly": return "connection_lost";
      case "DATABASE_URL is required to connect to PostgreSQL.": return "tls_configuration_invalid";
    }
  }
  return "unknown";
}

export function reportStartupFailure(
  stage: "pool_configuration" | "postgres_connection" | "advisory_lock" | "lock_verification" |
    "indexing_recovery" | "analysis_recovery" | "worker_initialization" | "readiness_lock_check",
  reason: StartupFailureReason,
): void {
  console.error(`RepoCompass worker failure: stage=${stage} reason=${reason}`);
}
