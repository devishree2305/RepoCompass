import { LOGIC_LIMITS, type LogicPosition, type LogicRange } from "./contracts";

/** Positions over the exact stored text, including BOM and CRLF. */
export class LogicSourceIndex {
  private readonly lineStarts = [0];

  constructor(private readonly source: string) {
    if (typeof source !== "string" || source.length > LOGIC_LIMITS.sourceBytesPerFile ||
        !source.isWellFormed() || Buffer.byteLength(source, "utf8") > LOGIC_LIMITS.sourceBytesPerFile) {
      throw new Error("invalid_or_oversized_source");
    }
    for (let offset = 0; offset < source.length; offset++) {
      const character = source.charCodeAt(offset);
      if (character === 13 && source.charCodeAt(offset + 1) === 10) offset++;
      if (character === 13 || character === 10 || character === 0x2028 || character === 0x2029) {
        this.lineStarts.push(offset + 1);
      }
    }
  }

  position(offset: number): LogicPosition {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.source.length) {
      throw new Error("invalid_source_offset");
    }
    const before = this.source.charCodeAt(offset - 1);
    const after = this.source.charCodeAt(offset);
    if ((before === 13 && after === 10) ||
        (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)) {
      throw new Error("invalid_source_boundary");
    }
    let low = 0;
    let high = this.lineStarts.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.lineStarts[middle] <= offset) low = middle;
      else high = middle;
    }
    return { offset, line: low + 1, column: offset - this.lineStarts[low] + 1 };
  }

  range(start: number, end: number): LogicRange {
    if (end < start) throw new Error("invalid_source_range");
    return { start: this.position(start), end: this.position(end) };
  }

  validate(range: LogicRange): void {
    const expected = this.range(range.start.offset, range.end.offset);
    if (range.start.line !== expected.start.line || range.start.column !== expected.start.column ||
        range.end.line !== expected.end.line || range.end.column !== expected.end.column) {
      throw new Error("invalid_source_coordinates");
    }
  }
}
