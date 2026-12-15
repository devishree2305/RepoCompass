import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  emptyGraphRequestState,
  resetCursorHistory,
  shouldAutoLoadGraph,
} from "./analysis-workbench-state";

describe("analysis workbench request state", () => {
  it("attempts one graph load per scope and does not loop after an error", () => {
    const scope = "repo:snapshot:run-a";
    expect(shouldAutoLoadGraph({ scope, attemptedScope: null, hasGraph: false, loading: false, error: "" })).toBe(true);
    expect(shouldAutoLoadGraph({ scope, attemptedScope: scope, hasGraph: false, loading: false, error: "Graph unavailable" })).toBe(false);
    expect(shouldAutoLoadGraph({ scope, attemptedScope: scope, hasGraph: false, loading: false, error: "" })).toBe(false);
  });

  it("allows a changed snapshot or run to load independently", () => {
    expect(shouldAutoLoadGraph({ scope: "repo:snapshot:run-b", attemptedScope: "repo:snapshot:run-a", hasGraph: false, loading: false, error: "" })).toBe(true);
    expect(shouldAutoLoadGraph({ scope: null, attemptedScope: null, hasGraph: false, loading: false, error: "" })).toBe(false);
  });

  it("does not start another graph request while loading or after success", () => {
    const scope = "repo:snapshot:run-a";
    expect(shouldAutoLoadGraph({ scope, attemptedScope: null, hasGraph: false, loading: true, error: "" })).toBe(false);
    expect(shouldAutoLoadGraph({ scope, attemptedScope: scope, hasGraph: true, loading: false, error: "" })).toBe(false);
  });

  it("clears graph data, loading, and error together when scope changes", () => {
    expect(emptyGraphRequestState()).toEqual({ graph: null, loading: false, error: "" });
  });

  it("resets cursor history for every fresh first-page traversal", () => {
    const seen = new Set(["cursor-a", "cursor-b"]);
    resetCursorHistory(seen);
    expect(seen.size).toBe(0);
    seen.add("cursor-a");
    resetCursorHistory(seen);
    expect(seen.has("cursor-a")).toBe(false);
  });
});

it("keeps default React Flow attribution enabled on the dependency canvas", () => {
  const canvas = readFileSync(new URL("./dependency-graph-canvas.tsx", import.meta.url), "utf8");
  expect(canvas).toContain("<ReactFlow");
  expect(canvas).not.toMatch(/hideAttribution\s*:\s*true\b/);
});
