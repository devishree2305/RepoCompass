import { describe, expect, it } from "vitest";
import { classifyStartupFailure } from "./startup-diagnostics";

describe("startup database diagnostics", () => {
  it.each([
    ["28P01", "authentication_failed"], ["3D000", "database_not_found"],
    ["42501", "permission_denied"], ["42703", "schema_mismatch"],
    ["ENOTFOUND", "network_unavailable"], ["ETIMEDOUT", "connection_timeout"],
    ["53300", "server_unavailable"], ["ECONNRESET", "connection_lost"],
    ["SELF_SIGNED_CERT_IN_CHAIN", "certificate_verification_failed"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "certificate_verification_failed"],
    ["arbitrary-private-detail", "unknown"],
  ])("classifies %s without preserving arbitrary error content", (code, reason) => {
    expect(classifyStartupFailure(Object.assign(new Error("private detail"), { code }))).toBe(reason);
  });

  it.each([
    ["Connection terminated due to connection timeout", "connection_timeout"],
    ["timeout exceeded when trying to connect", "connection_timeout"],
    ["The server does not support SSL connections", "tls_unavailable"],
    ["arbitrary private message", "unknown"],
  ])("uses only known driver messages", (message, reason) => {
    expect(classifyStartupFailure(new Error(message))).toBe(reason);
  });
});
