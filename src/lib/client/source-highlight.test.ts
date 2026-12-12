import { describe, expect, it } from "vitest";
import { splitSourceLines, splitSourceRange } from "./source-highlight";

describe("splitSourceRange", () => {
  it("uses UTF-16 offsets for Unicode source positions", () => {
    expect(splitSourceRange("a😀b", 1, 3)).toEqual([
      { text: "a", highlighted: false }, { text: "😀", highlighted: true }, { text: "b", highlighted: false },
    ]);
  });
  it("clamps a valid end and leaves invalid ranges untouched", () => {
    expect(splitSourceRange("abc", 1, 99)).toEqual([{ text: "a", highlighted: false }, { text: "bc", highlighted: true }]);
    expect(splitSourceRange("abc", -1, 2)).toEqual([{ text: "abc", highlighted: false }]);
  });
  it("preserves CRLF and highlights a range spanning multiple lines", () => {
    const source = "first\r\nsecond\r\nthird";
    const lines = splitSourceLines(source, 3, 11);
    expect(lines.map((line) => line.text)).toEqual(["first\r", "second\r", "third"]);
    expect(lines[0].segments.some((part) => part.highlighted && part.text === "st\r")).toBe(true);
    expect(lines[1].segments.some((part) => part.highlighted && part.text === "seco")).toBe(true);
    expect(lines[2].segments.some((part) => part.highlighted)).toBe(false);
  });
  it("does not highlight invalid or out-of-source offsets", () => {
    expect(splitSourceLines("abc", 8, 9).flatMap((line) => line.segments).some((part) => part.highlighted)).toBe(false);
    expect(splitSourceLines("abc", 2, 1).flatMap((line) => line.segments).some((part) => part.highlighted)).toBe(false);
  });
});
