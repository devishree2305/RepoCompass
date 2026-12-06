import { describe, expect, it } from "vitest";
import { decodeCursor, encodeCursor, parsePagination } from "./pagination";

describe("keyset pagination input", () => {
  it("uses a default of twenty and accepts the maximum page size", () => {
    expect(parsePagination(new URLSearchParams())).toMatchObject({ ok: true, limit: 20, cursor: null });
    expect(parsePagination(new URLSearchParams("limit=50"))).toMatchObject({ ok: true, limit: 50 });
  });

  it.each(["0", "51", "1.5", "-1", "01", "1e2", "999", "20&limit=2"])(
    "rejects invalid limit %s", (limit) => {
      expect(parsePagination(new URLSearchParams(`limit=${encodeURIComponent(limit)}`))).toEqual({ ok: false });
    },
  );

  it("rejects duplicate and unexpected query parameters", () => {
    expect(parsePagination(new URLSearchParams("limit=10&limit=20"))).toEqual({ ok: false });
    expect(parsePagination(new URLSearchParams("offset=1"))).toEqual({ ok: false });
  });

  it("round-trips microsecond timestamps without converting through Date", () => {
    const cursor = { timestamp: "2026-12-06T12:34:56.123456Z", id: "123e4567-e89b-12d3-a456-426614174000" };
    const token = encodeCursor(cursor);
    expect(decodeCursor(token)).toEqual(cursor);
    expect(parsePagination(new URLSearchParams(`cursor=${token}`))).toMatchObject({ ok: true, cursor });
  });

  it.each([
    "",
    "not-base64",
    Buffer.from(JSON.stringify({ v: 1, t: "2026-02-30T12:34:56.123456Z", id: "123e4567-e89b-12d3-a456-426614174000" })).toString("base64url"),
    Buffer.from(JSON.stringify({ v: 1, t: "2026-12-06T12:34:56.123Z", id: "123e4567-e89b-12d3-a456-426614174000" })).toString("base64url"),
    Buffer.from(JSON.stringify({ v: 1, t: "2026-12-06T12:34:56.123456Z", id: "bad" })).toString("base64url"),
    Buffer.from(JSON.stringify({ v: 2, t: "2026-12-06T12:34:56.123456Z", id: "123e4567-e89b-12d3-a456-426614174000" })).toString("base64url"),
  ])("rejects malformed cursor %s", (cursor) => {
    expect(parsePagination(new URLSearchParams(`cursor=${encodeURIComponent(cursor)}`))).toEqual({ ok: false });
  });
});
