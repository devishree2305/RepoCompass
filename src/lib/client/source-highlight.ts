export interface SourceHighlightSegment { text: string; highlighted: boolean }
export interface HighlightedSourceLine { number: number; text: string; segments: SourceHighlightSegment[] }

/** Offsets from the TypeScript API are UTF-16 code-unit offsets, matching JS string indexing. */
export function splitSourceRange(source: string, start: number, end: number): SourceHighlightSegment[] {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start > source.length) {
    return [{ text: source, highlighted: false }];
  }
  const boundedEnd = Math.min(end, source.length);
  if (start === boundedEnd) return [{ text: source, highlighted: false }];
  const segments: SourceHighlightSegment[] = [];
  if (start) segments.push({ text: source.slice(0, start), highlighted: false });
  segments.push({ text: source.slice(start, boundedEnd), highlighted: true });
  if (boundedEnd < source.length) segments.push({ text: source.slice(boundedEnd), highlighted: false });
  return segments;
}

export const sourceLineBreak = /\r\n|[\r\n\u2028\u2029]/g;

/** Compute visible line segments against the original UTF-16 offsets. */
export function splitSourceLines(source: string, start: number, end: number): HighlightedSourceLine[] {
  const valid = Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start;
  let offset = 0;
  return source.split(sourceLineBreak).map((text, index, lines) => {
    const localStart = Math.max(0, start - offset);
    const localEnd = Math.min(text.length, end - offset);
    offset += text.length;
    if (index < lines.length - 1) offset += source.startsWith("\r\n", offset) ? 2 : 1;
    const segments = valid && localEnd > localStart
      ? splitSourceRange(text, localStart, localEnd)
      : [{ text, highlighted: false }];
    return { number: index + 1, text, segments };
  });
}
