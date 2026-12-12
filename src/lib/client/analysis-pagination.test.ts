import { describe, expect, it } from "vitest";
import { isRepeatedAnalysisCursor, mergeUniqueById } from "./analysis-pagination";

describe("analysis result pagination", () => {
  it("merges pages without duplicate IDs while preserving order", () => {
    expect(mergeUniqueById([{ id: "a" }, { id: "b" }], [{ id: "b" }, { id: "c" }])).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }]);
  });
  it("detects cursor cycles but accepts a new cursor and the terminal null", () => {
    const requested = new Set(["cursor-1", "cursor-2"]);
    expect(isRepeatedAnalysisCursor(requested, "cursor-1")).toBe(true);
    expect(isRepeatedAnalysisCursor(requested, "cursor-3")).toBe(false);
    expect(isRepeatedAnalysisCursor(requested, null)).toBe(false);
  });
});
